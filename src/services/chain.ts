import {
  ApiBaseUrls,
  setGlobalAdapter,
  SupportedChainId,
} from "@cowprotocol/cow-sdk";
import { OrderBookApi } from "@cowprotocol/sdk-order-book";
import { EthersV5Adapter } from "@cowprotocol/sdk-ethers-v5-adapter";
import { ethers, providers } from "ethers";
import { DBService } from ".";
import { createBlockReader } from "./blockReader";
import type { AaveDeployment } from "../domain/aave/market";
import type { OrderHandler } from "../domain/handlers";
import { AaveRegistration } from "../domain/aave/registration";
import { pollAaveProtection } from "../domain/aave/poller";
import { readAaveConfig } from "../domain/aave/config";
import { processNewOrderEvent } from "../domain/events";
import {
  checkForAndPlaceOrder,
  handlerPollDeadline,
  OrderPollError,
} from "../domain/polling";
import { policy } from "../domain/polling/filtering";
import {
  ComposableCoW,
  ContextOptions,
  Multicall3,
  Multicall3__factory,
  Registry,
  RegistryBlock,
} from "../types";
import {
  composableCowContract,
  getLogger,
  isRunningInKubernetesPod,
  LoggerWithMethods,
  metrics,
  withRetry,
  withTimeout,
} from "../utils";

const WATCHDOG_FREQUENCY_SECS = 5; // 5 seconds
export const WATCHDOG_TIMEOUT_DEFAULT_SECS = 60;

/**
 * Upper bound on a single RPC call made from the block processing path, where
 * work is serialised behind the watchdog and must fail fast.
 */
export const RPC_TIMEOUT_MS = 30_000;

/**
 * Upper bound on a single warm-up RPC call.
 *
 * Deliberately far larger than `RPC_TIMEOUT_MS`: warm-up pages over `pageSize`
 * blocks at a time and a cold-start backfill can legitimately take minutes per
 * page on a rate limited RPC. Retrying would not help there - every attempt
 * would hit the same deadline - and the failure exits the whole process. This
 * only exists so a genuinely hung socket eventually errors instead of hanging
 * warm-up forever.
 */
export const WARM_UP_RPC_TIMEOUT_MS = 180_000;

/** Warm-up RPC calls are retried rather than crashing the whole run */
const WARM_UP_RPC_ATTEMPTS = 5;
const WARM_UP_RPC_BASE_DELAY_MS = 1_000;

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const PAGE_SIZE_DEFAULT = 5000;

const SDK_BACKOFF_NUM_OF_ATTEMPTS = 5;
let sdkAdapter: EthersV5Adapter | undefined;

function configureSdkAdapters(provider: providers.Provider): EthersV5Adapter {
  if (!sdkAdapter) {
    sdkAdapter = new EthersV5Adapter({ provider });
    setGlobalAdapter(sdkAdapter);
  }

  return sdkAdapter;
}

export enum ChainSync {
  /** The chain is currently in the warm-up phase, synchronising from contract genesis or lastBlockProcessed */
  SYNCING = "SYNCING",
  /** The chain is in sync with the latest block */
  IN_SYNC = "IN_SYNC",
  /** The chain is in an unknown state based on duration of time since a block was processed */
  UNKNOWN = "UNKNOWN",
}

type Chains = { [chainId: number]: ChainContext };

export interface ChainStatus {
  sync: ChainSync;
  chainId: SupportedChainId;
  lastProcessedBlock: RegistryBlock | null;
}

export interface ChainHealth extends ChainStatus {
  isHealthy: boolean;
}

export interface ChainWatcherHealth {
  overallHealth: boolean;
  chains: {
    [chainId: number]: ChainHealth;
  };
}

export interface FilterPolicyConfig {
  baseUrl: string;
  // authToken: string; // TODO: Implement authToken
}

/** The provider, contracts and order registry that Watchtower uses to monitor one chain. */
export class ChainContext {
  readonly deploymentBlock: number;
  readonly pageSize: number;
  readonly dryRun: boolean;
  readonly watchdogTimeout: number;
  readonly addresses?: string[];
  readonly orderHandler?: OrderHandler;
  /** Each Protector's Aave version and the expected hash of its deployed bytecode, keyed by its lowercase address. */
  readonly aaveDeployments?: Record<string, AaveDeployment>;
  readonly processEveryNumBlocks: number;

  private sync: ChainSync;
  static chains: Chains = {};

  provider: providers.Provider;
  /** Runs the supplied read at one block. Aave position reads can share an HTTP request. */
  readonly readAtBlock: ReturnType<typeof createBlockReader>;
  chainId: SupportedChainId;
  registry: Registry;
  orderBookApi: OrderBookApi;
  filterPolicy: policy.FilterPolicy | undefined;
  contract: ComposableCoW;
  multicall: Multicall3;

  protected constructor(
    options: ContextOptions,
    provider: providers.Provider,
    chainId: SupportedChainId,
    registry: Registry
  ) {
    const {
      deploymentBlock,
      pageSize,
      dryRun,
      watchdogTimeout,
      owners,
      orderBookApi: orderBookApiUrl,
      filterPolicy,
    } = options;

    this.sync = ChainSync.SYNCING;
    this.deploymentBlock = deploymentBlock;
    this.pageSize = pageSize ?? PAGE_SIZE_DEFAULT;
    this.dryRun = dryRun;
    this.processEveryNumBlocks = options.processEveryNumBlocks ?? 1;
    this.watchdogTimeout = watchdogTimeout ?? WATCHDOG_TIMEOUT_DEFAULT_SECS;
    this.addresses = owners;
    const aave = readAaveConfig(options);
    if (aave) {
      this.orderHandler = {
        address: aave.handler,
        registration: AaveRegistration,
        poll: (input) => pollAaveProtection(input),
        concurrency: aave.concurrency,
        previewHints: new WeakMap(),
      };
    }
    this.aaveDeployments = aave?.deployments;

    this.provider = provider;
    // Only chains with an Aave handler opt in to batching.
    const batchRpc = aave && options.rpc;
    this.readAtBlock = createBlockReader(provider, chainId, batchRpc);
    this.chainId = chainId;
    this.registry = registry;

    const baseUrls = orderBookApiUrl
      ? ({
          [this.chainId]: orderBookApiUrl,
        } as ApiBaseUrls) // FIXME: do not do this casting once this is fixed https://github.com/cowprotocol/cow-sdk/issues/176
      : undefined;

    this.orderBookApi = new OrderBookApi({
      chainId,
      baseUrls,
      backoffOpts: {
        numOfAttempts: SDK_BACKOFF_NUM_OF_ATTEMPTS,
      },
    });

    this.filterPolicy = new policy.FilterPolicy(filterPolicy);
    this.contract = composableCowContract(this.provider, this.chainId);
    this.multicall = Multicall3__factory.connect(MULTICALL3, this.provider);
  }

  /**
   * Initialize a chain context.
   *
   * @param options as parsed by commander from the command line arguments.
   * @param storage the db singleton that provides persistence.
   * @returns A chain context that is monitoring for orders on the chain.
   */
  public static async init(
    options: ContextOptions,
    storage: DBService
  ): Promise<ChainContext> {
    const { rpc, deploymentBlock } = options;

    const log = getLogger({ name: "init" });
    const { provider, chainId } = await withRetry(
      async () => {
        const provider = getProvider(rpc);
        const socket =
          provider instanceof providers.WebSocketProvider
            ? provider.websocket
            : undefined;
        try {
          const network = provider.getNetwork();
          // ethers can leave getNetwork pending after a WebSocket connection error.
          const discovery = socket
            ? Promise.race([
                network,
                new Promise<never>((_, reject) => {
                  socket.onerror = () =>
                    reject(new Error("RPC WebSocket connection failed"));
                }),
              ])
            : network;
          const { chainId } = await withTimeout(
            discovery,
            RPC_TIMEOUT_MS,
            "RPC network discovery"
          );
          if (socket) socket.onerror = () => log.error("RPC WebSocket error");
          return { provider, chainId };
        } catch (error) {
          socket?.close();
          throw error;
        }
      },
      {
        attempts: options.oneShot ? WARM_UP_RPC_ATTEMPTS : Infinity,
        baseDelayMs: WARM_UP_RPC_BASE_DELAY_MS,
        maxDelayMs: 60_000,
        onRetry: (attempt, _error, delayMs) =>
          log.warn(
            `Network discovery failed for ${options.name} on attempt ${attempt}. Retrying in ${delayMs}ms.`
          ),
      }
    );

    try {
      const registry = await Registry.load(
        storage,
        chainId.toString(),
        deploymentBlock
      );
      if (ChainContext.chains[chainId])
        throw new Error(`Duplicate network configuration for chain ${chainId}`);

      const context = new ChainContext(options, provider, chainId, registry);
      configureSdkAdapters(provider);
      ChainContext.chains[chainId] = context;
      return context;
    } catch (error) {
      if (provider instanceof providers.WebSocketProvider)
        provider.websocket.close();
      throw error;
    }
  }

  /** Scans for registrations since the last saved block. In one-shot mode, it returns without subscribing to new blocks. */
  public async warmUp(oneShot?: boolean) {
    const { provider, chainId, processEveryNumBlocks } = this;
    const log = getLogger({ name: "warmUp", chainId });

    // Warm-up runs before the watchdog starts, and any error escaping here
    // reaches `run()` and exits the process - taking down every other chain
    // with it. So bound each RPC call and retry transient failures with
    // backoff, isolating a flaky RPC to the chain it belongs to.
    const rpc = <T>(operation: () => Promise<T>, description: string) =>
      withRetry(
        () => withTimeout(operation(), WARM_UP_RPC_TIMEOUT_MS, description),
        {
          attempts: WARM_UP_RPC_ATTEMPTS,
          baseDelayMs: WARM_UP_RPC_BASE_DELAY_MS,
          onRetry: (attempt, error, delayMs) =>
            log.warn(
              `${description} failed (attempt ${attempt}/${WARM_UP_RPC_ATTEMPTS}), retrying in ${delayMs}ms`,
              error
            ),
        }
      );
    let lastPolledBlock: number | undefined;
    let handlerDue = false;
    let { lastProcessedBlock } = this.registry;
    const { pageSize } = this;

    // Set the sync status metric (Syncing)
    metrics.syncStatus.labels(chainId.toString()).set(0);

    // Set the block height metric
    metrics.blockHeight
      .labels(chainId.toString())
      .set(lastProcessedBlock?.number ?? 0);

    // Start watching from (not including) the last processed block (if any)
    let fromBlock = lastProcessedBlock
      ? lastProcessedBlock.number + 1
      : this.deploymentBlock;

    let currentBlock = await rpc(
      () => provider.getBlock("latest"),
      "getBlock latest"
    );
    if (
      this.orderHandler?.poll &&
      lastProcessedBlock &&
      currentBlock.number >= lastProcessedBlock.number
    ) {
      const { number, hash } = lastProcessedBlock;
      const canonical =
        number === currentBlock.number
          ? currentBlock
          : await rpc(() => provider.getBlock(number), "check Aave checkpoint");
      if (canonical.hash !== hash) {
        await AaveRegistration.reconcile(this, currentBlock);
        fromBlock = Math.min(fromBlock, currentBlock.number);
      }
    }
    metrics.blockHeightLatest
      .labels(chainId.toString())
      .set(currentBlock.number);

    let printSyncInfo = true; // Print sync info only once
    do {
      while (fromBlock <= currentBlock.number) {
        const toBlock =
          pageSize > 0
            ? Math.min(fromBlock + pageSize - 1, currentBlock.number)
            : currentBlock.number;

        if (printSyncInfo) {
          printSyncInfo = false;
          log.info(
            `🔄 Start sync at block ${fromBlock}, tip ${currentBlock.number}, processing every ${processEveryNumBlocks} block(s)`
          );
        }

        log.debug(
          `Processing events from block ${fromBlock} to block ${toBlock}`
        );

        const events = await rpc(
          () => pollContractForEvents(fromBlock, toBlock, this, log),
          `getLogs ${fromBlock}..${toBlock}`
        );

        if (events.length > 0) {
          log.debug(`Found ${events.length} events`);
        }

        const eventsByBlock = new Map<number, providers.Log[]>();
        for (const event of events) {
          const group = eventsByBlock.get(event.blockNumber);
          if (group) group.push(event);
          else eventsByBlock.set(event.blockNumber, [event]);
        }
        for (const [blockNumber, blockEvents] of eventsByBlock) {
          const polled = await processBlockAndPersist({
            context: this,
            blockNumber,
            events: blockEvents,
            currentBlock,
            log,
            provider,
          });
          handlerDue ||= polled;
          lastPolledBlock = polled ? currentBlock.number : undefined;
        }

        // Save the last block we scanned, even if the page contained no registrations.
        lastProcessedBlock = await persistLastProcessedBlock({
          context: this,
          block: await rpc(
            () => provider.getBlock(toBlock),
            `getBlock ${toBlock}`
          ),
          log,
        });

        fromBlock = toBlock + 1;
      }

      // It may have taken some time to process the blocks, so refresh the current block number
      // and check if we are in sync
      currentBlock = await rpc(
        () => provider.getBlock("latest"),
        "getBlock latest"
      );
      metrics.blockHeightLatest
        .labels(chainId.toString())
        .set(currentBlock.number);

      if (
        lastProcessedBlock &&
        currentBlock.number < lastProcessedBlock.number
      ) {
        throw new Error(
          `RPC tip ${currentBlock.number} is behind the saved checkpoint ${lastProcessedBlock.number}`
        );
      }
    } while (fromBlock <= currentBlock.number);

    // Apply every registration through the tip before polling Aave.
    if (this.orderHandler?.poll) {
      const ordinaryDue = oneShot && lastPolledBlock !== currentBlock.number;
      if (handlerDue || ordinaryDue) {
        const scope = ordinaryDue ? undefined : "handler";
        const deadline = oneShot
          ? undefined
          : handlerPollDeadline(this.watchdogTimeout, currentBlock.timestamp);
        try {
          await checkForAndPlaceOrder(this, currentBlock, deadline, scope);
        } catch (error) {
          if (!(error instanceof OrderPollError)) throw error;
          log.error(
            `Order polling failed at block ${currentBlock.number}`,
            error
          );
        }
      }
    }

    this.sync = ChainSync.IN_SYNC;
    metrics.syncStatus.labels(chainId.toString()).set(1);
    log.info(
      `☀️ ${
        oneShot ? "Chain watcher is in sync" : "Chain watcher is warmed up"
      }`
    );
    log.debug(`Last processed block: ${JSON.stringify(lastProcessedBlock)}`);

    if (oneShot) return;

    return await this.subscribeToNewBlocks(currentBlock);
  }

  /**
   * Run the block watcher for the chain. As new blocks come in:
   * 1. Check if there are any `ConditionalOrderCreated` events, and index these.
   * 2. Check if any orders want to create discrete orders.
   */
  private async subscribeToNewBlocks(lastProcessedBlock: providers.Block) {
    const { provider, registry, chainId, watchdogTimeout } = this;
    const loggerName = "subscribeToNewBlocks";
    let log = getLogger({ name: loggerName, chainId });
    // Watch for new blocks
    log.info(`👀 Start block watcher`);
    log.debug(`Watchdog timeout: ${watchdogTimeout} seconds`);
    let lastBlockReceived = lastProcessedBlock;
    // Chain callbacks onto a resolved promise so blocks are processed sequentially.
    let processing = Promise.resolve();
    provider.on("block", (blockNumber: number) => {
      metrics.blockHeightLatest.labels(chainId.toString()).set(blockNumber);

      processing = processing.then(async () => {
        try {
          log = getLogger({
            name: loggerName,
            chainId,
            blockNumber,
          });
          log.debug("New block received");

          const deadline = handlerPollDeadline(
            watchdogTimeout,
            lastBlockReceived.timestamp
          );
          const block = await provider.getBlock(blockNumber);
          const reorg = await isReorg(provider, lastBlockReceived, block);
          if (!reorg && block.number < lastBlockReceived.number) {
            log.debug(`Ignoring stale block ${block.number}`);
            return;
          }

          // Set the block time metric
          const _blockTime = block.timestamp - lastBlockReceived.timestamp;
          metrics.blockProducingRate.labels(chainId.toString()).set(_blockTime);
          const [fromBlock, toBlock] = getEventPollingRange(
            reorg && this.orderHandler?.poll
              ? lastBlockReceived.number - 1
              : lastBlockReceived.number,
            block.number
          );

          if (reorg) {
            metrics.reorgsTotal.labels(chainId.toString()).inc();
            log.warn(`Re-org detected at block ${blockNumber}`);
            metrics.reorgDepth
              .labels(chainId.toString())
              .set(Math.max(lastBlockReceived.number - block.number + 1, 1));
            if (this.orderHandler?.poll)
              await AaveRegistration.reconcile(
                this,
                block,
                deadline,
                lastBlockReceived
              );
          }

          // Bound the RPC call here rather than inside `pollContractForEvents`
          // - block processing is serialised, so a hung `getLogs` stalls every
          // block queued behind it and must fail fast. Warm-up shares that
          // helper but bounds it far more loosely (`WARM_UP_RPC_TIMEOUT_MS`),
          // because paging over thousands of blocks is legitimately slow and
          // there is no watchdog to satisfy.
          const events = await withTimeout(
            pollContractForEvents(fromBlock, toBlock, this, log),
            RPC_TIMEOUT_MS,
            `getLogs ${fromBlock}..${toBlock}`
          );

          await processBlockAndPersist({
            context: this,
            block,
            blockNumber,
            deadline,
            events,
            log,
            provider,
          });
          lastBlockReceived = block;
        } catch (error) {
          log.error(`Error processing block ${blockNumber}`, error);
        }
      });
    });

    // We run a watchdog to check if we are receiving blocks. This determines if
    // the chain is stuck or not issuing blocks. If running within a kubernetes
    // pod, we don't exit, but we do log an error and set the sync status to unknown.
    while (true) {
      // sleep for 5 seconds
      await asyncSleep(WATCHDOG_FREQUENCY_SECS * 1000);
      const now = Math.floor(new Date().getTime() / 1000);
      const timeElapsed = now - lastBlockReceived.timestamp;

      log.debug(`Time since last block processed: ${timeElapsed}s`);

      // If we haven't received a block within `watchdogTimeout` seconds, either signal
      // an error or exit if not running in a kubernetes pod
      const sync = watchdogSyncState(timeElapsed, watchdogTimeout);
      if (sync === ChainSync.IN_SYNC) {
        // Blocks are flowing again (or never stopped). Clear any previous
        // `UNKNOWN` so `/health` reports healthy without needing a restart -
        // otherwise a single transient stall permanently fails the liveness
        // probe and the pod is killed even though it has recovered.
        if (this.sync !== ChainSync.IN_SYNC) {
          log.info(
            `Chain watcher recovered, last block processed ${timeElapsed}s ago`
          );
          this.sync = sync;
        }
        continue;
      }

      log.error(
        `Chain watcher last processed a block ${timeElapsed}s ago (${watchdogTimeout}s timeout configured). Check the RPC.`
      );
      if (isRunningInKubernetesPod()) {
        this.sync = sync;
        continue;
      }

      // We need to handle our own exit here as the process is not running in a
      // kubernetes pod. Exit even if closing the database fails: warm-up is
      // retried as a unit, so letting an error escape here would re-enter
      // `subscribeToNewBlocks` and attach a second `block` listener.
      try {
        await registry.storage.close();
      } catch (error) {
        log.error("Error closing the database while shutting down", error);
      }
      process.exit(1);
    }
  }

  /** Get the specific chain's health */
  get health(): ChainHealth {
    const { sync, chainId } = this;
    return {
      sync,
      chainId,
      lastProcessedBlock: this.registry.lastProcessedBlock,
      isHealthy: this.isHealthy(),
    };
  }

  /**
   * Flag the chain as no longer in sync.
   *
   * Called when warm-up has been abandoned: nothing is watching this chain any
   * more, so `/health` must stop reporting it healthy even though the process
   * stays up for the chains that are still working.
   */
  public markUnhealthy() {
    this.sync = ChainSync.UNKNOWN;
    metrics.syncStatus.labels(this.chainId.toString()).set(0);
  }

  /** Determine if the specific chain is healthy */
  private isHealthy(): boolean {
    return this.sync === ChainSync.IN_SYNC;
  }

  /** Get the health status of all the chains, and the overall status */
  static get health(): ChainWatcherHealth {
    const chains = Object.values(ChainContext.chains).reduce(
      (acc, chain) => {
        const { chainId } = chain;
        acc.chains[Number(chainId.toString())] = chain.health;
        acc.overallHealth = acc.overallHealth && chain.isHealthy();
        return acc;
      },
      { chains: {}, overallHealth: true } as ChainWatcherHealth
    );

    return chains;
  }

  /** Determine if all chains are healthy */
  static isHealthy(): boolean {
    return ChainContext.health.overallHealth;
  }
}

/** Processes the block's registrations and polls orders if the block falls on the configured polling interval. */
async function processBlockEvent(
  context: ChainContext,
  block: providers.Block,
  events: providers.Log[],
  replayTip?: providers.Block,
  deadline?: number
) {
  const { chainId, processEveryNumBlocks } = context;
  const timer = metrics.processBlockDurationSeconds
    .labels(context.chainId.toString())
    .startTimer();

  const log = getLogger({
    name: "processBlockEvent",
    chainId,
    blockNumber: block.number,
  });

  try {
    for (const event of events) {
      await processNewOrderEvent(context, event);
      metrics.eventsProcessedTotal.labels(chainId.toString()).inc();
    }

    if (block.number % processEveryNumBlocks !== 0) return false;
    try {
      const scope =
        replayTip && context.orderHandler?.poll ? "ordinary" : undefined;
      await checkForAndPlaceOrder(context, replayTip ?? block, deadline, scope);
    } catch (error) {
      if (!(error instanceof OrderPollError)) throw error;
      // Poll results were saved. A failed order can retry after this checkpoint.
      log.error(`Order polling failed at block ${block.number}`, error);
    }
    return true;
  } finally {
    timer();
  }
}

/** Saves the last processed block so a restart begins at the following block. */
async function persistLastProcessedBlock(params: {
  context: ChainContext;
  block: ethers.providers.Block;
  log: LoggerWithMethods;
}) {
  const { context, block, log } = params;

  const previous = context.registry.lastProcessedBlock;
  context.registry.lastProcessedBlock = blockToRegistryBlock(block);
  try {
    await context.registry.write();
  } catch (error) {
    context.registry.lastProcessedBlock = previous;
    throw error;
  }
  log.debug(`Block has been processed`);

  const chain = context.chainId.toString();
  metrics.blockTimestamp.labels(chain).set(block.timestamp);
  metrics.blockHeight.labels(chain).set(block.number);

  return context.registry.lastProcessedBlock;
}

/** Saves a checkpoint after the registrations and poll results have been processed. */
async function processBlockAndPersist(params: {
  context: ChainContext;
  block?: providers.Block;
  blockNumber: number;
  events: providers.Log[];
  currentBlock?: providers.Block;
  deadline?: number;
  log: LoggerWithMethods;
  provider: ethers.providers.Provider;
}) {
  const { context, block, blockNumber, events, currentBlock, log, provider } =
    params;

  const _block = block || (await provider.getBlock(blockNumber));

  const polled = await processBlockEvent(
    context,
    _block,
    events,
    currentBlock,
    params.deadline
  );
  await persistLastProcessedBlock({ context, block: _block, log });
  return polled;
}

/** Returns the selected owners' `ConditionalOrderCreated` logs with the emitting address and transaction hash intact. */
export async function pollContractForEvents(
  fromBlock: number,
  toBlock: number | "latest",
  context: Pick<ChainContext, "provider" | "chainId" | "addresses">,
  log: Pick<LoggerWithMethods, "error">
): Promise<providers.Log[]> {
  const { provider, chainId, addresses } = context;
  const composableCow = composableCowContract(provider, chainId);
  const eventName = "ConditionalOrderCreated(address,(address,bytes32,bytes))";
  const topic = ethers.utils.id(eventName);

  const logs = await provider.getLogs({
    fromBlock,
    toBlock,
    topics: [topic],
  });

  // Both startup and live catch-up can receive several blocks in one response.
  logs.sort((a, b) => a.blockNumber - b.blockNumber);
  const isSelected = policy.selectedOwners(addresses);
  return logs.filter((event) => {
    try {
      // The owner's address is in the log topics. Decode it before applying `--only-owner`.
      const { owner } = composableCow.interface.decodeEventLog(
        topic,
        event.data,
        event.topics
      );
      return isSelected(owner);
    } catch (error) {
      log.error(
        "Failed to decode ConditionalOrderCreated RPC log",
        { fromBlock, toBlock, rpcLog: event },
        error
      );
      return false;
    }
  });
}

function getProvider(rpcUrl: string): providers.Provider {
  const log = getLogger({ name: "getProvider" });

  // Check the scheme without changing the URL. The path can contain a case-sensitive API key.
  if (/^wss?:\/\//i.test(rpcUrl)) {
    log.debug("Instantiating WS");
    return new providers.WebSocketProvider(rpcUrl);
  }

  log.debug("Instantiating HTTP");

  return new providers.JsonRpcProvider(rpcUrl);
}

async function asyncSleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function blockToRegistryBlock(block: ethers.providers.Block): RegistryBlock {
  return {
    number: block.number,
    timestamp: block.timestamp,
    hash: block.hash,
  };
}

export async function isReorg(
  provider: providers.Provider,
  previousBlock: providers.Block,
  block: providers.Block
): Promise<boolean> {
  if (block.number === previousBlock.number) {
    return block.hash !== previousBlock.hash;
  }

  if (block.number === previousBlock.number + 1) {
    return block.parentHash !== previousBlock.hash;
  }

  return (
    (await provider.getBlock(previousBlock.number)).hash !== previousBlock.hash
  );
}

/**
 * Determine the sync state the watchdog should report, given how long ago the
 * last block was processed.
 */
export function watchdogSyncState(
  timeElapsed: number,
  watchdogTimeout: number
): ChainSync {
  return timeElapsed >= watchdogTimeout ? ChainSync.UNKNOWN : ChainSync.IN_SYNC;
}

export function getEventPollingRange(
  previousBlockNumber: number,
  blockNumber: number
): [number, number] {
  return [Math.min(previousBlockNumber + 1, blockNumber), blockNumber];
}
