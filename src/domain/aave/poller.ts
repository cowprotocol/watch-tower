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
import { type AaveQuoteInputs, readAaveQuoteInputs } from "./market";
import { retry, retryAt, stop, submitOrder } from "./orderAttempt";
import { aaveErrorReason } from "./outcome";
import { prepareAaveOrder } from "./preview";
import { quoteAaveProtection } from "./quote";
import { aaveRpc, aaveRequestTimeout } from "./request";
import { recoverOrder, type RecoveryContext } from "./recovery";
import { AaveRegistration } from "./registration";
import { validSignature } from "./savedOrder";
import { AaveVersion, AttemptState } from "./types";

const AAVE_ORDER_VALIDITY_SECONDS = 300;
// Don't start a second poll for this rule while the first waits for a reply.
const running = new WeakSet<ConditionalOrder>();
const MS_PER_SECOND = 1_000;
type Poll = Omit<RecoveryContext, "readInputs" | "deadline">;

/** Check the rule's saved order before asking for another quote. Dry runs only preview orders. */
export async function pollAaveProtection(
  poll: Poll
): Promise<PollResultErrors> {
  const { context, owner, rule, blockNumber, blockTimestamp } = poll;
  if (!AaveRegistration.isValid(context, owner, rule))
    return stop(
      "Invalid Aave registration. Check the Protector, emitter and rule parameters."
    );
  if (running.has(rule)) return retry("Aave poll already in progress");

  // Leave at least half the watchdog time for other orders and the registry write.
  running.add(rule);
  try {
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
    let snapshot: Promise<AaveQuoteInputs> | undefined;

    /** Reuse the same position read throughout this poll. */
    const readInputs = () => (snapshot ??= loadInputs());
    async function loadInputs() {
      const deployment = context.aaveDeployments?.[owner.toLowerCase()];
      const inputs = await aaveRpc(deadline, "Aave quote inputs", () =>
        readAaveQuoteInputs(protector, blockNumber, deployment, deadline)
      );

      // Ignore the old rule's market if the registration changed during the call.
      if (!context.dryRun && rule.aave?.attempt && rule.tx === registration) {
        if (inputs.config.market === constants.AddressZero)
          delete rule.aave.currentMarket;
        else rule.aave.currentMarket = inputs.config.market;
      }
      return inputs;
    }

    // A lost reply can hide a live order. Dry runs must never resend it.
    const tracked = !context.dryRun && rule.aave?.attempt;
    const current = { ...poll, deadline, readInputs };
    return tracked
      ? await recoverOrder(current)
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
    if (!context.dryRun && rule.aave && !rule.aave.attempt)
      delete rule.aave.currentMarket;
    running.delete(rule);
  }
}

async function quoteAndSubmit(
  poll: RecoveryContext,
  protector: AavePositionProtector
) {
  const { context, owner, rule, blockNumber, blockTimestamp, deadline } = poll;
  const registration = rule.tx;
  const inputs = await poll.readInputs();
  const { config, limits, position, portfolio } = inputs;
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

  const quote = await quoteAaveProtection(
    context.orderBookApi,
    owner,
    blockTimestamp + AAVE_ORDER_VALIDITY_SECONDS,
    inputs,
    aaveRequestTimeout(deadline)
  );
  if (!quote.ok) return retry(quote.reason);

  const prepared = await prepareAaveOrder(
    context.contract,
    owner,
    rule.params,
    quote,
    blockNumber,
    deadline
  );
  if (!prepared.ok) return retry(prepared.reason);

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
      targetHealthFactor: String(config.targetHF),
      projectedHealthFactor: String(quote.projectedHealthFactor),
      estimatedCollateralDebit: String(quote.estimatedCollateralDebit),
      minimumBuyAmount: payload.buyAmount,
    }
  );
  if (context.dryRun) return retryAt(validTo, "Aave dry run prepared an order");

  // Another Protector may have submitted an order while we waited. Check the rule and competing
  // orders again, then reserve the ID before the next `await`.
  if (rule.tx !== registration)
    return retry("Aave registration changed while pricing");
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

/** A live order can still cover the old market. Check both markets. If the current one is unknown, block a second order for this borrower. */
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
