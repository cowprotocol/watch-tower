import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { TimeoutError } from "../../utils/timeout";

/** Fixed messages that can appear in public poll results without exposing RPC data. */
export enum AaveInputIssue {
  UnverifiedDeployment = "Missing verified Aave deployment",
  CodeMismatch = "Aave Protector code differs from the verified deployment",
  InvalidDebtIndex = "Invalid Aave debt index",
  InvalidReserveIds = "Invalid Aave reserve IDs",
  ReservePairChanged = "Aave reserve pair changed",
  InvalidReservePrice = "Invalid Aave portfolio oracle price",
  PortfolioTimeout = "Aave portfolio read budget elapsed",
  MissingLimits = "Missing Aave market limits",
  InvalidPrice = "Invalid Aave oracle price",
  InvalidDiscount = "Invalid Aave oracle discount",
  TargetAlreadyMet = "The latest Aave collateral factor already meets the target. Refresh the position collateral configuration before selling.",
  InsufficientCollateral = "Aave collateral approval or supply cannot cover the target",
  UnreachableTarget = "Aave target health factor is unreachable even at the Aave oracle price",
  QuoteTimeout = "Aave flash-loan quote budget elapsed",
  InconsistentQuote = "CoW returned an inconsistent flash-loan quote",
}

/** A failed prerequisite for pricing. Only the caller chooses when to retry. */
export class AaveInputError extends Error {
  /** Limit public error text to a known input failure. */
  constructor(readonly issue: AaveInputIssue) {
    super(issue);
    this.name = "AaveInputError";
  }
}

/** Keep RPC response bodies and signed requests out of public rule status messages. */
export function aaveErrorReason(error: unknown) {
  if (error instanceof AaveInputError || error instanceof TimeoutError)
    return error.message;
  if (error instanceof OrderBookApiError)
    return `Orderbook HTTP ${error.response.status}`;
  return "Aave request failed";
}

/**
 * Reasons a quote can fail. The caller uses the code to decide whether to try a different
 * amount or price.
 */
export enum QuoteError {
  LOAN_UNAVAILABLE = "LOAN_UNAVAILABLE",
  PAIR_UNREACHABLE = "PAIR_UNREACHABLE",
  ABOVE_ORACLE = "ABOVE_ORACLE",
  BELOW_ORACLE = "BELOW_ORACLE",
  COLLATERAL_BUDGET = "COLLATERAL_BUDGET",
  TARGET_MISSED = "TARGET_MISSED",
  INSUFFICIENT_PROCEEDS = "INSUFFICIENT_PROCEEDS",
  QUOTE_UNAVAILABLE = "QUOTE_UNAVAILABLE",
  INVALID_PREVIEW = "INVALID_PREVIEW",
}

const reasons: Record<QuoteError, string> = {
  LOAN_UNAVAILABLE: "The flash lender cannot fund this repayment.",
  PAIR_UNREACHABLE:
    "Target unreachable with this pair at the current prices and limits.",
  ABOVE_ORACLE:
    "quote is above the Aave oracle price by more than the configured slippage",
  BELOW_ORACLE: "quote is below the Aave oracle price after fees",
  COLLATERAL_BUDGET: "quote exceeds the Aave collateral budget after fees",
  TARGET_MISSED: "quote projects a health factor below the target",
  INSUFFICIENT_PROCEEDS:
    "SELL quote cannot cover the flash loan and premium within the collateral budget",
  QUOTE_UNAVAILABLE: "No usable quote for the selected repayment",
  INVALID_PREVIEW: "Aave signed order does not match the quote",
};

/**
 * Return a failed quote with the default explanation or a more specific reason from the
 * calculation.
 */
export function quoteFailure(code: QuoteError, reason: string = reasons[code]) {
  return { ok: false as const, code, reason };
}
