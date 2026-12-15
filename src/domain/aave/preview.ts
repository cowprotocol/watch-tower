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

type ProtectionQuoteInput = Pick<
  Order,
  "sellToken" | "buyToken" | "sellAmount" | "buyAmount" | "appData" | "validTo"
>;

// The handler takes bytes. The Quote ABI comes from the first argument of
// `AavePositionProtectionHandlerTest.testFuzz_buildsOrderFromQuote` in composable-cow at
// `ac2b7c7`.
const quoteType = ethers.utils.ParamType.from(quoteAbi);

/** Encode just the Quote tuple, as Solidity's `abi.encode` would. */
export function encodeProtectionQuote(quote: ProtectionQuoteInput): string {
  return ethers.utils.defaultAbiCoder.encode([quoteType], [quote]);
}

/** Use the position's block to check the signed order against the quote. */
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

  // Let the handler decide whether this order can fill in parts.
  const order = {
    ...quote.order,
    partiallyFillable: returnedOrder.partiallyFillable,
  };

  // The contract returns hashes for the order kind and both balance modes.
  const expected = {
    ...order,
    kind: ethers.utils.id(order.kind),
    sellTokenBalance: ethers.utils.id(order.sellTokenBalance),
    buyTokenBalance: ethers.utils.id(order.buyTokenBalance),
  };
  // Encode both orders with the same signature so only differences in order fields count.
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

  // The signature covers the `appData` hash. The Orderbook needs the full document for the flash
  // loan instructions.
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
