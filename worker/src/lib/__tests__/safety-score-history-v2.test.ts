import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import { safetyScorePublicationIdentitiesAreComparable } from "@shared/lib/safety-score-publication";
import { SafetyScoreHistoryV2ResponseSchema } from "@shared/types/safety-score-history";
import type {
  SafetyScoreV8PublicationIdentity,
  SafetyScoreV9PublicationIdentity,
} from "@shared/types/safety-score-publication";
import {
  SAFETY_SCORE_HISTORY_TAPE_SOURCE_SQL,
  fetchPriorSafetyScoreHistoryV2Row,
  fetchSafetyScoreHistoryCompatibilityRows,
  fetchSafetyScoreHistoryV2Rows,
  fetchLatestSafetyScoreHistoryV2Rows,
  fetchUnmatchedSafetyScoreLegacyRows,
  prepareSafetyScoreHistoryBoundaryWrite,
  prepareSafetyScoreHistoryV2Write,
  safetyScoreHistoryIdentitiesAreComparable,
  safetyScoreHistoryIdentityFromV2Row,
} from "../safety-score-history-v2";

// Migrations absorbed by the 2026-07-30 baseline squash live on as frozen test fixtures.
const HISTORY_V2_MIGRATION = readGzipTextFixture(new URL("../../test-helpers/migration-fixtures/0201_safety_score_history_v2.sql.gz", import.meta.url));
const HISTORY_V2_IDENTITY_SCHEMA_MIGRATION = readGzipTextFixture(new URL("../../test-helpers/migration-fixtures/0204_safety_score_history_v2_identity_schema.sql.gz", import.meta.url));
const digest = (character: string) => character.repeat(64);
const METHODOLOGY = SAFETY_SCORE_METHODOLOGY_VERSION;
const BASE_INPUT_GENERATION_ID = `report-cards-input:v1:${digest("a")}`;
const MODEL_GENERATION_ID = `report-cards:${METHODOLOGY}:200`;

function createLegacySchema(sqlite: DatabaseSync): void {
  sqlite.exec(`
    CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE safety_grade_history (
      stablecoin_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, grade TEXT NOT NULL, score REAL,
      prev_grade TEXT, prev_score REAL, methodology_version TEXT NOT NULL, PRIMARY KEY (stablecoin_id, recorded_at)
    );`);
}

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const sqlite of databases.splice(0)) sqlite.close();
});

function createHistoryDatabase(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(":memory:");
  databases.push(sqlite);
  createLegacySchema(sqlite);
  sqlite.exec(HISTORY_V2_MIGRATION);
  sqlite.exec(HISTORY_V2_IDENTITY_SCHEMA_MIGRATION);
  return { sqlite, db: createSqliteD1(sqlite) };
}

function insertRawHistory(sqlite: DatabaseSync, fields: (string | number | null)[]) {
  sqlite.prepare(`INSERT INTO safety_score_history_v2
    (history_id, stablecoin_id, recorded_at, model, methodology_version, policy_id, policy_digest,
     evaluation_build_digest, base_input_generation_id, model_publication_generation_id, transition_kind,
     grade, score, prev_grade, prev_score, legacy_recorded_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...fields);
}

const v8Identity = (overrides: Partial<SafetyScoreV8PublicationIdentity> = {}): SafetyScoreV8PublicationIdentity => ({
  model: "v8", schemaVersion: 1, methodologyVersion: METHODOLOGY, evaluationBuildDigest: digest("b"),
  baseInputGenerationId: BASE_INPUT_GENERATION_ID, publicationGenerationId: MODEL_GENERATION_ID, ...overrides,
});
const v9Identity = (overrides: Partial<SafetyScoreV9PublicationIdentity> = {}): SafetyScoreV9PublicationIdentity => ({
  model: "v9", schemaVersion: 1, methodologyVersion: "9.0", policyId: "v9-rc-1", policyDigest: digest("d"),
  evaluationBuildDigest: digest("e"), baseInputGenerationId: BASE_INPUT_GENERATION_ID,
  publicationGenerationId: "safety-score-v9:300", ...overrides,
});

describe("Safety Score history V2", () => {
  it.each(["initial-baseline", "organic-grade-change", "methodology-boundary-baseline", "rollback-baseline", "restoration-baseline"])("parses %s history without accepting unknown transition kinds", (transitionKind) => {
    const point = { date: 300, grade: "A", score: 90, prevGrade: null, prevScore: null, transitionKind, safetyScoreIdentity: v9Identity() };
    const payload = { schemaVersion: 2, history: [point] };
    expect(SafetyScoreHistoryV2ResponseSchema.parse(payload).history[0]).toEqual(point);
    expect(SafetyScoreHistoryV2ResponseSchema.safeParse({...payload, history: [{ ...point, transitionKind: "grade-change" }] }).success).toBe(false);
  });

  it("matches the shared V8/V9 identity split and merge contract", () => {
    const v8 = v8Identity(), v9 = v9Identity();
    const comparisons = [
      [v8, v8, true],
      [v8, v8Identity({ baseInputGenerationId: `report-cards-input:v1:${digest("c")}`, publicationGenerationId: "report-cards:8.17:201" }), true],
      [v9, v9, true],
      [v9, v9Identity({ baseInputGenerationId: `report-cards-input:v1:${digest("f")}`, publicationGenerationId: "safety-score-v9:301" }), true],
      [v9, v9Identity({ policyDigest: digest("f") }), false],
      [v8, v9, false],
    ] as const;
    for (const [left, right, comparable] of comparisons) {
      expect(safetyScoreHistoryIdentitiesAreComparable(left, right)).toBe(comparable);
      expect(safetyScoreHistoryIdentitiesAreComparable(left, right)).toBe(safetyScorePublicationIdentitiesAreComparable(left, right));
    }
  });

  it("writes a V9 boundary without creating a legacy projection", async () => {
    const { sqlite, db } = createHistoryDatabase();
    await db.batch([prepareSafetyScoreHistoryBoundaryWrite(db, {
      stablecoinId: "usdc-circle", recordedAt: 300, grade: "A", score: 88,
      transitionKind: "methodology-boundary-baseline", identity: v9Identity(), createdAt: 301,
    })]);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM safety_grade_history").get()).toEqual({ count: 0 });
    expect(sqlite.prepare("SELECT model, policy_id, policy_digest, transition_kind, prev_grade, legacy_recorded_at FROM safety_score_history_v2").get())
      .toEqual({ model: "v9", policy_id: "v9-rc-1", policy_digest: digest("d"), transition_kind: "methodology-boundary-baseline", prev_grade: null, legacy_recorded_at: null });
  });

  it("rejects a conflicting replay of one V9 history identity", async () => {
    const { db } = createHistoryDatabase();
    const input = {
      stablecoinId: "usdc-circle", recordedAt: 300, grade: "A" as const, score: 88, prevGrade: null, prevScore: null,
      transitionKind: "methodology-boundary-baseline" as const, identity: v9Identity(), createdAt: 301,
    };
    await db.batch([prepareSafetyScoreHistoryV2Write(db, input)]);
    await expect(db.batch([prepareSafetyScoreHistoryV2Write(db, { ...input, grade: "A-", createdAt: 302 })])).rejects.toThrow();
  });

  it("rejects organic and baseline transitions with invalid predecessor values", () => {
    const { db } = createHistoryDatabase();
    const base = { stablecoinId: "usdc-circle", recordedAt: 200, grade: "A" as const, score: 88, identity: v8Identity(), createdAt: 205 };
    const cases = [
      [{ ...base, prevGrade: null, prevScore: 79, transitionKind: "organic-grade-change" as const, previousIdentity: v8Identity() }, "requires a previous grade"],
      [{ ...base, prevGrade: "B+" as const, prevScore: null, transitionKind: "initial-baseline" as const }, "cannot carry comparable previous values"],
      [{ ...base, prevGrade: null, prevScore: 79, transitionKind: "initial-baseline" as const }, "cannot carry comparable previous values"],
      [{ ...base, prevGrade: "B+" as const, prevScore: 79, transitionKind: "organic-grade-change" as const }, "requires a previous identity"],
      [{ ...base, prevGrade: "B+" as const, prevScore: 79, transitionKind: "organic-grade-change" as const, identity: v9Identity(), previousIdentity: v8Identity() }, "cannot cross model or policy identities"],
    ] as const;
    for (const [input, msg] of cases) expect(() => prepareSafetyScoreHistoryV2Write(db, input)).toThrow(msg);
  });

  it("fails closed when an existing V2 identity is replayed with different provenance", async () => {
    const { db } = createHistoryDatabase();
    const common = {
      stablecoinId: "usdc-circle", recordedAt: 200, grade: "A" as const, score: 88,
      prevGrade: "B+" as const, prevScore: 79, transitionKind: "organic-grade-change" as const,
      createdAt: 205, historyId: "v8-organic-replay",
    };
    await db.batch([prepareSafetyScoreHistoryV2Write(db, { ...common, identity: v8Identity(), previousIdentity: v8Identity() })]);
    const rotated = v8Identity({ evaluationBuildDigest: digest("c") });
    await expect(db.batch([prepareSafetyScoreHistoryV2Write(db, { ...common, identity: rotated, previousIdentity: rotated })])).rejects.toThrow();
  });

  it("dual-reads legacy gaps and V2 organic rows once while hiding boundary baselines", async () => {
    const { sqlite, db } = createHistoryDatabase();
    sqlite.exec(`INSERT INTO safety_grade_history VALUES
      ('usdc-circle', 100, 'B', 75, NULL, NULL, '${METHODOLOGY}'),
      ('usdc-circle', 200, 'A', 88, 'B', 75, '${METHODOLOGY}')`);
    await db.batch([prepareSafetyScoreHistoryV2Write(db, {
      stablecoinId: "usdc-circle", recordedAt: 200, grade: "A", score: 88, prevGrade: "B", prevScore: 75,
      transitionKind: "organic-grade-change", identity: v8Identity(), previousIdentity: v8Identity(),
      historyId: "v8-organic-200", legacyRecordedAt: 200, createdAt: 205,
    })]);
    insertRawHistory(sqlite, ["v2-only-organic", "usdc-circle", 300, "v8", METHODOLOGY, null, null, digest("b"), BASE_INPUT_GENERATION_ID, "report-cards:8.17:300", "organic-grade-change", "A+", 94, "A", 88, null, 305]);
    insertRawHistory(sqlite, ["same-day-v9-boundary", "usdc-circle", 300, "v9", "9.0", "v9-rc-1", digest("d"), digest("e"), BASE_INPUT_GENERATION_ID, "safety-score-v9:300", "methodology-boundary-baseline", "A", 87, null, null, null, 306]);
    insertRawHistory(sqlite, ["v9-build-boundary", "usdc-circle", 400, "v9", "9.0", "v9-rc-1", digest("d"), digest("f"), BASE_INPUT_GENERATION_ID, "safety-score-v9:400", "methodology-boundary-baseline", "A+", 95, null, null, null, 401]);

    const rows = await fetchSafetyScoreHistoryCompatibilityRows(db, "usdc-circle", 0);
    expect(rows.map((r) => [r.recorded_at, r.grade])).toEqual([[100, "B"], [200, "A"], [300, "A+"]]);
    expect((await fetchUnmatchedSafetyScoreLegacyRows(db, "usdc-circle", 0)).map((r) => [r.recorded_at, r.grade])).toEqual([[100, "B"]]);

    const tapeRows = await db.prepare(
      `SELECT recorded_at, transition_kind, source_table, source_row_id FROM ${SAFETY_SCORE_HISTORY_TAPE_SOURCE_SQL} WHERE recorded_at > ? ORDER BY recorded_at ASC, row_sort_id ASC`,
    ).bind(0).all<{ recorded_at: number; transition_kind: string; source_table: string; source_row_id: string }>();
    expect(tapeRows.results).toEqual([
      { recorded_at: 200, transition_kind: "organic-grade-change", source_table: "safety_grade_history", source_row_id: "usdc-circle:200" },
      { recorded_at: 300, transition_kind: "organic-grade-change", source_table: "safety_score_history_v2", source_row_id: "v2-only-organic" },
    ]);
  });

  it("returns V2 boundaries with their full V9 identity and rejects malformed policy rows", async () => {
    const { sqlite, db } = createHistoryDatabase();
    insertRawHistory(sqlite, [
      "v9-boundary", "usdc-circle", 300, "v9", "9.0", "v9-rc-1", digest("d"), digest("e"),
      BASE_INPUT_GENERATION_ID, "safety-score-v9:300", "methodology-boundary-baseline", "A", 88, null, null, null, 301,
    ]);
    const [row] = await fetchSafetyScoreHistoryV2Rows(db, "usdc-circle", 0);
    expect(row).toBeDefined();
    expect(safetyScoreHistoryIdentityFromV2Row(row!)).toEqual(v9Identity());
    expect(() => safetyScoreHistoryIdentityFromV2Row({ ...row!, policy_id: null })).toThrow();
  });

  it("enforces discriminated policy identity and non-comparable boundary predecessors", () => {
    const { sqlite } = createHistoryDatabase();
    const row = (id: string, policyId: string | null, policyDigest: string | null, prevGrade: string | null, prevScore: number | null) =>
      insertRawHistory(sqlite, [id, "usdc-circle", 300, "v9", "9.0", policyId, policyDigest, digest("e"), BASE_INPUT_GENERATION_ID, "safety-score-v9:300", "methodology-boundary-baseline", "A", 88, prevGrade, prevScore, null, 301]);
    expect(() => row("missing-policy", null, null, null, null)).toThrow();
    expect(() => row("comparable-boundary", "v9-rc-1", digest("d"), "A-", 82)).toThrow();
  });

  it("rejects unsupported persisted identity schema versions", () => {
    const { sqlite } = createHistoryDatabase();
    expect(() => sqlite.exec(`INSERT INTO safety_score_history_v2
      (history_id, stablecoin_id, recorded_at, model, identity_schema_version, methodology_version,
       policy_id, policy_digest, evaluation_build_digest, base_input_generation_id, model_publication_generation_id,
       transition_kind, grade, score, prev_grade, prev_score, legacy_recorded_at, created_at)
      VALUES ('unsupported-schema-version', 'usdc-circle', 300, 'v8', 1.5, '${METHODOLOGY}',
       NULL, NULL, '${digest("b")}', '${BASE_INPUT_GENERATION_ID}', 'report-cards:8.17:300',
       'initial-baseline', 'A', 88, NULL, NULL, NULL, 301)`)).toThrow();
  });

  it("loads only the latest V2 row per coin with a deterministic history-id tiebreak", async () => {
    const { db, sqlite } = createHistoryDatabase();
    sqlite.exec("DROP INDEX idx_safety_score_history_v2_coin; CREATE INDEX fixture_history_order ON safety_score_history_v2(stablecoin_id, recorded_at DESC, history_id ASC)");
    const baselines = [
      ["usdc-circle", 200, "B", 72, "safety-score-v9:200", "history:older", 200],
      ["usdc-circle", 300, "B+", 78, "safety-score-v9:300-z", "history:300:z", 299],
      ["usdc-circle", 300, "A-", 82, "safety-score-v9:300-a", "history:300:a", 300],
      ["usdt-tether", 250, "B+", 78, "safety-score-v9:250", "history:tether", 250],
    ] as const;
    await db.batch(baselines.map(([stablecoinId, recordedAt, grade, score, publicationGenerationId, historyId, createdAt]) =>
      prepareSafetyScoreHistoryV2Write(db, {
        stablecoinId, recordedAt, grade, score, historyId, createdAt, prevGrade: null, prevScore: null,
        transitionKind: "initial-baseline", identity: v9Identity({ publicationGenerationId }),
      }),
    ));
    const rows = await fetchLatestSafetyScoreHistoryV2Rows(db);
    expect(rows.map((r) => [r.stablecoin_id, r.history_id, r.grade])).toEqual([["usdc-circle", "history:300:z", "B+"], ["usdt-tether", "history:tether", "B+"]]);
    expect((await fetchPriorSafetyScoreHistoryV2Row(db, "usdc-circle", 301))?.history_id).toBe("history:300:z");
    expect((await fetchPriorSafetyScoreHistoryV2Row(db, "usdc-circle", 300))?.history_id).toBe("history:older");
    expect(await fetchPriorSafetyScoreHistoryV2Row(db, "usdc-circle", 200)).toBeNull();
  });

});
