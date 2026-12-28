import { getConfig } from "./config.ts";
import {
  CACHE_KEYS,
  IMMUTABLE_CONTENT_BROWSER_CACHE_CONTROL,
  IMMUTABLE_CONTENT_EDGE_CACHE_CONTROL,
  IPFS_GATEWAY_FALLBACKS,
  MUTABLE_CONTENT_BROWSER_CACHE_CONTROL,
  MUTABLE_CONTENT_EDGE_CACHE_CONTROL,
  ROUTING_V1_ENDPOINT,
  SWARM_GATEWAYS,
  SWR_NO_STALE_FACTOR,
  TIMEOUTS,
  TTL,
} from "./constants.ts";
import { cacheGet, cacheSet, dedupe } from "./cache.ts";
import type { Protocol } from "./types.ts";

function contentGateways(): string[] {
  const gw = getConfig().dedicatedGateway;
  return gw ? [`https://${gw}`, ...IPFS_GATEWAY_FALLBACKS] : [...IPFS_GATEWAY_FALLBACKS];
}

export async function proxyContent(
  kind: Protocol,
  ref: string,
  name: string,
  pathname: string,
  search: string,
  accept: string,
): Promise<Response | null> {
  // Content addressed by a direct CID path is immutable; everything reached
  // through a name (an IPNS name or a Swarm manifest) can change on publish.
  const immutable = kind === "ipfs";
  const browserCacheControl = immutable
    ? IMMUTABLE_CONTENT_BROWSER_CACHE_CONTROL
    : MUTABLE_CONTENT_BROWSER_CACHE_CONTROL;
  const edgeCacheControl = immutable
    ? IMMUTABLE_CONTENT_EDGE_CACHE_CONTROL
    : MUTABLE_CONTENT_EDGE_CACHE_CONTROL;

  if (kind === "ipns") {
    const cid = await resolveIpnsToCid(ref);
    if (cid) {
      console.info(`[proxy] ${name}: IPNS ${ref} resolved to CID ${cid}`);
      const gws = contentGateways();
      return fetchViaGateways(
        gws,
        "/ipfs/",
        "x-ipfs-cid",
        cid,
        name,
        pathname,
        search,
        accept,
        browserCacheControl,
        edgeCacheControl,
      );
    }
    return fetchViaGateways(
      contentGateways(),
      "/ipns/",
      "x-ipns-name",
      ref,
      name,
      pathname,
      search,
      accept,
      browserCacheControl,
      edgeCacheControl,
    );
  }

  if (kind === "ipfs") {
    return fetchViaGateways(
      contentGateways(),
      "/ipfs/",
      "x-ipfs-cid",
      ref,
      name,
      pathname,
      search,
      accept,
      browserCacheControl,
      edgeCacheControl,
    );
  }

  // swarm
  return fetchViaGateways(
    SWARM_GATEWAYS,
    "/bzz/",
    "x-swarm-reference",
    ref,
    name,
    pathname,
    search,
    accept,
    browserCacheControl,
    edgeCacheControl,
  );
}

async function fetchViaGateways(
  gateways: readonly string[],
  prefix: string,
  header: string,
  ref: string,
  name: string,
  pathname: string,
  search: string,
  accept: string,
  browserCacheControl: string,
  edgeCacheControl: string,
): Promise<Response | null> {
  for (const gw of gateways) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`${gw}: headers timeout`)),
      TIMEOUTS.GATEWAY,
    );
    try {
      const upstream = await fetch(`${gw}${prefix}${ref}${pathname}${search}`, {
        headers: { accept },
        redirect: "follow",
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!upstream.ok && upstream.status !== 304) {
        console.warn(`[proxy] ${name}: ${new URL(gw).hostname} → ${upstream.status}`);
        await upstream.body?.cancel();
        continue;
      }

      const headers = new Headers(upstream.headers);
      // fetch has already decoded the body, so the upstream's content-encoding /
      // content-length describe the *compressed* transfer — forwarding them would
      // make the client double-decompress (corruption) or wait for wrong-length
      // bytes. Drop hop-by-hop headers: this proxy is a fresh hop.
      headers.delete("content-encoding");
      headers.delete("content-length");
      headers.delete("transfer-encoding");
      headers.delete("connection");
      headers.delete("content-disposition");
      headers.set("cache-control", browserCacheControl);
      headers.set("deno-cdn-cache-control", edgeCacheControl);
      // Header values are ByteStrings. Percent-encoding preserves UTF-8 names while leaving
      // ordinary ASCII names unchanged.
      headers.set("x-gwei-name", encodeURIComponent(name));
      headers.set(header, ref);
      headers.set("x-gateway", new URL(gw).hostname);

      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (e) {
      clearTimeout(timer);
      console.error(
        `[proxy] ${name}: gateway ${new URL(gw).hostname} failed:`,
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  console.error(`[proxy] ${name}: ${prefix}${ref}${pathname} all gateways failed`);
  return null;
}

export function resolveIpnsToCid(
  peerId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const key = CACHE_KEYS.IPNS_CID + peerId;
  const cached = cacheGet<string | null>(key);
  if (cached !== undefined) return Promise.resolve(cached);
  return dedupe(key, async () => {
    const cid = await resolveIpns(peerId, signal);
    if (signal?.aborted) return cid;
    // No stale serving: after the fresh TTL the next request resolves fresh
    // instead of receiving the previous mapping.
    cacheSet(
      key,
      cid,
      cid ? TTL.CID_RESOLUTION : TTL.CID_RESOLUTION_ERROR,
      SWR_NO_STALE_FACTOR,
    );
    return cid;
  });
}

async function resolveIpns(peerId: string, signal?: AbortSignal): Promise<string | null> {
  // The owner's node re-publishes immediately, while the routing V1 endpoint's
  // CDN serves records for up to two days past their freshness, so the node is
  // asked first; a hung node falls through within IPNS_OWN_NODE.
  const ownNode = IPFS_GATEWAY_FALLBACKS[0];
  if (ownNode) {
    const cid = await resolveViaGatewayHead(ownNode, peerId, TIMEOUTS.IPNS_OWN_NODE, signal);
    if (cid) return cid;
  }
  const routed = await resolveViaRoutingV1(peerId);
  if (routed) return routed;
  return resolveViaGatewayRace(peerId, IPFS_GATEWAY_FALLBACKS.slice(1), signal);
}

async function resolveViaRoutingV1(peerId: string): Promise<string | null> {
  try {
    const r = await fetch(`${ROUTING_V1_ENDPOINT}/${peerId}`, {
      headers: { "Accept": "application/vnd.ipfs.ipns-record" },
      signal: AbortSignal.timeout(TIMEOUTS.IPNS_RESOLVE),
    });
    if (!r.ok) return null;
    return extractCidFromIpnsRecord(new Uint8Array(await r.arrayBuffer()));
  } catch {
    return null;
  }
}

function extractCidFromIpnsRecord(record: Uint8Array): string | null {
  if (record.length < 2 || record[0] !== 0x0a) return null;
  const [len, start] = readVarint(record, 1);
  const value = new TextDecoder().decode(record.slice(start, start + len));
  if (value.startsWith("/ipfs/")) {
    const cid = value.slice(6);
    if (CIDV1_RE.test(cid)) return cid;
  }
  return null;
}

/** Read a protobuf varint at `offset`; returns [value, nextOffset]. */
function readVarint(data: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let i = offset;
  while (i < data.length) {
    const byte = data[i];
    result |= (byte & 0x7f) << shift;
    i++;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return [result, i];
}

const CIDV1_RE = /^baf[a-z2-7]+$/i;

/** Extract a CIDv1 from a gateway response (x-ipfs-roots → etag → final URL). */
function extractCid(r: Response): string | null {
  const roots = r.headers.get("x-ipfs-roots");
  if (roots) {
    for (const part of roots.split(",")) {
      const c = part.trim();
      if (CIDV1_RE.test(c)) return c;
    }
  }
  const etag = r.headers.get("etag");
  if (etag) {
    const m = etag.match(/"(baf[a-z2-7]+)"/i);
    if (m && CIDV1_RE.test(m[1])) return m[1];
  }
  try {
    const u = new URL(r.url);
    const sub = u.hostname.match(/^(baf[a-z2-7]+)\.ipfs\./i);
    if (sub && CIDV1_RE.test(sub[1])) return sub[1];
    const p = u.pathname.match(/\/ipfs\/(baf[a-z2-7]+)/i);
    if (p && CIDV1_RE.test(p[1])) return p[1];
  } catch {
    // r.url not parseable — ignore
  }
  return null;
}

/** HEAD probe for the CID behind an IPNS name; null on any failure. */
async function resolveViaGatewayHead(
  gateway: string,
  peerId: string,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<string | null> {
  try {
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (callerSignal) signals.push(callerSignal);
    const r = await fetch(`${gateway}/ipns/${peerId}/`, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.any(signals),
    });
    if (r.ok) {
      const cid = extractCid(r);
      if (cid) {
        console.info(`[ipns] ${peerId} resolved to ${cid} via ${new URL(gateway).hostname}`);
      }
      return cid;
    }
  } catch {
    // timeout, abort, or network error
  }
  return null;
}

/**
 * Fallback: race HEAD requests across the gateways; the first to expose a CID
 * wins and the rest are aborted.
 */
function resolveViaGatewayRace(
  peerId: string,
  gateways: readonly string[],
  callerSignal?: AbortSignal,
): Promise<string | null> {
  if (gateways.length === 0) return Promise.resolve(null);
  const controllers = gateways.map(() => new AbortController());

  return new Promise<string | null>((resolve) => {
    let settled = false;
    let pending = gateways.length;

    const finish = (cid: string | null) => {
      if (settled) return;
      settled = true;
      for (const c of controllers) c.abort();
      resolve(cid);
    };

    gateways.forEach(async (gateway, i) => {
      const signals: AbortSignal[] = [controllers[i].signal];
      if (callerSignal) signals.push(callerSignal);
      const cid = await resolveViaGatewayHead(
        gateway,
        peerId,
        TIMEOUTS.IPNS_RESOLVE,
        AbortSignal.any(signals),
      );
      if (cid) {
        finish(cid);
        return;
      }
      if (--pending === 0) finish(null);
    });
  });
}
