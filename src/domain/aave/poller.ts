import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import { constants } from "ethers";

import { RPC_TIMEOUT_MS } from "../../services/chain";
import {
  AavePositionProtector__factory,
  type ConditionalOrder,
  type AavePositionProtector,
} from "../../types";
import { getLogger } from "../../utils";
import { orderBookTime, retryAfterEpoch } from "../orderbook/recovery";
import { type AaveQuoteInputs, aavePairId, readAavePairs } from "./market";
import { retry, retryAt, stop, submitOrder } from "./orderAttempt";
import { AaveInputError, AaveInputIssue, aaveErrorReason } from "./outcome";
import { prepareAaveOrder } from "./preview";
import { quoteAaveProtection } from "./quote";
import { aaveRpc } from "./request";
import { trackOrder, type TrackingContext } from "./tracking";
import { AaveRegistration } from "./registration";
import { validSignature } from "./savedOrder";
import { AaveVersion, AttemptState } from "./types";

// A repayment order lasts at most five minutes. It expires sooner if the borrower's protection ends first.
const AAVE_ORDER_VALIDITY_SECONDS = 300;
// Conditional orders already being polled. A new block can arrive before the previous poll finishes.
const running = new WeakSet<ConditionalOrder>();
const MS_PER_SECOND = 1_000;
const pairIssues = new Set([
  AaveInputIssue.InsufficientCollateral,
  AaveInputIssue.UnreachableTarget,
  AaveInputIssue.QuoteTimeout,
]);

/** The Protector address, registered conditional order and block supplied by the chain poller. */
type Poll = Omit<TrackingContext, "readInputs" | "deadline">;

/** Checks a saved repayment or prepares a new one and returns when to poll again. Dry runs only preview new repayments. */
export async function pollAaveProtection(
  poll: Poll
): Promise<PollResultErrors> {
  const { context, owner, rule, blockNumber, blockTimestamp } = poll;
  if (!AaveRegistration.isValid(context, owner, rule))
    return stop(
      "Invalid Aave registration. Check the Protector, emitter and rule parameters."
    );
  if (running.has(rule)) return retry("Aave poll already in progress");

  running.add(rule);
  try {
    // Requests share one deadline so other orders and the registry write have time to finish.
    const budget = Math.min(
      RPC_TIMEOUT_MS,
      (context.watchdogTimeout * MS_PER_SECOND) / 2
    );
    const deadline = Date.now() + budget;
    const protector = AavePositionProtector__factory.connect(
      owner,
      context.provider
    );
    const deployment = context.aaveDeployments?.[owner.toLowerCase()];
    const readPairs = (savedPair?: string) =>
      readAavePairs(protector, blockNumber, deployment, deadline, savedPair);

    // A live order can become eligible again after an edit. Only inspect its own pair until it closes.
    const attempt = !context.dryRun && rule.aave?.attempt;
    if (!attempt)
      return await quoteAndSubmit({ ...poll, deadline }, protector, readPairs);

    const registration = rule.tx;
    const { position, sellToken, buyToken } = attempt.terms;
    const pairId =
      position.version === AaveVersion.V4
        ? aavePairId(
            position.market,
            position.collateralReserveId,
            position.debtReserveId
          )
        : aavePairId(position.market, sellToken, buyToken);
    let snapshot: Promise<AaveQuoteInputs | undefined> | undefined;

    /** A removed pair cannot be resent, even if a different pair uses the same tokens. */
    async function readSavedPair() {
      const pairs = await readPairs(pairId);
      const inputs = await aaveRpc(deadline, "Saved Aave pair", () =>
        pairs.read(pairId)
      );
      if (!rule.aave?.attempt || rule.tx !== registration) return;
      return inputs.config.market === constants.AddressZero
        ? undefined
        : inputs;
    }

    return await trackOrder({
      ...poll,
      deadline,
      readInputs: () => (snapshot ??= readSavedPair()),
    });
  } catch (error) {
    const cooldown = retryAfterEpoch(
      error,
      blockTimestamp,
      orderBookTime(blockTimestamp) + AAVE_ORDER_VALIDITY_SECONDS
    );
    return cooldown === undefined
      ? retry(aaveErrorReason(error))
      : retryAt(cooldown, "Aave quote rate limited");
  } finally {
    running.delete(rule);
  }
}

/** Prices approved pairs in borrower order. Only a failure specific to this pair permits trying the next one. */
export async function selectAaveRepayment(
  api: Parameters<typeof quoteAaveProtection>[0],
  owner: string,
  validTo: number,
  { pairIds, read }: Awaited<ReturnType<typeof readAavePairs>>,
  deadline: number
) {
  let checked = 0;
  const unavailable = (reason: string, inactive = false) => ({
    ok: false as const,
    checked,
    reason,
    inactive,
  });
  if (!pairIds.length) return unavailable("Aave protection is inactive", true);
  let reason = "";
  for (const pairId of pairIds) {
    if (Date.now() >= deadline) break;
    const inputs = await aaveRpc(deadline, "Aave quote inputs", () =>
      read(pairId)
    );
    const { config, limits, position } = inputs;
    // A missing pair in the pinned list invalidates this snapshot. The trigger applies to the whole account.
    if (config.market === constants.AddressZero)
      return unavailable("The Protector did not return an approved pair");
    if (!inputs.needsProtection)
      return unavailable("Aave position is outside its protection trigger");

    // Divide the remaining time between untried pairs plus one share to verify and submit the winner.
    const budget = Math.floor(
      (deadline - Date.now()) / (pairIds.length - checked + 1)
    );
    if (budget <= 0) break;
    checked++;
    if (!limits || position.collateralBalance.isZero()) {
      reason =
        position.debt.gt(0) && position.allowance.isZero()
          ? "Collateral withdrawal allowance is zero."
          : "The selected pair is unavailable. Check its supply, debt, permissions and market status.";
      continue;
    }

    try {
      const quote = await quoteAaveProtection(
        api,
        owner,
        validTo,
        inputs,
        budget
      );
      if (quote.ok)
        return {
          ok: true as const,
          inputs,
          limits,
          quote,
          checked,
          previousFailure: reason || undefined,
        };
      reason = quote.reason;
    } catch (error) {
      if (!(error instanceof AaveInputError && pairIssues.has(error.issue)))
        throw error;
      reason = aaveErrorReason(error);
    }
  }
  if (checked < pairIds.length)
    reason = `Aave polling budget elapsed after checking ${checked} of ${pairIds.length} pairs.`;
  else if (checked > 1)
    reason = `No suitable repayment in ${checked} approved pairs. The final check returned "${reason}"`;
  return unavailable(reason);
}

/** Gets a quote and checks the signed repayment. A live poll submits it only if the registration is unchanged and no other repayment could compete. */
async function quoteAndSubmit(
  poll: Poll & { deadline: number },
  protector: AavePositionProtector,
  readPairs: () => ReturnType<typeof readAavePairs>
) {
  const { context, owner, rule, blockNumber, blockTimestamp, deadline } = poll;
  const registration = rule.tx;
  const selected = await selectAaveRepayment(
    context.orderBookApi,
    owner,
    blockTimestamp + AAVE_ORDER_VALIDITY_SECONDS,
    await aaveRpc(deadline, "Aave pair list", readPairs),
    deadline
  );
  if (!selected.ok)
    return selected.inactive ? stop(selected.reason) : retry(selected.reason);
  const {
    inputs: { config, portfolio },
    limits,
    quote,
  } = selected;

  const prepared = await prepareAaveOrder(
    context.contract,
    owner,
    rule.params,
    quote,
    blockNumber,
    deadline
  );
  if (!prepared.ok) return retry(prepared.reason);

  // The handler decides whether partial fills are allowed. That choice affects the order ID and signature.
  const uid = poll.computeUid(prepared.order);
  const { payload } = prepared;
  const { validTo } = payload;
  if (
    !(await validSignature(
      protector,
      uid,
      payload.signature,
      blockNumber,
      deadline
    ))
  )
    return retry("Aave ERC-1271 preview rejected the order");

  const log = getLogger({
    name: "aaveProtection",
    chainId: context.chainId,
    blockNumber,
  });
  log.info(
    context.dryRun
      ? "Aave dry run would submit order"
      : "Aave protection order prepared",
    {
      uid,
      protector: owner,
      pairId: selected.inputs.pairId,
      pairsChecked: selected.checked,
      previousFailure: selected.previousFailure,
      targetHealthFactor: String(config.targetHF),
      projectedHealthFactor: String(quote.projectedHealthFactor),
      estimatedCollateralDebit: String(quote.estimatedCollateralDebit),
      minimumBuyAmount: payload.buyAmount,
    }
  );
  // A dry run reports the estimated repayment without saving or submitting the signed order.
  if (context.dryRun) return retryAt(validTo, "Aave dry run prepared an order");

  // The borrower can change the repayment terms without changing the conditional order ID.
  if (rule.tx !== registration)
    return retry("Aave registration changed while pricing");
  // An `await` between this check and the point where `submitOrder` saves the ID could let two polls submit competing orders.
  if (
    rule.aave?.attempt ||
    hasLiveOrder(
      context.registry.ownerOrders.values(),
      rule,
      limits.borrower,
      config.market,
      blockTimestamp
    )
  )
    return retry(
      "Another protection order is live for this borrower and market"
    );

  return submitOrder(poll, {
    state: AttemptState.Pending,
    uid,
    validTo,
    payload,
    // This is the first block to search for trades if Settlement clears the fill total.
    fromBlock: blockNumber,
    terms: {
      ...(payload.partiallyFillable && { partial: true }),
      position: {
        borrower: limits.borrower,
        market: config.market,
        ...(portfolio
          ? {
              version: AaveVersion.V4,
              collateralReserveId: portfolio.collateralReserveId,
              debtReserveId: portfolio.debtReserveId,
            }
          : { version: AaveVersion.V3 }),
      },
      principal: quote.principal.toString(),
      sellToken: payload.sellToken,
      buyToken: payload.buyToken,
      sellAmount: payload.sellAmount,
      buyAmount: payload.buyAmount,
    },
  });
}

/** The Protector's borrower and market stay fixed across registration edits and partial fills. */
function hasLiveOrder(
  groups: Iterable<Set<ConditionalOrder>>,
  current: ConditionalOrder,
  borrower: string,
  market: string,
  blockTimestamp: number
) {
  for (const orders of groups) {
    for (const order of orders) {
      const attempt = order.aave?.attempt;
      if (order === current || !attempt || attempt.validTo < blockTimestamp)
        continue;

      const origin = attempt.terms.position;
      if (
        origin.borrower.toLowerCase() === borrower.toLowerCase() &&
        origin.market.toLowerCase() === market.toLowerCase()
      )
        return true;
    }
  }
  return false;
}
