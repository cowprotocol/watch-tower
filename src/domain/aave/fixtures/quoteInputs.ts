import { ethers } from "ethers";
import { AavePositionProtector__factory } from "../../../types";
import type { IAavePositionProtector } from "../../../types/generated/AavePositionProtector";
import { configuredPairId } from "../market";

/** The Solidity struct the Protector returns from quoteInputs. */
type QuoteInputs = IAavePositionProtector.PositionQuoteDataStruct;
/** The sample reply fields a test can replace, including individual balances and health factor thresholds. */
type Overrides = Partial<Omit<QuoteInputs, "config" | "position">> & {
  config?: Partial<QuoteInputs["config"]>;
  position?: Partial<QuoteInputs["position"]>;
};

const { AddressZero } = ethers.constants;
const { parseEther, parseUnits } = ethers.utils;

const protector = AavePositionProtector__factory.createInterface();

/** Creates a Protector reply with the given overrides. By default the borrower owes 92 debt tokens and holds 0.12 collateral tokens. */
export function sampleQuoteInputs({
  config,
  position,
  ...overrides
}: Overrides = {}): QuoteInputs {
  return {
    needsProtection: true,
    collateralOraclePrice: parseUnits("1000", 8),
    collateralDecimals: 18,
    debtOraclePrice: parseUnits("1", 8),
    debtDecimals: 6,
    flashLender: AddressZero,
    flashLoanFeeBps: 0,
    ...overrides,
    config: {
      market: AddressZero,
      expiry: 0,
      collateralToken: AddressZero,
      triggerHF: parseEther("1.10"),
      debtToken: AddressZero,
      targetHF: parseEther("1.20"),
      maxOraclePriceDiscountBps: 300,
      collateralReserveId: 0,
      debtReserveId: 0,
      ...config,
    },
    position: {
      debt: parseUnits("92", 6),
      collateralFactorBps: 8400,
      allowance: parseEther("0.12"),
      healthFactor: parseEther("1"),
      collateralBalance: parseEther("0.12"),
      collateralDebitBuffer: 1,
      ...position,
    },
  };
}

/** Encodes the Protector's reply as the bytes an RPC call to `quoteInputs` would return. */
export function encodeQuoteInputs(inputs: QuoteInputs) {
  return protector.encodeFunctionResult("quoteInputs", [inputs]);
}

/** Returns the sample reply decoded with the Protector ABI so token amounts have the same types as in a real call. */
export function decodedQuoteInputs(overrides: Overrides) {
  const inputs: IAavePositionProtector.PositionQuoteDataStructOutput =
    protector.decodeFunctionResult(
      "quoteInputs",
      encodeQuoteInputs(sampleQuoteInputs(overrides))
    )[0];
  return { ...inputs, pairId: configuredPairId(inputs.config) };
}
