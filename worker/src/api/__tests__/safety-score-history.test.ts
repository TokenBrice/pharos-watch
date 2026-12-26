import { queryRows, queryFirst } from "./p4-route-response.test-support";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SafetyScoreHistoryV2ResponseSchema } from "@shared/types/safety-score-history";
import { matchMarker, mockD1 } from "@shared/test-utils/mock-d1";
import { registerStablecoinParameterContract } from "../../test-helpers/__shared/endpoint-contracts";
import { handleSafetyScoreHistory } from "../safety-score-history";
import { handleSafetyScoreHistoryV2 } from "../safety-score-history-v2";

type Row = Record<string, unknown>;
const mkRow = (o: Row = {}) => ({ recorded_at: 1_772_000_000, grade: "B+", score: 78, prev_grade: "B", prev_score: 74, methodology_version: "5.5", ...o });
const reqV1 = (db: D1Database, q = "") => handleSafetyScoreHistory(db, new URL(`https://x/api/safety-score-history?stablecoin=usdt-tether${q}`));
const reqV2 = (db: D1Database, q = "?stablecoin=usdc-circle") => handleSafetyScoreHistoryV2(db, new URL(`https://x/api/safety-score-history-v2${q}`));
const readV2 = async (res: Response | Promise<Response>) => SafetyScoreHistoryV2ResponseSchema.parse(await readJsonResponse(await res, 200));

describe("handleSafetyScoreHistory", () => {
  it("validates days, maps camelCase rows, preserves NR/empty, and sets X-Data-Age", async () => {
    expect(await readJsonResponse(await reqV1(mockD1([]), "&days=99999"), 400)).toEqual({ error: "Invalid days: must be between 1 and 3650" });
    const now = Math.floor(Date.now() / 1000);
    const res = await reqV1(mockD1([queryRows("safety_grade_history", [mkRow()]), queryFirst("cron_runs", { started_at: now - 20 })]), "&days=3650");
    expect(res.headers.has("X-Data-Age")).toBe(true);
    expect(Number(res.headers.get("X-Data-Age"))).toBeLessThan(120);
    const body = (await readJsonResponse(res, 200)) as Row[];
    expect(body).toEqual([{ date: 1_772_000_000, grade: "B+", score: 78, prevGrade: "B", prevScore: 74, methodologyVersion: "5.5" }]);
    for (const k of ["recorded_at", "prev_grade", "transitionKind"]) expect(body[0]).not.toHaveProperty(k);
    expect(await readJsonResponse(await reqV1(mockD1([queryRows("safety_grade_history", [mkRow({ grade: "NR", score: null, prev_grade: null, prev_score: null })]), queryFirst("cron_runs", null)])), 200))
      .toEqual([{ date: 1_772_000_000, grade: "NR", score: null, prevGrade: null, prevScore: null, methodologyVersion: "5.5" }]);
    expect(await readJsonResponse(await reqV1(mockD1([queryRows("safety_grade_history"), queryFirst("cron_runs", null)])), 200)).toEqual([]);
  });
});

registerStablecoinParameterContract({ name: "safety score history", path: "/api/safety-score-history", invoke: handleSafetyScoreHistory });

const DIGEST = "a".repeat(64), BASE_GEN = `report-cards-input:v1:${"b".repeat(64)}`, BUILD = "c".repeat(64);
const v9Row = (o: Row = {}): Row => ({
  history_id: "v9-boundary", stablecoin_id: "usdc-circle", recorded_at: 300, model: "v9", identity_schema_version: 1,
  methodology_version: "9.0", policy_id: "v9-rc-1", policy_digest: DIGEST, evaluation_build_digest: BUILD,
  base_input_generation_id: BASE_GEN, model_publication_generation_id: "safety-score-v9:300",
  transition_kind: "methodology-boundary-baseline", grade: "A", score: 88, prev_grade: null, prev_score: null, ...o,
});
const v2Db = (rows: Row[], prior: Row[] = [], legacy: Row[] = []) => mockD1([
  matchMarker("safety-score-history-v2:prior-row", prior),
  matchMarker("safety-score-history-v2:legacy-unmatched", legacy),
  queryRows("FROM safety_score_history_v2", rows),
  queryRows("cron_runs"),
]);

describe("handleSafetyScoreHistoryV2", () => {
  afterEach(() => vi.useRealTimers());

  it("maps V9 boundaries and V8 organic rows with full identity", async () => {
    const b9 = await readV2(reqV2(v2Db([v9Row()])));
    expect(b9.legacyHistory).toEqual([]);
    expect(b9).toMatchObject({
      schemaVersion: 2,
      history: [{ transitionKind: "methodology-boundary-baseline", boundaryCause: "unknown", safetyScoreIdentity: {
        model: "v9", schemaVersion: 1, methodologyVersion: "9.0", policyId: "v9-rc-1", policyDigest: DIGEST,
        evaluationBuildDigest: BUILD, baseInputGenerationId: BASE_GEN, publicationGenerationId: "safety-score-v9:300",
      } }],
    });
    const b8 = await readV2(reqV2(v2Db([v9Row({
      history_id: "v8-organic", recorded_at: 200, model: "v8", methodology_version: "8.17", policy_id: null, policy_digest: null,
      evaluation_build_digest: "d".repeat(64), model_publication_generation_id: "report-cards:8.17:200",
      transition_kind: "organic-grade-change", grade: "A-", score: 81, prev_grade: "B+", prev_score: 77,
    })])));
    expect(b8.legacyHistory).toEqual([]);
    expect(b8.history).toEqual([{
      date: 200, grade: "A-", score: 81, prevGrade: "B+", prevScore: 77, transitionKind: "organic-grade-change",
      safetyScoreIdentity: { model: "v8", schemaVersion: 1, methodologyVersion: "8.17", evaluationBuildDigest: "d".repeat(64), baseInputGenerationId: BASE_GEN, publicationGenerationId: "report-cards:8.17:200" },
    }]);
    expect(b8.history[0]).not.toHaveProperty("boundaryCause");
  });

  it("classifies boundaries from prior/in-window rows, handles malformed predecessors, and omits non-boundary causes", async () => {
    const prior = v9Row({ history_id: "prior", recorded_at: 100, evaluation_build_digest: "e".repeat(64), transition_kind: "initial-baseline" });
    const buildCur = v9Row({ history_id: "b1", recorded_at: 200 });
    const malformed = v9Row({ history_id: "bad", recorded_at: 500, model: "v8" });
    const body = await readV2(reqV2(v2Db([
      buildCur, v9Row({ history_id: "b2", recorded_at: 300, policy_digest: "f".repeat(64) }),
      v9Row({ history_id: "b3", recorded_at: 400, policy_digest: "f".repeat(64), methodology_version: "9.1" }),
      malformed, v9Row({ history_id: "b4", recorded_at: 600, methodology_version: "9.2" }),
    ], [prior])));
    expect([body.malformedRows, body.history.map((p) => p.boundaryCause)]).toEqual([1, ["evaluator-build", "policy", "methodology-version", "unknown"]]);
    const badPrior = await readV2(reqV2(v2Db([buildCur], [malformed])));
    expect([badPrior.malformedRows, badPrior.history[0]?.boundaryCause]).toEqual([0, "unknown"]);
    const nonBoundary = await readV2(reqV2(v2Db([
      v9Row({ history_id: "t1", recorded_at: 100, transition_kind: "initial-baseline" }),
      v9Row({ history_id: "t2", recorded_at: 200, transition_kind: "organic-grade-change", prev_grade: "A-", prev_score: 85 }),
      v9Row({ history_id: "t3", recorded_at: 300, transition_kind: "rollback-baseline", evaluation_build_digest: "e".repeat(64) }),
      v9Row({ history_id: "t4", recorded_at: 400, transition_kind: "restoration-baseline", methodology_version: "9.1" }),
    ])));
    expect(nonBoundary.history).toHaveLength(4);
    for (const p of nonBoundary.history) expect(p).not.toHaveProperty("boundaryCause");
  });

  it("isolates malformed V2 and unmatched legacy rows while counting them", async () => {
    const b1 = await readV2(reqV2(v2Db([v9Row({ history_id: "malformed", recorded_at: 200, model: "v8" }), v9Row()])));
    expect([b1.history.length, b1.history[0]?.safetyScoreIdentity.model, b1.history[0]?.boundaryCause, b1.malformedRows, b1.legacyHistory]).toEqual([1, "v9", "unknown", 1, []]);
    const b2 = await readV2(reqV2(v2Db([v9Row()], [], [mkRow({ recorded_at: 100 }), mkRow({ grade: "Z" })])));
    expect([b2.history[0]?.safetyScoreIdentity.model, b2.malformedRows, b2.legacyHistory]).toEqual(["v9", 1, [{ date: 100, grade: "B+", score: 78, prevGrade: "B", prevScore: 74, methodologyVersion: "5.5" }]]);
  });

  it.each([
    ["all V2 malformed", () => [queryRows("FROM safety_score_history_v2", [v9Row({ model: "v8" })])]],
    ["all legacy malformed", () => [matchMarker("safety-score-history-v2:legacy-unmatched", [mkRow({ grade: "Z" })]), queryRows("FROM safety_score_history_v2"), queryRows("cron_runs")]],
  ] as const)("returns 503 on %s and rethrows unrelated D1 errors", async (_title, tables) => {
    await expect(readJsonResponse(await reqV2(mockD1(tables())), 503)).resolves.toMatchObject({ error: "Safety score history is temporarily unavailable" });
    await expect(reqV2(mockD1([{ match: "FROM safety_score_history_v2", rows: [], throwError: new Error("D1_ERROR: internal error") }]))).rejects.toThrow("D1_ERROR");
  });

  it.each([
    ["unknown stablecoin", "?stablecoin=unknown-fixture", 404, "Unknown stablecoin"],
    ["malformed days", "?stablecoin=usdc-circle&days=abc", 400, "Invalid days: must be a number"],
    ["out-of-range days", "?stablecoin=usdc-circle&days=99999", 400, "Invalid days: must be between 1 and 3650"],
  ])("rejects %s before database work", async (_name, query, status, error) => {
    const db = mockD1([]);
    const res = await reqV2(db, query);
    expect(res.status).toBe(status);
    await expect(res.json()).resolves.toEqual({ error });
    expect(db.getHistory()).toEqual([]);
  });

  registerStablecoinParameterContract({ name: "safety score history v2", path: "/api/safety-score-history-v2", invoke: handleSafetyScoreHistoryV2, cases: [{ kind: "missing" }] });
});
