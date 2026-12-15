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
  TargetAlreadyMet = "The latest Aave collateral factor already meets the target. Refresh the position collateral configuration before selling.",
  InsufficientCollateral = "Aave collateral approval or supply cannot cover the target",
  UnreachableTarget = "Aave target health factor is unreachable even at the Aave oracle price",
}

/** An error with a public explanation of why Watchtower couldn't prepare the repayment. */
export class AaveInputError extends Error {
  /** Uses the selected AaveInputIssue as the error message. */
  constructor(readonly issue: AaveInputIssue) {
    super(issue);
    this.name = "AaveInputError";
  }
}

/** Codes for failed repayment checks, such as insufficient liquidity or a price outside the borrower's limits. */
export enum QuoteError {
  LOAN_UNAVAILABLE = "LOAN_UNAVAILABLE",
  PAIR_UNREACHABLE = "PAIR_UNREACHABLE",
  ABOVE_ORACLE = "ABOVE_ORACLE",
  BELOW_ORACLE = "BELOW_ORACLE",
  COLLATERAL_BUDGET = "COLLATERAL_BUDGET",
  TARGET_MISSED = "TARGET_MISSED",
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
};

/** Returns a failed quote with an error code and the reason to show the operator. */
export function quoteFailure(code: QuoteError, reason: string = reasons[code]) {
  return { ok: false as const, code, reason };
}
