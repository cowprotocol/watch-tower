import { buyBook } from "./fixtures/orderbook";
import { apiError } from "../orderbook/fixtures/error";
import * as protection from "./poller";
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
import { mockRpc, reply, response } from "../../services/fixtures/rpc";
import { orderStageDuration } from "../../utils/metrics";
import { ComposableCoW__factory, Registry } from "../../types";
import { GPV2SETTLEMENT, initLogging } from "../../utils";
import { processNewOrderEvent } from "../events";
import { checkForAndPlaceOrder } from "../polling";
import { FilterPolicy } from "../polling/filtering/policy";
import * as ordinary from "../polling/poll";
import { encodeQuoteInputs, sampleQuoteInputs } from "./fixtures/quoteInputs";
import { AaveVersion, AttemptState } from "./types";

initLogging({ logLevel: "ERROR" });
const { defaultAbiCoder, hexZeroPad, id, parseEther } = ethers.utils;
/** Returns the number as a 20-byte test address. */
const address = (n: number) => hexZeroPad(ethers.utils.hexlify(n), 20);
const [composableCow, protector, handler, pool, sellToken, buyToken, borrower] =
  [1, 2, 3, 4, 5, 6, 7].map(address);
const cow = ComposableCoW__factory.createInterface();
const chainId = 8453;
const now = 1_795_433_000;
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
  jest.restoreAllMocks();
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

/** Registers one Protector in LevelDB and mocks the contracts and Orderbook. The URL selects the same read path as a live poll. */
async function fixture({
  /** Whether the poll stops after verifying the order. */
  dryRun = false,
  /** Whether the mock handler allows the order to fill in parts. */
  partiallyFillable = true,
  /** WebSocket tests use the mock provider directly. HTTP tests also exercise batching. */
  url = "wss://rpc.invalid",
} = {}) {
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
    filled: 0n,
    allowance: parseEther("0.25"),
  };
  /** Encodes the Protector's current quote inputs. A health factor of 1.10 or lower triggers protection. */
  const input = () =>
    encodeQuoteInputs(
      sampleQuoteInputs({
        needsProtection: state.healthFactor.lte(parseEther("1.10")),
        config: {
          market: state.market,
          collateralToken: sellToken,
          debtToken: buyToken,
        },
        position: {
          debt: 150_000_000,
          healthFactor: state.healthFactor,
          collateralBalance: parseEther("0.178571428571428572"),
          allowance: state.allowance,
        },
        flashLender: pool,
        flashLoanFeeBps: 5,
      })
    );

  /** Encodes a single return value using the contract's ABI type. */
  const encode = (type: string, value: unknown) =>
    defaultAbiCoder.encode([type], [value]);
  /** Returns the encoded balance used for both Pool cash and aToken supply. */
  const cash = () => encode("uint256", parseEther("1000"));
  const replies = new Map(
    Object.entries({
      "quoteInputs()": input,
      "getUserConfiguration(address)": () => encode("uint256", 2),
      "getUserAccountData(address)": () =>
        encode("uint256[6]", [0, 15_000_000_000, 0, 0, 0, state.healthFactor]),
      "borrower()": () => encode("address", borrower),
      // In a V3 reserve, bit 56 means active and bit 63 allows flash loans.
      "getConfiguration(address)": () =>
        encode("uint256", (1n << 56n) | (1n << 63n)),
      "getReserveAToken(address)": () => encode("address", address(8)),
      "balanceOf(address)": cash,
      "totalSupply()": cash,
      "getVirtualUnderlyingBalance(address)": () =>
        encode("uint128", parseEther("1000")),
      "getReserveNormalizedVariableDebt(address)": () =>
        encode("uint256", 10n ** 27n),
      "isValidSignature(bytes32,bytes)": () => encode("bytes4", "0x1626ba7e"),
      "filledAmount(bytes)": () => encode("uint256", state.filled),
    }).map(([signature, reply]) => [id(signature).slice(0, 10), reply] as const)
  );
  jest.spyOn(provider, "getCode").mockResolvedValue(code);
  /** Returns the mock reply for the four-byte method selector. Throws if the selector is unknown. */
  const rpc: typeof provider.call = async (tx) => {
    const reply = replies.get(String(tx.data).slice(0, 10));
    if (!reply) throw Error("Unexpected contract call " + tx.data);
    return reply();
  };
  const read = jest.spyOn(provider, "call").mockImplementation(rpc);

  const { getQuote } = buyBook((buy) => buy * 1_000_000_000n + 1n);
  /** Builds a BUY order from the quote and returns it with a mock signature and the chosen fill mode. */
  const sign = jest.fn(
    async (owner: string, _params: unknown, data: string) => {
      const [sellToken, buyToken, sellAmount, buyAmount, appData, validTo] =
        defaultAbiCoder.decode(
          ["address", "address", "uint256", "uint256", "bytes32", "uint32"],
          data
        );
      const trade = {
        sellToken,
        buyToken,
        sellAmount,
        buyAmount,
        appData,
        validTo,
      };
      return {
        signature: "0x1234",
        order: {
          ...trade,
          receiver: owner,
          feeAmount: 0,
          kind: id(OrderKind.BUY),
          partiallyFillable,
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
        version: AaveVersion.V3,
        codeHash: ethers.utils.keccak256(code),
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
    clock,
    context,
    state,
    rule,
    read,
    rpc,
    sign,
    getOrder,
    sendOrder,
    register,
    poll,
    restart,
  };
}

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
    // Use the same contract replies as the tests that call the provider directly.
    const replies = [];
    for (const { id, method, params } of [request].flat()) {
      expect(params[1]).toBe("0x64");
      const result = method === "eth_getCode" ? code : await f.rpc(params[0]);
      replies.push(reply(id, result));
    }
    return response(Array.isArray(request) ? replies : replies[0]);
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

it.each([false, true])("resends the same UID (partial %s)", async (partial) => {
  const f = await fixture({ partiallyFillable: partial });
  f.sendOrder.mockRejectedValueOnce(Error("connection closed"));
  await f.poll();
  const original = f.rule().aave?.attempt;
  expect(original?.state).toBe(AttemptState.Pending);
  expect(original?.payload?.partiallyFillable).toBe(partial);
  expect(f.sendOrder.mock.calls[0][0].fullBalanceCheck).toBe(
    partial ? true : undefined
  );
  expect(original?.terms.partial !== undefined).toBe(partial);
  expect(ethers.utils.hexDataLength(f.sign.mock.calls[0][2])).toBe(6 * 32);

  await f.restart();
  f.getOrder.mockRejectedValue(apiError(404));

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
  if (!original) throw Error("Expected the pending order");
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
            uid: hexZeroPad(id("competing order"), 56),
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

it("keeps the same partial BUY through a restart and a return to the trigger", async () => {
  const f = await fixture();
  await f.poll();
  const parent = f.rule().aave?.attempt;
  expect(parent?.terms.partial).toBe(true);

  f.state.healthFactor = parseEther("1.15");
  f.state.filled = 6000n;
  await f.poll(1);
  await f.restart();
  expect(f.rule().aave?.attempt).toMatchObject({
    uid: parent?.uid,
    state: AttemptState.Accepted,
  });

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
  expect(f.rule().aave?.attempt?.uid).not.toBe(parent?.uid);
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
  const other = address(9);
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
  f.state.market = ethers.constants.AddressZero;
  f.read.mockImplementationOnce(async (...args) => {
    const inactive = await f.rpc(...args);
    await f.register(protector, handler, "replacement");
    f.state.market = pool;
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
  f.sendOrder.mockResolvedValueOnce(id("ordinary"));
  await f.poll(6);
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

it("does not repeat an ordinary poll after replaying a registration at the tip", async () => {
  const f = await fixture();
  await f.register(protector, address(10));
  f.state.healthFactor = parseEther("1.15");
  const ordinaryPoll = jest
    .spyOn(ordinary, "pollConditionalOrder")
    .mockResolvedValue({
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason: "ordinary order",
    });
  const { provider, registry } = f.context;
  const latest = { number: 100, timestamp: now, hash: id("block") };
  registry.lastProcessedBlock = { ...latest, number: 99 };
  jest
    .spyOn(provider, "getBlock")
    .mockResolvedValue(latest as ethers.providers.Block);
  const log = cow.encodeEventLog("ConditionalOrderCreated", [
    protector,
    [handler, ethers.constants.HashZero, "0x"],
  ]);
  jest.spyOn(provider, "getLogs").mockResolvedValue([
    {
      ...log,
      address: composableCow,
      transactionHash: id("registration"),
      blockNumber: 100,
    } as ethers.providers.Log,
  ]);
  jest
    .spyOn(provider, "getTransactionReceipt")
    .mockResolvedValue({ status: 1 } as ethers.providers.TransactionReceipt);
  await f.context.warmUp(true);
  expect(ordinaryPoll).toHaveBeenCalledTimes(1);
});

it("polls once when Aave is enabled and the registry is already up to date", async () => {
  const f = await fixture();
  const latest = { number: 100, timestamp: now, hash: id("block") };
  f.context.registry.lastProcessedBlock = latest;
  jest
    .spyOn(f.context.provider, "getBlock")
    .mockResolvedValue(latest as ethers.providers.Block);
  await ChainContext.prototype.warmUp.call(f.context, true);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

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

it("gives the next owner a turn even if the first has more rules", async () => {
  const f = await fixture();
  const other = address(8);
  Object.assign(f.context, { addresses: [protector, other] });
  const first = f.rule();
  f.context.registry.ownerOrders.set(
    protector,
    new Set([first, { ...first, tx: id("second") }])
  );
  await f.register(other);
  jest
    .spyOn(protection, "pollAaveProtection")
    .mockImplementation(async ({ deadline }) => {
      f.clock.mockReturnValue(deadline);
      return { result: PollResultCode.TRY_NEXT_BLOCK, reason: "timeout" };
    });
  const block = { number: 100, timestamp: now } as ethers.providers.Block;
  await checkForAndPlaceOrder(f.context, block, Date.now() + 24_000);
  expect(f.context.orderHandler?.resumeOwner).toBe(other);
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
    .spyOn(f.context, "readAtBlock")
    .mockImplementationOnce(async () => {
      f.clock.mockReturnValue(Date.now() + 1_000);
      throw new Error("RPC offline");
    })
    .mockImplementation(async (_, deadline) => {
      f.clock.mockReturnValue(deadline);
      throw new Error("RPC timeout");
    });

  jest.useFakeTimers({ doNotFake: ["Date", "performance", "setImmediate"] });
  try {
    void f.context.warmUp();
    await new Promise((resolve) => setImmediate(resolve));
    const [, notify] = on.mock.calls[0];
    const visit = async (number: number, timestamp: number) => {
      getBlock.mockResolvedValue({
        number,
        timestamp,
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
    expect(read.mock.calls[1][1]).toBe(start + 40_000);
    expect(f.rule(c).pollResult).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
    expect(registry.lastProcessedBlock.number).toBe(101);
    await visit(102, now + 40);
    expect(poll.mock.calls[2][0].owner).toBe(b);
    expect(poll.mock.calls[2][0].deadline).toBe(start + 60_000);
    // B used its entire turn, so C must get the next one.
    await visit(103, now + 60);
    expect(poll.mock.calls[3][0].owner).toBe(c);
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
