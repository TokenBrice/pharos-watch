import { afterEach, describe, expect, it } from "vitest";
import { pendingClosureRevision } from "../depeg-pending";
import { makePendingDepegRow } from "../../test-helpers/pending-depeg-fixtures";
import { mockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible";
import { FROZEN_IDS } from "@shared/lib/stablecoins/registry";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { PSI_HISTORICAL_PRICE_GAP_REVIEWS, STABLECOIN_PRICE_GAP_REVIEWS, type StablecoinPriceGapReview } from "../stablecoin-publication-reviews";
import {
  assessDepegObservationGaps,
  checkDdrEligibleUnsealed,
  checkDepegDetectionCensus,
  checkDepegDexSuppression,
  checkDepegOpenCoverage,
  checkDepegPendingConfirmation,
  DEPEG_BLIND_EVENT_REVIEWS,
  DEPEG_NO_PARITY_QUOTE_REVIEWS,
  DepegBlindEventReviewSchema,
  resolveDepegBlindEventReviews,
} from "../canary-checks-depeg";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import { checkSupplyHistoryDailyCoverage } from "../canary-checks-supply";
import {
  buildSupplySnapshotCompletionMarker,
  buildSupplySnapshotCoverageExpectation,
} from "../supply-snapshot-completion";
import {
  BLACKLIST_ROSTER_BASELINE_KEY,
  MINT_BURN_PUBLICATION_BASELINE_KEY,
  checkBlacklistRosterCoverage,
  checkMintBurnPublicationCoverage,
} from "../canary-checks-mintburn";
import { aggregateFlowCacheKey } from "../mint-burn-flow-cache-keys";
import {
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION,
} from "../blacklist-cache-keys";

const fixtures = createLatestSchemaFixtureTracker();
const psi = PSI_HISTORICAL_PRICE_GAP_REVIEWS as StablecoinPriceGapReview[];
const gaps = STABLECOIN_PRICE_GAP_REVIEWS as StablecoinPriceGapReview[];
const gapCount = gaps.length;
const authored = psi.slice();
const [review] = DEPEG_BLIND_EVENT_REVIEWS; // USD: no reference-market hold
const structural = { ...review, durability: "structural", expiresAt: review.reviewedAt + 60 * 86400 };
const susdReview = DEPEG_NO_PARITY_QUOTE_REVIEWS.find(({ stablecoinId }) => stablecoinId === "susd-solayer")!;
const susdReviewExpiry = susdReview.expiresAt;

const NOW = 1_775_900_000;
const recoverySources = [
  { protocol: "uniswap", sourceFamily: "uniswap", chain: "ethereum", price: 0.999, tvl: 5_000_000, observedAt: NOW - 60, aggregateObservedAt: NOW - 60 },
  { protocol: "curve", sourceFamily: "curve", chain: "ethereum", price: 1.001, tvl: 4_000_000, observedAt: NOW - 60, aggregateObservedAt: NOW - 60 },
];

function suppressionRow(stablecoin_id: string, price_sources_json: string, candidate_count: number) {
  return { stablecoin_id, price_sources_json, candidate_count, dex_price_usd: 0.999,
    primary_price_at_calc: 0.985, deviation_from_primary_bps: 142, source_total_tvl: 9_000_000 };
}

const USD_IDS = [...PSI_ELIGIBLE_META_BY_ID]
  .filter(([, meta]) => meta.flags.pegCurrency === "USD")
  .map(([id]) => id);
const NON_USD_ID = [...PSI_ELIGIBLE_META_BY_ID].find(([, meta]) => meta.flags.pegCurrency !== "USD")?.[0];

function censusJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ scope: "psi-non-nav-before-supply-floor", evaluatedAt: NOW - 120, eligibleCount: 100, observedCount: 98,
    unavailableCount: 2, belowFloorCount: 0, reasonCounts: { "asset-absent": 2 }, ...overrides });
}

function censusRow(overrides: Record<string, unknown> = {}) {
  return { started_at: NOW - 60, census_json: censusJson(), pipeline_succeeded: 1, unavailable_reason: null, ...overrides };
}

const censusDb = (...rows: Record<string, unknown>[]) => mockD1([{ match: "pharos:depeg-census-runs", rows }]);
const suppressionDb = (rows: Record<string, unknown>[]) => mockD1([{ match: "pharos:depeg-dex-suppression-canary", rows }]);

function openUsdEvents(sqlite: ReturnType<typeof fixtures.open>["sqlite"]) {
  return sqlite.prepare(`INSERT INTO depeg_events
    (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference,
      last_trusted_price_at, price_coverage_gap_started_at)
    VALUES (?, ?, ?, 'peggedUSD', 'below', 150, ?, 0.985, 1, ?, ?)`);
}

function pending(first: Record<string, unknown>, rows: Record<string, unknown>[] = []) {
  return mockD1([
    { match: "pharos:depeg-pending-confirmation-canary", first, rows: [] },
    { match: "pharos:depeg-pending-aged-candidates", rows },
  ]);
}

describe("depeg canary checks", () => {
  afterEach(() => {
    fixtures.closeAll();
    psi.splice(0, psi.length, ...authored);
    gaps.length = gapCount;
    susdReview.expiresAt = susdReviewExpiry;
  });

  it("reports a completed census as healthy and keeps the counters", async () => {
    const result = await checkDepegDetectionCensus(censusDb(censusRow(), censusRow({ started_at: NOW - 960 })), NOW);

    expect(result).toMatchObject({ status: "ok", severity: "info", executionStatus: "completed", metadata: {
      eligibleCount: 100, observedCount: 98, unavailableCount: 2, unavailableShare: 0.02, maxAgeSec: CRON_INTERVALS["sync-stablecoins"] * 2,
    } });
  });

  it("degrades when no run completed the detection pass", async () => {
    const db = censusDb(censusRow({ census_json: null, pipeline_succeeded: 0, unavailable_reason: "depeg-detection-error" }));

    expect(await checkDepegDetectionCensus(db, NOW)).toMatchObject({
      status: "degraded", error: "depeg-census-missing", metadata: { unavailableReason: "depeg-detection-error" },
    });
  });

  it("degrades when the newest completed census misses two producer intervals", async () => {
    const db = censusDb(censusRow({ started_at: NOW - CRON_INTERVALS["sync-stablecoins"] * 2 - 60 }));

    expect(await checkDepegDetectionCensus(db, NOW)).toMatchObject({ status: "degraded", error: expect.stringContaining("census is") });
  });

  it("requires two consecutive material census losses instead of one noisy run", async () => {
    const lossy = censusRow({ census_json: censusJson({ unavailableCount: 20, observedCount: 80 }) });
    const healthy = censusRow({ started_at: NOW - 960 });

    const oneRun = await checkDepegDetectionCensus(censusDb(lossy, healthy), NOW);
    expect(oneRun.status).toBe("ok");

    const twoRuns = await checkDepegDetectionCensus(censusDb(lossy, { ...lossy, started_at: NOW - 960 }), NOW);
    expect(twoRuns).toMatchObject({
      status: "degraded", error: expect.stringContaining("two consecutive runs"), metadata: { unavailableShare: 0.2, priorUnavailableShare: 0.2 },
    });
  });

  it("leaves the baseline unavailable when the preceding completed census is invalid", async () => {
    const census_json = censusJson({ unavailableCount: 8, observedCount: 92 });
    const prior = censusRow({ started_at: NOW - 960, census_json: censusJson({ unavailableCount: -1 }) });
    const db = censusDb(censusRow({ census_json }), prior, censusRow({ started_at: NOW - 1860, census_json }));
    expect(await checkDepegDetectionCensus(db, NOW)).toMatchObject({ status: "ok", metadata: {
      priorRunStartedAt: prior.started_at, priorUnavailableShare: null, priorActionableUnavailableShare: null,
    } });
  });

  it("skips same-second completed census rows when comparing losses", async () => {
    const lossy = censusRow({ census_json: censusJson({ unavailableCount: 8, observedCount: 92 }) });
    const healthy = censusRow({ started_at: NOW - 960 });
    expect(await checkDepegDetectionCensus(censusDb(lossy, lossy, healthy), NOW)).toMatchObject({
      status: "ok", metadata: { priorRunStartedAt: healthy.started_at, priorActionableUnavailableShare: 0.02 },
    });
  });

  it("reports its own read failure as a failed measurement, not a producer finding", async () => {
    const db = mockD1([{ match: "pharos:depeg-census-runs", throwError: new Error("D1_ERROR: overloaded"), rows: [] }]);

    expect(await checkDepegDetectionCensus(db, NOW)).toMatchObject({
      status: "error", executionStatus: "failed", executionFailureReason: "canary-source-unavailable",
    });
  });

  const gap = "primary-unusable";
  it.each([
    ["nominal", true, gap, 0, {}, 0],
    ["unreviewed", false, gap, 0, {}, 1],
    ["reviewed", false, gap, 0, {}, 0],
    ["expired", false, gap, 1, {}, 1],
    ["future", false, gap, -1, {}, 1],
    ["wrong mechanism", true, "supply-unavailable", 0, {}, 1],
    ["truncated", true, gap, 0, { unavailableIdsTruncated: true }, 1],
    ["dropped", true, gap, 0, { unavailableIdsDropped: true }, 1],
    ["legacy", true, gap, 0, { unavailableAssets: undefined }, 1],
    ["malformed", true, gap, 0, { unavailableIdsDropped: "invalid" }, 1],
    ["incomplete", true, gap, 0, { unavailableAssets: [] }, 1],
    ["psi", false, gap, 0, {}, 0],
    ["psi empty", false, gap, 0, {}, 1],
    ["psi active", false, gap, 0, {}, 1],
    ["psi expired", false, gap, 1, {}, 1],
    ["psi future", false, gap, -1, {}, 1],
    ["psi http", false, gap, 0, {}, 1],
    ["closure", false, gap, 0, {}, 0],
    ["reopening wait", false, gap, 0, {}, 0],
    ["reopened", false, gap, 0, {}, 1],
  ] as const)("grades actionable census gaps: %s", async (kind, nominal, reason, reviewClock, overrides, actionable) => {
    const review = kind === "psi" ? psi[0] : gaps[0];
    if (kind === "psi") expect([review?.reviewedAt, review?.expiresAt]).toEqual(
      [Date.UTC(2026, 11, 19, 13, 3) / 1000, Date.UTC(2027, 0, 3, 13, 3) / 1000],
    );
    if (kind !== "psi") psi.length = 0;
    const reopen = Date.UTC(2026, 10, 8, 23) / 1000;
    const market = ["closure", "reopening wait", "reopened"].includes(kind);
    const now = market ? reopen + 1_801
      : reviewClock > 0 ? review.expiresAt : reviewClock < 0 ? review.reviewedAt - 1 : review.reviewedAt + 60;
    const evaluatedAt = market ? reopen + (kind === "closure" ? -1 : kind === "reopened" ? 1_800 : 1_799) : now;
    const id = kind.startsWith("psi") ? "ust-terra"
      : market ? "audm-mento" : kind === "unreviewed" ? "unreviewed" : review.stablecoinId;
    if (kind.startsWith("psi") && kind !== "psi empty" && kind !== "psi") {
      (kind === "psi active" ? gaps : psi).push({ ...review, stablecoinId: id,
        sources: kind === "psi http" ? ["http://example.com"] : review.sources });
    }
    const row = censusRow({ started_at: now - 60, census_json: censusJson({ evaluatedAt, eligibleCount: 10,
      observedCount: 9, unavailableCount: 1, reasonCounts: { [reason]: 1 }, unavailableIdsTruncated: false,
      unavailableAssets: [{ id, reason, reviewedNominalReference: nominal }], ...overrides }) });
    if (kind === "psi empty") expect(JSON.stringify(assessDepegObservationGaps(JSON.parse(row.census_json), now)))
      .toBe('{"unavailableIdsComplete":true,"acknowledgedUnavailableIds":{"reviewedNominalReference":[],"scheduledMarketClosure":[],"reviewedPriceGap":[],"noParityQuoteByDesign":[]},"actionableUnavailableIds":["ust-terra"],"actionableReasonCounts":{"primary-unusable":1},"acknowledgedUnavailableCount":0,"actionableUnavailableCount":1}');
    const result = await checkDepegDetectionCensus(mockD1([{ match: "pharos:depeg-census-runs",
      rows: [row, { ...row, started_at: now - 960 }] }]), now);
    expect(result).toMatchObject({ status: actionable ? "degraded" : "ok", metadata: {
      ...(kind === "psi" && { acknowledgedUnavailableIds: { reviewedPriceGap: [id] } }),
      unavailableCount: 1, unavailableShare: 0.1, acknowledgedUnavailableCount: 1 - actionable,
      actionableUnavailableCount: actionable, actionableUnavailableIds: "unavailableAssets" in overrides
        || "unavailableIdsTruncated" in overrides || "unavailableIdsDropped" in overrides ? null : actionable ? [id] : [],
    } });
  });

  it.each([
    ["observed valuation", true, {}, true],
    ["legacy asset", undefined, {}, false],
    ["malformed evidence", "true", {}, false],
    ["truncated", true, { unavailableIdsTruncated: true }, false],
    ["malformed truncation", true, { unavailableIdsTruncated: "false" }, false],
    ["incomplete census", true, { unavailableAssets: [] }, false],
    ["missing assets", true, { unavailableAssets: undefined }, false],
    ["wrong asset", true, {}, false],
    ["wrong gate", true, { reasonCounts: { "supply-unavailable": 1 } }, false],
    ["future review", true, {}, false],
    ["expired review", true, {}, false],
    ["eight-day review", true, {}, false],
  ] as const)("grades the sUSD review for %s", async (kind, evidence, overrides, acknowledged) => {
    const { reviewedAt, expiresAt } = susdReview;
    if (kind === "eight-day review") susdReview.expiresAt = reviewedAt + 8 * 86_400;
    const now = kind === "expired review" ? expiresAt : kind === "future review" ? reviewedAt - 1 : reviewedAt;
    const id = kind === "wrong asset" ? "usdc-circle" : "susd-solayer";
    const reason = kind === "wrong gate" ? "supply-unavailable" : gap;
    const row = censusRow({ started_at: now - 60, census_json: censusJson({ evaluatedAt: now, unavailableCount: 1,
      observedCount: 99, reasonCounts: { [gap]: 1 }, unavailableAssets: [
        { id, reason, reviewedNominalReference: false, observedNonParityProtocolRedeem: evidence },
      ], ...overrides }) });
    expect(await checkDepegDetectionCensus(censusDb(row), now)).toMatchObject({ status: "ok", metadata: {
      unavailableCount: 1, actionableUnavailableCount: acknowledged ? 0 : 1,
      acknowledgedUnavailableIds: { noParityQuoteByDesign: acknowledged ? [id] : [] },
    } });
  });

  it("limits the authored sUSD review to seven days", () => {
    expect(susdReview.reviewedAt).toBe(Date.UTC(2026, 11, 19, 13, 3) / 1000);
    expect(susdReview.expiresAt - susdReview.reviewedAt).toBeLessThanOrEqual(7 * 86_400);
  });

  it("keeps census losses actionable when the ID list names a reason the census never counted", async () => {
    const now = susdReview.reviewedAt;
    const row = censusRow({ started_at: now - 60, census_json: censusJson({ evaluatedAt: now, observedCount: 94,
      unavailableCount: 6, reasonCounts: { [gap]: 1, "asset-absent": 5 }, unavailableAssets: [
        { id: "susd-solayer", reason: gap, reviewedNominalReference: false, observedNonParityProtocolRedeem: true },
        { id: "extra", reason: "supply-unavailable", reviewedNominalReference: false },
      ] }) });
    expect(await checkDepegDetectionCensus(censusDb(row, { ...row, started_at: now - 960 }), now)).toMatchObject({
      status: "degraded", metadata: { unavailableIdsComplete: false, actionableUnavailableShare: 0.06 },
    });
  });

  it.each([
    ["all classes listed", false],
    ["non-primary classes truncated after primary-unusable", true],
  ] as const)("acknowledges primary-unusable and names other gap classes as actionable: %s", async (_kind, truncated) => {
    const now = susdReview.reviewedAt;
    const others = [
      { id: "bad-ref", reason: "invalid-reference", reviewedNominalReference: false },
      { id: "no-native", reason: "native-quote-unavailable", reviewedNominalReference: false },
    ] as const;
    const row = censusRow({ started_at: now - 60, census_json: censusJson({ evaluatedAt: now, observedCount: 97,
      unavailableCount: 3, reasonCounts: { [gap]: 1, "invalid-reference": 1, "native-quote-unavailable": 1 },
      unavailableIdsTruncated: truncated, unavailableAssets: [
        { id: "susd-solayer", reason: gap, reviewedNominalReference: false, observedNonParityProtocolRedeem: true },
        ...(truncated ? others.slice(0, 1) : others),
      ] }) });
    expect(await checkDepegDetectionCensus(censusDb(row, { ...row, started_at: now - 960 }), now)).toMatchObject({
      metadata: { unavailableIdsComplete: true, acknowledgedUnavailableCount: 1, actionableUnavailableCount: 2,
        acknowledgedUnavailableIds: { noParityQuoteByDesign: ["susd-solayer"] },
        actionableUnavailableIds: truncated ? ["bad-ref"] : ["bad-ref", "no-native"],
        actionableReasonCounts: { "invalid-reference": 1, "native-quote-unavailable": 1 } },
    });
  });

  it.each([
    [100, 0, { [gap]: 1 }],
    [99, 1, { [gap]: 1, "asset-absent": 1 }],
    [100, 1, { [gap]: 1 }],
  ] as const)("rejects malformed census counts (observed=%s, unavailable=%s, reasons=%j)", async (observedCount, unavailableCount, reasonCounts) => {
    const now = susdReview.reviewedAt;
    const row = censusRow({ started_at: now - 60, census_json: censusJson({ evaluatedAt: now,
      observedCount, unavailableCount, reasonCounts, unavailableAssets: [
        { id: "susd-solayer", reason: gap, reviewedNominalReference: false, observedNonParityProtocolRedeem: true },
      ] }) });
    const prior = censusRow({ started_at: now - 960, census_json: censusJson({ evaluatedAt: now - 960 }) });
    expect(await checkDepegDetectionCensus(censusDb(row, prior), now)).toMatchObject({
      status: "error", executionStatus: "failed", executionFailureReason: "depeg-census-invalid",
      error: "depeg-census-invalid", metadata: { latestRunAt: row.started_at },
    });
  });

  it("fails the measurement when a completed run omits the census", async () => {
    const db = censusDb(censusRow({ census_json: null }));
    expect(await checkDepegDetectionCensus(db, NOW)).toMatchObject({
      executionStatus: "failed", executionFailureReason: "depeg-census-invalid",
    });
  });

  it.each([[22, 0], [23, 2]])("acknowledges metal-market holds only inside a closure (Sunday %s:00 UTC)", (hour, actionable) => {
    const evaluatedAt = Date.UTC(2026, 10, 15, hour) / 1000;
    const gaps = assessDepegObservationGaps({ scope: "psi-non-nav-before-supply-floor", evaluatedAt, eligibleCount: 9,
      observedCount: 7, unavailableCount: 2, belowFloorCount: 0, reasonCounts: { "reference-market-closed": 2 } }, evaluatedAt);
    expect([gaps.actionableUnavailableCount, gaps.actionableReasonCounts])
      .toEqual([actionable, actionable ? { "reference-market-closed": 2 } : {}]);
  });

  it("projects the census from persisted cron_runs metadata", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(
      `INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata)
       VALUES ('sync-stablecoins', ?, 1000, 'ok', 400, ?)`,
    );
    const metadata = (census: string) =>
      JSON.stringify({ capabilities: { stablecoinsCache: true, depegPipeline: true }, quality: { depegObservation: JSON.parse(census) } });
    insert.run(NOW - 60, metadata(censusJson()));
    insert.run(NOW - 960, metadata(censusJson({ observedCount: 100, unavailableCount: 0, reasonCounts: {} })));

    expect(await checkDepegDetectionCensus(db, NOW)).toMatchObject({ status: "ok", metadata: {
      runStartedAt: NOW - 60, eligibleCount: 100, observedCount: 98, unavailableCount: 2, reasonCounts: { "asset-absent": 2 },
    } });
  });

  it("uses the outcome/clock index for the unconfirmed-severe lookback", async () => {
    const { sqlite } = fixtures.open();
    const plan = (
      sqlite.prepare(
        `EXPLAIN QUERY PLAN
           SELECT COUNT(*) FROM depeg_pending_outcomes
           WHERE outcome = 'unconfirmed-severe' AND outcome_at >= ?`,
      ).all(NOW - 86_400) as Array<{ detail?: string }>
    )
      .map((row) => row.detail ?? "")
      .join("\n");

    expect(plan).toContain("idx_depeg_pending_outcomes_outcome_time");
  });

  it("keeps quiet when no candidate is pending", async () => {
    const db = pending({ severe_recent: 0, stalled_count: 0, pending_count: 0, oldest_first_seen: null });

    expect(await checkDepegPendingConfirmation(db, NOW)).toMatchObject({ status: "ok", metadata: { pendingCount: 0, unconfirmedSevereRecent: 0 } });
  });

  it("errors when an extreme move expired without a public event", async () => {
    const db = pending({ severe_recent: 1, stalled_count: 0, pending_count: 0, oldest_first_seen: null });

    expect(await checkDepegPendingConfirmation(db, NOW)).toMatchObject({
      status: "error", error: expect.stringContaining("expired unconfirmed"), metadata: { unconfirmedSevereRecent: 1 },
    });
  });

  it("errors when a candidate outlives every dynamic expiry limit", async () => {
    const db = pending({ severe_recent: 0, stalled_count: 2, pending_count: 2, oldest_first_seen: NOW - 20_000 }, [
      { stablecoin_id: "usdt-tether", first_seen_at: NOW - 20_000 },
      { stablecoin_id: "usdc-circle", first_seen_at: NOW - 15_000 },
    ]);

    expect(await checkDepegPendingConfirmation(db, NOW)).toMatchObject({
      status: "error", error: expect.stringContaining("outlived every dynamic expiry limit"), metadata: {
        stalledExpiredCount: 2, pending: [{ stablecoinId: "usdt-tether", ageSec: 20_000 }, { stablecoinId: "usdc-circle", ageSec: 15_000 }],
      },
    });
  });

  it.each([
    ["keeps a candidate that is legitimately inside the extended confirmation window", 3000, "large-cap", false],
    ["errors when a non-extreme candidate outlives the extended expiry limit", 9060, "large-cap", true],
    ["keeps an extreme-move candidate inside its severe expiry limit", 9600, "extreme-move", false],
  ] as const)("%s", async (_title, age, reason, expired) => {
    const db = pending({ severe_recent: 0 }, [{ stablecoin_id: "usdt-tether", first_seen_at: NOW - age, reason }]);
    expect(await checkDepegPendingConfirmation(db, NOW)).toMatchObject({
      status: expired ? "error" : "ok",
      ...(expired ? { error: expect.stringContaining("outlived every dynamic expiry limit") } : {}),
      metadata: expired ? { stalledExpiredCount: 1 } : { olderThanBaseExpiryCount: 1, stalledExpiredCount: 0 },
    });
  });

  it.each([
    [9_060, 0, "fresh", "large-cap"],
    [9_060, 0, "expired", "large-cap"],
    [9_060, 0, "renewed-marker", "large-cap"],
    [9_060, 0, "legacy-write", "large-cap"],
    [9_060, 0, "missing", "large-cap"],
    [200_000, 1, "fresh", "large-cap"],
    [200_000, 1, "fresh", "large-cap+extreme-move"],
  ] as const)("requires a recent candidate-specific hold for age %s with %s blind events and %s verdict", async (age, blind, verdict, reason) => {
    const heldAt = verdict === "missing" ? null : (verdict === "expired" || verdict === "renewed-marker") ? NOW - 901 : NOW - 60;
    const row = makePendingDepegRow({ stablecoin_id: "xaut-tether", first_seen_at: NOW - age,
      reason, reference_market_held_at: heldAt });
    const db = pending({ severe_recent: 0 }, [{ ...row, peer_basis_json: JSON.stringify({ closureRevision: pendingClosureRevision(row) }),
      ...(verdict === "renewed-marker" && { reference_market_held_at: NOW - 60 }),
      ...(verdict === "legacy-write" && { last_price: 0.75 }) }]);
    const exempted = verdict === "fresh" && age === 9_060;
    expect(await checkDepegPendingConfirmation(db, NOW)).toMatchObject({
      status: exempted ? "ok" : "error", metadata: { referenceMarketHeldCount: exempted ? 1 : 0 },
    });
    const now = Date.UTC(2026, 10, 15, 16) / 1000;
    const { db: events, sqlite } = fixtures.open();
    sqlite.prepare(`INSERT INTO depeg_events (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price,
      peg_reference, last_trusted_price_at) VALUES ('xaut-tether', 'XAUT', 'peggedGOLD', 'below', -200, ?, 3800, 3880, ?)`).run(now - 3e5, now - age);
    const close = Date.UTC(2026, 10, 13, 22) / 1000;
    sqlite.prepare("UPDATE depeg_events SET price_coverage_gap_started_at = ?").run(close + 60);
    expect(await checkDepegOpenCoverage(events, now)).toMatchObject({ metadata: { blindEventCount: blind } });
    if (blind) expect(await checkDepegOpenCoverage(events, close + 60)).toMatchObject({
      metadata: { blindEventCount: 1 },
    });
  });

  it("names open events whose trusted price stopped advancing", async () => {
    const db = mockD1([
      { match: "pharos:depeg-census-runs", rows: [] },
      { match: "pharos:depeg-open-coverage-canary", rows: [{ id: 7, stablecoin_id: "usdt-tether", symbol: "USDT", last_trusted_price_at: NOW - 5_001,
        price_coverage_gap_started_at: NOW - 4_501, total_count: 1, acknowledged_count: 0, acknowledged_ids_json: "[]" }] },
    ]);

    expect(await checkDepegOpenCoverage(db, NOW)).toMatchObject({
      status: "degraded", error: expect.stringContaining("USDT(usdt-tether)"),
      metadata: { blindEventCount: 1, events: [{ eventId: 7, stablecoinId: "usdt-tether", blindAgeSec: 4_501 }] },
    });
  });

  it.each(["fresh", "stale", "future", "missing", "reviewed", "large", "cut", "omitted"])("partitions dead-band notices: %s", async (kind) => {
    const now = review.reviewedAt;
    const { db, sqlite } = fixtures.open();
    const id = kind === "reviewed" ? review.stablecoinId : "usdt-tether";
    const receipt = { eventId: review.eventId, stablecoinId: id, evidenceKind: "dex-aggregate", evaluatedAt: now,
      price: 0.992, deviationBps: -80, contributorCount: kind === "large" ? 30 : kind === "cut" ? 3 : 2, pricedTvlUsd: 2e6, publishedAt: now, aggregateObservedAt: now,
      contributors: Array.from({ length: kind === "large" ? 30 : 2 }, (_, i) => ["direct_api", "cg_onchain"][i % 2]).map((family) => ({ family, protocol: family, chain: "ethereum",
        price: 0.992, deviationBps: -80, tvlUsd: 1e6, aggregateObservedAt: now,
        observedAt: now - (kind === "stale" ? 2101 : kind === "future" ? -1 : 30) })) };
    openUsdEvents(sqlite).run(review.eventId, id, "COIN", now - 8000, now - 5000, null);
    sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-stablecoins', ?, 1, 'ok', ?)")
      .run(now, JSON.stringify({ capabilities: { depegPipeline: true }, quality: { depegObservation:
        JSON.parse(censusJson({ evaluatedAt: now, deadBandNoticesOmittedCount: 1, deadBandNotices: ["missing", "omitted"].includes(kind) ? undefined : [receipt] })) } }));
    const unresolved = kind === "fresh" ? 1 : 0;
    const acknowledged = kind === "reviewed" ? 1 : 0;
    expect(await checkDepegOpenCoverage(db, now)).toMatchObject({ status: unresolved || acknowledged ? "ok" : "degraded",
      metadata: { blindEventCount: 1, unresolvedBlindEventCount: unresolved,
        actionableBlindEventCount: 1 - unresolved - acknowledged, acknowledgedBlindEventCount: acknowledged,
        unresolvedBlindEvents: unresolved ? [receipt] : [] } });
  });

  it.each(["reviewed", "unreviewed", "new-event", "expired", "future"])("grades only actionable blind events: %s", async (kind) => {
    const now = kind === "expired" ? review.expiresAt : review.reviewedAt - (kind === "future" ? 1 : 0);
    const id = kind === "unreviewed" ? "usdt-tether" : review.stablecoinId;
    const { db, sqlite } = fixtures.open();
    openUsdEvents(sqlite).run(review.eventId + (kind === "new-event" ? 1 : 0), id, "COIN", now - 8000, now - 5000, null);
    const acknowledged = kind === "reviewed" ? 1 : 0;
    expect(await checkDepegOpenCoverage(db, now)).toMatchObject({ status: acknowledged ? "ok" : "degraded",
      metadata: { blindEventCount: 1, acknowledgedBlindEventCount: acknowledged, actionableBlindEventCount: 1 - acknowledged,
        acknowledgedBlindEvents: acknowledged ? [expect.objectContaining({ stablecoinId: id })] : [],
        actionableBlindEvents: acknowledged ? [] : [expect.objectContaining({ stablecoinId: id })] } });
  });

  it.each([{ owner: "" }, { reason: " " }, { sources: [] }, { sources: ["http://example.com"] }, { sources: ["https://"] },
    { reviewedAt: NaN }, { stablecoinId: "unknown" }, { expiresAt: review.reviewedAt + 14 * 86400 + 1 },
    { ...structural, durability: "standard" }, { ...structural, expiresAt: structural.expiresAt + 1 },
  ])("ignores malformed blind reviews: %j", (overrides) => {
    expect(resolveDepegBlindEventReviews(review.reviewedAt, [{ ...review, ...overrides }]).size).toBe(0);
  });

  it("validates the blind review registry and rejects duplicates", () => {
    const at = Date.UTC(2026, 11, 19, 13, 3) / 1000;
    for (const entry of DEPEG_BLIND_EVENT_REVIEWS) {
      expect([DepegBlindEventReviewSchema.safeParse(entry).success, entry.expiresAt - entry.reviewedAt]).toEqual([true, 14 * 86400]);
    }
    expect([...resolveDepegBlindEventReviews(at).keys()]).toEqual([91042, 90793, 90804, 91037, 90807, 90773, 90738]);
    // A later-cohort review is future at this clock and outlives the cohort.
    const later = { ...review, eventId: 1, reviewedAt: at + 7 * 86400, expiresAt: at + 21 * 86400 };
    expect(resolveDepegBlindEventReviews(at, [later]).size).toBe(0);
    expect([...resolveDepegBlindEventReviews(at + 15 * 86400, [...DEPEG_BLIND_EVENT_REVIEWS, later]).keys()]).toEqual([1]);
    expect(resolveDepegBlindEventReviews(at + 14 * 86400).size).toBe(0);
    expect(resolveDepegBlindEventReviews(review.reviewedAt, [review, review]).size).toBe(0);
    expect(resolveDepegBlindEventReviews(review.reviewedAt, [review, { ...review, reason: "" }]).size).toBe(0);
    expect(resolveDepegBlindEventReviews(structural.expiresAt - 1, [structural]).get(review.eventId)).toEqual(structural);
    expect(resolveDepegBlindEventReviews(structural.expiresAt, [structural]).size).toBe(0);
  });

  it.each([60, 4500])("uses the newer trusted clock when an old continuity gap survives a fresh at-par observation (%s)", async (age) => {
    const { db, sqlite } = fixtures.open();
    openUsdEvents(sqlite).run(null, "usdt-tether", "USDT", NOW - 8_000, NOW - age, NOW - 6_000);

    expect(await checkDepegOpenCoverage(db, NOW)).toMatchObject({ status: "ok", metadata: { blindEventCount: 0, events: [] } });
  });

  it("exempts frozen coins, whose open rows are preserved history", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = openUsdEvents(sqlite);
    const [frozenId] = [...FROZEN_IDS];
    insert.run(null, frozenId, "FRZ", NOW - 90_000, NOW - 80_000, null);
    insert.run(null, "live-coin", "LIVE", NOW - 8_000, NOW - 4_501, null);

    const result = await checkDepegOpenCoverage(db, NOW);

    expect(result).toMatchObject({ status: "degraded", metadata: { blindEventCount: 1, events: [{ stablecoinId: "live-coin" }] } });
    expect((result.metadata as { events: unknown[] }).events).toHaveLength(1);
  });

  it("reports the full blind cohort while capping the event detail list", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = openUsdEvents(sqlite);
    for (let index = 0; index < 30; index++) {
      insert.run(review.eventId + index, index < 2 ? review.stablecoinId : `coin-${index}`, `C${index}`, NOW - 8_000 - index, NOW - 5_000 - index, null);
    }

    const result = await checkDepegOpenCoverage(db, review.reviewedAt);

    expect(result).toMatchObject({
      status: "degraded",
      metadata: { blindEventCount: 30, acknowledgedBlindEventCount: 1, actionableBlindEventCount: 29,
        acknowledgedBlindReviewIds: [review.eventId], acknowledgedBlindEventsTruncated: true },
    });
    expect(JSON.stringify(result.metadata).length).toBeLessThan(3500);
    expect((result.metadata as { events: unknown[] }).events).toHaveLength(10);
  });

  it("seals eligible DDR incidents inside the grace window", async () => {
    const db = mockD1([{ match: "pharos:ddr-eligible-unsealed-canary", rows: [] }]);

    expect(await checkDdrEligibleUnsealed(db, NOW)).toMatchObject({
      status: "ok", metadata: { unsealedCount: 0, graceSec: CRON_INTERVALS["compute-depeg-resolver"] * 2 },
    });
  });

  it.each([[NOW - 2_000, "degraded"], [NOW - 7 * 3600, "error"]] as const)("bands an unsealed eligible incident (%i)", async (eligibleAt, status) => {
    const db = mockD1([{ match: "pharos:ddr-eligible-unsealed-canary",
      rows: [{ incident_key: "incident:usdt-tether:below:1", eligible_at: eligibleAt, total_count: 1 }] }]);

    expect(await checkDdrEligibleUnsealed(db, NOW)).toMatchObject({ status, metadata: {
      unsealedCount: 1, oldestAgeSec: NOW - eligibleAt, incidents: [{ incidentKey: "incident:usdt-tether:below:1", ageSec: NOW - eligibleAt }],
    } });
  });

  it("excludes health-deferred and repair-quarantined DDR incidents from the unsealed cohort", async () => {
    const { db, sqlite } = fixtures.open();
    const insertEvent = sqlite.prepare(
      `INSERT INTO depeg_events
         (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at,
          start_price, peak_price, peg_reference, source)
       VALUES (?, ?, 'peggedUSD', 'below', 150, ?, NULL, 0.985, 0.985, 1, 'live')`,
    );
    const insertIncidentLink = sqlite.prepare(
      `INSERT INTO depeg_resolver_incident_event_links
         (incident_key, event_id, relation, repair_authorization_id, linked_at, note)
       VALUES (?, ?, 'observed', NULL, ?, 'fixture')`,
    );
    const insertIncident = sqlite.prepare(
      `INSERT INTO depeg_resolver_incidents
         (incident_key, stablecoin_id, peg_currency, direction, first_event_id, current_event_id,
          first_started_at, current_started_at, first_observed_peak_bucket_bps, incident_state,
          superseded_by_incident_key, source_fingerprint, created_at, updated_at)
       VALUES (?, ?, 'USD', 'below', ?, ?, ?, ?, 150, 'active', NULL, ?, ?, ?)`,
    );
    const insertMembership = sqlite.prepare(
      `INSERT INTO depeg_resolver_incident_policy_membership
         (incident_key, stablecoin_id, prediction_policy_version, public_tracked_at_first_seen,
          psi_shadow_at_first_seen, rollout_active_at_enablement, policy_universe_included,
          policy_universe_reason, registry_snapshot_json, created_at)
       VALUES (?, ?, 'fixture-v1', 1, 0, 1, 1, 'post_effective_public_tracked', '{}', ?)`,
    );
    const insertLockState = sqlite.prepare(
      `INSERT INTO depeg_resolver_prediction_lock_state
         (incident_key, event_id, prediction_policy_version, eligible_at, deferral_count, last_state, created_at, updated_at)
       VALUES (?, ?, 'fixture-v1', ?, 0, ?, ?, ?)`,
    );
    const insertRepairTask = sqlite.prepare(
      `INSERT INTO worker_repair_tasks
         (task_id, kind, subject_id, priority, state, attempt_count, payload_json, created_at, updated_at)
       VALUES (?, 'ddr-repair-required-event', ?, 50, 'open', 0, '{}', ?, ?)`,
    );
    const eligibleAt = NOW - 2_000;
    const fixturesForIncident = [
      { suffix: "a", lastState: "pending_lock", repaired: false, expected: true },
      { suffix: "b", lastState: "lock_deferred", repaired: false, expected: false },
      { suffix: "c", lastState: "pending_lock", repaired: true, expected: false },
    ];
    for (const fixture of fixturesForIncident) {
      const incidentKey = `ddr2:${fixture.suffix.repeat(32)}`;
      const eventId = Number(insertEvent.run(`coin-${fixture.suffix}`, `C${fixture.suffix}`, NOW - 5_000).lastInsertRowid);
      insertIncidentLink.run(incidentKey, eventId, NOW - 5_000);
      insertIncident.run(incidentKey, `coin-${fixture.suffix}`, eventId, eventId, NOW - 5_000, NOW - 5_000, `${fixture.suffix.repeat(64)}`, NOW - 5_000, NOW - 5_000);
      insertMembership.run(incidentKey, `coin-${fixture.suffix}`, NOW - 5_000);
      insertLockState.run(incidentKey, eventId, eligibleAt, fixture.lastState, NOW - 5_000, NOW - 2_000);
      if (fixture.repaired) insertRepairTask.run(`repair:${eventId}`, String(eventId), NOW - 1_000, NOW - 1_000);
    }

    expect(await checkDdrEligibleUnsealed(db, NOW)).toMatchObject({
      status: "degraded", metadata: { unsealedCount: 1, incidents: [{ incidentKey: `ddr2:${"a".repeat(32)}` }] },
    });
  });

  it.each([false, true])("flags a fresh DEX recovery-band suppression with two corroborating protocol groups (envelope=%s)", async (envelope) => {
    const stablecoinId = USD_IDS[0]!;
    const sources = JSON.stringify(envelope ? { aggregateObservedAt: NOW - 60, sources: recoverySources } : recoverySources);
    expect(await checkDepegDexSuppression(suppressionDb([suppressionRow(stablecoinId, sources, 1)]), NOW)).toMatchObject({
      status: "degraded", error: expect.stringContaining(stablecoinId),
      metadata: { suppressedCount: 1, suppressed: [{ stablecoinId, primaryBps: 150, dexBps: 10, protocolGroups: 2 }] },
    });
  });

  it("ignores a single-protocol DEX row, a stale protocol clock, and non-USD pegs", async () => {
    const singleProtocol = JSON.stringify(recoverySources.slice(0, 1));
    const staleProtocol = JSON.stringify(recoverySources.map((source) => ({ ...source, observedAt: NOW - 4_000 })));
    const db = suppressionDb([
      suppressionRow(USD_IDS[0]!, singleProtocol, 5),
      suppressionRow(USD_IDS[1]!, staleProtocol, 5),
      suppressionRow(USD_IDS[2]!, JSON.stringify({ aggregateObservedAt: NOW, sources: [] }), 5),
      suppressionRow(USD_IDS[3]!, "{}", 5),
      ...(NON_USD_ID ? [suppressionRow(NON_USD_ID, singleProtocol, 5)] : []),
    ]);

    expect(await checkDepegDexSuppression(db, NOW)).toMatchObject({ status: "ok", metadata: { suppressedCount: 0 } });
  });

  it("escalates a broad DEX suppression cohort to error", async () => {
    const sources = JSON.stringify(recoverySources);
    const ids = USD_IDS.slice(0, 10);
    expect(ids).toHaveLength(10);
    expect(await checkDepegDexSuppression(suppressionDb(ids.map((id) => suppressionRow(id, sources, ids.length))), NOW)).toMatchObject({
      status: "error", error: expect.stringContaining("10 USD-pegged assets"), metadata: { suppressedCount: 10 },
    });
  });

  it("names a saturated DEX suppression cohort as a lower bound", async () => {
    const sources = JSON.stringify(recoverySources);
    const ids = USD_IDS.slice(0, 50);
    expect(ids).toHaveLength(50);
    expect(await checkDepegDexSuppression(suppressionDb(ids.map((id) => suppressionRow(id, sources, 60))), NOW)).toMatchObject({
      status: "error", error: expect.stringContaining("at least 50 USD-pegged assets"),
      metadata: { suppressedCount: 50, suppressedCountIsLowerBound: true, candidateCount: 60 },
    });
  });
});

const SUPPLY_NOW = 1_790_000_000;
const TODAY = startOfUtcDaySec(new Date(SUPPLY_NOW * 1000));
const IDS = Array.from({ length: 100 }, (_, index) => `coin-${String(index).padStart(3, "0")}`);

function marker(overrides: {
  snapshotDate?: number;
  ids?: string[];
  unavailableActiveIds?: string[];
} = {}) {
  const ids = overrides.ids ?? IDS;
  return {
    ...buildSupplySnapshotCompletionMarker({
      snapshotDate: overrides.snapshotDate ?? TODAY,
      coverage: buildSupplySnapshotCoverageExpectation(ids, []),
      accountedActiveCount: ids.length,
      ownedRowIds: ids,
      missingActiveIds: [],
      unavailableActiveIds: overrides.unavailableActiveIds ?? [],
    }),
    writtenRows: ids.length,
  };
}

function db(value: ReturnType<typeof marker> | null, persistedRows: number) {
  return mockD1([
    {
      match: "FROM cache WHERE key = ?",
      rows: value == null ? [] : [{
        key: "snapshot-supply:last-write",
        value: JSON.stringify(value),
        updated_at: SUPPLY_NOW - 60,
      }],
    },
    {
      match: "FROM json_each(?2) expected",
      first: { count: persistedRows, missingOwnedRows: 0 },
      rows: [],
    },
  ]);
}

describe("supply history daily coverage canary", () => {
  it("passes when the marker's written proof and all active supply are present", async () => {
    expect(await checkSupplyHistoryDailyCoverage(db(marker(), IDS.length), SUPPLY_NOW)).toMatchObject({
      status: "ok",
      executionStatus: "completed",
      metadata: {
        expectedDate: TODAY,
        snapshotDate: TODAY,
        writtenRows: IDS.length,
        persistedRows: IDS.length,
        unavailableCount: 0,
        band: "none",
      },
    });
  });

  it("detects a missing marker-owned ID even when an unrelated row replaces it", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run("snapshot-supply:last-write",
      JSON.stringify(marker({ ids: ["coin-a", "coin-b"] })), SUPPLY_NOW);
    sqlite.prepare("INSERT INTO supply_history(stablecoin_id, snapshot_date, circulating_usd) VALUES ('coin-a', ?, 1), ('coin-c', ?, 1)")
      .run(TODAY, TODAY);
    expect(await checkSupplyHistoryDailyCoverage(db, SUPPLY_NOW)).toMatchObject({
      error: "supply-snapshot-owned-rows-missing", metadata: { persistedRows: 2, missingOwnedRows: 1, coverageIdentityVerified: false },
    });
  });

  it("degrades when today's marker is missing", async () => {
    expect(await checkSupplyHistoryDailyCoverage(db(null, 0), SUPPLY_NOW)).toMatchObject({
      status: "degraded",
      error: "supply-snapshot-marker-missing",
    });
  });

  it("degrades when the marker is from an earlier day", async () => {
    expect(await checkSupplyHistoryDailyCoverage(db(marker({ snapshotDate: TODAY - 86_400 }), IDS.length), SUPPLY_NOW))
      .toMatchObject({ status: "degraded", error: expect.stringContaining("supply snapshot is from") });
  });

  it("errors when persisted rows are fewer than the marker's written proof", async () => {
    expect(await checkSupplyHistoryDailyCoverage(db(marker(), IDS.length - 1), SUPPLY_NOW)).toMatchObject({
      status: "error",
      error: `supply_history has ${IDS.length - 1} of ${IDS.length} written rows for the current snapshot`,
    });
  });

  it.each([
    { unavailable: 1, status: "degraded", band: "elevated" },
    { unavailable: 11, status: "error", band: "systemic" },
  ])("bands unavailable supply ($unavailable/100 as $band)", async ({ unavailable, status, band }) => {
    const report = await checkSupplyHistoryDailyCoverage(
      db(marker({ unavailableActiveIds: IDS.slice(0, unavailable) }), IDS.length),
      SUPPLY_NOW,
    );
    expect(report).toMatchObject({
      status,
      metadata: { unavailableCount: unavailable, band },
    });
  });

  it("degrades when the marker predates the unavailable-supply evidence field", async () => {
    const legacy = marker();
    delete (legacy as { unavailableActiveIds?: string[] }).unavailableActiveIds;
    expect(await checkSupplyHistoryDailyCoverage(db(legacy, IDS.length), SUPPLY_NOW)).toMatchObject({
      status: "degraded",
      error: "supply-snapshot-unavailable-evidence-missing",
    });
  });

  it("fails closed when the row-count read is unavailable", async () => {
    const database = mockD1([
      {
        match: "FROM cache WHERE key = ?",
        rows: [{ key: "snapshot-supply:last-write", value: JSON.stringify(marker()), updated_at: SUPPLY_NOW - 60 }],
      },
      {
        match: "FROM json_each(?2) expected",
        first: { count: null, missingOwnedRows: 0 },
        rows: [],
      },
    ]);
    expect(await checkSupplyHistoryDailyCoverage(database, SUPPLY_NOW)).toMatchObject({
      status: "error",
      executionStatus: "failed",
      error: "supply-history-row-count-unavailable",
    });
  });
});

const MINT_BURN_NOW = 1_775_900_000;
const MAX_AGE_SEC = 8 * 3600;

function mintBurnPayload(overrides: {
  admittedCount?: number;
  legCount?: number;
  pendingAdmissionCount?: number;
  disabledCount?: number;
  admittedPairs?: Array<[string, string]>;
  coinIds?: string[];
  score?: number | null;
  watermarkAgeSec?: number;
  watermarkUnavailableReason?: string | null;
  legs?: unknown[];
} = {}) {
  const admittedPairs = overrides.admittedPairs ?? [["usdt-tether", "ethereum"], ["usdc-circle", "ethereum"]];
  const admittedCount = overrides.admittedCount ?? admittedPairs.length;
  return {
    publication: {
      evaluatedAt: MINT_BURN_NOW - 60,
      requiredBaselineSec: 90 * 86400,
      freshnessBudgetSec: MAX_AGE_SEC,
      legsScope: "non-admitted",
      legCount: overrides.legCount ?? admittedCount,
      admittedCount,
      pendingAdmissionCount: overrides.pendingAdmissionCount ?? 0,
      disabledCount: overrides.disabledCount ?? 0,
      admittedPairs,
      legs: overrides.legs ?? [],
    },
    gauge: { score: overrides.score === undefined ? 42 : overrides.score },
    coins: (overrides.coinIds ?? [...new Set(admittedPairs.map(([id]) => id))])
      .map((stablecoinId) => ({ stablecoinId })),
    window: {
      start: MINT_BURN_NOW - 24 * 3600,
      end: MINT_BURN_NOW - 3600,
      semantics: "closed-utc-hours",
      watermark: {
        timestamp: MINT_BURN_NOW - (overrides.watermarkAgeSec ?? 3600),
        ageSec: overrides.watermarkAgeSec ?? 3600,
        maxAgeSec: MAX_AGE_SEC,
        unavailableReason: overrides.watermarkUnavailableReason ?? null,
      },
    },
  };
}

function blacklistSnapshot(overrides: {
  totalEvents?: number;
  balanceRows?: number;
  supportedConfigs?: number;
} = {}) {
  return {
    version: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION,
    materializedAt: MINT_BURN_NOW - 60,
    freshnessTs: MINT_BURN_NOW - 60,
    payload: {
      totalEvents: overrides.totalEvents ?? 12_345,
      freezeLedgerMeta: { totalRows: overrides.balanceRows ?? 42 },
      coverage: { counts: { supportedConfigs: overrides.supportedConfigs ?? 51 } },
      refresh: { observedAt: MINT_BURN_NOW - 60, behindConfigs: [] },
    },
  };
}

function cacheRow(key: string, value: unknown): MockTableConfig {
  return {
    match: "FROM cache WHERE key = ?",
    matchBinds: [key],
    rows: [{ key, value: JSON.stringify(value), updated_at: MINT_BURN_NOW - 60 }],
  };
}

function cacheLookup(rows: Array<{ key: string; value: unknown }>): MockTableConfig {
  return {
    match: "FROM cache WHERE key = ?",
    rows: rows.map((row) => ({
      key: row.key,
      value: JSON.stringify(row.value),
      updatedAt: MINT_BURN_NOW - 60,
      updated_at: MINT_BURN_NOW - 60,
    })),
  };
}

function dbFor(rows: Array<{ key: string; value: unknown }>) {
  return mockD1([
    cacheLookup(rows),
    { match: "INSERT INTO cache", rows: [] },
  ]);
}

describe("mint/burn publication coverage canary", () => {
  it("accepts a complete admitted publication with a fresh watermark", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([{ key: aggregateFlowCacheKey(24), value: mintBurnPayload() }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "ok",
      executionStatus: "completed",
      metadata: { admittedCount: 2, admittedCoinCount: 2, coinCount: 2 },
    });
  });

  it("errors when the published admission counts disagree with the roster", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([{
        key: aggregateFlowCacheKey(24),
        value: mintBurnPayload({ admittedCount: 1, pendingAdmissionCount: 1, legCount: 3 }),
      }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "error",
      severity: "error",
      error: expect.stringContaining("do not equal legCount"),
    });
  });

  it("errors when the published coin scope omits an admitted coin", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([{
        key: aggregateFlowCacheKey(24),
        value: mintBurnPayload({ coinIds: ["usdt-tether", "substituted-id"] }),
      }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("do not match admitted coin scope"),
    });
  });

  it("degrades a null gauge score for admitted coins", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([{ key: aggregateFlowCacheKey(24), value: mintBurnPayload({ score: null }) }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "degraded",
      error: expect.stringContaining("gauge score is unavailable"),
    });
  });

  it.each([undefined, MINT_BURN_NOW + 86400])("withholds watermark age for timestamp %s", async (timestamp) => {
    const payload = mintBurnPayload();
    const value = { ...payload, window: { ...payload.window, watermark: { ...payload.window.watermark, ageSec: 0, timestamp } } };
    expect(await checkMintBurnPublicationCoverage(dbFor([{ key: aggregateFlowCacheKey(24), value }]), MINT_BURN_NOW))
      .toMatchObject({ status: "degraded", metadata: { watermarkAgeSec: null } });
  });

  it("errors when the common watermark exceeds its budget", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([{ key: aggregateFlowCacheKey(24), value: mintBurnPayload({ watermarkAgeSec: MAX_AGE_SEC + 1 }) }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("watermark is"),
    });
  });

  it("degrades when a single leg is quarantined from the watermark", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([{
        key: aggregateFlowCacheKey(24),
        value: mintBurnPayload({
          legs: [{
            configKey: "ethereum-0xdac17f958d2ee523a2206206994597c13d831ec7",
            status: "pending-admission",
            reason: "reactivation-pending",
          }],
        }),
      }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "degraded",
      metadata: { quarantinedConfigs: ["ethereum-0xdac17f958d2ee523a2206206994597c13d831ec7"] },
    });
  });

  it("does not classify a never-admitted frontier-stale onboarding leg as a quarantined admitted leg", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([{
        key: aggregateFlowCacheKey(24),
        value: mintBurnPayload({
          legs: [{
            configKey: "ethereum-0xswan",
            status: "pending-admission",
            reason: "frontier-stale",
          }],
        }),
      }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({ status: "ok", executionStatus: "completed", metadata: { quarantinedConfigs: [] } });
  });

  it("errors when the admitted roster falls below the persisted high-water baseline", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([
        {
          key: MINT_BURN_PUBLICATION_BASELINE_KEY,
          value: { admittedCount: 10, observedAt: MINT_BURN_NOW - 3600 },
        },
        {
          key: aggregateFlowCacheKey(24),
          value: mintBurnPayload({
            admittedPairs: [["usdt-tether", "ethereum"]],
            coinIds: ["usdt-tether"],
          }),
        },
      ]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("admitted roster fell from 10 to 1"),
    });
  });

  it("does not treat a missing aggregate cache as healthy coverage", async () => {
    const result = await checkMintBurnPublicationCoverage(dbFor([]), MINT_BURN_NOW);
    expect(result).toMatchObject({
      status: "degraded",
      error: "mint-burn-publication-cache-missing",
    });
  });

  it("keeps the high-water observation clock while the admitted roster does not grow", async () => {
    const db = dbFor([
      {
        key: MINT_BURN_PUBLICATION_BASELINE_KEY,
        value: { admittedCount: 2, observedAt: MINT_BURN_NOW - 3 * 3600 },
      },
      { key: aggregateFlowCacheKey(24), value: mintBurnPayload() },
    ]);

    await checkMintBurnPublicationCoverage(db, MINT_BURN_NOW);

    const write = db.getHistory().find((entry) => entry.sql.includes("INSERT INTO cache")
      && entry.binds[0] === MINT_BURN_PUBLICATION_BASELINE_KEY);
    expect(JSON.parse(String(write?.binds[1]))).toEqual({ admittedCount: 2, observedAt: MINT_BURN_NOW - 3 * 3600 });
  });

  it("lets a high-water baseline expire after seven days without a new high", async () => {
    const result = await checkMintBurnPublicationCoverage(
      dbFor([
        {
          key: MINT_BURN_PUBLICATION_BASELINE_KEY,
          value: { admittedCount: 10, observedAt: MINT_BURN_NOW - 8 * 86_400 },
        },
        {
          key: aggregateFlowCacheKey(24),
          value: mintBurnPayload({
            admittedPairs: [["usdt-tether", "ethereum"]],
            coinIds: ["usdt-tether"],
          }),
        },
      ]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({ status: "ok" });
  });

  it("holds a malformed high-water baseline", async () => {
    const db = dbFor([{ key: aggregateFlowCacheKey(24), value: mintBurnPayload() },
      { key: MINT_BURN_PUBLICATION_BASELINE_KEY, value: {} }]);
    expect(await checkMintBurnPublicationCoverage(db, MINT_BURN_NOW)).toMatchObject({
      executionFailureReason: "mint-burn-publication-baseline-unavailable",
    });
    expect(db.getHistory().some((entry) => entry.sql.includes("INSERT INTO cache"))).toBe(false);
  });

  it("reports a failed baseline read instead of a healthy result", async () => {
    const db = mockD1([
      cacheRow(aggregateFlowCacheKey(24), mintBurnPayload()),
      {
        match: "FROM cache WHERE key = ?",
        matchBinds: [MINT_BURN_PUBLICATION_BASELINE_KEY],
        throwError: new Error("D1 unavailable"),
        rows: [],
      },
    ]);
    const result = await checkMintBurnPublicationCoverage(db, MINT_BURN_NOW);
    expect(result).toMatchObject({
      status: "error",
      executionStatus: "failed",
      executionFailureReason: "mint-burn-publication-baseline-unavailable",
    });
  });
});

describe("blacklist roster coverage canary", () => {
  it("accepts a published summary with events, balances, and configs", async () => {
    const result = await checkBlacklistRosterCoverage(
      dbFor([{ key: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, value: blacklistSnapshot() }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "ok",
      metadata: { totalEvents: 12_345, balanceRows: 42, supportedConfigs: 51 },
    });
  });

  it("errors when the published event population is empty", async () => {
    const result = await checkBlacklistRosterCoverage(
      dbFor([{ key: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, value: blacklistSnapshot({ totalEvents: 0 }) }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("event population is empty"),
    });
  });

  it("errors when the freeze ledger has no current-balance rows", async () => {
    const result = await checkBlacklistRosterCoverage(
      dbFor([{ key: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, value: blacklistSnapshot({ balanceRows: 0 }) }]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("no current-balance rows"),
    });
  });

  it("errors when the event population regresses below the persisted baseline", async () => {
    const result = await checkBlacklistRosterCoverage(
      dbFor([
        {
          key: BLACKLIST_ROSTER_BASELINE_KEY,
          value: { totalEvents: 10_000, observedAt: MINT_BURN_NOW - 3600 },
        },
        {
          key: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
          value: blacklistSnapshot({ totalEvents: 5_000 }),
        },
      ]),
      MINT_BURN_NOW,
    );
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("event population fell from 10000 to 5000"),
    });
  });

  it("reports an unreadable snapshot as a failed observation, not healthy", async () => {
    const result = await checkBlacklistRosterCoverage(dbFor([]), MINT_BURN_NOW);
    expect(result).toMatchObject({
      status: "error",
      executionStatus: "failed",
      executionFailureReason: "blacklist-summary-snapshot-unavailable",
    });
  });

  it("keeps the high-water observation clock while the event population does not grow", async () => {
    const db = dbFor([
      {
        key: BLACKLIST_ROSTER_BASELINE_KEY,
        value: { totalEvents: 12_345, observedAt: MINT_BURN_NOW - 3 * 3600 },
      },
      { key: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, value: blacklistSnapshot() },
    ]);

    await checkBlacklistRosterCoverage(db, MINT_BURN_NOW);

    const write = db.getHistory().find((entry) => entry.sql.includes("INSERT INTO cache")
      && entry.binds[0] === BLACKLIST_ROSTER_BASELINE_KEY);
    expect(JSON.parse(String(write?.binds[1]))).toEqual({ totalEvents: 12_345, observedAt: MINT_BURN_NOW - 3 * 3600 });
  });
});
