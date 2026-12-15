import { ethers } from "ethers";
import type {
  OrderBookApi,
  OrderQuoteRequest,
} from "@cowprotocol/sdk-order-book";
/** The SDK's full response to an Orderbook quote request, including the quote and its ID. */
type BookResponse = Awaited<ReturnType<OrderBookApi["getQuote"]>>;
/** The buy amount, sell amount and trading fee that a test supplies for a mock quote. */
type QuoteAmounts = Pick<
  BookResponse["quote"],
  "buyAmount" | "sellAmount" | "feeAmount"
>;

/** Builds an Orderbook reply from the request and quoted amounts. Tests can override fields to simulate an inconsistent reply. */
export function response(
  request: OrderQuoteRequest,
  amounts: QuoteAmounts,
  overrides: Partial<BookResponse["quote"]> = {}
) {
  return {
    id: 42,
    expiration: "2026-11-23T10:00:00Z",
    verified: true,
    quote: { ...request, ...amounts, ...overrides },
  } as BookResponse;
}

/** Creates a mock Orderbook that quotes BUY orders using the supplied cost function. */
export function buyBook(
  cost: (amount: bigint) => bigint = () => 29_000_000_000_000_000n,
  overrides: Partial<BookResponse["quote"]> = {}
) {
  return {
    getQuote: jest.fn(async (request: OrderQuoteRequest) => {
      if (!("buyAmountAfterFee" in request)) throw new Error("Expected a BUY");
      const feeAmount = overrides.feeAmount ?? "1";
      const gross = cost(BigInt(request.buyAmountAfterFee));
      const buyAmount = request.buyAmountAfterFee;
      // The mock cost includes the fee. The Orderbook reports it separately from sellAmount.
      const sellAmount = (gross - BigInt(feeAmount)).toString();
      return response(request, { buyAmount, sellAmount, feeAmount }, overrides);
    }),
  };
}

/** Rebuilds the signed fields from the handler's ABI, independently of the Watchtower encoder. */
export function decodeProtectionQuote(data: string) {
  const [fields, suffix] = ethers.utils.defaultAbiCoder.decode(
    ["(address,address,uint256,uint256,bytes32,uint32)", "string"],
    data
  );
  const [sellToken, buyToken, sellAmount, buyAmount, pairId, validTo] = fields;
  const appData = ethers.utils.id(`{"appCode":"aave-${pairId}",${suffix}`);
  return {
    sellToken,
    buyToken,
    sellAmount,
    buyAmount,
    pairId,
    validTo,
    appData,
  };
}
