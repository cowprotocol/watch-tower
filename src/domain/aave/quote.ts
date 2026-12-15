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

const SELL_FALLBACK_BUDGET_DIVISOR = 3;
// We rounded up the highest signature gas cost measured on the pinned V3 and V4 forks.
const AAVE_SIGNATURE_GAS = 150_000;

const appDataSdk = new AppDataSdk();

/** V4 can use a SELL quote to estimate collateral. We always build a BUY for the debt tokens. */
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

  // The oracle gives us a starting amount. The quote may change it.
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
  // V4 saves a third of the time for a SELL quote. V3 uses it all for BUY quotes.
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
      // If the SELL also falls short, keep the BUY error that explains why the pair cannot reach
      // the target.
      return priced.code === QuoteError.INSUFFICIENT_PROCEEDS &&
        buyResult.code === QuoteError.PAIR_UNREACHABLE
        ? buyResult
        : priced;
    }
    // Change only the collateral limit. Keep the debt amount fixed.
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

type PricingRequest = {
  api: Pick<OrderBookApi, "getQuote">;
  protector: string;
  inputs: AaveQuoteInputs;
  validTo: number;
};

/** Try one new loan size. Changing the amount at the same rate cannot fix a price above V4's upper limit. */
async function priceBuyWithOneResize(
  request: PricingRequest,
  sizing: AavePosition,
  principal: bigint,
  deadline: number
) {
  /** Even a rejected amount gives us a rate to try another size. */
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

  // Get a fresh quote because changing the amount can change the price and fee.
  const resized = sizing.findRepaymentForQuote(swap);
  if (resized === undefined || resized === principal) return result;
  return (await price(resized)).result;
}

async function fetchProtectionQuote(
  { api, protector, inputs, validTo }: PricingRequest,
  principal: bigint,
  deadline: number,
  sellBudget?: bigint
) {
  const { config, flashLender } = inputs;
  const isBuy = sellBudget === undefined;
  const buyAmount = loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt());

  // Rebuild `appData` for each loan size so its signed hash covers the right amount.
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

  // The Orderbook accepts `verificationGasLimit` even though this SDK type omits it.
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

  // A BUY fixes the debt tokens we receive. A SELL fixes the collateral we spend, including the
  // fee.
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

  // The trading fee comes out of collateral. We pay the flash loan fee in debt tokens.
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
      partiallyFillable: true,
      sellTokenBalance: OrderBalance.ERC20,
      buyTokenBalance: OrderBalance.ERC20,
    } satisfies Order,
    appData,
    // The Orderbook can find or create a BUY quote. A SELL quote ID won't work.
    quoteId: isBuy ? quoteId : undefined,
  };
}
