import quoteAbi from "../../../abi/structs/AavePositionProtectionHandler.Quote.json";
import type { AaveDeployment } from "./market";
import { buyBook } from "./fixtures/orderbook";
import { apiError } from "../orderbook/fixtures/error";
import * as protection from "./poller";
import * as portfolio from "./portfolio";
import { computeOrderUid, Order, OrderKind } from "@cowprotocol/contracts";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { PollResultCode } from "@cowprotocol/sdk-composable";
import { OrderCreation, OrderStatus } from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";
import { Level } from "level";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { warmUpChains } from "../../commands/run";
import { ChainContext, type DBService } from "../../services";
import type { ContextOptions } from "../../types";
import type { RpcRequest } from "../../services/blockReader";
import { mockRpc, reply, response } from "../../services/fixtures/rpc";
import { orderStageDuration } from "../../utils/metrics";
import {
  AaveV3PositionProtector__factory,
  AaveV4PositionProtector__factory,
  ComposableCoW__factory,
  Registry,
} from "../../types";
import { GPV2SETTLEMENT, initLogging, TimeoutError } from "../../utils";
import { processNewOrderEvent } from "../events";
import { checkForAndPlaceOrder } from "../polling";
import { FilterPolicy } from "../polling/filtering/policy";
import * as quote from "./quote";
import * as ordinary from "../polling/poll";
import { encodeQuoteInputs, sampleQuoteInputs } from "./fixtures/quoteInputs";
import { AaveVersion, AttemptState } from "./types";

initLogging({ logLevel: "ERROR" });
const { defaultAbiCoder, hexZeroPad, id, parseEther } = ethers.utils;
/** Returns the number as a 20-byte test address. */
const address = (n: number) => hexZeroPad(ethers.utils.hexlify(n), 20);
const [composableCow, protector, handler, pool, sellToken, buyToken, borrower] =
  [1, 2, 3, 4, 5, 6, 7].map(address);
const alternate = address(17);
const other = address(9);
const cow = ComposableCoW__factory.createInterface();
const chainId = 8453;
const now = 1_795_433_000;
const high = parseEther("5");
const code = "0x6000";
const domain = {
  name: "Gnosis Protocol",
  version: "v2",
  chainId,
  verifyingContract: GPV2SETTLEMENT,
};

let db: Level<string, string>;
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "watchtower-aave-poll-"));
  db = new Level(directory, { valueEncoding: "json" });
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

/** Registers one Protector in LevelDB and mocks the contracts and Orderbook. The URL selects the same read path as a live poll. */
async function fixture({
  /** V4 stores reserve IDs instead of token addresses. */
  v4 = false as boolean | "dual",
  /** Whether the poll stops after verifying the order. */
  dryRun = false,
  partiallyFillable = undefined as boolean | undefined,
  repayment = undefined as AaveDeployment["repayment"],
  flashLiquidity = parseEther("1000").toString(),
  /** WebSocket tests use the mock provider directly. HTTP tests also exercise batching. */
  url = "wss://rpc.invalid",
} = {}) {
  const dual = v4 === "dual";
  const clock = jest.spyOn(Date, "now").mockReturnValue(now * 1000);
  const provider = new ethers.providers.StaticJsonRpcProvider(
    undefined,
    chainId
  );
  setGlobalAdapter(new EthersV5Adapter({ provider }));
  const storage = { getDB: () => db } as unknown as DBService;
  const state = {
    healthFactor: parseEther("1"),
    market: pool,
    expiry: dual ? now + 900 : 0,
    otherMarket: pool,
    zeroLtv: false,
    collaterals: [sellToken],
    filled: 0n,
    allowance: parseEther("0.25"),
    borrow: 500_000_000n,
    price: 1000e8,
    delay: 0,
    trigger: high,
  };
  /** Encodes the Protector's current quote inputs. A health factor of 1.10 or lower triggers protection. */
  const input = (collateralToken: string, market: string) => {
    const allowance =
      collateralToken === sellToken ? state.allowance : parseEther("0.25");
    return sampleQuoteInputs({
      needsProtection: state.healthFactor.lte(parseEther("1.10")),
      config: { market },
      pair: { collateralToken, debtToken: buyToken },
      position: {
        debt: 150_000_000,
        healthFactor: state.healthFactor,
        collateralBalance: allowance.isZero()
          ? allowance
          : parseEther("0.178571428571428572"),
        allowance,
      },
      flashLender: pool,
      flashLoanFeeBps: 5,
    });
  };

  /** Encodes a single return value using the contract's ABI type. */
  const encode = (type: string, value: unknown) =>
    defaultAbiCoder.encode([type], [value]);
  /** Returns the encoded balance used for both Pool cash and aToken supply. */
  const cash = () => encode("uint256", parseEther("1000"));
  const adapter = v4
    ? AaveV4PositionProtector__factory
    : AaveV3PositionProtector__factory;
  const protectorAbi = adapter.createInterface();
  const selector = (signature: string) => id(signature).slice(0, 10);
  const replies = new Map(
    Object.entries({
      "getConfig()": (_: string, market: string) =>
        protectorAbi.encodeFunctionResult("getConfig", [
          sampleQuoteInputs({ config: { market, expiry: state.expiry } })
            .config,
          state.collaterals.map((token) =>
            v4 ? [token === sellToken ? 1 : 2, 0] : [token, buyToken]
          ),
        ]),
      "quoteInputs()": (_: string, market: string) =>
        encodeQuoteInputs(
          state.expiry && state.expiry <= Date.now() / 1000
            ? []
            : state.collaterals.map((token) => input(token, market))
        ),
      "getUserConfiguration(address)": () =>
        encode("uint256", state.zeroLtv ? 0b1010 : 2),
      "getReserveAddressById(uint16)": (data: string) =>
        encode("address", state.collaterals[Number("0x" + data.slice(10))]),
      "getUserAccountData(address)": () =>
        encode("uint256[6]", [0, 15_000_000_000, 0, 0, 0, state.healthFactor]),
      "borrower()": () => encode("address", borrower),
      // In a V3 reserve, bit 56 means active and bit 63 allows flash loans.
      "getConfiguration(address)": (data: string) =>
        encode(
          "uint256",
          (1n << 56n) |
            (1n << 63n) |
            (data.endsWith(alternate.slice(2)) && state.zeroLtv ? 0n : 8000n)
        ),
      "getReserveAToken(address)": () => encode("address", address(8)),
      "balanceOf(address)": cash,
      "totalSupply()": cash,
      "getVirtualUnderlyingBalance(address)": (data: string) =>
        encode(
          "uint128",
          data.endsWith(buyToken.slice(2)) ? flashLiquidity : parseEther("1000")
        ),
      "getReserveNormalizedVariableDebt(address)": () =>
        encode("uint256", 10n ** 27n),
      "isValidSignature(bytes32,bytes)": () => encode("bytes4", "0x1626ba7e"),
      "filledAmount(bytes)": () => encode("uint256", state.filled),
    }).map(([signature, reply]) => [selector(signature), reply] as const)
  );
  if (v4) mockV4Portfolio();
  if (dual) {
    const low = parseEther("1.1");
    const target = parseEther("2");
    const debt = 150_000_000;
    const pair = [sellToken, buyToken];
    const config = () => [pool, state.expiry, low, state.trigger, target, 300];
    replies.set(selector("getConfig()"), () =>
      defaultAbiCoder.encode(
        ["uint256[6]", "uint256[2][]"],
        [config(), [[1, 0]]]
      )
    );
    replies.set(selector("quoteInputs()"), () => {
      if (state.delay) clock.mockReturnValue(Date.now() + state.delay);
      const hf = state.healthFactor;
      const repay = hf.lte(low);
      const balance = repay ? parseEther("0.178571428571428572") : 0;
      const position = [debt, 8400, balance, hf, balance, 0];
      const prices = [state.price, 18, 1e8, 6, pool, 5];
      const row = [Number(repay), config(), pair, position, prices];
      return encode("uint256[21][]", [row.flat()]);
    });
    replies.set(selector("leveragePosition(address,address,uint32)"), () => {
      if (!state.borrow) throw Error("Borrow approval revoked");
      return encode("uint256[3]", [debt, state.healthFactor, state.borrow]);
    });
  }
  jest.spyOn(provider, "getCode").mockResolvedValue(code);
  /** Returns the mock reply for the four-byte method selector. Throws if the selector is unknown. */
  const rpc: typeof provider.call = async (tx) => {
    const reply = replies.get(String(tx.data).slice(0, 10));
    if (!reply) throw Error("Unexpected contract call " + tx.data);
    return reply(
      String(tx.data),
      tx.to === other ? state.otherMarket : state.market
    );
  };
  const read = jest.spyOn(provider, "call").mockImplementation(rpc);

  const { getQuote } = buyBook((buy) =>
    dual && state.healthFactor.gte(high)
      ? buy / 1_000_000_000n
      : buy * 1_000_000_000n + 1n
  );
  const quoteType = dual
    ? "tuple(address sellToken,address buyToken,uint256 sellAmount,uint256 buyAmount,bytes32 appData,uint32 validTo)"
    : ethers.utils.ParamType.from(quoteAbi);
  /** Builds a BUY order from the quote and returns it with a mock signature and the chosen fill mode. */
  const sign = jest.fn(
    async (owner: string, _params: unknown, data: string) => {
      const [trade] = defaultAbiCoder.decode([quoteType], data);
      return {
        signature: "0x1234",
        order: {
          ...trade,
          partiallyFillable:
            trade.partiallyFillable ?? trade.sellToken === sellToken,
          receiver: owner,
          feeAmount: 0,
          kind: id(OrderKind.BUY),
          sellTokenBalance: id("erc20"),
          buyTokenBalance: id("erc20"),
        },
      };
    }
  );
  /** Returns the ID of the submitted order, using the hash of its appData. */
  const sendOrder = jest.fn(async (payload: OrderCreation & { from: string }) =>
    computeOrderUid(
      domain,
      { ...payload, appData: payload.appDataHash } as Order,
      payload.from
    )
  );
  /** Returns an open Orderbook order unless the test supplies a different response. */
  const getOrder = jest.fn(async (uid: string) => ({
    uid,
    status: OrderStatus.OPEN,
  }));
  /** Chain settings for polling one V3 Protector from block 100. */
  const options = {
    deploymentBlock: 100,
    pageSize: 100,
    owners: [protector],
    filterPolicy: { defaultAction: "ACCEPT" },
    aaveDeployments: {
      [protector]: {
        version: v4 ? AaveVersion.V4 : AaveVersion.V3,
        codeHash: ethers.utils.keccak256(code),
        partiallyFillable,
        repayment,
      },
    },
    watchdogTimeout: 60,
    dryRun,
  };
  /** A test chain that uses Watchtower's provider selection and a fresh registry. */
  class Chain extends ChainContext {
    /** Uses the supplied endpoint and enables Aave only when the test passes a handler. */
    constructor(rpc: string, aaveProtectionHandler?: string) {
      const config = { ...options, rpc, aaveProtectionHandler };
      super(
        config as ContextOptions,
        provider,
        chainId,
        new Registry(new Map(), storage, String(chainId), null, null)
      );
    }
  }
  const context = new Chain(url, handler);
  Object.assign(context, {
    orderBookApi: { getOrder, sendOrder, getQuote },
    contract: {
      address: composableCow,
      interface: cow,
      getTradeableOrderWithSignature: sign,
    },
  });

  /** Sends a ConditionalOrderCreated event to Watchtower at block 100. Changing the transaction simulates an edit. */
  const register = (
    owner = protector,
    orderHandler = handler,
    tx = "registration"
  ) => {
    const params = [orderHandler, ethers.constants.HashZero, "0x"];
    const log = cow.encodeEventLog("ConditionalOrderCreated", [owner, params]);
    return processNewOrderEvent(context, {
      ...log,
      address: composableCow,
      transactionHash: id(tx),
      blockNumber: 100,
    } as ethers.providers.Log);
  };
  await register();
  /** Polls at block 100 plus the offset, advancing local and block time by 12 seconds per block. */
  const poll = (offset = 0) => {
    const timestamp = now + 12 * offset;
    clock.mockReturnValue(timestamp * 1000);
    return checkForAndPlaceOrder(context, {
      number: 100 + offset,
      timestamp,
    } as ethers.providers.Block);
  };
  /** Reopens the database, reloads the registry and switches to live polling. */
  const restart = async () => {
    await db.close();
    db = new Level(directory, { valueEncoding: "json" });
    const registry = await Registry.load(storage, String(chainId), 100);
    Object.assign(context, { dryRun: false, registry });
  };
  /** Returns the owner's first conditional order from the current registry. */
  const rule = (owner = protector) =>
    [...(context.registry.ownerOrders.get(owner) ?? [])][0];
  return {
    Chain,
    context,
    state,
    rule,
    read,
    rpc,
    sign,
    getOrder,
    getQuote,
    quotedTokens: () => getQuote.mock.calls.map(([q]) => q.sellToken),
    clock,
    sendOrder,
    register,
    poll,
    restart,
  };
}

const exact = {
  market: pool,
  collateralToken: sellToken,
  debtToken: buyToken,
  debtDecimals: 6,
  requestedPrincipal: "10000000",
};

const limited = { repayment: exact, flashLiquidity: exact.requestedPrincipal };

it("buys the exact principal plus premium only for the selected pair", async () => {
  const f = await fixture(limited);
  f.state.collaterals.unshift(alternate);
  await f.poll();
  expect(f.quotedTokens()).toEqual([sellToken]);
  expect(f.sendOrder.mock.calls[0][0]).toMatchObject({
    buyToken,
    buyAmount: "10005000",
    partiallyFillable: true,
  });
  expect(f.rule().aave?.attempt?.terms.principal).toBe(
    exact.requestedPrincipal
  );
});

it.each([
  ["fill-or-kill below target", { ...limited, partiallyFillable: false }],
  ["zero principal", { repayment: { ...exact, requestedPrincipal: "0" } }],
  [
    "principal above debt",
    { repayment: { ...exact, requestedPrincipal: "150000001" } },
  ],
  ["wrong debt decimals", { repayment: { ...exact, debtDecimals: 18 } }],
] as const)("rejects %s before pricing", async (_, options) => {
  const f = await fixture(options);
  await f.poll();
  expect(f.getQuote).not.toHaveBeenCalled();
});

it("keeps the original provider for WebSockets and chains without Aave", async () => {
  const send = mockRpc(chainId);
  const { Chain, context } = await fixture();
  /** Returns the provider Watchtower selects for the position read. */
  const reader = (chain: ChainContext) =>
    chain.readAtBlock(100, Date.now() + 5000, async (p) => p);
  expect(await reader(context)).toBe(context.provider);
  expect(await reader(new Chain("https://rpc.invalid"))).toBe(context.provider);
  expect(send).not.toHaveBeenCalled();
});

async function rpcReply(
  f: Awaited<ReturnType<typeof fixture>>,
  request: RpcRequest | RpcRequest[],
  selectors: string[] = [],
  blocks: unknown[] = []
) {
  const replies = [];
  for (const { id, method, params } of [request].flat()) {
    blocks.push(params[1]);
    expect(params[1]).toBe("0x64");
    const tx = params[0] as ethers.providers.TransactionRequest;
    if (method === "eth_call") selectors.push(String(tx.data).slice(0, 10));
    replies.push(reply(id, method === "eth_getCode" ? code : await f.rpc(tx)));
  }
  return response(Array.isArray(request) ? replies : replies[0]);
}

it("retries a 504 at the same block and submits the order once", async () => {
  const url = "https://rpc.invalid/CaseSensitive";
  const f = await fixture({ url });
  // Keep the raw bodies so the test compares every call and request ID on retry.
  const batches: string[] = [];
  const send = mockRpc(chainId).mockImplementation(async (_, options) => {
    const body = String(options?.body);
    const request = JSON.parse(body);
    if (Array.isArray(request)) {
      batches.push(body);
      if (batches.length === 1) return new Response(null, { status: 504 });
    }
    return rpcReply(f, request);
  });
  orderStageDuration.reset();
  await f.poll();
  expect(f.context.provider.call).toBe(f.read);
  expect(send.mock.calls[0][0]).toBe(url);
  expect(batches.length).toBeGreaterThan(1);
  expect(batches[1]).toBe(batches[0]);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  const { values } = await orderStageDuration.get();
  // Retrying one batch must still count as a single position read.
  // Save before submission and again after the Orderbook acknowledges it.
  const completed = values.filter(
    (v) =>
      v.metricName?.endsWith("_count") &&
      v.value === (v.labels.stage === "save" ? 2 : 1)
  );
  expect(completed.map((v) => v.labels.stage).sort()).toEqual([
    "position",
    "preview",
    "quote",
    "save",
    "signature",
    "submit",
  ]);
});

it.each(["zero LTV", "no allowance", "no liquidity"])(
  "skips the first unusable pair (%s) and stops at the next one",
  async (reason) => {
    const f = await fixture();
    f.state.collaterals.push(alternate, address(18));
    if (reason === "zero LTV") f.state.zeroLtv = true;
    if (reason === "no allowance") f.state.allowance = ethers.constants.Zero;
    if (reason === "no liquidity")
      f.getQuote.mockRejectedValueOnce(apiError(404, "NoLiquidity"));
    await f.poll();
    expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
    // Only the selected pair gets a second quote to reduce collateral.
    expect(f.quotedTokens()).toEqual(
      reason === "no liquidity"
        ? [sellToken, alternate, alternate]
        : [alternate, alternate]
    );
  }
);

it.each([10, 31])(
  "tries another pair only with time left after %is",
  async (elapsed) => {
    const f = await fixture();
    f.state.collaterals.push(alternate);
    f.getQuote.mockImplementationOnce(async () => {
      f.clock.mockReturnValue((now + elapsed) * 1000);
      throw new TimeoutError("quote", 10_000);
    });
    await f.poll();
    if (elapsed > 30) {
      expect(f.getQuote).toHaveBeenCalledTimes(1);
      expect(f.sendOrder).not.toHaveBeenCalled();
      await f.restart();
      await f.poll(3);
    }
    expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
  }
);

it("retries the selected pair first when its preview times out", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.getQuote.mockRejectedValueOnce(apiError(404, "NoLiquidity"));
  f.sign.mockRejectedValueOnce(new TimeoutError("preview", 1000));
  await f.poll();
  expect(f.sendOrder).not.toHaveBeenCalled();
  await f.restart();
  f.getQuote.mockClear();
  await f.poll(1);
  expect(f.quotedTokens()[0]).toBe(alternate);
  expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
});

it("retries an exact BUY with the full timeout after a restart", async () => {
  const f = await fixture({ repayment: exact });
  const requests = jest.spyOn(quote, "quoteAaveProtection");
  f.state.collaterals.push(alternate);
  f.getQuote.mockRejectedValueOnce(new TimeoutError("quote", 10_000));
  await f.poll();
  expect(f.quotedTokens()).toEqual([sellToken]);
  expect(f.sendOrder).not.toHaveBeenCalled();

  await f.restart();
  await f.poll(1);
  expect(f.quotedTokens()).toEqual([sellToken, sellToken]);
  expect(requests.mock.calls[1][4]).toBe(15_000);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("gives a timed-out pair the first quote after a restart", async () => {
  const f = await fixture();
  const requests = jest.spyOn(quote, "quoteAaveProtection");
  const third = address(18);
  f.state.collaterals.push(alternate, third);
  f.getQuote
    .mockRejectedValueOnce(apiError(404, "NoLiquidity"))
    .mockRejectedValueOnce(apiError(404, "NoLiquidity"))
    .mockRejectedValueOnce(new TimeoutError("quote", 5_000));
  await f.poll();
  expect(f.sendOrder).not.toHaveBeenCalled();
  expect(f.rule().pollResult?.result).toMatchObject({
    reason: expect.stringContaining("Checked 3 pairs. Pair 3 failed."),
  });
  await f.restart();
  await f.poll(1);
  expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(third);
  expect(requests.mock.calls[3][4]).toBe(15_000);
});

it.each([
  "UnsupportedToken",
  "InsufficientBalance",
  "InsufficientAllowance",
  "TooMuchGas",
  "InsufficientLiquidity",
])("tries another pair after the first submission returns %s", async (type) => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.sendOrder.mockRejectedValueOnce(apiError(400, type));
  await f.poll();
  await f.restart();
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  await f.poll(3);
  expect(f.sendOrder.mock.calls[1][0].sellToken).toBe(alternate);
});

it.each([
  "UnsupportedOrderType",
  "UnsupportedToken",
  "QuoteNotVerified",
  "InsufficientLiquidity",
  "TokenTemporarilySuspended",
  "TradingOutsideAllowedWindow",
  "SellAmountDoesNotCoverFee",
])("tries the next pair on %s", async (type) => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.getQuote.mockRejectedValueOnce(apiError(400, type));
  await f.poll();
  expect(f.quotedTokens()).toEqual([sellToken, alternate, alternate]);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
});

it.each([
  "InsufficientValidTo",
  "ExcessiveValidTo",
  "InvalidAppData",
  "AppDataHashMismatch",
  "UnsupportedBuyTokenDestination",
  "UnsupportedSellTokenSource",
  undefined,
])("stops on a shared or malformed error (%s)", async (type) => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.getQuote.mockRejectedValueOnce(apiError(400, type));
  await f.poll();
  expect(f.getQuote).toHaveBeenCalledTimes(1);
  expect(f.sendOrder).not.toHaveBeenCalled();
  await f.poll(1);
  expect(f.getQuote.mock.calls[1][0]).toMatchObject({
    sellToken,
    validTo: now + 312,
  });
});

it("advances past repeated unknown pricing rejections and restores priority after a complete scan", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  const unknown = apiError(400, "NewPricingError");
  const noLiquidity = apiError(404, "NoLiquidity");
  f.getQuote.mockRejectedValueOnce(unknown);
  await f.poll();
  expect(f.getQuote).toHaveBeenCalledTimes(1);
  expect(f.rule().aave?.nextPair).toBe(1);
  await f.restart();
  f.getQuote.mockRejectedValueOnce(noLiquidity).mockRejectedValueOnce(unknown);
  await f.poll(1);
  expect(f.rule().aave?.nextPair).toBe(1);
  f.getQuote
    .mockRejectedValueOnce(noLiquidity)
    .mockRejectedValueOnce(noLiquidity);
  await f.poll(2);
  expect(f.rule().aave?.nextPair).toBeUndefined();
  const scan = [alternate, sellToken];
  expect(f.quotedTokens()).toEqual([sellToken, ...scan, ...scan]);
  f.getQuote.mockClear();
  await f.poll(3);
  expect(f.quotedTokens()).toEqual([sellToken, sellToken]);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it.each(["NewPricingError", "QuoteNotFound"])(
  "resumes with a working pair after %s and restart",
  async (type) => {
    const f = await fixture();
    f.state.collaterals.push(alternate);
    f.getQuote.mockRejectedValueOnce(apiError(400, type));
    await f.poll();
    await f.restart();
    await f.poll(1);
    expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
  }
);

it("keeps unknown quote rejections out of the registry on a dry run", async () => {
  const f = await fixture({ dryRun: true });
  f.state.collaterals.push(alternate);
  f.getQuote.mockRejectedValueOnce(apiError(400, "NewPricingError"));
  await f.poll();
  expect(f.rule().aave?.nextPair).toBeUndefined();
  expect(f.sendOrder).not.toHaveBeenCalled();
});

it("resumes at the interrupted pair after an Orderbook outage and restart", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.getQuote
    .mockRejectedValueOnce(apiError(404, "NoLiquidity"))
    .mockRejectedValueOnce(apiError(503));
  await f.poll();
  expect(f.getQuote).toHaveBeenCalledTimes(2);
  expect(f.sendOrder).not.toHaveBeenCalled();
  await f.restart();
  await f.poll(1);
  expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
});

it("stops the whole poll on a rate limit", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.getQuote.mockRejectedValueOnce(apiError(429, undefined, "45"));
  await f.poll();
  expect(f.rule().pollResult?.result).toMatchObject({
    result: PollResultCode.TRY_AT_EPOCH,
    epoch: now + 45,
  });
  expect(f.getQuote).toHaveBeenCalledTimes(1);
  expect(f.sendOrder).not.toHaveBeenCalled();
});

it.each([false, true])("resends the same UID (partial %s)", async (partial) => {
  const f = await fixture({ partiallyFillable: partial });
  f.sendOrder.mockRejectedValueOnce(Error("connection closed"));
  await f.poll();
  const original = f.rule().aave?.attempt;
  if (!original) throw Error("Expected a pending attempt");
  expect(original.state).toBe(AttemptState.Pending);
  expect(original?.payload?.partiallyFillable).toBe(partial);
  expect(f.sendOrder.mock.calls[0][0].fullBalanceCheck).toBe(
    partial ? true : undefined
  );
  expect(original?.terms.partial !== undefined).toBe(partial);
  expect(ethers.utils.hexDataLength(f.sign.mock.calls[0][2])).toBe(7 * 32);
  expect(original?.payload?.appData).toContain("aave-protection-poc");

  await f.restart();
  f.getOrder.mockRejectedValue(apiError(404));

  f.state.collaterals.unshift(alternate);
  // After a 404, revoked approval prevents a resend. Watchtower still tracks the original ID.
  const allowance = f.state.allowance;
  f.state.allowance = ethers.constants.Zero;
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.rule().aave?.attempt?.uid).toBe(original?.uid);

  // Once approval is restored, an edit during the signature check can still block the resend.
  f.state.allowance = allowance;
  f.read.mockImplementation(async (...args) => {
    const result = await f.rpc(...args);
    if (
      String(args[0].data).startsWith(
        id("isValidSignature(bytes32,bytes)").slice(0, 10)
      )
    ) {
      await f.register(protector, handler, "edited while validating");
    }
    return result;
  });
  await f.poll(2);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.rule().tx).toBe(id("edited while validating"));

  f.read.mockImplementation(f.rpc);
  const competitor = address(9);
  f.context.registry.ownerOrders.set(
    competitor,
    new Set([
      {
        ...f.rule(),
        aave: {
          currentMarket: pool,
          attempt: {
            ...original,
            state: AttemptState.Accepted,
            payload: undefined,
          },
        },
      },
    ])
  );
  await f.poll(3);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  f.context.registry.ownerOrders.delete(competitor);
  await f.poll(4);
  expect(f.getOrder).toHaveBeenCalledWith(original?.uid, expect.anything());
  expect(f.sendOrder.mock.calls.map(([payload]) => payload)).toEqual([
    original?.payload,
    original?.payload,
  ]);
  expect(f.rule().aave?.attempt).toMatchObject({
    uid: original?.uid,
    state: AttemptState.Accepted,
  });
  expect(f.sign).toHaveBeenCalledTimes(1);
});

function mockV4Portfolio() {
  const liquidity = 900_000_000n;
  const adjustedCollateral = 750n * 10n ** 8n;
  jest
    .spyOn(portfolio, "readV4Portfolio")
    .mockResolvedValue(async (pair, allowance) => ({
      leverage: allowance
        ? { allowance, liquidity, adjustedCollateral, supplyBuffer: 2n }
        : undefined,
      collateralLiquidity: 10n ** 18n,
      debtRoundingBuffer: 1n,
      portfolio: {
        collateralReserveId: pair.collateralReserveId.toString(),
        debtReserveId: pair.debtReserveId.toString(),
        otherAdjustedCollateral: 0n,
        otherDebt: 0n,
      },
    }));
}

it("finds the original V4 reserves after a restart and reordering", async () => {
  const f = await fixture({ v4: true });
  f.sendOrder.mockRejectedValueOnce(Error("connection closed"));
  await f.poll();
  const uid = f.rule().aave?.attempt?.uid;
  await f.restart();
  f.getOrder.mockRejectedValue(apiError(404));
  f.state.collaterals = [alternate];
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  f.state.collaterals.push(sellToken);
  await f.poll(2);
  expect(f.sendOrder.mock.calls[1][0]).toEqual(f.sendOrder.mock.calls[0][0]);
  expect(f.rule().aave?.attempt?.uid).toBe(uid);
});

it("replaces a pending order at expiry after a lost response", async () => {
  const f = await fixture();
  f.sendOrder.mockRejectedValueOnce(Error("connection closed"));
  await f.poll();
  f.getOrder.mockRejectedValue(apiError(404));
  await f.poll(24);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  await f.poll(25);
  expect(f.sendOrder).toHaveBeenCalledTimes(2);
  expect(f.rule().aave?.attempt?.validTo).toBe(now + 600);
});

it("resumes at the next pair after an unfilled expiry and restart", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  jest.spyOn(f.context.provider, "getLogs").mockResolvedValue([]);
  await f.poll();
  f.read.mockClear();
  await f.poll(25);
  expect(f.read).toHaveBeenCalledTimes(3);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  await f.poll(26);
  await f.restart();
  await f.poll(27);
  expect(f.sendOrder.mock.calls.map(([order]) => order.sellToken)).toEqual([
    sellToken,
    alternate,
  ]);
});

it("keeps the first pair after a partial fill expires", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  await f.poll();
  f.state.filled = 6000n;
  await f.poll(26);
  expect(f.rule().aave?.attempt).toBeUndefined();
  expect(f.rule().aave?.nextPair).toBeUndefined();
});

it("lets a removed pair expire before submitting its replacement", async () => {
  const f = await fixture();
  await f.poll();
  f.state.collaterals = [alternate];
  jest.spyOn(f.context.provider, "getLogs").mockResolvedValue([]);
  await f.poll(25);
  expect(f.rule().aave?.attempt).toBeUndefined();
  await f.poll(26);
  expect(f.sendOrder.mock.calls[1][0].sellToken).toBe(alternate);
});

it("keeps the same partial BUY through a restart and a return to the trigger", async () => {
  const f = await fixture();
  await f.poll();
  const parent = f.rule().aave?.attempt;
  expect(parent?.terms.partial).toBe(true);

  f.state.healthFactor = parseEther("1.15");
  f.state.collaterals = [alternate];
  f.state.filled = 6000n;
  await f.poll(1);
  await f.restart();
  expect(f.rule().aave?.attempt).toMatchObject({
    uid: parent?.uid,
    state: AttemptState.Accepted,
  });

  f.state.collaterals.push(sellToken);
  await f.register(protector, handler, "updated config");
  f.state.healthFactor = parseEther("1.10");
  await f.poll(2);
  expect(f.rule().aave?.attempt?.uid).toBe(parent?.uid);

  f.state.filled = BigInt(f.sendOrder.mock.calls[0][0].buyAmount);
  await f.poll(3);
  expect(f.rule().aave?.attempt).toBeUndefined();
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  f.state.filled = 0n;
  await f.poll(4);
  expect(f.sendOrder).toHaveBeenCalledTimes(2);
  expect(f.sendOrder.mock.calls[1][0].sellToken).toBe(alternate);
  expect(f.rule().aave?.attempt?.uid).not.toBe(parent?.uid);
});

it("checks a full BUY for settlement before resending after a lost reply", async () => {
  const f = await fixture({ v4: "dual" });
  f.state.healthFactor = high;
  f.sendOrder.mockRejectedValueOnce(Error("lost reply"));
  await f.poll();
  f.state.filled = BigInt(f.sendOrder.mock.calls[0][0].buyAmount);
  f.getOrder.mockRejectedValue(apiError(404));
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.rule().aave?.attempt).toBeUndefined();
});

it("recovers a BUY filled in one trade without submitting a second order", async () => {
  const f = await fixture();
  await f.poll();
  const [payload] = f.sendOrder.mock.calls[0];
  expect(payload.partiallyFillable).toBe(true);

  await f.restart();
  Object.assign(f.state, {
    healthFactor: parseEther("1.20"),
    filled: BigInt(payload.buyAmount),
  });
  await f.poll(1);
  expect(f.rule().aave?.attempt).toBeUndefined();
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("retries a mismatched preview on the next block without submitting it", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  const sign = f.sign.getMockImplementation();
  if (!sign) throw new Error("Missing preview fixture");
  f.sign.mockImplementationOnce(async (...args) => {
    const preview = await sign(...args);
    preview.order.receiver = borrower;
    return preview;
  });
  await f.poll();
  expect(f.rule().pollResult?.result.result).toBe(
    PollResultCode.TRY_NEXT_BLOCK
  );
  expect(f.sendOrder).not.toHaveBeenCalled();
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("previews once in dry run without delaying the first live poll after restart", async () => {
  const f = await fixture({ dryRun: true });
  await f.poll();
  await f.poll(1);
  expect(f.sign).toHaveBeenCalledTimes(1);
  expect(f.sendOrder).not.toHaveBeenCalled();
  expect(f.rule().aave?.attempt).toBeUndefined();

  await f.restart();
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("allows only one live order for a borrower and market across two protectors and overlapping polls", async () => {
  const f = await fixture();
  Object.assign(f.context, {
    addresses: [protector, other],
    aaveDeployments: {
      ...f.context.aaveDeployments,
      [other]: f.context.aaveDeployments?.[protector],
    },
  });
  await f.register(other);
  await Promise.all([f.poll(), f.poll()]);

  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(
    [f.rule(), f.rule(other)].filter((entry) => entry.aave?.attempt)
  ).toHaveLength(1);
  expect(
    [f.rule(), f.rule(other)].map((entry) => entry.pollResult?.result)
  ).toContainEqual(
    expect.objectContaining({ reason: expect.stringMatching(/borrower/i) })
  );

  // A partial fill can still execute on the live Protector's new market.
  const active = f.rule().aave?.attempt ? protector : other;
  await f.register(active, handler, "edited");
  f.state.filled = 6000n;
  f.state.market = f.state.otherMarket = address(15);
  await f.poll(1);
  expect(f.rule(active).aave?.attempt?.terms.position.market).toBe(pool);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  await f.restart();
  await f.poll(2);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);

  // The other Protector can still repay on an unrelated market.
  if (active === protector) f.state.otherMarket = address(16);
  else f.state.market = address(16);
  await f.poll(3);
  expect(f.sendOrder).toHaveBeenCalledTimes(2);
});

it("clears an unfilled order after the config and order expire", async () => {
  const f = await fixture();
  await f.poll();
  f.state.expiry = now + 300;
  jest.spyOn(f.context.provider, "getLogs").mockResolvedValue([]);
  await f.poll(26);
  expect(f.rule().aave?.attempt).toBeUndefined();
  await f.poll(27);
  expect(f.rule()).toBeUndefined();
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("stops at expiry even when the config still lists pairs", async () => {
  const f = await fixture();
  f.state.expiry = now;
  await f.poll();
  expect(f.getQuote).not.toHaveBeenCalled();
  expect(f.rule()).toBeUndefined();
});

it.each(["ACCEPT", "DROP"] as const)(
  "keeps an excluded Protector's live reservation under %s",
  async (defaultAction) => {
    const f = await fixture();
    await f.poll();
    const uid = f.rule().aave?.attempt?.uid;
    await f.restart();
    const other = address(9);
    Object.assign(f.context, {
      addresses: undefined,
      filterPolicy: new FilterPolicy({
        defaultAction,
        owners: { [other]: "ACCEPT" },
      }),
      aaveDeployments: {
        ...f.context.aaveDeployments,
        [other]: f.context.aaveDeployments?.[protector],
      },
    });
    await f.register(other);
    await f.poll(1);
    expect(f.rule().aave?.attempt?.uid).toBe(uid);
    expect(f.sendOrder).toHaveBeenCalledTimes(1);
    await f.poll(25);
    expect(f.sendOrder).toHaveBeenCalledTimes(2);
  }
);

it("discards an inactive result when a new registration arrives during its position read", async () => {
  const f = await fixture();
  f.state.collaterals = [];
  f.read.mockImplementationOnce(async (...args) => {
    const inactive = await f.rpc(...args);
    await f.register(protector, handler, "replacement");
    f.state.collaterals = [sellToken];
    return inactive;
  });

  await f.poll();
  await f.restart();
  expect(f.rule().tx).toBe(id("replacement"));
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("routes an ordinary order through its own poller while exposing an Aave failure in the shared poll result", async () => {
  const f = await fixture();
  const otherHandler = address(10);
  await f.register(protector, otherHandler);
  const generic = jest
    .spyOn(ordinary, "pollConditionalOrder")
    .mockResolvedValue({
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason: "ordinary order",
    });
  f.state.healthFactor = parseEther("1.15");
  await f.poll();
  expect(generic).toHaveBeenCalledTimes(1);
  expect(generic.mock.calls[0][2].handler.toLowerCase()).toBe(otherHandler);
  expect(f.rule().pollResult?.result).toMatchObject({
    result: PollResultCode.TRY_NEXT_BLOCK,
    reason: expect.stringMatching(/trigger/i),
  });
  expect(f.sendOrder).not.toHaveBeenCalled();
});

it("keeps an ordinary order eligible after an Aave-enabled dry run", async () => {
  const f = await fixture({ dryRun: true });
  await f.poll();
  const signed = await f.sign.mock.results[0].value;
  await f.register(protector, address(10));
  const preview = jest
    .spyOn(ordinary, "pollConditionalOrder")
    .mockResolvedValueOnce({
      result: PollResultCode.TRY_AT_EPOCH,
      epoch: now + 60,
      reason: "wait",
    })
    .mockResolvedValue({ result: PollResultCode.SUCCESS, ...signed });
  await f.poll(1);
  await f.poll(2);
  expect(preview).toHaveBeenCalledTimes(1);
  await f.poll(5);
  expect(preview).toHaveBeenCalledTimes(2);
  await f.restart();
  f.state.healthFactor = parseEther("1.20");
  const post = gate();
  f.sendOrder.mockReturnValueOnce(post.wait.then(() => id("ordinary")));
  const block = { number: 106, timestamp: now + 72 } as ethers.providers.Block;
  await checkForAndPlaceOrder(f.context, block, Date.now() + 1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  post.release();
  await f.poll(7);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("saves the registry and polls the next order when a handler rejects", async () => {
  const f = await fixture();
  await f.register(protector, address(10));
  const write = jest.spyOn(f.context.registry, "write");
  jest
    .spyOn(protection, "pollAaveProtection")
    .mockRejectedValueOnce(new Error("offline"));
  const ordinaryPoll = jest
    .spyOn(ordinary, "pollConditionalOrder")
    .mockResolvedValue({
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason: "ordinary order",
    });
  await expect(f.poll()).rejects.toThrow(
    "unexpected error processing conditional orders"
  );
  expect(ordinaryPoll).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

it.each([false, true])(
  "keeps the TWAP owner in order with concurrency two (mixed owner %s)",
  async (mixed) => {
    const f = await fixture();
    const [b, c, twap, d] = [10, 11, 12, 13].map(address);
    Object.assign(f.context, {
      orderHandler: { ...f.context.orderHandler, concurrency: 2 },
      addresses: [protector, b, c, twap, d],
    });
    const first = f.rule();
    f.context.registry.ownerOrders.set(
      protector,
      new Set([first, { ...first, tx: id("second") }])
    );
    for (const owner of [b, c, twap, d])
      await f.register(owner, owner === twap ? address(20) : handler);
    if (mixed) await f.register(twap);

    const visits: string[] = [];
    const firstGroup = gate();
    const ownerC = gate();
    const ordinaryOrder = gate();
    const next = {
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason: "test",
    } as const;
    jest
      .spyOn(protection, "pollAaveProtection")
      .mockImplementation(async ({ owner, rule }) => {
        visits.push(rule.tx === id("second") ? "second" : owner.toLowerCase());
        if (owner.toLowerCase() === c) await ownerC.wait;
        else await firstGroup.wait;
        return next;
      });
    jest
      .spyOn(ordinary, "pollConditionalOrder")
      .mockImplementation(async () => {
        visits.push("ordinary");
        await ordinaryOrder.wait;
        return next;
      });

    const run = f.poll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(visits).toEqual([protector, b]);
    firstGroup.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(visits).toEqual([protector, b, "second", c]);
    ownerC.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(visits).toEqual([protector, b, "second", c, "ordinary"]);
    ordinaryOrder.release();
    await run;
    const middle = mixed ? ["ordinary", twap] : ["ordinary"];
    expect(visits).toEqual([protector, b, "second", c, ...middle, d]);
  }
);

it("replays ordinary orders but applies a dropped edit before polling Aave", async () => {
  const f = await fixture();
  await f.register(protector, address(10));
  Object.assign(f.context, {
    filterPolicy: new FilterPolicy({
      defaultAction: "ACCEPT",
      transactions: { [id("edit")]: "DROP" },
    }),
  });
  const ordinaryPoll = jest
    .spyOn(ordinary, "pollConditionalOrder")
    .mockResolvedValue({
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason: "ordinary order",
    });
  const { provider, registry } = f.context;
  const latest = { number: 100, timestamp: now, hash: id("block") };
  registry.lastProcessedBlock = { ...latest, number: 98 };
  jest.spyOn(provider, "getBlock").mockImplementation(
    async (tag) =>
      ({
        ...latest,
        number: tag === "latest" ? 100 : Number(tag),
      } as ethers.providers.Block)
  );
  const log = cow.encodeEventLog("ConditionalOrderCreated", [
    protector,
    [handler, ethers.constants.HashZero, "0x"],
  ]);
  jest.spyOn(provider, "getLogs").mockResolvedValue([
    {
      ...log,
      address: composableCow,
      transactionHash: id("registration"),
      blockNumber: 99,
    } as ethers.providers.Log,
    {
      ...log,
      address: composableCow,
      transactionHash: id("edit"),
      blockNumber: 100,
    } as ethers.providers.Log,
  ]);
  jest
    .spyOn(provider, "getTransactionReceipt")
    .mockResolvedValue({ status: 1 } as ethers.providers.TransactionReceipt);
  await f.context.warmUp(true);
  expect(ordinaryPoll).toHaveBeenCalledTimes(2);
  expect(f.sendOrder).not.toHaveBeenCalled();
  expect(registry.numOrders).toBe(1);
});

it("polls once when Aave is enabled and the registry is already up to date", async () => {
  const f = await fixture();
  const latest = { number: 101, timestamp: now, hash: id("block") };
  await f.register(protector, handler, "edit");
  f.context.registry.lastProcessedBlock = latest;
  const head = jest
    .spyOn(f.context.provider, "getBlock")
    .mockResolvedValue(latest as ethers.providers.Block);
  await ChainContext.prototype.warmUp.call(f.context, true);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);

  const uid = f.rule().aave?.attempt?.uid;
  await f.restart();
  const { provider } = f.context;
  f.context.contract = ComposableCoW__factory.connect(composableCow, provider);
  head.mockResolvedValue({
    ...latest,
    hash: id("replacement"),
  } as ethers.providers.Block);
  const event = cow.encodeEventLog("ConditionalOrderCreated", [
    protector,
    [handler, ethers.constants.HashZero, "0x"],
  ]);
  jest
    .spyOn(provider, "getLogs")
    .mockResolvedValueOnce([
      {
        ...event,
        address: composableCow,
        blockNumber: 100,
        transactionHash: id("registration"),
      } as ethers.providers.Log,
    ])
    .mockResolvedValue([]);
  await f.context.warmUp(true);
  expect(f.rule().tx).toBe(id("registration"));
  expect(f.rule().aave?.attempt?.uid).toBe(uid);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it.each([60, 24])(
  "limits each saved read to the remaining poll budget (watchdog %is)",
  async (watchdogTimeout) => {
    const f = await fixture();
    await f.poll();
    expect(f.rule().aave?.attempt).toBeDefined();
    Object.assign(f.context, { watchdogTimeout });
    jest.spyOn(f.context.provider, "getLogs").mockResolvedValue([]);
    jest.useFakeTimers({
      doNotFake: ["Date", "setImmediate", "nextTick", "performance"],
    });
    const start = (now + 26 * 12) * 1000;
    const advance = async (elapsed: number) => {
      f.clock.mockReturnValue(start + elapsed);
      jest.advanceTimersByTime(8000);
      await new Promise((resolve) => setImmediate(resolve));
    };
    const selectors = [
      id("getConfig()").slice(0, 10),
      id("quoteInputs()").slice(0, 10),
    ];
    const calls: string[] = [];
    f.read.mockImplementation(async (tx, block) => {
      const selector = String(tx.data).slice(0, 10);
      if (selectors.includes(selector)) {
        calls.push(selector);
        await new Promise((resolve) => setTimeout(resolve, 8000));
      }
      return f.rpc(tx, block);
    });
    const poll = f.poll(26);
    await new Promise((resolve) => setImmediate(resolve));
    await advance(8000);
    await advance(16000);
    await poll;
    expect(calls).toEqual(selectors);
    expect(f.rule().aave?.attempt).toBeUndefined();
    expect(f.sendOrder).toHaveBeenCalledTimes(1);
  }
);

it("does not start a config call after a WebSocket code read times out", async () => {
  const f = await fixture();
  jest.useFakeTimers({
    doNotFake: ["Date", "setImmediate", "nextTick", "performance"],
  });
  const pending = gate();
  jest.spyOn(f.context.provider, "getCode").mockImplementationOnce(async () => {
    await pending.wait;
    return code;
  });
  const poll = f.poll();
  await new Promise((resolve) => setImmediate(resolve));
  f.clock.mockReturnValue((now + 16) * 1000);
  jest.advanceTimersByTime(16_000);
  await poll;
  expect(f.context.provider.getCode).toHaveBeenCalledTimes(1);
  pending.release();
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.read).not.toHaveBeenCalled();
  expect(f.sendOrder).not.toHaveBeenCalled();
});

it("keeps the same block and cached inputs when a later pair needs a fresh read budget", async () => {
  const f = await fixture({ url: "https://rpc.invalid" });
  f.state.collaterals.push(alternate);
  const selectors: string[] = [];
  const blocks: unknown[] = [];
  mockRpc(chainId).mockImplementation(async (_, options) =>
    rpcReply(f, JSON.parse(String(options?.body)), selectors, blocks)
  );
  f.getQuote.mockImplementationOnce(async () => {
    f.clock.mockReturnValue((now + 16) * 1000);
    throw apiError(404, "NoLiquidity");
  });
  await f.poll();
  expect(new Set(blocks)).toEqual(new Set(["0x64"]));
  for (const method of [
    "getConfig()",
    "quoteInputs()",
    "getUserAccountData(address)",
  ]) {
    expect(selectors.filter((x) => x === id(method).slice(0, 10))).toHaveLength(
      1
    );
  }
  expect(f.quotedTokens()).toEqual([sellToken, alternate, alternate]);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
});

it.each(["config error", "fallback"])(
  "records one position sample for the poll on %s",
  async (scenario) => {
    const f = await fixture();
    if (scenario === "config error") {
      f.read.mockRejectedValueOnce(new Error("offline"));
    } else {
      f.state.collaterals.push(alternate);
      f.getQuote.mockRejectedValueOnce(apiError(404, "NoLiquidity"));
    }

    orderStageDuration.reset();
    await f.poll();
    const { values } = await orderStageDuration.get();
    const count = values.find(
      (v) => v.metricName?.endsWith("_count") && v.labels.stage === "position"
    );
    expect(count?.value).toBe(1);
    expect(f.getQuote).toHaveBeenCalledTimes(
      scenario === "config error" ? 0 : 3
    );
    expect(f.sendOrder).toHaveBeenCalledTimes(
      scenario === "config error" ? 0 : 1
    );
  }
);

it("checks every due owner in one-shot mode even if the first uses its whole budget", async () => {
  const f = await fixture();
  const other = address(8);
  Object.assign(f.context, { addresses: [protector, other] });
  await f.register(other);
  const tip = { number: 100, timestamp: now, hash: id("tip") };
  f.context.registry.lastProcessedBlock = tip;
  jest
    .spyOn(f.context.provider, "getBlock")
    .mockResolvedValue(tip as ethers.providers.Block);
  const poll = jest
    .spyOn(protection, "pollAaveProtection")
    .mockImplementation(async ({ deadline }) => {
      f.clock.mockReturnValue(deadline);
      return { result: PollResultCode.TRY_NEXT_BLOCK, reason: "timeout" };
    });
  await f.context.warmUp(true);
  expect(poll.mock.calls.map(([input]) => input.owner)).toEqual([
    protector,
    other,
  ]);
  expect(poll.mock.calls[1][0].deadline).toBeGreaterThan(
    poll.mock.calls[0][0].deadline
  );
});

it("resumes the next owner and the first owner's deferred rule", async () => {
  const f = await fixture();
  const other = address(8);
  Object.assign(f.context, { addresses: [protector, other] });
  await f.register(protector, address(10));
  await f.register(other, address(10));
  const twap = jest.spyOn(ordinary, "pollConditionalOrder").mockResolvedValue({
    result: PollResultCode.TRY_NEXT_BLOCK,
    reason: "ordinary order",
  });
  jest
    .spyOn(protection, "pollAaveProtection")
    .mockImplementation(async ({ deadline }) => {
      f.clock.mockReturnValue(deadline);
      return { result: PollResultCode.TRY_NEXT_BLOCK, reason: "timeout" };
    });
  const block = { number: 100, timestamp: now } as ethers.providers.Block;
  await checkForAndPlaceOrder(f.context, block, Date.now() + 24_000);
  expect(f.context.orderHandler?.resumeOwner).toBe(other);
  expect(twap).not.toHaveBeenCalled();
  await checkForAndPlaceOrder(f.context, block, Date.now() + 24_000);
  expect(twap.mock.calls.map(([, input]) => input.owner)).toEqual([
    other,
    protector,
  ]);
});

it("resumes the earliest interrupted owner when parallel polls finish out of order", async () => {
  const f = await fixture();
  const owners = [protector, address(8), address(9), address(10)].map(
    ethers.utils.getAddress
  );
  Object.assign(f.context, {
    addresses: owners,
    orderHandler: { ...f.context.orderHandler, concurrency: 2 },
  });
  for (const owner of owners.slice(1)) await f.register(owner);
  const deadline = Date.now() + 10_000;
  jest
    .spyOn(protection, "pollAaveProtection")
    .mockImplementation(async ({ owner }) => {
      if (owner === owners[2])
        await new Promise((resolve) => setImmediate(resolve));
      if (owner === owners[3]) f.clock.mockReturnValue(deadline);
      return { result: PollResultCode.TRY_NEXT_BLOCK, reason: "retry" };
    });
  await checkForAndPlaceOrder(
    f.context,
    { number: 100, timestamp: now } as ethers.providers.Block,
    deadline
  );
  expect(f.context.orderHandler?.resumeOwner).toBe(owners[2]);
});

it("resumes the interrupted owner once, then gives the deferred owner a turn", async () => {
  const f = await fixture();
  const { provider, registry } = f.context;
  const b = address(8);
  const c = address(9);
  Object.assign(f.context, { addresses: [protector, b, c] });
  await f.register(b);
  await f.register(c);
  const tip = { number: 100, timestamp: now, hash: id("tip") };
  registry.lastProcessedBlock = tip;
  const on = jest.spyOn(provider, "on").mockReturnThis();
  const getBlock = jest
    .spyOn(provider, "getBlock")
    .mockResolvedValue(tip as ethers.providers.Block);
  const write = jest.spyOn(registry, "write").mockResolvedValue();
  const start = now * 1000;
  // The previous block is 20s old. Fetching logs takes another 5s.
  f.clock.mockReturnValue(start + 20_000);
  jest.spyOn(provider, "getLogs").mockImplementation(async () => {
    f.clock.mockReturnValue(Date.now() + 5_000);
    return [];
  });
  const poll = jest.spyOn(protection, "pollAaveProtection");
  const read = jest
    .fn<Promise<never>, [number]>()
    .mockImplementationOnce(async () => {
      f.clock.mockReturnValue(Date.now() + 1_000);
      throw new Error("RPC offline");
    })
    .mockImplementation(async (deadline) => {
      f.clock.mockReturnValue(deadline);
      throw new Error("RPC timeout");
    });

  jest.spyOn(f.context.readAtBlock, "forBlock").mockReturnValue(read);
  jest.useFakeTimers({ doNotFake: ["Date", "performance", "setImmediate"] });
  try {
    void f.context.warmUp();
    await new Promise((resolve) => setImmediate(resolve));
    const [, notify] = on.mock.calls[0];
    const visit = async (number: number, timestamp: number) => {
      getBlock.mockResolvedValue({
        number,
        timestamp,
        parentHash: number === 101 ? tip.hash : id(String(number - 1)),
        hash: id(String(number)),
      } as ethers.providers.Block);
      notify(number);
      await new Promise((resolve) => setImmediate(resolve));
    };
    await visit(101, now + 20);
    expect(
      poll.mock.calls.map(([input]) => [input.owner, input.deadline])
    ).toEqual([
      [protector, start + 40_000],
      [b, start + 40_000],
    ]);
    expect(read.mock.calls[1][0]).toBe(start + 40_000);
    expect(f.rule(c).pollResult).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
    expect(registry.lastProcessedBlock.number).toBe(101);
    await visit(102, now + 40);
    expect(poll.mock.calls[2][0].owner).toBe(b);
    expect(poll.mock.calls[2][0].deadline).toBe(start + 60_000);
    // B used its entire turn, so C must get the next one.
    await visit(103, now + 60);
    expect(poll.mock.calls[3][0].owner).toBe(c);

    f.clock.mockReturnValue(start + 119_500);
    jest.spyOn(provider, "getLogs").mockResolvedValueOnce([]);
    await visit(104, now + 119);
    expect(poll).toHaveBeenCalledTimes(4);
  } finally {
    jest.useRealTimers();
  }
});

it.each([false, true])(
  "only retries one-shot warm-up if saving the poll fails (write failure %s)",
  async (writeFails) => {
    const f = await fixture();
    await f.register(protector, address(10));
    const { provider, registry } = f.context;
    const tip = { number: 100, timestamp: now, hash: id("tip") };
    registry.lastProcessedBlock = tip;
    jest
      .spyOn(provider, "getBlock")
      .mockResolvedValue(tip as ethers.providers.Block);
    f.state.healthFactor = parseEther("1.15");
    const poll = jest
      .spyOn(ordinary, "pollConditionalOrder")
      .mockRejectedValue(new Error("RPC offline"));
    const write = jest.spyOn(registry, "write");
    if (writeFails) write.mockRejectedValue(new Error("storage offline"));
    const warmUp = jest.spyOn(f.context, "warmUp");
    const code = await warmUpChains([f.context], {
      oneShot: true,
      backoff: { attempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
    });
    expect(code).toBe(writeFails ? 1 : 0);
    expect(warmUp).toHaveBeenCalledTimes(writeFails ? 2 : 1);
    expect(poll).toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(writeFails ? 2 : 1);
  }
);

it.each([
  [{ expiry: now + 60 }, 1],
  [{ trigger: ethers.constants.Zero }, 2],
  [{ price: 0 }, 2],
  [{ delay: 16_000 }, 2],
  [{ healthFactor: high.sub(1) }, 2],
  [{ borrow: 0n }, 3],
] as const)("skips leverage for %o after %i reads", async (settings, reads) => {
  const f = await fixture({ v4: "dual" });
  Object.assign(f.state, { healthFactor: high }, settings);
  await f.poll();
  expect(f.read).toHaveBeenCalledTimes(reads);
  expect(f.getQuote).not.toHaveBeenCalled();
});

it("skips incompatible repayment settings before pricing", async () => {
  const f = await fixture({
    v4: "dual",
    partiallyFillable: false,
    repayment: { ...exact, collateralReserveId: "1", debtReserveId: "0" },
  });
  await f.poll();
  f.state.healthFactor = high;
  await f.poll(1);
  expect(portfolio.readV4Portfolio).not.toHaveBeenCalled();
  expect(f.getQuote).not.toHaveBeenCalled();
});

it("keeps partial repayments with leverage disabled", async () => {
  const f = await fixture({ v4: "dual" });
  f.state.trigger = ethers.constants.Zero;
  f.state.expiry = now + 61;
  await f.poll();
  expect(f.sendOrder.mock.calls[0][0]).toMatchObject({
    sellToken,
    buyToken,
    validTo: now + 61,
    partiallyFillable: true,
  });
  expect(ethers.utils.hexDataLength(f.sign.mock.calls[0][2])).toBe(6 * 32);
});

it("rechecks HF, approval and price on retry and allows a new BUY after a fill", async () => {
  const f = await fixture({ v4: "dual" });
  f.state.healthFactor = high;
  f.sendOrder.mockRejectedValueOnce(Error("connection closed"));
  await f.poll();
  const [order] = f.sendOrder.mock.calls[0];
  expect(order).toMatchObject({
    sellToken: buyToken,
    buyToken: sellToken,
    partiallyFillable: false,
  });
  expect(ethers.utils.hexDataLength(f.sign.mock.calls[0][2])).toBe(6 * 32);
  const uid = f.rule().aave?.attempt?.uid;
  await f.restart();
  f.getOrder.mockRejectedValue(apiError(404));
  const { borrow, price } = f.state;
  f.state.healthFactor = parseEther("1");
  await f.poll(1);
  f.state.healthFactor = high;
  f.state.borrow = BigInt(order.sellAmount);
  await f.poll(2);
  f.state.borrow = borrow;
  f.state.price = price - 1;
  await f.poll(3);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  f.state.price = price;
  await f.poll(4);
  expect(f.sendOrder.mock.calls[1][0]).toEqual(order);
  expect(f.rule().aave?.attempt?.uid).toBe(uid);

  f.read.mockClear();
  await f.poll(5);
  expect(f.read).toHaveBeenCalledTimes(1);
  f.state.filled = BigInt(order.buyAmount);
  await f.poll(6);
  expect(f.rule().aave?.attempt).toBeUndefined();
  f.state.filled = 0n;
  await f.poll(7);
  expect(f.sendOrder).toHaveBeenCalledTimes(3);
  expect(f.rule().aave?.attempt?.state).toBe(AttemptState.Accepted);
  expect(f.rule().aave?.attempt?.uid).not.toBe(uid);
});
