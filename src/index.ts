export interface Env {
  UPSTREAM_ORIGIN?: string;
  STATIC_UPSTREAM_ORIGIN?: string;
  REWRITE_IMAGE_URLS?: string;
}

const DEFAULT_UPSTREAM_ORIGIN = "https://api.tvmaze.com";
const DEFAULT_STATIC_UPSTREAM_ORIGIN = "https://static.tvmaze.com";
const STATIC_ROUTE_PREFIX = "/static";
const UPLOADS_ROUTE_PREFIX = "/uploads";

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
  async fetch(request: Request, env: Env = {}): Promise<Response> {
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

    if (
      !target.isStatic &&
      canHaveBody &&
      shouldRewriteImageUrls(env) &&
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

      return new Response(rewritten, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      });
    }

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
} satisfies ExportedHandler<Env>;
