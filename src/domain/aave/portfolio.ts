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

/** Cache reads within a single market at one block, including requests still in flight. */
export function cached<K, T>(read: (key: K) => Promise<T>) {
  const reads = new Map<K, Promise<T>>();
  return (key: K) => {
    let result = reads.get(key);
    if (!result) {
      result = read(key);
      reads.set(key, result);
    }
    return result;
  };
}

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
    values.push(
      ...(await Promise.all(ids.slice(i, i + RESERVE_BATCH_SIZE).map(read)))
    );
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
) {
  const at = { blockTag };
  const [enabled, borrowed] = await spoke.getUserReserveStatus(
    id,
    borrower,
    at
  );
  if (!enabled && !borrowed) return;
  checkDeadline(deadline);
  const [reserve, oraclePrice] = await Promise.all([
    spoke.getReserve(id, at),
    oracle.getReservePrice(id, at),
  ]);
  const unit = 10n ** BigInt(reserve.decimals);
  const price = oraclePrice.toBigInt();
  if (price <= 0n) throw new AaveInputError(AaveInputIssue.InvalidReservePrice);

  // Rounding collateral down and debt up avoids overstating the health factor.
  let adjustedCollateral = 0n;
  let debt = 0n;
  if (enabled) {
    checkDeadline(deadline);
    // A withdrawal refreshes the collateral factor to the reserve's current value.
    const [supplied, { collateralFactor }] = await Promise.all([
      spoke.getUserSuppliedAssets(id, borrower, at),
      spoke.getDynamicReserveConfig(id, reserve.dynamicConfigKey, at),
    ]);
    const suppliedValue = (supplied.toBigInt() * price) / unit;
    adjustedCollateral = (suppliedValue * BigInt(collateralFactor)) / BPS;
  }
  if (borrowed) {
    checkDeadline(deadline);
    const owing = await spoke.getUserTotalDebt(id, borrower, at);
    debt = ceilDiv(owing.toBigInt() * price, unit);
  }
  const hub = AaveV4Hub__factory.connect(reserve.hub, spoke.provider);
  return {
    adjustedCollateral,
    debt,
    token: reserve.underlying,
    liquidity: () => hub.getAssetLiquidity(reserve.assetId, at),
    rounding: () => hub.previewRestoreByShares(reserve.assetId, 1, at),
  };
}

/** Load the full V4 portfolio once. The chosen pair only changes which sides to subtract. */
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
  const reserves = await reserveBatches(ids, deadline, (id) =>
    reserveValue(spoke, oracle, borrower, id, blockTag, deadline)
  );
  let adjustedCollateral = 0n;
  let debt = 0n;
  for (const reserve of reserves) {
    if (!reserve) continue;
    adjustedCollateral += reserve.adjustedCollateral;
    debt += reserve.debt;
  }

  type Reserve = NonNullable<(typeof reserves)[number]>;
  const liquidity = cached((reserve: Reserve) => reserve.liquidity());
  const rounding = cached((reserve: Reserve) => reserve.rounding());
  return async ({
    config,
  }: Awaited<ReturnType<typeof protector.quoteInputs>>) => {
    const { collateralReserveId: collateralId, debtReserveId: debtId } = config;
    if (collateralId.eq(debtId) || collateralId.gte(count) || debtId.gte(count))
      throw new AaveInputError(AaveInputIssue.InvalidReserveIds);
    const collateral = reserves[collateralId.toNumber()];
    const borrowed = reserves[debtId.toNumber()];
    if (
      collateral?.token !== config.collateralToken ||
      borrowed?.token !== config.debtToken
    )
      throw new AaveInputError(AaveInputIssue.ReservePairChanged);
    checkDeadline(deadline);
    const [cash, buffer] = await Promise.all([
      liquidity(collateral),
      rounding(borrowed),
    ]);
    return {
      collateralLiquidity: cash.toBigInt(),
      debtRoundingBuffer: buffer.toBigInt(),
      portfolio: {
        collateralReserveId: collateralId.toString(),
        debtReserveId: debtId.toString(),
        otherAdjustedCollateral:
          adjustedCollateral - collateral.adjustedCollateral,
        otherDebt: debt - borrowed.debt,
      },
    };
  };
}
