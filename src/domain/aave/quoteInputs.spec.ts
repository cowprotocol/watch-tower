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

// This reply from IAavePositionProtector at composable-cow 3150e2e catches field order changes that our own encoder would hide.
const words =
  "0 1 713fb300 2 e92596fd6290000 3 10a741a462780000 c8 8f0d180 20d0 75bcd15 eb5e06245ea0000 0 2 174876e800 12 5f5e100 6 1 5".split(
    " "
  );
it("decodes a healthy V3 position from the Solidity bytes with just one RPC call", async () => {
  const provider = new ethers.providers.StaticJsonRpcProvider(undefined, 1);
  const read = jest
    .spyOn(provider, "call")
    .mockResolvedValue(
      "0x" + words.map((word) => word.padStart(64, "0")).join("")
    );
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

/** Pads a test number with leading zeros to make a 20-byte address. */
const address = (value: number) =>
  ethers.utils.hexZeroPad(ethers.utils.hexlify(value), 20);
const signedCode = "0x6000";
const BLOCK = 123;
const { parseEther } = ethers.utils;

/** Creates a test reader for V3 or V4 with a mock provider that checks the block on every contract call. */
function marketReader(
  version: AaveVersion,
  {
    reserveCount = 3,
    collateralSupply = 63,
    flashLoans = true,
    userConfiguration = 2,
    secondaryActive = true,
    premium = 0,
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
  const inputs = sampleQuoteInputs({
    config: { market, collateralToken: sell, debtToken: buy },
    flashLender: lender,
  });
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
    quoteInputs: () => [inputs],
    borrower: () => [borrower],
    collateralReserveId: () => {
      if (failV4) throw Error("V4 RPC unavailable");
      return [0];
    },
    debtReserveId: () => [1],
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
  for (const asset of [sell, buy])
    serve(asset, token, { balanceOf: () => [70] });

  if (version === AaveVersion.V3) {
    const collateralAToken = address(11);
    serve(collateralAToken, token, { totalSupply: () => [collateralSupply] });
    serve(market, pool, {
      getUserAccountData: () => [
        0,
        userConfiguration === 2 ? 12_000_000_000 : 9_200_000_000,
        0,
        0,
        0,
        parseEther("1"),
      ],
      getUserConfiguration: () => [{ data: userConfiguration }],
      getReserveAddressById: ([id]) => [id === 0 ? sell : address(12)],
      getConfiguration: ([asset]) => [{ data: asset === sell ? 8000 : 0 }],
      getReserveAToken: () => [collateralAToken],
      getVirtualUnderlyingBalance: () => [51],
      getReserveNormalizedVariableDebt: () => [12n * 10n ** 26n],
    });
  } else {
    serve(market, spoke, {
      getUserLastRiskPremium: () => [premium],
      getReserveCount: () => [reserveCount],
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
    serve(collateralHub, hub, {
      getAssetLiquidity: () => [46],
      getSpokeConfig: () => [[0, 0, 0, secondaryActive, false]],
    });
    serve(debtHub, hub, {
      previewRestoreByShares: () => [3],
      getSpokeConfig: () => [[0, 0, 0, true, false]],
    });
  }

  // This market call should start alongside the lender's getConfiguration call.
  const marketCheck =
    version === AaveVersion.V3
      ? "getReserveNormalizedVariableDebt"
      : "getReserveCount";
  /** The lender and market methods that started before either one returned. */
  const checksBeforeFirstReply = new Set<string>();
  let replied = false;
  jest.spyOn(provider, "call").mockImplementation(async (tx, block) => {
    expect(block).toBe(BLOCK);
    const contract = contracts.get(String(tx.to));
    if (!contract) throw Error("Unknown contract " + tx.to);
    const { name, args } = contract.abi.parseTransaction({
      data: String(tx.data),
    });
    if (
      !replied &&
      (name === "collateralReserveId" || name === "debtReserveId")
    )
      checksBeforeFirstReply.add(name);
    if (!replied && (name === "getConfiguration" || name === marketCheck)) {
      checksBeforeFirstReply.add(name);
      // Give the other call a chance to start without relying on how fast the test machine is.
      await new Promise((resolve) => setImmediate(resolve));
      replied = true;
    }
    return contract.abi.encodeFunctionResult(
      name,
      contract.replies[name](args)
    );
  });
  return {
    checksBeforeFirstReply,
    statuses,
    load: (deadline?: number) =>
      readAaveQuoteInputs(protector, BLOCK, deployment, deadline),
    code,
    failReserveRead: () => {
      failV4 = true;
    },
  };
}

it("reads the loan limit from the lender and the withdrawal limit and debt index from the borrower's V3 Pool", async () => {
  const reader = marketReader(AaveVersion.V3);
  const inputs = await reader.load();
  expect(inputs.v3Totals).toEqual({
    otherAdjustedCollateral: 1_920_000_000n,
    otherDebt: 2_800_000_000n,
  });
  expect(inputs.limits).toMatchObject({
    flashLiquidity: 63n,
    collateralLiquidity: 51n,
    debtRoundingBuffer: 2n,
  });
  expect(reader.checksBeforeFirstReply.size).toBe(2);
  expect(reader.code).toHaveBeenCalledWith(address(4), BLOCK);
});

it.each([
  [0b1110, true],
  [0b1111, false],
] as const)(
  "checks whether repaying the selected debt clears the borrowing flags for bitmap %i",
  async (userConfiguration, clearsDebt) => {
    const reader = marketReader(AaveVersion.V3, { userConfiguration });
    const inputs = await reader.load();
    expect(inputs.limits?.collateralLiquidity).toBe(clearsDebt ? 51n : 0n);
    expect(Boolean(inputs.v3Totals?.fullRepaymentOnly)).toBe(clearsDebt);
  }
);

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
  expect(reader.checksBeforeFirstReply).toEqual(
    new Set([
      "collateralReserveId",
      "debtReserveId",
      "getReserveCount",
      "getConfiguration",
    ])
  );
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

it.each([0, 1])(
  "checks inactive secondary debt with stored premium %i",
  async (premium) => {
    const reader = marketReader(AaveVersion.V4, {
      secondaryActive: false,
      premium,
    });
    if (premium)
      await expect(reader.load()).rejects.toThrow(
        AaveInputIssue.InactiveDebtSpoke
      );
    else
      await expect(reader.load()).resolves.toMatchObject({
        portfolio: { zeroRiskCover: { other: 303n, selected: true } },
      });
  }
);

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
  } finally {
    clock.mockRestore();
  }
});
