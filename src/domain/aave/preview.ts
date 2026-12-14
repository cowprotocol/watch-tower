import { type Order, OrderKind } from "@cowprotocol/contracts";
import {
  BuyTokenDestination,
  OrderCreation,
  SellTokenSource,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";
import { ethers } from "ethers";
import quoteAbi from "../../../abi/structs/AavePositionProtectionHandler.Quote.json";
import type { ComposableCoW, ConditionalOrder } from "../../types";
import { aaveRpc } from "./request";
import { QuoteError, quoteFailure } from "./outcome";
import type { quoteAaveProtection } from "./quote";

/** Fields of the quoted GPv2 order consumed by AavePositionProtectionHandler.Quote. */
type ProtectionQuoteInput = Pick<
  Order,
  "sellToken" | "buyToken" | "sellAmount" | "buyAmount" | "appData" | "validTo"
>;

// The handler accepts opaque bytes. Solidity exposes the Quote tuple as the
// first input of AavePositionProtectionHandlerTest.testFuzz_buildsOrderFromQuote
// in composable-cow at ac2b7c7. The JSON is that compiled ABI input.
const quoteType = ethers.utils.ParamType.from(quoteAbi);

/** Match abi.encode(Quote) without a function selector or the rest of the GPv2 order. */
export function encodeProtectionQuote(quote: ProtectionQuoteInput): string {
  return ethers.utils.defaultAbiCoder.encode([quoteType], [quote]);
}

/** Check the signed BUY against the quote at the same block. The poller schedules retries. */
export async function prepareAaveOrder(
  contract: Pick<ComposableCoW, "interface" | "getTradeableOrderWithSignature">,
  owner: string,
  params: ConditionalOrder["params"],
  quote: Extract<Awaited<ReturnType<typeof quoteAaveProtection>>, { ok: true }>,
  blockNumber: number,
  deadline: number
) {
  const offchainInput = encodeProtectionQuote(quote.order);
  const { order: returnedOrder, signature } = await aaveRpc(
    deadline,
    "Aave signature preview",
    () =>
      contract.getTradeableOrderWithSignature(
        owner,
        params,
        offchainInput,
        [],
        { blockTag: blockNumber }
      )
  );

  // Older handlers can still require a full fill.
  const order = {
    ...quote.order,
    partiallyFillable: returnedOrder.partiallyFillable,
  };

  // The contract encodes kind and both balance modes as hashes.
  const expected = {
    ...order,
    kind: ethers.utils.id(order.kind),
    sellTokenBalance: ethers.utils.id(order.sellTokenBalance),
    buyTokenBalance: ethers.utils.id(order.buyTokenBalance),
  };
  // Encode both results with the same ABI and signature. A difference now
  // means an order field changed. Equivalent JS values encode to the same bytes.
  const method = "getTradeableOrderWithSignature";
  if (
    contract.interface.encodeFunctionResult(method, [
      returnedOrder,
      signature,
    ]) !==
    contract.interface.encodeFunctionResult(method, [expected, signature])
  ) {
    return quoteFailure(QuoteError.INVALID_PREVIEW);
  }

  // The contract signs the document hash. The Orderbook also needs the full
  // document so it can read the flash loan instructions during settlement.
  const payload: OrderCreation = {
    ...order,
    from: owner,
    appData: quote.appData,
    appDataHash: order.appData,
    quoteId: quote.quoteId,
    kind: OrderKind.BUY,
    sellTokenBalance: SellTokenSource.ERC20,
    buyTokenBalance: BuyTokenDestination.ERC20,
    signingScheme: SigningScheme.EIP1271,
    signature,
  };
  return { ok: true as const, payload, order };
}
