import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { retryAfterEpoch } from "./recovery";

const now = Date.parse("2026-01-01T00:00:00Z") / 1000;
const expiresAt = now + 300;
const fallbackSeconds = 30;
const retryDate = new Date((now + 90) * 1000).toUTCString();

function error(status: number, retryAfter?: string) {
  return new OrderBookApiError(
    new Response(null, {
      status,
      headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
    }),
    {}
  );
}

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(now * 1000);
});
afterEach(() => {
  jest.restoreAllMocks();
});

it.each([
  ["honors a delay in seconds", 429, "42", now + 42],
  ["uses the default for a bare 429", 429, undefined, now + fallbackSeconds],
  ["uses the default for a negative delay", 429, "-1", now + fallbackSeconds],
  ["clips a long delay to expiry", 429, "99999", expiresAt],
  ["honors a retry date on a 503", 503, retryDate, now + 90],
  ["leaves a bare 503 to the caller", 503, undefined, undefined],
  ["ignores Retry-After on a 404", 404, "42", undefined],
] as const)("%s", (_name, status, header, expected) => {
  expect(retryAfterEpoch(error(status, header), now, expiresAt)).toBe(expected);
});

it.each([
  ["wall time", now - 10, now],
  ["block time", now + 10, now + 10],
] as const)(
  "counts the retry delay from %s when it is ahead",
  (_, blockTime, laterTime) => {
    const retrySeconds = 20;
    expect(
      retryAfterEpoch(error(429, String(retrySeconds)), blockTime, expiresAt)
    ).toBe(laterTime + retrySeconds);
  }
);
