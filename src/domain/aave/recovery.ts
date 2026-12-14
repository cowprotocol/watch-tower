import type { Order } from "@cowprotocol/contracts";
import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import type { ChainContext } from "../../services";
import {
  type ConditionalOrder,
  AavePositionProtector__factory,
} from "../../types";
import { getLogger, metrics } from "../../utils";
import { pollTrackedOrder, recordOutcome, retry } from "./orderAttempt";
import type { AaveQuoteInputs } from "./market";
import { matchesSavedOrder, savedTermsFit, validSignature } from "./savedOrder";
import { readSettlement } from "./settlement";
import { AttemptState } from "./types";

/**
 * Inputs for reconciling a saved order. Load the borrower position only if the order can
 * still be resent or needs a fresh eligibility check.
 */
export type RecoveryContext = {
  context: ChainContext;
  owner: string;
  rule: ConditionalOrder;
  blockNumber: number;
  blockTimestamp: number;
  deadline: number;
  computeUid: (order: Order) => string;
  metricLabels: string[];
  readInputs: () => Promise<AaveQuoteInputs>;
};

/** Orderbook acceptance and onchain execution are separate. Resolve both for the same UID. */
export async function recoverOrder(
  poll: RecoveryContext
): Promise<PollResultErrors> {
  const { context, owner, rule, blockTimestamp, blockNumber } = poll;
  const state = rule.aave;
  if (!state?.attempt) return retry("The Aave attempt was cleared");
  const previous = state.attempt;
  const log = getLogger({
    name: "aaveProtection",
    chainId: context.chainId,
    blockNumber,
  });

  // A timed-out submission may already have traded. Check Settlement before retrying it.
  const progress = previous.terms.partial
    ? await readSettlement(poll, previous)
    : undefined;
  if (previous.terms.partial && !progress)
    return retry("Checking the next page of Aave settlement history");
  if (progress && (!progress.filled.isZero() || progress.invalidated)) {
    if (progress.filled.gt(previous.terms.buyAmount))
      return retry("Aave settlement exceeds the signed BUY");

    // The same UID can trade again if the position returns to the trigger before expiry.
    if (
      !progress.invalidated &&
      progress.filled.lt(previous.terms.buyAmount) &&
      blockTimestamp < previous.validTo
    ) {
      recordOutcome(state, previous, AttemptState.Accepted);
      return retry(`Tracking partially filled Aave order ${previous.uid}`);
    }
    delete state.attempt;
    delete state.previousMiss;
    return retry(`Aave order ${previous.uid} closed. Check the config again.`);
  }

  // A missing Orderbook entry permits a resend only after rechecking the
  // original payload and the current registration at this block.
  const registrationTx = rule.tx;
  const result = await pollTrackedOrder(poll, async (payload) => {
    if (rule.tx !== registrationTx) return false;
    const inputs = await poll.readInputs();
    if (
      !inputs.needsProtection ||
      !savedTermsFit(inputs, previous) ||
      !matchesSavedOrder(owner, previous, payload, inputs, poll.computeUid)
    )
      return false;

    const protector = AavePositionProtector__factory.connect(
      owner,
      context.provider
    );
    return (
      (await validSignature(
        protector,
        previous.uid,
        payload.signature,
        blockNumber,
        poll.deadline
      )) && rule.tx === registrationTx
    );
  });

  // A POST may have timed out at the Orderbook and still settled before expiry.
  const tracked = state.attempt;
  if (
    tracked.state !== AttemptState.Accepted &&
    blockTimestamp <= tracked.validTo
  )
    return result;
  const evidence = progress ?? (await readSettlement(poll, tracked));
  if (!evidence)
    return retry("Checking the next page of Aave settlement history");

  const filled = !evidence.filled.isZero();
  if (filled || evidence.invalidated) {
    if (filled && !evidence.filled.eq(tracked.terms.buyAmount))
      return retry("Aave settlement amount differs from the saved full BUY");

    delete state.attempt;
    delete state.previousMiss;
    return retry(
      `Aave order ${tracked.uid} ${
        filled ? "filled" : "invalidated"
      }. Check the config again.`
    );
  }

  const inputs = await poll.readInputs();
  if (blockTimestamp <= tracked.validTo) {
    if (!inputs.needsProtection || !inputs.limits)
      return retry(
        "The accepted order cannot execute with the current position, trigger or permissions."
      );
    if (!savedTermsFit(inputs, tracked))
      return retry(
        "The accepted order no longer meets the position target or trade limits. Waiting for the same UID to fill or expire."
      );
    return retry(`Tracking accepted Aave order ${tracked.uid}`);
  }

  // Count a miss only if this pair still needs protection and there is no
  // settlement for this accepted UID anywhere in its execution window.
  const { terms, uid } = tracked;
  if (
    tracked.state === AttemptState.Accepted &&
    inputs.needsProtection &&
    terms.position.market === inputs.config.market &&
    terms.sellToken === inputs.config.collateralToken &&
    terms.buyToken === inputs.config.debtToken
  ) {
    const previousUid = state.previousMiss;
    log.warn(
      "Aave protection order expired unfilled while protection is needed",
      { owner, uid, previousUid }
    );
    if (previousUid && previousUid !== uid)
      metrics.repeatedAaveMissTimestamp
        .labels(String(context.chainId))
        .setToCurrentTime();
    state.previousMiss = uid;
  } else {
    delete state.previousMiss;
  }
  delete state.attempt;
  return retry("Previous Aave order expired. Check the config again.");
}
