import {
  type AavePositionProtector,
  AaveV4Hub__factory,
  AaveV4Oracle__factory,
  AaveV4Spoke__factory,
  Multicall3__factory,
} from "../../types";
import { MULTICALL3 } from "../../utils/contracts";
import { BPS, ceilDiv } from "./math";
import { AaveInputError } from "./outcome";

const RESERVE_BATCH_SIZE = 8;
const STATUS_BATCH_SIZE = 32;

/** Read other collateral and debt separately, even when both belong to the same reserve. */
export async function portfolioLimits(
  protector: AavePositionProtector,
  config: Awaited<ReturnType<AavePositionProtector["quoteInputs"]>>["config"],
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

  // Validate both IDs before using them to read assets or price the chosen pair.
  if (collateralId.eq(debtId) || collateralId.gte(count) || debtId.gte(count))
    throw new AaveInputError("Invalid Aave reserve IDs");
  const [collateral, debt] = await Promise.all([
    spoke.getReserve(collateralId, at),
    spoke.getReserve(debtId, at),
  ]);
  if (
    collateral.underlying !== config.collateralToken ||
    debt.underlying !== config.debtToken
  )
    throw new AaveInputError("Aave reserve pair changed");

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

  const oracle = AaveV4Oracle__factory.connect(oracleAddress, provider);
  let otherAdjustedCollateral = 0n;
  let otherDebt = 0n;
  async function addReserve(id: number, status: string) {
    const [enabled, borrowed] = spoke.interface.decodeFunctionResult(
      "getUserReserveStatus",
      status
    );
    const addCollateral = enabled && !collateralId.eq(id);
    const addDebt = borrowed && !debtId.eq(id);
    if (!addCollateral && !addDebt) return;

    const [reserve, oraclePrice] = await Promise.all([
      spoke.getReserve(id, at),
      oracle.getReservePrice(id, at),
    ]);
    const unit = 10n ** BigInt(reserve.decimals);
    const price = oraclePrice.toBigInt();
    if (price <= 0n)
      throw new AaveInputError("Invalid Aave portfolio oracle price");

    // A withdrawal refreshes the collateral factor. Round collateral value down and debt value up.
    if (addCollateral) {
      const [supplied, { collateralFactor }] = await Promise.all([
        spoke.getUserSuppliedAssets(id, borrower, at),
        spoke.getDynamicReserveConfig(id, reserve.dynamicConfigKey, at),
      ]);
      const value = (supplied.toBigInt() * price) / unit;
      otherAdjustedCollateral += (value * BigInt(collateralFactor)) / BPS;
    }
    if (addDebt) {
      const owing = await spoke.getUserTotalDebt(id, borrower, at);
      otherDebt += ceilDiv(owing.toBigInt() * price, unit);
    }
  }

  const multicall = Multicall3__factory.connect(MULTICALL3, provider);
  const length = count.toNumber();
  for (let start = 0; start < length; start += STATUS_BATCH_SIZE) {
    if (Date.now() >= deadline)
      throw new AaveInputError("Aave portfolio read budget elapsed");
    const size = Math.min(STATUS_BATCH_SIZE, length - start);
    const calls = Array.from({ length: size }, (_, offset) => ({
      target: spoke.address,
      allowFailure: false,
      value: 0,
      callData: spoke.interface.encodeFunctionData("getUserReserveStatus", [
        start + offset,
        borrower,
      ]),
    }));
    const results = await multicall.callStatic.aggregate3Value(calls, at);
    // A missing reserve could hide debt or collateral from the repayment calculation.
    if (results.length !== size || results.some(({ success }) => !success))
      throw new AaveInputError("Incomplete Aave reserve statuses");

    // Only active reserves need further reads. Bound those RPC calls separately.
    for (let offset = 0; offset < size; offset += RESERVE_BATCH_SIZE) {
      if (Date.now() >= deadline)
        throw new AaveInputError("Aave portfolio read budget elapsed");
      const batch = results.slice(offset, offset + RESERVE_BATCH_SIZE);
      await Promise.all(
        batch.map(({ returnData }, i) =>
          addReserve(start + offset + i, returnData)
        )
      );
    }
  }

  return {
    collateralLiquidity: liquidity.toBigInt(),
    debtRoundingBuffer: rounding.toBigInt(),
    portfolio: {
      collateralReserveId: collateralId.toString(),
      debtReserveId: debtId.toString(),
      otherAdjustedCollateral,
      otherDebt,
    },
  };
}
