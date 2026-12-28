/** Returns the milliseconds until the deadline, capped at capMs. Returns zero once the deadline passes. */
export function remainingRequestTime(
  deadlineMs: number,
  capMs: number
): number {
  return Math.max(0, Math.min(capMs, deadlineMs - Date.now()));
}

/** An error that names the operation and how long the caller waited for it. */
export class TimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`${operation} timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

/** Passes through the promise's result or error. Rejects with `TimeoutError` after `timeoutMs` without cancelling the operation. */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operation: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new TimeoutError(operation, timeoutMs)),
      timeoutMs
    );
  });

  // A pending timer would keep Node running after the operation finished.
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
