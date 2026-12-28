import { apiError } from "../orderbook/fixtures/error";
import { pendingAttempt } from "./fixtures/attempt";
import { ethers } from "ethers";
import { type ChainContext } from "../../services";
import { GPv2Settlement__factory, type ConditionalOrder } from "../../types";
import { type AaveQuoteInputs } from "./market";
import { readSettlement } from "../settlement";
import { trackOrder } from "./tracking";
import { GPV2SETTLEMENT, initLogging, metrics } from "../../utils";
import { AttemptState, type AaveOrderAttempt } from "./types";

initLogging({ logLevel: "ERROR" });

const owner = ethers.utils.hexZeroPad("0x01", 20);
const uid = ethers.utils.hexZeroPad("0x1234", 56);
const validTo = Math.floor(Date.now() / 1000) + 300;
const abi = GPv2Settlement__factory.createInterface();
/** Encodes the reply to Settlement's `filledAmount` call. */
const filled = (amount: ethers.BigNumberish) =>
  abi.encodeFunctionResult("filledAmount", [amount]);

/** Creates a Trade event for the given order ID with 10 units sold and 20 bought by default. */
const trade = (orderUid: string, bought = 20) =>
  abi.encodeEventLog("Trade", [owner, owner, owner, 10, bought, 0, orderUid]);

/** Creates an accepted order with no fills and a mock provider. */
function fixture(pageSize = 2) {
  const pending = pendingAttempt(uid, validTo);
  const attempt: AaveOrderAttempt = {
    ...pending,
    fromBlock: 100,
    state: AttemptState.Accepted,
    payload: undefined,
  };
  const { position, sellToken, buyToken } = attempt.terms;
  const rule = { aave: { attempt } } as ConditionalOrder;
  const provider = new ethers.providers.JsonRpcProvider();
  const call = jest.spyOn(provider, "call").mockResolvedValue(filled(0));
  const logs = jest.spyOn(provider, "getLogs").mockResolvedValue([]);
  const readInputs = jest.fn().mockResolvedValue({
    needsProtection: true,
    config: { market: position.market },
    pair: { collateralToken: sellToken, debtToken: buyToken },
  } as AaveQuoteInputs);

  const context: Pick<ChainContext, "chainId" | "provider" | "pageSize"> = {
    chainId: 1,
    provider,
    pageSize,
  };
  /** Checks the saved order at the given block and resumes any unfinished event search. */
  const poll = (blockNumber: number, timestamp: number, deadline = Infinity) =>
    trackOrder({
      context: context as ChainContext,
      owner,
      rule,
      blockNumber,
      blockTimestamp: timestamp,
      deadline,
      computeUid: () => uid,
      metricLabels: [],
      readInputs,
    });
  return { attempt, rule, context, provider, call, logs, readInputs, poll };
}

it("stops before calling Settlement if the poll has no time left", async () => {
  const f = fixture();
  f.attempt.terms.partial = true;
  await expect(f.poll(100, validTo - 1, 0)).rejects.toThrow(/timed out/);
  expect(f.call).not.toHaveBeenCalled();
  expect(f.rule.aave?.attempt).toBe(f.attempt);
});

it("keeps tracking a full-fill BUY when Settlement reports less than the signed amount", async () => {
  const f = fixture();
  f.call.mockResolvedValue(filled(1));
  expect((await f.poll(100, validTo - 1)).reason).toMatch(/differs/);
  expect(f.rule.aave?.attempt?.uid).toBe(uid);
  expect(f.readInputs).not.toHaveBeenCalled();
});

it("releases a partial BUY at expiry without counting a miss", async () => {
  const f = fixture();
  f.attempt.terms.partial = true;
  f.call.mockResolvedValue(filled(10));
  await f.poll(100, validTo - 1);
  expect(f.rule.aave?.attempt?.uid).toBe(uid);
  await f.poll(101, validTo);
  expect(f.rule.aave?.attempt).toBeUndefined();
  expect(f.rule.aave?.previousMiss).toBeUndefined();
});

it("releases a partial BUY when its remaining sell allowance rounds to zero", async () => {
  const f = fixture();
  f.attempt.terms.partial = true;
  f.call.mockResolvedValueOnce(filled(18)).mockResolvedValueOnce(filled(19));
  await f.poll(100, validTo - 2);
  expect(f.rule.aave?.attempt?.uid).toBe(uid);
  await f.poll(101, validTo - 1);
  expect(f.rule.aave?.attempt).toBeUndefined();
  expect(f.rule.aave?.previousMiss).toBeUndefined();
});

it("closes an expired accepted order even if the position cannot be read", async () => {
  const f = fixture();
  f.readInputs.mockRejectedValue(Error("RPC unavailable"));
  await f.poll(100, validTo);
  expect(f.rule.aave?.attempt).toBeUndefined();
  expect(f.rule.aave?.previousMiss).toBeUndefined();
});

it("leaves the first unchecked block alone if the current block is behind it", async () => {
  const f = fixture();
  const result = await f.poll(99, validTo + 60);
  expect(result.reason).toMatch(/next page/);
  expect(f.logs).not.toHaveBeenCalled();
  expect(f.rule.aave?.attempt?.fromBlock).toBe(100);
});

it("reads both amounts from the first matching trade after Settlement clears the total", async () => {
  const { provider, logs } = fixture();
  logs.mockResolvedValueOnce([
    trade(uid),
    trade(uid, 5),
  ] as ethers.providers.Log[]);
  const result = await readSettlement({
    provider,
    rpc: (_, call) => call(),
    owner,
    uid,
    validTo,
    blockNumber: 101,
    blockTimestamp: validTo + 1,
    fromBlock: 100,
    pageSize: 2,
  });
  expect(result).toEqual({
    kind: "trade",
    sellAmount: ethers.BigNumber.from(10),
    buyAmount: ethers.BigNumber.from(20),
  });
});

it("checks all blocks in one poll after expiry when pageSize is zero", async () => {
  const f = fixture(0);
  jest
    .spyOn(f.provider, "getBlock")
    .mockResolvedValue({ timestamp: validTo } as ethers.providers.Block);

  await f.poll(103, validTo + 60);

  expect(f.logs).toHaveBeenCalledTimes(1);
  expect(f.logs).toHaveBeenCalledWith(
    expect.objectContaining({ fromBlock: 100, toBlock: 103 })
  );
  expect(f.rule.aave?.attempt).toBeUndefined();
});

it.each(["Trade", "OrderInvalidated"])(
  "finds the %s event after expiry even when Settlement no longer stores the original fill amount",
  async (name) => {
    const f = fixture();
    f.call.mockResolvedValueOnce(filled(ethers.constants.MaxUint256));
    jest
      .spyOn(f.provider, "getBlock")
      .mockResolvedValue({ timestamp: validTo } as ethers.providers.Block);
    expect((await f.poll(103, validTo + 60)).reason).toMatch(/next page/);
    expect(f.rule.aave?.attempt?.fromBlock).toBe(102);

    // This order must buy 20 units at once. The same owner's other order buys only one.
    const event =
      name === "Trade" ? trade(uid) : abi.encodeEventLog(name, [owner, uid]);
    f.logs.mockResolvedValueOnce([
      trade("0xab", 1),
      event,
    ] as ethers.providers.Log[]);
    const result = await f.poll(103, validTo + 60);
    expect(result.reason).toContain(
      name === "Trade" ? "filled" : "invalidated"
    );
    expect(f.logs).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: GPV2SETTLEMENT,
        fromBlock: 102,
        toBlock: 103,
      })
    );
    expect(f.rule.aave?.attempt).toBeUndefined();
    expect(f.rule.aave?.previousMiss).toBeUndefined();
  }
);

it.each([
  [true, undefined, false],
  [true, uid, false],
  [true, "prior", true],
  [false, "prior", false],
] as const)(
  "records a miss for the same pair (%s) after order %s",
  async (samePair, previousMiss, repeated) => {
    const f = fixture();
    f.rule.aave = { attempt: f.attempt, previousMiss };
    // Two consecutive misses count only if the order IDs differ.
    const report = jest.spyOn(metrics.repeatedAaveMissTimestamp, "labels");
    if (!samePair)
      f.readInputs.mockResolvedValue({
        needsProtection: true,
        config: { market: ethers.constants.AddressZero },
      });
    await f.poll(100, validTo + 60);
    expect(f.rule.aave?.attempt).toBeUndefined();
    expect(f.rule.aave?.previousMiss).toBe(samePair ? uid : undefined);
    expect(report).toHaveBeenCalledTimes(repeated ? 1 : 0);
    report.mockRestore();
  }
);

it("checks settlement without reading the position after an unconfirmed order expires", async () => {
  const f = fixture(0);
  f.rule.aave = { attempt: pendingAttempt(uid, validTo) };
  jest
    .spyOn(f.provider, "getBlock")
    .mockResolvedValue({ timestamp: validTo } as ethers.providers.Block);
  await f.poll(100, validTo + 60);
  expect(f.call).toHaveBeenCalled();
  expect(f.readInputs).not.toHaveBeenCalled();
  expect(f.rule.aave.attempt).toBeUndefined();
});

it("skips the resend when the registration changes during the UID lookup", async () => {
  const f = fixture();
  f.rule.aave = { attempt: pendingAttempt(uid, validTo) };
  const sendOrder = jest.fn();
  Object.assign(f.context, {
    orderBookApi: {
      sendOrder,
      /** Changes the registration transaction before the Orderbook lookup fails with a 404. */
      async getOrder() {
        f.rule.tx = "new registration";
        throw apiError(404);
      },
    },
  });
  await f.poll(100, validTo - 120);
  expect(f.rule.aave.attempt?.uid).toBe(uid);
  expect(f.readInputs).not.toHaveBeenCalled();
  expect(sendOrder).not.toHaveBeenCalled();
});
