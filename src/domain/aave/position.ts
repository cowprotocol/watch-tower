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
const QUOTE_TO_FILL_HF_MARGIN = 10n ** 15n; // 0.001 health-factor units

/** Token balance in base units, units per whole token and oracle price per whole token. */
type Asset = { balance: bigint; unit: bigint; price: bigint };

/** Debt tokens the BUY must deliver to repay the lender, including the premium. */
export function loanRepayment(principal: bigint, feeBps: bigint) {
  // At 5 bps a loan of 10,001 costs 6 extra units because the premium rounds up.
  return principal + ceilDiv(principal * feeBps, BPS);
}

/**
 * Only principal reduces the Aave debt. buyAmount includes the premium and sellAmount
 * includes the trading fee.
 */
type BuyTerms = { principal: bigint; buyAmount: bigint; sellAmount: bigint };
/** Amounts exchanged at the quoted rate. The fixed fee is paid separately in collateral. */
type QuotedSwap = { bought: bigint; sold: bigint; fee: bigint };

/** Rounds swap cost up to a collateral base unit, then adds the full fixed fee. */
function sellCostForBuy(buy: bigint, swap: QuotedSwap) {
  return ceilDiv(buy * swap.sold, swap.bought) + swap.fee;
}

/** Sizes the selected repayment and checks its effect on the entire position. */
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

  /**
   * Convert the snapshot to integer amounts once. Approval, available collateral and market
   * liquidity each put a separate cap on the sale.
   */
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

    // Reserve enough collateral for share rounding even when the full sale limit is spent.
    const approvedSupply = min(
      position.allowance.toBigInt(),
      this.collateral.balance
    );
    const sellLimit = approvedSupply - this.collateralDebitBuffer;
    this.saleLimit =
      sellLimit <= 0n ? 0n : min(sellLimit, limits.collateralLiquidity);
  }

  /** Apply each collateral factor after subtracting the selected withdrawal. */
  private adjustedCollateralAfterDebit(debit: bigint) {
    const { collateral } = this;
    const value =
      ((collateral.balance - debit) * collateral.price) / collateral.unit;
    return this.otherAdjustedCollateral + (value * this.collateralFactor) / BPS;
  }

  /**
   * Value all debt after repayment. Full repayment clears the selected asset, but other V4
   * debt remains.
   */
  private remainingDebtValue(principal: bigint) {
    const { debt } = this;
    if (principal === debt.balance) return this.otherDebt;

    // Share rounding can leave some of a partial repayment outstanding.
    const rounding = min(principal, this.debtRoundingBuffer);
    const remaining = debt.balance - principal + rounding;
    return this.otherDebt + ceilDiv(remaining * debt.price, debt.unit);
  }

  /** Whole-position health factor, scaled by 1e18, or MAX_UINT256 when no debt remains. */
  private healthFactorAfterRepayment(debit: bigint, principal: bigint) {
    const debtValue = this.remainingDebtValue(principal);
    if (debtValue === 0n) return MAX_UINT256;

    return (
      (this.adjustedCollateralAfterDebit(debit) * HEALTH_FACTOR_UNIT) /
      debtValue
    );
  }

  /** Minimum selected debt to repay after withdrawing this collateral. */
  private minimumPrincipal(debit: bigint, target: bigint) {
    const { debt } = this;
    // Rearrange health factor = adjusted collateral / debt to find how much
    // debt may remain once the collateral has been sold.
    const allowedDebtValue =
      (this.adjustedCollateralAfterDebit(debit) * HEALTH_FACTOR_UNIT) / target;
    if (allowedDebtValue <= this.otherDebt) return debt.balance;

    // Other debt remains outstanding even if this asset is fully repaid.
    const allowedSelectedDebt =
      ((allowedDebtValue - this.otherDebt) * debt.unit) / debt.price;
    if (allowedSelectedDebt >= debt.balance) return 1n;

    return min(
      debt.balance,
      debt.balance - allowedSelectedDebt + this.debtRoundingBuffer
    );
  }

  /** Even a free repayment up to the lender's limit must restore the whole account. */
  get pairCannotReachTarget() {
    return (
      this.debt.balance === 0n ||
      this.saleLimit === 0n ||
      this.healthFactorAfterRepayment(0n, this.principalLimit) < this.target
    );
  }

  /** Round the oracle cap down, reserving collateral for share rounding. */
  private oracleSaleLimit(buy: bigint) {
    const { collateral, debt } = this;
    return (
      (buy * debt.price * collateral.unit * BPS) /
        (collateral.price * debt.unit * this.priceAfterDiscountBps) -
      this.collateralDebitBuffer
    );
  }

  /** Maximum collateral to offer for a SELL estimate, including the fixed trading fee. */
  sellBudget(buy: bigint) {
    return min(this.oracleSaleLimit(buy), this.saleLimit);
  }

  /** Estimate the principal at the borrower's oracle floor, allowing for drift before settlement. */
  planRepayment() {
    const { collateral, priceAfterDiscountBps, saleLimit } = this;
    const debtValue = this.remainingDebtValue(0n);
    const adjustedCollateral =
      this.adjustedCollateralAfterDebit(0n) * HEALTH_FACTOR_UNIT;
    if (adjustedCollateral >= this.target * debtValue) {
      throw new AaveInputError(AaveInputIssue.TargetAlreadyMet);
    }

    // Prices and debt can move between quoting and settlement. Aim slightly
    // above the target here, but enforce the borrower's actual target in validateBuy.
    const target = this.target + QUOTE_TO_FILL_HF_MARGIN;
    const loanRateBps = BPS + this.flashLoanFeeBps;
    const collateralFactor = this.collateralFactor * HEALTH_FACTOR_UNIT;
    const buffer = this.collateralDebitBuffer;

    if (saleLimit === 0n)
      throw new AaveInputError(AaveInputIssue.InsufficientCollateral);

    // Solve target * remainingDebt <= remainingCollateral * liquidationThreshold.
    // At the floor, each unit sold repays priceAfterDiscountBps / loanRateBps
    // of its oracle value. If that cannot improve HF, try the oracle price.
    let improvement =
      target * priceAfterDiscountBps * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      improvement = target * BPS * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      throw new AaveInputError(AaveInputIssue.UnreachableTarget);

    // Round the required sale up, cap it at available collateral, and size the loan at that debit.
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

  /** Check the fee-inclusive proceeds against the borrower's oracle tolerance. */
  private oraclePriceFailure(buyAmount: bigint, sellAmount: bigint) {
    const { collateral, debt, inputs } = this;
    if (sellAmount > this.oracleSaleLimit(buyAmount)) {
      const discount = bpsToPercentage(inputs.config.maxOraclePriceDiscountBps);
      return quoteFailure(
        QuoteError.BELOW_ORACLE,
        `quote is more than ${discount}% below the Aave oracle price after fees`
      );
    }

    // V4 also rejects a price above the oracle tolerance, even if it favors the borrower.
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

  /** Check the health factor assuming the order spends the full sell limit. */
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

  /** Checks the raw SELL price, then validates the fee-inclusive limit for the authorized BUY. */
  priceBuyFromSell(principal: bigint, buyAmount: bigint, swap: QuotedSwap) {
    const failure = this.oraclePriceFailure(swap.bought, swap.sold + swap.fee);
    if (failure) return failure;
    if (swap.bought < buyAmount)
      return quoteFailure(QuoteError.INSUFFICIENT_PROCEEDS);

    const sellAmount = sellCostForBuy(buyAmount, swap);
    const checks = this.validateBuy({ principal, buyAmount, sellAmount });
    return checks.ok ? { ...checks, sellAmount } : checks;
  }

  /** Highest principal this swap rate can fund after paying the fixed collateral fee. */
  private affordablePrincipal(swap: QuotedSwap) {
    const available = this.saleLimit - swap.fee;
    if (available <= 0n) return 0n;

    const proceeds = (available * swap.bought) / swap.sold;
    // The proceeds repay both principal and premium. Divide out the premium
    // to get the largest principal these proceeds can support.
    const rate = BPS + this.flashLoanFeeBps;
    return min(this.principalLimit, (proceeds * BPS) / rate);
  }

  /** Reprices the repayment at the observed rate, keeping the quoted fixed fee in collateral. */
  findRepaymentForQuote(swap: QuotedSwap) {
    const limit = this.affordablePrincipal(swap);
    if (!limit) return;

    /**
     * Try this principal at the observed price and fixed fee. An invalid quote has no
     * projected health factor.
     */
    const projectedHealth = (principal: bigint) => {
      const buyAmount = loanRepayment(principal, this.flashLoanFeeBps);
      const sellAmount = sellCostForBuy(buyAmount, swap);
      const result = this.validateBuy({ principal, buyAmount, sellAmount });
      return result.ok ? result.projectedHealthFactor : undefined;
    };

    // If even the largest affordable repayment misses the signed target, skip this rate.
    const atLimit = projectedHealth(limit);
    if (atLimit === undefined) return;

    // validateBuy already confirmed the largest affordable repayment reaches
    // the required target. For a target of 1.200, a result of 1.2005 is valid
    // even though it misses our preferred 1.201. Keep that size in this case.
    const goal = this.target + QUOTE_TO_FILL_HF_MARGIN;
    if (atLimit < goal) return limit;

    // We can afford the extra margin. Search downward to avoid selling more
    // collateral than needed, rounding each candidate as the order would.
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
