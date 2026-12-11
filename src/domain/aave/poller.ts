import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import { constants } from "ethers";

import { RPC_TIMEOUT_MS } from "../../services/chain";
import {
  AavePositionProtector__factory,
  type ConditionalOrder,
} from "../../types";
import { getLogger, withTimeout } from "../../utils";
import { orderBookTime, retryAfterEpoch } from "../orderbook/recovery";
import { AaveVersion } from "./market";
import { retry, retryAt, stop, submitOrder } from "./orderAttempt";
import { aaveErrorReason } from "./outcome";
import type { AaveQuoteInputs } from "./position";
import {
  AAVE_ORDER_VALIDITY_SECONDS,
  aaveRequestTimeout,
  prepareAaveOrder,
  quoteAaveProtection,
  readAaveQuoteInputs,
} from "./quote";
import { recoverOrder, type RecoveryContext } from "./recovery";
import { AaveRegistration } from "./registration";
import { validSignature } from "./savedOrder";

const running = new WeakSet<ConditionalOrder>();
const MS_PER_SECOND = 1_000;
type Poll = Omit<RecoveryContext, "readInputs" | "deadline">;

export async function pollAaveProtection(
  poll: Poll
): Promise<PollResultErrors> {
  const { context, owner, rule, blockNumber, blockTimestamp } = poll;
  const rejection = AaveRegistration.validate(context, owner, rule);
  if (rejection) return stop(rejection);
  if (running.has(rule)) return retry("Aave poll already in progress");

  // Leave half the watchdog window for other orders and writing the registry.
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

    // Recovery can ask for the position twice. Pin both checks to one read at this block.
    const readInputs = () => (snapshot ??= loadInputs());
    async function loadInputs() {
      const inputs = await withTimeout(
        readAaveQuoteInputs(
          protector,
          blockNumber,
          context.aaveDeployments?.[owner.toLowerCase()],
          deadline,
          rule.params.handler.toLowerCase() ===
            context.aavePartialProtectionHandler?.toLowerCase()
        ),
        aaveRequestTimeout(deadline),
        "Aave quote inputs"
      );

      // An edited rule can move while its last signed UID remains live on the original market.
      if (!context.dryRun && rule.aave?.attempt && rule.tx === registration) {
        if (inputs.config.market === constants.AddressZero)
          delete rule.aave.currentMarket;
        else rule.aave.currentMarket = inputs.config.market;
      }
      return inputs;
    }

    const tracked = !context.dryRun && rule.aave?.attempt;
    const current = { ...poll, deadline, readInputs };
    return tracked
      ? await recoverOrder(current, tracked)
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
  {
    context,
    owner,
    rule,
    blockNumber,
    blockTimestamp,
    computeUid,
    metricLabels,
    readInputs,
    deadline,
  }: RecoveryContext,
  protector: ReturnType<typeof AavePositionProtector__factory.connect>
) {
  const registration = rule.tx;
  const inputs = await readInputs();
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

  // Give the Protector and the Orderbook the same expiry and signed terms.
  const validTo = Math.min(
    blockTimestamp + AAVE_ORDER_VALIDITY_SECONDS,
    config.expiry || Infinity
  );
  const quote = await quoteAaveProtection(
    context.orderBookApi,
    owner,
    validTo,
    inputs,
    aaveRequestTimeout(deadline)
  );
  if (!quote.ok) return retry(quote.reason);

  const prepared = await prepareAaveOrder(
    context,
    owner,
    rule.params,
    quote,
    blockNumber,
    deadline
  );
  if (!prepared.ok) return retry(prepared.reason);

  const uid = computeUid(quote.order);
  const { payload } = prepared;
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

  // A registration or a competing protector can change during quote and signature checks.
  // Reserve the pending UID inside submitOrder before yielding to another poll.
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
  return submitOrder(
    context,
    rule,
    {
      state: "pending",
      uid,
      validTo,
      payload,
      fromBlock: blockNumber,
      terms: {
        ...(inputs.partialGeneration !== undefined && {
          partial: {
            generation: inputs.partialGeneration,
            filled: "0",
            spent: "0",
          },
        }),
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
    },
    blockTimestamp,
    metricLabels,
    deadline
  );
}

/** A previously signed UID can still settle against its original market after a rule edit. */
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
