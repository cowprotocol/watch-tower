import { trackOrder } from "../domain/aave/tracking";
import { GPv2Settlement__factory } from "./generated";
import { pendingAttempt } from "../domain/aave/fixtures/attempt";
import { submitOrder } from "../domain/aave/orderAttempt";
import { AttemptState } from "../domain/aave/types";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Level } from "level";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { ConditionalOrder as SdkOrder } from "@cowprotocol/sdk-composable";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { constants, providers } from "ethers";

import {
  ConditionalOrder,
  OrderStatus,
  OrderUid,
  OrdersPerOwner,
  Registry,
  pruneExpiredOrders,
} from "./model";
import { DBService } from "../services";
import { initLogging } from "../utils";

initLogging({});

/** Builds a GPv2 order ID from a 32-byte digest, a 20-byte owner and a 4-byte expiry. */
const orderUid = (validTo: number, digestByte = "aa"): string =>
  "0x" +
  digestByte.repeat(32) +
  "bb".repeat(20) +
  validTo.toString(16).padStart(8, "0");

const NOW = 1_784_857_003;

/** Creates a conditional order with the supplied order IDs marked as submitted. */
const conditionalOrder = (orders: string[]): ConditionalOrder => ({
  id: "0x01",
  tx: "0x02",
  proof: null,
  composableCow: "0x03",
  params: { handler: "0x04", salt: "0x05", staticInput: "0x" },
  orders: new Map(orders.map((uid) => [uid, OrderStatus.SUBMITTED])),
});

describe("pruneExpiredOrders", () => {
  const ordersWith = (uids: string[]): Map<OrderUid, OrderStatus> =>
    new Map(uids.map((uid) => [uid, OrderStatus.SUBMITTED]));

  it("removes orders whose validTo has already passed", () => {
    const expired = orderUid(NOW - 1);
    const orders = ordersWith([expired]);

    expect(pruneExpiredOrders(orders, NOW)).toBe(1);
    expect(orders.has(expired)).toBe(false);
  });

  it("keeps orders that are still valid", () => {
    const live = orderUid(NOW + 1);
    const orders = ordersWith([live]);

    expect(pruneExpiredOrders(orders, NOW)).toBe(0);
    expect(orders.has(live)).toBe(true);
  });

  it("keeps uids it cannot parse rather than dropping unknown state", () => {
    const malformed = "0xdeadbeef";
    const orders = ordersWith([malformed]);

    expect(pruneExpiredOrders(orders, NOW)).toBe(0);
    expect(orders.has(malformed)).toBe(true);
  });

  it("keeps a full-length uid whose validTo is not valid hex", () => {
    // `parseInt` stops at the first invalid character rather than returning
    // NaN, so a truncated parse would look long expired and be pruned
    const malformed = "0x" + "aa".repeat(32) + "bb".repeat(20) + "6a6429az";
    const orders = ordersWith([malformed]);

    expect(pruneExpiredOrders(orders, NOW)).toBe(0);
    expect(orders.has(malformed)).toBe(true);
  });

  it("prunes only the expired entries of a mixed registry", () => {
    const live = orderUid(NOW + 600, "11");
    const orders = ordersWith([
      orderUid(NOW - 600, "22"),
      live,
      orderUid(NOW - 1, "33"),
    ]);

    expect(pruneExpiredOrders(orders, NOW)).toBe(2);
    expect([...orders.keys()]).toEqual([live]);
  });
});

describe("Registry.prune", () => {
  const registryWith = (owners: ConditionalOrder[][]): Registry =>
    new Registry(
      new Map(
        owners.map((orders, i) => [`0xowner${i}`, new Set(orders)])
      ) as OrdersPerOwner,
      undefined as unknown as DBService,
      "1",
      null,
      null
    );

  it("prunes expired discrete orders across every owner", () => {
    const live = orderUid(NOW + 600, "11");
    const registry = registryWith([
      [conditionalOrder([orderUid(NOW - 600, "22"), live])],
      [conditionalOrder([orderUid(NOW - 1, "33")])],
    ]);

    expect(registry.prune(NOW)).toBe(2);

    const remaining = [...registry.ownerOrders.values()]
      .flatMap((orders) => [...orders])
      .flatMap((order) => [...order.orders.keys()]);
    expect(remaining).toEqual([live]);
  });
});

describe("Registry persistence", () => {
  let directory: string;
  let db: Level<string, string>;
  let storage: DBService;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "watchtower-registry-"));
    db = new Level(directory, { valueEncoding: "json" });
    storage = { getDB: () => db } as unknown as DBService;
    await db.open();
  });

  afterEach(async () => {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  // `write()` is called on every CHUNK_SIZE orders, so it must stay cheap.
  // Pruning is a whole-registry scan and belongs to the once-per-block caller.
  it("does not prune, leaving that to the once-per-block caller", async () => {
    const expired = orderUid(NOW - 1, "44");
    const live = orderUid(NOW + 600, "55");
    const order = conditionalOrder([expired, live]);
    const registry = new Registry(
      new Map([["0xowner", new Set([order])]]) as OrdersPerOwner,
      storage,
      "1",
      null,
      { number: 1, timestamp: NOW, hash: "0x0" }
    );

    await registry.write();

    expect([...order.orders.keys()]).toEqual([expired, live]);
  });

  const key = "CONDITIONAL_ORDER_REGISTRY_1";
  const load = () => Registry.load(storage, "1", 1);
  const dump = () => Registry.dump(storage, "1");

  it("loads and dumps an empty registry for a new database", async () => {
    expect((await load()).numOrders).toBe(0);
    expect(JSON.parse(await dump())).toEqual({
      dataType: "Map",
      value: [],
    });
  });

  it("propagates a database read failure from load and dump", async () => {
    await db.close();

    await expect(load()).rejects.toMatchObject({
      code: "LEVEL_DATABASE_NOT_OPEN",
    });
    await expect(dump()).rejects.toMatchObject({
      code: "LEVEL_DATABASE_NOT_OPEN",
    });
  });

  it("restores and migrates an order from a pre-versioned database backup", async () => {
    setGlobalAdapter(
      new EthersV5Adapter({ provider: new providers.StaticJsonRpcProvider() })
    );
    const owner = constants.AddressZero;
    const params = {
      handler: owner,
      salt: constants.HashZero,
      staticInput: "0x",
    };
    const legacy = {
      ...conditionalOrder([]),
      id: undefined,
      params,
      orders: { dataType: "Map", value: [] },
    };
    const backup = {
      dataType: "Map",
      value: [[owner, { dataType: "Set", value: [legacy] }]],
    };
    await db.put(key, JSON.stringify(backup));

    const registry = await load();
    const id = SdkOrder.leafToId(params);
    expect(registry.ownerOrders.get(owner)).toEqual(
      new Set([{ ...legacy, id, orders: new Map() }])
    );
    expect(await dump()).toContain(id);
    await registry.write();
    expect(await db.get("CONDITIONAL_ORDER_REGISTRY_VERSION_1")).toBe("2");
  });

  it.each([
    ["checkpoint", "LAST_PROCESSED_BLOCK_1", JSON.stringify({ number: 42 })],
    ["version", "CONDITIONAL_ORDER_REGISTRY_VERSION_1", "2"],
  ])(
    "rejects a saved %s without orders in load and dump",
    async (_, key, value) => {
      await db.put(key, value);

      await expect(load()).rejects.toThrow("Missing order registry");
      await expect(dump()).rejects.toThrow("Missing order registry");
    }
  );

  it.each([
    ["LAST_NOTIFIED_ERROR_1", "invalid", "Invalid last notified error"],
    ["LAST_PROCESSED_BLOCK_1", "{}", "Invalid saved block"],
  ])("rejects invalid %s", async (key, value, error) => {
    const registry = await load();
    await registry.write();
    await db.put(key, value);
    await expect(load()).rejects.toThrow(error);
  });
  const owner = "0xowner";
  const payloadKey = "AAVE_ORDER_PAYLOADS_1";
  const validTo = NOW + 600;

  const attempt = pendingAttempt(orderUid(validTo), validTo);
  /** Saves a pending order and block 42 together, then returns the registry and the conditional order. */
  async function storePendingOrder(pending = attempt) {
    const order = conditionalOrder([]);
    order.aave = { attempt: pending };
    const registry = await load();
    registry.ownerOrders.set(owner, new Set([order]));
    registry.lastProcessedBlock = { number: 42, timestamp: NOW, hash: "0x42" };
    await registry.write();
    return { registry, order };
  }

  it("writes overlapping snapshots in order and recovers from a failed write", async () => {
    const registry = await load();
    const first = db.batch();
    const next = db.batch();
    const nextWrite = jest.spyOn(next, "write");
    jest
      .spyOn(db, "batch")
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(next);
    let fail!: (error: Error) => void;
    jest.spyOn(first, "write").mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        })
    );
    const pending = registry.write();
    const second = registry.write({ sync: true });
    await Promise.resolve();
    expect(nextWrite).not.toHaveBeenCalled();
    fail(Error("disk busy"));
    await expect(pending).rejects.toThrow("disk busy");
    await second;
    expect(nextWrite).toHaveBeenCalledWith({ sync: true });
    await first.close();
  });

  it("restores a pending order and its checkpoint without exposing its signed request", async () => {
    const write = jest.spyOn(db, "batch");
    const { registry, order } = await storePendingOrder();
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();

    await db.close();
    await db.open();
    const read = jest.spyOn(db, "getMany");
    const restored = await load();
    expect(read).toHaveBeenCalledTimes(1);
    const keys = [key, "LAST_PROCESSED_BLOCK_1", payloadKey];
    expect(read).toHaveBeenCalledWith(expect.arrayContaining(keys));
    read.mockRestore();
    expect(restored.ownerOrders.get(owner)).toEqual(new Set([order]));
    expect(restored.lastProcessedBlock).toEqual(registry.lastProcessedBlock);

    const publicOrders = await dump();
    expect(publicOrders).toContain(attempt.uid);
    expect(publicOrders).not.toContain('"signature"');
    expect(registry.stringifyOrders()).not.toContain(attempt.payload.signature);
    const stored = await db.get(key);
    expect(stored).not.toContain('"signature"');
    expect(await db.get(payloadKey)).toContain(attempt.payload.signature);
    expect(stored).toContain('"state":"pending"');
  });

  it.each([
    [AttemptState.Accepted, "accepted"],
    [AttemptState.LookupOnly, "lookup-only"],
  ] as const)(
    "restores %s after a POST without a block write",
    async (state, stored) => {
      const now = Math.floor(Date.now() / 1000);
      const pending = pendingAttempt(orderUid(now + 600), now + 600);
      const registry = await load();
      const order = conditionalOrder([]);
      registry.ownerOrders.set(owner, new Set([order]));
      const reply =
        state === AttemptState.Accepted ? pending.uid : "another UID";
      await submitOrder(
        {
          context: {
            chainId: 1,
            registry,
            orderBookApi: {
              sendOrder: jest.fn().mockResolvedValue(reply),
              getOrder: jest.fn(),
            },
          },
          rule: order,
          blockTimestamp: now,
          deadline: Infinity,
        },
        pending
      );
      await db.close();
      await db.open();
      expect(order.aave?.attempt).toMatchObject({ state, uid: pending.uid });
      expect(await db.getMany([payloadKey])).toEqual([undefined]);
      expect(await db.get(key)).toContain(`"state":"${stored}"`);
      const restored = await load();
      expect(restored.ownerOrders.get(owner)).toEqual(new Set([order]));
    }
  );

  it("recovers the original pending ID when saving the acknowledgment fails", async () => {
    const now = Math.floor(Date.now() / 1000);
    const pending = pendingAttempt(orderUid(now + 600), now + 600);
    const registry = await load();
    const rule = conditionalOrder([]);
    registry.ownerOrders.set(owner, new Set([rule]));
    const sendOrder = jest.fn(async () => {
      jest.spyOn(registry, "write").mockRejectedValueOnce(Error("disk full"));
      return pending.uid;
    });
    const orderBookApi = { sendOrder, getOrder: jest.fn() };
    await expect(
      submitOrder(
        {
          context: { chainId: 1, registry, orderBookApi },
          rule,
          blockTimestamp: now,
          deadline: Infinity,
        },
        pending
      )
    ).rejects.toThrow("disk full");
    expect(sendOrder).toHaveBeenCalledTimes(1);
    await db.close();
    await db.open();
    const restored = await load();
    const [saved] = [...(restored.ownerOrders.get(owner) ?? [])];
    expect(saved.aave?.attempt).toEqual(pending);
  });

  it("discards saved fill totals and the old signature for an accepted partial order", async () => {
    await storePendingOrder();
    const record = JSON.parse(await db.get(key));
    const saved = record.value[0][1].value[0].aave.attempt;
    saved.state = AttemptState.Accepted;
    saved.terms.partial = { filledBuyAmount: "5", filledSellAmount: "2" };
    await db.put(key, JSON.stringify(record));
    const restored = await Registry.load(storage, "1", 1);
    const [rule] = [...(restored.ownerOrders.get(owner) ?? [])];
    expect(rule.aave?.attempt).toMatchObject({
      uid: attempt.uid,
      state: AttemptState.Accepted,
      terms: { partial: true },
    });
    expect(rule.aave?.attempt).not.toHaveProperty("payload");
  });

  it("checks Settlement before resending a pending partial order after a restart", async () => {
    const pending = pendingAttempt(attempt.uid, validTo, true);
    await storePendingOrder(pending);
    const restored = await load();
    const [rule] = [...(restored.ownerOrders.get(owner) ?? [])];
    const provider = new providers.StaticJsonRpcProvider();
    // Settlement reports a partial fill after restart. Watchtower must keep tracking the original order ID.
    const abi = GPv2Settlement__factory.createInterface();
    jest
      .spyOn(provider, "call")
      .mockResolvedValue(abi.encodeFunctionResult("filledAmount", [1]));
    const orderBookApi = { getOrder: jest.fn(), sendOrder: jest.fn() };
    await trackOrder({
      context: {
        chainId: 1,
        registry: restored,
        provider,
        orderBookApi,
      } as never,
      owner,
      rule,
      blockNumber: 43,
      blockTimestamp: NOW,
      deadline: Infinity,
      computeUid: jest.fn(),
      metricLabels: ["1", "handler", owner, rule.id],
      readInputs: jest.fn(),
    });
    expect(rule.aave?.attempt).toMatchObject({
      uid: pending.uid,
      state: AttemptState.Accepted,
      terms: pending.terms,
    });
    expect(rule.aave?.attempt).not.toHaveProperty("payload");
    expect(orderBookApi.getOrder).not.toHaveBeenCalled();
    expect(orderBookApi.sendOrder).not.toHaveBeenCalled();
  });

  it("rejects incomplete private retry data on startup", async () => {
    const { registry } = await storePendingOrder();
    const wrongExpiry = { ...attempt.payload, validTo: validTo + 1 };
    const missing = "Invalid or missing signed payload";
    await db.put(payloadKey, JSON.stringify({ [attempt.uid]: wrongExpiry }));
    await expect(load()).rejects.toThrow(missing);
    await db.del(payloadKey);
    await expect(load()).rejects.toThrow(missing);

    await db.put(payloadKey, "{");
    expect(await dump()).toContain(attempt.uid);
    await expect(load()).rejects.toThrow(SyntaxError);

    registry.ownerOrders.clear();
    await registry.write();
    await db.put(
      payloadKey,
      JSON.stringify({ [attempt.uid]: attempt.payload })
    );
    await expect(load()).rejects.toThrow("without a pending order");
  });
});
