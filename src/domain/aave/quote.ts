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
import { needsQuote, tradeTokens, type AaveQuoteInputs } from "./market";
import { BPS } from "./math";
import { AavePosition, leverageBuy, loanRepayment } from "./position";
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
  PriceEstimationError.errorType.INSUFFICIENT_LIQUIDITY,
  PriceEstimationError.errorType.TOKEN_TEMPORARILY_SUSPENDED,
  PriceEstimationError.errorType.TRADING_OUTSIDE_ALLOWED_WINDOW,
  PriceEstimationError.errorType.SELL_AMOUNT_DOES_NOT_COVER_FEE,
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

export async function quoteAaveProtection(
  api: Pick<OrderBookApi, "getQuote">,
  protector: string,
  validTo: number,
  inputs: AaveQuoteInputs,
  timeoutMs = AAVE_REQUEST_TIMEOUT_MS,
  blockTimestamp?: number
) {
  if (!needsQuote(inputs) || !inputs.limits)
    return quoteFailure(QuoteError.QUOTE_UNAVAILABLE);
  if (inputs.limits.flashLiquidity <= 0n)
    return quoteFailure(QuoteError.LOAN_UNAVAILABLE);

  const now = Math.floor(Date.now() / 1000);
  const common = {
    // Different blocks can share the borrower's expiry. Keep retries identical without delaying auction entry.
    validFrom: Math.min(blockTimestamp ?? now, now),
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
  if (!inputs.needsProtection) {
    const plan = leverageBuy(inputs);
    if (!plan.ok) return plan;
    try {
      const { swap, ...quote } = await fetchProtectionQuote(
        { ...common, collateralBuy: plan.buyAmount },
        plan.principal,
        deadline
      );
      if (swap.sold + swap.fee > plan.principal)
        return quoteFailure(QuoteError.PAIR_UNREACHABLE);
      quote.order.sellAmount = plan.principal.toString();
      return { ...quote, ...plan };
    } catch (error) {
      return unavailablePair(error);
    }
  }
  const sizing = new AavePosition(inputs);
  if (sizing.pairCannotReachTarget)
    return quoteFailure(QuoteError.PAIR_UNREACHABLE);
  const { requestedPrincipal } = inputs;
  const principal = requestedPrincipal ?? sizing.planRepayment();
  const request = { ...common, principal };
  const allowSell = inputs.portfolio && requestedPrincipal === undefined;
  const buyDeadline = allowSell
    ? deadline - Math.floor(budgetMs / SELL_FALLBACK_BUDGET_DIVISOR)
    : deadline;

  const buyResult = await priceBuyWithOneResize(
    request,
    sizing,
    principal,
    buyDeadline
  ).catch(unavailablePair);
  if (buyResult.ok || !allowSell) return buyResult;
  const buyTimedOut = buyResult.code === QuoteError.QUOTE_TIMEOUT;

  // Keep the loan and its signed metadata in sync if a resized BUY timed out.
  const fallbackPrincipal = request.principal;
  const buy = loanRepayment(
    fallbackPrincipal,
    inputs.flashLoanFeeBps.toBigInt()
  );
  const budget = sizing.sellBudget(buy);
  if (budget <= 0n)
    return buyTimedOut ? buyResult : quoteFailure(QuoteError.PAIR_UNREACHABLE);
  try {
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      fallbackPrincipal,
      deadline,
      budget
    );
    const priced = sizing.priceBuyFromSell(fallbackPrincipal, buy, swap);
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

type PricingRequest = {
  collateralBuy?: bigint;
  validFrom: number;
  api: Pick<OrderBookApi, "getQuote">;
  protector: string;
  inputs: AaveQuoteInputs;
  validTo: number;
};

/** Checks a BUY quote and tries one other loan amount if the price suggests it could meet the borrower's limits. */
async function priceBuyWithOneResize(
  request: PricingRequest & { principal: bigint },
  sizing: AavePosition,
  principal: bigint,
  deadline: number
) {
  /** Returns the quoted amounts and the result of checking them against the borrower's limits. */
  const price = async (amount: bigint) => {
    request.principal = amount;
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      amount,
      deadline
    );
    const sellAmount = sizing.sellAmount(swap.sold + swap.fee);
    quote.order.sellAmount = sellAmount.toString();
    const checks = sizing.validateNewBuy({
      principal: amount,
      buyAmount: swap.bought,
      sellAmount,
    });
    return { swap, result: checks.ok ? { ...quote, ...checks } : checks };
  };

  if (request.inputs.requestedPrincipal !== undefined)
    return (await price(principal)).result;

  function refreshSize(
    swap: Parameters<AavePosition["findRepaymentForQuote"]>[0]
  ) {
    const size = (extraFee: bigint) =>
      sizing.findRepaymentForQuote({ ...swap, fee: swap.fee + extraFee });
    // A one-unit fee should not double just to reserve a 1% margin.
    let high = (swap.fee * REFRESH_FEE_MARGIN_BPS) / BPS;
    const padded = size(high);
    if (padded || !high) return padded;
    let low = 0n;
    let best = size(low);
    if (!best) return;
    // If liquidity can't cover the full buffer, keep as much of it as fits.
    while (high - low > 1n) {
      const mid = (low + high) / 2n;
      const candidate = size(mid);
      if (candidate) {
        low = mid;
        best = candidate;
      } else high = mid;
    }
    return best;
  }

  const probe = sizing.refreshRateProbe(principal);
  if (probe) {
    // Only use the larger BUY to measure the rate. Its order must never be submitted.
    const { swap } = await fetchProtectionQuote(request, probe, deadline);
    const resized = refreshSize(swap);
    if (!resized) return quoteFailure(QuoteError.PAIR_UNREACHABLE);
    return (await price(resized.principal)).result;
  }

  const start = Date.now();
  const { swap, result } = await price(principal);
  const resized =
    !result.ok && sizing.isRefresh
      ? refreshSize(swap)
      : sizing.findRepaymentForQuote(swap, result.ok ? principal : undefined);
  if (!resized || resized.principal === principal) return result;
  // A fixed fee can make a small repayment too expensive. A new amount needs fresh appData.
  if (!result.ok) return (await price(resized.principal)).result;

  // Skip an optional quote if another request like the first would exhaust the budget.
  const now = Date.now();
  const submissionDeadline = request.validTo * 1000 - 60_000;
  const optionalDeadline = Math.min(
    deadline,
    submissionDeadline - (now - start)
  );
  if (optionalDeadline - now <= now - start) return result;
  deadline = optionalDeadline;
  const cost = BigInt(result.order.sellAmount);
  const saving = cost - resized.sellAmount;
  if (saving * BPS < cost * MIN_REQUOTE_SAVINGS_BPS) return result;

  try {
    const { result: smaller } = await price(resized.principal);
    return smaller.ok &&
      smaller.estimatedCollateralDebit < result.estimatedCollateralDebit
      ? smaller
      : result;
  } catch (error) {
    // Shared Orderbook errors also apply to the original quote.
    if (error instanceof OrderBookApiError) unavailablePair(error);
    return result;
  }
}

/** Requests a BUY quote, or a SELL quote if sellBudget is set. Checks the reply and builds a proposed BUY order. */
async function fetchProtectionQuote(
  { api, protector, inputs, validTo, validFrom, collateralBuy }: PricingRequest,
  principal: bigint,
  deadline: number,
  sellBudget?: bigint
) {
  const { pair, flashLender } = inputs;
  const isBuy = sellBudget === undefined;
  const buyAmount =
    collateralBuy ??
    loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());

  // Every fill shares the same signed appData, so the hint covers the full loan.
  // The Protector caps each loan so the fill pays back both principal and premium.
  const document = await appDataSdk.generateAppDataDoc({
    appCode: "aave-protection-poc",
    metadata: {
      validFrom,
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
    ...tradeTokens(inputs),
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
  // A BUY specifies how many tokens to receive. A SELL specifies how much to spend, including the fee.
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
      sellAmount: (swap.sold + swap.fee).toString(),
      buyAmount: buyAmount.toString(),
      feeAmount: "0",
      kind: OrderKind.BUY,
      partiallyFillable: inputs.partiallyFillable === true,
      sellTokenBalance: OrderBalance.ERC20,
      buyTokenBalance: OrderBalance.ERC20,
    } satisfies Order,
    appData,
    // The Orderbook can't use a SELL quote ID for the final BUY.
    quoteId: isBuy ? quoteId : undefined,
  };
}
