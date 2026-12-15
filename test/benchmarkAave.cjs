// Run yarn build in each checkout. From each root run node /path/to/test/benchmarkAave.cjs.
// The #245 comparison runs one dry poll per pair. V3 previously rejected portfolios
// with several collaterals on chain, so #245 estimates the off-chain cost only.
// This measures Watchtower with local RPC replies, including ABI encoding and decoding.
const assert = require("node:assert/strict");
const load = require("node:module").createRequire(process.cwd() + "/package.json");
const { ethers, utils, constants } = load("ethers");
const { id, keccak256, defaultAbiCoder } = utils;
const { setGlobalAdapter } = load("@cowprotocol/cow-sdk");
const { EthersV5Adapter } = load("@cowprotocol/sdk-ethers-v5-adapter");
const { computeOrderUid } = load("@cowprotocol/contracts");
const { ComposableCoW__factory } = load("./dist/src/types");
const { initLogging, GPV2SETTLEMENT } = load("./dist/src/utils");
const { sampleQuoteInputs } = load("./dist/src/domain/aave/fixtures/quoteInputs");
const { response } = load("./dist/src/domain/aave/fixtures/orderbook");
const { pollAaveProtection } = load("./dist/src/domain/aave/poller");
const abi = new utils.Interface([
  ...["AavePositionProtector", "AaveV3Pool", "AaveV4Spoke", "AaveV4Hub", "AaveV4Oracle"].flatMap((name) =>
    load("./abi/" + name + ".json")
  ),
  ComposableCoW__factory.createInterface().getFunction("getTradeableOrderWithSignature"),
  "function balanceOf(address) view returns(uint256)",
  "function totalSupply() view returns(uint256)",
]);
const multi = !!abi.functions["pairIds()"];
const addr = (i) => utils.getAddress(utils.hexZeroPad(utils.hexlify(i), 20));
const [owner, market, lender, registry, hub] = [41, 42, 43, 44, 45].map(addr);
const domain = { name: "Gnosis Protocol", version: "v2", chainId: 1, verifyingContract: GPV2SETTLEMENT };
const provider = new ethers.providers.StaticJsonRpcProvider(undefined, 1);
setGlobalAdapter(new EthersV5Adapter({ provider }));
initLogging({ logLevel: "ERROR" });

async function measure(version, size, winner) {
  const v4 = version === 4;
  const healthFactor = 999_999_999_992_000_000n;
  const token = (i) => addr(100 + i);
  // Reserve 0 holds all debt. One collateral can fund repayment. The rest hold one wei each.
  const supplied = (i) => (i === winner ? 178_571_428_571_428_572n : 1n);
  const ids = Array.from({ length: size }, (_, i) => {
    const pair = v4 ? [i + 1, 0] : [token(i + 1), token(0)];
    return keccak256(defaultAbiCoder.encode(["address", "uint256", "uint256"], [market, ...pair]));
  });
  let current, quote, calls, peak, active, attempted;
  const replies = {
    pairIds: () => [ids],
    quoteInputs: (key) => {
      const i = multi ? ids.indexOf(key) + 1 : current;
      attempted.push(i);
      return [
        sampleQuoteInputs({
          config: {
            market,
            collateralToken: token(i),
            debtToken: token(0),
            collateralReserveId: v4 ? i : 0,
            debtReserveId: 0,
          },
          position: { healthFactor, debt: 150_000_000, collateralBalance: supplied(i) },
          flashLender: lender,
          flashLoanFeeBps: 5,
        }),
      ];
    },
    getTradeableOrderWithSignature: () => [
      {
        ...quote,
        appData: quote.appDataHash,
        kind: id("buy"),
        partiallyFillable: true,
        sellTokenBalance: id("erc20"),
        buyTokenBalance: id("erc20"),
      },
      "0x1234",
    ],
    borrower: () => [addr(46)],
    isValidSignature: () => ["0x1626ba7e"],
    getConfiguration: () => [[(1n << 56n) | (1n << 63n) | 8000n]],
    getReserveAToken: () => [addr(47)],
    getReserveNormalizedVariableDebt: () => [10n ** 27n],
    getVirtualUnderlyingBalance: () => [10n ** 21n],
    totalSupply: () => [10n ** 21n],
    balanceOf: () => [10n ** 21n],
    // V3 values in 8 decimals. One wei of collateral contributes zero after rounding.
    getUserAccountData: () => [17_857_142_857, 15_000_000_000, 0, 8400, 8000, healthFactor],
    getUserConfiguration: () => [[1n + ids.reduce((bits, _, i) => bits | (2n << BigInt(2 * (i + 1))), 0n)]],
    getReserveAddressById: (i) => [token(i)],
    collateralReserveId: () => [current],
    debtReserveId: () => [0],
    getReserveCount: () => [size + 1],
    ORACLE: () => [addr(48)],
    getReserve: (i) => [[token(+i), hub, i, +i ? 18 : 6, 0, 0, 0]],
    getUserReserveStatus: (i) => [+i !== 0, +i === 0],
    getReservePrice: (i) => [+i ? 100_000_000_000 : 100_000_000],
    getUserSuppliedAssets: (i) => [supplied(+i)],
    getUserTotalDebt: () => [150_000_000],
    getDynamicReserveConfig: () => [[8400, 0, 0]],
    getAssetLiquidity: () => [10n ** 21n],
    previewRestoreByShares: () => [1],
  };
  async function rpc(value, block) {
    assert.equal(block, 123);
    calls++;
    peak = Math.max(peak, ++active);
    // Yield once so concurrent reads overlap without network latency.
    await new Promise(setImmediate);
    active--;
    return value;
  }
  provider.getCode = (_, block) => rpc("0x6000", block);
  provider.call = (tx, block) => {
    const { name, args } = abi.parseTransaction(tx);
    return rpc(abi.encodeFunctionResult(name, replies[name](...args)), block);
  };
  const context = {
    addresses: [owner],
    provider,
    chainId: 1,
    dryRun: true,
    watchdogTimeout: 60,
    aaveDeployments: { [owner.toLowerCase()]: { version, codeHash: keccak256("0x6000") } },
    orderBookApi: {
      async getQuote(req) {
        const buyAmount = req.buyAmountAfterFee;
        const sellAmount = String(BigInt(buyAmount) * 1_000_000_000n);
        const result = response(req, { buyAmount, sellAmount, feeAmount: "0" });
        quote = result.quote;
        return result;
      },
    },
    contract: ComposableCoW__factory.connect(registry, provider),
  };
  const rule = {
    composableCow: registry,
    proof: null,
    params: { handler: addr(49), salt: constants.HashZero, staticInput: "0x" },
  };
  // Drop one warm-up run. Timed runs stop after the signature check.
  const expected = Array.from({ length: winner }, (_, i) => i + 1);
  const times = [];
  for (let run = 0; run < 6; run++) {
    calls = peak = active = 0;
    attempted = [];
    quote = undefined;
    const start = performance.now();
    for (current = 1; current <= (multi ? 1 : winner); current++) {
      const result = await pollAaveProtection({
        context,
        owner,
        rule,
        blockNumber: 123,
        blockTimestamp: 1800000000,
        computeUid: (order) => computeOrderUid(domain, order, owner),
      });
      if (multi || current === winner) assert.match(result.reason, /dry run prepared/, result.reason);
      else assert.match(result.reason, /unreachable|approval or supply/i, result.reason);
    }
    if (run) times.push(performance.now() - start);
    assert.deepEqual(attempted, expected);
    assert.equal(quote.sellToken, token(winner));
  }
  const medianMs = times.sort((a, b) => a - b)[2].toFixed(2);
  console.log(JSON.stringify({ version, size, winner, calls, peak, medianMs }));
}

(async () => {
  console.log(multi ? "Approved pairs" : "Consecutive single-pair polls");
  for (const version of [3, 4]) {
    await measure(version, 1, 1);
    await measure(version, 32, 1);
    await measure(version, 32, 32);
  }
})();
