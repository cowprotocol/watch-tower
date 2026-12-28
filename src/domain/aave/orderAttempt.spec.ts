import { apiError } from "../orderbook/fixtures/error";
import { PollResultCode } from "@cowprotocol/sdk-composable";
import { OrderPostError } from "@cowprotocol/sdk-order-book";

import type { ConditionalOrder } from "../../types";
import { submitOrder } from "./orderAttempt";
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
  const context = {
    chainId: 1,
    registry: { write },
    orderBookApi: { sendOrder },
  };
  const current = { context, rule, blockTimestamp: now, deadline: Infinity };
  const submit = (deadline = Infinity) =>
    submitOrder({ ...current, deadline }, attempt);
  return { attempt, rule, write, sendOrder, submit };
}

it("saves the signed order before POST and keeps it if the reply is lost", async () => {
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
  expect(f.rule.aave?.attempt).toBe(f.attempt);
});

it("drops the signature when the Orderbook accepts the order", async () => {
  const f = fixture();
  await f.submit();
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

it("honors Retry-After on POST", async () => {
  const f = fixture();
  f.sendOrder.mockRejectedValueOnce(apiError(429, undefined, "70"));
  expect(await f.submit()).toMatchObject(at(now + 70));
  expect(f.rule.aave?.attempt?.payload).toBe(f.attempt.payload);
  expect(f.sendOrder).toHaveBeenCalledTimes(1);
});
