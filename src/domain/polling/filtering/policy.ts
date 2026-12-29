import { ConditionalOrderParams } from "@cowprotocol/sdk-composable";

import { Config, FilterAction as FilterActionSchema } from "../../../types";

export enum FilterAction {
  DROP = "DROP",
  SKIP = "SKIP",
  ACCEPT = "ACCEPT",
}

export interface PolicyConfig {
  defaultAction: FilterAction;
  owners: Map<string, FilterAction>;
  handlers: Map<string, FilterAction>;
  transactions: Map<string, FilterAction>;
  conditionalOrderIds: Map<string, FilterAction>;
}

export type ActionsObject = {
  [k: string]: FilterAction;
};

export interface FilterParams {
  conditionalOrderId: string;
  transaction: string;
  owner: string;
  /** The CLI explicitly selected this handler's owner. Order and transaction rules still apply. */
  ownerSelected?: boolean;
  conditionalOrderParams: ConditionalOrderParams;
}

/** Returns a function that matches owner addresses regardless of case. Without `--only-owner`, all addresses match. */
export function selectedOwners(addresses?: string[]) {
  const owners =
    addresses && new Set(addresses.map((address) => address.toLowerCase()));
  return (owner: string) => owners?.has(owner.toLowerCase()) ?? true;
}

/** The operator's policy for accepting, skipping or dropping conditional orders on one chain. */
export class FilterPolicy {
  protected config: PolicyConfig | undefined;

  /** Builds the policy from the chain configuration and stores owner addresses in lowercase. */
  constructor(config: Config["networks"][number]["filterPolicy"]) {
    this.config = {
      defaultAction: FilterAction[config.defaultAction],
      owners: this.convertToMap(config.owners, true),
      handlers: this.convertToMap(config.handlers),
      transactions: this.convertToMap(config.transactions),
      conditionalOrderIds: this.convertToMap(config.conditionalOrderIds),
    };
  }

  /** Returns the first matching action for the order ID, transaction, owner or handler, in that order. Otherwise returns the default action. */
  preFilter({
    conditionalOrderId: programmaticOrderId,
    transaction,
    owner,
    ownerSelected,
    conditionalOrderParams,
  }: FilterParams): FilterAction {
    if (!this.config) {
      return FilterAction.ACCEPT;
    }

    const {
      owners,
      handlers,
      conditionalOrderIds: programmaticOrderIds,
      transactions,
    } = this.config;

    const action =
      programmaticOrderIds.get(programmaticOrderId) ||
      transactions.get(transaction) ||
      (ownerSelected && FilterAction.ACCEPT) ||
      owners.get(owner.toLowerCase()) ||
      handlers.get(conditionalOrderParams.handler);

    if (action) {
      return action;
    }

    return this.config.defaultAction;
  }

  /** Returns true only for an ACCEPT entry under this owner's address. The default action doesn't count. */
  explicitlyAcceptsOwner(owner: string): boolean {
    return this.config?.owners.get(owner.toLowerCase()) === FilterAction.ACCEPT;
  }

  acceptedOwners() {
    return Array.from(this.config?.owners.keys() ?? []).filter((owner) =>
      this.explicitlyAcceptsOwner(owner)
    );
  }

  /** Maps each configured key to its FilterAction. Lowercases the keys when `normalizeAddress` is set. */
  private convertToMap(
    object?: { [k: string]: FilterActionSchema },
    normalizeAddress = false
  ): Map<string, FilterAction> {
    return object
      ? new Map(
          Object.entries(object).map(([key, value]) => [
            normalizeAddress ? key.toLowerCase() : key,
            FilterAction[value],
          ])
        )
      : new Map<string, FilterAction>();
  }

  toJSON() {
    const {
      defaultAction,
      owners,
      handlers,
      transactions,
      conditionalOrderIds,
    } = this.config || {};
    return {
      defaultAction,
      owners: convertMapToObject(owners),
      handlers: convertMapToObject(handlers),
      transactions: convertMapToObject(transactions),
      conditionalOrderIds: convertMapToObject(conditionalOrderIds),
    };
  }
}
function convertMapToObject(map?: Map<string, FilterAction>): ActionsObject {
  return map ? Object.fromEntries(map.entries()) : {};
}
