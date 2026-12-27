# TVmaze API 1:1 Proxy (Cloudflare Worker)

A lightweight Cloudflare Worker that proxies requests 1:1 to `https://api.tvmaze.com`.

## What It Does

- Forwards the exact path, query string, HTTP method, request body, and non-hop-by-hop headers to `https://api.tvmaze.com`.
- Strips Cloudflare internal headers (`cf-*`, `x-forwarded-*`, `x-real-ip`) and hop-by-hop headers before forwarding.
- Streams the upstream response body, status code, and headers back 1:1 (including `404`, `429`, `Cache-Control`, `Retry-After`, and `Authorization` for authenticated TVmaze endpoints).
- Uses `redirect: "manual"` and rewrites `Location` headers pointing to `https://api.tvmaze.com` (e.g. `/lookup/shows?imdb=...`) so clients stay on the proxy.

## Usage

```bash
npm install
npm run dev      # run locally with Wrangler
npm test         # run unit tests
npm run deploy   # deploy to Cloudflare Workers
```

### Example

```bash
curl "https://<your-worker>.workers.dev/search/shows?q=breaking+bad"
```
