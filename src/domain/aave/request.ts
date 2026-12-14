import {
  remainingRequestTime,
  TimeoutError,
  withTimeout,
} from "../../utils/timeout";

// Each RPC or Orderbook call also shares the deadline for the entire poll.
export const AAVE_REQUEST_TIMEOUT_MS = 15_000;

// The poller checks the UID before repeating a POST. Disable automatic SDK retries.
export const SINGLE_ORDERBOOK_ATTEMPT = { backoffOpts: { numOfAttempts: 1 } };

/** Refuse to start another request after the poll deadline (Unix milliseconds). */
export function aaveRequestTimeout(deadline: number) {
  const timeLeft = remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS);
  if (timeLeft <= 0) throw new TimeoutError("Aave polling budget", 0);
  return timeLeft;
}

/** Check the deadline before starting the RPC. */
export function aaveRpc<T>(
  deadline: number,
  name: string,
  call: () => Promise<T>
) {
  const timeout = aaveRequestTimeout(deadline);
  return withTimeout(call(), timeout, name);
}
