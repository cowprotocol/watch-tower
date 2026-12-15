import { constants, utils } from "ethers";

import type { ChainContext } from "../../services/chain";
import type { ConditionalOrder } from "../../types/model";
import { selectedOwners } from "../polling/filtering/policy";

/** The selected owner addresses, filter policy and ComposableCoW contract for this chain. */
type RegistrationContext = Pick<
  ChainContext,
  "addresses" | "filterPolicy" | "contract"
>;

/** The order parameters, optional Merkle proof and contract address from a new or saved registration. */
type Registration = Pick<
  ConditionalOrder,
  "params" | "proof" | "composableCow"
>;

/**
 * AaveRegistration validates conditional orders registered by Protector contracts.
 * It also updates the saved registration when the borrower changes their settings.
 */
export class AaveRegistration {
  /** Returns true if the order's handler matches this chain's `aaveProtectionHandler`. Returns false if the operator left it unset. */
  static matchesHandler(
    { aaveProtectionHandler }: Pick<ChainContext, "aaveProtectionHandler">,
    handler: string
  ): boolean {
    return aaveProtectionHandler?.toLowerCase() === handler.toLowerCase();
  }

  /** Returns true if the selected Protector registered the order directly through this chain's ComposableCoW contract. */
  static isValid(
    { addresses, filterPolicy, contract }: RegistrationContext,
    protector: string,
    { params, proof, composableCow }: Registration
  ): boolean {
    // `--only-owner` takes precedence. Otherwise the Protector needs its own `ACCEPT` entry in `filterPolicy.owners`.
    const allowed = addresses
      ? selectedOwners(addresses)(protector)
      : filterPolicy?.explicitlyAcceptsOwner(protector);
    // Other contracts can emit ConditionalOrderCreated with the same parameters.
    return (
      Boolean(allowed) &&
      composableCow?.toLowerCase() === contract.address.toLowerCase() &&
      // A direct registration has no Merkle proof. The Protector uses zero salt and empty static input.
      proof === null &&
      utils.hexlify(params.salt) === constants.HashZero &&
      utils.hexlify(params.staticInput) === "0x"
    );
  }

  /** Stores the new registration transaction hash and clears the saved poll result. Keeps the previous repayment because it can still trade. */
  static refresh(stored: ConditionalOrder, tx: string) {
    stored.tx = tx;
    // The repayment threshold can change even when the conditional order ID stays the same.
    delete stored.pollResult;
    // The new registration may cover another market. Read its address again on the next poll.
    if (stored.aave) delete stored.aave.currentMarket;
  }
}
