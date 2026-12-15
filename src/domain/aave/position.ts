import { MAX_UINT256, bpsToPercentage } from "@cowprotocol/cow-sdk";
import { type AaveQuoteInputs } from "./market";
import { BPS, ceilDiv, min } from "./math";
import {
  AaveInputError,
  AaveInputIssue,
  QuoteError,
  quoteFailure,
} from "./outcome";
import { AaveVersion } from "./types";

const HEALTH_FACTOR_UNIT = 10n ** 18n;
const QUOTE_TO_FILL_HF_MARGIN = 10n ** 15n; // Aim 0.001 above the target health factor.

/** `balance` counts base units. `unit` is the number per whole token, and `price` is the oracle price per token. */
type Asset = { balance: bigint; unit: bigint; price: bigint };

export function loanRepayment(principal: bigint, feeBps: bigint) {
  // Round the fee up. At 5 basis points, borrowing 10,001 means repaying 10,007.
  return principal + ceilDiv(principal * feeBps, BPS);
}

/** Only `principal` reduces debt. `buyAmount` includes the loan fee. `sellAmount` includes the trading fee. */
type BuyTerms = { principal: bigint; buyAmount: bigint; sellAmount: bigint };
/** The quoted sale excludes the fixed fee in collateral. */
type QuotedSwap = { bought: bigint; sold: bigint; fee: bigint };

/** Round up the swap cost before adding the fixed fee. */
function sellCostForBuy(buy: bigint, swap: QuotedSwap) {
  return ceilDiv(buy * swap.sold, swap.bought) + swap.fee;
}

export class AavePosition {
  private readonly collateral: Asset;
  private readonly debt: Asset;
  private readonly principalLimit: bigint;
  private readonly target: bigint;
  private readonly collateralFactor: bigint;
  private readonly otherDebt: bigint;
  private readonly otherAdjustedCollateral: bigint;
  private readonly debtRoundingBuffer: bigint;
  private readonly priceAfterDiscountBps: bigint;
  private readonly collateralDebitBuffer: bigint;
  private readonly flashLoanFeeBps: bigint;
  private readonly saleLimit: bigint;

  constructor(private readonly inputs: AaveQuoteInputs) {
    const { config, position, limits, portfolio } = inputs;
    if (!limits || (limits.version === AaveVersion.V4 && !portfolio))
      throw new AaveInputError(AaveInputIssue.MissingLimits);

    this.collateral = {
      balance: position.collateralBalance.toBigInt(),
      unit: 10n ** BigInt(inputs.collateralDecimals),
      price: inputs.collateralOraclePrice.toBigInt(),
    };
    this.debt = {
      balance: position.debt.toBigInt(),
      unit: 10n ** BigInt(inputs.debtDecimals),
      price: inputs.debtOraclePrice.toBigInt(),
    };
    if (this.collateral.price <= 0n || this.debt.price <= 0n)
      throw new AaveInputError(AaveInputIssue.InvalidPrice);

    this.principalLimit = min(this.debt.balance, limits.flashLiquidity);
    this.target = config.targetHF.toBigInt();
    this.collateralFactor = BigInt(position.collateralFactorBps);
    this.otherDebt = portfolio?.otherDebt ?? 0n;
    this.otherAdjustedCollateral = portfolio?.otherAdjustedCollateral ?? 0n;
    this.debtRoundingBuffer = limits.debtRoundingBuffer;
    this.collateralDebitBuffer = position.collateralDebitBuffer.toBigInt();
    this.flashLoanFeeBps = inputs.flashLoanFeeBps.toBigInt();

    this.priceAfterDiscountBps = BPS - BigInt(config.maxOraclePriceDiscountBps);
    if (this.priceAfterDiscountBps <= 0n)
      throw new AaveInputError(AaveInputIssue.InvalidDiscount);

    // Rounding uses part of the allowance and balance, but no extra cash from the market.
    const approvedSupply = min(
      position.allowance.toBigInt(),
      this.collateral.balance
    );
    const sellLimit = approvedSupply - this.collateralDebitBuffer;
    this.saleLimit =
      sellLimit <= 0n ? 0n : min(sellLimit, limits.collateralLiquidity);
  }

  private adjustedCollateralAfterDebit(debit: bigint) {
    const { collateral } = this;
    const value =
      ((collateral.balance - debit) * collateral.price) / collateral.unit;
    return this.otherAdjustedCollateral + (value * this.collateralFactor) / BPS;
  }

  /** Repaying this reserve in full leaves any other V4 debt untouched. */
  private remainingDebtValue(principal: bigint) {
    const { debt } = this;
    if (principal === debt.balance) return this.otherDebt;

    // A partial repayment can reduce debt by less than the amount paid.
    const rounding = min(principal, this.debtRoundingBuffer);
    const remaining = debt.balance - principal + rounding;
    return this.otherDebt + ceilDiv(remaining * debt.price, debt.unit);
  }

  /** Scale the health factor by `1e18`. With no debt, return `MAX_UINT256`. */
  private healthFactorAfterRepayment(debit: bigint, principal: bigint) {
    const debtValue = this.remainingDebtValue(principal);
    if (debtValue === 0n) return MAX_UINT256;

    return (
      (this.adjustedCollateralAfterDebit(debit) * HEALTH_FACTOR_UNIT) /
      debtValue
    );
  }

  private minimumPrincipal(debit: bigint, target: bigint) {
    const { debt } = this;
    // Divide the remaining adjusted collateral by the target to get the most debt we can leave.
    const allowedDebtValue =
      (this.adjustedCollateralAfterDebit(debit) * HEALTH_FACTOR_UNIT) / target;
    if (allowedDebtValue <= this.otherDebt) return debt.balance;

    // Subtract the debt this trade cannot repay.
    const allowedSelectedDebt =
      ((allowedDebtValue - this.otherDebt) * debt.unit) / debt.price;
    if (allowedSelectedDebt >= debt.balance) return 1n;

    return min(
      debt.balance,
      debt.balance - allowedSelectedDebt + this.debtRoundingBuffer
    );
  }

  /** If the largest loan misses the target even with no collateral spent, no sale can work. */
  get pairCannotReachTarget() {
    return (
      this.debt.balance === 0n ||
      this.saleLimit === 0n ||
      this.healthFactorAfterRepayment(0n, this.principalLimit) < this.target
    );
  }

  /** Round the maximum sale down and reserve room for rounding when shares are withdrawn. */
  private oracleSaleLimit(buy: bigint) {
    const { collateral, debt } = this;
    return (
      (buy * debt.price * collateral.unit * BPS) /
        (collateral.price * debt.unit * this.priceAfterDiscountBps) -
      this.collateralDebitBuffer
    );
  }

  /** Include the trading fee in the SELL limit. */
  sellBudget(buy: bigint) {
    return min(this.oracleSaleLimit(buy), this.saleLimit);
  }

  planRepayment() {
    const { collateral, priceAfterDiscountBps, saleLimit } = this;
    const debtValue = this.remainingDebtValue(0n);
    const adjustedCollateral =
      this.adjustedCollateralAfterDebit(0n) * HEALTH_FACTOR_UNIT;
    if (adjustedCollateral >= this.target * debtValue) {
      throw new AaveInputError(AaveInputIssue.TargetAlreadyMet);
    }

    // Aim slightly higher in case prices or debt change before settlement. The final check uses
    // the borrower's target.
    const target = this.target + QUOTE_TO_FILL_HF_MARGIN;
    const loanRateBps = BPS + this.flashLoanFeeBps;
    const collateralFactor = this.collateralFactor * HEALTH_FACTOR_UNIT;
    const buffer = this.collateralDebitBuffer;

    if (saleLimit === 0n)
      throw new AaveInputError(AaveInputIssue.InsufficientCollateral);

    // Try the lowest allowed price first. If selling collateral there cannot improve the health
    // factor, try the oracle price.
    let improvement =
      target * priceAfterDiscountBps * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      improvement = target * BPS * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      throw new AaveInputError(AaveInputIssue.UnreachableTarget);

    // Round the sale up, cap it and include the rounding buffer before sizing the loan.
    const deficit =
      (target * debtValue - adjustedCollateral) * BPS * collateral.unit;
    const roundingDebit = buffer * collateral.price * collateralFactor;
    const sell = ceilDiv(
      (deficit + roundingDebit) * loanRateBps,
      improvement * collateral.price
    );
    const debit = min(sell, saleLimit) + buffer;
    return min(this.principalLimit, this.minimumPrincipal(debit, target));
  }

  /** Compare the price after fees with the borrower's oracle limits. */
  private oraclePriceFailure(buyAmount: bigint, sellAmount: bigint) {
    const { collateral, debt, inputs } = this;
    if (sellAmount > this.oracleSaleLimit(buyAmount)) {
      const discount = bpsToPercentage(inputs.config.maxOraclePriceDiscountBps);
      return quoteFailure(
        QuoteError.BELOW_ORACLE,
        `quote is more than ${discount}% below the Aave oracle price after fees`
      );
    }

    // V4 also rejects prices too far above the oracle, even when the borrower benefits.
    if (
      inputs.portfolio &&
      buyAmount * debt.price * collateral.unit * BPS >
        sellAmount *
          collateral.price *
          debt.unit *
          (BPS + BigInt(inputs.config.maxOraclePriceDiscountBps))
    ) {
      return quoteFailure(QuoteError.ABOVE_ORACLE);
    }
    return undefined;
  }

  /** Assume we spend the full sell amount plus the rounding buffer. */
  validateBuy({ principal, buyAmount, sellAmount }: BuyTerms) {
    const { inputs } = this;
    const estimatedCollateralDebit = sellAmount + this.collateralDebitBuffer;

    if (principal <= 0n || principal > this.principalLimit)
      return quoteFailure(QuoteError.LOAN_UNAVAILABLE);
    if (sellAmount > this.saleLimit)
      return quoteFailure(
        inputs.portfolio
          ? QuoteError.PAIR_UNREACHABLE
          : QuoteError.COLLATERAL_BUDGET
      );

    const failure = this.oraclePriceFailure(buyAmount, sellAmount);
    if (failure) return failure;

    const projectedHealthFactor = this.healthFactorAfterRepayment(
      estimatedCollateralDebit,
      principal
    );
    if (projectedHealthFactor < this.target)
      return quoteFailure(
        inputs.portfolio
          ? QuoteError.PAIR_UNREACHABLE
          : QuoteError.TARGET_MISSED
      );

    return {
      ok: true,
      estimatedCollateralDebit,
      projectedHealthFactor,
    } as const;
  }

  /** Check the SELL price with fees, then check the BUY we would actually submit. */
  priceBuyFromSell(principal: bigint, buyAmount: bigint, swap: QuotedSwap) {
    const failure = this.oraclePriceFailure(swap.bought, swap.sold + swap.fee);
    if (failure) return failure;
    if (swap.bought < buyAmount)
      return quoteFailure(QuoteError.INSUFFICIENT_PROCEEDS);

    const sellAmount = sellCostForBuy(buyAmount, swap);
    const checks = this.validateBuy({ principal, buyAmount, sellAmount });
    return checks.ok ? { ...checks, sellAmount } : checks;
  }

  private affordablePrincipal(swap: QuotedSwap) {
    const available = this.saleLimit - swap.fee;
    if (available <= 0n) return 0n;

    const proceeds = (available * swap.bought) / swap.sold;
    // Set aside the loan fee before counting how much debt we can repay.
    const rate = BPS + this.flashLoanFeeBps;
    return min(this.principalLimit, (proceeds * BPS) / rate);
  }

  /** Use the quoted rate and keep the fee fixed as the amount changes. */
  findRepaymentForQuote(swap: QuotedSwap) {
    const limit = this.affordablePrincipal(swap);
    if (!limit) return;

    const projectedHealth = (principal: bigint) => {
      const buyAmount = loanRepayment(principal, this.flashLoanFeeBps);
      const sellAmount = sellCostForBuy(buyAmount, swap);
      const result = this.validateBuy({ principal, buyAmount, sellAmount });
      return result.ok ? result.projectedHealthFactor : undefined;
    };

    const atLimit = projectedHealth(limit);
    if (atLimit === undefined) return;

    // If the largest repayment reaches the target but misses the extra 0.001, use it anyway.
    const goal = this.target + QUOTE_TO_FILL_HF_MARGIN;
    if (atLimit < goal) return limit;

    // Look for the smallest repayment that still reaches the extra margin after rounding.
    let low = 1n;
    let high = limit;
    while (low < high) {
      const mid = (low + high) / 2n;
      if ((projectedHealth(mid) ?? 0n) >= goal) high = mid;
      else low = mid + 1n;
    }
    return low;
  }
}
