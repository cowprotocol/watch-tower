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

/** The Protector's configuration, including the V4 Spoke and the collateral and debt tokens to check. */
type ProtectorConfig = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>["config"];

/** The IDs of the V4 collateral and debt reserves. Several reserves can use the same token. */
type ReservePair = {
  collateralId: BigNumber;
  debtId: BigNumber;
};

/** One reserve's adjusted collateral and debt, both in the oracle's currency. */
type ReserveValue = { adjustedCollateral: bigint; debt: bigint };

/** Checks the reserve IDs and tokens, then returns the withdrawal limit and how many debt tokens one share represents. */
async function pairLimits(
  spoke: AaveV4Spoke,
  config: ProtectorConfig,
  { collateralId, debtId }: ReservePair,
  count: BigNumber,
  blockTag: number
) {
  if (collateralId.eq(debtId) || collateralId.gte(count) || debtId.gte(count))
    throw new AaveInputError(AaveInputIssue.InvalidReserveIds);
  const at = { blockTag };
  const { provider } = spoke;
  const [collateral, debt] = await Promise.all([
    spoke.getReserve(collateralId, at),
    spoke.getReserve(debtId, at),
  ]);
  if (
    collateral.underlying !== config.collateralToken ||
    debt.underlying !== config.debtToken
  )
    throw new AaveInputError(AaveInputIssue.ReservePairChanged);

  // The collateral and debt reserves can use different Hubs.
  const [liquidity, rounding] = await Promise.all([
    AaveV4Hub__factory.connect(collateral.hub, provider).getAssetLiquidity(
      collateral.assetId,
      at
    ),
    // Rounding can leave one debt share unpaid. The Hub gives its value in debt token units.
    AaveV4Hub__factory.connect(debt.hub, provider).previewRestoreByShares(
      debt.assetId,
      1,
      at
    ),
  ]);

  return {
    collateralLiquidity: liquidity.toBigInt(),
    debtRoundingBuffer: rounding.toBigInt(),
  };
}

/** Calculates the value of the collateral and debt this repayment leaves unchanged in one reserve. */
async function reserveValue(
  spoke: AaveV4Spoke,
  oracle: AaveV4Oracle,
  borrower: string,
  pair: ReservePair,
  id: number,
  blockTag: number
): Promise<ReserveValue> {
  const at = { blockTag };
  const [enabled, borrowed] = await spoke.getUserReserveStatus(
    id,
    borrower,
    at
  );
  // If we sell ETH collateral, we still count any ETH debt. If we repay ETH debt, we still count any ETH collateral.
  const includeSupply = enabled && !pair.collateralId.eq(id);
  const includeDebt = borrowed && !pair.debtId.eq(id);
  const value = { adjustedCollateral: 0n, debt: 0n };
  if (!includeSupply && !includeDebt) return value;

  const [reserve, oraclePrice] = await Promise.all([
    spoke.getReserve(id, at),
    oracle.getReservePrice(id, at),
  ]);
  const unit = 10n ** BigInt(reserve.decimals);
  const price = oraclePrice.toBigInt();
  if (price <= 0n) throw new AaveInputError(AaveInputIssue.InvalidReservePrice);

  // Rounding collateral down and debt up avoids overstating the health factor.
  if (includeSupply) {
    // A withdrawal refreshes the collateral factor to the reserve's current value.
    const [supplied, { collateralFactor }] = await Promise.all([
      spoke.getUserSuppliedAssets(id, borrower, at),
      spoke.getDynamicReserveConfig(id, reserve.dynamicConfigKey, at),
    ]);
    const suppliedValue = (supplied.toBigInt() * price) / unit;
    value.adjustedCollateral = (suppliedValue * BigInt(collateralFactor)) / BPS;
  }
  if (includeDebt) {
    const owing = await spoke.getUserTotalDebt(id, borrower, at);
    value.debt = ceilDiv(owing.toBigInt() * price, unit);
  }
  return value;
}

/** Returns the V4 withdrawal and rounding limits, the selected reserve IDs and the totals for balances the trade leaves unchanged. */
export async function portfolioLimits(
  protector: AavePositionProtector,
  config: ProtectorConfig,
  borrower: string,
  blockTag: number,
  deadline: number
) {
  const at = { blockTag };
  const { provider } = protector;
  const spoke = AaveV4Spoke__factory.connect(config.market, provider);
  const [collateralId, debtId, count, oracleAddress] = await Promise.all([
    protector.collateralReserveId(at),
    protector.debtReserveId(at),
    spoke.getReserveCount(at),
    spoke.ORACLE(at),
  ]);

  const pair = { collateralId, debtId };
  const limits = await pairLimits(spoke, config, pair, count, blockTag);
  const oracle = AaveV4Oracle__factory.connect(oracleAddress, provider);
  let otherAdjustedCollateral = 0n;
  let otherDebt = 0n;

  const length = count.toNumber();
  // Check the deadline before each batch of eight reserves. A partial total could miss debt.
  for (let start = 0; start < length; start += RESERVE_BATCH_SIZE) {
    if (Date.now() >= deadline)
      throw new AaveInputError(AaveInputIssue.PortfolioTimeout);
    const size = Math.min(RESERVE_BATCH_SIZE, length - start);
    const values = await Promise.all(
      Array.from({ length: size }, (_, offset) =>
        reserveValue(spoke, oracle, borrower, pair, start + offset, blockTag)
      )
    );
    for (const value of values) {
      otherAdjustedCollateral += value.adjustedCollateral;
      otherDebt += value.debt;
    }
  }

  return {
    ...limits,
    portfolio: {
      collateralReserveId: collateralId.toString(),
      debtReserveId: debtId.toString(),
      otherAdjustedCollateral,
      otherDebt,
    },
  };
}
