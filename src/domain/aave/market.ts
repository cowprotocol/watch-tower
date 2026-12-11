import { abi as erc20Abi } from "@cowprotocol/contracts/lib/contracts/IERC20.json";
import { BigNumber, Contract, ethers } from "ethers";
import {
  type AavePositionProtector,
  type AaveV3Pool,
  AaveV3Pool__factory,
} from "../../types";
import { ceilDiv, min } from "./math";
import { AaveInputError } from "./outcome";
import { portfolioLimits } from "./portfolio";

export enum AaveVersion {
  V3 = 3,
  V4 = 4,
}

export const AAVE_REQUEST_TIMEOUT_MS = 15_000;

// Aave V3 ReserveConfiguration bit masks.
const ACTIVE = 1n << 56n;
const PAUSED = 1n << 60n;
const FLASH_LOANS_ENABLED = 1n << 63n;
const RAY = 10n ** 27n;

/** The version and runtime code hash come from the verified Protector deployment. */
export type AaveDeployment = { version: AaveVersion; codeHash: string };
type ProtectorInputs = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>;

export type AaveQuoteInputs = ProtectorInputs & {
  partialGeneration?: string;
  limits?: {
    version: AaveVersion;
    borrower: string;
    flashLiquidity: bigint;
    collateralLiquidity: bigint;
    debtRoundingBuffer: bigint;
  };
  portfolio?: {
    otherAdjustedCollateral: bigint;
    otherDebt: bigint;
    collateralReserveId: string;
    debtReserveId: string;
  };
};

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

async function poolLiquidity(
  pool: AaveV3Pool,
  asset: string,
  blockTag: number,
  purpose: "flashLoan" | "withdrawal"
) {
  const at = { blockTag };
  const isFlashLoan = purpose === "flashLoan";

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

async function readMarketLimits(
  protector: AavePositionProtector,
  inputs: ProtectorInputs,
  version: AaveVersion,
  blockTag: number,
  deadline: number
) {
  const at = { blockTag };
  const provider = protector.provider;
  const borrower = await protector.borrower(at);

  // Both versions borrow from a V3 Pool. Withdrawals use the market selected by the Protector.
  const lender = AaveV3Pool__factory.connect(inputs.flashLender, provider);
  const flashLiquidity = await poolLiquidity(
    lender,
    inputs.config.debtToken,
    blockTag,
    "flashLoan"
  );
  if (version === AaveVersion.V4) {
    const limits = await portfolioLimits(
      protector,
      inputs.config,
      borrower,
      blockTag,
      deadline
    );
    return { borrower, version, flashLiquidity, ...limits };
  }

  const pool = AaveV3Pool__factory.connect(inputs.config.market, provider);
  const [collateralLiquidity, index] = await Promise.all([
    poolLiquidity(pool, inputs.config.collateralToken, blockTag, "withdrawal"),
    pool.getReserveNormalizedVariableDebt(inputs.config.debtToken, at),
  ]);
  if (index.isZero()) throw new AaveInputError("Invalid Aave debt index");

  // A repayment rounded down by one scaled debt unit may leave this much extra debt.
  const debtRoundingBuffer = ceilDiv(index.toBigInt(), RAY);
  return {
    borrower,
    version,
    flashLiquidity,
    collateralLiquidity,
    debtRoundingBuffer,
    portfolio: undefined,
  };
}

export async function readAaveQuoteInputs(
  protector: AavePositionProtector,
  blockNumber: number,
  deployment?: AaveDeployment,
  deadline = Date.now() + AAVE_REQUEST_TIMEOUT_MS,
  partial = false
): Promise<AaveQuoteInputs> {
  // Healthy or empty positions need no further calls. Pin every subsequent read to this same block.
  const inputs = await protector.quoteInputs({ blockTag: blockNumber });
  const priceable = needsQuote(inputs);
  if (!priceable && !partial) return inputs;

  if (
    !deployment ||
    (deployment.version !== AaveVersion.V3 &&
      deployment.version !== AaveVersion.V4)
  )
    throw new AaveInputError("Missing verified Aave deployment");
  const code = await protector.provider.getCode(protector.address, blockNumber);
  if (code === "0x" || ethers.utils.keccak256(code) !== deployment.codeHash)
    throw new AaveInputError(
      "Aave Protector code differs from the verified deployment"
    );

  // Even a healthy position can have a live partial parent above its original trigger.
  const partialGeneration = partial
    ? (
        await protector.registrationGeneration({ blockTag: blockNumber })
      ).toString()
    : undefined;
  if (!priceable) return { ...inputs, partialGeneration };

  const { portfolio, ...limits } = await readMarketLimits(
    protector,
    inputs,
    deployment.version,
    blockNumber,
    deadline
  );
  return { ...inputs, limits, portfolio, partialGeneration };
}
