import { ethers } from "ethers";
import { abi as erc20Abi } from "@cowprotocol/contracts/lib/contracts/IERC20.json";
import {
  AavePositionProtector__factory,
  AaveV3Pool__factory,
  AaveV4Spoke__factory,
  AaveV4Hub__factory,
  AaveV4Oracle__factory,
} from "../../types";
import { sampleQuoteInputs } from "./fixtures/quoteInputs";
import { readAaveQuoteInputs } from "./market";
import { AaveInputIssue } from "./outcome";
import { AaveVersion } from "./types";

// ABI words captured from the compiled IAavePositionProtector at composable-cow 3150e2e.
// Keeping the wire representation independent makes tuple reordering observable.
const words = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000001",
  "00000000000000000000000000000000000000000000000000000000713fb300",
  "0000000000000000000000000000000000000000000000000000000000000002",
  "0000000000000000000000000000000000000000000000000e92596fd6290000",
  "0000000000000000000000000000000000000000000000000000000000000003",
  "00000000000000000000000000000000000000000000000010a741a462780000",
  "00000000000000000000000000000000000000000000000000000000000000c8",
  "0000000000000000000000000000000000000000000000000000000008f0d180",
  "00000000000000000000000000000000000000000000000000000000000020d0",
  "00000000000000000000000000000000000000000000000000000000075bcd15",
  "0000000000000000000000000000000000000000000000000eb5e06245ea0000",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000002",
  "000000000000000000000000000000000000000000000000000000174876e800",
  "0000000000000000000000000000000000000000000000000000000000000012",
  "0000000000000000000000000000000000000000000000000000000005f5e100",
  "0000000000000000000000000000000000000000000000000000000000000006",
  "0000000000000000000000000000000000000000000000000000000000000001",
  "0000000000000000000000000000000000000000000000000000000000000005",
];
it("decodes a healthy V3 position from the Solidity bytes with just one RPC call", async () => {
  const provider = new ethers.providers.StaticJsonRpcProvider(undefined, 1);
  const read = jest
    .spyOn(provider, "call")
    .mockResolvedValue("0x" + words.join(""));
  const owner = ethers.utils.hexZeroPad("0x04", 20);
  const inputs = await readAaveQuoteInputs(
    AavePositionProtector__factory.connect(owner, provider),
    123
  );
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][1]).toBe(123);
  expect(inputs).toMatchObject({
    needsProtection: false,
    config: { market: ethers.utils.hexZeroPad("0x01", 20), expiry: 1900000000 },
    position: {
      debt: ethers.BigNumber.from(150000000),
      allowance: ethers.BigNumber.from(123456789),
      collateralDebitBuffer: ethers.BigNumber.from(2),
    },
    collateralDecimals: 18,
    debtDecimals: 6,
  });
});

const address = (value: number) =>
  ethers.utils.hexZeroPad(ethers.utils.hexlify(value), 20);
const signedCode = "0x6000";
const BLOCK = 123;

function marketReader(version: AaveVersion) {
  const provider = new ethers.providers.StaticJsonRpcProvider(undefined, 1);
  const protector = AavePositionProtector__factory.connect(
    address(4),
    provider
  );
  const deployment = { version, codeHash: ethers.utils.keccak256(signedCode) };
  const code = jest.spyOn(provider, "getCode").mockResolvedValue(signedCode);

  const [
    market,
    sell,
    buy,
    lender,
    collateralHub,
    debtHub,
    oracle,
    vault,
    borrower,
  ] = [1, 2, 3, 5, 6, 7, 8, 9, 10].map(address);
  const inputs = sampleQuoteInputs({
    config: { market, collateralToken: sell, debtToken: buy },
    flashLender: lender,
  });
  const pool = AaveV3Pool__factory.createInterface();
  const spoke = AaveV4Spoke__factory.createInterface();
  const hub = AaveV4Hub__factory.createInterface();
  const token = new ethers.utils.Interface(erc20Abi);
  let failV4 = false;

  // Route by destination and selector so reading the wrong Pool, Hub or block fails the test.
  type Reply = (args: ethers.utils.Result) => unknown[];
  const contracts = new Map<
    string,
    { abi: ethers.utils.Interface; replies: Record<string, Reply> }
  >();
  function serve(
    at: string,
    abi: ethers.utils.Interface,
    replies: Record<string, Reply>
  ) {
    contracts.set(at, { abi, replies });
  }

  serve(protector.address, protector.interface, {
    quoteInputs: () => [inputs],
    borrower: () => [borrower],
    collateralReserveId: () => {
      if (failV4) throw Error("V4 RPC unavailable");
      return [0];
    },
    debtReserveId: () => [1],
  });

  // A frozen reserve can lend when it is active and flash-enabled.
  const reserve = {
    active: 1n << 56n,
    frozen: 1n << 57n,
    flashEnabled: 1n << 63n,
  };
  serve(lender, pool, {
    getConfiguration: () => [
      { data: reserve.active | reserve.frozen | reserve.flashEnabled },
    ],
    getReserveAToken: () => [vault],
    getVirtualUnderlyingBalance: () => [65],
  });
  serve(vault, token, { totalSupply: () => [63] });
  for (const asset of [sell, buy])
    serve(asset, token, { balanceOf: () => [70] });

  if (version === AaveVersion.V3) {
    serve(market, pool, {
      getReserveAToken: () => [vault],
      getVirtualUnderlyingBalance: () => [51],
      getReserveNormalizedVariableDebt: () => [12n * 10n ** 26n],
    });
  } else {
    serve(market, spoke, {
      getReserveCount: () => [3],
      ORACLE: () => [oracle],
      getReserve: ([reserveId]) => {
        const id = reserveId.toNumber();
        return [
          {
            underlying: [sell, buy, address(11)][id],
            hub: id === 1 ? debtHub : collateralHub,
            assetId: id,
            decimals: 2,
            collateralRisk: 0,
            flags: 0,
            dynamicConfigKey: 7,
          },
        ];
      },
      getUserReserveStatus: ([id]) => [!id.eq(1), !id.isZero()],
      getUserSuppliedAssets: () => [101],
      getUserTotalDebt: () => [29],
      getDynamicReserveConfig: ([, configKey]) => {
        expect(configKey).toBe(7);
        return [
          { collateralFactor: 7500, maxLiquidationBonus: 0, liquidationFee: 0 },
        ];
      },
    });
    serve(oracle, AaveV4Oracle__factory.createInterface(), {
      getReservePrice: () => [300],
    });
    serve(collateralHub, hub, { getAssetLiquidity: () => [46] });
    serve(debtHub, hub, { previewRestoreByShares: () => [3] });
  }

  jest.spyOn(provider, "call").mockImplementation(async (tx, block) => {
    expect(block).toBe(BLOCK);
    const contract = contracts.get(String(tx.to));
    if (!contract) throw Error("Unknown contract " + tx.to);
    const { name, args } = contract.abi.parseTransaction({
      data: String(tx.data),
    });
    return contract.abi.encodeFunctionResult(
      name,
      contract.replies[name](args)
    );
  });
  return {
    load: () => readAaveQuoteInputs(protector, BLOCK, deployment),
    code,
    failReserveRead: () => {
      failV4 = true;
    },
  };
}

it("uses the lender's flash liquidity and the position Pool's withdrawal liquidity and debt index", async () => {
  const reader = marketReader(AaveVersion.V3);
  expect((await reader.load()).limits).toMatchObject({
    flashLiquidity: 63n,
    collateralLiquidity: 51n,
    debtRoundingBuffer: 2n,
  });
  expect(reader.code).toHaveBeenCalledWith(address(4), BLOCK);
});

it("values all V4 positions with refreshed collateral factors and reads each selected asset's Hub", async () => {
  const reader = marketReader(AaveVersion.V4);
  const inputs = await reader.load();
  expect(inputs.portfolio).toEqual({
    collateralReserveId: "0",
    debtReserveId: "1",
    otherAdjustedCollateral: 227n,
    otherDebt: 87n,
  });
  expect(inputs.limits).toMatchObject({
    version: AaveVersion.V4,
    flashLiquidity: 63n,
    collateralLiquidity: 46n,
    debtRoundingBuffer: 3n,
  });
});

it("rejects missing V4 reserve IDs and unverified Protector code", async () => {
  const reader = marketReader(AaveVersion.V4);
  reader.failReserveRead();
  await expect(reader.load()).rejects.toThrow("V4 RPC unavailable");

  reader.code.mockResolvedValue("0x6001");
  await expect(reader.load()).rejects.toMatchObject({
    name: "AaveInputError",
    issue: AaveInputIssue.CodeMismatch,
  });
});
