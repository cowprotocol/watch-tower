import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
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
