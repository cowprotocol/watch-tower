import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Level } from "level";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { ConditionalOrder as SdkOrder } from "@cowprotocol/sdk-composable";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { constants, providers } from "ethers";
import { OrderKind, SigningScheme } from "@cowprotocol/sdk-order-book";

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
import {
  AaveVersion,
  AttemptState,
  type PendingAttempt,
} from "../domain/aave/types";

initLogging({});

/**
 * Build a GPv2 order uid: `keccak256(orderDigest) || owner || validTo`,
 * i.e. 32 bytes of digest, 20 bytes of owner and 4 bytes of `validTo`.
 */
const orderUid = (validTo: number, digestByte = "aa"): string =>
  "0x" +
  digestByte.repeat(32) +
  "bb".repeat(20) +
  validTo.toString(16).padStart(8, "0");

const NOW = 1_784_857_003;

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
    const order = {
      orders: new Map([
        [expired, OrderStatus.SUBMITTED],
        [live, OrderStatus.SUBMITTED],
      ]),
    } as unknown as ConditionalOrder;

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

  it("loads and dumps an empty registry for a new database", async () => {
    expect((await Registry.load(storage, "1", 1)).numOrders).toBe(0);
    expect(JSON.parse(await Registry.dump(storage, "1"))).toEqual({
      dataType: "Map",
      value: [],
    });
  });

  it("propagates a database read failure from load and dump", async () => {
    await db.close();

    await expect(Registry.load(storage, "1", 1)).rejects.toMatchObject({
      code: "LEVEL_DATABASE_NOT_OPEN",
    });
    await expect(Registry.dump(storage, "1")).rejects.toMatchObject({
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
    await db.put("CONDITIONAL_ORDER_REGISTRY_1", JSON.stringify(backup));

    const registry = await Registry.load(storage, "1", 1);
    const id = SdkOrder.leafToId(params);
    expect(registry.ownerOrders.get(owner)).toEqual(
      new Set([{ ...legacy, id, orders: new Map() }])
    );
    expect(await Registry.dump(storage, "1")).toContain(id);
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

      await expect(Registry.load(storage, "1", 1)).rejects.toThrow(
        "Missing order registry"
      );
      await expect(Registry.dump(storage, "1")).rejects.toThrow(
        "Missing order registry"
      );
    }
  );

  it("stops on an invalid persisted timestamp or checkpoint", async () => {
    await new Registry(new Map(), storage, "1", null, null).write();
    await db.put("LAST_NOTIFIED_ERROR_1", "invalid");
    await expect(Registry.load(storage, "1", 1)).rejects.toThrow(
      "Invalid last notified error"
    );
    await db.del("LAST_NOTIFIED_ERROR_1");
    await db.put("LAST_PROCESSED_BLOCK_1", "{}");
    await expect(Registry.load(storage, "1", 1)).rejects.toThrow(
      "Invalid saved block"
    );
  });
  const owner = "0xowner";
  const payloadKey = "AAVE_ORDER_PAYLOADS_1";
  const validTo = NOW + 600;
  const attempt: PendingAttempt = {
    uid: orderUid(validTo),
    validTo,
    fromBlock: 42,
    terms: {
      position: {
        version: AaveVersion.V3,
        borrower: owner,
        market: "0xmarket",
      },
      sellToken: "0x01",
      buyToken: "0x02",
      sellAmount: "100",
      buyAmount: "50",
      principal: "49",
    },
    state: AttemptState.Pending,
    payload: {
      sellToken: "0x01",
      buyToken: "0x02",
      sellAmount: "100",
      buyAmount: "50",
      feeAmount: "0",
      validTo,
      appData: "{}",
      kind: OrderKind.BUY,
      partiallyFillable: false,
      signingScheme: SigningScheme.EIP1271,
      signature: "0x1234",
    },
  };

  async function storePendingOrder() {
    const order: ConditionalOrder = {
      id: "0x01",
      tx: "0x02",
      proof: null,
      composableCow: "0x03",
      params: { handler: "0x04", salt: "0x05", staticInput: "0x" },
      orders: new Map(),
      aave: { attempt },
    };
    const registry = await Registry.load(storage, "1", 1);
    registry.ownerOrders.set(owner, new Set([order]));
    registry.lastProcessedBlock = { number: 42, timestamp: NOW, hash: "0x42" };
    await registry.write();
    return { registry, order };
  }

  it("restores a pending order and its checkpoint without exposing its signed request", async () => {
    const write = jest.spyOn(db, "batch");
    const { registry, order } = await storePendingOrder();
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();

    await db.close();
    await db.open();
    const read = jest.spyOn(storage.getDB(), "getMany");
    const restored = await Registry.load(storage, "1", 1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(
      expect.arrayContaining([
        "CONDITIONAL_ORDER_REGISTRY_1",
        "LAST_PROCESSED_BLOCK_1",
        payloadKey,
      ])
    );
    read.mockRestore();
    expect(restored.ownerOrders.get(owner)).toEqual(new Set([order]));
    expect(restored.lastProcessedBlock).toEqual(registry.lastProcessedBlock);

    const publicOrders = await Registry.dump(storage, "1");
    expect(publicOrders).toContain(attempt.uid);
    expect(publicOrders).not.toContain('"signature"');
    expect(registry.stringifyOrders()).not.toContain(attempt.payload.signature);
    expect(await db.get("CONDITIONAL_ORDER_REGISTRY_1")).not.toContain(
      '"signature"'
    );
    expect(await db.get(payloadKey)).toContain(attempt.payload.signature);
    expect(await db.get("CONDITIONAL_ORDER_REGISTRY_1")).toContain(
      '"state":"pending"'
    );
  });

  it.each([
    [AttemptState.Accepted, "accepted"],
    [AttemptState.LookupOnly, "lookup-only"],
  ] as const)("restores %s without a retry payload", async (state, stored) => {
    const { registry, order } = await storePendingOrder();
    order.aave = { attempt: { ...attempt, state, payload: undefined } };
    await registry.write();
    expect(await db.getMany([payloadKey])).toEqual([undefined]);
    expect(await db.get("CONDITIONAL_ORDER_REGISTRY_1")).toContain(
      `"state":"${stored}"`
    );
    const restored = await Registry.load(storage, "1", 1);
    expect(restored.ownerOrders.get(owner)).toEqual(new Set([order]));
  });

  it("rejects incomplete private retry data on startup", async () => {
    const { registry } = await storePendingOrder();
    await db.put(
      payloadKey,
      JSON.stringify({
        [attempt.uid]: { ...attempt.payload, validTo: validTo + 1 },
      })
    );
    await expect(Registry.load(storage, "1", 1)).rejects.toThrow(
      "Invalid or missing signed payload"
    );

    await db.del(payloadKey);
    await expect(Registry.load(storage, "1", 1)).rejects.toThrow(
      "Invalid or missing signed payload"
    );

    await db.put(payloadKey, "{");
    expect(await Registry.dump(storage, "1")).toContain(attempt.uid);
    await expect(Registry.load(storage, "1", 1)).rejects.toThrow(SyntaxError);

    registry.ownerOrders.clear();
    await registry.write();
    await db.put(
      payloadKey,
      JSON.stringify({ [attempt.uid]: attempt.payload })
    );
    await expect(Registry.load(storage, "1", 1)).rejects.toThrow(
      "without a pending order"
    );
  });
});
