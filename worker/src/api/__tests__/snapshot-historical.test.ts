import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { countV9EvidenceObligations } from "@shared/types/safety-score-v9-public-evidence-facts";
import { HistoricalResolvedReportCardsV9ResponseSchema, HistoricalTypedReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9";
import { ReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9-current";
import { ReportCardsV9AcceptedResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { SafetyScoreV9ResolvedCurrentCardSchema } from "@shared/types/safety-score-v9-public";
import { makeWorkerReportCardsV9Response, makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import { handleSnapshotCoin, handleSnapshotDay, handleSnapshotsIndex } from "../snapshot";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { WitnessHistoricalReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9";

type WitnessReport = ReturnType<typeof WitnessHistoricalReportCardsV9ResponseSchema.parse>;
const historicalSnapshot = readGzipJsonFixture<{
  snapshotDate: string;
  generatedAt: number;
  methodologyVersions: { reportCard: string };
  safetyScoreIdentity: WitnessReport["safetyScoreIdentity"];
  reportCards: Omit<WitnessReport, "schemaVersion"> & { schemaVersion: number };
}>(new URL("./fixtures/snapshot-2026-10-07-v10.09.json.gz", import.meta.url));

type HistoricalSnapshotRow = {
  payload_gz: Uint8Array;
  methodology_versions: string;
  content_hash: string;
  byte_size: number;
  created_at: number;
};

// Two production cards (including their upstream closure) extracted read-only
// from 2026-10-07. Membership/counts/graph and foreign-gap indices are projected;
// identity, witnesses, summaries, route shapes and referenced gaps are retained.
function snapshotRow(envelope = structuredClone(historicalSnapshot)) {
  const payload = JSON.stringify(envelope);
  const hash = createHash("sha256").update(payload).digest("hex");
  return {
    payload,
    row: {
      snapshot_date: envelope.snapshotDate,
      payload_gz: gzipSync(payload),
      methodology_versions: JSON.stringify({
        ...envelope.methodologyVersions,
        safetyScoreIdentity: envelope.safetyScoreIdentity,
      }),
      content_hash: hash,
      byte_size: Buffer.byteLength(payload),
      created_at: envelope.generatedAt,
    },
  };
}

function database(row: HistoricalSnapshotRow) {
  return mockD1([{ match: "FROM public_snapshots", rows: [row] }]);
}

function setMethodology(envelope: typeof historicalSnapshot, version: string) {
  envelope.methodologyVersions.reportCard = version;
  envelope.safetyScoreIdentity.methodologyVersion = version;
  envelope.reportCards.safetyScoreIdentity.methodologyVersion = version;
  envelope.reportCards.methodology.version = version;
}

function recountEvidence(card: WitnessReport["cards"][number]) {
  const evidence = card.scoreTrace.evidenceResponsibility;
  for (const summary of evidence.summaries) {
    const facts = evidence.facts.filter(fact => fact[3] === summary.responsibility);
    Object.assign(summary, countV9EvidenceObligations(facts, fact => fact[2] as number | null,
      fact => fact[6] as number[], fact => fact[4] as boolean));
  }
}

/** Modeled 10.28 archive: retain recorded inline controls, add distinct fixture-only typed route IDs. */
function historicalTypedSnapshot() {
  const envelope = structuredClone(historicalSnapshot);
  setMethodology(envelope, "10.28");
  envelope.reportCards.schemaVersion = 8;
  for (const card of envelope.reportCards.cards) {
    recountEvidence(card);
    const exit = card.breakdowns!.exit;
    for (const [index, route] of [exit.primaryRoute, ...exit.alternatives].entries()) {
      if (route !== null) Object.assign(route, {
        routeId: `fixture:archive:${card.id}:route:${index}`, lane: route.routeFamily === "dex-amm" ? "dex" : "redemption",
      });
    }
  }
  return envelope;
}

/** Modeled 10.29–10.36 archive: report8 resolved cards with no open-evidence block. */
function historicalResolvedSnapshot(version = "10.30") {
  const envelope = structuredClone(historicalSnapshot);
  // Report8 archives predate both the block and the report9-only reason key.
  const { openEvidence: _liveBlock, openEvidenceUnavailableReason: _liveReason, ...report } =
    structuredClone(makeWorkerReportCardsV9Response());
  // The request handler reparses the modeled archive row.
  envelope.reportCards = {
    ...report,
    schemaVersion: 8,
    methodology: { ...report.methodology, version },
    safetyScoreIdentity: { ...report.safetyScoreIdentity, methodologyVersion: version },
  } as unknown as typeof envelope.reportCards;
  envelope.methodologyVersions.reportCard = version;
  envelope.safetyScoreIdentity = envelope.reportCards.safetyScoreIdentity;
  return envelope;
}

describe("historical snapshot recorded safety contracts", () => {
  it("serves real-shaped 10.09/report7 bytes and ETag without upgrading counts or routes", async () => {
    const { row, payload } = snapshotRow();
    expect(ReportCardsV9ResponseSchema.safeParse(historicalSnapshot.reportCards).success).toBe(false);
    const response = await handleSnapshotDay(database(row), historicalSnapshot.snapshotDate);
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await response.text()).toBe(payload);
  });

  it("serves a report9 archived snapshot byte-for-byte", async () => {
    const envelope = structuredClone(historicalSnapshot);
    const reportCards = makeWorkerReportCardsV9Response();
    Object.assign(envelope, {
      reportCards,
      safetyScoreIdentity: reportCards.safetyScoreIdentity,
    });
    envelope.methodologyVersions.reportCard = reportCards.methodology.version;
    expect(ReportCardsV9AcceptedResponseSchema.safeParse(reportCards).success).toBe(true);
    const { row, payload } = snapshotRow(envelope as unknown as typeof historicalSnapshot);
    const response = await handleSnapshotDay(database(row), envelope.snapshotDate);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(payload);
  });

  it("preserves the recorded identity and original card in coin projections", async () => {
    const { row } = snapshotRow();
    const response = await handleSnapshotCoin(database(row), historicalSnapshot.snapshotDate, "armusdcs-wintermute");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      safetyScoreIdentity: historicalSnapshot.safetyScoreIdentity,
      scores: { reportCard: historicalSnapshot.reportCards.cards[0] },
    });
  });

  it("dispatches 10.10/report7 to distinct-obligation accounting with legacy routes", async () => {
    const envelope = structuredClone(historicalSnapshot);
    setMethodology(envelope, "10.10");
    envelope.reportCards.cards.forEach(recountEvidence);
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(200);
  });

  it("serves a modeled 10.28/report8 archive with inline control details without rewriting bytes or identity", async () => {
    const envelope = historicalTypedSnapshot();
    expect(envelope.reportCards.cards.some(card =>
      card.breakdowns!.control.components.some(component => "controlDetails" in component && component.controlDetails && component.controlDetails.length > 0))).toBe(true);
    expect(HistoricalTypedReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(true);
    expect(ReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(false);
    const { row, payload } = snapshotRow(envelope);
    const day = await handleSnapshotDay(database(row), envelope.snapshotDate);
    expect(day.status).toBe(200);
    expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await day.text()).toBe(payload);
    const coin = await handleSnapshotCoin(database(row), envelope.snapshotDate, "armusdcs-wintermute");
    expect(coin.status).toBe(200);
    expect(await coin.json()).toMatchObject({
      safetyScoreIdentity: envelope.safetyScoreIdentity,
      scores: { reportCard: envelope.reportCards.cards[0] },
    });
  });

  it.each(["10.11", "10.12"])("serves bounded pillar diagnostics in report8 %s pipeline gaps", async version => {
    const envelope = structuredClone(historicalSnapshot);
    const card = makeReportCardsV9PipelineGapCard("control", "A", { id: "xgld-unitas" });
    const witness = { code: "unresolved-oracle-branch-applicability" as const, cause: "U" as const,
      message: "The oracle review is unresolved.", path: "control:oracle:cause:2", causeGapRefs: [2] };
    card.localCauseGaps = [...card.localCauseGaps, "oracle"];
    Object.assign(card.pillars.control, { score: 45, reasons: [witness] });
    const control = card.breakdowns!.control;
    control.evaluatedScore = control.publishedScore = control.components[0]!.score = 45;
    card.scoreTrace.boundedUncertaintyAttribution.items = [{ ...witness, source: "reason", responsibility: "unresearched" }];
    const evidence = card.scoreTrace.evidenceResponsibility;
    evidence.totalFactCount = 1;
    evidence.facts = [[witness.code, witness.path, 2, "unresearched", false, "U", [2]]];
    Object.assign(evidence.summaries.find(summary => summary.responsibility === "unresearched")!, {
      factCount: 1, reasonCodes: [witness.code],
    });
    const usdc = makeWorkerV9Card();
    Object.assign(usdc.breakdowns!.exit.primaryRoute!, { eligibilityMultiplier: 1 });
    const { openEvidence: _block, openEvidenceUnavailableReason: _reason, ...report9 } =
      makeWorkerReportCardsV9Response({ cards: [usdc, card] });
    const report = { ...report9, schemaVersion: 8 };
    envelope.reportCards = report as unknown as typeof envelope.reportCards;
    envelope.safetyScoreIdentity = report.safetyScoreIdentity;
    setMethodology(envelope, version);
    const historical = HistoricalTypedReportCardsV9ResponseSchema.safeParse(report);
    expect(historical.success, JSON.stringify(historical.error?.issues)).toBe(true);
    expect(SafetyScoreV9ResolvedCurrentCardSchema.safeParse(card).error?.issues).toContainEqual(
      expect.objectContaining({ path: ["scoreTrace", "boundedUncertaintyAttribution", "items"] }),
    );
    const { row, payload } = snapshotRow(envelope);
    const day = await handleSnapshotDay(database(row), envelope.snapshotDate);
    expect(day.status).toBe(200);
    expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await day.text()).toBe(payload);
    const coin = await handleSnapshotCoin(database(row), envelope.snapshotDate, "usdc-circle");
    expect(coin.status).toBe(200);
    const body = await coin.json() as { scores: { reportCard: unknown } };
    expect(body.scores.reportCard).toEqual(report.cards[0]);
    report.cards[1]!.scoreTrace.boundedUncertaintyAttribution.items[0]!.message = "Unmatched witness";
    expect((await handleSnapshotDay(database(snapshotRow(envelope).row), envelope.snapshotDate)).status).toBe(500);
  });

  it("does not admit legacy inline-control report8 under the current 10.29 contract", async () => {
    const envelope = historicalTypedSnapshot();
    setMethodology(envelope, "10.29");
    expect(HistoricalTypedReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(false);
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);
  });

  it.each(["10.29", "10.30", "10.37"])(
    "serves every archived 10.29+ report8 snapshot through the resolved historical schema (%s)", async version => {
      const envelope = historicalResolvedSnapshot(version);
      expect(HistoricalResolvedReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(true);
      expect(ReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(false);
      const { row, payload } = snapshotRow(envelope);
      const day = await handleSnapshotDay(database(row), envelope.snapshotDate);
      expect(day.status).toBe(200);
      expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
      expect(await day.text()).toBe(payload);
      const coin = await handleSnapshotCoin(database(row), envelope.snapshotDate, envelope.reportCards.cards[0]!.id);
      expect(coin.status).toBe(200);
      expect(await coin.json()).toMatchObject({
        safetyScoreIdentity: envelope.safetyScoreIdentity,
        scores: { reportCard: envelope.reportCards.cards[0] },
      });
    });

  it("serves an archived report5 row under the contract it recorded", async () => {
    // Report wire 5 was live while methodology 9.49 was current; the archive
    // row predates report7 and must stay readable byte-for-byte.
    const identity = {
      model: "v9",
      schemaVersion: 1,
      methodologyVersion: "9.49",
      policyId: "safety-score-v9",
      policyDigest: "a".repeat(64),
      evaluationBuildDigest: "b".repeat(64),
      baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`,
      publicationGenerationId: "report-cards:v9:1",
    } as const;
    const card = { id: "usdc-circle", score: 80, grade: "A-" };
    // Production report4/5/6 rows store not-rated coins this way.
    const notRatedCard = { id: "cdxusd-cod3x", score: null, grade: "NR" };
    const envelope = {
      snapshotDate: "2026-09-15",
      generatedAt: 1789000000,
      methodologyVersions: { reportCard: "9.49" },
      safetyScoreIdentity: identity,
      stablecoins: [{
        id: "usdc-circle", name: "USD Coin", symbol: "USDC", pegType: "peggedUSD",
        pegMechanism: "fiat-backed", price: 1, circulating: { peggedUSD: 50_000_000_000 }, chains: ["Ethereum"],
      }],
      fxFallbackRates: null,
      reportCards: {
        model: "v9",
        lifecycle: "active",
        safetyScoreIdentity: identity,
        methodology: { version: "9.49", policy: { id: "safety-score-v9", semanticDigest: "a".repeat(64) } },
        asOfSec: 1788999000,
        updatedAt: 1789000000,
        completeness: { expectedCount: 2, ratedCount: 1, notRatedCount: 1, notRatedIds: [notRatedCard.id] },
        source: {
          candidateId: "candidate-v9.49", factSetDigest: "d".repeat(64), resultDigest: "e".repeat(64),
          sourceGenerations: { registry: "registry-1" },
        },
        dependencyGraph: { edges: [] },
        schemaVersion: 5,
        publicationHealth: {
          schemaVersion: 1, status: "current", acceptedPublicationGenerationId: "report-cards:v9:1",
          acceptedAtSec: 1789000000, attemptedAtSec: 1789000000, heldSinceSec: null, reasons: [],
        },
        cards: [notRatedCard, card],
      },
    };
    const { payload, row } = snapshotRow(envelope as never);
    const db = database(row);

    const index = await handleSnapshotsIndex(db);
    expect(index.status).toBe(200);
    expect((await index.json() as { snapshots: Array<{ snapshotDate: string }> }).snapshots)
      .toContainEqual(expect.objectContaining({ snapshotDate: envelope.snapshotDate }));

    const day = await handleSnapshotDay(db, envelope.snapshotDate);
    expect(day.status).toBe(200);
    expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await day.text()).toBe(payload);

    const coin = await handleSnapshotCoin(db, envelope.snapshotDate, card.id);
    expect(coin.status).toBe(200);
    expect(await coin.json()).toMatchObject({
      snapshotDate: envelope.snapshotDate,
      stablecoinId: card.id,
      safetyScoreIdentity: identity,
      scores: { reportCard: card },
    });

    Object.assign(card, { score: null });
    expect((await handleSnapshotDay(database(snapshotRow(envelope as never).row), envelope.snapshotDate)).status).toBe(500);
  });


  it("does not accept witness summaries under the 10.10 accounting contract", async () => {
    const envelope = structuredClone(historicalSnapshot);
    setMethodology(envelope, "10.10");
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);
  });

  it("does not accept historical report7 as a 10.11 publication", async () => {
    const envelope = structuredClone(historicalSnapshot);
    setMethodology(envelope, "10.11");
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);
  });

  it("still rejects an identity mismatch across metadata, envelope and report cards", async () => {
    const { row } = snapshotRow();
    const metadata = JSON.parse(row.methodology_versions);
    metadata.safetyScoreIdentity.evaluationBuildDigest = "0".repeat(64);
    row.methodology_versions = JSON.stringify(metadata);
    const response = await handleSnapshotDay(database(row), historicalSnapshot.snapshotDate);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Snapshot safety identity corrupted" });
  });

  it("still rejects corrupt historical witness counts and card scores", async () => {
    const envelope = structuredClone(historicalSnapshot);
    envelope.reportCards.cards[0].scoreTrace.evidenceResponsibility.totalFactCount += 1;
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);

    const badScore = structuredClone(historicalSnapshot);
    badScore.reportCards.cards[0].score = badScore.reportCards.cards[0].score! + 10;
    const corrupt = snapshotRow(badScore);
    expect((await handleSnapshotDay(database(corrupt.row), badScore.snapshotDate)).status).toBe(500);
  });

  it.each(["wrapper-discount", "route-eligibility"] as const)("validates recorded %s arithmetic without applying the simplified live model", async mutation => {
    const envelope = structuredClone(historicalSnapshot);
    const card = envelope.reportCards.cards[0]!;
    if (mutation === "wrapper-discount") {
      if (card.scoreTrace.wrapperParentLimit === null) throw new Error("Historical wrapper fixture is required");
      card.scoreTrace.wrapperParentLimit.localRiskDiscount += 1;
    } else {
      if (card.breakdowns!.exit.primaryRoute === null) throw new Error("Historical route fixture is required");
      card.breakdowns!.exit.primaryRoute.eligibilityMultiplier = 0;
    }
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);
  });
});
