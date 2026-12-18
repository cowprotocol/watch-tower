import { BigNumber, constants, type providers, utils } from "ethers";
import { GPv2Settlement__factory } from "../types";
import { GPV2SETTLEMENT } from "../utils";

/** The order ID, owner, expiry and block range for one Settlement lookup. */
type SettlementQuery = {
  provider: providers.Provider;
  rpc<T>(name: string, call: () => Promise<T>): Promise<T>;
  owner: string;
  uid: string;
  validTo: number;
  blockNumber: number;
  blockTimestamp: number;
  fromBlock: number;
  pageSize: number;
};

/** The total filled, the first matching trade, an invalidation or the next block to check. */
type SettlementResult =
  | { kind: "total"; amount: BigNumber }
  | { kind: "trade"; buyAmount: BigNumber; sellAmount: BigNumber }
  | { kind: "invalidated" }
  | { kind: "incomplete"; nextBlock: number };

/** Reads the order's fill total. If it may have been cleared or overwritten, checks up to one page of events. */
export async function readSettlement({
  provider,
  rpc,
  owner,
  uid,
  validTo,
  blockNumber,
  blockTimestamp,
  fromBlock,
  pageSize,
}: SettlementQuery): Promise<SettlementResult> {
  const settlement = GPv2Settlement__factory.connect(GPV2SETTLEMENT, provider);
  const amount = await rpc("fill status", () =>
    settlement.filledAmount(uid, { blockTag: blockNumber })
  );

  // Invalidation replaces the total with MaxUint256. After expiry, clearing the total sets it to zero.
  const invalidated = amount.eq(constants.MaxUint256);
  if (!invalidated && (!amount.isZero() || blockTimestamp <= validTo))
    return { kind: "total", amount };

  const toBlock =
    pageSize <= 0
      ? blockNumber
      : Math.min(blockNumber, fromBlock + pageSize - 1);
  if (fromBlock > toBlock) return { kind: "incomplete", nextBlock: fromBlock };

  const abi = settlement.interface;
  const tradeTopic = abi.getEventTopic("Trade");
  // Settlement indexes events by owner. The order ID is in the event data, so we still need to check each log.
  const topics = [
    [tradeTopic, abi.getEventTopic("OrderInvalidated")],
    utils.defaultAbiCoder.encode(["address"], [owner]),
  ];
  const logs = await rpc("settlement events", () =>
    provider.getLogs({ address: GPV2SETTLEMENT, topics, fromBlock, toBlock })
  );
  let foundInvalidation = false;
  for (const log of logs) {
    const event = abi.parseLog(log);
    if (event.args.orderUid.toLowerCase() !== uid.toLowerCase()) continue;
    // An invalidation can hide an earlier fill. We return the first matching trade without adding up the others.
    if (event.topic === tradeTopic)
      return {
        kind: "trade",
        buyAmount: BigNumber.from(event.args.buyAmount),
        sellAmount: BigNumber.from(event.args.sellAmount),
      };
    foundInvalidation = true;
  }

  if (!foundInvalidation && toBlock < blockNumber) {
    const last = await rpc("settlement page timestamp", () =>
      provider.getBlock(toBlock)
    );
    if (!last) throw Error("Missing settlement page block");
    // Orders can trade at their exact expiry time. The next page may still contain a trade.
    if (last.timestamp <= validTo)
      return { kind: "incomplete", nextBlock: toBlock + 1 };
  }
  return invalidated || foundInvalidation
    ? { kind: "invalidated" }
    : { kind: "total", amount: constants.Zero };
}
