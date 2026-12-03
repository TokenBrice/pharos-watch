import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { mockD1, type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { READ_INPUT_STATES } from "@shared/test-utils/boundary-contract-vectors.test-support";
import { loadStablecoinsCache, validateStablecoinEntry } from "../stablecoins-cache";
import {
  makeWorkerReportCardsV9Response,
  makeWorkerV9Card,
} from "../../test-helpers/report-cards-v9";
import * as activeSafetyScoreSource from "../safety-score-active-source";
import { loadPublicationHealth } from "../publication-contract";
import { classifyPublicationDiagnostic } from "@shared/lib/status-thresholds";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { getFreshnessSentinelConfigs, validateFreshnessSentinelPayload } from "../freshness-sentinels";

function makePublishedAsset(overrides: Record<string, unknown> = {}) {
  return {
    id: "usdt-tether",
    name: "Tether",
    symbol: "USDT",
    geckoId: "tether",
    pegType: "peggedUSD",
    pegMechanism: "fiat-backed",
    price: 1,
    priceSource: "defillama",
    priceConfidence: "high",
    priceUpdatedAt: 1_700_000_000,
    priceObservedAt: 1_700_000_000,
    priceObservedAtMode: "upstream",
    priceSyncedAt: 1_700_000_000,
    consensusSources: [],
    agreeSources: [],
    supplySource: "defillama",
    circulating: { peggedUSD: 100_000_000 },
    circulatingPrevDay: { peggedUSD: 99_000_000 },
    circulatingPrevWeek: { peggedUSD: 98_000_000 },
    circulatingPrevMonth: { peggedUSD: 97_000_000 },
    chainCirculating: {
      Ethereum: {
        current: 100_000_000,
        circulatingPrevDay: 99_000_000,
        circulatingPrevWeek: 98_000_000,
        circulatingPrevMonth: 97_000_000,
      },
    },
    chains: ["Ethereum"],
    ...overrides,
  };
}

function makeDbWithStablecoinsValue(value: string | null): D1Database {
  if (value == null) {
    return mockD1([{ match: "cache", rows: [], first: null }]);
  }
  return mockD1([
    {
      match: "cache",
      rows: [],
      first: {
        value,
        updated_at: 1_700_000_000,
      },
    },
  ]);
}

describe("loadStablecoinsCache", () => {
  it.each(["published", "critical-fields"] as const)("isolates invalid evidence and preserves the cutover in the %s decoder", async (contract) => {
    const eur = { pegKey: "peggedEUR", source: "openExchangeRates", cadence: "intraday", usdPerUnit: 1.1, observedAtSec: 100 };
    const read = (extra: Record<string, unknown>) => loadStablecoinsCache(makeDbWithStablecoinsValue(JSON.stringify({
      peggedAssets: [makePublishedAsset()], ...extra,
    })), { contract });
    const result = await read({ fxReferenceObservations: {
      peggedEUR: eur, peggedGBP: eur, peggedCHF: { ...eur, pegKey: "peggedCHF", repricing: { source: "chainlink", sessionOpenedAtSec: 99 } },
    } });
    expect(result).toMatchObject({ kind: "ok", payload: { fxReferenceObservations: { peggedEUR: eur } } });
    if (result.kind === "ok") expect(Object.keys(result.payload.fxReferenceObservations!)).toEqual(["peggedEUR"]);
    const old = await read({});
    if (old.kind !== "ok") throw new Error(old.reason);
    expect(old.payload).not.toHaveProperty("fxReferenceObservations");
    expect(await read({ fxReferenceObservations: {} })).toMatchObject({ kind: "ok", payload: { fxReferenceObservations: {} } });
    expect(await read({ fxReferenceObservations: null })).toMatchObject({ kind: "error", reason: "published-contract-invalid" });
  });

  it.each(READ_INPUT_STATES.flatMap((state) => (["strict", "lenient"] as const).map((mode) => ({ state, mode }))))(
    "preserves $state evidence separately in $mode mode", async ({ state, mode }) => {
      const db = mockD1([{ match: "cache", rows: [], first: null,
        ...(state === "failed-read" ? { throwError: new Error("D1 read unavailable") } : {}),
      }]);
      await expect(loadStablecoinsCache(db, { mode })).resolves.toEqual({
        kind: "error", reason: state === "failed-read" ? "cache-read-failed" : "missing-cache", updatedAt: null,
      });
      expect(db.getHistory().every(({ sql }) => sql.trimStart().startsWith("SELECT"))).toBe(true);
    },
  );

  it("uses preloaded confirmed absence without issuing another read", async () => {
    const db = mockD1([]);
    await expect(loadStablecoinsCache(db, { preloadedCache: null })).resolves.toEqual({
      kind: "error", reason: "missing-cache", updatedAt: null,
    });
    expect(db.getHistory()).toEqual([]);
  });

  it("admits observed zero supply and preserves the original observation clock", async () => {
    const result = await loadStablecoinsCache(makeDbWithStablecoinsValue(JSON.stringify({
      peggedAssets: [makePublishedAsset({ circulating: { peggedUSD: 0 } })],
    })), { contract: "published" });
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.payload.peggedAssets[0]?.circulating).toEqual({ peggedUSD: 0 });
      expect(result.updatedAt).toBe(1_700_000_000);
    }
  });

  it("returns strict error on malformed JSON", async () => {
    const db = makeDbWithStablecoinsValue("{invalid-json");

    const result = await loadStablecoinsCache(db, { mode: "strict" });

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.reason).toBe("json-parse-failed");
      expect(result.updatedAt).toBe(1_700_000_000);
    }
  });

  it("returns strict error when peggedAssets key is missing", async () => {
    const db = makeDbWithStablecoinsValue(JSON.stringify({ fxFallbackRates: { EUR: 1.1 } }));

    const result = await loadStablecoinsCache(db, { mode: "strict" });

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.reason).toBe("missing-pegged-assets");
    }
  });

  it("returns invalid-payload-shape for scalar payloads", async () => {
    const db = makeDbWithStablecoinsValue("123");

    const strict = await loadStablecoinsCache(db, { mode: "strict" });
    expect(strict.kind).toBe("error");
    if (strict.kind === "error") {
      expect(strict.reason).toBe("invalid-payload-shape");
    }

    const lenient = await loadStablecoinsCache(db, { mode: "lenient" });
    expect(lenient.kind).toBe("error");
    if (lenient.kind === "error") {
      expect(lenient.reason).toBe("invalid-payload-shape");
    }
  });

  it("rejects bare array payloads in strict mode", async () => {
    const db = makeDbWithStablecoinsValue(JSON.stringify([{ id: "usdt-tether", symbol: "USDT" }]));

    const result = await loadStablecoinsCache(db, { mode: "strict" });

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.reason).toBe("invalid-payload-shape");
    }
  });

  it("rejects bare arrays even when their entries are malformed", async () => {
    const db = makeDbWithStablecoinsValue(JSON.stringify([{ id: "usdt-tether" }]));

    const result = await loadStablecoinsCache(db, {
      mode: "strict",
    });

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.reason).toBe("invalid-payload-shape");
    }
  });

  it("validates with the shared published response contract when requested", async () => {
    const db = makeDbWithStablecoinsValue(
      JSON.stringify({
        peggedAssets: [makePublishedAsset()],
        fxFallbackRates: { peggedEUR: 1.08 },
      }),
    );

    const result = await loadStablecoinsCache(db, {
      mode: "strict",
      contract: "published",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.filteredCount).toBe(0);
      expect(result.payload.peggedAssets).toHaveLength(1);
      expect(result.payload.peggedAssets[0]?.id).toBe("usdt-tether");
      expect(result.payload.fxFallbackRates).toEqual({ peggedEUR: 1.08 });
    }
  });

  it("rejects partially malformed payloads in published-contract mode", async () => {
    const db = makeDbWithStablecoinsValue(
      JSON.stringify({
        peggedAssets: [
          makePublishedAsset(),
          { id: "broken-coin", symbol: "BROKEN" },
        ],
      }),
    );

    const result = await loadStablecoinsCache(db, {
      mode: "strict",
      contract: "published",
    });

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.reason).toBe("published-contract-invalid");
    }
  });

  it("rejects malformed entries in strict critical-field mode", async () => {
    const db = makeDbWithStablecoinsValue(
      JSON.stringify({
        peggedAssets: [
          { id: "usdt-tether", symbol: "USDT" },
          { id: "broken-coin" },
        ],
      }),
    );

    const result = await loadStablecoinsCache(db, {
      mode: "strict",
      contract: "critical-fields",
    });

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.reason).toBe("filtered-malformed-entries");
    }
  });

  it("returns degraded filtered count in lenient critical-field compatibility mode", async () => {
    const db = makeDbWithStablecoinsValue(
      JSON.stringify({
        peggedAssets: [
          { id: "usdt-tether", symbol: "USDT" },
          { id: "broken-coin" },
        ],
      }),
    );

    const result = await loadStablecoinsCache(db, {
      mode: "lenient",
      contract: "critical-fields",
    });

    expect(result.kind).toBe("degraded");
    if (result.kind === "degraded") {
      expect(result.reason).toBe("filtered-malformed-entries");
      expect(result.filteredCount).toBe(1);
      expect(result.payload?.peggedAssets).toHaveLength(1);
      expect(result.payload?.peggedAssets[0]?.id).toBe("usdt-tether");
    }
  });

  it("filters FX fallback rates down to finite numeric values", async () => {
    const db = makeDbWithStablecoinsValue(
      JSON.stringify({
        peggedAssets: [{ id: "usdt-tether", symbol: "USDT" }],
        fxFallbackRates: { EUR: 1.09, JPY: "bad", CHF: Infinity, GBP: 1.27 },
      }),
    );

    const result = await loadStablecoinsCache(db, { mode: "strict" });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.payload.fxFallbackRates).toEqual({ EUR: 1.09, GBP: 1.27 });
    }
  });
});

describe("validateStablecoinEntry", () => {
  it("rejects entry missing id", () => {
    const entry = { symbol: "USDT", price: 1.0, pegType: "peggedUSD" };
    expect(validateStablecoinEntry(entry)).toBeNull();
  });

  it("rejects entry with non-string id", () => {
    const entry = { id: 123, symbol: "USDT", price: 1.0, pegType: "peggedUSD" };
    expect(validateStablecoinEntry(entry)).toBeNull();
  });

  it("allows null price (some coins lack price data)", () => {
    const entry = { id: "1", symbol: "USDT", name: "Tether", price: null, pegType: "peggedUSD", circulating: {} };
    const result = validateStablecoinEntry(entry);
    expect(result).not.toBeNull();
    expect(result?.price).toBeNull();
  });

  it("preserves all extra fields from upstream", () => {
    const entry = { id: "1", symbol: "USDT", name: "Tether", price: 1.0, pegType: "peggedUSD", circulating: {}, chains: ["Ethereum"], extraField: "kept" };
    const result = validateStablecoinEntry(entry);
    expect(result).toMatchObject({ extraField: "kept", chains: ["Ethereum"] });
  });
});

const fixtures = createLatestSchemaFixtureTracker();
const NOW = 1_775_890_000;

function makeV9Snapshot(overrides: Parameters<typeof makeWorkerReportCardsV9Response>[0] = {}) {
  return makeWorkerReportCardsV9Response({
    asOfSec: NOW - 240,
    updatedAt: NOW - 180,
    cards: [
      makeWorkerV9Card({ id: "usdc-circle", score: 92, grade: "A" }),
      makeWorkerV9Card({ id: "usdt-tether", score: 90, grade: "A" }),
    ],
    ...overrides,
  });
}

const EMPTY_PUBLICATION_TABLES: MockTableConfig[] = [
  { match: "FROM dex_liquidity_publication_generations", rows: [], first: null },
  { match: "FROM yield_publication_generations", rows: [], first: null },
  { match: "FROM surface_publication_generations", rows: [], first: null },
  { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null },
];

function mockPublicationD1(tables: MockTableConfig[] = []): MockD1Database {
  return mockD1([...tables, ...EMPTY_PUBLICATION_TABLES]);
}

describe("loadPublicationHealth", () => {
  // Publication health is one six-surface read: keep the unrelated V9 surface
  // healthy unless a test overrides it with mockResolvedValueOnce.
  beforeEach(() => {
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreCohort")
      .mockResolvedValue({ kind: "v9", snapshot: makeV9Snapshot() });
  });

  afterEach(() => {
    fixtures.closeAll();
    vi.restoreAllMocks();
  });

  it("maps existing DEX and yield publication ledgers into shared surface health", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, state, started_at, created_at, published_at, failed_at,
       written_row_count, current_row_count, expected_row_count, failure_reason, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("dex-candidate", "staged", NOW - 1_200, NOW - 1_200, null, null, 400, null, 407, null,
        JSON.stringify({ inputWatermarks: { dexDiscovery: NOW - 2_000 } }));
    sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, state, started_at, created_at, published_at, failed_at,
       written_row_count, current_row_count, expected_row_count, failure_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("dex-published", "published", NOW - 3_600, NOW - 3_600, NOW - 3_500, null, 407, 407, 407, null);
    sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, state, started_at, created_at, failed_at, expected_row_count, failure_reason)
      VALUES ('dex-failed', 'failed', ?, ?, ?, 407, 'candidate-row-count-mismatch')`)
      .run(NOW - 2_400, NOW - 2_400, NOW - 2_300);
    const yieldInsert = sqlite.prepare(`INSERT INTO yield_publication_generations
      (generation_id, state, started_at, created_at, published_at, failed_at,
       source_row_count, ranking_count, best_row_count, failure_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    yieldInsert.run("yield-failed", "failed", NOW - 900, NOW - 900, null, NOW - 880, 120, null, 118, "cache-newer-than-generation");
    yieldInsert.run("yield-published", "published", NOW - 7_200, NOW - 7_200, NOW - 7_100, null, 118, 118, 118, null);

    const health = await loadPublicationHealth(db, NOW);

    expect(health.checkedAt).toBe(NOW);
    expect(health.surfaces["dex-liquidity"]).toMatchObject({
      sourceOfTruth: "dex_liquidity_publication_generations",
      candidateAgeSec: 1_200,
      lastFailureReason: "candidate-row-count-mismatch",
      dependencyWatermarks: {
        dexDiscovery: NOW - 2_000,
      },
      lastAttemptedGeneration: {
        generationId: "dex-candidate",
        sourceState: "staged",
        state: "candidate",
        candidateRows: 400,
        expectedRows: 407,
      },
      lastPublishedGeneration: {
        generationId: "dex-published",
        state: "published",
        publishedRows: 407,
      },
    });
    expect(health.surfaces["yield-rankings"]).toMatchObject({
      sourceOfTruth: "yield_publication_generations",
      candidateAgeSec: null,
      lastFailureReason: "cache-newer-than-generation",
      lastAttemptedGeneration: {
        generationId: "yield-failed",
        state: "failed",
        failureReason: "cache-newer-than-generation",
      },
      lastPublishedGeneration: {
        generationId: "yield-published",
        state: "published",
      },
    });
  });

  it("selects publication time over start time and supersedes a different latest attempt", async () => {
    const { sqlite, db } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO surface_publication_generations
      (surface, generation_id, state, started_at, published_at, candidate_rows, published_rows, expected_rows, input_watermarks_json)
      VALUES ('stablecoins', ?, 'published', ?, ?, 407, 407, 407, ?)`);
    insert.run("older-start-later-publish", NOW - 1_200, NOW - 100,
      JSON.stringify({ stablecoinsCache: NOW - 900 }));
    insert.run("newer-start-earlier-publish", NOW - 600, NOW - 500, null);

    const health = await loadPublicationHealth(db, NOW);
    expect(health.surfaces.stablecoins).toMatchObject({
      lastPublishedGeneration: { generationId: "older-start-later-publish", state: "published", publishedRows: 407 },
      lastAttemptedGeneration: { generationId: "newer-start-earlier-publish", state: "superseded", candidateRows: 407 },
      dependencyWatermarks: { stablecoinsCache: NOW - 900 },
      candidateAgeSec: null,
    });
    sqlite.prepare(`INSERT INTO surface_publication_generations
      (surface, generation_id, state, started_at, candidate_rows, expected_rows)
      VALUES ('stablecoins', 'candidate', 'candidate', ?, 408, 407)`).run(NOW - 30);
    expect((await loadPublicationHealth(db, NOW)).surfaces.stablecoins).toMatchObject({
      lastAttemptedGeneration: { generationId: "candidate", state: "candidate", candidateRows: 408, expectedRows: 407 },
      candidateAgeSec: 30,
      dependencyWatermarks: { stablecoinsCache: NOW - 900 },
    });
  });

  it.each(["failed", "rejected"] as const)("uses the more recent %s generic failure", async (latestState) => {
    const { sqlite, db } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO surface_publication_generations
      (surface, generation_id, state, started_at, failure_reason)
      VALUES ('stablecoins', ?, ?, ?, ?)`);
    for (const state of ["failed", "rejected"]) {
      insert.run(state, state, NOW - (state === latestState ? 30 : 60), `${state}-reason`);
    }
    expect((await loadPublicationHealth(db, NOW)).surfaces.stablecoins).toMatchObject({
      lastAttemptedGeneration: { generationId: latestState, state: latestState },
      lastFailureReason: `${latestState}-reason`,
    });
  });

  it("keeps successful surfaces when one surface query throws", async () => {
    const db = mockPublicationD1([
      {
        match: "FROM yield_publication_generations",
        rows: [],
        throwError: new Error("D1_ERROR: query failed: yield publication ledger unavailable"),
      },
    ]);

    const health = await loadPublicationHealth(db, NOW);

    expect(health.surfaces["dex-liquidity"]).toBeDefined();
    expect(health.surfaces.stablecoins).toBeUndefined();
    expect(health.surfaces["yield-rankings"]).toBeUndefined();
    expect(health.failedSurfaces).toEqual([
      {
        surface: "yield-rankings",
        code: "publication_surface_query_failed",
        message: "Publication surface query failed.",
      },
    ]);
  });

  it("reports a missing mandatory generic publication table", async () => {
    const db = mockPublicationD1([
      {
        match: "FROM surface_publication_generations",
        rows: [],
        throwError: new Error("D1_ERROR: no such table: surface_publication_generations"),
      },
    ]);

    const health = await loadPublicationHealth(db, NOW);

    expect(health.surfaces.stablecoins).toBeUndefined();
    expect(health.failedSurfaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          surface: "stablecoins",
          code: "publication_surface_table_missing",
        }),
      ]),
    );
    expect(db.getHistory().some((entry) => entry.sql.includes("FROM surface_publication_generations"))).toBe(true);
  });

  it("derives canonical V9 publication health", async () => {
    const reportCardsAt = NOW - 180;
    const snapshot = makeWorkerReportCardsV9Response({
      asOfSec: reportCardsAt - 60,
      updatedAt: reportCardsAt,
      cards: [
        makeWorkerV9Card({ id: "usdc-circle", score: 92, grade: "A" }),
        makeWorkerV9Card({ id: "usdt-tether", score: 90, grade: "A" }),
      ],
    });
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreCohort")
      .mockResolvedValueOnce({
        kind: "v9",
        snapshot,
      });
    const db = mockPublicationD1();

    const health = await loadPublicationHealth(db, NOW);

    expect(health.surfaces["safety-score-v9"]).toMatchObject({
      sourceOfTruth: "cache[report-cards:v9]+cache[report-cards:v9:publication-health]",
      lastPublishedGeneration: {
        generationId: snapshot.safetyScoreIdentity.publicationGenerationId,
        state: "published",
        publishedRows: 2,
      },
      dependencyWatermarks: {
        reportCardCache: reportCardsAt,
      },
    });
  });

  it("names a failed Safety Score V9 cohort read instead of inventing a generation", async () => {
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce({
      kind: "error",
      reason: "safety-cohort-read-failed",
      detail: "Canonical Safety Score cohort unavailable: safety-cohort-read-failed",
      snapshot: null,
    });

    const health = await loadPublicationHealth(mockPublicationD1(), NOW);

    expect(health.surfaces["safety-score-v9"]).toBeUndefined();
    expect(health.failedSurfaces).toContainEqual({
      surface: "safety-score-v9",
      code: "safety-cohort-read-failed",
      message: "Publication surface source is unavailable.",
    });
  });

  it("publishes a held Safety Score V9 sidecar as a rejected attempt over the accepted generation", async () => {
    const snapshot = makeV9Snapshot({
      updatedAt: NOW - 86_400,
      publicationHealth: {
        schemaVersion: 2,
        status: "held",
        acceptedPublicationGenerationId: "report-cards:v9:1",
        acceptedAtSec: NOW - 86_400,
        attemptedAtSec: NOW - 60,
        heldSinceSec: NOW - 86_400,
        reasons: [{ code: "dex-stale" }],
      },
    });
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce({
      kind: "held",
      reason: "v9-publication-held",
      detail: "Canonical Safety Score V9 ratings are held at the last verified snapshot",
      snapshot,
    });

    const health = await loadPublicationHealth(mockPublicationD1(), NOW);
    const surface = health.surfaces["safety-score-v9"];

    expect(surface?.lastPublishedGeneration?.generationId).toBe(snapshot.safetyScoreIdentity.publicationGenerationId);
    expect(surface?.lastAttemptedGeneration).toMatchObject({
      state: "rejected",
      startedAt: NOW - 60,
      failureReason: "dex-stale",
    });
    expect(surface?.lastFailureReason).toBe("dex-stale");
    expect(classifyPublicationDiagnostic(surface).status).toBe("degraded");
  });

  it("rejects a future-dated pending candidate clock instead of clamping it to age zero", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, state, started_at, created_at, published_at, written_row_count, current_row_count, expected_row_count)
      VALUES ('dex-published', 'published', ?, ?, ?, 407, 407, 407)`)
      .run(NOW - 3_600, NOW - 3_600, NOW - 3_500);
    sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, state, started_at, created_at, written_row_count, expected_row_count)
      VALUES ('dex-future-candidate', 'staged', ?, ?, 408, 407)`)
      .run(NOW + 600, NOW + 600);

    const surface = (await loadPublicationHealth(db, NOW)).surfaces["dex-liquidity"];

    expect(surface).toMatchObject({
      candidateAgeSec: null,
      lastFailureReason: "candidate-clock-future-timestamp",
      lastAttemptedGeneration: { generationId: "dex-future-candidate", state: "candidate" },
    });
    expect(classifyPublicationDiagnostic(surface)).toMatchObject({
      status: "degraded",
      reason: "candidate-clock-future-timestamp",
      updatedAt: null,
    });
  });

  it("does not synthesize stablecoins, DEWS, or PSI surfaces when the generic ledger is empty", async () => {
    const health = await loadPublicationHealth(mockPublicationD1(), NOW);

    expect(health.surfaces["dex-liquidity"]).toMatchObject({
      lastAttemptedGeneration: null,
      lastPublishedGeneration: null,
      lastFailureReason: null,
      candidateAgeSec: null,
    });
    expect(health.surfaces["yield-rankings"]).toMatchObject({
      lastAttemptedGeneration: null,
      lastPublishedGeneration: null,
      lastFailureReason: null,
      candidateAgeSec: null,
    });
    expect(health.surfaces.stablecoins).toBeUndefined();
    expect(health.surfaces.dews).toBeUndefined();
    expect(health.surfaces.psi).toBeUndefined();
    expect(health.failedSurfaces).toBeUndefined();
  });
});

describe("freshness sentinel configuration", () => {
  it("validates the complete configuration when first accessed and memoizes it", () => {
    const configs = getFreshnessSentinelConfigs();

    expect(Object.keys(configs).sort()).toEqual(["dews", "dex-liquidity", "yield-data"]);
    expect(getFreshnessSentinelConfigs()).toBe(configs);
  });

  it.each([undefined, "", "   "])("rejects a missing or blank generation identity (%s)", (generationId) => {
    expect(validateFreshnessSentinelPayload({
      value: JSON.stringify({ updatedAt: 100, source: "compute-dews", publishStatus: "ok", generationId }),
      rowUpdatedAt: 100, expectedSource: "compute-dews", expectedGenerationId: "dews:100", now: 100,
    })).toMatchObject({ ok: false, reason: "invalid-payload" });
  });

  it("requires the sentinel to describe the served generation", () => {
    const input = {
      value: JSON.stringify({ updatedAt: 100, source: "compute-dews", publishStatus: "ok", generationId: "dews:100" }),
      rowUpdatedAt: 100, expectedSource: "compute-dews", now: 100,
    };
    expect(validateFreshnessSentinelPayload({ ...input, expectedGenerationId: null })).toMatchObject({ ok: false, reason: "missing-served-generation" });
    expect(validateFreshnessSentinelPayload({ ...input, expectedGenerationId: "dews:99" })).toMatchObject({ ok: false, reason: "generation-mismatch" });
    expect(validateFreshnessSentinelPayload({ ...input, expectedGenerationId: "dews:100" })).toMatchObject({ ok: true });
  });
});
