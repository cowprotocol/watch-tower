import {
  EIP1271_MAGICVALUE,
  extractOrderUidParams,
  type Order,
} from "@cowprotocol/contracts";
import { OrderKind, type OrderCreation } from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";
import type { AaveOrderAttempt, AavePositionProtector } from "../../types";
import { withTimeout } from "../../utils";
import { AaveVersion } from "./market";
import { AavePosition, loanRepayment, type AaveQuoteInputs } from "./position";
import { aaveRequestTimeout } from "./quote";

/** Check the originally signed sale against the borrower's current pair and limits. */
export function savedTermsFit(
  inputs: AaveQuoteInputs,
  attempt: AaveOrderAttempt
) {
  const { position, sellToken, buyToken, ...amounts } = attempt.terms;
  if (
    position.version !== inputs.limits?.version ||
    position.borrower !== inputs.limits?.borrower ||
    position.market !== inputs.config.market ||
    sellToken.toLowerCase() !== inputs.config.collateralToken.toLowerCase() ||
    buyToken.toLowerCase() !== inputs.config.debtToken.toLowerCase() ||
    (inputs.config.expiry > 0 && attempt.validTo > inputs.config.expiry)
  )
    return false;

  // A V4 Spoke can list multiple reserves for the same token.
  if (
    position.version === AaveVersion.V4 &&
    (position.collateralReserveId !== inputs.portfolio?.collateralReserveId ||
      position.debtReserveId !== inputs.portfolio?.debtReserveId)
  )
    return false;

  const principal = BigInt(amounts.principal);
  const buyAmount = BigInt(amounts.buyAmount);
  const sellAmount = BigInt(amounts.sellAmount);
  return (
    principal > 0n &&
    inputs.position.debt.gte(principal) &&
    loanRepayment(principal, inputs.flashLoanFeeBps.toBigInt()) === buyAmount &&
    new AavePosition(inputs).validateBuy({ principal, buyAmount, sellAmount })
      .ok
  );
}

export function matchesSavedOrder(
  owner: string,
  attempt: AaveOrderAttempt,
  payload: OrderCreation,
  inputs: AaveQuoteInputs,
  computeUid: (order: Order) => string
) {
  const { terms } = attempt;
  const hash = ethers.utils.id(payload.appData);
  const uid = computeUid({ ...payload, appData: hash } as Order);
  if (
    hash !== payload.appDataHash ||
    uid.toLowerCase() !== attempt.uid.toLowerCase()
  )
    return false;

  // The UID covers the order, including its app-data hash. The saved terms must
  // describe that same order before they can be used to recheck its limits.
  const loan = JSON.parse(payload.appData).metadata.flashloan;
  return (
    payload.from?.toLowerCase() === owner.toLowerCase() &&
    payload.receiver?.toLowerCase() === owner.toLowerCase() &&
    payload.kind === OrderKind.BUY &&
    payload.partiallyFillable === !!terms.partial &&
    terms.partial?.generation === inputs.partialGeneration &&
    payload.feeAmount === "0" &&
    payload.signingScheme === "eip1271" &&
    payload.validTo === attempt.validTo &&
    payload.buyAmount === terms.buyAmount &&
    payload.sellAmount === terms.sellAmount &&
    payload.sellToken === terms.sellToken &&
    payload.buyToken === terms.buyToken &&
    loan.amount === terms.principal &&
    loan.token === inputs.config.debtToken &&
    loan.receiver === owner &&
    loan.protocolAdapter === owner &&
    loan.liquidityProvider === inputs.flashLender
  );
}

export async function validSignature(
  protector: AavePositionProtector,
  uid: string,
  signature: string,
  blockNumber: number,
  deadline: number
) {
  const { orderDigest } = extractOrderUidParams(uid);
  const timeout = aaveRequestTimeout(deadline);
  const result = await withTimeout(
    protector.isValidSignature(orderDigest, signature, {
      blockTag: blockNumber,
    }),
    timeout,
    "Aave ERC-1271 preview"
  );
  return result === EIP1271_MAGICVALUE;
}
