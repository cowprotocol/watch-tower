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

    const result = await decodeAndAddOrder(event, context);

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

/** Applies a registration or Merkle root update to the registry. */
async function decodeAndAddOrder(
  event: providers.Log,
  context: ChainContext
): Promise<RegistrationResult> {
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

      result = await addOrder(
        event,
        owner,
        toConditionalOrderParams(params),
        null,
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

          result = await addOrder(
            event,
            owner,
            toConditionalOrderParams(decodedOrder[1]),
            { merkleRoot: root, path: decodedOrder[0] },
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
    throw err;
  }

  return result;
}

/** Adds a conditional order. A repeat registration only updates the order when its handler accepts an edit. */
async function addOrder(
  event: providers.Log,
  owner: Owner,
  params: ConditionalOrderParams,
  proof: Proof | null,
  context: ChainContext
): Promise<RegistrationResult> {
  const {
    transactionHash: tx,
    address: composableCow,
    blockNumber,
    blockHash,
    logIndex,
  } = event;
  const { chainId, registry, filterPolicy } = context;
  const log = getLogger({ name: "addOrder", chainId, blockNumber });
  const { handler, salt, staticInput } = params;
  const { network, ownerOrders } = registry;

  const conditionalOrderParams = toConditionalOrderParams(params);
  const conditionalOrderId = ConditionalOrder.leafToId(params);

  const registration = handlerFor(context, handler)?.registration;
  if (
    registration &&
    !registration.isValid(context, owner, { params, proof, composableCow })
  ) {
    return RegistrationResult.Skipped;
  }

  let conditionalOrders = ownerOrders.get(owner);
  for (const stored of conditionalOrders ?? []) {
    if (!getAreConditionalOrderParamsEqual(stored.params, params)) continue;
    if (!registration) return RegistrationResult.Skipped;

    // The same parameters can appear in a Merkle tree or a log from another contract. Validate the stored registration too.
    if (!registration.isValid(context, owner, stored)) continue;
    // Replaying the same transaction must leave the next poll time alone.
    if (stored.tx === tx && !stored.aave?.orphaned)
      return RegistrationResult.Skipped;

    const last = stored.registrationLog;
    if (last) {
      if (last.blockHash === blockHash && logIndex <= last.logIndex)
        return RegistrationResult.Skipped;
      // A newer registration supersedes this one only while its block is canonical.
      if (last.blockNumber > blockNumber) {
        const block = await context.provider.getBlock(last.blockNumber);
        if (!block)
          throw Error(`Missing registration block ${last.blockNumber}`);
        if (block.hash === last.blockHash) return RegistrationResult.Skipped;
      }
    }
    // Even a filtered edit supersedes the old settings. Polling applies the policy to the new tx.
    registration.refresh(stored, tx);
    stored.registrationLog = { blockNumber, blockHash, logIndex };
    return RegistrationResult.Refreshed;
  }

  const action = filterPolicy?.preFilter({
    conditionalOrderId,
    transaction: tx,
    owner,
    conditionalOrderParams,
    ownerSelected: Boolean(
      registration &&
        context.addresses &&
        policy.selectedOwners(context.addresses)(owner)
    ),
  });
  if (action === policy.FilterAction.DROP) return RegistrationResult.Skipped;

  if (!conditionalOrders) {
    conditionalOrders = new Set();
    ownerOrders.set(owner, conditionalOrders);
    metrics.activeOwnersTotal.labels(network).inc();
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
    ...(registration && {
      registrationLog: { blockNumber, blockHash, logIndex },
    }),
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
