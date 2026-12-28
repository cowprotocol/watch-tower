import { ethers } from "ethers";
import { decodedQuoteInputs } from "./fixtures/quoteInputs";
import { AavePosition } from "./position";
import { AaveInputIssue, QuoteError } from "./outcome";
import { AaveVersion } from "./types";

const target = ethers.utils.parseEther("2");

/** Builds a test position with whole tokens and an oracle price of two debt tokens per collateral token. */
function sizing(
  version: AaveVersion,
  {
    flashLoanFeeBps = 0,
    flashLiquidity = 80n,
    collateralLiquidity = 100n,
    allowance = 100n,
    collateralDebitBuffer = 1,
    collateralFactorBps = 8000,
    debtRoundingBuffer = 1n,
    otherAdjustedCollateral = 0n,
    otherDebt = 0n,
    inactiveDebt = false,
    fullRepaymentOnly = false,
  } = {}
) {
  const inputs = decodedQuoteInputs({
    flashLoanFeeBps,
    collateralOraclePrice: 2,
    debtOraclePrice: 1,
    collateralDecimals: 0,
    debtDecimals: 0,
    config: { targetHF: target, maxOraclePriceDiscountBps: 400 },
    position: {
      debt: 80,
      collateralBalance: 100,
      allowance,
      collateralDebitBuffer,
      collateralFactorBps,
    },
  });

  return new AavePosition({
    ...inputs,
    limits: {
      version,
      borrower: ethers.constants.AddressZero,
      flashLiquidity,
      collateralLiquidity,
      debtRoundingBuffer,
    },
    v3Totals:
      version === AaveVersion.V3
        ? { otherAdjustedCollateral, otherDebt, fullRepaymentOnly }
        : undefined,
    portfolio:
      version === AaveVersion.V4
        ? {
            zeroRiskCover: inactiveDebt
              ? { other: 0n, selected: true }
              : undefined,
            collateralReserveId: "0",
            debtReserveId: "7",
            otherAdjustedCollateral,
            otherDebt,
          }
        : undefined,
  });
}

it("requires zero-risk collateral to cover inactive debt after the sale", () => {
  const position = sizing(AaveVersion.V4, {
    inactiveDebt: true,
    otherAdjustedCollateral: 300n,
    otherDebt: 120n,
    collateralDebitBuffer: 0,
    debtRoundingBuffer: 0n,
  });
  const loan = { principal: 50n, buyAmount: 50n };
  expect(position.validateNewBuy({ ...loan, sellAmount: 25n }).ok).toBe(true);
  expect(position.validateNewBuy({ ...loan, sellAmount: 26n })).toMatchObject({
    code: QuoteError.PAIR_UNREACHABLE,
    reason: AaveInputIssue.InactiveDebtSpoke,
  });
});

it("keeps other collateral and debt when projecting a selected repayment", () => {
  const position = sizing(AaveVersion.V4, {
    otherAdjustedCollateral: 88n,
    otherDebt: 50n,
    collateralDebitBuffer: 0,
  });
  const buy = { sellAmount: 25n, buyAmount: 50n };

  // After rounding, the borrower still owes 80 − 27 + 1 = 54 here. The health factor is 208 / (54 + 50) = 2.
  expect(position.validateBuy({ ...buy, principal: 27n })).toMatchObject({
    ok: true,
    projectedHealthFactor: target.toBigInt(),
  });
  expect(position.validateNewBuy({ ...buy, principal: 27n })).toMatchObject({
    code: QuoteError.PAIR_UNREACHABLE,
  });
  expect(position.validateBuy({ ...buy, principal: 26n })).toMatchObject({
    code: QuoteError.PAIR_UNREACHABLE,
  });

  // With only the other 50 left to repay, the health factor is 208 / 50 = 4.16.
  expect(position.validateBuy({ ...buy, principal: 80n })).toMatchObject({
    ok: true,
    projectedHealthFactor: ethers.utils.parseEther("4.16").toBigInt(),
  });
});

it.each([AaveVersion.V3, AaveVersion.V4])(
  "checks lender cash, withdrawal liquidity and approval for rounding on V%s",
  (version) => {
    const buy = { principal: 30n, buyAmount: 30n, sellAmount: 15n };
    /** Checks a BUY for 30 debt tokens against the supplied liquidity limits, with no withdrawal rounding buffer. */
    const assess = (limits: Parameters<typeof sizing>[1]) =>
      sizing(version, { collateralDebitBuffer: 0, ...limits }).validateBuy(buy);
    const capCode =
      version === AaveVersion.V4
        ? QuoteError.PAIR_UNREACHABLE
        : QuoteError.COLLATERAL_BUDGET;

    expect(assess({ flashLiquidity: 30n, collateralLiquidity: 15n }).ok).toBe(
      true
    );
    expect(assess({ flashLiquidity: 29n })).toMatchObject({
      code: QuoteError.LOAN_UNAVAILABLE,
    });
    expect(assess({ collateralLiquidity: 14n })).toMatchObject({
      code: capCode,
    });

    /** Checks whether the allowance covers a withdrawal of 25 plus one extra unit for rounding. */
    const withApproval = (allowance: bigint) =>
      sizing(version, {
        flashLiquidity: 52n,
        collateralLiquidity: 25n,
        allowance,
      }).validateBuy({ principal: 52n, buyAmount: 52n, sellAmount: 25n });
    expect(withApproval(26n).ok).toBe(true);
    expect(withApproval(25n)).toMatchObject({ code: capCode });
  }
);

it("counts other V3 collateral and debt when sizing a repayment", () => {
  const totals = { otherAdjustedCollateral: 2n, otherDebt: 8n };
  expect(sizing(AaveVersion.V3, totals).planRepayment()).toBe(15n);
});

it.each([AaveVersion.V3, AaveVersion.V4])(
  "accepts better prices and enforces the oracle floor on V%s",
  (version) => {
    const position = sizing(version, { collateralDebitBuffer: 0 });
    const terms = { principal: 52n, buyAmount: 52n, sellAmount: 25n };
    expect(position.validateNewBuy(terms).ok).toBe(true);
    expect(position.validateNewBuy({ ...terms, buyAmount: 53n }).ok).toBe(true);
    // At a 4% discount, 25 collateral buys at least 48 debt tokens.
    expect(position.validateNewBuy({ ...terms, buyAmount: 48n }).ok).toBe(true);
    expect(position.validateNewBuy({ ...terms, buyAmount: 47n })).toMatchObject(
      { code: QuoteError.BELOW_ORACLE }
    );
  }
);

it("reports the same price error for a BUY and a SELL after fees", () => {
  const position = sizing(AaveVersion.V4, { collateralDebitBuffer: 0 });
  // At a 4% discount, 25 collateral tokens must buy at least 48 debt tokens.
  const buy = { principal: 47n, buyAmount: 47n, sellAmount: 25n };
  const swap = { bought: 47n, sold: 24n, fee: 1n };
  const error = position.validateBuy(buy);
  expect(error).toMatchObject({ ok: false, code: QuoteError.BELOW_ORACLE });
  expect(position.priceBuyFromSell(50n, 50n, swap)).toEqual(error);
});

it("sizes a repayment only when the account needs protection", () => {
  expect(() => sizing(AaveVersion.V3).planRepayment()).toThrow(
    AaveInputIssue.TargetAlreadyMet
  );
  /** Estimates the repayment at the given flash loan fee with 7 units of debt in other reserves. */
  const repay = (flashLoanFeeBps: number) =>
    sizing(AaveVersion.V4, { otherDebt: 7n, flashLoanFeeBps }).planRepayment();
  // At 5 basis points the estimated sale rounds up from 7 to 8 tokens, increasing the repayment by one token.
  expect(repay(0)).toBe(15n);
  expect(repay(5)).toBe(16n);
  expect(
    sizing(AaveVersion.V4, { otherDebt: 100n }).pairCannotReachTarget
  ).toBe(true);
});

it("sizes a V4 repayment when refreshed collateral reaches the target but misses the margin", () => {
  // The refreshed health factor is 20,001 / 10,000 = 2.0001. A new order needs 2.001.
  const position = sizing(AaveVersion.V4, {
    otherAdjustedCollateral: 19_841n,
    otherDebt: 9_920n,
    collateralDebitBuffer: 0,
  });
  const principal = position.planRepayment();
  expect(principal).toBe(10n);
  expect(
    position.validateNewBuy({ principal, buyAmount: principal, sellAmount: 5n })
      .ok
  ).toBe(true);
});

it("accepts a new BUY exactly at the buffered target", () => {
  // After selling 25 and repaying 50, adjusted collateral is 120 + 1881 and debt is 31 + 969.
  const position = sizing(AaveVersion.V4, {
    otherAdjustedCollateral: 1881n,
    otherDebt: 969n,
    collateralDebitBuffer: 0,
  });
  expect(
    position.validateNewBuy({ principal: 50n, buyAmount: 50n, sellAmount: 25n })
  ).toMatchObject({
    ok: true,
    projectedHealthFactor: ethers.utils.parseEther("2.001").toBigInt(),
  });
});

it("requires a V4 repayment to reduce debt after rounding even if the refreshed factors reach the target", () => {
  const refreshed = { otherAdjustedCollateral: 5n, collateralDebitBuffer: 0 };
  expect(sizing(AaveVersion.V4, refreshed).planRepayment()).toBe(2n);
  // Selling one whole collateral unit plus one rounding unit needs at least four debt units at this price.
  const buffered = sizing(AaveVersion.V4, { otherAdjustedCollateral: 5n });
  expect(buffered.planRepayment()).toBe(4n);
  // A refreshed factor of 10% leaves the account at 2.0, just short of the 2.001 margin.
  const nearTarget = sizing(AaveVersion.V4, {
    collateralFactorBps: 1000,
    otherAdjustedCollateral: 140n,
  });
  expect(nearTarget.planRepayment()).toBe(4n);
  expect(
    sizing(AaveVersion.V4, {
      ...refreshed,
      debtRoundingBuffer: 4n,
    }).validateBuy({
      principal: 4n,
      buyAmount: 4n,
      sellAmount: 1n,
    })
  ).toMatchObject({ code: QuoteError.LOAN_UNAVAILABLE });
  const check = (buyAmount: bigint) =>
    buffered.validateNewBuy({
      principal: buyAmount,
      buyAmount,
      sellAmount: 1n,
    });
  expect(check(3n)).toMatchObject({ code: QuoteError.BELOW_ORACLE });
  expect(check(4n).ok).toBe(true);
  expect(() =>
    sizing(AaveVersion.V4, { ...refreshed, flashLiquidity: 1n }).planRepayment()
  ).toThrow(AaveInputIssue.UnreachableTarget);
});

it("only prices a full debt payoff when another collateral has zero LTV", () => {
  const terms = { buyAmount: 80n, principal: 80n, sellAmount: 40n };
  const limits = {
    fullRepaymentOnly: true,
    collateralFactorBps: 7000,
    collateralDebitBuffer: 0,
  };
  const position = sizing(AaveVersion.V3, limits);
  expect(position.planRepayment()).toBe(80n);
  expect(() =>
    sizing(AaveVersion.V3, { ...limits, flashLiquidity: 79n }).planRepayment()
  ).toThrow(AaveInputIssue.UnreachableTarget);
  expect(position.validateBuy(terms).ok).toBe(true);
  expect(
    position.validateBuy({ ...terms, principal: 79n, sellAmount: 39n }).ok
  ).toBe(false);
  expect(
    position.findRepaymentForQuote({ bought: 80n, sold: 40n, fee: 0n })
      ?.principal
  ).toBe(80n);
});
