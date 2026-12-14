import { Order, OrderBalance, OrderKind } from "@cowprotocol/contracts";
import { AppDataSdk } from "@cowprotocol/cow-sdk";
import {
  OrderBookApi,
  OrderKind as QuoteKind,
  type OrderQuoteRequest,
  OrderQuoteSideKindBuy,
  OrderQuoteSideKindSell,
  PriceQuality,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";

import { withTimeout } from "../../utils/timeout";
import { needsQuote, type AaveQuoteInputs } from "./market";
import { AavePosition, loanRepayment } from "./position";
import {
  AaveInputError,
  AaveInputIssue,
  aaveErrorReason,
  QuoteError,
  quoteFailure,
} from "./outcome";
import { AAVE_REQUEST_TIMEOUT_MS, SINGLE_ORDERBOOK_ATTEMPT } from "./request";

// Leave one third of the quote window for a V4 SELL estimate.
const SELL_FALLBACK_BUDGET_DIVISOR = 3;
// Rounded up from the peak signature cost on the pinned V3 and V4 forks.
const AAVE_SIGNATURE_GAS = 150_000;

const appDataSdk = new AppDataSdk();

/** V4 may use a SELL estimate to set the collateral limit. The order stays a BUY. */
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
  if (inputs.portfolio && sizing.pairCannotReachTarget)
    return quoteFailure(QuoteError.PAIR_UNREACHABLE);

  // Start from the oracle estimate. A real price can change how much we need to sell.
  const principal = sizing.planRepayment();
  const request = {
    api,
    protector,
    inputs,
    validTo: inputs.config.expiry
      ? Math.min(validTo, inputs.config.expiry)
      : validTo,
  };
  const budgetMs = Math.min(timeoutMs, AAVE_REQUEST_TIMEOUT_MS);
  const deadline = Date.now() + budgetMs;
  // Both pricing attempts share one deadline. V3 has no SELL fallback and
  // can use the whole window for BUY requests.
  const buyDeadline = inputs.portfolio
    ? deadline - Math.floor(budgetMs / SELL_FALLBACK_BUDGET_DIVISOR)
    : deadline;

  const buyQuote = priceBuyWithOneResize(
    request,
    sizing,
    principal,
    buyDeadline
  );
  if (!inputs.portfolio) return buyQuote;

  // V4 can still price the BUY from a SELL estimate if no BUY quote works.
  const buyResult = await buyQuote.catch((error) =>
    quoteFailure(QuoteError.QUOTE_UNAVAILABLE, aaveErrorReason(error))
  );
  if (buyResult.ok) return buyResult;

  const buy = loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());
  const budget = sizing.sellBudget(buy);
  if (budget <= 0n) return quoteFailure(QuoteError.PAIR_UNREACHABLE);
  try {
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      principal,
      deadline,
      budget
    );
    const priced = sizing.priceBuyFromSell(principal, buy, swap);
    if (!priced.ok) {
      // If the BUY already showed this pair cannot reach the target, keep
      // that explanation when the fallback also cannot fund the repayment.
      return priced.code === QuoteError.INSUFFICIENT_PROCEEDS &&
        buyResult.code === QuoteError.PAIR_UNREACHABLE
        ? buyResult
        : priced;
    }
    // Only the collateral limit comes from SELL pricing. The required repayment stays fixed.
    const { sellAmount, ...checks } = priced;
    return {
      ...quote,
      order: { ...quote.order, sellAmount: sellAmount.toString() },
      ...checks,
    };
  } catch (error) {
    const sellFailure = aaveErrorReason(error);
    return quoteFailure(
      QuoteError.QUOTE_UNAVAILABLE,
      `BUY quote failed (${buyResult.reason}). SELL fallback failed (${sellFailure}).`
    );
  }
}

/** Inputs shared by the first BUY, a resized BUY and the optional V4 SELL estimate. */
type PricingRequest = {
  api: Pick<OrderBookApi, "getQuote">;
  protector: string;
  inputs: AaveQuoteInputs;
  validTo: number;
};

/**
 * Try one smaller or larger principal at the observed rate, then validate a fresh quote for
 * that amount. A price above the V4 oracle ceiling cannot be fixed by buying less at the
 * same rate.
 */
async function priceBuyWithOneResize(
  request: PricingRequest,
  sizing: AavePosition,
  principal: bigint,
  deadline: number
) {
  /** Keep the raw rate for resizing even when this amount fails validation. */
  const price = async (amount: bigint) => {
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      amount,
      deadline
    );
    const checks = sizing.validateBuy({
      principal: amount,
      buyAmount: swap.bought,
      sellAmount: swap.sold + swap.fee,
    });
    return { swap, result: checks.ok ? { ...quote, ...checks } : checks };
  };

  const { swap, result } = await price(principal);
  if (result.ok || result.code === QuoteError.ABOVE_ORACLE) return result;

  // Request a fresh price once: resizing the loan can change both the rate and the fee.
  const resized = sizing.findRepaymentForQuote(swap);
  if (resized === undefined || resized === principal) return result;
  return (await price(resized)).result;
}

/** Validates the Orderbook response against the requested side, amounts, pair and metadata. */
async function fetchProtectionQuote(
  { api, protector, inputs, validTo }: PricingRequest,
  principal: bigint,
  deadline: number,
  sellBudget?: bigint
) {
  const { config, flashLender } = inputs;
  const isBuy = sellBudget === undefined;
  const buyAmount = loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());

  // A resize changes the amount the lender sends. Build the document again
  // so the signed appData hash commits to that exact principal.
  const document = await appDataSdk.generateAppDataDoc({
    appCode: "aave-protection-poc",
    metadata: {
      flashloan: {
        liquidityProvider: flashLender,
        protocolAdapter: protector,
        receiver: protector,
        token: config.debtToken,
        amount: principal.toString(),
      },
    },
  });
  const appData = JSON.stringify(document);
  const appDataHash = ethers.utils.id(appData);

  const terms = {
    sellToken: config.collateralToken,
    buyToken: config.debtToken,
    receiver: protector,
    validTo,
  };

  // The service supports this budget even when the SDK request type omits it.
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

  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new AaveInputError(AaveInputIssue.QuoteTimeout);

  const {
    id: quoteId,
    quote,
    from,
  } = await withTimeout(
    api.getQuote(request, SINGLE_ORDERBOOK_ATTEMPT),
    remaining,
    "Aave flash-loan quote"
  );

  // A response priced for a different owner, pair, or document cannot authorize this order.
  if (
    quoteId == null ||
    (from !== undefined && from.toLowerCase() !== protector.toLowerCase()) ||
    (quote.receiver != null &&
      quote.receiver.toLowerCase() !== protector.toLowerCase()) ||
    quote.sellToken?.toLowerCase() !== terms.sellToken.toLowerCase() ||
    quote.buyToken?.toLowerCase() !== terms.buyToken.toLowerCase() ||
    quote.kind !== (isBuy ? QuoteKind.BUY : QuoteKind.SELL) ||
    quote.validTo !== validTo ||
    quote.appDataHash !== appDataHash
  )
    throw new AaveInputError(AaveInputIssue.InconsistentQuote);

  // A BUY fixes the debt proceeds. A SELL fixes total collateral including the trading fee.
  const swap = {
    bought: BigInt(quote.buyAmount),
    sold: BigInt(quote.sellAmount),
    fee: BigInt(quote.feeAmount),
  };
  const matchesAmount = isBuy
    ? swap.bought === buyAmount
    : swap.sold + swap.fee === sellBudget;

  if (!matchesAmount || swap.bought <= 0n || swap.sold <= 0n || swap.fee < 0n)
    throw new AaveInputError(AaveInputIssue.InconsistentQuote);

  // The signed collateral limit includes the fixed CoW fee. The loan premium is paid in debt tokens.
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
      partiallyFillable: false,
      sellTokenBalance: OrderBalance.ERC20,
      buyTokenBalance: OrderBalance.ERC20,
    } satisfies Order,
    appData,
    // The Orderbook can find or create a BUY reference at admission. A SELL ID cannot match.
    quoteId: isBuy ? quoteId : undefined,
  };
}
