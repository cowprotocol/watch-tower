import { TimeoutError } from "../utils/timeout";
import { providers } from "ethers";
import { createBlockReader, type RpcRequest } from "./blockReader";
import { mockRpc, reply, response } from "./fixtures/rpc";
import { rpcReadFailures } from "../utils/metrics";

/** Default block for test reads. Its hex block tag is 0x7b. */
const block = 123;
/** Mock contract used for both the bytecode check and the contract call. */
const address = "0x" + "ab".repeat(20);
/** The test chain's default provider. Its chain ID is 1. */
const provider = new providers.StaticJsonRpcProvider(undefined, 1);
/** Runs a read through the HTTP batcher with fetch mocked by each test. */
const read = createBlockReader(provider, 1, "https://rpc.invalid");
/** Returns a deadline 15 seconds from the current test time, in Unix milliseconds. */
const deadline = () => Date.now() + 15000;

/** Requests bytecode and a contract result together so the reader can send them in one batch. */
function readPair(at = block) {
  return read(at, deadline(), (p) =>
    Promise.all([p.getCode(address, at), p.call({ to: address }, at)])
  );
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it("keeps concurrent blocks separate and matches reversed replies by ID", async () => {
  const send = mockRpc().mockResolvedValueOnce(response(reply(0, "0x1")));
  send.mockImplementation(async (_, options) => {
    const batch: RpcRequest[] = JSON.parse(String(options?.body));
    expect(batch).toHaveLength(2);
    expect(batch[0].params[1]).toBe(batch[1].params[1]);
    // Echo the block tag as bytecode so a result from the other block is easy to spot.
    const replies = batch.map(({ id, method, params }) =>
      reply(id, method === "eth_call" ? "0x22" : String(params[1]))
    );
    return response(replies.reverse());
  });
  expect(await Promise.all([readPair(123), readPair(124)])).toEqual([
    ["0x7b", "0x22"],
    ["0x7c", "0x22"],
  ]);
  expect(send).toHaveBeenCalledTimes(4);
});

/** Valid reply for the first call after the chain check. */
const first = reply(1, "0x11");
/** The second call reverted, so the reader must reject the pair. */
const reverted = { jsonrpc: "2.0", id: 2, error: { code: 3 } };
const missingHeader = {
  jsonrpc: "2.0",
  id: 1,
  error: { code: -32000, message: "header not found" },
};
it.each([
  ["a missing reply", [first]],
  ["a duplicate ID", [first, first]],
  ["an unknown ID", [first, reply(3, "0x22")]],
  ["a non-hex result", [first, reply(2, "invalid")]],
  ["odd-length byte data", [first, reply(2, "0x1")]],
  [
    "a missing header and odd-length byte data",
    [missingHeader, reply(2, "0x1")],
  ],
  ["a contract error", [first, reverted]],
  ["a missing header and a revert", [missingHeader, reverted]],
  ["a missing header and a missing reply", [missingHeader]],
  ["a missing header and a duplicate ID", [missingHeader, first]],
  ["a missing header and an unknown ID", [missingHeader, reply(3, "0x22")]],
  ["a missing header and a malformed result", [missingHeader, reply(2, "bad")]],
  [
    "a reply with both result and error",
    [{ ...first, ...missingHeader }, reply(2, "0x22")],
  ],
  [
    "a contract error with the same message as a missing header",
    [first, { ...reverted, error: { code: 3, message: "header not found" } }],
  ],
  [
    "a revert mentioning a missing header",
    [
      missingHeader,
      {
        ...reverted,
        error: {
          code: -32000,
          message: "execution reverted: header not found",
        },
      },
    ],
  ],
] as const)("rejects %s without retrying", async (_, batch) => {
  const send = mockRpc().mockResolvedValueOnce(response(batch));
  await expect(readPair()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
});

it("rejects an array response to a single request", async () => {
  const send = mockRpc().mockResolvedValueOnce(response([first]));
  await expect(
    read(block, deadline(), (p) => p.getCode(address, block))
  ).rejects.toThrow("invalid_reply");
  expect(send).toHaveBeenCalledTimes(2);
});

it("does not retry a missing header on the chain ID check", async () => {
  const send = jest
    .spyOn(global, "fetch")
    .mockResolvedValue(response({ ...missingHeader, id: 0 }));
  await expect(readPair()).rejects.toThrow("rpc_error");
  expect(send).toHaveBeenCalledTimes(1);
});

it("retries the same batch at the same block when the backend lacks the header", async () => {
  rpcReadFailures.reset();
  const second = reply(2, "0x22");
  const send = mockRpc()
    .mockResolvedValueOnce(response([missingHeader, second]))
    .mockResolvedValueOnce(response([second, first]));
  await expect(readPair()).resolves.toEqual(["0x11", "0x22"]);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2][1]?.body).toEqual(send.mock.calls[1][1]?.body);
  const labels = { chain_id: "1", method: "batch", reason: "rpc_error" };
  expect((await rpcReadFailures.get()).values).toMatchObject([
    { labels, value: 1 },
  ]);
});

it.each([
  [-32000, "header not found"],
  [-32001, "Unknown block"],
  [-32001, "block not found: 0x7b"],
  [-32000, "block not found: 123"],
  [-32000, "Block not found"],
  [-32000, "block 123 is not executed (last executed: 122)"],
] as const)("retries a lagging node (%i, %s)", async (code, message) => {
  const error = { code, message };
  const send = mockRpc()
    .mockResolvedValueOnce(response({ ...missingHeader, error }))
    .mockResolvedValueOnce(response(first));
  await expect(
    read(block, deadline(), (p) => p.getCode(address, block))
  ).resolves.toBe("0x11");
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([
  "block not found: 124",
  "block not found: 0x7c",
  "block 123 is not executed (last executed: 123)",
  "pruned history unavailable",
])("does not retry %s", async (message) => {
  const error = { code: -32000, message };
  const send = mockRpc().mockResolvedValueOnce(
    response({ ...missingHeader, error })
  );
  await expect(
    read(block, deadline(), (p) => p.getCode(address, block))
  ).rejects.toThrow("rpc_error");
  expect(send).toHaveBeenCalledTimes(2);
});

it("stops after one retry when a single read keeps returning unknown block", async () => {
  rpcReadFailures.reset();
  const send = mockRpc().mockImplementation(async () =>
    response({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32001, message: "Unknown block" },
    })
  );
  await expect(
    read(block, deadline(), (p) => p.getCode(address, block))
  ).rejects.toThrow("rpc_error");
  expect(send).toHaveBeenCalledTimes(3);
  const labels = { chain_id: "1", method: "eth_getCode", reason: "rpc_error" };
  expect((await rpcReadFailures.get()).values).toMatchObject([
    { labels, value: 2 },
  ]);
});

it("does not retry a missing header after the read deadline", async () => {
  const end = deadline();
  const send = mockRpc().mockImplementation(async () => {
    jest.spyOn(Date, "now").mockReturnValue(end);
    return response(missingHeader);
  });
  await expect(
    read(block, end, (p) => p.getCode(address, block))
  ).rejects.toThrow("rpc_error");
  expect(send).toHaveBeenCalledTimes(2);
});

it("stops before reading a position on the wrong chain", async () => {
  const send = mockRpc(100);
  await expect(readPair()).rejects.toThrow("wrong_chain");
  expect(send).toHaveBeenCalledTimes(1);
});

it("blocks writes and reads outside the selected block", async () => {
  const send = mockRpc();
  await read(block, deadline(), async (provider) => {
    // Call send directly to check what the reader allows before it contacts the server.
    const rpc = provider as providers.JsonRpcProvider;
    /** Checks that the reader refuses this method or block tag. */
    const reject = (method: string, params: unknown[]) =>
      expect(rpc.send(method, params)).rejects.toThrow("unexpected_request");
    await reject("eth_getCode", [address, "latest"]);
    await reject("eth_call", [{}, "0x7a"]);
    await reject("eth_sendRawTransaction", ["0x"]);
  });
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([
  [503, false, 2],
  [503, true, 1],
  [429, true, 1],
  [308, false, 1],
] as const)(
  "HTTP %i with Retry-After %s makes %i attempts",
  async (status, delayed, attempts) => {
    rpcReadFailures.reset();
    const headers = delayed ? { "Retry-After": "10" } : undefined;
    const error = new Response("private", { status, headers });
    const send = mockRpc().mockResolvedValue(error);
    await expect(readPair()).rejects.toThrow(
      new Error("RPC read failed: http_" + status)
    );
    // The chain check succeeds before the batch fails.
    expect(send).toHaveBeenCalledTimes(1 + attempts);
    if (status === 308) expect(send.mock.calls[1][1]?.redirect).toBe("manual");
    const labels = { chain_id: "1", method: "batch", reason: "http_" + status };
    const { values } = await rpcReadFailures.get();
    expect(values).toMatchObject([{ labels, value: attempts }]);
  }
);

/** Simulates a server that never replies. The request stays pending until the reader cancels it. */
const stall: typeof fetch = (_, options) =>
  new Promise((_resolve, reject) =>
    options?.signal?.addEventListener("abort", reject)
  );

it.each([500, 2500])(
  "discards a late reply with a %ims budget",
  async (budget) => {
    const start = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(start);
    const late = response(reply(0, "0x1"));
    jest.spyOn(late, "json").mockImplementation(async () => {
      clock.mockReturnValue(start + Math.min(budget, 2000));
      return reply(0, "0x1");
    });
    const send = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(late)
      .mockResolvedValueOnce(response(reply(0, "0x1")));
    const result = read(block, start + budget, async () => true);
    if (budget <= 2000)
      await expect(result).rejects.toBeInstanceOf(TimeoutError);
    else await expect(result).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(budget <= 2000 ? 1 : 2);
  }
);

it("stops waiting for a stalled callback after the chain check", async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "performance"] });
  mockRpc();
  const result = read(
    block,
    Date.now() + 500,
    () => new Promise<never>(() => undefined)
  );
  await new Promise((resolve) => setImmediate(resolve));
  jest.advanceTimersByTime(500);
  await expect(result).rejects.toBeInstanceOf(TimeoutError);
});

it("uses the chain provider for RPC URLs with userinfo", async () => {
  const run = createBlockReader(provider, 1, "https://user@rpc.invalid");
  await expect(
    run(block, deadline(), async (p) => p === provider)
  ).resolves.toBe(true);
});

it("discards a result if the read callback finishes after the deadline", async () => {
  mockRpc();
  const end = deadline();
  await expect(
    read(block, end, async () => {
      jest.spyOn(Date, "now").mockReturnValue(end);
      return true;
    })
  ).rejects.toBeInstanceOf(TimeoutError);
});

it("reports the actual wait when the deadline rules out a retry", async () => {
  jest.useFakeTimers({ doNotFake: ["performance"] });
  const send = jest.spyOn(global, "fetch").mockImplementation(stall);
  const result = read(block, Date.now() + 500, async () => true);
  jest.advanceTimersByTime(500);
  await expect(result).rejects.toThrow("RPC read timed out after 500ms");
  expect(send).toHaveBeenCalledTimes(1);
});

it("recovers from a stalled chain check and gives the contract read its own retry", async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "performance"] });
  const send = jest
    .spyOn(global, "fetch")
    .mockImplementation(stall)
    .mockImplementationOnce(stall)
    .mockResolvedValueOnce(response(reply(0, "0x1")));
  const result = read(block, deadline(), (p) => p.call({ to: address }, block));
  // The first chain check and both contract attempts time out. The second chain check succeeds immediately.
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
    jest.advanceTimersByTime(2000);
  }
  await expect(result).rejects.toThrow("RPC read timed out after 2000ms");
  expect(send).toHaveBeenCalledTimes(4);
});

it("keeps a fixed block across deferred reads without reusing an expired deadline", async () => {
  const send = mockRpc().mockImplementation(async (_, options) => {
    const request: RpcRequest = JSON.parse(String(options?.body));
    expect(request.params[1]).toBe("0x7b");
    return response(reply(request.id, "0x12"));
  });
  const run = read.forBlock(block);
  const cached = await run(deadline(), async (p) => {
    await p.getCode(address, block);
    return () => p.getCode(address, block);
  });
  await expect(run(Date.now() - 1, cached)).rejects.toBeInstanceOf(
    TimeoutError
  );
  await expect(run(deadline(), cached)).resolves.toBe("0x12");
  expect(send).toHaveBeenCalledTimes(3);
});

it("cancels a deferred retry at the original poll deadline", async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "performance"] });
  const send = mockRpc()
    .mockResolvedValueOnce(new Response(null, { status: 504 }))
    .mockImplementation(stall);
  const run = read.forBlock(block);
  await run(deadline(), async () => true);
  const result = run(Date.now() + 500, (p) => p.getCode(address, block));
  await new Promise((resolve) => setImmediate(resolve));
  jest.advanceTimersByTime(1);
  await new Promise((resolve) => setImmediate(resolve));
  expect(send).toHaveBeenCalledTimes(3);
  const signal = send.mock.calls[2][1]?.signal;
  expect(signal?.aborted).toBe(false);
  jest.advanceTimersByTime(499);
  await expect(result).rejects.toBeInstanceOf(TimeoutError);
  expect(signal?.aborted).toBe(true);
});
