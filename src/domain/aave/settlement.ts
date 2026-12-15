import { ethers } from "ethers";
import type { ChainContext } from "../../services";
import { GPv2Settlement__factory } from "../../types";
import { GPV2SETTLEMENT } from "../../utils";
import { aaveRpc } from "./request";
import { type AaveOrderAttempt } from "./types";

type SettlementPoll = {
  context: Pick<ChainContext, "provider" | "pageSize">;
  owner: string;
  blockNumber: number;
  blockTimestamp: number;
  deadline: number;
};

/** If we return `undefined`, keep the order and resume at `fromBlock` next poll. */
export async function readSettlement(
  {
    context: { provider, pageSize },
    owner,
    blockNumber,
    blockTimestamp,
    deadline,
  }: SettlementPoll,
  attempt: AaveOrderAttempt
) {
  const settlement = GPv2Settlement__factory.connect(GPV2SETTLEMENT, provider);
  const filled = await aaveRpc(deadline, "Aave fill status", () =>
    settlement.filledAmount(attempt.uid, { blockTag: blockNumber })
  );
  // `MaxUint256` means invalidated. After expiry, zero can mean the fill record was cleared.
  const invalidated = filled.eq(ethers.constants.MaxUint256);
  if (!invalidated && (!filled.isZero() || blockTimestamp <= attempt.validTo)) {
    return { filled, invalidated };
  }

  // Invalidation or expiry can hide an earlier fill. Check one page of events per poll.
  const fromBlock = attempt.fromBlock;
  const toBlock = Math.min(blockNumber, fromBlock + Math.max(1, pageSize) - 1);
  if (fromBlock > toBlock) return;

  const abi = settlement.interface;
  const tradeTopic = abi.getEventTopic("Trade");
  const topics = [
    [tradeTopic, abi.getEventTopic("OrderInvalidated")],
    ethers.utils.defaultAbiCoder.encode(["address"], [owner]),
  ];
  const logs = await aaveRpc(deadline, "Aave settlement events", () =>
    provider.getLogs({ address: GPV2SETTLEMENT, topics, fromBlock, toBlock })
  );
  let foundInvalidation = false;
  for (const log of logs) {
    const event = abi.parseLog(log);
    if (event.args.orderUid.toLowerCase() !== attempt.uid.toLowerCase())
      continue;
    if (event.topic === tradeTopic)
      return {
        filled: ethers.BigNumber.from(event.args.buyAmount),
        invalidated: false,
      };
    foundInvalidation = true;
  }

  // Unless we saw an invalidation, keep checking later pages if this one ends at or before
  // expiry.
  if (!foundInvalidation && toBlock < blockNumber) {
    const last = await aaveRpc(deadline, "Aave settlement page timestamp", () =>
      provider.getBlock(toBlock)
    );
    if (!last) throw Error("Missing settlement page block");
    if (last.timestamp <= attempt.validTo) {
      attempt.fromBlock = toBlock + 1;
      return;
    }
  }
  return {
    filled: ethers.constants.Zero,
    invalidated: invalidated || foundInvalidation,
  };
}
