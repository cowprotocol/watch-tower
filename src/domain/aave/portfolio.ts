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

/** Token pair and market selected by the borrower on the Protector. */
type ProtectorConfig = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>["config"];

/** V4 reserve IDs identify the selected balances even if several reserves use the same token. */
type ReservePair = {
  collateralId: BigNumber;
  debtId: BigNumber;
};

/** Values used to calculate the health factor, in the oracle's common currency. */
type ReserveValue = { adjustedCollateral: bigint; debt: bigint };

/** Check the selected assets, then read the withdrawal cap and the value of one debt share. */
async function pairLimits(
  spoke: AaveV4Spoke,
  config: ProtectorConfig,
  { collateralId, debtId }: ReservePair,
  count: BigNumber,
  blockTag: number
) {
  // Validate both IDs before using them to read assets or price the chosen pair.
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

  // Each asset uses its own Hub. A single debt share bounds rounding on a partial repayment.
  const [liquidity, rounding] = await Promise.all([
    AaveV4Hub__factory.connect(collateral.hub, provider).getAssetLiquidity(
      collateral.assetId,
      at
    ),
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

/**
 * Value the balances that the proposed trade leaves unchanged. A borrower may
 * both supply and owe the same asset. When selling ETH, for example, skip the
 * selected ETH collateral here but still count any ETH debt.
 */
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

  // Round collateral down and debt up so rounding never improves the projected health factor.
  if (includeSupply) {
    // A withdrawal refreshes the collateral factor to the current configuration.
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

/**
 * A V4 health factor covers the whole account. Return the selected pair's
 * liquidity and rounding limits plus the value of all unchanged balances.
 * The sizing code adds the selected balances back after simulating the trade.
 */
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

  // Limit concurrent calls. An incomplete scan could omit debt, so discard it on timeout.
  const length = count.toNumber();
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
