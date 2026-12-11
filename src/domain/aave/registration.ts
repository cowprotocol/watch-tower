import { constants, utils } from "ethers";

import type { ChainContext } from "../../services/chain";
import type { ConditionalOrder } from "../../types/model";
import { selectedOwners } from "../polling/filtering/policy";

type Registration = Pick<
  ConditionalOrder,
  "params" | "proof" | "composableCow"
>;

export class AaveRegistration {
  static matchesHandler(
    { aaveProtectionHandler, aavePartialProtectionHandler }: ChainContext,
    handler: string
  ): boolean {
    return [aaveProtectionHandler, aavePartialProtectionHandler].some(
      (configured) => configured?.toLowerCase() === handler.toLowerCase()
    );
  }

  /** Returns the reason to reject a newly observed or restored registration. */
  static validate(
    { addresses, filterPolicy, contract }: ChainContext,
    protector: string,
    { params, proof, composableCow }: Registration
  ): string | undefined {
    // The Protector owns the order. Its borrower and a default ACCEPT rule do not opt it in.
    const allowed = addresses
      ? selectedOwners(addresses)(protector)
      : filterPolicy?.explicitlyAcceptsOwner(protector);
    if (!allowed)
      return "Aave protection requires a configured protector owner";

    // The scanner sees this event topic from any emitter. Trust only this deployment.
    if (composableCow?.toLowerCase() !== contract.address.toLowerCase())
      return "Aave registration came from a different ComposableCoW contract";

    // A Protector registers directly with fixed parameters. Position data lives on the Protector.
    if (proof !== null) return "Aave protection requires a direct registration";
    if (
      utils.hexlify(params.salt) !== constants.HashZero ||
      utils.hexlify(params.staticInput) !== "0x"
    )
      return "Aave protection requires zero salt and empty static input";

    return undefined;
  }

  static refresh(
    context: ChainContext,
    owner: string,
    stored: ConditionalOrder,
    tx: string
  ): "unrelated" | "refreshed" | false {
    // The same parameters may have been stored from another emitter or a Merkle root.
    if (this.validate(context, owner, stored)) return "unrelated";
    if (stored.tx === tx) return false;

    // Start polling the edited rule again. Keep its existing UID until it is resolved.
    stored.tx = tx;
    delete stored.pollResult;
    if (stored.aave) delete stored.aave.currentMarket;
    return "refreshed";
  }
}
