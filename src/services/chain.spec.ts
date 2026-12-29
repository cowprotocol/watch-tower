import { AaveRegistration } from "../domain/aave/registration";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { constants, providers, utils } from "ethers";
import { ComposableCoW__factory } from "../types";
import { initLogging } from "../utils";
import {
  ChainContext,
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
): providers.Block =>
  ({ number, hash, parentHash, timestamp: number } as providers.Block);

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

const owner = "0x1234567890abcdef1234567890abcdef12345678";
const abi = ComposableCoW__factory.createInterface();
/** Builds a `ConditionalOrderCreated` log for the given block and Protector. */
function registration(blockNumber: number, protector = owner) {
  return {
    ...abi.encodeEventLog("ConditionalOrderCreated", [
      protector,
      [constants.AddressZero, constants.HashZero, "0x"],
    ]),
    address: constants.AddressZero,
    blockNumber,
    transactionHash: constants.HashZero,
  } as providers.Log;
}

it("filters decoded owners regardless of address case", async () => {
  const provider = new providers.StaticJsonRpcProvider();
  const selected = registration(100);
  jest
    .spyOn(provider, "getLogs")
    .mockResolvedValue([selected, registration(100, constants.AddressZero)]);
  const logger = { error: jest.fn() };
  const context = { provider, chainId: 1, addresses: [owner] };
  expect(await pollContractForEvents(100, 100, context, logger)).toEqual([
    selected,
  ]);
  expect(logger.error).not.toHaveBeenCalled();
});

it("checks owners after backfilling blocks 99 and 100 and replacing block 100", async () => {
  initLogging({ logLevel: "ERROR" });
  jest.useFakeTimers({ doNotFake: ["performance", "setImmediate"] });
  try {
    const provider = new providers.StaticJsonRpcProvider();
    setGlobalAdapter(new EthersV5Adapter({ provider }));
    const on = jest.spyOn(provider, "on").mockReturnThis();
    const getBlock = jest
      .spyOn(provider, "getBlock")
      .mockImplementation(async (tag) =>
        block(tag === "latest" ? 100 : Number(tag), "old")
      );
    const logs = jest
      .spyOn(provider, "getLogs")
      .mockResolvedValue([registration(100), registration(99)]);
    // Historical logs can arrive before receipts are available from the RPC.
    const receipt = jest.fn().mockResolvedValue(null);
    provider.getTransactionReceipt = receipt;
    const checkpoints: number[] = [];
    const registry = {
      ownerOrders: new Map(),
      network: "1",
      lastProcessedBlock: block(98, "old"),
      write: async () => {
        checkpoints.push(registry.lastProcessedBlock.number);
      },
    };
    const context = Object.assign(Object.create(ChainContext.prototype), {
      provider,
      registry,
      chainId: 1,
      pageSize: 2,
      processEveryNumBlocks: 101,
      addresses: [owner],
      contract: { address: constants.AddressZero },
      orderHandler: {
        address: constants.AddressZero,
        registration: AaveRegistration,
      },
    });
    // warmUp keeps running after startup. The test only needs the block listener to be ready.
    void context.warmUp();
    await new Promise((resolve) => setImmediate(resolve));
    // Block 100 contains an event and ends the page, so Watchtower saves it twice.
    expect(checkpoints).toEqual([98, 99, 100, 100]);

    // Both owners registered in the replacement block. Only the owner selected by `--only-owner` should appear in the registry.
    getBlock.mockResolvedValue(block(100, "new"));
    logs.mockResolvedValue([
      registration(100),
      registration(100, constants.AddressZero),
    ]);
    receipt.mockClear().mockResolvedValue({} as providers.TransactionReceipt);
    const [event, notify] = on.mock.calls[0];
    expect(event).toBe("block");
    notify(100);
    await new Promise((resolve) => setImmediate(resolve));
    expect(receipt).not.toHaveBeenCalled();
    expect([...registry.ownerOrders.keys()]).toEqual([utils.getAddress(owner)]);
    expect(registry.lastProcessedBlock.hash).toBe("new");
  } finally {
    jest.useRealTimers();
  }
});
