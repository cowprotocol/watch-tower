import { validSignature } from "./savedOrder";
import {
  EIP1271_MAGICVALUE,
  OrderBalance,
  OrderKind,
} from "@cowprotocol/contracts";
import { ethers } from "ethers";

import { ComposableCoW__factory } from "../../types";
import { prepareAaveOrder } from "./preview";
import { QuoteError } from "./outcome";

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
  partiallyFillable: true,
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

it.each([
  [OrderBalance.ERC20, true, true],
  [OrderBalance.ERC20, true, false],
  [OrderBalance.ERC20, false, false],
  [OrderBalance.ERC20, false, true],
  [OrderBalance.INTERNAL, true, true],
] as const)(
  "checks %s balance with split fills requested %s and returned %s",
  async (buyBalance, requested, partiallyFillable) => {
    const sign = jest.fn().mockResolvedValue({
      signature: "0x12",
      order: {
        ...order,
        partiallyFillable,
        kind: id(order.kind),
        sellTokenBalance: id(order.sellTokenBalance),
        buyTokenBalance: id(buyBalance),
      },
    });
    const contract = {
      interface: ComposableCoW__factory.createInterface(),
      getTradeableOrderWithSignature: sign,
    };

    const result = await prepareAaveOrder(
      contract,
      owner,
      params,
      { ...quote, order: { ...order, partiallyFillable: requested } },
      20,
      Date.now() + 10_000
    );
    expect(sign).toHaveBeenCalledWith(owner, params, expect.any(String), [], {
      blockTag: 20,
    });

    if (buyBalance !== OrderBalance.ERC20 || partiallyFillable !== requested) {
      expect(result).toMatchObject({
        ok: false,
        code: QuoteError.INVALID_PREVIEW,
      });
      return;
    }
    if (!result.ok) throw Error(result.reason);
    expect(result.order.partiallyFillable).toBe(partiallyFillable);
    if (partiallyFillable) expect(result.payload.fullBalanceCheck).toBe(true);
    else expect(result.payload).not.toHaveProperty("fullBalanceCheck");
    expect(result.payload).toMatchObject({
      from: owner,
      signature: "0x12",
      kind: OrderKind.BUY,
      partiallyFillable,
      appData,
      appDataHash: id(appData),
      quoteId: undefined,
    });
  }
);

it("accepts only the ERC-1271 magic value for the order digest at the selected block", async () => {
  const digest = id("repayment");
  const uid = ethers.utils.hexConcat([digest, owner, "0x00000096"]);
  const isValidSignature = jest
    .fn()
    .mockResolvedValueOnce(EIP1271_MAGICVALUE)
    .mockResolvedValue("0xffffffff");
  /** Checks the same order and signature at block 20 each time so only the Protector's reply changes. */
  const check = () =>
    validSignature({ isValidSignature } as never, uid, "0x12", 20, Infinity);
  expect(await check()).toBe(true);
  expect(isValidSignature).toHaveBeenCalledWith(digest, "0x12", {
    blockTag: 20,
  });
  expect(await check()).toBe(false);
});
