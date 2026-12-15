import type { OrderCreation } from "@cowprotocol/sdk-order-book";

/** Withdraw from the Pool on V3 or the Spoke on V4. */
export enum AaveVersion {
  V3 = 3,
  V4 = 4,
}

export enum AttemptState {
  Pending = "pending",
  Accepted = "accepted",
  /** Check whether the Orderbook got the first request. Never resend it. */
  LookupOnly = "lookup-only",
}

type AttemptMetadata = {
  uid: string;
  validTo: number;
  /** First block we still need to check for Settlement events. */
  fromBlock: number;
  terms: {
    /** Keep the original position even if the Protector changes markets. */
    position: { borrower: string; market: string } & (
      | { version: AaveVersion.V3 }
      | {
          version: AaveVersion.V4;
          collateralReserveId: string;
          debtReserveId: string;
        }
    );
    /** Without this flag, the order must fill all at once. */
    partial?: boolean;
    sellToken: string;
    buyToken: string;
    principal: string;
    buyAmount: string;
    sellAmount: string;
  };
};

export type PendingAttempt = AttemptMetadata & {
  state: AttemptState.Pending;
  payload: OrderCreation;
};

/** Only a pending order keeps its signed request for retries. */
export type AaveOrderAttempt =
  | PendingAttempt
  | (AttemptMetadata & {
      state: AttemptState.Accepted | AttemptState.LookupOnly;
      payload?: never;
    });

export type AaveRuleState = {
  /** The rule can change markets. The signed order keeps the original one. */
  currentMarket?: string;
  attempt?: AaveOrderAttempt;
  /** Keep the last missed order ID so we can spot two misses in a row while protection is still needed. */
  previousMiss?: string;
};
