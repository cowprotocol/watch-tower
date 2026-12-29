import { constants, utils } from "ethers";
import type { ContextOptions } from "../../types";
import { type AaveDeployment } from "./market";
import { FilterAction } from "../polling/filtering/policy";
import { AaveVersion } from "./types";

/** Returns the chain's Aave handler, Protector deployments and polling limit, or `undefined` if no handler is set. */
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
  // A Protector needs `--only-owner` or an explicit `ACCEPT` in `filterPolicy.owners`. The default policy alone is insufficient.
  if (
    !owners?.length &&
    !Object.values(filterPolicy.owners ?? {}).includes(FilterAction.ACCEPT)
  )
    throw new Error("Aave protection requires an explicit protector owner");

  const deployments: Record<string, AaveDeployment> = {};
  for (const [owner, { version, codeHash, funding }] of Object.entries(
    aaveDeployments
  )) {
    // Lowercase keys let us catch duplicate addresses written with different capitalization.
    const address = utils.getAddress(owner).toLowerCase();
    if (
      deployments[address] ||
      ![AaveVersion.V3, AaveVersion.V4].includes(version) ||
      (funding !== undefined && !["debt", "collateral"].includes(funding)) ||
      // Startup checks that the hash is 32 bytes long. Watchtower checks the deployed code before quoting.
      !utils.isHexString(codeHash, 32)
    )
      throw new Error("Invalid or duplicate Aave deployment");
    deployments[address] = {
      version,
      codeHash: codeHash.toLowerCase(),
      funding,
    };
  }

  return { handler, deployments, concurrency };
}
