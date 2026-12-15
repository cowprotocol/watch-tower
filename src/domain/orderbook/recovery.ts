import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { constants as httpStatus } from "node:http2";

export const DEFAULT_ORDERBOOK_RETRY_SECONDS = 30;

/** Use whichever is later, local time or block time, in seconds. Settlement uses block time. */
export function orderBookTime(blockTimestamp: number) {
  return Math.max(blockTimestamp, Math.floor(Date.now() / 1000));
}

/** Return the next retry time in Unix seconds, no later than `validUntil`. */
export function retryAfterEpoch(
  error: unknown,
  blockTimestamp: number,
  validUntil: number
): number | undefined {
  if (!(error instanceof OrderBookApiError)) return;
  const { status, headers } = error.response;
  const header = headers.get("retry-after")?.trim() ?? "";
  // Always wait after a 429. Wait after a 503 only if it includes `Retry-After`.
  if (
    status !== httpStatus.HTTP_STATUS_TOO_MANY_REQUESTS &&
    !(status === httpStatus.HTTP_STATUS_SERVICE_UNAVAILABLE && header)
  ) {
    return;
  }
  const now = orderBookTime(blockTimestamp);
  let delay = DEFAULT_ORDERBOOK_RETRY_SECONDS;
  if (/^\d+$/.test(header)) delay = Number(header);
  else if (/[a-z]/i.test(header)) {
    const date = Date.parse(header);
    if (!Number.isNaN(date)) delay = Math.ceil(date / 1000) - now;
  }
  return Math.min(validUntil, now + Math.max(1, delay));
}
