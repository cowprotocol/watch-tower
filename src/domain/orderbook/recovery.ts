import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { constants as httpStatus } from "node:http2";

export const DEFAULT_ORDERBOOK_RETRY_SECONDS = 30;
/** Describe an Orderbook error without discarding its HTTP status. */
export function apiErrorReason(error: unknown) {
  if (error instanceof OrderBookApiError) {
    return `HTTP ${error.response.status} ${JSON.stringify(error.body)}`;
  }
  return error instanceof Error ? error.message : String(error);
}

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
  const seconds = /^\d+$/.test(header)
    ? Number(header)
    : /[a-z]/i.test(header)
    ? Math.ceil(Date.parse(header) / 1000) - now
    : NaN;
  const delay = Number.isNaN(seconds)
    ? DEFAULT_ORDERBOOK_RETRY_SECONDS
    : seconds;
  return Math.min(validUntil, now + Math.max(1, delay));
}
