import { apiError } from "../orderbook/fixtures/error";
import { pendingAttempt } from "./fixtures/attempt";
import { ethers } from "ethers";
import { type ChainContext } from "../../services";
import { GPv2Settlement__factory, type ConditionalOrder } from "../../types";
import { type AaveQuoteInputs } from "./market";
import { recoverOrder } from "./recovery";
import { GPV2SETTLEMENT, initLogging, metrics } from "../../utils";
import { AttemptState, type AaveOrderAttempt } from "./types";

initLogging({ logLevel: "ERROR" });

const owner = ethers.utils.hexZeroPad("0x01", 20);
const uid = ethers.utils.hexZeroPad("0x1234", 56);
const validTo = Math.floor(Date.now() / 1000) + 300;
const abi = GPv2Settlement__factory.createInterface();
const filled = (amount: ethers.BigNumberish) =>
  abi.encodeFunctionResult("filledAmount", [amount]);

function fixture() {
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
    config: {
      market: position.market,
      debtToken: buyToken,
      collateralToken: sellToken,
    },
  } as AaveQuoteInputs);

  const context: Pick<ChainContext, "chainId" | "provider" | "pageSize"> = {
    chainId: 1,
    provider,
    pageSize: 2,
  };
  const poll = (blockNumber: number, timestamp: number) =>
    recoverOrder({
      context: context as ChainContext,
      owner,
      rule,
      blockNumber,
      blockTimestamp: timestamp,
      deadline: Infinity,
      computeUid: () => uid,
      metricLabels: [],
      readInputs,
    });
  return { attempt, rule, context, provider, call, logs, readInputs, poll };
}

it("keeps a live UID when the fill counter disagrees with the signed BUY", async () => {
  const f = fixture();
  f.call.mockResolvedValue(filled(1));
  expect((await f.poll(100, validTo - 1)).reason).toMatch(/differs/);
  expect(f.rule.aave?.attempt?.uid).toBe(uid);
  expect(f.readInputs).not.toHaveBeenCalled();
});

it("releases a partially filled BUY at expiry without counting a miss", async () => {
  const f = fixture();
  f.attempt.terms.partial = true;
  f.call.mockResolvedValue(filled(10));
  await f.poll(100, validTo - 1);
  expect(f.rule.aave?.attempt?.uid).toBe(uid);
  await f.poll(101, validTo);
  expect(f.rule.aave?.attempt).toBeUndefined();
  expect(f.rule.aave?.previousMiss).toBeUndefined();
});

it.each(["Trade", "OrderInvalidated"])(
  "recovers a prior %s after expiry even when the fill slot was overwritten",
  async (name) => {
    const f = fixture();
    f.call.mockResolvedValueOnce(filled(ethers.constants.MaxUint256));
    jest
      .spyOn(f.provider, "getBlock")
      .mockResolvedValue({ timestamp: validTo } as ethers.providers.Block);
    expect((await f.poll(103, validTo + 60)).reason).toMatch(/next page/);
    expect(f.rule.aave?.attempt?.fromBlock).toBe(102);

    const trade = (orderUid: string) =>
      abi.encodeEventLog("Trade", [owner, owner, owner, 10, 20, 0, orderUid]);
    const event =
      name === "Trade" ? trade(uid) : abi.encodeEventLog(name, [owner, uid]);
    f.logs.mockResolvedValueOnce([
      trade("0xab"),
      event,
    ] as ethers.providers.Log[]);
    await f.poll(103, validTo + 60);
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

it("skips the resend when the registration changes during the UID lookup", async () => {
  const f = fixture();
  f.rule.aave = { attempt: pendingAttempt(uid, validTo) };
  const sendOrder = jest.fn();
  Object.assign(f.context, {
    orderBookApi: {
      sendOrder,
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
