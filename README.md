# gwei.site gateway

An edge gateway that serves websites from on-chain contenthashes. Given `<name>.gwei.site`, it
resolves the name on Ethereum and proxies its IPFS, IPNS, or Swarm content from the dedicated
gateway and its fallback chain.

Built for [Deno Deploy](https://deno.com/deploy). Zero runtime dependencies. Strict TypeScript.

A Deno Deploy rewrite of the [gwei.domains](https://gwei.domains) gateway (originally a Cloudflare
Worker in the [gwei-names](https://github.com/lucadonnoh/gwei-names) monorepo).

## Infrastructure

The gateway is built on [4EVERLAND](https://4everland.org) for two services:

- **RPC** — Ethereum JSON-RPC for on-chain name resolution. A free key is primary; a paid key
  absorbs rate-limit overflow. Public RPCs are last-resort fallback.
- **Dedicated gateway** — an IPFS content gateway with no rate limits, used as the primary source
  for proxied content. The owner's node and a dedicated Filebase gateway serve as fallback.

Both are optional — without RPC keys, resolution falls back to public RPCs; without the dedicated
gateway, content is served from the owner's node and the Filebase fallback gateway.

The worker is **pin-free**: it serves content but never pins. Pinning of owned content happens at
deploy time in the site repo, not in the gateway.

## Quick start

```sh
deno task dev
deno test
```

```sh
curl -H "Host: xav.gwei.site" http://localhost:8000/
```

## How it works

```
xav.gwei.site/en/whoami
  │
  ├─ Resolve on-chain: eth_call → contenthash → IPFS / IPNS / Swarm ref
  ├─ For IPNS: resolve to current CID via own node → routing V1 → gateway race
  ├─ Proxy content: dedicated gateway → fallback gateways (first success wins)
  └─ Stream + security headers + revalidating browser/edge cache directives
```

Three storage backends are supported — IPFS (CIDv1), IPNS (libp2p-key), and Swarm (bzz).

## Configuration

Optional environment variables for 4EVERLAND infrastructure (plus `CUSTOM_DOMAINS`, documented
below). Without the RPC keys, resolution falls back to public RPCs; without the dedicated gateway,
content is served from the owner's node and the Filebase fallback gateway.

| Variable            | Purpose                                                          |
| ------------------- | ---------------------------------------------------------------- |
| `RPC_KEY`           | 4EVERLAND RPC key (free tier, primary)                           |
| `RPC_KEY_FALLBACK`  | Paid 4EVERLAND RPC key (used when the free tier is rate-limited) |
| `DEDICATED_GATEWAY` | 4EVERLAND dedicated gateway hostname (primary for content)       |

Set these in Deno Deploy → Settings → Environment Variables.

### Custom domains

A custom domain (e.g. `xav.dev`) can serve the same content as a `.gwei` name. Set `CUSTOM_DOMAINS`
to a comma-separated list of `host=name` pairs, where `name` is the full `.gwei` name to resolve
on-chain:

```sh
CUSTOM_DOMAINS=xav.dev=xav.gwei
CUSTOM_DOMAINS=xav.dev=xav.gwei,blog.example.com=blog.gwei
```

Point each domain at the gateway (DNS CNAME + a
[Deno Deploy custom domain](https://docs.deno.com/deploy/classic/custom-domains/) so TLS is
terminated). The gateway then resolves the mapped name exactly as it would for `xav.gwei.site` —
same resolution and caching — so both hosts share one on-chain lookup.

## Architecture

```
main.ts            Deno.serve entry point
src/
  config.ts        Environment-derived config
  constants.ts     Static data (addresses, timeouts, TTLs, gateways)
  handler.ts       Request routing, response hardening, error pages
  resolver.ts      On-chain resolution + contenthash decode
  proxy.ts         Content proxy + IPNS→CID resolution
  rpc.ts           eth_call client with sequential failover
  cache.ts         Two-tier cache (L1 Map + L2 KV) with SWR + single-flight
  encoding.ts      ABI / hex / base32 / base36 helpers
  types.ts         Shared types
```

## Caching

Three layers, each independently tunable in `src/constants.ts`:

- **Resolution** (name → contenthash) — 5 min positive / 1 min negative, with single-flight stampede
  protection and stale-while-revalidate. Cross-isolate persistence via Deno KV.
- **IPNS → CID** — 5 min positive / 1 min negative, with no stale window: after 5 minutes the next
  request resolves fresh instead of serving the previous mapping. Resolved via the owner's node
  first (bounded by a 5 s probe), then the IPFS Routing V1 API, with a HEAD-based gateway race over
  the remaining gateways as last fallback.
- **Content** (HTTP responses) — every proxied response is served under a name whose target can
  change (an on-chain update, an IPNS publish, or a Swarm publish), so browser and edge revalidate
  instead of serving stale: browser 60 s + must-revalidate, edge 60 s.

## Deployment

This project deploys to [Deno Deploy](https://deno.com/deploy). See their
[getting started guide](https://docs.deno.com/deploy/getting_started/) — the entry point and runtime
config are declared in [`deno.json`](./deno.json).

For a custom apex domain, update `APEX_DOMAIN` in [`src/constants.ts`](./src/constants.ts) and
configure wildcard DNS per the
[Deno Deploy custom domains docs](https://docs.deno.com/deploy/classic/custom-domains/).

## License

MIT — see [LICENSE](./LICENSE).
