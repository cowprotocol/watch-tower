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
import {
  cached,
  checkDeadline,
  readV4Portfolio,
  reserveBatches,
} from "./portfolio";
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
  pairId: string;
  v3Totals?: {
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
    collateralReserveId: string;
    debtReserveId: string;
  };
};

/** V3 addresses and V4 reserve IDs both occupy full ABI words in the Protector's pair hash. */
export function aavePairId(
  market: string,
  collateral: ethers.BigNumberish,
  debt: ethers.BigNumberish
) {
  return ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(
      ["address", "uint256", "uint256"],
      [market, collateral, debt]
    )
  );
}

/** V3 sets both reserve IDs to zero. A valid V4 pair always has two distinct IDs. */
export function configuredPairId(config: ProtectorInputs["config"]) {
  const { market, collateralReserveId: sell, debtReserveId: buy } = config;
  return sell.isZero() && buy.isZero()
    ? aavePairId(market, config.collateralToken, config.debtToken)
    : aavePairId(market, sell, buy);
}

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

/** Reuse Pool reads even when the flash lender and the borrower's market are the same. */
function poolReads(pool: AaveV3Pool, blockTag: number, deadline: number) {
  const flags = cached(async (asset: string) =>
    (await pool.getConfiguration(asset, { blockTag })).data.toBigInt()
  );
  const liquidity = cached((asset: string) =>
    poolLiquidity(pool, asset, blockTag, deadline)
  );
  return { pool, flags, liquidity };
}

/** If any collateral has zero LTV, Aave only lets the borrower move that collateral while debt remains. */
async function zeroLtvCollateral(
  { pool, flags }: ReturnType<typeof poolReads>,
  borrower: string,
  blockTag: number,
  deadline: number
) {
  const { data } = await pool.getUserConfiguration(borrower, { blockTag });
  // Each reserve uses two bits. The high bit marks collateral.
  const ids: number[] = [];
  for (let bits = data.toBigInt(), id = 0; bits; bits >>= 2n, id++)
    if (bits & 2n) ids.push(id);
  if (ids.length < 2) return new Set<string>();
  const zeroLtv = new Set<string>();
  await reserveBatches(ids, deadline, async (id) => {
    const token = await pool.getReserveAddressById(id, { blockTag });
    checkDeadline(deadline);
    if (((await flags(token)) & 0xffffn) === 0n) zeroLtv.add(token);
  });
  return zeroLtv;
}

/** Recover adjusted collateral from the Pool's health factor. Its average threshold loses precision. */
async function readV3Portfolio(
  market: ReturnType<typeof poolReads>,
  borrower: string,
  blockTag: number,
  deadline: number
) {
  const { pool, liquidity } = market;
  const [{ totalDebtBase, healthFactor }, zeroLtv] = await Promise.all([
    pool.getUserAccountData(borrower, { blockTag }),
    zeroLtvCollateral(market, borrower, blockTag, deadline),
  ]);
  const debt = totalDebtBase.toBigInt();
  // V3 rounds the WAD division half up, then floors the division by 10,000. Invert both for a lower bound.
  const numerator = healthFactor.toBigInt() * debt * BPS - debt / 2n;
  const weighted = numerator > 0n ? ceilDiv(numerator, 10n ** 18n) : 0n;
  const debtIndex = cached((token: string) =>
    pool.getReserveNormalizedVariableDebt(token, { blockTag })
  );

  return async (inputs: ProtectorInputs) => {
    const {
      position,
      config: { collateralToken, debtToken },
    } = inputs;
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
    checkDeadline(deadline);
    // A fixed BUY cannot guarantee that it clears interest accrued before settlement.
    // While any zero-LTV collateral is enabled, only count withdrawals of those assets.
    const canWithdraw = zeroLtv.size === 0 || zeroLtv.has(collateralToken);
    const [collateralLiquidity, index] = await Promise.all([
      canWithdraw ? liquidity(collateralToken) : 0n,
      debtIndex(debtToken),
    ]);
    if (index.isZero())
      throw new AaveInputError(AaveInputIssue.InvalidDebtIndex);
    return {
      collateralLiquidity,
      // V3 can leave one scaled unit of debt unpaid. The index converts it to debt token base units.
      debtRoundingBuffer: ceilDiv(index.toBigInt(), RAY),
      v3Totals: {
        otherAdjustedCollateral: other > 0n ? other / BPS : 0n,
        otherDebt: debt - selectedDebt,
      },
    };
  };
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

/** Load shared data only after the first eligible pair. Each poll owns its own block and caches. */
async function readMarket(
  protector: AavePositionProtector,
  first: ProtectorInputs,
  blockTag: number,
  deployment: AaveDeployment | undefined,
  deadline: number
) {
  const version = await verifiedVersion(protector, blockTag, deployment);
  checkDeadline(deadline);
  const borrower = await protector.borrower({ blockTag });
  const { provider } = protector;
  const { market } = first.config;
  const pool = (address: string) =>
    poolReads(
      AaveV3Pool__factory.connect(address, provider),
      blockTag,
      deadline
    );
  const lender = pool(first.flashLender);
  checkDeadline(deadline);
  const limits =
    version === AaveVersion.V4
      ? await readV4Portfolio(protector, market, borrower, blockTag, deadline)
      : await readV3Portfolio(
          market === first.flashLender ? lender : pool(market),
          borrower,
          blockTag,
          deadline
        );

  return async (inputs: ProtectorInputs) => {
    const { config } = inputs;
    if (market !== config.market || first.flashLender !== inputs.flashLender)
      throw new AaveInputError(AaveInputIssue.ReservePairChanged);
    checkDeadline(deadline);
    const flags = await lender.flags(config.debtToken);
    const enabled =
      flags & ACTIVE && !(flags & PAUSED) && flags & FLASH_LOANS_ENABLED;
    checkDeadline(deadline);
    const [flashLiquidity, result] = await Promise.all([
      enabled ? lender.liquidity(config.debtToken) : 0n,
      limits(inputs),
    ]);
    const { collateralLiquidity, debtRoundingBuffer, ...balances } = result;
    return {
      ...balances,
      limits: {
        version,
        borrower,
        flashLiquidity,
        collateralLiquidity,
        debtRoundingBuffer,
      },
    };
  };
}

/** A saved order needs just its signed pair. Only new orders need the full priority list. */
export async function readAavePairs(
  protector: AavePositionProtector,
  blockTag: number,
  deployment?: AaveDeployment,
  deadline = Date.now() + AAVE_REQUEST_TIMEOUT_MS,
  savedPair?: string
) {
  checkDeadline(deadline);
  const pairIds = savedPair
    ? [savedPair]
    : await protector.pairIds({ blockTag });
  let market: ReturnType<typeof readMarket> | undefined;
  const read = cached(async (pairId: string): Promise<AaveQuoteInputs> => {
    checkDeadline(deadline);
    const inputs = await protector.quoteInputs(pairId, { blockTag });
    if (
      inputs.config.market !== ethers.constants.AddressZero &&
      configuredPairId(inputs.config) !== pairId
    )
      throw new AaveInputError(AaveInputIssue.ReservePairChanged);
    if (!needsQuote(inputs)) return { ...inputs, pairId };
    checkDeadline(deadline);
    market ??= readMarket(protector, inputs, blockTag, deployment, deadline);
    const limits = await market;
    return { ...inputs, pairId, ...(await limits(inputs)) };
  });
  return { pairIds, read };
}
