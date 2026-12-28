import { describe, expect, it } from "vitest";
import type { SafetyScoreV8PublicationIdentity, SafetyScoreV9PublicationIdentity } from "../../types/safety-score-publication";
import { SafetyScoreBoundaryCauseSchema } from "../../types/safety-score-history";
import { classifySafetyScoreBoundaryCause as classifyCause } from "../safety-score-boundary-cause";
import {
  assessSafetyScoreAcceptedEvidence,
  type SafetyScorePublicationIdentityContract as Identity,
  safetyScorePublicationIdentitiesAreComparable as isComparable,
  safetyScorePublicationIdentitiesShareScoringContract as sharesContract,
  safetyScorePublicationIdentitiesMatch as isMatch,
} from "../safety-score-publication";
import { isYieldSafetyFallbackWithinWindow as inYieldWindow, YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC } from "../yield-safety-fallback";

const d = (c: string) => c.repeat(64);
const v8 = (o: Partial<SafetyScoreV8PublicationIdentity> = {}): SafetyScoreV8PublicationIdentity => ({
  model: "v8", schemaVersion: 1, methodologyVersion: "8.17", evaluationBuildDigest: d("a"),
  baseInputGenerationId: `report-cards-input:v1:${d("b")}`, publicationGenerationId: "report-cards:8.17:100", ...o,
});
const v9 = (o: Partial<SafetyScoreV9PublicationIdentity> = {}): SafetyScoreV9PublicationIdentity => ({
  model: "v9", schemaVersion: 1, methodologyVersion: "9.0", policyId: "safety-score-v9", policyDigest: d("c"),
  evaluationBuildDigest: d("d"), baseInputGenerationId: `report-cards-input:v1:${d("e")}`,
  publicationGenerationId: "report-cards:v9:100", ...o,
});

describe("Safety Score publication identity comparisons", () => {
  const matches = (a: Identity, o: Record<string, unknown>) => expect(isMatch(a, { ...a, ...o } as Identity));
  const comparable = (a: Identity, o: Record<string, unknown>) => expect(isComparable(a, { ...a, ...o } as Identity));

  it("enforces exact match, comparability, and scoring-contract rules across v8 and v9", () => {
    const id8 = v8() satisfies Identity, id9 = v9() satisfies Identity;
    expect([isMatch(id8, { ...id8 }), isMatch(id9, { ...id9 }), isMatch(id8, id9), isComparable(id8, id9)]).toEqual([true, true, false, false]);
    matches(id8, { baseInputGenerationId: `report-cards-input:v1:${d("f")}` }).toBe(false);
    matches(id8, { publicationGenerationId: "report-cards:8.17:101" }).toBe(false);
    comparable(id8, { baseInputGenerationId: `report-cards-input:v1:${d("f")}`, publicationGenerationId: "report-cards:8.17:101" }).toBe(true);
    comparable(id8, { evaluationBuildDigest: d("f") }).toBe(false);
    matches(id9, { publicationGenerationId: "report-cards:v9:101" }).toBe(false);
    matches(id9, { policyDigest: d("f") }).toBe(false);
    comparable(id9, { baseInputGenerationId: `report-cards-input:v1:${d("f")}`, publicationGenerationId: "report-cards:v9:101" }).toBe(true);
    comparable(id9, { policyId: "safety-score-v9-other-policy" }).toBe(false);
    const rotated = v9({ evaluationBuildDigest: d("f"), publicationGenerationId: "report-cards:v9:101" });
    expect([isComparable(id9, rotated), sharesContract(id9, rotated), sharesContract(id9, v9({ policyDigest: d("f") })),
      sharesContract(id9, v9({ methodologyVersion: "0.0" })), sharesContract(id8, id9)]).toEqual([false, true, false, false, false]);
    const shaA = "a".repeat(40), shaB = "b".repeat(40);
    expect([
      isMatch(v9({ evaluatorCommitSha: shaA }), v9({ evaluatorCommitSha: shaA })),
      isMatch(v9({ evaluatorCommitSha: shaA }), v9({ evaluatorCommitSha: shaB })),
      isMatch(v9({ evaluatorCommitSha: shaA }), id9),
      isComparable(v9({ evaluatorCommitSha: shaA }), v9({ evaluatorCommitSha: shaB })),
      isComparable(v9({ evaluatorCommitSha: shaA }), id9),
      sharesContract(v9({ evaluatorCommitSha: shaA }), v9({ evaluatorCommitSha: shaB })),
    ]).toEqual([true, false, false, true, true, true]);
  });

  it("classifies every boundary cause across v8 and v9 without making build changes comparable", () => {
    const id8 = v8(), id9 = v9();
    const b8 = v8({ evaluationBuildDigest: d("f"), publicationGenerationId: "report-cards:8.17:101" });
    const b9 = v9({ evaluationBuildDigest: d("f"), publicationGenerationId: "report-cards:v9:101" });
    const cases: Array<[Identity | null, Identity, string]> = [
      [null, id8, "unknown"], [null, id9, "unknown"], [id8, id9, "model"], [id9, id8, "model"],
      [id8, { ...id8, schemaVersion: 2 }, "schema"], [id9, { ...id9, schemaVersion: 2 }, "schema"],
      [id8, v8({ methodologyVersion: "8.18" }), "methodology-version"], [id9, v9({ methodologyVersion: "9.1" }), "methodology-version"],
      [id9, v9({ policyId: "other-policy" }), "policy"], [id9, v9({ policyDigest: d("f") }), "policy"],
      [id8, b8, "evaluator-build"], [id9, b9, "evaluator-build"],
      [id8, v8({ publicationGenerationId: "report-cards:8.17:101" }), "unknown"],
      [id9, v9({ baseInputGenerationId: `report-cards-input:v1:${d("f")}` }), "unknown"],
    ];
    for (const [prev, cur, expected] of cases) expect(classifyCause(prev, cur)).toBe(expected);
    expect(new Set(cases.map(([, , c]) => c))).toEqual(new Set(SafetyScoreBoundaryCauseSchema.options));
    expect([isComparable(id8, b8), isComparable(id9, b9)]).toEqual([false, false]);
  });
});

describe("assessSafetyScoreAcceptedEvidence", () => {
  const now = 1_800_000_000, current = { status: "current", heldSinceSec: null } as const;
  const assess = (acceptedAtSec: number | null | undefined, o: Partial<Parameters<typeof assessSafetyScoreAcceptedEvidence>[0]> = {}) =>
    assessSafetyScoreAcceptedEvidence({ acceptedGenerationId: "report-cards:v9:1", acceptedAtSec, health: current, nowSec: now, maxAgeSec: 7_200, ...o });

  it("enforces caller-owned budget boundaries, fail-closed clocks, skew allowance, and hold reporting", () => {
    expect(assess(now - 7_200)).toMatchObject({ ageSec: 7_200, maxAgeSec: 7_200, withinBudget: true, reason: null });
    expect(assess(now - 7_201)).toMatchObject({ ageSec: 7_201, withinBudget: false, reason: "accepted-evidence-stale" });
    expect([assess(now - 86_400, { maxAgeSec: 86_400 }).withinBudget, assess(now - 86_401, { maxAgeSec: 86_400 }).withinBudget]).toEqual([true, false]);
    expect(assess(null)).toMatchObject({ acceptedAtSec: null, ageSec: null, withinBudget: false, reason: "accepted-evidence-missing" });
    expect(assess(undefined).reason).toBe("accepted-evidence-missing");
    expect(assess(Number.NaN)).toMatchObject({ ageSec: null, withinBudget: false, reason: "accepted-evidence-invalid" });
    expect([assess(Number.POSITIVE_INFINITY).reason, assess(now, { nowSec: Number.NaN }).reason]).toEqual(["accepted-evidence-invalid", "accepted-evidence-invalid"]);
    expect(assess(now + 1)).toMatchObject({ ageSec: null, withinBudget: false, reason: "accepted-evidence-future" });
    expect(assess(now).withinBudget).toBe(true);
    expect(assess(now + 60, { allowedFutureSkewSec: 60 })).toMatchObject({ ageSec: -60, withinBudget: true, reason: null });
    expect(assess(now + 61, { allowedFutureSkewSec: 60 }).reason).toBe("accepted-evidence-future");
    const held = assess(now - 60, { health: { status: "held", heldSinceSec: now - 30 } });
    expect(held).toMatchObject({ acceptedGenerationId: "report-cards:v9:1", withinBudget: true, reason: null, held: true, heldSinceSec: now - 30, ageSec: 60 });
    expect(assess(now - 60)).toMatchObject({ held: false, heldSinceSec: null });
    expect(assess(now - 60, { health: null })).toMatchObject({ held: false, withinBudget: true });
  });

  it("keeps the yield 86400s original-clock window on both clocks", () => {
    expect([YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC, inYieldWindow(now - 86_400, now - 86_400, now), inYieldWindow(now, now - 86_401, now), inYieldWindow(now - 86_401, now, now), inYieldWindow(now + 1, now, now)])
      .toEqual([86_400, true, false, false, false]);
    for (const s of [null, undefined, Number.NaN, now + 1]) expect(inYieldWindow(now, s, now)).toBe(false);
  });
});
