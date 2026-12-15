/** 10,000 basis points equal 100%. */
export const BPS = 10_000n;

/** Returns the smaller of two amounts in the same units. */
export function min(a: bigint, b: bigint) {
  return a < b ? a : b;
}

/** Divides a nonnegative amount by a positive divisor and rounds up if there is a remainder. */
export function ceilDiv(amount: bigint, divisor: bigint) {
  return (amount + divisor - 1n) / divisor;
}
