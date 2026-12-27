import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

describe("TVmaze 1:1 proxy worker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("proxies path, query parameters, and headers 1:1 to api.tvmaze.com", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify([{ score: 1, show: { id: 1, name: "Under the Dome" } }]), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "cache-control": "public, max-age=3600",
          "x-ratelimit-remaining": "19",
          connection: "keep-alive",
        },
      }),
    );

    const request = new Request("https://proxy.example.com/search/shows?q=dome&embed=episodes", {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": "my-client/1.0",
        "cf-connecting-ip": "1.2.3.4",
        "x-forwarded-for": "1.2.3.4",
      },
    });

    const response = await worker.fetch(request, {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const forwarded = fetchMock.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe("https://api.tvmaze.com/search/shows?q=dome&embed=episodes");
    expect(forwarded.method).toBe("GET");
    expect(forwarded.redirect).toBe("manual");
    expect(forwarded.headers.get("accept")).toBe("application/json");
    expect(forwarded.headers.get("user-agent")).toBe("my-client/1.0");
    expect(forwarded.headers.get("cf-connecting-ip")).toBeNull();
    expect(forwarded.headers.get("x-forwarded-for")).toBeNull();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=UTF-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("x-ratelimit-remaining")).toBe("19");
    expect(response.headers.get("connection")).toBeNull();
    expect(await response.json()).toEqual([
      { score: 1, show: { id: 1, name: "Under the Dome" } },
    ]);
  });

  it("rewrites upstream redirect Location headers to stay on the proxy", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, {
        status: 301,
        headers: {
          location: "https://api.tvmaze.com/shows/1",
        },
      }),
    );

    const request = new Request("https://proxy.example.com/lookup/shows?imdb=tt1553656");
    const response = await worker.fetch(request, {});

    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://proxy.example.com/shows/1");
  });

  it("forwards non-GET methods, Authorization header, and body", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    const payload = JSON.stringify({ marked_at: 1700000000 });
    const request = new Request("https://proxy.example.com/v1/user/episodes/123", {
      method: "PUT",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": "application/json",
      },
      body: payload,
    });

    const response = await worker.fetch(request, {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const forwarded = fetchMock.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe("https://api.tvmaze.com/v1/user/episodes/123");
    expect(forwarded.method).toBe("PUT");
    expect(forwarded.headers.get("authorization")).toBe("Bearer secret-token");
    expect(await forwarded.text()).toBe(payload);
    expect(response.status).toBe(201);
  });

  it("preserves upstream error statuses such as 404 and 429", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ name: "Too Many Requests", status: 429 }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "10",
        },
      }),
    );

    const response = await worker.fetch(new Request("https://proxy.example.com/shows/999999"), {});
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("10");
  });

  it("proxies /static/* image requests to static.tvmaze.com and streams binary bytes", async () => {
    const imageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(imageBytes, {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "cache-control": "public, max-age=31536000, immutable",
          etag: '"img-123"',
        },
      }),
    );

    const request = new Request(
      "https://proxy.example.com/static/uploads/images/medium_portrait/81/202627.jpg",
      {
        headers: { accept: "image/webp,image/*" },
      },
    );

    const response = await worker.fetch(request, {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const forwarded = fetchMock.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe(
      "https://static.tvmaze.com/uploads/images/medium_portrait/81/202627.jpg",
    );
    expect(forwarded.headers.get("accept")).toBe("image/webp,image/*");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("etag")).toBe('"img-123"');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(imageBytes);
  });

  it("proxies /uploads/* requests directly to static.tvmaze.com", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const request = new Request(
      "https://proxy.example.com/uploads/images/original_untouched/1/2345.png?v=2",
    );

    const response = await worker.fetch(request, {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const forwarded = fetchMock.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe(
      "https://static.tvmaze.com/uploads/images/original_untouched/1/2345.png?v=2",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
  });

  it("does not route lookalike prefixes such as /static-info to static.tvmaze.com", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await worker.fetch(new Request("https://proxy.example.com/static-info"), {});

    const forwarded = fetchMock.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe("https://api.tvmaze.com/static-info");
  });

  it("rewrites static.tvmaze.com image URLs in JSON responses to the proxy", async () => {
    const rawJson =
      '{"id":1,"image":{"medium":"https://static.tvmaze.com/uploads/images/medium_portrait/81/202627.jpg",' +
      '"original":"http://static.tvmaze.com/uploads/images/original_untouched/81/202627.jpg",' +
      '"escaped":"https:\\/\\/static.tvmaze.com\\/uploads\\/images\\/medium_landscape\\/1\\/2.jpg"},' +
      '"other":"https://static.tvmaze.com.evil.com/uploads/1.jpg",' +
      '"_links":{"self":{"href":"https://api.tvmaze.com/shows/1"}}}';

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(rawJson, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "content-length": String(rawJson.length),
          "content-encoding": "gzip",
          etag: '"orig-etag"',
        },
      }),
    );

    const response = await worker.fetch(new Request("https://proxy.example.com/shows/1"), {});

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("etag")).toBeNull();
    expect(await response.json()).toEqual({
      id: 1,
      image: {
        medium:
          "https://proxy.example.com/static/uploads/images/medium_portrait/81/202627.jpg",
        original:
          "https://proxy.example.com/static/uploads/images/original_untouched/81/202627.jpg",
        escaped:
          "https://proxy.example.com/static/uploads/images/medium_landscape/1/2.jpg",
      },
      other: "https://static.tvmaze.com.evil.com/uploads/1.jpg",
      _links: { self: { href: "https://api.tvmaze.com/shows/1" } },
    });
  });

  it("allows disabling JSON image URL rewriting via REWRITE_IMAGE_URLS=false", async () => {
    const payload = {
      image: {
        medium: "https://static.tvmaze.com/uploads/images/medium_portrait/81/202627.jpg",
      },
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          "content-type": "application/json",
          etag: '"keep-me"',
        },
      }),
    );

    const response = await worker.fetch(new Request("https://proxy.example.com/shows/1"), {
      REWRITE_IMAGE_URLS: "false",
    });

    expect(response.headers.get("etag")).toBe('"keep-me"');
    expect(await response.json()).toEqual(payload);
  });

  it("rewrites Location headers for redirects on /static and /uploads routes", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://static.tvmaze.com/uploads/images/new.jpg" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://static.tvmaze.com/uploads/images/new.jpg" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://static.tvmaze.com/images/no-img.png" },
        }),
      );

    const fromStatic = await worker.fetch(
      new Request("https://proxy.example.com/static/uploads/images/old.jpg"),
      {},
    );
    expect(fromStatic.headers.get("location")).toBe(
      "https://proxy.example.com/static/uploads/images/new.jpg",
    );

    const fromUploads = await worker.fetch(
      new Request("https://proxy.example.com/uploads/images/old.jpg"),
      {},
    );
    expect(fromUploads.headers.get("location")).toBe(
      "https://proxy.example.com/uploads/images/new.jpg",
    );

    const fromUploadsToOtherStatic = await worker.fetch(
      new Request("https://proxy.example.com/uploads/images/missing.jpg"),
      {},
    );
    expect(fromUploadsToOtherStatic.headers.get("location")).toBe(
      "https://proxy.example.com/static/images/no-img.png",
    );
  });

  it("handles HEAD requests on JSON endpoints without trying to rewrite a body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": "512",
        },
      }),
    );

    const response = await worker.fetch(
      new Request("https://proxy.example.com/shows/1", { method: "HEAD" }),
      {},
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("512");
    expect(response.body).toBeNull();
  });
});

function createMockEdgeCache() {
  const store = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (req: RequestInfo | URL) => {
      const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
      const found = store.get(key);
      return found ? found.clone() : undefined;
    }),
    put: vi.fn(async (req: RequestInfo | URL, res: Response) => {
      const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
      store.set(key, res.clone());
    }),
    delete: vi.fn(async () => false),
  };
  return { store, cache };
}

function createMockKv() {
  const store = new Map<string, { value: string; expirationTtl?: number }>();
  const kv = {
    get: vi.fn(async (key: string, type?: string) => {
      const item = store.get(key);
      if (!item) return null;
      return type === "json" ? JSON.parse(item.value) : item.value;
    }),
    put: vi.fn(async (key: string, value: string, options?: { expirationTtl?: number }) => {
      store.set(key, { value, expirationTtl: options?.expirationTtl });
    }),
  } as unknown as KVNamespace;
  return { store, kv };
}

describe("TVmaze proxy caching", () => {
  const originalCaches = (globalThis as { caches?: CacheStorage }).caches;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCaches === undefined) {
      delete (globalThis as { caches?: CacheStorage }).caches;
    } else {
      (globalThis as { caches?: CacheStorage }).caches = originalCaches;
    }
  });

  it("caches rewritten API GET responses in Cloudflare Edge Cache and serves HIT on repeat", async () => {
    const { cache } = createMockEdgeCache();
    (globalThis as { caches?: unknown }).caches = { default: cache };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 1,
          image: { medium: "https://static.tvmaze.com/uploads/images/1.jpg" },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    const url = "https://proxy.example.com/shows/1";
    const first = await worker.fetch(new Request(url), {});
    expect(first.status).toBe(200);
    expect(first.headers.get("x-proxy-cache")).toBe("MISS");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(await first.json()).toEqual({
      id: 1,
      image: { medium: "https://proxy.example.com/static/uploads/images/1.jpg" },
    });

    const second = await worker.fetch(new Request(url), {});
    expect(second.status).toBe(200);
    expect(second.headers.get("x-proxy-cache")).toBe("HIT");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await second.json()).toEqual({
      id: 1,
      image: { medium: "https://proxy.example.com/static/uploads/images/1.jpg" },
    });
  });

  it("caches static image responses in Edge Cache and applies explicit STATIC_CACHE_TTL", async () => {
    const { cache, store } = createMockEdgeCache();
    (globalThis as { caches?: unknown }).caches = { default: cache };

    const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(imageBytes, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "public, max-age=3600",
        },
      }),
    );

    const url = "https://proxy.example.com/static/uploads/images/1.png";
    const first = await worker.fetch(new Request(url), { STATIC_CACHE_TTL: "86400" });
    expect(first.headers.get("x-proxy-cache")).toBe("MISS");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(imageBytes);

    const cachedEntry = store.get(url);
    expect(cachedEntry?.headers.get("cache-control")).toBe("public, max-age=3600, s-maxage=86400");

    const second = await worker.fetch(new Request(url), { STATIC_CACHE_TTL: "86400" });
    expect(second.headers.get("x-proxy-cache")).toBe("HIT");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(imageBytes);
  });

  it("bypasses cache for authenticated requests, non-GET requests, and CACHE_ENABLED=false", async () => {
    const { cache } = createMockEdgeCache();
    (globalThis as { caches?: unknown }).caches = { default: cache };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const authRes = await worker.fetch(
      new Request("https://proxy.example.com/v1/user/follows/shows", {
        headers: { authorization: "Bearer token" },
      }),
      {},
    );
    expect(authRes.headers.get("x-proxy-cache")).toBe("BYPASS");

    const postRes = await worker.fetch(
      new Request("https://proxy.example.com/shows/1", { method: "POST" }),
      {},
    );
    expect(postRes.headers.get("x-proxy-cache")).toBe("BYPASS");

    const disabledRes = await worker.fetch(
      new Request("https://proxy.example.com/shows/1"),
      { CACHE_ENABLED: "false" },
    );
    expect(disabledRes.headers.get("x-proxy-cache")).toBe("BYPASS");

    const zeroTtlRes = await worker.fetch(
      new Request("https://proxy.example.com/shows/1"),
      { API_CACHE_TTL: "0" },
    );
    expect(zeroTtlRes.headers.get("x-proxy-cache")).toBe("BYPASS");

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("does not cache 429, 500, or Cache-Control: private/no-store responses", async () => {
    const { cache } = createMockEdgeCache();
    (globalThis as { caches?: unknown }).caches = { default: cache };

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("server error", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ secret: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "private, max-age=60",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ fresh: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        }),
      );

    await worker.fetch(new Request("https://proxy.example.com/shows/1"), {});
    await worker.fetch(new Request("https://proxy.example.com/shows/2"), {});
    await worker.fetch(new Request("https://proxy.example.com/shows/3"), {});
    await worker.fetch(new Request("https://proxy.example.com/shows/4"), {});

    expect(cache.put).not.toHaveBeenCalled();
  });

  it("uses optional CACHE_KV for API responses (works without Edge Cache, e.g. on workers.dev)", async () => {
    const { kv, store } = createMockKv();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: 42, name: "Test Show" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const url = "https://tvmaze.example.workers.dev/shows/42";
    const first = await worker.fetch(new Request(url), {
      CACHE_KV: kv,
      API_CACHE_TTL: "1800",
    });
    expect(first.headers.get("x-proxy-cache")).toBe("MISS");
    expect(await first.json()).toEqual({ id: 42, name: "Test Show" });
    expect(store.size).toBe(1);
    const stored = [...store.values()][0];
    expect(stored.expirationTtl).toBe(1800);

    const second = await worker.fetch(new Request(url), {
      CACHE_KV: kv,
      API_CACHE_TTL: "1800",
    });
    expect(second.headers.get("x-proxy-cache")).toBe("HIT-KV");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await second.json()).toEqual({ id: 42, name: "Test Show" });
  });

  it("does not store static image responses in CACHE_KV", async () => {
    const { kv, store } = createMockKv();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
    );

    const res = await worker.fetch(
      new Request("https://tvmaze.example.workers.dev/static/uploads/images/1.jpg"),
      { CACHE_KV: kv },
    );
    expect(res.status).toBe(200);
    expect(store.size).toBe(0);
  });

  it("schedules cache writes via ctx.waitUntil when ExecutionContext is provided", async () => {
    const { cache } = createMockEdgeCache();
    (globalThis as { caches?: unknown }).caches = { default: cache };

    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => {
        waitUntilPromises.push(p);
      }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: 7 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await worker.fetch(new Request("https://proxy.example.com/shows/7"), {}, ctx);
    expect(res.headers.get("x-proxy-cache")).toBe("MISS");
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilPromises);
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it("falls through to upstream gracefully if CACHE_KV throws", async () => {
    const brokenKv = {
      get: vi.fn(async () => {
        throw new Error("KV read failed");
      }),
      put: vi.fn(async () => {
        throw new Error("KV write quota exceeded");
      }),
    } as unknown as KVNamespace;

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await worker.fetch(new Request("https://proxy.example.com/shows/1"), {
      CACHE_KV: brokenKv,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-proxy-cache")).toBe("MISS");
    expect(await res.json()).toEqual({ ok: true });
  });
});
