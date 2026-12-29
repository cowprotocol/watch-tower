import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { TimeoutError } from "../../utils/timeout";

/** Messages Watchtower can show when it cannot read an Aave position or prepare a repayment. */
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
  InactiveDebtSpoke = "An inactive V4 debt reserve cannot refresh the borrower's risk premium",
  TargetAlreadyMet = "The latest Aave collateral factor already meets the target. Refresh the position collateral configuration before selling.",
  InsufficientCollateral = "Aave collateral approval or supply cannot cover the target",
  UnreachableTarget = "Aave target health factor is unreachable even at the Aave oracle price",
  UnknownQuoteRejection = "Unrecognized Orderbook pricing rejection. Resume with the next pair.",
  InconsistentQuote = "CoW returned an inconsistent flash-loan quote",
}

/** An error with a public explanation of why Watchtower couldn't prepare the repayment. */
export class AaveInputError extends Error {
  /** Uses the selected AaveInputIssue as the error message. */
  constructor(readonly issue: AaveInputIssue) {
    super(issue);
    this.name = "AaveInputError";
  }
}

/** Returns a public error message. For Orderbook errors it includes only the HTTP status because the response can contain a signed order. */
export function aaveErrorReason(error: unknown) {
  if (error instanceof AaveInputError || error instanceof TimeoutError)
    return error.message;
  if (error instanceof OrderBookApiError)
    return `Orderbook HTTP ${error.response.status}`;
  return "Aave request failed";
}

/** Codes for failed repayment checks, such as insufficient liquidity or a price outside the borrower's limits. */
export enum QuoteError {
  LOAN_UNAVAILABLE = "LOAN_UNAVAILABLE",
  PAIR_UNREACHABLE = "PAIR_UNREACHABLE",
  BELOW_ORACLE = "BELOW_ORACLE",
  COLLATERAL_BUDGET = "COLLATERAL_BUDGET",
  TARGET_MISSED = "TARGET_MISSED",
  INSUFFICIENT_PROCEEDS = "INSUFFICIENT_PROCEEDS",
  QUOTE_UNAVAILABLE = "QUOTE_UNAVAILABLE",
  QUOTE_TIMEOUT = "QUOTE_TIMEOUT",
  INVALID_PREVIEW = "INVALID_PREVIEW",
}

const reasons: Record<QuoteError, string> = {
  LOAN_UNAVAILABLE: "The flash lender cannot fund this repayment.",
  PAIR_UNREACHABLE:
    "Target unreachable with this pair at the current prices and limits.",
  BELOW_ORACLE: "quote is below the Aave oracle price after fees",
  COLLATERAL_BUDGET: "quote exceeds the Aave collateral budget after fees",
  TARGET_MISSED: "quote projects a health factor below the target",
  INSUFFICIENT_PROCEEDS:
    "SELL quote cannot cover the flash loan and premium within the collateral budget",
  QUOTE_UNAVAILABLE: "No usable quote for the selected repayment",
  QUOTE_TIMEOUT: "Aave flash-loan quote budget elapsed",
  INVALID_PREVIEW: "Aave signed order does not match the quote",
};

/** Returns a failed quote with an error code and the reason to show the operator. */
export function quoteFailure(code: QuoteError, reason: string = reasons[code]) {
  return { ok: false as const, code, reason };
}
