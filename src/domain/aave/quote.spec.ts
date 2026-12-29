import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import {
  OrderKind,
  type OrderBookApi,
  type OrderQuoteRequest,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";
import { TimeoutError } from "../../utils/timeout";

import { apiError } from "../orderbook/fixtures/error";
import { buyBook, response } from "./fixtures/orderbook";
import { decodedQuoteInputs } from "./fixtures/quoteInputs";
import { type AaveQuoteInputs } from "./market";
import { encodeProtectionQuote } from "./preview";
import { quoteAaveProtection } from "./quote";
import { AavePosition, loanRepayment } from "./position";
import { QuoteError } from "./outcome";
import { AaveVersion, AttemptState } from "./types";
import { savedTermsFit } from "./savedOrder";

const { hexZeroPad, id, parseEther, parseUnits } = ethers.utils;
const protector = hexZeroPad("0x01", 20);
const market = hexZeroPad("0x02", 20);
const collateral = hexZeroPad("0x03", 20);
const debt = hexZeroPad("0x04", 20);
const expiry = Math.floor(Date.now() / 1000) + 300;
// At 1,000 USDC per WETH, one millionth of a USDC costs a billion wei.
const oracleRate = 1_000_000_000n;
/** Converts a decimal string to a bigint scaled by 10^18 for WETH amounts and health factors. */
const wei = (amount: string) => parseEther(amount).toBigInt();

function requestedLoan(request: Pick<OrderQuoteRequest, "appData">) {
  if (!request.appData) throw Error("Missing loan appData");
  return JSON.parse(request.appData).metadata.flashloan;
}

/** The balances, protection settings and other values a test can replace in the Protector's response. */
type InputOverrides = Parameters<typeof decodedQuoteInputs>[0] & {
  limits?: Partial<NonNullable<AaveQuoteInputs["limits"]>>;
};

/** Creates a V3 position with enough liquidity to borrow the full debt and withdraw all collateral. */
function snapshot({ config, position, limits, ...rest }: InputOverrides = {}) {
  const inputs = decodedQuoteInputs({
    flashLoanFeeBps: 5,
    flashLender: market,
    ...rest,
    config: { market, ...config },
    pair: { collateralToken: collateral, debtToken: debt },
    position,
  });
  return {
    ...inputs,
    v3Totals: { otherAdjustedCollateral: 0n, otherDebt: 0n },
    limits: {
      version: AaveVersion.V3,
      borrower: protector,
      flashLiquidity: inputs.position.debt.toBigInt(),
      collateralLiquidity: inputs.position.collateralBalance.toBigInt(),
      debtRoundingBuffer: 0n,
      ...limits,
    },
  };
}

/** Creates a V4 position with the same balances as snapshot() and any extra debt from other reserves. */
function portfolio(overrides: InputOverrides = {}, otherDebt = 0n) {
  const base = snapshot(overrides);
  return {
    ...base,
    v3Totals: undefined,
    limits: { ...base.limits, version: AaveVersion.V4, debtRoundingBuffer: 1n },
    portfolio: {
      collateralReserveId: "0",
      debtReserveId: "7",
      otherAdjustedCollateral: 0n,
      otherDebt,
    },
  };
}

/** Runs `quoteAaveProtection` with the test Protector and expiry. Defaults to a V3 position. */
function quote(
  book: Pick<OrderBookApi, "getQuote">,
  inputs: AaveQuoteInputs = snapshot()
) {
  return quoteAaveProtection(book, protector, expiry, inputs);
}

beforeAll(() => {
  setGlobalAdapter(
    new EthersV5Adapter({
      provider: new ethers.providers.StaticJsonRpcProvider(undefined, 1),
    })
  );
});

/** Checks that the projected health factor reaches the target and the collateral debit stays within the borrower's approval. */
function checkTarget(
  result: { projectedHealthFactor: bigint; estimatedCollateralDebit: bigint },
  inputs: AaveQuoteInputs
) {
  const target = inputs.config.targetHF.toBigInt();
  const allowance = inputs.position.allowance.toBigInt();
  expect(result.projectedHealthFactor).toBeGreaterThanOrEqual(
    target + wei("0.001")
  );
  expect(result.estimatedCollateralDebit).toBeLessThanOrEqual(allowance);
}

it("defaults to debt for V4 stock collateral and prices both choices including fees", async () => {
  const rate = 10n * oracleRate;
  const price = (funding?: "debt" | "collateral", cash = wei("1.2")) =>
    checkedQuote(
      buyBook((buy) => buy * rate + 100n, { feeAmount: "100" }),
      portfolio({
        collateralOraclePrice: parseUnits("100", 8),
        position: { collateralBalance: wei("1.2"), allowance: wei("1.2") },
        limits: {
          funding,
          collateralFlashLiquidity: cash,
        },
      })
    );
  const usdc = await price("debt");
  expect((await price()).order).toEqual(usdc.order);
  expect((await price(undefined, 0n)).order).toEqual(usdc.order);
  expect(requestedLoan(usdc).token).toBe(debt);
  const stock = await price("collateral");
  const loan = requestedLoan(stock);
  expect(loan.token).toBe(collateral);
  expect(stock.order.buyAmount).toBe(String(stock.principal));
  const budget = (stock.principal * rate * 10000n) / 9700n;
  expect(BigInt(loan.amount)).toBe((budget * 10000n) / 10005n);

  const usdcCost = loanRepayment(usdc.principal, 5n) * rate + 100n;
  const cap = BigInt(stock.order.sellAmount);
  const stockCost = stock.principal * rate + 100n + (cap * 5n + 9999n) / 10000n;
  expect(BigInt(usdc.order.sellAmount)).toBe(usdcCost + 1n);
  expect(stockCost + 1n).toBeLessThanOrEqual(cap);
  expect(stockCost * usdc.principal).toBeGreaterThan(
    usdcCost * stock.principal
  );
});

it("reserves cash for the withdrawal only on the same V3 pool", async () => {
  const cash = wei("0.055") + 1n;
  const limits = {
    funding: "collateral" as const,
    collateralFlashLiquidity: cash,
  };
  const shared = await checkedQuote(oracleBook(), snapshot({ limits }));
  expect(requestedLoan(shared).amount).toBe(String(cash / 2n));
  expect(2n * BigInt(shared.order.sellAmount)).toBeLessThanOrEqual(cash);
  const separate = await checkedQuote(
    oracleBook(),
    snapshot({ limits, flashLender: hexZeroPad("0x05", 20) })
  );
  expect(BigInt(requestedLoan(separate).amount)).toBeGreaterThan(cash / 2n);
});

it("buys 18-decimal stock debt with 6-decimal USDC when stock cash is insufficient", async () => {
  const inputs = portfolio({
    collateralDecimals: 6,
    collateralOraclePrice: parseUnits("1", 8),
    debtDecimals: 18,
    debtOraclePrice: parseUnits("100", 8),
    position: {
      collateralBalance: 120_000_000,
      allowance: 120_000_000,
      debt: wei("0.92"),
      collateralDebitBuffer: 2,
    },
    limits: {
      flashLiquidity: wei("0.01"),
      collateralFlashLiquidity: 30_000_000n,
    },
  });
  const api = buyBook((buy) => (buy + 9_999_999_999n) / 10_000_000_000n + 10n, {
    feeAmount: "10",
  });
  const result = await checkedQuote(api, inputs);
  expect(result.order.buyAmount).toBe(String(result.principal));
  expect(result.principal).toBeGreaterThan(wei("0.25"));
  for (const [request] of api.getQuote.mock.calls) {
    const loan = requestedLoan(request);
    expect(loan.token).toBe(collateral);
    expect(BigInt(loan.amount)).toBeLessThanOrEqual(30_000_000n);
  }
  expect(BigInt(result.order.sellAmount)).toBeLessThanOrEqual(
    BigInt(requestedLoan(result).amount)
  );
});

function twoSidedBook(fee = 0n) {
  const buy = oracleBook(fee);
  const getQuote = jest.fn(async (request: OrderQuoteRequest) => {
    const count = getQuote.mock.calls.length;
    await Promise.resolve();
    expect(getQuote).toHaveBeenCalledTimes(count);
    if ("buyAmountAfterFee" in request) return buy.getQuote(request);
    if (!("sellAmountBeforeFee" in request))
      throw Error("Expected a capped SELL");
    const sold = BigInt(request.sellAmountBeforeFee) - fee;
    return response(request, {
      buyAmount: String(sold / oracleRate),
      sellAmount: String(sold),
      feeAmount: String(fee),
    });
  });
  return { getQuote };
}

it.each([
  [20_000_000n, 0n],
  [29_000_000n, wei("0.001")],
])(
  "tries debt BUY and SELL before collateral at limit %s with fee %s",
  async (flashLiquidity, fee) => {
    const api = twoSidedBook(fee);
    const result = await checkedQuote(
      api,
      portfolio({
        limits: { flashLiquidity, collateralFlashLiquidity: wei("0.12") },
      })
    );
    const calls = api.getQuote.mock.calls.map(([r]) => [
      r.kind,
      requestedLoan(r).token,
    ]);
    expect(calls.slice(0, 3)).toEqual([
      [OrderKind.BUY, debt],
      [OrderKind.SELL, debt],
      [OrderKind.BUY, collateral],
    ]);
    expect(result.principal).toBeGreaterThan(flashLiquidity);
    expect(requestedLoan(result).token).toBe(collateral);
  }
);

it("rejects BUY and SELL when the premium cannot fit the oracle limit", async () => {
  const inputs = portfolio({
    config: { maxOraclePriceDiscountBps: 0 },
    limits: { flashLiquidity: 0n, collateralFlashLiquidity: wei("0.12") },
  });
  const api = twoSidedBook(100n);
  expect(await quote(api, inputs)).toMatchObject({
    code: QuoteError.BELOW_ORACLE,
  });
  expect(api.getQuote.mock.calls.map(([r]) => r.kind)).toEqual([
    OrderKind.BUY,
    OrderKind.SELL,
  ]);
});

it("uses the SELL price for a collateral-funded BUY", async () => {
  const limits = { flashLiquidity: 0n, collateralFlashLiquidity: wei("0.12") };
  const api = twoSidedBook(100n);
  api.getQuote.mockRejectedValueOnce(apiError(404, "NoLiquidity"));
  const result = await checkedQuote(api, portfolio({ limits }));
  expect(result.order.kind).toBe(OrderKind.BUY);
  expect(requestedLoan(result).token).toBe(collateral);
  expect(result.order.buyAmount).toBe(String(result.principal));
  expect(result.quoteId).toBeUndefined();
});

it("buys the principal and premium by the borrower's earlier expiry", async () => {
  const api = buyBook();
  const validTo = expiry - 1;
  const inputs = snapshot({ config: { expiry: validTo } });
  const timestamp = Math.floor(Date.now() / 1000) - 1;
  const price = (block: number) =>
    quoteAaveProtection(api, protector, expiry, inputs, undefined, block);
  const result = await price(timestamp);
  if (!result.ok) throw Error(result.reason);

  const loan = JSON.parse(result.appData).metadata.flashloan;
  const principal = BigInt(loan.amount);
  expect(result.principal).toBe(principal);
  // The lender rounds the 5 basis point fee up before adding it to the principal.
  const repayment = principal + (principal * 5n + 9999n) / 10000n;
  expect(principal).toBeGreaterThan(28_000_000n);
  expect(principal).toBeLessThan(30_000_000n);
  expect(loan).toMatchObject({
    liquidityProvider: market,
    protocolAdapter: protector,
    receiver: protector,
    token: debt,
  });
  expect(api.getQuote.mock.calls[0][0]).toMatchObject({
    kind: OrderKind.BUY,
    buyAmountAfterFee: repayment.toString(),
    verificationGasLimit: 150_000,
    validTo,
  });
  expect(result.order).toMatchObject({
    receiver: protector,
    kind: OrderKind.BUY,
    sellAmount: (wei("0.029") + 1n).toString(),
    buyAmount: repayment.toString(),
    feeAmount: "0",
    partiallyFillable: true,
    appData: id(result.appData),
    validTo,
  });
  expect(JSON.parse(result.appData)).toMatchObject({
    appCode: "aave-protection-poc",
    metadata: { validFrom: timestamp },
  });
  expect(await price(timestamp)).toMatchObject({
    order: { appData: result.order.appData },
  });
  const fresh = await price(timestamp + 1);
  if (!fresh.ok) throw Error(fresh.reason);
  expect(fresh.order.appData).not.toBe(result.order.appData);
  expect(result.estimatedCollateralDebit).toBe(wei("0.029") + 1n);
  expect(result.projectedHealthFactor).toBeGreaterThanOrEqual(wei("1.20"));
});

it("prices an eligible V4 portfolio from its live collateral and debt", async () => {
  const inputs = portfolio(
    {
      config: { triggerHF: parseEther("1.20"), targetHF: parseEther("1.70") },
      position: { allowance: parseEther("0.075") },
    },
    parseUnits("15", 8).toBigInt()
  );
  inputs.portfolio.otherAdjustedCollateral = parseUnits("25", 8).toBigInt();
  inputs.limits.debtRoundingBuffer = 3n;
  const api = buyBook((buy) => buy * oracleRate + 1n);

  const result = await quote(api, inputs);
  if (!result.ok) throw Error(result.reason);
  expect(api.getQuote.mock.calls.map(([r]) => r.kind)).toEqual([OrderKind.BUY]);
  checkTarget(result, inputs);
});

it.each(["unavailable", "outside tolerance", "exaggerated SELL"] as const)(
  "uses a V4 SELL estimate to price a BUY when the market is %s",
  async (scenario) => {
    const inputs = portfolio();
    const fee = wei("0.0001");
    let budget = 0n,
      proceeds = 0n;
    const api = {
      getQuote: jest.fn(async (request: OrderQuoteRequest) => {
        if ("buyAmountAfterFee" in request) {
          if (scenario !== "outside tolerance")
            throw apiError(404, "NoLiquidity");
          // Selling twice the oracle cost breaches the floor at every loan size.
          return response(request, {
            buyAmount: request.buyAmountAfterFee,
            sellAmount: (
              2n *
              BigInt(request.buyAmountAfterFee) *
              oracleRate
            ).toString(),
            feeAmount: "0",
          });
        }

        if (!("sellAmountBeforeFee" in request))
          throw Error("Expected a capped SELL");
        budget = BigInt(request.sellAmountBeforeFee);
        const sold = budget - fee;
        proceeds = sold / oracleRate;
        if (scenario === "exaggerated SELL") proceeds *= 2n;
        return response(request, {
          buyAmount: proceeds.toString(),
          sellAmount: sold.toString(),
          feeAmount: fee.toString(),
        });
      }),
    };
    const result = await quote(api, inputs);
    expect(api.getQuote.mock.calls.map(([r]) => r.kind)).toEqual([
      OrderKind.BUY,
      OrderKind.SELL,
    ]);

    if (!result.ok) throw Error(result.reason);
    const buy = BigInt(result.order.buyAmount);
    expect(proceeds).toBeGreaterThanOrEqual(buy);
    expect(result.quoteId).toBeUndefined();
    expect(result.order).toMatchObject({
      kind: OrderKind.BUY,
      partiallyFillable: true,
      feeAmount: "0",
    });
    // Only the swap cost scales with the debt tokens we need. The fee stays fixed.
    expect(BigInt(result.order.sellAmount)).toBe(
      (buy * (budget - fee) + proceeds - 1n) / proceeds + fee + 1n
    );
    checkTarget(result, inputs);
  }
);

it.each([apiError(429), apiError(503), Error("offline")])(
  "stops V4 pricing on an Orderbook failure %s",
  async (error) => {
    const api = buyBook();
    api.getQuote.mockRejectedValue(error);
    await expect(quote(api, portfolio())).rejects.toBe(error);
    expect(api.getQuote).toHaveBeenCalledTimes(1);
    api.getQuote.mockRejectedValueOnce(apiError(404, "NoLiquidity"));
    await expect(quote(api, portfolio())).rejects.toBe(error);
  }
);

const noLoan = snapshot();
noLoan.limits.flashLiquidity = 0n;
const noWithdrawal = portfolio();
noWithdrawal.limits.collateralLiquidity = 0n;
const tooMuchDebt = portfolio({}, parseUnits("100", 8).toBigInt());
const tooMuchV3Debt = snapshot();
tooMuchV3Debt.v3Totals.otherDebt = tooMuchDebt.portfolio.otherDebt;
const dust = snapshot({ position: { collateralBalance: 1 } });
const healthy = snapshot({ needsProtection: false });
it.each([
  ["healthy", healthy, QuoteError.QUOTE_UNAVAILABLE],
  ["no lender cash", noLoan, QuoteError.LOAN_UNAVAILABLE],
  [
    "V4 has no liquid loan",
    portfolio({ limits: { flashLiquidity: 0n, collateralFlashLiquidity: 0n } }),
    QuoteError.LOAN_UNAVAILABLE,
  ],
  [
    "V3 has no explicit collateral choice",
    snapshot({
      limits: { flashLiquidity: 0n, collateralFlashLiquidity: wei("0.05") },
    }),
    QuoteError.LOAN_UNAVAILABLE,
  ],
  ["rounding uses all collateral", dust, QuoteError.PAIR_UNREACHABLE],
  ["no withdrawal cash", noWithdrawal, QuoteError.PAIR_UNREACHABLE],
  ["other debt prevents recovery", tooMuchDebt, QuoteError.PAIR_UNREACHABLE],
  ["other V3 debt", tooMuchV3Debt, QuoteError.PAIR_UNREACHABLE],
] as const)("skips the Orderbook when %s", async (_, inputs, code) => {
  const api = buyBook();
  expect(await quote(api, inputs)).toMatchObject({ ok: false, code });
  expect(api.getQuote).not.toHaveBeenCalled();
});

it.each([
  ["0.031", QuoteError.BELOW_ORACLE],
  ["0.12", QuoteError.COLLATERAL_BUDGET],
])("rejects fee-inclusive collateral cost %s", async (gross, code) => {
  expect(
    await quote(
      buyBook(() => wei(gross)),
      snapshot({ flashLoanFeeBps: 0 })
    )
  ).toMatchObject({ ok: false, code });
});

it.each([
  ["950", true],
  ["800", false],
] as const)(
  "rechecks the resized BUY at the new %s USDC/WETH price",
  async (secondPrice, succeeds) => {
    // The first quote buys 950 USDC per WETH. The larger loan misses the target if that price falls to 800.
    const rates = [950_000_000n, parseUnits(secondPrice, 6).toBigInt()];
    const api = buyBook((buy) => {
      const rate = rates.shift();
      if (rate === undefined) throw Error("More than two BUY quotes requested");
      return (buy * wei("1") + rate - 1n) / rate;
    });
    const result = await quote(
      api,
      snapshot({ config: { maxOraclePriceDiscountBps: 4000 } })
    );
    const principals = requestedPrincipals(api).map(BigInt);
    expect(principals).toHaveLength(2);
    expect(principals[1]).toBeGreaterThan(principals[0]);
    if (succeeds) {
      if (!result.ok) throw Error(result.reason);
      expect(BigInt(JSON.parse(result.appData).metadata.flashloan.amount)).toBe(
        principals[1]
      );
      expect(result.projectedHealthFactor).toBeGreaterThanOrEqual(wei("1.20"));
    } else {
      expect(result).toMatchObject({
        ok: false,
        code: QuoteError.TARGET_MISSED,
      });
    }
  }
);

it.each(["0", "0.00001"])(
  "rejects the largest affordable loan if it misses the margin at fee %s",
  async (fee) => {
    const api = buyBook((buy) => buy * oracleRate + wei(fee), {
      feeAmount: wei(fee).toString(),
    });
    const result = await quote(
      api,
      snapshot({ position: { allowance: parseEther("0.0268") } })
    );
    expect(result).toMatchObject({
      ok: false,
      code: QuoteError.COLLATERAL_BUDGET,
    });
    expect(api.getQuote).toHaveBeenCalledTimes(1);
  }
);

it.each([
  ["0.12", "0.001", 300, "32317175", "32333334", "1.219781393223259790"],
  ["0.12", "0.013", 4000, "57163460", "57192042", "1.201000004879933541"],
] as const)(
  "resizes within %s WETH approval at a fixed %s WETH fee",
  async (approval, fee, tolerance, principal, repayment, hf) => {
    /** Returns the collateral cost at the oracle price, including the fixed trading fee. */
    const cost = (buy: bigint) => buy * oracleRate + wei(fee);
    const api = buyBook(cost, { feeAmount: wei(fee).toString() });
    const inputs = snapshot({
      config: { maxOraclePriceDiscountBps: tolerance },
      position: { allowance: parseEther(approval) },
    });

    const result = await quote(api, inputs);
    if (!result.ok) throw Error(result.reason);
    expect(api.getQuote).toHaveBeenCalledTimes(2);
    expect(JSON.parse(result.appData).metadata.flashloan.amount).toBe(
      principal
    );
    expect(result.order.buyAmount).toBe(repayment);
    expect(result.estimatedCollateralDebit).toBe(cost(BigInt(repayment)) + 1n);
    expect(result.projectedHealthFactor).toBe(wei(hf));
  }
);

it("rejects a resized BUY if its new fixed fee breaks oracle tolerance", async () => {
  /** Creates a mock Orderbook that charges the given fee on top of the oracle price. */
  const atFee = (fee: bigint) =>
    buyBook((buy) => buy * oracleRate + fee, { feeAmount: fee.toString() });
  // The first BUY costs 0.001 WETH in fees. The second costs 0.002 WETH at the same rate.
  const api = atFee(wei("0.002"));
  api.getQuote.mockImplementationOnce(atFee(wei("0.001")).getQuote);
  expect(await quote(api)).toMatchObject({
    ok: false,
    code: QuoteError.BELOW_ORACLE,
  });
  expect(api.getQuote).toHaveBeenCalledTimes(2);
});

it.each([
  [
    "0.0866",
    {
      config: { maxOraclePriceDiscountBps: 4000 },
      position: { collateralFactorBps: 9500, debt: parseUnits("113", 6) },
    },
  ],
  ["0.02799", { position: { allowance: parseEther("0.028") } }],
] as const)(
  "accepts a live price of %s WETH that still meets the target",
  async (cost, overrides) => {
    const inputs = snapshot(overrides);
    const result = await quote(
      buyBook(() => wei(cost)),
      inputs
    );
    if (!result.ok) throw Error(result.reason);
    checkTarget(result, inputs);
  }
);

it.each([
  [
    {
      flashLoanFeeBps: 3000,
      config: { maxOraclePriceDiscountBps: 4000 },
      position: { collateralFactorBps: 9500, debt: parseUnits("113", 6) },
    },
    "unreachable even at the Aave oracle price",
  ],
  [
    { flashLoanFeeBps: 0, position: { collateralFactorBps: 9600 } },
    "Refresh the position collateral configuration",
  ],
] as const)(
  "skips pricing an unusable position %o",
  async (overrides, reason) => {
    const api = buyBook();
    await expect(quote(api, snapshot(overrides))).rejects.toThrow(reason);
    expect(api.getQuote).not.toHaveBeenCalled();
  }
);

it.each([
  { sellToken: market },
  { buyToken: market },
  { receiver: market },
  { kind: OrderKind.SELL },
  { buyAmount: "1" },
  { feeAmount: "" },
  { sellAmount: "1.25" },
  { validTo: expiry - 1 },
  { appDataHash: id("different document") },
])("rejects mismatched quote terms %o", async (overrides) => {
  await expect(quote(buyBook(undefined, overrides))).rejects.toThrow(
    "inconsistent flash-loan quote"
  );
});

it("encodes the handler quote in Solidity field order", () => {
  const order = {
    sellToken: protector,
    buyToken: market,
    sellAmount: "42",
    buyAmount: "31",
    appData: id("standard app data"),
    validTo: 99,
  };
  // Fixed values in Solidity field order catch a change to the local Quote ABI.
  const words = [
    "1",
    "2",
    "2a",
    "1f",
    "6686a01a7a1921026ec957a6fab32a06ee282b64d5800d4b9d4d721b548ec748",
    "63",
  ];
  expect(encodeProtectionQuote(order)).toBe(
    "0x" + words.map((word) => word.padStart(64, "0")).join("")
  );
});

const wideDiscount = () =>
  snapshot({ config: { maxOraclePriceDiscountBps: 2000 } });
const oracleBook = (fee = 0n) =>
  buyBook((buy) => buy * oracleRate + fee, { feeAmount: String(fee) });
const requestedPrincipals = (api: ReturnType<typeof buyBook>) =>
  api.getQuote.mock.calls.map(([r]) => requestedLoan(r).amount);

async function checkedQuote(
  api: ReturnType<typeof buyBook>,
  inputs: AaveQuoteInputs
) {
  const result = await quote(api, inputs);
  if (!result.ok) throw Error(result.reason);
  checkTarget(result, inputs);
  return result;
}

it.each([snapshot, portfolio])(
  "accepts a price 1% better than the oracle with 0.5% tolerance (%p)",
  async (position) => {
    const api = buyBook((buy) => (buy * oracleRate * 99n) / 100n);
    await checkedQuote(
      api,
      position({ config: { maxOraclePriceDiscountBps: 50 } })
    );
  }
);

it.each(["1.013514", "0.986486"])(
  "refreshes a triggered V4 position at stored health %s without selling excess collateral",
  async (hf) => {
    const inputs = portfolio({
      config: { triggerHF: wei("1.05"), targetHF: wei("1.08") },
      position: {
        collateralBalance: wei("10"),
        allowance: wei("10"),
        debt: parseUnits("7400", 6),
        healthFactor: wei(hf),
        collateralFactorBps: 8000,
      },
    });
    const api = oracleBook();
    const result = await checkedQuote(api, inputs);
    expect(result.principal).toBe(inputs.limits.debtRoundingBuffer + 1n);
    expect(api.getQuote).toHaveBeenCalledTimes(1);
  }
);

it("uses collateral when debt liquidity cannot cover the smallest V4 refresh", async () => {
  // Refreshed health is 1.201. Selling one unit requires repaying three after rounding.
  const supply = 120_100_000n;
  const inputs = portfolio({
    collateralDecimals: 6,
    collateralOraclePrice: parseUnits("1", 8),
    position: {
      collateralBalance: supply,
      allowance: supply,
      debt: 84_000_000,
    },
    limits: { flashLiquidity: 2n, collateralFlashLiquidity: supply },
  });
  const api = buyBook((buy) => buy + 1_000_000n, { feeAmount: "1000000" });
  const result = await checkedQuote(api, inputs);
  expect(requestedLoan(result).token).toBe(collateral);
  for (const [request] of api.getQuote.mock.calls)
    expect(requestedLoan(request).token).toBe(collateral);
});

it("uses a fixed fee to resize a small V4 refresh across reserves once", async () => {
  const inputs = portfolio({}, parseUnits("8", 8).toBigInt());
  inputs.portfolio.otherAdjustedCollateral = parseUnits("20", 8).toBigInt();
  const api = oracleBook(wei("0.0001001"));
  api.getQuote.mockImplementationOnce(oracleBook(wei("0.0001")).getQuote);
  const result = await checkedQuote(api, inputs);
  expect(api.getQuote).toHaveBeenCalledTimes(2);
  expect(requestedPrincipals(api)).toEqual(["2", String(result.principal)]);
  expect(result.principal).toBeGreaterThan(2n);
});

/** The stored factors trigger protection, but refreshing them raises the health factor to 1.6. */
function wbtcRefresh(discount: number, bitcoins = 1) {
  return portfolio({
    collateralDecimals: 8,
    collateralOraclePrice: parseUnits("100000", 8),
    config: { targetHF: wei("1.5"), maxOraclePriceDiscountBps: discount },
    position: {
      collateralBalance: bitcoins * 100_000_000,
      allowance: bitcoins * 100_000_000,
      debt: parseUnits(String(bitcoins * 50_000), 6),
      collateralFactorBps: 8000,
    },
  });
}

// At 0.2% below the oracle a satoshi buys 998 USDC base units. Round the sale up to whole sats.
const wbtcBook = (fee = 2000n) =>
  buyBook((buy) => (buy + 997n) / 998n + fee, { feeAmount: String(fee) });

it.each([
  [100, 0n],
  [100, 2000n],
  [500, 2000n],
] as const)(
  "requotes a WBTC refresh at a %i bps discount with a %s sat fee",
  async (discount, fee) => {
    const inputs = wbtcRefresh(discount);
    const api = wbtcBook(fee);
    const result = await checkedQuote(api, inputs);
    const [probe, repayment] = requestedPrincipals(api).map(BigInt);
    expect(api.getQuote).toHaveBeenCalledTimes(2);
    expect(probe).toBeLessThanOrEqual(inputs.limits.flashLiquidity);
    // At 1% tolerance the 0.8% spread must absorb the $2 fee and withdrawal rounding.
    expect(repayment).toBeLessThan(parseUnits(fee ? "260" : "1", 6).toBigInt());
    expect(repayment).not.toBe(probe);
    expect(result.principal).toBe(repayment);
    expect(result.order.appData).toBe(
      api.getQuote.mock.calls[1][0].appDataHash
    );
    expect(BigInt(result.order.buyAmount) * 10_000n).toBeGreaterThanOrEqual(
      result.estimatedCollateralDebit * 1000n * BigInt(10_000 - discount)
    );
  }
);

it("samples a refresh rate without pricing the whole $10M debt", async () => {
  const inputs = wbtcRefresh(100, 200);
  // A sale of the whole position moves the price outside the borrower's 1% limit.
  const api = buyBook(
    (buy) => (buy + 997n) / (buy > 1_000_000_000n ? 980n : 998n) + 2000n,
    { feeAmount: "2000" }
  );
  await checkedQuote(api, inputs);
  expect(api.getQuote).toHaveBeenCalledTimes(2);
  expect(requestedPrincipals(api).map(BigInt)[0]).toBeLessThan(1_000_000_000n);
});

it("keeps a cheaper V4 refresh when the next loan rounds above the price limit", async () => {
  const inputs = portfolio({
    collateralDecimals: 0,
    debtDecimals: 0,
    collateralOraclePrice: 2,
    debtOraclePrice: 1,
    flashLoanFeeBps: 0,
    config: { targetHF: wei("1.5"), maxOraclePriceDiscountBps: 100 },
    position: {
      collateralBalance: 100,
      allowance: 100,
      debt: 30,
      collateralFactorBps: 8000,
      collateralDebitBuffer: 0,
    },
  });
  inputs.limits.flashLiquidity = 10n;
  // Six and eight satisfy the price floor. Seven costs four but only allows three.
  const api = buyBook((buy) => (3n * buy + 9n) / 10n + 1n);
  const result = await checkedQuote(api, inputs);
  expect(requestedPrincipals(api)).toEqual(["10", "6"]);
  expect(result.order.sellAmount).toBe("3");
});

it("can cover a refresh fee even when a larger sale would lower health too far", async () => {
  const inputs = portfolio({
    config: { targetHF: wei("1.02"), maxOraclePriceDiscountBps: 2000 },
    position: {
      collateralBalance: wei("1.08"),
      allowance: wei("1.08"),
      debt: parseUnits("1000", 6),
      collateralFactorBps: 9500,
    },
  });
  const fee = wei("0.0001");
  const api = buyBook((buy) => (buy * oracleRate * 108n) / 100n + fee, {
    feeAmount: String(fee),
  });
  const result = await checkedQuote(api, inputs);
  expect(result.principal).toBeLessThan(parseUnits("1", 6).toBigInt());
  expect(api.getQuote).toHaveBeenCalledTimes(2);
});

it.each([2001n, 2020n])(
  "allows the WBTC fee to rise from 2000 to %s sats",
  async (fee) => {
    const api = wbtcBook(fee);
    api.getQuote.mockImplementationOnce(wbtcBook(2000n).getQuote);
    await checkedQuote(api, wbtcRefresh(100));
    expect(api.getQuote).toHaveBeenCalledTimes(2);
  }
);

it("rejects a refresh that exceeds the price limit after the fee changes", async () => {
  const api = wbtcBook();
  api.getQuote
    .mockImplementationOnce(wbtcBook(2000n).getQuote)
    .mockImplementationOnce(wbtcBook(2500n).getQuote)
    .mockRejectedValueOnce(new TimeoutError("SELL fallback", 1000));
  expect(await quote(api, wbtcRefresh(100))).toMatchObject({
    ok: false,
    reason: expect.stringContaining("below the Aave oracle price"),
  });
});

it.each([
  [249_625n, 2000n],
  [249_750n, 2000n],
  [250_000n, 2001n],
] as const)(
  "uses the fee headroom that fits within %s sats when the fee becomes %s",
  async (liquidity, fee) => {
    const inputs = wbtcRefresh(100);
    inputs.limits.collateralLiquidity = liquidity;
    const api = wbtcBook(fee);
    api.getQuote.mockImplementationOnce(wbtcBook(2000n).getQuote);
    const result = await checkedQuote(api, inputs);
    expect(result.estimatedCollateralDebit).toBeLessThanOrEqual(
      inputs.limits.collateralLiquidity + 1n
    );
    expect(api.getQuote).toHaveBeenCalledTimes(2);
  }
);

it("does not use a valid WBTC rate probe if the smaller BUY fails", async () => {
  const inputs = wbtcRefresh(100);
  inputs.limits.collateralLiquidity = 1_000_000n;
  const api = wbtcBook();
  api.getQuote
    .mockImplementationOnce(wbtcBook().getQuote)
    .mockRejectedValueOnce(new TimeoutError("quote", 1000))
    .mockRejectedValueOnce(new TimeoutError("SELL fallback", 1000));
  const result = await quote(api, inputs);
  expect(result).toMatchObject({ ok: false, code: QuoteError.QUOTE_TIMEOUT });
  expect(api.getQuote.mock.calls.map(([r]) => r.kind)).toEqual([
    OrderKind.BUY,
    OrderKind.BUY,
    OrderKind.SELL,
  ]);
  const [probe, repayment] = requestedPrincipals(api).map(BigInt);
  expect(loanRepayment(probe, 5n)).toBeLessThanOrEqual(990_000_000n);
  expect(repayment).not.toBe(probe);
  expect(requestedPrincipals(api)[2]).toBe(String(repayment));
});

it.each([
  [snapshot, 398_080_000, 50, 2000n, 398_039_780n],
  [portfolio, 398_080_000, 50, 2000n, 398_038_785n],
  [snapshot, 390_185_587, 5, 193n, 388_197_608n],
] as const)(
  "resizes a full loan that misses the price floor",
  async (makeInputs, debt, discount, fee, expected) => {
    // At $100,000 per WBTC, one satoshi buys 1,000 USDC base units.
    const inputs = makeInputs({
      collateralDecimals: 8,
      collateralOraclePrice: parseUnits("100000", 8),
      config: { maxOraclePriceDiscountBps: discount },
      position: {
        collateralBalance: 530_000,
        allowance: 530_000,
        debt,
        collateralFactorBps: 8000,
      },
    });
    const api = buyBook((buy) => (buy + 999n) / 1000n + fee, {
      feeAmount: String(fee),
    });
    const result = await checkedQuote(api, inputs);
    expect(api.getQuote).toHaveBeenCalledTimes(2);
    expect(result.principal).toBe(expected);
  }
);

it("rejects a V4 SELL estimate that reaches only the unbuffered target", () => {
  const sizing = new AavePosition(portfolio());
  const principal = 27_000_000n;
  const bought = loanRepayment(principal, 5n);
  const sold = wei("0.02714");
  expect(
    sizing.validateBuy({ principal, buyAmount: bought, sellAmount: sold }).ok
  ).toBe(true);
  expect(
    sizing.priceBuyFromSell(principal, bought, { bought, sold, fee: 0n })
  ).toMatchObject({ code: QuoteError.PAIR_UNREACHABLE });
});

it.each([
  [19_999_999n, 1],
  [20_000_000n, 2],
  [20_000_001n, 2],
] as const)(
  "requotes at 5% savings with a loan cap of %s",
  async (limit, calls) => {
    // At 19 USDC the remaining collateral is worth 101 USD, with 73 USDC of debt.
    const goal = (wei("101") * 84n) / (100n * 73n);
    const input = snapshot({
      flashLoanFeeBps: 0,
      position: { collateralDebitBuffer: 0 },
      config: { targetHF: goal - wei("0.001") },
    });
    input.limits.flashLiquidity = limit;
    const api = oracleBook();
    const result = await checkedQuote(api, input);
    expect(api.getQuote).toHaveBeenCalledTimes(calls);
    expect(result.principal).toBe(calls === 1 ? limit : 19_000_000n);
    if (calls === 2) expect(result.projectedHealthFactor).toBe(goal);
  }
);

it("resizes a successful quote at a 20% discount with fresh loan metadata", async () => {
  const api = oracleBook();
  const result = await checkedQuote(api, wideDiscount());
  const [[first], [second]] = api.getQuote.mock.calls;
  expect(requestedPrincipals(api)).toEqual(["64409371", "26878919"]);
  expect(second.appDataHash).not.toBe(first.appDataHash);
  expect(result.order.appData).toBe(second.appDataHash);
  expect(result.order.sellAmount).toBe("26892359000000001");
});

it.each([
  ["higher fee", oracleBook(wei("0.05")).getQuote],
  ["invalid token", buyBook(() => wei("0.03"), { sellToken: market }).getQuote],
  ["timeout", jest.fn().mockRejectedValue(new TimeoutError("quote", 1000))],
] as const)("keeps the first valid quote on %s", async (_, retry) => {
  const api = oracleBook();
  api.getQuote
    .mockImplementationOnce(oracleBook().getQuote)
    .mockImplementationOnce(retry);
  const result = await checkedQuote(api, wideDiscount());
  expect(api.getQuote).toHaveBeenCalledTimes(2);
  expect(result.principal).toBe(64_409_371n);
  expect(result.order.appData).toBe(api.getQuote.mock.calls[0][0].appDataHash);
});

it("keeps the first quote when optional repricing would leave under a minute to submit", async () => {
  const now = expiry * 1000 - 65_000;
  const clock = jest.spyOn(Date, "now").mockReturnValue(now);
  try {
    const api = buyBook((buy) => {
      clock.mockReturnValue(now + 3000);
      return buy * oracleRate;
    });
    expect((await quote(api, wideDiscount())).ok).toBe(true);
    expect(api.getQuote).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it("skips the optional quote if the first used most of its budget", async () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const api = buyBook((buy) => {
      clock.mockReturnValue(1800);
      return buy * oracleRate;
    });
    const result = await quoteAaveProtection(
      api,
      protector,
      expiry,
      wideDiscount(),
      1000
    );
    expect(result.ok).toBe(true);
    expect(api.getQuote).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it("keeps signed terms valid at the original target but rejects the same new quote", async () => {
  const inputs = snapshot({
    config: { targetHF: wei("1.200000001692307692") },
  });
  const principal = 27_000_000n;
  inputs.limits.flashLiquidity = principal;
  const sellAmount = wei("0.027142857");
  const buyAmount = loanRepayment(principal, 5n);
  const api = buyBook(() => sellAmount);
  expect(await quote(api, inputs)).toMatchObject({
    ok: false,
    code: QuoteError.TARGET_MISSED,
  });
  expect(
    savedTermsFit(inputs, {
      uid: "old",
      fromBlock: 100,
      validTo: expiry,
      state: AttemptState.Accepted,
      terms: {
        position: { borrower: protector, market, version: AaveVersion.V3 },
        sellToken: collateral,
        buyToken: debt,
        principal: String(principal),
        sellAmount: String(sellAmount),
        buyAmount: String(buyAmount),
      },
    })
  ).toBe(true);
});

it("prices a V4 refresh even when one unit of collateral costs many debt units", async () => {
  const input = portfolio({
    collateralDecimals: 6,
    debtDecimals: 18,
    flashLoanFeeBps: 0,
    position: {
      collateralBalance: parseUnits("0.15", 6),
      allowance: parseUnits("0.15", 6),
      debt: wei("92"),
    },
  });
  const api = buyBook(() => 1n, { feeAmount: "0" });
  const result = await checkedQuote(api, input);
  expect(result.principal).toBe(wei("0.00194"));
});

it.each([apiError(429), apiError(503, undefined, "30")])(
  "respects cooldowns during optional resizing (%s)",
  async (error) => {
    const api = oracleBook();
    api.getQuote
      .mockImplementationOnce(oracleBook().getQuote)
      .mockRejectedValueOnce(error);
    await expect(
      quote(api, portfolio({ config: { maxOraclePriceDiscountBps: 2000 } }))
    ).rejects.toBe(error);
    expect(api.getQuote).toHaveBeenCalledTimes(2);
  }
);
