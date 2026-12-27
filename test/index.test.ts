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
});
