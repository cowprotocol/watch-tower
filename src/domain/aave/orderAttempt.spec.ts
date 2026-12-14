import { PollResultCode } from "@cowprotocol/sdk-composable";
import {
  OrderBookApiError,
  OrderCreation,
  OrderKind,
  OrderPostError,
  OrderStatus,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";

import type { ConditionalOrder } from "../../types";
import { pollTrackedOrder, submitOrder } from "./orderAttempt";
import { AaveVersion, AttemptState, type PendingAttempt } from "./types";

const now = 1_795_433_000;
const validTo = now + 120;
const uid = "0x" + "aa".repeat(56);
const payload: OrderCreation = {
  sellToken: "0x" + "11".repeat(20),
  buyToken: "0x" + "22".repeat(20),
  buyAmount: "20",
  sellAmount: "10",
  validTo,
  appData: "{}",
  feeAmount: "0",
  kind: OrderKind.BUY,
  partiallyFillable: false,
  signingScheme: SigningScheme.EIP1271,
  signature: "0x1234",
};
const attempt: PendingAttempt = {
  uid,
  validTo,
  payload,
  state: AttemptState.Pending,
  fromBlock: 10,
  terms: {
    position: {
      version: AaveVersion.V3,
      borrower: "0x" + "33".repeat(20),
      market: "0x" + "44".repeat(20),
    },
    sellToken: payload.sellToken,
    buyToken: payload.buyToken,
    principal: "19",
    sellAmount: payload.sellAmount,
    buyAmount: payload.buyAmount,
  },
};
const nextBlock = { result: PollResultCode.TRY_NEXT_BLOCK };
const at = (epoch: number) => ({ result: PollResultCode.TRY_AT_EPOCH, epoch });

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(now * 1000);
});
afterEach(() => jest.restoreAllMocks());

function apiError(status: number, errorType?: string, retryAfter?: string) {
  return new OrderBookApiError(
    new Response(null, {
      status,
      headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
    }),
    { errorType }
  );
}

function fixture() {
  const rule = { tx: "registered" } as ConditionalOrder;
  const write = jest.fn().mockResolvedValue(undefined);
  const sendOrder = jest.fn().mockResolvedValue(uid);
  const getOrder = jest
    .fn()
    .mockResolvedValue({ uid, status: OrderStatus.OPEN });
  const context = {
    registry: { write },
    orderBookApi: { sendOrder, getOrder },
  };
  const current = { context, rule, blockTimestamp: now, deadline: Infinity };
  const submit = (deadline = Infinity) =>
    submitOrder({ ...current, deadline }, attempt);
  const poll = (blockTimestamp = now, canResend = async () => true) =>
    pollTrackedOrder({ ...current, blockTimestamp }, canResend);
  return { rule, write, sendOrder, getOrder, submit, poll };
}

it("saves the signed order before POST and repeats its exact payload only after a 404 and fresh validation", async () => {
  const f = fixture();
  const saved = jest.fn();
  f.write.mockImplementationOnce(async () => saved(f.rule.aave?.attempt));
  f.sendOrder.mockRejectedValueOnce(Error("lost response"));
  await f.submit();
  expect(saved).toHaveBeenCalledWith(attempt);
  expect(f.write.mock.invocationCallOrder[0]).toBeLessThan(
    f.sendOrder.mock.invocationCallOrder[0]
  );

  f.getOrder.mockRejectedValue(apiError(404));
  expect(await f.poll(now, async () => false)).toMatchObject(nextBlock);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
  expect(await f.poll()).toMatchObject(nextBlock);
  expect(f.getOrder).toHaveBeenCalledWith(uid, expect.anything());
  expect(f.sendOrder.mock.calls[1]).toEqual(f.sendOrder.mock.calls[0]);
  expect(f.rule.aave?.attempt).toMatchObject({
    state: AttemptState.Accepted,
    uid,
  });
  expect(f.rule.aave?.attempt).not.toHaveProperty("payload");
});

it("finds an accepted order after a lost reply without posting twice", async () => {
  const f = fixture();
  f.sendOrder.mockRejectedValueOnce(Error("lost response"));
  await f.submit();
  await f.poll();
  expect(f.getOrder).toHaveBeenCalledWith(uid, expect.anything());
  expect(f.rule.aave?.attempt?.state).toBe(AttemptState.Accepted);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it.each(["write fails", "new registration", "deadline", "validity"] as const)(
  "skips the first POST if %s during persistence",
  async (change) => {
    const f = fixture();
    f.write.mockImplementationOnce(async () => {
      if (change === "write fails") throw Error("DB unavailable");
      if (change === "new registration") f.rule.tx = "reregistered";
      if (change === "deadline" || change === "validity")
        jest.spyOn(Date, "now").mockReturnValue((now + 65) * 1000);
    });
    const submission = f.submit(
      (now + (change === "deadline" ? 10 : 100)) * 1000
    );
    if (change === "write fails")
      await expect(submission).rejects.toThrow("DB unavailable");
    else await expect(submission).resolves.toMatchObject(nextBlock);

    expect(f.sendOrder).not.toHaveBeenCalled();
    expect(f.rule.aave?.attempt).toBeUndefined();
  }
);

it.each([
  apiError(408),
  apiError(425),
  apiError(500),
  apiError(400, OrderPostError.errorType.DUPLICATED_ORDER),
])("looks up the original UID after an ambiguous POST", async (error) => {
  const f = fixture();
  f.sendOrder.mockRejectedValueOnce(error);
  expect(await f.submit()).toMatchObject(nextBlock);
  expect(f.rule.aave?.attempt).toBe(attempt);
  expect(await f.poll()).toMatchObject(at(validTo));
  expect(f.getOrder).toHaveBeenCalledWith(uid, expect.anything());
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("releases a first definitive rejection but keeps tracking after a rejected resend or UID mismatch", async () => {
  const rejected = apiError(400, OrderPostError.errorType.INSUFFICIENT_BALANCE);
  const first = fixture();
  first.sendOrder.mockRejectedValueOnce(rejected);
  expect(await first.submit()).toMatchObject(at(now + 30));
  expect(first.rule.aave?.attempt).toBeUndefined();

  const resend = fixture(),
    mismatch = fixture();
  resend.sendOrder
    .mockRejectedValueOnce(Error("lost response"))
    .mockRejectedValueOnce(rejected);
  resend.getOrder.mockRejectedValue(apiError(404));
  await resend.submit();
  await resend.poll();
  expect(resend.write).toHaveBeenCalledTimes(2);

  mismatch.sendOrder.mockResolvedValueOnce("another UID");
  await mismatch.submit();
  for (const f of [resend, mismatch]) {
    expect(f.rule.aave?.attempt).toMatchObject({
      state: AttemptState.LookupOnly,
      uid,
    });
    expect(f.rule.aave?.attempt).not.toHaveProperty("payload");
    f.getOrder.mockRejectedValueOnce(apiError(404));
    const validate = jest.fn();
    await f.poll(now, validate);
    expect(validate).not.toHaveBeenCalled();
  }
});

it("honors Retry-After on POST and lookup, even as expiry approaches", async () => {
  const f = fixture();
  f.sendOrder.mockRejectedValueOnce(apiError(429, undefined, "70"));
  f.getOrder.mockRejectedValueOnce(apiError(429, undefined, "200"));
  expect(await f.submit()).toMatchObject(at(now + 70));
  expect(await f.poll(now + 70)).toMatchObject(at(validTo + 30));
  expect(f.rule.aave?.attempt?.payload).toBe(payload);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it("tracks a late fill by block time even if the wall clock has passed expiry", async () => {
  const f = fixture();
  expect(await f.submit()).toMatchObject(nextBlock);
  jest.spyOn(Date, "now").mockReturnValue((validTo + 1000) * 1000);
  f.getOrder
    .mockRejectedValueOnce(apiError(503))
    .mockResolvedValueOnce({ uid, status: OrderStatus.EXPIRED })
    .mockResolvedValueOnce({ uid, status: OrderStatus.FULFILLED });
  expect(await f.poll(now)).toMatchObject(nextBlock);
  expect(await f.poll(validTo)).toMatchObject(nextBlock);
  expect(await f.poll(validTo + 12)).toMatchObject({
    result: PollResultCode.DONT_TRY_AGAIN,
    reason: expect.stringContaining(OrderStatus.FULFILLED),
  });
  expect(await f.poll(validTo + 30)).toMatchObject({
    result: PollResultCode.DONT_TRY_AGAIN,
  });
  expect(f.getOrder).toHaveBeenCalledTimes(3);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});
