import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as chains from "@shared/lib/chains";
import { PUBLIC_DATASET_STABLECOINS_CACHE_RETRY_BUDGET_MS as RETRY_MS } from "@shared/lib/public-dataset-snapshot-budget";
import { getChainPreview, getPegHealthPreview, readHubSupply } from "@/lib/hub-static-snapshots";
import { PUBLIC_DATASET_CURRENT_DATE, PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import {
  buildSafetyScoresPreview,
  formatSnapshotSafetyScoreLabel,
  getScoresLatestSnapshotRow,
  getSnapshotSafetyAssessment,
  toScoresLatestSnapshotRow,
  toSnapshotSafetyAssessment,
} from "@/lib/safety-grade-snapshot";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { scoreToGrade } from "@shared/types/safety-score-v9-grade";

const buildPreview = (rows: TestRow[], overrides?: Overrides, now = ASSESSED) =>
  buildSafetyScoresPreview(makeDataset(rows, overrides), REGISTRY, now);

afterEach(() => vi.restoreAllMocks());

it("admits same-day supply through cache retries, bounded by now", () => {
  const asOfISO = "2026-10-22T08:00:00Z";
  const start = Date.parse(asOfISO) / 1000;
  const end = start + RETRY_MS / 1000;
  const read = (supplyObservedAt: number) => readHubSupply({
    _meta: { asOfISO, endpoint: "top-stablecoins", rowCount: 1 },
    rows: [{ id: "usdt-tether", circulatingUsd: 1, supplyUnavailableReason: null, chains: "", chainCount: 0,
      supplyProvenance: { supplySource: null, supplyObservedAt, supplyChainGuard: null } }],
  });
  expect(read(end)?.ranked[0].supplyUsd).toBe(1);
  for (const at of [start - 86400, end + 1, 0, -1]) expect(read(at)).toBeNull();
  vi.spyOn(Date, "now").mockReturnValue(start * 1000);
  expect(read(start + 1)).toBeNull();
});

it("excludes inactive networks from the chain preview", () => {
  vi.spyOn(chains, "getActiveChainIds").mockReturnValue(["ethereum"]);
  expect(getChainPreview()).toMatchObject({ count: 1, rows: [{ id: "ethereum" }] });
});

it("only shows Calm for a matching, measured DEWS score", () => {
  const scores = PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"];
  for (const dewsScore of [undefined, null, NaN, -1, 98, 101, 0]) {
    const dewsComputedAt = Date.parse(scores._meta.asOfISO) / 1000 + 540;
    const rows = scores.rows.map((row) => ({ ...row, dewsScore, dewsBand: "CALM", dewsComputedAt }));
    const { dews } = getPegHealthPreview({ ...scores, rows })!.rows[0];
    if (dewsScore === 0) expect(dews?.label).toBe("Calm");
    else expect(dews).toBeNull();
  }
});

describe("toSnapshotSafetyAssessment", () => {
  it.each([
    ["A+", 95, "safe"], ["B-", 62, "safe"], ["C", 48, "neutral"], ["D", 30, "risky"], ["F", 10, "risky"],
  ] as const)("maps %s to the shared risk bucket", (grade, score, bucket) => {
    expect(toSnapshotSafetyAssessment(grade, score)).toEqual({ grade, score, bucket });
  });

  it("drops unrated or malformed rows and non-finite scores", () => {
    for (const grade of [null, "NR", "Z"]) expect(toSnapshotSafetyAssessment(grade, 50)).toBeNull();
    for (const score of ["62", NaN]) {
      expect(toSnapshotSafetyAssessment("B", score)).toEqual({ grade: "B", score: null, bucket: "safe" });
    }
  });
});

describe("getSnapshotSafetyAssessment", () => {
  it("indexes the committed scores-latest mirror by stablecoin id", () => {
    const usdt = getSnapshotSafetyAssessment("usdt-tether");
    expect(usdt).not.toBeNull();
    expect(["safe", "neutral", "risky"]).toContain(usdt!.bucket);
    expect(getSnapshotSafetyAssessment("not-a-coin")).toBeNull();
    expect(getSnapshotSafetyAssessment("buidl-blackrock")).toBeNull();
    expect(formatSnapshotSafetyScoreLabel("buidl-blackrock")).toBeNull();
  });
});

describe("toScoresLatestSnapshotRow", () => {
  const AS_OF = "2026-10-22T08:00:50.000Z";

  it("projects a dated row, keeping unavailable values null rather than zero", () => {
    expect(toScoresLatestSnapshotRow({
      safetyGrade: "A-", safetyScore: 81, dewsScore: 17, dewsBand: "WATCH", liquidityScore: null,
    }, AS_OF)).toEqual({
      grade: "A-", score: 81, dewsScore: 17, dewsBand: "WATCH", liquidityScore: null, asOfMs: Date.parse(AS_OF),
    });
    expect(toScoresLatestSnapshotRow({
      safetyGrade: "B+", safetyScore: 81, safetyDisplay: { provisional: true, gradeHold: { rawGrade: "A-", heldFromGenerationId: "g" } },
    }, AS_OF)).toMatchObject({ grade: "B+", provisional: true, gradeHoldRawGrade: "A-" });
    expect(toScoresLatestSnapshotRow({ safetyGrade: "NR", liquidityScore: 0 }, AS_OF)).toMatchObject({
      grade: null, score: null, liquidityScore: 0,
    });
  });

  it("refuses undated rows, malformed bands and rows with nothing to show", () => {
    expect(toScoresLatestSnapshotRow({ safetyGrade: "A" }, undefined)).toBeNull();
    expect(toScoresLatestSnapshotRow({ safetyGrade: "A" }, "not-a-date")).toBeNull();
    expect(toScoresLatestSnapshotRow({ safetyGrade: "NR", dewsBand: "PANIC" }, AS_OF)).toBeNull();
  });

  it("indexes the committed mirror with its dataset clock", () => {
    const usdt = getScoresLatestSnapshotRow("usdt-tether");
    expect(usdt?.asOfMs).toBeGreaterThan(0);
    expect(usdt?.grade).toBe(getSnapshotSafetyAssessment("usdt-tether")?.grade);
    expect(getScoresLatestSnapshotRow("not-a-coin")).toBeNull();
  });
});

describe("formatSnapshotSafetyScoreLabel", () => {
  it("dates the release grade and score, and returns null for unrated ids", () => {
    const usdt = getSnapshotSafetyAssessment("usdt-tether")!;
    const score = usdt.score !== null ? ` (${usdt.score}/100)` : "";
    expect(formatSnapshotSafetyScoreLabel("usdt-tether"))
      .toBe(`Safety Score ${usdt.grade}${score} as of ${PUBLIC_DATASET_CURRENT_DATE}`);
    expect(formatSnapshotSafetyScoreLabel("not-a-coin")).toBeNull();
  });
});

describe("production scores-latest freshness assertion", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-17T12:00:00Z"));
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PHAROS_PAGES_REPLAY", "");
  });

  afterEach(() => {
    vi.doUnmock("@/lib/datasets/public-dataset-current");
    vi.resetModules();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["2026-10-17", "", true], ["2026-10-15", "", true],
    ["2026-10-14", "", false], ["2026-10-14", "0", false],
    ["2026-10-14", "true", false], ["2026-10-14", "1", true],
    ["2026-10-18", "", false], ["2026-10-18", "1", false],
    ["invalid", "", false], ["invalid", "1", false],
  ] as const)("date=%s replay=%s allowed=%s", async (date, replay, allowed) => {
    vi.stubEnv("PHAROS_PAGES_REPLAY", replay);
    vi.doMock("@/lib/datasets/public-dataset-current", () => ({
      PUBLIC_DATASET_CURRENT_DATE: date,
      PUBLIC_DATASET_MAX_AGE_DAYS: 2,
      PUBLIC_DATASET_CURRENT_EXPORTS: { "scores-latest": { rows: [] } },
    }));
    const snapshotModule = import("@/lib/safety-grade-snapshot");
    if (allowed) await expect(snapshotModule).resolves.toHaveProperty("getSnapshotSafetyAssessment");
    else await expect(snapshotModule).rejects.toThrow("Public scores-latest mirror is stale");
  });
});

const PREVIEW_IDENTITY = {
  model: "v9" as const,
  schemaVersion: 1 as const,
  methodologyVersion: "10.34",
  evaluationBuildDigest: "a".repeat(64),
  baseInputGenerationId: `report-cards-input:v1:${"b".repeat(64)}`,
  publicationGenerationId: "v9-publication-1",
  policyId: "safety-score-v9",
  policyDigest: "c".repeat(64),
};
const SNAPSHOT_DATE = "2026-10-27";
const PUBLISHED = Date.parse("2026-10-27T08:00:00Z") / 1000;
const ASSESSED = Date.parse("2026-10-28T12:00:00Z") / 1000;
const REGISTRY = [
  { id: "asset-a", name: "Asset A", symbol: "AAA" },
  { id: "asset-b", name: "Asset B", symbol: "BBB" },
  { id: "asset-c", name: "Asset C", symbol: "CCC" },
];

interface TestRow {
  stablecoinId: string;
  safetyScore?: number | null;
  safetyGrade?: string | null;
  ratingStatus?: "rated" | "not-rated" | "pipeline-gap" | null;
  safetyDisplay?: Record<string, unknown> | null;
}

function completenessFor(rows: readonly TestRow[]) {
  const cardRows = rows.filter((row) => row.ratingStatus != null);
  const ids = (status: TestRow["ratingStatus"]) => cardRows.filter(r => r.ratingStatus === status).map(r => r.stablecoinId).sort();
  const notRatedIds = ids("not-rated");
  const pipelineGapIds = ids("pipeline-gap");
  return {
    expectedCount: cardRows.length,
    ratedCount: ids("rated").length,
    notRatedCount: notRatedIds.length,
    notRatedIds,
    pipelineGapCount: pipelineGapIds.length,
    pipelineGapIds,
  };
}

type Overrides = {
  snapshotDate?: string;
  publishedAtSec?: number;
  completeness?: Record<string, unknown>;
  safety?: null;
  methodologyLabel?: string;
  displayProjection?: unknown;
};

function makeProjection(rows: readonly TestRow[], overrides: Overrides = {}) {
  const publishedAtSec = overrides.publishedAtSec ?? PUBLISHED;
  const snapshotDate = overrides.snapshotDate ?? SNAPSHOT_DATE;
  return {
    version: 1 as const,
    snapshotDate,
    capturedAtSec: publishedAtSec + 300,
    sourceSnapshotPath: `/api/snapshots/${snapshotDate}.json`,
    safety: overrides.safety === null ? null : {
      identity: PREVIEW_IDENTITY,
      asOfSec: publishedAtSec - 60,
      publishedAtSec,
      sourceGenerations: { reportCards: "source-1" },
      publicationHealth: {
        schemaVersion: 2,
        status: "current",
        acceptedPublicationGenerationId: PREVIEW_IDENTITY.publicationGenerationId,
        acceptedAtSec: publishedAtSec,
        attemptedAtSec: publishedAtSec,
        heldSinceSec: null,
        reasons: [],
      },
      completeness: overrides.completeness ?? completenessFor(rows),
    },
    safetyUnavailableReason: null,
  };
}

function makeDataset(rows: readonly TestRow[], overrides: Overrides = {}) {
  const publishedAtSec = overrides.publishedAtSec ?? PUBLISHED;
  return {
    _meta: {
      methodologyLabel: overrides.methodologyLabel ?? "safety-score v10.34 | dews v6.38 | liquidity v6.98",
      asOfISO: new Date(publishedAtSec * 1000).toISOString(),
      displayProjection: overrides.displayProjection ?? makeProjection(rows, overrides),
    },
    rows,
  };
}

function ratedRow(id: string, score: number, grade: string, extra: Partial<TestRow> = {}): TestRow {
  return {
    stablecoinId: id,
    safetyScore: score,
    safetyGrade: grade,
    ratingStatus: "rated",
    safetyDisplay: { nrReasons: [], reasonCodes: [], partialEvidence: null },
    ...extra,
  };
}

describe("buildSafetyScoresPreview", () => {
  it("ranks 50 and reports full counts", () => {
    const rows = Array.from({ length: 52 }, (_, index) =>
      ratedRow(`asset-${String(index).padStart(2, "0")}`, 90 - index, scoreToGrade(90 - index)));
    const registry = rows.map(({ stablecoinId: id }) => ({ id, name: id, symbol: id }));
    const preview = buildSafetyScoresPreview(makeDataset(rows), registry, ASSESSED)!;

    expect(preview.kind).toBe("safety-grade-preview");
    expect(preview.shownCount).toBe(50);
    expect(preview.eligibleRatedCount).toBe(52);
    expect(preview.rows).toHaveLength(50);
    expect(preview.rows[0]).toMatchObject({ id: "asset-00", grade: "A+", score: 90 });
    expect(preview.publicationCompleteness).toEqual({
      expectedCount: 52,
      ratedCount: 52,
      notRatedCount: 0,
      pipelineGapCount: 0,
    });
    expect(preview.publishedAtSec).toBe(PUBLISHED);
    expect(preview.expiresAtSec).toBe(Date.parse("2026-10-30T00:00:00Z") / 1000);
  });

  it("breaks equal scores by code-unit id rather than registry order", () => {
    const rows = [
      ratedRow("asset-b", 80, "A-"),
      ratedRow("asset-a", 80, "A-"),
      ratedRow("asset-c", 70, "B"),
    ];
    const preview = buildPreview(rows)!;
    expect(preview.rows.map((row) => row.id)).toEqual(["asset-a", "asset-b", "asset-c"]);
  });

  it("ranks zero but skips NR and gaps", () => {
    const rows = [
      ratedRow("asset-a", 0, "F"),
      { stablecoinId: "asset-b", safetyScore: null, safetyGrade: "NR", ratingStatus: "not-rated" as const },
      { stablecoinId: "asset-c", safetyScore: null, safetyGrade: null, ratingStatus: "pipeline-gap" as const },
    ];
    const preview = buildPreview(rows)!;
    expect(preview.rows).toEqual([expect.objectContaining({ id: "asset-a", score: 0, grade: "F" })]);
    expect(preview.eligibleRatedCount).toBe(1);
    expect(preview.publicationCompleteness).toMatchObject({ ratedCount: 1, notRatedCount: 1, pipelineGapCount: 1 });
  });

  it("filters inactive ids and invalid grades after counting", () => {
    const rows = [
      ratedRow("asset-a", 85, "A"),
      ratedRow("delisted-coin", 84, "A"),
      ratedRow("asset-b", 83, "B+"),
      ratedRow("asset-c", 82, "A-"),
    ];
    const preview = buildPreview(rows)!;
    expect(preview.rows.map((row) => row.id)).toEqual(["asset-a", "asset-c"]);
    expect(preview.eligibleRatedCount).toBe(2);
    expect(preview.publicationCompleteness.ratedCount).toBe(4);
  });

  it("rejects inconsistent grade holds", () => {
    const rows = ["A", "B+"].map((rawGrade, i) => ratedRow(REGISTRY[i].id, 84, "A-", {
      safetyDisplay: {
        nrReasons: [], reasonCodes: [], partialEvidence: null,
        gradeHold: { rawGrade, heldFromGenerationId: "v9-publication-prior" },
      },
    }));
    const preview = buildPreview(rows)!;
    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0]).toMatchObject({ id: "asset-a", grade: "A-", gradeHoldRawGrade: "A" });
    expect(preview.eligibleRatedCount).toBe(1);
  });

  it("rejects legacy, missing or mismatched metadata", () => {
    const rows = [ratedRow("asset-a", 85, "A")];
    expect(buildPreview(rows, { safety: null })).toBeNull();
    expect(buildSafetyScoresPreview({ _meta: {}, rows }, REGISTRY, ASSESSED)).toBeNull();
    expect(buildPreview(rows, { methodologyLabel: "safety-score v9.0 | dews v6.38" })).toBeNull();
  });

  it("waives only retention in replay", () => {
    const rows = [ratedRow("asset-a", 85, "A")];
    const expiry = Date.parse("2026-10-30T00:00:00Z") / 1000;
    expect(buildPreview(rows, {}, expiry - 60)).not.toBeNull();
    expect(buildPreview(rows, {}, expiry)).toBeNull();
    expect(buildPreview(rows, { snapshotDate: "2026-10-29" })).toBeNull();
    expect(buildPreview(rows, { publishedAtSec: ASSESSED + 1 })).toBeNull();
    vi.stubEnv("PHAROS_PAGES_REPLAY", "1");
    try {
      const replay = Date.parse("2026-11-05T00:00:00Z") / 1000;
      expect(buildPreview(rows, {}, replay)).not.toBeNull();
      expect(buildPreview(rows, { snapshotDate: "2026-11-06" }, replay)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects mismatched completeness", () => {
    const rows = [ratedRow("asset-a", 85, "A")];
    expect(buildPreview(rows, { completeness: { ...completenessFor(rows), ratedCount: 2 } })).toBeNull();
  });

  it("rejects NR and pipeline-gap rows that carry rated values", () => {
    const rated = ratedRow("asset-a", 85, "A");
    const invalid = { stablecoinId: "asset-b", safetyGrade: "NR" };
    expect(buildPreview([rated, { ...invalid, safetyScore: 50, ratingStatus: "not-rated" }])).toBeNull();
    expect(buildPreview([rated, { ...invalid, safetyScore: null, ratingStatus: "pipeline-gap" }])).toBeNull();
  });

  it("returns null when no rated row belongs to the active registry", () => {
    const rows = [ratedRow("delisted-coin", 85, "A")];
    expect(buildPreview(rows)).toBeNull();
  });

  it("rejects a missing display projection", () => {
    const usdt = buildSafetyScoresPreview(
      { rows: [{ stablecoinId: "usdt-tether", safetyScore: 80, safetyGrade: "A-", ratingStatus: "rated" }] },
      ACTIVE_STABLECOINS,
      ASSESSED,
    );
    expect(usdt).toBeNull();
  });

  it("admits v1 and v2, rejects unknown versions", () => {
    const rows = [ratedRow("asset-a", 85, scoreToGrade(85))];
    const admitted = { eligibleRatedCount: 1, rows: [{ id: "asset-a" }] };
    const base = makeProjection(rows);
    const v2 = {
      ...base,
      version: 2,
      openEvidence: { semantics: "open-question-v1", totals: { questions: 2, open: 1, issuer: 1, documentation: 0, obligations: 3 } },
      openEvidenceUnavailableReason: null,
    };
    const preview = (displayProjection: unknown) => buildPreview(rows, { displayProjection });

    expect(buildPreview(rows)).toMatchObject(admitted);
    expect(preview(v2)).toMatchObject(admitted);
    expect(preview({ ...v2, pegScoreUnavailableReason: "source-snapshot-omits-peg-score" })).toMatchObject(admitted);
    expect(preview({ ...base, version: 3 })).toBeNull();
  });
});
