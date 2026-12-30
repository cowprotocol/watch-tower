import { abi as erc20Abi } from "@cowprotocol/contracts/lib/contracts/IERC20.json";
import { BigNumber, Contract, ethers } from "ethers";
import {
  type AavePositionProtector,
  type AaveV3PositionProtector,
  type AaveV4PositionProtector,
  type ContextOptions,
  AaveV3PositionProtector__factory,
  AaveV4PositionProtector__factory,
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
export type AaveDeployment = NonNullable<
  ContextOptions["aaveDeployments"]
>[string];

/** The borrower's protection terms, balances, prices and flash loan details returned by the Protector. */
type ProtectorInputs = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>;

/** Keep named fields from the decoded tuple, plus limits and balances for the selected pair. */
export type AaveQuoteInputs = Omit<ProtectorInputs[number], keyof unknown[]> & {
  partiallyFillable?: boolean;
  requestedPrincipal?: bigint;
  config: ProtectorInputs[number]["config"] & { leverageTriggerHF?: BigNumber };
  leverage?: {
    allowance: bigint;
    liquidity: bigint;
    adjustedCollateral: bigint;
    supplyBuffer: bigint;
  };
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

export function needsQuote(inputs: AaveQuoteInputs) {
  const { config, position } = inputs;
  const high = config.leverageTriggerHF;
  if (config.market === ethers.constants.AddressZero) return false;
  if (inputs.needsProtection) return !position.collateralBalance.isZero();
  return (
    !!high &&
    high.gt(config.targetHF) &&
    position.healthFactor.gte(high) &&
    config.expiry > 0 &&
    !position.debt.isZero() &&
    position.collateralFactorBps > 0 &&
    !inputs.collateralOraclePrice.isZero() &&
    !inputs.debtOraclePrice.isZero()
  );
}

export function tradeTokens({
  pair: { collateralToken, debtToken },
  leverage,
}: AaveQuoteInputs) {
  return leverage
    ? { sellToken: debtToken, buyToken: collateralToken }
    : { sellToken: collateralToken, buyToken: debtToken };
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
function cached<T>(read: (key: string, deadline: number) => Promise<T>) {
  const cache = new Map<string, Promise<T>>();
  return (key: string, deadline: number) => {
    const result = cache.get(key) ?? read(key, deadline);
    cache.set(key, result);
    return result;
  };
}

/** Reuse Pool reads even when the flash lender and the borrower's market are the same. */
function poolReads(pool: AaveV3Pool, blockTag: number) {
  const flags = cached(async (asset) =>
    (await pool.getConfiguration(asset, { blockTag })).data.toBigInt()
  );
  const liquidity = cached((asset, deadline) =>
    poolLiquidity(pool, asset, blockTag, deadline)
  );
  const flashLiquidity = cached(async (asset, deadline) => {
    const config = await flags(asset, deadline);
    checkDeadline(deadline);
    return config & ACTIVE && !(config & PAUSED) && config & FLASH_LOANS_ENABLED
      ? liquidity(asset, deadline)
      : 0n;
  });
  return { pool, flags, liquidity, flashLiquidity, blockTag };
}

/** If any collateral has zero LTV, Aave only lets the borrower move that collateral while debt remains. */
async function zeroLtvCollateral(
  { pool, flags, blockTag }: ReturnType<typeof poolReads>,
  borrower: string,
  deadline: number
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
    if (((await flags(token, deadline)) & 0xffffn) === 0n) zeroLtv.add(token);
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

const configAbi = {
  [AaveVersion.V3]: AaveV3PositionProtector__factory.createInterface(),
  [AaveVersion.V4]: AaveV4PositionProtector__factory.createInterface(),
};
type Adapter = AaveV3PositionProtector | AaveV4PositionProtector;
type Config = Awaited<ReturnType<Adapter["getConfig"]>>;

const triggerConfig =
  "tuple(address market, uint32 expiry, uint64 triggerHF, uint64 leverageTriggerHF, uint64 targetHF, uint16 maxOraclePriceDiscountBps)";
const dualProtector = new ethers.utils.Interface([
  "function leveragePosition(address sell, address buy, uint32 validTo) view returns (uint256 debt, uint256 hf, uint256 allowance)",
  `function quoteInputs() view returns (tuple(
    bool needsProtection, ${triggerConfig} config,
    tuple(address collateralToken, address debtToken) pair,
    tuple(uint256 debt, uint16 collateralFactorBps, uint256 allowance, uint256 healthFactor,
          uint256 collateralBalance, uint256 collateralDebitBuffer) position,
    uint256 collateralOraclePrice, uint8 collateralDecimals, uint256 debtOraclePrice,
    uint8 debtDecimals, address flashLender, uint128 flashLoanFeeBps
  )[])`,
]);

/** Read settings and native pairs once. Price each candidate at the same block. */
export async function readAavePairs(
  protector: AavePositionProtector,
  blockTag: number,
  deployment?: AaveDeployment,
  deadline = Date.now() + AAVE_REQUEST_TIMEOUT_MS
) {
  const version = await verifiedVersion(protector, blockTag, deployment);
  const { repayment, partiallyFillable = true } = deployment ?? {};
  const requestedPrincipal = repayment && BigInt(repayment.requestedPrincipal);
  checkDeadline(deadline);
  const { address, provider } = protector;
  const abi = configAbi[version];
  const { outputs } = abi.getFunction("getConfig");
  if (outputs?.length !== 2)
    throw new AaveInputError(AaveInputIssue.UnverifiedDeployment);
  const data = abi.encodeFunctionData("getConfig");
  const encoded = await provider.call({ to: address, data }, blockTag);
  // Each pair adds two words. The header has seven words or eight with leverage.
  const dual =
    ethers.utils.hexDataLength(encoded) % 64 === 0
      ? new Contract(address, dualProtector, provider)
      : undefined;
  const decoded = ethers.utils.defaultAbiCoder.decode(
    [dual ? triggerConfig : outputs[0], outputs[1]],
    encoded
  );
  const settings: Config[0] = decoded[0];
  const pairs: Config[1] = decoded[1];
  let quotes: Promise<ProtectorInputs> | undefined;
  let shared: ReturnType<typeof readMarket> | undefined;
  async function read(
    index: number,
    until = deadline,
    triggerOnly = false
  ): Promise<AaveQuoteInputs> {
    checkDeadline(until);
    quotes ??= (dual ?? protector).quoteInputs({ blockTag });
    const inputs = (await quotes)?.[index];
    const pair = pairs[index];
    if (!pair || !inputs)
      throw new AaveInputError(AaveInputIssue.ReservePairChanged);
    const { collateralToken, debtToken } = inputs.pair;
    if (
      triggerOnly ||
      !needsQuote(inputs) ||
      (dual && inputs.needsProtection && !partiallyFillable)
    )
      return inputs;
    if (
      "collateralToken" in pair &&
      (collateralToken !== pair.collateralToken || debtToken !== pair.debtToken)
    )
      throw new AaveInputError(AaveInputIssue.ReservePairChanged);
    const reserves = "collateralReserveId" in pair ? pair : undefined;
    if (
      repayment &&
      (!inputs.needsProtection ||
        repayment.market.toLowerCase() !== inputs.config.market.toLowerCase() ||
        repayment.collateralToken.toLowerCase() !==
          collateralToken.toLowerCase() ||
        repayment.debtToken.toLowerCase() !== debtToken.toLowerCase() ||
        repayment.debtDecimals !== inputs.debtDecimals ||
        repayment.collateralReserveId !==
          reserves?.collateralReserveId.toString() ||
        repayment.debtReserveId !== reserves?.debtReserveId.toString())
    )
      return inputs;

    let borrowAllowance: bigint | undefined;
    if (!inputs.needsProtection) {
      if (!dual || !reserves || pairs.length !== 1) return inputs;
      checkDeadline(until);
      const [debt, hf, allowance] = await dual.leveragePosition(
        debtToken,
        collateralToken,
        settings.expiry,
        { blockTag }
      );
      if (
        !debt.eq(inputs.position.debt) ||
        !hf.eq(inputs.position.healthFactor) ||
        allowance.isZero() ||
        allowance.eq(ethers.constants.MaxUint256)
      )
        return inputs;
      borrowAllowance = allowance.toBigInt();
    }
    shared ??= readMarket(protector, inputs, blockTag, version, until);
    return readLimits(
      {
        ...inputs,
        partiallyFillable: inputs.needsProtection && partiallyFillable,
        requestedPrincipal,
      },
      await shared,
      until,
      reserves,
      borrowAllowance
    );
  }
  return { market: settings.market, expiry: settings.expiry, pairs, read };
}

/** Load shared data only after the first eligible pair. Each poll owns its own block and caches. */
async function readMarket(
  protector: AavePositionProtector,
  first: AaveQuoteInputs,
  blockTag: number,
  version: AaveVersion,
  deadline: number
) {
  checkDeadline(deadline);
  const borrower = await protector.borrower({ blockTag });

  const { market } = first.config;
  const pool = (address: string) =>
    poolReads(
      AaveV3Pool__factory.connect(address, protector.provider),
      blockTag
    );
  const lender = pool(first.flashLender);
  checkDeadline(deadline);
  const shared = { borrower, lender };
  // Start the first pair's cached lender check alongside the market reads.
  const debtToken = first.pair.debtToken;
  if (version === AaveVersion.V4) {
    const [portfolio] = await Promise.all([
      readV4Portfolio(protector, market, borrower, blockTag, deadline),
      lender.flashLiquidity(debtToken, deadline),
    ]);
    return { ...shared, version, portfolio } as const;
  }

  const source = market === first.flashLender ? lender : pool(market);
  const { pool: v3, liquidity } = source;
  const index = cached((token) =>
    v3.getReserveNormalizedVariableDebt(token, { blockTag })
  );
  const [{ totalDebtBase, healthFactor }, collateralConfig] = await Promise.all(
    [
      v3.getUserAccountData(borrower, { blockTag }),
      zeroLtvCollateral(source, borrower, deadline),
      lender.flags(debtToken, deadline),
      index(debtToken, deadline),
    ]
  );
  const debt = totalDebtBase.toBigInt();
  // The Pool rounds its average threshold. Undo the health factor's rounding to bound weighted collateral from below.
  const numerator = healthFactor.toBigInt() * debt * BPS - debt / 2n;
  const weightedCollateral =
    numerator > 0n ? ceilDiv(numerator, 10n ** 18n) : 0n;
  const account = {
    debt,
    weightedCollateral,
    ...collateralConfig,
    healthFactor,
  };
  return { ...shared, version, account, index, liquidity } as const;
}

/** Apply the selected pair to the same verified market and lender throughout a poll. */
async function readLimits(
  inputs: AaveQuoteInputs,
  shared: Awaited<ReturnType<typeof readMarket>>,
  deadline: number,
  pair?: { collateralReserveId: BigNumber; debtReserveId: BigNumber },
  borrowAllowance?: bigint
): Promise<AaveQuoteInputs> {
  const { version, borrower, lender } = shared;
  const { collateralToken, debtToken } = inputs.pair;
  if (inputs.flashLender !== lender.pool.address)
    throw new AaveInputError(AaveInputIssue.ReservePairChanged);
  checkDeadline(deadline);
  if (version === AaveVersion.V4) {
    if (!pair) throw new AaveInputError(AaveInputIssue.InvalidReserveIds);
    const [flashLiquidity, { portfolio, leverage, ...limits }] =
      await Promise.all([
        lender.flashLiquidity(debtToken, deadline),
        shared.portfolio(
          { ...pair, collateralToken, debtToken },
          borrowAllowance
        ),
      ]);
    return {
      ...inputs,
      limits: { version, borrower, flashLiquidity, ...limits },
      portfolio,
      leverage,
    };
  }

  const { position } = inputs;
  const { weightedCollateral, debt, zeroLtv, debts, healthFactor } =
    shared.account;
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
  const otherWeightedCollateral =
    weightedCollateral - collateral * BigInt(position.collateralFactorBps);
  const canWithdraw = zeroLtv.size === 0 || zeroLtv.has(collateralToken);
  const fullRepaymentOnly =
    !canWithdraw && debts === 1 && debt === selectedDebt;
  const [flashLiquidity, collateralLiquidity, index] = await Promise.all([
    lender.flashLiquidity(debtToken, deadline),
    canWithdraw || fullRepaymentOnly
      ? shared.liquidity(collateralToken, deadline)
      : 0n,
    shared.index(debtToken, deadline),
  ]);
  if (index.isZero()) throw new AaveInputError(AaveInputIssue.InvalidDebtIndex);

  // V3 can leave one scaled unit of debt unpaid. The index converts it to debt token base units.
  const debtRoundingBuffer = ceilDiv(index.toBigInt(), RAY);
  return {
    ...inputs,
    v3Totals: {
      ...(fullRepaymentOnly && { fullRepaymentOnly }),
      otherAdjustedCollateral:
        otherWeightedCollateral > 0n ? otherWeightedCollateral / BPS : 0n,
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
