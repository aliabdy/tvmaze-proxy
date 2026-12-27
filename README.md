# TVmaze API & Image Proxy (Cloudflare Worker)

A lightweight Cloudflare Worker that proxies API requests 1:1 to `https://api.tvmaze.com` and static image assets to `https://static.tvmaze.com`.

## What It Does

- Forwards API paths, query strings, HTTP methods, request bodies, and non-hop-by-hop headers 1:1 to `https://api.tvmaze.com`.
- Proxies image and static asset requests to `https://static.tvmaze.com` via:
  - `/static/*` -> `https://static.tvmaze.com/*` (e.g. `/static/uploads/images/medium_portrait/81/202627.jpg`)
  - `/uploads/*` -> `https://static.tvmaze.com/uploads/*` (direct drop-in host swap for TVmaze upload URLs)
- Automatically rewrites `https://static.tvmaze.com/...` (and `http://static.tvmaze.com/...`) image URLs inside JSON API responses to `https://<your-worker>/static/...` so clients load images through the proxy. Set `REWRITE_IMAGE_URLS="false"` to disable URL rewriting.
- Caches public `GET` responses (`200`, `301`, `308`) using Cloudflare's Edge Cache API (`caches.default`) and an optional Cloudflare KV namespace (`CACHE_KV`) to reduce upstream TVmaze API calls and avoid shared-IP rate limits. Authenticated requests (`Authorization`/`Cookie`), non-`GET` methods, `429`/`5xx`, and `private`/`no-store` responses are never cached.
- Exposes `X-Proxy-Cache` (`HIT`, `HIT-KV`, `MISS`, or `BYPASS`) on every response.
- Strips Cloudflare internal headers (`cf-*`, `x-forwarded-*`, `x-real-ip`) and hop-by-hop headers before forwarding.
- Streams upstream response bodies, status codes, and headers back 1:1 (including `404`, `429`, `Cache-Control`, `Retry-After`, and `Authorization` for authenticated TVmaze endpoints).
- Uses `redirect: "manual"` and rewrites `Location` headers pointing to `https://api.tvmaze.com` or `https://static.tvmaze.com` so clients stay on the proxy.

## Configuration

Configured in `wrangler.jsonc`:

- `UPSTREAM_ORIGIN` (default: `https://api.tvmaze.com`)
- `STATIC_UPSTREAM_ORIGIN` (default: `https://static.tvmaze.com`)
- `REWRITE_IMAGE_URLS` (default: enabled; set to `"false"` or `"0"` to disable rewriting image URLs in JSON responses)
- `CACHE_ENABLED` (default: enabled; set to `"false"` or `"0"` to disable caching)
- `API_CACHE_TTL` (default: `"3600"` seconds / 1 hour; set to `"0"` to disable API caching)
- `STATIC_CACHE_TTL` (default: `"604800"` seconds / 7 days; set to `"0"` to disable static/image caching)
- `CACHE_KV` (optional KV namespace binding): enables global cross-PoP caching for API responses and enables caching on `*.workers.dev` subdomains (where Cloudflare's `caches.default` is a no-op; `caches.default` works automatically on custom domains).

## Usage

```bash
npm install
npm run dev      # run locally with Wrangler
npm test         # run unit tests
npm run deploy   # deploy to Cloudflare Workers
```

### Examples

```bash
# API request (image URLs in JSON are rewritten to /static/...)
curl "https://<your-worker>.workers.dev/search/shows?q=breaking+bad"

# Image request via /static prefix
curl -I "https://<your-worker>.workers.dev/static/uploads/images/medium_portrait/81/202627.jpg"

# Image request via direct /uploads path
curl -I "https://<your-worker>.workers.dev/uploads/images/medium_portrait/81/202627.jpg"
```
