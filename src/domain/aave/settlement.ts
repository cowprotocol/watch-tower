import { ethers } from "ethers";
import type { ChainContext } from "../../services";
import { type AaveOrderAttempt, GPv2Settlement__factory } from "../../types";
import { GPV2SETTLEMENT, withTimeout } from "../../utils";
import { aaveRequestTimeout } from "./quote";

type SettlementPoll = {
  context: Pick<ChainContext, "provider" | "pageSize">;
  owner: string;
  blockNumber: number;
  blockTimestamp: number;
  deadline: number;
};

/** A missing result means another page must be read before releasing this UID. */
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
  const timeout = aaveRequestTimeout(deadline);
  const filled = await withTimeout(
    settlement.filledAmount(attempt.uid, { blockTag: blockNumber }),
    timeout,
    "Aave fill status"
  );
  const invalidated = filled.eq(ethers.constants.MaxUint256);
  if (!invalidated && (!filled.isZero() || blockTimestamp <= attempt.validTo)) {
    return { filled, invalidated };
  }

  // Invalidation overwrites the fill counter, and expiry permits clearing it.
  // Read one page from the saved cursor to find fills that the slot can no longer prove.
  const fromBlock = attempt.fromBlock;
  const toBlock = Math.min(blockNumber, fromBlock + Math.max(1, pageSize) - 1);
  if (fromBlock > toBlock) return;

  const abi = settlement.interface;
  const topics = [
    [abi.getEventTopic("Trade"), abi.getEventTopic("OrderInvalidated")],
    ethers.utils.defaultAbiCoder.encode(["address"], [owner]),
  ];
  const logTimeout = aaveRequestTimeout(deadline);
  const logs = await withTimeout(
    provider.getLogs({ address: GPV2SETTLEMENT, topics, fromBlock, toBlock }),
    logTimeout,
    "Aave settlement events"
  );
  let foundInvalidation = false;
  for (const log of logs) {
    const event = abi.parseLog(log);
    if (event.args.orderUid.toLowerCase() !== attempt.uid.toLowerCase())
      continue;
    if (event.name === "Trade")
      return {
        filled: ethers.BigNumber.from(event.args.buyAmount),
        invalidated: false,
      };
    foundInvalidation = true;
  }

  // A later page may contain a Trade unless the UID was already invalidated
  // or the page covers its last possible settlement block.
  if (!foundInvalidation && toBlock < blockNumber) {
    const pageTimeout = aaveRequestTimeout(deadline);
    const last = await withTimeout(
      provider.getBlock(toBlock),
      pageTimeout,
      "Aave settlement page timestamp"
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
