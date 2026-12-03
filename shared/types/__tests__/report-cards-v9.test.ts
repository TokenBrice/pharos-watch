import { describe, expect, it } from "vitest";
import {
  HistoricalResolvedReportCardsV9ResponseSchema,
  ReportCardsV9BrowserResponseSchema,
  REPORT_CARDS_V9_RESPONSE_SCHEMA_VERSION,
} from "../report-cards-v9";
import {
  ReportCardsV9CurrentResponseSchema,
  type ReportCardsV9Response,
} from "../report-cards-v9-current";
import { ReportCardsV9DetailResponseSchema } from "../report-cards-v9-projections";
import { projectV9Detail } from "../../lib/report-cards-v9-projections";
import type { V9OpenEvidence } from "../safety-score-v9-public";
import {
  makeReportCardsV9Card,
  makeReportCardsV9Response,
  makeReportCardsV9ArchivedResponse,
  type ReportCardsV9ResponseFixturePreset,
} from "@shared/test-utils/report-cards-v9";
import {
  ReportCardsV9AcceptedResponseSchema,
  ReportCardsV9ReaderResponseSchema,
  projectReportCardsV9ReaderResponse,
} from "../report-cards-v9-accepted";
import { SAFETY_GRADE_VALUES, ReportCardGradeSchema } from "../report-card-grade";

const preset = {
  safetyScoreIdentity: {
    model: "v9",
    schemaVersion: 1,
    methodologyVersion: "10.36",
    policyId: "safety-score-v9",
    policyDigest: "a".repeat(64),
    evaluationBuildDigest: "b".repeat(64),
    baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`,
    publicationGenerationId: "report-cards:v9:fixture",
  },
  defaultUpdatedAt: 1_000,
  asOfSec: 1_000,
  source: {
    candidateId: "safety-score-v9:fixture",
    factSetDigest: "c".repeat(64),
    resultDigest: "d".repeat(64),
    sourceGenerations: { reportCards: "source-1" },
  },
} satisfies {
  safetyScoreIdentity: ReportCardsV9Response["safetyScoreIdentity"];
  defaultUpdatedAt: number;
  asOfSec: number;
  source: ReportCardsV9Response["source"];
};

const base = makeReportCardsV9Response(preset, makeReportCardsV9Card);

const openEvidence: V9OpenEvidence = {
  semantics: "open-question-v1",
  totals: { questions: 1, open: 1, issuer: 0, documentation: 0, obligations: 2 },
  owners: [{ responsibility: "unresearched", questions: 1, obligations: 2 }],
  reasons: [{ code: "unresolved-control-identity", bucket: "open", questions: 1, obligations: 2 }],
  documentation: { questions: 0, datums: 0, facts: 0, reasons: [] },
  issuer: { questions: 0, assets: 0, oldestReviewedAtSec: null, newestReviewedAtSec: null },
  byCard: [{
    id: "usdc-circle",
    openBucketQuestionsCarried: 1,
    inheritedOpenBucketQuestionsCarried: 0,
    openBucketObligationsCarried: 2,
    documentationObligationsCarried: 0,
  }],
};

describe("report-cards v9 open-evidence envelope", () => {
  it("reads schema 9 live and keeps archived schema-8 rows out of the live reader", () => {
    expect(REPORT_CARDS_V9_RESPONSE_SCHEMA_VERSION).toBe(9);
    const { openEvidence: _evidence, openEvidenceUnavailableReason: _reason, ...report8 } = base;
    const archived = { ...report8, schemaVersion: 8 };
    expect(HistoricalResolvedReportCardsV9ResponseSchema.safeParse(archived).success).toBe(true);
    expect(ReportCardsV9CurrentResponseSchema.safeParse(archived).success).toBe(false);
  });

  it("accepts a live payload without openEvidence so a retained pre-cutover cache renders unavailable", () => {
    expect(ReportCardsV9CurrentResponseSchema.safeParse(base).success).toBe(true);
  });

  it("admits reserve diagnostics only on report9 cards", () => {
    const cards = [{ ...base.cards[0]!, reserveCompositionAdmission: { reasons: ["no-review"] } }];
    const { openEvidence: _block, openEvidenceUnavailableReason: _reason, ...archive } = base;
    expect(HistoricalResolvedReportCardsV9ResponseSchema.safeParse({ ...archive, schemaVersion: 8, cards }).success).toBe(false);
    expect(ReportCardsV9BrowserResponseSchema.safeParse({ ...base, cards }).data?.cards).toEqual(cards);
  });

  it("validates the open-evidence block against the published cards", () => {
    const withEvidence = makeReportCardsV9Response(preset, makeReportCardsV9Card, { openEvidence });
    expect(ReportCardsV9CurrentResponseSchema.safeParse(withEvidence).success).toBe(true);

    const orphaned = structuredClone(openEvidence);
    orphaned.byCard[0]!.id = "usdt-tether";
    expect(ReportCardsV9CurrentResponseSchema.safeParse(
      makeReportCardsV9Response(preset, makeReportCardsV9Card, { openEvidence: orphaned }),
    ).success).toBe(false);

    const overCounted = structuredClone(openEvidence);
    overCounted.byCard[0]!.openBucketObligationsCarried = -1;
    expect(ReportCardsV9CurrentResponseSchema.safeParse(
      makeReportCardsV9Response(preset, makeReportCardsV9Card, { openEvidence: overCounted }),
    ).success).toBe(false);
  });

  it("mirrors the documentation-only pillar annotation into the detail projection", () => {
    const annotatedEvidence: V9OpenEvidence = {
      ...openEvidence,
      byCard: [{ ...openEvidence.byCard[0]!, documentationOnlyLimited: ["backing", "control", "exit"] }],
    };
    const annotated = projectV9Detail(
      makeReportCardsV9Response(preset, makeReportCardsV9Card, { openEvidence: annotatedEvidence }),
      "usdc-circle",
    );
    expect(annotated.documentationOnlyLimited).toEqual(["backing", "control", "exit"]);
    expect(ReportCardsV9DetailResponseSchema.safeParse(annotated).success).toBe(true);

    const plain = projectV9Detail(base, "usdc-circle");
    expect("documentationOnlyLimited" in plain).toBe(false);

    expect(ReportCardsV9DetailResponseSchema.safeParse({ ...annotated, documentationOnlyLimited: [] }).success).toBe(false);
    expect(ReportCardsV9DetailResponseSchema.safeParse({ ...annotated, documentationOnlyLimited: ["peg"] }).success).toBe(false);
    expect(ReportCardsV9DetailResponseSchema.safeParse(
      { ...annotated, documentationOnlyLimited: ["exit", "backing"] },
    ).success).toBe(false);
  });
});

const PRESET = {
  safetyScoreIdentity: {
    model: "v9", schemaVersion: 1, methodologyVersion: "9.0", policyId: "safety-score-v9",
    policyDigest: "a".repeat(64), evaluationBuildDigest: "b".repeat(64),
    baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`,
    publicationGenerationId: "v9-publication-1",
  },
  defaultUpdatedAt: 1, asOfSec: 1,
  source: {
    candidateId: "safety-score-v9:v1:2026-07-15", factSetDigest: "c".repeat(64),
    resultDigest: "d".repeat(64), sourceGenerations: { reportCards: "source-1" },
  },
} satisfies ReportCardsV9ResponseFixturePreset;

const report9 = makeReportCardsV9Response(PRESET, makeReportCardsV9Card, { cards: [] });
const report8 = makeReportCardsV9ArchivedResponse(PRESET, makeReportCardsV9Card, { cards: [] });

describe("accepted report-cards response contract", () => {
  it("admits the emitted report9 and the archive-only report8 rollback payload", () => {
    expect(ReportCardsV9AcceptedResponseSchema.parse(report9)).toEqual(report9);
    expect(ReportCardsV9AcceptedResponseSchema.parse(report8)).toEqual(report8);
  });

  it("keeps the wire version and the open-evidence pair on the report9 payload", () => {
    const parsed = ReportCardsV9AcceptedResponseSchema.parse(report9);
    expect(parsed.schemaVersion).toBe(9);
    if (parsed.schemaVersion !== 9) throw new Error("expected report9");
    expect(parsed.openEvidence).toBeNull();
    expect(parsed.openEvidenceUnavailableReason).toBe("publication-predates-open-evidence");
  });

  it("reads report8 as report9 with unavailable open evidence, never zero", () => {
    const parsed = ReportCardsV9ReaderResponseSchema.parse(report8);
    expect(parsed.schemaVersion).toBe(9);
    expect(parsed.openEvidence).toBeNull();
    expect(parsed.openEvidenceUnavailableReason).toBe("publication-predates-open-evidence");
    expect(parsed.cards).toEqual(report9.cards);
    expect(projectReportCardsV9ReaderResponse(report9)).toEqual(report9);
  });

  it.each([6, 7, 10, 11])("fails closed for schemaVersion %s", (schemaVersion) => {
    expect(ReportCardsV9AcceptedResponseSchema.safeParse({ ...report9, schemaVersion }).success).toBe(false);
    expect(ReportCardsV9ReaderResponseSchema.safeParse({ ...report8, schemaVersion }).success).toBe(false);
  });
});

describe("Pharos safety-grade vocabulary", () => {
  it("publishes the grade ladder plus the explicit not-rated outcome", () => {
    expect(ReportCardGradeSchema.options).toEqual([...SAFETY_GRADE_VALUES, "NR"]);
    expect(ReportCardGradeSchema.parse("NR")).toBe("NR");
    expect(() => ReportCardGradeSchema.parse("E")).toThrow();
  });
});
