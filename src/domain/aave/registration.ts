import { ConditionalOrder as Order } from "@cowprotocol/sdk-composable";
import { constants, type providers, utils } from "ethers";

import type { ChainContext } from "../../services/chain";
import type { ConditionalOrder } from "../../types/model";
import { processNewOrderEvent } from "../events";
import { selectedOwners } from "../polling/filtering/policy";
import { aaveRpc } from "./request";

/** The selected owner addresses, filter policy and ComposableCoW contract for this chain. */
type RegistrationContext = Pick<
  ChainContext,
  "addresses" | "filterPolicy" | "contract"
>;

/** The order parameters, optional Merkle proof and contract address from a new or saved registration. */
type Registration = Pick<
  ConditionalOrder,
  "params" | "proof" | "composableCow"
>;

/**
 * AaveRegistration validates conditional orders registered by Protector contracts.
 * It also updates the saved registration when the borrower changes their settings.
 */
export class AaveRegistration {
  /** Returns true if the selected Protector registered the order directly through this chain's ComposableCoW contract. */
  static isValid(
    { addresses, filterPolicy, contract }: RegistrationContext,
    protector: string,
    { params, proof, composableCow }: Registration
  ): boolean {
    // `--only-owner` takes precedence. Otherwise the Protector needs its own `ACCEPT` entry in `filterPolicy.owners`.
    const allowed = addresses
      ? selectedOwners(addresses)(protector)
      : filterPolicy?.explicitlyAcceptsOwner(protector);
    // Other contracts can emit ConditionalOrderCreated with the same parameters.
    return (
      Boolean(allowed) &&
      composableCow?.toLowerCase() === contract.address.toLowerCase() &&
      // A direct registration has no Merkle proof. The Protector uses zero salt and empty static input.
      proof === null &&
      utils.hexlify(params.salt) === constants.HashZero &&
      utils.hexlify(params.staticInput) === "0x"
    );
  }

  /** Stores the new registration transaction hash and clears the saved poll result. Keeps the previous repayment because it can still trade. */
  static refresh(stored: ConditionalOrder, tx: string) {
    stored.tx = tx;
    // The repayment threshold can change even when the conditional order ID stays the same.
    delete stored.pollResult;
    if (stored.aave) {
      delete stored.aave.orphaned;
      delete stored.aave.currentMarket;
      delete stored.aave.nextPair;
    }
  }

  /** Rebuild only the selected Protector registrations on a changed branch. */
  static async reconcile(
    context: ChainContext,
    tip: providers.Block,
    deadline = Infinity,
    previous?: providers.Block
  ) {
    const { contract, deploymentBlock, pageSize, orderHandler } = context;
    if (!orderHandler) return;
    const owners =
      context.addresses ?? context.filterPolicy?.acceptedOwners() ?? [];
    const id = Order.leafToId({
      handler: orderHandler.address,
      salt: constants.HashZero,
      staticInput: "0x",
    });
    const changed = new Map<string, ConditionalOrder | undefined>();
    const parent =
      previous &&
      previous.number > 0 &&
      previous.number <= tip.number &&
      (await aaveRpc(deadline, "Aave fork parent", () =>
        context.provider.getBlock(previous.number - 1)
      ));
    const from =
      parent && previous?.parentHash === parent.hash
        ? parent.number + 1
        : deploymentBlock;
    for (const owner of owners.map(utils.getAddress)) {
      const orders = context.registry.ownerOrders.get(owner) ?? [];
      const rule = [...orders].find(
        (o) =>
          o.id === id &&
          o.proof === null &&
          o.composableCow?.toLowerCase() === contract.address.toLowerCase()
      );
      if (rule?.registrationLog && rule.registrationLog.blockNumber < from)
        continue;
      changed.set(owner, rule);
    }
    if (!changed.size) return;
    const latest = new Map<string, providers.Log>();
    const missing = new Set(changed.keys());
    const filter = contract.filters.ConditionalOrderCreated();
    const abi = contract.interface;
    let end = tip.number;
    while (missing.size && end >= deploymentBlock) {
      const start =
        pageSize > 0
          ? Math.max(deploymentBlock, end - pageSize + 1)
          : deploymentBlock;
      const logs = await aaveRpc(deadline, "Aave registrations", () =>
        contract.queryFilter(filter, start, end)
      );
      logs.sort(
        (a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex
      );
      for (const event of logs) {
        const { owner, params } = event.args;
        if (missing.has(owner) && Order.leafToId(params) === id) {
          latest.set(owner, event);
          missing.delete(owner);
        }
      }
      if (end === tip.number && start > deploymentBlock) {
        // Avoid scanning back to deployment for Protectors that aren't registered.
        const pending = Array.from(missing);
        while (pending.length) {
          const batch = pending.splice(0, 256);
          const calls = batch.map((owner) => ({
            target: contract.address,
            allowFailure: false,
            value: 0,
            callData: abi.encodeFunctionData("singleOrders", [owner, id]),
          }));
          const active = await aaveRpc(deadline, "Aave registrations", () =>
            context.multicall.callStatic.aggregate3Value(calls, {
              blockTag: tip.number,
            })
          );
          batch.forEach((owner, i) => {
            const [registered] = abi.decodeFunctionResult(
              "singleOrders",
              active[i].returnData
            );
            if (!registered) missing.delete(owner);
          });
        }
      }
      end = start - 1;
    }
    const current = await aaveRpc(deadline, "Aave reorg tip", () =>
      context.provider.getBlock(tip.number)
    );
    if (current?.hash !== tip.hash)
      throw Error("Chain changed during Aave recovery");
    for (const [owner, rule] of changed) {
      const event = latest.get(owner);
      if (!rule) {
        if (event) await processNewOrderEvent(context, event);
        continue;
      }
      AaveRegistration.refresh(rule, event?.transactionHash ?? rule.tx);
      if (event) {
        const { blockNumber, blockHash, logIndex } = event;
        rule.registrationLog = { blockNumber, blockHash, logIndex };
      } else {
        delete rule.registrationLog;
        (rule.aave ??= {}).orphaned = true;
      }
    }
  }
}
