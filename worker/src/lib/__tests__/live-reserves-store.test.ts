import type { DatabaseSync } from "node:sqlite";
import type { MockTableConfig } from "@shared/test-utils/mock-d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeLiveReserveConfigFingerprint, getLiveReserveAdapterDefinition, NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC } from "@shared/lib/live-reserve-adapters";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { STATUS_RESERVE_COHORT_SLO } from "@shared/lib/status-thresholds";
import { LIVE_RESERVE_STRUCTURAL_SCORE_INELIGIBLE_WARNING_CODES } from "@shared/lib/live-reserve-reliability";
import {
  LIVE_SLICES,
  makeReservesDb,
  mockReserveD1 as mockD1,
  reserveCompositionInput,
  reserveSyncStateInput,
  reserveCompositionRow,
  reserveSyncRow,
  YUZU_REVIEW,
  installYuzuReview,
} from "./live-reserves-store.test-support";
import {
  computeReserveCompositionOverview,
  loadFreshIndependentLiveReserveMap,
  loadPublishedReserveScoringEvidence,
} from "../live-reserves/store-overview";
import { getMaxSyncAge } from "../live-reserves/store-read";
import { resolveReserveResult } from "../live-reserves/store-views";
import { evaluateLiveReserveAdmission } from "../live-reserves/store-snapshot-state";
import { getConfiguredLiveReserveCoins } from "../live-reserves/store-shared";
import { emptyReserveComposition } from "../status/derived-data";
import { evaluateReserveCompositionStatus } from "../status/evaluation-rules";
import { parseSnapshotMetadata } from "../live-reserves/store-row-decoding";
import { decodeLiveReserveRedemptionTelemetry, ReserveCompositionOverviewSchema } from "@shared/types/live-reserves";
import { resolveScheduledSlotPolicy } from "../scheduled-slot-policy";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { beginLiveReserveCheckpoint } from "../reserve-checkpoint";

vi.mock("../live-reserves/store-shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../live-reserves/store-shared")>();
  return { ...actual, getConfiguredLiveReserveCoins: vi.fn(actual.getConfiguredLiveReserveCoins) };
});

installYuzuReview();

const verified = { freshnessMode: "verified", sourceTimestamp: 1_000 } as const;
const fixtures = createLatestSchemaFixtureTracker();
const queryRows = (match: string, rows: MockTableConfig["rows"] = []): MockTableConfig => ({ match, rows });
const reservePolicy = resolveScheduledSlotPolicy("fourHourlyReserveSync");
const readOverview = (db: D1Database, now: number) => computeReserveCompositionOverview(db, now, reservePolicy);
const primarySum = (o: Awaited<ReturnType<typeof readOverview>>) =>
  o.freshCoins + o.staleCoins + o.missingCoins + o.degradedCoins + o.errorCoins + o.corruptCoins;

function pendingCheckpoint(overrides: Record<string, unknown> = {}) {
  return {
    state: "running", slot_started_at: 9_600, next_item_key: "coin-tail",
    items_done: 3, items_total: 12, updated_at: 9_905,
    producer_state: "running", producer_finished_at: null,
    ...overrides,
  };
}

async function seedCompletedCheckpoint(
  sqlite: DatabaseSync,
  db: D1Database,
  slotStartedAt: number,
  completedAt: number,
  invocationId = `producer-${slotStartedAt}`,
) {
  await beginLiveReserveCheckpoint(db, { slotStartedAt, invocationId, nowSec: slotStartedAt });
  sqlite.prepare(`UPDATE worker_scheduled_checkpoints
    SET state = 'completed', next_item_key = NULL, items_done = items_total, completed_at = ?
    WHERE slot_started_at = ?`).run(completedAt, slotStartedAt);
}

describe("live-reserves-store", () => {
  afterEach(() => fixtures.closeAll());

  it.each([
    ["fatal", "warning", true, false], ["fatal", "info", true, false], ["fatal", "warning", false, false],
    ["degraded", "warning", true, true], ["degraded", "warning", false, false], ["info", "warning", false, true],
  ] as const)("judges %s effects independently of %s severity and degraded allowlisting (%s)", (effect, severity, allowed, eligible) => {
    const config = WORKER_TRACKED_META_BY_ID.get("iusd-infinifi")!.liveReservesConfig!;
    const record = reserveCompositionInput("retained", {
      metadata: verified, warningCount: 1,
      warnings: [{ code: "reviewed-gap", message: "Retained observation warning", severity, effect }],
    });
    const admission = evaluateLiveReserveAdmission(record, reserveSyncStateInput("retained", { lastStatus: "error" }), {
      liveReservesConfig: { ...config, scoring: { ...config.scoring, allowedDegradedWarningCodes: allowed ? ["reviewed-gap"] : [] } },
    }, 1_200);
    expect(admission.eligible).toBe(eligible);
    expect(admission.reasons).toEqual(eligible ? [] : ["degraded-snapshot"]);
  });

  it("excuses a newer unreviewed report for scoring by default but never a stale pinned report", () => {
    const coin = WORKER_TRACKED_META_BY_ID.get("iusd-infinifi")!;
    const config = { ...coin.liveReservesConfig!, scoring: { ...coin.liveReservesConfig!.scoring, allowedDegradedWarningCodes: [] } };
    const newer = { code: "newer-unreviewed-report", message: "newer report", severity: "warning", effect: "degraded" } as const;
    const stale = { code: "stale-source-data", message: "stale", severity: "warning", effect: "degraded" } as const;
    const admit = (warnings: (typeof newer | typeof stale)[]) => evaluateLiveReserveAdmission(
      reserveCompositionInput("retained", { metadata: verified, warningCount: warnings.length, warnings }),
      reserveSyncStateInput("retained", { lastStatus: "degraded" }), { liveReservesConfig: config }, 1_200,
    );
    expect(admit([newer])).toMatchObject({ eligible: true, reasons: [] });
    expect(admit([newer, stale]).reasons).toEqual(["degraded-snapshot"]);
  });

  it.each(["fatal", "info"] as const)("serves retained %s warnings without promoting fatal evidence", async (effect) => {
    const warnings = JSON.stringify([{ code: "retained-warning", message: "Stored evidence warning", severity: "info", effect }]);
    const composition = reserveCompositionRow({
      metadata: JSON.stringify(verified), warnings, warning_count: 1,
      adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent",
    });
    const state = reserveSyncRow();
    const db = mockD1([
      { match: "FROM reserve_composition", rows: [composition], first: composition },
      { match: "FROM reserve_sync_state", rows: [state], first: state },
    ]);
    expect((await loadFreshIndependentLiveReserveMap(db, 1_200)).has("iusd-infinifi")).toBe(effect === "info");
    const detail = await resolveReserveResult(db, "iusd-infinifi", 1_200);
    expect(detail?.mode).toBe(effect === "fatal" ? "curated-fallback" : "live");
    expect(detail?.liveAt).toBe(effect === "fatal" ? undefined : 1_000);
    if (effect === "fatal") {
      expect(detail?.metadata).toBeUndefined();
      expect(detail?.provenance).toBeUndefined();
      expect(detail?.sync?.status).toBe("degraded");
      expect(detail?.sync?.lastError).toContain("fatal warnings");
    }
  });

  it.each([[149, "live"], [151, "unavailable"]] as const)(
    "withholds USDT's reviewed mix once %i days past its as-of date (A2)", async (days, mode) => {
      const asOfSec = Math.floor(Date.parse("2026-09-30T00:00:00Z") / 1000);
      const now = asOfSec + days * 86_400;
      const dated = [{ name: "U.S. Treasury bills", pct: 100, risk: "very-low" as const }];
      const metadata = { freshnessMode: "verified", sourceTimestamp: now - 3_600, details: {
        compositionSource: "reviewed-report-dollars", compositionAsOf: "2026-09-30", chains: [{ name: "Tron", issued: 1 }],
      } };
      const row = reserveCompositionRow({
        stablecoin_id: "usdt-tether", source: "tether-transparency", fetched_at: now - 60,
        slices: JSON.stringify(dated), metadata: JSON.stringify(metadata), adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent",
      });
      const state = reserveSyncRow({ stablecoin_id: "usdt-tether", adapter_key: "tether-transparency", last_success_at: now - 60, last_attempted_at: now - 60 });
      const db = mockD1([{ match: "FROM reserve_composition", rows: [row], first: row }, { match: "FROM reserve_sync_state", rows: [state], first: state }]);
      const detail = await resolveReserveResult(db, "usdt-tether", now);
      expect(detail?.mode).toBe(mode);
      const admission = evaluateLiveReserveAdmission(reserveCompositionInput("a", {
        stablecoinId: "usdt-tether", source: "tether-transparency", fetchedAt: now - 60, slices: dated, metadata: metadata as never,
      }), reserveSyncStateInput("a", { lastSuccessAt: now - 60 }), WORKER_TRACKED_META_BY_ID.get("usdt-tether"), now);
      expect(admission.reasons.includes("degraded-snapshot")).toBe(mode !== "live");
      if (mode === "live") return;
      expect(detail?.reserves).toEqual([]);
      expect(detail?.metadata).toBeUndefined();
      expect(detail?.sync).toMatchObject({ status: "degraded", lastError: expect.stringContaining("attestation budget") });
    },
  );

  it("gates the curated USDT mix on its own date when D1 holds no row, leaving XAUT's curated fallback alone", async () => {
    const at = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
    const empty = mockD1([queryRows("FROM reserve_composition"), queryRows("FROM reserve_sync_state")]);
    const expired = await resolveReserveResult(empty, "usdt-tether", at("2027-03-01"));
    expect([expired?.mode, expired?.reserves, expired?.sync?.warnings]).toEqual(["unavailable", [], [expect.stringContaining("attestation budget")]]);
    expect((await resolveReserveResult(empty, "usdt-tether", at("2027-02-15")))?.reserves).toHaveLength(11);
    expect((await resolveReserveResult(empty, "xaut-tether", at("2027-03-01")))?.mode).toBe("curated-fallback");
  });

  it.each([
    ["not-json", 1], ["{}", 0], ["null", 0], ['[{"code":"material-unknown-exposure","effect":"degraded"}]', 1],
    ['[{"code":"gap","message":"gap","severity":"broken"}]', 1], ["[]", 1],
    ['[{"code":"gap","message":"gap","severity":"info"}]', 0],
  ])("quarantines corrupt warning payload %s while retaining healthy peers", async (warnings, warning_count) => {
    const now = 1_800_000_000;
    const coins = ["iusd-infinifi", "fdusd-first-digital"].map(id => WORKER_TRACKED_META_BY_ID.get(id)!);
    const db = mockD1([
      queryRows("FROM reserve_composition", coins.map(({ id, liveReservesConfig }) => reserveCompositionRow({
        stablecoin_id: id, fetched_at: now - 60, attempt_id: "observed",
        source: liveReservesConfig!.adapter, metadata: JSON.stringify({ freshnessMode: "verified", sourceTimestamp: now - 60 }),
        adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent",
        warnings: id === "iusd-infinifi" ? warnings : "[]", warning_count: id === "iusd-infinifi" ? warning_count : 0,
      }))),
      queryRows("FROM reserve_sync_state", coins.map(({ id, liveReservesConfig }) => reserveSyncRow({
        stablecoin_id: id, adapter_key: liveReservesConfig!.adapter, last_success_at: now - 60, last_attempted_at: now - 60,
        last_success_attempt_id: "observed", last_attempt_id: "observed",
      }))),
    ]);
    expect([...(await loadFreshIndependentLiveReserveMap(db, now)).keys()]).toEqual(["fdusd-first-digital"]);
  });

  it.each([null, "[]", '[{"code":"note","message":"legacy note","severity":"info"}]', "not-json"])(
    "retains supported legacy warnings but quarantines corrupt state payload %s", async (warnings) => {
      const now = 1_800_000_000;
      const valid = warnings !== "not-json";
      const count = warnings == null || warnings === "[]" ? 0 : 1;
      const db = mockD1([
        queryRows("FROM reserve_composition", [reserveCompositionRow({ fetched_at: now - 60, warnings: null, warning_count: null, metadata: "{}" })]),
        queryRows("FROM reserve_sync_state", [reserveSyncRow({
          last_success_at: now - 60, last_attempted_at: now - 60, warnings, warning_count: count,
          metadata: JSON.stringify({ freshnessMode: "verified", sourceTimestamp: now - 60 }),
        })]),
      ]);
      expect((await loadFreshIndependentLiveReserveMap(db, now)).has("iusd-infinifi")).toBe(valid);
    },
  );

  it("conserves raw evidence and removes each acknowledged feed's actual authoritative contribution", async () => {
    const review = YUZU_REVIEW;
    const now = review.reviewedAt + 1;
    const composition = reserveCompositionRow({
      stablecoin_id: review.stablecoinId, source: review.adapterKey, fetched_at: now - 100,
      adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent",
      metadata: JSON.stringify({
        freshnessMode: "verified", sourceTimestamp: now - 100, exposureSplitTimestamp: now - 100,
        accountableBookBasis: "timeline-scalar",
        dashboardTimestamp: now - 90, exposureSplitTimelineTimestamp: now - 101, exposureSplitTimelineTotalReserves: 100,
      }),
    });
    const sync = reserveSyncRow({
      stablecoin_id: review.stablecoinId, adapter_key: review.adapterKey, last_attempted_at: now, last_success_at: now - 100,
      last_status: "error", last_error: review.errorPrefix, metadata: JSON.stringify({ failureCategory: review.failureCategory }),
    });
    const db = mockD1([
      { match: "FROM reserve_composition", rows: [composition], first: composition },
      { match: "FROM reserve_sync_state", rows: [sync], first: sync },
    ]);
    const overview = await readOverview(db, now);
    expect(overview.errorCoins).toBe(1);
    expect(overview.freshCoins).toBe(0);
    expect(overview.acknowledgedFeedIds).toEqual([review.stablecoinId]);
    expect(overview.healthConfiguredCoins).toBe(overview.configuredCoins - 1);
    expect(overview.healthAuthoritativeFreshCoins).toBe(overview.independentFreshEligible
      + overview.independentFreshUnverified + overview.staticValidatedFresh - 1);
    const expired = await readOverview(db, review.expiresAt);
    expect(expired.acknowledgedFeedIds).toEqual([]);
    expect(expired.healthConfiguredCoins).toBe(expired.configuredCoins);
    expect(expired.expiredFeedReviewIds).toContain(review.stablecoinId);
  });

  it.each([
    ["fdusd-first-digital", "fdusd-independent-assurance", 36 * 86400, 60, false],
    ["brla-brla-digital", "brla-independent-assurance", NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC, 60, false],
    ["brla-brla-digital", "brla-independent-assurance", NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC + 1, 60, true],
    ["xsgd-straitsx", "straitsx-independent-assurance", 63 * 86400, 60, false],
    ["xsgd-straitsx", "straitsx-independent-assurance", NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC, 60, false],
    ["xsgd-straitsx", "straitsx-independent-assurance", NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC + 1, 60, true],
    ["xsgd-straitsx", "straitsx-independent-assurance", 86400, 3 * 86400, true],
  ])("aligns detail, scoring and overview source/fetch freshness for %s (%i, %i)", async (id, adapter, sourceAge, fetchAge, stale) => {
    const now = 1_800_000_000;
    const composition = reserveCompositionRow({
      stablecoin_id: id, source: adapter, fetched_at: now - fetchAge,
      metadata: JSON.stringify({ freshnessMode: "verified", sourceTimestamp: now - sourceAge }),
      adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent",
    });
    const syncState = reserveSyncRow({ stablecoin_id: id, adapter_key: adapter, last_success_at: now - fetchAge, last_attempted_at: now - fetchAge });
    const db = mockD1([
      { match: "reserve_composition", rows: [composition], first: composition },
      { match: "reserve_sync_state", rows: [syncState], first: syncState },
    ]);
    const detail = await resolveReserveResult(db, id, now);
    expect(detail?.mode).toBe(stale ? "live-stale" : "live");
    expect(detail?.provenance?.scoringEligible).toBe(!stale);
    expect(detail?.displayBadge).toEqual({ kind: "proof", label: "Attestation" });
    expect((await loadFreshIndependentLiveReserveMap(db, now)).has(id)).toBe(!stale);
    const overview = await readOverview(db, now);
    expect(overview.freshCoins).toBe(stale ? 0 : 1);
    expect(overview.staleCoins).toBe(stale ? 1 : 0);
  });

  it("chunks configured reserve state reads within the D1 bind limit", async () => {
    const stablecoinIds = Array.from({ length: 181 }, (_, index) => `coin-${index}`);
    const db = mockD1([
      queryRows("FROM reserve_sync_state", stablecoinIds.map((stablecoinId, index) => reserveSyncRow({
        stablecoin_id: stablecoinId, adapter_key: "test", breaker_key: "test", last_attempted_at: 900 + index, last_success_at: 900 + index,
      }))),
    ]);
    await expect(getMaxSyncAge(db, 1_000, stablecoinIds)).resolves.toBe(100);
    const reserveQueries = db.getHistory().filter((entry) => entry.sql.includes("FROM reserve_sync_state"));
    expect(reserveQueries).toHaveLength(3);
    expect(reserveQueries.every((entry) => entry.binds.length <= 90)).toBe(true);
  });

  it("falls back when reserve composition exists without a matching successful sync state", async () => {
    const result = await resolveReserveResult(makeReservesDb({ syncState: null }), "iusd-infinifi", 1_200);
    expect(result?.mode).toBe("curated-fallback");
    expect(result?.liveAt).toBeUndefined();
  });

  it.each(["usd1-world-liberty-financial", "frax-frax", "frxusd-frax"])("rejects a fresh retained v3 snapshot for %s", (id) => {
    const coin = WORKER_TRACKED_META_BY_ID.get(id)!;
    const config = coin.liveReservesConfig!;
    const record = reserveCompositionInput("v4", {
      stablecoinId: id, source: config.adapter,
      metadata: { freshnessMode: "verified", sourceTimestamp: 1_000, collateralizationRatio: 1.01 },
    });
    const state = reserveSyncStateInput("v4", { stablecoinId: id, adapterKey: config.adapter });
    expect(evaluateLiveReserveAdmission(record, state, coin, 1_200).eligible).toBe(true);
    const old = { ...record, configFingerprint: computeLiveReserveConfigFingerprint({ ...config, version: 3 }) };
    expect(evaluateLiveReserveAdmission(old, state, coin, 1_200).reasons).toEqual(["config-mismatch"]);
    expect(config.version).toBe(4);
  });

  it.each([1, 2])("admits only corrected HCHF backing from retained binding v%i", async (version) => {
    const id = "hchf-hedera-swiss-franc";
    const coin = WORKER_TRACKED_META_BY_ID.get(id)!;
    const config = coin.liveReservesConfig!;
    expect(config.version).toBe(2);
    const configFingerprint = computeLiveReserveConfigFingerprint({ ...config, version });
    const slices = [{ sourceKey: "hliquity-hedera:hbar", name: "HBAR", pct: 100, risk: "high" as const }];
    const metadata = { freshnessMode: "not-applicable" as const };
    const admission = evaluateLiveReserveAdmission(
      reserveCompositionInput("hchf-retained", { stablecoinId: id, source: "hliquity-hedera", slices, metadata, adapterSourceModel: "single-bucket", configFingerprint }),
      reserveSyncStateInput("hchf-retained", { stablecoinId: id, adapterKey: "hliquity-hedera" }),
      coin, 1_200,
    );
    expect(admission.eligible).toBe(version === 2);
    expect(admission.reasons).toEqual(version === 1 ? ["config-mismatch"] : []);

    const db = makeReservesDb({
      composition: {
        stablecoin_id: id, source: "hliquity-hedera", slices: JSON.stringify(slices),
        config_fingerprint: configFingerprint, metadata: JSON.stringify(metadata),
        adapter_source_model: "single-bucket", adapter_evidence_class: "independent",
      },
      syncState: { stablecoin_id: id, adapter_key: "hliquity-hedera" },
    });
    const detail = await resolveReserveResult(db, id, 1_200);
    expect(detail?.mode).toBe(version === 2 ? "live" : "curated-fallback");
    expect(detail?.liveAt).toBe(version === 2 ? 1_000 : undefined);
    expect(detail?.metadata).toEqual(version === 2 ? metadata : undefined);
  });

  it("serves stored positive fractional shares with distinct identity and no quantization", async () => {
    const slices = [
      { sourceKey: "src:parent", name: "Parent", pct: 99.96, risk: "low", coinId: "usdc-circle", depType: "collateral" },
      { sourceKey: "src:credit", name: "Credit", pct: 0.04, risk: "high" },
    ];
    const result = await resolveReserveResult(makeReservesDb({ composition: { slices: JSON.stringify(slices) } }), "iusd-infinifi", 1_200);
    expect(result).toMatchObject({ mode: "live", liveAt: 1_000 });
    expect(result?.reserves).toEqual(slices);
  });

  it("returns live data only when composition and sync state agree on the last successful snapshot", async () => {
    expect(await resolveReserveResult(makeReservesDb(), "iusd-infinifi", 1_200)).toMatchObject({
      mode: "live", liveAt: 1_000, reserves: LIVE_SLICES, displayBadge: { kind: "live", label: "Live" },
      provenance: { evidenceClass: "independent", sourceModel: "dynamic-mix", scoringEligible: false },
      sync: { status: "ok", bootstrap: false, stale: false },
    });

    const staleSourceWarning = {
      code: "stale-source-data", message: "Upstream reserve source timestamp is older than the accepted maximum",
      severity: "warning", effect: "degraded",
    };
    const staleSourceDb = makeReservesDb({
      composition: { fetched_at: 4_999_900, metadata: JSON.stringify({ freshnessMode: "verified", sourceTimestamp: 700 }) },
      syncState: { last_attempted_at: 4_999_900, last_success_at: 4_999_900, last_status: "degraded", warning_count: 1, warnings: JSON.stringify([staleSourceWarning]) },
    });
    const staleSourceResult = await resolveReserveResult(staleSourceDb, "iusd-infinifi", 5_000_000, 300);
    expect(staleSourceResult).toMatchObject({ mode: "live-stale", sync: { status: "degraded", stale: true, warnings: [staleSourceWarning.message] } });
    expect(staleSourceResult?.reserves).toEqual(LIVE_SLICES);

    const staleObservationWithOkStatus = makeReservesDb({
      composition: { fetched_at: 4_999_900, metadata: JSON.stringify({ freshnessMode: "verified", sourceTimestamp: 700 }) },
      syncState: { last_attempted_at: 4_999_900, last_success_at: 4_999_900 },
    });
    await expect(resolveReserveResult(staleObservationWithOkStatus, "iusd-infinifi", 5_000_000, 300))
      .resolves.toMatchObject({ mode: "live-stale", sync: { stale: true } });

    await expect(resolveReserveResult(makeReservesDb({ syncState: { last_status: "degraded" } }), "iusd-infinifi", 1_200))
      .resolves.toMatchObject({ mode: "live", sync: { status: "degraded", stale: false } });
  });

  it.each([
    ["does not mark unverified snapshots without explicit scoring exceptions as scoring eligible", { freshnessMode: "unverified", sourceTimestamp: 1_000 }],
    ["keeps unverified snapshots non-score-grade even with legacy freshness exception flags", { freshnessMode: "unverified", sourceTimestamp: 1_000, scoringAllowsUnverifiedFreshness: true }],
  ] as const)("%s", async (_label, metadata) => {
    const result = await resolveReserveResult(makeReservesDb({
      composition: { metadata: JSON.stringify(metadata), adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent" },
    }), "iusd-infinifi", 1_200);
    expect(result?.mode).toBe("live");
    expect(result?.provenance).toMatchObject({ evidenceClass: "independent", freshnessMode: "unverified", scoringEligible: false });
  });

  it.each([
    ["curated-validated adapters map to a curated-validated badge", "mxnb-juno", "curated-validated", undefined, "Reviewed baseline", "low", "unverified", undefined, "validated-static", "static-validated", { kind: "curated-validated", label: "Curated-Validated" }],
    ["live-fed adapters keep live badge semantics even when evidence class is static-validated", "usdd-tron-dao-reserve", "usdd-data-platform", undefined, "Tracked vaults", "medium", "verified", 1_000, "dynamic-mix", "static-validated", { kind: "live", label: "Live" }],
    ["single-asset adapters map to a proof badge", "jpyc-jpyc", "single-asset", undefined, "Issuer reserves", "very-low", "not-applicable", undefined, "single-bucket", "weak-live-probe", { kind: "proof", label: "Proof" }],
    ["Liquity v1 system collateral adapters map to a live badge", "lusd-liquity", "liquity-v1", "live-reserves:lusd-liquity", "ETH", "very-low", "not-applicable", undefined, "single-bucket", "independent", { kind: "live", label: "Live" }],
  ] as const)("%s", async (_label, stablecoinId, adapterKey, breakerKey, sliceName, risk, freshnessMode, sourceTimestamp, sourceModel, evidenceClass, badge) => {
    const db = makeReservesDb({
      composition: {
        stablecoin_id: stablecoinId, slices: JSON.stringify([{ name: sliceName, pct: 100, risk }]), source: adapterKey,
        metadata: JSON.stringify({ freshnessMode, ...(sourceTimestamp === undefined ? {} : { sourceTimestamp }) }),
        adapter_source_model: sourceModel, adapter_evidence_class: evidenceClass,
      },
      syncState: { stablecoin_id: stablecoinId, adapter_key: adapterKey, breaker_key: breakerKey ?? `live-reserves:${adapterKey}` },
    });
    expect(await resolveReserveResult(db, stablecoinId, 1_200)).toMatchObject({
      mode: "live", displayBadge: badge, provenance: { evidenceClass, sourceModel, freshnessMode },
    });
  });

  describe("adapter reliability availability", () => {
    const zero = { count: 0, rate: 0 };
    const rows = [{
      adapterKey: "infinifi", attempts: 4, ok: 3, degraded: 1, degradedByDesign: 0, error: 0, skipped: 0, successRate: 0.75,
      failureBreakdown: { transport: zero, evidence: { count: 1, rate: 0.25 }, staleness: zero, other: zero },
    }];
    const overview = async (memo: typeof rows | null) => {
      vi.resetModules();
      const { computeReserveCompositionOverview: read } = await import("../live-reserves/store-overview");
      return read(mockD1([{ match: "FROM cache", rows: memo === null ? [] : [{
        key: "reserve-sync-reliability-rollup:v1", updated_at: 1000,
        value: JSON.stringify({ computedAt: 1000, windowSec: 2_592_000, rows: memo }),
      }] }]), 2000, reservePolicy);
    };
    it("marks a missing memo unavailable without disturbing readable coverage counts", async () => {
      const readable = await overview([]), failed = await overview(null);
      expect(failed.adapterReliability).toEqual([]);
      expect(failed.adapterReliabilityAvailability).toEqual({ status: "unavailable", reason: "reserve_adapter_reliability_query_failed" });
      expect({ ...failed, adapterReliabilityAvailability: undefined }).toEqual({ ...readable, adapterReliabilityAvailability: undefined });
    });
    it("distinguishes an empty memo from populated rows with their computation clock", async () => {
      expect(await overview([])).toMatchObject({ adapterReliability: [], adapterReliabilityAvailability: { status: "available" } });
      const populated = await overview(rows);
      expect(populated.adapterReliabilityAvailability).toEqual({ status: "available", computedAt: 1000 });
      expect(ReserveCompositionOverviewSchema.parse(populated).adapterReliability).toEqual(rows);
    });
    it("emits available empty evidence for a zero configured cohort", async () => {
      vi.mocked(getConfiguredLiveReserveCoins).mockReturnValueOnce([]);
      expect(await overview(null)).toMatchObject({ configuredCoins: 0, adapterReliability: [], adapterReliabilityAvailability: { status: "available" } });
    });
  });

  it("treats inconsistent live snapshots as missing in the reserve overview", async () => {
    const emptyOverview = await readOverview(mockD1(), 2_000);
    const db = mockD1([queryRows("reserve_sync_state", [reserveSyncRow()]), queryRows("reserve_composition", [reserveCompositionRow({ fetched_at: 999 })])]);
    const overview = await readOverview(db, 2_000);
    expect(overview.missingCoins).toBe(emptyOverview.missingCoins);
    expect(overview.freshCoins).toBe(0);
    expect(overview.degradedCoins).toBe(emptyOverview.degradedCoins);
  });

  it("rejects attempt-stamped snapshots when sync state points to a different successful attempt", async () => {
    const db = makeReservesDb({
      composition: { attempt_id: "attempt-a" },
      syncState: { last_attempt_id: "attempt-b", pending_attempt_id: null, last_success_attempt_id: "attempt-b" },
    });
    const result = await resolveReserveResult(db, "iusd-infinifi", 1_200);
    expect(result?.mode).toBe("curated-fallback");
    expect(result?.liveAt).toBeUndefined();
  });

  it.each([
    ["malformed slices", [
      { name: "Valid Farm", pct: 60, risk: "low" }, { name: "Missing Risk", pct: 20 },
      { pct: 10, risk: "medium" }, { name: "Bad Pct", pct: "fifty", risk: "low" }, { name: "Valid Too", pct: 10, risk: "high" },
    ]],
    ["invalid risk", [{ name: "Good", pct: 60, risk: "low" }, { name: "Bad", pct: 40, risk: "bogus" }]],
    ["negative percentage", [{ name: "Valid", pct: 80, risk: "medium" }, { name: "Negative", pct: -10, risk: "low" }, { name: "Zero", pct: 0, risk: "high" }]],
  ])("fails closed on stored %s", async (_name, slices) => {
    const now = 1_800_000_000;
    const db = makeReservesDb({
      composition: { slices: JSON.stringify(slices), fetched_at: now },
      syncState: { last_attempted_at: now, last_success_at: now },
    });
    const result = await resolveReserveResult(db, "iusd-infinifi", now + 100);
    expect(result?.mode).toBe("curated-fallback");
    expect(result?.sync?.status).toBe("degraded");
    expect(result?.sync?.lastError).toContain("Stored live reserve snapshot rejected");
  });

  it("treats an unknown stored adapter key as corrupt data instead of crashing", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = makeReservesDb({
      composition: { fetched_at: now, source: "removed-adapter-key", attempt_id: "attempt-1", metadata: "{}", warning_count: 0 },
      syncState: {
        adapter_key: "removed-adapter-key", breaker_key: "live-reserves:removed-adapter-key",
        last_attempted_at: now, last_success_at: now, last_attempt_id: "attempt-1", pending_attempt_id: null, last_success_attempt_id: "attempt-1",
      },
    });
    const result = await resolveReserveResult(db, "iusd-infinifi", now + 100);
    expect(result?.mode).toBe("curated-fallback");
    expect(result?.sync?.status).toBe("degraded");
    expect(result?.sync?.lastError).toContain("Stored live reserve snapshot rejected");
  });

  it("separates error coins from degraded coins in the overview", async () => {
    const now = 2_000;
    const db = mockD1([
      queryRows("reserve_sync_state", [reserveSyncRow({ last_attempted_at: now, last_success_at: now, last_status: "error", last_error: "HTTP 503" })]),
      queryRows("reserve_composition", [reserveCompositionRow({ fetched_at: now })]),
    ]);
    const overview = await readOverview(db, now + 100);
    const empty = await readOverview(mockD1(), now + 100);
    expect(overview.errorCoins).toBe(empty.errorCoins + 1);
    expect(overview.degradedCoins).toBe(empty.degradedCoins);
    expect(primarySum(overview)).toBe(overview.configuredCoins);
  });

  it("prioritizes active sync errors over stale classification in the overview", async () => {
    const now = 10_000;
    const db = mockD1([
      queryRows("reserve_sync_state", [reserveSyncRow({ last_attempted_at: now, last_success_at: 1_000, last_status: "error", last_error: "HTTP 503" })]),
      queryRows("reserve_composition", [reserveCompositionRow()]),
    ]);
    const overview = await readOverview(db, now);
    expect(overview.errorCoins).toBeGreaterThanOrEqual(1);
    expect(overview.staleCoins).toBe(0);
  });

  it("judges published scoring ineligibility from the composition's own warnings", async () => {
    const id = "iusd-infinifi", attemptId = "attempt-published";
    const warn = (code: string) => ({ code, message: code, severity: "warning", effect: "degraded" } as const);
    const inspect = (warnings = "[]", row = {}, state = {}, now = 1_200) => loadPublishedReserveScoringEvidence(
      mockD1([queryRows("reserve_composition", [reserveCompositionRow({
        attempt_id: attemptId, warnings, warning_count: 1, metadata: JSON.stringify(verified), ...row,
      })])]),
      new Map([[id, reserveSyncStateInput(attemptId, { lastStatus: "degraded", ...state })]]), [id], now,
    );
    const withheld = { warningCount: 1, warnings: [warn("fallback-withheld-score-grade-retained")] };
    expect([...(await inspect(JSON.stringify([warn("undated-portfolio")]), {}, withheld)).scoreIneligibleIds]).toEqual([id]);
    const retained = await inspect("[]", { warning_count: 0 }, withheld);
    expect([...retained.scoreIneligibleIds]).toEqual([]);
    expect([...retained.unknownIds]).toEqual([]);
    const unreadable = await inspect("{not-json");
    expect([...unreadable.scoreIneligibleIds]).toEqual([]);
    expect([...unreadable.unknownIds]).toEqual([id]);
    // The codified fail-closed sfrxUSD route (owner A7 on #2480 D8) is structural,
    // and structural-only never means score-eligible.
    expect(LIVE_RESERVE_STRUCTURAL_SCORE_INELIGIBLE_WARNING_CODES).toContain("sfrxusd-crosschain-redemption-implementation-drift");
    for (const code of LIVE_RESERVE_STRUCTURAL_SCORE_INELIGIBLE_WARNING_CODES) {
      const warnings = [warn(code)];
      for (const [extra, now, operational] of [[[], 1_200, 0], [[warn("new-failure")], 1_200, 1], [[], 1_000_000, 1]] as const) {
        const raw = { warnings: JSON.stringify([...warnings, ...extra]), warning_count: 1 + extra.length };
        const overview = await readOverview(mockD1([
          queryRows("reserve_composition", [reserveCompositionRow({ ...raw, metadata: JSON.stringify(verified) })]),
          queryRows("reserve_sync_state", [reserveSyncRow({ ...raw, last_status: "degraded" })]),
        ]), now);
        expect([overview.degradedCoins, overview.healthDegradedCoins]).toEqual([1, operational]);
      }
      const assess = (row: Record<string, unknown> = {}, state = {}, now = 1_200) => inspect(JSON.stringify(warnings), row, state, now);
      const structural = await assess();
      expect([...structural.structuralOnlyIds]).toEqual(["iusd-infinifi"]);
      expect([...structural.scoreIneligibleIds]).toEqual(["iusd-infinifi"]);
      expect([...(await assess({}, {}, 1_000_000)).structuralOnlyIds]).toEqual([]);
      for (const [row, state] of [
        [{ config_fingerprint: null }, {}], [{ fetched_at: 1 }, {}], [{ warnings: "{not-json" }, {}],
        [{}, { metadata: { uncertainWrite: true } }], [{}, { lastStatus: "error" }], [{}, { lastError: "unread cause" }],
        [{}, { metadata: { failureCategory: "upstream-http" } }],
        [{ warnings: JSON.stringify([...warnings, { ...warnings[0], code: "new-failure" }]), warning_count: 2 }, {}],
        [{ warnings: JSON.stringify([{ ...warnings[0], effect: "fatal" }]) }, {}],
      ] as const) expect([...(await assess(row, state)).structuralOnlyIds]).toEqual([]);
    }
  });

  it("includes lastError in sync view when sync state has an error", async () => {
    const db = makeReservesDb({
      composition: null,
      syncState: { last_success_at: null, last_status: "error", last_error: "HTTP 503 for https://api.example.com" },
    });
    const result = await resolveReserveResult(db, "iusd-infinifi", 1_200);
    expect(result?.mode).toBe("curated-fallback");
    expect(result?.reserves).not.toEqual(LIVE_SLICES);
    expect(result?.sync?.lastError).toBe("HTTP 503 for https://api.example.com");
  });

  it.each([
    { redemption: { capacityUsd: 100, capacityRatioOfSupply: 1.1, feeBps: -1 } },
    { immediateRedeemableUsd: 100, immediateRedeemableRatio: -0.1, redemptionFeeBps: 10_001 },
  ])("quarantines the entire stored redemption claim when its ratio or fee is invalid: %j", (raw) => {
    const metadata = parseSnapshotMetadata(JSON.stringify(raw));
    expect(decodeLiveReserveRedemptionTelemetry(metadata).status).toBe("invalid");
    expect(metadata.redemption).not.toHaveProperty("capacityUsd");
    expect(metadata.redemption).not.toHaveProperty("capacityRatioOfSupply");
    expect(metadata.redemption).not.toHaveProperty("feeBps");
    expect(JSON.parse(JSON.stringify(metadata)).redemption).not.toHaveProperty("capacityUsd");
  });

  it("quarantines legacy snapshots whose selected warning payload is malformed", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = makeReservesDb({
      composition: { fetched_at: now },
      syncState: { last_attempted_at: now, last_success_at: now, warning_count: 1, warnings: "{bad json", metadata: "{bad json" },
    });
    const result = await resolveReserveResult(db, "iusd-infinifi", now + 60);
    expect(result).toMatchObject({ mode: "curated-fallback", sync: { status: "degraded", bootstrap: false, stale: false } });
    expect(result?.sync?.warnings).toHaveLength(1);
  });

  it("judges scoring on the snapshot's own warnings, not the latest attempt's status", async () => {
    const now = 10_000;
    const degradedThenErrored = mockD1([
      queryRows("reserve_sync_state", [
        reserveSyncRow({ last_attempted_at: now, last_success_at: now - 100, last_status: "error", last_error: "HTTP 502" }),
        reserveSyncRow({
          stablecoin_id: "lusd-liquity", adapter_key: "liquity-v1", breaker_key: "live-reserves:lusd-liquity",
          last_attempted_at: now, last_success_at: now - 100, last_status: "error", last_error: "HTTP 502",
        }),
      ]),
      queryRows("reserve_composition", [
        reserveCompositionRow({
          slices: JSON.stringify([{ name: "Known Farm", pct: 100, risk: "low" }]), fetched_at: now - 100,
          warnings: JSON.stringify([{ code: "stale-source-data", message: "old", severity: "warning", effect: "degraded" }]),
          metadata: JSON.stringify({ freshnessMode: "verified", sourceTimestamp: now - 100 }),
          adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent",
        }),
        reserveCompositionRow({
          stablecoin_id: "lusd-liquity", slices: JSON.stringify([{ name: "ETH", pct: 100, risk: "very-low" }]),
          fetched_at: now - 100, source: "liquity-v1", metadata: JSON.stringify({ freshnessMode: "not-applicable" }),
          adapter_source_model: "single-bucket", adapter_evidence_class: "independent",
        }),
      ]),
    ]);
    const scoringMap = await loadFreshIndependentLiveReserveMap(degradedThenErrored, now);
    expect(scoringMap.has("iusd-infinifi")).toBe(false);
    expect(scoringMap.has("lusd-liquity")).toBe(true);
  });

  it("keeps static-validated, weak-probe, and unverified active configs out of score-grade reserve maps", async () => {
    const now = 10_000;
    const coinsWithDefinitions = getConfiguredLiveReserveCoins().map((coin) => {
      const definition = getLiveReserveAdapterDefinition(coin.liveReservesConfig?.adapter ?? "");
      expect(definition, `${coin.id} has a registered live reserve adapter`).not.toBeNull();
      return { coin, definition: definition! };
    });
    const nonScoringEvidenceCoins = coinsWithDefinitions.filter(
      ({ definition }) => definition.evidenceClass === "static-validated" || definition.evidenceClass === "weak-live-probe",
    );
    const [independentVerified, independentLatestState, independentUnverified] = coinsWithDefinitions.filter(
      ({ definition }) => definition.evidenceClass === "independent",
    );
    expect(nonScoringEvidenceCoins.some(({ definition }) => definition.evidenceClass === "static-validated"), "expected at least one active static-validated config").toBe(true);
    expect(nonScoringEvidenceCoins.some(({ definition }) => definition.evidenceClass === "weak-live-probe"), "expected at least one active weak-live-probe config").toBe(true);
    expect(independentVerified, "expected an active independent config for the verified control").toBeDefined();
    expect(independentLatestState, "expected a second active independent config for the latest-state control").toBeDefined();
    expect(independentUnverified, "expected a third active independent config for the unverified control").toBeDefined();

    const makeRow = (
      entry: (typeof coinsWithDefinitions)[number],
      name: string,
      risk: string,
      metadata: Record<string, unknown>,
    ) => reserveCompositionRow({
      stablecoin_id: entry.coin.id, slices: JSON.stringify([{ name, pct: 100, risk }]), fetched_at: now,
      source: entry.coin.liveReservesConfig!.adapter, metadata: JSON.stringify(metadata),
      adapter_source_model: entry.definition.sourceModel, adapter_evidence_class: entry.definition.evidenceClass,
      config_fingerprint: computeLiveReserveConfigFingerprint(entry.coin.liveReservesConfig!),
    });
    const allRows = [
      makeRow(independentVerified!, "Verified independent reserves", "low", { freshnessMode: "verified", sourceTimestamp: now }),
      makeRow(independentLatestState!, "Latest-state reserves", "medium", { freshnessMode: "not-applicable" }),
      ...nonScoringEvidenceCoins.map((entry) => makeRow(entry, `${entry.definition.evidenceClass} reserves`, "low", { freshnessMode: "verified", sourceTimestamp: now })),
      makeRow(independentUnverified!, "Legacy exception reserves", "medium", { freshnessMode: "unverified", sourceTimestamp: now, scoringAllowsUnverifiedFreshness: true }),
    ];
    const db = mockD1([
      queryRows("reserve_sync_state", allRows.map((row) => reserveSyncRow({
        stablecoin_id: row.stablecoin_id, adapter_key: row.source, breaker_key: `live-reserves:${row.source}`,
        last_attempted_at: now, last_success_at: now, warnings: null, metadata: "{}",
      }))),
      queryRows("reserve_composition", allRows),
    ]);

    const scoringMap = await loadFreshIndependentLiveReserveMap(db, now + 100);
    const prov = scoringMap.provenanceById.get(independentVerified!.coin.id);
    expect(prov).toMatchObject({ source: independentVerified!.coin.liveReservesConfig!.adapter, fetchedAt: now });
    expect(prov).not.toHaveProperty("admission");
    expect(scoringMap.get(independentVerified!.coin.id)).toEqual([{ name: "Verified independent reserves", pct: 100, risk: "low" }]);
    expect(scoringMap.get(independentLatestState!.coin.id)).toEqual([{ name: "Latest-state reserves", pct: 100, risk: "medium" }]);
    expect(scoringMap.has(independentUnverified!.coin.id)).toBe(false);
    for (const { coin, definition } of nonScoringEvidenceCoins) {
      expect(scoringMap.has(coin.id), `${coin.id} (${coin.liveReservesConfig!.adapter}/${definition.evidenceClass}) must not be score-grade`).toBe(false);
    }
  });

  it("rolls up fresh evidence quality and uncertain write states separately", async () => {
    const now = 10_000;
    const db = mockD1([
      queryRows("reserve_sync_state", [
        reserveSyncRow({ stablecoin_id: "frax-frax", adapter_key: "frax", breaker_key: "live-reserves:frax", last_attempted_at: now, last_success_at: now }),
        reserveSyncRow({ last_attempted_at: now, last_success_at: now }),
        reserveSyncRow({ stablecoin_id: "gho-aave", adapter_key: "gho", breaker_key: "live-reserves:gho", last_attempted_at: now, last_success_at: now }),
        reserveSyncRow({ stablecoin_id: "pyusd-paypal", adapter_key: "single-asset", breaker_key: "live-reserves:single-asset", last_attempted_at: now, last_success_at: now }),
        reserveSyncRow({
          stablecoin_id: "crvusd-curve", adapter_key: "crvusd", breaker_key: "live-reserves:crvusd",
          last_attempted_at: now, last_success_at: null, last_status: "error", last_error: "D1 write timeout for crvusd-curve",
          metadata: JSON.stringify({ uncertainWrite: true, reason: "storage-write-timeout" }),
        }),
      ]),
      queryRows("reserve_composition", [
        reserveCompositionRow({ stablecoin_id: "frax-frax", slices: JSON.stringify([{ name: "Reviewed baseline", pct: 100, risk: "very-low" }]), fetched_at: now, source: "frax", metadata: JSON.stringify({ freshnessMode: "unverified" }), adapter_source_model: "validated-static", adapter_evidence_class: "static-validated" }),
        reserveCompositionRow({ slices: JSON.stringify([{ name: "Known Farm", pct: 100, risk: "low" }]), fetched_at: now, metadata: JSON.stringify({ freshnessMode: "unverified" }), adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent" }),
        reserveCompositionRow({ stablecoin_id: "gho-aave", slices: JSON.stringify([{ name: "Tracked GSM", pct: 100, risk: "low" }]), fetched_at: now, source: "gho", metadata: JSON.stringify({ freshnessMode: "not-applicable" }), adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent" }),
        reserveCompositionRow({ stablecoin_id: "pyusd-paypal", slices: JSON.stringify([{ name: "Issuer reserves", pct: 100, risk: "very-low" }]), fetched_at: now, source: "single-asset", metadata: JSON.stringify({}), adapter_source_model: "single-bucket", adapter_evidence_class: "weak-live-probe" }),
      ]),
    ]);
    const overview = await readOverview(db, now + 100);
    expect(overview.freshCoins).toBeGreaterThanOrEqual(4);
    expect(overview).toMatchObject({
      independentFreshEligible: 1, independentFreshUnverified: 1, staticValidatedFresh: 1, weakProbeFresh: 1, writeTimeoutUncertain: 1,
    });
  });

  it("counts an uncertainWrite coin with no composition in a single primary bucket", async () => {
    const now = 10_000;
    const emptyOverview = await readOverview(mockD1(), now);
    const db = mockD1([
      queryRows("reserve_sync_state", [reserveSyncRow({
        stablecoin_id: "crvusd-curve", adapter_key: "crvusd", breaker_key: "live-reserves:crvusd",
        last_attempted_at: now, last_success_at: null, last_status: "error", warnings: null, last_error: "D1 write timeout",
        metadata: JSON.stringify({ uncertainWrite: true, reason: "storage-write-timeout" }),
      })]),
      queryRows("reserve_composition"),
    ]);
    const overview = await readOverview(db, now);
    expect(overview.errorCoins).toBe(emptyOverview.errorCoins + 1);
    expect(overview.missingCoins).toBe(emptyOverview.missingCoins - 1);
    expect(overview.writeTimeoutUncertain).toBe(1);
    expect(primarySum(overview)).toBe(overview.configuredCoins);
  });

  it("requires the checkpoint's exact running producer slot before labeling its frontier in-progress", async () => {
    const { sqlite, db } = fixtures.open();
    await beginLiveReserveCheckpoint(db, { slotStartedAt: 9_600, invocationId: "producer", nowSec: 9_905 });
    sqlite.prepare("UPDATE worker_scheduled_checkpoints SET next_item_key = 'coin-tail', items_done = 3, items_total = 12").run();
    const insertSlot = sqlite.prepare(`INSERT INTO cron_slot_executions
      (slot_key, slot_started_at, state, execution_owner, execution_generation, started_at, updated_at)
      VALUES ('fourHourlyReserveSync', ?, 'running', ?, 1, ?, 9905)`);
    insertSlot.run(9500, "older-producer", 9500);
    expect(await readOverview(db, 10_000)).toMatchObject({ inProgressCoins: 0, deferredCoins: 9, runBudgetTruncated: true });
    insertSlot.run(9600, "exact-producer", 9600);
    expect(await readOverview(db, 10_000)).toMatchObject({ inProgressCoins: 9, deferredCoins: 0, runBudgetTruncated: false });
    sqlite.prepare("UPDATE cron_slot_executions SET state = 'finished', finished_at = 9950 WHERE slot_key = 'fourHourlyReserveSync' AND slot_started_at = 9600").run();
    expect(await readOverview(db, 10_000)).toMatchObject({ inProgressCoins: 0, deferredCoins: 9, runBudgetTruncated: true });
  });

  it("persists full-cohort clocks including the consumer tail and computes p95 once per source slot", async () => {
    const { sqlite, db } = fixtures.open();
    await seedCompletedCheckpoint(sqlite, db, 1000, 2800);
    await seedCompletedCheckpoint(sqlite, db, 2000, 3801);
    await beginLiveReserveCheckpoint(db, { slotStartedAt: 9600, invocationId: "producer-9600", nowSec: 9600 });
    sqlite.prepare(`UPDATE worker_scheduled_checkpoints
      SET state = 'ready', next_item_key = NULL, items_done = items_total,
          child_dispositions_json = json_set(child_dispositions_json, '$."sync-live-reserves"', 'completed')
      WHERE slot_started_at = 9600`).run();
    expect(await readOverview(db, 10_000)).toMatchObject({
      cohort: { slotStartedAt: 9600, completedAt: null, ageSec: 400, continuationPending: true, completedCohorts: 2, completionP95Sec: 1801, recentCompletionMaxSec: 1801 },
    });
    sqlite.prepare("UPDATE worker_scheduled_checkpoints SET state = 'completed', completed_at = 10100 WHERE slot_started_at = 9600").run();
    expect(await readOverview(db, 10_200)).toMatchObject({
      cohort: { slotStartedAt: 9600, completedAt: 10100, ageSec: 500, continuationPending: false, completedCohorts: 3, completionP95Sec: 1801, recentCompletionMaxSec: 1801 },
    });
  });

  it("retains historical cohort breaches after a fast latest completion without counting replay attempts", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_800_000_000, latestSlot = now - 1_000;
    for (let index = 0; index < 41; index++) {
      const slotStartedAt = latestSlot - (40 - index) * 14_400;
      const duration = [29_923, 15_829, 3_691][index] ?? 664;
      await seedCompletedCheckpoint(sqlite, db, slotStartedAt, slotStartedAt + duration, `producer-${index}`);
    }
    sqlite.prepare(`INSERT INTO worker_scheduled_checkpoints
      (schedule_key, slot_started_at, job, attempt_no, invocation_id, queue_hash, state,
       next_item_key, items_done, items_total, created_at, updated_at, completed_at)
      SELECT schedule_key, slot_started_at, job, 2, 'replay', queue_hash, state,
             next_item_key, items_done, items_total, created_at, updated_at, completed_at + 60
      FROM worker_scheduled_checkpoints ORDER BY slot_started_at LIMIT 1`).run();
    expect(await readOverview(db, now)).toMatchObject({
      cohort: { slotStartedAt: latestSlot, completedAt: latestSlot + 664, ageSec: 664, continuationPending: false, completedCohorts: 41, completionP95Sec: 3_691, recentCompletionMaxSec: 664 },
    });
  });

  it("ages completed cohort evidence out by its original root slot, not its later completion clock", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_800_000_000, oldSlot = now - STATUS_RESERVE_COHORT_SLO.windowSec, latestSlot = now - 1_000;
    await seedCompletedCheckpoint(sqlite, db, oldSlot, oldSlot + 1_801);
    await seedCompletedCheckpoint(sqlite, db, latestSlot, latestSlot + 100);
    expect(await readOverview(db, now)).toMatchObject({ cohort: { completedCohorts: 2, completionP95Sec: 1_801 } });
    expect(await readOverview(db, now + 1)).toMatchObject({ cohort: { completedCohorts: 1, completionP95Sec: 100 } });
    expect(await readOverview(db, latestSlot + STATUS_RESERVE_COHORT_SLO.windowSec + 1)).toMatchObject({
      cohort: { completedCohorts: 0, completionP95Sec: null, recentCompletionMaxSec: null },
    });
  });

  it("uses completion clocks for the recovery window, including long-running older roots", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_800_000_000;
    const oldSlot = now - STATUS_RESERVE_COHORT_SLO.windowSec - 100;
    const oldCompletedAt = now - STATUS_RESERVE_COHORT_SLO.recoveryWindowSec;
    await seedCompletedCheckpoint(sqlite, db, oldSlot, oldCompletedAt);
    await seedCompletedCheckpoint(sqlite, db, now - 1000, now - 800);
    expect(await readOverview(db, now)).toMatchObject({ cohort: { completedCohorts: 1, completionP95Sec: 200, recentCompletionMaxSec: oldCompletedAt - oldSlot } });
    expect(await readOverview(db, now + 1)).toMatchObject({ cohort: { completedCohorts: 1, completionP95Sec: 200, recentCompletionMaxSec: 200 } });
  });

  it("keeps intentional ready and actively recovering suffixes out of budget truncation", async () => {
    const db = mockD1([{ match: "FROM worker_scheduled_checkpoints", rows: [], first: pendingCheckpoint({
      state: "ready", producer_disposition: "continuation_pending", producer_state: "finished", producer_finished_at: 9900,
    }) }]);
    expect(await readOverview(db, 10_000)).toMatchObject({
      inProgressCoins: 0, deferredCoins: 0, runBudgetTruncated: false, cohort: { continuationPending: true, ageSec: 400 },
    });
    const recovering = mockD1([{ match: "FROM worker_scheduled_checkpoints", rows: [], first: pendingCheckpoint({
      state: "recovering", producer_disposition: "running", recovery_lease_until: 10500,
      producer_state: "finished", producer_finished_at: 9900, slot_started_at: 8000,
    }) }]);
    expect(await readOverview(recovering, 10_000)).toMatchObject({
      inProgressCoins: 9, deferredCoins: 0, runBudgetTruncated: false, cohort: { continuationPending: true, ageSec: 2000 },
    });
  });

  it("reports a fresh exact-slot running checkpoint as in-progress without inventing deferred coins", async () => {
    const db = mockD1([{ match: "FROM worker_scheduled_checkpoints", rows: [], first: pendingCheckpoint() }]);
    expect(await readOverview(db, 10_000)).toMatchObject({
      inProgressCoins: 9, deferredCoins: 0, runBudgetTruncated: false, deferredAt: null,
      nextCursorStablecoinId: "coin-tail", cursorRecordedAt: 9_905,
    });
  });

  it.each([[-1, 1, 0], [0, 1, 9], [0, 0, 0]] as const)(
    "uses injected heartbeat/slot bounds at their exact boundaries (%s/%s)", async (heartbeatDelta, slotDelta, inProgressCoins) => {
      const now = 10_000, checkpoint = pendingCheckpoint();
      const db = mockD1([{ match: "FROM worker_scheduled_checkpoints", rows: [], first: checkpoint }]);
      const overview = await computeReserveCompositionOverview(db, now, {
        slotSilenceSec: now - checkpoint.updated_at + heartbeatDelta,
        hardDeadSec: now - checkpoint.slot_started_at + slotDelta,
      });
      expect(overview).toMatchObject({ inProgressCoins, deferredCoins: inProgressCoins > 0 ? 0 : 9, runBudgetTruncated: inProgressCoins === 0 });
    },
  );

  it("retains actual per-coin budget deferrals while a producer is in progress", async () => {
    const states = getConfiguredLiveReserveCoins().slice(0, 2).map((coin) => reserveSyncRow({
      stablecoin_id: coin.id, last_status: "skipped", metadata: JSON.stringify({ failureCategory: "run-budget-exhausted" }),
    }));
    const db = mockD1([
      { match: "FROM worker_scheduled_checkpoints", rows: [], first: pendingCheckpoint() },
      queryRows("FROM reserve_sync_state", states),
    ]);
    expect(await readOverview(db, 10_000)).toMatchObject({ deferredCoins: 2, inProgressCoins: 9, runBudgetTruncated: true, deferredAt: 9_905 });
  });

  it.each([
    ["recovering", { state: "recovering" }],
    ["ready", { state: "ready" }],
    ["stale heartbeat", { updated_at: 10_000 - reservePolicy.slotSilenceSec - 1 }],
    ["missing producer", { producer_state: null }],
    ["reconciling producer", { producer_state: "reconciling" }],
    ["finished producer", { producer_state: "finished", producer_finished_at: 9_950 }],
    ["running producer with terminal clock", { producer_finished_at: 9_950 }],
    ["future heartbeat", { updated_at: 10_001 }],
    ["missing heartbeat", { updated_at: undefined }],
    ["nonfinite heartbeat", { updated_at: Number.NaN }],
    ["future slot", { slot_started_at: 10_001 }],
    ["invalid slot", { slot_started_at: 0 }],
    ["hard-dead boundary", { slot_started_at: 10_000 - reservePolicy.hardDeadSec, updated_at: 10_000 }],
    ["old slot with fresh heartbeat", { slot_started_at: 9_000 - reservePolicy.hardDeadSec, updated_at: 10_000 }],
  ] as const)("keeps non-live pending checkpoint tails deferred: %s", async (_label, overrides) => {
    const checkpoint = pendingCheckpoint(overrides);
    const db = mockD1([{ match: "FROM worker_scheduled_checkpoints", rows: [], first: checkpoint }]);
    expect(await readOverview(db, 10_000)).toMatchObject({
      inProgressCoins: 0, deferredCoins: 9, runBudgetTruncated: true,
      nextCursorStablecoinId: "coin-tail", cursorRecordedAt: checkpoint.updated_at,
    });
  });

  it.each([0, 1])("bounds checkpoint heartbeat silence at the exact policy boundary plus %s", async (extraSec) => {
    const checkpoint = pendingCheckpoint({ updated_at: 10_000 - reservePolicy.slotSilenceSec - extraSec });
    const db = mockD1([{ match: "FROM worker_scheduled_checkpoints", rows: [], first: checkpoint }]);
    expect(await readOverview(db, 10_000)).toMatchObject({
      inProgressCoins: extraSec === 0 ? 9 : 0, deferredCoins: extraSec === 0 ? 0 : 9, runBudgetTruncated: extraSec !== 0,
    });
  });

  it("distinguishes absent checkpoint from checkpoint read failure", async () => {
    expect(await readOverview(mockD1(), 10_000)).toMatchObject({ inProgressCoins: 0, deferredCoins: 0, runBudgetTruncated: false });
    const db = mockD1([{ match: "FROM worker_scheduled_checkpoints", rows: [], throwError: new Error("checkpoint-read-failed") }]);
    await expect(readOverview(db, 10_000)).rejects.toThrow("checkpoint-read-failed");
  });

  it("ignores stale pending pointers when the latest checkpoint is terminal", async () => {
    const db = mockD1([
      { match: "FROM worker_scheduled_checkpoints", rows: [], first: { state: "completed", next_item_key: null, items_done: 267, items_total: 267, updated_at: 10_000 } },
      queryRows("FROM reserve_sync_state", [reserveSyncRow({ last_status: "skipped", metadata: JSON.stringify({ failureCategory: "run-budget-exhausted" }) })]),
    ]);
    expect(await readOverview(db, 10_100)).toMatchObject({
      runBudgetTruncated: false, inProgressCoins: 0, deferredCoins: 1,
      deferredAt: null, nextCursorStablecoinId: null, cursorRecordedAt: null,
    });
  });

  it("counts malformed stored slices as corruptCoins, not freshCoins", async () => {
    const now = Math.floor(Date.now() / 1000);
    const emptyOverview = await readOverview(mockD1(), now);
    const corruptSlices = [{ name: "Missing Risk", pct: 20 }, { name: "Bad Pct", pct: "fifty", risk: "low" }];
    const db = mockD1([
      queryRows("reserve_composition", [reserveCompositionRow({ slices: JSON.stringify(corruptSlices), fetched_at: now, attempt_id: "attempt-1", metadata: "{}" })]),
      queryRows("reserve_sync_state", [reserveSyncRow({
        last_attempted_at: now, last_success_at: now, warnings: null, metadata: "{}",
        last_attempt_id: "attempt-1", pending_attempt_id: null, last_success_attempt_id: "attempt-1",
      })]),
    ]);
    const overview = await readOverview(db, now);
    expect(overview.corruptCoins).toBe(emptyOverview.corruptCoins + 1);
    expect(overview.freshCoins).toBe(emptyOverview.freshCoins);
  });

  it("keeps uncertain-write evidence and the success clock for a consistent but undecodable snapshot", async () => {
    const now = 1_793_361_600, lastSuccessAt = now - 3_600;
    const db = mockD1([
      queryRows("reserve_composition", [reserveCompositionRow({
        slices: JSON.stringify([{ name: "USDC reserves", pct: 100, risk: "low", coinId: "retired-untracked-coin" }]),
        fetched_at: lastSuccessAt, attempt_id: "attempt-1", metadata: JSON.stringify({ freshnessMode: "unverified" }),
      })]),
      queryRows("reserve_sync_state", [reserveSyncRow({
        last_attempted_at: now, last_success_at: lastSuccessAt, last_status: "error", last_error: "D1 write timeout for iusd-infinifi",
        metadata: JSON.stringify({ reason: "storage-write-timeout", failureCategory: "storage-write", uncertainWrite: true }),
        last_attempt_id: "attempt-2", pending_attempt_id: null, last_success_attempt_id: "attempt-1",
      })]),
    ]);
    const overview = await readOverview(db, now);
    expect(overview.corruptCoins).toBe(1);
    expect(overview.writeTimeoutUncertain).toBe(1);
    expect(overview.lastSuccessAt).toBe(lastSuccessAt);
    expect(evaluateReserveCompositionStatus({ ...emptyReserveComposition(), ...overview }).status).toBe("degraded");
  });

  it.each([
    [15 * 86_400, "degraded", null, true],
    [15 * 86_400, "skipped", "circuit-open", true],
    [15 * 86_400, "skipped", "run-budget-exhausted", false],
    [13 * 86_400, "degraded", null, false],
    [20 * 86_400, "ok", null, false],
    [14 * 86_400, "degraded", null, false],
    [14 * 86_400 + 1, "degraded", null, true],
  ] as const)("classifies persistent staleness at age %i, %s, %s", async (age, status, failureCategory, expected) => {
    const now = 1_800_000_000;
    const db = mockD1([
      queryRows("reserve_sync_state", [reserveSyncRow({
        last_attempted_at: now, last_success_at: now - age, last_status: status,
        warning_count: status === "degraded" ? 1 : 0, last_error: failureCategory, metadata: JSON.stringify({ failureCategory }),
      })]),
      queryRows("reserve_composition"),
    ]);
    const overview = await readOverview(db, now);
    const entries = overview.persistentlyStaleIndependentCoins.filter((entry) => entry.stablecoinId === "iusd-infinifi");
    expect(entries.map((entry) => ({ id: entry.stablecoinId, age: entry.ageSec }))).toEqual(expected ? [{ id: "iusd-infinifi", age }] : []);
  });
});
