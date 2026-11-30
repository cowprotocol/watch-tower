import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { ConditionalOrder as ConditionalOrderSdk } from "@cowprotocol/sdk-composable";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { providers, utils } from "ethers";
import * as polling from "../domain/polling";
import {
  ComposableCoW__factory,
  ConditionalOrder,
  OrderStatus,
} from "../types";
import { initLogging } from "../utils";
import {
  ChainContext,
  ChainSync,
  RPC_TIMEOUT_MS,
  WARM_UP_RPC_TIMEOUT_MS,
  isReorg,
  pollContractForEvents,
  watchdogSyncState,
} from "./chain";

initLogging({ logLevel: "ERROR" });

const block = (
  number: number,
  hash: string,
  parentHash = ""
): providers.Block =>
  ({ number, hash, parentHash, timestamp: number * 12 } as providers.Block);

describe("isReorg", () => {
  const provider = {
    getBlock: jest.fn(),
  } as unknown as providers.Provider;

  beforeEach(() => jest.clearAllMocks());

  it("accepts a consecutive block with the expected parent", async () => {
    await expect(
      isReorg(provider, block(10, "old"), block(11, "new", "old"))
    ).resolves.toBe(false);
  });

  it("detects a consecutive block with a different parent", async () => {
    await expect(
      isReorg(provider, block(10, "old"), block(11, "new", "fork"))
    ).resolves.toBe(true);
  });

  it("detects a lower replacement head", async () => {
    provider.getBlock = jest.fn().mockResolvedValue(block(10, "fork"));

    await expect(
      isReorg(provider, block(10, "old"), block(8, "fork"))
    ).resolves.toBe(true);
    expect(provider.getBlock).toHaveBeenCalledWith(10);
  });

  it("accepts a delayed lower block when the previous block remains canonical", async () => {
    provider.getBlock = jest.fn().mockResolvedValue(block(10, "old"));

    await expect(
      isReorg(provider, block(10, "old"), block(8, "canonical"))
    ).resolves.toBe(false);
  });

  it("accepts a block gap when the previous block remains canonical", async () => {
    provider.getBlock = jest.fn().mockResolvedValue(block(10, "old"));

    await expect(
      isReorg(provider, block(10, "old"), block(13, "new"))
    ).resolves.toBe(false);
    expect(provider.getBlock).toHaveBeenCalledWith(10);
  });

  it("detects a block gap when the previous block is no longer canonical", async () => {
    provider.getBlock = jest.fn().mockResolvedValue(block(10, "fork"));

    await expect(
      isReorg(provider, block(10, "old"), block(13, "new"))
    ).resolves.toBe(true);
  });

  it("propagates gap verification errors to the subscription handler", async () => {
    provider.getBlock = jest.fn().mockRejectedValue(new Error("RPC failed"));

    await expect(
      isReorg(provider, block(10, "old"), block(13, "new"))
    ).rejects.toThrow("RPC failed");
  });
});

const owner = utils.getAddress("0xabcd111111111111111111111111111111111111");
const handler = "0x2222222222222222222222222222222222222222";
const registrationLog: providers.Log = {
  address: "0x4444444444444444444444444444444444444444",
  blockNumber: 12,
  blockHash: utils.id("block"),
  transactionIndex: 0,
  transactionHash: utils.id("arm"),
  logIndex: 0,
  removed: false,
  ...ComposableCoW__factory.createInterface().encodeEventLog(
    "ConditionalOrderCreated",
    [owner, { handler, salt: utils.id("test rule"), staticInput: "0x1234" }]
  ),
};

it("filters owner topics at the RPC and returns the original registration log", async () => {
  const provider = new providers.JsonRpcProvider();
  const merkleLog = {
    ...registrationLog,
    transactionHash: utils.id("merkle"),
    ...ComposableCoW__factory.createInterface().encodeEventLog(
      "MerkleRootSet",
      [owner, utils.id("root"), { location: 0, data: "0x" }]
    ),
  };
  const getLogs = jest.spyOn(provider, "getLogs").mockResolvedValue([
    registrationLog,
    merkleLog,
    { ...registrationLog, removed: true },
    {
      ...registrationLog,
      topics: [registrationLog.topics[0], utils.hexZeroPad(handler, 32)],
    },
  ]);
  const addresses = [owner.toLowerCase()];

  await expect(
    pollContractForEvents(10, 12, { provider, addresses })
  ).resolves.toEqual([registrationLog, merkleLog]);
  expect(getLogs).toHaveBeenCalledWith({
    fromBlock: 10,
    toBlock: 12,
    topics: [
      [registrationLog.topics[0], merkleLog.topics[0]],
      [utils.hexZeroPad(addresses[0], 32)],
    ],
  });
  await expect(
    pollContractForEvents(10, 12, { provider, addresses: [] })
  ).resolves.toEqual([]);
  expect(getLogs).toHaveBeenCalledTimes(1);
});

describe("warm-up registrations", () => {
  const savedOrder = (salt: string): ConditionalOrder => {
    const params = {
      handler: utils.getAddress(handler),
      salt,
      staticInput: "0x1234",
    };
    return {
      id: ConditionalOrderSdk.leafToId(params),
      tx: utils.id("old fork"),
      params,
      proof: null,
      orders: new Map(),
      composableCow: utils.getAddress(registrationLog.address),
    };
  };

  function context(
    head: providers.Block,
    lastProcessedBlock = block(10, "canonical", "parent"),
    provider: object = {}
  ) {
    return Object.assign(Object.create(ChainContext.prototype), {
      provider: Object.assign(new providers.StaticJsonRpcProvider(), {
        getBlock: jest.fn(async (tag) =>
          tag === lastProcessedBlock.number ? lastProcessedBlock : head
        ),
        getLogs: jest.fn().mockResolvedValue([]),
        ...provider,
      }),
      chainId: 1,
      deploymentBlock: 8,
      pageSize: 0,
      processEveryNumBlocks: 1,
      sync: ChainSync.SYNCING,
      registry: {
        network: "1",
        ownerOrders: new Map(),
        lastNotifiedError: null,
        lastProcessedBlock,
        write: jest.fn(),
      },
    }) as ChainContext;
  }

  beforeEach(() => {
    setGlobalAdapter(
      new EthersV5Adapter({ provider: new providers.StaticJsonRpcProvider() })
    );
    jest.spyOn(polling, "checkForAndPlaceOrder").mockResolvedValue(undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("indexes each live catch-up page and polls only at the head cadence", async () => {
    const at = (n: number) => block(n, `block-${n}`, `block-${n - 1}`);
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const on = jest.fn();
    const getLogs = jest.fn().mockResolvedValue([]);
    const getBlock = jest.fn(async (tag) => at(tag === "latest" ? 10 : tag));
    const chain = context(at(10), at(10), { getBlock, getLogs, on });
    Object.assign(chain, { pageSize: 1, processEveryNumBlocks: 2 });
    jest.useFakeTimers({ doNotFake: ["performance", "setImmediate"] });

    try {
      void chain.warmUp();
      await flush();
      const [, receiveBlock] = on.mock.calls[0];
      jest.mocked(polling.checkForAndPlaceOrder).mockClear();
      receiveBlock(13);
      await flush();

      expect(
        getLogs.mock.calls.map(([range]) => [range.fromBlock, range.toBlock])
      ).toEqual([
        [11, 11],
        [12, 12],
        [13, 13],
      ]);
      expect(chain.registry.lastProcessedBlock?.number).toBe(13);
      expect(getBlock.mock.calls.filter(([tag]) => tag === 13)).toHaveLength(2);
      expect(polling.checkForAndPlaceOrder).not.toHaveBeenCalled();

      receiveBlock(14);
      await flush();
      expect(polling.checkForAndPlaceOrder).toHaveBeenCalledTimes(1);
      expect(polling.checkForAndPlaceOrder).toHaveBeenCalledWith(chain, at(14));
      expect(getBlock.mock.calls.filter(([tag]) => tag === 14)).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps the old registry and checkpoint when saving a replay fails", async () => {
    const previous = block(10, "old", "shared-9");
    const ancestor = block(9, "shared-9", "shared-8");
    const head = block(11, "tip", "new-10");
    const chain = context(head, previous, {
      getBlock: jest.fn(async (id: string | number) => {
        if (id === "old") return previous;
        if (id === "shared-9" || id === 9) return ancestor;
        if (id === 10) return block(10, "new-10", "shared-9");
        return head;
      }),
    });
    const oldOrder = savedOrder(utils.id("old rule"));
    const oldOrders = new Map([[owner, new Set([oldOrder])]]);
    chain.registry.ownerOrders = oldOrders;
    jest
      .spyOn(chain.registry, "write")
      .mockRejectedValueOnce(new Error("storage unavailable"));

    await expect(chain.warmUp(true)).rejects.toThrow("storage unavailable");
    expect(chain.registry.lastProcessedBlock).toBe(previous);
    expect(chain.registry.ownerOrders).toBe(oldOrders);
    expect(chain.registry.ownerOrders.get(owner)).toEqual(new Set([oldOrder]));
    expect(chain.registry.write).toHaveBeenCalledTimes(1);
    expect(polling.checkForAndPlaceOrder).not.toHaveBeenCalled();
  });

  it("replays canonical rules and keeps matching pending state after a reorg between pages", async () => {
    const at = (fork: string, n: number) =>
      block(n, `${fork}-${n}`, n === 11 ? "shared-10" : `${fork}-${n - 1}`);
    let replaced = false;
    const matching = savedOrder(utils.id("test rule"));
    const stale = savedOrder(utils.id("stale rule"));
    const uid = utils.id("pending uid");
    matching.orders.set(uid, OrderStatus.SUBMITTED);
    matching.aaveOrderAttempt = {
      uid,
      validTo: 12345,
      state: "pending",
      payload: {} as NonNullable<
        ConditionalOrder["aaveOrderAttempt"]
      >["payload"],
    };
    matching.createdAtEpoch = 123;
    const lastPoll = {
      lastExecutionTimestamp: 123,
      blockNumber: 10,
      result: {},
    } as ConditionalOrder["pollResult"];
    matching.pollResult = lastPoll;
    matching.consecutiveApiFailures = 2;
    matching.lastApiError = "timeout";
    const replacementSalt = utils.id("replacement rule");
    const replacementLog: providers.Log = {
      ...registrationLog,
      blockNumber: 13,
      transactionHash: utils.id("replacement"),
      ...ComposableCoW__factory.createInterface().encodeEventLog(
        "ConditionalOrderCreated",
        [owner, { handler, salt: replacementSalt, staticInput: "0x1234" }]
      ),
    };
    const merkleSalt = utils.id("merkle rule");
    const merkleRoot = utils.id("canonical merkle root");
    const merkleProof = utils.defaultAbiCoder.encode(
      ["bytes[]"],
      [
        [
          utils.defaultAbiCoder.encode(
            [
              "bytes32[]",
              "tuple(address handler, bytes32 salt, bytes staticInput)",
            ],
            [[], { handler, salt: merkleSalt, staticInput: "0x1234" }]
          ),
        ],
      ]
    );
    const merkleLog: providers.Log = {
      ...registrationLog,
      blockNumber: 13,
      transactionHash: utils.id("merkle replacement"),
      ...ComposableCoW__factory.createInterface().encodeEventLog(
        "MerkleRootSet",
        [owner, merkleRoot, { location: 1, data: merkleProof }]
      ),
    };
    const matchingLog = { ...registrationLog, blockNumber: 11 };
    const chain = context(at("old", 13), at("shared", 10), {
      getBlock: jest.fn(async (id: string | number) => {
        if (id === "latest") return at(replaced ? "new" : "old", 13);
        if (id === 12) replaced = true;
        if (typeof id === "string" && id.startsWith("old-")) {
          return at("old", Number(id.slice(4)));
        }
        if (typeof id === "string" && id.startsWith("shared-")) {
          return at("shared", Number(id.slice(7)));
        }
        if (typeof id === "string" && id.startsWith("new-")) {
          return at("new", Number(id.slice(4)));
        }
        const number = Number(id);
        return number <= 10
          ? at("shared", number)
          : at(replaced ? "new" : "old", number);
      }),
      getLogs: jest.fn(async ({ fromBlock, toBlock }) =>
        replaced
          ? [matchingLog, replacementLog, merkleLog].filter(
              (event) =>
                event.blockNumber >= fromBlock && event.blockNumber <= toBlock
            )
          : []
      ),
    });
    Object.assign(chain, { pageSize: 1 });
    chain.registry.ownerOrders = new Map([[owner, new Set([matching, stale])]]);

    await expect(chain.warmUp(true)).rejects.toThrow(
      "Cannot rewind registration scan from block 13: checkpoint 12 is still canonical"
    );
    expect(chain.registry.lastProcessedBlock).toMatchObject({
      number: 12,
      hash: "new-12",
    });
    await chain.warmUp(true);

    expect(
      jest
        .mocked(chain.provider.getLogs)
        .mock.calls.map(([range]) => [range.fromBlock, range.toBlock])
    ).toEqual([
      [11, 11],
      [12, 12],
      [11, 11],
      [12, 12],
      [13, 13],
      [13, 13],
    ]);
    expect(chain.registry.lastProcessedBlock).toMatchObject({
      number: 13,
      hash: "new-13",
    });
    const registered = [...(chain.registry.ownerOrders.get(owner) ?? [])];
    expect(registered.map((order) => order.params.salt)).toEqual(
      expect.arrayContaining([
        matching.params.salt,
        replacementSalt,
        merkleSalt,
      ])
    );
    const kept = registered.find(
      (order) => order.params.salt === matching.params.salt
    );
    const replacement = registered.find(
      (order) => order.params.salt === replacementSalt
    );
    const merkle = registered.find((order) => order.params.salt === merkleSalt);
    expect(kept?.orders).toBe(matching.orders);
    expect(kept?.aaveOrderAttempt).toBe(matching.aaveOrderAttempt);
    expect(kept?.createdAtEpoch).toBe(123);
    expect(kept?.pollResult).toBe(lastPoll);
    expect(kept?.consecutiveApiFailures).toBe(2);
    expect(kept?.lastApiError).toBe("timeout");
    expect(replacement?.orders.size).toBe(0);
    expect(merkle?.proof?.merkleRoot).toBe(merkleRoot);
  });
});

describe("watchdogSyncState", () => {
  const WATCHDOG_TIMEOUT = 300;

  it("reports UNKNOWN once the timeout has elapsed without a processed block", () => {
    expect(watchdogSyncState(WATCHDOG_TIMEOUT, WATCHDOG_TIMEOUT)).toBe(
      ChainSync.UNKNOWN
    );
  });

  it("recovers to IN_SYNC once blocks are being processed again", () => {
    expect(watchdogSyncState(WATCHDOG_TIMEOUT - 1, WATCHDOG_TIMEOUT)).toBe(
      ChainSync.IN_SYNC
    );
  });
});

describe("warm-up RPC bounds", () => {
  it("allows a warm-up call far longer than a block-path call", () => {
    // Warm-up pages over thousands of blocks with no watchdog running, so a
    // slow backfill must be able to finish. The block path is serialised
    // behind a watchdog and has to fail fast instead.
    expect(WARM_UP_RPC_TIMEOUT_MS).toBeGreaterThan(RPC_TIMEOUT_MS);
  });
});
