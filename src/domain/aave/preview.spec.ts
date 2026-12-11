import { OrderBalance, OrderKind } from "@cowprotocol/contracts";
import { ethers } from "ethers";

import { ComposableCoW__factory } from "../../types";
import { prepareAaveOrder } from "./quote";

const { hexZeroPad, id } = ethers.utils;
const owner = hexZeroPad("0x01", 20);
const appData = "{}";
const order = {
  sellToken: hexZeroPad("0x02", 20),
  buyToken: hexZeroPad("0x03", 20),
  receiver: owner,
  sellAmount: "200",
  buyAmount: "100",
  feeAmount: "0",
  validTo: 150,
  appData: id(appData),
  kind: OrderKind.BUY,
  partiallyFillable: false,
  sellTokenBalance: OrderBalance.ERC20,
  buyTokenBalance: OrderBalance.ERC20,
} as const;
const quote = {
  ok: true as const,
  order,
  appData,
  quoteId: undefined,
  principal: 99n,
  projectedHealthFactor: 2n,
  estimatedCollateralDebit: 201n,
};
const params = {
  handler: owner,
  salt: ethers.constants.HashZero,
  staticInput: "0x",
};

it.each([OrderBalance.ERC20, OrderBalance.INTERNAL])(
  "verifies the signed preview at the snapshot block (buy balance %s)",
  async (buyBalance) => {
    const sign = jest.fn().mockResolvedValue({
      signature: "0x12",
      order: {
        ...order,
        kind: id(order.kind),
        sellTokenBalance: id(order.sellTokenBalance),
        buyTokenBalance: id(buyBalance),
      },
    });
    const context = {
      contract: {
        interface: ComposableCoW__factory.createInterface(),
        getTradeableOrderWithSignature: sign,
      },
    } as unknown as Parameters<typeof prepareAaveOrder>[0];

    const result = await prepareAaveOrder(
      context,
      owner,
      params,
      quote,
      20,
      Date.now() + 10_000
    );
    expect(sign).toHaveBeenCalledWith(owner, params, expect.any(String), [], {
      blockTag: 20,
    });

    if (buyBalance === OrderBalance.ERC20) {
      expect(result).toMatchObject({
        ok: true,
        payload: {
          from: owner,
          signature: "0x12",
          kind: OrderKind.BUY,
          partiallyFillable: false,
          appData,
          appDataHash: id(appData),
          quoteId: undefined,
        },
      });
    } else {
      expect(result).toMatchObject({
        ok: false,
        code: "INVALID_PREVIEW",
        retryable: false,
      });
    }
  }
);
