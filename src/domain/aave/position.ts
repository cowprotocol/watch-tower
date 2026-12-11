import { MAX_UINT256, bpsToPercentage } from "@cowprotocol/cow-sdk";
import { AaveVersion, type AaveQuoteInputs } from "./market";
import { BPS, ceilDiv, min } from "./math";
import { AaveInputError, quoteFailure } from "./outcome";

export type { AaveQuoteInputs } from "./market";

const HEALTH_FACTOR_UNIT = 10n ** 18n;
const QUOTE_TO_FILL_HF_MARGIN = 10n ** 15n; // 0.001 health-factor units

type Asset = { balance: bigint; unit: bigint; price: bigint };

export function loanRepayment(principal: bigint, feeBps: bigint) {
  // Budget a whole debt-token base unit for any fractional flash-loan premium.
  return principal + ceilDiv(principal * feeBps, BPS);
}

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
  private readonly saleLimit: bigint;

  constructor(private readonly inputs: AaveQuoteInputs) {
    const { config, position, limits, portfolio } = inputs;
    if (!limits || (limits.version === AaveVersion.V4 && !portfolio))
      throw new AaveInputError("Missing Aave market limits");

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
      throw new AaveInputError("Invalid Aave oracle price");

    this.principalLimit = min(this.debt.balance, limits.flashLiquidity);
    this.target = config.targetHF.toBigInt();
    this.collateralFactor = BigInt(position.collateralFactorBps);
    this.otherDebt = portfolio?.otherDebt ?? 0n;
    this.otherAdjustedCollateral = portfolio?.otherAdjustedCollateral ?? 0n;
    this.debtRoundingBuffer = limits.debtRoundingBuffer;

    this.priceAfterDiscountBps = BPS - BigInt(config.maxOraclePriceDiscountBps);
    if (this.priceAfterDiscountBps <= 0n)
      throw new AaveInputError("Invalid Aave oracle discount");

    // Reserve enough collateral for share rounding even when the full sale limit is spent.
    const approvedSupply = min(
      position.allowance.toBigInt(),
      this.collateral.balance
    );
    const sellLimit =
      approvedSupply - position.collateralDebitBuffer.toBigInt();
    this.saleLimit =
      sellLimit <= 0n ? 0n : min(sellLimit, limits.collateralLiquidity);
  }

  /** Oracle value of all collateral after withdrawing `debit` base units of the selected asset. */
  private adjustedCollateralAfterDebit(debit: bigint) {
    const { collateral } = this;
    const value =
      ((collateral.balance - debit) * collateral.price) / collateral.unit;
    return this.otherAdjustedCollateral + (value * this.collateralFactor) / BPS;
  }

  private remainingDebtValue(principal: bigint) {
    const { debt } = this;
    if (principal > debt.balance)
      throw new AaveInputError("Repayment exceeds the selected debt");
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

  /** Maximum fee-inclusive collateral spend for this debt-token repayment. */
  sellBudget(buy: bigint) {
    const { collateral, debt } = this;
    const budget =
      (buy * debt.price * collateral.unit * BPS) /
        (collateral.price * debt.unit * this.priceAfterDiscountBps) -
      this.inputs.position.collateralDebitBuffer.toBigInt();

    return min(budget, this.saleLimit);
  }

  /** Estimate the principal at the borrower's oracle floor, allowing for drift before settlement. */
  planRepayment() {
    const { collateral, debt, inputs, priceAfterDiscountBps, saleLimit } = this;
    const debtValue =
      this.otherDebt + ceilDiv(debt.balance * debt.price, debt.unit);
    const adjustedCollateral =
      this.adjustedCollateralAfterDebit(0n) * HEALTH_FACTOR_UNIT;
    if (adjustedCollateral >= this.target * debtValue) {
      throw new AaveInputError(
        "The latest Aave collateral factor already meets the target. Refresh the position collateral configuration before selling."
      );
    }

    const target = this.target + QUOTE_TO_FILL_HF_MARGIN;
    const loanRateBps = BPS + inputs.flashLoanFeeBps.toBigInt();
    const collateralFactor = this.collateralFactor * HEALTH_FACTOR_UNIT;
    const buffer = inputs.position.collateralDebitBuffer.toBigInt();

    if (saleLimit === 0n)
      throw new AaveInputError(
        "Aave collateral approval or supply cannot cover the target"
      );

    // Solve target * remainingDebt <= remainingCollateral * liquidationThreshold.
    // At the floor, each unit sold repays priceAfterDiscountBps / loanRateBps
    // of its oracle value. If that cannot improve HF, try the oracle price.
    let improvement =
      target * priceAfterDiscountBps * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      improvement = target * BPS * BPS - collateralFactor * loanRateBps;
    if (improvement <= 0n)
      throw new AaveInputError(
        "Aave target health factor is unreachable even at the Aave oracle price"
      );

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
    const { collateral, debt, inputs, priceAfterDiscountBps } = this;
    const estimatedCollateralDebit =
      sellAmount + inputs.position.collateralDebitBuffer.toBigInt();
    const minimumOracleProceeds = ceilDiv(
      estimatedCollateralDebit *
        collateral.price *
        debt.unit *
        priceAfterDiscountBps,
      debt.price * collateral.unit * BPS
    );
    if (buyAmount < minimumOracleProceeds) {
      const discount = bpsToPercentage(inputs.config.maxOraclePriceDiscountBps);
      return quoteFailure(
        "BELOW_ORACLE",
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
      return quoteFailure("ABOVE_ORACLE");
    }
    return undefined;
  }

  /** Check the health factor assuming the order spends the full sell limit. */
  validateBuy({ principal, buyAmount, sellAmount }: BuyTerms) {
    const { inputs } = this;
    const estimatedCollateralDebit =
      sellAmount + inputs.position.collateralDebitBuffer.toBigInt();

    if (principal <= 0n || principal > this.principalLimit)
      return quoteFailure("LOAN_UNAVAILABLE");
    if (sellAmount > this.saleLimit)
      return quoteFailure(
        inputs.portfolio ? "PAIR_UNREACHABLE" : "COLLATERAL_BUDGET"
      );

    const failure = this.oraclePriceFailure(buyAmount, sellAmount);
    if (failure) return failure;

    const projectedHealthFactor = this.healthFactorAfterRepayment(
      estimatedCollateralDebit,
      principal
    );
    if (projectedHealthFactor < this.target)
      return quoteFailure(
        inputs.portfolio ? "PAIR_UNREACHABLE" : "TARGET_MISSED"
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
    if (swap.bought < buyAmount) return quoteFailure("INSUFFICIENT_PROCEEDS");

    const sellAmount = sellCostForBuy(buyAmount, swap);
    const checks = this.validateBuy({ principal, buyAmount, sellAmount });
    return checks.ok ? { ...checks, sellAmount } : checks;
  }

  /** Highest principal this swap rate can fund after paying the fixed collateral fee. */
  private affordablePrincipal(swap: QuotedSwap) {
    const available = this.saleLimit - swap.fee;
    if (available <= 0n) return 0n;

    const proceeds = (available * swap.bought) / swap.sold;
    const rate = BPS + this.inputs.flashLoanFeeBps.toBigInt();
    return min(this.principalLimit, (proceeds * BPS) / rate);
  }

  /** Reprices the repayment at the observed rate, keeping the quoted fixed fee in collateral. */
  findRepaymentForQuote(swap: QuotedSwap) {
    const limit = this.affordablePrincipal(swap);
    if (!limit) return;

    const projectedHealth = (principal: bigint) => {
      const buyAmount = loanRepayment(
        principal,
        this.inputs.flashLoanFeeBps.toBigInt()
      );
      const sellAmount = sellCostForBuy(buyAmount, swap);
      const result = this.validateBuy({ principal, buyAmount, sellAmount });
      return result.ok ? result.projectedHealthFactor : undefined;
    };

    // If even the largest affordable repayment misses the signed target, skip this rate.
    const atLimit = projectedHealth(limit);
    if (atLimit === undefined) return;

    const goal = this.target + QUOTE_TO_FILL_HF_MARGIN;
    if (atLimit < goal) return limit;

    // Find the lowest positive repayment that reaches the buffered target.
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
