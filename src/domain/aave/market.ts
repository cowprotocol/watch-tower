import { abi as erc20Abi } from "@cowprotocol/contracts/lib/contracts/IERC20.json";
import { BigNumber, Contract, ethers } from "ethers";
import {
  type AavePositionProtector,
  type AaveV3Pool,
  AaveV3Pool__factory,
} from "../../types";
import { BPS, ceilDiv, min } from "./math";
import { AaveInputError, AaveInputIssue } from "./outcome";
import { AAVE_REQUEST_TIMEOUT_MS } from "./request";
import { checkDeadline, readV4Portfolio, reserveBatches } from "./portfolio";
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

/** Keep named fields from the decoded tuple, plus limits and balances for the selected pair. */
export type AaveQuoteInputs = Omit<ProtectorInputs, keyof unknown[]> & {
  v3Totals?: {
    fullRepaymentOnly?: boolean;
    otherAdjustedCollateral: bigint;
    otherDebt: bigint;
  };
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
  blockTag: number,
  deadline: number
) {
  const at = { blockTag };
  const aTokenAddress = await pool.getReserveAToken(asset, at);
  const aToken = new Contract(aTokenAddress, erc20Abi, pool.provider);
  const underlying = new Contract(asset, erc20Abi, pool.provider);

  checkDeadline(deadline);
  const [cash, virtualBalance, supply]: BigNumber[] = await Promise.all([
    underlying.balanceOf(aTokenAddress, at),
    pool.getVirtualUnderlyingBalance(asset, at),
    aToken.totalSupply(at),
  ]);
  const available = min(cash.toBigInt(), virtualBalance.toBigInt());
  return min(available, supply.toBigInt());
}

/** Share the same promise for each reserve during this poll. */
function cached<T>(read: (key: string) => Promise<T>) {
  const cache = new Map<string, Promise<T>>();
  return (key: string) => {
    const result = cache.get(key) ?? read(key);
    cache.set(key, result);
    return result;
  };
}

/** Reuse Pool reads even when the flash lender and the borrower's market are the same. */
function poolReads(pool: AaveV3Pool, blockTag: number, deadline: number) {
  const flags = cached(async (asset) =>
    (await pool.getConfiguration(asset, { blockTag })).data.toBigInt()
  );
  const liquidity = cached((asset) =>
    poolLiquidity(pool, asset, blockTag, deadline)
  );
  const flashLiquidity = cached(async (asset) => {
    const config = await flags(asset);
    checkDeadline(deadline);
    return config & ACTIVE && !(config & PAUSED) && config & FLASH_LOANS_ENABLED
      ? liquidity(asset)
      : 0n;
  });
  return { pool, flags, liquidity, flashLiquidity, blockTag, deadline };
}

/** If any collateral has zero LTV, Aave only lets the borrower move that collateral while debt remains. */
async function zeroLtvCollateral(
  { pool, flags, blockTag, deadline }: ReturnType<typeof poolReads>,
  borrower: string
) {
  const { data } = await pool.getUserConfiguration(borrower, { blockTag });
  // Each reserve uses two bits. The high bit marks collateral.
  const ids: number[] = [];
  const zeroLtv = new Set<string>();
  let debts = 0;
  for (let bits = data.toBigInt(), id = 0; bits; bits >>= 2n, id++) {
    if (bits & 1n) debts++;
    if (bits & 2n) ids.push(id);
  }
  if (ids.length < 2) return { zeroLtv, debts };
  await reserveBatches(ids, deadline, async (id) => {
    const token = await pool.getReserveAddressById(id, { blockTag });
    checkDeadline(deadline);
    if (((await flags(token)) & 0xffffn) === 0n) zeroLtv.add(token);
  });
  return { zeroLtv, debts };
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

/** Reads the borrower's position. If a quote is needed, it reads the market limits at the same block. */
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
  checkDeadline(deadline);
  const market = readMarket(protector, inputs, blockTag, version, deadline);
  if (version === AaveVersion.V3) return readLimits(inputs, await market);

  const [data, collateralReserveId, debtReserveId] = await Promise.all([
    market,
    protector.collateralReserveId({ blockTag }),
    protector.debtReserveId({ blockTag }),
  ]);
  return readLimits(inputs, data, { collateralReserveId, debtReserveId });
}

/** Load shared data only after the first eligible pair. Each poll owns its own block and caches. */
async function readMarket(
  protector: AavePositionProtector,
  first: AaveQuoteInputs,
  blockTag: number,
  version: AaveVersion,
  deadline: number
) {
  const borrower = await protector.borrower({ blockTag });

  const { market } = first.config;
  const pool = (address: string) =>
    poolReads(
      AaveV3Pool__factory.connect(address, protector.provider),
      blockTag,
      deadline
    );
  const lender = pool(first.flashLender);
  checkDeadline(deadline);
  const shared = { borrower, lender, deadline };
  // Start the first pair's cached lender check alongside the market reads.
  const debtToken = first.config.debtToken;
  if (version === AaveVersion.V4) {
    const [portfolio] = await Promise.all([
      readV4Portfolio(protector, market, borrower, blockTag, deadline),
      lender.flashLiquidity(debtToken),
    ]);
    return { ...shared, version, portfolio } as const;
  }

  // The Pool's average threshold loses precision. Recover adjusted collateral from the health factor.
  const source = market === first.flashLender ? lender : pool(market);
  const { pool: v3, liquidity } = source;
  const index = cached((token) =>
    v3.getReserveNormalizedVariableDebt(token, { blockTag })
  );
  const [{ totalDebtBase, healthFactor }, collateralConfig] = await Promise.all(
    [
      v3.getUserAccountData(borrower, { blockTag }),
      zeroLtvCollateral(source, borrower),
      lender.flags(debtToken),
      index(debtToken),
    ]
  );
  const debt = totalDebtBase.toBigInt();
  // V3 rounds the WAD division half up, then floors the division by 10,000. Invert both for a lower bound.
  const numerator = healthFactor.toBigInt() * debt * BPS - debt / 2n;
  const weighted = numerator > 0n ? ceilDiv(numerator, 10n ** 18n) : 0n;
  const account = { debt, weighted, ...collateralConfig, healthFactor };
  return { ...shared, version, account, index, liquidity } as const;
}

/** Apply the selected pair to the same verified market and lender throughout a poll. */
async function readLimits(
  inputs: AaveQuoteInputs,
  shared: Awaited<ReturnType<typeof readMarket>>,
  pair?: { collateralReserveId: BigNumber; debtReserveId: BigNumber }
): Promise<AaveQuoteInputs> {
  const { version, borrower, lender, deadline } = shared;
  const { collateralToken, debtToken } = inputs.config;
  if (inputs.flashLender !== lender.pool.address)
    throw new AaveInputError(AaveInputIssue.ReservePairChanged);
  checkDeadline(deadline);
  if (version === AaveVersion.V4) {
    if (!pair) throw new AaveInputError(AaveInputIssue.InvalidReserveIds);
    const [flashLiquidity, { portfolio, ...limits }] = await Promise.all([
      lender.flashLiquidity(debtToken),
      shared.portfolio({ ...pair, collateralToken, debtToken }),
    ]);
    return {
      ...inputs,
      limits: { version, borrower, flashLiquidity, ...limits },
      portfolio,
    };
  }

  const { position } = inputs;
  const { weighted, debt, zeroLtv, debts, healthFactor } = shared.account;
  const collateral =
    (position.collateralBalance.toBigInt() *
      inputs.collateralOraclePrice.toBigInt()) /
    10n ** BigInt(inputs.collateralDecimals);
  const selectedDebt = ceilDiv(
    position.debt.toBigInt() * inputs.debtOraclePrice.toBigInt(),
    10n ** BigInt(inputs.debtDecimals)
  );
  if (debt < selectedDebt || !healthFactor.eq(position.healthFactor))
    throw new AaveInputError(AaveInputIssue.ReservePairChanged);
  const other = weighted - collateral * BigInt(position.collateralFactorBps);
  const canWithdraw = zeroLtv.size === 0 || zeroLtv.has(collateralToken);
  const fullRepaymentOnly =
    !canWithdraw && debts === 1 && debt === selectedDebt;
  const [flashLiquidity, collateralLiquidity, index] = await Promise.all([
    lender.flashLiquidity(debtToken),
    canWithdraw || fullRepaymentOnly ? shared.liquidity(collateralToken) : 0n,
    shared.index(debtToken),
  ]);
  if (index.isZero()) throw new AaveInputError(AaveInputIssue.InvalidDebtIndex);

  // V3 can leave one scaled unit of debt unpaid. The index converts it to debt token base units.
  const debtRoundingBuffer = ceilDiv(index.toBigInt(), RAY);
  return {
    ...inputs,
    v3Totals: {
      ...(fullRepaymentOnly && { fullRepaymentOnly }),
      otherAdjustedCollateral: other > 0n ? other / BPS : 0n,
      otherDebt: debt - selectedDebt,
    },
    limits: {
      version,
      borrower,
      flashLiquidity,
      collateralLiquidity,
      debtRoundingBuffer,
    },
  };
}
