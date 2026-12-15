import type {
  OrderBookApi,
  OrderQuoteRequest,
} from "@cowprotocol/sdk-order-book";
type BookResponse = Awaited<ReturnType<OrderBookApi["getQuote"]>>;
type QuoteAmounts = Pick<
  BookResponse["quote"],
  "buyAmount" | "sellAmount" | "feeAmount"
>;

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
      const sellAmount = (gross - BigInt(feeAmount)).toString();
      return response(request, { buyAmount, sellAmount, feeAmount }, overrides);
    }),
  };
}
