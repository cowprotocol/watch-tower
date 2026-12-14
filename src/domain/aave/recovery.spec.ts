import {
  OrderBookApiError,
  type OrderCreation,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";
import { type ChainContext } from "../../services";
import { GPv2Settlement__factory, type ConditionalOrder } from "../../types";
import { type AaveQuoteInputs } from "./market";
import { recoverOrder } from "./recovery";
import { GPV2SETTLEMENT, initLogging } from "../../utils";
import { AaveVersion, AttemptState, type AaveOrderAttempt } from "./types";

initLogging({ logLevel: "ERROR" });

const owner = ethers.utils.hexZeroPad("0x01", 20);
const uid = ethers.utils.hexZeroPad("0x1234", 56);
const validTo = Math.floor(Date.now() / 1000) + 300;
const abi = GPv2Settlement__factory.createInterface();

function fixture() {
  const attempt: AaveOrderAttempt = {
    uid,
    validTo,
    fromBlock: 100,
    state: AttemptState.Accepted,
    terms: {
      position: { borrower: owner, market: owner, version: AaveVersion.V3 },
      sellToken: owner,
      buyToken: owner,
      principal: "100",
      buyAmount: "100",
      sellAmount: "99",
    },
  };
  const rule = { aave: { attempt } } as ConditionalOrder;
  const provider = new ethers.providers.JsonRpcProvider();
  const call = jest
    .spyOn(provider, "call")
    .mockResolvedValue(abi.encodeFunctionResult("filledAmount", [0]));
  const logs = jest.spyOn(provider, "getLogs").mockResolvedValue([]);
  const readInputs = jest.fn().mockResolvedValue({
    needsProtection: true,
    config: { market: owner, debtToken: owner, collateralToken: owner },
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
  f.call.mockResolvedValue(abi.encodeFunctionResult("filledAmount", [1]));
  expect((await f.poll(100, validTo - 1)).reason).toMatch(/differs/);
  expect(f.rule.aave?.attempt?.uid).toBe(uid);
  expect(f.readInputs).not.toHaveBeenCalled();
});

it("releases a partially filled BUY at expiry without counting a miss", async () => {
  const f = fixture();
  f.attempt.terms.partial = true;
  f.call.mockResolvedValue(abi.encodeFunctionResult("filledAmount", [40]));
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
    f.call.mockResolvedValueOnce(
      abi.encodeFunctionResult("filledAmount", [ethers.constants.MaxUint256])
    );
    jest
      .spyOn(f.provider, "getBlock")
      .mockResolvedValue({ timestamp: validTo } as ethers.providers.Block);
    expect((await f.poll(103, validTo + 60)).reason).toMatch(/next page/);
    expect(f.rule.aave?.attempt?.fromBlock).toBe(102);

    const trade = (orderUid: string) =>
      abi.encodeEventLog("Trade", [owner, owner, owner, 99, 100, 0, orderUid]);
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

it.each([true, false])(
  "records an unfilled UID only while its original pair still needs protection: %s",
  async (samePair) => {
    const f = fixture();
    if (!samePair)
      f.readInputs.mockResolvedValue({
        needsProtection: true,
        config: { market: ethers.constants.AddressZero },
      });
    await f.poll(100, validTo + 60);
    expect(f.rule.aave?.attempt).toBeUndefined();
    expect(f.rule.aave?.previousMiss).toBe(samePair ? uid : undefined);
  }
);

it("skips the resend when the registration changes during the UID lookup", async () => {
  const f = fixture();
  f.rule.aave = {
    attempt: {
      ...f.attempt,
      state: AttemptState.Pending,
      payload: {} as OrderCreation,
    },
  };
  const sendOrder = jest.fn();
  Object.assign(f.context, {
    orderBookApi: {
      sendOrder,
      async getOrder() {
        f.rule.tx = "new registration";
        throw new OrderBookApiError(new Response(null, { status: 404 }), {});
      },
    },
  });
  await f.poll(100, validTo - 120);
  expect(f.rule.aave.attempt?.uid).toBe(uid);
  expect(f.readInputs).not.toHaveBeenCalled();
  expect(sendOrder).not.toHaveBeenCalled();
});
