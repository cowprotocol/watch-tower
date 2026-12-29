import type { Order } from "@cowprotocol/contracts";
import type { PollResult, PollResultErrors } from "@cowprotocol/sdk-composable";
import type { ChainContext } from "../services/chain";
import type { ConditionalOrder } from "../types/model";

/** Shared inputs for a single order at the block being processed. */
export type HandlerPoll = {
  context: ChainContext;
  owner: string;
  rule: ConditionalOrder;
  blockNumber: number;
  blockTimestamp: number;
  /** Absolute deadline in milliseconds. All handler polls share it on a live block. */
  deadline: number;
  computeUid: (order: Order) => string;
  metricLabels: string[];
};

/** Optional overrides for the configured handler. Other orders use the SDK and legacy paths. */
export interface OrderHandler {
  address: string;
  registration?: {
    isValid(
      context: ChainContext,
      owner: string,
      rule: Pick<ConditionalOrder, "params" | "proof" | "composableCow">
    ): boolean;
    refresh(stored: ConditionalOrder, tx: string): void;
  };
  poll?: (input: HandlerPoll) => Promise<PollResultErrors>;
  /** Maximum number of owners to poll together. Orders for one owner stay sequential. */
  concurrency?: number;
  /** Start the next block at the first owner deferred when the deadline elapsed. */
  resumeOwner?: string;
  /** Dry-run schedules that should never delay live orders. */
  previewHints?: WeakMap<ConditionalOrder, { tx: string; result: PollResult }>;
}

export function handlerFor({ orderHandler }: ChainContext, address: string) {
  return orderHandler?.address.toLowerCase() === address.toLowerCase()
    ? orderHandler
    : undefined;
}
