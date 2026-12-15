import {
  ConditionalOrder,
  ConditionalOrderParams,
} from "@cowprotocol/sdk-composable";
import { BytesLike, ethers, providers } from "ethers";

import { ChainContext } from "../../services/chain";
import {
  ComposableCoW,
  ComposableCoW__factory,
  type ConditionalOrder as StoredRule,
  IConditionalOrder,
  Owner,
  Proof,
  Registry,
} from "../../types";
import {
  getAreConditionalOrderParamsEqual,
  getLogger,
  handleExecutionError,
  metrics,
  toConditionalOrderParams,
} from "../../utils";
import { AaveRegistration } from "../aave/registration";
import { policy } from "../polling/filtering";

const composableCow = ComposableCoW__factory.createInterface();

/** Save both new and edited rules. Count only new ones. */
enum RegistrationResult {
  Skipped,
  Added,
  Refreshed,
}

/**
 * Process a new order event for `ComposableCoW` contract:
 * - `ConditionalOrderCreated`
 * - `MerkleRootSet`
 *
 * @param context chain context
 * @param event transaction event
 */
export async function processNewOrderEvent(
  context: ChainContext,
  event: providers.Log
) {
  const { chainId, registry } = context;

  const action = async () => {
    const { transactionHash: tx, blockNumber } = event;

    const log = getLogger({
      name: "processNewOrderEvent",
      chainId,
      blockNumber: event.blockNumber,
    });

    const { error, result } = await decodeAndAddOrder(event, context);

    if (result === RegistrationResult.Skipped) {
      log.info(
        `No conditional order added for tx ${tx} on block ${blockNumber}`
      );
      return;
    }

    if (result === RegistrationResult.Added) {
      const network = context.chainId.toString();
      metrics.ownersTotal.labels(network).inc();
      metrics.activeOrdersTotal.labels(network).inc();
    }

    await registry.write();
    if (error) throw Error("Error adding conditional order. Event: " + event);
  };

  await metrics.measureTime({
    action,
    labelValues: [chainId.toString()],
    durationMetric: metrics.addContractsRunDurationSeconds,
    totalRunsMetric: metrics.addContractRunsTotal,
    errorHandler: handleExecutionError,
    errorMetric: metrics.addContractsErrorsTotal,
  });
}

async function decodeAndAddOrder(
  event: providers.Log,
  context: ChainContext
): Promise<{ error: boolean; result: RegistrationResult }> {
  const { chainId, registry } = context;
  const log = getLogger({
    name: "decodeAndAddOrder",
    chainId,
    blockNumber: event.blockNumber,
  });
  const { transactionHash: tx } = event;
  const { network } = registry;
  let result = RegistrationResult.Skipped;

  try {
    if (
      event.topics[0] === composableCow.getEventTopic("ConditionalOrderCreated")
    ) {
      const [owner, params] = composableCow.decodeEventLog(
        "ConditionalOrderCreated",
        event.data,
        event.topics
      ) as [string, IConditionalOrder.ConditionalOrderParamsStruct];

      result = addOrder(
        event.transactionHash,
        owner,
        toConditionalOrderParams(params),
        null,
        event.address,
        event.blockNumber,
        context
      );
      if (result === RegistrationResult.Added) {
        metrics.singleOrdersTotal.labels(network).inc();
      }
    } else if (
      event.topics[0] === composableCow.getEventTopic("MerkleRootSet")
    ) {
      const [owner, root, proof] = composableCow.decodeEventLog(
        "MerkleRootSet",
        event.data,
        event.topics
      ) as [string, BytesLike, ComposableCoW.ProofStruct];

      // Discard this owner's rules from older Merkle roots.
      flush(owner, root, registry);

      // Only continue processing if the proofs have been emitted
      if (proof.location === 1) {
        // Decode the proof.data
        const proofData = ethers.utils.defaultAbiCoder.decode(
          ["bytes[]"],
          proof.data as BytesLike
        );

        for (const order of proofData) {
          // Decode the order
          const decodedOrder = ethers.utils.defaultAbiCoder.decode(
            [
              "bytes32[]",
              "tuple(address handler, bytes32 salt, bytes staticInput)",
            ],
            order as BytesLike
          );

          result = addOrder(
            event.transactionHash,
            owner,
            toConditionalOrderParams(decodedOrder[1]),
            { merkleRoot: root, path: decodedOrder[0] },
            event.address,
            event.blockNumber,
            context
          );
          if (result === RegistrationResult.Added) {
            metrics.merkleRootTotal.labels(network).inc();
          }
        }
      }
    }
  } catch (err) {
    log.error(
      `Error handling ConditionalOrderCreated/MerkleRootSet event for tx: ${tx}` +
        err
    );
    return { error: true, result };
  }

  return { error: false, result };
}

/** Add new rules. For an existing Protector rule, reset its schedule only when the transaction changes. */
function addOrder(
  tx: string,
  owner: Owner,
  params: ConditionalOrderParams,
  proof: Proof | null,
  composableCow: string,
  blockNumber: number,
  context: ChainContext
): RegistrationResult {
  const { chainId, registry, filterPolicy } = context;
  const log = getLogger({ name: "addOrder", chainId, blockNumber });
  const { handler, salt, staticInput } = params;
  const { network, ownerOrders } = registry;

  const conditionalOrderParams = toConditionalOrderParams(params);
  const conditionalOrderId = ConditionalOrder.leafToId(params);

  // Apply the filter policy, in case this order should be dropped
  if (filterPolicy) {
    const filterResult = filterPolicy.preFilter({
      conditionalOrderId,
      transaction: tx,
      owner,
      conditionalOrderParams,
    });

    if (filterResult === policy.FilterAction.DROP) {
      // Drop the order
      log.info("Not adding the conditional order. Reason: AcceptPolicy: DROP");
      return RegistrationResult.Skipped;
    }
  }

  const isAave = AaveRegistration.matchesHandler(context, handler);
  if (
    isAave &&
    !AaveRegistration.isValid(context, owner, { params, proof, composableCow })
  ) {
    return RegistrationResult.Skipped;
  }

  let conditionalOrders = ownerOrders.get(owner);
  if (!conditionalOrders) {
    conditionalOrders = new Set();
    ownerOrders.set(owner, conditionalOrders);
    metrics.activeOwnersTotal.labels(network).inc();
  }

  for (const stored of conditionalOrders) {
    if (!getAreConditionalOrderParamsEqual(stored.params, params)) continue;
    if (!isAave) return RegistrationResult.Skipped;

    // A rule from another contract or a Merkle tree can have identical parameters.
    if (!AaveRegistration.isValid(context, owner, stored)) continue;
    if (stored.tx === tx) return RegistrationResult.Skipped;

    AaveRegistration.refresh(stored, tx);
    return RegistrationResult.Refreshed;
  }

  log.info(`Adding conditional order for ${owner}`, {
    conditionalOrderId,
    tx,
    handler,
    salt,
    staticInput,
  });
  // One rule can produce several orders.
  const rule: StoredRule = {
    id: conditionalOrderId,
    tx,
    params,
    proof,
    orders: new Map(),
    composableCow,
  };
  conditionalOrders.add(rule);
  return RegistrationResult.Added;
}

/**
 * Flush the conditional orders of an owner that do not have the merkle root set
 * @param owner to check for conditional orders to flush
 * @param root the merkle root to check against
 * @param registry of all conditional orders
 */
function flush(owner: Owner, root: BytesLike, registry: Registry) {
  if (!registry.ownerOrders.has(owner)) return;

  const conditionalOrders = registry.ownerOrders.get(owner);

  if (conditionalOrders === undefined) return;

  for (const conditionalOrder of conditionalOrders.values()) {
    if (
      conditionalOrder.proof !== null &&
      conditionalOrder.proof.merkleRoot !== root
    ) {
      // Delete the conditional order
      conditionalOrders.delete(conditionalOrder);
    }
  }
}
