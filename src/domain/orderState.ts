import type { OrdersPerOwner } from "../types/model";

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
