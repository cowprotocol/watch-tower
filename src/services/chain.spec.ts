import { ethers, providers } from "ethers";
import { ComposableCoW__factory } from "../types";
import {
  ChainSync,
  RPC_TIMEOUT_MS,
  WARM_UP_RPC_TIMEOUT_MS,
  getEventPollingRange,
  isReorg,
  pollContractForEvents,
  watchdogSyncState,
} from "./chain";

const block = (
  number: number,
  hash: string,
  parentHash = ""
): providers.Block => ({ number, hash, parentHash } as providers.Block);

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

describe("getEventPollingRange", () => {
  it.each([
    [10, 11, [11, 11]],
    [10, 13, [11, 13]],
    [10, 8, [8, 8]],
  ])(
    "returns the event range after block %i for incoming block %i",
    (previousBlockNumber, blockNumber, expected) => {
      expect(getEventPollingRange(previousBlockNumber, blockNumber)).toEqual(
        expected
      );
    }
  );
});

describe("pollContractForEvents", () => {
  const SAFE_A = "0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B";
  const SAFE_B = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
  const COMPOSABLE_COW = "0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74";

  const iface = ComposableCoW__factory.createInterface();
  const log = { error: jest.fn() };

  const orderCreatedLog = (owner: string, blockNumber: number) => ({
    ...iface.encodeEventLog(iface.getEvent("ConditionalOrderCreated"), [
      owner,
      [COMPOSABLE_COW, ethers.utils.hexZeroPad("0x01", 32), "0xc0de"],
    ]),
    address: COMPOSABLE_COW,
    blockNumber,
    blockHash: ethers.constants.HashZero,
    transactionHash: ethers.constants.HashZero,
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  });

  /** Poll a provider which applies the topics filter, as an RPC node does */
  const poll = (rpcLogs: providers.Log[], addresses?: string[]) => {
    const provider = new providers.JsonRpcProvider();
    jest.spyOn(provider, "getLogs").mockImplementation(async (filter) => {
      const { topics = [] } = await filter;
      return rpcLogs.filter((rpcLog) =>
        topics.every(
          (topic, i) =>
            topic === null || [topic].flat().includes(rpcLog.topics[i])
        )
      );
    });
    return pollContractForEvents(1, 10, { provider, addresses }, log);
  };

  beforeEach(() => log.error.mockClear());

  it.each([
    ["every owner when there is no filter", undefined, [SAFE_A, SAFE_B]],
    ["a checksummed owner", [SAFE_A], [SAFE_A]],
    ["a lowercase owner", [SAFE_A.toLowerCase()], [SAFE_A]],
    ["several owners", [SAFE_A, SAFE_B.toLowerCase()], [SAFE_A, SAFE_B]],
    ["no one if the owner has no orders", [COMPOSABLE_COW], []],
  ])("returns the events of %s", async (_, addresses, expected) => {
    const events = await poll(
      [orderCreatedLog(SAFE_A, 1), orderCreatedLog(SAFE_B, 2)],
      addresses
    );

    expect(events.map(({ args }) => args.owner)).toEqual(expected);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("logs and skips the events that can't be decoded", async () => {
    const events = await poll([
      { ...orderCreatedLog(SAFE_A, 1), data: "0x" },
      orderCreatedLog(SAFE_B, 2),
    ]);

    expect(events.map(({ args }) => args.owner)).toEqual([SAFE_B]);
    expect(log.error).toHaveBeenCalledTimes(1);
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
