import {
  ConditionalOrder,
  ConditionalOrderParams,
} from "@cowprotocol/sdk-composable";
import { BytesLike, ethers, providers } from "ethers";

import { ChainContext, isAaveProtectionOwner } from "../../services/chain";
import {
  ComposableCoW__factory,
  ConditionalOrderCreatedEvent,
  IConditionalOrder,
  MerkleRootSetEvent,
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
import { policy } from "../polling/filtering";

const composableCow = ComposableCoW__factory.createInterface();

type DecodedRegistration =
  | {
      kind: "single";
      owner: Owner;
      params: ConditionalOrderParams;
      composableCow: string;
    }
  | {
      kind: "merkle";
      owner: Owner;
      root: string;
      proof: MerkleRootSetEvent["args"]["proof"];
      composableCow: string;
    };

type Registration = {
  tx: string;
  owner: Owner;
  params: ConditionalOrderParams;
  proof: Proof | null;
  composableCow: string;
  blockNumber: number;
};

function normalizeParams(
  params:
    | IConditionalOrder.ConditionalOrderParamsStruct
    | IConditionalOrder.ConditionalOrderParamsStructOutput
): ConditionalOrderParams {
  const normalized = toConditionalOrderParams(params);
  return {
    ...normalized,
    handler: ethers.utils.getAddress(normalized.handler),
  };
}

function decodeRegistration(event: providers.Log): DecodedRegistration | null {
  const composableCowAddress = ethers.utils.getAddress(event.address);

  if (
    event.topics[0] === composableCow.getEventTopic("ConditionalOrderCreated")
  ) {
    const { owner, params } = composableCow.decodeEventLog(
      "ConditionalOrderCreated",
      event.data,
      event.topics
    ) as ConditionalOrderCreatedEvent["args"];
    return {
      kind: "single",
      owner: ethers.utils.getAddress(owner),
      params: normalizeParams(params),
      composableCow: composableCowAddress,
    };
  }

  if (event.topics[0] === composableCow.getEventTopic("MerkleRootSet")) {
    const { owner, root, proof } = composableCow.decodeEventLog(
      "MerkleRootSet",
      event.data,
      event.topics
    ) as MerkleRootSetEvent["args"];
    return {
      kind: "merkle",
      owner: ethers.utils.getAddress(owner),
      root,
      proof,
      composableCow: composableCowAddress,
    };
  }

  return null;
}

export function orderRegistrationTopics(owners?: string[]) {
  const ownerTopics = composableCow.encodeFilterTopics(
    "ConditionalOrderCreated",
    [owners ?? null]
  )[1];
  const eventTopics = [
    composableCow.getEventTopic("ConditionalOrderCreated"),
    composableCow.getEventTopic("MerkleRootSet"),
  ];
  return ownerTopics ? [eventTopics, ownerTopics] : [eventTopics];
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

    // Process the logs
    let hasErrors = false;
    let numContractsAdded = 0;

    const { error, added } = await decodeAndAddOrder(event, context);

    if (added) {
      const network = context.chainId.toString();
      metrics.ownersTotal.labels(network).inc();
      metrics.activeOrdersTotal.labels(network).inc();
      numContractsAdded++;
    } else if (error) {
      log.error(
        `Failed to register Smart Order from tx ${tx} on block ${blockNumber}. Error: ${error}`
      );
    }

    hasErrors ||= error;

    if (numContractsAdded > 0) {
      log.debug(`Added ${numContractsAdded} conditional orders`);

      // Write the registry to disk. Don't catch errors, let them bubble up
      await registry.write();

      // Throw execution error if there was at least one error
      if (hasErrors) {
        throw Error("Error adding conditional order. Event: " + event);
      }
    } else {
      log.info(
        `No conditional order added for tx ${tx} on block ${blockNumber}`
      );
    }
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
): Promise<{ error: boolean; added: boolean }> {
  const { chainId, registry } = context;
  const log = getLogger({
    name: "decodeAndAddOrder",
    chainId,
    blockNumber: event.blockNumber,
  });
  const { transactionHash: tx } = event;
  const { network } = registry;
  let added = false;

  try {
    const registration = decodeRegistration(event);
    if (registration?.kind === "single") {
      added = addOrder(
        {
          tx,
          owner: registration.owner,
          params: registration.params,
          proof: null,
          composableCow: registration.composableCow,
          blockNumber: event.blockNumber,
        },
        context
      );
      if (added) {
        metrics.singleOrdersTotal.labels(network).inc();
      }
    } else if (registration?.kind === "merkle") {
      const { owner, root, proof } = registration;
      // First need to flush the owner's conditional orders that do not have the merkle root set
      flush(owner, root, registration.composableCow, registry);

      // Only continue processing if the proofs have been emitted
      if (proof.location.eq(1)) {
        // Decode the proof.data
        const [proofData] = ethers.utils.defaultAbiCoder.decode(
          ["bytes[]"],
          proof.data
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
          // Attempt to add the conditional order to the registry

          const orderAdded = addOrder(
            {
              tx,
              owner,
              params: normalizeParams(decodedOrder[1]),
              proof: { merkleRoot: root, path: decodedOrder[0] },
              composableCow: registration.composableCow,
              blockNumber: event.blockNumber,
            },
            context
          );
          if (orderAdded) {
            added = true;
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
    return { error: true, added };
  }

  return { error: false, added };
}

/**
 * Attempt to add a conditional order to the registry
 *
 * @param registration decoded order and the event that created it
 * @param context chain registry and registration policy
 */
function addOrder(registration: Registration, context: ChainContext): boolean {
  const { tx, owner, params, proof, composableCow, blockNumber } = registration;
  const { chainId, registry } = context;
  const log = getLogger({ name: "addOrder", chainId, blockNumber });
  const { handler, salt, staticInput } = params;
  const { network, ownerOrders } = registry;
  const conditionalOrderId = ConditionalOrder.leafToId(params);

  if (!isRegistrationAllowed(registration, context, conditionalOrderId)) {
    log.info("Not adding the conditional order. Registration rejected");
    return false;
  }

  if (ownerOrders.has(owner)) {
    const conditionalOrders = ownerOrders.get(owner);
    log.info(`Adding conditional order to already existing owner ${owner}`, {
      conditionalOrderId,
      tx,
      handler,
      salt,
      staticInput,
    });
    let exists = false;
    // Iterate over the conditionalOrders to make sure that the params are not already in the registry
    for (const conditionalOrder of conditionalOrders?.values() ?? []) {
      // Check if the params are in the conditionalOrder
      const areConditionalOrderParamsEqual =
        !!conditionalOrder &&
        getAreConditionalOrderParamsEqual(conditionalOrder.params, params);

      const sameSource =
        conditionalOrder.composableCow?.toLowerCase() ===
          composableCow.toLowerCase() &&
        (conditionalOrder.proof === null
          ? proof === null
          : proof !== null &&
            ethers.utils.hexlify(conditionalOrder.proof.merkleRoot) ===
              ethers.utils.hexlify(proof.merkleRoot));

      if (areConditionalOrderParamsEqual && sameSource) {
        exists = true;
        break;
      }
    }

    // If the params are not in the conditionalOrder
    if (!exists) {
      // Add the order for existing owner
      conditionalOrders?.add({
        id: conditionalOrderId,
        tx,
        params: { handler, salt, staticInput },
        proof,
        orders: new Map(),
        composableCow,
      });
      return true;
    }
  } else {
    // Add the order for new owner
    log.info(`Adding conditional order to new owner ${owner}:`, {
      conditionalOrderId,
      tx,
      handler,
      salt,
      staticInput,
    });
    registry.ownerOrders.set(
      owner,
      new Set([
        {
          id: conditionalOrderId,
          tx,
          params,
          proof,
          orders: new Map(),
          composableCow,
        },
      ])
    );

    metrics.activeOwnersTotal.labels(network).inc();
    return true;
  }

  return false;
}

function isRegistrationAllowed(
  { tx, owner, params, proof, composableCow }: Registration,
  context: ChainContext,
  conditionalOrderId: string
): boolean {
  const aave =
    context.aaveProtectionHandler?.toLowerCase() ===
    params.handler.toLowerCase();
  if (
    aave &&
    (proof !== null ||
      composableCow.toLowerCase() !== context.contract.address.toLowerCase() ||
      !isAaveProtectionOwner(context, owner))
  ) {
    return false;
  }

  const { filterPolicy } = context;
  return (
    !filterPolicy ||
    filterPolicy.preFilter({
      conditionalOrderId,
      transaction: tx,
      owner,
      conditionalOrderParams: params,
    }) !== policy.FilterAction.DROP
  );
}

/**
 * Flush the conditional orders of an owner that do not have the merkle root set
 * @param owner to check for conditional orders to flush
 * @param root the merkle root to check against
 * @param composableCow contract that emitted the merkle root
 * @param registry of all conditional orders
 */
function flush(
  owner: Owner,
  root: BytesLike,
  composableCow: string,
  registry: Registry
) {
  if (!registry.ownerOrders.has(owner)) return;

  const conditionalOrders = registry.ownerOrders.get(owner);

  if (conditionalOrders === undefined) return;

  for (const conditionalOrder of conditionalOrders.values()) {
    if (
      conditionalOrder.proof !== null &&
      conditionalOrder.composableCow?.toLowerCase() ===
        composableCow.toLowerCase() &&
      conditionalOrder.proof.merkleRoot !== root
    ) {
      // Delete the conditional order
      conditionalOrders.delete(conditionalOrder);
    }
  }
}
