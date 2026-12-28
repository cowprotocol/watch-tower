import { apiError } from "../orderbook/fixtures/error";
import { PollResultCode } from "@cowprotocol/sdk-composable";
import { OrderPostError, OrderStatus } from "@cowprotocol/sdk-order-book";

import type { ConditionalOrder } from "../../types";
import { pollTrackedOrder, submitOrder } from "./orderAttempt";
import { pendingAttempt } from "./fixtures/attempt";
import { AttemptState } from "./types";
const now = 1_795_433_000;
const validTo = now + 120;
const uid = "0x" + "aa".repeat(56);
const nextBlock = { result: PollResultCode.TRY_NEXT_BLOCK };
const at = (epoch: number) => ({ result: PollResultCode.TRY_AT_EPOCH, epoch });

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(now * 1000);
});
afterEach(() => jest.restoreAllMocks());

/** Creates a pending repayment order with a mock registry and Orderbook. */
function fixture(attempt = pendingAttempt(uid, validTo)) {
  const rule = { tx: "registered" } as ConditionalOrder;
  const write = jest.fn().mockResolvedValue(undefined);
  const sendOrder = jest.fn().mockResolvedValue(uid);
  const getOrder = jest
    .fn()
    .mockResolvedValue({ uid, status: OrderStatus.OPEN });
  const context = {
    /** Chain ID used for the save and submission timers. */
    chainId: 1,
    registry: { write },
    orderBookApi: { sendOrder, getOrder },
  };
  const current = { context, rule, blockTimestamp: now, deadline: Infinity };
  /** Submits the pending order with an optional deadline in Unix milliseconds. */
  const submit = (deadline = Infinity) =>
    submitOrder({ ...current, deadline }, attempt);
  /** Checks the saved order at the given block time. Tests can override the check that allows a resend after a 404. */
  const poll = (blockTimestamp = now, canResend = async () => true) =>
    pollTrackedOrder({ ...current, blockTimestamp }, canResend);
  return { attempt, rule, write, sendOrder, getOrder, submit, poll };
}

it("saves the signed order before POST and repeats its exact payload only after a 404 and fresh validation", async () => {
  const f = fixture();
  const saved = jest.fn();
  f.write.mockImplementationOnce(async () => saved(f.rule.aave?.attempt));
  f.sendOrder.mockRejectedValueOnce(Error("lost response"));
  await f.submit();
  expect(saved).toHaveBeenCalledWith(f.attempt);
  expect(f.write).toHaveBeenCalledWith({ sync: true });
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

it("keeps the full balance check when resubmitting a saved partial order", async () => {
  const attempt = pendingAttempt(uid, validTo, true);
  attempt.payload.fullBalanceCheck = true;
  const payload = { ...attempt.payload };
  const first = fixture(attempt);
  first.sendOrder.mockRejectedValueOnce(Error("lost response"));
  await first.submit();

  const saved = first.rule.aave?.attempt;
  if (saved?.state !== AttemptState.Pending)
    throw Error("Expected pending order");
  const retry = fixture(saved);
  await retry.submit();
  expect(first.sendOrder.mock.calls[0][0]).toEqual(payload);
  expect(retry.sendOrder.mock.calls[0][0]).toEqual(payload);
});

it.each([
  ["lost reply", Error("lost response")],
  ["timeout", apiError(408)],
  ["too early", apiError(425)],
  ["server error", apiError(500)],
  ["duplicate", apiError(400, OrderPostError.errorType.DUPLICATED_ORDER)],
] as const)("keeps the original request after a %s", async (_, error) => {
  const f = fixture();
  f.sendOrder.mockRejectedValueOnce(error);
  expect(await f.submit()).toMatchObject(nextBlock);
  expect(f.rule.aave?.attempt).toBe(f.attempt);
  expect(await f.poll()).toMatchObject(at(validTo));
  expect(f.rule.aave?.attempt?.state).toBe(AttemptState.Accepted);
  expect(f.getOrder).toHaveBeenCalledWith(uid, expect.anything());
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});

it.each([
  [400, OrderPostError.errorType.INSUFFICIENT_BALANCE],
  [403, undefined],
  [400, OrderPostError.errorType.UNSUPPORTED_TOKEN],
  [400, OrderPostError.errorType.TRANSFER_SIMULATION_FAILED],
  [400, OrderPostError.errorType.INVALID_APP_DATA],
] as const)(
  "delays a new quote after rejection %s %s",
  async (status, type) => {
    const f = fixture();
    f.sendOrder.mockRejectedValueOnce(apiError(status, type));
    expect(await f.submit()).toMatchObject(at(now + 30));
    expect(f.write).toHaveBeenLastCalledWith({ sync: true });
    f.rule.tx = "edited";
    expect(await f.submit()).toMatchObject(at(now + 30));
    expect(f.sendOrder).toHaveBeenCalledTimes(1);
    expect(f.rule.aave?.attempt).toBeUndefined();
  }
);

it.each([
  [uid, AttemptState.Accepted],
  ["another UID", AttemptState.LookupOnly],
] as const)(
  "surfaces a failed save after a reply of %s",
  async (reply, state) => {
    const f = fixture();
    f.sendOrder.mockResolvedValueOnce(reply);
    f.write
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Error("DB unavailable"));
    await expect(f.submit()).rejects.toThrow("DB unavailable");
    expect(f.sendOrder).toHaveBeenCalledTimes(1);
    expect(f.rule.aave?.attempt).toMatchObject({ state, uid });
    expect(f.rule.aave?.attempt).not.toHaveProperty("payload");
  }
);

it("keeps tracking after a rejected resend or UID mismatch", async () => {
  const rejected = apiError(400, OrderPostError.errorType.INSUFFICIENT_BALANCE);
  // The first reply was lost. Rejecting the retry cannot tell us whether the first request succeeded.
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
  expect(await f.poll(now + 71)).toMatchObject(at(validTo + 30));
  expect(f.getOrder).toHaveBeenCalledTimes(1);
  expect(f.rule.aave?.attempt?.payload).toBe(f.attempt.payload);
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
