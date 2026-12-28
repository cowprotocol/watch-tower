import {
  ORDER_BOOK_API_TIMEOUT_MS,
  escalatingRetryDelay,
  handleOrderBookError,
  postDiscreteOrder,
  checkForAndPlaceOrder,
} from ".";
import { ConditionalOrder, OrderStatus, Registry } from "../../types";
import { WATCHDOG_TIMEOUT_DEFAULT_SECS } from "../../services/chain";
import { initLogging, withTimeout } from "../../utils";
import { FilterAction, FilterPolicy } from "./filtering/policy";
import { PollResultCode } from "@cowprotocol/sdk-composable";

initLogging({});

describe("escalatingRetryDelay", () => {
  it("retries on the next block for the first two failures", () => {
    expect(escalatingRetryDelay(1)).toBeUndefined();
    expect(escalatingRetryDelay(2)).toBeUndefined();
  });

  it("backs off for a minute on the third consecutive failure", () => {
    expect(escalatingRetryDelay(3)).toBe(60);
  });

  it("backs off for ten minutes on the fourth consecutive failure", () => {
    expect(escalatingRetryDelay(4)).toBe(600);
  });

  it("settles on an hourly retry once the order is clearly broken", () => {
    expect(escalatingRetryDelay(5)).toBe(3600);
    expect(escalatingRetryDelay(99)).toBe(3600);
  });
});

describe("handleOrderBookError", () => {
  const NOW = 1_784_857_003;
  const LABELS = ["8453", "0xhandler", "0xowner", "0xid"];
  // A transient-but-possibly-permanent error. Note this is deliberately *not*
  // `InvalidEip1271Signature`, which is exempt from the escalating backoff
  // because pending presign orders return it legitimately for days.
  const quoteNotFound = {
    errorType: "QuoteNotFound",
    description: "no quote found for the order",
  };

  const handle = (consecutiveFailures: number) =>
    handleOrderBookError(
      400,
      quoteNotFound,
      new Error("api"),
      NOW,
      LABELS,
      consecutiveFailures
    );

  it("retries on the next block while the failure may still be transient", () => {
    expect(handle(1)).toMatchObject({
      result: PollResultCode.TRY_NEXT_BLOCK,
    });
  });

  it("backs off once the same failure keeps repeating", () => {
    expect(handle(3)).toMatchObject({
      result: PollResultCode.TRY_AT_EPOCH,
      epoch: NOW + 60,
    });
  });

  it("escalates to an hourly retry for a persistently broken order", () => {
    expect(handle(9)).toMatchObject({
      result: PollResultCode.TRY_AT_EPOCH,
      epoch: NOW + 3600,
    });
  });
});

describe("ORDER_BOOK_API_TIMEOUT_MS", () => {
  it("bounds a single orderbook call below the default watchdog deadline", () => {
    expect(ORDER_BOOK_API_TIMEOUT_MS).toBeLessThan(
      WATCHDOG_TIMEOUT_DEFAULT_SECS * 1000
    );
  });
});

describe("postDiscreteOrder", () => {
  const post = (
    sendOrder: jest.Mock,
    conditionalOrder: ConditionalOrder = { id: "0xid" } as ConditionalOrder
  ) =>
    postDiscreteOrder({
      conditionalOrder,
      orderUid: "0xuid",
      order: {
        kind: "sell",
        sellAmount: 1n,
        buyAmount: 1n,
        feeAmount: 0n,
        validTo: 0,
      },
      orderBookApi: { sendOrder } as never,
      blockTimestamp: 1_784_857_003,
      dryRun: false,
      metricLabels: ["8453", "0xhandler", "0xowner", "0xid"],
      chainId: 8453 as never,
      blockNumber: 1,
      ownerNumber: 1,
      orderNumber: 1,
    });

  // A promise that outlives its deadline, producing a real `TimeoutError`
  const timesOut = () =>
    jest.fn(() => withTimeout(new Promise(() => undefined), 1, "sendOrder"));

  it("backs off a timed-out post instead of reporting an unexpected error", async () => {
    const conditionalOrder = { id: "0xid" } as ConditionalOrder;

    const result = await post(timesOut(), conditionalOrder);

    expect(result.result).not.toBe(PollResultCode.UNEXPECTED_ERROR);
    expect(result).toMatchObject({ result: PollResultCode.TRY_NEXT_BLOCK });
    expect(conditionalOrder.consecutiveApiFailures).toBe(1);
  });

  it("escalates repeated timeouts onto the same backoff progression", async () => {
    const conditionalOrder = {
      id: "0xid",
      consecutiveApiFailures: 2,
      lastApiError: "Timeout",
    } as ConditionalOrder;

    const result = await post(timesOut(), conditionalOrder);

    expect(result).toMatchObject({
      result: PollResultCode.TRY_AT_EPOCH,
      epoch: 1_784_857_003 + 60,
    });
    expect(conditionalOrder.consecutiveApiFailures).toBe(3);
  });

  it("reports why a non-response failure happened instead of 'undefined'", async () => {
    const sendOrder = jest.fn().mockRejectedValue(new Error("socket hang up"));

    const result = await post(sendOrder);

    expect(result).toMatchObject({ result: PollResultCode.UNEXPECTED_ERROR });
    expect((result as { reason: string }).reason).toContain("socket hang up");
  });
});

describe("stored order owner filters", () => {
  const configuredOwner = "0x00000000000000000000000000000000000000Ab";
  const storedOwner = configuredOwner.toLowerCase();
  it.each([
    [configuredOwner, storedOwner],
    [storedOwner, configuredOwner],
  ])("checks only %s when the registry uses %s", async (selected, owner) => {
    const params = { handler: "0xhandler", salt: "0xsalt", staticInput: "0x" };
    /** Creates a fresh set containing one conditional order for the test owner. */
    const order = () => new Set([{ id: "0xid", tx: "0xtx", params }]);
    const ownerOrders = new Map([
      [owner, order()],
      ["0xother", order()],
    ]);
    const policy = new FilterPolicy({
      defaultAction: "DROP",
      owners: { [selected]: "ACCEPT" },
    });
    const preFilter = jest.fn(
      (input: Parameters<FilterPolicy["preFilter"]>[0]) => {
        // The real policy must accept the owner. Returning SKIP keeps this test offline.
        expect(policy.preFilter(input)).toBe(FilterAction.ACCEPT);
        return FilterAction.SKIP;
      }
    );
    const context = {
      chainId: 1,
      addresses: [selected],
      filterPolicy: { preFilter },
      registry: { ownerOrders, prune: () => 0, write: jest.fn() },
    };
    const block = { number: 1, timestamp: 1 };
    await checkForAndPlaceOrder(context as never, block as never);
    expect(preFilter.mock.calls.map(([input]) => input.owner)).toEqual([owner]);
  });
});

describe("checkForAndPlaceOrder chunked writes", () => {
  const NOW_EPOCH = 1_784_857_003;
  const expiredUid = (i: number) =>
    "0x" +
    i.toString(16).padStart(64, "0") +
    "bb".repeat(20) +
    (NOW_EPOCH - 600).toString(16).padStart(8, "0");

  // More than one checkpoint of completed orders.
  const ORDER_COUNT = 60;

  const buildRegistry = (persisted: string[]) => {
    const orders = Array.from({ length: ORDER_COUNT }, (_, i) => ({
      id: `0x${i}`,
      tx: "0xtx",
      params: { handler: "0xhandler", salt: "0xsalt", staticInput: "0x" },
      proof: null,
      orders: new Map([[expiredUid(i), OrderStatus.SUBMITTED]]),
      composableCow: "0xccow",
    })) as unknown as ConditionalOrder[];

    const batch: { put: jest.Mock; del: jest.Mock; write: jest.Mock } = {
      put: jest.fn((key: string, value: string) => {
        if (String(key) === "CONDITIONAL_ORDER_REGISTRY_8453") {
          persisted.push(value);
        }
        return batch;
      }),
      del: jest.fn(() => batch),
      write: jest.fn(async () => undefined),
    };

    return new Registry(
      new Map([["0xowner", new Set(orders)]]) as never,
      { getDB: () => ({ batch: () => batch }) } as never,
      "8453",
      null,
      { number: 1, timestamp: NOW_EPOCH, hash: "0x0" }
    );
  };

  it("excludes expired uids from the first persisted registry", async () => {
    const persisted: string[] = [];
    const registry = buildRegistry(persisted);

    const context = {
      chainId: 8453,
      registry,
      filterPolicy: undefined,
      provider: { _isProvider: true },
      orderBookApi: {},
      dryRun: true,
      contract: {},
      multicall: {},
    } as never;

    await checkForAndPlaceOrder(context, {
      number: 1,
      timestamp: NOW_EPOCH,
    } as never).catch(() => undefined);

    // Check the intermediate checkpoint as well as the final write.
    expect(persisted.length).toBeGreaterThan(1);
    expect(persisted[0]).not.toContain(expiredUid(0));
  });

  it("checkpoints stopped orders while another owner is still polling", async () => {
    const persisted: string[] = [];
    const registry = buildRegistry(persisted);
    const rules = Array.from(registry.ownerOrders.get("0xowner") ?? []);
    registry.ownerOrders.clear();
    for (const rule of rules)
      registry.ownerOrders.set(rule.id, new Set([rule]));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const poll = async ({ rule }: { rule: ConditionalOrder }) => {
      if (rule === rules[0]) await pending;
      return { result: PollResultCode.DONT_TRY_AGAIN };
    };
    const context = {
      chainId: 8453,
      registry,
      orderHandler: {
        address: rules[0].params.handler,
        concurrency: rules.length,
        poll,
      },
    };
    const finished = checkForAndPlaceOrder(
      context as never,
      { number: 1, timestamp: NOW_EPOCH } as never
    );
    await new Promise(setImmediate);
    const first = persisted[0];
    release();
    await finished;
    expect(first).toBeDefined();
    expect(first).toContain('"id":"0x0"');
    expect(first).not.toContain('"id":"0x1"');
  });

  it("stamps orders that predate createdAtEpoch so their age is knowable", async () => {
    const registry = buildRegistry([]);

    const context = {
      chainId: 8453,
      registry,
      filterPolicy: undefined,
      provider: { _isProvider: true },
      orderBookApi: {},
      dryRun: true,
      contract: {},
      multicall: {},
    } as never;

    await checkForAndPlaceOrder(context, {
      number: 1,
      timestamp: NOW_EPOCH,
    } as never).catch(() => undefined);

    const stamped = [...registry.ownerOrders.values()]
      .flatMap((orders) => [...orders])
      .map((order) => order.createdAtEpoch);
    expect(stamped).toEqual(Array(ORDER_COUNT).fill(NOW_EPOCH));
  });
});

describe("postDiscreteOrder - presign age", () => {
  const NOW = 1_784_857_003;
  const DAY = 24 * 60 * 60;

  const rejectsWithInvalidSignature = () =>
    jest.fn().mockRejectedValue(
      Object.assign(new Error("api"), {
        response: { status: 400 },
        body: {
          errorType: "InvalidEip1271Signature",
          description: "signature for computed order has bad format",
        },
      })
    );

  const postAged = (createdAtEpoch?: number) =>
    postDiscreteOrder({
      conditionalOrder: { id: "0xid", createdAtEpoch } as ConditionalOrder,
      orderUid: "0xuid",
      order: { kind: "sell", sellAmount: 1n, buyAmount: 1n, feeAmount: 0n },
      orderBookApi: { sendOrder: rejectsWithInvalidSignature() } as never,
      blockTimestamp: NOW,
      dryRun: false,
      metricLabels: ["8453", "0xhandler", "0xowner", "0xid"],
      chainId: 8453 as never,
      blockNumber: 1,
      ownerNumber: 1,
      orderNumber: 1,
    });

  it("keeps polling a presign order still inside the window", async () => {
    await expect(postAged(NOW - 2 * DAY)).resolves.toMatchObject({
      result: PollResultCode.TRY_NEXT_BLOCK,
    });
  });
});

describe("postDiscreteOrder - failure counter scoping", () => {
  const NOW = 1_784_857_003;

  const rejectsWith = (errorType: string) =>
    jest.fn().mockRejectedValue(
      Object.assign(new Error("api"), {
        response: { status: 400 },
        body: { errorType, description: "d" },
      })
    );

  const postWith = (conditionalOrder: ConditionalOrder, sendOrder: jest.Mock) =>
    postDiscreteOrder({
      conditionalOrder,
      orderUid: "0xuid",
      order: { kind: "sell", sellAmount: 1n, buyAmount: 1n, feeAmount: 0n },
      orderBookApi: { sendOrder } as never,
      blockTimestamp: NOW,
      dryRun: false,
      metricLabels: ["8453", "0xhandler", "0xowner", "0xid"],
      chainId: 8453 as never,
      blockNumber: 1,
      ownerNumber: 1,
      orderNumber: 1,
    });

  // Backoff tiers describe "this order keeps failing the same way". A run of
  // balance failures must not push an unrelated quote failure straight to the
  // top tier.
  it("restarts the count when the API error changes", async () => {
    const conditionalOrder = {
      id: "0xid",
      consecutiveApiFailures: 5,
      lastApiError: "InsufficientBalance",
    } as ConditionalOrder;

    const result = await postWith(
      conditionalOrder,
      rejectsWith("QuoteNotFound")
    );

    expect(result).toMatchObject({ result: PollResultCode.TRY_NEXT_BLOCK });
    expect(conditionalOrder.consecutiveApiFailures).toBe(1);
  });

  it("keeps counting while the same API error repeats", async () => {
    const conditionalOrder = {
      id: "0xid",
      consecutiveApiFailures: 2,
      lastApiError: "QuoteNotFound",
    } as ConditionalOrder;

    const result = await postWith(
      conditionalOrder,
      rejectsWith("QuoteNotFound")
    );

    expect(result).toMatchObject({ result: PollResultCode.TRY_AT_EPOCH });
    expect(conditionalOrder.consecutiveApiFailures).toBe(3);
  });
});
