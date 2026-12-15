import { AttemptState, type AaveOrderAttempt } from "../aave/types";
import { pendingAttempt } from "../aave/fixtures/attempt";
import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { PollResultCode } from "@cowprotocol/sdk-composable";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { ethers, providers } from "ethers";

import { ChainContext } from "../../services/chain";
import { ComposableCoW__factory, ConditionalOrder } from "../../types";
import { initLogging } from "../../utils";
import { AaveRegistration } from "../aave/registration";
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

function fixture() {
  const registry = {
    ownerOrders: new Map<string, Set<ConditionalOrder>>(),
    network: "1",
    write: jest.fn(),
  };
  const context = {
    registry,
    chainId: 1,
    aaveProtectionHandler: params.handler,
    contract: { address: emitter },
    filterPolicy: new FilterPolicy({
      defaultAction: "ACCEPT",
      owners: { [owner]: "ACCEPT" },
    }),
  } as unknown as ChainContext;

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

it("only accepts a direct rule from the configured emitter and an explicitly allowed Protector", async () => {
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
  checkRuleEdit
);

async function checkRuleEdit(
  state: AttemptState.Accepted | AttemptState.Pending
) {
  const { registry, register } = fixture();
  // Another contract already registered a rule with the same parameters.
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
  if (!standing) throw new Error("Missing registered rule");
  expect(standing.orders).toEqual(new Map());
  const pending = pendingAttempt(ethers.utils.id("order"), 400);
  const attempt: AaveOrderAttempt =
    state === AttemptState.Pending
      ? pending
      : { ...pending, state, payload: undefined };
  standing.aave = { attempt, currentMarket: emitter };
  standing.pollResult = {
    lastExecutionTimestamp: 10,
    blockNumber: 12,
    result: { result: PollResultCode.TRY_NEXT_BLOCK, reason: "old rule" },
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

it("tracks each configured Protector independently and keeps ordinary duplicate handling", async () => {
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
