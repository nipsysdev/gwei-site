import { assertEquals } from "jsr:@std/assert@1";
import {
  IPFS_GATEWAY_FALLBACKS,
  SWR_NO_STALE_FACTOR,
  SWR_STALE_FACTOR,
  TIMEOUTS,
} from "../constants.ts";

// The failover chain is tried in order after the configured dedicated gateway
// (contentGateways() in proxy.ts). Order is load-bearing: own node first, then
// the dedicated gateway of the pinning operator. 4EVERLAND is
// deliberately absent — its gateway refuses HTML.
Deno.test("IPFS_GATEWAY_FALLBACKS: exact chain and order", () => {
  assertEquals(IPFS_GATEWAY_FALLBACKS, [
    "https://ipfs.xav.dev",
    "https://charming-brown-primate.myfilebase.com",
  ]);
});

Deno.test("Timeout pins for fresh name-served content", () => {
  assertEquals(TIMEOUTS.IPNS_OWN_NODE, 5_000); // own-node probe bound
  assertEquals(SWR_STALE_FACTOR, 2.0); // unchanged for contenthash + error caches
  assertEquals(SWR_NO_STALE_FACTOR, 0); // disables stale serving for the resolved IPNS→CID
});
