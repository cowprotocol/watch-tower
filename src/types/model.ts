import Slack = require("node-slack");

import { BytesLike } from "ethers";

import {
  ConditionalOrderParams,
  ConditionalOrder as ConditionalOrderSdk,
  PollResult,
} from "@cowprotocol/sdk-composable";
import {
  orderState,
  type OrderState,
  type SavedPayloads,
} from "../domain/orderState";
import { DBService } from "../services";
import { getLogger } from "../utils/logging";
import * as metrics from "../utils/metrics";

// Standardise the storage key
const LAST_NOTIFIED_ERROR_STORAGE_KEY = "LAST_NOTIFIED_ERROR";
const LAST_PROCESSED_BLOCK_STORAGE_KEY = "LAST_PROCESSED_BLOCK";
const CONDITIONAL_ORDER_REGISTRY_STORAGE_KEY = "CONDITIONAL_ORDER_REGISTRY";
const CONDITIONAL_ORDER_REGISTRY_VERSION_KEY =
  "CONDITIONAL_ORDER_REGISTRY_VERSION";
const CONDITIONAL_ORDER_REGISTRY_VERSION = 2;

export const getNetworkStorageKey = (key: string, network: string): string => {
  return `${key}_${network}`;
};

export interface ExecutionContext {
  registry: Registry;
  notificationsEnabled: boolean;
  slack?: Slack;
  storage: DBService;
}

/**
 * A merkle proof is a set of parameters:
 * - `merkleRoot`: the merkle root of the conditional order
 * - `path`: the path to the order in the merkle tree
 */
export type Proof = {
  merkleRoot: BytesLike;
  path: BytesLike[];
};

export type OrderUid = BytesLike;
export type Owner = string;

export enum OrderStatus {
  SUBMITTED = 1,
  FILLED = 2,
}

/** A registered conditional order, its last poll result and the orders it generated. */
export type ConditionalOrder = OrderState & {
  /**
   * Id of the conditional order (which also happens to be the key used for `ctx` in the ComposableCoW contract).
   *
   * This is a `keccak256` hash of the serialized conditional order.
   */
  id: string;

  /** Hash of the registration transaction. For a Protector, this is the most recent registration under the same ID. */
  tx: string;
  /** Last registration applied by the handler, to avoid refreshing it during replay. */
  registrationLog?: {
    blockNumber: number;
    blockHash: string;
    logIndex: number;
  };

  /**
   * The parameters of the conditional order
   */
  params: ConditionalOrderParams;

  /** Merkle root and path for an order registered in a tree. Direct registrations use null. */
  proof: Proof | null;
  /**
   *  Map of discrete order hashes to their status
   */
  orders: Map<OrderUid, OrderStatus>;

  /** Address of the contract that emitted the registration event. */
  composableCow: string;

  /**
   * Chain timestamp at which this conditional order was first seen.
   *
   * Backfilled on first poll for orders persisted before this field existed,
   * so the clock starts at that point rather than being unknown forever.
   */
  createdAtEpoch?: number;

  /**
   * How many times in a row placing this order has been rejected by the API.
   *
   * Drives an escalating backoff so an order that is permanently invalid (bad
   * EIP-1271 signature, unknown appData pre-image) stops being retried on every
   * block. Reset to `0` as soon as an order is accepted.
   */
  consecutiveApiFailures?: number;

  /**
   * The API error type behind `consecutiveApiFailures`.
   *
   * The backoff tiers mean "this order keeps failing the same way", so the
   * count restarts when the API starts rejecting it for a different reason.
   */
  lastApiError?: string;

  /**
   * The result of the last poll
   */
  pollResult?: {
    lastExecutionTimestamp: number;
    blockNumber: number;
    result: PollResult;
  };
};

/**
 * Drop discrete orders that can no longer be placed from the dedup map.
 *
 * `orders` only exists to avoid re-posting an `orderUid` we have already
 * submitted. Once an order's `validTo` has passed it can never be posted
 * again, so retaining it serves no purpose - and left unbounded this map is
 * what makes the persisted registry grow into the tens of megabytes.
 *
 * @returns the number of entries removed
 */
export function pruneExpiredOrders(
  orders: Map<OrderUid, OrderStatus>,
  nowEpoch: number
): number {
  let pruned = 0;

  // Deleting while iterating a `Map` is well defined - entries already visited
  // are unaffected and the deleted key is simply skipped.
  for (const orderUid of orders.keys()) {
    const validTo = getOrderUidValidTo(orderUid);
    if (validTo !== undefined && validTo < nowEpoch) {
      orders.delete(orderUid);
      pruned++;
    }
  }

  return pruned;
}

/** 32 byte order digest + 20 byte owner + 4 byte `validTo`, as hex characters */
const ORDER_UID_HEX_CHARS = 2 * (32 + 20 + 4);
const VALID_TO_HEX_LENGTH = 2 * 4;

/** A complete GPv2 order uid: `0x` followed by 112 hex characters */
const ORDER_UID_PATTERN = new RegExp(`^0x[0-9a-fA-F]{${ORDER_UID_HEX_CHARS}}$`);

/**
 * Read the `validTo` encoded in the trailing 4 bytes of a GPv2 order uid.
 * Returns `undefined` for anything that isn't a well formed uid, so unknown
 * entries are retained rather than silently discarded.
 *
 * The uid must be validated in full before parsing: `parseInt` stops at the
 * first invalid character instead of returning `NaN`, so a corrupt uid would
 * otherwise yield a truncated `validTo` that looks long expired and be pruned.
 */
function getOrderUidValidTo(orderUid: OrderUid): number | undefined {
  if (typeof orderUid !== "string" || !ORDER_UID_PATTERN.test(orderUid)) {
    return undefined;
  }

  return Number.parseInt(orderUid.slice(-VALID_TO_HEX_LENGTH), 16);
}

export interface RegistryBlock {
  number: number;
  timestamp: number;
  hash: string;
}

export type OrdersPerOwner = Map<Owner, Set<ConditionalOrder>>;

/** Watchtower's record of one chain's conditional orders, signed requests and last processed block. */
export class Registry {
  private pendingWrite = Promise.resolve();
  version = CONDITIONAL_ORDER_REGISTRY_VERSION;
  ownerOrders: OrdersPerOwner;
  storage: DBService;
  network: string;
  lastNotifiedError: Date | null;
  lastProcessedBlock: RegistryBlock | null;
  readonly logger = getLogger({ name: "Registry" });
  /** Initializes the registry with this network's orders and last processed block. */
  constructor(
    ownerOrders: OrdersPerOwner,
    storage: DBService,
    network: string,
    lastNotifiedError: Date | null,
    lastProcessedBlock: RegistryBlock | null
  ) {
    this.ownerOrders = ownerOrders;
    this.storage = storage;
    this.network = network;
    this.lastNotifiedError = lastNotifiedError;
    this.lastProcessedBlock = lastProcessedBlock;
  }

  /** Returns the saved conditional orders as public JSON without reading signed requests. */
  public static async dump(
    storage: DBService,
    network: string
  ): Promise<string> {
    const { ownerOrders } = await readRegistrySnapshot(storage, network);
    return JSON.stringify(ownerOrders, replacer, 2);
  }

  /** Restores the orders and last processed block together. A damaged record stops startup to avoid duplicate submissions. */
  public static async load(
    storage: DBService,
    network: string,
    genesisBlockNumber: number
  ): Promise<Registry> {
    const { ownerOrders, savedError, savedBlock, numOrders } =
      await readRegistrySnapshot(storage, network, { genesisBlockNumber });
    const lastNotifiedError =
      savedError === undefined ? null : new Date(savedError);
    const lastProcessedBlock: RegistryBlock | null =
      savedBlock === undefined ? null : JSON.parse(savedBlock);
    if (lastNotifiedError && Number.isNaN(lastNotifiedError.valueOf()))
      throw new Error(`Invalid last notified error for network ${network}`);
    if (
      savedBlock !== undefined &&
      !Number.isSafeInteger(lastProcessedBlock?.number)
    )
      throw new Error(`Invalid saved block for network ${network}`);

    metrics.activeOwnersTotal.labels(network).set(ownerOrders.size);
    metrics.activeOrdersTotal.labels(network).set(numOrders);

    return new Registry(
      ownerOrders,
      storage,
      network,
      lastNotifiedError,
      lastProcessedBlock
    );
  }

  get numOrders(): number {
    return getOrdersCountFromOrdersPerOwner(this.ownerOrders);
  }

  get numOwners(): number {
    return this.ownerOrders.size;
  }

  /**
   * Drop discrete orders that can no longer be placed, across every owner.
   * @param nowEpoch the chain timestamp to consider "now"
   * @returns the number of entries removed
   */
  public prune(nowEpoch: number): number {
    let pruned = 0;

    for (const conditionalOrders of this.ownerOrders.values()) {
      for (const conditionalOrder of conditionalOrders) {
        pruned += pruneExpiredOrders(conditionalOrder.orders, nowEpoch);
      }
    }

    return pruned;
  }

  /** Saves the conditional orders, signed requests and last processed block in a single database write. */
  public async write(options?: { sync: boolean }): Promise<void> {
    const payloads: SavedPayloads = Object.create(null);
    const batch = this.storage.getDB().batch();
    /** Queues a database write for this network, or a deletion if the value is undefined. */
    const save = (key: string, value?: string) => {
      const storageKey = getNetworkStorageKey(key, this.network);
      if (value === undefined) batch.del(storageKey);
      else batch.put(storageKey, value);
    };
    // The signed requests go under a separate database key so public registry reads can skip them.
    // Prepare the collections once so JSON.stringify can skip a callback on every field.
    const orders = JSON.stringify({
      dataType: "Map",
      value: Array.from(this.ownerOrders.entries(), ([owner, rules]) => [
        owner,
        {
          dataType: "Set",
          value: Array.from(rules, (rule) => ({
            ...rule,
            orders: replacer("orders", rule.orders),
            aave: orderState.encode("aave", rule.aave, payloads),
          })),
        },
      ]),
    });
    save(CONDITIONAL_ORDER_REGISTRY_VERSION_KEY, this.version.toString());
    save(CONDITIONAL_ORDER_REGISTRY_STORAGE_KEY, orders);
    save(
      orderState.privateKey,
      Object.keys(payloads).length ? JSON.stringify(payloads) : undefined
    );
    save(
      LAST_NOTIFIED_ERROR_STORAGE_KEY,
      this.lastNotifiedError?.toISOString()
    );
    save(
      LAST_PROCESSED_BLOCK_STORAGE_KEY,
      this.lastProcessedBlock
        ? JSON.stringify(this.lastProcessedBlock)
        : undefined
    );
    const write = this.pendingWrite.then(() => batch.write(options ?? {}));
    // A failed save must reach its caller and still allow the next snapshot to be written.
    this.pendingWrite = write.catch(() => undefined);
    await write;

    this.logger.debug(
      `${this.network}@${this.lastProcessedBlock?.number}:v${this.version}${
        this.lastNotifiedError ? ":lastError_" + this.lastNotifiedError : ""
      } DB persisted`
    );
  }

  /** Returns the current conditional orders as JSON without signed requests. */
  public stringifyOrders(): string {
    return JSON.stringify(this.ownerOrders, replacer);
  }
}

/** Restores the registry's maps and sets from JSON arrays. */
function reviver(_key: any, value: any) {
  if (typeof value === "object" && value !== null) {
    if (value.dataType === "Map") {
      return new Map(value.value);
    } else if (value.dataType === "Set") {
      return new Set(value.value);
    }
  }
  return value;
}

/** Encodes maps and sets as arrays. For database writes, it also collects signed requests. */
function replacer(key: string, value: unknown, payloads?: SavedPayloads) {
  if (value instanceof Map) {
    return {
      dataType: "Map",
      value: Array.from(value.entries()),
    };
  } else if (value instanceof Set) {
    return {
      dataType: "Set",
      value: Array.from(value.values()),
    };
  } else {
    return orderState.encode(key, value, payloads);
  }
}

/** Reads the orders and last processed block together. At startup it also reads signed requests and the last error notification time. */
async function readRegistrySnapshot(
  storage: DBService,
  network: string,
  startup?: { genesisBlockNumber: number }
) {
  const keys = [
    CONDITIONAL_ORDER_REGISTRY_STORAGE_KEY,
    CONDITIONAL_ORDER_REGISTRY_VERSION_KEY,
    LAST_PROCESSED_BLOCK_STORAGE_KEY,
  ];
  if (startup)
    keys.push(LAST_NOTIFIED_ERROR_STORAGE_KEY, orderState.privateKey);

  const [savedOrders, storedVersion, savedBlock, savedError, payloads] =
    await storage
      .getDB()
      .getMany(keys.map((key) => getNetworkStorageKey(key, network)));
  // Resuming after the saved block without its orders would skip every earlier registration.
  if (
    savedOrders === undefined &&
    (savedBlock !== undefined ||
      storedVersion !== undefined ||
      payloads !== undefined)
  ) {
    const start = startup
      ? ` (configured start: ${startup.genesisBlockNumber})`
      : "";
    throw new Error(`Missing order registry for network ${network}${start}`);
  }
  if (savedOrders === "") throw new Error("Invalid order registry");
  // The oldest registries have no version number and use the version 1 format.
  const version = Number(storedVersion ?? 1);
  if (
    !Number.isInteger(version) ||
    version < 1 ||
    version > CONDITIONAL_ORDER_REGISTRY_VERSION
  ) {
    throw new Error(`Invalid order registry version for network ${network}`);
  }
  const ownerOrders = parseConditionalOrders(savedOrders, version);
  if (
    !(ownerOrders instanceof Map) ||
    Array.from(ownerOrders.values()).some((orders) => !(orders instanceof Set))
  )
    throw new Error("Invalid order registry");

  if (startup) orderState.restore(ownerOrders, payloads);

  const numOrders = getOrdersCountFromOrdersPerOwner(ownerOrders);
  getLogger({ name: "readRegistrySnapshot" }).info(
    `Data size: ${savedOrders?.length}`,
    `Owners: ${ownerOrders.size}`,
    `Total orders: ${numOrders}`,
    `Network: ${network}`
  );

  return { ownerOrders, savedBlock, savedError, numOrders };
}

/** Restores the orders and computes any IDs missing from a version 1 registry. */
function parseConditionalOrders(
  serializedConditionalOrders: string | undefined,
  _version: number | undefined
): OrdersPerOwner {
  if (!serializedConditionalOrders) {
    return createNewOrderMap();
  }

  const ownerOrders: Map<
    Owner,
    Set<Omit<ConditionalOrder, "id"> & { id?: string }>
  > = JSON.parse(serializedConditionalOrders, reviver);

  if (_version && _version < 2) {
    for (const orders of ownerOrders.values()) {
      for (const order of orders.values()) {
        if (!order.id) {
          order.id = ConditionalOrderSdk.leafToId(order.params);
        }
      }
    }
  }

  return ownerOrders as OrdersPerOwner;
}

function createNewOrderMap(): OrdersPerOwner {
  return new Map<Owner, Set<ConditionalOrder>>();
}

function getOrdersCountFromOrdersPerOwner(
  ordersPerOwner: OrdersPerOwner
): number {
  let ordersCount = 0;

  for (const orders of ordersPerOwner.values()) {
    ordersCount += orders.size;
  }

  return ordersCount;
}
