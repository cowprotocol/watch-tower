import { constants, providers } from "ethers";
import { ComposableCoW__factory, ContextOptions, Registry } from "../types";
import { initLogging } from "../utils";
import { ChainContext } from "./chain";
import type { DBService } from "./storage";

beforeAll(() => initLogging({ logLevel: "ERROR" }));
afterEach(() => jest.restoreAllMocks());

const rpc = "https://example.invalid/v3/AbC123?token=XyZ";

async function start() {
  jest
    .spyOn(providers.JsonRpcProvider.prototype, "detectNetwork")
    .mockResolvedValue({ chainId: 1, name: "homestead" });
  const storage = {} as DBService;
  const registry = new Registry(new Map(), storage, "1", null, null);
  jest.spyOn(Registry, "load").mockResolvedValue(registry);
  return ChainContext.init(
    {
      rpc,
      deploymentBlock: 99,
      pageSize: 2,
      processEveryNumBlocks: 101,
      filterPolicy: { defaultAction: "ACCEPT" },
    } as ContextOptions,
    storage
  );
}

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
  // Only the order of the checkpoints matters here.
  provider.getTransactionReceipt = jest.fn().mockResolvedValue(null);
  const saved: number[] = [];
  jest.spyOn(registry, "write").mockImplementation(async () => {
    saved.push(registry.lastProcessedBlock!.number);
  });
  await context.warmUp(true);
  // The last write marks the end of the page.
  expect(saved).toEqual([99, 100, 100]);
});
