import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { PollResultCode } from "@cowprotocol/sdk-composable";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { constants, providers, utils } from "ethers";
import type { ChainContext } from "../services/chain";
import { ComposableCoW__factory, ConditionalOrder } from "../types";
import { initLogging } from "../utils";
import { processNewOrderEvent } from "./events";
import { handlerFor, type OrderHandler } from "./handlers";
import { defineOrderState } from "./orderState";
import { checkForAndPlaceOrder } from "./polling";

const provider = new providers.StaticJsonRpcProvider(undefined, 1);
initLogging({ logLevel: "ERROR" });
setGlobalAdapter(new EthersV5Adapter({ provider }));

it("validates and refreshes a custom registration and polls the updated order", async () => {
  const address = utils.getAddress("0x" + "ab".repeat(20));
  const owner = constants.AddressZero;
  const poll = jest.fn().mockResolvedValue({
    result: PollResultCode.TRY_NEXT_BLOCK,
    reason: "test",
  });
  const registration = {
    isValid: jest.fn().mockReturnValueOnce(false).mockReturnValue(true),
    refresh: jest.fn((stored: ConditionalOrder, tx: string) => {
      stored.tx = tx;
    }),
  };
  const orderHandler: OrderHandler = {
    address: address.toLowerCase(),
    registration,
    poll,
  };
  const ownerOrders = new Map<string, Set<ConditionalOrder>>();
  const registry = {
    ownerOrders,
    network: "1",
    write: jest.fn(),
    prune: () => 0,
  };
  const context = {
    chainId: 1,
    registry,
    provider,
    orderHandler,
    dryRun: true,
  } as unknown as ChainContext;
  expect(handlerFor(context, owner)).toBeUndefined();
  const log = ComposableCoW__factory.createInterface().encodeEventLog(
    "ConditionalOrderCreated",
    [owner, [address, constants.HashZero, "0x"]]
  );
  for (const tx of ["invalid", "first", "edited", "first", "edited"]) {
    await processNewOrderEvent(context, {
      ...log,
      address: owner,
      transactionHash: utils.id(tx),
      blockNumber: 1,
      blockHash: constants.HashZero,
      logIndex: tx === "edited" ? 1 : 0,
    } as providers.Log);
  }
  expect(registry.write).toHaveBeenCalledTimes(2);
  expect(registration.refresh).toHaveBeenCalledTimes(1);
  const [rule] = Array.from(ownerOrders.get(owner) ?? []);
  expect(rule.tx).toEqual(utils.id("edited"));
  await checkForAndPlaceOrder(context, {
    number: 2,
    timestamp: 100,
  } as providers.Block);
  expect(poll).toHaveBeenCalledWith(
    expect.objectContaining({ owner, rule, blockNumber: 2 })
  );
  expect(orderHandler.previewHints?.get(rule)?.tx).toBe(rule.tx);
  expect(rule.pollResult).toBeUndefined();
  registration.isValid.mockImplementationOnce(() => {
    throw Error("invalid config");
  });
  await expect(
    processNewOrderEvent(context, {
      ...log,
      address: owner,
      transactionHash: utils.id("next"),
      blockNumber: 2,
    } as providers.Log)
  ).rejects.toThrow("invalid config");
});

it("stores private handler data separately and omits it from public output", () => {
  const restored = new Map<string, string>();
  const restore = jest.fn((_orders, saved) => {
    for (const [id, secret] of Object.entries<string>(JSON.parse(saved)))
      restored.set(id, secret);
  });
  const codec = defineOrderState<{ id: string; secret: string }, string>({
    field: "sample",
    privateKey: "sample_payloads",
    restore,
    encode: ({ id, secret }, data) => {
      if (data) data[id] = secret;
      return { id };
    },
  });
  const state = { id: "id", secret: "private" };
  const data: Record<string, string> = {};
  expect(codec.encode("other", state)).toBe(state);
  expect(codec.encode("sample", state)).toEqual({ id: "id" });
  expect(codec.encode("sample", state, data)).toEqual({ id: "id" });
  const orders = new Map();
  codec.restore(orders, JSON.stringify(data));
  expect(restore).toHaveBeenCalledWith(orders, '{"id":"private"}');
  expect(restored.get(state.id)).toBe(state.secret);
});
