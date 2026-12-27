export interface Env {
  UPSTREAM_ORIGIN?: string;
  STATIC_UPSTREAM_ORIGIN?: string;
  REWRITE_IMAGE_URLS?: string;
  CACHE_ENABLED?: string;
  API_CACHE_TTL?: string;
  STATIC_CACHE_TTL?: string;
  CACHE_KV?: KVNamespace;
}

const DEFAULT_UPSTREAM_ORIGIN = "https://api.tvmaze.com";
const DEFAULT_STATIC_UPSTREAM_ORIGIN = "https://static.tvmaze.com";
const STATIC_ROUTE_PREFIX = "/static";
const UPLOADS_ROUTE_PREFIX = "/uploads";
const DEFAULT_API_CACHE_TTL = 3600; // 1 hour
const DEFAULT_STATIC_CACHE_TTL = 604800; // 7 days
const MIN_KV_CACHE_TTL = 60;
const MAX_KV_CACHE_BYTES = 1_048_576; // 1 MiB
const CACHEABLE_STATUS_CODES = new Set([200, 301, 308]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

interface UpstreamTarget {
  isStatic: boolean;
  preserveUploadsPrefix: boolean;
  upstreamOrigin: string;
  upstreamUrl: string;
}

interface CachedKvEntry {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
}

function normalizeOrigin(origin: string | undefined, fallback: string): string {
  return (origin || fallback).replace(/\/+$/, "");
}

function stripHopByHopHeaders(headers: Headers): Headers {
  const cleaned = new Headers(headers);

  // Remove any headers listed in the Connection header as well.
  const connectionHeader = cleaned.get("connection");
  if (connectionHeader) {
    for (const token of connectionHeader.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) {
        cleaned.delete(name);
      }
    }
  }

  for (const header of HOP_BY_HOP_HEADERS) {
    cleaned.delete(header);
  }

  return cleaned;
}

function buildUpstreamHeaders(incoming: Headers): Headers {
  const headers = stripHopByHopHeaders(incoming);
  headers.delete("host");

  for (const key of [...headers.keys()]) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("cf-") ||
      lower.startsWith("x-forwarded-") ||
      lower === "x-real-ip"
    ) {
      headers.delete(key);
    }
  }

  return headers;
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function resolveUpstreamTarget(
  incomingUrl: URL,
  apiUpstreamOrigin: string,
  staticUpstreamOrigin: string,
): UpstreamTarget {
  const { pathname, search } = incomingUrl;

  if (matchesPrefix(pathname, STATIC_ROUTE_PREFIX)) {
    const upstreamPath = pathname.slice(STATIC_ROUTE_PREFIX.length) || "/";
    return {
      isStatic: true,
      preserveUploadsPrefix: false,
      upstreamOrigin: staticUpstreamOrigin,
      upstreamUrl: `${staticUpstreamOrigin}${upstreamPath}${search}`,
    };
  }

  if (matchesPrefix(pathname, UPLOADS_ROUTE_PREFIX)) {
    return {
      isStatic: true,
      preserveUploadsPrefix: true,
      upstreamOrigin: staticUpstreamOrigin,
      upstreamUrl: `${staticUpstreamOrigin}${pathname}${search}`,
    };
  }

  return {
    isStatic: false,
    preserveUploadsPrefix: false,
    upstreamOrigin: apiUpstreamOrigin,
    upstreamUrl: `${apiUpstreamOrigin}${pathname}${search}`,
  };
}

function rewriteLocationHeader(
  location: string,
  target: UpstreamTarget,
  apiUpstreamOrigin: string,
  staticUpstreamOrigin: string,
  proxyOrigin: string,
): string {
  try {
    const resolved = new URL(location, target.upstreamOrigin);
    const rewriteStatic = () => {
      const keepUploadsPath =
        target.preserveUploadsPrefix && matchesPrefix(resolved.pathname, UPLOADS_ROUTE_PREFIX);
      const prefix = keepUploadsPath ? "" : STATIC_ROUTE_PREFIX;
      return `${proxyOrigin}${prefix}${resolved.pathname}${resolved.search}${resolved.hash}`;
    };
    const rewriteApi = () =>
      `${proxyOrigin}${resolved.pathname}${resolved.search}${resolved.hash}`;

    if (target.isStatic) {
      if (resolved.origin === staticUpstreamOrigin) {
        return rewriteStatic();
      }
      if (resolved.origin === apiUpstreamOrigin) {
        return rewriteApi();
      }
    } else {
      if (resolved.origin === apiUpstreamOrigin) {
        return rewriteApi();
      }
      if (resolved.origin === staticUpstreamOrigin) {
        return rewriteStatic();
      }
    }
  } catch {
    // Leave malformed Location headers untouched.
  }
  return location;
}

function shouldRewriteImageUrls(env: Env): boolean {
  const value = env.REWRITE_IMAGE_URLS?.trim().toLowerCase();
  return value !== "false" && value !== "0";
}

function isCacheEnabled(env: Env): boolean {
  const value = env.CACHE_ENABLED?.trim().toLowerCase();
  return value !== "false" && value !== "0";
}

function parseCacheTtl(value: string | undefined, fallback: number): {
  ttl: number;
  isExplicit: boolean;
} {
  if (value === undefined || value.trim() === "") {
    return { ttl: fallback, isExplicit: false };
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ttl: fallback, isExplicit: false };
  }
  return { ttl: parsed, isExplicit: true };
}

function isRequestCacheable(request: Request, env: Env, ttl: number): boolean {
  if (!isCacheEnabled(env) || ttl <= 0) {
    return false;
  }
  if (request.method.toUpperCase() !== "GET") {
    return false;
  }
  if (request.headers.has("authorization") || request.headers.has("cookie")) {
    return false;
  }
  return true;
}

function isResponseCacheable(status: number, headers: Headers): boolean {
  if (!CACHEABLE_STATUS_CODES.has(status)) {
    return false;
  }
  if (headers.has("set-cookie")) {
    return false;
  }
  const cacheControl = headers.get("cache-control")?.toLowerCase() ?? "";
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) {
    return false;
  }
  return true;
}

function getDefaultEdgeCache(): Cache | undefined {
  const cacheStorage = (globalThis as { caches?: CacheStorage }).caches;
  return cacheStorage?.default;
}

function buildEdgeCacheHeaders(headers: Headers, ttl: number, isExplicitTtl: boolean): Headers {
  const result = new Headers(headers);
  result.delete("x-proxy-cache");

  const existing = result.get("cache-control");
  if (!existing) {
    result.set("cache-control", `public, max-age=${ttl}`);
    return result;
  }

  const lower = existing.toLowerCase();
  const hasMaxAge = /\b(s-)?max-age\s*=/.test(lower);
  if (!hasMaxAge) {
    result.set("cache-control", `${existing}, max-age=${ttl}`);
  } else if (isExplicitTtl) {
    const withoutSMaxAge = existing
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part && !/^s-maxage\s*=/i.test(part));
    withoutSMaxAge.push(`s-maxage=${ttl}`);
    result.set("cache-control", withoutSMaxAge.join(", "));
  }

  return result;
}

function buildKvCacheKey(incomingUrl: URL, rewriteImageUrls: boolean): string {
  return `v1:${rewriteImageUrls ? "rw" : "raw"}:${incomingUrl.toString()}`;
}

function withCacheStatusHeader(response: Response, status: string): Response {
  const headers = new Headers(response.headers);
  headers.set("x-proxy-cache", status);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function runBackground(ctx: ExecutionContext | undefined, promise: Promise<unknown>): Promise<void> {
  const safePromise = promise.then(
    () => undefined,
    () => undefined,
  );
  if (ctx) {
    ctx.waitUntil(safePromise);
    return Promise.resolve();
  }
  return safePromise;
}

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  const mimeType = contentType.split(";", 1)[0].trim().toLowerCase();
  return mimeType === "application/json" || mimeType.endsWith("+json");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rewriteStaticUrlsInJson(
  body: string,
  staticUpstreamOrigin: string,
  proxyOrigin: string,
): string {
  let host: string;
  try {
    host = new URL(staticUpstreamOrigin).host;
  } catch {
    return body;
  }

  const escapedHost = escapeRegExp(host);
  const proxyStaticBase = `${proxyOrigin}${STATIC_ROUTE_PREFIX}`;
  const escapedProxyStaticBase = proxyStaticBase.replaceAll("/", "\\/");

  const unescapedPattern = new RegExp(
    `https?:\\/\\/${escapedHost}(?=[/?#"'\\s]|\\\\"|$)`,
    "gi",
  );
  const escapedSlashPattern = new RegExp(
    `https?:\\\\\\/\\\\\\/${escapedHost}(?=\\\\\\/|[?#"'\\s]|\\\\"|$)`,
    "gi",
  );

  return body
    .replace(unescapedPattern, () => proxyStaticBase)
    .replace(escapedSlashPattern, () => escapedProxyStaticBase);
}

export default {
  async fetch(
    request: Request,
    env: Env = {},
    ctx?: ExecutionContext,
  ): Promise<Response> {
    const incomingUrl = new URL(request.url);
    const apiUpstreamOrigin = normalizeOrigin(env.UPSTREAM_ORIGIN, DEFAULT_UPSTREAM_ORIGIN);
    const staticUpstreamOrigin = normalizeOrigin(
      env.STATIC_UPSTREAM_ORIGIN,
      DEFAULT_STATIC_UPSTREAM_ORIGIN,
    );
    const target = resolveUpstreamTarget(
      incomingUrl,
      apiUpstreamOrigin,
      staticUpstreamOrigin,
    );

    const { ttl, isExplicit: isExplicitTtl } = target.isStatic
      ? parseCacheTtl(env.STATIC_CACHE_TTL, DEFAULT_STATIC_CACHE_TTL)
      : parseCacheTtl(env.API_CACHE_TTL, DEFAULT_API_CACHE_TTL);
    const rewriteUrls = shouldRewriteImageUrls(env);
    const canCacheRequest = isRequestCacheable(request, env, ttl);
    const edgeCache = canCacheRequest ? getDefaultEdgeCache() : undefined;
    const edgeCacheKey = canCacheRequest
      ? new Request(incomingUrl.toString(), { method: "GET" })
      : undefined;
    const kvCacheKey =
      canCacheRequest && !target.isStatic && env.CACHE_KV
        ? buildKvCacheKey(incomingUrl, rewriteUrls)
        : undefined;

    if (edgeCache && edgeCacheKey) {
      try {
        const cached = await edgeCache.match(edgeCacheKey);
        if (cached) {
          return withCacheStatusHeader(cached, "HIT");
        }
      } catch {
        // Ignore edge cache read failures and fall through to KV/upstream.
      }
    }

    if (kvCacheKey && env.CACHE_KV) {
      try {
        const kvEntry = await env.CACHE_KV.get<CachedKvEntry>(kvCacheKey, "json");
        if (kvEntry) {
          const kvHeaders = new Headers(kvEntry.headers);
          const body = kvEntry.status === 204 || kvEntry.status === 205 || kvEntry.status === 304
            ? null
            : kvEntry.body;
          const kvResponse = new Response(body, {
            status: kvEntry.status,
            statusText: kvEntry.statusText,
            headers: kvHeaders,
          });

          if (edgeCache && edgeCacheKey) {
            const edgeHeaders = buildEdgeCacheHeaders(kvHeaders, ttl, isExplicitTtl);
            const edgeCopy = new Response(body, {
              status: kvEntry.status,
              statusText: kvEntry.statusText,
              headers: edgeHeaders,
            });
            await runBackground(ctx, edgeCache.put(edgeCacheKey, edgeCopy));
          }

          return withCacheStatusHeader(kvResponse, "HIT-KV");
        }
      } catch {
        // Ignore KV read failures and fall through to upstream.
      }
    }

    const method = request.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;

    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers: buildUpstreamHeaders(request.headers),
      redirect: "manual",
    };

    if (hasBody) {
      init.body = request.body;
      init.duplex = "half";
    }

    const upstreamRequest = new Request(target.upstreamUrl, init);

    const upstreamResponse = await fetch(upstreamRequest);
    const responseHeaders = stripHopByHopHeaders(upstreamResponse.headers);

    const location = responseHeaders.get("location");
    if (location) {
      responseHeaders.set(
        "location",
        rewriteLocationHeader(
          location,
          target,
          apiUpstreamOrigin,
          staticUpstreamOrigin,
          incomingUrl.origin,
        ),
      );
    }

    const canHaveBody =
      method !== "HEAD" &&
      upstreamResponse.body !== null &&
      upstreamResponse.status !== 204 &&
      upstreamResponse.status !== 205 &&
      upstreamResponse.status !== 304;

    let responseBody: BodyInit | null = upstreamResponse.body;
    let bufferedTextBody: string | undefined;

    if (
      !target.isStatic &&
      canHaveBody &&
      rewriteUrls &&
      isJsonContentType(responseHeaders.get("content-type"))
    ) {
      const text = await upstreamResponse.text();
      const rewritten = rewriteStaticUrlsInJson(
        text,
        staticUpstreamOrigin,
        incomingUrl.origin,
      );

      responseHeaders.delete("content-length");
      responseHeaders.delete("content-encoding");
      if (rewritten !== text) {
        responseHeaders.delete("etag");
      }

      responseBody = rewritten;
      bufferedTextBody = rewritten;
    }

    const shouldCacheResponse =
      canCacheRequest && isResponseCacheable(upstreamResponse.status, responseHeaders);

    const finalResponse = new Response(responseBody, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });

    if (shouldCacheResponse) {
      const cacheWrites: Promise<unknown>[] = [];

      if (edgeCache && edgeCacheKey) {
        const edgeHeaders = buildEdgeCacheHeaders(responseHeaders, ttl, isExplicitTtl);
        const edgeCopy = new Response(
          bufferedTextBody !== undefined ? bufferedTextBody : finalResponse.clone().body,
          {
            status: finalResponse.status,
            statusText: finalResponse.statusText,
            headers: edgeHeaders,
          },
        );
        cacheWrites.push(edgeCache.put(edgeCacheKey, edgeCopy));
      }

      if (kvCacheKey && env.CACHE_KV && ttl >= MIN_KV_CACHE_TTL) {
        const kvBodyPromise =
          bufferedTextBody !== undefined
            ? Promise.resolve(bufferedTextBody)
            : canHaveBody
              ? finalResponse.clone().text()
              : Promise.resolve("");

        const kvHeaders = buildEdgeCacheHeaders(responseHeaders, ttl, isExplicitTtl);
        cacheWrites.push(
          kvBodyPromise.then((bodyText) => {
            if (bodyText.length > MAX_KV_CACHE_BYTES) {
              return;
            }
            const entry: CachedKvEntry = {
              status: finalResponse.status,
              statusText: finalResponse.statusText,
              headers: [...kvHeaders.entries()],
              body: bodyText,
            };
            return env.CACHE_KV!.put(kvCacheKey, JSON.stringify(entry), {
              expirationTtl: ttl,
            });
          }),
        );
      }

      if (cacheWrites.length > 0) {
        await runBackground(ctx, Promise.allSettled(cacheWrites));
      }
    }

    return withCacheStatusHeader(finalResponse, canCacheRequest ? "MISS" : "BYPASS");
  },
} satisfies ExportedHandler<Env>;
