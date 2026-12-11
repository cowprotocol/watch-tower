import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { retryAfterEpoch } from "./recovery";

const now = Date.UTC(2026, 0, 1) / 1000;
const expiry = now + 300;
const retryDate = new Date((now + 90) * 1000).toUTCString();

afterEach(() => jest.restoreAllMocks());

it.each([
  [429, "42", now - 10, now + 42], // A lagging block must not shorten the delay.
  [429, "42", now + 10, now + 52],
  [429, undefined, now, now + 30],
  [429, "-1", now, now + 30],
  [429, "99999", now, expiry],
  [503, retryDate, now, now + 90],
  [503, undefined, now, undefined],
  [404, "42", now, undefined],
] as const)(
  "HTTP %i with Retry-After %s at block time %i",
  (status, header, block, expected) => {
    jest.spyOn(Date, "now").mockReturnValue(now * 1000);
    const headers = header ? { "Retry-After": header } : undefined;
    const error = new OrderBookApiError(
      new Response(null, { status, headers }),
      {}
    );

    expect(retryAfterEpoch(error, block, expiry)).toBe(expected);
  }
);
