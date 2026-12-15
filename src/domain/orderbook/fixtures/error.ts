import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
/** Creates an Orderbook API error with an HTTP status and optional error type and Retry-After header. */
export function apiError(
  status: number,
  errorType?: string,
  retryAfter?: string
) {
  const headers = retryAfter ? { "Retry-After": retryAfter } : undefined;
  return new OrderBookApiError(new Response(null, { status, headers }), {
    errorType,
  });
}
