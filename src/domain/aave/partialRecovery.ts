import { extractOrderUidParams } from "@cowprotocol/contracts";
import { constants } from "ethers";
import {
  AavePositionProtector__factory,
  GPv2Settlement__factory,
  type AaveOrderAttempt,
} from "../../types";
import { GPV2SETTLEMENT, withTimeout } from "../../utils";
import type { RecoveryContext } from "./recovery";
import { aaveRequestTimeout } from "./quote";

export async function readPartialStatus(
  {
    owner,
    context,
    blockNumber,
    blockTimestamp,
    readInputs,
    deadline,
  }: RecoveryContext,
  { uid, terms, validTo }: AaveOrderAttempt,
  partial: NonNullable<AaveOrderAttempt["terms"]["partial"]>
) {
  const { partialGeneration } = await readInputs();
  if (partialGeneration === undefined) return "unverified";

  const protector = AavePositionProtector__factory.connect(
    owner,
    context.provider
  );
  const settlement = GPv2Settlement__factory.connect(
    GPV2SETTLEMENT,
    context.provider
  );
  const at = { blockTag: blockNumber };
  const { orderDigest } = extractOrderUidParams(uid);
  const [progress, filled] = await withTimeout(
    Promise.all([
      protector.partialProgress(orderDigest, at),
      settlement.filledAmount(uid, at),
    ]),
    aaveRequestTimeout(deadline),
    "Aave partial progress"
  );

  // Invalidation overwrites the Settlement counter. Expiry permits clearing it.
  const expired = blockTimestamp > validTo;
  const invalidated = filled.eq(constants.MaxUint256);
  if (
    progress.filled.gt(terms.buyAmount) ||
    progress.collateralSpent.gt(terms.sellAmount) ||
    (!invalidated &&
      !(expired && filled.isZero()) &&
      !filled.eq(progress.filled))
  )
    return "unverified";

  partial.filled = progress.filled.toString();
  partial.spent = progress.collateralSpent.toString();
  if (
    progress.closed ||
    invalidated ||
    partialGeneration !== partial.generation ||
    (expired && !progress.filled.isZero())
  )
    return "closed";
  return progress.filled.isZero() ? "unfilled" : "filled";
}
