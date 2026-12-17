import { PollResultCode, PollResultErrors } from "@cowprotocol/sdk-composable";
import { OrderBookApiError, OrderPostError } from "@cowprotocol/sdk-order-book";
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

/** The conditional order, registry and Orderbook used for one poll. Block time is in seconds and the deadline is in milliseconds. */
type AttemptPoll = {
  rule: ConditionalOrder;
  blockTimestamp: number;
  deadline: number;
  metricLabels?: string[];
  context: {
    chainId: number;
    registry: Pick<ChainContext["registry"], "write">;
    orderBookApi: Pick<ChainContext["orderBookApi"], "sendOrder">;
  };
};

const MIN_ORDER_VALIDITY_SECONDS = 60;
// Extra time after expiry for the Orderbook to report a trade.
const ORDER_STATUS_GRACE_SECONDS = 30;
const HTTP_TOO_EARLY = 425; // Our Node types have no constant for HTTP 425.
const errors = OrderPostError.errorType;
// Orderbook errors that delay the next quote after a rejected first submission.
const REQUOTE_ERRORS = new Set([
  errors.QUOTE_NOT_FOUND,
  errors.INVALID_QUOTE,
  errors.INSUFFICIENT_VALID_TO,
  errors.INVALID_EIP1271SIGNATURE,
  // The settlement callback supplies collateral and approval. Either can be missing at submission.
  errors.INSUFFICIENT_BALANCE,
  errors.INSUFFICIENT_ALLOWANCE,
]);

/** Returns a poll result that schedules another check on the next block. */
export function retry(reason: string): PollResultErrors {
  return { result: PollResultCode.TRY_NEXT_BLOCK, reason };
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

/** Sends the saved request once. If the reply never arrives, the order stays pending under its original ID. */
async function postSavedOrder(
  { context, blockTimestamp, metricLabels: labels, deadline }: AttemptPoll,
  aave: AaveRuleState,
  attempt: PendingAttempt
): Promise<PollResultErrors> {
  const { uid, validTo, payload } = attempt;
  /** Counts Orderbook errors by status and type when metric labels are available. */
  function recordError(status: string, type = "Unknown") {
    if (labels)
      metrics.orderBookErrorsTotal.labels(...labels, status, type).inc();
  }

  if (!canPost(validTo, blockTimestamp, deadline)) {
    delete aave.attempt;
    return retry(
      "Aave order validity or polling deadline elapsed before submission"
    );
  }

  try {
    const time = metrics.orderTimer(context.chainId);
    const returnedUid = await time("submit", () =>
      withTimeout(
        context.orderBookApi.sendOrder(payload, SINGLE_ORDERBOOK_ATTEMPT),
        remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS),
        "Aave sendOrder"
      )
    );
    if (matchesUid(uid, returnedUid)) {
      recordOutcome(aave, attempt, AttemptState.Accepted, labels);
      return retry(`Aave protection order ${uid} accepted`);
    }

    // The reply names a different order. We can still check the original ID, but we cannot safely resend the request.
    recordOutcome(aave, attempt, AttemptState.LookupOnly);
    recordError("response", "UidMismatch");
    return retry(`Aave orderbook returned a different UID for ${uid}`);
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
    if (cooldown !== undefined) return retryAt(cooldown, reason);

    // None of these errors confirms a rejection. The original request stays pending.
    if (
      status < http.HTTP_STATUS_BAD_REQUEST ||
      status >= http.HTTP_STATUS_INTERNAL_SERVER_ERROR ||
      status === http.HTTP_STATUS_REQUEST_TIMEOUT ||
      status === HTTP_TOO_EARLY ||
      type === errors.DUPLICATED_ORDER
    )
      return retry(reason);

    // A rejected first submission leaves no live order to track.
    delete aave.attempt;
    return type && REQUOTE_ERRORS.has(type)
      ? retryAt(
          orderBookTime(blockTimestamp) + DEFAULT_ORDERBOOK_RETRY_SECONDS,
          reason
        )
      : retry(reason);
  }
}

/** Saves the signed request before sending it. A new registration during the write cancels the submission. */
export async function submitOrder(
  poll: AttemptPoll,
  attempt: PendingAttempt
): Promise<PollResultErrors> {
  const { context, rule } = poll;
  const registration = rule.tx;
  const aave: AaveRuleState = (rule.aave ??= {});

  // Other polls need to see the pending order while the database write is still in progress.
  aave.attempt = attempt;
  try {
    const time = metrics.orderTimer(context.chainId);
    await time("save", () => context.registry.write());
  } catch (error) {
    delete aave.attempt;
    throw error;
  }

  // If the Protector registered again during the write, the quote may reflect the borrower's old limits.
  if (registration !== rule.tx) {
    delete aave.attempt;
    return retry("Aave registration changed before submission");
  }
  return postSavedOrder(poll, aave, attempt);
}
