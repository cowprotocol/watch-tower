import { PollResultCode, PollResultErrors } from "@cowprotocol/sdk-composable";
import {
  OrderBookApiError,
  type OrderCreation,
  OrderPostError,
  OrderStatus,
} from "@cowprotocol/sdk-order-book";
import { constants as http } from "node:http2";

import type { ChainContext } from "../../services";
import type { AaveOrderAttempt, ConditionalOrder } from "../../types";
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
import type { AaveRuleState } from "./persistence";
import { AAVE_ORDERBOOK_TIMEOUT_MS, SINGLE_ORDERBOOK_ATTEMPT } from "./quote";

type PendingAttempt = Extract<AaveOrderAttempt, { state: "pending" }>;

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

export function retry(reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_NEXT_BLOCK, reason };
}

export function stop(reason: string): PollResultErrors {
  return { result: PollResultCode.DONT_TRY_AGAIN, reason };
}

export function retryAt(epoch: number, reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_AT_EPOCH, epoch, reason };
}

function matchesUid(expected: string, actual: unknown) {
  return (
    typeof actual === "string" &&
    actual.toLowerCase() === expected.toLowerCase()
  );
}

function canPost(validTo: number, blockTimestamp: number, deadline: number) {
  return (
    remainingRequestTime(deadline, AAVE_ORDERBOOK_TIMEOUT_MS) > 0 &&
    validTo - orderBookTime(blockTimestamp) > MIN_ORDER_VALIDITY_SECONDS
  );
}

function recordOutcome(
  aave: AaveRuleState,
  attempt: AaveOrderAttempt,
  state: "accepted" | "lookup-only",
  labels?: string[]
) {
  if (state === "accepted" && attempt.state !== "accepted" && labels)
    metrics.orderBookDiscreteOrdersTotal.labels(...labels).inc();

  // The signed partial parent stays private until all of its fills are resolved.
  const { payload, ...metadata } = attempt;
  aave.attempt = metadata.terms.partial
    ? { ...metadata, state, payload }
    : { ...metadata, state };
}

async function postSavedOrder(
  context: ChainContext,
  aave: AaveRuleState,
  attempt: PendingAttempt,
  blockTimestamp: number,
  labels: string[] | undefined,
  deadline: number,
  kind: "first" | "resend"
): Promise<PollResultErrors> {
  const { uid, validTo, payload } = attempt;
  if (!canPost(validTo, blockTimestamp, deadline)) {
    if (kind === "first") delete aave.attempt;
    return retry(
      "Aave order validity or polling deadline elapsed before submission"
    );
  }

  try {
    const returnedUid = await withTimeout(
      context.orderBookApi.sendOrder(payload, SINGLE_ORDERBOOK_ATTEMPT),
      remainingRequestTime(deadline, AAVE_ORDERBOOK_TIMEOUT_MS),
      "Aave sendOrder"
    );
    if (matchesUid(uid, returnedUid)) {
      recordOutcome(aave, attempt, "accepted", labels);
      // The next block can already contain a fill.
      return retry(`Aave protection order ${uid} accepted`);
    }

    // The payload may have been admitted. Keep looking up the UID we signed.
    recordOutcome(aave, attempt, "lookup-only");
    if (labels)
      metrics.orderBookErrorsTotal
        .labels(...labels, "response", "UidMismatch")
        .inc();
    return retry(`Aave orderbook returned a different UID for ${uid}`);
  } catch (error) {
    const reason = `Aave order ${uid}: ${aaveErrorReason(error)}`;
    if (!(error instanceof OrderBookApiError)) {
      const timeout = error instanceof TimeoutError;
      if (labels)
        metrics.orderBookErrorsTotal
          .labels(
            ...labels,
            timeout ? "timeout" : "request",
            timeout ? "Timeout" : "Unknown"
          )
          .inc();
      return retry(reason);
    }

    const { status } = error.response;
    const type = (error.body as OrderPostError | undefined)?.errorType;
    if (labels)
      metrics.orderBookErrorsTotal
        .labels(...labels, String(status), type ?? "Unknown")
        .inc();

    const cooldown = retryAfterEpoch(
      error,
      blockTimestamp,
      validTo + ORDER_STATUS_GRACE_SECONDS
    );
    if (cooldown !== undefined) return retryAt(cooldown, reason);

    // An ambiguous response leaves the original POST pending.
    if (
      status < http.HTTP_STATUS_BAD_REQUEST ||
      status >= http.HTTP_STATUS_INTERNAL_SERVER_ERROR ||
      status === http.HTTP_STATUS_REQUEST_TIMEOUT ||
      status === HTTP_TOO_EARLY ||
      status === http.HTTP_STATUS_TOO_MANY_REQUESTS ||
      type === errors.DUPLICATED_ORDER
    )
      return retry(reason);

    // Rejecting a repeat POST cannot tell us what happened to the first one.
    if (kind === "resend") {
      recordOutcome(aave, attempt, "lookup-only");
      await context.registry.write();
      return retry(
        `Aave resend rejected. Keep looking up ${uid}: ${aaveErrorReason(
          error
        )}`
      );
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

export async function submitOrder(
  context: ChainContext,
  rule: ConditionalOrder,
  attempt: PendingAttempt,
  blockTimestamp: number,
  labels?: string[],
  deadline = Infinity
): Promise<PollResultErrors> {
  const registration = rule.tx;
  const aave: AaveRuleState = (rule.aave ??= {});

  // Reserve the UID synchronously; save the exact request before any POST.
  aave.attempt = attempt;
  try {
    await context.registry.write();
  } catch (error) {
    delete aave.attempt;
    throw error;
  }

  if (registration !== rule.tx) {
    delete aave.attempt;
    return retry("Aave registration changed before submission");
  }
  return postSavedOrder(
    context,
    aave,
    attempt,
    blockTimestamp,
    labels,
    deadline,
    "first"
  );
}

export async function pollTrackedOrder(
  context: ChainContext,
  rule: ConditionalOrder,
  blockTimestamp: number,
  canResend: (payload: OrderCreation) => Promise<boolean>,
  labels?: string[],
  deadline = Infinity
): Promise<PollResultErrors> {
  const aave = rule.aave;
  if (!aave?.attempt) return retry("No saved order to recover");
  const attempt = aave.attempt;
  const { uid, validTo } = attempt;
  const trackingUntil = validTo + ORDER_STATUS_GRACE_SECONDS;

  // End tracking by chain time. The wall clock may be ahead of the block being polled.
  if (blockTimestamp >= trackingUntil)
    return stop(`Aave order ${uid} tracking window elapsed`);
  const now = orderBookTime(blockTimestamp);
  if (attempt.state === "accepted" && now < validTo)
    return retryAt(validTo, `Aave protection order ${uid} accepted`);

  // A lost POST response can still mean the Orderbook admitted this UID.
  const timeout = remainingRequestTime(deadline, AAVE_ORDERBOOK_TIMEOUT_MS);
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

    recordOutcome(aave, attempt, "accepted", labels);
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

  // Only a 404 permits resending. Revalidate the saved payload before posting it again.
  if (
    attempt.state !== "pending" ||
    !canPost(validTo, blockTimestamp, deadline) ||
    !(await canResend(attempt.payload))
  )
    return retry(`Aave order ${uid} is not visible yet`);

  return postSavedOrder(
    context,
    aave,
    attempt,
    blockTimestamp,
    labels,
    deadline,
    "resend"
  );
}
