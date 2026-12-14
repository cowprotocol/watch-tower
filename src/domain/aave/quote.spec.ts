import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import {
  OrderKind,
  type OrderBookApi,
  type OrderQuoteRequest,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";

import { decodedQuoteInputs } from "./fixtures/quoteInputs";
import { type AaveQuoteInputs } from "./market";
import { encodeProtectionQuote } from "./preview";
import { quoteAaveProtection } from "./quote";
import { QuoteError } from "./outcome";
import { AaveVersion } from "./types";

const { hexZeroPad, id, parseEther, parseUnits } = ethers.utils;
const protector = hexZeroPad("0x01", 20);
const market = hexZeroPad("0x02", 20);
const collateral = hexZeroPad("0x03", 20);
const debt = hexZeroPad("0x04", 20);
const expiry = 1_795_433_300;
const oracleRate = 1_000_000_000n; // collateral wei per debt-token base unit
const wei = (amount: string) => parseEther(amount).toBigInt();

type InputOverrides = Parameters<typeof decodedQuoteInputs>[0];

function snapshot({ config, position, ...rest }: InputOverrides = {}) {
  const inputs = decodedQuoteInputs({
    flashLoanFeeBps: 5,
    flashLender: market,
    ...rest,
    config: { market, collateralToken: collateral, debtToken: debt, ...config },
    position,
  });
  return {
    ...inputs,
    limits: {
      version: AaveVersion.V3,
      borrower: protector,
      flashLiquidity: inputs.position.debt.toBigInt(),
      collateralLiquidity: inputs.position.collateralBalance.toBigInt(),
      debtRoundingBuffer: 0n,
    },
  };
}

function portfolio(overrides: InputOverrides = {}, otherDebt = 0n) {
  const base = snapshot(overrides);
  return {
    ...base,
    limits: { ...base.limits, version: AaveVersion.V4, debtRoundingBuffer: 1n },
    portfolio: {
      collateralReserveId: "0",
      debtReserveId: "7",
      otherAdjustedCollateral: 0n,
      otherDebt,
    },
  };
}

type BookResponse = Awaited<ReturnType<OrderBookApi["getQuote"]>>;
type QuoteAmounts = Pick<
  BookResponse["quote"],
  "buyAmount" | "sellAmount" | "feeAmount"
>;

function response(
  request: OrderQuoteRequest,
  amounts: QuoteAmounts,
  overrides: Partial<BookResponse["quote"]> = {}
) {
  return {
    id: 42,
    quote: {
      kind: request.kind,
      sellToken: request.sellToken,
      buyToken: request.buyToken,
      receiver: request.receiver,
      validTo: "validTo" in request ? request.validTo : undefined,
      appDataHash: request.appDataHash,
      ...amounts,
      ...overrides,
    },
  } as BookResponse;
}

function buyBook(
  cost: (amount: bigint) => bigint = () => wei("0.029"),
  overrides: Partial<BookResponse["quote"]> = {}
) {
  return {
    getQuote: jest.fn(async (request: OrderQuoteRequest) => {
      if (!("buyAmountAfterFee" in request)) throw new Error("Expected a BUY");
      const feeAmount = overrides.feeAmount ?? "1";
      const gross = cost(BigInt(request.buyAmountAfterFee));
      return response(
        request,
        {
          buyAmount: request.buyAmountAfterFee,
          sellAmount: (gross - BigInt(feeAmount)).toString(),
          feeAmount,
        },
        overrides
      );
    }),
  };
}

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

it("buys the principal and premium in one fill by the borrower's earlier expiry", async () => {
  const api = buyBook();
  const validTo = expiry - 1;
  const result = await quote(api, snapshot({ config: { expiry: validTo } }));
  if (!result.ok) throw Error(result.reason);

  const loan = JSON.parse(result.appData).metadata.flashloan;
  const principal = BigInt(loan.amount);
  expect(result.principal).toBe(principal);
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
    sellAmount: wei("0.029").toString(),
    buyAmount: repayment.toString(),
    feeAmount: "0",
    partiallyFillable: false,
    appData: id(result.appData),
    validTo,
  });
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
  expect(result.projectedHealthFactor).toBeGreaterThanOrEqual(wei("1.70"));
  expect(result.estimatedCollateralDebit).toBeLessThanOrEqual(wei("0.075"));
});

it.each(["unavailable", "outside tolerance", "exaggerated SELL"] as const)(
  "prices the same full BUY from a capped V4 SELL when the market is %s",
  async (scenario) => {
    const inputs = portfolio();
    const fee = wei("0.0001");
    let budget = 0n,
      proceeds = 0n;
    const api = {
      getQuote: jest.fn(async (request: OrderQuoteRequest) => {
        if ("buyAmountAfterFee" in request) {
          if (scenario !== "outside tolerance") throw Error("NoLiquidity");
          // This BUY looks much too favorable at the oracle price.
          return response(request, {
            buyAmount: request.buyAmountAfterFee,
            sellAmount: request.buyAmountAfterFee,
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

    if (scenario === "exaggerated SELL") {
      expect(result).toMatchObject({
        ok: false,
        code: QuoteError.ABOVE_ORACLE,
      });
      return;
    }

    if (!result.ok) throw Error(result.reason);
    const buy = BigInt(result.order.buyAmount);
    expect(proceeds).toBeGreaterThanOrEqual(buy);
    expect(result.quoteId).toBeUndefined();
    expect(result.order).toMatchObject({
      kind: OrderKind.BUY,
      partiallyFillable: false,
      feeAmount: "0",
    });
    // Round up the collateral for this BUY and add the entire fixed fee exactly once.
    expect(BigInt(result.order.sellAmount)).toBe(
      (buy * (budget - fee) + proceeds - 1n) / proceeds + fee
    );
    expect(result.estimatedCollateralDebit).toBeLessThanOrEqual(
      inputs.position.allowance.toBigInt()
    );
    expect(result.projectedHealthFactor).toBeGreaterThanOrEqual(
      inputs.config.targetHF.toBigInt()
    );
  }
);

it.each([
  [
    "healthy",
    () => snapshot({ needsProtection: false }),
    QuoteError.QUOTE_UNAVAILABLE,
  ],
  [
    "no lender cash",
    () => {
      const s = snapshot();
      s.limits.flashLiquidity = 0n;
      return s;
    },
    QuoteError.LOAN_UNAVAILABLE,
  ],
  [
    "no withdrawal cash",
    () => {
      const s = portfolio();
      s.limits.collateralLiquidity = 0n;
      return s;
    },
    QuoteError.PAIR_UNREACHABLE,
  ],
  [
    "other debt prevents recovery",
    () => portfolio({}, parseUnits("100", 8).toBigInt()),
    QuoteError.PAIR_UNREACHABLE,
  ],
] as const)("skips the Orderbook when %s", async (_, inputs, code) => {
  const api = buyBook();
  expect(await quote(api, inputs())).toMatchObject({ ok: false, code });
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
    const principals = api.getQuote.mock.calls.map(([r]) =>
      BigInt(JSON.parse(r.appData ?? "{}").metadata.flashloan.amount)
    );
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

it.each([
  ["0.0268", "0", 300, "26786605", "26799999", "1.200489574726173970"],
  ["0.0268", "0.00001", 300, "26776610", "26789999", "1.200305608616786094"],
  ["0.12", "0.001", 300, "32317175", "32333334", "1.219781393223259790"],
  ["0.12", "0.013", 4000, "57163460", "57192042", "1.201000004879933541"],
] as const)(
  "resizes within %s WETH approval at a fixed %s WETH fee",
  async (approval, fee, tolerance, principal, repayment, hf) => {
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
  const atFee = (fee: bigint) =>
    buyBook((buy) => buy * oracleRate + fee, { feeAmount: fee.toString() });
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
    expect(result.projectedHealthFactor).toBeGreaterThanOrEqual(
      inputs.config.targetHF.toBigInt()
    );
    expect(result.estimatedCollateralDebit).toBeLessThanOrEqual(
      inputs.position.allowance.toBigInt()
    );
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
  [
    { position: { collateralBalance: 1 } },
    "collateral approval or supply cannot cover the target",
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
  // Solidity abi.encode(AavePositionProtectionHandler.Quote(...)) with the fields above.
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
