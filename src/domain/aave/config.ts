import { constants, utils } from "ethers";
import type { ContextOptions } from "../../types";
import { type AaveDeployment } from "./market";
import { FilterAction } from "../polling/filtering/policy";
import { AaveVersion } from "./types";

/** Validate operator settings here. The market reader verifies deployed code at the polled block. */
export function readAaveConfig({
  aaveProtectionHandler,
  aavePollingConcurrency: concurrency = 1,
  aaveDeployments = {},
  owners,
  filterPolicy,
}: Pick<
  ContextOptions,
  | "aavePollingConcurrency"
  | "aaveProtectionHandler"
  | "aaveDeployments"
  | "owners"
  | "filterPolicy"
>) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new Error("Aave polling concurrency must be a positive integer");
  if (!aaveProtectionHandler) return;

  const handler = utils.getAddress(aaveProtectionHandler);
  if (handler === constants.AddressZero)
    throw new Error("Aave protection requires a nonzero handler");
  if (
    !owners?.length &&
    !Object.values(filterPolicy.owners ?? {}).includes(FilterAction.ACCEPT)
  )
    throw new Error("Aave protection requires an explicit protector owner");

  const deployments: Record<string, AaveDeployment> = {};
  for (const [owner, { version, codeHash }] of Object.entries(
    aaveDeployments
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

  return { handler, deployments, concurrency };
}
