import { OrderKind } from "@cowprotocol/contracts";
import {
  BuyTokenDestination,
  OrderCreation,
  SellTokenSource,
  SigningScheme,
} from "@cowprotocol/sdk-order-book";
import { BigNumberish, ethers } from "ethers";
import type { ChainContext } from "../../services";
import type { ConditionalOrder } from "../../types";
import {
  remainingRequestTime,
  TimeoutError,
  withTimeout,
} from "../../utils/timeout";
import { AAVE_REQUEST_TIMEOUT_MS } from "./market";
import { quoteFailure } from "./outcome";
import type { quoteAaveProtection } from "./quote";

type ProtectionQuoteInput = {
  sellToken: string;
  buyToken: string;
  sellAmount: BigNumberish;
  buyAmount: BigNumberish;
  appData: string;
  validTo: number;
};

/** Encodes AavePositionProtection.Quote as the handler's selector-free offchain input. */
export function encodeProtectionQuote(
  quote: ProtectionQuoteInput,
  partial?: { generation: string; document: string }
): string {
  const compact = ethers.utils.defaultAbiCoder.encode(
    [
      "tuple(address sellToken,address buyToken,uint256 sellAmount,uint256 buyAmount,bytes32 appData,uint32 validTo)",
    ],
    [quote]
  );
  if (!partial) return compact;

  return ethers.utils.hexConcat([
    compact,
    ethers.utils.defaultAbiCoder.encode(["uint256"], [partial.generation]),
    ethers.utils.toUtf8Bytes(partial.document),
  ]);
}

/**
 * Limits one RPC or Orderbook request to the time remaining in the polling budget.
 * @param deadline Absolute deadline in milliseconds since the Unix epoch.
 */
export function aaveRequestTimeout(deadline: number) {
  const timeLeft = remainingRequestTime(deadline, AAVE_REQUEST_TIMEOUT_MS);
  if (timeLeft <= 0) throw new TimeoutError("Aave polling budget", 0);
  return timeLeft;
}

/**
 * Previews the quoted BUY onchain at the position snapshot's block and checks every order field.
 * @returns The signed Orderbook payload and quote, or a rejection with its retry policy.
 */
export async function prepareAaveOrder(
  { contract }: Pick<ChainContext, "contract">,
  owner: string,
  params: ConditionalOrder["params"],
  quote: Extract<Awaited<ReturnType<typeof quoteAaveProtection>>, { ok: true }>,
  blockNumber: number,
  deadline: number
) {
  const { order } = quote;

  const offchainInput = encodeProtectionQuote(
    order,
    quote.partialGeneration === undefined
      ? undefined
      : { generation: quote.partialGeneration, document: quote.appData }
  );
  const previewTimeout = aaveRequestTimeout(deadline);

  // Use the same block for the position read and the order preview.
  const { order: returnedOrder, signature } = await withTimeout(
    contract.getTradeableOrderWithSignature(owner, params, offchainInput, [], {
      blockTag: blockNumber,
    }),
    previewTimeout,
    "Aave signature preview"
  );

  // Compare all fields in the on-chain tuple. Its three flags are hashed strings.
  const expected = {
    ...order,
    kind: ethers.utils.id(order.kind),
    sellTokenBalance: ethers.utils.id(order.sellTokenBalance),
    buyTokenBalance: ethers.utils.id(order.buyTokenBalance),
  };
  const method = "getTradeableOrderWithSignature";
  if (
    contract.interface.encodeFunctionResult(method, [
      returnedOrder,
      signature,
    ]) !==
    contract.interface.encodeFunctionResult(method, [expected, signature])
  ) {
    return {
      ...quoteFailure("INVALID_PREVIEW"),
      retryable: false,
    };
  }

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
  return { ok: true as const, payload, quote };
}
