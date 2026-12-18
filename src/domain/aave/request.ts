import {
  remainingRequestTime,
  TimeoutError,
  withTimeout,
} from "../../utils/timeout";

/** The maximum wait for one Aave request, in milliseconds. The poll deadline can shorten it. */
export const AAVE_REQUEST_TIMEOUT_MS = 15_000;

/** Orderbook SDK options that disable automatic retries so Watchtower decides when to send another request. */
export const SINGLE_ORDERBOOK_ATTEMPT = { backoffOpts: { numOfAttempts: 1 } };

/** Returns the milliseconds left for this call, up to 15 seconds. Throws if the poll deadline has passed. */
export function aaveRequestTimeout(deadline: number) {
  const timeLeft = remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS);
  if (timeLeft <= 0) throw new TimeoutError("Aave polling budget", 0);
  return timeLeft;
}

/** Runs the RPC only if time remains. A timeout ends the wait but doesn't cancel the call. */
export function aaveRpc<T>(
  deadline: number,
  name: string,
  call: () => Promise<T>
) {
  const timeout = aaveRequestTimeout(deadline);
  return withTimeout(call(), timeout, name);
}
