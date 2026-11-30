import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import {
  OrderKind,
  type OrderBookApi,
  type OrderQuoteRequest,
} from "@cowprotocol/sdk-order-book";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { ethers } from "ethers";

import { AavePositionProtector__factory } from "../types";
import { AaveQuoteInputs, quoteAaveProtection } from "./aaveProtectionQuote";

const { hexZeroPad, id, parseEther, parseUnits } = ethers.utils;
const protector = hexZeroPad("0x01", 20);
const pool = hexZeroPad("0x02", 20);
const collateral = hexZeroPad("0x03", 20);
const debt = hexZeroPad("0x04", 20);
const expiry = 1_795_433_300;
const setupId = id("protection rule");
const abi = AavePositionProtector__factory.createInterface();

function inputs(
  approval: string,
  flashLoanFeeBps: number,
  {
    maxDiscount = 300,
    collateralFactorBps = 8400,
    collateralDebitBuffer = 1,
    collateralBalance = "0.12",
    debtAmount = "92",
  } = {}
): AaveQuoteInputs {
  return abi.decodeFunctionResult(
    "quoteInputs",
    abi.encodeFunctionResult("quoteInputs", [
      {
        active: true,
        canQuote: true,
        collateralFactorBps,
        collateralDecimals: 18,
        debtDecimals: 6,
        flashLender: pool,
        config: {
          market: pool,
          collateralToken: collateral,
          triggerHF: parseEther("1.10"),
          debtToken: debt,
          targetHF: parseEther("1.20"),
          maxOraclePriceDiscountBps: maxDiscount,
        },
        flashLoanFeeBps,
        allowance: parseEther(approval),
        collateralBalance: parseEther(collateralBalance),
        debtAmount: parseUnits(debtAmount, 6),
        collateralOraclePrice: parseUnits("1000", 8),
        debtOraclePrice: parseUnits("1", 8),
        collateralDebitBuffer,
      },
    ])
  )[0];
}

function quoteApi(
  proceeds: string,
  overrides: Partial<
    Awaited<ReturnType<OrderBookApi["getQuote"]>>["quote"]
  > = {}
) {
  return {
    getQuote: jest.fn(async (request: OrderQuoteRequest) => {
      if (!("sellAmountBeforeFee" in request))
        throw new Error("Expected a sell quote");
      return {
        id: 42,
        quote: {
          sellAmount: (BigInt(request.sellAmountBeforeFee) - 1n).toString(),
          buyAmount: parseUnits(proceeds, 6).toString(),
          feeAmount: "1",
          validTo: expiry,
          appDataHash: request.appDataHash,
          sellToken: request.sellToken,
          buyToken: request.buyToken,
          kind: OrderKind.SELL,
          ...overrides,
        },
      } as Awaited<ReturnType<OrderBookApi["getQuote"]>>;
    }),
  };
}

function quotePosition(
  api: Pick<OrderBookApi, "getQuote">,
  position: AaveQuoteInputs
) {
  return quoteAaveProtection(api, protector, expiry, setupId, position);
}

beforeAll(() => {
  const provider = new ethers.providers.StaticJsonRpcProvider(undefined, 1);
  setGlobalAdapter(new EthersV5Adapter({ provider }));
});

it("quotes a full flash loan backed sell order with the Aave premium included in sizing", async () => {
  const api = quoteApi("29.7");
  const quote = await quotePosition(api, inputs("0.12", 5));
  const principal = "29809386779669216";
  if (quote.reason !== undefined) throw new Error(quote.reason);
  expect(quote.projectedHealthFactor).toBeGreaterThanOrEqual(
    parseEther("1.20").toBigInt()
  );
  expect(quote.estimatedCollateralDebit).toBe(29824291473059052n);
  expect(api.getQuote).toHaveBeenCalledWith(
    expect.objectContaining({ verificationGasLimit: 150_000 }),
    expect.anything()
  );
  expect(quote.order).toMatchObject({
    receiver: protector,
    sellAmount: principal,
    buyAmount: "28929563",
    feeAmount: "0",
    partiallyFillable: false,
    appData: id(quote.appData),
  });
  expect(quote.appData).toBe(
    `{"metadata":{"utm":{"utmContent":"aave-rule-${setupId}"${quote.appDataSuffix}`
  );
  expect(JSON.parse(quote.appData).metadata.flashloan).toEqual({
    liquidityProvider: pool,
    protocolAdapter: protector,
    receiver: protector,
    token: collateral,
    amount: principal,
  });
});

it.each([
  ["28.9", 300, "3% below"],
  ["26.6", 4000, "below the target"],
])(
  "checks %s USDC against both price and health floors",
  async (proceeds, maxDiscount, reason) => {
    const quote = await quotePosition(
      quoteApi(proceeds),
      inputs("0.12", 0, { maxDiscount })
    );
    expect(quote).toEqual({ reason: expect.stringContaining(reason) });
  }
);

it("includes the loan fee when the position needs an oracle-priced trade", async () => {
  const api = quoteApi("86.669993");
  const quote = await quotePosition(
    api,
    inputs("0.12", 5, {
      maxDiscount: 4000,
      collateralFactorBps: 9500,
      debtAmount: "113",
    })
  );
  if (quote.reason !== undefined) throw new Error(quote.reason);
  expect(api.getQuote).toHaveBeenCalledTimes(1);
  expect(quote.order.sellAmount).toBe("86669993014669203");
  expect(quote.estimatedCollateralDebit).toBeLessThan(
    parseEther("0.12").toBigInt()
  );
  expect(quote.projectedHealthFactor).toBeGreaterThanOrEqual(
    parseEther("1.20").toBigInt()
  );
});

it("skips a swap when fees make the target unreachable at the oracle price", async () => {
  const api = quoteApi("29.7");
  await expect(
    quotePosition(
      api,
      inputs("0.12", 3000, {
        maxDiscount: 4000,
        collateralFactorBps: 9500,
        debtAmount: "113",
      })
    )
  ).rejects.toThrow("unreachable even at the Aave oracle price");
  expect(api.getQuote).not.toHaveBeenCalled();
});

it("skips a swap when the latest collateral factor already meets the target", async () => {
  const api = quoteApi("29.7");
  await expect(
    quotePosition(api, inputs("0.12", 0, { collateralFactorBps: 9600 }))
  ).rejects.toThrow("Refresh the position collateral configuration");
  expect(api.getQuote).not.toHaveBeenCalled();
});

it("quotes a smaller approved sell when the live price reaches the target", async () => {
  const api = quoteApi("27.9");
  const quote = await quotePosition(api, inputs("0.028", 5));
  if (quote.reason !== undefined) throw new Error(quote.reason);
  expect(api.getQuote).toHaveBeenCalledTimes(1);
  expect(quote.order.sellAmount).toBe("27986006996501748");
  expect(quote.order.buyAmount).toBe("27600000");
  expect(quote.estimatedCollateralDebit).toBe(parseEther("0.028").toBigInt());
  expect(quote.projectedHealthFactor).toBeGreaterThanOrEqual(
    parseEther("1.20").toBigInt()
  );
});

it("skips a swap when supplied collateral cannot cover a principal", async () => {
  const api = quoteApi("29.7");
  await expect(
    quotePosition(
      api,
      inputs("0.12", 5, { collateralBalance: "0.000000000000000001" })
    )
  ).rejects.toThrow("collateral approval or supply cannot cover the target");
  expect(api.getQuote).not.toHaveBeenCalled();
});

it("rejects a response with mismatched quote terms", async () => {
  await expect(
    quotePosition(quoteApi("29.7", { sellToken: pool }), inputs("0.12", 5))
  ).rejects.toThrow("inconsistent flash-loan quote");
});
