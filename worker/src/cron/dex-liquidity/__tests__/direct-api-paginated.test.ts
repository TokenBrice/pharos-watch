import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, type MockFetchOutcome } from "@shared/test-utils/mock-fetch";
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

const mockHost = (match: string) => (route: { body: unknown } | { outcomes: MockFetchOutcome[] }) =>
  mockFetch([{ match, ...route }], { requireMatch: true });
const mockPages = mockHost("api.example.com");
const mockMeteora = (
  dlmmRoute: { body: unknown } | { outcomes: MockFetchOutcome[] },
  dammV2Route: { body: unknown } | { outcomes: MockFetchOutcome[] } = { body: { pages: 1, current_page: 1, data: [] } },
) =>
  mockFetch(
    [
      { match: "dlmm.datapi.meteora.ag/pools", ...dlmmRoute },
      { match: "damm-v2.datapi.meteora.ag/pools", ...dammV2Route },
    ],
    { requireMatch: true },
  );
const runPages = (overrides: Partial<PaginatedFetchOptions<string>>) => runPaginatedDirectApiFetch(stringPageOptions(overrides));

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
    mockPages({
      outcomes: [
        { body: { items: ["a", "b"] } },
        { body: { items: ["c"] } },
      ],
    });

    const result = await runPages({ pageSize: 2 });

    expect(result.rows).toEqual(["a", "b", "c"]);
    expect(result.errors).toEqual([]);
    expect(result.successfulPages).toBe(2);
    expect(result.completed).toBe(true);
    expect(result.nextPage).toBeNull();
  });

  it("returns first page rows and an error on HTTP failure mid-pagination", async () => {
    const failure = nonOkStreamingResponse(503);
    mockPages({
      outcomes: [
        { body: { items: ["a", "b"] } },
        { response: failure.response },
      ],
    });

    const result = await runPages({ pageSize: 2 });

    expect(result.rows).toEqual(["a", "b"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("returned 503");
    expect(result.successfulPages).toBe(1);
    expect(failure.cancel).toHaveBeenCalledTimes(1);
  });

  it("reports error and breaks on JSON parse failure", async () => {
    mockPages({
      outcomes: [{ body: "{bad-json" }],
    });

    const result = await runPages({ pageSize: 10 });

    expect(result.rows).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("invalid JSON");
    expect(result.successfulPages).toBe(0);
  });

  it("skips malformed rows while preserving valid ones", async () => {
    mockPages({
      body: { items: ["valid", 42, "also-valid"] },
    });

    const result = await runPages({ pageSize: 10 });

    expect(result.rows).toEqual(["valid", "also-valid"]);
    expect(result.errors).toEqual([]);
    expect(result.successfulPages).toBe(1);
  });

  it("stops at maxPages cap", async () => {
    const fetchSpy = mockPages({
      body: { items: ["a", "b"] },
    });

    const result = await runPages({ pageSize: 2, maxPages: 3 });

    expect(result.successfulPages).toBe(3);
    expect(result.rows).toHaveLength(6);
    expect(result.completed).toBe(false);
    expect(result.nextPage).toBe(4);
    expect(result.errors).toEqual(["test pagination cap reached at page 3; resumeFromPage=4"]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("reports error when parsePage returns null (invalid root shape)", async () => {
    mockPages({
      body: { unexpected: "shape" },
    });

    const result = await runPages({ pageSize: 10 });

    expect(result.rows).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("invalid root shape");
    expect(result.successfulPages).toBe(0);
  });

  it("reports error on network fetch failure", async () => {
    mockPages({
      outcomes: [new Error("network timeout")],
    });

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
    mockPages({
      outcomes: [
        { body: { items: ["a", "b"] } },
        { body: { items: [] } },
      ],
    });

    const result = await runPages({ pageSize: 2 });

    expect(result.rows).toEqual(["a", "b"]);
    expect(result.errors).toEqual([]);
    expect(result.successfulPages).toBe(2);
    expect(result.completed).toBe(true);
    expect(result.nextPage).toBeNull();
  });

  it("builds page-dependent POST requests while retaining shared headers and signals", async () => {
    const fetchSpy = mockPages({
      body: { items: ["a"] },
    });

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
    const fetchSpy = mockPages({
      outcomes: [{ body: { items: ["a", "b"] } }, new Error("offline")],
    });
    const result = await runPages({ startPage: 7 });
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
    const pending = runPages({ signal: controller.signal });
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

const BROKEN_POOL = {
  address: "BrokenPool",
  token_y: { address: "USDC111", symbol: "USDC", decimals: 6, price: 1 },
  token_x_amount: 100,
  token_y_amount: 100,
  tvl: 20_000,
};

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
    mockMeteora({
      outcomes: [
        {
          body: {
            data: [validMeteoraPool(111, "So111", "USDC111")],
          },
        },
        { body: { data: [] } },
      ],
    });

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

  it("requests the honoured page_size with TVL filter/sort and stops on each provider's own last page", async () => {
    const fetchMock = mockFetch([
      {
        match: "dlmm.datapi.meteora.ag/pools",
        body: {
          total: 126_167,
          pages: 1,
          current_page: 1,
          page_size: 500,
          data: Array.from({ length: 500 }, (_, index) => validMeteoraPool(index)),
        },
      },
      {
        match: "damm-v2.datapi.meteora.ag/pools",
        body: {
          total: 472,
          pages: 1,
          current_page: 1,
          page_size: 500,
          data: [
            {
              ...validMeteoraPool(9001, "So111", "USDC111"),
              pool_config: { base_fee_pct: 0.04, concentrated_liquidity: true },
            },
            {
              ...validMeteoraPool(9002, "So111", "USDT111"),
              pool_config: { base_fee_pct: 0.25, concentrated_liquidity: false },
            },
          ],
        },
      },
    ], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.getHistory().map((entry) => decodeURIComponent(entry.url))).toEqual([
      "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=500&filter_by=tvl>=10000&sort_by=tvl:desc",
      "https://damm-v2.datapi.meteora.ag/pools?page=1&page_size=500&filter_by=tvl>=10000&sort_by=tvl:desc",
    ]);
    expect(result.pools).toHaveLength(502);
    expect(result.pools.find((p) => p.poolAddress === "Pool9001")?.poolType).toBe("meteora-damm-v2");
    expect(result.pools.find((p) => p.poolAddress === "Pool9002")?.poolType).toBe("meteora-damm-v2");
    expect(result.degraded).toBe(false);
    expect(result.pagination).toEqual({
      state: "complete",
      headRefreshed: true,
      pagesFetched: 2,
      cursor: null,
      cycleCompleted: true,
    });
  });

  it("caps DLMM at 2 pages plus 1 serial DAMM v2 page (3 pages total) and reports partial pagination when more pages remain", async () => {
    const page = (currentPage: number, offset = 0) => ({
      body: {
        pages: 127,
        current_page: currentPage,
        data: Array.from({ length: 500 }, (_, index) => validMeteoraPool(offset + currentPage * 1000 + index)),
      },
    });
    const fetchMock = mockFetch([
      {
        match: "dlmm.datapi.meteora.ag/pools",
        outcomes: [page(1, 0), page(2, 0)],
      },
      {
        match: "damm-v2.datapi.meteora.ag/pools",
        outcomes: [page(1, 100_000)],
      },
    ], { requireMatch: true });

    const result = await fetchMeteoraPools();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.pools).toHaveLength(1500);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.pagination).toEqual({ state: "partial", headRefreshed: true, pagesFetched: 3, cursor: "3", cycleCompleted: false });
  });

  it("returns a degraded result when both Meteora endpoints return invalid JSON", async () => {
    mockMeteora(
      { outcomes: [{ body: "{bad-json" }] },
      { outcomes: [{ body: "{bad-json" }] },
    );

    const result = await fetchMeteoraPools();

    expect(result.pools).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.errors[0]).toContain("invalid JSON");
  });

  it("preserves DLMM pools and degrades when DAMM v2 fails", async () => {
    mockMeteora(
      { body: { pages: 1, current_page: 1, data: [validMeteoraPool(111, "So111", "USDC111")] } },
      { outcomes: [{ body: "damm down", status: 503 }] },
    );

    const result = await fetchMeteoraPools();

    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0]?.poolAddress).toBe("Pool111");
    expect(result.errors[0]).toContain("meteora-damm-v2");
  });

  it.each([
    ["null", "non-object JSON root"],
    [JSON.stringify({ pages: 1, current_page: 1, data: {} }), "malformed body"],
  ])("rejects malformed Meteora body %s", async (body, error) => {
    mockMeteora(
      { outcomes: [{ body }] },
      { outcomes: [{ body }] },
    );

    const result = await fetchMeteoraPools();

    expect(result.pools).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.errors[0]).toContain(error);
    expect(result.pagination?.cycleCompleted).toBe(false);
  });

  it("skips malformed Meteora rows while preserving valid rows from the same page", async () => {
    mockMeteora({
      body: {
        data: [
          BROKEN_POOL,
          validMeteoraPool(111, "So111", "USDC111"),
        ],
      },
    });

    const result = await fetchMeteoraPools();

    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0].poolAddress).toBe("Pool111");
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain("meteora page 1 skipped 1 malformed pool rows");
  });

  it("keeps malformed-row notes as warnings but degrades when a later page fails", async () => {
    mockMeteora({
      outcomes: [{ body: {
        data: [
          BROKEN_POOL,
          ...Array.from({ length: 499 }, (_, index) => validMeteoraPool(index)),
        ],
      } }, { body: "upstream down", status: 503 }],
    });

    const result = await fetchMeteoraPools();

    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.pools).toHaveLength(499);
    expect(result.warnings).toContain("meteora page 1 skipped 1 malformed pool rows");
    expect(result.errors[0]).toContain("returned 503");
  });

  it("uses current_price and ignores imbalanced reserve ratio on DLMM pools", async () => {
    // Real fixture: SOL/USDC pool with reserve ratio 13.02 vs current_price 84.93
    mockMeteora({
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
    });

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
