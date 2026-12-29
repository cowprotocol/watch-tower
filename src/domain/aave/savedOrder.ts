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
import { AavePosition } from "./position";
import { aaveRpc } from "./request";
import { AaveVersion, type AaveOrderAttempt } from "./types";

/** Returns true if the saved order still matches the position and would reach the target health factor within the borrower's limits. */
export function savedTermsFit(
  inputs: AaveQuoteInputs,
  attempt: AaveOrderAttempt
) {
  const { position, sellToken, buyToken, ...amounts } = attempt.terms;
  if (
    position.version !== inputs.limits?.version ||
    position.borrower !== inputs.limits?.borrower ||
    position.market !== inputs.config.market ||
    sellToken.toLowerCase() !== inputs.pair.collateralToken.toLowerCase() ||
    buyToken.toLowerCase() !== inputs.pair.debtToken.toLowerCase() ||
    (inputs.config.expiry > 0 && attempt.validTo > inputs.config.expiry)
  )
    return false;

  // A V4 market can list the same token twice, so both reserve IDs must still match.
  if (
    position.version === AaveVersion.V4 &&
    (position.collateralReserveId !== inputs.portfolio?.collateralReserveId ||
      position.debtReserveId !== inputs.portfolio?.debtReserveId)
  )
    return false;

  // The signed buy amount must still equal the principal plus any fee paid in debt tokens.
  const principal = BigInt(amounts.principal);
  const buyAmount = BigInt(amounts.buyAmount);
  const sellAmount = BigInt(amounts.sellAmount);
  const loan = amounts.collateralLoan;
  const sizing = new AavePosition(inputs, loan ? "collateral" : "debt");
  const quote = sizing.quoteAmounts(principal);
  if (quote.buyAmount !== buyAmount) return false;
  if (loan) {
    const hint = BigInt(loan.hint);
    const spend = BigInt(loan.quotedSpend);
    if (
      spend <= 0n ||
      hint < sellAmount ||
      hint > quote.loanHint ||
      spend + sizing.sellBuffer(sellAmount) > sellAmount
    )
      return false;
  }
  return sizing.validateBuy({ principal, buyAmount, sellAmount }).ok;
}

/** Returns true if the request matches the saved order ID and terms and uses the Protector's current flash lender. */
export function matchesSavedOrder(
  owner: string,
  attempt: AaveOrderAttempt,
  payload: OrderCreation,
  inputs: AaveQuoteInputs,
  computeUid: (order: Order) => string
) {
  const { terms } = attempt;
  // The Orderbook receives the full appData document. The order ID covers its hash.
  const hash = ethers.utils.id(payload.appData);
  const uid = computeUid({ ...payload, appData: hash } as Order);
  if (
    hash !== payload.appDataHash ||
    uid.toLowerCase() !== attempt.uid.toLowerCase()
  )
    return false;

  // The Protector must receive both the loan and the tokens bought to repay the debt.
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
    loan.amount === (terms.collateralLoan?.hint ?? terms.principal) &&
    loan.token ===
      (terms.collateralLoan
        ? inputs.pair.collateralToken
        : inputs.pair.debtToken) &&
    loan.receiver === owner &&
    loan.protocolAdapter === owner &&
    loan.liquidityProvider === inputs.flashLender
  );
}

/** Returns true if the Protector returns the ERC-1271 success code for this order digest and signature at the given block. */
export async function validSignature(
  protector: AavePositionProtector,
  uid: string,
  signature: string,
  blockNumber: number,
  deadline: number
) {
  // The first 32 bytes of the order ID are the digest the Protector checks.
  const { orderDigest } = extractOrderUidParams(uid);
  const result = await aaveRpc(deadline, "Aave ERC-1271 preview", () =>
    protector.isValidSignature(orderDigest, signature, {
      blockTag: blockNumber,
    })
  );
  return result === EIP1271_MAGICVALUE;
}
