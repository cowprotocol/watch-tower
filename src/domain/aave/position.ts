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

/** The debt to repay (`principal`), debt tokens to buy including the loan fee, and collateral to sell including the trading fee. */
type BuyTerms = { principal: bigint; buyAmount: bigint; sellAmount: bigint };
/** A borrower's balances, prices and limits at one block. Watchtower uses them to size and check repayments. */
export class AavePosition {
  private readonly collateral: Asset;
  private readonly debt: Asset;
  private readonly principalLimit: bigint;
  private readonly target: bigint;
  private readonly quoteTarget: bigint;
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

    // The most we can repay is the smaller of the outstanding debt and the lender's flash loan limit.
    this.principalLimit = min(this.debt.balance, limits.flashLiquidity);
    this.target = config.targetHF.toBigInt();
    this.quoteTarget = this.target + QUOTE_TO_FILL_HF_MARGIN;
    this.collateralFactor = BigInt(position.collateralFactorBps);
    this.otherDebt = portfolio?.otherDebt ?? 0n;
    this.otherAdjustedCollateral = portfolio?.otherAdjustedCollateral ?? 0n;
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

  private collateralValue(debit: bigint) {
    const { collateral } = this;
    return ((collateral.balance - debit) * collateral.price) / collateral.unit;
  }

  /** Aave skips updates to inactive debts only if both the stored and new premiums are zero. */
  private zeroRiskCover(debit: bigint) {
    const cover = this.inputs.portfolio?.zeroRiskCover;
    if (!cover) return MAX_UINT256;
    return cover.other + (cover.selected ? this.collateralValue(debit) : 0n);
  }

  /** Calculates how much collateral counts toward the health factor after the withdrawal and any rounding. */
  private adjustedCollateralAfterDebit(debit: bigint) {
    const value = this.collateralValue(debit);
    return this.otherAdjustedCollateral + (value * this.collateralFactor) / BPS;
  }

  /** Returns the value of all debt left after the repayment, including debt in other V4 reserves. */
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
  private minimumPrincipal(debit: bigint) {
    const { debt } = this;
    // The remaining adjusted collateral divided by the target gives the most debt the borrower can keep.
    const allowedDebtValue = min(
      (this.adjustedCollateralAfterDebit(debit) * HEALTH_FACTOR_UNIT) /
        this.quoteTarget,
      this.zeroRiskCover(debit)
    );
    // If the other reserves use up the entire debt limit, this reserve must be repaid in full.
    if (allowedDebtValue <= this.otherDebt) return debt.balance;

    // Debt in other reserves reduces how much of this debt token the borrower can still owe.
    const allowedSelectedDebt =
      ((allowedDebtValue - this.otherDebt) * debt.unit) / debt.price;
    // Leave room for a debt share that may remain after rounding.
    if (allowedSelectedDebt >= debt.balance)
      return min(debt.balance, this.debtRoundingBuffer + 1n);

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
      this.healthFactorAfterRepayment(0n, this.principalLimit) <
        this.quoteTarget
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

  /** Estimates the flash loan amount needed to reach the target health factor before we have an Orderbook quote. */
  planRepayment() {
    const { collateral, priceAfterDiscountBps, saleLimit } = this;
    const debtValue = this.remainingDebtValue(0n);
    const adjustedCollateral =
      this.adjustedCollateralAfterDebit(0n) * HEALTH_FACTOR_UNIT;
    const { limits, needsProtection, position, config } = this.inputs;
    // V4 checks stored factors at the trigger. Withdrawal refreshes them before the final check.
    const refreshTriggered =
      limits?.version === AaveVersion.V4 &&
      needsProtection &&
      position.healthFactor.lte(config.triggerHF);
    if (adjustedCollateral >= this.target * debtValue && !refreshTriggered)
      throw new AaveInputError(AaveInputIssue.TargetAlreadyMet);

    // Even a position just below the refreshed target must be able to sell one collateral unit.
    const minDebit = 1n + this.collateralDebitBuffer;
    const { debt } = this;
    const minBuy = ceilDiv(
      minDebit * collateral.price * debt.unit * priceAfterDiscountBps,
      debt.price * collateral.unit * BPS
    );
    const loan = ((minBuy - 1n) * BPS) / (BPS + this.flashLoanFeeBps) + 1n;
    if (adjustedCollateral >= this.quoteTarget * debtValue) {
      const reduction = this.minimumPrincipal(minDebit);
      const smallest = loan > reduction ? loan : reduction;
      if (smallest > this.principalLimit || !saleLimit)
        throw new AaveInputError(AaveInputIssue.UnreachableTarget);
      return smallest;
    }

    const loanRateBps = BPS + this.flashLoanFeeBps;
    const collateralFactor = this.collateralFactor * HEALTH_FACTOR_UNIT;
    const buffer = this.collateralDebitBuffer;

    if (saleLimit === 0n)
      throw new AaveInputError(AaveInputIssue.InsufficientCollateral);

    // If selling at the largest allowed discount cannot bring the borrower closer to the target, we try the oracle price.
    let improvement =
      this.quoteTarget * priceAfterDiscountBps * BPS -
      collateralFactor * loanRateBps;
    if (improvement <= 0n)
      improvement =
        this.quoteTarget * BPS * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      throw new AaveInputError(AaveInputIssue.UnreachableTarget);

    // The shortfall is the adjusted collateral needed at the target minus what the borrower has.
    const deficit =
      (this.quoteTarget * debtValue - adjustedCollateral) *
      BPS *
      collateral.unit;
    // Withdrawals can round up. That extra collateral buys no debt tokens.
    const roundingDebit = buffer * collateral.price * collateralFactor;
    // Include the flash loan fee, then round up to the next collateral base unit.
    const sell = ceilDiv(
      (deficit + roundingDebit) * loanRateBps,
      improvement * collateral.price
    );
    // Withdrawal rounding can cost extra collateral even when the sale reaches its limit.
    const debit = min(sell, saleLimit) + buffer;
    const principal = this.minimumPrincipal(debit);
    return min(this.principalLimit, principal < loan ? loan : principal);
  }

  /** Checks the minimum price after fees on both versions. */
  private validateQuotePrice(buyAmount: bigint, sellAmount: bigint) {
    const { inputs } = this;
    if (sellAmount > this.oracleSaleLimit(buyAmount)) {
      const discount = bpsToPercentage(inputs.config.maxOraclePriceDiscountBps);
      return quoteFailure(
        QuoteError.BELOW_ORACLE,
        `quote is more than ${discount}% below the Aave oracle price after fees`
      );
    }

    return { ok: true } as const;
  }

  /** Reserve the quote-to-fill margin only for new orders. Saved orders use the borrower's target. */
  validateNewBuy(terms: BuyTerms) {
    return this.validateBuy(terms, this.quoteTarget);
  }

  /** Checks the BUY against the borrower's limits. Returns the projected health factor and collateral debit including rounding, or the reason the order fails. */
  validateBuy(
    { principal, buyAmount, sellAmount }: BuyTerms,
    minimumHF = this.target
  ) {
    const { inputs } = this;
    const estimatedCollateralDebit = sellAmount + this.collateralDebitBuffer;

    if (
      principal <= 0n ||
      principal > this.principalLimit ||
      (principal < this.debt.balance && principal <= this.debtRoundingBuffer)
    )
      return quoteFailure(QuoteError.LOAN_UNAVAILABLE);
    if (sellAmount > this.saleLimit)
      return quoteFailure(
        inputs.portfolio
          ? QuoteError.PAIR_UNREACHABLE
          : QuoteError.COLLATERAL_BUDGET
      );

    const price = this.validateQuotePrice(buyAmount, sellAmount);
    if (!price.ok) return price;

    if (
      inputs.portfolio?.zeroRiskCover &&
      this.remainingDebtValue(principal) >
        this.zeroRiskCover(estimatedCollateralDebit)
    )
      return quoteFailure(
        QuoteError.PAIR_UNREACHABLE,
        AaveInputIssue.InactiveDebtSpoke
      );

    const projectedHealthFactor = this.healthFactorAfterRepayment(
      estimatedCollateralDebit,
      principal
    );
    if (projectedHealthFactor < minimumHF)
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
}
