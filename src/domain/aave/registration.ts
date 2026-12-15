import { constants, utils } from "ethers";

import type { ChainContext } from "../../services/chain";
import type { ConditionalOrder } from "../../types/model";
import { selectedOwners } from "../polling/filtering/policy";

type RegistrationContext = Pick<
  ChainContext,
  "addresses" | "filterPolicy" | "contract"
>;
type Registration = Pick<
  ConditionalOrder,
  "params" | "proof" | "composableCow"
>;

export class AaveRegistration {
  static matchesHandler(
    { aaveProtectionHandler }: Pick<ChainContext, "aaveProtectionHandler">,
    handler: string
  ): boolean {
    return aaveProtectionHandler?.toLowerCase() === handler.toLowerCase();
  }

  /** The selected Protector must register directly through this chain's ComposableCoW contract. */
  static isValid(
    { addresses, filterPolicy, contract }: RegistrationContext,
    protector: string,
    { params, proof, composableCow }: Registration
  ): boolean {
    // If `--only-owner` is absent, the Protector needs its own `ACCEPT` rule.
    const allowed = addresses
      ? selectedOwners(addresses)(protector)
      : filterPolicy?.explicitlyAcceptsOwner(protector);
    // Other contracts can emit the same event.
    return (
      Boolean(allowed) &&
      composableCow?.toLowerCase() === contract.address.toLowerCase() &&
      proof === null &&
      utils.hexlify(params.salt) === constants.HashZero &&
      utils.hexlify(params.staticInput) === "0x"
    );
  }

  /** A settings change can leave the rule ID unchanged. Poll again to read the new settings. Keep tracking the old order because it can still trade. */
  static refresh(stored: ConditionalOrder, tx: string) {
    stored.tx = tx;
    delete stored.pollResult;
    if (stored.aave) delete stored.aave.currentMarket;
  }
}
