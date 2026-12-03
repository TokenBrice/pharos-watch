import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { ACTIVE_IDS } from "@shared/lib/stablecoins/registry";
import { afterEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import {
  loadStablecoinCoverageHealth,
  loadStablecoinPublicationHealth,
  unknownActivePriceCoverageHealth,
  unknownStablecoinPublicationHealth,
} from "../stablecoin-publication-health";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  STABLECOIN_PRICE_GAP_REVIEWS, parseMissingActivePriceDetail, parsePersistedMissingActivePriceState,
} from "../stablecoin-publication-coverage";
import { SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES, SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_COMPRESSED_BYTES,
  SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_STORED_BYTES, SAFETY_SCORE_V9_PUBLICATION_MAX_READ_UNCOMPRESSED_BYTES,
  SAFETY_SCORE_V9_PUBLICATION_MAX_READ_COMPRESSED_BYTES, SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES } from "@shared/lib/safety-score-v9-publication-limits";
import { transitionHasPublicImpact } from "@shared/lib/status-public-impact";
import { evaluateSafetyPublicationSizeCauses } from "../status/evaluation-rules";
import { loadSafetyPublicationSize, SAFETY_PUBLICATION_SIZE_RAW_HEADROOM_WARN_BYTES, type SafetyPublicationSizeObservation } from "../status/safety-publication-size";
import { BLACKLIST_RECENT_WINDOW_SEC } from "@shared/lib/status-thresholds";
import { mockD1 } from "@shared/test-utils/mock-d1";
import type { BlacklistGapMetrics } from "../blacklist-gaps";
import { makeBlacklistReconciliationStatusRow } from "../../test-helpers/__shared/fixtures";
import { getDataQuality } from "../status/data-quality";

const fixtures = createLatestSchemaFixtureTracker();
const activeIds = [...ACTIVE_IDS];

function publicationCoverage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    complete: true,
    expectedActiveCount: activeIds.length,
    presentActiveCount: activeIds.length,
    waivedActiveCount: 0,
    missingActiveIds: [],
    waivedActiveIds: [],
    expiredWaiverIds: [],
    ...overrides,
  };
}

function priceCoverage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    complete: true,
    expectedActiveCount: activeIds.length,
    presentActiveCount: activeIds.length,
    pricedActiveCount: activeIds.length,
    pricedActiveIds: activeIds,
    missingPriceCount: 0,
    missingActiveIds: [],
    affectedMarketCapUsd: 0,
    missingActiveAssets: [],
    alertEligibleCount: 0,
    alertEligibleIds: [],
    maxConsecutiveMissingGenerations: 0,
    ...overrides,
  };
}

function insertRun(sqlite: DatabaseSync, job: string, startedAt: number, metadata: unknown): void {
  sqlite
    .prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES (?, ?, 0, 'ok', ?)")
    .run(job, startedAt, typeof metadata === "string" || metadata === null ? metadata : JSON.stringify(metadata));
}

describe("stablecoin publication health", () => {
  afterEach(fixtures.closeAll);

  it("selects exact publication evidence over wrappers, other jobs, partial evidence and timestamp ties", async () => {
    const { sqlite, db } = fixtures.open();
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage(),
    });
    insertRun(sqlite, "sync-stablecoins", 200, {
      activePublicationCoverage: publicationCoverage({ complete: false }),
      activePriceCoverage: priceCoverage(),
    });
    insertRun(sqlite, "sync-stablecoins", 200, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage(),
    });
    insertRun(sqlite, "sync-stablecoins", 300, { childDisposition: "abandoned" });
    insertRun(sqlite, "other-job", 400, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage(),
    });
    insertRun(sqlite, "sync-stablecoins", 500, { activePublicationCoverage: publicationCoverage() });
    insertRun(sqlite, "sync-stablecoins", 600, { activePriceCoverage: priceCoverage() });
    // Later rows that carry no evidence at all must never outrank the exact row.
    insertRun(sqlite, "sync-stablecoins", 700, null);
    insertRun(sqlite, "sync-stablecoins", 800, {});
    insertRun(sqlite, "sync-stablecoins", 900, "not json at all");

    const result = await loadStablecoinCoverageHealth(db, 1_000);
    expect(result.publication).toMatchObject({ status: "complete", observedAt: 200 });
    expect(result.activePriceCoverage).toMatchObject({ status: "complete", observedAt: 200 });
  });

  it("reports unknown health when no run carries publication or price evidence", async () => {
    const { db } = fixtures.open();
    const result = await loadStablecoinCoverageHealth(db, 1_000);
    expect(result.publication).toEqual(unknownStablecoinPublicationHealth(null));
    expect(result.activePriceCoverage).toEqual(unknownActivePriceCoverageHealth(null));
  });

  it("exposes unknown factories with an explicit observation time and no claimed coverage", () => {
    expect(unknownStablecoinPublicationHealth(1_700)).toMatchObject({
      status: "unknown",
      expectedActiveCount: activeIds.length,
      presentActiveCount: 0,
      missingActiveIds: [],
      observedAt: 1_700,
    });
    expect(unknownActivePriceCoverageHealth(1_800)).toMatchObject({
      status: "unknown",
      expectedActiveCount: null,
      pricedActiveCount: null,
      missingActiveIds: [],
      alertEligibleIds: [],
      acknowledgedGapIds: [],
      observedAt: 1_800,
    });
  });

  it("falls back to unknown health per evidence kind when payloads are missing or not records", async () => {
    const { sqlite, db } = fixtures.open();
    for (const [startedAt, metadata, publication, price] of [
      [100, '["activePublicationCoverage","activePriceCoverage"]', "unknown", "unknown"],
      [200, { activePublicationCoverage: "nope", activePriceCoverage: priceCoverage() }, "unknown", "complete"],
      [300, { activePublicationCoverage: publicationCoverage(), activePriceCoverage: null }, "complete", "unknown"],
      [400, '{"activePublicationCoverage":oops,"activePriceCoverage":2}', "unknown", "unknown"],
    ] as const) {
      insertRun(sqlite, "sync-stablecoins", startedAt, metadata);
      const result = await loadStablecoinCoverageHealth(db, 1_000);
      expect(result.publication).toMatchObject({ status: publication, observedAt: startedAt });
      expect(result.activePriceCoverage).toMatchObject({ status: price, observedAt: startedAt });
    }
  });

  it("zeroes publication counts and keeps id lists empty when coverage numbers are absent", async () => {
    const { sqlite, db } = fixtures.open();
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: {
        complete: true,
        missingActiveIds: "junk",
        waivedActiveIds: 7,
        expiredWaiverIds: null,
      },
      activePriceCoverage: priceCoverage(),
    });
    const result = await loadStablecoinCoverageHealth(db, 1_000);
    expect(result.publication).toEqual({
      status: "incomplete",
      expectedActiveCount: 0,
      presentActiveCount: 0,
      waivedActiveCount: 0,
      missingActiveIds: [],
      waivedActiveIds: [],
      expiredWaiverIds: [],
      observedAt: 100,
    });
  });

  it("marks publication incomplete unless every completeness check passes", async () => {
    const { sqlite, db } = fixtures.open();
    const mutations: Array<Record<string, unknown>> = [
      { complete: false },
      { expectedActiveCount: activeIds.length - 1 },
      { missingActiveIds: [activeIds[0]] },
    ];
    let startedAt = 100;
    for (const override of mutations) {
      insertRun(sqlite, "sync-stablecoins", startedAt, {
        activePublicationCoverage: publicationCoverage(override),
        activePriceCoverage: priceCoverage(),
      });
      const { publication } = await loadStablecoinCoverageHealth(db, 1_000);
      expect(publication.status, `override ${JSON.stringify(override)}`).toBe("incomplete");
      startedAt += 100;
    }
    insertRun(sqlite, "sync-stablecoins", startedAt, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage(),
    });
    expect((await loadStablecoinCoverageHealth(db, 1_000)).publication.status).toBe("complete");
  });

  it.each([
    [[...activeIds, "x"], 1, []],
    [activeIds.slice(1), -1, [activeIds[0]]],
    [activeIds.slice(1), 1, null],
  ])("reconciles another catalog's publication (%#)", async (priced, delta, missing) => {
    const { sqlite, db } = fixtures.open(), n = activeIds.length + delta;
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: publicationCoverage({ expectedActiveCount: n, presentActiveCount: n }),
      activePriceCoverage: priceCoverage({ pricedActiveIds: priced }),
    });
    expect((await loadStablecoinCoverageHealth(db, 1_000)).publication)
      .toMatchObject({ status: missing?.length === 0 ? "complete" : "incomplete", missingActiveIds: missing ?? [] });
  });

  it.each([
    { affectedMarketCapUsd: "unreadable" },
    { affectedMarketCapUsd: undefined },
    { expectedActiveCount: undefined },
    { missingActiveAssets: [{ stablecoinId: activeIds[0] }] },
  ])("withholds malformed coverage rather than zero-filling it: %j", async (override) => {
    const { sqlite, db } = fixtures.open();
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage(override),
    });
    expect((await loadStablecoinCoverageHealth(db, 1_000)).activePriceCoverage).toMatchObject({
      status: "unknown",
      unavailableReason: "coverage-malformed",
      expectedActiveCount: null,
      missingPriceCount: null,
      affectedMarketCapUsd: null,
    });
  });

  it("withholds non-array missing-price evidence", async () => {
    const { sqlite, db } = fixtures.open();
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage({
        complete: false,
        missingActiveState: "junk",
        missingActiveAssets: 42,
      }),
    });

    const price = (await loadStablecoinCoverageHealth(db, 1_000)).activePriceCoverage;
    expect(price.status).toBe("unknown");
    expect(price.unavailableReason).toBe("coverage-malformed");
    expect(price.alertEligibleCount).toBeNull();
    expect(price.maxConsecutiveMissingGenerations).toBeNull();
  });

  it("caps parsed missing price state at the active registry size", async () => {
    const { sqlite, db } = fixtures.open();
    const state = Array.from({ length: activeIds.length + 2 }, (_, index) => [
      `overflow-${index}`,
      1,
      null,
      null,
      null,
      null,
    ]);
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage({ complete: false, missingActiveState: state }),
    });

    const price = (await loadStablecoinCoverageHealth(db, 1_000)).activePriceCoverage;
    expect(price.missingActiveAssets).toHaveLength(activeIds.length);
    expect(price.missingActiveAssets[0]?.stablecoinId).toBe("overflow-0");
    expect(price.missingActiveAssets[price.missingActiveAssets.length - 1]?.stablecoinId).toBe(
      `overflow-${activeIds.length - 1}`,
    );
  });


  it("marks price coverage incomplete unless every completeness check passes", async () => {
    const { sqlite, db } = fixtures.open();
    const mutations: Array<Record<string, unknown>> = [
      { complete: false },
      { expectedActiveCount: activeIds.length - 1 },
      { presentActiveCount: activeIds.length - 1 },
      { pricedActiveCount: activeIds.length - 1 },
      { pricedActiveIds: activeIds.slice(0, -1) },
      { pricedActiveIds: [...activeIds.slice(0, -1), activeIds[0]] },
      { pricedActiveIds: [...activeIds.slice(0, -1), "not-in-registry"] },
      { missingPriceCount: 1 },
      { missingActiveIds: [activeIds[0]] },
    ];
    let startedAt = 100;
    for (const override of mutations) {
      insertRun(sqlite, "sync-stablecoins", startedAt, {
        activePublicationCoverage: publicationCoverage(),
        activePriceCoverage: priceCoverage(override),
      });
      const { activePriceCoverage } = await loadStablecoinCoverageHealth(db, 1_000);
      expect(activePriceCoverage.status, `override ${JSON.stringify(override)}`).toBe("incomplete");
      startedAt += 100;
    }
    insertRun(sqlite, "sync-stablecoins", startedAt, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage(),
    });
    expect((await loadStablecoinCoverageHealth(db, 1_000)).activePriceCoverage.status).toBe("complete");
  });

  it("recomputes reviews for compact legacy state and re-arms an acknowledged streak at exact expiry", async () => {
    const { sqlite, db } = fixtures.open();
    const review = STABLECOIN_PRICE_GAP_REVIEWS.find((entry) => entry.stablecoinId === "dllr-sovryn")!;
    insertRun(sqlite, "sync-stablecoins", review.expiresAt - 60, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage({
        complete: false,
        pricedActiveCount: activeIds.length - 1,
        pricedActiveIds: activeIds.filter((id) => id !== review.stablecoinId),
        missingActiveIds: [review.stablecoinId],
        missingPriceCount: 1,
        missingActiveState: [[review.stablecoinId, 800, 0.99, "coingecko", review.reviewedAt, "no-accepted-price"]],
        // An acknowledged producer writes zero eligible IDs. The compact
        // streak, not this persisted decision, must re-arm at expiry.
        alertEligibleIds: [],
        alertEligibleCount: 0,
      }),
    });
    const before = (await loadStablecoinCoverageHealth(db, review.expiresAt - 1)).activePriceCoverage;
    expect(before).toMatchObject({
      status: "incomplete",
      missingPriceCount: 1,
      acknowledgedGapIds: [review.stablecoinId],
      alertEligibleIds: [],
      alertEligibleCount: 0,
    });
    expect(before.missingActiveAssets[0]).toMatchObject({
      acknowledgedGap: { owner: review.owner, expiresAt: review.expiresAt },
      alertEligible: false,
    });
    const after = (await loadStablecoinCoverageHealth(db, review.expiresAt)).activePriceCoverage;
    expect(after).toMatchObject({
      missingPriceCount: 1,
      acknowledgedGapIds: [],
      alertEligibleIds: [review.stablecoinId],
      alertEligibleCount: 1,
    });
    expect(after.expiredGapReviewIds).toContain(review.stablecoinId);
    expect(after.missingActiveAssets[0]?.acknowledgedGap).toBeNull();
  });

  it.each([
    ["pre-close legacy gap", false],
    ["in-closure gap", true],
  ] as const)("keeps the correct warning across close and reopen for a compact %s", async (_, exempt) => {
    const { sqlite, db } = fixtures.open();
    const id = "chfm-mento";
    const close = Date.UTC(2026, 9, 30, 21) / 1000;
    const startedAt = exempt ? close : close - 60;
    insertRun(sqlite, "sync-stablecoins", startedAt, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage({
        complete: false, pricedActiveCount: activeIds.length - 1,
        pricedActiveIds: activeIds.filter((candidate) => candidate !== id),
        missingActiveIds: [id], missingPriceCount: 1,
        missingActiveState: [[id, 800, 1.2, "mento-fpmm", close - 900, "no-accepted-price",
          ...(exempt ? [null, null, null, null, null, startedAt] : [])]],
        alertEligibleIds: [id], alertEligibleCount: 1,
        // Legacy review/closure decisions are never read as current truth.
        acknowledgedGapIds: [id], expiredGapReviewIds: [id], scheduledClosureGapIds: [id],
      }),
    });
    if (!exempt) {
      const before = (await loadStablecoinCoverageHealth(db, close - 1)).activePriceCoverage;
      expect(before).toMatchObject({ scheduledClosureGapIds: [], alertEligibleIds: [id], acknowledgedGapIds: [] });
    }
    const during = (await loadStablecoinCoverageHealth(db, close)).activePriceCoverage;
    expect(during).toMatchObject({
      status: "incomplete", missingPriceCount: 1, missingActiveIds: [id], scheduledClosureGapIds: exempt ? [id] : [],
      alertEligibleIds: exempt ? [] : [id], alertEligibleCount: exempt ? 0 : 1, acknowledgedGapIds: [],
    });
    expect(during.expiredGapReviewIds).not.toContain(id);
    expect(during.missingActiveAssets[0]).toMatchObject({
      currentPrice: null, consecutiveMissingGenerations: 800, alertEligible: !exempt, acknowledgedGap: null,
      scheduledClosure: exempt ? { reason: "market-closed", lane: "mento-fpmm" } : null,
    });
    const reopen = Date.UTC(2026, 10, 1, 23) / 1000;
    const interval = CRON_INTERVALS["sync-stablecoins"];
    for (const elapsed of [0, interval, 2 * interval]) {
      const eligible = !exempt || elapsed >= 2 * interval;
      const after = (await loadStablecoinCoverageHealth(db, reopen + elapsed)).activePriceCoverage;
      expect(after).toMatchObject({ scheduledClosureGapIds: [], alertEligibleIds: eligible ? [id] : [],
        alertEligibleCount: eligible ? 1 : 0, missingActiveIds: [id] });
      expect(after.missingActiveAssets[0]).toMatchObject({ scheduledClosure: null, alertEligible: eligible, consecutiveMissingGenerations: 800 });
    }
  });

  it.each([
    ["invalidMarketHoursCalendarIds", Date.UTC(2026, 9, 29, 10) / 1000],
    ["expiredMarketHoursCalendarIds", Date.UTC(2027, 9, 30, 12) / 1000],
  ] as const)("exposes %s independently of persisted calendar decisions", async (field, nowSec) => {
    const { sqlite, db } = fixtures.open();
    insertRun(sqlite, "sync-stablecoins", nowSec - 60, {
      activePublicationCoverage: publicationCoverage(), activePriceCoverage: priceCoverage(),
    });
    const result = (await loadStablecoinCoverageHealth(db, nowSec)).activePriceCoverage;
    expect(result[field]).toEqual(["mento-fx"]);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])(
    "keeps duplicate precedence and tolerant ID fallback (verbose=%s, explicit IDs=%s)",
    async (verbose, explicitIds) => {
      const { sqlite, db } = fixtures.open();
      const review = STABLECOIN_PRICE_GAP_REVIEWS.find((entry) => entry.stablecoinId === "dllr-sovryn")!;
      const id = review.stablecoinId;
      const nowSec = review.expiresAt - 1;
      const tuple = [id, 3, 0.99, "unknown-source", review.reviewedAt, "no-accepted-price",
        null, 100, review.reviewedAt, "publication", null];
      const compact = parsePersistedMissingActivePriceState(tuple, { nowSec })!;
      const override = { ...compact, symbol: "verbose", currentPrice: 1, consecutiveMissingGenerations: 6 };
      insertRun(sqlite, "sync-stablecoins", nowSec - 1, {
        activePublicationCoverage: publicationCoverage(),
        activePriceCoverage: priceCoverage({
          complete: false, missingActiveIds: explicitIds ? [id, "no-detail"] : [],
          missingActiveState: [[id, 2, null, null, null, "no-accepted-price"], tuple],
          missingActiveAssets: verbose ? [compact, override] : [],
        }),
      });
      const price = (await loadStablecoinCoverageHealth(db, nowSec)).activePriceCoverage;
      expect(price.status).toBe("incomplete");
      expect(price.missingActiveIds).toEqual(explicitIds ? [id, "no-detail"] : []);
      expect(price.missingActiveAssets).toEqual([verbose ? parseMissingActivePriceDetail(override, { nowSec }) : compact]);
      expect(price.missingActiveAssets[0]?.acknowledgedGap != null).toBe(!verbose);
    },
  );

  it.each(["unknown-source", { malformed: true }])("retains the health schema gate for verbose cap source %j", async (source) => {
    const { sqlite, db } = fixtures.open();
    const detail = parsePersistedMissingActivePriceState([activeIds[0], 3, null, null, null, "no-accepted-price"])!;
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage({ missingActiveAssets: [{ ...detail, lastKnownMarketCapSource: source }] }),
    });
    expect((await loadStablecoinCoverageHealth(db, 1_000)).activePriceCoverage)
      .toMatchObject({ status: "unknown", unavailableReason: "coverage-malformed" });
  });

  it("exposes the publication slice through loadStablecoinPublicationHealth", async () => {
    const { sqlite, db } = fixtures.open();
    insertRun(sqlite, "sync-stablecoins", 100, {
      activePublicationCoverage: publicationCoverage(),
      activePriceCoverage: priceCoverage(),
    });
    expect(await loadStablecoinPublicationHealth(db, 1_000)).toMatchObject({
      status: "complete",
      observedAt: 100,
    });
  });
});

function observed(storedBytes: number, compressedBytes: number, uncompressedBytes = 8_000_000): SafetyPublicationSizeObservation {
  return {
    kind: "observed",
    storedBytes,
    storedCapBytes: SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_STORED_BYTES,
    compressedBytes,
    compressedCapBytes: SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_COMPRESSED_BYTES,
    uncompressedBytes,
    uncompressedCapBytes: SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES,
  };
}

describe("Safety Score publication size headroom", () => {
  afterEach(() => fixtures.closeAll());

  it("reads stored bytes and the admitted compressed size without decoding the payload", async () => {
    const { sqlite, db } = fixtures.open();
    expect(await loadSafetyPublicationSize(db)).toEqual({ kind: "absent" });
    const value = JSON.stringify({ compressedBytes: 1_340_000, uncompressedBytes: 8_000_000, payload: "é".repeat(10) });
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("report-cards:v9", value, 1);
    expect(await loadSafetyPublicationSize(db)).toEqual(observed(new TextEncoder().encode(value).byteLength, 1_340_000));
  });

  it("reads sharded stored size and raw size from the same envelope", async () => {
    const { sqlite, db } = fixtures.open();
    const value = JSON.stringify({ compressedBytes: 1_250_000, uncompressedBytes: 9_100_000, payloadChunks: { storedBytes: 1_670_000 } });
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("report-cards:v9", value, 1);
    expect(await loadSafetyPublicationSize(db)).toEqual(observed(1_670_000, 1_250_000, 9_100_000));
  });

  it("observes reader-sized publications while warning against writer admission", async () => {
    const { sqlite, db } = fixtures.open();
    const value = JSON.stringify({ compressedBytes: SAFETY_SCORE_V9_PUBLICATION_MAX_READ_COMPRESSED_BYTES,
      uncompressedBytes: SAFETY_SCORE_V9_PUBLICATION_MAX_READ_UNCOMPRESSED_BYTES,
      payloadChunks: { storedBytes: SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES } });
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("report-cards:v9", value, 1);
    const size = await loadSafetyPublicationSize(db);
    expect(size).toEqual(observed(SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES,
      SAFETY_SCORE_V9_PUBLICATION_MAX_READ_COMPRESSED_BYTES, SAFETY_SCORE_V9_PUBLICATION_MAX_READ_UNCOMPRESSED_BYTES));
    expect(evaluateSafetyPublicationSizeCauses(size)).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "safetyScorePublicationUncompressedBytes",
        threshold: SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES - SAFETY_PUBLICATION_SIZE_RAW_HEADROOM_WARN_BYTES }),
    ]));
  });

  it.each([undefined, null, 0, -1, 1.5, "9100000", 1e30, true, false, [], {}])("rejects missing or malformed raw size %s", async (uncompressedBytes) => {
    const { sqlite, db } = fixtures.open();
    const value = JSON.stringify({ compressedBytes: 1_250_000, uncompressedBytes });
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("report-cards:v9", value, 1);
    expect(await loadSafetyPublicationSize(db)).toEqual({ kind: "unavailable", reason: "safety-publication-size-malformed" });
  });

  it("retains the read-failed reason on a failed SELECT", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec("DROP TABLE cache");
    expect(await loadSafetyPublicationSize(db)).toEqual({ kind: "unavailable", reason: "safety-publication-size-read-failed" });
  });

  it("names a machine-readable reason when the envelope lacks a compressed size", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("report-cards:v9", "{}", 1);
    expect(await loadSafetyPublicationSize(db)).toEqual({ kind: "unavailable", reason: "safety-publication-size-malformed" });
    expect(evaluateSafetyPublicationSizeCauses({ kind: "unavailable", reason: "safety-publication-size-malformed" }))
      .toEqual([expect.objectContaining({ code: "safety_score_publication_size_unavailable", severity: "info" })]);
  });

  it("warns strictly above 85% of the tighter cap and stays admin-only", () => {
    const storedAt85 = SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_STORED_BYTES * 0.85;
    const compressedAt85 = SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_COMPRESSED_BYTES * 0.85;
    expect(evaluateSafetyPublicationSizeCauses(observed(storedAt85, compressedAt85))).toEqual([]);
    expect(evaluateSafetyPublicationSizeCauses({ kind: "absent" })).toEqual([]);

    // The previous production row has room under the lifted writer ceilings.
    expect(evaluateSafetyPublicationSizeCauses(observed(1_786_463, 1_340_000))).toEqual([]);
    const nearStoredCap = Math.floor(SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_STORED_BYTES * 0.94);
    const nearCompressedCap = Math.floor(SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_COMPRESSED_BYTES * 0.96);
    const [cause] = evaluateSafetyPublicationSizeCauses(observed(nearStoredCap, nearCompressedCap));
    expect(cause).toMatchObject({
      code: "safety_score_publication_size_headroom_low",
      severity: "warning",
      metric: "safetyScorePublicationCompressedBytes",
      value: nearCompressedCap,
      threshold: Math.floor(compressedAt85),
    });
    expect(cause!.message).toContain(`94.0% of the ${SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_STORED_BYTES}-byte stored cap`);
    expect(transitionHasPublicImpact([cause!])).toBe(false);

    expect(evaluateSafetyPublicationSizeCauses(observed(storedAt85 + 1, 100))[0])
      .toMatchObject({ metric: "safetyScorePublicationStoredBytes", value: storedAt85 + 1 });
  });

  it("warns strictly below 150,000 raw bytes remaining, independently of transport ratios", () => {
    const threshold = SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES - 150_000;
    expect(evaluateSafetyPublicationSizeCauses(observed(100, 100, threshold))).toEqual([]);
    for (const uncompressedBytes of [threshold + 1, SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES, SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES + 1]) {
      const [cause] = evaluateSafetyPublicationSizeCauses(observed(100, 100, uncompressedBytes));
      expect(cause).toMatchObject({
        code: "safety_score_publication_size_headroom_low", severity: "warning",
        metric: "safetyScorePublicationUncompressedBytes", value: uncompressedBytes, threshold,
      });
      expect(cause!.message).toContain(`${SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES - uncompressedBytes} bytes remaining`);
      expect(transitionHasPublicImpact([cause!])).toBe(false);
    }
    expect(evaluateSafetyPublicationSizeCauses(observed(
      Math.floor(SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_STORED_BYTES * 0.94),
      Math.floor(SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_COMPRESSED_BYTES * 0.96), threshold + 1)))
      .toEqual([expect.objectContaining({ metric: "safetyScorePublicationCompressedBytes" }),
        expect.objectContaining({ metric: "safetyScorePublicationUncompressedBytes" })]);
  });
});

const NOW = 1_775_890_000;

const emptyBlacklistMetrics: BlacklistGapMetrics = {
  totalEvents: 0,
  missingAmounts: 0,
  recentMissingAmounts: 0,
  recentWindowSec: BLACKLIST_RECENT_WINDOW_SEC,
  missingRatio: 0,
  classificationMissingAmounts: 0,
  classificationWatchCount: 0,
  unrecoverableMissingAmounts: 0,
  oldestRecoverableAgeSec: null,
  neverAttemptedCount: 0,
  repeatedFailureCount: 0,
  statusDistribution: {},
  sourceDistribution: {},
};

function stablecoinsPayload(): string {
  return JSON.stringify({
    peggedAssets: [
      {
        id: "usdt-tether",
        symbol: "USDT",
        price: 1,
        circulating: { peggedUSD: 100_000_000, peggedEUR: 100_000_000 },
      },
      {
        id: "null-bucket",
        symbol: "NULL",
        price: 1,
        circulating: { peggedUSD: null },
      },
      {
        id: "zero-bucket",
        symbol: "ZERO",
        price: 1,
        circulating: { peggedUSD: 0 },
      },
      {
        id: "kau-kinesis",
        symbol: "KAU",
        price: 50,
        circulating: { peggedGOLD: 5_000 },
        circulatingNative: 100,
        supplySource: "coingecko-fallback",
      },
      {
        id: "kag-kinesis",
        symbol: "KAG",
        price: 50,
        circulating: { peggedSILVER: 500 },
        circulatingNative: 10,
        supplySource: "onchain-total-supply",
      },
    ],
  });
}

describe("getDataQuality repair debt", () => {
  it("derives DDR repair debt fields from canonical task rows", async () => {
    const db = mockD1([
      {
        match: "SELECT value, updated_at FROM cache WHERE key = ?",
        rows: [
          {
            key: "stablecoins",
            value: stablecoinsPayload(),
            updated_at: NOW - 60,
          },
        ],
      },
      {
        match: "FROM depeg_events WHERE ended_at IS NULL",
        rows: [],
        first: { cnt: 0 },
      },
      {
        match: "COUNT(*) OVER ()",
        rows: [
          {
            subject_id: "101",
            payload_json: JSON.stringify({ eventId: 101, reason: "incident-conflict" }),
            updated_at: NOW - 300,
            total_count: 3,
            latest_updated_at: NOW - 300,
          },
          {
            subject_id: "102",
            payload_json: JSON.stringify({ eventId: 102, reason: "incident-conflict" }),
            updated_at: NOW - 300,
            total_count: 3,
            latest_updated_at: NOW - 300,
          },
          {
            subject_id: "103",
            payload_json: JSON.stringify({ eventId: 103, reason: "incident-conflict" }),
            updated_at: NOW - 300,
            total_count: 3,
            latest_updated_at: NOW - 300,
          },
        ],
      },
      {
        match: "FROM worker_repair_tasks",
        rows: [
          {
            kind: "ddr-repair-required-event",
            open_count: 3,
            oldest_created_at: NOW - 300,
            next_attempt_at: null,
          },
        ],
      },
      {
        match: "MAX(updated_at) as latest",
        rows: [],
        first: { latest: NOW - 60, tracked: 5 },
      },
      {
        match: "HAVING latest_update < ?",
        rows: [],
        first: { cnt: 0 },
      },
      {
        match: "SELECT stablecoin_id, SUM(supply) as total_supply",
        rows: [
          { stablecoin_id: "usdt-tether", total_supply: 100_000_000 },
          { stablecoin_id: "null-bucket", total_supply: 100 },
          { stablecoin_id: "zero-bucket", total_supply: 100 },
          { stablecoin_id: "kau-kinesis", total_supply: 50 },
          { stablecoin_id: "kag-kinesis", total_supply: 1_000 },
        ],
      },
      {
        match: "blacklist-reconciliation-status-latest",
        rows: [makeBlacklistReconciliationStatusRow()],
      },
    ]);

    const quality = await getDataQuality(db, NOW, {
      blacklistMetrics: emptyBlacklistMetrics,
      activePriceCoverage: {
        ...unknownActivePriceCoverageHealth(NOW - 60),
        status: "incomplete",
        expectedActiveCount: 400,
        missingPriceCount: 7,
      },
    });

    expect(quality.ddrRepairDebtStatus).toBe("present");
    expect(quality.ddrRepairDebtCount).toBe(3);
    expect(quality.ddrRepairDebtCheckedAt).toBe(NOW - 300);
    expect(quality.ddrRepairDebtEvents).toEqual([
      { eventId: 101, reason: "incident-conflict" },
      { eventId: 102, reason: "incident-conflict" },
      { eventId: 103, reason: "incident-conflict" },
    ]);
    expect(quality.ddrRepairDebtEventsTruncated).toBe(false);
    expect(
      db.getHistory().some(
        (entry) => entry.sql.includes("FROM cache WHERE key = ?") && entry.binds[0] === "ddr:repair-debt:v1",
      ),
    ).toBe(false);
    expect(quality.repairDebt).toMatchObject({
      status: "present",
      openCount: 3,
      source: "worker-repair-tasks",
      byKind: {
        "ddr-repair-required-event": {
          openCount: 3,
          oldestAgeSec: 300,
        },
      },
    });
    expect(quality.blacklistReconciliation).toMatchObject({
      status: "verified",
      expectedEventCount: 86,
      presentEventCount: 86,
      unresolvedManifestGapCount: 0,
      tronAtSafeHead: true,
      arbitrumAtSafeHead: true,
    });
    expect(quality.onchainSupplyDivergences).toBe(2);
    expect(quality.onchainDivergenceRatio).toBe(2 / 5);
    expect(quality.totalStablecoins).toBe(400);
    expect(quality.missingPrices).toBe(7);
  });
});
