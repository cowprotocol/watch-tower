import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { constants as httpStatus } from "node:http2";

/** Default wait in seconds before a new quote or a retry after a rate limit. */
export const DEFAULT_ORDERBOOK_RETRY_SECONDS = 30;

/** Returns the later of the local and block timestamps in Unix seconds. */
export function orderBookTime(blockTimestamp: number) {
  return Math.max(blockTimestamp, Math.floor(Date.now() / 1000));
}

/** Returns the retry time in Unix seconds, capped at `validUntil`, or `undefined` if the caller should choose the delay. */
export function retryAfterEpoch(
  error: unknown,
  blockTimestamp: number,
  validUntil: number
): number | undefined {
  if (!(error instanceof OrderBookApiError)) return;
  const { status, headers } = error.response;
  const header = headers.get("retry-after")?.trim() ?? "";
  // A 429 always requires a delay. A 503 sets a delay here only if the server sent Retry-After.
  if (
    status !== httpStatus.HTTP_STATUS_TOO_MANY_REQUESTS &&
    !(status === httpStatus.HTTP_STATUS_SERVICE_UNAVAILABLE && header)
  ) {
    return;
  }
  const now = orderBookTime(blockTimestamp);
  let delay = DEFAULT_ORDERBOOK_RETRY_SECONDS;
  // Retry-After can specify a number of seconds or a date.
  if (/^\d+$/.test(header)) delay = Number(header);
  else if (/[a-z]/i.test(header)) {
    const date = Date.parse(header);
    if (!Number.isNaN(date)) delay = Math.ceil(date / 1000) - now;
  }
  // A past date still gives a one-second delay unless `validUntil` comes first.
  return Math.min(validUntil, now + Math.max(1, delay));
}
