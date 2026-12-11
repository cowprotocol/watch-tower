import { OrderBookApiError } from "@cowprotocol/sdk-order-book";
import { TimeoutError } from "../../utils/timeout";

/** Locally constructed messages are safe to include in the public rule status. */
export class AaveInputError extends Error {}

export function aaveErrorReason(error: unknown) {
  if (error instanceof AaveInputError || error instanceof TimeoutError)
    return error.message;
  if (error instanceof OrderBookApiError)
    return `Orderbook HTTP ${error.response.status}`;
  return "Aave request failed";
}

const reasons = {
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
} as const;

export type QuoteFailureCode = keyof typeof reasons;
export type QuoteFailure = {
  ok: false;
  code: QuoteFailureCode;
  reason: string;
};

/** Pairs a stable failure code with the explanation shown when quoting stops. */
export function quoteFailure(
  code: QuoteFailureCode,
  reason: string = reasons[code]
): QuoteFailure {
  return { ok: false, code, reason };
}
