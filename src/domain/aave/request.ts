import {
  remainingRequestTime,
  TimeoutError,
  withTimeout,
} from "../../utils/timeout";

// Wait up to 15 seconds per call, or less if the poll ends sooner.
export const AAVE_REQUEST_TIMEOUT_MS = 15_000;

// Let the caller decide when to retry each Orderbook request.
export const SINGLE_ORDERBOOK_ATTEMPT = { backoffOpts: { numOfAttempts: 1 } };

/** Skip the request if the deadline has passed. Use Unix milliseconds. */
export function aaveRequestTimeout(deadline: number) {
  const timeLeft = remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS);
  if (timeLeft <= 0) throw new TimeoutError("Aave polling budget", 0);
  return timeLeft;
}

export function aaveRpc<T>(
  deadline: number,
  name: string,
  call: () => Promise<T>
) {
  const timeout = aaveRequestTimeout(deadline);
  return withTimeout(call(), timeout, name);
}
