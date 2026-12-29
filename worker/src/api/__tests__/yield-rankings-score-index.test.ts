import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { makeAltYieldSource, makeYieldRanking, makeYieldProvenance } from "@shared/test-utils/yield-ranking-fixtures";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { YieldRankingsResponseSchema, YieldRankingsCoinResponseSchema, YieldCoinCohortSchema, type YieldRankingsResponse as Rankings } from "@shared/types/yield";
import type { YieldRankingsSummaryResponse as Summary } from "@shared/types/yield-summary";
import { makeWorkerSafetyScoreV9Publication, makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import { currentInput } from "../../lib/__tests__/safety-score-v9-publication-store.test-support";
import { persistSafetyScoreV9Publication } from "../../lib/safety-score-v9/publication-store";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "../../lib/safety-score-v9/publication-health";
import { loadActiveSafetyScoreSource } from "../../lib/safety-score-active-source";
import * as scoreIndex from "../../lib/safety-score-index";
import { handleYieldRankings as requestRankings, handleYieldRankingsCoin as requestCoin } from "../yield-rankings-cache";
import * as structuredLog from "../../lib/structured-log";
import { handleSafetyGrades } from "../safety-grades";
import { getListingClass } from "@shared/lib/stablecoins/listing-governance";
import { projectV9CompactPartialEvidence } from "@shared/types/safety-score-v9-causes";
import { primaryV9NotRatedReason } from "@shared/types/safety-score-v9-public-attribution";
import * as opportunitySafety from "@shared/lib/yield-opportunity-risk";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";
import * as abort from "../../lib/abort";
import * as dbCache from "../../lib/db-cache";
import * as cohortCache from "../../lib/yield-rankings-coin-cache";
import {
  YIELD_METHODOLOGY_VERSION,
  YIELD_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/yield.generated";
import { OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { buildYieldMethodology } from "../../cron/yield-sync/publication-generation";

const NOW = Date.parse("2026-04-23T12:00:00Z") / 1000;
const COHORT_KEY = "yield-rankings:coin-cohort:v3";
const databases: DatabaseSync[] = [];
const coinUrl = (id = "usdc-circle") => new URL(`https://site-api.pharos.watch/api/yield-rankings-coin?stablecoin=${id}`);
const setTime = (seconds: number) => vi.setSystemTime(seconds * 1000);
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); for (const db of databases.splice(0)) db.close(); });

/** Advance fake timers until a pending handler settles; the handler only waits
 * in bounded 250/500 ms steps, so this never runs without progress. */
async function settle<T>(pending: Promise<T>, stepMs = 250, limitMs = 2_000): Promise<T> {
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; !settled && elapsed < limitMs; elapsed += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  return pending;
}

function readCohort(sqlite: DatabaseSync) {
  const row = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(COHORT_KEY) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as { signature: string; validUntil: number; rankings: unknown[] } : null;
}

function insertCache(sqlite: DatabaseSync, key: string, value: unknown, at = NOW) {
  sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(key, JSON.stringify(value), at);
}

const writeRankings = (sqlite: DatabaseSync, payload: unknown) =>
  sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'yield-rankings'").run(JSON.stringify(payload));
const dropIndex = (sqlite: DatabaseSync) =>
  sqlite.prepare("DELETE FROM cache WHERE key = ?").run(SAFETY_SCORE_V9_CACHE_KEYS.scoreIndex);
const removeFirst = (sqlite: DatabaseSync) =>
  sqlite.prepare("UPDATE cache SET value = json_remove(value, '$.rankings[0]') WHERE key = 'yield-rankings'").run();
const holdSafety = (db: D1Database, input: ReturnType<typeof currentInput>, heldAt: number) =>
  persistSafetyScoreV9Publication(db, {
    publicationClockSec: heldAt,
    publicationHealth: { ...input.publicationHealth, status: "held", attemptedAtSec: heldAt,
      heldSinceSec: heldAt, reasons: [{ code: "dex-stale" }] },
    publicationAttempt: { ...input.publicationAttempt, outcome: "held", publicationGenerationId: null, attemptedAtSec: heldAt },
  });

const captureLog = () => vi.spyOn(structuredLog, "logWorkerEvent").mockImplementation(() => {});
const signatureRead = "json_extract(value, '$.signature') = ?";

function trackReads(db: D1Database) {
  const prepare = vi.spyOn(db, "prepare");
  return {
    full: () => prepare.mock.calls.filter(([sql]) => sql.startsWith("SELECT value, updated_at FROM cache WHERE key = (")),
    scoped: () => prepare.mock.calls.filter(([sql]) => sql.includes(signatureRead)),
  };
}

function failRead(db: D1Database, matches: (sql: string) => boolean, message: string) {
  return {
    prepare(sql: string) {
      if (matches(sql)) throw new Error(message);
      return db.prepare(sql);
    },
    batch: db.batch.bind(db), exec: db.exec.bind(db), dump: db.dump.bind(db),
  } as unknown as D1Database;
}

async function fixture(held = false, pipelineGap = false, safetyPublishedAt = NOW) {
  vi.useFakeTimers(); setTime(NOW);
  const sqlite = createLatestSchemaSqlite().sqlite;
  databases.push(sqlite);
  const db = createSqliteD1(sqlite);
  const publication = makeWorkerSafetyScoreV9Publication({ asOfSec: safetyPublishedAt - 30, publishedAtSec: safetyPublishedAt,
    cards: [pipelineGap
      ? makeReportCardsV9PipelineGapCard("control", "A", { id: "usdc-circle" })
      : makeWorkerV9Card({ id: "usdc-circle", score: 80, grade: "A-" }),
      makeWorkerV9Card({ id: "usdt-tether", score: null, grade: "NR", qualityScore: null, pegMultiplier: null,
        nrReasons: [{ code: "missing-reserve-composition", field: "pillars.backing", origin: "asset", message: "Reserve composition is unavailable." }] })],
  });
  const input = currentInput(publication);
  await persistSafetyScoreV9Publication(db, input);
  const active = await loadActiveSafetyScoreSource(db);
  if (active.kind === "error") throw new Error(active.detail);
  const benchmark = { key: "USD" as const, label: "USD 3M T-Bill", currency: "USD", rate: 4.25,
    recordDate: "2026-04-23", fetchedAt: NOW, ageSeconds: 0, source: "fred-dgs3mo",
    isFallback: false, fallbackMode: null, isProxy: false };
  const payload: Rankings = {
    rankings: [makeYieldRanking({ safetyScore: 80, safetyGrade: "A-", provenance: makeYieldProvenance({ sourceObservedAt: NOW }) }),
      makeYieldRanking({ id: "usdt-tether", symbol: "USDT", safetyScore: null, safetyGrade: "NR",
        provenance: makeYieldProvenance({ sourceObservedAt: NOW }) })],
    riskFreeRate: 4.25, scalingFactor: 8, medianApy: 5, updatedAt: NOW, benchmarks: { USD: benchmark },
    publication: { generationId: `yield-${NOW}`, updatedAt: NOW, cutoffAt: NOW, schemaVersion: 1, status: "published" },
    provenance: { selectionMethod: "confidence-weighted", benchmark, benchmarks: { USD: benchmark },
      safetySnapshot: { kind: "ok", coverageRatio: 0.5, coveredCount: 1, trackedCount: 2, reason: null,
        publishedAt: safetyPublishedAt, safetyScoreIdentity: active.snapshot.safetyScoreIdentity } },
  };
  insertCache(sqlite, "yield-rankings", payload);
  if (held) {
    // A hold is a later attempt even when the accepted safety clock is in the future.
    await holdSafety(db, input, Math.max(NOW, safetyPublishedAt) + 1);
  }
  return { sqlite, db, input, payload };
}

const expectCoinOk = async (db: D1Database, url: URL) => expect((await requestCoin(db, url)).status).toBe(200);
const parseCoin = async (response: Response) => YieldRankingsCoinResponseSchema.parse(await response.json());
const readCoin = async (db: D1Database, url: URL) => parseCoin(await requestCoin(db, url));
const readFull = async (db: D1Database) => YieldRankingsResponseSchema.parse(await (await requestRankings(db)).json());
const summaryResponse = (db: D1Database) =>
  requestRankings(db, new URL("https://api.pharos.watch/api/yield-rankings?projection=summary&sourceClock=1"));
const projections = async (db: D1Database, url: URL) =>
  [await requestRankings(db), await summaryResponse(db), await requestCoin(db, url)];
const projectionUrl = (mode: string) => new URL(`https://x/api/yield-rankings${mode === "summary" ? "?projection=summary" : ""}`);

function expectUsdc(coin: Awaited<ReturnType<typeof readCoin>>, full: Awaited<ReturnType<typeof readFull>>) {
  expect(coin.rankings).toEqual(full.rankings.filter((row) => row.id === "usdc-circle"));
  expect(coin.provenance).toEqual(full.provenance);
}

async function warmFixture() {
  const { db, sqlite } = await fixture();
  const url = coinUrl();
  await expectCoinOk(db, url);
  return { db, sqlite, url };
}

async function stalledFixture() {
  const warm = await warmFixture();
  const { sqlite } = warm;
  const published = readCohort(sqlite)!;
  const { signature } = published;
  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare("DELETE FROM cache WHERE key = ?").run(COHORT_KEY);
  insertCache(sqlite, `${COHORT_KEY}:lease`, { signature, owner: "other-owner", leaseUntil: now + 30 }, now);
  return { ...warm, published, signature };
}

async function expectPreparing(response: Response) {
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ reason: "yield-cohort-preparing" });
}

async function expectRetry(response: Response, reason = "yield-cohort-preparing") {
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Retry-After")).toBe("1");
  expect(await response.json()).toMatchObject({ reason });
}

describe("rankings score-index hydration", () => {
  const sourceKey = "protocol-api:k3:ethereum:0x23346b04a7f55b8760e5860aa5a77383d63491cd";
  const linkedKey = `linked-variant:sbold-k3-capital:${sourceKey}`;

  it.each(["detailed", "summary", "coin", "label", "previous", "previous-hold-changed", "previous-hold-missing"] as const)("applies the sBOLD hold to %s cached rankings", async (mode) => {
    const { db, sqlite, payload } = await fixture();
    const heldAlt = { ...makeAltYieldSource({ sourceKey: linkedKey, currentApy: 8.3 }), apy30dDelta: 3.3 };
    const { stablecoinId, yieldSource, yieldType, sourceKey: nativeKey } = OPTIONAL_YIELD_SOURCES.bold;
    const bold = makeYieldRanking({ id: stablecoinId, yieldSource, yieldType, dataSource: "onchain",
      altSources: [makeAltYieldSource()], provenance: mode === "label" ? null : makeYieldProvenance({ sourceKey: nativeKey }) });
    const sbold = makeYieldRanking({ id: "sbold-k3-capital", yieldSource: "K3: sBOLD", currentApy: 8.3, apy30d: 8.3,
      provenance: mode === "label" ? null : makeYieldProvenance({ sourceKey }) });
    const cachedBold = {
      ...bold, altSources: [heldAlt, ...bold.altSources],
      publishedRank: 2,
      rankChangeAttribution: { previousRank: 3, rankDelta: 1, primaryDriver: "apy" as const },
      alternateSummary: { count: 2, bestAlternateByApy: heldAlt, bestRiskAdjustedAlternate: heldAlt, alternateApySpread: 3.3 },
      decisionLedger: { selectedReasonCode: "curated-over-discovered" as const, sourceSwitch: false, rejectedCount: 1,
        alternatives: [{ ...heldAlt, rejectionReasonCode: "lower-confidence" as const }] },
    };
    const writeCache = (rankings: Rankings["rankings"], medianApy = 8.3) =>
      writeRankings(sqlite, { ...payload, rankings, medianApy });

    writeCache([cachedBold, sbold]);
    const request = (id = bold.id) => requestCoin(db, coinUrl(id));
    if (mode.startsWith("previous")) {
      const active = await scoreIndex.loadActiveSafetyScoreIndex(db);
      if (active.kind !== "v9") throw new Error("Expected active safety index");
      vi.spyOn(scoreIndex, "loadActiveSafetyScoreIndex").mockResolvedValue({
        ...active, snapshot: { ...active.snapshot, cards: [...active.snapshot.cards, { ...active.snapshot.cards[0], id: bold.id }] },
      });
      writeCache([bold], 5);
      expect((await request()).status).toBe(200);
      sqlite.prepare(`UPDATE cache SET value = json_set(value, '$.signature', 'previous-signature',
        '$.rankings[0].altSources', json(?), '$.rankings[0].alternateSummary', json(?),
        '$.rankings[0].decisionLedger', json(?)) WHERE key = ?`).run(
        JSON.stringify(cachedBold.altSources), JSON.stringify(cachedBold.alternateSummary),
        JSON.stringify(cachedBold.decisionLedger), COHORT_KEY);
      if (mode !== "previous") {
        sqlite.prepare(`UPDATE cache SET value = json_patch(json_set(value, '$.totalCount', 2, '$.rankings[0].liveRank', 2), ?)
          WHERE key = ?`).run(JSON.stringify({ yieldHoldSignature: mode === "previous-hold-missing" ? null : "old-hold" }), COHORT_KEY);
      }
      writeCache([cachedBold, sbold]);
      vi.spyOn(cohortCache, "claimYieldCoinCohort").mockResolvedValue(null);
    }
    const response = mode === "coin" || mode.startsWith("previous")
      ? await settle(request()) : await requestRankings(db, projectionUrl(mode));
    if (mode === "previous-hold-changed" || mode === "previous-hold-missing") {
      await expectPreparing(response);
      return;
    }
    expect(response.status).toBe(200);
    if (mode === "previous") expect(response.headers.get("Warning")).toContain("signature=previous-signature");
    const body = await response.json() as Rankings;
    expect(body.rankings.map(({ id }) => id)).toEqual([bold.id]);
    expect(body.medianApy).toBe(mode === "previous" ? 5 : null);
    expect(body.rankings[0].altSources.map(({ sourceKey: key }) => key)).toEqual(["alt-source"]);
    expect(JSON.stringify(body.rankings)).not.toContain(linkedKey);
    if (mode === "summary") expect(body.rankings[0]).not.toHaveProperty("rankDelta");
    else {
      expect(body.rankings[0].liveRank).toBe(1);
      expect(body.rankings[0].rankChangeAttribution).toBeUndefined();
    }
    if (mode === "coin") {
      const held = await parseCoin(await request(sbold.id));
      expect(held.rankings).toEqual([]);
      expect(held.medianApy).toBeNull();
      expect(held.projection).toMatchObject({ totalCount: 1, unavailableReason: "row-not-published" });
    }
  });

  it.each([
    ["bold-liquity", "K3: sBOLD"],
    ["bold-liquity", "Liquity Stability Pool (via K3 sBOLD)"],
    ["bold-liquity", "K3 sBOLD Stability Pool vault"],
    ["sbold-k3-capital", "K3 sBOLD Stability Pool vault"],
  ])("holds cached %s labeled %s without provenance", async (id, yieldSource) => {
    const { db, sqlite, payload } = await fixture();
    const row = makeYieldRanking({ id, yieldSource, dataSource: "price-derived", provenance: null, currentApy: 8.3, apy30d: 8.3 });
    writeRankings(sqlite, { ...payload, rankings: [row], medianApy: 8.3 });
    const response = await requestRankings(db);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ rankings: [], medianApy: null });
  });

  it.each(["detailed", "summary", "coin"])("reports the live methodology over the previous producer version in %s rankings", async (mode) => {
    const { db, sqlite, payload } = await fixture();
    const methodology = {
      version: "8.57", versionLabel: "v8.57", currentVersion: "8.57", currentVersionLabel: "v8.57",
      isCurrent: true, asOf: NOW, changelogPath: "/methodology/yield-changelog/",
    };
    writeRankings(sqlite, { ...payload, methodology });
    const response = mode === "coin" ? await requestCoin(db, coinUrl()) : await requestRankings(db, projectionUrl(mode));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ updatedAt: NOW, methodology: {
      ...methodology, currentVersion: YIELD_METHODOLOGY_VERSION, currentVersionLabel: YIELD_METHODOLOGY_VERSION_LABEL,
      isCurrent: false,
    } });
  });

  it.each(["USYC", "USYC-age-only", "product-fetch", "product-fixing"] as const)("expires a cohort on the %s deadline", async (source) => {
    const { db, sqlite, payload } = await fixture();
    const isUsyc = source === "USYC" || source === "USYC-age-only";
    const usycObservedAt = Date.parse("2026-04-22T10:45:00Z") / 1000;
    const id = isUsyc ? "usyc-hashnote" : "ustbl-spiko";
    const recordAt = Date.parse("2026-04-21T00:00:00Z") / 1000;
    const deadline = isUsyc ? Date.parse("2026-04-23T12:45:00Z") / 1000 : NOW + 15 * 60;
    const benchmark = {
      ...payload.benchmarks!.USD!,
      recordDate: "2026-04-21",
      fetchedAt: source === "product-fetch" ? deadline - 48 * 3600 : NOW,
      maxRecordAgeSec: source === "product-fixing" ? deadline - recordAt : 5 * 86400,
    };
    payload.benchmarks = isUsyc
      ? { USD: benchmark }
      : { USD: { ...payload.benchmarks!.USD!, recordDate: "2026-04-21", fetchedAt: NOW, maxRecordAgeSec: 5 * 86400 }, USD_EFFR: { ...benchmark, key: "USD_EFFR" } };
    payload.rankings = [makeYieldRanking({
      id, dataSource: isUsyc ? "protocol-api" : "rate-derived", benchmarkKey: isUsyc ? "USD" : "USD_EFFR",
      provenance: makeYieldProvenance({
        sourceKey: isUsyc ? "protocol-api:hashnote-usyc" : "rate-derived",
        sourceObservedAt: source === "USYC-age-only" ? undefined : isUsyc ? usycObservedAt : recordAt,
        sourceAgeSeconds: isUsyc ? NOW - usycObservedAt : NOW - recordAt,
      }),
    })];
    writeRankings(sqlite, payload);

    setTime(deadline);
    const response = await requestCoin(db, coinUrl(id));
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=1, max-age=1");
    const fresh = await parseCoin(response);
    expect(fresh.rankings[0].provenance?.sourceFreshness).toBe("fresh");
    expect(readCohort(sqlite)?.validUntil).toBe(deadline + 1);

    const log = captureLog();
    const read = cohortCache.readYieldCoinCohort;
    let expiredCohort: Awaited<ReturnType<typeof read>> = null;
    vi.spyOn(cohortCache, "readYieldCoinCohort").mockImplementationOnce(async (...args) => {
      expiredCohort = await read(...args);
      setTime(deadline + 1);
      return expiredCohort;
    });
    const expectedMeta = {
      stablecoinId: id, assessedAt: deadline, validUntil: deadline + 1, serveNow: deadline + 1,
      boundary: isUsyc ? "usyc-nav-stale" : source === "product-fetch" ? "benchmark-fetch-stale:USD_EFFR" : "benchmark-record-stale:USD_EFFR",
    };
    const expired = await requestCoin(db, coinUrl(id));
    const expectExpiry = async (response: Response, metadata: typeof expectedMeta) => {
      await expectRetry(response, "yield-cohort-assessment-expired");
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "yield-cohort-assessment-expired", metadata }));
    };
    await expectExpiry(expired, expectedMeta);
    const crumb = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get("yield-rankings:coin-cohort:last-expiry") as { value: string; updated_at: number } | undefined;
    expect(crumb?.updated_at).toBe(deadline + 1);
    expect(JSON.parse(crumb!.value)).toEqual({
      ...expectedMeta,
      selectedGenerationId: payload.publication!.generationId,
      servedGenerationId: payload.publication!.generationId,
    });

    const prepare = db.prepare.bind(db);
    let breadcrumbWriteAttempted = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("INSERT INTO cache")) {
        breadcrumbWriteAttempted = true;
        return { bind: () => ({ run: async () => { throw new Error("D1 write failed"); } }) } as never;
      }
      return prepare(sql);
    });
    // Same-second burst is memoized per isolate second so repeated 503s do not spam D1.
    vi.spyOn(cohortCache, "readYieldCoinCohort").mockResolvedValueOnce(expiredCohort);
    expect((await requestCoin(db, coinUrl(id))).status).toBe(503);
    expect(breadcrumbWriteAttempted).toBe(false);

    vi.advanceTimersByTime(1_000);
    vi.spyOn(cohortCache, "readYieldCoinCohort").mockResolvedValueOnce(expiredCohort);
    log.mockClear();
    const expiredOnWriteError = await requestCoin(db, coinUrl(id));
    expect(breadcrumbWriteAttempted).toBe(true);
    await expectExpiry(expiredOnWriteError, { ...expectedMeta, serveNow: deadline + 2 });
    vi.restoreAllMocks();

    const stale = await readCoin(db, coinUrl(id));
    expect(stale.rankings[0].pysNullReason).toBe("source-stale");
    expect(readCohort(sqlite)?.validUntil).toBeGreaterThan(deadline + 1);
  });

  it.each([
    ["protocol-api:beefy:ethereum:vault", 6],
    ["protocol-api:pendle:ethereum:0xpt", 48],
  ] as const)("caps another coin's cache and rebuilds its rank when %s delivery expires", async (sourceKey, hours) => {
    const { db, sqlite, payload } = await fixture();
    const deadline = NOW + 30;
    payload.methodology = buildYieldMethodology(NOW);
    payload.rankings[0] = { ...payload.rankings[0], dataSource: "protocol-api", yieldType: "lending-vault",
      provenance: makeYieldProvenance({ sourceObservedAt: null, sourceAgeSeconds: null, sourceFreshness: "unknown",
        sourceKey, sourceFetchedAt: deadline - hours * 3600 }) };
    payload.rankings[1].currentApy = 9;
    writeRankings(sqlite, payload);

    const deliveryCoin = await requestCoin(db, coinUrl());
    expect((await parseCoin(deliveryCoin)).rankings[0]).toMatchObject({
      pharosYieldScore: expect.any(Number), liveRank: 1,
    });
    const otherUrl = coinUrl("usdt-tether");
    const before = await requestCoin(db, otherUrl);
    expect(before.headers.get("Cache-Control")).toBe("public, s-maxage=31, max-age=31");
    expect((await parseCoin(before))).toMatchObject({
      cohortValidUntil: deadline + 1, rankings: [{ liveRank: 2 }],
    });
    expect(readCohort(sqlite)?.validUntil).toBe(deadline + 1);

    setTime(deadline + 1);
    const after = await requestCoin(db, otherUrl);
    expect((await parseCoin(after)).rankings[0].liveRank).toBe(1);
    expect(readCohort(sqlite)?.validUntil).toBeGreaterThan(deadline + 1);
  });

  it.each([false, true])("replays full/summary/coin qualification without changing published inputs (held=%s)", async held => {
    const { db, sqlite } = await fixture(held);
    const readPublished = () => sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = 'yield-rankings'").get();
    const published = readPublished();
    const full = await (await requestRankings(db)).json() as Rankings;
    const summary = await (await summaryResponse(db)).json() as Summary;
    expect(summary.rankings).toEqual(projectYieldRankingsSummary(full).rankings);
    for (const row of full.rankings) {
      const coin = await readCoin(db, coinUrl(row.id));
      expect(coin.rankings).toEqual([row]);
      expect(coin.provenance).toEqual(full.provenance);
    }
    expect(full.rankings.find(row => row.id === "usdt-tether")).toMatchObject({
      pharosYieldScore: null, pysNullReason: held ? "opportunity-evidence-missing" : "safety-unrated",
      warningSignals: held ? ["safety-unrated", "opportunity-evidence-missing"] : ["safety-unrated"],
      provenance: { scoreQualification: "NR", usedDefaultSafety: false },
    });
    expect(readPublished()).toEqual(published);
  });

  it.each([false, true])("expires original current/held safety at 86401 while retaining fresh APY (held=%s)", async (held) => {
    const { db } = await fixture(held, false, NOW - 86400);
    const selectedUrl = coinUrl();
    for (const elapsed of [0, 1]) {
      setTime(NOW + elapsed);
      for (const response of await projections(db, selectedUrl)) {
        expect(response.status).toBe(200);
        const body = await response.json() as Rankings | Summary;
        const row = body.rankings.find((entry) => entry.id === "usdc-circle")!;
        expect(row.currentApy).toBe(5);
        expect(row.provenance?.sourceFreshness).toBe("fresh");
        expect(row.safetyScore).toBe(elapsed === 0 ? 80 : null);
        expect(body.provenance?.liveSafetyHydration?.publishedAt).toBe(NOW - 86400);
        expect(body.provenance?.safetySnapshot.publishedAt).toBe(NOW - 86400);
        if (elapsed === 1) {
          expect(row.pharosYieldScore).toBeNull();
          expect(row.provenance?.safetyReason).toBe("safety-snapshot-unavailable");
          expect(row.pysNullReason).toBe("opportunity-evidence-missing");
          expect(response.headers.get("Warning")).toContain("199");
        }
      }
    }
    // Yield's budget is not a global compact-index freshness policy.
    expect((await handleSafetyGrades(db)).status).toBe(200);
  });

  it("expires a warm comparator on live safety time even when the cached safety deadline is already past", async () => {
    const { db, sqlite } = await fixture(false, false, NOW - 86400);
    sqlite.prepare("UPDATE cache SET value = json_set(value, '$.provenance.safetySnapshot.publishedAt', ?) WHERE key = 'yield-rankings'")
      .run(NOW - 100000);
    const url = coinUrl();
    const before = await readCoin(db, url);
    expect(before.rankings[0].safetyScore).toBe(80);
    expect(before.provenance?.liveSafetyHydration?.coveredCount).toBe(1);
    setTime(NOW + 1);
    const after = await readCoin(db, url);
    const full = await readFull(db);
    expectUsdc(after, full);
    expect(after.provenance?.liveSafetyHydration).toMatchObject({
      coveredCount: 0, publishedAt: NOW - 86400, reason: expect.stringContaining("safety-publication-clock-out-of-budget"),
    });
  });

  it.each([false, true])("rejects future current/held clocks until the original time arrives (held=%s)", async (held) => {
    const { db } = await fixture(held, false, NOW + 1);
    const before = await readFull(db);
    expect(before.rankings.find((row) => row.id === "usdc-circle")?.safetyScore).toBeNull();
    expect(before.provenance?.liveSafetyHydration?.publishedAt).toBe(NOW + 1);
    setTime(NOW + 1);
    const after = await readFull(db);
    expect(after.rankings.find((row) => row.id === "usdc-circle")?.safetyScore).toBe(80);
  });

  it.each([false, true])("reassesses independent deadlines before explicit NR and pipeline-gap returns (gap=%s)", async (gap) => {
    for (const evidence of ["aging", "source", "anchor", "benchmark"] as const) {
      const { db, sqlite } = await fixture(false, gap);
      const payload = JSON.parse(String(sqlite.prepare("SELECT value FROM cache WHERE key = 'yield-rankings'").get()!.value)) as Rankings;
      for (const row of payload.rankings) {
        row.provenance = makeYieldProvenance({
          sourceObservedAt: NOW - (evidence === "aging" ? 18000 : evidence === "source" ? 21600 : 0),
          comparisonAnchorObservedAt: evidence === "anchor" ? NOW - 14 * 86400 : null,
        });
      }
      if (evidence === "benchmark") {
        payload.benchmarks!.USD.fetchedAt = NOW - 48 * 3600;
        payload.provenance!.benchmark.fetchedAt = NOW - 48 * 3600;
      }
      writeRankings(sqlite, payload);
      for (const elapsed of [0, 1]) {
        setTime(NOW + elapsed);
        const body = await readFull(db);
        for (const row of body.rankings) {
          expect(row.provenance?.sourceFreshness).toBe(elapsed && (evidence === "source" || evidence === "anchor") ? "stale" : "fresh");
          expect(row.provenance?.benchmarkFreshness).toBe(elapsed && evidence === "benchmark" ? "stale" : "healthy");
          const warning = evidence === "aging" ? "aging" : evidence === "benchmark" ? "benchmark-stale" : "data-stale";
          expect(row.warningSignals.includes(warning)).toBe(elapsed === 1);
          if (elapsed && evidence !== "aging") {
            expect(row.pysNullReason).toBe(evidence === "benchmark" ? "benchmark-stale" : "source-stale");
          }
          if (gap || row.id === "usdt-tether") {
            expect(row.pharosYieldScore).toBeNull();
            expect(row.warningSignals).toContain("safety-unrated");
          }
        }
      }
    }
  });

  it("ignores legacy pool timestamps in full, summary and warm coin responses", async () => {
    const { db, sqlite, payload } = await fixture();
    payload.provenance!.dlPools = { mode: "dex-cache", updatedAt: NOW - 6 * 3600 + 30,
      ageSeconds: 0, poolCount: 1, fallbackMode: null };
    payload.provenance!.hasDlPoolRows = true;
    payload.rankings[0] = { ...payload.rankings[0], dataSource: "defillama", yieldType: "lending-vault",
      provenance: makeYieldProvenance({ sourceKey: "defillama:legacy", sourceObservedAt: null,
        sourceAgeSeconds: null, sourceFreshness: "unknown" }) };
    writeRankings(sqlite, payload);
    const selectedUrl = coinUrl();
    await expectCoinOk(db, selectedUrl);
    expect(readCohort(sqlite)?.validUntil).toBeGreaterThan(NOW + 31);
    setTime(NOW + 60);
    for (const response of await projections(db, selectedUrl)) {
      expect(response.status).toBe(200);
      const body = await response.json() as Rankings | Summary;
      expect(body.provenance).not.toHaveProperty("dlPools");
      expect(body.provenance).not.toHaveProperty("hasDlPoolRows");
      expect(body.rankings.find(row => row.id === "usdc-circle")).toMatchObject({
        dataSource: "defillama", pharosYieldScore: null, pysNullReason: "source-freshness-unknown",
      });
      expect(body.updatedAt).toBe(NOW);
      expect(body.publication?.updatedAt).toBe(NOW);
    }
  });

  it("keeps an asset pipeline gap null rather than substituting default safety or NR", async () => {
    const { db, sqlite } = await fixture(false, true);
    // The hot read cannot fall back to full cards even though the cached
    // yield publication still has a previously rated score.
    sqlite.prepare("UPDATE cache SET value = json_set(value, '$.payload', 'invalid-gzip-payload') WHERE key = ?")
      .run(SAFETY_SCORE_V9_CACHE_KEYS.publication);
    const response = await requestRankings(db);
    expect(response.status).toBe(200);
    const body = await response.json() as Rankings;
    expect(body.rankings.find((row) => row.id === "usdc-circle")).toMatchObject({
      safetyScore: null, safetyGrade: null, pharosYieldScore: null,
      safetyReason: "safety-snapshot-unavailable", yieldToRisk: null,
      provenance: { usedDefaultSafety: false, safetyProvenance: "safety-snapshot-unavailable" },
    });
    expect(body.provenance?.liveSafetyHydration?.coveredCount).toBe(0);
  });

  it.each(["detailed", "summary"])("preserves an explicit NR null score without default substitution in %s", async projection => {
    const { db } = await fixture();
    const url = new URL(`https://api.pharos.watch/api/yield-rankings${projection === "summary" ? "?projection=summary" : ""}`);
    const response = await requestRankings(db, url);
    expect(response.status).toBe(200);
    const body = await response.json() as Rankings | Summary;
    expect(body.rankings.find(row => row.id === "usdt-tether")).toMatchObject({
      safetyScore: null, safetyGrade: "NR", pharosYieldScore: null,
      provenance: {
        usedDefaultSafety: false, safetyProvenance: "live-report-card",
        safetyReason: "report-card-grade-not-rated", scoreQualification: "NR",
      },
    });
    expect(body.provenance?.liveSafetyHydration?.coveredCount).toBe(1);
  });
  it.each([false, true])("is byte-identical to full-publication hydration (held=%s)", async held => {
    const { db } = await fixture(held);
    const indexed = await requestRankings(db);
    const indexedBody = await indexed.text();
    expect(indexed.status).toBe(200);
    const parsed = JSON.parse(indexedBody) as Rankings;
    expect(parsed.rankings.find(row => row.id === "usdc-circle")?.safetyScore).toBe(80);
    const full = await loadActiveSafetyScoreSource(db);
    if (full.kind === "error") throw new Error(full.detail);
    const grades = await handleSafetyGrades(db);
    const snapshot = full.snapshot;
    const projected = {
      schemaVersion: 1,
      model: "v9",
      methodologyVersion: snapshot.methodology.version,
      asOfSec: snapshot.asOfSec,
      updatedAt: snapshot.updatedAt,
      publicationStatus: snapshot.publicationHealth.status,
      grades: snapshot.cards.map((card) => {
        const notRatedReason = card.ratingStatus === "not-rated" ? primaryV9NotRatedReason(card.nrReasons) : undefined;
        return {
          id: card.id, score: card.score, grade: card.grade, ratingStatus: card.ratingStatus,
          partialEvidence: projectV9CompactPartialEvidence(card.partialEvidence),
          ...(notRatedReason ? { notRatedReason } : {}),
          listingClass: getListingClass(card.id),
        };
      }),
    };
    expect(await grades.text()).toBe(JSON.stringify(projected));
    // Exercise the old full parse + public projection, not a copied fixture map.
    vi.spyOn(scoreIndex, "loadActiveSafetyScoreIndex").mockResolvedValue(full);
    const baseline = await requestRankings(db);
    expect(await baseline.text()).toBe(indexedBody);
    expect(baseline.headers.get("Warning")).toBe(indexed.headers.get("Warning"));
  });

  it.each(["missing", "mismatch"])("makes safety unavailable with an explicit %s-index reason, even inside the publish-time window", async failure => {
    const { db, sqlite } = await fixture();
    if (failure === "missing") dropIndex(sqlite);
    else sqlite.prepare("UPDATE cache SET value = json_set(value, '$.safetyScoreIdentity.publicationGenerationId', ?) WHERE key = ?")
      .run("report-cards:v9:other", SAFETY_SCORE_V9_CACHE_KEYS.scoreIndex);
    const response = await requestRankings(db);
    expect(response.status).toBe(200);
    const body = await response.json() as Rankings;
    const row = body.rankings.find(row => row.id === "usdc-circle")!;
    expect(row.safetyScore).toBeNull();
    expect(row.safetyGrade).toBeNull();
    expect(row.pharosYieldScore).toBeNull();
    const reason = failure === "missing" ? "safety-score-index-missing" : "safety-score-index-publication-mismatch";
    expect(body.provenance?.liveSafetyHydration?.reason).toContain(reason);
    expect(response.headers.get("Warning")).toContain("Yield safety hydration degraded");
    const grades = await handleSafetyGrades(db);
    expect(grades.status).toBe(503);
    expect(await grades.json()).toMatchObject({ reason });
  });

  it.each([false, true])("shares exact global ranks and safety coverage across coin URLs (held=%s)", async (held) => {
    const { db } = await fixture(held);
    const fullResponse = await requestRankings(db);
    const full = YieldRankingsResponseSchema.parse(await fullResponse.json());
    const first = await requestCoin(db, coinUrl("usdc-circle"));
    expect(first.status).toBe(200);
    const firstBody = await parseCoin(first);
    expectUsdc(firstBody, full);
    expect(firstBody.warnings).toEqual(full.warnings);
    const safety = vi.spyOn(opportunitySafety, "resolveYieldRowSafety");
    const reads = trackReads(db);
    const second = await requestCoin(db, coinUrl("usdt-tether"));
    expect(second.status).toBe(200);
    const secondBody = await parseCoin(second);
    expect(secondBody.rankings).toEqual(full.rankings.filter((row) => row.id === "usdt-tether"));
    expect(secondBody.projection.totalCount).toBe(2);
    expect(secondBody.provenance).toEqual(full.provenance);
    expect(second.headers.get("Warning")).toBe(fullResponse.headers.get("Warning"));
    // No full ranking read/admission and no unrelated selected/alternate safety
    // hydration on a different coin's cache miss.
    expect(reads.full()).toHaveLength(0);
    expect(safety.mock.calls.every(([input]) => input.yieldType === "lending-opportunity")).toBe(true);
    expect(safety.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("coalesces cold comparator construction and serves the waiter from the winning publication", async () => {
    const { db } = await fixture();
    const reads = trackReads(db);
    const request = (id: string) => requestCoin(db, coinUrl(id));
    const responses = await settle(Promise.all([request("usdc-circle"), request("usdt-tether")]));
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    for (const response of responses) {
      expect(response.headers.get("Retry-After")).toBeNull();
      expect((await parseCoin(response)).projection.totalCount).toBe(2);
    }
    // Exactly one full-population hydration, and the waiter did not start another.
    expect(reads.full()).toHaveLength(1);
    expect((await request("usdt-tether")).status).toBe(200);
    expect(reads.full()).toHaveLength(1);
  });

  it("logs the lease claim and measured build duration once, without logging warm reads", async () => {
    const { db, sqlite } = await fixture();
    const url = coinUrl();
    const log = captureLog();
    const getCache = dbCache.getCache;
    vi.spyOn(dbCache, "getCache").mockImplementationOnce(async (...args) => {
      vi.setSystemTime(NOW * 1000 + 1234);
      return getCache(...args);
    });
    await expectCoinOk(db, url);
    const signature = readCohort(sqlite)!.signature;
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith({
      scope: "api",
      level: "info",
      event: "yield-cohort-lease-claimed",
      route: "yield-rankings-coin",
      message: "Claimed yield coin cohort preparation lease",
      metadata: {
        stablecoinId: "usdc-circle", signaturePrefix: signature.slice(0, 12), leaseOwner: expect.any(String), leaseUntil: NOW + 30,
      },
    });
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({
      event: "yield-cohort-built",
      metadata: { stablecoinId: "usdc-circle", signaturePrefix: signature.slice(0, 12),
        leaseOwner: expect.any(String), durationMs: 1234 },
    }));
    // Warm reads never claim or re-log.
    await expectCoinOk(db, url);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it.each(["missing", "expired", "future"])("bounds waiter reads when the previous assessment is %s", async previous => {
    const { db, sqlite, url, published } = await stalledFixture();
    if (previous !== "missing") {
      insertCache(sqlite, COHORT_KEY, { ...published, signature: "previous-signature",
        ...(previous === "expired" ? { validUntil: NOW } : { assessedAt: NOW + 1 }) });
    }
    const sleep = vi.spyOn(abort, "sleep");
    const reads = trackReads(db);
    const response = await settle(requestCoin(db, url));
    await expectRetry(response);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500]);
    // Initial read, immediate re-read, then one scoped read per bounded wait.
    expect(reads.scoped()).toHaveLength(4);
  });

  it.each(["yield", "safety", "index-missing", "held", "scoring-contract", "expired-safety", "pipeline-gap", "unrated", "omitted", "methodology", "unversioned", "safety-build", "entering"])("admits previous assessments against current evidence while a new %s signature builds", async changed => {
    const { db, sqlite, input } = await fixture();
    sqlite.prepare(`UPDATE cache SET value = json_set(value, '$.rankings[0].provenance.sourceObservedAt', NULL,
      '$.rankings[0].provenance.sourceAgeSeconds', 120) WHERE key = 'yield-rankings'`).run();
    if (changed === "entering") removeFirst(sqlite);
    setTime(NOW + 5);
    const previous = await readCoin(db, coinUrl());
    const published = readCohort(sqlite)!;
    setTime(NOW + 20);
    if (["yield", "omitted", "methodology", "unversioned", "entering"].includes(changed)) {
      sqlite.prepare(`UPDATE cache SET value = json_set(value, '$.publication.generationId', 'next-yield',
        '$.updatedAt', ?, '$.publication.updatedAt', ?, '$.publication.cutoffAt', ?, '$.rankings[0].currentApy', 99),
        updated_at = ? WHERE key = 'yield-rankings'`).run(NOW + 20, NOW + 20, NOW + 20, NOW + 20);
      if (changed === "entering") sqlite.prepare("UPDATE cache SET value = json_insert(value, '$.rankings[#]', json(?)) WHERE key = 'yield-rankings'")
        .run(JSON.stringify(makeYieldRanking({ provenance: makeYieldProvenance({ sourceObservedAt: NOW }) })));
      if (changed === "omitted") removeFirst(sqlite);
      if (["methodology", "unversioned"].includes(changed)) sqlite.prepare(`UPDATE cache SET value =
        json_set(json_patch(value, ?), '$.rankings[0].rankChangeAttribution', json('{"previousRank":2}')) WHERE key = ?`)
        .run(JSON.stringify({ yieldMethodologyVersion: changed === "methodology" ? "8.53" : null }), COHORT_KEY);
    } else if (changed === "index-missing") {
      dropIndex(sqlite);
    } else if (changed === "held") {
      await holdSafety(db, input, NOW + 20);
    } else {
      const active = await scoreIndex.loadActiveSafetyScoreIndex(db);
      if (active.kind === "error") throw new Error(active.reason);
      vi.spyOn(scoreIndex, "loadActiveSafetyScoreIndex").mockResolvedValue({ ...active, snapshot: { ...active.snapshot,
        updatedAt: changed === "expired-safety" ? NOW - 86401 : NOW + 20,
        safetyScoreIdentity: { ...active.snapshot.safetyScoreIdentity, publicationGenerationId: "next-safety",
          ...(changed === "scoring-contract" ? { methodologyVersion: "999.0" } : {}),
          ...(changed === "safety-build" ? { evaluationBuildDigest: "f".repeat(64) } : {}) },
        cards: active.snapshot.cards.map(card => changed === "pipeline-gap"
          ? { ...card, score: null, grade: null, ratingStatus: "pipeline-gap" as const }
          : changed === "unrated" ? { ...card, score: null, grade: "NR" as const } : { ...card, score: 20, grade: "D" }),
      } });
    }
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const getCache = dbCache.getCache;
    vi.spyOn(dbCache, "getCache").mockImplementationOnce(async (...args) => { start(); await gate; return getCache(...args); });
    const builder = requestCoin(db, coinUrl("usdt-tether"));
    await started;
    const sleep = vi.spyOn(abort, "sleep");
    const mayFallback = changed === "yield" || changed === "safety";
    const contender = requestCoin(db, coinUrl());
    const response = mayFallback ? await contender : await settle(contender);
    finish();
    expect((await builder).status).toBe(200);
    if (!mayFallback) {
      await expectRetry(response);
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500]);
      const full = await readFull(db);
      const next = await readCoin(db, coinUrl());
      expectUsdc(next, full);
      if (changed === "entering") expect(next.projection.unavailableReason).toBeNull();
      else if (changed === "omitted") expect(next.projection.unavailableReason).toBe("row-not-published");
      else if (["methodology", "unversioned", "safety-build"].includes(changed)) expect(next.rankings[0]).not.toHaveProperty("rankChangeAttribution");
      else expect(next.provenance?.liveSafetyHydration?.reason).toContain(changed === "index-missing" ? "safety-score-index-missing"
        : changed === "held" ? "v9-publication-held" : changed === "expired-safety" ? "safety-publication-clock-out-of-budget"
        : changed === "scoring-contract" ? "safety-identity-mismatch" : "low-row-safety-coverage");
      if (["index-missing", "pipeline-gap", "unrated"].includes(changed)) expect(next.rankings[0].safetyScore).toBeNull();
      return;
    }
    expect(response.status).toBe(200);
    const body = await parseCoin(response);
    expect(body.projection).toEqual(previous.projection);
    expect(body.publication).toEqual(previous.publication);
    expect(body.provenance?.liveSafetyHydration).toEqual(previous.provenance?.liveSafetyHydration);
    expect(body.rankings[0]).toMatchObject({ currentApy: 5, safetyScore: 80, liveRank: previous.rankings[0].liveRank,
      provenance: { sourceAgeSeconds: 140 } });
    expect(body.warnings).toEqual(previous.warnings);
    expect(body._meta).toMatchObject({ updatedAt: NOW, ageSeconds: 20, assessedAt: NOW + 20, freshBudgetSec: 21600 });
    expect(response.headers.get("Warning")).toContain(`signature=${published.signature}; assessedAt=${NOW + 5}; validUntil=${published.validUntil}`);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Data-Age")).toBe("20");
    expect(sleep).not.toHaveBeenCalled();
    const next = await requestCoin(db, coinUrl());
    expect(next.status).toBe(200);
    expect(next.headers.get("Warning") ?? "").not.toContain("Yield cohort rebuilding");
    expect(readCohort(sqlite)!.signature).not.toBe(published.signature);
    expect(YieldCoinCohortSchema.parse(readCohort(sqlite)).yieldMethodologyVersion).toBe(YIELD_METHODOLOGY_VERSION);
  });

  it("fences stale owners from publication and release without destroying the complete assessment", async () => {
    const { db, sqlite } = await warmFixture();
    const published = YieldCoinCohortSchema.parse(readCohort(sqlite));
    expect(await cohortCache.claimYieldCoinCohort(db, published.signature, "redundant", NOW)).toBeNull();
    expect(await cohortCache.claimYieldCoinCohort(db, "next", "old-owner", NOW)).not.toBeNull();
    expect(await cohortCache.claimYieldCoinCohort(db, "next", "new-owner", NOW + 30)).not.toBeNull();
    const next = { ...published, signature: "next", assessedAt: NOW + 30 };
    await expect(cohortCache.publishYieldCoinCohort(db, "old-owner", next)).rejects.toThrow("lease lost");
    await cohortCache.releaseYieldCoinCohort(db, "old-owner");
    expect(await cohortCache.readYieldCoinCohortLease(db)).toMatchObject({ owner: "new-owner" });
    expect(readCohort(sqlite)).toEqual(published);
    await cohortCache.publishYieldCoinCohort(db, "new-owner", next);
    await cohortCache.releaseYieldCoinCohort(db, "new-owner");
    expect(readCohort(sqlite)).toEqual(next);
  });

  it.each(["incomplete", "clock-mismatch"])("rejects a previous assessment with an %s publication envelope", async invalid => {
    const { db, sqlite, url, published: raw } = await stalledFixture();
    const published = YieldCoinCohortSchema.parse(raw);
    insertCache(sqlite, COHORT_KEY, { ...published, signature: "previous-signature",
      publication: invalid === "incomplete" ? {} : { ...published.publication, updatedAt: NOW - 1 } });
    const response = await requestCoin(db, url);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reason: "yield-rankings-malformed" });
  });

  it("logs one preparing diagnostic naming the reason, signature prefix and lease holder", async () => {
    const { db, url, signature } = await stalledFixture();
    const log = captureLog();
    const response = await settle(requestCoin(db, url));
    await expectPreparing(response);
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith({
      scope: "api",
      level: "warn",
      event: "yield-cohort-preparing",
      route: "yield-rankings-coin",
      status: 503,
      message: "Yield coin cohort preparation still in progress",
      metadata: {
        stablecoinId: "usdc-circle",
        reason: "yield-cohort-preparing",
        signaturePrefix: signature.slice(0, 12),
        leaseSignaturePrefix: signature.slice(0, 12),
        leaseOwner: "other-owner",
        leaseUntil: NOW + 30,
      },
    });
  });

  it("keeps the preparing 503 and still logs when the lease diagnostic read fails", async () => {
    const { db, url, signature } = await stalledFixture();
    const failingDb = failRead(db, sql => sql.includes("json_type(value, '$.owner')"), "lease read failed");
    const log = captureLog();
    const response = await settle(requestCoin(failingDb, url));
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await response.json()).toMatchObject({ reason: "yield-cohort-preparing" });
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "yield-cohort-preparing",
      metadata: {
        stablecoinId: "usdc-circle",
        reason: "yield-cohort-preparing",
        signaturePrefix: signature.slice(0, 12),
      },
    }));
  });

  it.each(["different-signature", "expired"])("rejects a %s comparator published while waiting", async invalid => {
    const { db, url, sqlite, published } = await stalledFixture();
    const cohort = { ...published, ...(invalid === "expired"
      ? { validUntil: Math.floor(Date.now() / 1000) } : { signature: "other-evidence-signature" }) };
    const sleep = vi.spyOn(abort, "sleep").mockImplementation(async (ms) => {
      if (ms === 250) insertCache(sqlite, COHORT_KEY, cohort);
    });
    const response = await requestCoin(db, url);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500]);
    await expectPreparing(response);
  });

  it("keeps a waiter read failure unavailable instead of inventing an empty success", async () => {
    const { db, url } = await stalledFixture();
    let cohortReads = 0;
    const failingDb = failRead(db, sql => sql.includes(signatureRead) && ++cohortReads === 3, "D1 cohort read failed");
    const sleep = vi.spyOn(abort, "sleep").mockResolvedValue(undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await requestCoin(failingDb, url);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250]);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(await response.json()).toMatchObject({ reason: "yield-coin-projection-unavailable" });
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain("Scoped projection unavailable");
    expect(String(warn.mock.calls[0]?.[0])).toContain("D1 cohort read failed");
  });

  it("serves a warm comparator without waiter reads or waits", async () => {
    const { db, url } = await warmFixture();
    const sleep = vi.spyOn(abort, "sleep");
    const reads = trackReads(db);
    const response = await requestCoin(db, url);
    expect(response.status).toBe(200);
    expect(sleep).not.toHaveBeenCalled();
    expect(reads.scoped()).toHaveLength(1);
  });

  it("keeps an unpublished selected row truthful with the authoritative cohort total", async () => {
    const { db } = await fixture();
    expect((await requestCoin(db, coinUrl("usdc-circle"))).status).toBe(200);
    const response = await requestCoin(db, coinUrl("dai-makerdao"));
    expect(response.status).toBe(200);
    const body = await parseCoin(response);
    expect(body.rankings).toEqual([]);
    expect(body.projection).toMatchObject({
      stablecoinId: "dai-makerdao", unavailableReason: "row-not-published", totalCount: 2,
    });
    expect(response.headers.get("Retry-After")).toBeNull();
  });

  it("rebuilds the shared comparator only at an evidence transition and keeps row ages current", async () => {
    const { db } = await fixture();
    const url = coinUrl();
    const reads = trackReads(db);
    await expectCoinOk(db, url);
    setTime(NOW + 30);
    let full = await readFull(db);
    let coin = await readCoin(db, url);
    expect(coin.rankings).toEqual(full.rankings.filter((row) => row.id === "usdc-circle"));
    expect(coin.rankings[0].provenance?.sourceAgeSeconds).toBe(30);
    expect(reads.full()).toHaveLength(2); // cold cohort + explicit full baseline
    // Protocol-API source aging boundary is five hours; the hourly publisher
    // clock is not a substitute for the independently aging source.
    setTime(NOW + 18_001);
    coin = await readCoin(db, url);
    full = await readFull(db);
    expect(coin.rankings).toEqual(full.rankings.filter((row) => row.id === "usdc-circle"));
    expect(coin.rankings[0].warningSignals).toContain("aging");
    expect(coin.provenance).toEqual(full.provenance);
    expect(reads.full()).toHaveLength(4);
  });

  it("invalidates comparator coverage on mutable Safety health/index failure without renewing the yield clock", async () => {
    const { db, sqlite, url } = await warmFixture();
    dropIndex(sqlite);
    const coin = await readCoin(db, url);
    const full = await readFull(db);
    expectUsdc(coin, full);
    expect(coin.provenance?.liveSafetyHydration?.coveredCount).toBe(0);
    expect(coin.projection).toMatchObject({ generationId: `yield-${NOW}`, updatedAt: NOW, totalCount: 2 });
  });

  it.each(["yield", "safety"] as const)("expires the comparator when a future %s clock first admits publish-time fallback", async (clock) => {
    const { db, sqlite } = await fixture(true);
    if (clock === "safety") {
      sqlite.prepare("UPDATE cache SET value = json_set(value, '$.provenance.safetySnapshot.publishedAt', ?) WHERE key = 'yield-rankings'").run(NOW + 5);
    } else {
      sqlite.prepare(`UPDATE cache SET value = json_set(value, '$.updatedAt', ?, '$.publication.updatedAt', ?, '$.publication.cutoffAt', ?),
        updated_at = ? WHERE key = 'yield-rankings'`).run(NOW + 5, NOW + 5, NOW + 5, NOW + 5);
    }
    const url = coinUrl();
    const before = await readCoin(db, url);
    expect(before.rankings[0].safetyScore).toBeNull();
    setTime(NOW + 5);
    const after = await readCoin(db, url);
    const full = await readFull(db);
    expectUsdc(after, full);
    expect(after.rankings[0].safetyScore).toBe(80);
    expect(after.provenance?.liveSafetyHydration?.fallback).toBe("publish-time-snapshot");
  });

  it("re-admits a schema-invalid same-generation comparator instead of pinning an unrecoverable miss", async () => {
    const { db, sqlite, url } = await warmFixture();
    sqlite.prepare("UPDATE cache SET value = json_set(value, '$.warnings', 42) WHERE key = ?").run(COHORT_KEY);
    const repaired = await requestCoin(db, url);
    expect(repaired.status).toBe(200);
    const body = await parseCoin(repaired);
    const full = await readFull(db);
    expectUsdc(body, full);
  });
});
