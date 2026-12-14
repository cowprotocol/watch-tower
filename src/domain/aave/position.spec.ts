import { ethers } from "ethers";
import { decodedQuoteInputs } from "./fixtures/quoteInputs";
import { AavePosition } from "./position";
import { QuoteError } from "./outcome";
import { AaveVersion } from "./types";

const target = ethers.utils.parseEther("2");

function sizing(
  version: AaveVersion,
  {
    flashLiquidity = 80n,
    collateralLiquidity = 100n,
    allowance = 100n,
    collateralDebitBuffer = 1,
    otherAdjustedCollateral = 0n,
    otherDebt = 0n,
  } = {}
) {
  const inputs = decodedQuoteInputs({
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
      collateralFactorBps: 8000,
    },
  });

  return new AavePosition({
    ...inputs,
    limits: {
      version,
      borrower: ethers.constants.AddressZero,
      flashLiquidity,
      collateralLiquidity,
      debtRoundingBuffer: 1n,
    },
    portfolio:
      version === AaveVersion.V4
        ? {
            collateralReserveId: "0",
            debtReserveId: "7",
            otherAdjustedCollateral,
            otherDebt,
          }
        : undefined,
  });
}

it("keeps other collateral and debt when projecting a selected repayment", () => {
  const position = sizing(AaveVersion.V4, {
    otherAdjustedCollateral: 88n,
    otherDebt: 50n,
    collateralDebitBuffer: 0,
  });
  const buy = { sellAmount: 25n, buyAmount: 50n };

  // Share rounding leaves 104 units of debt against 208 units of adjusted collateral.
  expect(position.validateBuy({ ...buy, principal: 27n })).toMatchObject({
    ok: true,
    projectedHealthFactor: target.toBigInt(),
  });
  expect(position.validateBuy({ ...buy, principal: 26n })).toMatchObject({
    code: QuoteError.PAIR_UNREACHABLE,
  });

  // Repaying all of the selected debt still leaves 50 units of other debt.
  expect(position.validateBuy({ ...buy, principal: 80n })).toMatchObject({
    ok: true,
    projectedHealthFactor: ethers.utils.parseEther("4.16").toBigInt(),
  });
});

it.each([AaveVersion.V3, AaveVersion.V4])(
  "checks lender cash, withdrawal liquidity and approval for rounding on V%s",
  (version) => {
    const buy = { principal: 30n, buyAmount: 30n, sellAmount: 15n };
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

    // A one-unit rounding buffer consumes approval but does not require another unit of Pool/Hub cash.
    const buffered = {
      flashLiquidity: 52n,
      collateralLiquidity: 25n,
      collateralDebitBuffer: 1,
    };
    const terms = { principal: 52n, buyAmount: 52n, sellAmount: 25n };
    expect(
      sizing(version, { ...buffered, allowance: 26n }).validateBuy(terms).ok
    ).toBe(true);
    expect(
      sizing(version, { ...buffered, allowance: 25n }).validateBuy(terms)
    ).toMatchObject({ code: capCode });
  }
);

it("accepts the V4 upper oracle bound and rejects a better price outside it", () => {
  const position = sizing(AaveVersion.V4);
  // At a price of two and a tolerance of 4%, 25 collateral buys at most 52 debt.
  const terms = { principal: 52n, buyAmount: 52n, sellAmount: 25n };
  expect(position.validateBuy(terms).ok).toBe(true);
  expect(position.validateBuy({ ...terms, buyAmount: 53n })).toMatchObject({
    code: QuoteError.ABOVE_ORACLE,
  });
});
