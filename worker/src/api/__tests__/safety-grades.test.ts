import { expectHeaders } from "./p4-route-response.test-support";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPublicApiAccess } from "@shared/lib/api-endpoints/validation";
import { getListingClass } from "@shared/lib/stablecoins/listing-governance";
import { SafetyGradesResponseSchema } from "@shared/types/report-cards-v9";
import { makeReportCardsV9Response } from "../../test-helpers/report-cards-v9";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "../../lib/safety-score-v9/consumer-freshness";

const mockLoadActiveSafetyScoreSource = vi.fn();

vi.mock("../../lib/safety-score-index", () => ({
  loadActiveSafetyScoreIndex: mockLoadActiveSafetyScoreSource,
}));

const { handleSafetyGrades } = await import("../safety-grades");
const { getRouteMatch } = await import("../../routes/registry");

describe("handleSafetyGrades", () => {
  beforeEach(() => mockLoadActiveSafetyScoreSource.mockReset());
  afterEach(() => vi.useRealTimers());

  it("keeps pipeline-gap null grades separate from NR and preserves partial rated evidence", async () => {
    const base = makeReportCardsV9Response();
    const partial = { reasonCode: "partial-evidence-pipeline-gap" as const, excludedPillars: ["exit" as const], causes: ["A" as const] };
    const cards = [
      { id: "partial", score: 90, grade: "A" as const, ratingStatus: "rated" as const, partialEvidence: partial },
      { id: "gap", score: null, grade: null, ratingStatus: "pipeline-gap" as const,
        partialEvidence: { ...partial, excludedPillars: ["backing" as const, "exit" as const] } },
      { id: "nr", score: null, grade: "NR" as const, ratingStatus: "not-rated" as const, partialEvidence: null },
    ];
    mockLoadActiveSafetyScoreSource.mockResolvedValue({ kind: "v9", snapshot: {
      ...base, cards: [...cards, { id: "buidl-blackrock", score: 75, grade: "B+" as const, ratingStatus: "rated" as const, partialEvidence: null }],
    } });
    const body = SafetyGradesResponseSchema.parse(await (await handleSafetyGrades(mockD1([]))).json());
    expect(body.schemaVersion).toBe(1);
    expect(body.grades).toEqual([
      ...cards.map((c) => ({ ...c, listingClass: null })),
      { id: "buidl-blackrock", score: null, grade: "NR", ratingStatus: "not-rated", notRatedReason: "tokenized-fund-not-graded", partialEvidence: null, listingClass: "tokenized-fund" },
    ]);
  });

  it("serves a grade-only projection of the current V9 publication without a key", async () => {
    const snapshot = makeReportCardsV9Response();
    mockLoadActiveSafetyScoreSource.mockResolvedValue({ kind: "v9", snapshot: {
      ...snapshot, cards: snapshot.cards.map(({ id, score, grade, ratingStatus, partialEvidence }) => ({ id, score, grade, ratingStatus, partialEvidence })),
    } });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(snapshot.updatedAt * 1000);

    const response = await handleSafetyGrades(mockD1([]));

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Safety-Score-Status")).toBe("current");
    const body = SafetyGradesResponseSchema.parse(await response.json());
    expect(body.methodologyVersion).toBe(snapshot.methodology.version);
    expect(body.grades).toEqual(
      snapshot.cards.map(({ id, score, grade, ratingStatus, partialEvidence }) => ({ id, score, grade, ratingStatus, partialEvidence, listingClass: getListingClass(id) })),
    );
    expect(getRouteMatch("/api/safety-grades")?.endpoint?.key).toBe("safety-grades");
    expect(getPublicApiAccess("/api/safety-grades")).toBe("exempt");
  });

  it("reports current through the consumer budget and stale, uncached, once it is exceeded", async () => {
    const snapshot = makeReportCardsV9Response();
    mockLoadActiveSafetyScoreSource.mockResolvedValue({ kind: "v9", snapshot });
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = async (age: number) => {
      vi.setSystemTime((snapshot.updatedAt + age) * 1000);
      return handleSafetyGrades(mockD1([]));
    };

    const early = await at(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC - 600);
    expectHeaders(early, {
      "X-Safety-Score-Status": "current",
      "X-Safety-Score-Freshness-Budget": String(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC),
      "X-Safety-Score-Generation": snapshot.safetyScoreIdentity.publicationGenerationId,
    });
    // A cacheable current copy may not outlive the budget, SWR included.
    expect(early.headers.get("Cache-Control")).toBe("public, s-maxage=300, max-age=60");
    const nearBoundary = await at(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC - 100);
    expect(nearBoundary.headers.get("Cache-Control")).toBe("public, s-maxage=100, max-age=60");

    const boundary = await at(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC);
    expectHeaders(boundary, {
      "X-Safety-Score-Status": "current",
      "Cache-Control": "no-store",
    });

    const stale = await at(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC + 1);
    expect(stale.status).toBe(200);
    expectHeaders(stale, {
      "X-Safety-Score-Status": "stale",
      "Cache-Control": "no-store",
      "ETag": null,
    });
    expect(stale.headers.get("Warning")).toContain(`fresh budget ${SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC}s`);
    expectHeaders(stale, {
      "X-Data-Freshness": "stale",
      "X-Data-Freshness-Reason": "safety-score-publication-age",
    });
    await expect(stale.json()).resolves.toMatchObject({ publicationStatus: "current", updatedAt: snapshot.updatedAt });
  });

  it.each([1, 60])("reports a publication %ss in the future as generically stale too", async (skew) => {
    const snapshot = makeReportCardsV9Response();
    mockLoadActiveSafetyScoreSource.mockResolvedValue({ kind: "v9", snapshot });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((snapshot.updatedAt - skew) * 1000);

    const response = await handleSafetyGrades(mockD1([]));

    expectHeaders(response, {
      "X-Safety-Score-Status": "stale",
      "X-Data-Freshness": "stale",
      "X-Data-Freshness-Reason": "future-timestamp",
    });
    expect(response.headers.get("Warning")).toMatch(/^110 - .*future-dated/);
    expectHeaders(response, {
      "Cache-Control": "no-store",
      "ETag": null,
    });
  });

  it("serves held publications uncached", async () => {
    const current = makeReportCardsV9Response();
    const snapshot = makeReportCardsV9Response({
      publicationHealth: {
        ...current.publicationHealth,
        status: "held",
        attemptedAtSec: current.updatedAt + 1_800,
        heldSinceSec: current.updatedAt + 1_800,
        reasons: [{ code: "dex-stale" }],
      },
    });
    mockLoadActiveSafetyScoreSource.mockResolvedValue({ kind: "v9", snapshot });

    const response = await handleSafetyGrades(mockD1([]));

    expect(response.status).toBe(200);
    expectHeaders(response, {
      "X-Safety-Score-Status": "held",
      "Cache-Control": "no-store",
    });
    await expect(response.json()).resolves.toMatchObject({ publicationStatus: "held" });
  });

  it("fails closed when the publication is unavailable", async () => {
    mockLoadActiveSafetyScoreSource.mockResolvedValue({
      kind: "error",
      reason: "v9-snapshot-unavailable",
      snapshot: null,
      detail: "Canonical Safety Score V9 publication is unavailable",
    });

    const response = await handleSafetyGrades(mockD1([]));

    expect(response.status).toBe(503);
  });
});
