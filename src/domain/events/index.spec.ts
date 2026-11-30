import { setGlobalAdapter } from "@cowprotocol/cow-sdk";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { ethers, providers } from "ethers";

import { ChainContext } from "../../services/chain";
import { ComposableCoW__factory, ConditionalOrder } from "../../types";
import { initLogging } from "../../utils";
import { processNewOrderEvent } from ".";

initLogging({ logLevel: "ERROR" });
setGlobalAdapter(
  new EthersV5Adapter({ provider: new providers.StaticJsonRpcProvider() })
);

const abi = ComposableCoW__factory.createInterface();
const owner = "0xabcd111111111111111111111111111111111111";
const contract = "0xabcd444444444444444444444444444444444444";
const handler = "0xabcd222222222222222222222222222222222222";
const params = {
  handler,
  salt: ethers.utils.id("first"),
  staticInput: "0x1234",
};

function log(
  name: "ConditionalOrderCreated" | "MerkleRootSet",
  args: unknown[]
) {
  return {
    ...abi.encodeEventLog(name, args),
    address: contract,
    blockNumber: 12,
    blockHash: ethers.utils.id("block"),
    transactionIndex: 0,
    transactionHash: ethers.utils.id("transaction"),
    logIndex: 0,
    removed: false,
  } as providers.Log;
}

function context() {
  const ownerOrders = new Map();
  const write = jest.fn();
  const chain = {
    chainId: 1,
    registry: { network: "1", ownerOrders, write },
  } as unknown as ChainContext;
  return { chain, ownerOrders, write };
}

it("normalizes decoded addresses and preserves existing registry entries", async () => {
  const { chain, ownerOrders, write } = context();
  const existing = { params: { ...params, salt: ethers.utils.id("saved") } };
  const ownerKey = ethers.utils.getAddress(owner);
  ownerOrders.set(ownerKey, new Set([existing]));
  const event = log("ConditionalOrderCreated", [owner, params]);

  await processNewOrderEvent(chain, event);
  await processNewOrderEvent(chain, event);
  await processNewOrderEvent(chain, {
    ...event,
    address: "0xabcd555555555555555555555555555555555555",
  });

  expect([...ownerOrders.keys()]).toEqual([ownerKey]);
  expect([...ownerOrders.get(ownerKey)]).toEqual([
    existing,
    expect.objectContaining({
      params: { ...params, handler: ethers.utils.getAddress(handler) },
      proof: null,
      composableCow: ethers.utils.getAddress(contract),
    }),
    expect.objectContaining({
      params: { ...params, handler: ethers.utils.getAddress(handler) },
      composableCow: ethers.utils.getAddress(
        "0xabcd555555555555555555555555555555555555"
      ),
    }),
  ]);
  expect(write).toHaveBeenCalledTimes(2);
});

it("registers Merkle orders, skips duplicates, and keeps other contracts' roots", async () => {
  const { chain, ownerOrders, write } = context();
  const root = ethers.utils.id("root");
  const otherRoot = ethers.utils.id("other root");
  const otherContract = "0xabcd555555555555555555555555555555555555";
  const order = (salt: string) =>
    ethers.utils.defaultAbiCoder.encode(
      ["bytes32[]", "tuple(address handler, bytes32 salt, bytes staticInput)"],
      [[], { ...params, salt }]
    );
  const proofData = ethers.utils.defaultAbiCoder.encode(
    ["bytes[]"],
    [[order(params.salt), order(ethers.utils.id("second")), order(params.salt)]]
  );

  await processNewOrderEvent(
    chain,
    log("MerkleRootSet", [owner, root, { location: 1, data: proofData }])
  );
  await processNewOrderEvent(chain, {
    ...log("MerkleRootSet", [
      owner,
      otherRoot,
      { location: 1, data: proofData },
    ]),
    address: otherContract,
  });

  const orders = [
    ...ownerOrders.get(ethers.utils.getAddress(owner)),
  ] as ConditionalOrder[];
  expect(
    orders.map(({ composableCow, proof }) => [composableCow, proof?.merkleRoot])
  ).toEqual([
    [ethers.utils.getAddress(contract), root],
    [ethers.utils.getAddress(contract), root],
    [ethers.utils.getAddress(otherContract), otherRoot],
    [ethers.utils.getAddress(otherContract), otherRoot],
  ]);
  expect(write).toHaveBeenCalledTimes(2);
});
