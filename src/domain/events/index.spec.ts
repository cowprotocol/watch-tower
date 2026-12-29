import { AttemptState, type AaveOrderAttempt } from "../aave/types";
import { pendingAttempt } from "../aave/fixtures/attempt";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { PollResultCode } from "@cowprotocol/sdk-composable";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { ethers, providers } from "ethers";

import { ChainContext } from "../../services/chain";
import { ComposableCoW__factory, ConditionalOrder } from "../../types";
import { initLogging, metrics } from "../../utils";
import { AaveRegistration } from "../aave/registration";
import { checkForAndPlaceOrder } from "../polling";
import { FilterPolicy } from "../polling/filtering/policy";
import { processNewOrderEvent } from ".";

initLogging({ logLevel: "ERROR" });
setGlobalAdapter(
  new EthersV5Adapter({ provider: new providers.StaticJsonRpcProvider() })
);

const abi = ComposableCoW__factory.createInterface();
const owner = ethers.utils.getAddress("0x" + "ab".repeat(20));
const emitter = ethers.utils.getAddress("0x" + "ef".repeat(20));
const params = {
  handler: ethers.utils.getAddress("0x" + "cd".repeat(20)),
  salt: ethers.constants.HashZero,
  staticInput: "0x",
};

/** Creates an empty registry and a chain where only one Protector has an explicit `ACCEPT` entry. */
function fixture() {
  const registry = {
    ownerOrders: new Map<string, Set<ConditionalOrder>>(),
    network: "1",
    write: jest.fn(),
    prune: () => 0,
  };
  const context = {
    registry,
    chainId: 1,
    orderHandler: { address: params.handler, registration: AaveRegistration },
    contract: { address: emitter },
    filterPolicy: new FilterPolicy({
      defaultAction: "ACCEPT",
      owners: { [owner]: "ACCEPT" },
    }),
  } as unknown as ChainContext;

  /** Sends a registration event to Watchtower. Reusing `tx` replays the same event. */
  async function register({
    address = emitter,
    protector = owner,
    input = params,
    tx = "original",
  } = {}) {
    await processNewOrderEvent(context, {
      ...abi.encodeEventLog("ConditionalOrderCreated", [protector, input]),
      address,
      blockNumber: 12,
      transactionHash: ethers.utils.id(tx),
    } as providers.Log);
  }

  return { registry, context, register };
}

it("times a registration through a failed registry write and counts the error once", async () => {
  const { register, registry } = fixture();
  const duration = metrics.addContractsRunDurationSeconds;
  const runs = metrics.addContractRunsTotal;
  const errors = metrics.addContractsErrorsTotal;
  for (const metric of [duration, runs, errors]) metric.reset();
  registry.write.mockImplementationOnce(async () => {
    // The registration is still in progress until this write finishes.
    expect((await duration.get()).values).toHaveLength(0);
    throw Error("write failed");
  });
  await expect(register()).rejects.toThrow("write failed");
  const { name, values } = await duration.get();
  expect(values.find((v) => v.metricName === name + "_count")?.value).toBe(1);
  for (const metric of [runs, errors])
    expect((await metric.get()).values[0].value).toBe(1);
});

it("accepts only a selected Protector registering directly through the configured ComposableCoW", async () => {
  const { context, register, registry } = fixture();
  await register({ address: owner });
  await register({ protector: emitter });
  await register({ input: { ...params, salt: ethers.utils.id("other") } });
  await register({ input: { ...params, staticInput: "0x00" } });

  expect(registry.write).not.toHaveBeenCalled();
  expect(
    AaveRegistration.isValid(context, owner, {
      params,
      composableCow: emitter,
      proof: { merkleRoot: ethers.constants.HashZero, path: [] },
    })
  ).toBe(false);
});

it.each([AttemptState.Accepted, AttemptState.Pending] as const)(
  "resets the schedule and keeps the %s order after an edit",
  checkRegistrationUpdate
);

/** Checks that an edit clears the poll schedule and preserves the pending or accepted repayment. */
async function checkRegistrationUpdate(
  state: AttemptState.Accepted | AttemptState.Pending
) {
  const { registry, register } = fixture();
  // The parameters match, but another contract emitted this registration. It must stay separate.
  const foreign = {
    params,
    composableCow: owner,
    proof: null,
  } as ConditionalOrder;
  const orders = new Set([foreign]);
  registry.ownerOrders.set(owner, orders);

  await register();
  await register();
  expect(registry.write).toHaveBeenCalledTimes(1);
  const standing = [...orders].find((order) => order.composableCow === emitter);
  if (!standing) throw new Error("Missing Protector registration");
  expect(standing.orders).toEqual(new Map());
  const pending = pendingAttempt(ethers.utils.id("order"), 400);
  const attempt: AaveOrderAttempt =
    state === AttemptState.Pending
      ? pending
      : { ...pending, state, payload: undefined };
  standing.aave = { attempt, currentMarket: emitter, nextPair: 3 };
  standing.pollResult = {
    lastExecutionTimestamp: 10,
    blockNumber: 12,
    result: {
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason: "previous registration",
    },
  };

  await register();
  expect(standing.pollResult?.blockNumber).toBe(12);
  await register({ tx: "edited" });
  expect(standing.tx).toBe(ethers.utils.id("edited"));
  expect(standing.pollResult).toBeUndefined();
  expect(standing.aave).toEqual({ attempt });
  expect(orders.size).toBe(2);
  expect(registry.write).toHaveBeenCalledTimes(2);
}

it("tracks two Protectors separately and ignores a duplicate order from another handler", async () => {
  const { context, register, registry } = fixture();
  Object.assign(context, { addresses: [owner, emitter] });
  await register();
  await register({ protector: emitter });

  const ordinary = { ...params, handler: emitter };
  await register({ input: ordinary });
  await register({ input: ordinary, tx: "edited" });

  expect(registry.ownerOrders.get(emitter)?.size).toBe(1);
  expect(registry.ownerOrders.get(owner)?.size).toBe(2);
  expect(registry.write).toHaveBeenCalledTimes(3);
});

it.each(["DROP", "SKIP"] as const)(
  "honors the selected owner with default %s and a dropped edit",
  async (defaultAction) => {
    const { context, register, registry } = fixture();
    const poll = jest
      .fn()
      .mockResolvedValue({ result: PollResultCode.TRY_NEXT_BLOCK });
    Object.assign(context, {
      orderHandler: { ...context.orderHandler, poll },
      addresses: [owner],
      filterPolicy: new FilterPolicy({
        defaultAction,
        owners: { [emitter]: "ACCEPT" },
        transactions: { [ethers.utils.id("dropped")]: "DROP" },
      }),
    });
    const block = { number: 12, timestamp: 100 } as providers.Block;
    await register();
    await checkForAndPlaceOrder(context, block);
    expect(poll).toHaveBeenCalledTimes(1);
    await register({ tx: "dropped" });
    expect(Array.from(registry.ownerOrders.get(owner) ?? [])).toMatchObject([
      { tx: ethers.utils.id("dropped") },
    ]);
    await checkForAndPlaceOrder(context, block);
    expect(poll).toHaveBeenCalledTimes(1);
    await register({ tx: "accepted" });
    await checkForAndPlaceOrder(context, block);
    expect(poll).toHaveBeenCalledTimes(2);
  }
);
