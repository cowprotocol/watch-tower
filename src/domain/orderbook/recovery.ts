import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { constants as httpStatus } from "node:http2";

export const DEFAULT_ORDERBOOK_RETRY_SECONDS = 30;

/** Use the later of block time and the wall clock for admission deadlines. */
export function orderBookTime(blockTimestamp: number) {
  return Math.max(blockTimestamp, Math.floor(Date.now() / 1000));
}

/** Respect Retry-After, clipped to the lifetime of the operation being retried. */
export function retryAfterEpoch(
  error: unknown,
  blockTimestamp: number,
  validUntil: number
): number | undefined {
  if (!(error instanceof OrderBookApiError)) return;
  const { status, headers } = error.response;
  const header = headers.get("retry-after")?.trim() ?? "";
  // A 429 always asks us to back off. For 503, the server must supply Retry-After.
  if (
    status !== httpStatus.HTTP_STATUS_TOO_MANY_REQUESTS &&
    !(status === httpStatus.HTTP_STATUS_SERVICE_UNAVAILABLE && header)
  ) {
    return;
  }

  const now = orderBookTime(blockTimestamp);
  let delay = DEFAULT_ORDERBOOK_RETRY_SECONDS;
  if (/^\d+$/.test(header)) {
    delay = Number(header);
  } else if (/[a-z]/i.test(header)) {
    // An HTTP date is an absolute deadline. Date.parse also accepts some invalid numeric delays.
    const date = Date.parse(header);
    if (!Number.isNaN(date)) delay = Math.ceil(date / 1000) - now;
  }

  return Math.min(validUntil, now + Math.max(1, delay));
}
