import {
  EIP1271_MAGICVALUE,
  extractOrderUidParams,
  type Order,
} from "@cowprotocol/contracts";
import {
  OrderKind,
  SigningScheme,
  type OrderCreation,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";
import type { AavePositionProtector } from "../../types";
import { type AaveQuoteInputs } from "./market";
import { AavePosition, loanRepayment } from "./position";
import { aaveRpc } from "./request";
import { AaveVersion, type AaveOrderAttempt } from "./types";

/** Does the signed order still match this token pair and the borrower's limits? */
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

  // On V4, the token alone cannot identify the reserve.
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

/** Recompute the order ID and check the saved trade and loan before resending. */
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

  // The ID covers the `appData` hash. Check that the loan in `appData` also matches the saved
  // terms.
  const loan = JSON.parse(payload.appData).metadata.flashloan;
  return (
    payload.from?.toLowerCase() === owner.toLowerCase() &&
    payload.receiver?.toLowerCase() === owner.toLowerCase() &&
    payload.kind === OrderKind.BUY &&
    payload.partiallyFillable === !!terms.partial &&
    payload.feeAmount === "0" &&
    payload.signingScheme === SigningScheme.EIP1271 &&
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

/** Check the signature at the same block as the position. ERC-1271 must return `EIP1271_MAGICVALUE`. */
export async function validSignature(
  protector: AavePositionProtector,
  uid: string,
  signature: string,
  blockNumber: number,
  deadline: number
) {
  const { orderDigest } = extractOrderUidParams(uid);
  const result = await aaveRpc(deadline, "Aave ERC-1271 preview", () =>
    protector.isValidSignature(orderDigest, signature, {
      blockTag: blockNumber,
    })
  );
  return result === EIP1271_MAGICVALUE;
}
