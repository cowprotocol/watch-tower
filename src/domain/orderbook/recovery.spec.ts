import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { retryAfterEpoch } from "./recovery";

const now = 1_795_433_000;

function error(status: number, retryAfter?: string) {
  return new OrderBookApiError(
    new Response(null, {
      status,
      headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
    }),
    {}
  );
}

it.each([
  [429, "42", now + 42],
  [429, "-1", now + 30],
  [429, "99999", now + 300],
  [503, new Date((now + 90) * 1000).toUTCString(), now + 90],
  [503, undefined, undefined],
  [404, "42", undefined],
] as const)(
  "reads a bounded retry time from HTTP %i with header %s",
  (status, header, expected) => {
    const clock = jest.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      expect(retryAfterEpoch(error(status, header), now, now + 300)).toBe(
        expected
      );
    } finally {
      clock.mockRestore();
    }
  }
);
