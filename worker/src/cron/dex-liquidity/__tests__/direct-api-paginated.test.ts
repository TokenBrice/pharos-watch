import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { runPaginatedDirectApiFetch, type PaginatedFetchOptions } from "../direct-api-paginated";
import { fetchMeteoraPools } from "../fetch-meteora";

function stringPageOptions(
  overrides: Partial<PaginatedFetchOptions<string>> = {},
): PaginatedFetchOptions<string> {
  return {
    source: "test",
    buildUrl: (page) => `https://api.example.com?page=${page}`,
    pageSize: 2,
    parsePage: (body) => {
      const b = body as Record<string, unknown>;
      return Array.isArray(b.items) ? b.items : null;
    },
    mapRow: (raw) => (typeof raw === "string" ? raw : null),
    ...overrides,
  } as PaginatedFetchOptions<string>;
}

function nonOkStreamingResponse(status = 503): { response: Response; cancel: ReturnType<typeof vi.fn> } {
  const cancel = vi.fn(async () => undefined);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("upstream error"));
    },
    cancel,
  });
  return { response: new Response(stream, { status }), cancel };
}

describe("runPaginatedDirectApiFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();

  });

  it("collects rows from multiple pages and stops on short page", async () => {

    mockFetch([{
      match: "api.example.com",
      outcomes: [
        { body: { items: ["a", "b"] } },
        { body: { items: ["c"] } },
      ],
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({ pageSize: 2 }));

    expect(result.rows).toEqual(["a", "b", "c"]);
    expect(result.errors).toEqual([]);
    expect(result.successfulPages).toBe(2);
    expect(result.completed).toBe(true);
    expect(result.nextPage).toBeNull();
  });

  it("returns first page rows and an error on HTTP failure mid-pagination", async () => {

    const failure = nonOkStreamingResponse(503);
    mockFetch([{
      match: "api.example.com",
      outcomes: [
        { body: { items: ["a", "b"] } },
        { response: failure.response },
      ],
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({ pageSize: 2 }));

    expect(result.rows).toEqual(["a", "b"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("returned 503");
    expect(result.successfulPages).toBe(1);
    expect(failure.cancel).toHaveBeenCalledTimes(1);
  });

  it("reports error and breaks on JSON parse failure", async () => {

    mockFetch([{
      match: "api.example.com",
      outcomes: [{ body: "{bad-json" }],
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({ pageSize: 10 }));

    expect(result.rows).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("invalid JSON");
    expect(result.successfulPages).toBe(0);
  });

  it("skips malformed rows while preserving valid ones", async () => {

    mockFetch([{
      match: "api.example.com",
      body: { items: ["valid", 42, "also-valid"] },
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({ pageSize: 10 }));

    expect(result.rows).toEqual(["valid", "also-valid"]);
    expect(result.errors).toEqual([]);
    expect(result.successfulPages).toBe(1);
  });

  it("stops at maxPages cap", async () => {

    const fetchSpy = mockFetch([{
      match: "api.example.com",
      body: { items: ["a", "b"] },
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({ pageSize: 2, maxPages: 3 }));

    expect(result.successfulPages).toBe(3);
    expect(result.rows).toHaveLength(6);
    expect(result.completed).toBe(false);
    expect(result.nextPage).toBe(4);
    expect(result.errors).toEqual(["test pagination cap reached at page 3; resumeFromPage=4"]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("reports error when parsePage returns null (invalid root shape)", async () => {

    mockFetch([{
      match: "api.example.com",
      body: { unexpected: "shape" },
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({ pageSize: 10 }));

    expect(result.rows).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("invalid root shape");
    expect(result.successfulPages).toBe(0);
  });

  it("reports error on network fetch failure", async () => {

    mockFetch([{
      match: "api.example.com",
      outcomes: [new Error("network timeout")],
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch<string>({
      source: "test",
      buildUrl: (page) => `https://api.example.com?page=${page}`,
      pageSize: 10,
      parsePage: () => [],
      mapRow: (raw) => (typeof raw === "string" ? raw : null),
    });

    expect(result.rows).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("request failed");
    expect(result.errors[0]).toContain("network timeout");
    expect(result.successfulPages).toBe(0);
  });

  it("stops on empty page without error", async () => {

    mockFetch([{
      match: "api.example.com",
      outcomes: [
        { body: { items: ["a", "b"] } },
        { body: { items: [] } },
      ],
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({ pageSize: 2 }));

    expect(result.rows).toEqual(["a", "b"]);
    expect(result.errors).toEqual([]);
    expect(result.successfulPages).toBe(2);
    expect(result.completed).toBe(true);
    expect(result.nextPage).toBeNull();
  });

  it("builds page-dependent POST requests while retaining shared headers and signals", async () => {

    const fetchSpy = mockFetch([{
      match: "api.example.com",
      body: { items: ["a"] },
    }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch<string>({
      source: "test",
      buildRequest: (page) => ({
        url: "https://api.example.com/graphql",
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ page }),
        },
      }),
      pageSize: 10,
      parsePage: (body) => {
        const b = body as Record<string, unknown>;
        return Array.isArray(b.items) ? b.items : null;
      },
      mapRow: (raw) => (typeof raw === "string" ? raw : null),
    });

    expect(result.rows).toEqual(["a"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": expect.any(String),
      },
      body: '{"page":1}',
      signal: expect.any(AbortSignal),
    });
  });

  it("resumes at a non-default page and leaves the failed page as its cursor", async () => {
    const fetchSpy = mockFetch([{
      match: "api.example.com",
      outcomes: [{ body: { items: ["a", "b"] } }, new Error("offline")],
    }], { requireMatch: true });
    const result = await runPaginatedDirectApiFetch(stringPageOptions({ startPage: 7 }));
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.example.com?page=7", "https://api.example.com?page=8",
    ]);
    expect(result).toMatchObject({ rows: ["a", "b"], successfulPages: 1, completed: false, nextPage: 8 });
    expect(result.errors).toEqual(["test page 8 request failed: offline"]);
  });

  it("retains mapped rows and warnings when afterPage stops a full page", async () => {
    const fetchSpy = mockFetch([{ match: "api.example.com", body: { items: ["a", 42] } }], { requireMatch: true });
    const result = await runPaginatedDirectApiFetch(stringPageOptions({
      startPage: 3,
      afterPage: ({ warnings }) => {
        warnings.push("incomplete provider inventory");
        return "stop";
      },
    }));
    expect(result).toEqual({
      rows: ["a"], warnings: ["incomplete provider inventory"], errors: [],
      successfulPages: 1, completed: false, nextPage: 4,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects caller cancellation while the request is stalled", async () => {
    const controller = new AbortController();
    const reason = new Error("caller cancelled crawl");
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      started();
    })));
    const pending = runPaginatedDirectApiFetch(stringPageOptions({ signal: controller.signal }));
    const rejected = expect(pending).rejects.toBe(reason);
    try {
      await requestStarted;
      controller.abort(reason);
      await rejected;
    } finally {
      controller.abort(reason);
      await pending.catch(() => undefined);
    }
  });

  it("rejects an over-cap page as the source's error without partial rows", async () => {
    const encoder = new TextEncoder();
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        // A valid first row would be admitted if the cap were not enforced.
        controller.enqueue(encoder.encode('{"items":["first-row"],"pad":"'));
        controller.enqueue(encoder.encode("x".repeat(4096)));
        controller.enqueue(encoder.encode('"}'));
        controller.close();
      },
    });
    mockFetch([{ match: "api.example.com", respond: () => new Response(oversized, { status: 200 }) }], { requireMatch: true });

    const result = await runPaginatedDirectApiFetch(stringPageOptions({
      pageSize: 1,
      maxResponseBytes: 1024,
    }));

    expect(result.rows).toEqual([]);
    expect(result.errors).toEqual(["test page 1 response body exceeded 1024 bytes"]);
    expect(result.successfulPages).toBe(0);
    expect(result.completed).toBe(false);
  });
});

function validMeteoraPool(index: number, tokenX = `TokenX${index}`, tokenY = `TokenY${index}`) {
  return {
    address: `Pool${index}`,
    token_x: { address: tokenX, symbol: "SOL", decimals: 9, price: 90 },
    token_y: { address: tokenY, symbol: "USDC", decimals: 6, price: 1 },
    token_x_amount: 100,
    token_y_amount: 9000,
    current_price: 90,
    tvl: 18_000,
    volume: { "24h": 25_000 },
    pool_config: { base_fee_pct: 0.01 },
    dynamic_fee_pct: 0.002,
    is_blacklisted: false,
  };
}

describe("fetchMeteoraPools", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes Meteora pools into direct-api pools", async () => {
    mockFetch([{
      match: "api.meteora.ag",
      outcomes: [
        {
          body: {
            data: [validMeteoraPool(111, "So111", "USDC111")],
          },
        },
        { body: { data: [] } },
      ],
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(result.ok).toBe(true);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0]).toMatchObject({
      source: "meteora",
      chain: "solana",
      poolType: "meteora-dlmm",
      tvlUsd: 18000,
      volume24hUsd: 25000,
      balances: [100, 9000],
    });
    expect(result.pools[0].feeRate).toBeCloseTo(0.00012);
  });

  it("requests the honoured page_size and stops on the provider's own last page", async () => {
    const fetchMock = mockFetch([{
      match: "dlmm.datapi.meteora.ag/pools",
      body: {
        total: 126_167,
        pages: 1,
        current_page: 1,
        page_size: 500,
        data: Array.from({ length: 500 }, (_, index) => validMeteoraPool(index)),
      },
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.getHistory()[0]?.url).toBe("https://dlmm.datapi.meteora.ag/pools?page=1&page_size=500");
    expect(result.pools).toHaveLength(500);
    expect(result.degraded).toBe(false);
  });

  it("reports bounded pagination when more pages remain", async () => {
    const page = (currentPage: number) => ({
      body: {
        pages: 127,
        current_page: currentPage,
        data: Array.from({ length: 500 }, (_, index) => validMeteoraPool(currentPage * 1000 + index)),
      },
    });
    mockFetch([{
      match: "dlmm.datapi.meteora.ag/pools",
      outcomes: [page(1), page(2), page(3)],
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(result.pools).toHaveLength(1500);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.pagination).toEqual({ state: "partial", headRefreshed: true, pagesFetched: 3, cursor: "4", cycleCompleted: false });
  });

  it("returns a degraded result when Meteora returns invalid JSON", async () => {
    mockFetch([{
      match: "api.meteora.ag",
      outcomes: [{ body: "{bad-json" }],
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(result.pools).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.errors[0]).toContain("invalid JSON");
  });

  it.each([
    ["null", "non-object JSON root"],
    [JSON.stringify({ pages: 1, current_page: 1, data: {} }), "malformed body"],
  ])("rejects malformed Meteora body %s", async (body, error) => {
    mockFetch([{
      match: "api.meteora.ag",
      outcomes: [{ body }],
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(result.pools).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.errors[0]).toContain(error);
    expect(result.pagination?.cycleCompleted).toBe(false);
  });

  it("skips malformed Meteora rows while preserving valid rows from the same page", async () => {
    mockFetch([{
      match: "api.meteora.ag",
      body: {
        data: [
          {
            address: "BrokenPool",
            token_y: { address: "USDC111", symbol: "USDC", decimals: 6, price: 1 },
            token_x_amount: 100,
            token_y_amount: 100,
            tvl: 20_000,
          },
          validMeteoraPool(111, "So111", "USDC111"),
        ],
      },
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0].poolAddress).toBe("Pool111");
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain("page 1 skipped 1 malformed pool rows");
  });

  it("keeps malformed-row notes as warnings but degrades when a later page fails", async () => {
    mockFetch([{
      match: "api.meteora.ag",
      outcomes: [{ body: {
        data: [
          {
            address: "BrokenPool",
            token_y: { address: "USDC111", symbol: "USDC", decimals: 6, price: 1 },
            token_x_amount: 100,
            token_y_amount: 100,
            tvl: 20_000,
          },
          ...Array.from({ length: 499 }, (_, index) => validMeteoraPool(index)),
        ],
      } }, { body: "upstream down", status: 503 }],
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.pools).toHaveLength(499);
    expect(result.warnings).toContain("page 1 skipped 1 malformed pool rows");
    expect(result.errors[0]).toContain("returned 503");
  });

  it("uses current_price and ignores imbalanced reserve ratio on DLMM pools", async () => {
    // Real fixture: SOL/USDC pool with reserve ratio 13.02 vs current_price 84.93
    mockFetch([{
      match: "api.meteora.ag",
      outcomes: [{ body: {
        data: [{
          address: "HTvjzsfX3yU6BUodCjZ5vZkUrAxMDTrBs3CJaq43ashR",
          token_x: { address: "So11111111111111111111111111111111111111112", symbol: "SOL", decimals: 9, price: 85 },
          token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6, price: 1 },
          token_x_amount: 6885.094,
          token_y_amount: 89650.78,
          current_price: 84.93,
          tvl: 673863,
          volume: { "24h": 500_000 },
          pool_config: { base_fee_pct: 0.25 },
          dynamic_fee_pct: 0,
          is_blacklisted: false,
        }],
      } }, { body: { data: [] } }],
    }], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(result.ok).toBe(true);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0].price).toBeCloseTo(84.93, 2);
    // Regression guard: derived reserve ratio would be ~13.02
    expect(result.pools[0].price).not.toBeCloseTo(13.02, 0);
    // balances must still carry raw reserves for downstream consumers
    expect(result.pools[0].balances).toEqual([6885.094, 89650.78]);
  });
});
