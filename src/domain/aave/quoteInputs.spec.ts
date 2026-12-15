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
import { aavePairId, readAavePairs } from "./market";
import { AaveInputIssue } from "./outcome";
import { AaveVersion } from "./types";

// Literal Solidity words catch changes in the quote layout that our own encoder would hide.
const words =
  "0 1 713fb300 2 e92596fd6290000 3 10a741a462780000 c8 0 0 8f0d180 20d0 75bcd15 eb5e06245ea0000 0 2 174876e800 12 5f5e100 6 1 5".split(
    " "
  );
it("decodes a healthy V3 position from the Solidity bytes without reading market limits", async () => {
  const provider = new ethers.providers.StaticJsonRpcProvider(undefined, 1);
  const owner = ethers.utils.hexZeroPad("0x04", 20);
  const protector = AavePositionProtector__factory.connect(owner, provider);
  const read = jest
    .spyOn(provider, "call")
    .mockResolvedValueOnce(
      protector.interface.encodeFunctionResult("pairIds", [
        [aavePairId(address(1), address(2), address(3))],
      ])
    )
    .mockResolvedValue(
      "0x" + words.map((word) => word.padStart(64, "0")).join("")
    );
  const pairs = await readAavePairs(protector, 123);
  const inputs = await pairs.read(pairs.pairIds[0]);
  expect(read.mock.calls.map(([, block]) => block)).toEqual([123, 123]);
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

/** Pads a test number with leading zeros to make a 20-byte address. */
const address = (value: number) =>
  ethers.utils.getAddress(
    ethers.utils.hexZeroPad(ethers.utils.hexlify(value), 20)
  );
const signedCode = "0x6000";
const BLOCK = 123;

/** Creates a test reader for V3 or V4 with a mock provider that checks the block on every contract call. */
function marketReader(
  version: AaveVersion,
  {
    reserveCount = 3,
    collateralSupply = 63,
    flashLoans = true,
    zeroLtv = false,
    mismatchedPair = false,
  } = {}
) {
  const statuses = jest.fn((id: ethers.BigNumber) => [!id.eq(1), !id.isZero()]);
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
  const assets = [sell, buy, address(11)];
  const v4 = version === AaveVersion.V4;
  const pairs = [
    [0, 1],
    [2, 1],
    [0, 2],
  ];
  const ids = pairs.map(([c, d]) =>
    aavePairId(market, v4 ? c : assets[c], v4 ? d : assets[d])
  );
  const pool = AaveV3Pool__factory.createInterface();
  const spoke = AaveV4Spoke__factory.createInterface();
  const hub = AaveV4Hub__factory.createInterface();
  const token = new ethers.utils.Interface(erc20Abi);
  let failV4 = false;

  /** A mock contract method that takes decoded arguments and returns the values to encode. */
  type Reply = (args: ethers.utils.Result) => unknown[];
  const contracts = new Map<
    string,
    { abi: ethers.utils.Interface; replies: Record<string, Reply> }
  >();
  /** Registers the ABI and mock methods for one contract address. */
  function serve(
    at: string,
    abi: ethers.utils.Interface,
    replies: Record<string, Reply>
  ) {
    contracts.set(at, { abi, replies });
  }

  serve(protector.address, protector.interface, {
    pairIds: () => [ids],
    quoteInputs: ([id]) => {
      const [c, d] = pairs[mismatchedPair ? 1 : ids.indexOf(id)];
      return [
        sampleQuoteInputs({
          config: {
            market,
            collateralToken: assets[c],
            debtToken: assets[d],
            collateralReserveId: v4 ? c : 0,
            debtReserveId: v4 ? d : 0,
          },
          position:
            !v4 && c === 2
              ? {
                  collateralBalance: ethers.utils.parseEther("0.0256"),
                  collateralFactorBps: 7500,
                }
              : {},
          flashLender: lender,
        }),
      ];
    },
    borrower: () => [borrower],
  });

  // A freeze alone does not disable flash loans.
  const reserve = {
    active: 1n << 56n,
    frozen: 1n << 57n,
    flashEnabled: flashLoans ? 1n << 63n : 0n,
  };
  serve(lender, pool, {
    getConfiguration: () => [
      { data: reserve.active | reserve.frozen | reserve.flashEnabled },
    ],
    getReserveAToken: () => [vault],
    getVirtualUnderlyingBalance: () => [65],
  });
  serve(vault, token, { totalSupply: () => [63] });
  for (const asset of assets) serve(asset, token, { balanceOf: () => [70] });

  if (version === AaveVersion.V3) {
    const collateralAToken = address(12);
    serve(collateralAToken, token, { totalSupply: () => [collateralSupply] });
    serve(market, pool, {
      getUserAccountData: () => [
        14_560_000_000,
        12_000_000_000,
        0,
        8241,
        0,
        ethers.constants.WeiPerEther,
      ],
      getUserConfiguration: () => [{ data: 0b100110 }],
      getReserveAddressById: ([id]) => [assets[id]],
      getConfiguration: ([token]) => [
        { data: zeroLtv && token !== sell ? 0 : 8000 },
      ],
      getReserveAToken: () => [collateralAToken],
      getVirtualUnderlyingBalance: () => [51],
      getReserveNormalizedVariableDebt: () => [12n * 10n ** 26n],
    });
  } else {
    serve(market, spoke, {
      getReserveCount: () => {
        if (failV4) throw Error("V4 RPC unavailable");
        return [reserveCount];
      },
      ORACLE: () => [oracle],
      getReserve: ([reserveId]) => {
        const id = reserveId.toNumber();
        return [
          {
            underlying: [sell, buy][id] ?? address(9 + id),
            hub: id === 1 ? debtHub : collateralHub,
            assetId: id,
            decimals: 2,
            collateralRisk: 0,
            flags: 0,
            dynamicConfigKey: 7,
          },
        ];
      },
      getUserReserveStatus: ([id]) => statuses(id),
      getUserSuppliedAssets: ([id]) => [id.isZero() ? 120 : 101],
      getUserTotalDebt: ([id]) => [id.eq(1) ? 40 : 29],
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
    serve(collateralHub, hub, {
      getAssetLiquidity: () => [46],
      previewRestoreByShares: () => [4],
    });
    serve(debtHub, hub, { previewRestoreByShares: () => [3] });
  }

  const calls: string[] = [];
  jest.spyOn(provider, "call").mockImplementation(async (tx, block) => {
    expect(block).toBe(BLOCK);
    const contract = contracts.get(String(tx.to));
    if (!contract) throw Error("Unknown contract " + tx.to);
    const { name, args } = contract.abi.parseTransaction({
      data: String(tx.data),
    });
    calls.push(name);
    return contract.abi.encodeFunctionResult(
      name,
      contract.replies[name](args)
    );
  });
  const read = (deadline?: number) =>
    readAavePairs(protector, BLOCK, deployment, deadline);
  return {
    statuses,
    calls,
    read,
    load: async (deadline?: number) => (await read(deadline)).read(ids[0]),
    code,
    failReserveRead: () => {
      failV4 = true;
    },
  };
}

it("reads the loan limit from the lender and the withdrawal limit and debt index from the borrower's V3 Pool", async () => {
  const reader = marketReader(AaveVersion.V3);
  expect((await reader.load()).limits).toMatchObject({
    flashLiquidity: 63n,
    collateralLiquidity: 51n,
    debtRoundingBuffer: 2n,
  });
  expect(reader.code).toHaveBeenCalledWith(address(4), BLOCK);
});

it("keeps V3 withdrawals available when the lender disables flash loans", async () => {
  const reader = marketReader(AaveVersion.V3, { flashLoans: false });
  expect((await reader.load()).limits).toMatchObject({
    flashLiquidity: 0n,
    collateralLiquidity: 51n,
  });
});

it("caps each V3 withdrawal and flash loan at its own aToken supply", async () => {
  const reader = marketReader(AaveVersion.V3, { collateralSupply: 40 });
  expect((await reader.load()).limits).toMatchObject({
    flashLiquidity: 63n,
    collateralLiquidity: 40n,
  });
});

it("values all V4 positions with refreshed collateral factors and reads each selected asset's Hub", async () => {
  const reader = marketReader(AaveVersion.V4);
  const inputs = await reader.load();
  // Each base unit is worth 300 / 100 = 3. Collateral rounds down from 101 × 3 × 75% to 227. Debt is 29 × 3 = 87.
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

it("counts other V3 assets and limits withdrawals to zero-LTV collateral when present", async () => {
  const reader = marketReader(AaveVersion.V3, { zeroLtv: true });
  const { read, pairIds } = await reader.read();
  // The account has 120 adjusted collateral and 120 debt. This pair changes 120 × 84% of collateral and 92 of debt.
  expect(await read(pairIds[0])).toMatchObject({
    v3Totals: {
      otherAdjustedCollateral: 1_920_000_000n,
      otherDebt: 2_800_000_000n,
    },
    limits: { collateralLiquidity: 0n },
  });
  expect(await read(pairIds[1])).toMatchObject({
    v3Totals: { otherAdjustedCollateral: 10_080_000_000n },
    limits: { collateralLiquidity: 51n },
  });
  for (const method of [
    "getUserAccountData",
    "getUserConfiguration",
    "getReserveNormalizedVariableDebt",
  ])
    expect(reader.calls.filter((name) => name === method)).toHaveLength(1);
});

it("shares V4 reads and keeps opposite-side balances when the pair changes", async () => {
  const reader = marketReader(AaveVersion.V4);
  const { read, pairIds } = await reader.read();
  const balances = [];
  for (const id of pairIds) balances.push((await read(id)).portfolio);
  expect(balances).toMatchObject([
    { otherAdjustedCollateral: 227n, otherDebt: 87n },
    { otherAdjustedCollateral: 270n, otherDebt: 87n },
    { otherAdjustedCollateral: 227n, otherDebt: 120n },
  ]);
  for (const method of [
    "getReserve",
    "getReservePrice",
    "getUserReserveStatus",
  ])
    expect(reader.calls.filter((name) => name === method)).toHaveLength(3);
  for (const method of [
    "getConfiguration",
    "getAssetLiquidity",
    "previewRestoreByShares",
  ])
    expect(reader.calls.filter((name) => name === method)).toHaveLength(2);
  expect(reader.code).toHaveBeenCalledTimes(1);
});

it.each([AaveVersion.V3, AaveVersion.V4])(
  "stops when V%s inputs describe a different pair",
  async (version) => {
    const reader = marketReader(version, { mismatchedPair: true });
    await expect(reader.load()).rejects.toMatchObject({
      issue: AaveInputIssue.ReservePairChanged,
    });
  }
);

it("rejects failed V4 reserve reads and unverified Protector code", async () => {
  const reader = marketReader(AaveVersion.V4);
  reader.failReserveRead();
  await expect(reader.load()).rejects.toThrow("V4 RPC unavailable");

  reader.code.mockResolvedValue("0x6001");
  await expect(reader.load()).rejects.toMatchObject({
    name: "AaveInputError",
    issue: AaveInputIssue.CodeMismatch,
  });
});

it("stops before the ninth V4 reserve when the first batch uses up the deadline", async () => {
  const reader = marketReader(AaveVersion.V4, { reserveCount: 9 });
  const clock = jest
    .spyOn(Date, "now")
    .mockImplementation(() =>
      reader.statuses.mock.calls.length >= 8 ? 100 : 99
    );
  try {
    await expect(reader.load(100)).rejects.toMatchObject({
      issue: AaveInputIssue.PortfolioTimeout,
    });
    expect(reader.statuses).toHaveBeenCalledTimes(8);
    expect(reader.calls).not.toContain("getReserve");
  } finally {
    clock.mockRestore();
  }
});
