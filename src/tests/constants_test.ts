import { assertEquals } from "jsr:@std/assert@1";
import {
  IMMUTABLE_CONTENT_BROWSER_CACHE_CONTROL,
  IMMUTABLE_CONTENT_EDGE_CACHE_CONTROL,
  IPFS_GATEWAY_FALLBACKS,
  MUTABLE_CONTENT_BROWSER_CACHE_CONTROL,
  MUTABLE_CONTENT_EDGE_CACHE_CONTROL,
  SWR_NO_STALE_FACTOR,
  SWR_STALE_FACTOR,
  TIMEOUTS,
  TTL,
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

Deno.test("TTL + timeout pins for fresh name-served content", () => {
  assertEquals(TTL.CID_RESOLUTION, 5 * 60_000); // 5 min fresh IPNS→CID window
  assertEquals(TIMEOUTS.IPNS_OWN_NODE, 5_000); // own-node probe bound
  assertEquals(SWR_STALE_FACTOR, 2.0); // unchanged for contenthash + error caches
  assertEquals(SWR_NO_STALE_FACTOR, 0); // disables stale serving for the IPNS→CID key
});

Deno.test("Cache-control policies: mutable names revalidate, direct CIDs keep the long policy", () => {
  assertEquals(MUTABLE_CONTENT_BROWSER_CACHE_CONTROL, "public, max-age=60, must-revalidate");
  assertEquals(MUTABLE_CONTENT_EDGE_CACHE_CONTROL, "public, s-maxage=60");
  assertEquals(
    IMMUTABLE_CONTENT_BROWSER_CACHE_CONTROL,
    "public, max-age=60, stale-while-revalidate=86400",
  );
  assertEquals(
    IMMUTABLE_CONTENT_EDGE_CACHE_CONTROL,
    "public, s-maxage=300, stale-while-revalidate=86400",
  );
});
