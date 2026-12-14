import { ethers } from "ethers";
import type { ChainContext } from "../../services";
import { GPv2Settlement__factory } from "../../types";
import { GPV2SETTLEMENT } from "../../utils";
import { aaveRpc } from "./request";
import { type AaveOrderAttempt } from "./types";

/** Block, owner and page limit for checking a single UID on Settlement. */
type SettlementPoll = {
  context: Pick<ChainContext, "provider" | "pageSize">;
  owner: string;
  blockNumber: number;
  blockTimestamp: number;
  deadline: number;
};

/** An undefined result keeps the UID live. Resume from attempt.fromBlock next poll. */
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
  // Settlement uses uint256.max for invalidation. A zero counter after
  // expiry may simply mean the contract already freed the storage slot.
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

  // A later page may contain a Trade unless the UID was already invalidated
  // or the page covers its last possible settlement block.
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
