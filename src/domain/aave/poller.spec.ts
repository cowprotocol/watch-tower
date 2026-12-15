import { buyBook, decodeProtectionQuote } from "./fixtures/orderbook";
import { apiError } from "../orderbook/fixtures/error";
import * as protection from "./poller";
import { aavePairId } from "./market";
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

import { ChainContext, type DBService } from "../../services";
import { ComposableCoW__factory, Registry } from "../../types";
import { GPV2SETTLEMENT, initLogging, TimeoutError } from "../../utils";
import { processNewOrderEvent } from "../events";
import { checkForAndPlaceOrder } from "../polling";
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
const pair = (token: string, market = pool) =>
  aavePairId(market, token, buyToken);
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

/** Sets up one registered Protector, a LevelDB registry and mock replies from the contracts and Orderbook. */
async function fixture(dryRun = false, partiallyFillable = true) {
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
    otherMarket: pool,
    zeroLtv: undefined as string | undefined,
    collaterals: [sellToken],
    revoked: undefined as string | undefined,
    filled: 0n,
    allowance: parseEther("0.25"),
  };
  /** Encodes the Protector's current quote inputs. A health factor of 1.10 or lower triggers protection. */
  const input = (data: string, market: string) => {
    const collateralToken = state.collaterals.find(
      (token) => pair(token, market) === "0x" + data.slice(10)
    );
    if (!collateralToken)
      return encodeQuoteInputs(sampleQuoteInputs({ needsProtection: false }));
    const allowance =
      collateralToken === state.revoked
        ? ethers.constants.Zero
        : state.allowance;
    return encodeQuoteInputs(
      sampleQuoteInputs({
        needsProtection: state.healthFactor.lte(parseEther("1.10")),
        config: {
          market,
          collateralToken,
          debtToken: buyToken,
        },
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
      })
    );
  };

  /** Encodes a single return value using the contract's ABI type. */
  const encode = (type: string, value: unknown) =>
    defaultAbiCoder.encode([type], [value]);
  /** Returns the encoded balance used for both Pool cash and aToken supply. */
  const cash = () => encode("uint256", parseEther("1000"));
  const replies = new Map(
    Object.entries({
      "pairIds()": (_: string, market: string) =>
        encode(
          "bytes32[]",
          market === ethers.constants.AddressZero
            ? []
            : state.collaterals.map((token) => pair(token, market))
        ),
      "quoteInputs(bytes32)": input,
      "getUserConfiguration(address)": () =>
        encode("uint256", state.zeroLtv ? 0b1010 : 2),
      "getReserveAddressById(uint16)": (data: string) =>
        encode("address", state.collaterals[Number("0x" + data.slice(10))]),
      "getUserAccountData(address)": () =>
        defaultAbiCoder.encode(Array(6).fill("uint256"), [
          17_857_142_857,
          15_000_000_000,
          0,
          8400,
          0,
          state.healthFactor,
        ]),
      "borrower()": () => encode("address", borrower),
      // In a V3 reserve, bit 56 means active and bit 63 allows flash loans.
      "getConfiguration(address)": (data: string) =>
        encode(
          "uint256",
          (1n << 56n) |
            (1n << 63n) |
            ("0x" + data.slice(-40) === state.zeroLtv ? 0n : 8000n)
        ),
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
    return reply(
      String(tx.data),
      tx.to === other ? state.otherMarket : state.market
    );
  };
  const read = jest.spyOn(provider, "call").mockImplementation(rpc);

  const { getQuote } = buyBook((buy) => buy * 1_000_000_000n + 1n);
  /** Builds a BUY order from the quote and returns it with a mock signature and the chosen fill mode. */
  const sign = jest.fn(
    async (owner: string, _params: unknown, data: string) => {
      const trade = decodeProtectionQuote(data);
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
  const getOrder = jest.fn(async (uid: string) => ({
    uid,
    status: OrderStatus.OPEN,
  }));
  const context = {
    deploymentBlock: 100,
    pageSize: 100,
    chainId,
    aaveProtectionHandler: handler,
    aaveDeployments: {
      [protector]: {
        version: AaveVersion.V3,
        codeHash: ethers.utils.keccak256(code),
      },
    },
    addresses: [protector],
    watchdogTimeout: 60,
    dryRun,
    provider,
    registry: new Registry(new Map(), storage, String(chainId), null, null),
    orderBookApi: { getOrder, sendOrder, getQuote },
    contract: {
      address: composableCow,
      interface: cow,
      getTradeableOrderWithSignature: sign,
    },
  } as unknown as ChainContext;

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
    context,
    state,
    rule,
    read,
    rpc,
    sign,
    getOrder,
    getQuote,
    clock,
    sendOrder,
    register,
    poll,
    restart,
  };
}

it("skips a V3 sale that needs the exact debt to clear before interest accrues", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.state.zeroLtv = alternate;
  await f.poll();
  expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
  expect(f.getQuote).toHaveBeenCalledTimes(1);
});

it("skips a revoked allowance, then stops at the first usable pair", async () => {
  const f = await fixture();
  f.state.collaterals = [address(18), alternate, sellToken];
  f.state.revoked = address(18);
  await f.poll();
  expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
  expect(f.getQuote).toHaveBeenCalledTimes(1);
  expect(f.sign).toHaveBeenCalledTimes(1);
});

it.each(["timeout", "no liquidity"])(
  "tries the next pair after %s while time remains for signing",
  async (failure) => {
    const f = await fixture();
    f.state.collaterals.push(alternate);
    jest.useFakeTimers({
      doNotFake: ["performance", "Date", "nextTick", "setImmediate"],
    });
    try {
      if (failure === "timeout") {
        f.getQuote.mockImplementationOnce(() => {
          // The first price never arrives. Ten seconds is its share of this 30-second poll.
          setImmediate(() => {
            f.clock.mockReturnValue((now + 10) * 1000);
            jest.advanceTimersByTime(10_000);
          });
          return Promise.race([]);
        });
      } else f.getQuote.mockRejectedValueOnce(apiError(404, "NoLiquidity"));
      await f.poll();
      expect(
        f.getQuote.mock.calls.map(([request]) => request.sellToken)
      ).toEqual([sellToken, alternate]);
      expect(f.sendOrder.mock.calls[0][0].sellToken).toBe(alternate);
    } finally {
      jest.useRealTimers();
    }
  }
);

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

it("reports incomplete selection when the shared deadline expires", async () => {
  const f = await fixture();
  f.state.collaterals.push(alternate);
  f.getQuote.mockImplementationOnce(async () => {
    f.clock.mockReturnValue((now + 31) * 1000);
    throw new TimeoutError("BUY", 10_000);
  });
  await f.poll();
  expect(f.rule().pollResult?.result).toMatchObject({
    reason: expect.stringMatching(/1 of 2 pairs/),
  });
  expect(f.getQuote).toHaveBeenCalledTimes(1);
  expect(f.sendOrder).not.toHaveBeenCalled();
});

it.each([false, true])("resends the same UID (partial %s)", async (partial) => {
  const f = await fixture(false, partial);
  f.sendOrder.mockRejectedValueOnce(Error("connection closed"));
  await f.poll();
  const original = f.rule().aave?.attempt;
  expect(original?.state).toBe(AttemptState.Pending);
  expect(original?.payload?.partiallyFillable).toBe(partial);
  expect(original?.terms.partial !== undefined).toBe(partial);
  expect(original?.payload?.appData).toContain(pair(sellToken));

  await f.restart();
  f.getOrder.mockRejectedValue(apiError(404));

  // A removed pair can come back. Keep tracking the original order without switching to the replacement.
  f.state.collaterals = [alternate];
  f.read.mockClear();
  await f.poll(1);
  expect(
    f.read.mock.calls.some(([tx]) =>
      String(tx.data).startsWith(id("pairIds()").slice(0, 10))
    )
  ).toBe(false);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.rule().aave?.attempt?.uid).toBe(original?.uid);
  f.state.collaterals.push(sellToken);

  // After a 404, revoked approval prevents a resend. Watchtower still tracks the original ID.
  const allowance = f.state.allowance;
  f.state.allowance = ethers.constants.Zero;
  await f.poll(2);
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
  await f.poll(3);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.rule().tx).toBe(id("edited while validating"));

  f.read.mockImplementation(f.rpc);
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

it("lets a removed pair expire before submitting its replacement", async () => {
  const f = await fixture();
  await f.poll();
  f.state.collaterals = [alternate];
  jest.spyOn(f.context.provider, "getLogs").mockResolvedValue([]);
  await f.poll(25);
  expect(f.rule().aave?.attempt).toBeDefined();
  await f.poll(26);
  expect(f.rule().aave?.attempt).toBeUndefined();
  await f.poll(27);
  expect(f.sendOrder.mock.calls.map(([order]) => order.sellToken)).toEqual([
    sellToken,
    alternate,
  ]);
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
  const f = await fixture(true);
  await f.poll();
  await f.poll(1);
  expect(f.sign).toHaveBeenCalledTimes(1);
  expect(f.sendOrder).not.toHaveBeenCalled();
  expect(f.rule().aave?.attempt).toBeUndefined();

  await f.restart();
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

async function addOtherProtector(f: Awaited<ReturnType<typeof fixture>>) {
  Object.assign(f.context, {
    addresses: [protector, other],
    aaveDeployments: {
      ...f.context.aaveDeployments,
      [other]: f.context.aaveDeployments?.[protector],
    },
  });
  await f.register(other);
}

it("keeps an edited partial order live without blocking a second market", async () => {
  const f = await fixture();
  await f.poll();
  const uid = f.rule().aave?.attempt?.uid;
  f.state.filled = 6000n;
  await f.register(protector, handler, "edited");
  f.state.otherMarket = address(15);
  await addOtherProtector(f);
  await f.poll(1);
  expect(f.rule().aave?.attempt?.uid).toBe(uid);
  expect(f.rule(other).aave?.attempt?.terms.position.market).toBe(
    ethers.utils.getAddress(f.state.otherMarket)
  );
  expect(f.sendOrder).toHaveBeenCalledTimes(2);
});

it("allows only one live order for a borrower and market across two protectors and overlapping polls", async () => {
  const f = await fixture();
  await addOtherProtector(f);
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

it.each([false, true])(
  "keeps the TWAP owner in order with concurrency two (mixed owner %s)",
  async (mixed) => {
    const f = await fixture();
    const [b, c, twap, d] = [10, 11, 12, 13].map(address);
    Object.assign(f.context, {
      aavePollingConcurrency: 2,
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
    let release!: () => void;
    // The first two polls wait here so we can check that no other poll starts.
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = {
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason: "test",
    } as const;
    jest
      .spyOn(protection, "pollAaveProtection")
      .mockImplementation(async ({ owner, rule }) => {
        visits.push(rule.tx === id("second") ? "second" : owner.toLowerCase());
        await gate;
        return next;
      });
    jest
      .spyOn(ordinary, "pollConditionalOrder")
      .mockImplementation(async () => {
        visits.push(twap);
        return next;
      });

    const run = f.poll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = [...visits];
    release();
    await run;
    expect(started).toEqual([protector, b]);
    const middle = mixed ? [twap, twap] : [twap];
    expect(visits).toEqual([protector, b, "second", c, ...middle, d]);
  }
);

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
