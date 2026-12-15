export const BPS = 10_000n;

export function min(a: bigint, b: bigint) {
  return a < b ? a : b;
}

/** Round up when a nonnegative amount leaves a remainder. */
export function ceilDiv(amount: bigint, divisor: bigint) {
  return (amount + divisor - 1n) / divisor;
}
