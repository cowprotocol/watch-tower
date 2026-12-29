import type { Order } from "@cowprotocol/contracts";
import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import { BigNumber, constants } from "ethers";
import type { ChainContext } from "../../services";
import {
  type ConditionalOrder,
  AavePositionProtector__factory,
} from "../../types";
import { getLogger, metrics } from "../../utils";
import { readSettlement } from "../settlement";
import type { AaveQuoteInputs } from "./market";
import { pollTrackedOrder, recordOutcome, retry } from "./orderAttempt";
import { aaveRpc } from "./request";
import { matchesSavedOrder, savedTermsFit, validSignature } from "./savedOrder";
import {
  AttemptState,
  type AaveOrderAttempt,
  type AaveRuleState,
} from "./types";

type TrackedInputs = AaveQuoteInputs & { nextPair?: number };

/** The Protector address, registered conditional order, block and deadline for checking a saved repayment. */
export type TrackingContext = {
  context: ChainContext;
  owner: string;
  rule: ConditionalOrder;
  blockNumber: number;
  blockTimestamp: number;
  deadline: number;
  computeUid: (order: Order) => string;
  metricLabels: string[];
  /** Reads the borrower's position before a resend, while an order is open or after it expires without a trade. */
  readInputs: () => Promise<TrackedInputs | undefined>;
};

/** Checks whether the saved repayment traded, retries it if eligible and returns when to poll again. */
export async function trackOrder(
  poll: TrackingContext,
  requote?: () => Promise<PollResultErrors>
): Promise<PollResultErrors> {
  const { rule, blockTimestamp } = poll;
  const state = rule.aave;
  if (!state?.attempt) return retry("The Aave attempt was cleared");
  const previous = state.attempt;
  const registration = rule.tx;

  // A lost reply can hide a partial fill. We need the amount already bought before deciding whether to resend.
  const progress = previous.terms.partial
    ? await readRepaymentFill(poll, previous)
    : undefined;
  if (previous.terms.partial && !progress)
    return retry("Checking the next page of Aave settlement history");
  if (progress && (!progress.filled.isZero() || progress.invalidated)) {
    // A fill above the signed amount is unexpected. The next poll checks the same ID again.
    if (progress.filled.gt(previous.terms.buyAmount))
      return retry("Aave settlement exceeds the signed BUY");

    if (
      !progress.invalidated &&
      BigNumber.from(previous.terms.buyAmount)
        .sub(progress.filled)
        .mul(previous.terms.sellAmount)
        .gte(previous.terms.buyAmount) &&
      blockTimestamp < previous.validTo
    ) {
      // The trade confirms submission. The rest can still fill under the same ID, so we no longer need the signature.
      recordOutcome(state, previous, AttemptState.Accepted, poll.metricLabels);
      return retry(`Tracking partially filled Aave order ${previous.uid}`);
    }
    delete state.attempt;
    delete state.previousMiss;
    return retry(`Aave order ${previous.uid} closed. Check the config again.`);
  }

  const result =
    previous.state === AttemptState.Accepted
      ? undefined
      : await checkOrderbook(poll, previous);
  // After expiry we check Settlement for trades even if the Orderbook never confirmed submission.
  const tracked = state.attempt;
  if (
    tracked.state !== AttemptState.Accepted &&
    result &&
    (blockTimestamp < tracked.validTo ||
      (state.retryAfter ?? 0) > blockTimestamp)
  )
    return result;
  const evidence = progress ?? (await readRepaymentFill(poll, tracked));
  if (!evidence)
    return retry("Checking the next page of Aave settlement history");

  const filled = !evidence.filled.isZero();
  if (filled || evidence.invalidated) {
    // A full fill must buy exactly the signed amount of debt tokens.
    if (filled && !evidence.filled.eq(tracked.terms.buyAmount))
      return retry("Aave settlement amount differs from the saved full BUY");

    delete state.attempt;
    delete state.previousMiss;
    return retry(
      `Aave order ${tracked.uid} ${
        filled ? "filled" : "invalidated"
      }. Check the config again.`
    );
  }

  // The borrower's health factor can fall below the trigger again before the order expires.
  if (blockTimestamp < tracked.validTo) {
    const inputs = await poll.readInputs();
    if (!inputs?.needsProtection || !inputs.limits)
      return retry(
        "The accepted order cannot execute with the current position, trigger or permissions."
      );
    if (!savedTermsFit(inputs, tracked))
      return retry(
        "The accepted order no longer meets the position target or trade limits. Waiting for the same UID to fill or expire."
      );
    return retry(`Tracking accepted Aave order ${tracked.uid}`);
  }

  const inputs =
    tracked.state === AttemptState.Accepted
      ? await poll.readInputs().catch(() => undefined)
      : undefined;
  const currentInputs = rule.tx === registration ? inputs : undefined;
  recordExpiry(poll, state, tracked, currentInputs);
  delete state.attempt;
  const { borrower, market } = tracked.terms.position;
  if (
    requote &&
    tracked.state === AttemptState.Pending &&
    registration === rule.tx &&
    !hasLiveOrder(
      poll.context.registry.ownerOrders.values(),
      rule,
      borrower,
      market,
      blockTimestamp
    )
  )
    return requote();
  return retry("Previous Aave order expired. Check the config again.");
}

/** Returns the recorded fill total, the amount bought in the first matching trade or a confirmed invalidation. Returns `undefined` if more blocks need checking. */
async function readRepaymentFill(
  poll: TrackingContext,
  attempt: AaveOrderAttempt
) {
  const result = await readSettlement({
    provider: poll.context.provider,
    pageSize: poll.context.pageSize,
    rpc: (name, call) => aaveRpc(poll.deadline, `Aave ${name}`, call),
    owner: poll.owner,
    uid: attempt.uid,
    validTo: attempt.validTo,
    blockNumber: poll.blockNumber,
    blockTimestamp: poll.blockTimestamp,
    fromBlock: attempt.fromBlock,
  });
  if (result.kind === "incomplete") {
    // After a restart, the search resumes at the first block we haven't checked.
    attempt.fromBlock = result.nextBlock;
    return;
  }
  if (result.kind === "invalidated")
    return { filled: constants.Zero, invalidated: true };
  return {
    filled: result.kind === "trade" ? result.buyAmount : result.amount,
    invalidated: false,
  };
}

/** Checks the order's status. After a 404, it verifies the position and signature before resending the same request. */
function checkOrderbook(poll: TrackingContext, attempt: AaveOrderAttempt) {
  const { rule, owner, context, blockNumber } = poll;
  // An edit during lookup or signature verification changes the registration transaction and blocks the resend.
  const registrationTx = rule.tx;
  return pollTrackedOrder(poll, async (payload) => {
    if (rule.tx !== registrationTx) return false;
    const inputs = await poll.readInputs();
    if (
      !inputs?.needsProtection ||
      !inputs.limits ||
      !savedTermsFit(inputs, attempt) ||
      !matchesSavedOrder(owner, attempt, payload, inputs, poll.computeUid)
    )
      return false;

    const protector = AavePositionProtector__factory.connect(
      owner,
      context.provider
    );
    return (
      (await validSignature(
        protector,
        attempt.uid,
        payload.signature,
        blockNumber,
        poll.deadline
      )) &&
      rule.tx === registrationTx &&
      !hasLiveOrder(
        context.registry.ownerOrders.values(),
        rule,
        inputs.limits.borrower,
        inputs.config.market,
        poll.blockTimestamp
      )
    );
  });
}

/** Records a miss if an accepted order expired unfilled and the same market and token pair still need protection. Otherwise clears the previous miss. */
function recordExpiry(
  { context, owner, blockNumber }: TrackingContext,
  state: AaveRuleState,
  tracked: AaveOrderAttempt,
  inputs: TrackedInputs | undefined
) {
  const { terms, uid } = tracked;
  if (
    !inputs?.needsProtection ||
    terms.position.market !== inputs.config.market ||
    terms.sellToken !== inputs.pair.collateralToken ||
    terms.buyToken !== inputs.pair.debtToken
  ) {
    delete state.previousMiss;
    return;
  }

  const previousUid = state.previousMiss;
  const log = getLogger({
    name: "aaveProtection",
    chainId: context.chainId,
    blockNumber,
  });
  log.warn(
    "Aave protection order expired unfilled while protection is needed",
    { owner, uid, previousUid }
  );
  // Rechecking the same order after a restart must not count as a second miss.
  if (previousUid && previousUid !== uid)
    metrics.repeatedAaveMissTimestamp
      .labels(String(context.chainId))
      .setToCurrentTime();
  state.previousMiss = uid;
  if (inputs.nextPair !== undefined) state.nextPair = inputs.nextPair;
}

/** Returns true if another unexpired order for this borrower has a matching original or current market, or its current market is unknown. */
export function hasLiveOrder(
  groups: Iterable<Set<ConditionalOrder>>,
  current: ConditionalOrder,
  borrower: string,
  market: string,
  blockTimestamp: number
) {
  for (const orders of groups) {
    for (const order of orders) {
      const state = order.aave;
      const attempt = state?.attempt;
      if (order === current || !attempt || attempt.validTo <= blockTimestamp)
        continue;

      const origin = attempt.terms.position;
      if (origin.borrower.toLowerCase() !== borrower.toLowerCase()) continue;
      // If the current market is unknown, any new repayment for this borrower could compete with the unexpired order.
      if (
        !state.currentMarket ||
        origin.market.toLowerCase() === market.toLowerCase() ||
        state.currentMarket.toLowerCase() === market.toLowerCase()
      )
        return true;
    }
  }
  return false;
}
