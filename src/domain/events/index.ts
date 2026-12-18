import {
  ConditionalOrder,
  ConditionalOrderParams,
} from "@cowprotocol/sdk-composable";
import { BytesLike, ethers, providers } from "ethers";

import { ChainContext } from "../../services/chain";
import {
  ComposableCoW,
  ComposableCoW__factory,
  type ConditionalOrder as StoredOrder,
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
import { handlerFor } from "../handlers";
import { policy } from "../polling/filtering";

const composableCow = ComposableCoW__factory.createInterface();

/** Whether Watchtower skipped the registration, added a new order or updated an existing one. */
enum RegistrationResult {
  Skipped,
  Added,
  Refreshed,
}

/** Applies a registration or Merkle root update and saves any changes to the registry. */
export async function processNewOrderEvent(
  context: ChainContext,
  event: providers.Log
) {
  const { chainId, registry } = context;

  /** Counts new orders and waits for the registry write before the event timer stops. */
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
    // Only the error counter needs the function name as well as the chain ID.
    errorMetric: metrics.addContractsErrorsTotal.labels(
      String(chainId),
      "processNewOrderEvent"
    ),
  });
}

/** Applies a registration or Merkle root update to the registry. Returns the last registration result and whether an error occurred. */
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

      flush(owner, root, registry);

      // Location 1 means the event itself contains the orders and their Merkle proofs.
      if (proof.location === 1) {
        const proofData = ethers.utils.defaultAbiCoder.decode(
          ["bytes[]"],
          proof.data as BytesLike
        );

        for (const order of proofData) {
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

/** Adds a conditional order. A repeat registration only updates the order when its handler accepts an edit. */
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

  // DROP rejects the registration. SKIP lets Watchtower save the order without polling it.
  if (filterPolicy) {
    const filterResult = filterPolicy.preFilter({
      conditionalOrderId,
      transaction: tx,
      owner,
      conditionalOrderParams,
    });

    if (filterResult === policy.FilterAction.DROP) {
      log.info("Not adding the conditional order. Reason: AcceptPolicy: DROP");
      return RegistrationResult.Skipped;
    }
  }

  const registration = handlerFor(context, handler)?.registration;
  if (
    registration &&
    !registration.isValid(context, owner, { params, proof, composableCow })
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
    if (!registration) return RegistrationResult.Skipped;

    // The same parameters can appear in a Merkle tree or a log from another contract. Validate the stored registration too.
    if (!registration.isValid(context, owner, stored)) continue;
    // Replaying the same transaction must leave the next poll time alone.
    if (stored.tx === tx) return RegistrationResult.Skipped;

    registration.refresh(stored, tx);
    return RegistrationResult.Refreshed;
  }

  log.info(`Adding conditional order for ${owner}`, {
    conditionalOrderId,
    tx,
    handler,
    salt,
    staticInput,
  });
  const registeredOrder: StoredOrder = {
    id: conditionalOrderId,
    tx,
    params,
    proof,
    // One conditional order can produce several orders over time. Track submitted IDs to avoid duplicates.
    orders: new Map(),
    composableCow,
  };
  conditionalOrders.add(registeredOrder);
  return RegistrationResult.Added;
}

/** Removes this owner's conditional orders from older Merkle roots. Direct registrations stay in the registry. */
function flush(owner: Owner, root: BytesLike, registry: Registry) {
  if (!registry.ownerOrders.has(owner)) return;

  const conditionalOrders = registry.ownerOrders.get(owner);

  if (conditionalOrders === undefined) return;

  for (const conditionalOrder of conditionalOrders.values()) {
    if (
      conditionalOrder.proof !== null &&
      conditionalOrder.proof.merkleRoot !== root
    ) {
      conditionalOrders.delete(conditionalOrder);
    }
  }
}
