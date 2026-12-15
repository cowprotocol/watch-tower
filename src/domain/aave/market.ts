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

// Flag positions in the V3 reserve configuration.
const ACTIVE = 1n << 56n;
const PAUSED = 1n << 60n;
const FLASH_LOANS_ENABLED = 1n << 63n;
const RAY = 10n ** 27n;

/** Operators supply the Aave version and hash of the deployed code. */
export type AaveDeployment = { version: AaveVersion; codeHash: string };

type ProtectorInputs = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>;

/** A healthy position needs no liquidity checks. On V4, other reserves also affect the health factor. */
export type AaveQuoteInputs = ProtectorInputs & {
  limits?: {
    version: AaveVersion;
    borrower: string;
    flashLiquidity: bigint;
    collateralLiquidity: bigint;
    /** Rounding can leave up to this much debt in base units. */
    debtRoundingBuffer: bigint;
  };
  portfolio?: {
    otherAdjustedCollateral: bigint;
    otherDebt: bigint;
    collateralReserveId: string;
    debtReserveId: string;
  };
};

/** Skip the extra price and liquidity checks unless the position needs protection and has collateral. */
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

enum LiquidityUse {
  FlashLoan,
  Withdrawal,
}

/** Return the available amount in base units of the underlying token. */
async function poolLiquidity(
  pool: AaveV3Pool,
  asset: string,
  blockTag: number,
  purpose: LiquidityUse
) {
  const at = { blockTag };
  const isFlashLoan = purpose === LiquidityUse.FlashLoan;

  // A frozen V3 reserve can still lend if it's active, unpaused and allows flash loans.
  if (isFlashLoan) {
    const { data } = await pool.getConfiguration(asset, at);
    const flags = data.toBigInt();
    if (!(flags & ACTIVE) || flags & PAUSED || !(flags & FLASH_LOANS_ENABLED))
      return 0n;
  }

  const aToken = await pool.getReserveAToken(asset, at);
  const underlying = new Contract(asset, erc20Abi, pool.provider);

  // Use the lower of the cash and virtual balances. For flash loans, also cap the amount at the
  // aToken supply.
  const [cash, virtualBalance, supply]: [
    BigNumber,
    BigNumber,
    BigNumber | undefined
  ] = await Promise.all([
    underlying.balanceOf(aToken, at),
    pool.getVirtualUnderlyingBalance(asset, at),
    isFlashLoan
      ? new Contract(aToken, erc20Abi, pool.provider).totalSupply(at)
      : undefined,
  ]);
  const available = min(cash.toBigInt(), virtualBalance.toBigInt());
  return supply === undefined ? available : min(available, supply.toBigInt());
}

/** Read debt and collateral at the same block so a repayment between calls can't mix old and new balances. */
export async function readAaveQuoteInputs(
  protector: AavePositionProtector,
  blockTag: number,
  deployment?: AaveDeployment,
  deadline = Date.now() + AAVE_REQUEST_TIMEOUT_MS
): Promise<AaveQuoteInputs> {
  const inputs = await protector.quoteInputs({ blockTag });
  if (!needsQuote(inputs)) return inputs;

  // Require V3 or V4 and check that the deployed code matches the configured hash.
  if (
    !deployment ||
    (deployment.version !== AaveVersion.V3 &&
      deployment.version !== AaveVersion.V4)
  )
    throw new AaveInputError(AaveInputIssue.UnverifiedDeployment);
  const code = await protector.provider.getCode(protector.address, blockTag);
  if (code === "0x" || ethers.utils.keccak256(code) !== deployment.codeHash)
    throw new AaveInputError(AaveInputIssue.CodeMismatch);

  const { version } = deployment;
  const at = { blockTag };
  const { provider } = protector;
  const { collateralToken, debtToken, market } = inputs.config;
  const borrower = await protector.borrower(at);

  // Even V4 positions get their flash loan from a V3 Pool.
  const lender = AaveV3Pool__factory.connect(inputs.flashLender, provider);
  const flashLiquidity = await poolLiquidity(
    lender,
    debtToken,
    blockTag,
    LiquidityUse.FlashLoan
  );
  const common = { borrower, version, flashLiquidity };
  if (version === AaveVersion.V4) {
    const { portfolio, ...limits } = await portfolioLimits(
      protector,
      inputs.config,
      borrower,
      blockTag,
      deadline
    );
    return { ...inputs, limits: { ...common, ...limits }, portfolio };
  }

  // Use the borrower's Pool for withdrawals and the debt index. The flash loan may come from
  // another Pool.
  const pool = AaveV3Pool__factory.connect(market, provider);
  const [collateralLiquidity, index] = await Promise.all([
    poolLiquidity(pool, collateralToken, blockTag, LiquidityUse.Withdrawal),
    pool.getReserveNormalizedVariableDebt(debtToken, at),
  ]);
  if (index.isZero()) throw new AaveInputError(AaveInputIssue.InvalidDebtIndex);

  // Allow for up to one scaled unit of unpaid debt after rounding.
  const debtRoundingBuffer = ceilDiv(index.toBigInt(), RAY);
  return {
    ...inputs,
    limits: { ...common, collateralLiquidity, debtRoundingBuffer },
  };
}
