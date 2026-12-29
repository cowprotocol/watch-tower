import {
  Order,
  OrderBalance,
  OrderKind,
  computeOrderUid,
} from "@cowprotocol/contracts";
import { SupportedChainId } from "@cowprotocol/cow-sdk";
import {
  OrderBookApi,
  OrderCreation,
  OrderPostError,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";
import {
  ConditionalOrder as ConditionalOrderSDK,
  PollParams,
  PollResult,
  PollResultCode,
  PollResultErrors,
  PollResultSuccess,
  formatEpoch,
} from "@cowprotocol/sdk-composable";
import { ethers } from "ethers";
import { BytesLike } from "ethers/lib/utils";

import {
  ChainContext,
  RPC_TIMEOUT_MS,
  WATCHDOG_TIMEOUT_DEFAULT_SECS,
} from "../../services/chain";
import { ConditionalOrder, OrderStatus } from "../../types";

import {
  GPV2SETTLEMENT,
  formatStatus,
  getLogger,
  handleOnChainCustomError,
  metrics,
  remainingRequestTime,
  TimeoutError,
  withTimeout,
} from "../../utils";
import { handlerFor } from "../handlers";
import { badOrder, policy } from "./filtering";
import { pollConditionalOrder } from "./poll";

const HANDLED_RESULT_CODES = [
  PollResultCode.SUCCESS,
  PollResultCode.TRY_AT_EPOCH,
  PollResultCode.TRY_ON_BLOCK,
  PollResultCode.TRY_NEXT_BLOCK,
  PollResultCode.DONT_TRY_AGAIN,
];
const ApiErrors = OrderPostError.errorType;
type DropApiErrorsArray = Array<OrderPostError.errorType | string>;
type NextBlockApiErrorsArray = Array<OrderPostError.errorType>;
type BackOffApiErrorsDelays = {
  [K in OrderPostError.errorType | string]?: number;
};

/**
 * Handle error that will return `TRY_NEXT_BLOCK`, so it doesn't throw but is re-attempted on next block
 */
const API_ERRORS_TRY_NEXT_BLOCK: NextBlockApiErrorsArray = [
  ApiErrors.QUOTE_NOT_FOUND,
  ApiErrors.INVALID_QUOTE,
  ApiErrors.INSUFFICIENT_VALID_TO,
  ApiErrors.INVALID_EIP1271SIGNATURE, // May happen momentarily if the order is placed as a new block hits
];

const ONE_MIN = 60;
const TEN_MINS = 10 * 60;
const ONE_HOUR = 60 * 60;
const API_ERRORS_BACKOFF: BackOffApiErrorsDelays = {
  [ApiErrors.INSUFFICIENT_ALLOWANCE]: TEN_MINS,
  [ApiErrors.INSUFFICIENT_BALANCE]: TEN_MINS,
  [ApiErrors.TOO_MANY_LIMIT_ORDERS]: ONE_HOUR,
  [ApiErrors.INVALID_APP_DATA]: ONE_MIN, // Give the user some time to upload the correct appData
};

/** How many times to retry on the very next block before backing off */
const TRY_NEXT_BLOCK_MAX_ATTEMPTS = 2;
/** Backoff applied once `TRY_NEXT_BLOCK_MAX_ATTEMPTS` is exhausted */
const ESCALATING_BACKOFF_DELAYS = [ONE_MIN, TEN_MINS, ONE_HOUR];

/**
 * Escalating backoff for API errors that are *usually* transient but, when
 * they aren't, would otherwise be retried on every single block forever.
 *
 * @param consecutiveFailures how many times in a row this order has failed,
 * including the current failure
 * @returns seconds to wait before the next attempt, or `undefined` to retry on
 * the next block
 */
export function escalatingRetryDelay(
  consecutiveFailures: number
): number | undefined {
  if (consecutiveFailures <= TRY_NEXT_BLOCK_MAX_ATTEMPTS) {
    return undefined;
  }

  const delay =
    ESCALATING_BACKOFF_DELAYS[
      consecutiveFailures - TRY_NEXT_BLOCK_MAX_ATTEMPTS - 1
    ];

  return (
    delay ?? ESCALATING_BACKOFF_DELAYS[ESCALATING_BACKOFF_DELAYS.length - 1]
  );
}

/**
 * Map a consecutive failure count onto the escalating retry progression: retry
 * on the next block while the failure may still be transient, then back off by
 * increasing amounts.
 */
function escalatingRetryResult(
  consecutiveFailures: number,
  blockTimestamp: number,
  reason: string
): Omit<PollResultSuccess, "order" | "signature"> | PollResultErrors {
  const retryDelay = escalatingRetryDelay(consecutiveFailures);

  if (retryDelay === undefined) {
    return { result: PollResultCode.TRY_NEXT_BLOCK, reason };
  }

  const nextPollTimestamp = blockTimestamp + retryDelay;

  return {
    result: PollResultCode.TRY_AT_EPOCH,
    epoch: nextPollTimestamp,
    reason: `${reason}. Failed ${consecutiveFailures} times in a row, scheduling next polling in ${Math.floor(
      retryDelay / 60
    )} minutes, at ${nextPollTimestamp} ${formatEpoch(nextPollTimestamp)}`,
  };
}

const API_ERRORS_DROP: DropApiErrorsArray = [
  ApiErrors.SELL_AMOUNT_OVERFLOW, // Implies a `feeAmount` has been set and `sellAmount` + `feeAmount` > `type(uint256).max`
  ApiErrors.TRANSFER_SIMULATION_FAILED, // Sell token can't be transferred, drop it
  ApiErrors.ZERO_AMOUNT, // Any order with zero amount indicates bad logic, drop it
  ApiErrors.UNSUPPORTED_BUY_TOKEN_DESTINATION,
  ApiErrors.TOO_MUCH_GAS, // Order is too large, likely some bad logic, drop it
  ApiErrors.UNSUPPORTED_SELL_TOKEN_SOURCE,
  ApiErrors.UNSUPPORTED_ORDER_TYPE,
  ApiErrors.EXCESSIVE_VALID_TO, // Order is too far in the future, likely some bad logic, drop it
  ApiErrors.INVALID_NATIVE_SELL_TOKEN,
  ApiErrors.SAME_BUY_AND_SELL_TOKEN,
  ApiErrors.UNSUPPORTED_TOKEN,
  ApiErrors.APPDATA_FROM_MISMATCH, // AppData doesn't have the expected `from` value, drop it
];

// Impossible to reach API errors:
// ApiErrors.MissingFrom - we control this in the watch-tower and is set when the order is created
// ApiErrors.WrongOwner - this is always the from as it's an EIP-1271 signature
// ApiErrors.InvalidSignature - only for EOA signatures and we don't use them
// ApiErrors.IncompatibleSigningScheme - we control this in the watch-tower
// `AppDataHashMismatch` requires both the appData document and its hash. `postDiscreteOrder` sends only the hash.

const ordinaryPreviews = new WeakMap<
  ConditionalOrder,
  { tx: string; result: PollResult }
>();
// A live poll can run out of time while the SDK is still submitting the order.
const pendingPosts = new WeakMap<
  ConditionalOrder,
  { uid: string; post: ReturnType<typeof postDiscreteOrder> }
>();
const resumeRule = new WeakMap<Set<ConditionalOrder>, ConditionalOrder>();
const CHUNK_SIZE = 50; // How many orders to process before saving
/** `lastApiError` value used to scope a run of consecutive request timeouts */
const TIMEOUT_ERROR_KEY = "Timeout";

/**
 * Upper bound on a single `sendOrder` call, including the SDK's internal
 * retries.
 *
 * Must stay below `WATCHDOG_TIMEOUT_DEFAULT_SECS` so one wedged socket cannot
 * on its own push the chain watcher past the watchdog deadline. Still ~6x the
 * observed p99 (~3.4s), leaving room for the SDK to retry transport failures.
 *
 * Note this bounds a *single* call, not a whole block pass - a pass posting
 * many orders can still exceed the watchdog if each one is slow.
 */
export const ORDER_BOOK_API_TIMEOUT_MS = 40_000;

/** Polling finished and the registry was saved, but one or more orders failed. */
export class OrderPollError extends Error {}

/** Leave half the window for other work and at least a second for queued blocks sharing a timestamp. */
export function handlerPollDeadline(
  watchdogTimeout = WATCHDOG_TIMEOUT_DEFAULT_SECS,
  previousBlockTimestamp?: number
) {
  const now = Date.now();
  const elapsed =
    previousBlockTimestamp === undefined
      ? 0
      : Math.max(0, now - previousBlockTimestamp * 1000);
  const remaining = watchdogTimeout * 1000 - elapsed;
  const reserve = watchdogTimeout > 1 ? 1_000 : 0;
  const budget = Math.min(Math.floor(remaining / 2), remaining - reserve);
  return now + Math.max(0, Math.min(RPC_TIMEOUT_MS, budget));
}

function resumeAt<T>(items: Iterable<T>, match: (item: T) => boolean) {
  const entries = Array.from(items);
  const start = entries.findIndex(match);
  return start > 0
    ? entries.slice(start).concat(entries.slice(0, start))
    : entries;
}

/** Polls the selected owners' conditional orders and submits any orders they produce, unless this is a dry run. */
export async function checkForAndPlaceOrder(
  context: ChainContext,
  block: ethers.providers.Block,
  deadline?: number,
  scope?: "ordinary" | "handler"
) {
  const { chainId, registry, filterPolicy, addresses } = context;
  const isSelected = policy.selectedOwners(addresses);
  const { ownerOrders, numOrders, numOwners } = registry;

  const { number: blockNumber, timestamp: blockTimestamp } = block;

  let hasErrors = false;
  let ownerCounter = 0;
  let orderCounter = 0;
  let updatedCount = 0;
  let checkpoint = Promise.resolve();
  let firstDeferred = Infinity;

  const loggerParams = {
    name: "checkForAndPlaceOrder",
    chainId,
    blockNumber,
  };
  const log = getLogger(loggerParams);
  log.debug(`The registry has ${numOwners} owners and ${numOrders} orders`);

  // Remove expired order IDs before the first registry write of this poll.
  const pruned = registry.prune(blockTimestamp);
  if (pruned > 0) {
    log.debug(`Pruned ${pruned} expired discrete orders`);
  }

  /** Polls one owner's conditional orders in sequence, even when other owners run in parallel. */
  async function pollOwner(owner: string, orders: Set<ConditionalOrder>) {
    const ownerNumber = ++ownerCounter;
    const log = getLogger({
      ...loggerParams,
      ownerNumber,
    });

    function stopWatching(order: ConditionalOrder) {
      orders.delete(order);
      metrics.activeOrdersTotal.labels(chainId.toString()).dec();
    }

    log.debug(
      `Process owner ${ownerNumber}/${numOwners}. Owner=${owner}. Orders=${orders.size}`
    );

    const next = resumeRule.get(orders);
    if (next) resumeRule.delete(orders);
    const conditionalOrders = next
      ? resumeAt(orders, (order) => order === next)
      : orders;

    // An owner that already went first must yield, even if it has more rules.
    let hadFullTurn = false;
    function deferIfOutOfTime() {
      const handler = context.orderHandler;
      if (!handler?.poll || deadline === undefined || Date.now() < deadline)
        return false;
      if (!hadFullTurn && ownerNumber < firstDeferred) {
        firstDeferred = ownerNumber;
        handler.resumeOwner = owner;
      }
      return true;
    }

    for (const conditionalOrder of conditionalOrders) {
      const handler = handlerFor(context, conditionalOrder.params.handler);
      if (scope && scope !== (handler?.poll ? "handler" : "ordinary")) continue;
      const orderNumber = ++orderCounter;

      const log = getLogger({
        ...loggerParams,
        blockNumber,
        ownerNumber,
        orderNumber,
      });

      // Older records lack a creation time. Start their presign timeout on the first poll.
      if (conditionalOrder.createdAtEpoch === undefined) {
        conditionalOrder.createdAtEpoch = blockTimestamp;
      }

      const logOrderDetails = `Processing order ${orderNumber}/${numOrders} with ID ${conditionalOrder.id} from TX ${conditionalOrder.tx} with params:`;

      const hints = context.dryRun
        ? handler?.poll
          ? (handler.previewHints ??= new WeakMap())
          : ordinaryPreviews
        : undefined;
      let lastHint = conditionalOrder.pollResult?.result;
      if (hints) {
        // An edit keeps the same object. Ignore the preview's next poll time if the registration transaction changed.
        const hint = hints.get(conditionalOrder);
        lastHint = hint?.tx === conditionalOrder.tx ? hint.result : undefined;
        if (lastHint?.result === PollResultCode.DONT_TRY_AGAIN) continue;
      }

      if (filterPolicy) {
        const filterResult = filterPolicy.preFilter({
          conditionalOrderId: conditionalOrder.id,
          transaction: conditionalOrder.tx,
          owner,
          conditionalOrderParams: conditionalOrder.params,
          ownerSelected: Boolean(addresses && handler?.registration),
        });

        switch (filterResult) {
          case policy.FilterAction.DROP:
            log.info("Dropping conditional order. Reason: AcceptPolicy: DROP");
            // The saved UID still reserves its borrower and market until expiry.
            if (
              !context.dryRun &&
              (conditionalOrder.aave?.attempt?.validTo ?? 0) <= blockTimestamp
            )
              stopWatching(conditionalOrder);
            continue;
          case policy.FilterAction.SKIP:
            log.debug("Skipping conditional order. Reason: AcceptPolicy: SKIP");
            continue;
        }
      }

      if (
        lastHint?.result === PollResultCode.TRY_AT_EPOCH &&
        blockTimestamp < lastHint.epoch
      ) {
        log.debug(
          `Skipping conditional order. Reason: Not due yet (TRY_AT_EPOCH=${
            lastHint.epoch
          }, ${formatEpoch(lastHint.epoch)}). ${logOrderDetails}`,
          conditionalOrder.params
        );
        continue;
      }

      if (
        lastHint?.result === PollResultCode.TRY_ON_BLOCK &&
        blockNumber < lastHint.blockNumber
      ) {
        log.debug(
          `Skipping conditional order. Reason: Not due yet (TRY_ON_BLOCK=${
            lastHint.blockNumber
          }, in ${
            lastHint.blockNumber - blockNumber
          } blocks). ${logOrderDetails}`,
          conditionalOrder.params
        );
        continue;
      }

      if (deferIfOutOfTime()) {
        if (orders.size > 1 && !resumeRule.has(orders))
          resumeRule.set(orders, conditionalOrder);
        continue;
      }
      hadFullTurn ||= updatedCount === 0;

      log.info(`${logOrderDetails}`, conditionalOrder.params);

      const registrationTx = conditionalOrder.tx;
      const pollResult = await processConditionalOrder(
        owner,
        conditionalOrder,
        blockTimestamp,
        blockNumber,
        context,
        ownerNumber,
        orderNumber,
        context.orderHandler?.poll ? deadline : undefined
      );

      // A new registration clears the old schedule. Ignore a late result that would put it back.
      if (registrationTx !== conditionalOrder.tx) continue;

      if (pollResult.result === PollResultCode.TRY_NEXT_BLOCK)
        deferIfOutOfTime();

      if (hints) {
        hints.set(conditionalOrder, {
          tx: conditionalOrder.tx,
          result: pollResult,
        });
      } else {
        if (pollResult.result === PollResultCode.DONT_TRY_AGAIN) {
          stopWatching(conditionalOrder);
        }
        conditionalOrder.pollResult = {
          lastExecutionTimestamp: blockTimestamp,
          blockNumber,
          result: pollResult,
        };
      }
      if (++updatedCount % CHUNK_SIZE === 0) {
        log.debug(`Processed ${updatedCount}, saving registry`);
        checkpoint = checkpoint.then(() => registry.write());
        await checkpoint;
      }

      const unexpectedError =
        pollResult?.result === PollResultCode.UNEXPECTED_ERROR;

      const isError = pollResult.result !== PollResultCode.SUCCESS;
      const resultDescription =
        pollResult.result +
        (isError && pollResult.reason ? `. Reason: ${pollResult.reason}` : "");

      log[unexpectedError ? "error" : "info"](
        `Check conditional order result for order ${
          conditionalOrder.id
        }: ${getEmojiByPollResult(pollResult?.result)} ${resultDescription}`
      );
      if (unexpectedError) {
        log.error(
          `UNEXPECTED_ERROR for order ${conditionalOrder.id}. Details:`,
          pollResult.error
        );
      }

      hasErrors ||= unexpectedError;
    }
  }

  const group: Promise<void>[] = [];
  const concurrency = context.orderHandler?.concurrency ?? 1;
  /** Waits for all owners in the current group to finish before throwing the first error, if any. */
  async function flush() {
    const results = await Promise.allSettled(group.splice(0));
    for (const result of results) {
      if ("reason" in result) throw result.reason;
    }
  }

  // Rotate only after a timeout, without changing the registry.
  const resume = context.orderHandler?.resumeOwner;
  let owners: Iterable<[string, Set<ConditionalOrder>]> = ownerOrders;
  if (resume && context.orderHandler) {
    delete context.orderHandler.resumeOwner;
    owners = resumeAt(ownerOrders, ([owner]) => owner === resume);
  }
  for (const [owner, orders] of owners) {
    // A previous run may have saved orders for owners outside the current `--only-owner` list.
    if (!isSelected(owner)) continue;
    const canRunTogether =
      concurrency > 1 &&
      Array.from(orders).every(
        (order) => handlerFor(context, order.params.handler) !== undefined
      );
    if (canRunTogether) {
      group.push(pollOwner(owner, orders));
      if (group.length === concurrency) await flush();
    } else {
      // An owner with any standard order waits for earlier polls to finish and runs alone.
      if (group.length) await flush();
      await pollOwner(owner, orders);
    }
  }
  if (group.length) await flush();
  if (scope && orderCounter === 0 && pruned === 0) return;

  for (const [owner, conditionalOrders] of ownerOrders) {
    if (conditionalOrders.size === 0) {
      ownerOrders.delete(owner);
      metrics.activeOwnersTotal.labels(chainId.toString()).dec();
    }
  }

  // Save the registry before throwing if any poll returned `UNEXPECTED_ERROR`.
  await registry.write();

  log.debug(
    `After processing orders. Owners=${registry.numOwners}, Orders=${registry.numOrders}`
  );

  if (hasErrors) {
    throw new OrderPollError(
      "At least one unexpected error processing conditional orders"
    );
  }
}

/** Polls one conditional order and returns its result. */
async function processConditionalOrder(
  owner: string,
  conditionalOrder: ConditionalOrder,
  blockTimestamp: number,
  blockNumber: number,
  context: ChainContext,
  ownerNumber: number,
  orderNumber: number,
  deadline?: number
): Promise<PollResult> {
  const { provider, orderBookApi, dryRun, chainId } = context;
  const { handler } = conditionalOrder.params;

  const log = getLogger({
    name: "processConditionalOrder",
    chainId,
    blockNumber,
    ownerNumber,
    orderNumber,
  });
  const metricLabels = [
    chainId.toString(),
    handler,
    owner,
    conditionalOrder.id,
  ];
  try {
    metrics.pollingRunsTotal.labels(...metricLabels).inc();

    const custom = handlerFor(context, handler);
    if (custom?.poll) {
      return await custom.poll({
        context,
        owner,
        rule: conditionalOrder,
        blockNumber,
        blockTimestamp,
        deadline: deadline ?? handlerPollDeadline(context.watchdogTimeout),
        computeUid: (order) => getOrderUid(chainId, order, owner),
        metricLabels,
      });
    }

    const proof = conditionalOrder.proof
      ? conditionalOrder.proof.path.map((c) => c.toString())
      : [];
    const offchainInput = "0x";

    const pollParams: PollParams = {
      owner,
      chainId,
      proof,
      offchainInput,
      blockInfo: {
        blockTimestamp,
        blockNumber,
      },
      provider,
      orderBookApi,
    };

    const wait = <T>(request: Promise<T>) => {
      if (deadline === undefined) return request;
      const ms = remainingRequestTime(deadline, RPC_TIMEOUT_MS);
      return withTimeout(request, ms, "poll order");
    };
    const pending = !dryRun && pendingPosts.get(conditionalOrder);
    if (pending) {
      const result = await wait(pending.post);
      pendingPosts.delete(conditionalOrder);
      if (result.result !== PollResultCode.SUCCESS) return result;
      conditionalOrder.orders.set(pending.uid, OrderStatus.SUBMITTED);
    }

    const read = pollConditionalOrder(
      conditionalOrder.id,
      pollParams,
      conditionalOrder.params,
      chainId,
      blockNumber,
      ownerNumber,
      orderNumber
    );

    let pollResult = await wait(read);
    if (!pollResult) {
      // Unsupported Order Type (unknown handler)
      // For now, fallback to legacy behavior
      // TODO: Decide in the future what to do. Probably, move the error handling to the SDK and kill the poll Legacy
      const legacy = metrics.measureTime({
        action: () =>
          pollLegacy(
            context,
            owner,
            conditionalOrder,
            proof,
            offchainInput,
            blockNumber,
            ownerNumber,
            orderNumber
          ),
        labelValues: metricLabels,
        durationMetric: metrics.pollingOnChainDurationSeconds,
        totalRunsMetric: metrics.pollingOnChainChecksTotal,
      });
      pollResult = await wait(legacy);
    }

    // This should be impossible to reach, but satisfies the compiler
    if (pollResult === undefined) {
      throw new Error("Unexpected error: pollResult is undefined");
    }

    // Error polling
    if (pollResult.result !== PollResultCode.SUCCESS) {
      return pollResult;
    }

    const { order, signature } = pollResult;

    const orderToSubmit: Order = {
      ...order,
      appData: order.appData as string,
      kind: kindToString(order.kind as string),
      sellTokenBalance: balanceToString(order.sellTokenBalance as string),
      buyTokenBalance: balanceToString(order.buyTokenBalance as string),
      validTo: Number(order.validTo),
    };

    // We now have the order, so we can validate it. This will throw if the order is invalid
    // and we will catch it below.
    try {
      badOrder.check(orderToSubmit);
    } catch (e: any) {
      return {
        result: PollResultCode.DONT_TRY_AGAIN,
        reason: `Invalid order: ${e.message}`,
      };
    }

    // calculate the orderUid
    const orderUid = getOrderUid(chainId, orderToSubmit, owner);

    // Place order, if the orderUid has not been submitted or filled
    if (!conditionalOrder.orders.has(orderUid)) {
      if (deadline !== undefined && Date.now() >= deadline)
        return {
          result: PollResultCode.TRY_NEXT_BLOCK,
          reason: "Poll deadline reached",
        };
      const post = postDiscreteOrder({
        conditionalOrder,
        orderUid,
        order: { ...orderToSubmit, from: owner, signature },
        orderBookApi,
        blockTimestamp,
        dryRun,
        metricLabels,
        chainId,
        blockNumber,
        ownerNumber,
        orderNumber,
      });

      if (!dryRun && deadline !== undefined)
        pendingPosts.set(conditionalOrder, { uid: orderUid, post });
      const placeOrderResult = await wait(post);
      pendingPosts.delete(conditionalOrder);

      // In case of error, return early
      if (placeOrderResult.result !== PollResultCode.SUCCESS) {
        return placeOrderResult;
      }

      // Mark order as submitted
      if (!dryRun) conditionalOrder.orders.set(orderUid, OrderStatus.SUBMITTED);
    } else {
      const orderStatus = conditionalOrder.orders.get(orderUid);
      log.info(
        `OrderUid ${orderUid} status: ${
          orderStatus ? formatStatus(orderStatus) : "Not found"
        }`
      );
    }

    // Success!
    return {
      result: PollResultCode.SUCCESS,
      order,
      signature,
    };
  } catch (e: any) {
    if (e instanceof TimeoutError && deadline !== undefined)
      return { result: PollResultCode.TRY_NEXT_BLOCK, reason: e.message };
    metrics.pollingUnexpectedErrorsTotal.labels(...metricLabels).inc();
    return {
      result: PollResultCode.UNEXPECTED_ERROR,
      error: e,
      reason:
        "Unhandled error processing conditional order" +
        (e.message ? `: ${e.message}` : ""),
    };
  }
}

/** Builds the order ID from the signed order digest, owner and expiry. The digest includes the chain and Settlement contract. */
function getOrderUid(
  chainId: SupportedChainId,
  orderToSubmit: Order,
  owner: string
) {
  return computeOrderUid(
    {
      name: "Gnosis Protocol",
      version: "v2",
      chainId: chainId,
      verifyingContract: GPV2SETTLEMENT,
    },
    {
      ...orderToSubmit,
      receiver:
        orderToSubmit.receiver === ethers.constants.AddressZero
          ? undefined
          : orderToSubmit.receiver,
    },
    owner
  );
}

/**
 * Print a list of all the orders that were placed and not filled
 *
 * @param orders All the orders that are being tracked
 */
export const _printUnfilledOrders = (orders: Map<BytesLike, OrderStatus>) => {
  const unfilledOrders = Array.from(orders.entries())
    .filter(([_orderUid, status]) => status === OrderStatus.SUBMITTED) // as SUBMITTED != FILLED
    .map(([orderUid, _status]) => orderUid)
    .join(", ");

  if (unfilledOrders) {
    console.log(`Unfilled Orders: `, unfilledOrders);
  }
};

/**
 * Place a new order
 * @param order to be placed on the cow protocol api
 * @param apiUrl rest api url
 */
export async function postDiscreteOrder(params: {
  conditionalOrder: ConditionalOrder;
  orderUid: string;
  order: any;
  orderBookApi: OrderBookApi;
  blockTimestamp: number;
  dryRun: boolean;
  metricLabels: string[];
  chainId: SupportedChainId;
  blockNumber: number;
  ownerNumber: number;
  orderNumber: number;
}): Promise<Omit<PollResultSuccess, "order" | "signature"> | PollResultErrors> {
  const {
    conditionalOrder,
    orderUid,
    order,
    orderBookApi,
    blockTimestamp,
    dryRun,
    metricLabels,
    chainId,
    blockNumber,
    ownerNumber,
    orderNumber,
  } = params;
  const log = getLogger({
    name: "postDiscreteOrder",
    chainId,
    blockNumber,
    ownerNumber,
    orderNumber,
  });

  try {
    const postOrder: OrderCreation = {
      kind: order.kind,
      from: order.from,
      sellToken: order.sellToken,
      buyToken: order.buyToken,
      sellAmount: order.sellAmount.toString(),
      buyAmount: order.buyAmount.toString(),
      receiver: order.receiver,
      feeAmount: order.feeAmount.toString(),
      validTo: order.validTo,
      appData: order.appData,
      partiallyFillable: order.partiallyFillable,
      sellTokenBalance: order.sellTokenBalance,
      buyTokenBalance: order.buyTokenBalance,
      signingScheme: SigningScheme.EIP1271,
      signature: order.signature,
    };

    // If the operation is a dry run, don't post to the API
    log.info(
      `Post order ${orderUid} (ID=${conditionalOrder.id}, TX=${conditionalOrder.tx})`
    );
    log.debug(`Post order ${orderUid} details`, postOrder);
    if (!dryRun) {
      const orderUid = await withTimeout(
        orderBookApi.sendOrder(postOrder),
        ORDER_BOOK_API_TIMEOUT_MS,
        `sendOrder (ID=${conditionalOrder.id})`
      );
      metrics.orderBookDiscreteOrdersTotal.labels(...metricLabels).inc();
      log.info(`API response`, { orderUid });

      // The order was accepted, so any previous backoff no longer applies
      conditionalOrder.consecutiveApiFailures = 0;
      conditionalOrder.lastApiError = undefined;
    }
  } catch (error: any) {
    let reasonError = "Error placing order in API";

    // A timeout carries no response to classify, but it is still a transient
    // orderbook failure. Back it off on the same progression as one, rather
    // than reporting an unexpected error and retrying on every block - if the
    // API is unreachable, every order would otherwise pay the full timeout
    // once per block.
    if (error instanceof TimeoutError) {
      const consecutiveFailures =
        conditionalOrder.lastApiError === TIMEOUT_ERROR_KEY
          ? (conditionalOrder.consecutiveApiFailures ?? 0) + 1
          : 1;
      conditionalOrder.consecutiveApiFailures = consecutiveFailures;
      conditionalOrder.lastApiError = TIMEOUT_ERROR_KEY;

      metrics.orderBookErrorsTotal
        .labels(...metricLabels, "timeout", "Timeout")
        .inc();
      log.info(`Unable to place order in API. Result: timeout`, error.message);

      return escalatingRetryResult(
        consecutiveFailures,
        blockTimestamp,
        `OrderBook API timeout: ${error.message}`
      );
    }

    if (error.response) {
      const { status } = error.response;
      const { body } = error;

      // The backoff tiers mean "this order keeps failing the same way", so a
      // different rejection restarts the count rather than inheriting the
      // penalty accrued by an unrelated error.
      const apiError = body?.errorType as string | undefined;
      const consecutiveFailures =
        conditionalOrder.lastApiError === apiError
          ? (conditionalOrder.consecutiveApiFailures ?? 0) + 1
          : 1;
      conditionalOrder.consecutiveApiFailures = consecutiveFailures;
      conditionalOrder.lastApiError = apiError;

      const handleErrorResult = handleOrderBookError(
        status,
        body,
        error,
        blockTimestamp,
        metricLabels,
        consecutiveFailures
      );

      // A duplicated order means it is already in the orderbook - treat that
      // as acceptance so we don't back off a perfectly healthy order.
      if (handleErrorResult.result === PollResultCode.SUCCESS) {
        conditionalOrder.consecutiveApiFailures = 0;
        conditionalOrder.lastApiError = undefined;
      }
      const isHandled = HANDLED_RESULT_CODES.includes(handleErrorResult.result);
      const logLevel = isHandled ? "info" : "error";
      log[logLevel](
        `${
          isHandled ? "Unable to place" : "Error placing"
        } order in API. Result: ${status}`,
        body
      );

      return handleErrorResult;
    } else if (error.request) {
      // The request was made but no response was received
      // `error.request` is an instance of XMLHttpRequest in the browser and an instance of
      // http.ClientRequest in node.js
      reasonError += `Unresponsive API: ${error.request}`;
    } else if (error.message) {
      // Something happened in setting up the request that triggered an Error,
      // including a `TimeoutError` from the `withTimeout` wrapper.
      reasonError += `. Internal Error: ${error.message}`;
    } else {
      reasonError += `. Unhandled Error: ${error.message}`;
    }

    return {
      result: PollResultCode.UNEXPECTED_ERROR,
      reason: reasonError,
      error,
    };
  }

  return { result: PollResultCode.SUCCESS };
}

export function handleOrderBookError(
  status: any,
  body: any,
  error: any,
  blockTimestamp: number,
  metricLabels: string[],
  consecutiveFailures: number
): Omit<PollResultSuccess, "order" | "signature"> | PollResultErrors {
  const apiError = body?.errorType as OrderPostError.errorType;
  metrics.orderBookErrorsTotal
    .labels(...metricLabels, status.toString(), apiError)
    .inc();
  switch (status) {
    case 400:
      // The order is in the OrderBook, all good :)
      if (apiError === ApiErrors.DUPLICATED_ORDER) {
        return {
          result: PollResultCode.SUCCESS,
        };
      }

      // It's possible that an order has not enough allowance or balance.
      // Returning DONT_TRY_AGAIN would be to drastic, but we can give the WatchTower a break by scheduling next attempt in a few minutes
      // This why, we don't so it doesn't try in every block
      const backOffDelay = API_ERRORS_BACKOFF[apiError];
      if (backOffDelay) {
        const nextPollTimestamp = blockTimestamp + backOffDelay;
        return {
          result: PollResultCode.TRY_AT_EPOCH,
          epoch: nextPollTimestamp,
          reason: `Not enough allowance/balance (${apiError}). Scheduling next polling in ${Math.floor(
            backOffDelay / 60
          )} minutes, at ${nextPollTimestamp} ${formatEpoch(
            nextPollTimestamp
          )}`,
        };
      }

      // Handle some errors, that might be solved in the next block. These are
      // only *usually* transient though - an order that keeps being rejected
      // would otherwise be re-posted on every block forever, so back off
      // progressively the longer it keeps failing.
      if (API_ERRORS_TRY_NEXT_BLOCK.includes(apiError)) {
        return escalatingRetryResult(
          consecutiveFailures,
          blockTimestamp,
          `OrderBook API Known Error: ${apiError}, ${body?.description}`
        );
      }

      // Drop orders that have some element of invalidity
      if (API_ERRORS_DROP.includes(apiError)) {
        return {
          result: PollResultCode.DONT_TRY_AGAIN,
          reason: `OrderBook API Known Error: ${apiError}, ${body?.description}`,
        };
      }

      break;
    case 403:
      // The account has been explicitly deny listed by the API, drop the order
      return {
        result: PollResultCode.DONT_TRY_AGAIN,
        reason: `Account has been explicitly deny listed`,
      };
    case 404:
      // No liquidity found when quoting the order - may turn up again at some stage
      const nextPollTimestamp = blockTimestamp + TEN_MINS;
      return {
        result: PollResultCode.TRY_AT_EPOCH,
        epoch: nextPollTimestamp,
        reason: `No liquidity found when quoting order. Scheduling next polling in ${Math.floor(
          TEN_MINS / 60
        )} minutes, at ${nextPollTimestamp} ${formatEpoch(nextPollTimestamp)}`,
      };
    case 429:
      // Too many orders placed, back off for a while
      const nextPollTimestamp429 = blockTimestamp + TEN_MINS;
      return {
        result: PollResultCode.TRY_AT_EPOCH,
        epoch: nextPollTimestamp429,
        reason: `Too many orders placed. Scheduling next polling in ${Math.floor(
          TEN_MINS / 60
        )} minutes, at ${nextPollTimestamp429} ${formatEpoch(
          nextPollTimestamp429
        )}`,
      };
  }

  return {
    result: PollResultCode.UNEXPECTED_ERROR,
    reason: `OrderBook API Unknown Error: ${apiError}, ${body?.description}`,
    error,
  };
}

async function pollLegacy(
  context: ChainContext,
  owner: string,
  conditionalOrder: ConditionalOrder,
  proof: string[],
  offchainInput: string,
  blockNumber: number,
  ownerNumber: number,
  orderNumber: number
): Promise<PollResult> {
  const { contract, multicall, chainId } = context;
  const log = getLogger({
    name: "pollLegacy",
    chainId,
    blockNumber,
    ownerNumber,
    orderNumber,
  });
  const { composableCow: target } = conditionalOrder;
  const { handler } = conditionalOrder.params;
  // as we going to use multicall, with `aggregate3Value`, there is no need to do any simulation as the
  // calls are guaranteed to pass, and will return the results, or the reversion within the ABI-encoded data.
  // By not using `populateTransaction`, we avoid an `eth_estimateGas` RPC call.
  const callData = contract.interface.encodeFunctionData(
    "getTradeableOrderWithSignature",
    [owner, conditionalOrder.params, offchainInput, proof]
  );
  const id = ConditionalOrderSDK.leafToId(conditionalOrder.params);
  const metricLabels = [chainId.toString(), owner, handler, id];

  try {
    const lowLevelCall = await multicall.callStatic.aggregate3Value([
      {
        target,
        allowFailure: true,
        value: 0,
        callData,
      },
    ]);

    const [{ success, returnData }] = lowLevelCall;

    if (success) {
      try {
        // Decode the returnData to get the order and signature tuple
        const { order, signature } = contract.interface.decodeFunctionResult(
          "getTradeableOrderWithSignature",
          returnData
        );
        return {
          result: PollResultCode.SUCCESS,
          order,
          signature,
        };
      } catch (error: any) {
        log.error(`ethers/decodeFunctionResult Unexpected error`, error);
        metrics.pollingOnChainEthersErrorsTotal.labels(...metricLabels).inc();
        return {
          result: PollResultCode.DONT_TRY_AGAIN,
          reason:
            "UnexpectedErrorName: Data decoding failure" +
            (error.message ? `: ${error.message}` : ""),
        };
      }
    }

    // If the low-level call failed, per the `ComposableCoW` interface, the contract is attempting to
    // provide hints to the watch-tower. But, we can't trust all the data returned as there may be
    // order types created that are _not_ adhering to the interface (and are therefore invalid).
    return handleOnChainCustomError({
      owner,
      chainId,
      target,
      callData,
      revertData: returnData,
      metricLabels,
      blockNumber,
      ownerNumber,
      orderNumber,
    });
  } catch (error: any) {
    // We can only get here from some provider / ethers failure. As the contract hasn't had it's say
    // we will defer to try again.
    log.error(`ethers/call Unexpected error`, error);
    metrics.pollingOnChainEthersErrorsTotal.labels(...metricLabels).inc();
    return {
      result: PollResultCode.TRY_NEXT_BLOCK,
      reason:
        "UnexpectedErrorName: Unexpected error" +
        (error.message ? `: ${error.message}` : ""),
    };
  }
}

/**
 * Convert an order kind hash to a string
 * @param kind of order in hash format
 * @returns string representation of the order kind
 */
export const kindToString = (kind: string) => {
  if (
    kind ===
    "0xf3b277728b3fee749481eb3e0b3b48980dbbab78658fc419025cb16eee346775"
  ) {
    return OrderKind.SELL;
  } else if (
    kind ===
    "0x6ed88e868af0a1983e3886d5f3e95a2fafbd6c3450bc229e27342283dc429ccc"
  ) {
    return OrderKind.BUY;
  } else {
    throw new Error(`Unknown kind: ${kind}`);
  }
};

/**
 * Convert a balance source/destination hash to a string
 * @param balance balance source/destination hash
 * @returns string representation of the balance
 * @throws if the balance is not recognized
 */
export const balanceToString = (balance: string) => {
  if (
    balance ===
    "0x5a28e9363bb942b639270062aa6bb295f434bcdfc42c97267bf003f272060dc9"
  ) {
    return OrderBalance.ERC20;
  } else if (
    balance ===
    "0xabee3b73373acd583a130924aad6dc38cfdc44ba0555ba94ce2ff63980ea0632"
  ) {
    return OrderBalance.EXTERNAL;
  } else if (
    balance ===
    "0x4ac99ace14ee0a5ef932dc609df0943ab7ac16b7583634612f8dc35a4289a6ce"
  ) {
    return OrderBalance.INTERNAL;
  } else {
    throw new Error(`Unknown balance type: ${balance}`);
  }
};
function getEmojiByPollResult(result?: PollResultCode) {
  if (!result) {
    return "";
  }

  switch (result) {
    case PollResultCode.SUCCESS:
      return "✅";

    case PollResultCode.DONT_TRY_AGAIN:
      return "✋";

    case PollResultCode.TRY_AT_EPOCH:
    case PollResultCode.TRY_ON_BLOCK:
      return "🕣";

    case PollResultCode.TRY_NEXT_BLOCK:
      return "👀";

    default:
      return "❌";
  }
}
