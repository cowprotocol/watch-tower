import { constants, providers } from "ethers";
import { ComposableCoW__factory, ContextOptions, Registry } from "../types";
import { initLogging } from "../utils";
import { ChainContext, RPC_TIMEOUT_MS } from "./chain";
import type { DBService } from "./storage";

jest.mock("ethers", () => {
  const ethers = jest.requireActual("ethers");
  return {
    ...ethers,
    providers: { ...ethers.providers, WebSocketProvider: jest.fn() },
  };
});

beforeAll(() => initLogging({ logLevel: "ERROR" }));
afterEach(() => {
  ChainContext.chains = {};
  jest.restoreAllMocks();
});

const rpc = "https://example.invalid/v3/AbC123?token=XyZ";

async function start(url = rpc, pageSize = 2) {
  jest
    .spyOn(providers.JsonRpcProvider.prototype, "detectNetwork")
    .mockResolvedValue({ chainId: 1, name: "homestead" });
  const storage = {} as DBService;
  const registry = new Registry(new Map(), storage, "1", null, null);
  jest.spyOn(Registry, "load").mockResolvedValue(registry);
  return ChainContext.init(
    {
      rpc: url,
      deploymentBlock: 99,
      pageSize,
      processEveryNumBlocks: 101,
      filterPolicy: { defaultAction: "ACCEPT" },
    } as ContextOptions,
    storage
  );
}

it("preserves the case of the RPC path and query string", async () => {
  const { provider } = await start();
  expect((provider as providers.JsonRpcProvider).connection.url).toBe(rpc);
});

it("selects WebSockets without changing the URL", async () => {
  const url = "WSS://example.invalid/AbC123?token=XyZ";
  const socket = jest.mocked(providers.WebSocketProvider);
  const provider = new providers.StaticJsonRpcProvider(undefined, 1);
  socket.mockImplementationOnce(() => provider as providers.WebSocketProvider);
  const context = await start(url);
  expect(context.provider).toBe(provider);
  expect(socket).toHaveBeenCalledWith(url);
});

it("replays block 99 before 100 even when the RPC returns logs in reverse order", async () => {
  const context = await start();
  const { provider, registry } = context;
  const abi = ComposableCoW__factory.createInterface();
  const event = abi.encodeEventLog("ConditionalOrderCreated", [
    constants.AddressZero,
    [constants.AddressZero, constants.HashZero, "0x"],
  ]);
  jest.spyOn(provider, "getLogs").mockResolvedValue(
    [100, 99].map(
      (blockNumber) =>
        ({
          ...event,
          address: constants.AddressZero,
          blockNumber,
          transactionHash: constants.HashZero,
        } as providers.Log)
    )
  );
  jest.spyOn(provider, "getBlock").mockImplementation(
    async (tag) =>
      ({
        number: tag === "latest" ? 100 : Number(tag),
        timestamp: 1,
        hash: constants.HashZero,
      } as providers.Block)
  );
  provider.getTransactionReceipt = jest.fn().mockResolvedValue(null);
  const saved: number[] = [];
  const write = jest.spyOn(registry, "write").mockImplementation(async () => {
    if (registry.lastProcessedBlock)
      saved.push(registry.lastProcessedBlock.number);
  });
  write.mockRejectedValueOnce(Error("registration write failed"));
  await expect(context.warmUp(true)).rejects.toThrow(
    "registration write failed"
  );
  expect(registry.lastProcessedBlock).toBeNull();
  write.mockRejectedValueOnce(Error("checkpoint write failed"));
  await expect(context.warmUp(true)).rejects.toThrow("checkpoint write failed");
  expect(registry.lastProcessedBlock).toBeNull();
  await context.warmUp(true);
  // The last write marks the end of the page.
  expect(saved).toEqual([99, 100, 100]);
  expect(registry.numOrders).toBe(1);
  expect(provider.getTransactionReceipt).not.toHaveBeenCalled();
});

it("scans through a moving tip with unbounded pages and rejects a tip behind the checkpoint", async () => {
  const context = await start(rpc, 0);
  const { provider, registry } = context;
  const block = (number: number) =>
    ({
      number,
      hash: constants.HashZero,
      timestamp: number,
    } as providers.Block);
  let latest = 99;
  const getBlock = jest
    .spyOn(provider, "getBlock")
    .mockImplementation(async (tag) =>
      block(tag === "latest" ? latest : Number(tag))
    );
  const logs = jest.spyOn(provider, "getLogs").mockImplementation(async () => {
    latest = 100;
    return [];
  });
  jest.spyOn(registry, "write").mockResolvedValue();
  await context.warmUp(true);
  expect(
    logs.mock.calls.map(([range]) => [range.fromBlock, range.toBlock])
  ).toEqual([
    [99, 99],
    [100, 100],
  ]);
  expect(registry.lastProcessedBlock?.number).toBe(100);

  getBlock.mockResolvedValue(block(99));
  await expect(context.warmUp(true)).rejects.toThrow(
    "behind the saved checkpoint"
  );
  expect(logs).toHaveBeenCalledTimes(2);
});

it("rejects a second watcher for a resolved chain ID", async () => {
  const first = await start();
  await expect(start()).rejects.toThrow(
    "Duplicate network configuration for chain 1"
  );
  expect(ChainContext.chains[1]).toBe(first);
});

it("closes a stalled discovery socket and recovers on a fresh connection", async () => {
  jest.useFakeTimers({ doNotFake: ["performance", "setImmediate"] });
  try {
    const socket = { close: jest.fn() };
    const good = new providers.StaticJsonRpcProvider(undefined, 1);
    jest
      .mocked(providers.WebSocketProvider)
      .mockImplementationOnce(function (this: providers.WebSocketProvider) {
        return Object.assign(this, {
          websocket: socket,
          getNetwork: () => new Promise(() => undefined),
        });
      })
      .mockImplementationOnce(() => good as providers.WebSocketProvider);
    const initializing = start("wss://example.invalid");
    jest.advanceTimersByTime(RPC_TIMEOUT_MS);
    await new Promise((resolve) => setImmediate(resolve));
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(Registry.load).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    const context = await initializing;
    expect(context.provider).toBe(good);
    expect(Registry.load).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
