import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeReportCardsV9Response,
  makeWorkerV9Card,
  makeWorkerReportCardsV9Response,
} from "../../test-helpers/report-cards-v9";
import type { ActiveSafetyScoreIndex } from "../safety-score-index";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "../safety-score-v9/consumer-freshness";

vi.mock("../safety-score-index", () => ({
  loadActiveSafetyScoreIndex: mockLoadActiveSafetyScoreSource,
}));

const mockLoadActiveSafetyScoreSource = vi.fn();

const { computeSafetyScoresSnapshot } = await import("../safety-scores");

describe("canonical published safety scores", () => {
  beforeEach(() => mockLoadActiveSafetyScoreSource.mockReset());

  it("projects the current V9 publication into the downstream score map", async () => {
    const snapshot = makeReportCardsV9Response({
      cards: [
        makeWorkerV9Card({ id: "rated", score: 80, grade: "A-" }),
        makeWorkerV9Card({ id: "zero", score: 0, grade: "F" }),
        makeWorkerV9Card({ id: "unrated", score: null, grade: "NR" }),
        makeWorkerV9Card({ id: "pipeline-gap", score: null, grade: null, ratingStatus: "pipeline-gap" }),
      ],
    });
    mockLoadActiveSafetyScoreSource.mockResolvedValue({
      kind: "v9",
      snapshot,
    });

    const result = await computeSafetyScoresSnapshot({} as D1Database);

    expect(result).toMatchObject({
      kind: "ok",
      source: "safety-score-v9-publication",
      safetyScoreIdentity: snapshot.safetyScoreIdentity,
      coveredCount: 2,
      trackedCount: 4,
      coverageRatio: 1 / 2,
    });
    expect([...result.scores]).toEqual([
      ["rated", { score: 80, grade: "A-" }],
      ["zero", { score: 0, grade: "F" }],
    ]);
  });

  it("keeps the accepted score map while publication is held", async () => {
    const current = makeReportCardsV9Response({
      cards: [
        makeWorkerV9Card({ id: "rated", score: 80, grade: "A-" }),
        makeWorkerV9Card({ id: "unrated", score: null, grade: "NR" }),
      ],
    });
    const heldSnapshot = makeReportCardsV9Response({
      cards: [
        makeWorkerV9Card({ id: "rated", score: 80, grade: "A-" }),
        makeWorkerV9Card({ id: "unrated", score: null, grade: "NR" }),
      ],
      publicationHealth: {
        ...current.publicationHealth,
        status: "held",
        attemptedAtSec: current.updatedAt + 1_800,
        heldSinceSec: current.updatedAt + 1_800,
        reasons: [{ code: "dex-stale" }],
      },
    });
    mockLoadActiveSafetyScoreSource.mockResolvedValue({
      kind: "held",
      reason: "v9-publication-held",
      detail:
        "Canonical Safety Score V9 ratings are held at the last verified snapshot",
      snapshot: heldSnapshot,
    });

    const result = await computeSafetyScoresSnapshot({} as D1Database);

    // A hold rejects the newest attempt; the accepted ratings stay served, so a
    // consumer that can use the accepted generation still receives its map.
    expect(result.kind).toBe("degraded");
    expect(result.reason).toBe("v9-publication-held");
    expect(result.safetyScoreIdentity).toEqual(heldSnapshot.safetyScoreIdentity);
    expect(result.coveredCount).toBe(1);
    expect(result.trackedCount).toBe(2);
    expect(result.coverageRatio).toBe(0.5);
    expect([...result.scores]).toEqual([["rated", { score: 80, grade: "A-" }]]);
  });

  it("reports measured zero coverage when an accepted publication has no rated cards", async () => {
    const snapshot = makeReportCardsV9Response({
      cards: [
        makeWorkerV9Card({ id: "unrated", score: null, grade: "NR" }),
        makeWorkerV9Card({ id: "pipeline-gap", score: null, grade: null, ratingStatus: "pipeline-gap" }),
      ],
    });
    mockLoadActiveSafetyScoreSource.mockResolvedValue({ kind: "v9", snapshot });

    expect(await computeSafetyScoresSnapshot({} as D1Database)).toMatchObject({
      kind: "ok", scores: new Map(), coveredCount: 0, trackedCount: 2, coverageRatio: 0,
      safetyScoreIdentity: snapshot.safetyScoreIdentity, publishedAt: snapshot.updatedAt,
    });
  });

  it("returns no scores or publication identity when the source errors", async () => {
    mockLoadActiveSafetyScoreSource.mockResolvedValue({ kind: "error", reason: "unavailable" });
    const result = await computeSafetyScoresSnapshot({} as D1Database);
    expect(result).toMatchObject({
      kind: "degraded", reason: "unavailable", scores: new Map(),
      coveredCount: 0, trackedCount: null, coverageRatio: null,
      safetyScoreIdentity: null, publicationGenerationId: null,
      methodologyVersion: null, publishedAt: null,
    });
  });
});

const {
  checkDigestSafetyContextForDelivery,
  digestSafetyContextFromPersistedInput,
  digestSafetyContextFromSource,
  extractAuthoredDigestSafetyCoins,
  findDigestSafetyClaimMarkers,
  findUnboundDigestSafetyClaimMarkers,
} = await import("../digest-safety-context");

const identity = {
  model: "v9" as const,
  schemaVersion: 1 as const,
  methodologyVersion: "9.0",
  policyId: "safety-score-v9",
  policyDigest: "a".repeat(64),
  evaluationBuildDigest: "b".repeat(64),
  baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`,
  publicationGenerationId: "report-cards:v9:1",
};
const authored = {
  status: "available" as const,
  expectedModel: "v9" as const,
  identity,
  publishedAt: 100,
  reason: null,
};

function activeV9(
  overrides: Partial<typeof identity> = {},
): Extract<ActiveSafetyScoreIndex, { kind: "v9" }> {
  const activeIdentity = { ...identity, ...overrides };
  return {
    kind: "v9",
    snapshot: makeWorkerReportCardsV9Response({
      safetyScoreIdentity: activeIdentity,
      updatedAt: 110,
    }),
  };
}

describe("digest Safety Score delivery context", () => {
  beforeEach(() => {
    mockLoadActiveSafetyScoreSource.mockReset().mockResolvedValue(activeV9());
  });

  it("allows only the exact authored publication generation", async () => {
    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, authored, undefined, 200),
    ).resolves.toEqual({ kind: "ok" });

    mockLoadActiveSafetyScoreSource.mockResolvedValueOnce(
      activeV9({ publicationGenerationId: "report-cards:v9:2" }),
    );
    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, authored),
    ).resolves.toEqual({ kind: "stale", reason: "identity-mismatch" });
  });

  it.each(["not-rated", "pipeline-gap"] as const)("admits a transition to NR with status %s", async (ratingStatus) => {
    const current = activeV9();
    current.snapshot.cards = [makeWorkerV9Card({ id: "coin", grade: "NR", ratingStatus, score: null })];
    mockLoadActiveSafetyScoreSource.mockResolvedValue(current);
    const { coins } = extractAuthoredDigestSafetyCoins({
      gradeTransitions: [{ stablecoinId: "coin", symbol: "COIN", toGrade: "NR" }],
    });
    expect(coins).toHaveLength(1);
    await expect(checkDigestSafetyContextForDelivery({} as D1Database, authored, undefined, 200, 110, coins))
      .resolves.toEqual({ kind: "ok" });
    current.snapshot.cards = [makeWorkerV9Card({ id: "coin", grade: "B", score: 70 })];
    await expect(checkDigestSafetyContextForDelivery({} as D1Database, authored, undefined, 200, 110, coins))
      .resolves.toMatchObject({ kind: "stale" });
  });

  it("expires an exact-identity delivery once the accepted publication leaves the consumer budget", async () => {
    const boundary = 110 + SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC;
    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, authored, undefined, boundary),
    ).resolves.toEqual({ kind: "ok" });
    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, authored, undefined, boundary + 1),
    ).resolves.toEqual({ kind: "unavailable", reason: "v9-snapshot-stale" });
    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, authored, undefined, 109),
    ).resolves.toEqual({ kind: "unavailable", reason: "v9-snapshot-stale" });
  });

  it("binds authored context only to an accepted publication inside the consumer budget", () => {
    const boundary = 110 + SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC;
    expect(digestSafetyContextFromSource(activeV9(), boundary)).toMatchObject({
      status: "available", identity, publishedAt: 110, reason: null,
    });
    for (const nowSec of [boundary + 1, 109, Number.NaN]) {
      expect(digestSafetyContextFromSource(activeV9(), nowSec)).toEqual({
        status: "unavailable", expectedModel: "v9", identity: null, publishedAt: null, reason: "v9-snapshot-stale",
      });
    }
    const held = activeV9();
    expect(digestSafetyContextFromSource({
      kind: "held", reason: "v9-publication-held", detail: "held", snapshot: held.snapshot,
    }, 110)).toMatchObject({ status: "unavailable", reason: "v9-publication-held" });
  });

  it("defers delivery while the activated V9 identity is unavailable", async () => {
    mockLoadActiveSafetyScoreSource.mockResolvedValueOnce({
      kind: "error",
      reason: "v9-snapshot-unavailable",
      detail: "marker and snapshot disagree",
      snapshot: null,
    } satisfies ActiveSafetyScoreIndex);

    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, authored),
    ).resolves.toEqual({ kind: "unavailable", reason: "v9-snapshot-unavailable" });
  });

  it("allows a safety-free degraded digest but rejects a legacy unbound edition", async () => {
    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, {
        status: "unavailable",
        expectedModel: "v9",
        identity: null,
        publishedAt: null,
        reason: "v9-snapshot-unavailable",
      }),
    ).resolves.toEqual({ kind: "ok" });
    await expect(
      checkDigestSafetyContextForDelivery({} as D1Database, {
        status: "unavailable",
        expectedModel: "v8",
        identity: null,
        publishedAt: null,
        reason: "legacy-unbound",
      }),
    ).resolves.toEqual({ kind: "stale", reason: "legacy-unbound" });
    expect(mockLoadActiveSafetyScoreSource).not.toHaveBeenCalled();
  });

  it("detects report-card claims only when copy has no identified publication", () => {
    const copy = {
      title: "USDT Holds Its A Grade",
      text: "The Safety Score remains firm.",
      extended: "USDT's report card still has a binding cap.",
    };

    expect(findUnboundDigestSafetyClaimMarkers({
      status: "unavailable",
      expectedModel: "v9",
      identity: null,
      publishedAt: null,
      reason: "v9-snapshot-unavailable",
    }, copy)).toEqual([
      "safety-score",
      "report-card",
      "grade-language",
      "binding-cap",
    ]);
    expect(findUnboundDigestSafetyClaimMarkers(authored, copy)).toEqual([]);
    expect(findUnboundDigestSafetyClaimMarkers(undefined, {
      text: "Capital moved into safe havens while PSI held.",
    })).toEqual([]);
  });

  it("detects signed and transferred grade claims in symbol copy", () => {
    // A sign is a non-word character, so the grade cannot be anchored with \b;
    // A+/A- and bare A are ordinary published grades.
    expect(findDigestSafetyClaimMarkers({ text: "USDT remains at A- while USDC holds an A+" }))
      .toContain("symbol-grade");
    expect(findDigestSafetyClaimMarkers({ text: "sUSD1+ remains at B-." })).toContain("symbol-grade");
    expect(findDigestSafetyClaimMarkers({ text: "nonUSDC is A." })).toEqual([]);
    expect(findDigestSafetyClaimMarkers({ text: "USDC slipped to B+." })).toContain("symbol-grade");
    expect(findDigestSafetyClaimMarkers({ text: "USDC\u00a0is\u00a0at\u00a0A-." })).toContain("symbol-grade");
    expect(findDigestSafetyClaimMarkers({ text: "USDT fell from A to B." })).toContain("symbol-grade");
    expect(findUnboundDigestSafetyClaimMarkers({
      status: "unavailable", expectedModel: "v9", identity: null, publishedAt: null,
      reason: "v9-snapshot-unavailable",
    }, { title: "Tier check", text: "USDT remains at A- while USDC holds an A+" }))
      .toContain("symbol-grade");
  });

  it("recovers full identity from pre-context V8 digest provenance", () => {
    const v8Identity = {
      model: "v8" as const,
      schemaVersion: 1 as const,
      methodologyVersion: "8.17",
      evaluationBuildDigest: "d".repeat(64),
      baseInputGenerationId: `report-cards-input:v1:${"e".repeat(64)}`,
      publicationGenerationId: "report-cards:v8:1",
    };

    expect(digestSafetyContextFromPersistedInput({
      safetyScores: {
        provenance: { ...v8Identity, publishedAt: 90 },
      },
    })).toEqual({
      status: "available",
      expectedModel: "v8",
      identity: v8Identity,
      publishedAt: 90,
      reason: null,
    });
  });
});
