import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { ConditionalOrder as SdkOrder } from "@cowprotocol/sdk-composable";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { constants, providers } from "ethers";
import { OrderKind, SigningScheme } from "@cowprotocol/sdk-order-book";

import {
  AaveOrderAttempt,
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
  const conditionalOrder = (orders: string[]): ConditionalOrder =>
    ({
      id: "0x01",
      tx: "0x02",
      proof: null,
      composableCow: "0x03",
      orders: new Map(orders.map((uid) => [uid, OrderStatus.SUBMITTED])),
    } as unknown as ConditionalOrder);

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

describe("Registry.write", () => {
  type FakeBatch = {
    put: jest.Mock;
    del: jest.Mock;
    write: jest.Mock;
  };

  const fakeBatch = (): FakeBatch => {
    const batch: FakeBatch = {
      put: jest.fn(() => batch),
      del: jest.fn(() => batch),
      write: jest.fn(async () => undefined),
    };
    return batch;
  };

  // `write()` is called on every CHUNK_SIZE orders, so it must stay cheap.
  // Pruning is a whole-registry scan and belongs to the once-per-block caller.
  it("does not prune, leaving that to the once-per-block caller", async () => {
    const batch = fakeBatch();
    const storage = {
      getDB: () => ({ batch: () => batch }),
    } as unknown as DBService;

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
});

describe("Registry persistence", () => {
  let directory: string;
  let storage: DBService;
  const load = () => Registry.load(storage, "1", 1);
  const dump = () => Registry.dump(storage, "1");
  const put = (key: string, value: string) => storage.getDB().put(key, value);

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "watchtower-registry-"));
    storage = DBService.getInstance(directory);
  });

  beforeEach(async () => {
    await storage.open();
    await storage.getDB().clear();
  });

  afterAll(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("returns an empty registry only after a successful read", async () => {
    expect((await load()).numOrders).toBe(0);
    expect(JSON.parse(await dump())).toEqual({ dataType: "Map", value: [] });

    await storage.close();
    const closed = { code: "LEVEL_DATABASE_NOT_OPEN" };
    await expect(load()).rejects.toMatchObject(closed);
    await expect(dump()).rejects.toMatchObject(closed);
  });

  const owner = "0xowner";
  const payloadKey = "AAVE_ORDER_PAYLOADS_1";
  const validTo = NOW + 600;
  const attempt: Extract<AaveOrderAttempt, { state: "pending" }> = {
    uid: orderUid(validTo),
    validTo,
    fromBlock: 42,
    terms: {
      position: { version: 3, borrower: owner, market: "0xmarket" },
      sellToken: "0x01",
      buyToken: "0x02",
      sellAmount: "100",
      buyAmount: "50",
      principal: "49",
    },
    state: "pending",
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
    const registry = await load();
    registry.ownerOrders.set(owner, new Set([order]));
    registry.lastProcessedBlock = { number: 42, timestamp: NOW, hash: "0x42" };
    await registry.write();
    return { registry, order };
  }

  it("restores a pending order and its checkpoint without exposing its signed request", async () => {
    const db = storage.getDB();
    const write = jest.spyOn(db, "batch");
    const { registry, order } = await storePendingOrder();
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();

    await storage.close();
    await storage.open();
    const read = jest.spyOn(storage.getDB(), "getMany");
    const restored = await load();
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

    const publicOrders = await dump();
    expect(publicOrders).toContain(attempt.uid);
    expect(publicOrders).not.toContain('"signature"');
    expect(registry.stringifyOrders()).not.toContain(attempt.payload.signature);
    expect(await db.get("CONDITIONAL_ORDER_REGISTRY_1")).not.toContain(
      '"signature"'
    );
    expect(await db.get(payloadKey)).toContain(attempt.payload.signature);

    order.aave = {
      attempt: { ...attempt, state: "accepted", payload: undefined },
    };
    await registry.write();
    expect(await db.getMany([payloadKey])).toEqual([undefined]);
  });

  it("rejects incomplete private retry data on startup", async () => {
    const db = storage.getDB();
    const { registry } = await storePendingOrder();
    await put(
      payloadKey,
      JSON.stringify({
        [attempt.uid]: { ...attempt.payload, validTo: validTo + 1 },
      })
    );
    await expect(load()).rejects.toThrow("Invalid or missing signed payload");

    await db.del(payloadKey);
    await expect(load()).rejects.toThrow("Invalid or missing signed payload");

    await put(payloadKey, "{");
    expect(await dump()).toContain(attempt.uid);
    await expect(load()).rejects.toThrow(SyntaxError);

    registry.ownerOrders.clear();
    await registry.write();
    await put(payloadKey, JSON.stringify({ [attempt.uid]: attempt.payload }));
    await expect(load()).rejects.toThrow("without a pending order");
  });

  it.each([
    ["LAST_PROCESSED_BLOCK_1", '{"number":42}'],
    ["CONDITIONAL_ORDER_REGISTRY_VERSION_1", "2"],
  ])("rejects %s without its orders", async (key, value) => {
    await put(key, value);
    await expect(load()).rejects.toThrow("Missing order registry");
    await expect(dump()).rejects.toThrow("Missing order registry");
  });

  it("restores pre-versioned orders with their checkpoint", async () => {
    setGlobalAdapter(
      new EthersV5Adapter({ provider: new providers.StaticJsonRpcProvider() })
    );
    const owner = constants.AddressZero;
    const params = {
      handler: owner,
      salt: constants.HashZero,
      staticInput: "0x",
    };
    const orders = {
      dataType: "Set",
      value: [{ params, orders: { dataType: "Map", value: [] } }],
    };
    const block = { number: 42, hash: "0x42", timestamp: NOW };
    const backup = { dataType: "Map", value: [[owner, orders]] };
    await put("CONDITIONAL_ORDER_REGISTRY_1", JSON.stringify(backup));
    await put("LAST_PROCESSED_BLOCK_1", JSON.stringify(block));

    const read = jest.spyOn(storage.getDB(), "getMany");
    const registry = await load();
    expect(read).toHaveBeenCalledWith(
      expect.arrayContaining([
        "CONDITIONAL_ORDER_REGISTRY_1",
        "LAST_PROCESSED_BLOCK_1",
      ])
    );
    read.mockRestore();
    const id = SdkOrder.leafToId(params);
    expect(registry.lastProcessedBlock).toEqual(block);
    expect(registry.ownerOrders.get(owner)).toEqual(
      new Set([{ id, params, orders: new Map() }])
    );
    expect(await dump()).toContain(id);
  });

  it.each([
    ["LAST_NOTIFIED_ERROR_1", "invalid", "Invalid last notified error"],
    ["LAST_PROCESSED_BLOCK_1", "{}", "Invalid saved block"],
  ])("rejects corrupt %s during startup", async (key, value, message) => {
    const registry = await load();
    await registry.write();
    await put(key, value);
    await expect(load()).rejects.toThrow(message);
  });
});
