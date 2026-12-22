import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  makeWorkerSafetyScoreV9Publication,
  makeWorkerV9Card,
} from "../../test-helpers/report-cards-v9";
import {
  loadSafetyScoreV9Publication,
  loadSafetyScoreV9PublicationIdentityEnvelope,
  loadSafetyScoreV9PublicationIdentityEnvelopeForHealth,
  persistSafetyScoreV9Publication,
  persistSafetyScoreV9PublicationAttempt,
  SafetyScoreV9PublicationIdentityUnreadableError,
} from "../safety-score-v9/publication-store";
import { loadSafetyScoreV9PublicationHealth } from "../safety-score-v9/publication-health";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "../safety-score-v9/publication-cache-keys";
import { loadSafetyScoreV9PublicationAttempt, loadSafetyScoreV9FailedPublicationAttempt, type V9PublicationAttempt } from "../safety-score-v9/publication-attempts";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { currentInput, persistAndMaterialize } from "./safety-score-v9-publication-store.test-support";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { bytesToBase64 } from "@shared/lib/base64";
import {
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY,
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY,
  serializeSafetyScoreV9Publication,
} from "../safety-score-v9/publication-codec";
import { PUBLICATION_DICTIONARY_MAX_READ_PACKED_BYTES } from "../safety-score-v9/publication-dictionary";
import { handleReportCardsV9 } from "../../api/report-cards-v9";
import {
  V9_PUBLIC_MATERIALIZATION_CACHE_KEY,
  loadV9PublicMaterializedResponse,
  materializeV9AcceptedPublication,
} from "../report-cards-v9-materialization";
import {
  buildSafetyScoreV9AcceptedProjections,
  parseSafetyScoreV9AcceptedBaselineProjection,
  parseSafetyScoreV9LenderCollateralProjection,
} from "../safety-score-v9/accepted-projections";
import { loadSafetyScoreV9AcceptedBaselineState, loadSafetyScoreV9LenderCollateralState } from "../safety-score-v9/accepted-projection-readers";
import {
  SAFETY_SCORE_V9_COHORT_CHUNK_KEY_PREFIX,
  SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_PREFIX,
  shardSafetyScoreV9CohortStoredValue,
  reassembleSafetyScoreV9CohortStoredValue,
  shardedSafetyScoreV9CohortChunkStatements,
  shardedSafetyScoreV9PublicationChunkStatements,
  SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_RANGE,
  SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES,
  reassembleSafetyScoreV9PublicationFromCacheRows,
  reassembleSafetyScoreV9PublicationStoredValue,
  shardSafetyScoreV9PublicationStoredValue,
  loadSafetyScoreV9PublicationStoredRow,
} from "../safety-score-v9/publication-chunks";
import { SAFETY_SCORE_COHORT_MAX_BYTES } from "@shared/types/safety-score-cohort";
import { makeReportCardsV9Card } from "@shared/test-utils/report-cards-v9";
import type { SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";
import { loadActiveSafetyScoreIndex } from "../safety-score-index";
import { loadActiveSafetyScoreCohort } from "../safety-score-active-source";
import { loadSafetyPublicationSize } from "../status/safety-publication-size";
import { handleReportCardsV9Detail } from "../../api/report-cards-v9-projections";

function publishedFixture(publicationGenerationId: string, publishedAtSec: number) {
  return makeWorkerSafetyScoreV9Publication({ publicationGenerationId, publishedAtSec });
}

function heldAttempt(attemptedAtSec: number): V9PublicationAttempt {
  return {
    schemaVersion: 1,
    attemptedAtSec,
    outcome: "held",
    publicationGenerationId: null,
    quarantines: [],
    affectedAssetIds: [],
  };
}

function cacheRows(sqlite: DatabaseSync) {
  return sqlite.prepare("SELECT key, value, updated_at FROM cache ORDER BY key").all();
}

const { open: database, closeAll } = createLatestSchemaFixtureTracker();

afterEach(() => {
  vi.useRealTimers();
  closeAll();
});

describe("Safety Score V9 publication store", () => {
  it("reads accepted dictionary rows through full, identity and prior-publication readers", async () => {
    const { sqlite, db } = database();
    const publication = makeWorkerSafetyScoreV9Publication();
    await persistSafetyScoreV9Publication(db, currentInput(publication));
    const stored = await serializeSafetyScoreV9Publication(publication);
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(stored, SAFETY_SCORE_V9_CACHE_KEYS.publication);
    expect(await loadSafetyScoreV9Publication(db)).toEqual(publication);
    expect(await loadSafetyScoreV9PublicationIdentityEnvelope(db)).not.toBeNull();
    expect(await loadSafetyScoreV9AcceptedBaselineState(db)).toMatchObject({ kind: "accepted" });
    expect(await loadSafetyScoreV9LenderCollateralState(db)).toMatchObject({ kind: "accepted" });
  });

  it.each([
    "legacy-storage-v1",
    "bare-schema-8-json",
    "oversized-packed-bytes",
  ] as const)("rejects %s publication rows with matching sidecars across full and metadata-only readers", async variant => {
    const { sqlite, db } = database();
    const publication = makeWorkerSafetyScoreV9Publication();
    await persistSafetyScoreV9Publication(db, currentInput(publication));
    const currentEnvelope = JSON.parse(await serializeSafetyScoreV9Publication(publication)) as Record<string, unknown>;
    let invalidStored: string;
    if (variant === "legacy-storage-v1") {
      const payload = Buffer.from(stableJsonStringifyV1(publication));
      const compressed = gzipSync(payload);
      const { packedBytes: _packedBytes, ...baseEnvelope } = currentEnvelope;
      invalidStored = stableJsonStringifyV1({
        ...baseEnvelope,
        storageSchemaVersion: 1,
        encoding: "gzip-base64",
        payloadSha256: createHash("sha256").update(payload).digest("hex"),
        uncompressedBytes: payload.byteLength,
        compressedBytes: compressed.byteLength,
        payload: bytesToBase64(new Uint8Array(compressed)),
      });
    } else if (variant === "bare-schema-8-json") {
      invalidStored = stableJsonStringifyV1(publication);
    } else {
      invalidStored = stableJsonStringifyV1({
        ...currentEnvelope,
        packedBytes: PUBLICATION_DICTIONARY_MAX_READ_PACKED_BYTES + 1,
      });
    }
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(invalidStored, SAFETY_SCORE_V9_CACHE_KEYS.publication);

    await expect(loadSafetyScoreV9Publication(db)).rejects.toThrow(
      variant === "oversized-packed-bytes" ? /packedBytes|15048577/ : /storageSchemaVersion/,
    );
    expect(await loadSafetyScoreV9PublicationIdentityEnvelope(db)).toBeNull();
    await expect(loadSafetyScoreV9PublicationIdentityEnvelopeForHealth(db))
      .rejects.toThrow(SafetyScoreV9PublicationIdentityUnreadableError);
    expect(await loadActiveSafetyScoreIndex(db)).toMatchObject({
      kind: "error", reason: "safety-score-index-publication-mismatch", snapshot: null,
    });
    expect(await loadActiveSafetyScoreCohort(db)).toMatchObject({
      kind: "error", reason: "safety-cohort-publication-invalid", snapshot: null,
    });
    expect(await loadSafetyScoreV9AcceptedBaselineState(db)).toEqual({
      kind: "unavailable", reason: "publication-invalid",
    });
    expect(await loadSafetyScoreV9LenderCollateralState(db)).toEqual({
      kind: "unavailable", reason: "publication-invalid",
    });
    await expect(loadV9PublicMaterializedResponse(db)).rejects.toThrow(/v9-public-canonical-marker-invalid/);
  });

  describe.each([
    ["baseline", SAFETY_SCORE_V9_CACHE_KEYS.acceptedBaseline, loadSafetyScoreV9AcceptedBaselineState],
    ["lender", SAFETY_SCORE_V9_CACHE_KEYS.lenderCollateral, loadSafetyScoreV9LenderCollateralState],
  ] as const)("%s compact accepted reader", (_name, projectionKey, loadState) => {
    it.each(["current", "held"] as const)("admits matching %s health with one compact SELECT", async status => {
      const { sqlite, db } = database();
      const publication = makeWorkerSafetyScoreV9Publication();
      await persistSafetyScoreV9Publication(db, currentInput(publication));
      const health = currentInput(publication).publicationHealth;
      if (status === "held") Object.assign(health, {
        status, attemptedAtSec: health.attemptedAtSec + 30,
        heldSinceSec: health.attemptedAtSec + 10, reasons: [{ code: "dex-stale" }],
      });
      sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?").run(
        stableJsonStringifyV1(health), health.attemptedAtSec, SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth,
      );
      // The accepted payload is intentionally undecodable: only its identity may be read.
      const stored = JSON.parse(sqlite.prepare("SELECT value FROM cache WHERE key = ?")
        .get(SAFETY_SCORE_V9_CACHE_KEYS.publication)!.value as string);
      stored.payload = "not-base64";
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(
        stableJsonStringifyV1(stored), SAFETY_SCORE_V9_CACHE_KEYS.publication,
      );
      const prepare = vi.spyOn(db, "prepare");
      const state = await loadState(db);
      expect(state).toMatchObject({ kind: "accepted", health,
        projection: { publicationResultDigest: publication.resultDigest, publishedAtSec: publication.publishedAtSec } });
      expect(prepare).toHaveBeenCalledTimes(1);
      const sql = prepare.mock.calls[0]![0];
      expect(sql).toContain("FROM (SELECT 1) singleton");
      expect(sql).toContain("json_extract(p.value, '$.identity')");
      expect(sql).not.toMatch(/p\.value\s+AS|SELECT\s+p\.value/);
      prepare.mockRestore();
    });

    it.each([
      "policyVersion", "policyId", "policyDigest", "evaluationBuildDigest",
      "baseInputGenerationId", "publicationGenerationId", "resultDigest",
    ] as const)("rejects mismatched envelope %s", async field => {
      const { sqlite, db } = database();
      await persistSafetyScoreV9Publication(db, currentInput(makeWorkerSafetyScoreV9Publication()));
      const envelope = JSON.parse(sqlite.prepare("SELECT value FROM cache WHERE key = ?")
        .get(SAFETY_SCORE_V9_CACHE_KEYS.publication)!.value as string);
      envelope.identity[field] = field.endsWith("Digest") ? "f".repeat(64)
        : field === "baseInputGenerationId" ? "report-cards-input:v1:" + "f".repeat(64) : "different";
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(
        stableJsonStringifyV1(envelope), SAFETY_SCORE_V9_CACHE_KEYS.publication,
      );
      expect(await loadState(db)).toEqual({ kind: "unavailable", reason: "publication-mismatch" });
    });

    it.each([
      ["projection-missing", "projection-missing"],
      ["projection-malformed", "projection-invalid"],
      ["projection-schema", "projection-invalid"],
      ["projection-source-clock", "projection-invalid"],
      ["projection-noncanonical", "projection-invalid"],
      ["projection-clock", "projection-invalid"],
      ["publication-missing", "publication-invalid"],
      ["publication-malformed", "publication-invalid"],
      ["publication-identity", "publication-invalid"],
      ["publication-clock", "publication-mismatch"],
      ["health-missing", "health-unavailable"],
      ["health-malformed", "health-unavailable"],
      ["health-clock", "health-unavailable"],
      ["health-generation", "health-mismatch"],
      ["health-accepted-clock", "health-mismatch"],
    ] as const)("rejects %s", async (scenario, reason) => {
      const { sqlite, db } = database();
      const publication = makeWorkerSafetyScoreV9Publication();
      await persistSafetyScoreV9Publication(db, currentInput(publication));
      const key = scenario.startsWith("projection") ? projectionKey
        : scenario.startsWith("publication") ? SAFETY_SCORE_V9_CACHE_KEYS.publication : SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth;
      if (scenario.endsWith("-missing")) sqlite.prepare("DELETE FROM cache WHERE key = ?").run(key);
      else if (scenario.endsWith("-malformed")) sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run("{", key);
      else if (scenario === "projection-schema" || scenario === "projection-source-clock") {
        const projection = JSON.parse(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key)!.value as string);
        if (scenario === "projection-schema") projection.schemaVersion = 2;
        else projection.asOfSec = projection.publishedAtSec + 1;
        sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(stableJsonStringifyV1(projection), key);
      }
      else if (scenario === "projection-noncanonical") sqlite.prepare("UPDATE cache SET value = value || ' ' WHERE key = ?").run(key);
      else if (scenario === "publication-identity") sqlite.prepare("UPDATE cache SET value = '{}' WHERE key = ?").run(key);
      else if (scenario === "health-generation" || scenario === "health-accepted-clock") {
        const health = currentInput(publication).publicationHealth;
        if (scenario === "health-generation") health.acceptedPublicationGenerationId = "different";
        else health.acceptedAtSec = publication.publishedAtSec - 1;
        sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(stableJsonStringifyV1(health), key);
      } else sqlite.prepare("UPDATE cache SET updated_at = updated_at + 1 WHERE key = ?").run(key);
      expect(await loadState(db)).toEqual({ kind: "unavailable", reason });
    });

    it.each(["absent", "held-bootstrap", "failed-attempt", "held-attempt", "missing-outcome-attempt"] as const)(
      "bootstraps only without accepted witnesses (%s)", async scenario => {
        const { sqlite, db } = database();
        let health = null;
        if (scenario === "held-bootstrap") {
          health = { schemaVersion: 2, status: "held", acceptedPublicationGenerationId: null, acceptedAtSec: null,
            attemptedAtSec: 100, heldSinceSec: 100, reasons: [{ code: "dex-stale" }] };
          sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
            SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth, stableJsonStringifyV1(health), 100,
          );
        }
        if (scenario.endsWith("-attempt")) sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
          SAFETY_SCORE_V9_CACHE_KEYS.publicationAttempt,
          stableJsonStringifyV1(scenario === "missing-outcome-attempt" ? {} : {
            outcome: scenario === "failed-attempt" ? "failed" : "held",
          }), 100,
        );
        expect(await loadState(db)).toEqual({ kind: "bootstrap", health });
      },
    );

    it.each([
      ["replay-only", [SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY]],
      ["replay-base-only", [SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY]],
      ["replay-pair", [SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY, SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY]],
      ["index-only", [SAFETY_SCORE_V9_CACHE_KEYS.scoreIndex]],
      ["baseline-only", [SAFETY_SCORE_V9_CACHE_KEYS.acceptedBaseline]],
      ["lender-only", [SAFETY_SCORE_V9_CACHE_KEYS.lenderCollateral]],
      ["published-attempt-only", [SAFETY_SCORE_V9_CACHE_KEYS.publicationAttempt]],
      ["published-partial-attempt-only", [SAFETY_SCORE_V9_CACHE_KEYS.publicationAttempt]],
    ] as const)("never bootstraps %s orphans", async (scenario, retained) => {
      const { sqlite, db } = database();
      await persistSafetyScoreV9Publication(db, {
        ...currentInput(makeWorkerSafetyScoreV9Publication()),
        publicationReplayCaptureValue: "delta", publicationReplayBaseValue: "base",
      });
      if (scenario === "published-partial-attempt-only") {
        sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(
          stableJsonStringifyV1({ outcome: "published-partial" }), SAFETY_SCORE_V9_CACHE_KEYS.publicationAttempt,
        );
      }
      for (const row of sqlite.prepare("SELECT key FROM cache").all()) {
        if (!retained.some(key => key === row.key)) sqlite.prepare("DELETE FROM cache WHERE key = ?").run(row.key);
      }
      expect(await loadState(db)).toMatchObject({ kind: "unavailable" });
    });

    it.each(["malformed", "accepted-health"] as const)("rejects %s health without accepted rows", async scenario => {
      const { sqlite, db } = database();
      const health = currentInput(makeWorkerSafetyScoreV9Publication()).publicationHealth;
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
        SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth,
        scenario === "malformed" ? "{" : stableJsonStringifyV1(health), health.attemptedAtSec,
      );
      expect(await loadState(db)).toEqual({ kind: "unavailable",
        reason: scenario === "malformed" ? "health-unavailable" : "health-mismatch" });
    });

    it("keeps rejected D1 reads distinct from bootstrap", async () => {
      const { sqlite, db } = database();
      sqlite.exec("DROP TABLE cache");
      expect(await loadState(db)).toEqual({ kind: "unavailable", reason: "read-failed" });
    });

    it("propagates a D1 AbortError even before the signal reports aborted", async () => {
      const { db } = database();
      const failure = new DOMException("D1 request cancelled", "AbortError");
      const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw failure; });
      await expect(loadState(db, new AbortController().signal)).rejects.toThrow("D1 request cancelled");
      prepare.mockRestore();
    });

    it("propagates cancellation before and during the D1 read", async () => {
      const { db } = database();
      const before = new AbortController();
      before.abort(new Error("cancelled-before"));
      const original = db.prepare.bind(db);
      const prepare = vi.spyOn(db, "prepare");
      await expect(loadState(db, before.signal)).rejects.toThrow("cancelled-before");
      expect(prepare).not.toHaveBeenCalled();
      const after = new AbortController();
      prepare.mockImplementation(query => {
        const statement = original(query);
        queueMicrotask(() => after.abort(new Error("cancelled-after")));
        return statement;
      });
      await expect(loadState(db, after.signal)).rejects.toThrow("cancelled-after");
      prepare.mockRestore();
    });
  });

  it("derives the index and both read models from the same immutable normalized publication", async () => {
    const { sqlite, db } = database();
    const publication = makeWorkerSafetyScoreV9Publication();
    publication.cards[0]!.pillars.backing.supportedComponentKeys = ["z", "a"];
    let admitted: typeof publication | undefined;
    await persistSafetyScoreV9Publication(db, {
      ...currentInput(publication),
      buildAcceptedProjections: value => {
        expect(Object.isFrozen(value.cards[0]!.pillars.backing)).toBe(true);
        expect(value.cards[0]!.pillars.backing.supportedComponentKeys).toEqual(["a", "z"]);
        admitted = value;
        return buildSafetyScoreV9AcceptedProjections(value);
      },
    });
    const read = (key: string) => {
      const row = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(key) as { value: string; updated_at: number };
      return { value: row.value, updatedAt: row.updated_at };
    };
    expect(await loadSafetyScoreV9Publication(db)).toEqual(admitted);
    const baseline = parseSafetyScoreV9AcceptedBaselineProjection(read(SAFETY_SCORE_V9_CACHE_KEYS.acceptedBaseline));
    const lender = parseSafetyScoreV9LenderCollateralProjection(read(SAFETY_SCORE_V9_CACHE_KEYS.lenderCollateral));
    expect(baseline.safetyScoreIdentity).toEqual(lender.safetyScoreIdentity);
    expect(baseline.publicationResultDigest).toBe(admitted!.resultDigest);
    expect(lender.publicationResultDigest).toBe(admitted!.resultDigest);
    const index = JSON.parse(read(SAFETY_SCORE_V9_CACHE_KEYS.scoreIndex).value);
    expect(index.safetyScoreIdentity).toEqual(baseline.safetyScoreIdentity);
    expect(index.scores[admitted!.cards[0]!.id]).toMatchObject({
      score: admitted!.cards[0]!.score, grade: admitted!.cards[0]!.grade,
    });
    expect(publication.cards[0]!.pillars.backing.supportedComponentKeys).toEqual(["z", "a"]);
    expect(Object.isFrozen(publication.cards[0])).toBe(false);
  });

  it.each(["acceptedBaseline", "lenderCollateral", "cohort", "publicationAttempt"] as const)(
    "rolls back every accepted row and replay transport when %s fails its constraint", async field => {
      const { sqlite, db } = database();
      const prior = makeWorkerSafetyScoreV9Publication({ publishedAtSec: 110 });
      await persistSafetyScoreV9Publication(db, { ...currentInput(prior),
        publicationReplayBaseValue: "prior-base", publicationReplayCaptureValue: "prior-delta" });
      const before = cacheRows(sqlite);
      sqlite.exec(`CREATE TRIGGER reject_projection BEFORE UPDATE ON cache
        WHEN NEW.key = '${SAFETY_SCORE_V9_CACHE_KEYS[field]}' BEGIN SELECT RAISE(ABORT, 'forced constraint failure'); END`);
      const next = publishedFixture("report-cards:v9:next", 120);
      await expect(persistSafetyScoreV9Publication(db, { ...currentInput(next),
        publicationReplayBaseValue: "next-base", publicationReplayCaptureValue: "next-delta" })).rejects.toThrow();
      expect(cacheRows(sqlite)).toEqual(before);
    },
  );

  it.each(["baseline", "lender", "cohort"] as const)("fences equal-clock conflicting %s projection bytes but allows identical acceptance", async field => {
    // The materialization marker records `floor(Date.now()/1000)`; freeze Date
    // (not timers) so a second crossing between the two identical persists
    // cannot move that derived row and make the equality assertions flaky.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { sqlite, db } = database();
      const publication = makeWorkerSafetyScoreV9Publication();
      const input = { ...currentInput(publication), publicationReplayBaseValue: "base", publicationReplayCaptureValue: "delta" };
      await persistSafetyScoreV9Publication(db, input);
      const before = cacheRows(sqlite);
      await persistSafetyScoreV9Publication(db, input);
      expect(cacheRows(sqlite)).toEqual(before);
      await expect(persistSafetyScoreV9Publication(db, { ...input, buildAcceptedProjections: value => {
        const projections = buildSafetyScoreV9AcceptedProjections(value);
        return { ...projections, [field]: projections[field] + " " };
      } })).rejects.toThrow();
      expect(cacheRows(sqlite)).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a superseded prior envelope and rolls back all cohort acceptance rows", async () => {
    const { sqlite, db } = database();
    await persistSafetyScoreV9Publication(db, { ...currentInput(makeWorkerSafetyScoreV9Publication({ publishedAtSec: 110 })), deferPublicMaterialization: true });
    const originalBatch = db.batch.bind(db);
    let concurrentRows: unknown;
    vi.spyOn(db, "batch").mockImplementationOnce(async statements => {
      const concurrent = publishedFixture("report-cards:v9:concurrent", 115);
      await persistSafetyScoreV9Publication(db, { ...currentInput(concurrent), deferPublicMaterialization: true });
      concurrentRows = cacheRows(sqlite);
      return originalBatch(statements);
    });
    const next = publishedFixture("report-cards:v9:next", 120);
    await expect(persistSafetyScoreV9Publication(db, { ...currentInput(next), deferPublicMaterialization: true })).rejects.toThrow();
    expect(cacheRows(sqlite)).toEqual(concurrentRows);
  });

  it("rejects projection construction failure before committing any accepted row", async () => {
    const { sqlite, db } = database();
    await expect(persistSafetyScoreV9Publication(db, {
      ...currentInput(makeWorkerSafetyScoreV9Publication()),
      buildAcceptedProjections: () => { throw new Error("projection admission failed"); },
    })).rejects.toThrow("projection admission failed");
    expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([]);
  });

  it.each(["card", "legacy-schema", "unsupported-schema", "chronology", "membership", "foreign-gap", "parent", "health-clock"] as const)(
    "refuses invalid %s before any accepted D1 write", async scenario => {
      const { sqlite, db } = database();
      const publication = makeWorkerSafetyScoreV9Publication();
      if (scenario === "card") publication.cards[0]!.scoreTrace.evidenceResponsibility.totalFactCount = -1;
      if (scenario === "legacy-schema") Object.assign(publication, { schemaVersion: 6 });
      if (scenario === "unsupported-schema") Object.assign(publication, { schemaVersion: 9 });
      if (scenario === "chronology") publication.asOfSec = publication.publishedAtSec + 1;
      if (scenario === "membership") publication.cards.push(structuredClone(publication.cards[0]!));
      if (scenario === "foreign-gap") publication.cards[0]!.foreignCauseGapRefs = [0];
      if (scenario === "parent") publication.cards[0]!.dependencies.serial = [{
        upstreamAssetId: publication.cards[0]!.id, score: null, blocked: false, ratingStatus: "pipeline-gap", partialEvidence: null,
      }];
      const input = currentInput(publication);
      if (scenario === "health-clock") input.publicationHealth.acceptedAtSec = publication.publishedAtSec + 1;
      await expect(persistSafetyScoreV9Publication(db, input)).rejects.toThrow();
      expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([]);
    },
  );

  it.each(["publicationReplayCaptureValue", "publicationReplayBaseValue"] as const)("rejects a torn accepted replay pair with only %s", async field => {
    const { db } = database();
    const publication = makeWorkerSafetyScoreV9Publication();
    await expect(persistSafetyScoreV9Publication(db, { ...currentInput(publication), [field]: "unpaired" }))
      .rejects.toThrow("both base and delta or neither");
    await expect(loadSafetyScoreV9Publication(db)).resolves.toBeNull();
  });
  it("rejects a health advance when the publication row is already newer", async () => {
    const { sqlite, db } = database();
    const older = publishedFixture("report-cards:v9:older", 100);
    const newer = publishedFixture("report-cards:v9:newer", 200);
    const incoming = publishedFixture("report-cards:v9:incoming", 150);
    const olderHealth = currentInput(older).publicationHealth;
    await persistSafetyScoreV9Publication(db, currentInput(older));
    const olderHealthRow = sqlite
      .prepare("SELECT value, updated_at FROM cache WHERE key = ?")
      .get(SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth) as {
        value: string;
        updated_at: number;
      };
    await persistSafetyScoreV9Publication(db, {
      ...currentInput(newer),
      publicationReplayCaptureValue: "accepted-delta",
      publicationReplayBaseValue: "accepted-base",
    });
    sqlite
      .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
      .run(
        olderHealthRow.value,
        olderHealthRow.updated_at,
        SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth,
      );
    await expect(persistSafetyScoreV9Publication(db, {
      ...currentInput(incoming),
      publicationReplayCaptureValue: "stale-delta",
      publicationReplayBaseValue: "stale-base",
    }))
      .rejects.toThrow(/Stale or conflicting Safety Score v9 publication/);
    await expect(loadSafetyScoreV9Publication(db)).resolves.toEqual(newer);
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toEqual(
      olderHealth,
    );
    await expect(loadSafetyScoreV9PublicationAttempt(db)).resolves.toMatchObject({
      attemptedAtSec: 200,
      publicationGenerationId: newer.publicationGenerationId,
    });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY)?.value).toBe("accepted-delta");
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY)?.value).toBe("accepted-base");
  });

  it("rejects held health that loses the retained publication identity", async () => {
    const { db } = database();
    const publication = makeWorkerSafetyScoreV9Publication({
      publishedAtSec: 110,
    });
    const currentHealth = currentInput(publication).publicationHealth;
    await persistSafetyScoreV9Publication(db, currentInput(publication));

    await expect(persistSafetyScoreV9Publication(db, {
      publicationHealth: {
        schemaVersion: 2,
        status: "held",
        acceptedPublicationGenerationId: null,
        acceptedAtSec: null,
        attemptedAtSec: 120,
        heldSinceSec: 120,
        reasons: [{ code: "assessment-failed", detail: "read failed" }],
      },
      publicationAttempt: heldAttempt(120),
      publicationClockSec: 120,
    })).rejects.toThrow(/does not match the stored publication/);
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toEqual(
      currentHealth,
    );
  });

  it("rejects current publication writes missing per-fact disclosure paths", async () => {
    const { db } = database();
    const publication = makeWorkerSafetyScoreV9Publication({
      policyVersion: "9.19",
      publishedAtSec: 110,
    });
    const trace = publication.cards[0]!.scoreTrace as {
      evidenceResponsibility: { facts?: unknown };
    };
    delete trace.evidenceResponsibility.facts;

    await expect(persistSafetyScoreV9Publication(db, currentInput(publication)))
      .rejects.toMatchObject({ issues: expect.arrayContaining([
        expect.objectContaining({ path: ["cards", 0, "scoreTrace", "evidenceResponsibility", "facts"] }),
      ]) });
    await expect(loadSafetyScoreV9Publication(db)).resolves.toBeNull();
  });

  it("replaces an older publication that the current reader cannot parse", async () => {
    const { sqlite, db } = database();
    const older = publishedFixture("report-cards:v9:older", 100);
    await persistSafetyScoreV9Publication(db, currentInput(older));
    sqlite
      .prepare("UPDATE cache SET value = ? WHERE key = ?")
      .run(
        "{\"legacy\":true}",
        SAFETY_SCORE_V9_CACHE_KEYS.publication,
      );
    await expect(loadSafetyScoreV9Publication(db)).rejects.toThrow();

    const replacement = publishedFixture("report-cards:v9:replacement", 110);
    await persistSafetyScoreV9Publication(db, currentInput(replacement));

    await expect(loadSafetyScoreV9Publication(db)).resolves.toEqual(
      replacement,
    );
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toMatchObject({
      status: "current",
      acceptedPublicationGenerationId: replacement.publicationGenerationId,
    });
  });

  it("supports the initial held bootstrap before a publication exists", async () => {
    const { db } = database();
    const health = {
      schemaVersion: 2 as const,
      status: "held" as const,
      acceptedPublicationGenerationId: null,
      acceptedAtSec: null,
      attemptedAtSec: 100,
      heldSinceSec: 100,
      reasons: [{ code: "dex-stale" as const }],
    };

    await persistSafetyScoreV9Publication(db, {
      publicationHealth: health,
      publicationAttempt: heldAttempt(100),
      publicationClockSec: 100,
    });

    await expect(loadSafetyScoreV9Publication(db)).resolves.toBeNull();
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toEqual(
      health,
    );
  });

  it.each(["dex-stale", "coverage-floor-failed", "assessment-failed"] as const)(
    "persists a first held %s over schema-1 health without exposing the retired publication",
    async code => {
      const { sqlite, db } = database();
      const publication = makeWorkerSafetyScoreV9Publication({ publishedAtSec: 100 });
      await persistSafetyScoreV9Publication(db, currentInput(publication));
      const legacyEnvelope = JSON.parse(await serializeSafetyScoreV9Publication(publication));
      const payload = Buffer.from(stableJsonStringifyV1({ ...publication, schemaVersion: 6 }));
      const packed = Buffer.concat([Buffer.from("[]\n"), payload]);
      const compressed = gzipSync(packed);
      const legacyPublication = stableJsonStringifyV1({
        ...legacyEnvelope,
        payloadSha256: createHash("sha256").update(payload).digest("hex"),
        uncompressedBytes: payload.byteLength,
        packedBytes: packed.byteLength,
        compressedBytes: compressed.byteLength,
        payload: bytesToBase64(compressed),
      });
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?")
        .run(legacyPublication, SAFETY_SCORE_V9_CACHE_KEYS.publication);
      const legacyHealth = { ...currentInput(publication).publicationHealth, schemaVersion: 1 };
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?")
        .run(stableJsonStringifyV1(legacyHealth), SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth);

      const health = {
        ...currentInput(publication).publicationHealth,
        status: "held" as const,
        attemptedAtSec: 120,
        heldSinceSec: 120,
        reasons: code === "coverage-floor-failed" ? [{ code, floorIds: ["active-assets"] }]
          : code === "assessment-failed" ? [{ code, detail: "Capture assessment failed." }]
            : [{ code }],
      };
      const heldInput = {
        publicationHealth: health,
        publicationAttempt: heldAttempt(120),
        publicationClockSec: 120,
      };
      await expect(persistSafetyScoreV9Publication(db, {
        ...heldInput,
        publicationHealth: { ...health, attemptedAtSec: 100, heldSinceSec: 100 },
        publicationAttempt: { ...heldInput.publicationAttempt, attemptedAtSec: 100 },
        publicationClockSec: 100,
      })).rejects.toThrow(/health cutover/);
      await persistSafetyScoreV9Publication(db, heldInput);
      await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toEqual(health);
      await expect(loadSafetyScoreV9PublicationAttempt(db)).resolves.toMatchObject({
        attemptedAtSec: 120, outcome: "held",
      });
      expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?")
        .get(SAFETY_SCORE_V9_CACHE_KEYS.publication)?.value).toBe(legacyPublication);
      // The compressed schema-6 body still refuses; HTTP no longer decodes it to repair artifacts.
      await expect(loadSafetyScoreV9Publication(db)).rejects.toThrow("Unsupported Safety Score publication schema 6");
      const heldResponse = await handleReportCardsV9(db);
      expect(heldResponse.status).toBe(503);
      expect(heldResponse.headers.get("Cache-Control")).toBe("no-store");
      expect(await heldResponse.json()).toMatchObject({ reason: "v9-public-materialization-pending" });

      const replacement = makeWorkerSafetyScoreV9Publication({
        publishedAtSec: 130, publicationGenerationId: "report-cards:v9:first-current",
      });
      await persistSafetyScoreV9Publication(db, currentInput(replacement));
      const currentResponse = await handleReportCardsV9(db);
      expect(currentResponse.status).toBe(200);
      expect(await currentResponse.json()).toMatchObject({
        safetyScoreIdentity: { publicationGenerationId: replacement.publicationGenerationId },
        publicationHealth: { schemaVersion: 2, status: "current" },
      });
    },
  );

  it("conflicts when a current publication commits between a held read and final batch", async () => {
    const { sqlite, db } = database();
    const older = publishedFixture("report-cards:v9:older", 100);
    const newer = publishedFixture("report-cards:v9:newer", 200);
    await persistSafetyScoreV9Publication(db, currentInput(older));
    const olderRows = cacheRows(sqlite) as Array<{ key: string; value: string; updated_at: number }>;
    await persistSafetyScoreV9Publication(db, currentInput(newer));
    const newerRows = cacheRows(sqlite) as Array<{ key: string; value: string; updated_at: number }>;
    for (const row of olderRows) {
      sqlite
        .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
        .run(row.value, row.updated_at, row.key);
    }

    let raced = false;
    const installNewerRows = () => {
      raced = true;
      for (const row of newerRows) {
        sqlite
          .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
          .run(row.value, row.updated_at, row.key);
      }
    };
    const racingDb = {
      ...db,
      batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
        if (!raced && statements.length === 1) {
          // Reproduce the regressed split-batch implementation: let its
          // retained-publication probe pass, then commit the current publication
          // before its separate health/attempt batch.
          const results = await db.batch<T>(statements);
          installNewerRows();
          return results;
        }
        if (!raced) installNewerRows();
        return db.batch<T>(statements);
      },
    } as D1Database;

    await expect(persistSafetyScoreV9Publication(racingDb, {
      publicationHealth: {
        schemaVersion: 2,
        status: "held",
        acceptedPublicationGenerationId: older.publicationGenerationId,
        acceptedAtSec: older.publishedAtSec,
        attemptedAtSec: 300,
        heldSinceSec: 300,
        reasons: [{ code: "dex-stale" }],
      },
      publicationAttempt: heldAttempt(300),
      publicationClockSec: 300,
    })).rejects.toThrow();
    await expect(loadSafetyScoreV9Publication(db)).resolves.toEqual(newer);
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toMatchObject({
      status: "current",
      acceptedPublicationGenerationId: newer.publicationGenerationId,
      attemptedAtSec: newer.publishedAtSec,
    });
    await expect(loadSafetyScoreV9PublicationAttempt(db)).resolves.toMatchObject({
      outcome: "published-clean",
      publicationGenerationId: newer.publicationGenerationId,
      attemptedAtSec: newer.publishedAtSec,
    });
  });

  function readProjections(sqlite: ReturnType<typeof database>["sqlite"]) {
    const { acceptedBaseline, lenderCollateral, cohort, scorecardPillars } = SAFETY_SCORE_V9_CACHE_KEYS;
    return sqlite.prepare("SELECT * FROM cache WHERE key IN (?, ?, ?, ?) ORDER BY key")
      .all(acceptedBaseline, lenderCollateral, cohort, scorecardPillars);
  }

  it("publishes canonical ratings and advances held health without replacing them", async () => {
    const { sqlite, db } = database();
    const publication = makeWorkerSafetyScoreV9Publication({
      publishedAtSec: 110,
    });
    const currentHealth = currentInput(publication).publicationHealth;
    await persistSafetyScoreV9Publication(db, currentInput(publication));
    await expect(loadSafetyScoreV9Publication(db)).resolves.toEqual(
      publication,
    );
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toEqual(
      currentHealth,
    );
    await expect(loadSafetyScoreV9PublicationAttempt(db)).resolves.toMatchObject(
      {
        outcome: "published-clean",
        publicationGenerationId:
          publication.publicationGenerationId,
      },
    );
    expect(
      sqlite.prepare("SELECT key FROM cache ORDER BY key").all().map((row) => String(row.key))
        .filter((key) => !key.startsWith(SAFETY_SCORE_V9_COHORT_CHUNK_KEY_PREFIX)
          && !key.startsWith(SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_PREFIX)),
    ).toEqual([
      SAFETY_SCORE_V9_CACHE_KEYS.publication,
      SAFETY_SCORE_V9_CACHE_KEYS.acceptedBaseline,
      SAFETY_SCORE_V9_CACHE_KEYS.cohort,
      SAFETY_SCORE_V9_CACHE_KEYS.lenderCollateral,
      SAFETY_SCORE_V9_CACHE_KEYS.publicationAttempt,
      SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth,
      SAFETY_SCORE_V9_CACHE_KEYS.scoreIndex,
      SAFETY_SCORE_V9_CACHE_KEYS.scorecardPillars,
      V9_PUBLIC_MATERIALIZATION_CACHE_KEY,
    ].sort());
    const projectionRows = readProjections(sqlite);

    await persistSafetyScoreV9Publication(db, {
      publicationHealth: {
        ...currentHealth,
        status: "held",
        attemptedAtSec: 120,
        heldSinceSec: 120,
        reasons: [{ code: "dex-stale" }],
      },
      publicationAttempt: heldAttempt(120),
      publicationClockSec: 120,
    });
    expect(readProjections(sqlite)).toEqual(projectionRows);

    await expect(loadSafetyScoreV9Publication(db)).resolves.toEqual(
      publication,
    );
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toMatchObject(
      {
        status: "held",
        attemptedAtSec: 120,
        acceptedPublicationGenerationId:
          publication.publicationGenerationId,
      },
    );
  });

  it("reads the publication identity from the storage envelope without the body", async () => {
    const { sqlite, db } = database();
    await expect(loadSafetyScoreV9PublicationIdentityEnvelope(db)).resolves.toBeNull();

    const publication = makeWorkerSafetyScoreV9Publication({ publishedAtSec: 110 });
    await persistSafetyScoreV9Publication(db, currentInput(publication));

    await expect(loadSafetyScoreV9PublicationIdentityEnvelope(db)).resolves.toMatchObject({
      model: "v9",
      methodologyVersion: publication.policyVersion,
      policyId: publication.policy.id,
      publicationGenerationId: publication.publicationGenerationId,
    });

    // A tampered envelope identity reads as absent rather than throwing into a
    // polled monitor.
    sqlite
      .prepare("UPDATE cache SET value = json_set(value, '$.identity', json('{\"policyId\":1}')) WHERE key = ?")
      .run(SAFETY_SCORE_V9_CACHE_KEYS.publication);
    await expect(loadSafetyScoreV9PublicationIdentityEnvelope(db)).resolves.toBeNull();
  });

  it("records failed attempt metadata without replacing accepted attempt, publication, or health", async () => {
    const { sqlite, db } = database();
    const publication = makeWorkerSafetyScoreV9Publication({
      publishedAtSec: 110,
    });
    const input = currentInput(publication);
    const currentHealth = input.publicationHealth;
    await persistSafetyScoreV9Publication(db, {
      ...input,
      publicationAttempt: {
        ...input.publicationAttempt,
        outcome: "published-partial",
        affectedAssetIds: ["usdc-circle"],
      },
    });
    const projectionRows = readProjections(sqlite);

    await persistSafetyScoreV9PublicationAttempt(db, {
      publicationAttempt: {
        schemaVersion: 1,
        attemptedAtSec: 130,
        outcome: "failed",
        publicationGenerationId: null,
        quarantines: [],
        affectedAssetIds: [],
        failure: {
          stage: "compile",
          code: "safety-score-v9-publication-compile-Error",
          message: "compiler failed",
        },
      },
      publicationClockSec: 130,
    });
    expect(readProjections(sqlite)).toEqual(projectionRows);

    await expect(loadSafetyScoreV9Publication(db)).resolves.toEqual(
      publication,
    );
    await expect(loadSafetyScoreV9PublicationHealth(db)).resolves.toEqual(
      currentHealth,
    );
    await expect(loadSafetyScoreV9PublicationAttempt(db)).resolves.toMatchObject(
      {
        outcome: "published-partial",
        publicationGenerationId:
          publication.publicationGenerationId,
        affectedAssetIds: ["usdc-circle"],
      },
    );
    await expect(
      loadSafetyScoreV9FailedPublicationAttempt(db),
    ).resolves.toMatchObject(
      {
        outcome: "failed",
        publicationGenerationId: null,
        failure: {
          stage: "compile",
          message: "compiler failed",
        },
      },
    );
  });

  it("loads attempt records persisted before quarantine causes were recorded", async () => {
    // Production regression: dispatch-telegram-alerts failed every run after
    // the schema gained a required quarantine message because the stored
    // last-attempt/last-failed-attempt rows predate it.
    const { sqlite, db } = database();
    const legacy = {
      schemaVersion: 1,
      attemptedAtSec: 100,
      outcome: "failed",
      publicationGenerationId: null,
      quarantines: [{ assetId: "usdt", code: "fact-build-failed" }],
      affectedAssetIds: ["usdt"],
      failure: { stage: "compile", code: "compile_failed", message: "compiler failed" },
    };
    sqlite
      .prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(
        SAFETY_SCORE_V9_CACHE_KEYS.failedPublicationAttempt,
        stableJsonStringifyV1(legacy),
        100,
      );
    await expect(
      loadSafetyScoreV9FailedPublicationAttempt(db),
    ).resolves.toMatchObject({
      outcome: "failed",
      quarantines: [
        {
          assetId: "usdt",
          code: "fact-build-failed",
          message: "cause not recorded (legacy record)",
        },
      ],
    });
  });

  it("records tokenized-fund-not-graded as scoreIndex notRatedReason even when another NR code precedes it", async () => {
    const { sqlite, db } = database();
    const fundCard = makeWorkerV9Card({
      id: "buidl-blackrock",
      ratingStatus: "not-rated",
      score: null,
      grade: "NR",
      nrReasons: [
        { code: "critical-unresolved", message: "Earlier-sorting NR reason.", field: "backing", origin: "asset" },
        { code: "tokenized-fund-not-graded", message: "Tokenized fund shares are tracked without a Safety Score grade.", field: null, origin: "asset" },
      ],
      reasonCodes: ["critical-unresolved", "tokenized-fund-not-graded"],
    });
    const publication = makeWorkerSafetyScoreV9Publication({ cards: [fundCard] });
    await persistSafetyScoreV9Publication(db, { ...currentInput(publication), deferPublicMaterialization: true });
    const raw = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_CACHE_KEYS.scoreIndex)!.value as string;
    const scoreIndex = JSON.parse(raw) as { scores: Record<string, { grade: string | null; notRatedReason?: string }> };
    expect(scoreIndex.scores["buidl-blackrock"]).toMatchObject({
      grade: "NR",
      notRatedReason: "tokenized-fund-not-graded",
    });
  });
});

// Chunk/reader contracts only need more than one 512 KB chunk; the writer's
// D1-over-limit branch needs a stored envelope above 2,000,000 bytes. Few
// cards with one incompressible witness string each reach that size without
// building hundreds of thousands of array elements.
const OVER_LIMIT_CARDS = 6;
const MULTI_CHUNK_CARDS = 25;
const OVER_LIMIT_WITNESS_BYTES = 280_000;

function witnessText(index: number, words: number): string {
  return Array.from({ length: words }, (_, word) => `floor-${index}-${word * 7919 % 104729}`).join(" ");
}

function incompressibleWitnessText(index: number, bytes: number): string {
  const buffer = Buffer.alloc(bytes);
  let state = (0x9e3779b9 ^ Math.imul(index, 2654435761)) >>> 0;
  for (let offset = 0; offset < bytes; offset += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buffer[offset] = state >>> 24;
  }
  return buffer.toString("base64");
}

function largePublication(generation: string, publishedAtSec: number,
  { cards = MULTI_CHUNK_CARDS, words = 6_000, bytes }: { cards?: number; words?: number; bytes?: number } = {}) {
  return makeWorkerSafetyScoreV9Publication({
    publishedAtSec, publicationGenerationId: `report-cards:v9:${generation}`,
    cards: Array.from({ length: cards }, (_, index) => {
      const card: SafetyScoreV9CurrentCard = makeReportCardsV9Card({
        id: index === cards - 1 ? "usdc-circle" : `chunk-coin-${String(index).padStart(2, "0")}`,
      });
      card.witnessTexts = [bytes === undefined ? witnessText(index, words) : incompressibleWitnessText(index, bytes)];
      card.evidence.reasons = [{ code: "unresolved-control-identity", message: "~0", path: "control:incidentState" }];
      return card;
    }),
  });
}

// Both writer variants persist the same admitted bytes; build and serialize
// the over-limit fixture once instead of twice.
let overLimitFixtures: {
  first: ReturnType<typeof largePublication>;
  firstStored: string;
  next: ReturnType<typeof largePublication>;
} | undefined;

async function overLimitFixturesForTest() {
  if (!overLimitFixtures) {
    const shape = { cards: OVER_LIMIT_CARDS, bytes: OVER_LIMIT_WITNESS_BYTES };
    const first = largePublication("first", 120, shape);
    overLimitFixtures = {
      first,
      firstStored: await serializeSafetyScoreV9Publication(first),
      next: largePublication("next", 130, shape),
    };
  }
  return overLimitFixtures;
}

const D1_MAX_VALUE_BYTES = 2_000_000;

/** Reject any cache value over D1's per-value limit, as D1 does. */
function enforceD1ValueLimit(sqlite: DatabaseSync) {
  for (const event of ["INSERT", "UPDATE"]) {
    sqlite.exec(`CREATE TRIGGER d1_value_limit_${event} BEFORE ${event} ON cache
      WHEN length(CAST(NEW.value AS BLOB)) > ${D1_MAX_VALUE_BYTES} BEGIN SELECT RAISE(ABORT, 'D1 value too large'); END`);
  }
}

function publicationChunkRows(sqlite: DatabaseSync) {
  return sqlite.prepare("SELECT key, value, updated_at FROM cache WHERE key >= ? AND key < ? ORDER BY key")
    .all(...SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_RANGE) as { key: string; value: string; updated_at: number }[];
}

/** Replace the writer's sharded row with the historical single-row shape that readers must still accept. */
function seedHistoricalInlineRow(sqlite: DatabaseSync) {
  const row = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_CACHE_KEYS.publication)!;
  const chunks = publicationChunkRows(sqlite);
  const inline = reassembleSafetyScoreV9PublicationStoredValue(row.value as string, chunks);
  sqlite.prepare("DELETE FROM cache WHERE key >= ? AND key < ?").run(...SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_RANGE);
  sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(inline, SAFETY_SCORE_V9_CACHE_KEYS.publication);
  const restore = () => {
    for (const chunk of chunks) sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(chunk.key, chunk.value, chunk.updated_at);
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(row.value as string, SAFETY_SCORE_V9_CACHE_KEYS.publication);
  };
  return { inline, chunks, restore };
}

describe("Safety Score V9 publication payload chunks", () => {
  it("round-trips the exact single-row stored value and rejects missing, reordered or altered chunks", async () => {
    const stored = await serializeSafetyScoreV9Publication(largePublication("roundtrip", 120));
    const sharded = shardSafetyScoreV9PublicationStoredValue(stored);
    expect(sharded.chunks.length).toBeGreaterThan(1);
    for (const chunk of sharded.chunks) expect(chunk.value.length).toBeLessThanOrEqual(SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES);
    expect(sharded.envelope.length).toBeLessThan(4_096);
    expect(JSON.parse(sharded.envelope)).not.toHaveProperty("payload");
    expect(reassembleSafetyScoreV9PublicationStoredValue(sharded.envelope, sharded.chunks)).toBe(stored);
    expect(reassembleSafetyScoreV9PublicationStoredValue(stored, [])).toBe(stored);
    expect(() => reassembleSafetyScoreV9PublicationStoredValue(sharded.envelope, sharded.chunks.slice(1))).toThrow(/payload chunks/);
    expect(() => reassembleSafetyScoreV9PublicationStoredValue(sharded.envelope, [...sharded.chunks].reverse())).toThrow(/out of order/);
    const altered = sharded.chunks.map((chunk, index) => index === 0 ? { ...chunk, value: `A${chunk.value.slice(1)}` } : chunk);
    expect(() => reassembleSafetyScoreV9PublicationStoredValue(sharded.envelope, altered)).toThrow(/digest mismatch/);
    const otherRows = [...sharded.chunks, { key: `${SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_PREFIX}${"0".repeat(64)}:000`, value: "x" }];
    expect(reassembleSafetyScoreV9PublicationFromCacheRows(sharded.envelope, otherRows.reverse())).toBe(stored);
  });

  it("serves every reader identically from the sharded canonical row and a historical inline row", async () => {
    const { sqlite, db } = database();
    const publication = largePublication("current", 120);
    await persistAndMaterialize(db, currentInput(publication));
    const reassembled = await loadSafetyScoreV9Publication(db);
    expect(reassembled).toEqual(publication);
    const expectedFull = await (await handleReportCardsV9(db)).text();
    const detailUrl = new URL("https://example.com/api/report-cards/v9-detail?stablecoin=usdc-circle");
    const expectedDetail = await (await handleReportCardsV9Detail(db, detailUrl)).text();
    const { id, pillars } = publication.cards.find(card => card.ratingStatus === "rated")!;
    const expectedIndex = await loadActiveSafetyScoreIndex(db, undefined, id);
    expect(expectedIndex).toMatchObject({ snapshot: { scorecardPillars: { id, ratings: { backing: { score: pillars.backing.score } } } } });
    const historical = seedHistoricalInlineRow(sqlite);
    const inline = historical.inline;
    const storedBytes = new TextEncoder().encode(inline).byteLength;
    const readers = async () => {
      expect(await loadSafetyScoreV9Publication(db)).toEqual(publication);
      expect((await loadSafetyScoreV9PublicationIdentityEnvelope(db))?.publicationGenerationId).toBe(publication.publicationGenerationId);
      expect(await loadActiveSafetyScoreIndex(db, undefined, id)).toEqual(expectedIndex);
      expect(await loadSafetyPublicationSize(db)).toMatchObject({ kind: "observed", storedBytes });
      expect(await (await handleReportCardsV9(db)).text()).toBe(expectedFull);
      expect(await (await handleReportCardsV9Detail(db, detailUrl)).text()).toBe(expectedDetail);
    };
    await readers();
    historical.restore();
    await readers();
    // Cold reads wait for heavy materialization; they never decode or write.
    sqlite.exec("DELETE FROM safety_score_site_manifests");
    const detail = await handleReportCardsV9Detail(db, detailUrl);
    expect(detail.status).toBe(503);
    expect(detail.headers.get("Cache-Control")).toBe("no-store");
    expect(await detail.json()).toMatchObject({ reason: "v9-public-materialization-pending" });
    expect(sqlite.prepare("SELECT count(*) AS n FROM safety_score_site_manifests").get()!.n).toBe(0);
    await materializeV9AcceptedPublication(db, { publication: reassembled!,
      health: currentInput(publication).publicationHealth, payloadSha256: JSON.parse(inline).payloadSha256 });
    const restoredDetail = await handleReportCardsV9Detail(db, detailUrl);
    expect(restoredDetail.status).toBe(200);
    expect(await restoredDetail.text()).toBe(expectedDetail);
    // A missing chunk fails closed instead of returning a partial payload.
    sqlite.prepare("DELETE FROM cache WHERE key = ?").run(historical.chunks[historical.chunks.length - 1]!.key);
    await expect(loadSafetyScoreV9Publication(db)).rejects.toThrow(/payload chunks/);
  });

  it("replaces a historical inline row with a sharded acceptance", async () => {
    const { sqlite, db } = database();
    await persistAndMaterialize(db, currentInput(largePublication("first", 120)));
    seedHistoricalInlineRow(sqlite);
    const next = largePublication("next", 130);
    await persistAndMaterialize(db, currentInput(next));
    const envelope = JSON.parse(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_CACHE_KEYS.publication)!.value as string);
    expect(envelope).not.toHaveProperty("payload");
    expect(publicationChunkRows(sqlite)).toHaveLength(envelope.payloadChunks.count);
    expect(await loadSafetyScoreV9Publication(db)).toEqual(next);
  });
});

describe("Safety Score V9 sharded publication writer", () => {
  // Multi-megabyte write/read validation exceeds 20s under weekly V8 coverage.
  it.each([false, true])("by default commits an over-row-limit admitted payload as bounded chunks with its envelope (deferred=%s)", async (deferred) => {
    const { sqlite, db } = database();
    enforceD1ValueLimit(sqlite);
    const write = async (publication: ReturnType<typeof largePublication>) => {
      const input = currentInput(publication);
      if (deferred) await persistAndMaterialize(db, input);
      else await persistSafetyScoreV9Publication(db, input);
    };
    const { first, firstStored, next } = await overLimitFixturesForTest();
    expect(new TextEncoder().encode(firstStored).byteLength).toBeGreaterThan(D1_MAX_VALUE_BYTES);
    // A single-row write of the same value is rejected, as D1 would reject it.
    expect(() => sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("inline-witness", firstStored, 1))
      .toThrow(/D1 value too large/);
    await write(first);
    const chunkKeys = () => publicationChunkRows(sqlite).map((row) => row.key);
    const firstKeys = chunkKeys();
    expect(firstKeys.length).toBeGreaterThan(1);
    for (const chunk of publicationChunkRows(sqlite)) expect(chunk.value.length).toBeLessThanOrEqual(SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES);
    const envelope = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_CACHE_KEYS.publication)!.value as string;
    expect(envelope.length).toBeLessThan(4_096);
    expect((await loadSafetyScoreV9PublicationStoredRow(db))?.value).toBe(firstStored);
    expect(await loadSafetyScoreV9Publication(db)).toEqual(first);
    expect((await handleReportCardsV9(db)).status).toBe(200);

    await write(next);
    const nextKeys = chunkKeys();
    expect(nextKeys.length).toBeGreaterThan(1);
    expect(nextKeys.some((key) => firstKeys.includes(key))).toBe(false);
    expect(await loadSafetyScoreV9Publication(db)).toEqual(next);

    // A stale writer's batch rolls back its chunk writes with its envelope.
    await expect(persistSafetyScoreV9Publication(db, currentInput(first))).rejects.toThrow();
    expect(chunkKeys()).toEqual(nextKeys);
  }, 60_000);
});


describe("Safety Score cohort payload chunks", () => {
  it("round-trips exact-cap ASCII and multi-byte JSON without splitting code points", () => {
    for (const value of [
      JSON.stringify("x".repeat(SAFETY_SCORE_COHORT_MAX_BYTES - 2)),
      JSON.stringify("\u20ac".repeat(Math.floor((SAFETY_SCORE_COHORT_MAX_BYTES - 2) / 3))),
      JSON.stringify("\ud83d\udef0".repeat(Math.floor((SAFETY_SCORE_COHORT_MAX_BYTES - 2) / 4))),
    ]) {
      const sharded = shardSafetyScoreV9CohortStoredValue(value);
      expect(reassembleSafetyScoreV9CohortStoredValue(sharded.envelope, sharded.chunks)).toBe(value);
      expect(Buffer.byteLength(sharded.envelope)).toBeLessThan(512);
      expect(sharded.chunks.length).toBeGreaterThanOrEqual(8);
      expect(sharded.chunks.length).toBeLessThanOrEqual(9);
      for (const chunk of sharded.chunks) {
        expect(Buffer.byteLength(chunk.value)).toBeLessThanOrEqual(SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES);
        expect(chunk.value).not.toContain("\ufffd");
        expect(chunk.key.startsWith(SAFETY_SCORE_V9_COHORT_CHUNK_KEY_PREFIX)).toBe(true);
      }
    }
    expect(() => shardSafetyScoreV9CohortStoredValue(JSON.stringify("x".repeat(SAFETY_SCORE_COHORT_MAX_BYTES - 1)))).toThrow(/exceeds/);
  });

  it("retains a literal BOM at a chunk boundary", () => {
    const value = JSON.stringify(`${"x".repeat(SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES - 1)}\ufefftail`);
    const sharded = shardSafetyScoreV9CohortStoredValue(value);
    expect(sharded.chunks[1]!.value.startsWith("\ufeff")).toBe(true);
    expect(reassembleSafetyScoreV9CohortStoredValue(sharded.envelope, sharded.chunks)).toBe(value);
  });

  it("rejects incomplete, reordered, corrupt, oversized and foreign-namespace chunks", () => {
    const sharded = shardSafetyScoreV9CohortStoredValue(JSON.stringify("x".repeat(600_000)));
    expect(() => reassembleSafetyScoreV9CohortStoredValue(sharded.envelope, sharded.chunks.slice(1))).toThrow(/payload chunks/);
    expect(() => reassembleSafetyScoreV9CohortStoredValue(sharded.envelope, [...sharded.chunks].reverse())).toThrow(/out of order/);
    const corrupt = sharded.chunks.map((chunk, index) => index === 0 ? { ...chunk, value: `y${chunk.value.slice(1)}` } : chunk);
    expect(() => reassembleSafetyScoreV9CohortStoredValue(sharded.envelope, corrupt)).toThrow(/digest mismatch/);
    const overCap = sharded.chunks.map((chunk, index) => index === 0 ? { ...chunk, value: `${chunk.value}x` } : chunk);
    expect(() => reassembleSafetyScoreV9CohortStoredValue(sharded.envelope, overCap)).toThrow(/byte length/);
    const foreign = sharded.chunks.map(chunk => ({ ...chunk, key: chunk.key.replace(SAFETY_SCORE_V9_COHORT_CHUNK_KEY_PREFIX, SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_PREFIX) }));
    expect(() => reassembleSafetyScoreV9CohortStoredValue(sharded.envelope, foreign)).toThrow(/out of order/);
    expect(() => reassembleSafetyScoreV9CohortStoredValue(`${sharded.envelope} `, sharded.chunks)).toThrow(/canonical/);
    const shardedPub = shardSafetyScoreV9PublicationStoredValue(JSON.stringify({ payload: "x".repeat(600_000), payloadSha256: "a".repeat(64) }));
    expect(() => reassembleSafetyScoreV9PublicationStoredValue(`${shardedPub.envelope} `, shardedPub.chunks)).toThrow(/canonical/);
    const envelope = JSON.parse(sharded.envelope);
    envelope.payloadChunks.payloadBytes = SAFETY_SCORE_COHORT_MAX_BYTES + 1;
    expect(() => reassembleSafetyScoreV9CohortStoredValue(stableJsonStringifyV1(envelope), sharded.chunks)).toThrow();
    envelope.payloadChunks.payloadBytes = 600_002;
    envelope.payloadSha256 = "f".repeat(64);
    expect(() => reassembleSafetyScoreV9CohortStoredValue(stableJsonStringifyV1(envelope), sharded.chunks)).toThrow(/coherent/);
  });

  it("isolates namespaces and rolls back chunk cleanup/writes with a failed envelope commit", async () => {
    const { sqlite, db } = database();
    const canonical = shardSafetyScoreV9PublicationStoredValue(JSON.stringify({ payload: "a".repeat(600_000), payloadSha256: "a".repeat(64) }));
    await db.batch(shardedSafetyScoreV9PublicationChunkStatements(db, canonical, "a".repeat(64), 110));
    const first = shardSafetyScoreV9CohortStoredValue(JSON.stringify("b".repeat(600_000)));
    const write = (sharded: typeof first, clock: number) => db.batch([
      ...shardedSafetyScoreV9CohortChunkStatements(db, sharded, clock),
      db.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(SAFETY_SCORE_V9_CACHE_KEYS.cohort, sharded.envelope, clock),
    ]);
    await write(first, 110);
    const second = shardSafetyScoreV9CohortStoredValue(JSON.stringify("c".repeat(600_000)));
    await write(second, 120);
    const snapshot = cacheRows(sqlite);
    expect(snapshot.filter(row => String(row.key).startsWith(SAFETY_SCORE_V9_COHORT_CHUNK_KEY_PREFIX)).map(row => row.key))
      .toEqual(second.chunks.map(chunk => chunk.key));
    expect(snapshot.filter(row => String(row.key).startsWith(SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_PREFIX))).toHaveLength(canonical.chunks.length);
    sqlite.exec(`CREATE TRIGGER reject_cohort BEFORE UPDATE ON cache WHEN NEW.key = '${SAFETY_SCORE_V9_CACHE_KEYS.cohort}' BEGIN SELECT RAISE(ABORT, 'failed cohort commit'); END`);
    await expect(write(first, 130)).rejects.toThrow(/failed cohort commit/);
    expect(cacheRows(sqlite)).toEqual(snapshot);
    await db.batch([db.prepare("DELETE FROM cache WHERE key >= ? AND key < ?").bind(...SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_RANGE)]);
    expect(cacheRows(sqlite).filter(row => String(row.key).startsWith(SAFETY_SCORE_V9_COHORT_CHUNK_KEY_PREFIX))).toHaveLength(second.chunks.length);
  });
});
