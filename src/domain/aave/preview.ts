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

/** The token addresses, amounts, appData hash and expiry the handler needs to build the order. */
type ProtectionQuoteInput = Pick<
  Order,
  "sellToken" | "buyToken" | "sellAmount" | "buyAmount" | "appData" | "validTo"
>;

// The Quote ABI comes from the first argument of AavePositionProtectionHandlerTest.testFuzz_buildsOrderFromQuote in composable-cow at ac2b7c7.
const quoteType = ethers.utils.ParamType.from(quoteAbi);

/** Encodes the six quote fields as one Solidity struct, matching abi.encode(quote). */
export function encodeProtectionQuote(quote: ProtectionQuoteInput): string {
  return ethers.utils.defaultAbiCoder.encode([quoteType], [quote]);
}

/** Checks the signed order from ComposableCoW against the quote. Returns the order and its Orderbook request on success. */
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
        // The handler must see the same balances we used to price the order.
        { blockTag: blockNumber }
      )
  );

  // The handler can allow partial fills or require a full fill. All other order fields must match.
  const order = {
    ...quote.order,
    partiallyFillable: returnedOrder.partiallyFillable,
  };

  // The SDK uses strings for the order kind and balance modes. The contract returns their hashes.
  const expected = {
    ...order,
    kind: ethers.utils.id(order.kind),
    sellTokenBalance: ethers.utils.id(order.sellTokenBalance),
    buyTokenBalance: ethers.utils.id(order.buyTokenBalance),
  };
  // Both encodings use the same signature so only the order fields can differ. The Protector checks the signature separately.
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

  // The signature covers the appData hash. The Orderbook needs the full document to read the flash loan instructions.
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
  if (order.partiallyFillable) {
    // The Protector gets the sell tokens during settlement. Ask the Orderbook
    // to simulate the full order even when the Protector's balance is zero.
    payload.fullBalanceCheck = true;
  }
  return { ok: true as const, payload, order };
}
