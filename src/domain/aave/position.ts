import { MAX_UINT256, bpsToPercentage } from "@cowprotocol/cow-sdk";
import { type AaveQuoteInputs } from "./market";
import { BPS, ceilDiv, min } from "./math";
import {
  AaveInputError,
  AaveInputIssue,
  QuoteError,
  quoteFailure,
} from "./outcome";
import { type AaveFunding, AaveVersion } from "./types";

const HEALTH_FACTOR_UNIT = 10n ** 18n;
const QUOTE_TO_FILL_HF_MARGIN = 10n ** 15n;

/** The balance in base units, the number of base units per whole token (`unit`) and the oracle price per whole token. */
type Asset = { balance: bigint; unit: bigint; price: bigint };

/** Returns the principal plus the flash loan fee rounded up to a whole base unit. */
export function loanRepayment(principal: bigint, feeBps: bigint) {
  // At 5 basis points the fee on 10,001 units rounds up to 6.
  return principal + ceilDiv(principal * feeBps, BPS);
}

/** The debt to repay (`principal`), debt tokens to buy including any loan fee in debt tokens, and collateral to sell including the trading fee. */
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
  private readonly quoteTarget: bigint;
  private readonly collateralFactor: bigint;
  private readonly otherDebt: bigint;
  private readonly otherAdjustedCollateral: bigint;
  private readonly debtRoundingBuffer: bigint;
  private readonly priceAfterDiscountBps: bigint;
  private readonly oracleFloor: QuotedSwap;
  private readonly collateralDebitBuffer: bigint;
  private readonly saleLimit: bigint;
  private readonly debtFeeBps: bigint = 0n;
  private readonly collateralFeeBps: bigint = 0n;
  readonly collateralFunded: boolean;
  readonly canQuoteSell: boolean;

  /** Calculates the loan and sale limits from the borrower's balances, approval and available liquidity. */
  constructor(
    private readonly inputs: AaveQuoteInputs,
    funding: AaveFunding = "debt"
  ) {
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

    this.target = config.targetHF.toBigInt();
    this.quoteTarget = this.target + QUOTE_TO_FILL_HF_MARGIN;
    this.collateralFactor = BigInt(position.collateralFactorBps);
    this.otherDebt = totals.otherDebt;
    this.otherAdjustedCollateral = totals.otherAdjustedCollateral;
    this.debtRoundingBuffer = limits.debtRoundingBuffer;
    this.collateralDebitBuffer = position.collateralDebitBuffer.toBigInt();

    this.priceAfterDiscountBps = BPS - BigInt(config.maxOraclePriceDiscountBps);
    if (this.priceAfterDiscountBps <= 0n)
      throw new AaveInputError(AaveInputIssue.InvalidDiscount);
    // Keep the rate as a fraction so only the final token amounts are rounded.
    this.oracleFloor = {
      bought:
        this.collateral.price * this.debt.unit * this.priceAfterDiscountBps,
      sold: this.debt.price * this.collateral.unit * BPS,
      fee: 0n,
    };

    // Rounding can use extra collateral and approval. The market only pays out the amount we sell.
    const approvedSupply = min(
      position.allowance.toBigInt(),
      this.collateral.balance
    );
    const sellLimit = approvedSupply - this.collateralDebitBuffer;
    this.saleLimit =
      sellLimit <= 0n ? 0n : min(sellLimit, limits.collateralLiquidity);

    this.collateralFunded = funding === "collateral";
    this.canQuoteSell = !!portfolio || this.collateralFunded;
    const fee = inputs.flashLoanFeeBps.toBigInt();
    if (this.collateralFunded) {
      this.principalLimit = this.debt.balance;
      this.collateralFeeBps = fee;
      // A shared V3 pool must cover the loan and withdrawal at once.
      const cash = limits.collateralFlashLiquidity ?? 0n;
      const samePool =
        limits.version === AaveVersion.V3 &&
        config.market.toLowerCase() === inputs.flashLender.toLowerCase();
      this.saleLimit = min(
        samePool ? cash / 2n : cash,
        this.beforePremium(this.saleLimit)
      );
    } else {
      // The most we can repay is the smaller of the outstanding debt and the lender's flash loan limit.
      this.principalLimit = min(this.debt.balance, limits.flashLiquidity);
      this.debtFeeBps = fee;
    }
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
  private minimumPrincipal(debit: bigint) {
    if (this.inputs.v3Totals?.fullRepaymentOnly) return this.debt.balance;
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
    const limit = this.principalLimit;
    if (
      limit < this.debt.balance &&
      (limit <= this.debtRoundingBuffer ||
        this.quoteAmounts(limit).sellBudget < 1n)
    )
      return true;
    return (
      this.debt.balance === 0n ||
      this.saleLimit === 0n ||
      this.healthFactorAfterRepayment(0n, limit) < this.quoteTarget
    );
  }

  /** Smallest loan whose rounded repayment covers the requested debt tokens. */
  private loanForBuy(buy: bigint) {
    return ((buy - 1n) * BPS) / (BPS + this.debtFeeBps) + 1n;
  }

  /** Returns the most collateral the borrower can spend for the requested debt tokens at the lowest allowed price. */
  private oracleSaleLimit(buy: bigint) {
    const { bought, sold } = this.oracleFloor;
    // The sale limit rounds down. The buffer covers any extra collateral lost when the withdrawal rounds up.
    return (buy * sold) / bought;
  }

  private beforePremium(budget: bigint) {
    return (budget * BPS) / (BPS + this.collateralFeeBps);
  }

  sellBuffer(limit: bigint) {
    return (
      this.collateralDebitBuffer + ceilDiv(limit * this.collateralFeeBps, BPS)
    );
  }

  /** The BUY uses debt tokens. The hint uses the borrowed token. The sell budget leaves room for premium and rounding. */
  quoteAmounts(principal: bigint) {
    const buyAmount = loanRepayment(principal, this.debtFeeBps);
    const collateralCap = min(
      this.saleLimit,
      this.beforePremium(this.oracleSaleLimit(buyAmount))
    );
    const buffer = this.sellBuffer(collateralCap);
    const loanHint = this.collateralFunded ? collateralCap : principal;
    return { buyAmount, loanHint, buffer, sellBudget: collateralCap - buffer };
  }

  debtLimitBlocksQuote(code: QuoteError, swap: QuotedSwap) {
    if (
      !this.inputs.portfolio ||
      !this.inputs.limits?.collateralFlashLiquidity ||
      this.principalLimit >= this.debt.balance
    )
      return false;
    if (code === QuoteError.PAIR_UNREACHABLE) return true;
    if (code !== QuoteError.BELOW_ORACLE || !swap.fee) return false;

    // A larger loan can absorb a fixed fee, but it can't fix a bad rate.
    const { buyAmount, buffer } = this.quoteAmounts(this.principalLimit);
    const cost = sellCostForBuy(buyAmount, swap) + buffer;
    const limit = this.oracleSaleLimit(buyAmount);
    return cost > limit && cost - swap.fee <= limit;
  }

  /** Estimates the debt repayment needed to reach the target health factor before we have an Orderbook quote. */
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

    if (this.inputs.v3Totals?.fullRepaymentOnly) {
      if (this.principalLimit < this.debt.balance)
        throw new AaveInputError(AaveInputIssue.UnreachableTarget);
      return this.debt.balance;
    }
    // Even a position just below the refreshed target must be able to sell one collateral unit.
    const fee = this.collateralFeeBps;
    if (fee >= BPS) throw new AaveInputError(AaveInputIssue.UnreachableTarget);
    const cap = ceilDiv((1n + this.collateralDebitBuffer) * BPS, BPS - fee);
    const minDebit = loanRepayment(cap, fee);
    const { bought, sold } = this.oracleFloor;
    const minBuy = ceilDiv(minDebit * bought, sold);
    const loan = this.loanForBuy(minBuy);
    if (adjustedCollateral >= this.quoteTarget * debtValue) {
      const reduction = this.minimumPrincipal(minDebit);
      const smallest = loan > reduction ? loan : reduction;
      // If only the debt lender falls short, let the caller try collateral.
      if (
        smallest > this.principalLimit &&
        smallest <= this.debt.balance &&
        limits?.collateralFlashLiquidity
      )
        return 0n;
      if (smallest > this.principalLimit || !saleLimit)
        throw new AaveInputError(AaveInputIssue.UnreachableTarget);
      return smallest;
    }

    const loanRateBps = BPS + this.inputs.flashLoanFeeBps.toBigInt();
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

  /** Refreshing the V4 factors can already meet the borrower's target before any repayment. */
  get isRefresh() {
    return (
      !!this.inputs.portfolio &&
      this.healthFactorAfterRepayment(0n, 0n) >= this.target
    );
  }

  /** Measure the rate only when rounding one collateral unit can consume the allowed discount. */
  refreshRateProbe(principal: bigint) {
    if (!this.isRefresh) return;
    const discount = BPS - this.priceAfterDiscountBps;
    const { sellBudget: budget } = this.quoteAmounts(principal);
    if (discount && budget * discount > BPS) return;
    // Limit one unit of price rounding to one basis point of the allowed discount.
    const sample = discount
      ? min(this.saleLimit, ceilDiv(BPS * BPS, discount))
      : this.saleLimit;
    const probe = this.affordablePrincipal(this.oracleFloor, sample);
    return probe > principal ? probe : undefined;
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

  private withdrawal(sellAmount: bigint) {
    // A wallet refund leaves the full rounded withdrawal out of the position.
    return this.collateralFunded
      ? sellAmount
      : sellAmount + this.collateralDebitBuffer;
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
    const withdrawal = this.withdrawal(sellAmount);

    if (
      principal <= 0n ||
      principal > this.principalLimit ||
      (principal < this.debt.balance &&
        (inputs.v3Totals?.fullRepaymentOnly ||
          principal <= this.debtRoundingBuffer))
    )
      return quoteFailure(QuoteError.LOAN_UNAVAILABLE);
    if (sellAmount > this.saleLimit)
      return quoteFailure(
        this.canQuoteSell
          ? QuoteError.PAIR_UNREACHABLE
          : QuoteError.COLLATERAL_BUDGET
      );

    const price = this.validateQuotePrice(buyAmount, sellAmount);
    if (!price.ok) return price;
    if (sellAmount > this.beforePremium(this.oracleSaleLimit(buyAmount)))
      return quoteFailure(QuoteError.LOAN_UNAVAILABLE);

    if (
      inputs.portfolio?.zeroRiskCover &&
      this.remainingDebtValue(principal) > this.zeroRiskCover(withdrawal)
    )
      return quoteFailure(
        QuoteError.PAIR_UNREACHABLE,
        AaveInputIssue.InactiveDebtSpoke
      );

    const projectedHealthFactor = this.healthFactorAfterRepayment(
      withdrawal,
      principal
    );
    if (projectedHealthFactor < minimumHF)
      return quoteFailure(
        this.canQuoteSell
          ? QuoteError.PAIR_UNREACHABLE
          : QuoteError.TARGET_MISSED
      );

    return {
      ok: true,
      estimatedCollateralDebit: sellAmount,
      projectedHealthFactor,
    } as const;
  }

  /** Estimates and checks the BUY using the SELL price. Both prices must meet the borrower's oracle limits after fees. */
  priceBuyFromSell(principal: bigint, buyAmount: bigint, swap: QuotedSwap) {
    const { buffer } = this.quoteAmounts(principal);
    if (swap.bought !== buyAmount) {
      const price = this.validateQuotePrice(
        swap.bought,
        swap.sold + swap.fee + buffer
      );
      if (!price.ok) return price;
      if (swap.bought < buyAmount)
        return quoteFailure(QuoteError.INSUFFICIENT_PROCEEDS);
    }

    // A SELL can buy more than we need. The BUY covers only the principal and any loan fee in debt tokens.
    const spend = sellCostForBuy(buyAmount, swap);
    const sellAmount = spend + buffer;
    const checks = this.validateNewBuy({ principal, buyAmount, sellAmount });
    return checks.ok ? { ...checks, sellAmount, spend } : checks;
  }

  /** Calculates the largest repayment the available collateral can cover at the quoted rate after both fees. */
  private affordablePrincipal(
    swap: QuotedSwap,
    budget = this.saleLimit - this.sellBuffer(this.saleLimit)
  ) {
    const available = budget - swap.fee;
    if (available <= 0n) return 0n;

    const proceeds = (available * swap.bought) / swap.sold;
    // With debt funding, part of the debt tokens we buy goes to the flash lender as a fee.
    const rate = BPS + this.debtFeeBps;
    return min(this.principalLimit, (proceeds * BPS) / rate);
  }

  /** Ignoring rounding gives a lower bound. Each borrowed unit reduces debt but costs collateral at the quoted rate. */
  private minimumAtRate(swap: QuotedSwap, fixed: bigint) {
    const { collateral, debt, quoteTarget } = this;
    // Put both assets and the other reserves on the same scale.
    const unit = debt.unit * collateral.unit * BPS;
    const cost =
      collateral.price * this.collateralFactor * debt.unit * HEALTH_FACTOR_UNIT;
    const benefit = debt.price * quoteTarget * collateral.unit * BPS;
    const deficit =
      (this.otherDebt * quoteTarget -
        this.otherAdjustedCollateral * HEALTH_FACTOR_UNIT) *
        unit +
      (debt.balance + this.debtRoundingBuffer) * benefit -
      (collateral.balance - fixed) * cost;
    if (deficit <= 0n) return 1n;

    const scale = swap.bought * BPS;
    const gain = benefit * scale - cost * swap.sold * (BPS + this.debtFeeBps);
    // Full repayment clears the rounding buffer even if no partial loan works.
    return gain > 0n
      ? min(debt.balance, ceilDiv(deficit * scale, gain))
      : debt.balance;
  }

  /** Estimates a viable repayment and its collateral cost after fees. Rounding can leave gaps between valid amounts. */
  findRepaymentForQuote(swap: QuotedSwap, validPrincipal?: bigint) {
    const limit = validPrincipal ?? this.affordablePrincipal(swap);
    const { sold, bought } = this.oracleFloor;
    const spread = sold * swap.bought - bought * swap.sold;
    const fixed = swap.fee + this.collateralDebitBuffer;
    if (spread < 0n || (spread === 0n && fixed > 0n)) return;

    // Even before rounding, the price difference must cover the fixed cost.
    const cover = (cost: bigint) =>
      this.loanForBuy(ceilDiv(cost * bought * swap.bought, spread));
    const feeMinimum = fixed ? cover(fixed) : 1n;
    const healthMinimum = this.minimumAtRate(swap, fixed);
    let principal = feeMinimum > healthMinimum ? feeMinimum : healthMinimum;
    // Cancel the whole collateral units common to both rates. Near parity the remainder changes much less often.
    const whole = swap.sold / swap.bought;
    const remainder = sold - whole * bought;
    // Bound the work as for a binary search over uint256. If the prices barely differ,
    // cover one extra collateral unit on the last try so rounding cannot exceed the price floor.
    for (let step = 0; step <= 256 && principal <= limit; step++) {
      if (step === 256 && fixed) principal = min(limit, cover(fixed + 1n));
      const { buyAmount, buffer } = this.quoteAmounts(principal);
      const sellAmount = sellCostForBuy(buyAmount, swap) + buffer;
      const debit = loanRepayment(sellAmount, this.collateralFeeBps);
      // Any larger loan spends at least this much. Skip only amounts that cannot cover this debit.
      const forPrice = remainder
        ? this.loanForBuy(
            ceilDiv((debit - whole * buyAmount) * bought, remainder)
          )
        : 1n;
      const forHealth = this.minimumPrincipal(this.withdrawal(sellAmount));
      const next = forPrice > forHealth ? forPrice : forHealth;
      if (next <= principal) {
        const check = this.validateNewBuy({ principal, buyAmount, sellAmount });
        return check.ok ? { principal, sellAmount } : undefined;
      }
      principal = next;
    }
    return;
  }
}
