import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import { constants, type providers } from "ethers";

import { RPC_TIMEOUT_MS } from "../../services/chain";
import {
  AavePositionProtector__factory,
  type ConditionalOrder,
  type AavePositionProtector,
} from "../../types";
import { getLogger, metrics, TimeoutError } from "../../utils";
import { orderBookTime, retryAfterEpoch } from "../orderbook/recovery";
import { readAavePairs } from "./market";
import { retry, retryAt, stop, submitOrder } from "./orderAttempt";
import { AaveInputError, AaveInputIssue, aaveErrorReason } from "./outcome";
import { prepareAaveOrder } from "./preview";
import { quoteAaveProtection } from "./quote";
import { AAVE_REQUEST_TIMEOUT_MS } from "./request";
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
type Pairs = Awaited<ReturnType<typeof readAavePairs>>;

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

  // Count the config and pair reads once per poll, excluding time spent waiting for quotes.
  let positionMs: number | undefined;

  running.add(rule);
  try {
    // A block timestamp can be ahead of the local clock. Treat that delay as zero.
    metrics.pollLagSeconds
      .labels(String(context.chainId))
      .observe(Math.max(0, Date.now() / MS_PER_SECOND - blockTimestamp));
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
    const registration = rule.tx;
    const deployment = context.aaveDeployments?.[owner.toLowerCase()];
    // The market caches contracts connected to this provider. Keep it for deferred pair reads.
    const run = context.readAtBlock.forBlock(blockNumber);
    async function readPosition<T>(
      read: (provider: providers.Provider, until: number) => Promise<T>
    ) {
      const readStart = performance.now();
      try {
        const until = Math.min(deadline, Date.now() + AAVE_REQUEST_TIMEOUT_MS);
        return await run(until, (provider) => read(provider, until));
      } finally {
        positionMs = (positionMs ?? 0) + (performance.now() - readStart);
      }
    }

    const readPairs = async () => {
      const snapshot = await readPosition((provider, until) =>
        readAavePairs(
          protector.connect(provider),
          blockNumber,
          deployment,
          until
        )
      );
      if (!context.dryRun && rule.aave?.attempt && rule.tx === registration) {
        if (snapshot.market === constants.AddressZero)
          delete rule.aave.currentMarket;
        else rule.aave.currentMarket = snapshot.market;
      }
      return {
        ...snapshot,
        read: (index: number) =>
          readPosition((_, until) => snapshot.read(index, until)),
      };
    };

    // Tracking a saved order can resend it. Dry runs skip tracking and only preview a new repayment.
    const tracked = !context.dryRun && rule.aave?.attempt;
    const current = { ...poll, deadline };
    if (!tracked) return await quoteAndSubmit(current, protector, readPairs);

    // An edit can move or remove a pair. Keep tracking the UID until it closes.
    const { position, sellToken, buyToken } = tracked.terms;
    // Config and pair reads each get up to 15 seconds within the same poll.
    const loadInputs = async () => {
      const { market, expiry, pairs, read } = await readPairs();
      if (market !== position.market || (expiry && expiry <= blockTimestamp))
        return;
      const index = pairs.findIndex((pair) =>
        position.version === AaveVersion.V4
          ? "collateralReserveId" in pair &&
            pair.collateralReserveId.eq(position.collateralReserveId) &&
            pair.debtReserveId.eq(position.debtReserveId)
          : "collateralToken" in pair &&
            pair.collateralToken.toLowerCase() === sellToken.toLowerCase() &&
            pair.debtToken.toLowerCase() === buyToken.toLowerCase()
      );
      if (index < 0) return;
      const inputs = await read(index);
      return rule.aave?.attempt?.uid === tracked.uid && rule.tx === registration
        ? inputs
        : undefined;
    };
    let snapshot: ReturnType<typeof loadInputs> | undefined;
    const readInputs = () => (snapshot ??= loadInputs());
    const result = await trackOrder({ ...current, readInputs });
    // A partial fill can skip the quote read. An edited market still blocks competing orders.
    if (
      !snapshot &&
      rule.aave?.attempt?.uid === tracked.uid &&
      !rule.aave.currentMarket &&
      rule.tx === registration &&
      blockTimestamp <= tracked.validTo
    )
      await readPairs();
    return result;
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
    // Once we stop tracking this order, its market no longer blocks another Protector's repayment.
    if (!context.dryRun && rule.aave && !rule.aave.attempt)
      delete rule.aave.currentMarket;
    running.delete(rule);
    if (positionMs !== undefined)
      metrics.orderStageDuration
        .labels(String(context.chainId), "position")
        .observe(positionMs / MS_PER_SECOND);
  }
}

/** Returns the first viable repayment. Only a failure specific to this pair permits trying the next one. */
export async function selectAaveRepayment(
  api: Parameters<typeof quoteAaveProtection>[0],
  owner: string,
  validTo: number,
  { pairs, read }: Pairs,
  deadline: number,
  start = 0,
  quotePair = quoteAaveProtection
) {
  const unavailable = (reason: string, nextPair?: number) => ({
    ok: false as const,
    reason,
    nextPair,
  });
  let reason = "";
  let checked = 0;
  for (; checked < pairs.length && Date.now() < deadline; checked++) {
    const index = (start + checked) % pairs.length;
    try {
      const inputs = await read(index);
      if (!inputs.needsProtection)
        return unavailable("Aave position is outside its protection trigger");
      // Leave time for a fallback and signature verification even for large lists.
      const budget = Math.floor(
        (deadline - Date.now()) / Math.min(3, pairs.length - checked + 1)
      );
      if (budget <= 0) break;
      const { limits, position } = inputs;
      if (!limits) {
        reason =
          position.debt.gt(0) && position.allowance.isZero()
            ? "Collateral withdrawal allowance is zero."
            : "The selected pair is unavailable. Check its supply, debt, permissions and market status.";
        continue;
      }
      const quote = await quotePair(api, owner, validTo, inputs, budget);
      if (quote.ok) {
        checked++;
        return { ok: true as const, inputs, limits, quote, checked };
      }
      reason = quote.reason;
    } catch (error) {
      if (error instanceof TimeoutError) break;
      // A service failure stops this poll. Resume at the interrupted pair after backoff.
      if (!(error instanceof AaveInputError))
        return { ...unavailable(aaveErrorReason(error), index), error };
      // An unfamiliar rejection ends this scan, but must not pin every poll to the same pair.
      if (error.issue === AaveInputIssue.UnknownQuoteRejection)
        return unavailable(error.message, (index + 1) % pairs.length);
      if (error.issue === AaveInputIssue.PortfolioTimeout) break;
      if (!pairIssues.has(error.issue)) throw error;
      reason = aaveErrorReason(error);
    }
  }
  if (checked < pairs.length)
    return unavailable(
      `Aave polling budget elapsed after checking ${checked} of ${pairs.length} pairs.`,
      (start + Math.max(checked, 1)) % pairs.length
    );
  return unavailable(reason);
}

/** Gets a quote and checks the signed repayment. A live poll submits it only if the registration is unchanged and no other repayment could compete. */
async function quoteAndSubmit(
  poll: Poll & { deadline: number },
  protector: AavePositionProtector,
  readPairs: () => Promise<Pairs>
) {
  const { context, owner, rule, blockNumber, blockTimestamp, deadline } = poll;
  const registration = rule.tx;
  const snapshot = await readPairs();
  if (rule.tx !== registration)
    return retry("Aave registration changed while reading config");
  if (
    !snapshot.pairs.length ||
    (snapshot.expiry && snapshot.expiry <= blockTimestamp)
  )
    return stop("Aave protection is inactive");

  const time = metrics.orderTimer(context.chainId);
  const selected = await selectAaveRepayment(
    context.orderBookApi,
    owner,
    blockTimestamp + AAVE_ORDER_VALIDITY_SECONDS,
    snapshot,
    deadline,
    rule.aave?.nextPair,
    (...args) => time("quote", quoteAaveProtection, ...args)
  );
  if (rule.tx !== registration)
    return retry("Aave registration changed while pricing");
  if (!context.dryRun) {
    if (!selected.ok && selected.nextPair !== undefined)
      (rule.aave ??= {}).nextPair = selected.nextPair;
    else if (rule.aave) delete rule.aave.nextPair;
  }
  if (!selected.ok) {
    if ("error" in selected) throw selected.error;
    return retry(selected.reason);
  }
  const { inputs, limits, quote } = selected;
  const { config, pair, portfolio } = inputs;

  const prepared = await time(
    "preview",
    prepareAaveOrder,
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
  const verified = await time(
    "signature",
    validSignature,
    protector,
    uid,
    payload.signature,
    blockNumber,
    deadline
  );
  if (!verified) return retry("Aave ERC-1271 preview rejected the order");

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
      sellToken: pair.collateralToken,
      buyToken: pair.debtToken,
      pairsChecked: selected.checked,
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
      "Another protection order is live for this borrower on its original or current market"
    );

  (rule.aave ??= {}).currentMarket = config.market;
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

/** Returns true if another unexpired order for this borrower has a matching original or current market, or its current market is unknown. */
function hasLiveOrder(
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
      if (order === current || !attempt || attempt.validTo < blockTimestamp)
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
