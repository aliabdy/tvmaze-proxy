export interface Env {
  UPSTREAM_ORIGIN?: string;
}

const DEFAULT_UPSTREAM_ORIGIN = "https://api.tvmaze.com";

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

function rewriteLocationHeader(
  location: string,
  upstreamOrigin: string,
  proxyOrigin: string,
): string {
  try {
    const resolved = new URL(location, upstreamOrigin);
    if (resolved.origin === upstreamOrigin) {
      return `${proxyOrigin}${resolved.pathname}${resolved.search}${resolved.hash}`;
    }
  } catch {
    // Leave malformed Location headers untouched.
  }
  return location;
}

export default {
  async fetch(request: Request, env: Env = {}): Promise<Response> {
    const incomingUrl = new URL(request.url);
    const upstreamOrigin = (env.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM_ORIGIN).replace(
      /\/+$/,
      "",
    );
    const upstreamUrl = `${upstreamOrigin}${incomingUrl.pathname}${incomingUrl.search}`;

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

    const upstreamRequest = new Request(upstreamUrl, init);

    const upstreamResponse = await fetch(upstreamRequest);
    const responseHeaders = stripHopByHopHeaders(upstreamResponse.headers);

    const location = responseHeaders.get("location");
    if (location) {
      responseHeaders.set(
        "location",
        rewriteLocationHeader(location, upstreamOrigin, incomingUrl.origin),
      );
    }

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
} satisfies ExportedHandler<Env>;
