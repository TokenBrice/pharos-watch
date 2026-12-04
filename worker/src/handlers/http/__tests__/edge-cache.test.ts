import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDGE_CACHE_NAMESPACE, createEdgeCacheContext, readEdgeCache, writeEdgeCache } from "../edge-cache";
import { YIELD_METHODOLOGY_VERSION_LABEL } from "@shared/lib/methodology-versions/constants";
import { addFreshnessHeaders } from "../../../lib/api-freshness-headers";

function makeContext() {
  return {
    cacheKey: new Request("https://api.pharos.watch/api/stablecoins"),
    skipCache: false,
  };
}

function makeExecutionContext() {
  return {
    waitUntil: vi.fn(),
  } as unknown as ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> };
}

describe("createEdgeCacheContext", () => {
  it("strips conditional and range headers before asking Cache API for a full representation", () => {
    const request = new Request("https://api.pharos.watch/api/depeg-events?stablecoin=usdt-tether", {
      headers: { "If-None-Match": '"generation"', "If-Modified-Since": new Date().toUTCString(),
        Range: "bytes=0-100", "If-Range": '"generation"' },
    });
    const context = createEdgeCacheContext(request, new URL(request.url));
    expect(context.cacheKey.url).toBe(request.url);
    expect(Array.from(context.cacheKey.headers.keys())).toEqual([]);
  });

  it("canonicalizes OG image cache keys by stripping arbitrary query strings", () => {
    const request = new Request("https://api.pharos.watch/api/og/chain/ethereum?bust=random");
    const context = createEdgeCacheContext(request, new URL(request.url));

    expect(context.skipCache).toBe(false);
    expect(context.cacheKey.url).toBe("https://api.pharos.watch/api/og/chain/ethereum");
  });

  it.each([
    "/api/stablecoins", "/api/homepage-snapshot", "/api/homepage-history",
    "/api/stablecoin-summary/usdt-tether", "/api/stablecoin-reserves/iusd-infinifi",
    "/api/snapshots/2026-05-16.json", "/api/snapshot/2026-05-16/stablecoin/usdt-tether",
  ])("coalesces tracking-query variants for query-free %s", (path) => {
    const bareRequest = new Request(`https://api.pharos.watch${path}`);
    const trackedRequest = new Request(`${bareRequest.url}?utm_source=campaign`);

    const bare = createEdgeCacheContext(bareRequest, new URL(bareRequest.url));
    const tracked = createEdgeCacheContext(trackedRequest, new URL(trackedRequest.url));

    expect(tracked.cacheKey.url).toBe(bare.cacheKey.url);
  });

  it.each([
    // Declared names only, sorted; first value unless the handler reads them all.
    ["/api/public-status-history?window=7d&window=24h&limit=200&bust=random", "/api/public-status-history?limit=200&window=7d"],
    ["/api/public-status-history?window=24h", "/api/public-status-history?window=24h"],
    ["/api/stress-signals?stablecoin=usdt-tether&stablecoin=usdc-circle&cb=1", "/api/stress-signals?stablecoin=usdt-tether"],
    ["/api/depeg-events?stablecoin=usdc-circle", "/api/depeg-events?stablecoin=usdc-circle"],
    ["/api/chains?chain=tron&x=1", "/api/chains?chain=tron"],
    ["/api/badge/usdc-circle.svg?theme=dark&style=flat&utm=foo", "/api/badge/usdc-circle.svg?style=flat&theme=dark"],
    ["/api/stablecoin/usdt-tether?cb=random", "/api/stablecoin/usdt-tether"],
    ["/api/stablecoin-live-summary/usdt-tether?cb=random", "/api/stablecoin-live-summary/usdt-tether"],
    // Repeatable /api/events filters keep every value in order.
    ["/api/events?coin=a&type=x&coin=b&q=1&q=2&utm=z", "/api/events?coin=a&coin=b&q=1&type=x"],
    ["/api/events?coin=b&coin=a", "/api/events?coin=b&coin=a"],
    // Rejecting singletons keep the duplicate, so a 400 request never shares the valid key.
    ["/api/yield-rankings?projection=summary&projection=summary", `${EDGE_CACHE_NAMESPACE}/${YIELD_METHODOLOGY_VERSION_LABEL}/api/yield-rankings?projection=summary&projection=summary`],
    ["/api/dex-liquidity-coin?stablecoin=usdt-tether&stablecoin=usdt-tether", "/api/dex-liquidity-coin?stablecoin=usdt-tether&stablecoin=usdt-tether"],
    ["/api/redemption-backstop-coin?cb=1&stablecoin=usdt-tether", "/api/redemption-backstop-coin?stablecoin=usdt-tether"],
  ])("normalizes the cache-key query of %s", (path, expected) => {
    const request = new Request(`https://api.pharos.watch${path}`);
    expect(createEdgeCacheContext(request, new URL(request.url)).cacheKey.url).toBe(`https://api.pharos.watch${expected}`);
  });
});

describe("writeEdgeCache", () => {
  const put = vi.fn<(request: Request, response: Response) => Promise<void>>(async () => undefined);
  const match = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    put.mockReset();
    match.mockReset();
    vi.stubGlobal("caches", { default: { put, match } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not read or write excluded requests", async () => {
    const context = { ...makeContext(), skipCache: true };
    const ctx = makeExecutionContext();
    await expect(readEdgeCache(context)).resolves.toBeNull();
    writeEdgeCache(context, new Response("ok"), ctx);
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("normalizes a miss and returns the matching stored response on a hit", async () => {
    const context = makeContext();
    match.mockResolvedValueOnce(undefined);
    await expect(readEdgeCache(context)).resolves.toBeNull();
    const cached = new Response("cached", { headers: {
      "Cache-Control": "public, max-age=60", Date: new Date().toUTCString(),
    } });
    match.mockImplementationOnce(async (key: Request) => key.url === context.cacheKey.url ? cached : undefined);
    await expect(readEdgeCache(context)).resolves.toBe(cached);
  });

  it.each([
    "/api/yield-rankings", "/api/yield-rankings?projection=summary",
    "/api/yield-rankings-coin?stablecoin=bold-liquity", "/api/yield-history?days=30&stablecoin=sbold-k3-capital",
  ])("misses a fresh pre-hold edge response for %s", async (path) => {
    const url = new URL(path, "https://site-api.pharos.watch");
    const cached = new Response("pre-hold", { headers: {
      "Cache-Control": "public, max-age=60", Date: new Date().toUTCString(),
    } });
    match.mockImplementation(async (key: Request) => key.url === url.href ? cached : undefined);
    const context = createEdgeCacheContext(new Request(url), url);
    await expect(readEdgeCache(context)).resolves.toBeNull();
    expect(new URL(context.cacheKey.url).search).toBe(url.search);
    expect(match).toHaveBeenCalledOnce();
  });

  it("misses across the bounded freshness transition while preserving hit Age and Date", async () => {
    const assessedAt = 1_800_000_000;
    const headers = addFreshnessHeaders({
      "Cache-Control": "public, s-maxage=300, max-age=60, stale-while-revalidate=300",
      Age: "0",
    }, assessedAt - 4_790, 600, { assessedAt });
    const cached = new Response('{"_meta":{"status":"fresh"}}', { headers });
    match.mockResolvedValue(cached);
    const clock = vi.spyOn(Date, "now").mockReturnValue((assessedAt + 9) * 1_000);
    const hit = await readEdgeCache(makeContext());
    expect(hit?.headers.get("Date")).toBe(headers.Date);
    expect(hit?.headers.get("Age")).toBe("0");
    expect(await hit?.json()).toEqual({ _meta: { status: "fresh" } });
    clock.mockReturnValue((assessedAt + 10) * 1_000);
    await expect(readEdgeCache(makeContext())).resolves.toBeNull();
  });

  it("honors accumulated Age even when Date is younger than the bounded TTL", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    match.mockResolvedValue(new Response("cached", {
      headers: { "Cache-Control": "public, s-maxage=10, max-age=60", Date: new Date(now).toUTCString(), Age: "10" },
    }));
    await expect(readEdgeCache(makeContext())).resolves.toBeNull();
  });

  it.each([
    { Date: "invalid", Age: "0" },
    { Date: new Date().toUTCString(), Age: "-1" },
    { Date: new Date().toUTCString(), Age: "unknown" },
  ])("rejects unreadable lifetime bounds %j", async (bounds) => {
    match.mockResolvedValue(new Response("cached", { headers: { "Cache-Control": "public, max-age=60", ...bounds } }));
    await expect(readEdgeCache(makeContext())).resolves.toBeNull();
  });

  it.each([206, 304])("rejects unexpected Cache API status %s before reuse", async (status) => {
    match.mockResolvedValue(new Response(status === 304 ? null : "partial", { status }));
    await expect(readEdgeCache(makeContext())).resolves.toBeNull();
  });

  it("never stores error responses even with public cache control", () => {
    const ctx = makeExecutionContext();
    writeEdgeCache(makeContext(), new Response("unavailable", {
      status: 503, headers: { "Cache-Control": "public, max-age=60" },
    }), ctx);
    expect(put).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("stores cacheable successful responses", async () => {
    const ctx = makeExecutionContext();
    const response = new Response("{}", {
      status: 200,
      headers: { "Cache-Control": "public, s-maxage=60, max-age=10", Vary: "Authorization" },
    });

    writeEdgeCache(makeContext(), response, ctx);
    await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));

    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0]?.[1]?.headers.get("Vary")).toBe("Authorization");
    await expect(put.mock.calls[0]![1].text()).resolves.toBe("{}");
    await expect(response.text()).resolves.toBe("{}");
  });

  it("skips no-store, no-cache, and private responses", () => {
    for (const cacheControl of ["no-store", "public, no-cache", "private, max-age=60"]) {
      const ctx = makeExecutionContext();
      const response = new Response("{}", {
        status: 200,
        headers: { "Cache-Control": cacheControl },
      });

      writeEdgeCache(makeContext(), response, ctx);
      expect(ctx.waitUntil).not.toHaveBeenCalled();
    }
    expect(put).not.toHaveBeenCalled();
  });

});
