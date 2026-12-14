import { constants, utils } from "ethers";

import type { ChainContext } from "../../services/chain";
import type { ConditionalOrder } from "../../types/model";
import { selectedOwners } from "../polling/filtering/policy";

/** Chain settings needed to check the owner and event emitter. */
type RegistrationContext = Pick<
  ChainContext,
  "addresses" | "filterPolicy" | "contract"
>;
/** Fields shared by an incoming registration and a rule restored from disk. */
type Registration = Pick<
  ConditionalOrder,
  "params" | "proof" | "composableCow"
>;

/** Recognize direct Protector registrations and apply edits to an existing rule. */
export class AaveRegistration {
  /** Match only the handler enabled for this chain. */
  static matchesHandler(
    { aaveProtectionHandler }: Pick<ChainContext, "aaveProtectionHandler">,
    handler: string
  ): boolean {
    return aaveProtectionHandler?.toLowerCase() === handler.toLowerCase();
  }

  /** Accept only direct registrations from an allowed Protector on this ComposableCoW deployment. */
  static isValid(
    { addresses, filterPolicy, contract }: RegistrationContext,
    protector: string,
    { params, proof, composableCow }: Registration
  ): boolean {
    // The operator must select the Protector explicitly, even under a default ACCEPT policy.
    const allowed = addresses
      ? selectedOwners(addresses)(protector)
      : filterPolicy?.explicitlyAcceptsOwner(protector);
    // The scanner can receive the same event topic from another deployment.
    return (
      Boolean(allowed) &&
      composableCow?.toLowerCase() === contract.address.toLowerCase() &&
      proof === null &&
      utils.hexlify(params.salt) === constants.HashZero &&
      utils.hexlify(params.staticInput) === "0x"
    );
  }

  /**
   * A Protector can change its settings without changing the order parameters.
   * Forget the old polling schedule so the next poll reads the new settings.
   * Keep the signed order ID because the previous order can still settle.
   */
  static refresh(stored: ConditionalOrder, tx: string) {
    stored.tx = tx;
    delete stored.pollResult;
    if (stored.aave) delete stored.aave.currentMarket;
  }
}
