import { constants, utils } from "ethers";
import { readAaveConfig } from "./config";
import { AaveVersion } from "./types";

const handler = utils.getAddress("0xabcd555555555555555555555555555555555555");
const owner = utils.getAddress("0xdcba555555555555555555555555555555555555");
// A default `ACCEPT` does not select a Protector.
const filterPolicy = { defaultAction: "ACCEPT" as const };
const config = { aaveProtectionHandler: handler, filterPolicy };
const deployment = {
  version: AaveVersion.V4,
  codeHash: utils.id("verified bytecode"),
};

it("requires an enabled handler and an explicitly allowed Protector", () => {
  expect(readAaveConfig({ filterPolicy })).toBeUndefined();
  expect(() => readAaveConfig(config)).toThrow("protector owner");
  expect(() =>
    readAaveConfig({ ...config, aaveProtectionHandler: constants.AddressZero })
  ).toThrow("nonzero");
  expect(
    readAaveConfig({
      ...config,
      filterPolicy: { ...filterPolicy, owners: { [owner]: "ACCEPT" } },
    })?.handler
  ).toBe(handler);
});

it("looks up verified deployments regardless of address case and rejects ambiguous or malformed records", () => {
  /** Returns the deployments keyed by lowercase Protector address. */
  const read = (aaveDeployments: Record<string, typeof deployment>) =>
    readAaveConfig({ ...config, owners: [owner], aaveDeployments })
      ?.deployments;
  expect(read({ [owner]: deployment })).toEqual({
    [owner.toLowerCase()]: deployment,
  });
  const preferred = { ...deployment, funding: "collateral" as const };
  expect(read({ [owner]: preferred })?.[owner.toLowerCase()]).toEqual(
    preferred
  );
  expect(() =>
    read({ [owner]: deployment, [owner.toLowerCase()]: deployment })
  ).toThrow("duplicate");
  expect(() => read({ [owner]: { ...deployment, codeHash: "0xff" } })).toThrow(
    "deployment"
  );
});

it("limits the number of owners per Aave polling group", () => {
  /** Returns the configured polling limit or the default of one owner at a time. */
  const read = (aavePollingConcurrency?: number) =>
    readAaveConfig({ ...config, owners: [owner], aavePollingConcurrency })
      ?.concurrency;
  expect(read()).toBe(1);
  expect(read(4)).toBe(4);
  expect(() => read(0)).toThrow("positive integer");
  expect(() => read(1.5)).toThrow("positive integer");
});
