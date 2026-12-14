/** Fixed messages that can appear in public poll results without exposing RPC data. */
export enum AaveInputIssue {
  UnverifiedDeployment = "Missing verified Aave deployment",
  CodeMismatch = "Aave Protector code differs from the verified deployment",
  InvalidDebtIndex = "Invalid Aave debt index",
  InvalidReserveIds = "Invalid Aave reserve IDs",
  ReservePairChanged = "Aave reserve pair changed",
  InvalidReservePrice = "Invalid Aave portfolio oracle price",
  PortfolioTimeout = "Aave portfolio read budget elapsed",
}

/** A failed prerequisite for pricing. Only the caller chooses when to retry. */
export class AaveInputError extends Error {
  /** Limit public error text to a known input failure. */
  constructor(readonly issue: AaveInputIssue) {
    super(issue);
    this.name = "AaveInputError";
  }
}
