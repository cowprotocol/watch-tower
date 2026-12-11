import type { Order } from "@cowprotocol/contracts";
import { abi as erc20Abi } from "@cowprotocol/contracts/lib/contracts/IERC20.json";
import type { PollResultErrors } from "@cowprotocol/sdk-composable";
import { Contract } from "ethers";
import type { ChainContext } from "../../services";
import {
  type AaveOrderAttempt,
  type ConditionalOrder,
  AavePositionProtector__factory,
  AaveV3Pool__factory,
  AaveV4Spoke__factory,
} from "../../types";
import { getLogger, metrics, withTimeout } from "../../utils";
import { AaveVersion } from "./market";
import { pollTrackedOrder, retry } from "./orderAttempt";
import { aaveErrorReason } from "./outcome";
import type { AaveQuoteInputs } from "./position";
import { aaveRequestTimeout } from "./quote";
import { matchesSavedOrder, savedTermsFit, validSignature } from "./savedOrder";
import { readSettlement } from "./settlement";
import { readPartialStatus } from "./partialRecovery";

export type RecoveryContext = {
  context: ChainContext;
  owner: string;
  rule: ConditionalOrder;
  blockNumber: number;
  blockTimestamp: number;
  deadline: number;
  computeUid: (order: Order) => string;
  metricLabels: string[];
  readInputs: () => Promise<AaveQuoteInputs>;
};

/** Read the original borrower's position even if the registration has since changed markets. */
async function positionAfterFill(
  { context, blockNumber }: RecoveryContext,
  { terms }: AaveOrderAttempt
) {
  const { position } = terms;
  const { borrower, market } = position;
  const at = { blockTag: blockNumber };

  if (position.version === AaveVersion.V4) {
    const spoke = AaveV4Spoke__factory.connect(market, context.provider);
    const [account, debt] = await Promise.all([
      spoke.getUserAccountData(borrower, at),
      spoke.getUserTotalDebt(position.debtReserveId, borrower, at),
    ]);
    return {
      healthFactor: account.healthFactor.toString(),
      remainingDebt: debt.toString(),
    };
  }

  const pool = AaveV3Pool__factory.connect(market, context.provider);
  const [account, variableDebtToken] = await Promise.all([
    pool.getUserAccountData(borrower, at),
    pool.getReserveVariableDebtToken(terms.buyToken, at),
  ]);
  const token = new Contract(variableDebtToken, erc20Abi, context.provider);
  const debt = await token.balanceOf(borrower, at);
  return {
    healthFactor: account.healthFactor.toString(),
    remainingDebt: debt.toString(),
  };
}

export async function recoverOrder(
  poll: RecoveryContext,
  previous: AaveOrderAttempt
): Promise<PollResultErrors> {
  const {
    context,
    owner,
    rule,
    blockTimestamp,
    blockNumber,
    deadline,
    computeUid,
    metricLabels,
    readInputs,
  } = poll;
  const state = rule.aave;
  if (!state?.attempt) return retry("The Aave attempt was cleared");
  const log = getLogger({
    name: "aaveProtection",
    chainId: context.chainId,
    blockNumber,
  });

  const closeOrder = async (
    tracked: AaveOrderAttempt,
    filled: boolean,
    reason: string
  ) => {
    if (filled) {
      // Reporting is best effort. A failing market RPC cannot undo a confirmed fill.
      try {
        const timeout = aaveRequestTimeout(deadline);
        const position = await withTimeout(
          positionAfterFill(poll, tracked),
          timeout,
          "Aave position after fill"
        );
        log.info("Aave position after confirmed fill", {
          uid: tracked.uid,
          ...tracked.terms.position,
          ...position,
        });
      } catch (error) {
        log.warn("Confirmed Aave fill with unavailable position data", {
          uid: tracked.uid,
          reason: aaveErrorReason(error),
        });
      }
    }
    delete state.attempt;
    delete state.previousMiss;
    return retry(reason);
  };

  // A parent with an intermediate fill stays live even after the position rises above the trigger.
  if (previous.terms.partial) {
    const status = await readPartialStatus(
      poll,
      previous,
      previous.terms.partial
    );
    if (status === "closed")
      return closeOrder(
        previous,
        previous.terms.partial.filled !== "0",
        "Partial order closed. Check the standing rule again."
      );
    if (status === "unverified")
      return retry("Waiting for matching partial settlement evidence");
    if (status === "filled") {
      state.attempt = { ...previous, state: "accepted" };
      return retry(`Tracking partially filled Aave order ${previous.uid}`);
    }
  }

  // A missing Orderbook entry permits a resend only after rechecking the
  // original payload and the current registration at this block.
  const registrationTx = rule.tx;
  const result = await pollTrackedOrder(
    context,
    rule,
    blockTimestamp,
    async (payload) => {
      if (rule.tx !== registrationTx) return false;
      const inputs = await readInputs();
      if (
        !inputs.needsProtection ||
        !savedTermsFit(inputs, previous) ||
        !matchesSavedOrder(owner, previous, payload, inputs, computeUid)
      )
        return false;

      const protector = AavePositionProtector__factory.connect(
        owner,
        context.provider
      );
      return (
        (await validSignature(
          protector,
          previous.uid,
          payload.signature,
          blockNumber,
          deadline
        )) && rule.tx === registrationTx
      );
    },
    metricLabels,
    deadline
  );

  // A POST may have timed out at the Orderbook and still settled before expiry.
  const tracked = state.attempt;
  if (tracked.state !== "accepted" && blockTimestamp <= tracked.validTo)
    return result;
  const evidence = await readSettlement(poll, tracked);
  if (!evidence)
    return retry("Checking the next page of Aave settlement history");

  if (!evidence.filled.isZero() || evidence.invalidated) {
    if (!evidence.filled.isZero()) {
      if (!evidence.filled.eq(tracked.terms.buyAmount))
        return retry("Aave settlement amount differs from the saved full BUY");
    }
    return closeOrder(
      tracked,
      !evidence.filled.isZero(),
      `Aave order ${tracked.uid} ${
        evidence.filled.isZero() ? "invalidated" : "filled"
      }. Check the standing rule again.`
    );
  }

  const inputs = await readInputs();
  if (blockTimestamp <= tracked.validTo) {
    if (!inputs.needsProtection || !inputs.limits)
      return retry(
        "The accepted order cannot execute with the current position, trigger or permissions."
      );
    if (!savedTermsFit(inputs, tracked))
      return retry(
        "The accepted order no longer meets the position target or trade limits. Waiting for the same UID to fill or expire."
      );
    return retry(`Tracking accepted Aave order ${tracked.uid}`);
  }

  // Count a miss only if this pair still needs protection and there is no
  // settlement for this accepted UID anywhere in its execution window.
  const { terms, uid } = tracked;
  if (
    tracked.state === "accepted" &&
    inputs.needsProtection &&
    terms.position.market === inputs.config.market &&
    terms.sellToken === inputs.config.collateralToken &&
    terms.buyToken === inputs.config.debtToken
  ) {
    const previousUid = state.previousMiss;
    log.warn(
      "Aave protection order expired unfilled while protection is needed",
      { owner, uid, previousUid }
    );
    if (previousUid && previousUid !== uid)
      metrics.repeatedAaveMissTimestamp
        .labels(String(context.chainId))
        .setToCurrentTime();
    state.previousMiss = uid;
  } else {
    delete state.previousMiss;
  }
  delete state.attempt;
  return retry("Previous Aave order expired. Check the standing rule again.");
}
