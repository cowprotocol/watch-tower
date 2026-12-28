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

/** The order, timing and chain services needed to submit a repayment or check an earlier submission. */
type AttemptPoll = {
  /** Pair to try after a definitive rejection of the first submission. */
  nextPair?: number;
  /** The registered conditional order that holds the current repayment attempt. */
  rule: ConditionalOrder;
  /** Timestamp of the block being polled, in Unix seconds. */
  blockTimestamp: number;
  /** Time to stop waiting for Orderbook requests, in Unix milliseconds. */
  deadline: number;
  /** Chain ID, handler, owner and conditional order ID for per-order metrics. */
  metricLabels?: string[];
  /** The parts of the chain context used during submission and lookup. */
  context: {
    /** Identifies the chain in the timings for saving and sending an order. */
    chainId: number;
    /** Saves the signed request before the first submission. */
    registry: Pick<ChainContext["registry"], "write">;
    /** Sends the signed order and looks it up by its original ID. */
    orderBookApi: Pick<ChainContext["orderBookApi"], "sendOrder" | "getOrder">;
  };
};

const MIN_ORDER_VALIDITY_SECONDS = 60;
// Extra time after expiry for the Orderbook to report a trade.
const ORDER_STATUS_GRACE_SECONDS = 30;
const HTTP_TOO_EARLY = 425; // Our Node types have no constant for HTTP 425.
const errors = OrderPostError.errorType;
const rotatePairErrors = new Set<string>([
  errors.UNSUPPORTED_TOKEN,
  errors.INSUFFICIENT_BALANCE,
  errors.INSUFFICIENT_ALLOWANCE,
  errors.TOO_MUCH_GAS,
  "InsufficientLiquidity",
]);

/** Returns a poll result that schedules another check on the next block. */
export function retry(reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_NEXT_BLOCK, reason };
}

/** Returns a request to stop polling. For a saved order, the caller checks Settlement before dropping the ID. */
export function stop(reason: string): PollResultErrors {
  return { result: PollResultCode.DONT_TRY_AGAIN, reason };
}

/** Returns a poll result that schedules the next check at `epoch`, a Unix timestamp in seconds. */
export function retryAt(epoch: number, reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_AT_EPOCH, epoch, reason };
}

/** Checks whether the returned order ID matches the expected ID, ignoring case. */
function matchesUid(expected: string, actual: unknown) {
  return (
    typeof actual === "string" &&
    actual.toLowerCase() === expected.toLowerCase()
  );
}

/** Returns true if the poll has time left and the order has more than a minute before expiry. */
function canPost(validTo: number, blockTimestamp: number, deadline: number) {
  return (
    remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS) > 0 &&
    validTo - orderBookTime(blockTimestamp) > MIN_ORDER_VALIDITY_SECONDS
  );
}

/** Updates the saved submission status and removes the signed request. */
export function recordOutcome(
  aave: AaveRuleState,
  attempt: AaveOrderAttempt,
  state: AttemptState.Accepted | AttemptState.LookupOnly,
  labels?: string[]
) {
  // Repeated confirmations must not increase the acceptance count.
  if (
    state === AttemptState.Accepted &&
    attempt.state !== AttemptState.Accepted &&
    labels
  )
    metrics.orderBookDiscreteOrdersTotal.labels(...labels).inc();

  // Neither state allows a resend, so we can discard the signature.
  const { uid, validTo, terms, fromBlock } = attempt;
  aave.attempt = { uid, validTo, terms, fromBlock, state };
}

/** Whether this is the first submission or a resend of the same signed request. */
enum Submission {
  First,
  Resend,
}

/** Sends the saved request once. A missing reply leaves the order pending so the next poll can look up the original ID. */
async function postSavedOrder(
  poll: AttemptPoll,
  aave: AaveRuleState,
  attempt: PendingAttempt,
  kind: Submission
): Promise<PollResultErrors> {
  const { context, blockTimestamp, metricLabels: labels, deadline } = poll;
  const { uid, validTo, payload } = attempt;
  const registration = poll.rule.tx;
  /** Counts Orderbook errors by status and type when metric labels are available. */
  function recordError(status: string, type = "Unknown") {
    if (labels)
      metrics.orderBookErrorsTotal.labels(...labels, status, type).inc();
  }

  if (!canPost(validTo, blockTimestamp, deadline)) {
    // If this was a retry, the Orderbook may have accepted the first request.
    if (kind === Submission.First) delete aave.attempt;
    return retry(
      "Aave order validity or polling deadline elapsed before submission"
    );
  }

  const time = metrics.orderTimer(context.chainId);
  let returnedUid: string;
  try {
    returnedUid = await time("submit", () =>
      withTimeout(
        context.orderBookApi.sendOrder(payload, SINGLE_ORDERBOOK_ATTEMPT),
        remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS),
        "Aave sendOrder"
      )
    );
  } catch (error) {
    const detail = aaveErrorReason(error);
    const reason = `Aave order ${uid}: ${detail}`;
    // The Orderbook may have accepted the order before the connection failed.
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
    if (cooldown !== undefined) {
      aave.retryAfter = cooldown;
      await context.registry.write({ sync: true });
      return retryAt(cooldown, reason);
    }

    // None of these errors confirms a rejection. The original request stays pending.
    if (
      status < http.HTTP_STATUS_BAD_REQUEST ||
      status >= http.HTTP_STATUS_INTERNAL_SERVER_ERROR ||
      status === http.HTTP_STATUS_REQUEST_TIMEOUT ||
      status === HTTP_TOO_EARLY ||
      type === errors.DUPLICATED_ORDER
    )
      return retry(reason);

    // The first request may have succeeded. Discarding the signature prevents another retry.
    if (kind === Submission.Resend) {
      recordOutcome(aave, attempt, AttemptState.LookupOnly);
      await context.registry.write();
      return retry(`Aave resend rejected. Keep looking up ${uid}: ${detail}`);
    }

    // A rejected first submission leaves no live order to track.
    delete aave.attempt;
    if (
      type &&
      rotatePairErrors.has(type) &&
      poll.nextPair !== undefined &&
      poll.rule.tx === registration
    )
      aave.nextPair = poll.nextPair;
    aave.retryAfter =
      orderBookTime(blockTimestamp) + DEFAULT_ORDERBOOK_RETRY_SECONDS;
    await context.registry.write({ sync: true });
    return retryAt(aave.retryAfter, reason);
  }

  // A database failure after a reply must not be handled as a lost Orderbook response.
  const accepted = matchesUid(uid, returnedUid);
  recordOutcome(
    aave,
    attempt,
    accepted ? AttemptState.Accepted : AttemptState.LookupOnly,
    labels
  );
  if (!accepted) recordError("response", "UidMismatch");
  await time("save", () => context.registry.write());
  return retry(
    accepted
      ? `Aave protection order ${uid} accepted`
      : `Aave orderbook returned a different UID for ${uid}`
  );
}

/** Saves the signed request and submits it only if the registration is still current when the write finishes. */
export async function submitOrder(
  poll: AttemptPoll,
  attempt: PendingAttempt
): Promise<PollResultErrors> {
  const { context, rule } = poll;
  const registration = rule.tx;
  const aave: AaveRuleState = (rule.aave ??= {});

  if (aave.retryAfter && orderBookTime(poll.blockTimestamp) < aave.retryAfter)
    return retryAt(aave.retryAfter, "Aave Orderbook cooldown");
  delete aave.retryAfter;

  // Other polls need to see the pending order while the database write is still in progress.
  aave.attempt = attempt;
  try {
    const time = metrics.orderTimer(context.chainId);
    await time("save", () => context.registry.write({ sync: true }));
  } catch (error) {
    delete aave.attempt;
    throw error;
  }

  // If the Protector registered again during the write, the quote may reflect the borrower's old limits.
  if (registration !== rule.tx) {
    delete aave.attempt;
    return retry("Aave registration changed before submission");
  }
  return postSavedOrder(poll, aave, attempt, Submission.First);
}

/** Checks the original order ID in the Orderbook. A resend requires a 404 and a successful `canResend` check. */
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

  // A fast local clock could end the search too soon, so the lookup deadline uses block time.
  if (blockTimestamp >= trackingUntil)
    return stop(`Aave order ${uid} tracking window elapsed`);
  const now = orderBookTime(blockTimestamp);
  if (aave.retryAfter !== undefined && now < aave.retryAfter)
    return retryAt(aave.retryAfter, "Waiting for the Orderbook cooldown");
  // For an accepted order, the caller checks Settlement for trades. We can skip this lookup until expiry.
  if (attempt.state === AttemptState.Accepted && now < validTo)
    return retryAt(validTo, `Aave protection order ${uid} accepted`);

  const timeout = remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS);
  if (timeout <= 0) return retry(`Aave order ${uid} lookup budget elapsed`);
  let order;
  try {
    order = await withTimeout(
      context.orderBookApi.getOrder(uid, SINGLE_ORDERBOOK_ATTEMPT),
      timeout,
      "Aave getOrder"
    );
  } catch (error) {
    if (
      !(error instanceof OrderBookApiError) ||
      error.response.status !== http.HTTP_STATUS_NOT_FOUND
    ) {
      const cooldown = retryAfterEpoch(error, blockTimestamp, trackingUntil);
      const reason = `Aave order ${uid} lookup failed: ${aaveErrorReason(
        error
      )}`;
      if (cooldown === undefined) return retry(reason);
      aave.retryAfter = cooldown;
      await context.registry.write();
      return retryAt(cooldown, reason);
    }

    // A 404 can mean the Orderbook hasn't indexed the order yet. A retry must use the same signed request.
    if (
      attempt.state !== AttemptState.Pending ||
      !canPost(validTo, blockTimestamp, deadline) ||
      !(await canResend(attempt.payload))
    )
      return retry(`Aave order ${uid} is not visible yet`);

    return postSavedOrder(poll, aave, attempt, Submission.Resend);
  }
  if (!matchesUid(uid, order.uid))
    return retry(`Aave orderbook returned a different UID for ${uid}`);
  if (!Object.values(OrderStatus).includes(order.status))
    return retry(`Aave order ${uid} has an unknown Orderbook status`);

  if (attempt.state !== AttemptState.Accepted) {
    recordOutcome(aave, attempt, AttemptState.Accepted, metricLabels);
    await context.registry.write();
  }
  const reason = `Aave protection order ${uid} ${order.status}`;
  if (
    order.status === OrderStatus.FULFILLED ||
    order.status === OrderStatus.CANCELLED
  )
    return stop(reason);

  // The Orderbook may mark the order as expired before it records a trade.
  return now < validTo ? retryAt(validTo, reason) : retry(reason);
}
