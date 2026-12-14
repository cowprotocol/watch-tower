import type { OrderCreation } from "@cowprotocol/sdk-order-book";
import type { OrdersPerOwner } from "../../types/model";
import {
  AttemptState,
  type AaveOrderAttempt,
  type AaveRuleState,
} from "./types";

export const AAVE_ORDER_PAYLOADS = "AAVE_ORDER_PAYLOADS";
/** Private Orderbook requests indexed by the UID of each pending order. */
export type SavedPayloads = Record<string, OrderCreation>;

/**
 * Public registry readers only need the order ID and expiry. The signature
 * authorizes submission, so only a database write receives the signed payload.
 */
export function encodeAaveState(
  state: AaveRuleState,
  payloads?: SavedPayloads
) {
  const { attempt } = state;
  if (!attempt) return state;

  const { uid, validTo, fromBlock, terms } = attempt;
  if (!payloads) return { ...state, attempt: { uid, validTo } };

  // A pending POST may already have reached the Orderbook. Keep its exact signed request for retry.
  if (attempt.state === AttemptState.Pending) payloads[uid] = attempt.payload;
  return {
    ...state,
    attempt: { uid, validTo, state: attempt.state, fromBlock, terms },
  };
}

/** Rejoin private pending requests to their orders before polling can resume. */
export function restoreAaveAttempts(orders: OrdersPerOwner, stored?: string) {
  const saved: SavedPayloads = JSON.parse(stored ?? "{}");
  if (!saved || typeof saved !== "object" || Array.isArray(saved))
    throw new Error("Invalid saved Aave payloads");

  const payloads = new Map(Object.entries(saved));
  for (const ownerOrders of orders.values()) {
    for (const { aave } of ownerOrders) {
      if (aave?.attempt !== undefined) {
        aave.attempt = restoreAttempt(aave.attempt, payloads);
      }
    }
  }

  // A leftover signature has no matching pending order in this snapshot.
  if (payloads.size)
    throw new Error("Saved Aave payload without a pending order");
}

/** Reject incomplete attempts before the poller can mistake a lost reply for a new order. */
function restoreAttempt(
  attempt: Omit<AaveOrderAttempt, "payload">,
  payloads: Map<string, OrderCreation>
): AaveOrderAttempt {
  // Disk metadata must contain the original signed terms and never an inline signature.
  if (
    !attempt ||
    typeof attempt.uid !== "string" ||
    !Number.isSafeInteger(attempt.validTo) ||
    !Number.isSafeInteger(attempt.fromBlock) ||
    attempt.fromBlock < 0 ||
    !attempt.terms?.position ||
    "payload" in attempt
  ) {
    throw new Error("Invalid saved Aave order");
  }

  const { uid, state } = attempt;
  // Earlier snapshots kept fill totals and a signed payload for accepted partial orders.
  if (attempt.terms.partial) {
    attempt.terms.partial = true;
    if (state !== AttemptState.Pending) payloads.delete(uid);
  }
  if (state === AttemptState.Accepted || state === AttemptState.LookupOnly)
    return { ...attempt, state };
  if (state !== AttemptState.Pending)
    throw new Error("Unknown saved Aave order state");

  // A pending request without its matching signature cannot be retried safely.
  const payload = payloads.get(uid);
  if (
    !payload ||
    payload.validTo !== attempt.validTo ||
    typeof payload.signature !== "string"
  )
    throw new Error(`Invalid or missing signed payload for Aave order ${uid}`);

  payloads.delete(uid);
  return { ...attempt, state, payload };
}
