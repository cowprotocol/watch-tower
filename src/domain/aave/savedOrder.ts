import {
  EIP1271_MAGICVALUE,
  extractOrderUidParams,
} from "@cowprotocol/contracts";
import type { AavePositionProtector } from "../../types";
import { aaveRpc } from "./request";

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
