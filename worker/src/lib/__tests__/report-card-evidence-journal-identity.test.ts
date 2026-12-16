import { describe, expect, it } from "vitest";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import {
  createReportCardEvidenceJournalV1,
  type ReserveEvidenceSourceOriginClass,
  type ReportCardEvidenceJournalV1,
  type ReportCardEvidenceJournalV1Payload,
} from "@shared/lib/report-card-evidence-journal";
import {
  normalizeFixedInput,
  parseReportCardsFixedInputCacheValue,
} from "../report-cards-fixed-input";
import { buildReportCardsFixedInputCacheEntry } from "../../test-helpers/report-cards-fixed-input";
import { buildSafetyScoreV9Candidate } from "../safety-score-v9/candidate";
import { buildSafetyScoreV9BaselineExtension } from "../safety-score-v9/extension";
import { makeV9FixedInput, v9TestClockSec } from "../../test-helpers/v9-fixed-input";
import { readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BOUNDED_JOURNAL_RETENTION_SEC } from "../bounded-journal-store";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { loadReportCardEvidenceJournalByIdV1 } from "../report-card-evidence-journal-store";
import { projectV9Detail, projectV9DetailNeighborhoodCard, projectV9Table } from "@shared/lib/report-cards-v9-projections";
import { deepFreeze } from "@shared/types/safety-score-v9-immutable";
import { makeReportCardsV9Response, makeWorkerSafetyScoreV9Publication, makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import { projectSafetyScoreV9PublicationForMaterialization } from "../report-cards-v9-cache";
import { resolveExactDexPublicationGeneration } from "../report-cards-snapshot";

const ASSET_ID = "usdc-circle";
const DIGEST = "a".repeat(64);

function singleAssetFixedInput() {
  return makeV9FixedInput({ assetId: ASSET_ID, clockSec: v9TestClockSec() });
}

function journalRecord(
  clockSec: number,
  sourceOriginClass: ReserveEvidenceSourceOriginClass = "onchain-observation",
) {
  return createReportCardEvidenceJournalV1({
    schemaVersion: 1,
    lane: "reserve",
    assetId: ASSET_ID,
    attemptId: "reserve-fixture:accepted",
    sourceId: "fixture-reserve-adapter",
    sourceOriginClass,
    attemptCode: "reserve.collector.attempted",
    admissionCode: "reserve.admission.accepted",
    fallbackCode: "reserve.fallback.not-used",
    attemptedAtSec: clockSec - 2,
    completedAtSec: clockSec - 1,
    sourceTimestampSec: clockSec - 2,
    sourceBlock: null,
    contentSha256: DIGEST,
    sidecarMaterializationSha256: null,
  });
}

describe("diagnostic reserve evidence journal identity boundary", () => {
  it("defaults legacy inputs to an empty journal", () => {
    const input = singleAssetFixedInput();
    const { evidenceJournalById: _journal, ...legacy } = input;

    expect(normalizeFixedInput(legacy).evidenceJournalById).toEqual({});
    expect(normalizeFixedInput(legacy).baseInputGenerationId).toBe(input.baseInputGenerationId);
  });

  it("changes only the private fixed envelope, not score or public identities", async () => {
    const base = singleAssetFixedInput();
    const journaled = normalizeFixedInput({
      ...base,
      evidenceJournalById: {
        [ASSET_ID]: [journalRecord(base.clockSec)],
      },
    });

    expect(journaled.baseInputGenerationId).toBe(base.baseInputGenerationId);

    const publishedAtSec = base.clockSec + 1;
    const basePipeline = buildSafetyScoreV9Candidate({
      fixedInput: base,
      extension: buildSafetyScoreV9BaselineExtension(base),
      publishedAtSec,
    });
    const journaledPipeline = buildSafetyScoreV9Candidate({
      fixedInput: journaled,
      extension: buildSafetyScoreV9BaselineExtension(journaled),
      publishedAtSec,
    });
    expect(journaledPipeline.compiledFacts.v9FactSetDigest).toBe(
      basePipeline.compiledFacts.v9FactSetDigest,
    );
    expect(journaledPipeline.evaluatedSet.scoreResultDigest).toBe(
      basePipeline.evaluatedSet.scoreResultDigest,
    );
    expect(journaledPipeline.candidate.factSetDigest).toBe(basePipeline.candidate.factSetDigest);
    expect(journaledPipeline.candidate.resultDigest).toBe(basePipeline.candidate.resultDigest);
    expect(stableJsonStringifyV1(journaledPipeline.candidate)).toBe(
      stableJsonStringifyV1(basePipeline.candidate),
    );
    expect(stableJsonStringifyV1(journaledPipeline.candidate)).not.toContain(
      "reserve-fixture:accepted",
    );
    expect(stableJsonStringifyV1(journaledPipeline.candidate)).not.toContain("evidenceJournalById");

    const identity = {
      model: "v8" as const,
      schemaVersion: 1 as const,
      methodologyVersion: base.methodologyVersion,
      evaluationBuildDigest: DIGEST,
      baseInputGenerationId: base.baseInputGenerationId,
      publicationGenerationId: base.sourceGeneration,
    };
    const [baseV8, journaledV8] = await Promise.all([
      buildReportCardsFixedInputCacheEntry(base, identity),
      buildReportCardsFixedInputCacheEntry(journaled, identity),
    ]);
    const baseV8Envelope = JSON.parse(baseV8.value) as { payloadSha256: string };
    const journaledV8Envelope = JSON.parse(journaledV8.value) as { payloadSha256: string };
    expect(journaledV8Envelope.payloadSha256).toBe(baseV8Envelope.payloadSha256);
    expect(journaledV8.value).toBe(baseV8.value);
    await expect(parseReportCardsFixedInputCacheValue(journaledV8.value)).resolves.toMatchObject({
      evidenceJournalById: {},
    });
  });

  it("keeps adapter source-origin corrections outside public and score identities", () => {
    const base = singleAssetFixedInput();
    const withOrigin = (sourceOriginClass: ReserveEvidenceSourceOriginClass) =>
      normalizeFixedInput({
        ...base,
        evidenceJournalById: {
          [ASSET_ID]: [journalRecord(base.clockSec, sourceOriginClass)],
        },
      });
    const onchain = withOrigin("onchain-observation");
    const issuer = withOrigin("issuer-attested");

    expect(issuer.evidenceJournalById[ASSET_ID]?.[0]?.journalId).not.toBe(
      onchain.evidenceJournalById[ASSET_ID]?.[0]?.journalId,
    );
    expect(issuer.baseInputGenerationId).toBe(onchain.baseInputGenerationId);

    const publishedAtSec = base.clockSec + 1;
    const issuerPipeline = buildSafetyScoreV9Candidate({
      fixedInput: issuer,
      extension: buildSafetyScoreV9BaselineExtension(issuer),
      publishedAtSec,
    });
    const onchainPipeline = buildSafetyScoreV9Candidate({
      fixedInput: onchain,
      extension: buildSafetyScoreV9BaselineExtension(onchain),
      publishedAtSec,
    });
    expect(issuerPipeline.compiledFacts.v9FactSetDigest).toBe(
      onchainPipeline.compiledFacts.v9FactSetDigest,
    );
    expect(issuerPipeline.evaluatedSet.scoreResultDigest).toBe(
      onchainPipeline.evaluatedSet.scoreResultDigest,
    );
    expect(stableJsonStringifyV1(issuerPipeline.candidate)).toBe(
      stableJsonStringifyV1(onchainPipeline.candidate),
    );
  });
});

const STORE_DIGEST = "a".repeat(64);
const MIGRATION = readGzipTextFixture(
  join(process.cwd(), "worker/src/test-helpers/migration-fixtures/0222_report_card_evidence_journal.sql.gz"),
);

function openDb(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION);
  return { sqlite, db: createSqliteD1(sqlite) };
}

function record(
  attemptId: string,
  completedAtSec: number,
  overrides: Partial<ReportCardEvidenceJournalV1Payload> = {},
) {
  return createReportCardEvidenceJournalV1({
    schemaVersion: 1,
    lane: "reserve",
    assetId: "usdc-circle",
    attemptId,
    sourceId: "fixture-reserve-adapter",
    sourceOriginClass: "onchain-observation",
    attemptCode: "reserve.collector.attempted",
    admissionCode: "reserve.admission.accepted",
    fallbackCode: "reserve.fallback.not-used",
    attemptedAtSec: completedAtSec - 1,
    completedAtSec,
    sourceTimestampSec: completedAtSec - 1,
    sourceBlock: null,
    contentSha256: STORE_DIGEST,
    sidecarMaterializationSha256: null,
    ...overrides,
  });
}

/**
 * The producer-side writer was deleted with the retired V8 pipeline; the read
 * path stays live for the V9 compute cron, so rows are seeded directly with the
 * insert the store's bounded-journal config declares.
 */
function seed(sqlite: DatabaseSync, records: readonly ReportCardEvidenceJournalV1[], recordedAtSec: number): void {
  for (const entry of records) {
    const payloadJson = JSON.stringify(entry);
    sqlite
      .prepare(
        `INSERT INTO report_card_evidence_journal (
           journal_id, schema_version, lane, asset_id, attempt_id, attempted_at,
           completed_at, source_id, attempt_code, admission_code, fallback_code,
           payload_json, payload_bytes, recorded_at
         ) VALUES (?, 1, 'reserve', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.journalId,
        entry.assetId,
        entry.attemptId,
        entry.attemptedAtSec,
        entry.completedAtSec,
        entry.sourceId,
        entry.attemptCode,
        entry.admissionCode,
        entry.fallbackCode,
        payloadJson,
        new TextEncoder().encode(payloadJson).byteLength,
        recordedAtSec,
      );
  }
}

describe("report-card evidence journal store", () => {
  it("loads the latest bounded canonical projection in completion order", async () => {
    const { sqlite, db } = openDb();
    try {
      const first = record("reserve-run:1", 100);
      const second = record("reserve-run:2", 200, {
        admissionCode: "reserve.admission.rejected-stale",
        fallbackCode: "reserve.fallback.curated",
        contentSha256: null,
      });
      const third = record("reserve-run:3", 300);
      seed(sqlite, [third, first, second], 400);

      await expect(
        loadReportCardEvidenceJournalByIdV1(db, ["usdc-circle"], 400),
      ).resolves.toEqual({
        "usdc-circle": [second, third],
      });
    } finally {
      sqlite.close();
    }
  });

  it("drops rows outside the 45-day retention window", async () => {
    const { sqlite, db } = openDb();
    try {
      const oldNow = 2_000;
      seed(sqlite, [record("reserve-old", oldNow)], oldNow);
      const currentNow = oldNow + BOUNDED_JOURNAL_RETENTION_SEC + 1;
      await expect(
        loadReportCardEvidenceJournalByIdV1(db, ["usdc-circle"], currentNow),
      ).resolves.toEqual({});
    } finally {
      sqlite.close();
    }
  });

  it("rejects reads for assets outside the active registry", async () => {
    const { sqlite, db } = openDb();
    try {
      await expect(
        loadReportCardEvidenceJournalByIdV1(db, ["not-a-tracked-asset"], 200),
      ).rejects.toThrow(/inactive asset/);
    } finally {
      sqlite.close();
    }
  });
});

describe("V9 detail neighborhood projection reuse", () => {
  it("preserves exact detail bytes, closure membership and card order without mutating input", () => {
    const cards = ["alpha", "beta", "delta", "gamma", "zeta"].map(id => makeWorkerV9Card({ id }));
    cards[1]!.dependencies.basket = ["alpha", "gamma"].map(upstreamAssetId => ({
      upstreamAssetId, weight: 0.5, score: 80, ratingStatus: "rated", partialEvidence: null,
      causeGapRefs: [], limitedEvidenceCauses: [], boundedUnknown: false,
    }));
    const publication = makeWorkerSafetyScoreV9Publication({ cards, commonModeGroups: [{
      id: "chain:ethereum", kind: "chain", key: "ethereum", memberAssetIds: ["alpha", "delta"],
    }] });
    const snapshot = deepFreeze(projectSafetyScoreV9PublicationForMaterialization(publication, makeReportCardsV9Response().publicationHealth));
    const graph = projectV9Table(snapshot).dependencyGraph;
    const neighborhood = deepFreeze(snapshot.cards.map(projectV9DetailNeighborhoodCard));
    const before = stableJsonStringifyV1({ snapshot, neighborhood });
    for (const card of snapshot.cards) {
      const ordinary = projectV9Detail(snapshot, card.id, graph);
      const reused = projectV9Detail(snapshot, card.id, graph, neighborhood);
      expect(stableJsonStringifyV1(reused)).toBe(stableJsonStringifyV1(ordinary));
      expect(JSON.stringify(reused)).toBe(JSON.stringify(ordinary));
      expect(reused.cards.map(row => row.id)).toEqual([card.id]);
    }
    expect(projectV9Detail(snapshot, "alpha", graph, neighborhood).neighborhood.map(row => row.id))
      .toEqual(["alpha", "beta", "delta", "gamma"]);
    expect(projectV9Detail(snapshot, "beta", graph, neighborhood).neighborhood.map(row => row.id))
      .toEqual(["alpha", "beta", "gamma"]);
    expect(projectV9Detail(snapshot, "zeta", graph, neighborhood).neighborhood.map(row => row.id)).toEqual(["zeta"]);
    expect(stableJsonStringifyV1({ snapshot, neighborhood })).toBe(before);
  });

  it("reads other cards' compact-neighborhood fields once for cohort-wide common modes", () => {
    const ids = Array.from({ length: 12 }, (_, index) => `asset-${String(index).padStart(2, "0")}`);
    const publication = makeWorkerSafetyScoreV9Publication({
      cards: ids.map(id => makeWorkerV9Card({ id })),
      commonModeGroups: [{ id: "chain:ethereum", kind: "chain", key: "ethereum", memberAssetIds: ids }],
    });
    const snapshot = projectSafetyScoreV9PublicationForMaterialization(publication, makeReportCardsV9Response().publicationHealth);
    const graph = projectV9Table(snapshot).dependencyGraph;
    const reads = new Map(ids.map(id => [id, 0]));
    for (const card of snapshot.cards) {
      const pillars = card.pillars;
      Object.defineProperty(card, "pillars", { enumerable: true, get() {
        reads.set(card.id, reads.get(card.id)! + 1);
        return pillars;
      } });
    }
    const neighborhood = snapshot.cards.map(projectV9DetailNeighborhoodCard);
    expect([...reads.values()]).toEqual(ids.map(() => 1));
    for (const id of ids) {
      for (const other of ids) reads.set(other, 0);
      const detail = projectV9Detail(snapshot, id, graph, neighborhood);
      expect(detail.neighborhood.map(row => row.id)).toEqual(ids);
      expect(reads.get(id)).toBeGreaterThan(0);
      expect(ids.filter(other => other !== id).map(other => reads.get(other))).toEqual(ids.slice(1).map(() => 0));
    }
  });
});

const ACTIVE_IDS = ["coin-a", "coin-b"];
const UPDATED_AT = 1_783_891_100;
const GENERATION = `dex-liquidity-${UPDATED_AT}`;

function row(stablecoinId: string, generationId: string | null = GENERATION, updatedAt: number | null = UPDATED_AT) {
  return {
    stablecoin_id: stablecoinId,
    publication_generation_id: generationId,
    updated_at: updatedAt,
  };
}

describe("exact report-card input DEX generation", () => {
  it("accepts one complete active generation while ignoring retained inactive rows", () => {
    expect(
      resolveExactDexPublicationGeneration([...ACTIVE_IDS.map((id) => row(id)), row("inactive", "old", 1)], ACTIVE_IDS),
    ).toEqual({ generationId: GENERATION, updatedAt: UPDATED_AT });
  });

  it("rejects missing, mixed, legacy-null, and timestamp-mismatched active rows", () => {
    expect(() => resolveExactDexPublicationGeneration([row("coin-a")], ACTIVE_IDS)).toThrow(
      "missing 1 active DEX rows",
    );
    expect(() =>
      resolveExactDexPublicationGeneration([row("coin-a"), row("coin-b", "dex-liquidity-2", 2)], ACTIVE_IDS),
    ).toThrow("spans 2 active DEX generations");
    expect(() => resolveExactDexPublicationGeneration([row("coin-a"), row("coin-b", null)], ACTIVE_IDS)).toThrow(
      "active DEX generations",
    );
    expect(() =>
      resolveExactDexPublicationGeneration(
        [row("coin-a", "dex-liquidity-999", 999), row("coin-b", "dex-liquidity-999", 999)],
        ACTIVE_IDS,
      ),
    ).not.toThrow();
    expect(() =>
      resolveExactDexPublicationGeneration(
        [row("coin-a", "wrong-generation", 999), row("coin-b", "wrong-generation", 999)],
        ACTIVE_IDS,
      ),
    ).toThrow("does not match row timestamp");
  });
});
