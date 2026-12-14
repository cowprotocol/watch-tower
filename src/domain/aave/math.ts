export const BPS = 10_000n;

/** Choose the tighter of two limits expressed in the same token units. */
export function min(a: bigint, b: bigint) {
  return a < b ? a : b;
}

/** Round a nonnegative amount up to the next whole base unit. */
export function ceilDiv(amount: bigint, divisor: bigint) {
  return (amount + divisor - 1n) / divisor;
}
