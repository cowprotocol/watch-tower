import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import type { providers } from "ethers";

import type { HandlerPoll } from "../handlers";
import {
  AavePositionProtector__factory,
  type ConditionalOrder,
  type AavePositionProtector,
} from "../../types";
import { getLogger, metrics, TimeoutError } from "../../utils";
import { orderBookTime, retryAfterEpoch } from "../orderbook/recovery";
import { readAavePairs, type AaveQuoteInputs } from "./market";
import { retry, retryAt, stop, submitOrder } from "./orderAttempt";
import {
  AaveInputError,
  AaveInputIssue,
  aaveErrorReason,
  QuoteError,
} from "./outcome";
import { prepareAaveOrder } from "./preview";
import { quoteAaveProtection } from "./quote";
import { AAVE_REQUEST_TIMEOUT_MS } from "./request";
import { hasLiveOrder, trackOrder } from "./tracking";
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
]);

type Pairs = Awaited<ReturnType<typeof readAavePairs>>;

/** Checks a saved repayment or prepares a new one and returns when to poll again. Dry runs only preview new repayments. */
export async function pollAaveProtection(
  poll: HandlerPoll
): Promise<PollResultErrors> {
  const { context, owner, rule, blockNumber, blockTimestamp, deadline } = poll;
  if (rule.aave?.orphaned || !AaveRegistration.isValid(context, owner, rule)) {
    const validTo = rule.aave?.attempt?.validTo;
    if (validTo !== undefined && blockTimestamp < validTo)
      return retryAt(
        validTo,
        "Waiting for the outstanding Aave order to expire"
      );
    return stop(
      "Invalid Aave registration. Check the Protector, emitter and rule parameters."
    );
  }
  if (running.has(rule)) return retry("Aave poll already in progress");

  // Count the config and pair reads once per poll, excluding time spent waiting for quotes.
  let positionMs: number | undefined;

  running.add(rule);
  try {
    // A block timestamp can be ahead of the local clock. Treat that delay as zero.
    metrics.pollLagSeconds
      .labels(String(context.chainId))
      .observe(Math.max(0, Date.now() / MS_PER_SECOND - blockTimestamp));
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

    const readPairs = async (funding = deployment?.funding) => {
      const snapshot = await readPosition((provider, until) =>
        readAavePairs(
          protector.connect(provider),
          blockNumber,
          deployment && { ...deployment, funding },
          until
        )
      );
      if (!context.dryRun && rule.aave?.attempt && rule.tx === registration) {
        rule.aave.currentMarket = snapshot.market;
      }
      return {
        ...snapshot,
        read: (index: number) =>
          readPosition((_, until) => snapshot.read(index, until)),
      };
    };

    // Tracking a saved order can resend it. Dry runs skip tracking and only preview a new repayment.
    const tracked = !context.dryRun && rule.aave?.attempt;
    if (
      !tracked &&
      rule.aave?.retryAfter &&
      orderBookTime(blockTimestamp) < rule.aave.retryAfter
    )
      return retryAt(rule.aave.retryAfter, "Aave Orderbook cooldown");
    const quote = () => quoteAndSubmit(poll, protector, readPairs);
    if (!tracked) return await quote();

    // An edit can move or remove a pair. Keep tracking the UID until it closes.
    const { position, sellToken, buyToken } = tracked.terms;
    // Config and pair reads each get up to 15 seconds within the same poll.
    const loadInputs = async () => {
      const { market, expiry, pairs, read } = await readPairs(
        tracked.terms.collateralLoan ? "collateral" : "debt"
      );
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
        ? { ...inputs, nextPair: nextPairIndex(index, pairs.length) }
        : undefined;
    };
    let snapshot: ReturnType<typeof loadInputs> | undefined;
    const readInputs = () => (snapshot ??= loadInputs());
    const result = await trackOrder({ ...poll, readInputs }, quote);
    // A partial fill can skip the quote read. An edited market still blocks competing orders.
    if (
      !snapshot &&
      rule.aave?.attempt?.uid === tracked.uid &&
      !rule.aave.currentMarket &&
      rule.tx === registration &&
      blockTimestamp < tracked.validTo
    )
      await readPairs().catch(() => undefined);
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

function nextPairIndex(index: number, count: number) {
  return count > 1 ? (index + 1) % count : undefined;
}

/** Returns the first viable repayment. Only a failure specific to this pair permits trying the next one. */
async function selectAaveRepayment(
  { pairs, read }: Pairs,
  deadline: number,
  nextPair: number | undefined,
  quotePair: (
    inputs: AaveQuoteInputs,
    budget: number
  ) => ReturnType<typeof quoteAaveProtection>
) {
  const unavailable = (reason: string, nextPair?: number) => ({
    ok: false as const,
    reason,
    nextPair,
  });
  const start = nextPair ?? 0;
  let reason = "";
  let retryPair: number | undefined;
  let checked = 0;
  for (; checked < pairs.length && Date.now() < deadline; checked++) {
    const index = (start + checked) % pairs.length;
    try {
      const inputs = await read(index);
      if (!inputs.needsProtection)
        return unavailable("Aave position is outside its protection trigger");
      // A deferred pair gets the full request window on its next turn.
      const remaining = deadline - Date.now();
      const resumed = checked === 0 && nextPair !== undefined;
      const budget = resumed
        ? Math.min(remaining, AAVE_REQUEST_TIMEOUT_MS)
        : Math.floor(remaining / Math.min(3, pairs.length - checked + 1));
      if (budget <= 0) break;
      const { limits, position } = inputs;
      if (!limits) {
        reason =
          position.debt.gt(0) && position.allowance.isZero()
            ? "Collateral withdrawal allowance is zero."
            : "The selected pair is unavailable. Check its supply, debt, permissions and market status.";
        continue;
      }
      const quote = await quotePair(inputs, budget);
      if (quote.ok) {
        checked++;
        return { ok: true as const, inputs, limits, quote, checked, index };
      }
      if (
        quote.code === QuoteError.QUOTE_TIMEOUT &&
        (checked > 0 ||
          (budget < AAVE_REQUEST_TIMEOUT_MS && Date.now() < deadline))
      )
        retryPair ??= index;
      reason = quote.reason;
    } catch (error) {
      if (
        error instanceof TimeoutError ||
        (error instanceof AaveInputError &&
          error.issue === AaveInputIssue.PortfolioTimeout)
      ) {
        if (Date.now() >= deadline) break;
        return { ok: false as const, error, nextPair: index };
      }
      // An unfamiliar rejection ends this scan, but must not pin every poll to the same pair.
      if (
        error instanceof AaveInputError &&
        error.issue === AaveInputIssue.UnknownQuoteRejection
      )
        return unavailable(
          error.message,
          retryPair ?? (index + 1) % pairs.length
        );
      if (!(error instanceof AaveInputError) || !pairIssues.has(error.issue))
        return { ok: false as const, error, nextPair: index };
      reason = aaveErrorReason(error);
    }
  }
  if (checked < pairs.length)
    return unavailable(
      `Aave polling budget elapsed after checking ${checked} of ${pairs.length} pairs.`,
      retryPair ?? (start + Math.max(checked, 1)) % pairs.length
    );
  if (pairs.length === 1) return unavailable(reason, retryPair);
  const last = (start + checked - 1) % pairs.length;
  return unavailable(
    `Checked ${checked} pairs. Pair ${last + 1} failed. ${reason}`,
    retryPair
  );
}

/** Gets a quote and checks the signed repayment. A live poll submits it only if the registration is unchanged and no other repayment could compete. */
async function quoteAndSubmit(
  poll: HandlerPoll,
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
    snapshot,
    deadline,
    rule.aave?.nextPair,
    (inputs, budget) =>
      time(
        "quote",
        quoteAaveProtection,
        context.orderBookApi,
        owner,
        blockTimestamp + AAVE_ORDER_VALIDITY_SECONDS,
        inputs,
        budget,
        blockTimestamp
      )
  );
  if (rule.tx !== registration)
    return retry("Aave registration changed while pricing");
  if (!context.dryRun) {
    const resume = selected.ok ? selected.index : selected.nextPair;
    if (resume !== undefined) (rule.aave ??= {}).nextPair = resume;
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
  delete rule.aave.nextPair;
  const nextPair = nextPairIndex(selected.index, snapshot.pairs.length);
  const submission = { ...poll, nextPair };
  return submitOrder(submission, {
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
      ...(quote.collateralLoan && { collateralLoan: quote.collateralLoan }),
      sellToken: payload.sellToken,
      buyToken: payload.buyToken,
      sellAmount: payload.sellAmount,
      buyAmount: payload.buyAmount,
    },
  });
}
