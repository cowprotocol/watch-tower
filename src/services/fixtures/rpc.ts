import { utils } from "ethers";

/** Builds a successful JSON-RPC reply with the ID of the call it answers. */
export function reply(id: number, result: string) {
  return { jsonrpc: "2.0", id, result };
}

/** Wraps one reply or a batch of replies in an HTTP 200 response. */
export const response = (body: unknown) => new Response(JSON.stringify(body));

/** Mocks fetch and answers the first chain check. Tests supply the remaining replies. */
export function mockRpc(chainId = 1) {
  return jest
    .spyOn(global, "fetch")
    .mockRejectedValue(new Error("Unexpected RPC request"))
    .mockImplementationOnce(async (_, options) => {
      const { id, method } = JSON.parse(String(options?.body));
      expect(method).toBe("eth_chainId");
      return response(reply(id, utils.hexValue(chainId)));
    });
}
