import { abi as erc20Abi } from "@cowprotocol/contracts/lib/contracts/IERC20.json";
import { BigNumber, Contract, ethers } from "ethers";
import {
  type AavePositionProtector,
  type AaveV3Pool,
  AaveV3Pool__factory,
} from "../../types";
import { ceilDiv, min } from "./math";
import { AaveInputError, AaveInputIssue } from "./outcome";
import { portfolioLimits } from "./portfolio";
import { AaveVersion } from "./types";

// Bound the time spent scanning V4 reserves for a single quote.
const AAVE_REQUEST_TIMEOUT_MS = 15_000;

// Aave V3 ReserveConfiguration bit masks.
const ACTIVE = 1n << 56n;
const PAUSED = 1n << 60n;
const FLASH_LOANS_ENABLED = 1n << 63n;
const RAY = 10n ** 27n;

/** The version and runtime code hash come from the verified Protector deployment. */
export type AaveDeployment = { version: AaveVersion; codeHash: string };

/** Exact return type of the Protector view, including its config and token units. */
type ProtectorInputs = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>;

/**
 * Snapshot for one block. A healthy position needs no liquidity reads.
 * V4 adds the balances outside the chosen pair to the health factor calculation.
 */
export type AaveQuoteInputs = ProtectorInputs & {
  limits?: {
    version: AaveVersion;
    borrower: string;
    flashLiquidity: bigint;
    collateralLiquidity: bigint;
    /** Maximum debt left by rounding a partial repayment, in debt token units. */
    debtRoundingBuffer: bigint;
  };
  portfolio?: {
    otherAdjustedCollateral: bigint;
    otherDebt: bigint;
    collateralReserveId: string;
    debtReserveId: string;
  };
};

/** Skip liquidity and oracle calls until a live rule needs protection and has collateral. */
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

/** Flash loans have extra reserve flags and a supply cap. */
enum LiquidityUse {
  FlashLoan,
  Withdrawal,
}

/** Return the most the V3 Pool can lend or withdraw, in underlying token units. */
async function poolLiquidity(
  pool: AaveV3Pool,
  asset: string,
  blockTag: number,
  purpose: LiquidityUse
) {
  const at = { blockTag };
  const isFlashLoan = purpose === LiquidityUse.FlashLoan;

  // V3 permits flash loans on frozen reserves, provided the reserve is active, unpaused and flash-enabled.
  if (isFlashLoan) {
    const { data } = await pool.getConfiguration(asset, at);
    const flags = data.toBigInt();
    if (!(flags & ACTIVE) || flags & PAUSED || !(flags & FLASH_LOANS_ENABLED))
      return 0n;
  }

  const aToken = await pool.getReserveAToken(asset, at);
  const underlying = new Contract(asset, erc20Abi, pool.provider);

  // Neither a withdrawal nor a loan can draw more than the actual cash or the Pool's virtual balance.
  // A flash loan is also limited by the reserve's outstanding aToken supply.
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

/**
 * Read the position and its funding limits at the same block. Mixing blocks
 * could pair the debt before a repayment with the collateral left afterwards.
 * Check the Protector bytecode before using the configured V3 or V4 adapter.
 */
export async function readAaveQuoteInputs(
  protector: AavePositionProtector,
  blockTag: number,
  deployment?: AaveDeployment,
  deadline = Date.now() + AAVE_REQUEST_TIMEOUT_MS
): Promise<AaveQuoteInputs> {
  const inputs = await protector.quoteInputs({ blockTag });
  if (!needsQuote(inputs)) return inputs;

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

  // Both versions borrow from a V3 Pool. Withdrawals use the market selected by the Protector.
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

  // V3 withdrawals and debt rounding both use the position Pool, which may differ from the lender.
  const pool = AaveV3Pool__factory.connect(market, provider);
  const [collateralLiquidity, index] = await Promise.all([
    poolLiquidity(pool, collateralToken, blockTag, LiquidityUse.Withdrawal),
    pool.getReserveNormalizedVariableDebt(debtToken, at),
  ]);
  if (index.isZero()) throw new AaveInputError(AaveInputIssue.InvalidDebtIndex);

  // A repayment rounded down by one scaled debt unit may leave this much extra debt.
  const debtRoundingBuffer = ceilDiv(index.toBigInt(), RAY);
  return {
    ...inputs,
    limits: { ...common, collateralLiquidity, debtRoundingBuffer },
  };
}
