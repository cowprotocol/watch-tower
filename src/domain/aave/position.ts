import { MAX_UINT256, bpsToPercentage } from "@cowprotocol/cow-sdk";
import { needsQuote, type AaveQuoteInputs } from "./market";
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

type BuyTerms = { principal: bigint; buyAmount: bigint; sellAmount: bigint };
/** `bought` counts debt token base units. `sold` and `fee` count collateral token base units, and `sold` excludes the fee. */
type QuotedSwap = { bought: bigint; sold: bigint; fee: bigint };

/** Size the BUY at the maximum price, including the flash loan premium. */
export function leverageBuy(inputs: AaveQuoteInputs, saved?: BuyTerms) {
  const { config, position, limits, portfolio, leverage } = inputs;
  const unavailable = quoteFailure(QuoteError.PAIR_UNREACHABLE);
  if (
    !leverage ||
    !portfolio ||
    limits?.version !== AaveVersion.V4 ||
    inputs.needsProtection ||
    inputs.partiallyFillable ||
    portfolio.zeroRiskCover ||
    !needsQuote(inputs)
  )
    return unavailable;

  const collateralPrice = inputs.collateralOraclePrice.toBigInt();
  const debtPrice = inputs.debtOraclePrice.toBigInt();
  const factor = BigInt(position.collateralFactorBps);
  const collateralUnit = 10n ** BigInt(inputs.collateralDecimals);
  const debtUnit = 10n ** BigInt(inputs.debtDecimals);
  const priceBps = BPS + BigInt(config.maxOraclePriceDiscountBps);
  const premium = inputs.flashLoanFeeBps.toBigInt();
  const start = position.healthFactor.toBigInt();
  const target = config.targetHF.toBigInt();
  const debt = position.debt.toBigInt() + limits.debtRoundingBuffer;
  const debtValue = (extra: bigint) =>
    portfolio.otherDebt + ceilDiv((debt + extra) * debtPrice, debtUnit);

  const maxDebt = min(
    leverage.allowance - limits.debtRoundingBuffer,
    leverage.liquidity
  );
  let principal = saved?.principal;
  if (principal === undefined) {
    // Borrowing refreshes collateral factors. HF must fall below its original value.
    const currentDebt = debtValue(0n);
    const collateral = leverage.adjustedCollateral * HEALTH_FACTOR_UNIT;
    const gap = min(start, collateral / currentDebt) - target;
    if (gap <= 0n) return unavailable;
    const aim = target + min(QUOTE_TO_FILL_HF_MARGIN, gap / 2n);
    const room = collateral - aim * currentDebt;
    const cost = aim - (factor * HEALTH_FACTOR_UNIT) / priceBps;
    if (cost <= 0n) return unavailable;
    const budget = min(maxDebt, (room * debtUnit) / (cost * debtPrice));
    principal = min(limits.flashLiquidity, (budget * BPS) / (BPS + premium));
  }
  if (
    principal <= 0n ||
    principal > limits.flashLiquidity ||
    (saved && saved.sellAmount !== principal)
  )
    return unavailable;
  const repayment = loanRepayment(principal, premium);
  if (repayment > maxDebt) return unavailable;

  const minBuy = ceilDiv(
    repayment * debtPrice * collateralUnit * BPS,
    collateralPrice * debtUnit * priceBps
  );
  const buyAmount = saved?.buyAmount ?? minBuy + leverage.supplyBuffer;
  const credit = buyAmount - leverage.supplyBuffer;
  if (credit <= 0n || buyAmount < minBuy) return unavailable;
  const added = (((credit * collateralPrice) / collateralUnit) * factor) / BPS;
  const projectedHealthFactor =
    ((leverage.adjustedCollateral + added) * HEALTH_FACTOR_UNIT) /
    debtValue(repayment);
  if (projectedHealthFactor < target || projectedHealthFactor >= start)
    return unavailable;
  return {
    ok: true,
    principal,
    buyAmount,
    projectedHealthFactor,
    estimatedCollateralDebit: 0n,
  } as const;
}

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
    const requiredHF =
      inputs.requestedPrincipal === undefined ? this.target : this.minimumHF;
    this.quoteTarget = requiredHF + QUOTE_TO_FILL_HF_MARGIN;
    this.collateralFactor = BigInt(position.collateralFactorBps);
    this.otherDebt = totals.otherDebt;
    this.otherAdjustedCollateral = totals.otherAdjustedCollateral;
    this.debtRoundingBuffer = limits.debtRoundingBuffer;
    this.collateralDebitBuffer = position.collateralDebitBuffer.toBigInt();
    this.flashLoanFeeBps = inputs.flashLoanFeeBps.toBigInt();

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

  private canRepay(principal: bigint) {
    const { requestedPrincipal } = this.inputs;
    return (
      principal > 0n &&
      principal <= this.principalLimit &&
      (principal === this.debt.balance ||
        (!this.inputs.v3Totals?.fullRepaymentOnly &&
          principal > this.debtRoundingBuffer)) &&
      (requestedPrincipal === undefined || principal === requestedPrincipal)
    );
  }

  get pairCannotReachTarget() {
    const principal = this.inputs.requestedPrincipal ?? this.principalLimit;
    return (
      !this.canRepay(principal) ||
      this.saleLimit === 0n ||
      this.healthFactorAfterRepayment(0n, principal) < this.quoteTarget
    );
  }

  /** Smallest loan whose rounded repayment covers the requested debt tokens. */
  private loanForBuy(buy: bigint) {
    return ((buy - 1n) * BPS) / (BPS + this.flashLoanFeeBps) + 1n;
  }

  private sellBuffer(limit: bigint) {
    if (!this.inputs.partiallyFillable) return this.collateralDebitBuffer;
    // Allow withdrawal and refund rounding on a 1 bp fill. Cap the extra cost at one part per million.
    return min(2n * this.collateralDebitBuffer * BPS, limit / 1_000_000n);
  }

  sellAmount(spend: bigint) {
    return spend + this.sellBuffer(spend);
  }

  /** Returns the most collateral the borrower can spend for the requested debt tokens at the lowest allowed price. */
  private oracleSaleLimit(buy: bigint) {
    const { bought, sold } = this.oracleFloor;
    // The sale limit rounds down. The buffer covers any extra collateral lost when the withdrawal rounds up.
    return (buy * sold) / bought - this.collateralDebitBuffer;
  }

  /** Returns the most collateral a SELL quote can spend, including fees, within the borrower's price and withdrawal limits. */
  sellBudget(buy: bigint) {
    const limit = min(this.oracleSaleLimit(buy), this.saleLimit);
    return limit - this.sellBuffer(limit);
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

    if (this.inputs.v3Totals?.fullRepaymentOnly) {
      if (this.principalLimit < this.debt.balance)
        throw new AaveInputError(AaveInputIssue.UnreachableTarget);
      return this.debt.balance;
    }
    // Even a position just below the refreshed target must be able to sell one collateral unit.
    const minDebit = 1n + this.collateralDebitBuffer;
    const { bought, sold } = this.oracleFloor;
    const minBuy = ceilDiv(minDebit * bought, sold);
    const loan = this.loanForBuy(minBuy);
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
    const budget = this.oracleSaleLimit(
      loanRepayment(principal, this.flashLoanFeeBps)
    );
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

  // Aave requires HF >= 1 after withdrawal.
  private get minimumHF() {
    if (!this.inputs.partiallyFillable) return this.target;
    const current = this.inputs.position.healthFactor.toBigInt();
    return current < HEALTH_FACTOR_UNIT ? HEALTH_FACTOR_UNIT : current + 1n;
  }

  /** Reserve the quote-to-fill margin only for new orders. */
  validateNewBuy(terms: BuyTerms) {
    return this.validateBuy(terms, this.quoteTarget);
  }

  /** Checks the BUY against the borrower's limits. Returns the projected health factor and collateral debit including rounding, or the reason the order fails. */
  validateBuy(
    { principal, buyAmount, sellAmount }: BuyTerms,
    minimumHF = this.minimumHF
  ) {
    const { inputs } = this;
    const estimatedCollateralDebit = sellAmount + this.collateralDebitBuffer;

    if (!this.canRepay(principal))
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

  /** Estimates and checks the BUY using the SELL price. Both prices must meet the borrower's oracle limits after fees. */
  priceBuyFromSell(principal: bigint, buyAmount: bigint, swap: QuotedSwap) {
    const price = this.validateQuotePrice(swap.bought, swap.sold + swap.fee);
    if (!price.ok) return price;
    if (swap.bought < buyAmount)
      return quoteFailure(QuoteError.INSUFFICIENT_PROCEEDS);

    // A SELL can buy more than the lender needs. The BUY covers only the principal and loan fee.
    const sellAmount = this.sellAmount(sellCostForBuy(buyAmount, swap));
    const checks = this.validateNewBuy({ principal, buyAmount, sellAmount });
    return checks.ok ? { ...checks, sellAmount } : checks;
  }

  /** Calculates the largest loan the available collateral can cover at the quoted rate after both fees. */
  private affordablePrincipal(
    swap: QuotedSwap,
    budget = this.saleLimit - this.sellBuffer(this.saleLimit)
  ) {
    const available = budget - swap.fee;
    if (available <= 0n) return 0n;

    const proceeds = (available * swap.bought) / swap.sold;
    // Part of the debt tokens we buy goes to the flash lender as a fee.
    const rate = BPS + this.flashLoanFeeBps;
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
    const gain =
      benefit * scale - cost * swap.sold * (BPS + this.flashLoanFeeBps);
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
      const buyAmount = loanRepayment(principal, this.flashLoanFeeBps);
      const sellAmount = this.sellAmount(sellCostForBuy(buyAmount, swap));
      const debit = sellAmount + this.collateralDebitBuffer;
      // Any larger loan spends at least this much. Skip only amounts that cannot cover this debit.
      const forPrice = remainder
        ? this.loanForBuy(
            ceilDiv((debit - whole * buyAmount) * bought, remainder)
          )
        : 1n;
      const forHealth = this.minimumPrincipal(debit);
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
