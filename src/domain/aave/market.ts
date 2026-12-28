import { abi as erc20Abi } from "@cowprotocol/contracts/lib/contracts/IERC20.json";
import { BigNumber, Contract, ethers } from "ethers";
import {
  type AavePositionProtector,
  type AaveV3Pool,
  AaveV3Pool__factory,
} from "../../types";
import { ceilDiv, min } from "./math";
import { AaveInputError, AaveInputIssue } from "./outcome";
import { AAVE_REQUEST_TIMEOUT_MS } from "./request";
import { portfolioLimits } from "./portfolio";
import { AaveVersion } from "./types";

// V3 packs the reserve's status and permissions into one integer.
const ACTIVE = 1n << 56n;
const PAUSED = 1n << 60n;
const FLASH_LOANS_ENABLED = 1n << 63n;
// V3 multiplies the variable debt index by 10^27, so an index of 1.0 is stored as 10^27.
const RAY = 10n ** 27n;

/** The Aave version and runtime bytecode hash the operator expects at this Protector address. */
export type AaveDeployment = { version: AaveVersion; codeHash: string };

/** The borrower's protection terms, balances, prices and flash loan details returned by the Protector. */
type ProtectorInputs = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>;

/** The Protector's reply with optional market limits and V4 balances for pricing a repayment. */
export type AaveQuoteInputs = ProtectorInputs & {
  limits?: {
    version: AaveVersion;
    borrower: string;
    /** Maximum flash loan in debt token base units. */
    flashLiquidity: bigint;
    /** Maximum withdrawal in collateral token base units. */
    collateralLiquidity: bigint;
    /** Extra debt that can remain when a partial repayment rounds down, in debt token base units. */
    debtRoundingBuffer: bigint;
  };
  /** The selected V4 reserve IDs and the value of the other balances in the oracle's currency. */
  portfolio?: {
    otherAdjustedCollateral: bigint;
    otherDebt: bigint;
    /** When a debt is inactive, only zero-risk collateral can cover the remaining debt. */
    zeroRiskCover?: { other: bigint; selected: boolean };
    collateralReserveId: string;
    debtReserveId: string;
  };
};

/** Returns true when protection has triggered, a market is configured and the borrower has collateral to sell. */
export function needsQuote({
  needsProtection,
  config,
  position,
}: Pick<AaveQuoteInputs, "needsProtection" | "config" | "position">) {
  return (
    needsProtection &&
    config.market !== ethers.constants.AddressZero &&
    !position.collateralBalance.isZero()
  );
}

/** Returns the smallest of the V3 reserve's cash, virtual balance and aToken supply, in token base units. */
async function poolLiquidity(
  pool: AaveV3Pool,
  asset: string,
  blockTag: number
) {
  const at = { blockTag };
  const aTokenAddress = await pool.getReserveAToken(asset, at);
  const aToken = new Contract(aTokenAddress, erc20Abi, pool.provider);
  const underlying = new Contract(asset, erc20Abi, pool.provider);

  const [cash, virtualBalance, supply]: BigNumber[] = await Promise.all([
    underlying.balanceOf(aTokenAddress, at),
    pool.getVirtualUnderlyingBalance(asset, at),
    aToken.totalSupply(at),
  ]);
  const available = min(cash.toBigInt(), virtualBalance.toBigInt());
  return min(available, supply.toBigInt());
}

/** Returns the available flash loan amount, or zero if the reserve is inactive, paused or blocks flash loans. */
async function flashLoanLiquidity(
  pool: AaveV3Pool,
  debtToken: string,
  blockTag: number
) {
  const { data } = await pool.getConfiguration(debtToken, { blockTag });
  const flags = data.toBigInt();
  if (!(flags & ACTIVE) || flags & PAUSED || !(flags & FLASH_LOANS_ENABLED))
    return 0n;
  return poolLiquidity(pool, debtToken, blockTag);
}

/** Returns the configured Aave version (3 or 4) after checking the Protector's deployed code against the expected hash. */
async function verifiedVersion(
  protector: AavePositionProtector,
  blockTag: number,
  deployment?: AaveDeployment
) {
  if (
    !deployment ||
    (deployment.version !== AaveVersion.V3 &&
      deployment.version !== AaveVersion.V4)
  )
    throw new AaveInputError(AaveInputIssue.UnverifiedDeployment);
  const code = await protector.provider.getCode(protector.address, blockTag);
  if (code === "0x" || ethers.utils.keccak256(code) !== deployment.codeHash)
    throw new AaveInputError(AaveInputIssue.CodeMismatch);
  return deployment.version;
}

/** Reads the position at one block. If it needs a quote, checks flash loan and market limits in parallel at that block. */
export async function readAaveQuoteInputs(
  protector: AavePositionProtector,
  blockTag: number,
  deployment?: AaveDeployment,
  deadline = Date.now() + AAVE_REQUEST_TIMEOUT_MS
): Promise<AaveQuoteInputs> {
  const inputs = await protector.quoteInputs({ blockTag });
  if (!needsQuote(inputs)) return inputs;

  // Verify the Protector before using the market addresses it returned.
  const version = await verifiedVersion(protector, blockTag, deployment);
  const borrower = await protector.borrower({ blockTag });
  const { provider } = protector;
  const { collateralToken, debtToken, market } = inputs.config;
  // V3 and V4 both use a V3 Pool for the flash loan.
  const lender = AaveV3Pool__factory.connect(inputs.flashLender, provider);
  /** Returns the maximum flash loan in base units of the debt token. */
  const readFlashLiquidity = () =>
    flashLoanLiquidity(lender, debtToken, blockTag);

  if (version === AaveVersion.V4) {
    // V4 counts collateral and debt across the whole account.
    const [flashLiquidity, { portfolio, ...limits }] = await Promise.all([
      readFlashLiquidity(),
      portfolioLimits(protector, inputs.config, borrower, blockTag, deadline),
    ]);
    return {
      ...inputs,
      limits: { version, borrower, flashLiquidity, ...limits },
      portfolio,
    };
  }

  // The borrower's V3 Pool sets the withdrawal limit and debt index. A different Pool may provide the flash loan.
  const pool = AaveV3Pool__factory.connect(market, provider);
  const [flashLiquidity, collateralLiquidity, index] = await Promise.all([
    readFlashLiquidity(),
    poolLiquidity(pool, collateralToken, blockTag),
    pool.getReserveNormalizedVariableDebt(debtToken, { blockTag }),
  ]);
  if (index.isZero()) throw new AaveInputError(AaveInputIssue.InvalidDebtIndex);

  // V3 can leave one scaled unit of debt unpaid. The index converts it to debt token base units.
  const debtRoundingBuffer = ceilDiv(index.toBigInt(), RAY);
  return {
    ...inputs,
    limits: {
      version,
      borrower,
      flashLiquidity,
      collateralLiquidity,
      debtRoundingBuffer,
    },
  };
}
