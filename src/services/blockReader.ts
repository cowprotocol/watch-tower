import { providers, utils } from "ethers";
import { TimeoutError, withTimeout } from "../utils/timeout";
import { rpcReadFailures, rpcReadDuration } from "../utils/metrics";

/** Maximum wait in milliseconds for each HTTP attempt. A retry gets its own timeout. */
const READ_TIMEOUT_MS = 2_000;
/** Maximum number of RPC calls in one HTTP request. */
const MAX_BATCH_SIZE = 16;

/** One JSON-RPC call to check the chain, read contract state or fetch deployed code. */
export type RpcRequest = {
  jsonrpc: "2.0";
  id: number;
  method: "eth_chainId" | "eth_call" | "eth_getCode";
  params: unknown[];
};

/** A queued RPC call and the callbacks for the promise returned to ethers. */
type Pending = {
  request: RpcRequest;
  resolve: (result: string) => void;
  reject: (error: unknown) => void;
};

/** An RPC failure that Watchtower can report without exposing the endpoint or response body. */
class ReadError extends Error {
  /** Treats the failure as final unless the caller marks it as temporary. */
  constructor(
    /** The failure category used in the error message and metrics. */
    readonly reason: string,
    /** Whether the same read may succeed on a second attempt. */
    readonly temporary = false
  ) {
    super(`RPC read failed: ${reason}`);
  }
}

/** Match only known missing-block errors. A revert message can contain the same words. */
function isMissingBlock(
  error: { code?: unknown; message?: unknown } | null,
  blockTag: unknown
) {
  if (
    (error?.code !== -32000 && error?.code !== -32001) ||
    typeof error.message !== "string" ||
    typeof blockTag !== "string"
  )
    return false;

  const message = error.message.trim().toLowerCase();
  const block = Number(blockTag);
  switch (message) {
    case "header not found": // Geth, Nethermind
    case "unknown block":
    case `block not found: ${blockTag}`: // Reth
      return true;
    case "block not found": // Besu
    case `block not found: ${block}`: // Erigon
      return error.code === -32000;
  }

  // Erigon can have the header before it has executed the block.
  const lag = /^block (\d+) is not executed \(last executed: (\d+)\)$/.exec(
    message
  );
  return (
    error.code === -32000 &&
    lag !== null &&
    Number(lag[1]) === block &&
    Number(lag[2]) < block
  );
}

/** Returns hex results in request order. Rejects the whole batch if any reply is missing, invalid or reports an error. */
function matchReplies(requests: RpcRequest[], data: unknown): string[] {
  if (Array.isArray(data) !== requests.length > 1)
    throw new ReadError("invalid_reply");
  const replies = Array.isArray(data) ? data : [data];
  // The server can send replies in any order, so only the ID tells us which call each reply belongs to.
  const pending = new Map(requests.map(({ id }, index) => [id, index]));
  const results: string[] = [];
  let missingBlock = false;
  for (const reply of replies) {
    const index = pending.get(reply?.id);
    if (reply?.jsonrpc !== "2.0" || index === undefined)
      throw new ReadError("invalid_reply");
    pending.delete(reply.id);
    if ("error" in reply) {
      if ("result" in reply) throw new ReadError("invalid_reply");
      if (
        requests[index].method === "eth_chainId" ||
        !isMissingBlock(reply.error, requests[index].params[1])
      )
        throw new ReadError("rpc_error");
      // A permanent error or malformed reply elsewhere in the batch must prevent a retry.
      missingBlock = true;
      continue;
    }
    // Chain IDs are hex quantities. Contract results and bytecode must contain whole bytes.
    const format =
      requests[index].method === "eth_chainId"
        ? /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/
        : /^0x(?:[0-9a-fA-F]{2})*$/;
    if (typeof reply.result !== "string" || !format.test(reply.result))
      throw new ReadError("invalid_reply");
    results[index] = reply.result;
  }
  if (pending.size) throw new ReadError("invalid_reply");
  if (missingBlock) throw new ReadError("rpc_error", true);
  return results;
}

/** Sends one HTTP request for a single call or a batch and returns the checked results. */
async function postRequests(
  url: string,
  requests: RpcRequest[],
  controller: AbortController
) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requests.length === 1 ? requests[0] : requests),
    redirect: "manual",
    signal: controller.signal,
  });
  if (!response.ok) {
    controller.abort();
    // If the server asks us to wait, leave the next attempt to a later poll.
    const retryable =
      !response.headers.has("retry-after") &&
      [408, 502, 503, 504].includes(response.status);
    throw new ReadError("http_" + response.status, retryable);
  }
  return matchReplies(requests, await response.json());
}

/** Sequential reads share a provider at one block. Each read has its own deadline. */
class BlockReader extends providers.StaticJsonRpcProvider {
  /** Next request ID. The chain check always uses zero. */
  private nextId = 1;
  private pending: Pending[] = [];
  /** Controllers for HTTP requests we can still cancel when the read ends. */
  private readonly active = new Set<AbortController>();
  /** Deadline in Unix milliseconds. Zero means no read is active. */
  private deadline = 0;
  private checkedChain = false;

  constructor(
    url: string,
    /** Chain ID the endpoint must return before we read any contracts. */
    private readonly chain: number,
    /** Block number every contract call and code check must use. */
    private readonly block: number
  ) {
    super(url, chain);
  }

  /** Checks the chain once, runs the read and cancels any unfinished requests when it returns or throws. */
  async run<T>(
    deadline: number,
    read: (provider: providers.Provider) => Promise<T>
  ): Promise<T> {
    if (this.deadline) throw new Error("Block read already in progress");
    const started = Date.now();
    if (deadline <= started) throw new TimeoutError("RPC read", 0);
    this.deadline = deadline;
    try {
      if (!this.checkedChain) {
        await this.request([
          { jsonrpc: "2.0", id: 0, method: "eth_chainId", params: [] },
        ]);
        this.checkedChain = true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new TimeoutError("RPC read", 0);
      const result = await withTimeout(read(this), remaining, "RPC read");
      if (Date.now() >= deadline)
        throw new TimeoutError("RPC read", deadline - started);
      return result;
    } catch (error) {
      // Ethers wraps eth_call failures in a contract error. Keep the timeout that caused it.
      if (
        error instanceof Error &&
        "error" in error &&
        error.error instanceof TimeoutError
      )
        throw error.error;
      throw error;
    } finally {
      this.deadline = 0;
      for (const call of this.pending.splice(0))
        call.reject(new ReadError("cancelled"));
      this.active.forEach((controller) => controller.abort());
      this.active.clear();
    }
  }

  /** Queues an ethers call and returns its hex result. Rejects writes and reads at any other block, including `latest`. */
  override async send(method: string, params: unknown[]): Promise<string> {
    if (
      (method !== "eth_call" && method !== "eth_getCode") ||
      params[1] !== utils.hexValue(this.block)
    )
      throw new ReadError("unexpected_request");
    if (!this.deadline) throw new ReadError("cancelled");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // Wait one turn so calls started together with Promise.all can share a request.
      if (!this.pending.length) setTimeout(() => this.flush(), 0);
      const request: RpcRequest = { jsonrpc: "2.0", id, method, params };
      this.pending.push({ request, resolve, reject });
    });
  }

  /** Sends the next batch, schedules any calls left in the queue and passes each result back to its caller. */
  private async flush() {
    if (!this.pending.length) return;
    const batch = this.pending.splice(0, MAX_BATCH_SIZE);
    if (this.pending.length) setTimeout(() => this.flush(), 0);
    try {
      const replies = await this.request(batch.map(({ request }) => request));
      batch.forEach(({ resolve }, i) => resolve(replies[i]));
    } catch (error) {
      for (const { reject } of batch) reject(error);
    }
  }

  /** Retries the same calls once after a timeout or temporary failure if the deadline still allows it. */
  private async request(requests: RpcRequest[]) {
    try {
      return await this.attempt(requests, "first");
    } catch (error) {
      const retryable =
        error instanceof TimeoutError ||
        (error instanceof ReadError && error.temporary);
      if (!retryable || Date.now() >= this.deadline) throw error;
      return this.attempt(requests, "retry");
    }
  }

  /** Times one HTTP attempt and cancels it after two seconds or when the read deadline arrives, whichever comes first. */
  private async attempt(requests: RpcRequest[], attempt: "first" | "retry") {
    const now = Date.now();
    const expires = Math.min(this.deadline, now + READ_TIMEOUT_MS);
    const ms = expires - now;
    if (ms <= 0) throw new TimeoutError("RPC read", 0);
    const controller = new AbortController();
    this.active.add(controller);
    const timer = setTimeout(() => controller.abort(), ms);
    const method = requests.length === 1 ? requests[0].method : "batch";
    const labels = [String(this.chain), method];
    const stop = rpcReadDuration.labels(...labels, attempt).startTimer();
    try {
      const url = this.connection.url;
      const replies = await postRequests(url, requests, controller);
      if (Date.now() >= expires) throw new TimeoutError("RPC read", ms);
      if (method === "eth_chainId" && Number(replies[0]) !== this.chain)
        throw new ReadError("wrong_chain");
      return replies;
    } catch (error) {
      // Another batch may have failed first. Don't count the requests we canceled as separate RPC failures.
      if (!this.active.has(controller)) throw new ReadError("cancelled");
      const failure = classifyFailure(error, controller.signal, ms);
      const reason =
        failure instanceof TimeoutError ? "timeout" : failure.reason;
      rpcReadFailures.labels(...labels, reason).inc();
      throw failure;
    } finally {
      clearTimeout(timer);
      this.active.delete(controller);
      stop();
    }
  }
}

/** Converts a failed HTTP attempt into a timeout, network error or invalid reply. Keeps errors the reader already identified. */
function classifyFailure(error: unknown, signal: AbortSignal, ms: number) {
  // An HTTP error also aborts the response body. Keep the status code in that case.
  if (error instanceof ReadError || error instanceof TimeoutError) return error;
  if (signal.aborted) return new TimeoutError("RPC read", ms);
  if (error instanceof TypeError) return new ReadError("network", true);
  return new ReadError("invalid_reply");
}

/** Returns a function that batches reads over HTTP or uses the chain's existing provider when no HTTP endpoint is set. */
export function createBlockReader(
  provider: providers.Provider,
  chainId: number,
  rpc?: string
) {
  /** Reuse one provider for sequential reads of a snapshot, each with its own deadline. */
  function forBlock(block: number) {
    const reader =
      // Fetch rejects credentials in URLs. Use the existing provider for those endpoints.
      rpc && /^https?:\/\//i.test(rpc) && !/^https?:\/\/[^/?#]*@/i.test(rpc)
        ? new BlockReader(rpc, chainId, block)
        : undefined;
    return async function run<T>(
      deadline: number,
      read: (provider: providers.Provider) => Promise<T>
    ) {
      if (reader) return reader.run(deadline, read);
      // The existing provider can keep working after Watchtower stops waiting.
      const ms = deadline - Date.now();
      if (ms <= 0) throw new TimeoutError("RPC read", 0);
      return withTimeout(read(provider), ms, "RPC read");
    };
  }

  function readAtBlock<T>(
    block: number,
    deadline: number,
    read: (provider: providers.Provider) => Promise<T>
  ) {
    return forBlock(block)(deadline, read);
  }
  return Object.assign(readAtBlock, { forBlock });
}
