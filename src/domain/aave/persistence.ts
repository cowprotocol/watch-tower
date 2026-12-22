import type { OrderCreation } from "@cowprotocol/sdk-order-book";
import type { OrdersPerOwner } from "../../types/model";
import {
  AttemptState,
  type AaveOrderAttempt,
  type AaveRuleState,
} from "./types";

/** Database key for signed requests, kept separate from the public order details. */
export const AAVE_ORDER_PAYLOADS = "AAVE_ORDER_PAYLOADS";
/** The signed Orderbook request for each pending repayment, keyed by order ID. */
export type SavedPayloads = Record<string, OrderCreation>;

/** Returns the Aave state with just the attempt's ID and expiry for public output. For storage, saves the signed request separately. */
export function encodeAaveState(
  state: AaveRuleState,
  payloads?: SavedPayloads
) {
  const { attempt } = state;
  if (!attempt) return state;

  const { uid, validTo, fromBlock, terms } = attempt;
  if (!payloads) return { ...state, attempt: { uid, validTo } };

  // Anyone with the signed request can submit it, so we store it separately from the public order details.
  if (attempt.state === AttemptState.Pending) payloads[uid] = attempt.payload;
  return {
    ...state,
    attempt: { uid, validTo, state: attempt.state, fromBlock, terms },
  };
}

/** Restores pending orders' signed requests by ID. Throws if a request is missing or left over. */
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

  if (payloads.size)
    throw new Error("Saved Aave payload without a pending order");
}

/** Restores a repayment order and attaches its signed request only if the order is pending. */
function restoreAttempt(
  attempt: Omit<AaveOrderAttempt, "payload">,
  payloads: Map<string, OrderCreation>
): AaveOrderAttempt {
  // A missing field or an embedded signed request means the record is corrupt. Skipping it could lead to a duplicate order.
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
  // Older records used an object for partial fills. We only need to know whether the handler allowed them.
  if (attempt.terms.partial) {
    attempt.terms.partial = true;
    if (state !== AttemptState.Pending) payloads.delete(uid);
  }
  if (state === AttemptState.Accepted || state === AttemptState.LookupOnly)
    return { ...attempt, state };
  if (state !== AttemptState.Pending)
    throw new Error("Unknown saved Aave order state");

  const payload = payloads.get(uid);
  if (
    !payload ||
    payload.validTo !== attempt.validTo ||
    typeof payload.signature !== "string"
  )
    throw new Error(`Invalid or missing signed payload for Aave order ${uid}`);

  // Removing the request prevents a second pending order from claiming the same signature.
  payloads.delete(uid);
  return { ...attempt, state, payload };
}
