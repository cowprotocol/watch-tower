import { computeOrderUid, Order, OrderKind } from "@cowprotocol/contracts";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { PollResultCode } from "@cowprotocol/sdk-composable";
import {
  OrderBookApiError,
  OrderCreation,
  OrderStatus,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";
import { Level } from "level";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChainContext, DBService } from "../../services";
import { ComposableCoW__factory, Registry } from "../../types";
import { GPV2SETTLEMENT, initLogging } from "../../utils";
import { processNewOrderEvent } from "../events";
import { checkForAndPlaceOrder } from "../polling";
import * as ordinary from "../polling/poll";
import { encodeQuoteInputs, sampleQuoteInputs } from "./fixtures/quoteInputs";
import { AaveVersion, AttemptState } from "./types";

initLogging({ logLevel: "ERROR" });
const { defaultAbiCoder, hexZeroPad, id, parseEther } = ethers.utils;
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
    filled: 0n,
    allowance: parseEther("0.25"),
  };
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

  // The V3 pool has an active flash-enabled reserve and enough cash for this quote.
  const encode = (type: string, value: unknown) =>
    defaultAbiCoder.encode([type], [value]);
  const replies = new Map(
    Object.entries({
      "quoteInputs()": input,
      "borrower()": () => encode("address", borrower),
      "getConfiguration(address)": () =>
        encode("uint256", (1n << 56n) | (1n << 63n)),
      "getReserveAToken(address)": () => encode("address", address(8)),
      "balanceOf(address)": () => encode("uint256", parseEther("1000")),
      "totalSupply()": () => encode("uint256", parseEther("1000")),
      "getVirtualUnderlyingBalance(address)": () =>
        encode("uint128", parseEther("1000")),
      "getReserveNormalizedVariableDebt(address)": () =>
        encode("uint256", 10n ** 27n),
      "isValidSignature(bytes32,bytes)": () => encode("bytes4", "0x1626ba7e"),
      "filledAmount(bytes)": () => encode("uint256", state.filled),
    }).map(([signature, reply]) => [id(signature).slice(0, 10), reply] as const)
  );
  jest.spyOn(provider, "getCode").mockResolvedValue(code);
  const rpc: typeof provider.call = async (tx) => {
    const reply = replies.get(String(tx.data).slice(0, 10));
    if (!reply) throw Error("Unexpected contract call " + tx.data);
    return reply();
  };
  const read = jest.spyOn(provider, "call").mockImplementation(rpc);

  const getQuote = jest.fn(
    async (req: { from: string; buyAmountAfterFee: string }) => ({
      id: 42,
      from: req.from,
      quote: {
        ...req,
        buyAmount: req.buyAmountAfterFee,
        sellAmount: String(BigInt(req.buyAmountAfterFee) * 1_000_000_000n),
        feeAmount: "1",
      },
    })
  );
  const sign = jest.fn(
    async (owner: string, _params: unknown, data: string) => {
      const [sellToken, buyToken, sellAmount, buyAmount, appData, validTo] =
        defaultAbiCoder.decode(
          ["address", "address", "uint256", "uint256", "bytes32", "uint32"],
          data
        );
      return {
        signature: "0x1234",
        order: {
          sellToken,
          buyToken,
          sellAmount,
          buyAmount,
          appData,
          validTo,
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

  const register = (
    owner = protector,
    orderHandler = handler,
    tx = "registration"
  ) =>
    processNewOrderEvent(context, {
      ...cow.encodeEventLog("ConditionalOrderCreated", [
        owner,
        {
          handler: orderHandler,
          salt: ethers.constants.HashZero,
          staticInput: "0x",
        },
      ]),
      address: composableCow,
      transactionHash: id(tx),
      blockNumber: 100,
    } as ethers.providers.Log);
  await register();
  const poll = (offset = 0) => {
    const timestamp = now + 12 * offset;
    clock.mockReturnValue(timestamp * 1000);
    return checkForAndPlaceOrder(context, {
      number: 100 + offset,
      timestamp,
    } as ethers.providers.Block);
  };
  const restart = async () => {
    await db.close();
    db = new Level(directory, { valueEncoding: "json" });
    Object.assign(context, {
      dryRun: false,
      registry: await Registry.load(storage, String(chainId), 100),
    });
  };
  const rule = (owner = protector) =>
    [...(context.registry.ownerOrders.get(owner) ?? [])][0];
  return {
    context,
    state,
    rule,
    read,
    rpc,
    sign,
    getQuote,
    getOrder,
    sendOrder,
    register,
    poll,
    restart,
  };
}

it.each([false, true])("resends the same UID (partial %s)", async (partial) => {
  const f = await fixture(false, partial);
  f.sendOrder.mockRejectedValueOnce(Error("connection closed"));
  await f.poll();
  const original = f.rule().aave?.attempt;
  expect(original?.state).toBe(AttemptState.Pending);
  expect(original?.payload?.partiallyFillable).toBe(partial);
  expect(original?.terms.partial !== undefined).toBe(partial);
  expect(ethers.utils.hexDataLength(f.sign.mock.calls[0][2])).toBe(6 * 32);

  await f.restart();
  f.getOrder.mockRejectedValue(
    new OrderBookApiError(new Response(null, { status: 404 }), {})
  );

  // A 404 does not release the UID. A smaller allowance must prevent the same signed request from being sent.
  const allowance = f.state.allowance;
  f.state.allowance = ethers.constants.Zero;
  await f.poll(1);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(f.rule().aave?.attempt?.uid).toBe(original?.uid);

  // A new registration can arrive after the eligibility read, during the signature check.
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
  await f.poll(3);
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
