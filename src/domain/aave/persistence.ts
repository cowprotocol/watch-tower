import type { OrderCreation } from "@cowprotocol/sdk-order-book";
import type { OrdersPerOwner } from "../../types/model";

export const AAVE_ORDER_PAYLOADS = "AAVE_ORDER_PAYLOADS";
export type SavedPayloads = Record<string, OrderCreation>;

/** The order UID and signed request retained while Watchtower confirms admission. */
export type AaveOrderAttempt = {
  uid: string;
  validTo: number;
  /** Earliest unexamined Settlement block for this UID. */
  fromBlock: number;
  terms: {
    /** The position this UID was priced against, even if the standing rule changes. */
    position: { borrower: string; market: string } & (
      | { version: 3 }
      | { version: 4; collateralReserveId: string; debtReserveId: string }
    );
    partial?: { generation: string; filled: string; spent: string };
    sellToken: string;
    buyToken: string;
    principal: string;
    buyAmount: string;
    sellAmount: string;
  };
} & (
  | { state: "pending"; payload: OrderCreation }
  | { state: "accepted" | "lookup-only"; payload?: OrderCreation }
);

export type AaveRuleState = {
  /** The current market can differ from the one in the signed attempt after a rule edit. */
  currentMarket?: string;
  attempt?: AaveOrderAttempt;
  /** Consecutive expired orders only count while this pair still needs protection. */
  previousMiss?: string;
};

/** Public dumps expose only the UID and expiry of a submitted order. */
export function encodeAaveState(
  state: AaveRuleState,
  payloads?: SavedPayloads
) {
  if (!state.attempt) return state;

  const { uid, validTo, fromBlock, terms } = state.attempt;
  if (!payloads) return { ...state, attempt: { uid, validTo } };

  // A pending POST may already have reached the Orderbook. Keep its exact signed request for retry.
  if (state.attempt.state === "pending" || terms.partial) {
    if (!state.attempt.payload)
      throw Error(`Missing signed payload for Aave order ${uid}`);
    payloads[uid] = state.attempt.payload;
  }
  return {
    ...state,
    attempt: { uid, validTo, state: state.attempt.state, fromBlock, terms },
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
  if (state !== "pending" && state !== "accepted" && state !== "lookup-only")
    throw new Error("Unknown saved Aave order state");
  if (state !== "pending" && !attempt.terms.partial)
    return { ...attempt, state };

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
