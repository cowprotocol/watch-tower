import { OrderKind, SigningScheme } from "@cowprotocol/sdk-order-book";
import { AaveVersion, AttemptState, type PendingAttempt } from "../types";

/** Creates a pending BUY for 20 debt token units, 19 for the principal and 1 for the flash loan fee. */
export function pendingAttempt(
  uid: string,
  validTo: number,
  partial = false
): PendingAttempt {
  const trade = {
    sellToken: "0x" + "11".repeat(20),
    buyToken: "0x" + "22".repeat(20),
    sellAmount: "10",
    buyAmount: "20",
  };
  return {
    uid,
    validTo,
    fromBlock: 42,
    state: AttemptState.Pending,
    terms: {
      ...trade,
      principal: "19",
      ...(partial && { partial }),
      position: {
        version: AaveVersion.V3,
        borrower: "0x" + "33".repeat(20),
        market: "0x" + "44".repeat(20),
      },
    },
    payload: {
      ...trade,
      validTo,
      appData: "{}",
      feeAmount: "0",
      kind: OrderKind.BUY,
      partiallyFillable: partial,
      signingScheme: SigningScheme.EIP1271,
      signature: "0x1234",
    },
  };
}
