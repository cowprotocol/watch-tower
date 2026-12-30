import type { BigNumber } from "ethers";
import {
  type AavePositionProtector,
  type AaveV4Spoke,
  type AaveV4Oracle,
  AaveV4Hub__factory,
  AaveV4Oracle__factory,
  AaveV4Spoke__factory,
} from "../../types";
import { BPS, ceilDiv } from "./math";
import { AaveInputError, AaveInputIssue } from "./outcome";

const RESERVE_BATCH_SIZE = 8;

/** The IDs of the V4 collateral and debt reserves. Several reserves can use the same token. */
type ReservePair = {
  collateralReserveId: BigNumber;
  debtReserveId: BigNumber;
  collateralToken: string;
  debtToken: string;
};

/** Value each active reserve once and reuse its Hub reads across pairs. */
type ReserveValue = {
  adjustedCollateral: bigint;
  debt: bigint;
  zeroRiskValue?: bigint;
  inactiveDebt?: boolean;
  reserve?: Awaited<ReturnType<AaveV4Spoke["getReserve"]>>;
  liquidity?: Promise<BigNumber>;
  rounding?: Promise<BigNumber>;
};

/** Checks the reserve IDs and tokens, then returns the withdrawal limit and how many debt tokens one share represents. */
async function pairLimits(
  spoke: AaveV4Spoke,
  config: ReservePair,
  values: ReserveValue[],
  totals: ReserveValue,
  blockTag: number,
  borrowAllowance?: bigint
) {
  const { collateralReserveId: collateralId, debtReserveId: debtId } = config;
  const count = values.length;
  if (collateralId.eq(debtId) || collateralId.gte(count) || debtId.gte(count))
    throw new AaveInputError(AaveInputIssue.InvalidReserveIds);
  const at = { blockTag };
  const { provider } = spoke;
  const supply = values[collateralId.toNumber()];
  const loan = values[debtId.toNumber()];
  const { reserve: collateral } = supply;
  const { reserve: debt } = loan;
  if (
    collateral?.underlying !== config.collateralToken ||
    debt?.underlying !== config.debtToken
  )
    throw new AaveInputError(AaveInputIssue.ReservePairChanged);

  const collateralHub = AaveV4Hub__factory.connect(collateral.hub, provider);
  const debtHub = AaveV4Hub__factory.connect(debt.hub, provider);
  const buying = borrowAllowance !== undefined;
  const [liquidity, rounding, creditBuffer] = await Promise.all([
    buying
      ? debtHub.getAssetLiquidity(debt.assetId, at)
      : (supply.liquidity ??= collateralHub.getAssetLiquidity(
          collateral.assetId,
          at
        )),
    (loan.rounding ??= debtHub.previewRestoreByShares(debt.assetId, 1, at)),
    buying
      ? collateralHub.previewAddByShares(collateral.assetId, 1, at)
      : undefined,
  ]);

  return {
    ...(buying &&
      creditBuffer && {
        leverage: {
          allowance: borrowAllowance,
          liquidity: liquidity.toBigInt(),
          adjustedCollateral: totals.adjustedCollateral,
          supplyBuffer: creditBuffer.toBigInt(),
        },
      }),
    collateralLiquidity: buying ? 0n : liquidity.toBigInt(),
    debtRoundingBuffer: rounding.toBigInt(),
    portfolio: {
      collateralReserveId: collateralId.toString(),
      debtReserveId: debtId.toString(),
      otherAdjustedCollateral:
        totals.adjustedCollateral - supply.adjustedCollateral,
      otherDebt: totals.debt - loan.debt,
      ...(totals.inactiveDebt && {
        zeroRiskCover: {
          other: (totals.zeroRiskValue ?? 0n) - (supply.zeroRiskValue ?? 0n),
          selected: collateral.collateralRisk === 0,
        },
      }),
    },
  };
}

/** Stop issuing RPCs once this poll runs out of time. */
export function checkDeadline(deadline: number) {
  if (Date.now() >= deadline)
    throw new AaveInputError(AaveInputIssue.PortfolioTimeout);
}

/** Process a bounded number of reserves per batch. Never use a partial portfolio. */
export async function reserveBatches<T>(
  ids: number[],
  deadline: number,
  read: (id: number) => Promise<T>
) {
  const values: T[] = [];
  for (let i = 0; i < ids.length; i += RESERVE_BATCH_SIZE) {
    checkDeadline(deadline);
    const batch = ids.slice(i, i + RESERVE_BATCH_SIZE);
    values.push(...(await Promise.all(batch.map(read))));
  }
  return values;
}

/** Value each side independently. A selected collateral reserve may also hold debt. */
async function reserveValue(
  spoke: AaveV4Spoke,
  oracle: AaveV4Oracle,
  borrower: string,
  id: number,
  blockTag: number,
  deadline: number
): Promise<ReserveValue> {
  const at = { blockTag };
  const [includeSupply, includeDebt] = await spoke.getUserReserveStatus(
    id,
    borrower,
    at
  );
  const value: ReserveValue = { adjustedCollateral: 0n, debt: 0n };
  if (!includeSupply && !includeDebt) return value;

  checkDeadline(deadline);
  const [reserve, oraclePrice] = await Promise.all([
    spoke.getReserve(id, at),
    oracle.getReservePrice(id, at),
  ]);
  value.reserve = reserve;
  const unit = 10n ** BigInt(reserve.decimals);
  const price = oraclePrice.toBigInt();
  if (price <= 0n) throw new AaveInputError(AaveInputIssue.InvalidReservePrice);

  // Rounding collateral down and debt up avoids overstating the health factor.
  if (includeSupply) {
    checkDeadline(deadline);
    // A withdrawal refreshes the collateral factor to the reserve's current value.
    const [supplied, { collateralFactor }] = await Promise.all([
      spoke.getUserSuppliedAssets(id, borrower, at),
      spoke.getDynamicReserveConfig(id, reserve.dynamicConfigKey, at),
    ]);
    const suppliedValue = (supplied.toBigInt() * price) / unit;
    if (collateralFactor > 0 && reserve.collateralRisk === 0)
      value.zeroRiskValue = suppliedValue;
    value.adjustedCollateral = (suppliedValue * BigInt(collateralFactor)) / BPS;
  }
  if (includeDebt) {
    checkDeadline(deadline);
    const hub = AaveV4Hub__factory.connect(reserve.hub, spoke.provider);
    const [owing, config] = await Promise.all([
      spoke.getUserTotalDebt(id, borrower, at),
      hub.getSpokeConfig(reserve.assetId, spoke.address, at),
    ]);
    value.inactiveDebt = !config.active && !owing.isZero();
    value.debt = ceilDiv(owing.toBigInt() * price, unit);
  }
  return value;
}

/** Build one V4 snapshot for the poll. Subtract only the selected side of each reserve. */
export async function readV4Portfolio(
  protector: AavePositionProtector,
  market: string,
  borrower: string,
  blockTag: number,
  deadline: number
) {
  const at = { blockTag };
  const { provider } = protector;
  const spoke = AaveV4Spoke__factory.connect(market, provider);
  const [count, oracleAddress] = await Promise.all([
    spoke.getReserveCount(at),
    spoke.ORACLE(at),
  ]);

  const oracle = AaveV4Oracle__factory.connect(oracleAddress, provider);
  const ids = Array.from({ length: count.toNumber() }, (_, id) => id);
  const values = await reserveBatches(ids, deadline, (id) =>
    reserveValue(spoke, oracle, borrower, id, blockTag, deadline)
  );
  const totals = {
    adjustedCollateral: 0n,
    debt: 0n,
    zeroRiskValue: 0n,
    inactiveDebt: false,
  };
  for (const value of values) {
    totals.adjustedCollateral += value.adjustedCollateral;
    totals.debt += value.debt;
    totals.zeroRiskValue += value.zeroRiskValue ?? 0n;
    if (value.inactiveDebt) totals.inactiveDebt = true;
  }
  if (totals.inactiveDebt) {
    checkDeadline(deadline);
    if (!(await spoke.getUserLastRiskPremium(borrower, at)).isZero())
      throw new AaveInputError(AaveInputIssue.InactiveDebtSpoke);
  }

  return (pair: ReservePair, borrowAllowance?: bigint) =>
    pairLimits(spoke, pair, values, totals, blockTag, borrowAllowance);
}
