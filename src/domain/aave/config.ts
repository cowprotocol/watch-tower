import { constants, utils } from "ethers";
import type { ContextOptions } from "../../types";
import { AaveVersion, type AaveDeployment } from "./market";

export function readAaveConfig({
  aaveProtectionHandler,
  aavePartialProtectionHandler,
  aaveDeployments,
  owners,
  filterPolicy,
}: Pick<
  ContextOptions,
  | "aavePartialProtectionHandler"
  | "aaveProtectionHandler"
  | "aaveDeployments"
  | "owners"
  | "filterPolicy"
>) {
  if (!aaveProtectionHandler && !aavePartialProtectionHandler) return;

  function handlerAddress(raw?: string) {
    if (!raw) return;
    const address = utils.getAddress(raw);
    if (address === constants.AddressZero)
      throw Error("Aave protection requires a nonzero handler");
    return address;
  }
  const handler = handlerAddress(aaveProtectionHandler);
  const partialHandler = handlerAddress(aavePartialProtectionHandler);
  if (handler === partialHandler)
    throw Error("Full and partial Aave protection require distinct handlers");

  if (
    !owners?.length &&
    !Object.values(filterPolicy.owners ?? {}).includes("ACCEPT")
  )
    throw new Error("Aave protection requires an explicit protector owner");

  // Poll only the adapter version and bytecode the operator verified for this address.
  const deployments: Record<string, AaveDeployment> = {};
  for (const [owner, { version, codeHash }] of Object.entries(
    aaveDeployments ?? {}
  )) {
    const address = utils.getAddress(owner).toLowerCase();
    if (
      deployments[address] ||
      ![AaveVersion.V3, AaveVersion.V4].includes(version) ||
      !utils.isHexString(codeHash, 32)
    )
      throw new Error("Invalid or duplicate Aave deployment");
    deployments[address] = { version, codeHash: codeHash.toLowerCase() };
  }

  return { handler, partialHandler, deployments };
}
