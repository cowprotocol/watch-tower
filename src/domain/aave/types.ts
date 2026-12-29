import type { OrderCreation } from "@cowprotocol/sdk-order-book";

export type AaveFunding = "debt" | "collateral";

/** The version of the borrower's Aave market. V3 uses a Pool and V4 uses a Spoke. */
export enum AaveVersion {
  V3 = 3,
  V4 = 4,
}

/** The repayment order's submission status. Only pending orders can be sent again. */
export enum AttemptState {
  /** Watchtower has the signed request but no confirmation that the Orderbook received it. */
  Pending = "pending",
  /** The Orderbook acknowledged the order or Settlement recorded a trade. No resend is needed. */
  Accepted = "accepted",
  /** Watchtower can look up this unconfirmed order by ID but cannot resend it. */
  LookupOnly = "lookup-only",
}

/** The order ID, expiry, signed terms and first block to check for trades after a restart. */
type AttemptMetadata = {
  uid: string;
  /** The order's expiry in Unix seconds. It can still trade at this timestamp. */
  validTo: number;
  /** First block to check for Settlement events on the next poll. */
  fromBlock: number;
  /** The signed trade limits and loan amount. Each token amount is a decimal string in base units. */
  terms: {
    /** The borrower, market and any V4 reserve IDs used when the order was created. */
    position: { borrower: string; market: string } & (
      | { version: AaveVersion.V3 }
      | {
          version: AaveVersion.V4;
          collateralReserveId: string;
          debtReserveId: string;
        }
    );
    /** True if the handler allowed partial fills. Older orders without this flag must fill in full. */
    partial?: boolean;
    sellToken: string;
    buyToken: string;
    principal: string;
    /** Amounts in collateral units. Omitted for debt loans. */
    collateralLoan?: { hint: string; quotedSpend: string };
    buyAmount: string;
    sellAmount: string;
  };
};

/** An unconfirmed repayment order and the signed request Watchtower can resend. */
export type PendingAttempt = AttemptMetadata & {
  state: AttemptState.Pending;
  payload: OrderCreation;
};

/** A repayment order and its submission status. Only pending orders include the signed request. */
export type AaveOrderAttempt =
  | PendingAttempt
  | (AttemptMetadata & {
      state: AttemptState.Accepted | AttemptState.LookupOnly;
      payload?: never;
    });

/** The repayment details Watchtower saves for one Protector's conditional order. */
export type AaveRuleState = {
  /** The registration was removed by a reorg but its signed order can still trade. */
  orphaned?: true;
  /** The market address from the last position read for the current registration. */
  currentMarket?: string;
  /** Index where the next poll starts checking pairs. */
  nextPair?: number;
  /** Earliest time to contact the Orderbook again after a rejection or rate limit. */
  retryAfter?: number;
  attempt?: AaveOrderAttempt;
  /** ID of the last accepted order that expired unfilled while the borrower still needed protection. */
  previousMiss?: string;
};
