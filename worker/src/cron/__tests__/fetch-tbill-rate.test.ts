import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bcbFixtures from "./fixtures/bcb-selic.json";
import { RISK_FREE_RATE_FALLBACK } from "../../lib/yield-config/policy";
import { mockCircuitOutcomeRecord, mockFetchRetry } from "../../test-helpers/cron";
import {
  BOE_SONIA_COMPOUNDED_INDEX_CSV_SNIPPET,
  CBRT_TLREF_JSON_SNIPPET,
  installCacheByKey,
  installBenchmarkFetch,
  makeBenchmarkCacheEntry as cacheEntry,
  makeCacheRow,
  makeNewCurrencyFetchRoutes,
  makeRiskFreeRatesCacheRow,
  makeTbillFetchRoutes,
  makeUnavailableTbillFetchRoutes,
  TREASURY_XML_SNIPPET,
  type BenchmarkFetchRoutes,
} from "./rates-cron.test-support";
import { YIELD_BENCHMARK_KEY_VALUES, type YieldBenchmarkKey, type YieldBenchmarkRegistry } from "@shared/types/yield";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { DatabaseSync } from "node:sqlite";
import type * as DbCache from "../../lib/db-cache";

vi.mock("../../lib/fetch-retry", () => mockFetchRetry({ fetchWithRetry: vi.fn(), passthroughNonResponse: true }));

vi.mock("../../lib/db-cache", async (importOriginal) => ({
  ...await importOriginal<typeof DbCache>(),
  getCache: vi.fn(),
}));

vi.mock("../../lib/cron-logger", () => ({
  logCronEvent: vi.fn(async (_db: D1Database, event: Record<string, unknown>) => ({
    event: "cron_event",
    severity: "info",
    recordedAt: 1774479600,
    ...event,
  })),
  recordCronFailure: vi.fn(),
}));

vi.mock("../../lib/circuit-breaker", () => ({
  shouldAttemptFetch: vi.fn(),
  recordOutcome: vi.fn(),
}));

import { fetchTbillRate } from "../fetch-tbill-rate";
import { parseBanxicoSeries } from "../tbill-sources/banxico";
import { parseBcbSelicSeries, parseBcbSelicAnnualizedSeries } from "../tbill-sources/bcb";
import { parseBoeSoniaCompoundedIndexCsv, tryBoeSoniaCompoundedIndex } from "../tbill-sources/boe";
import { parseBojCallRateJson } from "../tbill-sources/boj";
import { parseBocValetSeries } from "../tbill-sources/boc";
import { parseCbrKeyRateXml } from "../tbill-sources/cbr";
import { parseCbrtEvdsSeries } from "../tbill-sources/cbrt";
import { parseEcbCompoundedEstrCsv } from "../tbill-sources/ecb";
import { parseFredLatest, tryAlfredSoniaCompoundedIndex, tryFredCsv, tryFredSoniaCompoundedIndex } from "../tbill-sources/fred";
import { parseNyFedEffrJson, tryNyFedEffr } from "../tbill-sources/nyfed";
import { parseRbaF1MoneyMarketCsv } from "../tbill-sources/rba";
import { parseSixSar3mcCsv, trySixSar3mcCsv } from "../tbill-sources/six";
import { parseTreasuryYieldXml } from "../tbill-sources/treasury";
import { FRED_EFFR_CSV_URL } from "../tbill-sources/shared";

import { type ParsedYieldBenchmarkMeta, buildHardcodedUsdBenchmark, getBenchmarkKeyForPegCurrency, resolveBenchmarkForStablecoin, toYieldBenchmarkRegistry, withYieldBenchmarkStaticMeta } from "../../lib/yield-config/benchmarks";
import { classifyYieldBenchmarkFreshness, YIELD_BENCHMARK_RECORD_MAX_AGE_SEC } from "@shared/lib/yield-benchmark-freshness";
import { loadRiskFreeRateRegistryWithState } from "../yield-sync/state";
import { GBP_RETAINED_FALLBACK_STREAK_CACHE_KEY as GBP_MARKER, USD_FRESH_STREAK_CACHE_KEY as USD_MARKER } from "../yield-sync/benchmark-monitor";
import { BENCHMARK_RESOLUTION_POLICIES } from "../tbill-sources/providers";
import { buildFailedBenchmarkResponseDiagnostics } from "../tbill-sources/metadata";
import { compactCronMetadataForPersistence } from "../../lib/cron-metadata-persistence";
import { fetchWithRetry } from "../../lib/fetch-retry";
import { getCache } from "../../lib/db-cache";
import { logCronEvent } from "../../lib/cron-logger";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import { runBcbSelicRelay } from "../../../scripts/relay-bcb-selic";
import { classifyBcbSelicObservation } from "../tbill-sources/bcb";

// ALFRED graph CSV uses the same observation shape with a date-stamped series column.
const ALFRED_SONIA_COMPOUNDED_INDEX_CSV_SNIPPET = "observation_date,IUDZOS2_20260625\n2026-03-26,100\n2026-06-24,101\n";

const estrRow = (date: string, rate: string) =>
  `EST.B.EU000A2QQF32.CR,B,EU000A2QQF32,CR,${date},${rate},A,F,,,,,P1D,,,,"ESA 2010 Sectors: S.121, S.122, S.123, S.124, S.125, S.126, S.127, S.128, S.129",,5,,,,,V,"Compounded euro short-term average rate, 3 months tenor","Compounded euro short-term average rate, 3 months tenor",,PC,0`;
const ECB_ESTR_3M_CSV_SNIPPET = `KEY,FREQ,BENCHMARK_ITEM,DATA_TYPE_EST,TIME_PERIOD,OBS_VALUE,OBS_STATUS,CONF_STATUS,PRE_BREAK_VALUE,COMMENT_OBS,CALCUL_START_DATE,CALCUL_END_DATE,TIME_FORMAT,BREAKS,COMMENT_TS,COMPILING_ORG,COVERAGE,DATA_COMP,DECIMALS,DISS_ORG,PUBL_ECB,PUBL_MU,PUBL_PUBLIC,TIME_PER_COLLECT,TITLE,TITLE_COMPL,UNIT_INDEX_BASE,UNIT_MEASURE,UNIT_MULT
${estrRow("2026-03-25", "1.93576")}
${estrRow("2026-03-26", "1.9358")}
`;

const SIX_SAR3MC_CSV_SNIPPET = `date;end_date;start_date;symbol;value;day_count;dcc
25.03.2026;26.03.2026;24.12.2025;SAR3MC;-0.0539;92;360
24.03.2026;25.03.2026;24.12.2025;SAR3MC;-0.0539;91;360
23.03.2026;24.03.2026;24.12.2025;SAR3MC;-0.0540;90;360
`;

const ECB_HOST = "data-api.ecb.europa.eu";
const BCB_HOST = "api.bcb.gov.br";
const NY_FED_HOST = "markets.newyorkfed.org";
const TREASURY_HOST = "home.treasury.gov";
const FRED_USD = "fred-dgs3mo";
const SGS1178 = "bcb-selic-1178";
// Fresh rows relative to FROZEN_NOW keep the five-day observation guard active.
const FRED_DATE = "2026-06-24";
const FRESH_FEEDS: BenchmarkFetchRoutes = {
  "id=DGS3MO": new Response(`DATE,DGS3MO\n${FRED_DATE},3.72\n`, { status: 200 }),
  "id=DFF": new Response(`DATE,DFF\n${FRED_DATE},4.33\n`, { status: 200 }),
  [NY_FED_HOST]: Response.json({
    refRates: [{ type: "EFFR", effectiveDate: FRED_DATE, percentRate: 4.33 }],
  }),
  [BCB_HOST]: Response.json(bcbFixtures.daily),
};

const cacheMock = vi.mocked(getCache);
const circuitMock = vi.mocked(shouldAttemptFetch);
const fetchMock = vi.mocked(fetchWithRetry);

function feedFixture(routes: typeof makeTbillFetchRoutes) {
  return (overrides: BenchmarkFetchRoutes = {}, calls?: string[]) => {
    installBenchmarkFetch(fetchMock, routes({ ...FRESH_FEEDS, ...overrides }), calls);
  };
}

const mockFeeds = feedFixture(makeTbillFetchRoutes);
const mockCurrencies = feedFixture(makeNewCurrencyFetchRoutes);

function mockOutage(calls?: string[]) {
  installBenchmarkFetch(fetchMock, makeUnavailableTbillFetchRoutes(), calls);
}

/** Banxico requires a token; pass via env. */
const BANXICO_TEST_ENV = { BANXICO_TOKEN: "test-token" } as const;
const runDaily = () => fetchTbillRate(db, undefined, BANXICO_TEST_ENV);
function runMetadata(result: { metadata?: string }) {
  return JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
}
async function runWithMeta() {
  const result = await runDaily();
  return { result, metadata: runMetadata(result) };
}

const GBP_STREAK_KEY = "fetch-tbill-rate:gbp-retained-fallback-streak";

// Freeze Date so fixture age cannot silently reroute the SONIA fallback.
const FROZEN_NOW = new Date("2026-06-25T12:00:00Z");
const FROZEN_SEC = FROZEN_NOW.getTime() / 1000;
const fixtures = createLatestSchemaFixtureTracker();
let db: D1Database;
let sqlite: DatabaseSync;

function readCache<T = Record<string, unknown>>(key: string) {
  const row = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key);
  expect(row).toBeDefined();
  return JSON.parse(String(row?.value)) as T;
}

function freezeClock() {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FROZEN_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** The latest-schema fixture only the fetchTbillRate suites need; parser and
 * resolution suites stay free of the per-run migration replay. */
function useRatesDb() {
  freezeClock();
  beforeEach(() => {
    ({ db, sqlite } = fixtures.open());
  });
  afterEach(() => {
    fixtures.closeAll();
  });
}

function resetFetch() {
  fetchMock.mockReset();
  cacheMock.mockReset().mockResolvedValue(null);
  circuitMock.mockReset().mockResolvedValue(true);
  vi.mocked(recordOutcome).mockReset().mockResolvedValue(mockCircuitOutcomeRecord());
  vi.mocked(logCronEvent).mockClear();
}

function seedRegistry(entries: Record<string, unknown>, updatedAt: number) {
  seedCache({ risk_free_rates: makeRiskFreeRatesCacheRow(entries, updatedAt) });
}

function expectRequested(calls: string[], part: string, requested: boolean) {
  expect(calls.some((url) => url.includes(part))).toBe(requested);
}

function expectRequestCount(calls: string[], part: string, count: number) {
  expect(calls.filter((url) => url.includes(part))).toHaveLength(count);
}

function trackRequests(overrides: BenchmarkFetchRoutes = {}, install = mockFeeds) {
  const calls: string[] = [];
  install(overrides, calls);
  return calls;
}

async function useSqliteCache() {
  const cache = await vi.importActual<typeof DbCache>("../../lib/db-cache");
  cacheMock.mockImplementation(cache.getCache);
  return cache;
}

async function expectRun(status: "ok" | "degraded") {
  const { result, metadata } = await runWithMeta();
  expect(result.status).toBe(status);
  return metadata;
}

const FRED_SONIA = "fred-sonia-compounded-index";
const ALFRED_SONIA = "alfred-sonia-compounded-index";
const GBP_RETAINED = "gbp-sonia-compounded-index-failed-retained";
const FRED_URL = "fred.stlouisfed.org/graph/fredgraph.csv?id=IUDZOS2";
const ALFRED_URL = "alfred.stlouisfed.org/graph/alfredgraph.csv?id=IUDZOS2";

function soniaFailures(future: boolean) {
  return [FRED_SONIA, ALFRED_SONIA].map(provider =>
    expect.objectContaining(future
      ? { provider, parsed: true, failure: "future-record", recordDate: "2099-04-01" }
      : { provider, parsed: false, failure: "transport-failed", recordDate: null }));
}

function mockSoniaOutage() {
  mockFeeds({
    [FRED_URL]: null,
    [ALFRED_URL]: null,
    "bankofengland.co.uk": null,
  });
}

function expectGbpEvent(event: string, severity: string, fields: object) {
  expect(logCronEvent).toHaveBeenCalledWith(db, expect.objectContaining({
    job: "fetch-tbill-rate", eventType: "gbp-retained-fallback-" + event, severity, metadata: expect.objectContaining(fields),
  }));
}

function retainedGbp(consecutiveRetainedRuns: number, lastRetainedAt: number, lastAlertedAt: number) {
  return makeCacheRow({
    consecutiveRetainedRuns, firstRetainedAt: 1774479600, lastRetainedAt, lastAlertedAt,
    lastFallbackMode: GBP_RETAINED,
    lastMarketSource: FRED_SONIA,
    lastMarketRecordDate: "2026-03-25", lastMarketFetchedAt: 1774479600,
  }, lastRetainedAt);
}

const euroEntry = (fetchedAt: number) =>
  cacheEntry({ key: "EUR", rate: 1.94, recordDate: FRED_DATE, fetchedAt, source: "ecb-estr-3m" });
const usdEntry = (fetchedAt: number, recordDate = FRED_DATE) =>
  cacheEntry({ key: "USD", rate: 3.91, recordDate, fetchedAt, source: FRED_USD });

function failureModes(retained: boolean, usdRetained = retained) {
  return [
    "usd:all-sources-failed",
    "usd_effr:usd-effr-sources-failed",
    "eur:ecb-failed",
    "chf:six-saron-failed",
    "gbp:gbp-sonia-compounded-index-failed",
    "jpy:jpy-call-rate-failed",
    "mxn:banxico-cetes-failed",
    "brl:bcb-selic-failed",
    "aud:aud-cash-rate-failed",
    "cad:boc-corra-failed",
    "rub:cbr-key-rate-failed",
    "try:cbrt-tlref-failed",
  ]
    .map((reason, i) => reason + ((i ? retained : usdRetained) ? "-retained" : "")).join(",");
}

const EMPTY_NON_USD_BENCHMARKS = {
  EUR: null, CHF: null, GBP: null, JPY: null, BRL: null, AUD: null, CAD: null, RUB: null, TRY: null, SGD: null,
};

const priorUsd = { key: "USD", rate: 3.72, recordDate: "2026-03-02", fetchedAt: 1773100800, source: FRED_USD };
const savedRates = () => readCache<{ benchmarks: YieldBenchmarkRegistry }>("risk_free_rates").benchmarks;

const generation = () => readCache("risk_free_rates").generationId;
const usdCache = () => readCache<ParsedYieldBenchmarkMeta>("risk_free_rate");
const expectUsd = (fields: object) => expect(usdCache()).toMatchObject(fields);
const expectGbpStreak = (fields: object) => expect(readCache(GBP_STREAK_KEY)).toMatchObject(fields);
const expectRate = (key: YieldBenchmarkKey, fields: object) => expect(savedRates()[key]).toMatchObject(fields);
const expectOutcome = (key: YieldBenchmarkKey, ok: boolean) => expect(recordOutcome).toHaveBeenCalledWith(db, "TREASURY_RATES:" + key, ok);

async function reloadWrittenRates() {
  seedCache({ risk_free_rates: makeCacheRow(readCache("risk_free_rates"), FROZEN_SEC) });
  const loaded = await loadRiskFreeRateRegistryWithState(db);
  expect(loaded.cacheState).toBe("valid");
  return loaded;
}

const seedCache = (rows: Parameters<typeof installCacheByKey>[1]) =>
  installCacheByKey(cacheMock, rows);

describe("fetchTbillRate", () => {
  useRatesDb();

  function seedUsd() {
    seedCache({ risk_free_rate: makeCacheRow({
      rate: 3.72, recordDate: "2026-03-07", fetchedAt: 1773100800,
      source: FRED_USD, isFallback: false, fallbackMode: null,
    }, 1773100800) });
  }

  function mockUsdRate(rate: string, recordDate = FRED_DATE) {
    mockFeeds({
      "id=DGS3MO": new Response(`DATE,DGS3MO\n${recordDate},${rate}\n`),
      [TREASURY_HOST]: new Response(TREASURY_XML_SNIPPET.replaceAll("3.71", rate).replaceAll("3.72", rate)),
    });
  }

  function reuseCache() {
    const read = (key: string) => {
      const row = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(key) as
        | { value: string; updated_at: number }
        | undefined;
      expect(row).toBeDefined();
      return { value: row!.value, updatedAt: row!.updated_at };
    };
    seedCache({
      risk_free_rate: read("risk_free_rate"),
      risk_free_rates: read("risk_free_rates"),
    });
  }

  function gbpCache() {
    return makeRiskFreeRatesCacheRow({
      USD: cacheEntry({ ...priorUsd, label: "USD 3M T-Bill" }),
      GBP: cacheEntry({
        key: "GBP",
        label: "GBP 3M compounded SONIA",
        rate: 4.05,
        recordDate: "2026-03-25",
        source: FRED_SONIA,
      }),
    }, 1774479600);
  }

  beforeEach(resetFetch);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns degraded when circuit is already open", async () => {
    circuitMock.mockResolvedValue(false);
    const calls = trackRequests();

    const metadata = await expectRun("degraded");
    expect(metadata.fallbackMode).toContain("usd:circuit-open");
    expect(metadata.failedBenchmarkResponseAttempts).toEqual(expect.arrayContaining(YIELD_BENCHMARK_KEY_VALUES
      .filter(key => key !== "SGD").map(key => ({ key, failureMode: "circuit-open", attempts: [] }))));

    expect(metadata.eurSource).toBeNull();
    expect(metadata.usdEffrSource).toBeNull();
    expectUsd({ rate: RISK_FREE_RATE_FALLBACK, source: "hardcoded-fallback", fallbackMode: "circuit-open",
      isFallback: true });
    expectRequested(calls, "id=DGS3MO", false);
    expectRequested(calls, "treasury.gov", false);
    expectRequested(calls, ECB_HOST, false);
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it("returns ok from benchmark feeds", async () => {
    mockFeeds();

    const { result, metadata } = await runWithMeta();
    const requests = fetchMock.mock.calls;
    const requestOptions = (part: string) => {
      const request = requests.find(([url]) => String(url).includes(part));
      expect(request, part).toBeDefined();
      return request![1];
    };
    for (const publisher of ["id=DGS3MO", "rba.gov.au"]) {
      expect(new Headers(requestOptions(publisher)?.headers).get("User-Agent"))
        .toBe("Pharos/1.0 (+https://pharos.watch)");
    }
    expect(new Headers(requestOptions("banxico.org.mx")?.headers).get("Bmx-Token")).toBe("test-token");
    expect(requestOptions("DailyInfoWebServ")?.method).toBe("POST");
    expect(String(requestOptions("DailyInfoWebServ")?.body)).toContain("KeyRateXML");
    expect(requestOptions("evds3.tcmb.gov.tr/igmevdsms-dis/fe")?.method).toBe("POST");
    expect(JSON.parse(String(requestOptions("evds3.tcmb.gov.tr/igmevdsms-dis/fe")?.body)))
      .toMatchObject({ series: "TP.BISTTLREF.ORAN" });
    expect(new Headers(requestOptions("report-download")?.headers).get("Authorization")).toBeNull();
    const urls = requests.map(([url]) => String(url));
    for (const fallback of ["id=DFF", "alfred.stlouisfed.org", "bankofengland.co.uk", TREASURY_HOST, "oauth/token"]) {
      expect(urls.filter((url) => url.includes(fallback))).toEqual([]);
    }

    expect(result.status).toBe("ok");
    expect(metadata).toMatchObject({
      fallbackMode: null, usdSource: FRED_USD,
      usdRate: 3.72, usdEffrSource: "nyfed-effr",
      usdEffrRate: 4.33, eurSource: "ecb-estr-3m",
      eurRate: 1.9358, chfSource: "six-sar3mc",
      chfRate: -0.0539, gbpSource: FRED_SONIA,
      gbpResponseAttemptCount: 1, jpySource: "boj-call-rate",
      jpyRate: 0.1, audSource: "rba-cash-rate-target",
      audRate: 4.3, mxnSource: "banxico-cetes-28d",
      mxnRate: 10.45, brlSource: "bcb-selic",
      cadSource: "boc-valet-v39078", cadRate: 4.75,
      rubSource: "cbr-key-rate", rubRate: 14.5,
      trySource: "cbrt-evds-tlref", tryRate: 40,
    });
    expect(metadata.gbpRate).toBeCloseTo(4.05556, 5);
    expect(metadata.gbpResponseAttempts).toEqual([
      expect.objectContaining({
        provider: FRED_SONIA,
        status: 200,
        parsed: true,
        failure: null,
      }),
    ]);
    expect(metadata.brlRate).toBeCloseTo(13.638253562615565, 12);
    expectOutcome("USD", true);
    expectUsd({ rate: 3.72, source: FRED_USD, fallbackMode: null, isFallback: false,
      recordDate: FRED_DATE });
    for (const [key, rate, source] of [["USD_EFFR", 4.33, "nyfed-effr"], ["TRY", 40, "cbrt-evds-tlref"]] as const) {
      expectRate(key, { key, rate, source, isFallback: false, fallbackMode: null });
    }
    expect(Object.keys(savedRates())).toEqual([...YIELD_BENCHMARK_KEY_VALUES]);
    expectRate("AUD", { rate: 4.3, source: "rba-cash-rate-target", label: "AUD cash-rate target",
      isProxy: false, isFallback: false, fallbackMode: null });
  });

  it.each([
    ["4.35", 4.35, "rba-cash-rate-target", "AUD cash-rate target", false],
    ["", 4.36, "rba-interbank-overnight", "AUD interbank overnight (cash-rate proxy)", true],
  ] as const)("persists and publicly projects RBA target '%s' with its consumed series", async (target, rate, source, label, isProxy) => {
    mockFeeds({
      "rba.gov.au/statistics/tables/csv/f1-data.csv": new Response(
        `23-Jun-2026,4.35,,4.36\n24-Jun-2026,${target},,4.36\n`, { status: 200 },
      ),
    });
    const metadata = await expectRun("ok");
    expect(metadata).toMatchObject({ audSource: source, audRate: rate, fallbackMode: null });
    const expected = {
      key: "AUD", rate, recordDate: "2026-06-24", source, label,
      isProxy, isFallback: isProxy, fallbackMode: isProxy ? "aud-interbank-overnight-proxy" : null,
      lastMarketRate: rate, lastMarketSource: source,
    };
    expectRate("AUD", expected);
    const loaded = await reloadWrittenRates();
    expect(toYieldBenchmarkRegistry(loaded.registry).AUD).toMatchObject(expected);
    const previous = savedRates().AUD!;
    reuseCache();
    vi.setSystemTime(FROZEN_NOW.getTime() + 3600_000);
    mockFeeds({ "rba.gov.au/statistics/tables/csv/f1-data.csv": null });
    const failed = await runDaily();
    const failedMeta = runMetadata(failed);
    expect(failed.status).toBe("degraded");
    expect(failedMeta.fallbackMode).toBe("aud:aud-cash-rate-failed-retained");
    expect(failedMeta.resolvedBenchmarkKeys).not.toContain("AUD");
    expectRate("AUD", { rate, recordDate: previous.recordDate,
      fetchedAt: previous.fetchedAt, fallbackMode: "aud-cash-rate-failed-retained" });
  });

  it("fetches every benchmark descriptor on each daily run", async () => {
    const calls = trackRequests();

    await runDaily();
    await runDaily();

    expectRequestCount(calls, ECB_HOST, 2);
    expectRequestCount(calls, "id=DGS3MO", 2);
    expectRequestCount(calls, "report-download", 2);
    const circuitOutcomes = vi.mocked(recordOutcome).mock.calls.map(([, key]) => key);
    for (const key of YIELD_BENCHMARK_KEY_VALUES.filter((key) => key !== "SGD")) {
      expect(circuitOutcomes.filter((circuitKey) => circuitKey === `TREASURY_RATES:${key}`)).toHaveLength(2);
    }
  });

  it("isolates an open descriptor circuit from the other descriptors", async () => {
    const calls = trackRequests();
    circuitMock.mockImplementation(
      async (_db, source) => source !== "TREASURY_RATES:EUR",
    );

    const result = await runDaily();

    expect(result.status).toBe("degraded");
    expectRequestCount(calls, ECB_HOST, 0);
    expectRequestCount(calls, "report-download", 1);
    expectOutcome("CHF", true);
  });

  it.each([
    ["unreachable", null, "2026-06-24", null],
    ["stale", "observation_date,IUDZOS2\n2000-01-01,100\n2000-04-01,101\n", "2026-06-24", "2000-04-01"],
    ["frozen 36 days", "observation_date,IUDZOS2\n2026-02-15,100\n2026-05-20,101\n", "2026-06-23", "2026-05-20"],
  ] as const)("falls through %s FRED SONIA evidence to current ALFRED", async (_kind, fredCsv, recordDate, staleDate) => {
    mockFeeds({
      [FRED_URL]: fredCsv == null ? null : new Response(fredCsv),
      [ALFRED_URL]: (_url, opts) => {
        expect((opts?.headers as Record<string, string> | undefined)?.["User-Agent"])
          .toBe("Pharos/1.0 (+https://pharos.watch)");
        return new Response(recordDate === "2026-06-24" ? ALFRED_SONIA_COMPOUNDED_INDEX_CSV_SNIPPET
          : "observation_date,IUDZOS2_20260623\n2026-03-25,100\n2026-06-23,101\n");
      },
    });
    const metadata = await expectRun("ok");
    expect(metadata).toMatchObject({ gbpSource: ALFRED_SONIA, gbpRecordDate: recordDate,
      gbpResponseResolvedProvider: ALFRED_SONIA, fallbackMode: null });
    expect(metadata.gbpRate).toBeCloseTo(4.05556, 5);
    expect(metadata.gbpResponseAttempts).toEqual([
      expect.objectContaining({ provider: FRED_SONIA, status: fredCsv == null ? null : 200,
        parsed: fredCsv != null, failure: fredCsv == null ? "transport-failed" : "stale-record", recordDate: staleDate }),
      expect.objectContaining({ provider: ALFRED_SONIA, status: 200, parsed: true, failure: null }),
    ]);
    expectRate("GBP", { source: ALFRED_SONIA, recordDate,
      isFallback: false, fallbackMode: null });
    // The persisted print must satisfy the consumer's shared GBP bound.
    const loaded = await reloadWrittenRates();
    const gbp = loaded.registry.GBP!;
    expect(classifyYieldBenchmarkFreshness(gbp, {
      recordDate: gbp.recordDate, maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.GBP,
      nowSec: FROZEN_SEC,
    })).toBe("healthy");
  });

  it.each([false, true])("falls back to BoE when St. Louis Fed SONIA is unavailable (future=%s)", async (future) => {
    mockFeeds({
      [FRED_URL]: future
        ? new Response("observation_date,IUDZOS2\n2099-01-01,100\n2099-04-01,101\n") : null,
      [ALFRED_URL]: future
        ? new Response("observation_date,IUDZOS2_20990401\n2099-01-01,100\n2099-04-01,101\n") : null,
      "bankofengland.co.uk": new Response(BOE_SONIA_COMPOUNDED_INDEX_CSV_SNIPPET),
    });
    const metadata = await expectRun("ok");
    expect(metadata).toMatchObject({ gbpSource: "boe-sonia-compounded-index", gbpRecordDate: "2026-06-24" });
    expect(metadata.gbpRate).toBeCloseTo(4.05556, 5);
    expect(metadata.gbpResponseAttempts).toEqual([
      ...soniaFailures(future),
      expect.objectContaining({ provider: "boe-sonia-compounded-index", parsed: true, failure: null }),
    ]);
  });

  async function runRetainedGbp(streak?: ReturnType<typeof retainedGbp>) {
    mockSoniaOutage();
    seedCache({ risk_free_rates: gbpCache(), ...(streak ? { [GBP_STREAK_KEY]: streak } : {}) });
    return expectRun("degraded");
  }

  it("surfaces a retained GBP SONIA fallback as structured metadata", async () => {
    const metadata = await runRetainedGbp();
    expect(metadata).toMatchObject({
      fallbackMode: "gbp:gbp-sonia-compounded-index-failed-retained",
      gbpSource: FRED_SONIA, gbpRate: 4.05, gbpRetainedFallbackActive: true,
      gbpRetainedFallbackStreak: 1, gbpRetainedFallbackEventThreshold: 2,
      gbpResponseResolvedProvider: null, fallbackBenchmarkCount: 1, retainedFallbackBenchmarkCount: 1,
    });
    expect(metadata.gbpResponseAttempts).toEqual([
      ...soniaFailures(false),
      expect.objectContaining({ provider: "boe-sonia-compounded-index", failure: "transport-failed" }),
    ]);
    expect(metadata.retainedFallbackBenchmarks).toEqual([
      expect.objectContaining({ key: "GBP", source: FRED_SONIA, fallbackMode: GBP_RETAINED, retained: true }),
    ]);
    expectGbpStreak({ consecutiveRetainedRuns: 1, lastFallbackMode: GBP_RETAINED, lastMarketSource: FRED_SONIA, lastMarketRecordDate: "2026-03-25" });
    expect(logCronEvent).not.toHaveBeenCalled();
  });

  it("logs a structured warning when the retained GBP SONIA fallback repeats", async () => {
    const metadata = await runRetainedGbp(retainedGbp(1, 1774479600, Math.floor(Date.now() / 1000) - 3600));
    expect(metadata).toMatchObject({ gbpRetainedFallbackActive: true, gbpRetainedFallbackStreak: 2, gbpRetainedFallbackEventThreshold: 2 });
    expectGbpStreak({ consecutiveRetainedRuns: 2, firstRetainedAt: 1774479600, lastFallbackMode: GBP_RETAINED, lastMarketSource: FRED_SONIA });
    expectGbpEvent("repeated", "warning", { consecutiveRetainedRuns: 2, threshold: 2,
      fallbackMode: GBP_RETAINED, lastMarketSource: FRED_SONIA, lastMarketRecordDate: "2026-03-25" });
  });

  it("resets the retained GBP SONIA fallback monitor after source recovery", async () => {
    mockFeeds();
    seedCache({ [GBP_STREAK_KEY]: retainedGbp(2, 1774566000, 1774566000) });
    const metadata = await expectRun("ok");
    expect(metadata).toMatchObject({
      gbpRetainedFallbackActive: false, gbpRetainedFallbackStreak: 0,
      gbpRetainedFallbackRecoveredAt: expect.any(Number), gbpFreshPublicationStreak: 1, gbpFreshPublicationVerifiedTwice: false,
    });
    expectGbpStreak({ consecutiveRetainedRuns: 0, recoveredSource: FRED_SONIA });
    expectGbpEvent("recovered", "info", { previousConsecutiveRetainedRuns: 2, recoveredSource: FRED_SONIA, lastFallbackMode: GBP_RETAINED });
  });

  it("verifies GBP delivery after two consecutive fresh publications", async () => {
    await useSqliteCache();
    mockFeeds();
    await runDaily();
    const firstGeneration = generation();
    mockFeeds();

    const { metadata } = await runWithMeta();

    expect(metadata).toMatchObject({
      gbpFreshPublicationStreak: 2,
      gbpFreshPublicationVerifiedTwice: true,
    });
    expectGbpStreak({ consecutiveFreshRuns: 2, lastFreshSource: FRED_SONIA, generationId: expect.any(String) });
    expect(generation()).not.toBe(firstGeneration);
    for (const key of ["fetch-tbill-rate:usd-fresh-streak", GBP_STREAK_KEY]) {
      expect(readCache(key)).toMatchObject({
        consecutiveFreshRuns: 2,
        generationId: generation(),
      });
    }
  });

  it("publishes with an unknown predecessor when the previous-generation read fails", async () => {
    const cache = await useSqliteCache();
    mockFeeds();
    await runDaily();
    const previousGenerationId = generation();
    let registryReads = 0;
    cacheMock.mockImplementation(async (database, key) => {
      if (key === "risk_free_rates" && ++registryReads === 2) {
        throw new Error("previous generation unavailable");
      }
      return cache.getCache(database, key);
    });
    mockFeeds();

    const result = await runDaily();
    const generationId = generation();
    expect(result.status).toBe("ok");
    expect(generationId).not.toBe(previousGenerationId);
    expect(runMetadata(result)).toMatchObject({
      generationId,
      previousGenerationId: null,
      previousGenerationUnavailableReason: "benchmark-previous-generation-read-failed",
      registryCacheWrite: "written",
      gbpFreshPublicationStreak: 1,
      gbpFreshPublicationVerifiedTwice: false,
      usdFreshPublicationStreak: 1,
      usdFreshPublicationVerifiedTwice: false,
    });
    for (const key of ["fetch-tbill-rate:usd-fresh-streak", GBP_STREAK_KEY]) {
      expect(readCache(key)).toMatchObject({ consecutiveFreshRuns: 1, generationId });
    }
    expect(usdCache().rate).toBe(savedRates().USD?.rate);
    mockFeeds();
    const recovered = await runDaily();
    expect(runMetadata(recovered)).toMatchObject({
      previousGenerationId: generationId,
      previousGenerationUnavailableReason: null,
      gbpFreshPublicationStreak: 2,
      usdFreshPublicationStreak: 2,
    });
  });

  it.each(["registry-write", "abort-before-commit", "ambiguous-uncommitted", "ambiguous-committed", "confirmed", "confirmed-aborted"] as const)(
    "keeps recovery evidence atomic with publication (%s)", async (failure) => {
      await useSqliteCache();
      mockFeeds();
      await runDaily();
      const marker = readCache(GBP_STREAK_KEY);
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(
        JSON.stringify({ ...marker, consecutiveFreshRuns: 0, consecutiveRetainedRuns: 2 }),
        GBP_STREAK_KEY,
      );
      const before = sqlite.prepare("SELECT * FROM cache ORDER BY key").all();
      const controller = new AbortController();
      let preparedWrites = 0;
      const prepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (sql.startsWith("INSERT INTO cache")) {
          preparedWrites += 1;
          if (failure === "abort-before-commit" && preparedWrites === 4) controller.abort(new Error("before commit"));
        }
        return statement;
      });
      if (failure === "registry-write") {
        sqlite.exec(`CREATE TRIGGER fail_benchmark_registry BEFORE INSERT ON cache
          WHEN NEW.key = 'risk_free_rates' BEGIN SELECT RAISE(ABORT, 'registry rejected'); END`);
      }
      const batch = db.batch.bind(db);
      const batchSpy = vi.spyOn(db, "batch");
      if (failure.startsWith("ambiguous")) {
        batchSpy.mockImplementationOnce(async (statements) => {
          if (failure === "ambiguous-committed") await batch(statements);
          throw new Error("acknowledgement lost");
        });
      }
      if (failure === "confirmed-aborted") {
        batchSpy.mockImplementationOnce(async (statements) => {
          const results = await batch(statements);
          controller.abort(new Error("after confirmed commit"));
          return results;
        });
      }
      vi.mocked(logCronEvent).mockClear();
      if (failure.startsWith("confirmed")) {
        vi.mocked(logCronEvent).mockImplementationOnce(async (_database, event) => {
          expectGbpStreak({ consecutiveRetainedRuns: 0, generationId: generation() });
          return { ...event, event: "cron_event", severity: event.severity ?? "info", recordedAt: Date.now() / 1000 };
        });
      }
      mockFeeds();
      const publication = fetchTbillRate(db, controller.signal, BANXICO_TEST_ENV);
      if (failure.startsWith("confirmed")) await expect(publication).resolves.toMatchObject({ status: "ok" });
      else await expect(publication).rejects.toThrow(
        failure === "registry-write" ? "registry rejected"
          : failure === "abort-before-commit" ? "before commit"
            : "acknowledgement lost",
      );
      if (failure === "abort-before-commit") expect(batchSpy).not.toHaveBeenCalled();
      if (failure.startsWith("confirmed") || failure === "ambiguous-committed") {
        const generationId = generation();
        expect(generationId).not.toBe(marker.generationId);
        expectGbpStreak({ generationId, consecutiveRetainedRuns: 0, consecutiveFreshRuns: 1 });
        expect(readCache("fetch-tbill-rate:usd-fresh-streak")).toMatchObject({
          generationId, consecutiveFreshRuns: 2,
        });
        expect(readCache("risk_free_rate").rate).toBe(
          savedRates().USD?.rate,
        );
      } else {
        expect(sqlite.prepare("SELECT * FROM cache ORDER BY key").all()).toEqual(before);
      }
      expect(logCronEvent).toHaveBeenCalledTimes(failure.startsWith("confirmed") ? 1 : 0);
      prepareSpy.mockRestore();
      batchSpy.mockRestore();
    },
  );

  it("does not make optional event delivery a prerequisite for committed recovery", async () => {
    mockFeeds();
    seedCache({
      [GBP_STREAK_KEY]: makeCacheRow({ consecutiveRetainedRuns: 2 }, FROZEN_SEC),
    });
    vi.mocked(logCronEvent).mockRejectedValueOnce(new Error("event unavailable"));
    await expect(runDaily()).resolves.toMatchObject({ status: "ok" });
    expectGbpStreak({ consecutiveRetainedRuns: 0, consecutiveFreshRuns: 1, generationId: generation() });
  });

  it("does not certify a fresh candidate when either monitor read fails", async () => {
    const cache = await vi.importActual<typeof DbCache>("../../lib/db-cache");
    cacheMock.mockImplementation(async (database, key) => {
      if (key.includes("streak")) throw new Error("monitor unavailable");
      return cache.getCache(database, key);
    });
    mockFeeds();
    const result = await runDaily();
    expect(runMetadata(result)).not.toHaveProperty("usdFreshPublicationVerifiedTwice");
    expect(sqlite.prepare("SELECT key FROM cache ORDER BY key").all()).toEqual([
      { key: "risk_free_rate" }, { key: "risk_free_rates" },
    ]);
    expect(logCronEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["unreachable", null], ["invalid", "DATE,DGS3MO\n2026-03-02,.\n"],
    ["drift", `DATE,DGS3MO\n${FRED_DATE},0.43\n`], ["stale", "DATE,DGS3MO\n2026-03-02,3.72\n"],
    ["future", "DATE,DGS3MO\n2099-01-01,3.72\n"],
  ] as const)("falls back to independent Treasury XML after %s FRED evidence", async (kind, csv) => {
    mockFeeds({
      "id=DGS3MO": csv == null ? null : new Response(csv, { status: 200 }),
      [TREASURY_HOST]: new Response(TREASURY_XML_SNIPPET, { status: 200 }),
    });
    if (kind === "drift") seedUsd();
    const metadata = await expectRun("ok");
    expect(metadata).toMatchObject({ usdSource: "treasury-yield-xml", usdRate: 3.72, fallbackMode: null });
    expectOutcome("USD", true);
    const expected = { rate: 3.72, source: "treasury-yield-xml", fallbackMode: null, isFallback: false, recordDate: "2026-06-24" };
    expectUsd(expected);
    expectRate("USD", expected);
    if (kind === "drift") {
      expect(String(metadata.fallbackMode)).not.toContain("usd-rate-out-of-band");
      expect(logCronEvent).toHaveBeenCalledWith(db, expect.objectContaining({ eventType: "benchmark-rate-out-of-band" }));
    }
  });

  it.each([
    ["unavailable", null], ["stale", "2026-03-01"], ["future", "2099-01-01"],
  ] as const)("falls back to FRED DFF after %s NY Fed EFFR evidence", async (_kind, recordDate) => {
    const calls = trackRequests({
      [NY_FED_HOST]: recordDate == null ? null : Response.json({
        refRates: [{ type: "EFFR", effectiveDate: recordDate, percentRate: 9.99 }],
      }),
    });
    const metadata = await expectRun("ok");
    expect(metadata).toMatchObject({ fallbackMode: null, usdEffrSource: "fred-dff", usdEffrRate: 4.33 });
    expectRequested(calls, "id=DFF", true);
    expectRate("USD_EFFR", { key: "USD_EFFR", rate: 4.33, source: "fred-dff", isFallback: false,
      fallbackMode: null, recordDate: FRED_DATE });
  });

  function expectBrlRetention(
    metadata: Record<string, unknown>, contentType: string, body: string,
    rate: number, recordDate: string, observedAt: number,
  ) {
    const json = contentType === "application/json";
    expect(metadata.reason).toBe("brl:bcb-selic-failed-retained");
    expect(metadata.brlResponseAttempts).toEqual([...["bcb-selic", SGS1178].map(provider => ({
      provider, status: 200, contentType, bodyBytes: new TextEncoder().encode(body).length, parsed: false, recordDate: null,
      failure: json ? "upstream-error" : "html-body", ...(json ? { upstreamStatus: 500 } : {}),
    })), expect.objectContaining({ provider: "bcb-selic-relay", failure: "relay-missing" })]);
    expectRate("BRL", {
      rate, recordDate, fetchedAt: observedAt, source: "bcb-selic", isFallback: true, fallbackMode: "bcb-selic-failed-retained",
      lastMarketRate: rate, lastMarketRecordDate: recordDate, lastMarketFetchedAt: observedAt, lastMarketSource: "bcb-selic" });
    expect(metadata.retainedFallbackBenchmarks).toEqual([
      expect.objectContaining({ key: "BRL", retained: true, fetchedAt: observedAt }),
    ]);
    expectOutcome("BRL", false);
  }

  it.each([
    ["ECB transport failure", "EUR", 1.94, "ecb-estr-3m", "2026-03-24", "ecb-failed-retained", "eur", [ECB_HOST], { label: "EUR 3M compounded €STR", fetchedAt: 1774393200, registryAt: 1774393200, others: { CHF: null } }],
    ["SIX transport failure", "CHF", -0.0539, "six-sar3mc", "2026-03-25", "six-saron-failed-retained", "chf", ["report-download"], { label: "CHF 3M compounded SARON", others: { EUR: null } }],
    ["both EFFR feeds fail", "USD_EFFR", 4.31, "fred-dff", "2026-03-01", "usd-effr-sources-failed-retained", "usdEffr", [NY_FED_HOST, "id=DFF"], { fetchedAt: 1773014400, others: { ...EMPTY_NON_USD_BENCHMARKS, MXN: null } }],
    ["Banxico transport failure", "MXN", 10.45, "banxico-cetes-28d", "2026-03-26", "banxico-cetes-failed-retained", "mxn", ["banxico.org.mx"], { others: EMPTY_NON_USD_BENCHMARKS }],
    ["HTTP 200 application/json", "BRL", 13.649989315282562, "bcb-selic", "2026-06-23", "bcb-selic-failed-retained", "brl", [BCB_HOST], { fetchedAt: 1782216000, registryAt: 1782216000, contentType: "application/json", body: JSON.stringify(bcbFixtures.errorEnvelope) }],
    ["HTTP 200 text/html", "BRL", 13.649989315282562, "bcb-selic", "2026-06-23", "bcb-selic-failed-retained", "brl", [BCB_HOST], { fetchedAt: 1782216000, registryAt: 1782216000, contentType: "text/html", body: bcbFixtures.html }],
  ] as const)("retains %s for %s", async (_scenario, key, rate, source, recordDate, failure, metric, failedFeeds, opts) => {
    const fetchedAt = "fetchedAt" in opts ? opts.fetchedAt : undefined;
    const registryAt = "registryAt" in opts ? opts.registryAt : 1774479600;
    if ("body" in opts) {
      mockFeeds({ [BCB_HOST]: new Response(opts.body, { status: 200, headers: { "Content-Type": opts.contentType } }) });
      seedRegistry({
        USD: cacheEntry({ key: "USD", rate: 3.72, recordDate, fetchedAt, source: FRED_USD }),
        BRL: cacheEntry({ key: "BRL", rate, recordDate, fetchedAt, source }),
      }, registryAt);
      expectBrlRetention(await expectRun("degraded"), opts.contentType, opts.body, rate, recordDate, fetchedAt!);
      return;
    }
    const usd = key === "EUR" || key === "CHF" ? { ...priorUsd, label: "USD 3M T-Bill" } : priorUsd;
    seedRegistry({
      USD: cacheEntry(usd), ...opts.others,
      [key]: cacheEntry({ key, rate, source, recordDate, fetchedAt, label: "label" in opts ? opts.label : undefined }),
    }, registryAt);
    (key === "MXN" ? mockCurrencies : mockFeeds)(Object.fromEntries(failedFeeds.map((feed) => [feed, null])));
    const metadata = await expectRun("degraded");
    expect(metadata[`${metric}Source`]).toBe(source);
    expect(metadata[`${metric}Rate`]).toBe(rate);
    const fallbackMode = `${key.toLowerCase()}:${failure}`;
    if (key === "MXN") expect(String(metadata.fallbackMode)).toContain(fallbackMode);
    else expect(metadata.fallbackMode).toBe(fallbackMode);
    if (key === "EUR") {
      expect(metadata.failedBenchmarkResponseAttempts).toEqual([{
        key, failureMode: failure,
        attempts: [expect.objectContaining({ provider: source, failure: "transport-failed", status: null })],
      }]);
    }
    if (key === "USD_EFFR") expectRate("USD_EFFR", { key, rate, source, isFallback: true, fallbackMode: failure });
  });

  it.each(["transport", "stale", "future", "html", "error", "zero", "bad-date"])(
    "tries same-instrument SGS1178 sequentially after SGS11 %s failure", async failure => {
      const primary = failure === "transport" ? null
        : failure === "html" ? new Response(bcbFixtures.html)
        : failure === "error" ? Response.json(bcbFixtures.errorEnvelope)
        : Response.json([{ data: failure === "stale" ? "19/06/2026"
          : failure === "future" ? "26/06/2026" : failure === "bad-date" ? "31/02/2026" : "24/06/2026",
          valor: failure === "zero" ? "0.00" : "0.050747" }]);
      const calls = trackRequests({
        [BCB_HOST]: url => url.includes("sgs.1178/") ? Response.json(bcbFixtures.annualized) : primary,
      });

      const metadata = await expectRun("ok");
      expect(metadata.brlSource).toBe(SGS1178);
      expect(metadata.brlRate).toBe(13.65);
      expect(metadata.brlResponseAttempts).toEqual([
        expect.objectContaining({ provider: "bcb-selic", failure: {
          transport: "transport-failed", stale: "stale-record", future: "future-record",
          html: "html-body", error: "upstream-error", zero: "parse-failed", "bad-date": "parse-failed",
        }[failure] }),
        expect.objectContaining({ provider: SGS1178, parsed: true, failure: null, recordDate: "2026-06-24" }),
      ]);
      expect(calls.filter(url => url.includes(BCB_HOST))).toEqual([
        expect.stringContaining("sgs.11/"), expect.stringContaining("sgs.1178/"),
      ]);
      for (const request of fetchMock.mock.calls.filter(([url]) => String(url).includes(BCB_HOST))) {
        expect(request[3]).toMatchObject({ maxResponseBytes: 16 * 1024 });
        expect(request[1]?.headers).toEqual({
          "User-Agent": expect.stringMatching(/^Mozilla\/5\.0 \(.+Chrome\/[\d.]+ Safari\/[\d.]+$/),
          Accept: "application/json, text/plain, */*",
          "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        });
      }
      expect(vi.mocked(recordOutcome).mock.calls.filter(([, key]) => key === "TREASURY_RATES:BRL"))
        .toEqual([[db, "TREASURY_RATES:BRL", true]]);
      expect(metadata.usdSource).toBe(FRED_USD);
      expect(metadata.eurSource).toBe("ecb-estr-3m");
      const entry = savedRates().BRL!;
      expect(entry).toMatchObject({
        key: "BRL", label: "BRL SELIC over", currency: "BRL", source: SGS1178,
        rate: 13.65, recordDate: "2026-06-24", isFallback: false, fallbackMode: null,
        lastMarketRate: 13.65, lastMarketSource: SGS1178,
        fetchedAt: FROZEN_SEC, lastMarketFetchedAt: FROZEN_SEC,
      });
    },
  );

  it.each([
    ["19/06/2026", "stale-record"], ["26/06/2026", "future-record"],
  ])("rejects SGS1178 publisher date %s without refreshing prior annualized-source clocks", async (data, failure) => {
    const observedAt = 1782216000;
    seedRegistry({
      BRL: cacheEntry({
        key: "BRL", source: SGS1178, rate: 13.65, recordDate: "2026-06-23", fetchedAt: observedAt,
      }),
    }, observedAt);
    mockFeeds({
      [BCB_HOST]: url => url.includes("sgs.1178/") ? Response.json([{ data, valor: "13.65" }]) : null,
    });
    const { metadata } = await runWithMeta();
    expect((metadata.brlResponseAttempts as unknown[])[1]).toMatchObject({ parsed: true, failure });
    expectRate("BRL", { source: SGS1178, recordDate: "2026-06-23", fetchedAt: observedAt,
      lastMarketSource: SGS1178, lastMarketRecordDate: "2026-06-23", lastMarketFetchedAt: observedAt,
      isFallback: true, fallbackMode: "bcb-selic-failed-retained" });
    expectOutcome("BRL", false);
  });

  it("gates BRL evidence on one inclusive five-day bound with the shared five-minute skew, skipping SGS1178", async () => {
    const at = (iso: string) => Date.parse(iso) / 1000;
    expect([["2026-06-20", "2026-06-25T00:00:00Z"], ["2026-06-20", "2026-06-25T00:00:01Z"], ["2026-06-26", "2026-06-25T23:55:00Z"],
      ["2026-06-26", "2026-06-25T23:54:59Z"]].map(([date, now]) => classifyBcbSelicObservation(date, at(now))))
      .toEqual([null, "stale-record", null, "future-record"]);
    vi.setSystemTime(new Date("2026-06-25T00:00:00Z"));
    const calls = trackRequests({ [BCB_HOST]: Response.json([{ data: "20/06/2026", valor: "0.050747" }]) });
    expect(runMetadata(await runDaily()).brlSource).toBe("bcb-selic");
    expectRequested(calls, "sgs.1178/", false);
  });

  const nowSec = FROZEN_SEC, relayAt = nowSec - 7200;
  const relayRow = (overrides = {}) => ({
    schemaVersion: 1, rate: 13.65, recordDate: "2026-06-24", upstreamSeries: SGS1178,
    upstreamUrl: "https://api.bcb.gov.br/dados/serie/bcdata.sgs.1178/dados/ultimos/1?formato=json",
    fetchedAtSec: relayAt, relayOrigin: "github-actions-bcb-selic-relay", workflowRunId: "42", ...overrides,
  });
  it.each([
    [relayRow(), null], [relayRow({ fetchedAtSec: nowSec + 300 }), null],
    [relayRow({ fetchedAtSec: relayAt - 46 * 3600 - 1 }), "stale-record"],
    [relayRow({ recordDate: "2026-06-19" }), "stale-record"], [relayRow({ fetchedAtSec: nowSec + 301 }), "future-record"],
    [relayRow({ rate: 0 }), "parse-failed"], [relayRow({ upstreamSeries: "bcb-cdi" }), "parse-failed"],
    [relayRow({ upstreamSeries: "bcb-selic" }), "parse-failed"], [relayRow({ x: 1 }), "parse-failed"], ["<", "parse-failed"],
  ])("admits only a valid, fresh SGS relay row; bounds direct MIME (%#)", async (row, failure) => {
    const mime = `text/${"x".repeat(200)}`;
    mockFeeds({ [BCB_HOST]: new Response(bcbFixtures.html, { headers: { "Content-Type": `${mime}; charset=utf-8` } }) });
    seedCache({
      risk_free_rates: makeRiskFreeRatesCacheRow({ BRL: cacheEntry({ key: "BRL", rate: 14.9, source: "bcb-selic" }) }, 1782216000),
      "risk_free_rate_relay:bcb_selic": makeCacheRow(row, relayAt),
    });
    const { result, metadata } = await runWithMeta();
    const attempts = metadata.brlResponseAttempts as Array<Record<string, unknown>>;
    expect(attempts.map(attempt => [attempt.failure, attempt.contentType])).toEqual([...Array(2).fill(["html-body", mime.slice(0, 100)]), [failure, null]]);
    expect([result.status, attempts[2].provider, result.metadata?.includes("<html>")]).toEqual([failure ? "degraded" : "ok", "bcb-selic-relay", false]);
    const rawFetched = typeof row === "object" ? row.fetchedAtSec : relayAt;
    const clampedFetched = Math.min(rawFetched, nowSec);
    expectRate("BRL", failure ? { rate: 14.9, fallbackMode: "bcb-selic-failed-retained" }
      : { rate: 13.65, fetchedAt: clampedFetched, lastMarketFetchedAt: clampedFetched, fallbackMode: null });
    if (failure) return;
    expect(attempts[2]).toMatchObject({ upstreamSeries: SGS1178, relayFetchedAt: rawFetched, relayWorkflowRunId: "42" });
    seedCache({ risk_free_rates: makeCacheRow(readCache("risk_free_rates"), clampedFetched) });
    const brl = (await loadRiskFreeRateRegistryWithState(db)).registry.BRL!;
    expect([brl.source, brl.ageSeconds, classifyYieldBenchmarkFreshness(brl, { recordDate: brl.recordDate, maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.BRL })]).toEqual(["bcb-selic-1178-relay", nowSec - clampedFetched, "healthy"]);
  });

  it("relays only admissible SGS into the row the Worker admits and retries transient null fetches with bounded backoff", async () => {
    const delays: number[] = [];
    const run = (recordDate: string) => runBcbSelicRelay(["--workflow-run-id", "42"], {
      client: { query: <T,>(sql: string) => sqlite.prepare(sql).all() as T[] },
      stdout: { write: () => true }, nowSec: () => relayAt,
      sleep: async (ms) => { delays.push(ms); },
      fetchers: [["bcb-selic", async () => null], [SGS1178, async () => ({ rate: 13.65, recordDate })]],
    });
    await expect(run("2026-06-10")).rejects.toThrow("bcb-selic-relay-no-admissible-observation");
    // Transient null on SGS11 retried twice ([3000, 10000]); stale SGS1178 did not retry.
    expect(delays).toEqual([3_000, 10_000]);
    delays.length = 0;
    let sgs11Calls = 0;
    await runBcbSelicRelay(["--workflow-run-id", "42"], {
      client: { query: <T,>(sql: string) => sqlite.prepare(sql).all() as T[] },
      stdout: { write: () => true }, nowSec: () => relayAt,
      sleep: async (ms) => { delays.push(ms); },
      fetchers: [["bcb-selic", async () => (++sgs11Calls < 2 ? null : { rate: 13.65, recordDate: "2026-06-24" })]],
    });
    expect([sgs11Calls, delays]).toEqual([2, [3_000]]);
    await run("2026-06-24");
    expect(sqlite.prepare("SELECT key, value, updated_at FROM cache").all())
      .toEqual([{ key: "risk_free_rate_relay:bcb_selic", value: JSON.stringify(relayRow()), updated_at: relayAt }]);
  });

  it("does not start SGS1178 or publish when the inherited deadline aborts SGS11", async () => {
    const controller = new AbortController();
    const calls = trackRequests({
      [BCB_HOST]: () => { controller.abort(new Error("slot deadline")); return null; },
    });
    await expect(fetchTbillRate(db, controller.signal, BANXICO_TEST_ENV)).rejects.toThrow("slot deadline");
    expectRequestCount(calls, BCB_HOST, 1);
    expect(vi.mocked(recordOutcome).mock.calls.some(([, key]) => key === "TREASURY_RATES:BRL")).toBe(false);
    expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([]);
  });

  it.each([false, true])("records all failed sources through compaction (retained=%s)", async retained => {
    if (retained) {
      mockFeeds();
      await runDaily();
      reuseCache();
    }
    mockOutage();

    const metadata = await expectRun("degraded");
    expect(metadata.fallbackMode).toBe(failureModes(retained));
    // Date rejections are the widest attempt rows: they alone persist a record date.
    const diagnostic = { status: 200, failure: "future-record" as const,
      contentType: "x".repeat(100), bodyBytes: 1000000, parsed: true, recordDate: FRED_DATE };
    const bounded = buildFailedBenchmarkResponseDiagnostics(YIELD_BENCHMARK_KEY_VALUES.filter(key => key !== "SGD").map(key => ({
      key, parsed: null, meta: null, failureMode: BENCHMARK_RESOLUTION_POLICIES[key].failureMode + (retained ? "-retained" : ""),
      responseDiagnostics: Array(4).fill({ ...diagnostic, provider: BENCHMARK_RESOLUTION_POLICIES[key].orderedProviders[0].source }),
    })));
    const legacy = Object.fromEntries(([
      ["gbpResponseAttempts", 3, ALFRED_SONIA], ["brlResponseAttempts", 3, "bcb-selic-relay"],
    ] as const).map(([key, count, provider]) => [key, Array(count).fill({ ...diagnostic, provider })]));
    const valid = { ...metadata, ...legacy, schedulerAttemptKey: "x".repeat(200) };
    expect(new TextEncoder().encode(JSON.stringify(valid)).length).toBeLessThanOrEqual(8192);
    const input = { ...valid, ...bounded };
    const persisted = compactCronMetadataForPersistence(JSON.stringify({ ...input, payload: "x".repeat(10000) }), undefined, "fetch-tbill-rate");
    expect(persisted.compacted).toBe(true);
    expect(persisted.persistedBytes).toBeLessThanOrEqual(8192);
    expect(JSON.parse(persisted.metadata!)).toMatchObject(bounded);
    for (const failure of bounded.failedBenchmarkResponseAttempts!) {
      expect(failure).toMatchObject({ attemptCount: 4, omittedAttemptCount: 1 });
      expect(failure.attempts).toHaveLength(3);
    }
    expect(metadata.failedBenchmarkResponseAttempts).toEqual(expect.arrayContaining(YIELD_BENCHMARK_KEY_VALUES
      .filter(key => key !== "SGD").map(key => expect.objectContaining({ key,
        attempts: expect.arrayContaining([expect.objectContaining({ failure: "transport-failed" })]),
      }))));
    expectOutcome("USD", false);
    expectUsd({ rate: retained ? 3.72 : RISK_FREE_RATE_FALLBACK,
      source: retained ? FRED_USD : "hardcoded-fallback",
      fallbackMode: retained ? "all-sources-failed-retained" : "all-sources-failed", isFallback: true });
  });

  it("rethrows abort errors instead of writing fallback benchmarks", async () => {
    fetchMock.mockRejectedValue(new DOMException("aborted", "AbortError"));

    await expect(fetchTbillRate(db, new AbortController().signal, BANXICO_TEST_ENV)).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([]);
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it.each([false, true])("retains USD market evidence across fallback days: %s", async (consecutive) => {
    mockOutage();
    seedCache({
      risk_free_rate: makeCacheRow({ rate: 3.91, recordDate: "2026-03-07", fetchedAt: 1773100800,
        source: FRED_USD, isFallback: consecutive, fallbackMode: consecutive ? "all-sources-failed-retained" : null,
        ...(consecutive ? { lastMarketRate: 3.91, lastMarketRecordDate: "2026-03-07",
          lastMarketFetchedAt: 1773100800, lastMarketSource: FRED_USD } : {}),
      }, consecutive ? 1773104400 : 1773100800),
    });

    const metadata = await expectRun("degraded");
    expect(metadata.fallbackMode).toBe(
      failureModes(false, true),
    );
    expectUsd({
      rate: 3.91,
      source: FRED_USD,
      fallbackMode: "all-sources-failed-retained",
      isFallback: true,
      recordDate: "2026-03-07",
      ...(consecutive ? { lastMarketRate: 3.91, lastMarketSource: FRED_USD } : {}),
    });
  });

  async function runUsdBandStep(status: "ok" | "degraded", rate?: string, recordDate?: string, advanceHours = 0) {
    if (advanceHours) vi.setSystemTime(FROZEN_NOW.getTime() + advanceHours * 3600_000);
    if (rate !== undefined) mockUsdRate(rate, recordDate);
    return expectRun(status);
  }

  it("keeps a level shift pending on same-date retry and confirms it on a later effective fixing", async () => {
    seedUsd();
    await runUsdBandStep("degraded", "2.4");
    expectUsd({ rate: 3.72, fallbackMode: "usd-rate-out-of-band-retained", isFallback: true,
      lastRejectedMarketRate: 2.4, lastRejectedMarketRecordDate: FRED_DATE });

    reuseCache();
    const repeated = await runUsdBandStep("degraded", undefined, undefined, 1);
    expect(repeated.benchmarkRateConfirmations).toBeUndefined();
    expectUsd({ rate: 3.72, lastRejectedMarketRate: 2.4, lastRejectedMarketRecordDate: FRED_DATE, lastRejectedMarketFetchedAt: FROZEN_SEC });

    reuseCache();
    const laterFixingDate = "2026-06-25";
    const confirmed = await runUsdBandStep("ok", "2.4", laterFixingDate, 2);
    expect(confirmed.benchmarkRateConfirmations).toEqual([expect.objectContaining({
      key: "USD", rate: 2.4, recordDate: laterFixingDate,
      previousMarketRate: 3.72, previousRejectedMarketRate: 2.4, previousRejectedMarketRecordDate: FRED_DATE,
    })]);
    expect(confirmed.quality).toEqual({ reason: "benchmark-rate-level-shift-confirmed", confirmedKeys: ["USD"] });
    expectUsd({ rate: 2.4, source: FRED_USD, isFallback: false, lastRejectedMarketRate: null });
  });

  it("rejects a one-off level spike and recovers on the next inside-band observation", async () => {
    seedUsd();
    await runUsdBandStep("degraded", "2.4");
    expect(usdCache().lastRejectedMarketRate).toBe(2.4);

    reuseCache();
    mockFeeds({});
    const recovered = await expectRun("ok");
    expect(recovered.benchmarkRateConfirmations).toBeUndefined();
    expectUsd({ rate: 3.72, isFallback: false, lastRejectedMarketRate: null });
  });

  it("keeps a persistent 100x unit drift rejected instead of confirming it", async () => {
    seedUsd();
    const first = await runUsdBandStep("degraded", "0.43");
    expect(String(first.fallbackMode)).toContain("usd:usd-rate-out-of-band-retained");
    expectUsd({ rate: 3.72, source: FRED_USD, fallbackMode: "usd-rate-out-of-band-retained", isFallback: true, lastRejectedMarketRate: 0.43 });
    expect(logCronEvent).toHaveBeenCalledWith(db, expect.objectContaining({
      eventType: "benchmark-rate-out-of-band",
      metadata: expect.objectContaining({ key: "USD", rate: 0.43, previousMarketRate: 3.72 }),
    }));

    reuseCache();
    const second = await expectRun("degraded");
    expect(second.benchmarkRateConfirmations).toBeUndefined();
    expect(String(second.fallbackMode)).toContain("usd:usd-rate-out-of-band-retained");
    expectUsd({ rate: 3.72, isFallback: true, lastRejectedMarketRate: 0.43 });
  });

  it("skips Banxico when BANXICO_TOKEN is missing", async () => {
    const calls = trackRequests({}, mockCurrencies);
    const result = await fetchTbillRate(db, undefined, { BANXICO_TOKEN: undefined });
    const metadata = runMetadata(result);
    expectRequested(calls, "banxico.org.mx", false);
    expectRequested(calls, "app.etherfuse.com/bonds/cetes", false);
    expect(metadata).toMatchObject({ mxnSource: null, mxnRate: null, mxnRecordDate: null });
    expect(result.status).toBe("degraded");
    expect(String(metadata.fallbackMode)).toContain("mxn:banxico-token-missing");
  });

  const RETRY_BOUND_SEC = 24 * 3600;
  const runHourlyRetry = () => fetchTbillRate(db, undefined, BANXICO_TEST_ENV, { minRegistryAgeSec: RETRY_BOUND_SEC });
  const cacheKeysWritten = (): string[] => sqlite.prepare("SELECT key FROM cache ORDER BY key").all().map((row) => String(row.key));
  async function expectUnreadableRegistry() {
    const { metadata } = await runWithMeta();
    expect(metadata).toMatchObject({ registryCacheState: "invalid", registryCacheWrite: "skipped-unreadable-cache" });
    expect(cacheKeysWritten()).not.toContain("risk_free_rates");
    expect(cacheKeysWritten()).not.toContain("risk_free_rate");
  }

  it.each(["oversized", "stalled", "legacy-bcb", "legacy-bcb-exhausted"])("preserves terminal 403 transport: %s", async (kind) => {
    vi.useFakeTimers();
    const retry = await import("../../lib/fetch-retry");
    const actual = await vi.importActual<typeof retry>("../../lib/fetch-retry");
    const read = vi.spyOn(retry, "fetchTextWithRetry").mockImplementation(actual.fetchTextWithRetry);
    const legacy = kind.startsWith("legacy-bcb");
    const exhausted = kind.endsWith("exhausted");
    const physical = vi.fn(async (): Promise<Response> => legacy && !exhausted && physical.mock.calls.length === 2
      ? Response.json([{ data: "11/11/2026", valor: "0.055" }]) : new Response(new ReadableStream({
        pull(controller) { if (kind !== "stalled") controller.enqueue(new Uint8Array((legacy ? 16 * 1024 : 16 * 1024 * 1024) + 1)); },
      }, { highWaterMark: 0 }), { status: 403, headers: { "Content-Type": "text/html" } }));
    vi.stubGlobal("fetch", physical);
    try {
      const { tryBocBankRate } = await import("../tbill-sources/boc");
      const { tryBcbSelic } = await import("../tbill-sources/bcb");
      const observe = vi.fn();
      const pending = (legacy ? tryBcbSelic : tryBocBankRate)(undefined, observe);
      await vi.runAllTimersAsync();
      if (legacy) {
        expect(await pending).toBeNull();
        expect(physical).toHaveBeenCalledTimes(1);
        expect(observe).toHaveBeenCalledExactlyOnceWith({ status: null, contentType: null, bodyBytes: 0, parsed: false, recordDate: null, failure: "transport-failed" });
      } else {
        expect(await pending).toBeNull();
        expect(physical).toHaveBeenCalledTimes(1);
        expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 403, failure: "http-status", bodyBytes: 0 }));
        expect(Date.now()).toBe(FROZEN_NOW.getTime());
      }
    } finally {
      read.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("refuses stale Treasury and ECB fixings even after a successful HTTP read", async () => {
    mockFeeds({
      "id=DGS3MO": null,
      [TREASURY_HOST]: new Response(TREASURY_XML_SNIPPET.replaceAll("2026", "2025")),
      [ECB_HOST]: new Response(ECB_ESTR_3M_CSV_SNIPPET),
    });
    await runDaily();
    expect(savedRates().USD?.isFallback).toBe(true);
    expect(savedRates().EUR).toBeNull();
    for (const key of ["USD", "EUR"]) expect(recordOutcome).toHaveBeenCalledWith(db, `TREASURY_RATES:${key}`, false);
  });

  it("retains the previous USD_EFFR instead of publishing a months-old DFF row", async () => {
    const retainedEpochSec = FROZEN_SEC - 48 * 3600;
    seedRegistry({
      USD: cacheEntry({
        key: "USD",
        rate: 3.72,
        recordDate: FRED_DATE,
        fetchedAt: retainedEpochSec,
        source: FRED_USD,
      }),
      USD_EFFR: cacheEntry({
        key: "USD_EFFR",
        rate: 4.31,
        recordDate: "2026-03-01",
        fetchedAt: retainedEpochSec,
        source: "fred-dff",
      }),
      ...EMPTY_NON_USD_BENCHMARKS,
      MXN: null,
    }, retainedEpochSec);
    mockFeeds({
      [NY_FED_HOST]: Response.json({
        refRates: [{ type: "EFFR", effectiveDate: "2026-03-01", percentRate: 9.99 }],
      }),
      "id=DFF": new Response("DATE,DFF\n2026-03-01,9.99\n", { status: 200 }),
    });

    const { metadata } = await runWithMeta();

    expect(metadata.usdEffrRate).toBe(4.31);
    expect(String(metadata.fallbackMode)).toContain("usd_effr:usd-effr-sources-failed-retained");
    expect(metadata.failedBenchmarkResponseAttempts).toEqual([expect.objectContaining({
      key: "USD_EFFR",
      attempts: ["nyfed-effr", "fred-dff"].map(provider =>
        ({ provider, status: 200, failure: "stale-record", recordDate: "2026-03-01" })),
    })]);
    expectRate("USD_EFFR", { rate: 4.31, isFallback: true, fallbackMode: "usd-effr-sources-failed-retained",
      recordDate: "2026-03-01", lastMarketFetchedAt: retainedEpochSec });
  });

  it("marks an unparseable USD member invalid, preserves readable keys, and skips replacement", async () => {
    seedRegistry({
      USD: { key: "USD", rate: "not-a-number" },
      EUR: cacheEntry({
        key: "EUR",
        rate: 1.94,
        recordDate: "2026-03-24",
        source: "ecb-estr-3m",
      }),
    }, 1774479600);
    circuitMock.mockResolvedValue(false);
    mockOutage();

    const loaded = await loadRiskFreeRateRegistryWithState(db, 1774479600);
    expect(loaded.cacheState).toBe("invalid");
    expect(loaded.registry.EUR).toMatchObject({
      rate: 1.94,
      source: "ecb-estr-3m",
    });

    await expectUnreadableRegistry();
  });

  it("leaves an unreadable registry untouched when the run resolved no benchmark", async () => {
    seedCache({
      risk_free_rates: makeCacheRow("not-json-at-all", 1774479600),
      risk_free_rate: null,
    });
    circuitMock.mockResolvedValue(false);
    mockOutage();

    await expectUnreadableRegistry();
  });

  it.each([null, "CAD"] as const)("skips hourly refresh with recent USD and unused %s policy evidence", async (key) => {
    const fetchedAt = FROZEN_SEC;
    const USD = usdEntry(fetchedAt - 3600);
    seedRegistry({
      ...Object.fromEntries(YIELD_BENCHMARK_KEY_VALUES.filter(key => key !== "SGD").map(key => [key, { ...USD, key }])),
      ...(key ? { [key]: cacheEntry({ key, rate: 2.25, recordDate: "2025-01-01",
        fetchedAt: fetchedAt - 3600, source: "boc-valet-v39078" }) } : {}),
    }, fetchedAt - 3600);
    const calls = trackRequests();
    const result = await runHourlyRetry();
    expect(result.status).toBe("skipped_neutral");
    expect(result.itemCount).toBe(0);
    expect(runMetadata(result)).toMatchObject({ skipped: true, skipReason: "risk-free-registry-fresh", minRegistryAgeSec: RETRY_BOUND_SEC });
    expect(calls).toEqual([]);
    expect(cacheKeysWritten()).toEqual([]);
  });

  it.each([false, true])("retries EUR while carrying AUD proxy and expired CAD (recovery=%s)", async (recovery) => {
    const now = FROZEN_SEC;
    const USD = usdEntry(now - 3600);
    const row = makeRiskFreeRatesCacheRow({
      ...Object.fromEntries(YIELD_BENCHMARK_KEY_VALUES.filter(key => key !== "SGD").map(key => [key, { ...USD, key }])), USD,
      EUR: { ...euroEntry(now - 7200), isFallback: true, fallbackMode: "ecb-failed-retained" },
      AUD: cacheEntry({ key: "AUD", rate: 4.36, recordDate: FRED_DATE,
        fetchedAt: now - 3600, source: "rba-interbank-overnight", isProxy: true,
        isFallback: true, fallbackMode: "aud-interbank-overnight-proxy" }),
      CAD: { ...USD, key: "CAD", recordDate: "2025-01-01" },
    }, now - 3600);
    const marker = { generationId: "old", consecutiveFreshRuns: 2, lastFreshAt: now - 3600 };
    row.value = JSON.stringify({ ...JSON.parse(row.value), generationId: "old" });
    seedCache({ risk_free_rates: row,
      [USD_MARKER]: makeCacheRow(marker, now - 3600), [GBP_MARKER]: makeCacheRow(marker, now - 3600),
    });
    const calls = trackRequests(recovery ? {} : { [ECB_HOST]: null });
    const options = { minRegistryAgeSec: RETRY_BOUND_SEC };
    const result = await fetchTbillRate(db, undefined, BANXICO_TEST_ENV, options);
    expect(result.status).toBe(recovery ? "ok" : "degraded");
    expect(runMetadata(result)).toMatchObject({ fallbackMode: recovery ? null : "eur:ecb-failed-retained",
      resolvedBenchmarkKeys: recovery ? ["EUR"] : [] });
    expect(calls).toEqual([expect.stringContaining(ECB_HOST)]);
    expectRate("USD", USD);
    expect(savedRates()).toMatchObject({ EUR: { fetchedAt: recovery ? now : now - 7200 },
      AUD: { rate: 4.36, recordDate: FRED_DATE, fetchedAt: now - 3600,
        source: "rba-interbank-overnight", fallbackMode: "aud-interbank-overnight-proxy" },
      CAD: { recordDate: "2025-01-01", fetchedAt: now - 3600 } });
    const stored = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key='risk_free_rates'").get()!;
    for (const key of [USD_MARKER, GBP_MARKER]) {
      const saved = sqlite.prepare("SELECT value FROM cache WHERE key=?").get(key)!;
      expect(JSON.parse(String(saved.value))).toEqual({ ...marker, generationId: JSON.parse(String(stored.value)).generationId });
    }
    seedCache({ risk_free_rates: makeCacheRow(stored.value, Number(stored.updated_at)) });
    vi.setSystemTime(FROZEN_NOW.getTime() + 3599_000);
    expect((await fetchTbillRate(db, undefined, BANXICO_TEST_ENV, options)).status).toBe("skipped_neutral");
    expect(calls).toHaveLength(1);
  });

  it("retries unavailable CHF/JPY after EUR recovers until each recovers", async () => {
    const now = FROZEN_SEC;
    seedRegistry({
      EUR: euroEntry(now - 3600),
    }, now - 3600);
    const failed = { "report-download": null, "stat-search.boj.or.jp": null };
    mockFeeds({ ...failed, [ECB_HOST]: null });
    expect((await runDaily()).status).toBe("degraded");
    expect(savedRates()).toMatchObject({ CHF: null, JPY: null, EUR: { fallbackMode: "ecb-failed-retained" } });
    await useSqliteCache();
    for (const [hour, overrides, count, reason, resolved] of [
      [1, failed, 3, "chf:six-saron-failed,jpy:jpy-call-rate-failed", ["EUR"]],
      [3, failed, 2, "chf:six-saron-failed,jpy:jpy-call-rate-failed", []],
      [5, { "report-download": null }, 2, "chf:six-saron-failed", ["JPY"]],
      [7, {}, 1, null, ["CHF"]],
    ] as const) {
      vi.setSystemTime((now + hour * 3600) * 1000);
      const before = savedRates();
      const calls = trackRequests(overrides);
      const result = await runHourlyRetry();
      expect(result.status).toBe(reason ? "degraded" : "ok");
      expect(runMetadata(result)).toMatchObject({ fallbackMode: reason, resolvedBenchmarkKeys: resolved, ...(reason ? { reason } : {}) });
      expect(calls).toHaveLength(count);
      for (const key of YIELD_BENCHMARK_KEY_VALUES) {
        if (resolved.some(id => id === key)) expectRate(key, { fetchedAt: now + hour * 3600, isFallback: false });
        else expect(savedRates()[key]).toEqual(before[key]);
      }
    }
  });

  it.each(["MXN", "JPY"] as const)("keeps selective %s admission denial unavailable without HTTP", async (key) => {
    const now = FROZEN_SEC;
    const healthy = usdEntry(now - 3600);
    const before = Object.fromEntries(YIELD_BENCHMARK_KEY_VALUES.map(id => [id,
      id === key || id === "SGD" ? null : { ...healthy, key: id }]));
    seedRegistry(before, now - 3600);
    if (key === "JPY") circuitMock.mockResolvedValue(false);
    const calls = trackRequests();
    const result = await fetchTbillRate(db, undefined, {}, { minRegistryAgeSec: RETRY_BOUND_SEC });
    const reason = key === "MXN" ? "banxico-token-missing" : "circuit-open";
    expect(result.status).toBe("degraded");
    expect(runMetadata(result)).toMatchObject({ fallbackMode: `${key.toLowerCase()}:${reason}`,
      resolvedBenchmarkKeys: [], failedBenchmarkResponseAttempts: [{ key, failureMode: reason, attempts: [] }] });
    expect(calls).toEqual([]);
    expect(circuitMock.mock.calls.map(([, source]) => source)).toEqual([`TREASURY_RATES:${key}`]);
    expect(savedRates()).toMatchObject(before);
  });

  it.each([false, true])("refreshes expired USD without renewing failed evidence (failure=%s)", async (failure) => {
    const fetchedAt = FROZEN_SEC;
    const oldRecordDate = new Date(FROZEN_NOW.getTime() - 6 * 86400_000).toISOString().slice(0, 10);
    seedRegistry({
      USD: usdEntry(fetchedAt - 3600, oldRecordDate),
    }, fetchedAt - 3600);
    const calls = trackRequests(failure ? { "id=DGS3MO": null, "treasury.gov": null } : {});
    const result = await runHourlyRetry();
    expect(result.status).toBe(failure ? "degraded" : "ok");
    expect(runMetadata(result).fallbackMode).toBe(failure ? "usd:all-sources-failed-retained" : null);
    expectRate("USD", { rate: failure ? 3.91 : 3.72,
      recordDate: failure ? oldRecordDate : FRED_DATE,
      fetchedAt: failure ? fetchedAt - 3600 : fetchedAt });
    expect(calls.length).toBeGreaterThan(0);
  });

  const NEAR_BOUND_DATE = "2026-06-21";
  const runAfterCatchUp = () => fetchTbillRate(db, undefined, BANXICO_TEST_ENV,
    { minRegistryAgeSec: RETRY_BOUND_SEC, deferUnlessUrgent: true });

  it.each([
    ["USD", NEAR_BOUND_DATE], ["EUR", NEAR_BOUND_DATE], ["USD_EFFR", "2026-06-20"], ["GBP", "2026-06-19"],
  ] as const)("refreshes %s nearing its record bound (%s) even after a catch-up", async (key, recordDate) => {
    seedRegistry({
      USD: usdEntry(FROZEN_SEC - 3600),
      [key]: { ...usdEntry(FROZEN_SEC - 3600, recordDate), key },
    }, FROZEN_SEC - 3600);
    const calls = trackRequests();
    await runAfterCatchUp();
    expectRequested(calls, "id=DGS3MO", true);
    expectRequested(calls, TREASURY_HOST, false);
  });

  it.each([
    ["defers", FRED_DATE, 23, 0],
    ["runs", "2026-06-18", 1, 1],
    ["runs", FRED_DATE, 25, 1],
  ] as const)("%s a retained JPY retry after a catch-up when its record is dated %s and %s hours old", async (_, recordDate, hours, requests) => {
    const healthy = usdEntry(FROZEN_SEC - 3600);
    seedRegistry({
      ...Object.fromEntries(YIELD_BENCHMARK_KEY_VALUES.filter(key => key !== "SGD").map(key => [key, { ...healthy, key }])),
      JPY: { ...usdEntry(FROZEN_SEC - hours * 3600, recordDate), key: "JPY", isFallback: true, fallbackMode: "jpy-call-rate-failed-retained" },
    }, FROZEN_SEC - 3600);
    const calls = trackRequests();
    const result = await runAfterCatchUp();
    expect(runMetadata(result).skipReason).toBe(requests ? undefined : "deferred-after-supplemental-catch-up");
    expect(calls).toHaveLength(requests);
  });

  it.each([
    ["newer Treasury", TREASURY_XML_SNIPPET, "treasury-yield-xml", FRED_DATE],
    ["same-date Treasury", TREASURY_XML_SNIPPET.replaceAll("06-24-2026", "06-21-2026"), FRED_USD, NEAR_BOUND_DATE],
    ["held Treasury", null, "treasury-yield-xml", FRED_DATE, FROZEN_SEC - 7_200],
    ["held but expired Treasury", null, FRED_USD, NEAR_BOUND_DATE, FROZEN_SEC - 176_400],
  ])("compares a FRED print nearing its bound with a %s print", async (_, xml, source, recordDate, heldAt = 0) => {
    if (heldAt) seedRegistry({ USD: { ...usdEntry(heldAt), lastMarketSource: "treasury-yield-xml" } }, heldAt);
    mockFeeds({
      "id=DGS3MO": new Response(`DATE,DGS3MO\n${NEAR_BOUND_DATE},3.70\n`, { status: 200 }),
      [TREASURY_HOST]: xml === null ? null : new Response(xml, { status: 200 }),
    });
    await runDaily();
    expectRate("USD", { source, recordDate, isFallback: false, ...(source !== FRED_USD && { fetchedAt: heldAt || FROZEN_SEC }) });
    expectOutcome("USD", true);
  });

  it.each([
    ["refreshes from the hourly retry when the newest market observation exceeds the bound",
      25 * 3600, "2026-06-23", false, runHourlyRetry, true],
    ["refreshes when USD has no recent observation even though another key does",
      26 * 3600, "2026-06-18", true, runHourlyRetry, false],
    ["keeps the canonical daily invocation unconditional", 60, FRED_DATE, false, runDaily, false],
  ] as const)("%s", async (_, age, date, recentEuro, run, checkSource) => {
    seedRegistry({
      USD: usdEntry(FROZEN_SEC - age, date),
      ...(recentEuro && { EUR: euroEntry(FROZEN_SEC - 600) }),
    }, FROZEN_SEC - (recentEuro ? 600 : age));
    const calls = trackRequests();
    expect((await run()).status).toBe("ok");
    expectRequested(calls, "id=DGS3MO", true);
    if (checkSource) expect(savedRates().USD?.source).toBe(FRED_USD);
  });
});

describe("benchmark resolution and freshness", () => {
  it("routes each supported peg currency to its native benchmark key and returns null otherwise", () => {
    for (const key of YIELD_BENCHMARK_KEY_VALUES.filter(key => key !== "USD_EFFR" && key !== "SGD")) {
      expect(getBenchmarkKeyForPegCurrency(key)).toBe(key);
    }
    for (const unsupported of ["SGD", "AED", null, undefined] as const) {
      expect(getBenchmarkKeyForPegCurrency(unsupported)).toBeNull();
    }
  });

  const buildMeta = (key: YieldBenchmarkKey): ParsedYieldBenchmarkMeta => {
    const source = `${key.toLowerCase()}-test`;
    return {
      ...withYieldBenchmarkStaticMeta(key, {
        rate: 1, recordDate: "2026-03-26", fetchedAt: 1774479600, ageSeconds: 0,
        source, isFallback: false, fallbackMode: null,
      }),
      lastMarketRate: 1, lastMarketRecordDate: "2026-03-26", lastMarketFetchedAt: 1774479600, lastMarketSource: source,
    };
  };
  const buildRegistry = (available?: "MXN" | "TRY" | "USD_EFFR") => ({
    ...EMPTY_NON_USD_BENCHMARKS, USD: buildHardcodedUsdBenchmark("test"), USD_EFFR: null, MXN: null,
    ...(available ? { [available]: buildMeta(available) } : {}),
  });

  it.each([
    ["falls back to USD for non-USD pegs whose native benchmark is unavailable", { stablecoinId: "cetes-etherfuse" }, undefined, "USD", "fallback-usd"],
    ["routes the MXN-pegged CETES asset to MXN when the native benchmark is available", { stablecoinId: "cetes-etherfuse" }, "MXN", "MXN", "native"],
    ["uses USD EFFR when a rate-derived config requests it explicitly", { stablecoinId: "effr-linked-product", benchmarkCurrency: "USD_EFFR" }, "USD_EFFR", "USD_EFFR", "manual-override"],
    ["routes the TRY-pegged wiTRY asset to TRY when the native benchmark is available", { stablecoinId: "witry-brix" }, "TRY", "TRY", "native"],
    ["falls back to USD when an explicitly requested EFFR benchmark is unavailable", { stablecoinId: "effr-linked-product", benchmarkCurrency: "USD_EFFR" }, undefined, "USD", "fallback-usd"],
  ] as const)("%s", (_, asset, available, key, mode) => {
    const result = resolveBenchmarkForStablecoin({ ...asset, benchmarks: buildRegistry(available) });
    expect(result.key).toBe(key);
    expect(result.selectionMode).toBe(mode);
    if (available === "USD_EFFR") expect(result.meta.source).toBe("usd_effr-test");
  });

  describe("classifyYieldBenchmarkFreshness", () => {
    freezeClock();
    const freshFetch = { ageSeconds: 3600, isFallback: false, fallbackMode: null };

    it.each([
      ["USD", "2026-06-23", "healthy"],
      ["CAD", "2026-06-18", "healthy"],
      ["USD", "2026-06-18", "stale"],
    ] as const)("classifies %s record %s as %s", (key, recordDate, expected) => {
      expect(classifyYieldBenchmarkFreshness(freshFetch, {
        recordDate, maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC[key],
      })).toBe(expected);
    });

    // DEC-20261228-23: holiday closures set these bounds. The bound itself is current; one second or one day later is not.
    it.each([
      ["USD_EFFR", 6], ["GBP", 7], ["AUD", 7], ["JPY", 7],
    ] as const)("holds a %s record for exactly %s days", (key, days) => {
      const recordDate = "2026-12-23";
      const boundSec = Date.parse(`${recordDate}T00:00:00Z`) / 1000 + days * 86_400;
      const classifyAt = (nowSec: number) => classifyYieldBenchmarkFreshness(freshFetch, {
        recordDate, maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC[key], nowSec,
      });
      expect([boundSec, boundSec + 1, boundSec + 86_400].map(classifyAt)).toEqual(["healthy", "stale", "stale"]);
    });

    it.each([
      ["USD_EFFR", "2026-12-23", "2026-12-28T14:55:00Z"],
      ["GBP", "2026-12-23", "2026-12-29T16:55:00Z"],
      ["AUD", "2026-12-23", "2026-12-29T08:00:00Z"],
      ["JPY", "2026-12-29", "2027-01-04T08:00:00Z"],
    ] as const)("keeps the %s print of %s current at %s, where the former five-day bound did not", (key, recordDate, now) => {
      const nowSec = Date.parse(now) / 1000;
      const maxRecordAgeSec = YIELD_BENCHMARK_RECORD_MAX_AGE_SEC[key];
      expect(classifyYieldBenchmarkFreshness(freshFetch, { recordDate, maxRecordAgeSec, nowSec })).toBe("healthy");
      expect(classifyYieldBenchmarkFreshness(freshFetch, { recordDate, maxRecordAgeSec: 5 * 86_400, nowSec })).toBe("stale");
    });
  });
});

describe("tbill-sources parsers", () => {
  const nyFed = (percentRate: number | string) => JSON.stringify({ refRates: [
    { effectiveDate: "2026-03-01", type: "EFFR", percentRate: 4.31 },
    { effectiveDate: "2026-03-02", type: "EFFR", percentRate },
  ] });
  const rbaHeader = "Title,Cash Rate Target,Change in the Cash Rate Target,Interbank Overnight Cash Rate\n";
  const banxico = (dato: string) => JSON.stringify({ bmx: { series: [{ datos: [{ fecha: "25/03/2026", dato: "10.43" }, { fecha: "26/03/2026", dato }] }] } });
  const boc = (v: string | null) => JSON.stringify({ observations: [{ d: "2026-03-25", V39078: { v: "4.75" } }, { d: "2026-03-26", V39078: { v } }] });
  const tlref = (...rows: Array<[string, string]>) => JSON.stringify({ items: rows.map(([Tarih, TP_BISTTLREF_ORAN]) => ({ Tarih, TP_BISTTLREF_ORAN })) });

  it.each([
    ["ECB 3M compounded €STR latest row", () => parseEcbCompoundedEstrCsv(ECB_ESTR_3M_CSV_SNIPPET), { rate: 1.9358, recordDate: "2026-03-26" }],
    ["NY Fed EFFR latest", () => parseNyFedEffrJson(nyFed(4.33)), { rate: 4.33, recordDate: "2026-03-02", source: "nyfed-effr" }],
    ["NY Fed EFFR skips invalid trailing", () => parseNyFedEffrJson(nyFed(".")), { rate: 4.31, recordDate: "2026-03-01", source: "nyfed-effr" }],
    ["NY Fed EFFR does not reach past an impossible tail date", () => parseNyFedEffrJson(nyFed(4.33).replace("2026-03-02", "2026-02-30")), null],
    ["NY Fed EFFR malformed JSON", () => parseNyFedEffrJson("not json"), null],
    ["BoJ call-rate latest", () => parseBojCallRateJson(JSON.stringify({ RESULTSET: [{ SERIES_CODE: "STRDCLUCON", VALUES: { SURVEY_DATES: [20260601, 20260602, 20260603], VALUES: [0.726, 0.727, 0.728] } }] })), { rate: 0.728, recordDate: "2026-06-03" }],
    ["BoJ malformed JSON", () => parseBojCallRateJson("not json"), null],
    ["RBA target latest", () => parseRbaF1MoneyMarketCsv(rbaHeader + "03-Jun-2026,4.35,,4.35\n04-Jun-2026,4.35,,4.36\n05-Jun-2026,,,,"), { rate: 4.35, recordDate: "2026-06-04", source: "rba-cash-rate-target" }],
    ["RBA blank target falls back to interbank", () => parseRbaF1MoneyMarketCsv(rbaHeader + "04-Jun-2026,,,4.36"), { rate: 4.36, recordDate: "2026-06-04", source: "rba-interbank-overnight" }],
    ["RBA NaN target falls back to interbank", () => parseRbaF1MoneyMarketCsv("04-Jun-2026,NaN,,4.36"), { rate: 4.36, recordDate: "2026-06-04", source: "rba-interbank-overnight" }],
    ["RBA all blank", () => parseRbaF1MoneyMarketCsv("04-Jun-2026,,,,"), null],
    ["RBA both NaN", () => parseRbaF1MoneyMarketCsv("04-Jun-2026,NaN,,NaN"), null],
    ["Treasury XML latest BC_3MONTH", () => parseTreasuryYieldXml(TREASURY_XML_SNIPPET), { recordDate: "2026-06-24", rate: 3.72 }],
    ["Treasury XML empty", () => parseTreasuryYieldXml(""), null],
    ["Treasury XML non-XML", () => parseTreasuryYieldXml("not xml at all"), null],
    ["Treasury XML missing BC_3MONTH", () => parseTreasuryYieldXml("<G_NEW_DATE><NEW_DATE>03-13-2026</NEW_DATE></G_NEW_DATE>"), null],
    ["Treasury XML skips NaN", () => parseTreasuryYieldXml("<G_NEW_DATE><BC_3MONTH>NaN</BC_3MONTH><NEW_DATE>03-12-2026</NEW_DATE></G_NEW_DATE>\n<G_NEW_DATE><BC_3MONTH>3.65</BC_3MONTH><NEW_DATE>03-13-2026</NEW_DATE></G_NEW_DATE>"), { recordDate: "2026-03-13", rate: 3.65 }],
    ["SIX SAR3MC latest row", () => parseSixSar3mcCsv(SIX_SAR3MC_CSV_SNIPPET), { rate: -0.0539, recordDate: "2026-03-25" }],
    ["Banxico CETES latest", () => parseBanxicoSeries(banxico("10.45")), { rate: 10.45, recordDate: "2026-03-26" }],
    ["Banxico skips invalid trailing", () => parseBanxicoSeries(banxico("N/E")), { rate: 10.43, recordDate: "2026-03-25" }],
    ["Banxico malformed JSON", () => parseBanxicoSeries("not json"), null],
    ["BoC Valet V39078 latest", () => parseBocValetSeries(boc("4.74"), "V39078"), { rate: 4.74, recordDate: "2026-03-26" }],
    ["BoC Valet skips null trailing", () => parseBocValetSeries(boc(null), "V39078"), { rate: 4.75, recordDate: "2026-03-25" }],
    ["BoC Valet missing series", () => parseBocValetSeries(JSON.stringify({ observations: [{ d: "2026-03-26" }] }), "V39078"), null],
    ["CBR SOAP XML latest", () => parseCbrKeyRateXml(`<?xml version="1.0" encoding="utf-8"?>\n<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>\n<KeyRateXMLResponse xmlns="http://web.cbr.ru/"><KeyRateXMLResult><KeyRate xmlns="">\n<KR><DT>2026-06-10T00:00:00+03:00</DT><Rate>14.50</Rate></KR>\n<KR><DT>2026-06-11T00:00:00+03:00</DT><Rate>14.50</Rate></KR>\n</KeyRate></KeyRateXMLResult></KeyRateXMLResponse>\n</soap:Body></soap:Envelope>`), { rate: 14.5, recordDate: "2026-06-11" }],
    ["CBR XML enforces RUB sanity band", () => parseCbrKeyRateXml("<KeyRate><KR><DT>2026-06-11T00:00:00+03:00</DT><Rate>125.00</Rate></KR></KeyRate>"), null],
    ["CBRT EVDS TLREF above 20% cap", () => parseCbrtEvdsSeries(CBRT_TLREF_JSON_SNIPPET), { rate: 40, recordDate: "2026-06-24" }],
    ["CBRT EVDS skips ND trailing", () => parseCbrtEvdsSeries(tlref(["06-05-2026", "39.99"], ["06-08-2026", "ND"])), { rate: 39.99, recordDate: "2026-06-05" }],
    ["CBRT EVDS enforces TRY sanity band", () => parseCbrtEvdsSeries(tlref(["06-08-2026", "125.00"])), null],
    ["CBRT EVDS selects newest regardless of order", () => parseCbrtEvdsSeries(tlref(["06-08-2026", "40.00"], ["06-05-2026", "39.99"])), { rate: 40, recordDate: "2026-06-08" }],
  ] as const)("parses %s", (_, parse, expected) => {
    expect(parse()).toEqual(expected);
  });

  describe("parseFredLatest", () => {
    freezeClock();
    it.each([
      ["latest valid DGS3MO inside window", "DATE,DGS3MO\n2026-06-23,3.72\n2026-06-24,3.71\n", { recordDate: "2026-06-24", rate: 3.71 }],
      ["skips missing row and returns the latest usable observation", "DATE,DFF\n2026-06-24,4.33\n2026-06-25,.\n", { recordDate: "2026-06-24", rate: 4.33 }],
      ["does not reach past an unreadable tail date", "DATE,DFF\n2026-06-24,4.33\n2026-13-45,4.33\n", null],
      ["does not roll an impossible tail date into the next month", "DATE,DFF\n2026-02-27,4.33\n2026-02-30,4.33\n", null],
    ] as const)("%s", (_, csv, expected) => {
      expect(parseFredLatest(csv)).toEqual(expected);
    });
  });

  describe("observation date classification", () => {
    freezeClock();
    beforeEach(resetFetch);
    // Midnight puts FRED's five-day argument, NY Fed's six-day bound and FRED's one-day future allowance exactly on a record date.
    it.each([
      ["FRED", "2026-06-20", null], ["FRED", "2026-06-19", "stale-record"],
      ["FRED", "2026-06-26", null], ["FRED", "2026-06-27", "future-record"],
      ["NY Fed", "2026-06-19", null], ["NY Fed", "2026-06-18", "stale-record"],
      ["NY Fed", "2026-06-25", null], ["NY Fed", "2026-06-26", "future-record"],
    ] as const)("%s observation dated %s reports %s", async (publisher, recordDate, failure) => {
      vi.setSystemTime(new Date("2026-06-25T00:00:00Z"));
      mockFeeds({
        "id=DFF": new Response(`DATE,DFF\n2026-06-17,4.31\n${recordDate},4.33\n`),
        [NY_FED_HOST]: Response.json({ refRates: [{ type: "EFFR", effectiveDate: recordDate, percentRate: 4.33 }] }),
      });
      const observe = vi.fn();
      const result = publisher === "FRED"
        ? await tryFredCsv(FRED_EFFR_CSV_URL, undefined, 5, observe) : await tryNyFedEffr(undefined, observe);
      if (failure) expect(result).toBeNull();
      else expect(result).toMatchObject({ rate: 4.33, recordDate });
      expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 200, parsed: true, recordDate, failure }));
    });

    it.each(["FRED", "FRED SONIA", "ALFRED SONIA", "BoE SONIA", "NY Fed"] as const)("%s reports 2026-02-30 as parse-failed, not as an aged record", async (publisher) => {
      // Rolled over to 2 March, this date would be inside every age bound.
      vi.setSystemTime(new Date("2026-03-03T00:00:00Z"));
      mockFeeds({
        "id=DFF": new Response("DATE,DFF\n2026-02-27,4.31\n2026-02-30,4.33\n"),
        // The older rows derive a rate alone, so skipping the tail would hide the rejection.
        [FRED_URL]: new Response("DATE,IUDZOS2\n2025-11-20,100\n2026-02-27,101\n2026-02-30,102.5\n2026-03-02,.\n"),
        [ALFRED_URL]: new Response("DATE,IUDZOS2_20260302\n2025-11-20,100\n2026-02-27,101\n2026-02-30,102.5\n"),
        "bankofengland.co.uk": new Response("DATE,IUDZOS2\n20 Nov 2025,100\n27 Feb 2026,101\n30 Feb 2026,102.5\n"),
        [NY_FED_HOST]: Response.json({ refRates: [{ type: "EFFR", effectiveDate: "2026-02-30", percentRate: 4.33 }] }),
      });
      const observe = vi.fn();
      expect(publisher === "FRED" ? await tryFredCsv(FRED_EFFR_CSV_URL, undefined, 5, observe)
        : publisher === "FRED SONIA" ? await tryFredSoniaCompoundedIndex(undefined, observe)
        : publisher === "ALFRED SONIA" ? await tryAlfredSoniaCompoundedIndex(undefined, observe)
        : publisher === "BoE SONIA" ? await tryBoeSoniaCompoundedIndex(undefined, observe)
        : await tryNyFedEffr(undefined, observe)).toBeNull();
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: 200, parsed: false, recordDate: null, failure: "parse-failed" }));
    });
  });

  it.each([
    ["annualizes the trailing 90-day rate from the SONIA Compounded Index", BOE_SONIA_COMPOUNDED_INDEX_CSV_SNIPPET, "2026-06-24", 4.05556, 5],
    ["accepts two-digit years from legacy IADB exports", "DATE,IUDZOS2\n01 Jan 26,100\n01 Apr 26,101\n", "2026-04-01", 4.05556, 5],
    ["selects the latest start on or before the cutoff from unsorted candidates", "DATE,IUDZOS2\n01 Apr 2026,101\n30 Dec 2025,99\n02 Jan 2026,100.5\n01 Jan 2026,100\n", "2026-04-01", 4.0555555556, 8],
    ["annualizes a missing-date gap using 92 elapsed days", "DATE,IUDZOS2\n30 Dec 2025,100\n01 Apr 2026,101\n", "2026-04-01", 3.9673913043, 8],
    ["returns null without an observation at least 90 days old", "DATE,IUDZOS2\n02 Jan 2026,100\n01 Apr 2026,101\n", null, null, null],
    ["ignores invalid and nonpositive trailing index rows", "DATE,IUDZOS2\n01 Jan 2026,100\n01 Apr 2026,101\n02 Apr 2026,ND\n03 Apr 2026,0\n04 Apr 2026,-1\n", "2026-04-01", 4.0555555556, 8],
  ] as const)("parseBoeSoniaCompoundedIndexCsv: %s", (_, csv, date, rate, precision) => {
    const result = parseBoeSoniaCompoundedIndexCsv(csv);
    if (date === null) expect(result).toBeNull();
    else {
      expect(result?.recordDate).toBe(date);
      expect(result?.rate).toBeCloseTo(rate!, precision!);
    }
  });

  it("fetches delayed SAR3MC directly without guest OAuth or Authorization header", async () => {
    fetchMock.mockReset().mockResolvedValueOnce(
      new Response(SIX_SAR3MC_CSV_SNIPPET, { status: 200, headers: { "Content-Type": "text/plain; charset=UTF-8" } }),
    );
    const diag: unknown[] = [];
    const res = await trySixSar3mcCsv(undefined, (d) => diag.push(d));
    expect(res).toEqual({ rate: -0.0539, recordDate: "2026-03-25" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/pro/api/report-download");
    expect(new Headers(init?.headers).get("Authorization")).toBeNull();
    expect(diag).toEqual([expect.objectContaining({ status: 200, parsed: true, recordDate: "2026-03-25", failure: null })]);
  });

  describe("BCB SELIC parsers", () => {
    const sgs = (...rows: Array<[unknown, string]>) => JSON.stringify(rows.map(([data, valor]) => ({ data, valor })));
    it.each([
      [sgs(["18/06/2026", "0.050747"]), "2026-06-18"],
      [sgs(["17/06/2026", "0.050747"], ["18/06/2026", "12.75"]), "2026-06-17"],
      [sgs(["17/06/2026", "0.050747"], ["18/06/2026", "-200.05"]), "2026-06-17"],
    ])("annualizes the latest valid daily SGS11 row, skipping implausible or negative rows (%#)", (payload, recordDate) => {
      expect(parseBcbSelicSeries(payload)).toEqual({ rate: 13.638253562615565, recordDate });
    });

    it("keeps SGS1178 annual percent units and does not compound a second time", () => {
      expect(parseBcbSelicAnnualizedSeries(JSON.stringify(bcbFixtures.annualized))).toEqual({ recordDate: "2026-06-24", rate: 13.65 });
      expect(parseBcbSelicSeries(JSON.stringify(bcbFixtures.daily))?.rate).toBeCloseTo(13.638253562615565, 12);
      expect(parseBcbSelicAnnualizedSeries('[{"data":"24/06/2026","valor":"13,65"}]')?.rate).toBe(13.65);
    });

    it.each(["0", "-1", "20.01", "13.65garbage", "13.65%", "1e1", "1,234.56", "", ".13", "13.", ",13", "13,", "13..65", "13,,65"])(
      "rejects placeholders, out-of-bounds rates and ambiguous units: %s", value => {
        expect(parseBcbSelicAnnualizedSeries(sgs(["24/06/2026", value]))).toBeNull();
      },
    );

    it.each([
      sgs(["18/06/2026", "0.00"]), sgs(["18/06/2026", "-200.05"]), sgs(["24/06/2026", `${"1".repeat(16 * 1024)}x`]),
      JSON.stringify(bcbFixtures.errorEnvelope), bcbFixtures.html, "not json", "[]",
      "<html><title>Bad request!</title><body>Your request was rejected.</body></html>",
      ...["31/02/2026", "29/02/2026", "32/06/2026", "24/13/2026", "2026-06-24", "", null].map(data => sgs([data, "0.050747"])),
    ])("fails closed with either source-unit parser for placeholders, error bodies and bad dates (%#)", body => {
      expect([parseBcbSelicSeries(body), parseBcbSelicAnnualizedSeries(body)]).toEqual([null, null]);
    });
  });
});
