import type { OrdersPerOwner } from "../types/model";
import {
  AAVE_ORDER_PAYLOADS,
  encodeAaveState,
  restoreAaveAttempts,
} from "./aave/persistence";
import type { AaveRuleState } from "./aave/types";

export type { SavedPayloads } from "./aave/persistence";
export type OrderState = { aave?: AaveRuleState };

/** The database and public dumps share a JSON encoder. Only database writes collect private data. */
export function defineOrderState<State, Payload>(codec: {
  field: string;
  privateKey: string;
  encode(state: State, payloads?: Record<string, Payload>): unknown;
  restore(orders: OrdersPerOwner, saved?: string): void;
}) {
  return {
    privateKey: codec.privateKey,
    restore: codec.restore,
    encode(key: string, value: unknown, payloads?: Record<string, Payload>) {
      return key === codec.field && value
        ? codec.encode(value as State, payloads)
        : value;
    },
  };
}

// Restarts and public dumps must recognize saved state even when its handler is disabled.
export const orderState = defineOrderState({
  field: "aave",
  privateKey: AAVE_ORDER_PAYLOADS,
  encode: encodeAaveState,
  restore: restoreAaveAttempts,
});
