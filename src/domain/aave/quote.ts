import { Order, OrderBalance, OrderKind } from "@cowprotocol/contracts";
import { AppDataSdk } from "@cowprotocol/cow-sdk";
import {
  OrderBookApi,
  type OrderQuoteRequest,
  OrderQuoteSideKindBuy,
  OrderQuoteSideKindSell,
  PriceQuality,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";

import { withTimeout } from "../../utils/timeout";
import {
  AAVE_REQUEST_TIMEOUT_MS,
  needsQuote,
  type AaveQuoteInputs,
} from "./market";
import { AavePosition, loanRepayment } from "./position";
import {
  AaveInputError,
  aaveErrorReason,
  quoteFailure,
  type QuoteFailure,
} from "./outcome";

export const AAVE_ORDER_VALIDITY_SECONDS = 300;
export { readAaveQuoteInputs } from "./market";
export {
  aaveRequestTimeout,
  encodeProtectionQuote,
  prepareAaveOrder,
} from "./preview";
export const AAVE_ORDERBOOK_TIMEOUT_MS = AAVE_REQUEST_TIMEOUT_MS;

// Leave one third of the quote window for a V4 SELL estimate.
const SELL_FALLBACK_BUDGET_DIVISOR = 3;
// Rounded up from the peak signature cost on the pinned V3 and V4 forks.
const AAVE_SIGNATURE_GAS = 150_000;
// The poller checks the UID itself after an uncertain POST.
export const SINGLE_ORDERBOOK_ATTEMPT = { backoffOpts: { numOfAttempts: 1 } };

const appDataSdk = new AppDataSdk();

type PricingSide = { kind: "buy" } | { kind: "sell"; budget: bigint };

/**
 * Prices a full-fill BUY for the selected debt. V4 portfolio rules can use a bounded SELL
 * quote to price the same BUY when the initial BUY quotes are unusable.
 * @returns Order terms and their projected effect on the position, or a reason to skip submission.
 */
export async function quoteAaveProtection(
  api: Pick<OrderBookApi, "getQuote">,
  protector: string,
  validTo: number,
  inputs: AaveQuoteInputs,
  timeoutMs = AAVE_ORDERBOOK_TIMEOUT_MS
) {
  if (!needsQuote(inputs) || !inputs.limits)
    return quoteFailure("QUOTE_UNAVAILABLE");
  if (inputs.limits.flashLiquidity <= 0n)
    return quoteFailure("LOAN_UNAVAILABLE");

  const sizing = new AavePosition(inputs);
  if (inputs.portfolio && sizing.pairCannotReachTarget)
    return quoteFailure("PAIR_UNREACHABLE");

  const principal = sizing.planRepayment();
  const request = {
    api,
    protector,
    inputs,
    validTo: inputs.config.expiry
      ? Math.min(validTo, inputs.config.expiry)
      : validTo,
  };
  const budgetMs = Math.min(timeoutMs, AAVE_ORDERBOOK_TIMEOUT_MS);
  const deadline = Date.now() + budgetMs;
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

  // A SELL estimate can price the original V4 repayment even if its BUY quote failed.
  let buyFailure: QuoteFailure;
  try {
    const result = await buyQuote;
    if (result.ok) return result;
    buyFailure = result;
  } catch (error) {
    buyFailure = quoteFailure("QUOTE_UNAVAILABLE", aaveErrorReason(error));
  }

  const buy = loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());
  const budget = sizing.sellBudget(buy);
  if (budget <= 0n) return quoteFailure("PAIR_UNREACHABLE");
  try {
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      principal,
      deadline,
      { kind: "sell", budget }
    );
    const priced = sizing.priceBuyFromSell(principal, buy, swap);
    if (!priced.ok) {
      return priced.code === "INSUFFICIENT_PROCEEDS" &&
        buyFailure.code === "PAIR_UNREACHABLE"
        ? buyFailure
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
      "QUOTE_UNAVAILABLE",
      `BUY quote failed (${buyFailure.reason}). SELL fallback failed (${sellFailure}).`
    );
  }
}

type PricingRequest = {
  api: Pick<OrderBookApi, "getQuote">;
  protector: string;
  inputs: AaveQuoteInputs;
  validTo: number;
};

async function priceBuyWithOneResize(
  request: PricingRequest,
  sizing: AavePosition,
  principal: bigint,
  deadline: number
) {
  const price = async (amount: bigint) => {
    const { swap, ...quote } = await fetchProtectionQuote(
      request,
      amount,
      deadline,
      { kind: "buy" }
    );
    const checks = sizing.validateBuy({
      principal: amount,
      buyAmount: swap.bought,
      sellAmount: swap.sold + swap.fee,
    });
    return { swap, result: checks.ok ? { ...quote, ...checks } : checks };
  };

  const { swap, result } = await price(principal);
  if (result.ok || result.code === "ABOVE_ORACLE") return result;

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
  side: PricingSide
) {
  const { config, flashLender } = inputs;
  const buyAmount = loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());

  const document = await appDataSdk.generateAppDataDoc({
    appCode:
      inputs.partialGeneration === undefined
        ? "aave-protection-poc"
        : `aave-protection-${inputs.partialGeneration}`,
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
  // The partial handler verifies the exact appCode prefix against this registration.
  const appData = JSON.stringify(
    inputs.partialGeneration === undefined
      ? document
      : { appCode: document.appCode, ...document }
  );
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
    ...(side.kind === "buy"
      ? {
          kind: OrderQuoteSideKindBuy.BUY as const,
          buyAmountAfterFee: buyAmount.toString(),
        }
      : {
          kind: OrderQuoteSideKindSell.SELL as const,
          sellAmountBeforeFee: side.budget.toString(),
        }),
    priceQuality: PriceQuality.OPTIMAL,
    signingScheme: SigningScheme.EIP1271,
    verificationGasLimit: AAVE_SIGNATURE_GAS,
  };

  const remaining = deadline - Date.now();
  if (remaining <= 0)
    throw new AaveInputError("Aave flash-loan quote budget elapsed");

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
    quote.kind !== side.kind ||
    quote.validTo !== validTo ||
    quote.appDataHash !== appDataHash
  )
    throw new AaveInputError("CoW returned an inconsistent flash-loan quote");

  // A BUY fixes the debt proceeds. A SELL fixes total collateral including the trading fee.
  const swap = {
    bought: BigInt(quote.buyAmount),
    sold: BigInt(quote.sellAmount),
    fee: BigInt(quote.feeAmount),
  };
  const matchesAmount =
    side.kind === "buy"
      ? swap.bought === buyAmount
      : swap.sold + swap.fee === side.budget;

  if (!matchesAmount || swap.bought <= 0n || swap.sold <= 0n || swap.fee < 0n)
    throw new AaveInputError("CoW returned an inconsistent flash-loan quote");

  // The signed collateral limit includes the fixed CoW fee. The loan premium is paid in debt tokens.
  return {
    swap,
    principal,
    ...(inputs.partialGeneration !== undefined && {
      partialGeneration: inputs.partialGeneration,
    }),
    order: {
      ...terms,
      appData: appDataHash,
      sellAmount: (swap.sold + swap.fee).toString(),
      buyAmount: buyAmount.toString(),
      feeAmount: "0",
      kind: OrderKind.BUY,
      partiallyFillable: inputs.partialGeneration !== undefined,
      sellTokenBalance: OrderBalance.ERC20,
      buyTokenBalance: OrderBalance.ERC20,
    } satisfies Order,
    appData,
    // The Orderbook can find or create a BUY reference at admission. A SELL ID cannot match.
    quoteId: side.kind === "buy" ? quoteId : undefined,
  };
}
