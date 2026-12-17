import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import { constants } from "ethers";

import { RPC_TIMEOUT_MS } from "../../services/chain";
import {
  AavePositionProtector__factory,
  type ConditionalOrder,
  type AavePositionProtector,
} from "../../types";
import { getLogger, metrics } from "../../utils";
import { orderBookTime, retryAfterEpoch } from "../orderbook/recovery";
import { type AaveQuoteInputs, readAaveQuoteInputs } from "./market";
import { retry, retryAt, stop, submitOrder } from "./orderAttempt";
import { aaveErrorReason } from "./outcome";
import { prepareAaveOrder } from "./preview";
import { quoteAaveProtection } from "./quote";
import { AAVE_REQUEST_TIMEOUT_MS, aaveRequestTimeout } from "./request";
import { trackOrder, type TrackingContext } from "./tracking";
import { AaveRegistration } from "./registration";
import { validSignature } from "./savedOrder";
import { AaveVersion, AttemptState } from "./types";

// A repayment order lasts at most five minutes. It expires sooner if the borrower's protection ends first.
const AAVE_ORDER_VALIDITY_SECONDS = 300;
// Conditional orders already being polled. A new block can arrive before the previous poll finishes.
const running = new WeakSet<ConditionalOrder>();
const MS_PER_SECOND = 1_000;

/** The Protector address, registered conditional order and block supplied by the chain poller. */
type Poll = Omit<TrackingContext, "readInputs" | "deadline">;

/** Checks a saved repayment or prepares a new one. Returns when to poll again. A dry run stops after verification. */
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
    const time = metrics.orderTimer(context.chainId);
    let snapshot: Promise<AaveQuoteInputs> | undefined;

    /** Shares one position read across this poll so repeated checks use the same prices and count as one read. */
    const readInputs = () => (snapshot ??= time("position", loadInputs));

    /** Reads the position at this block. A live poll also updates the market for a saved order if the registration is unchanged. */
    async function loadInputs() {
      const deployment = context.aaveDeployments?.[owner.toLowerCase()];
      // The position read and its retries have 15 seconds in total, or less if the poll ends sooner.
      const until = Math.min(deadline, Date.now() + AAVE_REQUEST_TIMEOUT_MS);
      const inputs = await context.readAtBlock(
        blockNumber,
        until,
        (provider) => {
          const contract = protector.connect(provider);
          return readAaveQuoteInputs(contract, blockNumber, deployment, until);
        }
      );

      // If the borrower changed the registration during the read, the returned market may already be out of date.
      if (!context.dryRun && rule.aave?.attempt && rule.tx === registration) {
        if (inputs.config.market === constants.AddressZero)
          delete rule.aave.currentMarket;
        else rule.aave.currentMarket = inputs.config.market;
      }
      return inputs;
    }

    // Tracking a saved order can resend it. Dry runs skip tracking and only preview a new repayment.
    const tracked = !context.dryRun && rule.aave?.attempt;
    const current = { ...poll, deadline, readInputs };
    return tracked
      ? await trackOrder(current)
      : await quoteAndSubmit(current, protector);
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
  }
}

/** Gets a quote and verifies the signed repayment. A live poll submits it only if the registration is unchanged and no competing order is active. */
async function quoteAndSubmit(
  poll: TrackingContext,
  protector: AavePositionProtector
) {
  const { context, owner, rule, blockNumber, blockTimestamp, deadline } = poll;
  const registration = rule.tx;
  const inputs = await poll.readInputs();
  const { config, limits, position, portfolio } = inputs;
  // A zero market address means protection is off. A healthy position still needs another check next block.
  if (config.market === constants.AddressZero)
    return stop("Aave protection is inactive");
  if (!inputs.needsProtection)
    return retry("Aave position is outside its protection trigger");
  if (!limits || position.collateralBalance.isZero())
    return retry(
      position.debt.gt(0) && position.allowance.isZero()
        ? "Collateral withdrawal allowance is zero."
        : "The selected pair is unavailable. Check its supply, debt, permissions and market status."
    );

  const time = metrics.orderTimer(context.chainId);
  const quote = await time(
    "quote",
    quoteAaveProtection,
    context.orderBookApi,
    owner,
    blockTimestamp + AAVE_ORDER_VALIDITY_SECONDS,
    inputs,
    aaveRequestTimeout(deadline)
  );
  if (!quote.ok) return retry(quote.reason);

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
