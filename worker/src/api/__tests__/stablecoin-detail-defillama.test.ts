import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CIRCUIT_OPEN_THRESHOLD } from "@shared/lib/ops-limits";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { mockD1, type MockD1Database } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import type * as AbortModule from "../../lib/abort";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES } from "../../lib/fetch-retry";
import {
  createDetailResponseHelpers,
  DETAIL_UPSTREAM_TIMEOUT_MS,
  type DetailResponseHelpers,
} from "../stablecoin-detail/shared";
import {
  applyCuratedDetailAddress,
  DEFILLAMA_DETAIL_MAX_RESPONSE_BYTES,
  handleDefiLlamaDetail,
  normalizeDefiLlamaDetailBody,
} from "../stablecoin-detail/defillama";

vi.mock("../../lib/abort", async (importOriginal) => ({
  ...(await importOriginal<typeof AbortModule>()),
  sleepWithSignal: vi.fn(async () => undefined),
}));

const CURATED_ADDR = "0x57ab1e0003f623289cd798b1824be09a793e4bec";
const STALE_ADDR = "0x4274cd7277c7bb0806bd5fe84b9adae466a8da0a";
const CURATED_CONTRACTS = [{ chain: "ethereum", address: CURATED_ADDR, decimals: 18 }];
const T0 = 1_700_000_000;
const DL_URL = (id: string) => `https://stablecoins.llama.fi/stablecoin/${id}`;
const usdBody = (date = Math.floor(Date.now() / 1000)) => ({ tokens: [{ date, circulating: { peggedUSD: 100 } }], price: 1 });

function normalizeBody(body: Record<string, unknown>, pegOrMeta: string | Parameters<typeof normalizeDefiLlamaDetailBody>[1] = "USD") {
  const meta = typeof pegOrMeta === "string" ? { flags: { pegCurrency: pegOrMeta } } : pegOrMeta;
  return JSON.parse(normalizeDefiLlamaDetailBody(JSON.stringify(body), meta));
}

describe("applyCuratedDetailAddress", () => {
  it.each([
    {
      name: "adds the curated address to token-built cached bodies",
      body: { tokens: [{ totalCirculatingUSD: { peggedUSD: 100 } }] },
      expected: { tokens: [{ totalCirculatingUSD: { peggedUSD: 100 } }], address: CURATED_ADDR },
    },
    {
      name: "overrides stale cached addresses when the curated address is absent",
      body: { address: STALE_ADDR, tokens: [{ totalCirculatingUSD: { peggedUSD: 100 } }] },
      expected: { address: CURATED_ADDR, tokens: [{ totalCirculatingUSD: { peggedUSD: 100 } }] },
    },
    {
      name: "overrides stale cached addresses when a nested address matches the curated address",
      body: { address: STALE_ADDR, tokens: [{ address: CURATED_ADDR, totalCirculatingUSD: { peggedUSD: 100 } }] },
      expected: { address: CURATED_ADDR, tokens: [{ address: CURATED_ADDR, totalCirculatingUSD: { peggedUSD: 100 } }] },
    },
  ])("$name", ({ body, expected }) => {
    expect(JSON.parse(applyCuratedDetailAddress(JSON.stringify(body), { contracts: CURATED_CONTRACTS }))).toEqual(expected);
  });
});

describe("normalizeDefiLlamaDetailBody", () => {
  it("preserves non-USD native history without inventing USD values from today's quote", () => {
    expect(normalizeBody({ price: 1.25, tokens: [{ date: T0, circulating: { peggedEUR: 80 } }] }, "EUR")).toEqual({
      price: 1.25,
      tokens: [{ date: T0, totalCirculating: { peggedEUR: 80 }, circulating: { peggedEUR: 80 } }],
    });
  });

  it.each(["circulating", "totalCirculating"])("preserves historical USD observations beside %s despite current FX changes", (field) => {
    const tokens = [
      { date: T0, [field]: { peggedEUR: 100 }, totalCirculatingUSD: { peggedEUR: 110 } },
      { date: T0 + 86_400, [field]: { peggedEUR: 100 }, totalCirculatingUSD: { peggedEUR: 115 } },
      { date: T0 + 172_800, [field]: { peggedEUR: 0 }, totalCirculatingUSD: { peggedEUR: 0 } },
    ];
    expect(normalizeBody({ price: 1.25, tokens }, "EUR").tokens)
      .toEqual(tokens.map((row) => ({ ...row, totalCirculating: row[field as keyof typeof row] })));
  });

  it("materializes consistent fields for USD pegs", () => {
    expect(normalizeBody({ price: 0.99, tokens: [{ date: T0, circulating: { peggedUSD: 100 }, totalCirculatingUSD: { peggedUSD: 100 } }] })).toEqual({
      price: 0.99,
      tokens: [{ date: T0, totalCirculatingUSD: { peggedUSD: 100 }, totalCirculating: { peggedUSD: 100 }, circulating: { peggedUSD: 100 } }],
    });
  });

  it.each(["circulating", "totalCirculating"])("preserves native-only USD history from %s despite today's depeg", (field) => {
    const input = {
      price: 0.99,
      tokens: [100, 200, 0].map((supply, i) => ({ date: T0 + i * 86_400, [field]: { peggedUSD: supply } })),
    };
    const normalized = normalizeBody(input);
    expect(normalized.tokens).toEqual([100, 200, 0].map((supply, i) => ({
      date: T0 + i * 86_400, [field]: { peggedUSD: supply }, totalCirculating: { peggedUSD: supply },
    })));
    expect(normalizeBody({ ...input, price: 0.5 }).tokens).toEqual(normalized.tokens);
  });

  it.each([undefined, 0, "1"])("does not invent USD totals with invalid price %s", (price) => {
    expect(normalizeBody({ price, tokens: [{ date: T0, circulating: { peggedUSD: 100 } }] }).tokens[0].totalCirculatingUSD).toBeUndefined();
  });

  it("preserves explicit zero USD totals", () => {
    expect(normalizeBody({
      price: 0.99, tokens: [{ date: T0, circulating: { peggedUSD: 100 }, totalCirculatingUSD: { peggedUSD: 0 } }],
    }).tokens[0].totalCirculatingUSD).toEqual({ peggedUSD: 0 });
  });

  it("overrides stale DefiLlama top-level address with the curated registry contract", () => {
    expect(normalizeBody(
      { address: STALE_ADDR, price: 0.99, tokens: [{ date: T0, circulating: { peggedUSD: 100 }, totalCirculatingUSD: { peggedUSD: 100 } }] },
      { flags: { pegCurrency: "USD" }, contracts: CURATED_CONTRACTS },
    )).toMatchObject({
      address: CURATED_ADDR,
      tokens: [{ date: T0, totalCirculatingUSD: { peggedUSD: 100 }, totalCirculating: { peggedUSD: 100 }, circulating: { peggedUSD: 100 } }],
    });
  });

  it.each(["USD", "EUR"])("preserves %s USD-only history without inventing native units from today's quote", (pegCurrency) => {
    const payload = { price: 2, tokens: [{ date: T0, totalCirculatingUSD: { [`pegged${pegCurrency}`]: 120 } }] };
    expect(normalizeBody(payload, pegCurrency)).toEqual(payload);
  });

  it("strips the chainBalances blob while preserving other passthrough fields", () => {
    // chainBalances is ~98% of the upstream payload for large coins and once pushed cached rows past D1's 2 MiB cap.
    const normalized = normalizeBody({
      price: 1, pegMechanism: "fiat-backed",
      currentChainBalances: { Ethereum: { peggedUSD: 50 } },
      chainBalances: { Ethereum: { tokens: [{ date: 1, circulating: { peggedUSD: 100 } }] } },
      tokens: [{ date: T0, totalCirculating: { peggedUSD: 100 } }],
    }) as Record<string, unknown>;
    expect(normalized.chainBalances).toBeUndefined();
    expect(normalized.pegMechanism).toBe("fiat-backed");
    expect(normalized.currentChainBalances).toEqual({ Ethereum: { peggedUSD: 50 } });
  });

  it("rejects missing required history even when optional passthrough data exists", () => {
    expect(() => normalizeDefiLlamaDetailBody(
      JSON.stringify({ price: 1, chainBalances: { Ethereum: { tokens: [] } } }), undefined,
    )).toThrow("Invalid DefiLlama detail history");
  });
});

function makeDetailHelpers(): DetailResponseHelpers {
  return {
    cached: null,
    createFreshResponseFromBody: vi.fn((body: string) => new Response(body)),
    createFreshResponseFromTokens: vi.fn((tokens) => new Response(JSON.stringify({ tokens }))),
    createFallbackResponseFromTokens: vi.fn((tokens) => new Response(JSON.stringify({ tokens }))),
    createResponseFromResolvedTokens: vi.fn((history, body) => new Response(JSON.stringify({ ...body, tokens: history.tokens }))),
    resolveTokensWithSupplyHistoryFallback: vi.fn(async (tokens) => ({ tokens, observedAt: null, fallback: false })),
    staleCacheOrError: vi.fn((status: number, message: string) => new Response(JSON.stringify({ error: message }), { status })),
    trySupplyHistoryFallback: vi.fn(async () => null),
    serveWrapperHistory: async () => Response.json({ tokens: [] }),
  };
}

function callDetail(
  db: D1Database,
  stablecoinId: string,
  llamaId: string,
  detail: DetailResponseHelpers = makeDetailHelpers(),
  meta?: Parameters<typeof handleDefiLlamaDetail>[0]["meta"],
) {
  return handleDefiLlamaDetail({ db, stablecoinId, llamaId, meta }, detail);
}

function detailCircuitWrites(db: MockD1Database): Array<Record<string, unknown>> {
  return db.getHistory()
    .filter(({ sql, binds }) => sql.includes("INSERT") && binds[0] === `circuit:${CIRCUIT_SOURCE.DL_STABLECOIN_DETAIL}`)
    .map(({ binds }) => JSON.parse(String(binds[1])) as Record<string, unknown>);
}

describe("DefiLlama detail bounded materialization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("consumes a flagship-sized body above the shared default and closes a due half-open probe", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = mockD1([{
      match: "cache", rows: [],
      first: {
        value: JSON.stringify({ state: "open", consecutiveFailures: 5, lastFailureAt: now - 1801, lastSuccessAt: now - 3600, openedAt: now - 1801 }),
        updated_at: now - 1801,
      },
    }]);
    const body = JSON.stringify({ id: "2", ...usdBody(now), chainBalances: { unusedHistory: "x".repeat(23 * 1024 * 1024) } });
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES);
    expect(DEFILLAMA_DETAIL_MAX_RESPONSE_BYTES).toBe(32 * 1024 * 1024);
    const fetch = mockFetch([{ match: DL_URL("2"), respond: () => new Response(body) }]);

    const response = await callDetail(db, "usdc-circle", "2", makeDetailHelpers(), { flags: { pegCurrency: "USD" } });
    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    const normalized = await response.json() as Record<string, unknown>;
    expect(normalized.chainBalances).toBeUndefined();
    expect(normalized.tokens).toEqual([{ date: now, circulating: { peggedUSD: 100 }, totalCirculating: { peggedUSD: 100 } }]);
    expect(detailCircuitWrites(db)).toEqual([
      expect.objectContaining({ state: "half-open" }),
      expect.objectContaining({ state: "closed", consecutiveFailures: 0, openedAt: null }),
    ]);
  });

  it.each([
    { tokens: "error" },
    {},
    { tokens: [{ circulating: { peggedUSD: 100 } }] },
    { tokens: [{ date: "yesterday", circulating: { peggedUSD: 100 } }] },
    { tokens: [{ date: T0, circulating: { peggedUSD: -1 } }] },
    { tokens: [{ date: T0, totalCirculatingUSD: { peggedUSD: "100" } }] },
    { tokens: [{ date: T0, totalCirculatingUSD: {} }] },
    { tokens: [{ date: T0 }] },
  ])("rejects malformed required history before success or publication: %j", async (upstream) => {
    const db = mockD1([{ match: "cache", rows: [] }]);
    mockFetch([{ match: DL_URL("1"), body: upstream }]);
    const detail = makeDetailHelpers();
    const response = await callDetail(db, "usdt-tether", "1", detail);
    expect(response.status).toBe(502);
    expect(detail.trySupplyHistoryFallback).toHaveBeenCalledWith("defillama-parse-failure");
    expect(detail.createFreshResponseFromBody).not.toHaveBeenCalled();
    expect(detail.createResponseFromResolvedTokens).not.toHaveBeenCalled();
    expect(detailCircuitWrites(db)).toEqual([expect.objectContaining({ consecutiveFailures: 1 })]);
  });

  it.each(["declared", "streamed"])("fails closed and cancels %s bodies beyond the detail-specific cap", async (mode) => {
    const db = mockD1([{ match: "cache", rows: [] }]);
    const cancellations = vi.fn();
    const chunk = new Uint8Array(1024 * 1024);
    const fetch = mockFetch([{
      match: DL_URL("1"),
      respond: () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(chunk); },
        cancel: cancellations,
      }, { highWaterMark: 0 }), mode === "declared" ? { headers: { "Content-Length": String(DEFILLAMA_DETAIL_MAX_RESPONSE_BYTES + 1) } } : undefined),
    }]);
    const detail = makeDetailHelpers();
    const response = await callDetail(db, "usdt-tether", "1", detail);
    expect(response.status).toBe(502);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(cancellations).toHaveBeenCalledTimes(3);
    expect(detail.createFreshResponseFromBody).not.toHaveBeenCalled();
    expect(detailCircuitWrites(db)).toEqual([expect.objectContaining({ consecutiveFailures: 1 })]);
  });

  it("isolates repeated missing-id 404s without hiding the unavailable asset or blocking another coin", async () => {
    const db = mockD1([{ match: "cache", rows: [] }]);
    const fetch = mockFetch([
      { match: DL_URL("missing"), status: 404, body: "Not Found" },
      { match: DL_URL("118"), body: usdBody() },
    ]);
    for (let index = 0; index < 4; index++) expect((await callDetail(db, "missing-asset", "missing")).status).toBe(502);
    expect(detailCircuitWrites(db)).toEqual([]);
    expect((await callDetail(db, "gho-aave", "118")).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(detailCircuitWrites(db)).toEqual([expect.objectContaining({ state: "closed", consecutiveFailures: 0 })]);
  });

  it("releases materialization after a parse failure and retains provider failure accounting", async () => {
    const db = mockD1([{ match: "cache", rows: [] }]);
    const fetch = mockFetch([
      { match: DL_URL("1"), respond: () => new Response("{") },
      { match: DL_URL("118"), body: usdBody() },
    ], { strictUrl: true });
    expect((await callDetail(db, "usdt-tether", "1")).status).toBe(502);
    expect(detailCircuitWrites(db)).toEqual([expect.objectContaining({ consecutiveFailures: 1 })]);
    expect((await callDetail(db, "gho-aave", "118")).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    const circuitWrites = detailCircuitWrites(db);
    expect(circuitWrites[circuitWrites.length - 1]).toMatchObject({ state: "closed", consecutiveFailures: 0 });
  });

  it("serializes different ids until the first body has been consumed and normalized", async () => {
    const db = mockD1([{ match: "cache", rows: [] }]);
    let finishBody!: () => void;
    const firstBody = new ReadableStream<Uint8Array>({
      start(controller) {
        finishBody = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify(usdBody()))); controller.close(); };
      },
    });
    let firstFetched!: () => void;
    const firstStarted = new Promise<void>((resolve) => { firstFetched = resolve; });
    const fetch = mockFetch([
      { match: DL_URL("1"), respond: () => { firstFetched(); return new Response(firstBody); } },
      { match: DL_URL("2"), body: usdBody() },
    ]);
    const first = callDetail(db, "usdt-tether", "1");
    await firstStarted;
    const second = callDetail(db, "usdc-circle", "2");
    try {
      await Promise.resolve();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      finishBody();
      await Promise.all([first, second]);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("expires queued requests without fetching or recording a provider failure and removes the waiter", async () => {
    vi.useFakeTimers();
    const db = mockD1([
      { match: "SELECT", rows: [] },
      { match: "INSERT", rows: [], delayMs: 2 * DETAIL_UPSTREAM_TIMEOUT_MS },
    ]);
    const fetch = mockFetch([
      { match: DL_URL("1"), body: usdBody() },
      { match: DL_URL("118"), body: usdBody() },
    ]);
    const first = callDetail(db, "usdt-tether", "1");
    // The provider body is complete, but the first operation still holds its allocation while its circuit write awaits D1.
    await vi.advanceTimersByTimeAsync(0);
    const detail = makeDetailHelpers();
    const queued = callDetail(db, "usdc-circle", "2", detail);
    try {
      await vi.advanceTimersByTimeAsync(DETAIL_UPSTREAM_TIMEOUT_MS);
      expect((await queued).status).toBe(503);
      expect(detail.trySupplyHistoryFallback).toHaveBeenCalledWith("defillama-detail-admission-timeout");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(detailCircuitWrites(db)).toEqual([expect.objectContaining({ state: "closed", consecutiveFailures: 0 })]);
    } finally {
      await vi.advanceTimersByTimeAsync(DETAIL_UPSTREAM_TIMEOUT_MS);
      await first;
    }
    const next = callDetail(db, "gho-aave", "118");
    await vi.advanceTimersByTimeAsync(2 * DETAIL_UPSTREAM_TIMEOUT_MS);
    expect((await next).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

const detailFixtures = createLatestSchemaFixtureTracker();

function expectCircuitClosed(sqlite: DatabaseSync) {
  const row = sqlite
    .prepare("SELECT value FROM cache WHERE key = ?")
    .get(`circuit:${CIRCUIT_SOURCE.DL_STABLECOIN_DETAIL}`) as { value?: string } | undefined;
  const record = row?.value ? JSON.parse(row.value) as { state: string; consecutiveFailures: number } : null;
  expect({ state: record?.state ?? "closed", consecutiveFailures: record?.consecutiveFailures ?? 0 })
    .toEqual({ state: "closed", consecutiveFailures: 0 });
}

describe("DefiLlama detail source circuit attribution", () => {
  afterEach(() => {
    detailFixtures.closeAll();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not report a source-wide provider outage when the local supply-history read fails", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { sqlite } = detailFixtures.open();
    // Local supply_history reads fail with a transient D1 overload; the provider succeeded.
    let failNextSupplyHistoryRead = false;
    const db = createSqliteD1(sqlite, {
      onAll(sql) {
        if (!failNextSupplyHistoryRead || !sql.includes("FROM supply_history")) return;
        failNextSupplyHistoryRead = false;
        throw new Error("D1_ERROR: D1 DB is overloaded");
      },
    });
    const providerBody = { price: 1, tokens: [{ date: now - 5 * DAY_SECONDS, totalCirculatingUSD: { peggedUSD: 118_000_000_000 } }] };
    const fetch = mockFetch([{
      match: DL_URL("1"),
      respond: () => {
        failNextSupplyHistoryRead = true;
        return new Response(JSON.stringify(providerBody), { headers: { "Content-Type": "application/json" } });
      },
    }]);

    for (let attempt = 0; attempt < CIRCUIT_OPEN_THRESHOLD; attempt += 1) {
      await callDetail(db, "usdt-tether", "1", createDetailResponseHelpers({
        db, stablecoinId: "usdt-tether", pegType: "peggedUSD", cached: null,
        execCtx: { waitUntil: (promise: Promise<unknown>) => { void promise; } } as unknown as ExecutionContext,
      }), { flags: { pegCurrency: "USD" } });
    }
    expect(failNextSupplyHistoryRead).toBe(false);
    fetch.assertAllRoutesUsed();
    expectCircuitClosed(sqlite);
  });

  it("does not open the source-wide circuit for a parsed 200 with no history", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { db, sqlite } = detailFixtures.open();
    const pendingWrites: Promise<unknown>[] = [];
    const execCtx = { waitUntil: (promise: Promise<unknown>) => { pendingWrites.push(promise); } } as unknown as ExecutionContext;
    const helpersFor = (stablecoinId: string) => createDetailResponseHelpers({ db, stablecoinId, pegType: "peggedUSD", cached: null, execCtx });
    mockFetch([
      { match: DL_URL("1"), body: { tokens: [] } },
      { match: DL_URL("118"), body: usdBody(now) },
    ], { strictUrl: true });

    for (let attempt = 0; attempt < CIRCUIT_OPEN_THRESHOLD; attempt += 1) {
      expect((await callDetail(db, "usdt-tether", "1", helpersFor("usdt-tether"))).status).toBe(502);
    }
    expectCircuitClosed(sqlite);

    const healthy = await callDetail(db, "gho-aave", "118", helpersFor("gho-aave"));
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toMatchObject({ tokens: [{ date: now, circulating: { peggedUSD: 100 }, totalCirculating: { peggedUSD: 100 } }] });
    await Promise.all(pendingWrites);
  });
});
