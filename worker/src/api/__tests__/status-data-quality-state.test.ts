import type { MockTableConfig } from "@shared/test-utils/mock-d1";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { BLACKLIST_PROOF_CATCHUP_WINDOW_SEC, STATUS_ONCHAIN_FRESH_WINDOW_SEC, getActiveAssetServiceBreadthThreshold } from "@shared/lib/status-thresholds";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { fxRatesCacheRows } from "../../lib/__tests__/fx-rate-state.test-support";
import { computeRawStatus } from "../../lib/status-evaluation";
import { assessPublicHealth, buildPublicHealthResponse } from "../../lib/public-health-assessment";
import { getPublicProducerGraceBudget, PUBLIC_PRODUCER_INTERVAL_SEC } from "@shared/lib/public-health";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { StatusResponseSchema, type StatusResponse } from "@shared/types/status";
import type { V9PublicationHealth } from "@shared/types/report-cards-v9";

import {
  handleStatus,
  makeCacheRow,
  makeCronRow,
  cleanupStatusTest,
  buildStatusD1Scenario,
  makeMinimalLiveStatusRows,
  fixtureMakeApiRequest,
  fixtureCRON_INTERVALS,
  fixtureACTIVE_STABLECOINS,
  buildCoverageRow,
  buildPriceCoverage,
} from "./status.test-support";

const USDT_CACHE_PAYLOAD = JSON.stringify({
  peggedAssets: [{ id: "usdt-tether", symbol: "USDT", price: 1, circulating: { peggedUSD: 100_000_000 } }],
});

const nowSec = () => Math.floor(Date.now() / 1000);
const queryFirst = (match: string, first: MockTableConfig["first"]): MockTableConfig => ({ match, rows: [], first });
const staleOnchainRow = (now: number) => queryFirst("MAX(updated_at) as latest", { latest: now - 5 * 86400, tracked: 12 });
const allOkCrons = (age = 30, includeBackstops = true) => [
  ...Object.keys(fixtureCRON_INTERVALS).map((job) => makeCronRow(job, "ok", age)),
  ...(includeBackstops ? [makeCronRow("sync-redemption-backstops", "ok", age)] : []),
];

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => fixtures.closeAll());

function fixtureMockD1(overrides: NonNullable<Parameters<typeof buildStatusD1Scenario>[0]>["overrides"] = [], healthyLive = false) {
  return buildStatusD1Scenario({
    sections: ["sentinel", "live", "publication", "derived", "reserves", "statusState"],
    overrides, healthyLive,
    sectionOverrides: {
      derived: [
        { match: "pharos:status-derived:mint-burn-24h", rows: [] },
        { match: "pharos:status-derived:mint-burn-first-hour-seek", rows: [] },
        queryFirst("/* blacklist-gap-metrics-cache-read */", null),
        { match: "/* blacklist-gap-metrics-cache-write */", rows: [] },
      ],
    },
  });
}

function adminStatus(db: Parameters<typeof handleStatus>[0]["db"], extra: Omit<Parameters<typeof handleStatus>[0], "db"> = {}) {
  return handleStatus({ db, trustedAdmin: true, request: fixtureMakeApiRequest("/api/status", { adminKey: "secret-key" }), ...extra });
}
const getStatus = (db: Parameters<typeof handleStatus>[0]["db"], extra: Omit<Parameters<typeof handleStatus>[0], "db"> = {}) =>
  adminStatus(db, extra).then((res) => readJsonResponse<StatusResponse>(res, 200));

function stablecoinsCacheRow(value: string, now: number) {
  return { match: "FROM cache WHERE key = ?", matchBinds: ["stablecoins"], rows: [], first: { value, updated_at: now - 60 } };
}

function buildCanonicalAssets(canonicalTotal: number, canonicalMissing: number, residuals = 0, residualsMissing = 0) {
  const canonical = fixtureACTIVE_STABLECOINS.slice(0, canonicalTotal).map((c, i) => ({
    id: c.id, symbol: c.id.toUpperCase(), pegType: "peggedUSD", price: i < canonicalMissing ? null : 1, circulating: { peggedUSD: 10_000_000 },
  }));
  const extra = Array.from({ length: residuals }, (_v, i) => ({
    id: `residual-${i}`, symbol: `RES${i}`, pegType: "peggedUSD", price: i < residualsMissing ? null : 1, circulating: { peggedUSD: 5_000_000 },
  }));
  return [...canonical, ...extra];
}

describe("handleStatus", () => {
  it.each([
    { match: "UNION ALL", code: "cron-history:read-failed" },
    { match: "AS last_any", code: "scheduler:read-failed" },
    { match: "SELECT COUNT(*) as cnt FROM depeg_events", code: "data-quality:active-depegs:read-failed" },
    { match: "supply-integrity-previous-rows", code: "supply-integrity-value:read-failed" },
    { match: "FROM cache WHERE key = ?", matchBinds: ["stablecoins"], code: "data-quality:stablecoins-cache:read-failed" },
  ])("carries explicit evidence outcomes when $match fails", async ({ code, ...row }) => {
    const now = nowSec();
    const db = fixtureMockD1([{ ...row, rows: [], throwError: new Error("evidence unavailable") }], true);
    const raw = await computeRawStatus(db, now);
    // Cron history is never confirmed: malformed slot metadata fails its query like a rejected read.
    expect(raw.confirmedReadFailures!.includes(code)).toBe(!code.startsWith("cron-history"));
    // The list that decides the run: supply reads in, a missing cache (a finding) out.
    expect(raw.evidenceReadFailures!.includes(code)).toBe(true);
    expect(raw.rawOverallStatus).toBe("healthy");
    const missing = await computeRawStatus(fixtureMockD1([{ match: "FROM cache WHERE key = ?", matchBinds: ["stablecoins"], rows: [], first: null }], true), now);
    expect(missing.evidenceReadFailures).not.toContain("data-quality:stablecoins-cache:read-failed");
    expect(missing.confirmedReadFailures).not.toContain("data-quality:stablecoins-cache:read-failed");
  });

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
  });
  afterEach(cleanupStatusTest);

  it.each(["fresh", "boundary", "stale", "outage", "held", "missing-accepted", "missing", "read-failed", "future"] as const)(
    "shares the public Safety floor and named cause through raw admin status (%s)", async (kind) => {
      const now = nowSec();
      const budget = getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.safetyScores);
      const acceptedAge = kind === "boundary" ? budget.delayedAfterSec
        : kind === "stale" ? budget.delayedAfterSec + 1
        : kind === "outage" ? budget.outageAfterSec + 1
        : kind === "future" ? -3600 : 60;
      const held = kind === "held" || kind === "missing-accepted";
      const publication: V9PublicationHealth = {
        schemaVersion: 2, status: held ? "held" : "current",
        acceptedPublicationGenerationId: kind === "missing-accepted" ? null : "safety-route-generation",
        acceptedAtSec: kind === "missing-accepted" ? null : now - acceptedAge,
        attemptedAtSec: kind === "future" ? now + 3600 : now,
        heldSinceSec: held ? now - 30 : null,
        reasons: held ? [{ code: "redemption-stale" }] : [],
      };
      const db = buildStatusD1Scenario({
        sections: ["sentinel", "publication", "derived", "reserves", "statusState", "cronState"],
        overrides: [
          ...makeMinimalLiveStatusRows(now, null, true).filter((row) =>
            row.match !== "dex_liquidity" && row.match !== "yield_data" && row.match !== "blacklist_events"),
          {
            match: "FROM cache WHERE key = ?", matchBinds: ["report-cards:v9:publication-health"], rows: [],
            first: kind === "missing" ? null : { value: stableJsonStringifyV1(publication), updated_at: publication.attemptedAtSec },
            ...(kind === "read-failed" ? { throwError: new Error("publication health unavailable") } : {}),
          },
          queryFirst("SELECT (? - MAX(updated_at)) as age", { age: 60 }),
          queryFirst("FROM dex_liquidity_publication_generations", null),
          queryFirst("FROM yield_publication_generations", null),
          queryFirst("blacklist-gap-aggregate", {
            total: 0, missing: 0, missing_recent: 0, oldest_gap_age_sec: null,
            never_attempted: 0, repeated_failures: 0, unrecoverable: 0,
          }),
        ],
      });
      const assessment = await assessPublicHealth(db, now);
      const publicHealth = buildPublicHealthResponse(assessment, now);
      const res = await handleStatus({ db, trustedAdmin: true, request: fixtureMakeApiRequest("/api/status?refresh=live", { adminKey: "secret-key" }) });
      const body = StatusResponseSchema.parse(await readJsonResponse(res, 200));
      const expectedStatus = kind === "fresh" || kind === "boundary" || kind === "held" ? "healthy"
        : kind === "outage" ? "stale" : "degraded";
      expect(assessment.safetyScoreImpactStatus).toBe(expectedStatus);
      const readFailed = kind === "read-failed";
      expect(body.availabilityStatus, JSON.stringify(body.causes.availability)).toBe(readFailed ? "healthy" : expectedStatus);
      expect(body.rawOverallStatus).toBe(readFailed ? "healthy" : expectedStatus);
      if (readFailed) expect(body).toMatchObject({ state: null, staleness: { isStale: true } });
      const safetyCauses = body.causes.availability.filter((cause) => cause.code.startsWith("safety_score_publication_"));
      if (expectedStatus === "healthy") {
        expect(safetyCauses).toEqual(kind === "held"
          ? [expect.objectContaining({ code: "safety_score_publication_held", severity: "info" })] : []);
        expect(publicHealth.components?.find((component) => component.id === "safety-scores")?.state).toBe("operational");
      } else {
        const expectedCode = kind === "missing-accepted" ? "safety_score_publication_missing"
          : kind === "stale" || kind === "outage" ? "safety_score_publication_stale"
          : "safety_score_publication_unavailable";
        expect(safetyCauses).toEqual([expect.objectContaining({
          code: expectedCode, severity: readFailed ? "info" : expectedStatus === "stale" ? "critical" : "warning",
        })]);
        expect(body.causes.overall).toContainEqual(safetyCauses[0]);
        expect(publicHealth.components?.find((component) => component.id === "safety-scores")?.state)
          .toBe(kind === "outage" ? "outage" : kind === "stale" ? "delayed" : "degraded");
      }
      if (kind === "read-failed") expect(safetyCauses[0]?.message).toContain("safety-score-publication-read-failed");
      if (kind === "held") expect(safetyCauses[0]?.message).toContain("redemption-stale");
    },
  );

  it("marks on-chain monitor unavailable instead of forcing stale data quality", async () => {
    const now = nowSec();
    const db = fixtureMockD1([
      queryFirst("dex_liquidity", { age: 60 }),
      queryFirst("yield_data", { age: 60 }),
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
      queryFirst("blacklist_events", { total: 0, missing: 0 }),
      staleOnchainRow(now),
    ]);
    const body = await getStatus(db);
    expect(body.dataQuality).toMatchObject({
      onchainSupplyMonitoring: "unavailable", staleOnchainSupply: 0, onchainSupplyDivergences: 0,
    });
    expect(body.dataQualityStatus).toBe("healthy");
    expect(body.causes.dataQuality.some((cause) => cause.code === "onchain_monitor_unavailable")).toBe(true);
    expect(body.causes.overall.some((cause) => cause.code === "onchain_monitor_unavailable")).toBe(true);
    expect(db.getHistory().filter((entry) =>
      entry.sql.includes('metadata LIKE \'%"activePublicationCoverage"%\'')
      && entry.sql.includes('metadata LIKE \'%"activePriceCoverage"%\''),
    )).toHaveLength(1);
  });

  it("counts distinct active coins and their latest chain observation at the window boundaries", async () => {
    const now = nowSec();
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare("INSERT INTO onchain_supply VALUES (?, ?, ?, ?)");
    for (const [id, chain, updatedAt] of [
      ["fresh", "ethereum", now - 60],
      ["fresh", "arbitrum", now - STATUS_ONCHAIN_FRESH_WINDOW_SEC - 1],
      ["boundary", "ethereum", now - STATUS_ONCHAIN_FRESH_WINDOW_SEC],
      ["stale", "ethereum", now - STATUS_ONCHAIN_FRESH_WINDOW_SEC - 1],
      ["active-boundary", "ethereum", now - 3 * 86400],
      ["inactive", "ethereum", now - 3 * 86400 - 1],
    ] as const) insert.run(id, chain, 100, updatedAt);
    expect((await getStatus(db)).dataQuality).toMatchObject({
      onchainSupplyMonitoring: "active", onchainSupplyTrackedCoins: 4,
      staleOnchainSupply: 2, onchainStaleRatio: 0.5, onchainSupplyLatestAt: now - 60,
    });
  });

  it.each([
    { evidence: "legacy", nativeSupply: undefined, divergences: 1 },
    { evidence: "observed native", nativeSupply: 1, divergences: 0 },
    { evidence: "unavailable native", nativeSupply: null, divergences: 0 },
  ])("does not let a tiny on-chain monitor population escalate data quality with $evidence supply", async ({ nativeSupply, divergences }) => {
    const now = nowSec();
    const onchainActiveWindowStart = now - 3 * 24 * 3600;
    const onchainFreshWindowStart = now - STATUS_ONCHAIN_FRESH_WINDOW_SEC;
    const stablecoinsCache = JSON.stringify({
      peggedAssets: [{ id: "kau-kinesis", symbol: "KAU", price: 3000, circulating: { peggedXAU: 90_000_000 }, circulatingNative: nativeSupply }],
    });
    const db = fixtureMockD1([
      { match: "cache WHERE key IN", rows: [makeCacheRow("stablecoins"), makeCacheRow("stablecoin-charts"), makeCacheRow("usds-status"), ...fxRatesCacheRows(now - 60)] },
      queryFirst("dex_liquidity", { age: 60 }),
      queryFirst("yield_data", { age: 60 }),
      { match: "cron_runs", rows: allOkCrons(30) },
      stablecoinsCacheRow(stablecoinsCache, now),
      queryFirst("blacklist_events", { total: 0, missing: 0 }),
      { match: "MAX(updated_at) as latest", matchBinds: [onchainActiveWindowStart], rows: [], first: { latest: now - 60, tracked: 2 } },
      { match: "HAVING latest_update < ?", matchBinds: [onchainActiveWindowStart, onchainFreshWindowStart], rows: [], first: { cnt: 0 } },
      { match: "onchain_supply WHERE updated_at >", matchBinds: [onchainFreshWindowStart], rows: [{ stablecoin_id: "kau-kinesis", total_supply: 1 }, { stablecoin_id: "kag-kinesis", total_supply: 2 }], first: null },
    ]);
    const body = await getStatus(db);
    expect(body.dataQuality).toMatchObject({
      onchainSupplyMonitoring: "active", onchainSupplyTrackedCoins: 2,
      onchainSupplyDivergences: divergences, onchainDivergenceRatio: divergences / 2,
    });
    expect(body.dataQualityStatus).toBe("healthy");
    expect(body.rawOverallStatus).toBe("healthy");
    // `onchain_monitor_low_sample` is suppressed below the structural floor (tracked < 3).
    expect(body.causes.dataQuality.some((cause) => cause.code === "onchain_monitor_low_sample")).toBe(false);
    expect(body.causes.dataQuality.some((cause) => cause.code === "onchain_integrity_stale")).toBe(false);
  });

  it("keeps availability degraded and emits FX fallback causes when usable FX sync is fresh but source data is old", async () => {
    const now = nowSec();
    const db = fixtureMockD1([
      {
        match: "cache WHERE key IN",
        rows: [
          makeCacheRow("stablecoins"), makeCacheRow("stablecoin-charts"), makeCacheRow("usds-status"),
          { key: "fx-rates", updated_at: now - 60, value: JSON.stringify({ peggedEUR: 1.08 }) },
          {
            key: "fx-rates-meta", updated_at: now - 60,
            value: JSON.stringify({
              usableSyncAt: now - 60, mode: "cached-fallback",
              sourceUpdatedAtByPeg: { peggedEUR: now - 8 * 3600 },
              sourceModeByPeg: { peggedEUR: "cached" }, sourceCadenceByPeg: { peggedEUR: "intraday" },
              consecutiveFallbackRuns: 4,
            }),
          },
        ],
      },
      queryFirst("dex_liquidity", { age: 60 }),
      queryFirst("yield_data", { age: 60 }),
      { match: "cron_runs", rows: allOkCrons(30) },
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
      staleOnchainRow(now),
    ]);
    const body = await getStatus(db);
    expect(body.availabilityStatus).toBe("degraded");
    expect(body.caches["fx-rates"]).toMatchObject({ mode: "cached-fallback", sourceStatus: "degraded" });
    expect(body.causes.availability.some((cause) => cause.code === "fx_cached_fallback")).toBe(true);
    expect(body.causes.availability.some((cause) => cause.code === "fx_source_degraded")).toBe(true);
  });

  it.each([
    ["degraded", 600, "healthy", "mint_burn_public_degraded", "info"],
    ["degraded", getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.mintBurn).delayedAfterSec + 1, "degraded", "mint_burn_public_degraded", "warning"],
    ["degraded", getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.mintBurn).degradedAfterSec + 1, "stale", "mint_burn_public_stale", "critical"],
    // A failed run inside budget is a notice; failures surface through success age.
    ["error", 600, "healthy", "mint_burn_public_degraded", "info"],
    ["degraded", null, "stale", "mint_burn_public_stale", "critical"],
  ] as const)("grades mint/burn run %s with success age %s as %s", async (runStatus, successAgeSec, expectedStatus, causeCode, severity) => {
    const now = nowSec();
    const cronRows = Object.keys(fixtureCRON_INTERVALS).map((job) => makeCronRow(job, job === "sync-mint-burn" ? runStatus : "ok", 60));
    const db = fixtureMockD1([
      { match: "SELECT job, item_count, metadata", matchBinds: ["cron-sentinel", "mint-burn-growth-watchdog"], rows: [], first: { job: "mint-burn-growth-watchdog", item_count: 1234, metadata: null } },
      { match: "SELECT status", matchBinds: ["sync-mint-burn"], rows: [], first: { status: runStatus } },
      { match: "as started_at FROM cron_runs WHERE job = ?", matchBinds: ["sync-mint-burn"], rows: [], first: { started_at: successAgeSec == null ? null : now - successAgeSec } },
      { match: "cron_runs", rows: cronRows },
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
      staleOnchainRow(now),
    ], true);
    const body = await getStatus(db);
    expect(body.availabilityStatus).toBe(expectedStatus);
    expect(body.causes.availability.find((cause) => cause.code === causeCode)).toMatchObject({ severity });
  });

  it.each([
    ["degrades availability when three or more circuit groups are open",
      ["circuit:defillama-stablecoins", "circuit:coingecko-prices", "circuit:dexscreener-prices"], "degraded", true],
    ["keeps availability healthy when only live-reserve circuit groups are open",
      ["circuit:live-reserves:ethena", "circuit:live-reserves:feusd-felix", "circuit:live-reserves:mtbill-midas"], "healthy", false],
  ] as const)("%s", async (_name, circuitKeys, expectedStatus, hasOpenCircuitCause) => {
    const now = nowSec();
    const openCircuitValue = (openedAt: number) =>
      JSON.stringify({ state: "open", consecutiveFailures: 3, lastFailureAt: openedAt - 30, lastSuccessAt: null, openedAt });
    const db = fixtureMockD1([
      { match: "cron_runs", rows: allOkCrons(60, false) },
      { match: "key >= 'circuit:' AND key < 'circuit;'", rows: circuitKeys.map((key, i) => ({ key, value: openCircuitValue(now - 600 + i * 60) })) },
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
      staleOnchainRow(now),
    ], true);
    const body = await getStatus(db);
    expect(body.availabilityStatus).toBe(expectedStatus);
    expect(body.causes.availability.some((cause) => cause.code === "open_circuit_groups")).toBe(hasOpenCircuitCause);
  });

  it.each([
    ["low-ratio and not recent", { total: 20000, missing: 40, missing_recent: 0 }, 0.002, 6, false],
    ["an isolated recent blacklist amount gap", { total: 16000, missing: 1, missing_recent: 1 }, 1 / 16000, 8, true],
  ] as const)("keeps data quality healthy for %s", async (_label, counts, ratio, precision, checkNoDegradedCause) => {
    const now = nowSec();
    const db = fixtureMockD1([
      queryFirst("dex_liquidity", { age: 60 }),
      queryFirst("yield_data", { age: 60 }),
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
      queryFirst("blacklist_events", counts),
      staleOnchainRow(now),
    ]);
    const body = await getStatus(db);
    expect(body.dataQuality!.blacklistMissingRatio).toBeCloseTo(ratio, precision);
    expect(body.dataQuality!.blacklistRecentMissingAmounts).toBe(counts.missing_recent);
    if (checkNoDegradedCause) expect(body.causes.dataQuality.some((cause) => cause.code === "blacklist_gaps_degraded")).toBe(false);
    expect(body.dataQualityStatus).toBe("healthy");
  });

  it("keeps queued proof catch-up info-only without changing published gap measurements", async () => {
    const db = fixtureMockD1([
      queryFirst("dex_liquidity", { age: 60 }),
      queryFirst("yield_data", { age: 60 }),
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, nowSec()),
      queryFirst("blacklist-gap-aggregate", { total: 100, missing: 5, missing_recent: 0, classification_missing: 0, classification_watch: 5 }),
    ]);
    const body = await getStatus(db);
    expect(body.dataQuality).toMatchObject({ blacklistMissingAmounts: 5, blacklistMissingRatio: 0.05, blacklistRecentMissingAmounts: 0 });
    expect(body.dataQualityStatus).toBe("healthy");
    expect(body.causes.dataQuality.find((cause) => cause.code === "blacklist_gaps_recent")).toMatchObject({
      severity: "info", message: expect.stringContaining("freezes awaiting proof"),
    });
    expect(JSON.stringify(body)).not.toMatch(/classificationMissingAmounts|classificationWatchCount/);
  });

  it("excludes intentional Tron null amounts but counts recoverable gaps", async () => {
    const now = nowSec();
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
       timestamp, explorer_tx_url, explorer_address_url, amount_status)
      VALUES (?, 'USDT', ?, ?, ?, 'address', ?, 1, ?, '', '', ?)`);
    for (const [id, chain, event, status, age] of [
      ["intentional-blacklist", "tron", "blacklist", "permanently_unavailable", 60],
      ["intentional-unblacklist", "tron", "unblacklist", "permanently_unavailable", 60],
      ["recoverable", "ethereum", "blacklist", "recoverable_pending", BLACKLIST_PROOF_CATCHUP_WINDOW_SEC + 60],
      ["queued", "ethereum", "blacklist", "recoverable_pending", 60],
      ["failed", "tron", "blacklist", "provider_failed", 60],
      ["ambiguous", "ethereum", "blacklist", "ambiguous", 60],
    ] as const) insert.run(id, chain, chain, event, id, now - age, status);
    // Unblacklist events are outside the blacklist/destroy denominator; queued freezes within catch-up are watch-only.
    expect((await getStatus(db)).dataQuality).toMatchObject({
      blacklistTotal: 5, blacklistMissingAmounts: 4, blacklistRecentMissingAmounts: 3, blacklistMissingRatio: 0.8,
    });
  });

  it("returns a degraded fallback payload when the DB health sentinel fails", async () => {
    const db = buildStatusD1Scenario({
      sections: ["sentinel"],
      overrides: [{ match: "SELECT 1", rows: [], throwError: new Error("db down") }],
    });
    const body = await getStatus(db);
    expect(body).toMatchObject({
      dbHealthy: false, availabilityStatus: "stale", dataQualityStatus: "stale", overallStatus: "stale", dataQuality: null,
      reserveComposition: { status: "unavailable", reason: "db-unavailable", configuredCoins: null, freshCoverageRatio: null },
      summary: { unhealthyCrons: null, diagnosticIssueCount: null, unavailableReason: "db-unavailable" },
    });
    expect(body.caches).toEqual({});
    expect(body.causes.availability.some((cause) => cause.code === "db_unhealthy")).toBe(true);
    expect(body.sectionErrors.dataQuality?.code).toBe("db-unavailable");
  });

  it("surfaces cache freshness query failures as availability causes", async () => {
    const now = nowSec();
    const db = fixtureMockD1([
      { match: "cache WHERE key IN", rows: [makeCacheRow("stablecoins"), makeCacheRow("stablecoin-charts"), makeCacheRow("usds-status"), ...fxRatesCacheRows(now - 300)] },
      { match: "dex_liquidity", rows: [], throwError: new Error("dex freshness failed") },
      queryFirst("yield_data", { age: 60 }),
      { match: "GROUP BY job", rows: [{ job: "sync-dex-liquidity", started_at: now - 300 }] },
      { match: "UNION ALL", rows: [], throwError: new Error("cron history unavailable") },
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
      queryFirst("blacklist_events", { total: 0, missing: 0 }),
      staleOnchainRow(now),
    ]);
    const body = await getStatus(db);
    expect(body.availabilityStatus).toBe("healthy");
    expect(body.causes.availability.some((cause) => cause.code === "cache_freshness_query_failed")).toBe(true);
  });

  describe("missing-price breadth and stale ratio", () => {
    it.each([
      {
        name: "stays healthy one below the shared breadth threshold",
        missing: (total: number) => getActiveAssetServiceBreadthThreshold(total)! - 1,
        status: "healthy",
        absent: ["active_price_coverage_breadth_degraded", "missing_prices_degraded", "missing_prices_stale"],
      },
      {
        name: "degrades at the shared breadth threshold",
        missing: (total: number) => getActiveAssetServiceBreadthThreshold(total)!,
        status: "degraded",
        cause: { code: "active_price_coverage_breadth_degraded", severity: "warning" },
        absent: ["missing_prices_degraded", "missing_prices_elevated"],
      },
      {
        name: "goes stale just above the 45% threshold",
        missing: (total: number) => Math.floor(total * 0.45) + 1,
        status: "stale",
        cause: { code: "missing_prices_stale", threshold: 0.45, severity: "critical" },
      },
    ])("$name", async ({ missing: getMissing, status, cause, absent }) => {
      const now = nowSec();
      const total = fixtureACTIVE_STABLECOINS.length;
      const missing = getMissing(total);
      const missingIds = fixtureACTIVE_STABLECOINS.slice(0, missing).map((stablecoin) => stablecoin.id);
      const db = fixtureMockD1([
        buildCoverageRow(now, { price: buildPriceCoverage(total, missingIds) }),
        stablecoinsCacheRow(JSON.stringify({ peggedAssets: buildCanonicalAssets(total, missing) }), now),
      ]);
      const body = await getStatus(db);
      expect(body.dataQualityStatus).toBe(status);
      if (cause) expect(body.causes.dataQuality.find((entry) => entry.code === cause.code)).toMatchObject(cause);
      for (const code of absent ?? []) expect(body.causes.dataQuality.map((entry) => entry.code)).not.toContain(code);
    });
  });

  describe("missingPriceRatio canonical scoping", () => {
    function buildMixedCacheDb(params: {
      canonicalTotal: number;
      canonicalMissing: number;
      residuals: number;
      residualsMissing: number;
      publicationCoverage?: Record<string, unknown>;
      priceCoverage?: Record<string, unknown>;
    }) {
      const now = nowSec();
      const assets = buildCanonicalAssets(params.canonicalTotal, params.canonicalMissing, params.residuals, params.residualsMissing);
      return fixtureMockD1([
        ...(params.publicationCoverage || params.priceCoverage
          ? [buildCoverageRow(now, { publication: params.publicationCoverage, price: params.priceCoverage })]
          : []),
        stablecoinsCacheRow(JSON.stringify({ peggedAssets: assets }), now),
      ]);
    }

    it("excludes DL residuals from the denominator even when they are all unpriced", async () => {
      const canonicalTotal = fixtureACTIVE_STABLECOINS.length;
      const body = await getStatus(buildMixedCacheDb({ canonicalTotal, canonicalMissing: 0, residuals: 100, residualsMissing: 100 }));
      expect(body.dataQualityStatus).toBe("healthy");
      expect(body.dataQuality).toMatchObject({ totalStablecoins: canonicalTotal, missingPrices: 0 });
      const codes = body.causes.dataQuality.map((c) => c.code);
      expect(codes).not.toContain("missing_prices_degraded");
      expect(codes).not.toContain("missing_prices_stale");
    });

    it("counts canonical missing prices without double-counting residuals", async () => {
      const canonicalTotal = fixtureACTIVE_STABLECOINS.length;
      const canonicalMissing = Math.ceil(canonicalTotal * 0.2);
      const body = await getStatus(buildMixedCacheDb({
        canonicalTotal, canonicalMissing, residuals: 50, residualsMissing: 0,
        priceCoverage: buildPriceCoverage(canonicalTotal, fixtureACTIVE_STABLECOINS.slice(0, canonicalMissing).map((c) => c.id)),
      }));
      expect(body.dataQualityStatus).toBe("degraded");
      expect(body.dataQuality).toMatchObject({ totalStablecoins: canonicalTotal, missingPrices: canonicalMissing });
      expect(body.causes.dataQuality.find((c) => c.code === "active_price_coverage_breadth_degraded")).toBeDefined();
    });

    it("names an absent active ID as an info Watch without degrading the admin data-quality plane", async () => {
      const expectedActiveCount = fixtureACTIVE_STABLECOINS.length;
      const missingId = fixtureACTIVE_STABLECOINS[expectedActiveCount - 1]!.id;
      const body = await getStatus(buildMixedCacheDb({
        canonicalTotal: expectedActiveCount - 1, canonicalMissing: 0, residuals: 0, residualsMissing: 0,
        publicationCoverage: {
          complete: false, expectedActiveCount, presentActiveCount: expectedActiveCount - 1,
          waivedActiveCount: 0, missingActiveIds: [missingId], waivedActiveIds: [], expiredWaiverIds: [],
        },
        priceCoverage: buildPriceCoverage(expectedActiveCount, [missingId]),
      }));
      expect(body.dataQualityStatus).toBe("healthy");
      expect(body.dataQuality).toMatchObject({
        totalStablecoins: expectedActiveCount, missingPrices: 1,
        stablecoinPublication: { status: "incomplete", missingActiveIds: [missingId] },
      });
      expect(body.causes.dataQuality.find((cause) => cause.code === "stablecoin_publication_incomplete")).toMatchObject({ severity: "info" });
    });
  });

  describe("onchain_monitor_low_sample structural floor suppression", () => {
    function buildOnchainDb(trackedCoins: number, staleSupply: number) {
      const now = nowSec();
      return fixtureMockD1([
        stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
        queryFirst("SELECT MAX(updated_at) as latest", { latest: now - 60, tracked: trackedCoins }),
        queryFirst("HAVING latest_update", { cnt: staleSupply }),
        { match: "SUM(supply) as total_supply", rows: [] },
      ]);
    }

    it("does not emit onchain_monitor_low_sample when tracked coins are below the structural floor", async () => {
      const body = await getStatus(buildOnchainDb(2, 1));
      expect(body.causes.dataQuality.map((c) => c.code)).not.toContain("onchain_monitor_low_sample");
    });

    it("still emits onchain_monitor_low_sample when tracked coins are in the partial-coverage band [3, 9]", async () => {
      const body = await getStatus(buildOnchainDb(6, 1));
      expect(body.causes.dataQuality.find((c) => c.code === "onchain_monitor_low_sample")).toMatchObject({ severity: "info" });
    });
  });

  describe("summary.transitionsLast24h", () => {
    const buildTransitionCountDb = (transitionsLast24h: number | null) => fixtureMockD1([
      stablecoinsCacheRow(USDT_CACHE_PAYLOAD, nowSec()),
      queryFirst("FROM status_transitions WHERE scope", transitionsLast24h === null ? null : { cnt: transitionsLast24h }),
    ]);

    it("reports unavailable when the transitions aggregate returns no observation", async () => {
      const body = await getStatus(buildTransitionCountDb(null));
      expect(body.summary).toMatchObject({ transitionsLast24h: null, transitionsUnavailableReason: "status-transitions-read-failed" });
    });

    it("reports an observed zero without an unavailable reason", async () => {
      const body = await getStatus(buildTransitionCountDb(0));
      expect(body.summary).toMatchObject({ transitionsLast24h: 0, transitionsUnavailableReason: null });
    });

    it("keeps a rejected transition read null and carries its machine-readable error", async () => {
      const raw = await computeRawStatus(fixtureMockD1([
        { match: "FROM status_transitions WHERE scope", rows: [], throwError: new Error("transitions unavailable") },
      ], true), nowSec());
      expect(raw.summary).toMatchObject({ transitionsLast24h: null, transitionsUnavailableReason: "status-transitions-read-failed" });
      expect(raw.sectionErrors.statusTransitions?.code).toBe("status-transitions-read-failed");
      expect(raw.evidenceReadFailures).toContain("status-transitions-read-failed");
    });
  });

  // handleStatus must be read-only w.r.t. status_state; status-self-check is the sole writer.
  describe("handleStatus — read-only w.r.t. status_state", () => {
    const expectNoStatusWrites = (db: ReturnType<typeof fixtureMockD1>) => {
      const writes = db.getHistory().filter((entry) => /INSERT INTO status_state|UPDATE status_state|INSERT INTO status_transitions/i.test(entry.sql));
      expect(writes).toEqual([]);
    };

    it("does not write status_state when snapshot is stale", async () => {
      const now = nowSec();
      const db = fixtureMockD1([
        stablecoinsCacheRow(USDT_CACHE_PAYLOAD, now),
        queryFirst("FROM status_state", {
          scope: "global", current_status: "healthy", raw_status: "healthy",
          last_evaluated_at: now - 3600, last_changed_at: now - 3600,
          consecutive_healthy: 5, consecutive_degraded: 0, consecutive_stale: 0, confidence: 0.9, causes_json: "[]",
        }),
      ]);
      const body = await getStatus(db);
      expectNoStatusWrites(db);
      expect(body.staleness?.isStale).toBe(true);
    });

    it("returns fallback state when snapshot is absent (first boot), without writing", async () => {
      const db = fixtureMockD1([
        stablecoinsCacheRow(USDT_CACHE_PAYLOAD, nowSec()),
        queryFirst("FROM status_state", null),
      ]);
      const body = await getStatus(db);
      expectNoStatusWrites(db);
      // Unmocked reads here are proven read failures: with no row, no fallback state (ADR-42).
      expect(body).toMatchObject({ state: null, staleness: { isStale: true } });
    });
  });
});
