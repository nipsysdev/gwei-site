import { assertEquals } from "jsr:@std/assert@1";
import { IPFS_GATEWAY_FALLBACKS, OWN_NODE_GATEWAY } from "../constants.ts";

Deno.test("IPFS_GATEWAY_FALLBACKS: the own node is the only fallback gateway", () => {
  assertEquals(IPFS_GATEWAY_FALLBACKS, [OWN_NODE_GATEWAY]);
});
