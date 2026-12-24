import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { matchCacheLookup, matchFirst, mockD1 } from "@shared/test-utils/mock-d1";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import {
  buildDewsStablecoinIdsDigest,
  reconcileDewsPublishedGenerationLedger,
  readDewsPublishedGenerationResult,
  writeDewsPublishedGeneration,
} from "../dews-publication-pointer";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { persistDewsResults } from "../dews/persistence";
import type { DewsComputedRow } from "../dews/contracts";
import { hydratePreviousStressSignals } from "../dews/source-state/hydration";
import { computeDEWS } from "../dews";
import { makeDewsInput } from "./dews.test-support";

const nowSec = 1_778_400_000;
const pointerKey = "dews:published-generation";

function pointerMatch(value: string, updatedAt: number, throwError?: unknown) {
  return matchCacheLookup([{
    key: pointerKey,
    value,
    updated_at: updatedAt,
  }], { matchBinds: [pointerKey], throwError: throwError, first: {
    key: pointerKey,
    value,
    updated_at: updatedAt,
  } });
}

function pointerPayload(updatedAt: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    updatedAt,
    source: "compute-dews",
    publishStatus: "published",
    ...overrides,
  });
}

function openSqlitePublicationDb(): {
  sqlite: DatabaseSync;
  db: D1Database;
} {
  const sqlite = createLatestSchemaSqlite().sqlite;
  return { sqlite, db: createSqliteD1(sqlite) };
}

describe("DEWS publication pointer reader", () => {
  it("persists the published generation and latest stress rows", async () => {
    const { sqlite: handle, db } = openSqlitePublicationDb();
    using sqlite = handle;
    const result = {
      stablecoinId: "usdt-tether", score: 12, band: "CALM", signals: { supply: { value: 10, available: true } },
      amplifiers: { psi: 1, contagion: 1 }, baseScore: 12, finalScore: 12, availableWeight: 1,
      effectiveWeights: { supply: 1 }, evidenceKinds: ["supply"], insufficientEvidenceReason: null, dataQualityScore: 1, topContributors: [],
    } as unknown as DewsComputedRow;
    await persistDewsResults({ db, results: [result], eligibleIds: new Set(["usdt-tether"]), degradedSources: [], nowSec });
    for (const table of ["stress_signal_publication_rows", "stress_signals_latest"]) {
      const rows = sqlite.prepare(`SELECT stablecoin_id, computed_at, score, band, signals_json FROM ${table}`).all();
      expect(rows).toEqual([{
        stablecoin_id: "usdt-tether", computed_at: nowSec, score: 12, band: "CALM",
        signals_json: expect.any(String),
      }]);
      expect(JSON.parse(String(rows[0].signals_json))).toMatchObject({
        signals: { supply: { value: 10, available: true } },
        amplifiers: { psi: 1, contagion: 1 }, baseScore: 12, finalScore: 12,
      });
    }
    await expect(readDewsPublishedGenerationResult(db, nowSec)).resolves.toMatchObject({
      status: "ok", computedAt: nowSec, expectedRowCount: 1,
    });
  });

  it("keeps carried reference stress outside the legacy divergence reading", async () => {
    const { sqlite: handle, db } = openSqlitePublicationDb();
    using sqlite = handle;
    const stablecoinId = "xaut-tether";
    const referenceDivergence = { value: 70, observedAtSec: nowSec - 3 * 3600 };
    const result = computeDEWS(makeDewsInput({ stablecoinId, pegType: "peggedGOLD", price: null,
      pegReferenceUnavailableReason: "reference-market-closed", carriedReferenceDivergence: referenceDivergence }));
    if (!result) throw new Error("Expected a DEWS result with carried reference stress");
    await persistDewsResults({ db, results: [{ ...result, stablecoinId }], eligibleIds: new Set([stablecoinId]), degradedSources: [], nowSec });

    for (const table of ["stress_signals", "stress_signal_publication_rows", "stress_signals_latest"]) {
      const row = sqlite.prepare(`SELECT signals_json FROM ${table}`).get();
      expect(JSON.parse(String(row?.signals_json)).signals.diverg).toMatchObject({
        value: 0, available: false, unavailableReason: "reference-market-closed", referenceDivergence, referenceCarried: true,
      });
    }
    const previous = await hydratePreviousStressSignals({ db, nowSec: nowSec + 900,
      registerSourceFailure: () => {}, registerMalformedPersistedInput: () => {} });
    expect(previous.prevSignals.get(stablecoinId)?.signals.diverg?.available).toBe(false);
    expect(previous.referenceDivergenceById?.get(stablecoinId)).toEqual(referenceDivergence);
    const failed: string[] = [];
    sqlite.exec("DROP TABLE stress_signal_publication_rows");
    const unread = await hydratePreviousStressSignals({ db, nowSec: nowSec + 900,
      registerSourceFailure: (source) => { failed.push(source); }, registerMalformedPersistedInput: () => {} });
    expect([failed, unread.prevSignals.size]).toEqual([["stress-signals-published"], 0]);
  });

  it("returns ok for a valid published generation pointer", async () => {
    const db = mockD1([
      pointerMatch(pointerPayload(nowSec - 60), nowSec - 60),
    ]);

    await expect(readDewsPublishedGenerationResult(db, nowSec)).resolves.toEqual({
      status: "ok",
      computedAt: nowSec - 60,
      expectedRowCount: null,
      stablecoinIdsDigest: null,
    });
  });

  it("returns exact generation coverage from a current pointer", async () => {
    const computedAt = nowSec - 60;
    const stablecoinIds = ["usdt-tether", "usdc-circle"];
    const db = mockD1([
      pointerMatch(pointerPayload(computedAt, {
        coverageVersion: 2,
        expectedRowCount: stablecoinIds.length,
        stablecoinIdsDigest: buildDewsStablecoinIdsDigest(stablecoinIds),
      }), computedAt),
    ]);

    await expect(readDewsPublishedGenerationResult(db, nowSec)).resolves.toEqual({
      status: "ok",
      computedAt,
      expectedRowCount: 2,
      stablecoinIdsDigest: buildDewsStablecoinIdsDigest(stablecoinIds),
    });
  });

  it("rejects malformed exact-generation coverage", async () => {
    const computedAt = nowSec - 60;
    const db = mockD1([
      pointerMatch(pointerPayload(computedAt, {
        coverageVersion: 2,
        expectedRowCount: 2,
        stablecoinIdsDigest: "not-a-digest",
      }), computedAt),
    ]);

    await expect(readDewsPublishedGenerationResult(db, nowSec)).resolves.toMatchObject({
      status: "invalid-pointer",
      reason: "payload stablecoinIdsDigest is not SHA-256",
    });
  });

  it.each([
    ["a non-object payload", "null", nowSec - 60, "payload is not an object"],
    ["a foreign source", pointerPayload(nowSec - 60, { source: "other" }), nowSec - 60, "payload source is not compute-dews"],
    ["a non-integer timestamp", pointerPayload(nowSec - 60, { updatedAt: 1.5 }), 1.5, "payload updatedAt is not an integer"],
    ["a negative timestamp", pointerPayload(-5, { updatedAt: -5 }), -5, "payload updatedAt is negative"],
    ["an unsupported coverage version", pointerPayload(nowSec - 60, { coverageVersion: 99 }), nowSec - 60, "payload coverageVersion is unsupported"],
    ["a non-positive expected row count", pointerPayload(nowSec - 60, { coverageVersion: 2, expectedRowCount: 0 }), nowSec - 60, "payload expectedRowCount is not a positive integer"],
    ["unparseable JSON", "{nope", nowSec - 60, "payload is not valid JSON"],
  ] as const)("rejects %s", async (_label, value, cacheUpdatedAt, reason) => {
    const db = mockD1([pointerMatch(value, cacheUpdatedAt)]);

    const result = await readDewsPublishedGenerationResult(db, nowSec);

    expect(result.status).toBe("invalid-pointer");
    expect(result.status === "invalid-pointer" && result.reason).toContain(reason);
  });

  it("does not touch the ledger when reconciling a non-ok pointer", async () => {
    const db = mockD1([
      matchFirst("FROM cache WHERE key = ?", null, { matchBinds: [pointerKey] }),
    ]);

    await expect(reconcileDewsPublishedGenerationLedger(db, nowSec)).resolves.toEqual({
      status: "no-pointer",
    });
    expect(db.getHistory()).toHaveLength(1);
  });

  it("rejects future pointers", async () => {
    const db = mockD1([
      pointerMatch(pointerPayload(nowSec + 60), nowSec + 60),
    ]);

    await expect(readDewsPublishedGenerationResult(db, nowSec)).resolves.toMatchObject({
      status: "invalid-pointer",
      reason: "payload updatedAt is in the future",
    });
  });

  it("rejects pointers whose payload timestamp differs from cache updated_at", async () => {
    const db = mockD1([
      pointerMatch(pointerPayload(nowSec - 60), nowSec - 30),
    ]);

    await expect(readDewsPublishedGenerationResult(db, nowSec)).resolves.toMatchObject({
      status: "invalid-pointer",
      reason: "payload updatedAt does not match cache updated_at",
    });
  });

  it("classifies D1 read failures separately from invalid payloads", async () => {
    const db = mockD1([
      pointerMatch(pointerPayload(nowSec - 60), nowSec - 60, new Error("D1 unavailable")),
    ]);

    await expect(readDewsPublishedGenerationResult(db, nowSec)).resolves.toMatchObject({
      status: "read-failed",
      error: "D1 unavailable",
    });
  });

  it("commits the cache pointer and durable ledger row atomically", async () => {
    const { sqlite: handle, db } = openSqlitePublicationDb();
    using sqlite = handle;
    sqlite.exec(`
        CREATE TRIGGER fail_dews_ledger
        BEFORE INSERT ON surface_publication_generations
        BEGIN
          SELECT RAISE(ABORT, 'ledger write failed');
        END;
      `);

    await expect(writeDewsPublishedGeneration(
      db,
      nowSec - 60,
      ["usdt-tether", "usdc-circle"],
    )).rejects.toThrow("ledger write failed");
    expect(sqlite.prepare("SELECT key FROM cache WHERE key = ?").get(pointerKey)).toBeUndefined();

    sqlite.exec("DROP TRIGGER fail_dews_ledger");
    await expect(writeDewsPublishedGeneration(
      db,
      nowSec - 60,
      ["usdt-tether", "usdc-circle"],
    )).resolves.toEqual({ written: true, skippedBecauseNewer: false });

    expect(sqlite.prepare(
      `SELECT state, published_rows, artifact_checksum
           FROM surface_publication_generations
          WHERE surface = 'dews' AND generation_id = ?`,
    ).get(`dews:${nowSec - 60}`)).toEqual({
      state: "published",
      published_rows: 2,
      artifact_checksum: buildDewsStablecoinIdsDigest(["usdt-tether", "usdc-circle"]),
    });

    await expect(writeDewsPublishedGeneration(
      db,
      nowSec - 120,
      ["usdt-tether"],
    )).resolves.toEqual({ written: false, skippedBecauseNewer: true });
    expect(sqlite.prepare(
      "SELECT COUNT(*) AS cnt FROM surface_publication_generations WHERE generation_id = ?",
    ).get(`dews:${nowSec - 120}`)).toEqual({ cnt: 0 });
  });

  it("reconciles a valid legacy pointer into the durable ledger", async () => {
    const { sqlite: handle, db } = openSqlitePublicationDb();
    using sqlite = handle;
    const computedAt = nowSec - 60;
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      pointerKey,
      pointerPayload(computedAt),
      computedAt,
    );

    await expect(reconcileDewsPublishedGenerationLedger(db, nowSec)).resolves.toMatchObject({
      status: "ok",
      computedAt,
    });
    expect(sqlite.prepare(
      "SELECT state FROM surface_publication_generations WHERE surface = 'dews' AND generation_id = ?",
    ).get(`dews:${computedAt}`)).toEqual({ state: "published" });
  });
});
