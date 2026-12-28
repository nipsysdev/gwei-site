import { assert, assertEquals } from "jsr:@std/assert@1";
import { IPFS_GATEWAY_FALLBACKS, OWN_NODE_GATEWAY } from "../constants.ts";

Deno.test("IPFS_GATEWAY_FALLBACKS: the own node is the sole unique https gateway", () => {
  assertEquals(IPFS_GATEWAY_FALLBACKS, [OWN_NODE_GATEWAY]);
  assertEquals(new Set(IPFS_GATEWAY_FALLBACKS).size, IPFS_GATEWAY_FALLBACKS.length);
  for (const gateway of IPFS_GATEWAY_FALLBACKS) assert(gateway.startsWith("https://"));
});
