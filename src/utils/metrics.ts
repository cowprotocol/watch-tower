import client from "prom-client";

/** The operation to time, the metrics to update and an optional way to handle failures. */
export interface MeasureTimeParams<T, U> {
  /** The work to run. The timer waits for any returned promise to settle. */
  action: () => T | Promise<T>;
  /** Labels shared by the duration and run count, in the order the metrics declare them. */
  labelValues: string[];
  /** Records elapsed seconds, including time spent handling an error. */
  durationMetric: client.Histogram;
  /** Counts every run, including failed ones. */
  totalRunsMetric: client.Counter;
  /** Can return a fallback result or rethrow the error. Without a handler the caller gets the original error. */
  errorHandler?: (err: unknown) => U | Promise<U>;
  /** Counter with its labels already set. Required when an error handler is present. */
  errorMetric?: {
    /** Counts one failure before the error handler runs. */
    inc(): void;
  };
}

/** Returns the result of the action or its error handler. Records the duration and run count even if either throws. */
export async function measureTime<T, U = never>({
  action,
  labelValues,
  durationMetric,
  totalRunsMetric,
  errorHandler,
  errorMetric,
}: MeasureTimeParams<T, U>): Promise<T | U> {
  const timer = durationMetric.labels(...labelValues).startTimer();
  try {
    return await action();
  } catch (err) {
    if (errorHandler === undefined) {
      throw err;
    }

    if (errorMetric === undefined) {
      throw new Error("errorMetric must be defined if errorHandler is defined");
    }

    errorMetric.inc();
    return await errorHandler(err);
  } finally {
    timer();
    totalRunsMetric.labels(...labelValues).inc();
  }
}

/** Seconds per HTTP attempt, measured separately for the first request and its retry. A batch counts as one request. */
export const rpcReadDuration = new client.Histogram({
  name: "watch_tower_rpc_read_duration_seconds",
  help: "Time spent on each HTTP read attempt, including batch requests",
  labelNames: ["chain_id", "method", "attempt"],
});

/** Failed HTTP attempts by chain, RPC method and reason. A successful retry still leaves the first failure on record. */
export const rpcReadFailures = new client.Counter({
  name: "watch_tower_rpc_read_failures_total",
  help: "Failed HTTP reads by method and error category",
  labelNames: ["chain_id", "method", "reason"],
});

/** Seconds spent on each step from reading the position to submitting the order, including steps that fail. */
export const orderStageDuration = new client.Histogram({
  name: "watch_tower_order_stage_duration_seconds",
  help: "Time spent in each stage of order polling",
  labelNames: ["chain_id", "stage"],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30],
});

/** Age of the block in seconds when Watchtower starts polling an Aave order. Includes blocks processed during catch-up. */
export const pollLagSeconds = new client.Histogram({
  name: "watch_tower_poll_lag_seconds",
  help: "Seconds from the block timestamp to the start of an Aave poll, including catch-up",
  labelNames: ["chain_id"],
  buckets: [0.5, 1, 2, 4, 8, 12, 24, 60, 300],
});

/** Order steps that get separate timings. Preview checks the order from ComposableCoW. The signature check asks the Protector to verify it. */
type OrderStage =
  | "position"
  | "quote"
  | "preview"
  | "signature"
  | "save"
  | "submit";

/** Returns a timer that records each order step under the given chain ID. */
export function orderTimer(chainId: number) {
  /** Runs one step with the supplied arguments and records how long it took, whether it succeeded or failed. */
  return async function time<Args extends unknown[], T>(
    stage: OrderStage,
    action: (...args: Args) => Promise<T>,
    ...args: Args
  ) {
    const stop = orderStageDuration.labels(String(chainId), stage).startTimer();
    try {
      return await action(...args);
    } finally {
      stop();
    }
  };
}

export const syncStatus = new client.Gauge({
  name: "watch_tower_sync_status",
  help: "Sync status. 1 if in sync, 0 otherwise",
  labelNames: ["chain_id"],
});

export const blockTimestamp = new client.Gauge({
  name: "watch_tower_block_timestamp",
  help: "Block timestamp of the last processed block",
  labelNames: ["chain_id"],
});

export const blockHeight = new client.Gauge({
  name: "watch_tower_block_height",
  help: "Block height of the last processed block",
  labelNames: ["chain_id"],
});

export const blockHeightLatest = new client.Gauge({
  name: "watch_tower_block_height_latest",
  help: "Block height of the last block (tip of the chain)",
  labelNames: ["chain_id"],
});

export const reorgDepth = new client.Gauge({
  name: "watch_tower_latest_reorg_depth",
  help: "Depth of the most recent reorg",
  labelNames: ["chain_id"],
});

export const blockProducingRate = new client.Gauge({
  name: "watch_tower_block_production_seconds",
  help: "Time since last block",
  labelNames: ["chain_id"],
});

export const eventsProcessedTotal = new client.Counter({
  name: "watch_tower_order_mutation_events_total",
  help: "Total number of events for conditional order creation or Merkle root update (ConditionalOrderCreated and MerkleRootSet respectively)",
  labelNames: ["chain_id"],
});

export const reorgsTotal = new client.Counter({
  name: "watch_tower_reorg_total",
  help: "Total number of reorgs",
  labelNames: ["chain_id"],
});

export const ownersTotal = new client.Counter({
  name: "conditional_order_owners_total",
  help: "Total number of owner contracts",
  labelNames: ["chain_id"],
});

export const singleOrdersTotal = new client.Counter({
  name: "watch_tower_single_orders_total",
  help: "Total number of single orders processed",
  labelNames: ["chain_id"],
});

export const merkleRootTotal = new client.Counter({
  name: "watch_tower_merkle_roots_total",
  help: "Total number of merkle roots processed",
  labelNames: ["chain_id"],
});

export const addContractRunsTotal = new client.Counter({
  name: "watch_tower_add_contract_runs_total",
  help: "Total number of add contract runs",
  labelNames: ["chain_id"],
});

export const addContractsErrorsTotal = new client.Counter({
  name: "watch_tower_add_contracts_errors_total",
  help: "Total number of add contracts errors",
  labelNames: ["chain_id", "function"],
});

export const addContractsRunDurationSeconds = new client.Histogram({
  name: "watch_tower_add_contracts_run_duration_seconds",
  help: "Duration of add contracts run",
  labelNames: ["chain_id"],
});

export const processBlockDurationSeconds = new client.Histogram({
  name: "watch_tower_process_block_duration_seconds",
  help: "Duration of process block",
  labelNames: ["chain_id"],
});

export const activeOwnersTotal = new client.Gauge({
  name: "watch_tower_active_owners_total",
  help: "Total number of owners with active orders",
  labelNames: ["chain_id"],
});

export const activeOrdersTotal = new client.Gauge({
  name: "watch_tower_active_orders_total",
  help: "Total number of active orders",
  labelNames: ["chain_id"],
});

/** Unix time in seconds when Watchtower last saw two missed repayments in a row for the same conditional order on this chain. */
export const repeatedAaveMissTimestamp = new client.Gauge({
  name: "watch_tower_aave_repeated_miss_timestamp_seconds",
  help: "Unix time when an Aave rule last had consecutive confirmed missed orders",
  labelNames: ["chain_id"],
});

export const orderBookDiscreteOrdersTotal = new client.Counter({
  name: "watch_tower_orderbook_discrete_orders_total",
  help: "Total number of discrete orders posted to the orderbook",
  labelNames: ["chain_id", "handler", "owner", "id"],
});

export const orderBookErrorsTotal = new client.Counter({
  name: "watch_tower_orderbook_errors_total",
  help: "Total number of errors when interacting with the orderbook",
  labelNames: ["chain_id", "handler", "owner", "id", "status", "error"],
});

export const pollingRunsTotal = new client.Counter({
  name: "watch_tower_polling_runs_total",
  help: "Total number of polling runs",
  labelNames: ["chain_id", "handler", "owner", "id"],
});

export const pollingOnChainChecksTotal = new client.Counter({
  name: "watch_tower_polling_onchain_checks_total",
  help: "Total number of on-chain hint checks",
  labelNames: ["chain_id", "handler", "owner", "id"],
});

export const pollingOnChainDurationSeconds = new client.Histogram({
  name: "watch_tower_polling_onchain_duration_seconds",
  help: "Duration of on-chain hint checks",
  labelNames: ["chain_id", "handler", "owner", "id"],
});

export const pollingOnChainInvalidInterfacesTotal = new client.Counter({
  name: "watch_tower_polling_onchain_invalid_interface_total",
  help: "Total number of invalid on-chain hint interface",
  labelNames: ["chain_id", "handler", "owner", "id"],
});

export const pollingOnChainEthersErrorsTotal = new client.Counter({
  name: "watch_tower_polling_onchain_ethers_errors_total",
  help: "Total number of ethers on-chain hint errors",
  labelNames: ["chain_id", "handler", "owner", "id"],
});

export const pollingUnexpectedErrorsTotal = new client.Counter({
  name: "watch_tower_polling_unexpected_errors_total",
  help: "Total number of unexpected polling errors",
  labelNames: ["chain_id", "handler", "owner", "id"],
});
