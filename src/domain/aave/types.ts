import type { OrderCreation } from "@cowprotocol/sdk-order-book";

/** A Protector uses either a V3 Pool or a V4 Spoke for withdrawals. */
export enum AaveVersion {
  V3 = 3,
  V4 = 4,
}

/** Persisted submission state. Only Pending retains a request we can resend. */
export enum AttemptState {
  Pending = "pending",
  Accepted = "accepted",
  /** The first request may have succeeded, but another POST is unsafe. */
  LookupOnly = "lookup-only",
}

/** Signed terms and the next Settlement block to check after a restart. */
type AttemptMetadata = {
  uid: string;
  validTo: number;
  /** Earliest unexamined Settlement block for this UID. */
  fromBlock: number;
  terms: {
    /** Keep the original position even if the Protector switches markets. */
    position: { borrower: string; market: string } & (
      | { version: AaveVersion.V3 }
      | {
          version: AaveVersion.V4;
          collateralReserveId: string;
          debtReserveId: string;
        }
    );
    /** Older full-fill orders omit this flag. */
    partial?: boolean;
    sellToken: string;
    buyToken: string;
    principal: string;
    buyAmount: string;
    sellAmount: string;
  };
};

/** Only pending orders may be resent. */
export type PendingAttempt = AttemptMetadata & {
  state: AttemptState.Pending;
  payload: OrderCreation;
};

/** TypeScript requires the signed payload exactly while a resend is possible. */
export type AaveOrderAttempt =
  | PendingAttempt
  | (AttemptMetadata & {
      state: AttemptState.Accepted | AttemptState.LookupOnly;
      payload?: never;
    });

/** State that survives between polls of one standing protection rule. */
export type AaveRuleState = {
  /** Latest observed market. The signed attempt keeps its original market. */
  currentMarket?: string;
  attempt?: AaveOrderAttempt;
  /** Consecutive expired orders only count while this pair still needs protection. */
  previousMiss?: string;
};
