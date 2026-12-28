import { getConfig } from "./config.ts";
import {
  CACHE_KEYS,
  CONTENT_BROWSER_CACHE_CONTROL,
  CONTENT_EDGE_CACHE_CONTROL,
  IPFS_GATEWAY_FALLBACKS,
  OWN_NODE_GATEWAY,
  ROUTING_V1_ENDPOINT,
  SWARM_GATEWAYS,
  SWR_NO_STALE_FACTOR,
  TIMEOUTS,
  TTL,
} from "./constants.ts";
import { cacheGet, cacheSet, dedupe } from "./cache.ts";
import type { Protocol } from "./types.ts";

function contentGateways(): string[] {
  const dedicatedGateway = getConfig().dedicatedGateway;
  return dedicatedGateway
    ? [`https://${dedicatedGateway}`, ...IPFS_GATEWAY_FALLBACKS]
    : [...IPFS_GATEWAY_FALLBACKS];
}

export async function proxyContent(
  kind: Protocol,
  ref: string,
  name: string,
  pathname: string,
  search: string,
  accept: string,
): Promise<Response | null> {
  if (kind === "ipns") {
    const cid = await resolveIpnsToCid(ref);
    if (cid) {
      console.info(`[proxy] ${name}: IPNS ${ref} resolved to CID ${cid}`);
      const gateways = contentGateways();
      return fetchViaGateways(
        gateways,
        "/ipfs/",
        "x-ipfs-cid",
        cid,
        name,
        pathname,
        search,
        accept,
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
    );
  }

  return fetchViaGateways(
    SWARM_GATEWAYS,
    "/bzz/",
    "x-swarm-reference",
    ref,
    name,
    pathname,
    search,
    accept,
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
): Promise<Response | null> {
  for (const gateway of gateways) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`${gateway}: headers timeout`)),
      TIMEOUTS.GATEWAY,
    );
    try {
      const upstream = await fetch(`${gateway}${prefix}${ref}${pathname}${search}`, {
        headers: { accept },
        redirect: "follow",
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!upstream.ok && upstream.status !== 304) {
        console.warn(`[proxy] ${name}: ${new URL(gateway).hostname} → ${upstream.status}`);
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
      headers.set("cache-control", CONTENT_BROWSER_CACHE_CONTROL);
      headers.set("deno-cdn-cache-control", CONTENT_EDGE_CACHE_CONTROL);
      // Header values are ByteStrings. Percent-encoding preserves UTF-8 names while leaving
      // ordinary ASCII names unchanged.
      headers.set("x-gwei-name", encodeURIComponent(name));
      headers.set(header, ref);
      headers.set("x-gateway", new URL(gateway).hostname);

      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
      clearTimeout(timer);
      console.error(
        `[proxy] ${name}: gateway ${new URL(gateway).hostname} failed:`,
        error instanceof Error ? error.message : String(error),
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
    // A stale null is harmless: it keeps the /ipns/ fallback serving while a
    // refresh re-probes.
    if (cid) {
      cacheSet(key, cid, TTL.CID_RESOLUTION, SWR_NO_STALE_FACTOR);
    } else {
      cacheSet(key, cid, TTL.CID_RESOLUTION_ERROR);
    }
    return cid;
  });
}

async function resolveIpns(peerId: string, signal?: AbortSignal): Promise<string | null> {
  // The routing V1 endpoint's CDN serves records for days past freshness, while
  // the owner's node holds the new record first, so the node is asked first.
  const cid = await resolveViaGatewayHead(OWN_NODE_GATEWAY, peerId, TIMEOUTS.IPNS_OWN_NODE, signal);
  if (cid) return cid;
  const routed = await resolveViaRoutingV1(peerId);
  if (routed) return routed;
  return resolveViaGatewayRace(
    peerId,
    IPFS_GATEWAY_FALLBACKS.filter((gateway) => gateway !== OWN_NODE_GATEWAY),
    signal,
  );
}

async function resolveViaRoutingV1(peerId: string): Promise<string | null> {
  try {
    const response = await fetch(`${ROUTING_V1_ENDPOINT}/${peerId}`, {
      headers: { "Accept": "application/vnd.ipfs.ipns-record" },
      signal: AbortSignal.timeout(TIMEOUTS.IPNS_RESOLVE),
    });
    if (!response.ok) return null;
    return extractCidFromIpnsRecord(new Uint8Array(await response.arrayBuffer()));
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
  let index = offset;
  while (index < data.length) {
    const byte = data[index];
    result |= (byte & 0x7f) << shift;
    index++;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return [result, index];
}

// CIDv1 only, deliberately: a CIDv0 root is ignored and the IPNS path serves instead.
const CIDV1_RE = /^baf[a-z2-7]+$/i;

/** Extract a CIDv1 from a gateway response (x-ipfs-roots → etag → final URL). */
function extractCid(response: Response): string | null {
  const roots = response.headers.get("x-ipfs-roots");
  if (roots) {
    for (const part of roots.split(",")) {
      const cid = part.trim();
      if (CIDV1_RE.test(cid)) return cid;
    }
  }
  const etag = response.headers.get("etag");
  if (etag) {
    const match = etag.match(/"(baf[a-z2-7]+)"/i);
    if (match && CIDV1_RE.test(match[1])) return match[1];
  }
  try {
    const url = new URL(response.url);
    const subdomainMatch = url.hostname.match(/^(baf[a-z2-7]+)\.ipfs\./i);
    if (subdomainMatch && CIDV1_RE.test(subdomainMatch[1])) return subdomainMatch[1];
    const pathnameMatch = url.pathname.match(/\/ipfs\/(baf[a-z2-7]+)/i);
    if (pathnameMatch && CIDV1_RE.test(pathnameMatch[1])) return pathnameMatch[1];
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
    const response = await fetch(`${gateway}/ipns/${peerId}/`, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.any(signals),
    });
    if (response.ok) {
      const cid = extractCid(response);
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
      for (const controller of controllers) controller.abort();
      resolve(cid);
    };

    gateways.forEach(async (gateway, index) => {
      const signals: AbortSignal[] = [controllers[index].signal];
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
