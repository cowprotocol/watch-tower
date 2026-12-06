/** Milliseconds available for one request, capped by its timeout and the shared deadline. */
export function remainingRequestTime(
  deadlineMs: number,
  capMs: number
): number {
  return Math.max(0, Math.min(capMs, deadlineMs - Date.now()));
}

/** Thrown when an operation wrapped in `withTimeout` does not settle in time */
export class TimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`${operation} timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

/**
 * Bound how long an operation may take.
 */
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

  // `finally` clears the timer on both paths, so a fast operation doesn't
  // leave a pending timer holding the event loop open.
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
