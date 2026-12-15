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

/** Block time is in seconds. The request deadline is in milliseconds. */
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
const HTTP_TOO_EARLY = 425; // Our Node types omit HTTP 425.
const errors = OrderPostError.errorType;
const REQUOTE_ERRORS = new Set([
  errors.QUOTE_NOT_FOUND,
  errors.INVALID_QUOTE,
  errors.INSUFFICIENT_VALID_TO,
  errors.INVALID_EIP1271SIGNATURE,
  // The settlement callback supplies the collateral and approval, so either may be missing now.
  errors.INSUFFICIENT_BALANCE,
  errors.INSUFFICIENT_ALLOWANCE,
]);

export function retry(reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_NEXT_BLOCK, reason };
}

/** Stop polling this rule unless a later check asks us to try again. */
export function stop(reason: string): PollResultErrors {
  return { result: PollResultCode.DONT_TRY_AGAIN, reason };
}

/** Use Unix seconds for the next poll. */
export function retryAt(epoch: number, reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_AT_EPOCH, epoch, reason };
}

function matchesUid(expected: string, actual: unknown) {
  return (
    typeof actual === "string" &&
    actual.toLowerCase() === expected.toLowerCase()
  );
}

/** Send only if more than a minute remains before expiry. */
function canPost(validTo: number, blockTimestamp: number, deadline: number) {
  return (
    remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS) > 0 &&
    validTo - orderBookTime(blockTimestamp) > MIN_ORDER_VALIDITY_SECONDS
  );
}

/** Count acceptance once, even if later lookups confirm it again. */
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

  // Drop the signature when we can no longer resend.
  const { uid, validTo, terms, fromBlock } = attempt;
  aave.attempt = { uid, validTo, terms, fromBlock, state };
}

enum Submission {
  First,
  Resend,
}

/** If the reply is unclear, keep the original ID for the next lookup. */
async function postSavedOrder(
  { context, blockTimestamp, metricLabels: labels, deadline }: AttemptPoll,
  aave: AaveRuleState,
  attempt: PendingAttempt,
  kind: Submission
): Promise<PollResultErrors> {
  const { uid, validTo, payload } = attempt;
  /** Never put a signed request in metric labels. */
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
      return retry(`Aave protection order ${uid} accepted`);
    }

    // Even if the reply names another order, keep checking the ID we signed.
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

    // These errors leave us unsure whether the Orderbook accepted the order.
    if (
      status < http.HTTP_STATUS_BAD_REQUEST ||
      status >= http.HTTP_STATUS_INTERNAL_SERVER_ERROR ||
      status === http.HTTP_STATUS_REQUEST_TIMEOUT ||
      status === HTTP_TOO_EARLY ||
      type === errors.DUPLICATED_ORDER
    )
      return retry(reason);

    // A rejected retry tells us nothing about the first submission.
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

/** Save the signed order first. The Orderbook might accept it even if we miss the reply. */
export async function submitOrder(
  poll: AttemptPoll,
  attempt: PendingAttempt
): Promise<PollResultErrors> {
  const { context, rule } = poll;
  const registration = rule.tx;
  const aave: AaveRuleState = (rule.aave ??= {});

  // Set the ID before awaiting the write so other polls see it.
  aave.attempt = attempt;
  try {
    await context.registry.write();
  } catch (error) {
    delete aave.attempt;
    throw error;
  }

  // The rule may have changed while we saved the signed request.
  if (registration !== rule.tx) {
    delete aave.attempt;
    return retry("Aave registration changed before submission");
  }
  return postSavedOrder(poll, aave, attempt, Submission.First);
}

/** A 404 lets us retry only the original signed request, after we check it again. */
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

  // Use block time to stop tracking. The local clock may be ahead.
  if (blockTimestamp >= trackingUntil)
    return stop(`Aave order ${uid} tracking window elapsed`);
  const now = orderBookTime(blockTimestamp);
  if (attempt.state === AttemptState.Accepted && now < validTo)
    return retryAt(validTo, `Aave protection order ${uid} accepted`);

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

    // The Orderbook may show expiry before it records a fill.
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

  // The Orderbook may still be indexing the order. Recheck the rule and position first.
  if (
    attempt.state !== AttemptState.Pending ||
    !canPost(validTo, blockTimestamp, deadline) ||
    !(await canResend(attempt.payload))
  )
    return retry(`Aave order ${uid} is not visible yet`);

  return postSavedOrder(poll, aave, attempt, Submission.Resend);
}
