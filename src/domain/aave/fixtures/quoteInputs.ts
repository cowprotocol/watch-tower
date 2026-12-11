import { ethers } from "ethers";
import { AavePositionProtector__factory } from "../../../types";
import type { IAavePositionProtector } from "../../../types/generated/AavePositionProtector";

type QuoteInputs = IAavePositionProtector.PositionQuoteDataStruct;
type Overrides = Partial<Omit<QuoteInputs, "config" | "position">> & {
  config?: Partial<QuoteInputs["config"]>;
  position?: Partial<QuoteInputs["position"]>;
};

const { AddressZero } = ethers.constants;
const { parseEther, parseUnits } = ethers.utils;

const protector = AavePositionProtector__factory.createInterface();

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

export function encodeQuoteInputs(inputs: QuoteInputs) {
  return protector.encodeFunctionResult("quoteInputs", [inputs]);
}

export function decodedQuoteInputs(
  overrides: Overrides
): IAavePositionProtector.PositionQuoteDataStructOutput {
  return protector.decodeFunctionResult(
    "quoteInputs",
    encodeQuoteInputs(sampleQuoteInputs(overrides))
  )[0];
}
