import { constants, utils } from "ethers";
import { readAaveConfig } from "./config";
import { AaveVersion } from "./market";

const handler = utils.getAddress("0xabcd555555555555555555555555555555555555");
const owner = utils.getAddress("0xdcba555555555555555555555555555555555555");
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
  const read = (aaveDeployments: Record<string, typeof deployment>) =>
    readAaveConfig({ ...config, owners: [owner], aaveDeployments })
      ?.deployments;
  expect(read({ [owner]: deployment })).toEqual({
    [owner.toLowerCase()]: deployment,
  });
  expect(() =>
    read({ [owner]: deployment, [owner.toLowerCase()]: deployment })
  ).toThrow("duplicate");
  expect(() => read({ [owner]: { ...deployment, codeHash: "0xff" } })).toThrow(
    "deployment"
  );
});

it("accepts a separate partial handler and rejects ambiguous capability", () => {
  const partial = {
    aavePartialProtectionHandler: handler,
    owners: [owner],
    filterPolicy,
  };
  expect(readAaveConfig(partial)?.partialHandler).toBe(handler);
  expect(() => readAaveConfig({ ...config, ...partial })).toThrow(
    "distinct handlers"
  );
});
