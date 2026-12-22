import { Order, OrderBalance, OrderKind } from "@cowprotocol/contracts";
import { AppDataSdk } from "@cowprotocol/cow-sdk";
import {
  OrderBookApi,
  OrderBookApiError,
  OrderPostError,
  PriceEstimationError,
  OrderKind as QuoteKind,
  type OrderQuoteRequest,
  OrderQuoteSideKindBuy,
  OrderQuoteSideKindSell,
  PriceQuality,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";

import { TimeoutError, withTimeout } from "../../utils/timeout";
import { retryAfterEpoch } from "../orderbook/recovery";
import { needsQuote, type AaveQuoteInputs } from "./market";
import { BPS, ceilDiv } from "./math";
import { AavePosition, loanRepayment } from "./position";
import {
  AaveInputError,
  AaveInputIssue,
  QuoteError,
  quoteFailure,
} from "./outcome";
import { AAVE_REQUEST_TIMEOUT_MS, SINGLE_ORDERBOOK_ATTEMPT } from "./request";

const SELL_FALLBACK_BUDGET_DIVISOR = 3;
const MIN_REQUOTE_SAVINGS_BPS = 500n;
const REFRESH_FEE_MARGIN_BPS = 100n;
// The Orderbook uses this estimate to price ERC-1271 verification during settlement.
const AAVE_SIGNATURE_GAS = 150_000;

const appDataSdk = new AppDataSdk();

const pairErrors = new Set<string>([
  PriceEstimationError.errorType.QUOTE_NOT_VERIFIED,
  PriceEstimationError.errorType.UNSUPPORTED_TOKEN,
  PriceEstimationError.errorType.NO_LIQUIDITY,
  PriceEstimationError.errorType.UNSUPPORTED_ORDER_TYPE,
  // SDK 9 doesn't include these pricing errors.
  "InsufficientLiquidity",
  "TokenTemporarilySuspended",
  "TradingOutsideAllowedWindow",
  "SellAmountDoesNotCoverFee",
]);

/** Only pair-specific pricing errors allow another quote. Service failures and invalid replies stop the poll. */
function unavailablePair(error: unknown) {
  if (error instanceof TimeoutError)
    return quoteFailure(QuoteError.QUOTE_TIMEOUT, error.message);
  if (
    error instanceof OrderBookApiError &&
    [400, 404].includes(error.response.status)
  ) {
    const type = (error.body as { errorType?: unknown } | undefined)?.errorType;
    if (typeof type !== "string" || !type.trim()) throw error;
    if (pairErrors.has(type))
      return quoteFailure(QuoteError.QUOTE_UNAVAILABLE, type);

    // Each pair uses the same expiry and order settings.
    const validation = OrderPostError.errorType;
    switch (type) {
      case validation.INSUFFICIENT_VALID_TO:
      case validation.EXCESSIVE_VALID_TO:
      case validation.INVALID_APP_DATA:
      case validation.APP_DATA_HASH_MISMATCH:
      case validation.UNSUPPORTED_BUY_TOKEN_DESTINATION:
      case validation.UNSUPPORTED_SELL_TOKEN_SOURCE:
      case validation.INVALID_NATIVE_SELL_TOKEN:
      case validation.SAME_BUY_AND_SELL_TOKEN:
        throw error;
      default:
        throw new AaveInputError(AaveInputIssue.UnknownQuoteRejection);
    }
  }
  throw error;
}

/** Returns a quote for buying enough debt tokens to repay the flash loan and fee, or a reason the quote failed. */
export async function quoteAaveProtection(
  api: Pick<OrderBookApi, "getQuote">,
  protector: string,
  validTo: number,
  inputs: AaveQuoteInputs,
  timeoutMs = AAVE_REQUEST_TIMEOUT_MS
) {
  if (!needsQuote(inputs) || !inputs.limits)
    return quoteFailure(QuoteError.QUOTE_UNAVAILABLE);
  if (inputs.limits.flashLiquidity <= 0n)
    return quoteFailure(QuoteError.LOAN_UNAVAILABLE);

  const sizing = new AavePosition(inputs);
  if (sizing.pairCannotReachTarget)
    return quoteFailure(QuoteError.PAIR_UNREACHABLE);

  // The first estimate uses the oracle price and the borrower's discount limit. The Orderbook price may change how much we repay.
  const principal = sizing.planRepayment();
  const request = {
    api,
    protector,
    inputs,
    // Zero means protection has no expiry. Otherwise the order must expire by the borrower's deadline.
    validTo: inputs.config.expiry
      ? Math.min(validTo, inputs.config.expiry)
      : validTo,
  };
  const budgetMs = Math.min(timeoutMs, AAVE_REQUEST_TIMEOUT_MS);
  const deadline = Date.now() + budgetMs;
  // V4 reserves a third of the available time for a SELL quote if the BUY quotes fail.
  const buyDeadline = inputs.portfolio
    ? deadline - Math.floor(budgetMs / SELL_FALLBACK_BUDGET_DIVISOR)
    : deadline;

  const buyResult = await priceBuyWithOneResize(
    request,
    sizing,
    principal,
    buyDeadline
  ).catch(unavailablePair);
  if (buyResult.ok || !inputs.portfolio) return buyResult;
  const buyTimedOut = buyResult.code === QuoteError.QUOTE_TIMEOUT;

  // The SELL quote tells us how many debt tokens the available collateral would buy. We use that rate for the original loan amount.
  const buy = loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());
  const budget = sizing.sellBudget(buy);
  if (budget <= 0n)
    return buyTimedOut ? buyResult : quoteFailure(QuoteError.PAIR_UNREACHABLE);
  try {
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      principal,
      deadline,
      budget
    );
    const priced = sizing.priceBuyFromSell(principal, buy, swap);
    if (!priced.ok) {
      if (buyTimedOut) return buyResult;
      // When the SELL buys too little, the earlier BUY error may explain why the borrower can't reach the target health factor.
      return priced.code === QuoteError.INSUFFICIENT_PROCEEDS &&
        buyResult.code === QuoteError.PAIR_UNREACHABLE
        ? buyResult
        : priced;
    }
    // The BUY still covers the loan and its fee. Only the maximum collateral cost changes.
    const { sellAmount, ...checks } = priced;
    return {
      ...quote,
      order: { ...quote.order, sellAmount: sellAmount.toString() },
      ...checks,
    };
  } catch (error) {
    const sellFailure = unavailablePair(error);
    return quoteFailure(
      buyTimedOut ? buyResult.code : sellFailure.code,
      `BUY quote failed (${buyResult.reason}). SELL fallback failed (${sellFailure.reason}).`
    );
  }
}

/** The Orderbook client, Protector address, position data and expiry shared by all quotes for this repayment. */
type PricingRequest = {
  api: Pick<OrderBookApi, "getQuote">;
  protector: string;
  inputs: AaveQuoteInputs;
  validTo: number;
};

/** Checks a BUY quote and tries one other loan amount if the price suggests it could meet the borrower's limits. */
async function priceBuyWithOneResize(
  request: PricingRequest,
  sizing: AavePosition,
  principal: bigint,
  deadline: number
) {
  /** Returns the quoted amounts and the result of checking them against the borrower's limits. */
  const price = async (amount: bigint) => {
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      amount,
      deadline
    );
    const checks = sizing.validateNewBuy({
      principal: amount,
      buyAmount: swap.bought,
      sellAmount: swap.sold + swap.fee,
    });
    return { swap, result: checks.ok ? { ...quote, ...checks } : checks };
  };

  const probe = sizing.refreshRateProbe(principal);
  if (probe) {
    // Only use the larger BUY to measure the rate. Its order must never be submitted.
    const { swap } = await fetchProtectionQuote(request, probe, deadline);
    // Pad only the estimated fee. The second BUY must still pass the original price check.
    const margin = ceilDiv(swap.fee * REFRESH_FEE_MARGIN_BPS, BPS);
    const fees = margin ? [swap.fee + margin, swap.fee] : [swap.fee];
    for (const fee of fees) {
      const resized = sizing.findRepaymentForQuote({ ...swap, fee });
      if (resized && resized.principal < probe)
        return (await price(resized.principal)).result;
    }
    return quoteFailure(QuoteError.PAIR_UNREACHABLE);
  }

  const start = Date.now();
  const { swap, result } = await price(principal);
  const resized = sizing.findRepaymentForQuote(
    swap,
    result.ok ? principal : undefined
  );
  if (!resized || resized.principal === principal) return result;
  // A fixed fee can make a small repayment too expensive. A new amount needs fresh appData.
  if (!result.ok) return (await price(resized.principal)).result;

  // Skip an optional quote if another request like the first would exhaust the budget.
  const now = Date.now();
  if (deadline - now <= now - start) return result;
  const cost = swap.sold + swap.fee;
  const saving = cost - resized.sellAmount;
  if (saving * BPS < cost * MIN_REQUOTE_SAVINGS_BPS) return result;

  try {
    const { result: smaller } = await price(resized.principal);
    return smaller.ok &&
      smaller.estimatedCollateralDebit < result.estimatedCollateralDebit
      ? smaller
      : result;
  } catch (error) {
    // A cooldown also applies to the first quote.
    if (
      retryAfterEpoch(error, Math.floor(now / 1000), request.validTo) !==
      undefined
    )
      throw error;
    return result;
  }
}

/** Requests a BUY quote, or a SELL quote if sellBudget is set. Checks the reply and builds a proposed BUY order. */
async function fetchProtectionQuote(
  { api, protector, inputs, validTo }: PricingRequest,
  principal: bigint,
  deadline: number,
  sellBudget?: bigint
) {
  const { pair, flashLender } = inputs;
  const isBuy = sellBudget === undefined;
  const buyAmount = loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());

  // Every fill shares the same signed appData, so the hint covers the full loan.
  // The Protector caps each loan so the fill pays back both principal and premium.
  const document = await appDataSdk.generateAppDataDoc({
    appCode: "aave-protection-poc",
    metadata: {
      flashloan: {
        liquidityProvider: flashLender,
        protocolAdapter: protector,
        receiver: protector,
        token: pair.debtToken,
        amount: principal.toString(),
      },
    },
  });
  const appData = JSON.stringify(document);
  const appDataHash = ethers.utils.id(appData);

  const terms = {
    sellToken: pair.collateralToken,
    buyToken: pair.debtToken,
    receiver: protector,
    validTo,
  };

  // The Orderbook accepts verificationGasLimit for contract signatures. The SDK request type omits it.
  const request: OrderQuoteRequest & { verificationGasLimit: number } = {
    ...terms,
    from: protector,
    appData,
    appDataHash,
    ...(isBuy
      ? {
          kind: OrderQuoteSideKindBuy.BUY as const,
          buyAmountAfterFee: buyAmount.toString(),
        }
      : {
          kind: OrderQuoteSideKindSell.SELL as const,
          sellAmountBeforeFee: sellBudget.toString(),
        }),
    priceQuality: PriceQuality.OPTIMAL,
    signingScheme: SigningScheme.EIP1271,
    verificationGasLimit: AAVE_SIGNATURE_GAS,
  };

  // Time spent building appData counts toward the quote deadline.
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new TimeoutError("Aave flash-loan quote", 0);

  const {
    id: quoteId,
    quote,
    from,
  } = await withTimeout(
    api.getQuote(request, SINGLE_ORDERBOOK_ATTEMPT),
    remaining,
    "Aave flash-loan quote"
  );

  // The tokens, order kind, expiry and appData hash must match. If the reply includes a sender or receiver, it must be the Protector.
  if (
    quoteId == null ||
    (from !== undefined && from.toLowerCase() !== protector.toLowerCase()) ||
    (quote.receiver != null &&
      quote.receiver.toLowerCase() !== protector.toLowerCase()) ||
    quote.sellToken?.toLowerCase() !== terms.sellToken.toLowerCase() ||
    quote.buyToken?.toLowerCase() !== terms.buyToken.toLowerCase() ||
    quote.kind !== (isBuy ? QuoteKind.BUY : QuoteKind.SELL) ||
    quote.validTo !== validTo ||
    quote.appDataHash !== appDataHash ||
    ![quote.buyAmount, quote.sellAmount, quote.feeAmount].every(
      (amount) => typeof amount === "string" && /^\d+$/.test(amount)
    )
  )
    throw new AaveInputError(AaveInputIssue.InconsistentQuote);
  const swap = {
    bought: BigInt(quote.buyAmount),
    sold: BigInt(quote.sellAmount),
    fee: BigInt(quote.feeAmount),
  };
  // A BUY specifies how many debt tokens to receive. A SELL specifies how much collateral to spend, including the trading fee.
  const matchesAmount = isBuy
    ? swap.bought === buyAmount
    : swap.sold + swap.fee === sellBudget;

  if (!matchesAmount || swap.bought <= 0n || swap.sold <= 0n)
    throw new AaveInputError(AaveInputIssue.InconsistentQuote);

  return {
    swap,
    principal,
    order: {
      ...terms,
      appData: appDataHash,
      // The trading fee is already in sellAmount, so feeAmount must be zero. The flash loan fee is in buyAmount.
      sellAmount: (swap.sold + swap.fee).toString(),
      buyAmount: buyAmount.toString(),
      feeAmount: "0",
      kind: OrderKind.BUY,
      // The handler can still require the whole order to fill at once.
      partiallyFillable: true,
      sellTokenBalance: OrderBalance.ERC20,
      buyTokenBalance: OrderBalance.ERC20,
    } satisfies Order,
    appData,
    // The Orderbook can't use a SELL quote ID for the final BUY.
    quoteId: isBuy ? quoteId : undefined,
  };
}
