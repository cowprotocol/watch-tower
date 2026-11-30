import { Order, OrderBalance, OrderKind } from "@cowprotocol/contracts";
import {
  AppDataSdk,
  MAX_UINT256,
  ONE,
  bpsToPercentage,
} from "@cowprotocol/cow-sdk";
import {
  OrderBookApi,
  OrderKind as ApiOrderKind,
  type OrderQuoteRequest,
  OrderQuoteSideKindSell,
  PriceQuality,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";

import type { AavePositionProtector } from "../types/generated";
import { withTimeout } from "../utils/timeout";
import { BPS, HEALTH_FACTOR_UNIT, ceilDiv, tokenUnit } from "../utils/units";

// Size for 1.201 at a 1.20 target to allow for drift between quote and fill.
const QUOTE_TO_FILL_HF_MARGIN = ethers.utils.parseEther("0.001").toBigInt();
export const AAVE_ORDER_VALIDITY_SECONDS = 300;
export const AAVE_ORDERBOOK_TIMEOUT_MS = 15_000;
// Rounded up from the peak signature cost on the pinned V3 and V4 forks.
const AAVE_SIGNATURE_GAS = 150_000;
// The poller checks the UID itself after an uncertain POST.
export const SINGLE_ORDERBOOK_ATTEMPT = { backoffOpts: { numOfAttempts: 1 } };

const appDataSdk = new AppDataSdk();

export type AaveQuoteInputs = Awaited<
  ReturnType<AavePositionProtector["quoteInputs"]>
>;

type Asset = { balance: bigint; unit: bigint; price: bigint };

type Position = {
  collateral: Asset;
  debt: Asset;
  target: bigint;
  collateralFactor: bigint;
};

function adjustedCollateralAfterDebit(
  { collateral, collateralFactor }: Position,
  collateralDebit: bigint
) {
  const collateralValue =
    ((collateral.balance - collateralDebit) * collateral.price) /
    collateral.unit;
  return (collateralValue * collateralFactor) / BPS;
}

function healthAfterRepayment(
  position: Position,
  collateralDebit: bigint,
  proceeds: bigint
) {
  const { debt } = position;
  const remainingDebt = debt.balance - proceeds;
  if (remainingDebt <= 0n) return MAX_UINT256;

  // Round the debt value up so the quote check does not overstate HF.
  const debtValue = ceilDiv(remainingDebt * debt.price, debt.unit);
  return (
    (adjustedCollateralAfterDebit(position, collateralDebit) *
      HEALTH_FACTOR_UNIT) /
    debtValue
  );
}

function minimumHealthProceeds(position: Position, collateralDebit: bigint) {
  // Invert the rounded HF estimate to get a bound in debt-token base units.
  const { debt, target } = position;
  const maxDebtValue =
    (adjustedCollateralAfterDebit(position, collateralDebit) *
      HEALTH_FACTOR_UNIT) /
    target;
  const maxDebt = (maxDebtValue * debt.unit) / debt.price;
  return maxDebt >= debt.balance ? ONE : debt.balance - maxDebt;
}

// Flash-loan sizing

export function estimateCollateralDebit(
  { flashLoanFeeBps, collateralDebitBuffer }: AaveQuoteInputs,
  principal: bigint
) {
  return (
    ceilDiv(principal * (BPS + flashLoanFeeBps.toBigInt()), BPS) +
    collateralDebitBuffer.toBigInt()
  );
}

export function fitsCollateralBudget(
  { allowance, collateralBalance }: AaveQuoteInputs,
  debit: bigint
) {
  // The borrower sets the spending limit with their collateral approval.
  return allowance.gte(debit) && collateralBalance.gte(debit);
}

function sizeFlashLoan(
  position: Position,
  inputs: AaveQuoteInputs,
  priceAfterDiscountBps: bigint
) {
  const { collateral, debt } = position;
  const debtValue = ceilDiv(debt.balance * debt.price, debt.unit);
  const adjustedCollateral =
    adjustedCollateralAfterDebit(position, 0n) * HEALTH_FACTOR_UNIT;
  if (adjustedCollateral >= position.target * debtValue) {
    throw new Error(
      "The latest Aave collateral factor already meets the target. Refresh the position collateral configuration before selling."
    );
  }

  const target = position.target + QUOTE_TO_FILL_HF_MARGIN;
  const collateralFactor = position.collateralFactor * HEALTH_FACTOR_UNIT;
  const loanRateBps = BPS + inputs.flashLoanFeeBps.toBigInt();
  const debitBuffer = inputs.collateralDebitBuffer.toBigInt();
  const deficit =
    (target * debtValue - adjustedCollateral) * BPS * collateral.unit;

  const floorImprovement = target * priceAfterDiscountBps - collateralFactor;
  let principal: bigint;
  if (floorImprovement > 0n) {
    // The price floor is based on the full collateral debit.
    const requiredDebit = ceilDiv(deficit, floorImprovement * collateral.price);
    const headroom = requiredDebit - debitBuffer - ONE;
    principal = headroom > 0n ? (headroom * BPS) / loanRateBps + ONE : ONE;
  } else {
    // At the oracle price, the principal earns proceeds and the full debit
    // reduces collateral. Allow one extra unit for rounding up the premium.
    const oracleImprovement =
      target * BPS * BPS - collateralFactor * loanRateBps;
    if (oracleImprovement <= 0n) {
      throw new Error(
        "Aave target health factor is unreachable even at the Aave oracle price"
      );
    }
    const roundingCost =
      collateralFactor * (debitBuffer + ONE) * collateral.price;
    principal = ceilDiv(
      (deficit + roundingCost) * BPS,
      oracleImprovement * collateral.price
    );
  }

  const collateralBudget = inputs.allowance.lt(inputs.collateralBalance)
    ? inputs.allowance.toBigInt()
    : inputs.collateralBalance.toBigInt();
  const availableForPrincipal = collateralBudget - debitBuffer;
  const maxPrincipal =
    availableForPrincipal > 0n
      ? (availableForPrincipal * BPS) / loanRateBps
      : 0n;
  if (maxPrincipal === 0n) {
    throw new Error(
      "Aave collateral approval or supply cannot cover the target"
    );
  }
  if (principal > maxPrincipal) principal = maxPrincipal;
  return { principal, debit: estimateCollateralDebit(inputs, principal) };
}

// CoW quote and position checks

export async function quoteAaveProtection(
  api: Pick<OrderBookApi, "getQuote">,
  protector: string,
  validTo: number,
  setupId: string,
  inputs: AaveQuoteInputs,
  timeoutMs = AAVE_ORDERBOOK_TIMEOUT_MS
) {
  const { config, flashLender } = inputs;
  const position: Position = {
    collateral: {
      balance: inputs.collateralBalance.toBigInt(),
      unit: tokenUnit(inputs.collateralDecimals),
      price: inputs.collateralOraclePrice.toBigInt(),
    },
    debt: {
      balance: inputs.debtAmount.toBigInt(),
      unit: tokenUnit(inputs.debtDecimals),
      price: inputs.debtOraclePrice.toBigInt(),
    },
    target: config.targetHF.toBigInt(),
    collateralFactor: BigInt(inputs.collateralFactorBps),
  };

  const { collateral, debt } = position;
  if (collateral.price <= 0n || debt.price <= 0n)
    throw new Error("Invalid Aave oracle price");
  const maxDiscount = BigInt(config.maxOraclePriceDiscountBps);
  if (maxDiscount >= BPS) throw new Error("Invalid Aave oracle discount");
  const priceAfterDiscountBps = BPS - maxDiscount;

  // Convert collateral base units into debt-token base units at the price floor.
  const { principal: flashLoanPrincipal, debit: estimatedCollateralDebit } =
    sizeFlashLoan(position, inputs, priceAfterDiscountBps);
  const minimumOracleProceeds = ceilDiv(
    estimatedCollateralDebit *
      collateral.price *
      debt.unit *
      priceAfterDiscountBps,
    debt.price * collateral.unit * BPS
  );
  const sellAmountBeforeFee = flashLoanPrincipal.toString();

  const ruleTag = `aave-rule-${setupId.toLowerCase()}`;
  // Solvers use the flashloan metadata to borrow the sell token for settlement.
  const {
    metadata: { utm, ...metadata },
    ...document
  } = await appDataSdk.generateAppDataDoc({
    appCode: "aave-protection-poc",
    metadata: {
      utm: { utmContent: ruleTag },
      flashloan: {
        liquidityProvider: flashLender,
        protocolAdapter: protector,
        receiver: protector,
        token: config.collateralToken,
        amount: sellAmountBeforeFee,
      },
    },
  });
  // The handler hashes the same JSON bytes, so preserve the document's key order.
  const appDataPrefix = `{"metadata":{"utm":{"utmContent":"${ruleTag}"`;
  const appData = JSON.stringify({
    metadata: { utm: { utmContent: ruleTag, ...utm }, ...metadata },
    ...document,
  });
  if (!appData.startsWith(appDataPrefix)) {
    throw new Error("Aave appData does not match the handler prefix");
  }
  const appDataSuffix = appData.slice(appDataPrefix.length);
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
    kind: OrderQuoteSideKindSell.SELL,
    sellAmountBeforeFee,
    priceQuality: PriceQuality.OPTIMAL,
    signingScheme: SigningScheme.EIP1271,
    verificationGasLimit: AAVE_SIGNATURE_GAS,
  };
  const { id: quoteId, quote } = await withTimeout(
    api.getQuote(request, SINGLE_ORDERBOOK_ATTEMPT),
    Math.min(timeoutMs, AAVE_ORDERBOOK_TIMEOUT_MS),
    "Aave flash-loan quote"
  );

  // The order sells the full loan principal, including the quoted CoW fee.
  const quotedProceeds = BigInt(quote.buyAmount);
  if (
    quoteId === undefined ||
    quote.sellToken?.toLowerCase() !== terms.sellToken.toLowerCase() ||
    quote.buyToken?.toLowerCase() !== terms.buyToken.toLowerCase() ||
    quote.kind !== ApiOrderKind.SELL ||
    quote.validTo !== validTo ||
    quote.appDataHash !== appDataHash ||
    BigInt(quote.sellAmount) + BigInt(quote.feeAmount) !== flashLoanPrincipal ||
    quotedProceeds <= 0n
  ) {
    throw new Error("CoW returned an inconsistent flash-loan quote");
  }

  if (quotedProceeds < minimumOracleProceeds) {
    const discountPercent = bpsToPercentage(config.maxOraclePriceDiscountBps);
    return {
      reason: `quote is more than ${discountPercent}% below the Aave oracle price after fees`,
    };
  }
  const minimumDebtProceeds = minimumHealthProceeds(
    position,
    estimatedCollateralDebit
  );
  if (quotedProceeds < minimumDebtProceeds)
    return { reason: "quote projects a health factor below the target" };

  // Sell quote IDs match the pair and sell amount. The signed buy limit can
  // allow price movement within the user's health factor and oracle bounds.
  const buyAmount =
    minimumDebtProceeds > minimumOracleProceeds
      ? minimumDebtProceeds
      : minimumOracleProceeds;

  return {
    order: {
      ...terms,
      appData: appDataHash,
      sellAmount: sellAmountBeforeFee,
      buyAmount: buyAmount.toString(),
      feeAmount: "0",
      kind: OrderKind.SELL,
      partiallyFillable: false,
      sellTokenBalance: OrderBalance.ERC20,
      buyTokenBalance: OrderBalance.ERC20,
    } satisfies Order,
    estimatedCollateralDebit,
    projectedHealthFactor: healthAfterRepayment(
      position,
      estimatedCollateralDebit,
      buyAmount
    ),
    appData,
    appDataSuffix,
    quoteId,
  };
}
