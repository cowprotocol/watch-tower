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
const QUOTE_TO_FILL_HF_MARGIN = 10n ** 15n;

/** The balance in base units, the number of base units per whole token (`unit`) and the oracle price per whole token. */
type Asset = { balance: bigint; unit: bigint; price: bigint };

/** Returns the principal plus the flash loan fee rounded up to a whole base unit. */
export function loanRepayment(principal: bigint, feeBps: bigint) {
  // At 5 basis points the fee on 10,001 units rounds up to 6.
  return principal + ceilDiv(principal * feeBps, BPS);
}

/** The debt to repay (`principal`), debt tokens to buy including the loan fee, and collateral to sell including the trading fee. */
type BuyTerms = { principal: bigint; buyAmount: bigint; sellAmount: bigint };
/** `bought` counts debt token base units. `sold` and `fee` count collateral token base units, and `sold` excludes the fee. */
type QuotedSwap = { bought: bigint; sold: bigint; fee: bigint };

/** Estimates the collateral needed for the requested BUY at the quoted rate, including the fixed trading fee. */
function sellCostForBuy(buy: bigint, swap: QuotedSwap) {
  return ceilDiv(buy * swap.sold, swap.bought) + swap.fee;
}

/** A borrower's balances, prices and limits at one block. Watchtower uses them to size and check repayments. */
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

  /** Calculates the loan and sale limits from the borrower's balances, approval and available liquidity. */
  constructor(private readonly inputs: AaveQuoteInputs) {
    const { config, position, limits, portfolio } = inputs;
    const totals =
      limits?.version === AaveVersion.V4 ? portfolio : inputs.v3Totals;
    if (!limits || !totals)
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

    // The most we can repay is the smaller of the outstanding debt and the lender's flash loan limit.
    this.principalLimit = min(this.debt.balance, limits.flashLiquidity);
    this.target = config.targetHF.toBigInt();
    this.collateralFactor = BigInt(position.collateralFactorBps);
    this.otherDebt = totals.otherDebt;
    this.otherAdjustedCollateral = totals.otherAdjustedCollateral;
    this.debtRoundingBuffer = limits.debtRoundingBuffer;
    this.collateralDebitBuffer = position.collateralDebitBuffer.toBigInt();
    this.flashLoanFeeBps = inputs.flashLoanFeeBps.toBigInt();

    this.priceAfterDiscountBps = BPS - BigInt(config.maxOraclePriceDiscountBps);
    if (this.priceAfterDiscountBps <= 0n)
      throw new AaveInputError(AaveInputIssue.InvalidDiscount);

    // Rounding can use extra collateral and approval. The market only pays out the amount we sell.
    const approvedSupply = min(
      position.allowance.toBigInt(),
      this.collateral.balance
    );
    const sellLimit = approvedSupply - this.collateralDebitBuffer;
    this.saleLimit =
      sellLimit <= 0n ? 0n : min(sellLimit, limits.collateralLiquidity);
  }

  /** Calculates how much collateral counts toward the health factor after the withdrawal and any rounding. */
  private adjustedCollateralAfterDebit(debit: bigint) {
    const { collateral } = this;
    const value =
      ((collateral.balance - debit) * collateral.price) / collateral.unit;
    return this.otherAdjustedCollateral + (value * this.collateralFactor) / BPS;
  }

  /** Returns the value of all debt left after the repayment, including debt in other reserves. */
  private remainingDebtValue(principal: bigint) {
    const { debt } = this;
    if (principal === debt.balance) return this.otherDebt;

    // Rounding can leave extra debt after a partial payment. The balance cannot exceed the original debt.
    const rounding = min(principal, this.debtRoundingBuffer);
    const remaining = debt.balance - principal + rounding;
    return this.otherDebt + ceilDiv(remaining * debt.price, debt.unit);
  }

  /** Returns adjusted collateral divided by remaining debt, scaled by 1e18. With no debt, returns MAX_UINT256. */
  private healthFactorAfterRepayment(debit: bigint, principal: bigint) {
    const debtValue = this.remainingDebtValue(principal);
    if (debtValue === 0n) return MAX_UINT256;

    return (
      (this.adjustedCollateralAfterDebit(debit) * HEALTH_FACTOR_UNIT) /
      debtValue
    );
  }

  /** Estimates the debt to repay after a withdrawal reduces the collateral balance by `debit` base units, including rounding. */
  private minimumPrincipal(debit: bigint, target: bigint) {
    const { debt } = this;
    // The remaining adjusted collateral divided by the target gives the most debt the borrower can keep.
    const allowedDebtValue =
      (this.adjustedCollateralAfterDebit(debit) * HEALTH_FACTOR_UNIT) / target;
    // If the other reserves use up the entire debt limit, this reserve must be repaid in full.
    if (allowedDebtValue <= this.otherDebt) return debt.balance;

    // Debt in other reserves reduces how much of this debt token the borrower can still owe.
    const allowedSelectedDebt =
      ((allowedDebtValue - this.otherDebt) * debt.unit) / debt.price;
    // A flash loan must be at least one base unit.
    if (allowedSelectedDebt >= debt.balance) return 1n;

    return min(
      debt.balance,
      debt.balance - allowedSelectedDebt + this.debtRoundingBuffer
    );
  }

  /** Returns true if there is no debt to repay, no collateral to sell, or the largest loan would miss the target even with no sale. */
  get pairCannotReachTarget() {
    return (
      this.debt.balance === 0n ||
      this.saleLimit === 0n ||
      this.healthFactorAfterRepayment(0n, this.principalLimit) < this.target
    );
  }

  /** Returns the most collateral the borrower can spend for the requested debt tokens at the lowest allowed price. */
  private oracleSaleLimit(buy: bigint) {
    const { collateral, debt } = this;
    // The sale limit rounds down. The buffer covers any extra collateral lost when the withdrawal rounds up.
    return (
      (buy * debt.price * collateral.unit * BPS) /
        (collateral.price * debt.unit * this.priceAfterDiscountBps) -
      this.collateralDebitBuffer
    );
  }

  /** Returns the most collateral a SELL quote can spend, including fees, within the borrower's price and withdrawal limits. */
  sellBudget(buy: bigint) {
    return min(this.oracleSaleLimit(buy), this.saleLimit);
  }

  /** Estimates the flash loan amount needed to reach the target health factor before we have an Orderbook quote. */
  planRepayment() {
    const { collateral, priceAfterDiscountBps, saleLimit } = this;
    const debtValue = this.remainingDebtValue(0n);
    const adjustedCollateral =
      this.adjustedCollateralAfterDebit(0n) * HEALTH_FACTOR_UNIT;
    if (adjustedCollateral >= this.target * debtValue) {
      throw new AaveInputError(AaveInputIssue.TargetAlreadyMet);
    }

    // The estimate adds 0.001 in case prices change before settlement. The quote only needs to reach the borrower's target.
    const target = this.target + QUOTE_TO_FILL_HF_MARGIN;
    const loanRateBps = BPS + this.flashLoanFeeBps;
    const collateralFactor = this.collateralFactor * HEALTH_FACTOR_UNIT;
    const buffer = this.collateralDebitBuffer;

    if (saleLimit === 0n)
      throw new AaveInputError(AaveInputIssue.InsufficientCollateral);

    // If selling at the largest allowed discount cannot bring the borrower closer to the target, we try the oracle price.
    let improvement =
      target * priceAfterDiscountBps * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      improvement = target * BPS * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      throw new AaveInputError(AaveInputIssue.UnreachableTarget);

    // The shortfall is the adjusted collateral needed at the target minus what the borrower has.
    const deficit =
      (target * debtValue - adjustedCollateral) * BPS * collateral.unit;
    // Withdrawals can round up. That extra collateral buys no debt tokens.
    const roundingDebit = buffer * collateral.price * collateralFactor;
    // Include the flash loan fee, then round up to the next collateral base unit.
    const sell = ceilDiv(
      (deficit + roundingDebit) * loanRateBps,
      improvement * collateral.price
    );
    // Withdrawal rounding can cost extra collateral even when the sale reaches its limit.
    const debit = min(sell, saleLimit) + buffer;
    return min(this.principalLimit, this.minimumPrincipal(debit, target));
  }

  /** Checks the minimum price after fees. V4 also sets a maximum price. */
  private validateQuotePrice(buyAmount: bigint, sellAmount: bigint) {
    const { collateral, debt, inputs } = this;
    if (sellAmount > this.oracleSaleLimit(buyAmount)) {
      const discount = bpsToPercentage(inputs.config.maxOraclePriceDiscountBps);
      return quoteFailure(
        QuoteError.BELOW_ORACLE,
        `quote is more than ${discount}% below the Aave oracle price after fees`
      );
    }

    // V4 also rejects quotes that buy too many debt tokens relative to the oracle price.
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
    return { ok: true } as const;
  }

  /** Checks the BUY against the borrower's limits. Returns the projected health factor and collateral debit including rounding, or the reason the order fails. */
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

    const price = this.validateQuotePrice(buyAmount, sellAmount);
    if (!price.ok) return price;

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

  /** Estimates and checks the BUY using the SELL price. Both prices must meet the borrower's oracle limits after fees. */
  priceBuyFromSell(principal: bigint, buyAmount: bigint, swap: QuotedSwap) {
    const price = this.validateQuotePrice(swap.bought, swap.sold + swap.fee);
    if (!price.ok) return price;
    if (swap.bought < buyAmount)
      return quoteFailure(QuoteError.INSUFFICIENT_PROCEEDS);

    // A SELL can buy more than the lender needs. The BUY covers only the principal and loan fee.
    const sellAmount = sellCostForBuy(buyAmount, swap);
    const checks = this.validateBuy({ principal, buyAmount, sellAmount });
    return checks.ok ? { ...checks, sellAmount } : checks;
  }

  /** Calculates the largest loan the available collateral can cover at the quoted rate after both fees. */
  private affordablePrincipal(swap: QuotedSwap) {
    const available = this.saleLimit - swap.fee;
    if (available <= 0n) return 0n;

    const proceeds = (available * swap.bought) / swap.sold;
    // Part of the debt tokens we buy goes to the flash lender as a fee.
    const rate = BPS + this.flashLoanFeeBps;
    return min(this.principalLimit, (proceeds * BPS) / rate);
  }

  /** Returns a repayment that reaches the target at this rate, or `undefined` if no loan is affordable or the largest one fails validation. */
  findRepaymentForQuote(swap: QuotedSwap) {
    const limit = this.affordablePrincipal(swap);
    if (!limit) return;

    /** Returns the projected health factor for this loan amount, or undefined if the repayment fails any check. */
    const projectedHealth = (principal: bigint) => {
      const buyAmount = loanRepayment(principal, this.flashLoanFeeBps);
      const sellAmount = sellCostForBuy(buyAmount, swap);
      const result = this.validateBuy({ principal, buyAmount, sellAmount });
      return result.ok ? result.projectedHealthFactor : undefined;
    };

    const atLimit = projectedHealth(limit);
    if (atLimit === undefined) return;

    // The largest loan reaches the target. It still qualifies if it misses the extra 0.001.
    const goal = this.target + QUOTE_TO_FILL_HF_MARGIN;
    if (atLimit < goal) return limit;

    // The search looks for the smallest loan that still covers the extra margin after rounding.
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
