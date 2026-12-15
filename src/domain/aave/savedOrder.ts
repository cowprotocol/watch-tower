import {
  EIP1271_MAGICVALUE,
  extractOrderUidParams,
} from "@cowprotocol/contracts";
import type { AavePositionProtector } from "../../types";
import { aaveRpc } from "./request";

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
