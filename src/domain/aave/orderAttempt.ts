import { PollResultCode, PollResultErrors } from "@cowprotocol/sdk-composable";
import {
  OrderBookApiError,
  type OrderCreation,
  OrderPostError,
  OrderStatus,
} from "@cowprotocol/sdk-order-book";
import { constants as http } from "node:http2";

import type { ChainContext } from "../../services";
import type { ConditionalOrder } from "../../types";
import {
  metrics,
  remainingRequestTime,
  TimeoutError,
  withTimeout,
} from "../../utils";
import {
  DEFAULT_ORDERBOOK_RETRY_SECONDS,
  orderBookTime,
  retryAfterEpoch,
} from "../orderbook/recovery";
import { aaveErrorReason } from "./outcome";
import { AAVE_REQUEST_TIMEOUT_MS, SINGLE_ORDERBOOK_ATTEMPT } from "./request";
import {
  AttemptState,
  type AaveOrderAttempt,
  type PendingAttempt,
  type AaveRuleState,
} from "./types";

/**
 * The part of a poll needed to save, submit or look up one order. Times onchain are seconds
 * and the request deadline is in milliseconds.
 */
type AttemptPoll = {
  rule: ConditionalOrder;
  blockTimestamp: number;
  deadline: number;
  metricLabels?: string[];
  context: {
    registry: Pick<ChainContext["registry"], "write">;
    orderBookApi: Pick<ChainContext["orderBookApi"], "sendOrder" | "getOrder">;
  };
};

const MIN_ORDER_VALIDITY_SECONDS = 60;
const ORDER_STATUS_GRACE_SECONDS = 30;
const HTTP_TOO_EARLY = 425; // Missing from the pinned Node type declarations.
const errors = OrderPostError.errorType;
const REQUOTE_ERRORS = new Set([
  errors.QUOTE_NOT_FOUND,
  errors.INVALID_QUOTE,
  errors.INSUFFICIENT_VALID_TO,
  errors.INVALID_EIP1271SIGNATURE,
  // Aave supplies collateral and allowance during the settlement callback.
  errors.INSUFFICIENT_BALANCE,
  errors.INSUFFICIENT_ALLOWANCE,
]);

/** Keep the rule active and check again on the next block. */
export function retry(reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_NEXT_BLOCK, reason };
}

/** End this polling step. Recovery still checks Settlement before releasing a tracked order. */
export function stop(reason: string): PollResultErrors {
  return { result: PollResultCode.DONT_TRY_AGAIN, reason };
}

/** Wait until the given Unix time in seconds before polling again. */
export function retryAt(epoch: number, reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_AT_EPOCH, epoch, reason };
}

/** Compare hexadecimal order IDs without relying on the casing used by the API. */
function matchesUid(expected: string, actual: unknown) {
  return (
    typeof actual === "string" &&
    actual.toLowerCase() === expected.toLowerCase()
  );
}

/** Leave enough time for a solver to fill the order and for Watchtower to send it. */
function canPost(validTo: number, blockTimestamp: number, deadline: number) {
  return (
    remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS) > 0 &&
    validTo - orderBookTime(blockTimestamp) > MIN_ORDER_VALIDITY_SECONDS
  );
}

/**
 * Drop the signed payload once a resend is unsafe. Count the first acceptance only, even
 * when later polls confirm it again.
 */
export function recordOutcome(
  aave: AaveRuleState,
  attempt: AaveOrderAttempt,
  state: AttemptState.Accepted | AttemptState.LookupOnly,
  labels?: string[]
) {
  if (
    state === AttemptState.Accepted &&
    attempt.state !== AttemptState.Accepted &&
    labels
  )
    metrics.orderBookDiscreteOrdersTotal.labels(...labels).inc();

  // Only a pending attempt needs its signed payload to repeat the same POST.
  const { uid, validTo, terms, fromBlock } = attempt;
  aave.attempt = { uid, validTo, terms, fromBlock, state };
}

/** A rejection is conclusive only if no earlier submission could have succeeded. */
enum Submission {
  First,
  Resend,
}

/**
 * Send the exact saved request once. A timeout or ambiguous reply leaves the original ID in
 * the registry for the next lookup.
 */
async function postSavedOrder(
  { context, blockTimestamp, metricLabels: labels, deadline }: AttemptPoll,
  aave: AaveRuleState,
  attempt: PendingAttempt,
  kind: Submission
): Promise<PollResultErrors> {
  const { uid, validTo, payload } = attempt;
  /** Record the response category without exposing the signed request in metric labels. */
  function recordError(status: string, type = "Unknown") {
    if (labels)
      metrics.orderBookErrorsTotal.labels(...labels, status, type).inc();
  }

  if (!canPost(validTo, blockTimestamp, deadline)) {
    if (kind === Submission.First) delete aave.attempt;
    return retry(
      "Aave order validity or polling deadline elapsed before submission"
    );
  }

  try {
    const returnedUid = await withTimeout(
      context.orderBookApi.sendOrder(payload, SINGLE_ORDERBOOK_ATTEMPT),
      remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS),
      "Aave sendOrder"
    );
    if (matchesUid(uid, returnedUid)) {
      recordOutcome(aave, attempt, AttemptState.Accepted, labels);
      // The next block can already contain a fill.
      return retry(`Aave protection order ${uid} accepted`);
    }

    // The payload may have been admitted. Keep looking up the UID we signed.
    recordOutcome(aave, attempt, AttemptState.LookupOnly);
    recordError("response", "UidMismatch");
    return retry(`Aave orderbook returned a different UID for ${uid}`);
  } catch (error) {
    const detail = aaveErrorReason(error);
    const reason = `Aave order ${uid}: ${detail}`;
    if (!(error instanceof OrderBookApiError)) {
      if (error instanceof TimeoutError) recordError("timeout", "Timeout");
      else recordError("request");
      return retry(reason);
    }

    const { status } = error.response;
    const type = (error.body as OrderPostError | undefined)?.errorType;
    recordError(String(status), type ?? "Unknown");

    const cooldown = retryAfterEpoch(
      error,
      blockTimestamp,
      validTo + ORDER_STATUS_GRACE_SECONDS
    );
    if (cooldown !== undefined) return retryAt(cooldown, reason);

    // retryAfterEpoch handles every 429 above. Other ambiguous responses stay pending.
    if (
      status < http.HTTP_STATUS_BAD_REQUEST ||
      status >= http.HTTP_STATUS_INTERNAL_SERVER_ERROR ||
      status === http.HTTP_STATUS_REQUEST_TIMEOUT ||
      status === HTTP_TOO_EARLY ||
      type === errors.DUPLICATED_ORDER
    )
      return retry(reason);

    // Rejecting a repeat POST cannot tell us what happened to the first one.
    if (kind === Submission.Resend) {
      recordOutcome(aave, attempt, AttemptState.LookupOnly);
      await context.registry.write();
      return retry(`Aave resend rejected. Keep looking up ${uid}: ${detail}`);
    }

    delete aave.attempt;
    return type && REQUOTE_ERRORS.has(type)
      ? retryAt(
          orderBookTime(blockTimestamp) + DEFAULT_ORDERBOOK_RETRY_SECONDS,
          reason
        )
      : retry(reason);
  }
}

/** Persist the signed request before sending it. A lost reply can still mean acceptance. */
export async function submitOrder(
  poll: AttemptPoll,
  attempt: PendingAttempt
): Promise<PollResultErrors> {
  const { context, rule } = poll;
  const registration = rule.tx;
  const aave: AaveRuleState = (rule.aave ??= {});

  // Reserve before the first await so overlapping polls see this UID.
  aave.attempt = attempt;
  try {
    await context.registry.write();
  } catch (error) {
    delete aave.attempt;
    throw error;
  }

  // Saving to disk yields control. A rule edit during the write invalidates
  // this first submission before the request reaches the Orderbook.
  if (registration !== rule.tx) {
    delete aave.attempt;
    return retry("Aave registration changed before submission");
  }
  return postSavedOrder(poll, aave, attempt, Submission.First);
}

/** Look up the original UID. Only a 404 and fresh validation allow the same request to be resent. */
export async function pollTrackedOrder(
  poll: AttemptPoll,
  canResend: (payload: OrderCreation) => Promise<boolean>
): Promise<PollResultErrors> {
  const { context, rule, blockTimestamp, metricLabels, deadline } = poll;
  const aave = rule.aave;
  if (!aave?.attempt) return retry("No saved order to recover");
  const attempt = aave.attempt;
  const { uid, validTo } = attempt;
  const trackingUntil = validTo + ORDER_STATUS_GRACE_SECONDS;

  // End tracking by chain time. The wall clock may be ahead of the block being polled.
  if (blockTimestamp >= trackingUntil)
    return stop(`Aave order ${uid} tracking window elapsed`);
  const now = orderBookTime(blockTimestamp);
  if (attempt.state === AttemptState.Accepted && now < validTo)
    return retryAt(validTo, `Aave protection order ${uid} accepted`);

  // A lost POST response can still mean the Orderbook admitted this UID.
  const timeout = remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS);
  if (timeout <= 0) return retry(`Aave order ${uid} lookup budget elapsed`);
  try {
    const order = await withTimeout(
      context.orderBookApi.getOrder(uid, SINGLE_ORDERBOOK_ATTEMPT),
      timeout,
      "Aave getOrder"
    );
    if (!matchesUid(uid, order.uid))
      return retry(`Aave orderbook returned a different UID for ${uid}`);
    if (!Object.values(OrderStatus).includes(order.status))
      return retry(`Aave order ${uid} has an unknown Orderbook status`);

    recordOutcome(aave, attempt, AttemptState.Accepted, metricLabels);
    const reason = `Aave protection order ${uid} ${order.status}`;
    if (
      order.status === OrderStatus.FULFILLED ||
      order.status === OrderStatus.CANCELLED
    )
      return stop(reason);

    // The Orderbook can report expiry before it indexes the fill.
    return now < validTo ? retryAt(validTo, reason) : retry(reason);
  } catch (error) {
    if (
      !(error instanceof OrderBookApiError) ||
      error.response.status !== http.HTTP_STATUS_NOT_FOUND
    ) {
      const cooldown = retryAfterEpoch(error, blockTimestamp, trackingUntil);
      const reason = `Aave order ${uid} lookup failed: ${aaveErrorReason(
        error
      )}`;
      return cooldown === undefined ? retry(reason) : retryAt(cooldown, reason);
    }
  }

  // A 404 can mean indexing is late. Only retry the original payload while
  // it is still valid for the current registration and borrower position.
  if (
    attempt.state !== AttemptState.Pending ||
    !canPost(validTo, blockTimestamp, deadline) ||
    !(await canResend(attempt.payload))
  )
    return retry(`Aave order ${uid} is not visible yet`);

  return postSavedOrder(poll, aave, attempt, Submission.Resend);
}
