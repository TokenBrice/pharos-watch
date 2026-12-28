import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeWorkerSafetyScoreV9Publication as mkPub, makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import {
  loadSafetyScoreV9Publication as loadPub,
  loadSafetyScoreV9PublicationIdentityEnvelope as loadIdEnv,
  loadSafetyScoreV9PublicationIdentityEnvelopeForHealth as loadIdEnvHealth,
  persistSafetyScoreV9Publication as persist,
  persistSafetyScoreV9PublicationAttempt as persistAttempt,
  SafetyScoreV9PublicationIdentityUnreadableError,
} from "../safety-score-v9/publication-store";
import { loadSafetyScoreV9PublicationHealth as loadHealth } from "../safety-score-v9/publication-health";
import { SAFETY_SCORE_V9_CACHE_KEYS as K } from "../safety-score-v9/publication-cache-keys";
import {
  parseSafetyScoreV9PublicationProvenance,
  SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY as PROVENANCE_KEY,
} from "../safety-score-v9/publication-provenance";
import { projectSafetyScoreV9PublicationToPublicSnapshot } from "../report-cards-v9-projection";
import {
  loadSafetyScoreV9PublicationAttempt as loadAttempt,
  loadSafetyScoreV9FailedPublicationAttempt as loadFailedAttempt,
  type V9PublicationAttempt,
} from "../safety-score-v9/publication-attempts";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { currentInput, persistAndMaterialize } from "./safety-score-v9-publication-store.test-support";
import { stableJsonStringifyV1 as sjson } from "@shared/lib/stable-json";
import { bytesToBase64 } from "@shared/lib/base64";
import {
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY as REPLAY_KEY,
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY as REPLAY_BASE_KEY,
  serializeSafetyScoreV9Publication as serializePub,
} from "../safety-score-v9/publication-codec";
import { PUBLICATION_DICTIONARY_MAX_READ_PACKED_BYTES as MAX_PACKED } from "../safety-score-v9/publication-dictionary";
import { handleReportCardsV9 as hFull } from "../../api/report-cards-v9";
import {
  V9_PUBLIC_MATERIALIZATION_CACHE_KEY as MAT_KEY,
  loadV9PublicMaterializedResponse as loadMat,
  materializeV9AcceptedPublication as materializePub, stageV9PublicMaterialization, v9StagedPublicMaterializationStatements,
} from "../report-cards-v9-materialization";
import { readV9MaterializationState } from "../v9-slot-window";
import {
  buildSafetyScoreV9AcceptedProjections as buildProj,
  parseSafetyScoreV9AcceptedBaselineProjection as parseBaseProj,
  parseSafetyScoreV9LenderCollateralProjection as parseLenderProj,
} from "../safety-score-v9/accepted-projections";
import {
  loadSafetyScoreV9AcceptedBaselineState as loadBaseState,
  loadSafetyScoreV9LenderCollateralState as loadLenderState,
} from "../safety-score-v9/accepted-projection-readers";
import {
  SAFETY_SCORE_V9_COHORT_CHUNK_KEY_PREFIX as COHORT_PFX,
  SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_PREFIX as PUB_PFX,
  shardSafetyScoreV9CohortStoredValue as shardCohort,
  reassembleSafetyScoreV9CohortStoredValue as reassembleCohort,
  shardedSafetyScoreV9CohortChunkStatements as cohortChunkStmts,
  shardedSafetyScoreV9PublicationChunkStatements as pubChunkStmts,
  SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_RANGE as PUB_RANGE,
  SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES as CHUNK_MAX,
  reassembleSafetyScoreV9PublicationFromCacheRows as reassemblePubRows,
  reassembleSafetyScoreV9PublicationStoredValue as reassemblePub,
  shardSafetyScoreV9PublicationStoredValue as shardPub,
  loadSafetyScoreV9PublicationStoredRow as loadStoredRow,
} from "../safety-score-v9/publication-chunks";
import { SAFETY_SCORE_COHORT_MAX_BYTES as COHORT_MAX } from "@shared/types/safety-score-cohort";
import { makeReportCardsV9Card } from "@shared/test-utils/report-cards-v9";
import type { SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";
import { loadActiveSafetyScoreIndex } from "../safety-score-index";
import { loadActiveSafetyScoreCohort } from "../safety-score-active-source";
import { loadSafetyPublicationSize } from "../status/safety-publication-size";
import { handleReportCardsV9Detail as hDetail, handleReportCardsV9Table as hTable } from "../../api/report-cards-v9-projections";

const pubFx = (publicationGenerationId: string, publishedAtSec: number) => mkPub({ publicationGenerationId, publishedAtSec });
type Publication = ReturnType<typeof mkPub>;
type PublicationHealth = ReturnType<typeof currentInput>["publicationHealth"];
const deferredInput = (pub: Publication) => ({ ...currentInput(pub), deferPublicMaterialization: true });
const replayInput = (pub: Publication, base: string, delta: string) => ({ ...currentInput(pub), publicationReplayBaseValue: base, publicationReplayCaptureValue: delta });
const detailUrlFor = (coinId: string) => new URL(`https://example.com/api/report-cards/v9-detail?stablecoin=${coinId}`);
const heldAttempt = (attemptedAtSec: number): V9PublicationAttempt => ({
  schemaVersion: 1, attemptedAtSec, outcome: "held", publicationGenerationId: null, quarantines: [], affectedAssetIds: [],
});
const heldHealth = (atSec: number): PublicationHealth => ({
  schemaVersion: 2, status: "held", acceptedPublicationGenerationId: null, acceptedAtSec: null, attemptedAtSec: atSec, heldSinceSec: atSec, reasons: [{ code: "dex-stale" }],
});
const heldInput = (publicationHealth: PublicationHealth) => ({
  publicationHealth, publicationAttempt: heldAttempt(publicationHealth.attemptedAtSec), publicationClockSec: publicationHealth.attemptedAtSec,
});
const cacheRows = (s: DatabaseSync) => s.prepare("SELECT key, value, updated_at FROM cache ORDER BY key").all();
const getV = (s: DatabaseSync, key: string) => s.prepare("SELECT value FROM cache WHERE key = ?").get(key)?.value as string | undefined;
const setV = (s: DatabaseSync, key: string, v: string) => s.prepare("UPDATE cache SET value = ? WHERE key = ?").run(v, key);
const setVU = (s: DatabaseSync, key: string, v: string, t: number) => s.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?").run(v, t, key);
const insVU = (s: DatabaseSync, key: string, v: string, t: number) => s.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(key, v, t);
const { open: database, closeAll } = createLatestSchemaFixtureTracker();
afterEach(() => { vi.useRealTimers(); closeAll(); });

describe("Safety Score V9 publication store", () => {
  it("reads accepted dictionary rows through full, identity and prior-publication readers", async () => {
    const { sqlite, db } = database();
    const pub = mkPub();
    await persist(db, currentInput(pub));
    setV(sqlite, K.publication, await serializePub(pub));
    expect(await loadPub(db)).toEqual(pub);
    expect(await loadIdEnv(db)).not.toBeNull();
    expect(await loadBaseState(db)).toMatchObject({ kind: "accepted" });
    expect(await loadLenderState(db)).toMatchObject({ kind: "accepted" });
  });

  it.each(["legacy-storage-v1", "bare-schema-8-json", "oversized-packed-bytes"] as const)(
    "rejects %s publication rows with matching sidecars across full and metadata-only readers", async variant => {
      const { sqlite, db } = database();
      const pub = mkPub();
      await persist(db, currentInput(pub));
      const curEnv = JSON.parse(await serializePub(pub)) as Record<string, unknown>;
      let invalid: string;
      if (variant === "legacy-storage-v1") {
        const payload = Buffer.from(sjson(pub)), compressed = gzipSync(payload);
        const { packedBytes: _p, ...base } = curEnv;
        invalid = sjson({
          ...base, storageSchemaVersion: 1, encoding: "gzip-base64",
          payloadSha256: createHash("sha256").update(payload).digest("hex"),
          uncompressedBytes: payload.byteLength, compressedBytes: compressed.byteLength,
          payload: bytesToBase64(new Uint8Array(compressed)),
        });
      } else invalid = variant === "bare-schema-8-json" ? sjson(pub) : sjson({ ...curEnv, packedBytes: MAX_PACKED + 1 });
      setV(sqlite, K.publication, invalid);
      await expect(loadPub(db)).rejects.toThrow(variant === "oversized-packed-bytes" ? /packedBytes|15048577/ : /storageSchemaVersion/);
      expect(await loadIdEnv(db)).toBeNull();
      await expect(loadIdEnvHealth(db)).rejects.toThrow(SafetyScoreV9PublicationIdentityUnreadableError);
      expect(await loadActiveSafetyScoreIndex(db)).toMatchObject({ kind: "error", reason: "safety-score-index-publication-mismatch", snapshot: null });
      expect(await loadActiveSafetyScoreCohort(db)).toMatchObject({ kind: "error", reason: "safety-cohort-publication-invalid", snapshot: null });
      expect(await loadBaseState(db)).toEqual({ kind: "unavailable", reason: "publication-invalid" });
      expect(await loadLenderState(db)).toEqual({ kind: "unavailable", reason: "publication-invalid" });
      await expect(loadMat(db)).rejects.toThrow(/v9-public-canonical-marker-invalid/);
    },
  );

  describe.each([
    ["baseline", K.acceptedBaseline, loadBaseState],
    ["lender", K.lenderCollateral, loadLenderState],
  ] as const)("%s compact accepted reader", (_name, projectionKey, loadState) => {
    it.each(["current", "held"] as const)("admits matching %s health with one compact SELECT", async status => {
      const { sqlite, db } = database();
      const pub = mkPub();
      await persist(db, currentInput(pub));
      const health = currentInput(pub).publicationHealth;
      if (status === "held") Object.assign(health, { status, attemptedAtSec: health.attemptedAtSec + 30, heldSinceSec: health.attemptedAtSec + 10, reasons: [{ code: "dex-stale" }] });
      setVU(sqlite, K.publicationHealth, sjson(health), health.attemptedAtSec);
      // The accepted payload is intentionally undecodable: only its identity may be read.
      const stored = JSON.parse(getV(sqlite, K.publication)!);
      stored.payload = "not-base64";
      setV(sqlite, K.publication, sjson(stored));
      const prepare = vi.spyOn(db, "prepare");
      expect(await loadState(db)).toMatchObject({ kind: "accepted", health, projection: { publicationResultDigest: pub.resultDigest, publishedAtSec: pub.publishedAtSec } });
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
      await persist(db, currentInput(mkPub()));
      const env = JSON.parse(getV(sqlite, K.publication)!);
      env.identity[field] = field.endsWith("Digest") ? "f".repeat(64)
        : field === "baseInputGenerationId" ? "report-cards-input:v1:" + "f".repeat(64) : "different";
      setV(sqlite, K.publication, sjson(env));
      expect(await loadState(db)).toEqual({ kind: "unavailable", reason: "publication-mismatch" });
    });

    it.each([
      ["projection-missing", "projection-missing"], ["projection-malformed", "projection-invalid"],
      ["projection-schema", "projection-invalid"], ["projection-source-clock", "projection-invalid"],
      ["projection-noncanonical", "projection-invalid"], ["projection-clock", "projection-invalid"],
      ["publication-missing", "publication-invalid"], ["publication-malformed", "publication-invalid"],
      ["publication-identity", "publication-invalid"], ["publication-clock", "publication-mismatch"],
      ["health-missing", "health-unavailable"], ["health-malformed", "health-unavailable"],
      ["health-clock", "health-unavailable"], ["health-generation", "health-mismatch"],
      ["health-accepted-clock", "health-mismatch"],
    ] as const)("rejects %s", async (scenario, reason) => {
      const { sqlite, db } = database();
      const pub = mkPub();
      await persist(db, currentInput(pub));
      const key = scenario.startsWith("projection") ? projectionKey : scenario.startsWith("publication") ? K.publication : K.publicationHealth;
      if (scenario.endsWith("-missing")) sqlite.prepare("DELETE FROM cache WHERE key = ?").run(key);
      else if (scenario.endsWith("-malformed")) setV(sqlite, key, "{");
      else if (scenario === "projection-schema" || scenario === "projection-source-clock") {
        const proj = JSON.parse(getV(sqlite, key)!);
        if (scenario === "projection-schema") proj.schemaVersion = 2;
        else proj.asOfSec = proj.publishedAtSec + 1;
        setV(sqlite, key, sjson(proj));
      } else if (scenario === "projection-noncanonical") sqlite.prepare("UPDATE cache SET value = value || ' ' WHERE key = ?").run(key);
      else if (scenario === "publication-identity") setV(sqlite, key, "{}");
      else if (scenario === "health-generation" || scenario === "health-accepted-clock") {
        const health = currentInput(pub).publicationHealth;
        if (scenario === "health-generation") health.acceptedPublicationGenerationId = "different";
        else health.acceptedAtSec = pub.publishedAtSec - 1;
        setV(sqlite, key, sjson(health));
      } else sqlite.prepare("UPDATE cache SET updated_at = updated_at + 1 WHERE key = ?").run(key);
      expect(await loadState(db)).toEqual({ kind: "unavailable", reason });
    });

    it.each(["absent", "held-bootstrap", "failed-attempt", "held-attempt", "missing-outcome-attempt"] as const)(
      "bootstraps only without accepted witnesses (%s)", async scenario => {
        const { sqlite, db } = database();
        let health = null;
        if (scenario === "held-bootstrap") {
          health = heldHealth(100);
          insVU(sqlite, K.publicationHealth, sjson(health), 100);
        }
        if (scenario.endsWith("-attempt")) insVU(sqlite, K.publicationAttempt, sjson(scenario === "missing-outcome-attempt" ? {} : { outcome: scenario === "failed-attempt" ? "failed" : "held" }), 100);
        expect(await loadState(db)).toEqual({ kind: "bootstrap", health });
      },
    );

    it.each([
      ["replay-only", [REPLAY_KEY]], ["replay-base-only", [REPLAY_BASE_KEY]], ["replay-pair", [REPLAY_KEY, REPLAY_BASE_KEY]],
      ["index-only", [K.scoreIndex]], ["baseline-only", [K.acceptedBaseline]], ["lender-only", [K.lenderCollateral]],
      ["published-attempt-only", [K.publicationAttempt]], ["published-partial-attempt-only", [K.publicationAttempt]],
    ] as const)("never bootstraps %s orphans", async (scenario, retained) => {
      const { sqlite, db } = database();
      await persist(db, replayInput(mkPub(), "base", "delta"));
      if (scenario === "published-partial-attempt-only") setV(sqlite, K.publicationAttempt, sjson({ outcome: "published-partial" }));
      for (const row of sqlite.prepare("SELECT key FROM cache").all()) {
        if (!retained.some(key => key === row.key)) sqlite.prepare("DELETE FROM cache WHERE key = ?").run(row.key);
      }
      expect(await loadState(db)).toMatchObject({ kind: "unavailable" });
    });

    it.each(["malformed", "accepted-health"] as const)("rejects %s health without accepted rows", async scenario => {
      const { sqlite, db } = database();
      const health = currentInput(mkPub()).publicationHealth;
      insVU(sqlite, K.publicationHealth, scenario === "malformed" ? "{" : sjson(health), health.attemptedAtSec);
      expect(await loadState(db)).toEqual({ kind: "unavailable", reason: scenario === "malformed" ? "health-unavailable" : "health-mismatch" });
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
      const original = db.prepare.bind(db), prepare = vi.spyOn(db, "prepare");
      await expect(loadState(db, before.signal)).rejects.toThrow("cancelled-before");
      expect(prepare).not.toHaveBeenCalled();
      const after = new AbortController();
      prepare.mockImplementation(q => { const st = original(q); queueMicrotask(() => after.abort(new Error("cancelled-after"))); return st; });
      await expect(loadState(db, after.signal)).rejects.toThrow("cancelled-after");
      prepare.mockRestore();
    });
  });

  it("derives the index and both read models from the same immutable normalized publication", async () => {
    const { sqlite, db } = database();
    const pub = mkPub();
    pub.cards[0]!.pillars.backing.supportedComponentKeys = ["z", "a"];
    let admitted: typeof pub | undefined;
    await persist(db, {
      ...currentInput(pub),
      buildAcceptedProjections: v => {
        expect(Object.isFrozen(v.cards[0]!.pillars.backing)).toBe(true);
        expect(v.cards[0]!.pillars.backing.supportedComponentKeys).toEqual(["a", "z"]);
        admitted = v;
        return buildProj(v);
      },
    });
    const read = (key: string) => {
      const r = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(key) as { value: string; updated_at: number };
      return { value: r.value, updatedAt: r.updated_at };
    };
    expect(await loadPub(db)).toEqual(admitted);
    const baseline = parseBaseProj(read(K.acceptedBaseline)), lender = parseLenderProj(read(K.lenderCollateral));
    expect(baseline.safetyScoreIdentity).toEqual(lender.safetyScoreIdentity);
    expect(baseline.publicationResultDigest).toBe(admitted!.resultDigest);
    expect(lender.publicationResultDigest).toBe(admitted!.resultDigest);
    const index = JSON.parse(read(K.scoreIndex).value);
    expect(index.safetyScoreIdentity).toEqual(baseline.safetyScoreIdentity);
    expect(index.scores[admitted!.cards[0]!.id]).toMatchObject({ score: admitted!.cards[0]!.score, grade: admitted!.cards[0]!.grade });
    expect(pub.cards[0]!.pillars.backing.supportedComponentKeys).toEqual(["z", "a"]);
    expect(Object.isFrozen(pub.cards[0])).toBe(false);
  });

  it.each(["acceptedBaseline", "lenderCollateral", "cohort", "publicationAttempt"] as const)(
    "rolls back every accepted row and replay transport when %s fails its constraint", async field => {
      const { sqlite, db } = database();
      await persist(db, replayInput(mkPub({ publishedAtSec: 110 }), "prior-base", "prior-delta"));
      const before = cacheRows(sqlite);
      sqlite.exec(`CREATE TRIGGER reject_projection BEFORE UPDATE ON cache WHEN NEW.key = '${K[field]}' BEGIN SELECT RAISE(ABORT, 'forced constraint failure'); END`);
      await expect(persist(db, replayInput(pubFx("report-cards:v9:next", 120), "next-base", "next-delta"))).rejects.toThrow();
      expect(cacheRows(sqlite)).toEqual(before);
    },
  );

  it.each(["baseline", "lender", "cohort"] as const)("fences equal-clock conflicting %s projection bytes but allows identical acceptance", async field => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { sqlite, db } = database();
      const input = replayInput(mkPub(), "base", "delta");
      await persist(db, input);
      const before = cacheRows(sqlite);
      await persist(db, input);
      expect(cacheRows(sqlite)).toEqual(before);
      await expect(persist(db, { ...input, buildAcceptedProjections: v => { const p = buildProj(v); return { ...p, [field]: p[field] + " " }; } })).rejects.toThrow();
      expect(cacheRows(sqlite)).toEqual(before);
    } finally { vi.useRealTimers(); }
  });

  it("rejects a superseded prior envelope and rolls back all cohort acceptance rows", async () => {
    const { sqlite, db } = database();
    await persist(db, deferredInput(mkPub({ publishedAtSec: 110 })));
    const origBatch = db.batch.bind(db);
    let concurrentRows: unknown;
    vi.spyOn(db, "batch").mockImplementationOnce(async stmts => {
      await persist(db, deferredInput(pubFx("report-cards:v9:concurrent", 115)));
      concurrentRows = cacheRows(sqlite);
      return origBatch(stmts);
    });
    await expect(persist(db, deferredInput(pubFx("report-cards:v9:next", 120)))).rejects.toThrow();
    expect(cacheRows(sqlite)).toEqual(concurrentRows);
  });

  it("rejects projection construction failure before committing any accepted row", async () => {
    const { sqlite, db } = database();
    await expect(persist(db, { ...currentInput(mkPub()), buildAcceptedProjections: () => { throw new Error("projection admission failed"); } })).rejects.toThrow("projection admission failed");
    expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([]);
  });

  it.each(["card", "legacy-schema", "unsupported-schema", "chronology", "membership", "foreign-gap", "parent", "health-clock", "unpublished"] as const)(
    "refuses invalid %s before any accepted D1 write", async scenario => {
      const { sqlite, db } = database();
      const pub = mkPub();
      if (scenario === "card") pub.cards[0]!.scoreTrace.evidenceResponsibility.totalFactCount = -1;
      if (scenario === "legacy-schema") Object.assign(pub, { schemaVersion: 6 });
      if (scenario === "unsupported-schema") Object.assign(pub, { schemaVersion: 9 });
      if (scenario === "chronology") pub.asOfSec = pub.publishedAtSec + 1;
      if (scenario === "membership") pub.cards.push(structuredClone(pub.cards[0]!));
      if (scenario === "foreign-gap") pub.cards[0]!.foreignCauseGapRefs = [0];
      if (scenario === "parent") pub.cards[0]!.dependencies.serial = [{ upstreamAssetId: pub.cards[0]!.id, score: null, blocked: false, ratingStatus: "pipeline-gap", partialEvidence: null }];
      const input = currentInput(pub);
      if (scenario === "health-clock") input.publicationHealth.acceptedAtSec = pub.publishedAtSec + 1;
      if (scenario === "unpublished") delete input.publication;
      await expect(persist(db, input)).rejects.toThrow();
      expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([]);
    },
  );

  it.each(["publicationReplayCaptureValue", "publicationReplayBaseValue"] as const)("rejects a torn accepted replay pair with only %s", async field => {
    const { db } = database();
    await expect(persist(db, { ...currentInput(mkPub()), [field]: "unpaired" })).rejects.toThrow("both base and delta or neither");
    await expect(loadPub(db)).resolves.toBeNull();
  });

  it("rejects a health advance when the publication row is already newer", async () => {
    const { sqlite, db } = database();
    const older = pubFx("report-cards:v9:older", 100), newer = pubFx("report-cards:v9:newer", 200), incoming = pubFx("report-cards:v9:incoming", 150);
    const olderHealth = currentInput(older).publicationHealth;
    await persist(db, currentInput(older));
    const olderRow = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(K.publicationHealth) as { value: string; updated_at: number };
    await persist(db, replayInput(newer, "accepted-base", "accepted-delta"));
    setVU(sqlite, K.publicationHealth, olderRow.value, olderRow.updated_at);
    await expect(persist(db, replayInput(incoming, "stale-base", "stale-delta"))).rejects.toThrow(/Stale or conflicting Safety Score v9 publication/);
    await expect(loadPub(db)).resolves.toEqual(newer);
    await expect(loadHealth(db)).resolves.toEqual(olderHealth);
    await expect(loadAttempt(db)).resolves.toMatchObject({ attemptedAtSec: 200, publicationGenerationId: newer.publicationGenerationId });
    expect(getV(sqlite, REPLAY_KEY)).toBe("accepted-delta");
    expect(getV(sqlite, REPLAY_BASE_KEY)).toBe("accepted-base");
  });

  it("rejects held health that loses the retained publication identity", async () => {
    const { db } = database();
    const pub = mkPub({ publishedAtSec: 110 }), curHealth = currentInput(pub).publicationHealth;
    await persist(db, currentInput(pub));
    await expect(persist(db, heldInput({ ...heldHealth(120), reasons: [{ code: "assessment-failed", detail: "read failed" }] }))).rejects.toThrow(/does not match the stored publication/);
    await expect(loadHealth(db)).resolves.toEqual(curHealth);
  });

  it("rejects current publication writes missing per-fact disclosure paths", async () => {
    const { db } = database();
    const pub = mkPub({ policyVersion: "9.19", publishedAtSec: 110 });
    delete (pub.cards[0]!.scoreTrace as { evidenceResponsibility: { facts?: unknown } }).evidenceResponsibility.facts;
    await expect(persist(db, currentInput(pub))).rejects.toMatchObject({ issues: expect.arrayContaining([expect.objectContaining({ path: ["cards", 0, "scoreTrace", "evidenceResponsibility", "facts"] })]) });
    await expect(loadPub(db)).resolves.toBeNull();
  });

  it("replaces an older publication that the current reader cannot parse", async () => {
    const { sqlite, db } = database();
    await persist(db, currentInput(pubFx("report-cards:v9:older", 100)));
    setV(sqlite, K.publication, "{\"legacy\":true}");
    await expect(loadPub(db)).rejects.toThrow();
    const replacement = pubFx("report-cards:v9:replacement", 110);
    await persist(db, currentInput(replacement));
    await expect(loadPub(db)).resolves.toEqual(replacement);
    await expect(loadHealth(db)).resolves.toMatchObject({ status: "current", acceptedPublicationGenerationId: replacement.publicationGenerationId });
  });

  it("supports the initial held bootstrap before a publication exists", async () => {
    const { db } = database();
    const health = heldHealth(100);
    await persist(db, heldInput(health));
    await expect(loadPub(db)).resolves.toBeNull();
    await expect(loadHealth(db)).resolves.toEqual(health);
  });

  it.each(["dex-stale", "coverage-floor-failed", "assessment-failed"] as const)(
    "persists a first held %s over schema-1 health without exposing the retired publication", async code => {
      const { sqlite, db } = database();
      const pub = mkPub({ publishedAtSec: 100 });
      await persist(db, currentInput(pub));
      const legacyEnv = JSON.parse(await serializePub(pub)), payload = Buffer.from(sjson({ ...pub, schemaVersion: 6 }));
      const packed = Buffer.concat([Buffer.from("[]\n"), payload]), compressed = gzipSync(packed);
      const legacyPub = sjson({
        ...legacyEnv, payloadSha256: createHash("sha256").update(payload).digest("hex"),
        uncompressedBytes: payload.byteLength, packedBytes: packed.byteLength, compressedBytes: compressed.byteLength, payload: bytesToBase64(compressed),
      });
      setV(sqlite, K.publication, legacyPub);
      setV(sqlite, K.publicationHealth, sjson({ ...currentInput(pub).publicationHealth, schemaVersion: 1 }));
      const health = {
        ...currentInput(pub).publicationHealth, status: "held" as const, attemptedAtSec: 120, heldSinceSec: 120,
        reasons: code === "coverage-floor-failed" ? [{ code, floorIds: ["active-assets"] }] : code === "assessment-failed" ? [{ code, detail: "Capture assessment failed." }] : [{ code }],
      };
      await expect(persist(db, heldInput({ ...health, attemptedAtSec: 100, heldSinceSec: 100 }))).rejects.toThrow(/health cutover/);
      await persist(db, heldInput(health));
      await expect(loadHealth(db)).resolves.toEqual(health);
      await expect(loadAttempt(db)).resolves.toMatchObject({ attemptedAtSec: 120, outcome: "held" });
      expect(getV(sqlite, K.publication)).toBe(legacyPub);
      await expect(loadPub(db)).rejects.toThrow("Unsupported Safety Score publication schema 6");
      const heldResp = await hFull(db);
      expect(heldResp.status).toBe(503);
      expect(heldResp.headers.get("Cache-Control")).toBe("no-store");
      expect(await heldResp.json()).toMatchObject({ reason: "v9-public-materialization-pending" });
      const replacement = mkPub({ publishedAtSec: 130, publicationGenerationId: "report-cards:v9:first-current" });
      await persist(db, currentInput(replacement));
      const curResp = await hFull(db);
      expect(curResp.status).toBe(200);
      expect(await curResp.json()).toMatchObject({ safetyScoreIdentity: { publicationGenerationId: replacement.publicationGenerationId }, publicationHealth: { schemaVersion: 2, status: "current" } });
    },
  );

  it("conflicts when a current publication commits between a held read and final batch", async () => {
    const { sqlite, db } = database();
    const older = pubFx("report-cards:v9:older", 100), newer = pubFx("report-cards:v9:newer", 200);
    await persist(db, currentInput(older));
    const olderRows = cacheRows(sqlite) as Array<{ key: string; value: string; updated_at: number }>;
    await persist(db, currentInput(newer));
    const newerRows = cacheRows(sqlite) as Array<{ key: string; value: string; updated_at: number }>;
    for (const r of olderRows) setVU(sqlite, r.key, r.value, r.updated_at);
    let raced = false;
    const installNewer = () => { raced = true; for (const r of newerRows) setVU(sqlite, r.key, r.value, r.updated_at); };
    const racingDb = {
      ...db,
      batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
        if (!raced && stmts.length === 1) { const res = await db.batch<T>(stmts); installNewer(); return res; }
        if (!raced) installNewer();
        return db.batch<T>(stmts);
      },
    } as D1Database;
    await expect(persist(racingDb, heldInput({
      ...heldHealth(300), acceptedPublicationGenerationId: older.publicationGenerationId, acceptedAtSec: older.publishedAtSec,
    }))).rejects.toThrow();
    await expect(loadPub(db)).resolves.toEqual(newer);
    await expect(loadHealth(db)).resolves.toMatchObject({ status: "current", acceptedPublicationGenerationId: newer.publicationGenerationId, attemptedAtSec: newer.publishedAtSec });
    await expect(loadAttempt(db)).resolves.toMatchObject({ outcome: "published-clean", publicationGenerationId: newer.publicationGenerationId, attemptedAtSec: newer.publishedAtSec });
  });

  const readProjections = (s: DatabaseSync) =>
    s.prepare("SELECT * FROM cache WHERE key IN (?, ?, ?, ?) ORDER BY key").all(K.acceptedBaseline, K.lenderCollateral, K.cohort, K.scorecardPillars);

  it("publishes canonical ratings and advances held health without replacing them", async () => {
    const { sqlite, db } = database();
    const pub = mkPub({ publishedAtSec: 110 }), curHealth = currentInput(pub).publicationHealth;
    await persist(db, currentInput(pub));
    await expect(loadPub(db)).resolves.toEqual(pub);
    await expect(loadHealth(db)).resolves.toEqual(curHealth);
    await expect(loadAttempt(db)).resolves.toMatchObject({ outcome: "published-clean", publicationGenerationId: pub.publicationGenerationId });
    expect(sqlite.prepare("SELECT key FROM cache ORDER BY key").all().map(r => String(r.key)).filter(k => !k.startsWith(COHORT_PFX) && !k.startsWith(PUB_PFX)))
      .toEqual([K.publication, K.acceptedBaseline, K.cohort, K.lenderCollateral, K.publicationAttempt, K.publicationHealth, K.scoreIndex, K.scorecardPillars, MAT_KEY].sort());
    const projRows = readProjections(sqlite);
    await persist(db, heldInput({ ...curHealth, status: "held", attemptedAtSec: 120, heldSinceSec: 120, reasons: [{ code: "dex-stale" }] }));
    expect(readProjections(sqlite)).toEqual(projRows);
    await expect(loadPub(db)).resolves.toEqual(pub);
    await expect(loadHealth(db)).resolves.toMatchObject({ status: "held", attemptedAtSec: 120, acceptedPublicationGenerationId: pub.publicationGenerationId });
  });

  it("writes/deletes the private provenance sidecar atomically without adding evaluatorCommitSha to stored or public schemas", async () => {
    const { sqlite, db } = database();
    const shaA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const pub1 = pubFx("report-cards:v9:prov-1", 110);

    await expect(persist(db, { ...currentInput(pub1), evaluatorCommitSha: "not-a-sha" })).rejects.toThrow();
    expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([]);

    await persist(db, { ...currentInput(pub1), evaluatorCommitSha: shaA });

    const provenanceRow = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(PROVENANCE_KEY) as
      { value: string; updated_at: number } | undefined;
    expect(provenanceRow).toBeDefined();
    expect(provenanceRow!.updated_at).toBe(pub1.publishedAtSec);
    expect(parseSafetyScoreV9PublicationProvenance(provenanceRow!.value, { requireCanonical: true })).toEqual({
      schemaVersion: 1,
      publicationGenerationId: pub1.publicationGenerationId,
      evaluationBuildDigest: pub1.evaluationBuildDigest,
      evaluatorCommitSha: shaA,
      publishedAtSec: pub1.publishedAtSec,
    });

    // Mixed-version / rollback safety: zero evaluatorCommitSha keys in stored D1 envelope, scoreIndex, or public wire snapshot.
    const storedEnvelopeRaw = getV(sqlite, K.publication)!;
    const scoreIndexRaw = getV(sqlite, K.scoreIndex)!;
    const publicSnapshot = projectSafetyScoreV9PublicationToPublicSnapshot(pub1, currentInput(pub1).publicationHealth);
    const httpResponseText = await (await hFull(db)).text();
    for (const serialized of [storedEnvelopeRaw, scoreIndexRaw, JSON.stringify(publicSnapshot), httpResponseText]) {
      expect(serialized).not.toContain("evaluatorCommitSha");
    }
    expect("evaluatorCommitSha" in (await loadIdEnv(db))!).toBe(false);

    // Held health leaves the retained accepted provenance sidecar untouched.
    await persist(db, heldInput({
      ...currentInput(pub1).publicationHealth,
      status: "held",
      attemptedAtSec: 120,
      heldSinceSec: 120,
      reasons: [{ code: "dex-stale" }],
    }));
    expect(sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(PROVENANCE_KEY)).toEqual(provenanceRow);

    // A newer accepted publication without evaluatorCommitSha atomically deletes the prior sidecar.
    const pub2 = pubFx("report-cards:v9:prov-2", 130);
    await persist(db, currentInput(pub2));
    expect(sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(PROVENANCE_KEY)).toBeUndefined();

    // A failed atomic batch rolls back provenance deletion/writes cleanly.
    const pub3 = pubFx("report-cards:v9:prov-3", 140);
    await persist(db, { ...currentInput(pub3), evaluatorCommitSha: shaA });
    const beforeFail = cacheRows(sqlite);
    sqlite.exec(`CREATE TRIGGER reject_prov_rollback BEFORE UPDATE ON cache WHEN NEW.key = '${K.publicationAttempt}' BEGIN SELECT RAISE(ABORT, 'forced rollback'); END`);
    await expect(persist(db, currentInput(pubFx("report-cards:v9:prov-4", 150)))).rejects.toThrow();
    expect(cacheRows(sqlite)).toEqual(beforeFail);
  });

  it("reads the publication identity from the storage envelope without the body", async () => {
    const { sqlite, db } = database();
    await expect(loadIdEnv(db)).resolves.toBeNull();
    const pub = mkPub({ publishedAtSec: 110 });
    await persist(db, currentInput(pub));
    await expect(loadIdEnv(db)).resolves.toMatchObject({ model: "v9", methodologyVersion: pub.policyVersion, policyId: pub.policy.id, publicationGenerationId: pub.publicationGenerationId });
    sqlite.prepare("UPDATE cache SET value = json_set(value, '$.identity', json('{\"policyId\":1}')) WHERE key = ?").run(K.publication);
    await expect(loadIdEnv(db)).resolves.toBeNull();
  });

  it("records failed attempt metadata without replacing accepted attempt, publication, or health", async () => {
    const { sqlite, db } = database();
    const pub = mkPub({ publishedAtSec: 110 }), input = currentInput(pub), curHealth = input.publicationHealth;
    await persist(db, { ...input, publicationAttempt: { ...input.publicationAttempt, outcome: "published-partial", affectedAssetIds: ["usdc-circle"] } });
    const projRows = readProjections(sqlite);
    await persistAttempt(db, {
      publicationAttempt: { schemaVersion: 1, attemptedAtSec: 130, outcome: "failed", publicationGenerationId: null, quarantines: [], affectedAssetIds: [], failure: { stage: "compile", code: "safety-score-v9-publication-compile-Error", message: "compiler failed" } },
      publicationClockSec: 130,
    });
    expect(readProjections(sqlite)).toEqual(projRows);
    await expect(loadPub(db)).resolves.toEqual(pub);
    await expect(loadHealth(db)).resolves.toEqual(curHealth);
    await expect(loadAttempt(db)).resolves.toMatchObject({ outcome: "published-partial", publicationGenerationId: pub.publicationGenerationId, affectedAssetIds: ["usdc-circle"] });
    await expect(loadFailedAttempt(db)).resolves.toMatchObject({ outcome: "failed", publicationGenerationId: null, failure: { stage: "compile", message: "compiler failed" } });
  });

  it("loads attempt records persisted before quarantine causes were recorded", async () => {
    const { sqlite, db } = database();
    insVU(sqlite, K.failedPublicationAttempt, sjson({
      schemaVersion: 1, attemptedAtSec: 100, outcome: "failed", publicationGenerationId: null,
      quarantines: [{ assetId: "usdt", code: "fact-build-failed" }], affectedAssetIds: ["usdt"],
      failure: { stage: "compile", code: "compile_failed", message: "compiler failed" },
    }), 100);
    await expect(loadFailedAttempt(db)).resolves.toMatchObject({ outcome: "failed", quarantines: [{ assetId: "usdt", code: "fact-build-failed", message: "cause not recorded (legacy record)" }] });
  });

  it("carries a grade hold and the tokenized-fund notRatedReason, even behind another NR code, into the score index", async () => {
    const { sqlite, db } = database();
    const fundCard = makeWorkerV9Card({
      id: "buidl-blackrock", ratingStatus: "not-rated", score: null, grade: "NR",
      nrReasons: [
        { code: "critical-unresolved", message: "Earlier-sorting NR reason.", field: "backing", origin: "asset" },
        { code: "tokenized-fund-not-graded", message: "Tokenized fund shares are tracked without a Safety Score grade.", field: null, origin: "asset" },
      ],
      reasonCodes: ["critical-unresolved", "tokenized-fund-not-graded"],
    });
    const gradeHold = { rawGrade: "B-" as const, heldFromGenerationId: "gen-prev" };
    await persist(db, deferredInput(mkPub({ cards: [fundCard, makeWorkerV9Card({ id: "usdc-circle", score: 65, grade: "B", gradeHold })] })));
    const scoreIndex = JSON.parse(getV(sqlite, K.scoreIndex)!) as { scores: Record<string, { grade: string | null; notRatedReason?: string }> };
    expect(scoreIndex.scores["buidl-blackrock"]).toMatchObject({ grade: "NR", notRatedReason: "tokenized-fund-not-graded" });
    expect(scoreIndex.scores["usdc-circle"]).toMatchObject({ grade: "B", gradeHold });
  });

  it("rejects shifted ordinals and mismatched manifests, then replaces abandoned staging", async () => {
    const { db, sqlite } = database();
    const { acceptedMaterialization: m } = await persist(db, deferredInput(mkPub()));
    const staged = await stageV9PublicMaterialization(db, m!.publication, m!.health, m!.payloadSha256);
    const select = () => db.batch(v9StagedPublicMaterializationStatements(db, staged));
    sqlite.exec("SAVEPOINT bad; UPDATE safety_score_site_manifests SET manifest=json_set(manifest,'$.sha256','bad')");
    await expect(select()).rejects.toThrow();
    sqlite.exec("ROLLBACK TO bad; RELEASE bad; UPDATE safety_score_site_fragments SET ordinal = 99 WHERE representation_key = 'table'");
    await expect(select()).rejects.toThrow();
    sqlite.exec("UPDATE safety_score_site_fragments SET ordinal = 0 WHERE representation_key = 'table'; UPDATE safety_score_public_manifests SET manifest = '{}'");
    await expect(select()).rejects.toThrow();
    sqlite.exec("UPDATE safety_score_public_fragments SET body = 'bad'");
    await materializePub(db, m!);
    expect((await loadMat(db)).representationIdentity.generationId).toBe(m!.publication.publicationGenerationId);
    sqlite.exec("UPDATE safety_score_public_fragments SET ordinal=99; UPDATE safety_score_site_fragments SET body='bad'");
    await materializePub(db, m!);
    for (const key of [undefined, "table"]) await (await loadMat(db, key)).body.cancel();
  });

  function cloneGenVersion(s: DatabaseSync, genId: string, fromVer: 3 | 4, toVer: 3 | 4, deleteFrom = false) {
    type R = { generation_id: string; payload_sha256: string; manifest: string; created_at: number; representation_key?: string };
    for (const r of s.prepare("SELECT generation_id, payload_sha256, manifest, created_at FROM safety_score_public_manifests WHERE generation_id = ? AND projection_version = ?").all(genId, fromVer) as R[]) {
      s.prepare("INSERT INTO safety_score_public_manifests VALUES (?, ?, ?, ?, ?, NULL)").run(r.generation_id, toVer, r.payload_sha256, sjson({ ...JSON.parse(r.manifest), version: toVer }), r.created_at);
    }
    s.prepare("INSERT INTO safety_score_public_fragments SELECT generation_id, ?, payload_sha256, ordinal, body FROM safety_score_public_fragments WHERE generation_id = ? AND projection_version = ?").run(toVer, genId, fromVer);
    for (const r of s.prepare("SELECT generation_id, payload_sha256, representation_key, manifest, created_at FROM safety_score_site_manifests WHERE generation_id = ? AND projection_version = ?").all(genId, fromVer) as R[]) {
      s.prepare("INSERT INTO safety_score_site_manifests VALUES (?, ?, ?, ?, ?, ?, NULL)").run(r.generation_id, toVer, r.payload_sha256, r.representation_key!, sjson({ ...JSON.parse(r.manifest), version: toVer }), r.created_at);
    }
    s.prepare("INSERT INTO safety_score_site_fragments SELECT generation_id, ?, payload_sha256, representation_key, ordinal, body FROM safety_score_site_fragments WHERE generation_id = ? AND projection_version = ?").run(toVer, genId, fromVer);
    if (deleteFrom) {
      for (const t of ["safety_score_public_fragments", "safety_score_public_manifests", "safety_score_site_fragments", "safety_score_site_manifests"]) {
        s.prepare(`DELETE FROM ${t} WHERE generation_id = ? AND projection_version = ?`).run(genId, fromVer);
      }
    }
  }

  it("reads v3 during v4 cutover, prefers v4 when co-present, and serves v4 after v3 retires", async () => {
    const { sqlite, db } = database();
    const pub = pubFx("report-cards:v9:v34-compat", 110);
    await persistAndMaterialize(db, currentInput(pub));
    const coinId = pub.cards[0]!.id, detailUrl = detailUrlFor(coinId);
    expect(JSON.parse(getV(sqlite, MAT_KEY)!).projectionVersion).toBe(4);
    const readAll = async (ver: 3 | 4) => {
      for (const k of [undefined, "table", `coin:${coinId}`]) expect((await loadMat(db, k)).representationIdentity.version).toBe(ver);
      const resps = [await hFull(db), await hTable(db), await hDetail(db, detailUrl)];
      for (const r of resps) expect(r.status).toBe(200);
      return Promise.all(resps.map(r => r.text()));
    };
    cloneGenVersion(sqlite, pub.publicationGenerationId, 4, 3, true);
    const v3Bodies = await readAll(3);
    cloneGenVersion(sqlite, pub.publicationGenerationId, 3, 4, false);
    expect(await readAll(4)).toEqual(v3Bodies);
    sqlite.prepare("UPDATE safety_score_public_manifests SET retired_at = created_at + 1 WHERE projection_version = 3").run();
    sqlite.prepare("UPDATE safety_score_site_manifests SET retired_at = created_at + 1 WHERE projection_version = 3").run();
    expect(await readAll(4)).toEqual(v3Bodies);
  });

  it("retries canonical selection once when heavy commits v4 and retires lagging v3 mid-read", async () => {
    for (const mode of ["full", "table", "detail"] as const) {
      const { sqlite, db } = database();
      const genA = pubFx("report-cards:v9:race-a", 100), genB = pubFx("report-cards:v9:race-b", 120);
      await persistAndMaterialize(db, currentInput(genA));
      cloneGenVersion(sqlite, genA.publicationGenerationId, 4, 3, true);
      const { acceptedMaterialization: m } = await persist(db, deferredInput(genB));
      let lagHits = 0;
      const racingDb = {
        ...db,
        prepare: (sql: string) => {
          const st = db.prepare(sql);
          if (!sql.includes("m.generation_id != ?")) return st;
          return { ...st, bind: (...a: unknown[]) => { const b = st.bind(...a); return { ...b, first: async <T = unknown>() => { if (lagHits++ === 0) await materializePub(db, m!); return b.first<T>(); } }; } };
        },
      } as D1Database;
      const coinId = genB.cards[0]!.id, detailUrl = detailUrlFor(coinId);
      const resp = mode === "full" ? await hFull(racingDb) : mode === "table" ? await hTable(racingDb) : await hDetail(racingDb, detailUrl);
      expect(lagHits).toBe(1);
      expect(resp.status).toBe(200);
      expect(await resp.json()).toMatchObject({ safetyScoreIdentity: { publicationGenerationId: genB.publicationGenerationId } });
      expect((await loadMat(db, mode === "full" ? undefined : mode === "table" ? "table" : `coin:${coinId}`)).representationIdentity.version).toBe(4);
    }
  });

  it("rejects lagging manifest rows whose JSON identity or payloadSha256 mismatches the SQL row", async () => {
    const { sqlite, db } = database();
    const genZ = pubFx("report-cards:v9:lag-z", 100), genA = pubFx("report-cards:v9:lag-a", 110), genB = pubFx("report-cards:v9:lag-b", 120);
    const materializedManifests = async (pub: Publication) => {
      await persistAndMaterialize(db, currentInput(pub));
      return {
        full: sqlite.prepare("SELECT manifest FROM safety_score_public_manifests WHERE generation_id = ?").get(pub.publicationGenerationId)!.manifest as string,
        site: sqlite.prepare("SELECT representation_key, manifest FROM safety_score_site_manifests WHERE generation_id = ?").all(pub.publicationGenerationId) as { representation_key: string; manifest: string }[],
      };
    };
    const zManifests = await materializedManifests(genZ), aManifests = await materializedManifests(genA);
    const overwriteLagging = ({ full, site }: typeof zManifests, edit = (raw: string) => raw) => {
      sqlite.prepare("UPDATE safety_score_public_manifests SET manifest = ? WHERE generation_id = ?").run(edit(full), genA.publicationGenerationId);
      for (const r of site) sqlite.prepare("UPDATE safety_score_site_manifests SET manifest = ? WHERE generation_id = ? AND representation_key = ?").run(edit(r.manifest), genA.publicationGenerationId, r.representation_key);
    };
    await persist(db, deferredInput(genB));
    const coinId = genA.cards[0]!.id, detailUrl = detailUrlFor(coinId);
    const assertMismatch = async () => {
      for (const k of [undefined, "table", `coin:${coinId}`]) await expect(loadMat(db, k)).rejects.toThrow(/v9-public-manifest-publication-mismatch/);
      for (const r of [await hFull(db), await hTable(db), await hDetail(db, detailUrl)]) {
        expect(r.status).toBe(503);
        expect(await r.json()).toMatchObject({ reason: "v9-public-manifest-publication-mismatch" });
      }
    };
    overwriteLagging(zManifests);
    await assertMismatch();
    overwriteLagging(aManifests, (raw) => sjson({ ...JSON.parse(raw), payloadSha256: "f".repeat(64) }));
    await assertMismatch();
  });
});

// Chunk/reader contracts only need >1 512 KB chunk; D1-over-limit needs >2,000,000 B.
const OVER_LIMIT_CARDS = 6, MULTI_CHUNK_CARDS = 25, OVER_LIMIT_WITNESS_BYTES = 280_000, D1_MAX_VALUE_BYTES = 2_000_000;

const witnessText = (i: number, words: number) => Array.from({ length: words }, (_, w) => `floor-${i}-${w * 7919 % 104729}`).join(" ");
function incompressibleWitnessText(i: number, bytes: number): string {
  const buf = Buffer.alloc(bytes);
  let state = (0x9e3779b9 ^ Math.imul(i, 2654435761)) >>> 0;
  for (let o = 0; o < bytes; o += 1) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; buf[o] = state >>> 24; }
  return buf.toString("base64");
}
function largePublication(gen: string, publishedAtSec: number, { cards = MULTI_CHUNK_CARDS, words = 6_000, bytes }: { cards?: number; words?: number; bytes?: number } = {}) {
  return mkPub({
    publishedAtSec, publicationGenerationId: `report-cards:v9:${gen}`,
    cards: Array.from({ length: cards }, (_, i) => {
      const card: SafetyScoreV9CurrentCard = makeReportCardsV9Card({ id: i === cards - 1 ? "usdc-circle" : `chunk-coin-${String(i).padStart(2, "0")}` });
      card.witnessTexts = [bytes === undefined ? witnessText(i, words) : incompressibleWitnessText(i, bytes)];
      card.evidence.reasons = [{ code: "unresolved-control-identity", message: "~0", path: "control:incidentState" }];
      return card;
    }),
  });
}

let overLimitFixtures: { first: ReturnType<typeof largePublication>; firstStored: string; next: ReturnType<typeof largePublication> } | undefined;
async function overLimitFixturesForTest() {
  if (!overLimitFixtures) {
    const shape = { cards: OVER_LIMIT_CARDS, bytes: OVER_LIMIT_WITNESS_BYTES }, first = largePublication("first", 120, shape);
    overLimitFixtures = { first, firstStored: await serializePub(first), next: largePublication("next", 130, shape) };
  }
  return overLimitFixtures;
}

function enforceD1ValueLimit(s: DatabaseSync) {
  for (const ev of ["INSERT", "UPDATE"]) {
    s.exec(`CREATE TRIGGER d1_value_limit_${ev} BEFORE ${ev} ON cache WHEN length(CAST(NEW.value AS BLOB)) > ${D1_MAX_VALUE_BYTES} BEGIN SELECT RAISE(ABORT, 'D1 value too large'); END`);
  }
}
const pubChunkRows = (s: DatabaseSync) =>
  s.prepare("SELECT key, value, updated_at FROM cache WHERE key >= ? AND key < ? ORDER BY key").all(...PUB_RANGE) as { key: string; value: string; updated_at: number }[];

function seedHistoricalInlineRow(s: DatabaseSync) {
  const row = s.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(K.publication)!;
  const chunks = pubChunkRows(s), inline = reassemblePub(row.value as string, chunks);
  s.prepare("DELETE FROM cache WHERE key >= ? AND key < ?").run(...PUB_RANGE);
  setV(s, K.publication, inline);
  const restore = () => {
    for (const c of chunks) insVU(s, c.key, c.value, c.updated_at);
    setV(s, K.publication, row.value as string);
  };
  return { inline, chunks, restore };
}

describe("Safety Score V9 publication payload chunks", () => {
  it("round-trips the exact single-row stored value and rejects missing, reordered or altered chunks", async () => {
    const stored = await serializePub(largePublication("roundtrip", 120)), sharded = shardPub(stored);
    expect(sharded.chunks.length).toBeGreaterThan(1);
    for (const c of sharded.chunks) expect(c.value.length).toBeLessThanOrEqual(CHUNK_MAX);
    expect(sharded.envelope.length).toBeLessThan(4_096);
    expect(JSON.parse(sharded.envelope)).not.toHaveProperty("payload");
    expect(reassemblePub(sharded.envelope, sharded.chunks)).toBe(stored);
    expect(reassemblePub(stored, [])).toBe(stored);
    expect(() => reassemblePub(sharded.envelope, sharded.chunks.slice(1))).toThrow(/payload chunks/);
    expect(() => reassemblePub(sharded.envelope, [...sharded.chunks].reverse())).toThrow(/out of order/);
    const altered = sharded.chunks.map((c, i) => i === 0 ? { ...c, value: `A${c.value.slice(1)}` } : c);
    expect(() => reassemblePub(sharded.envelope, altered)).toThrow(/digest mismatch/);
    expect(reassemblePubRows(sharded.envelope, [...sharded.chunks, { key: `${PUB_PFX}${"0".repeat(64)}:000`, value: "x" }].reverse())).toBe(stored);
  });

  it("serves every reader identically from the sharded canonical row and a historical inline row", async () => {
    const { sqlite, db } = database();
    const pub = largePublication("current", 120);
    await persistAndMaterialize(db, currentInput(pub));
    const reassembled = await loadPub(db);
    expect(reassembled).toEqual(pub);
    const expectedFull = await (await hFull(db)).text();
    const detailUrl = detailUrlFor("usdc-circle");
    const expectedDetail = await (await hDetail(db, detailUrl)).text();
    const { id, pillars } = pub.cards.find(c => c.ratingStatus === "rated")!;
    const expectedIndex = await loadActiveSafetyScoreIndex(db, undefined, id);
    expect(expectedIndex).toMatchObject({ snapshot: { scorecardPillars: { id, ratings: { backing: { score: pillars.backing.score } } } } });
    const historical = seedHistoricalInlineRow(sqlite), inline = historical.inline;
    const storedBytes = new TextEncoder().encode(inline).byteLength;
    const readers = async () => {
      expect(await loadPub(db)).toEqual(pub);
      expect((await loadIdEnv(db))?.publicationGenerationId).toBe(pub.publicationGenerationId);
      expect(await loadActiveSafetyScoreIndex(db, undefined, id)).toEqual(expectedIndex);
      expect(await loadSafetyPublicationSize(db)).toMatchObject({ kind: "observed", storedBytes });
      expect(await (await hFull(db)).text()).toBe(expectedFull);
      expect(await (await hDetail(db, detailUrl)).text()).toBe(expectedDetail);
    };
    await readers();
    historical.restore();
    await readers();
    sqlite.exec("DELETE FROM safety_score_site_manifests");
    const detail = await hDetail(db, detailUrl);
    expect(detail.status).toBe(503);
    expect(detail.headers.get("Cache-Control")).toBe("no-store");
    expect(await detail.json()).toMatchObject({ reason: "v9-public-materialization-pending" });
    expect(sqlite.prepare("SELECT count(*) AS n FROM safety_score_site_manifests").get()!.n).toBe(0);
    const rematerialize = () => materializePub(db, { publication: reassembled!, health: currentInput(pub).publicationHealth, payloadSha256: JSON.parse(inline).payloadSha256 });
    await rematerialize();
    const restoredDetail = await hDetail(db, detailUrl);
    expect(restoredDetail.status).toBe(200);
    expect(await restoredDetail.text()).toBe(expectedDetail);
    // Body-only corruption (different length and equal-byte SHA mismatch) marks pending=1; recovery repairs atomically.
    const tableFrag = sqlite.prepare("SELECT body FROM safety_score_site_fragments WHERE representation_key = 'table' AND ordinal = 0").get() as { body: string };
    const flipped = `${tableFrag.body[0] === "{" ? "[" : "{"}${tableFrag.body.slice(1)}`;
    sqlite.prepare("UPDATE safety_score_site_fragments SET body = ? WHERE representation_key = 'table' AND ordinal = 0").run(flipped);
    await expect(loadMat(db, "table")).rejects.toThrow(/v9-public-fragment-integrity-invalid/);
    expect((await readV9MaterializationState(db))?.pending).toBe(1);
    await rematerialize();
    expect((await readV9MaterializationState(db))?.pending).toBe(0);
    expect(getV(sqlite, K.publicMaterializationCorrupt)).toBeUndefined();
    sqlite.exec("UPDATE safety_score_site_fragments SET body = 'bad' WHERE representation_key = 'table' AND ordinal = 0");
    expect((await readV9MaterializationState(db))?.pending).toBe(1);
    // Float ordinal returns pending=1 rather than throwing a SQLite JSON path error.
    sqlite.exec("UPDATE safety_score_site_fragments SET ordinal = 0.5 WHERE representation_key = 'table' AND ordinal = 0");
    expect((await readV9MaterializationState(db))?.pending).toBe(1);
    // Rolled-back replacement against a pre-upgrade marker lacking sha256/siteDigests must reject, not report materialized.
    await rematerialize();
    const legacyMarker = JSON.parse(getV(sqlite, MAT_KEY)!);
    delete legacyMarker.sha256; delete legacyMarker.siteDigests;
    setV(sqlite, MAT_KEY, JSON.stringify(legacyMarker));
    sqlite.exec(`CREATE TRIGGER abort_mat BEFORE UPDATE ON cache WHEN NEW.key = '${MAT_KEY}' BEGIN SELECT RAISE(ABORT, 'rollback'); END`);
    await expect(rematerialize()).rejects.toThrow(/rollback/);
    expect((await readV9MaterializationState(db))?.pending).toBe(1);
    sqlite.exec("DROP TRIGGER abort_mat");
    sqlite.prepare("DELETE FROM cache WHERE key = ?").run(historical.chunks[historical.chunks.length - 1]!.key);
    await expect(loadPub(db)).rejects.toThrow(/payload chunks/);
  });

  it("replaces a historical inline row with a sharded acceptance", async () => {
    const { sqlite, db } = database();
    await persistAndMaterialize(db, currentInput(largePublication("first", 120)));
    seedHistoricalInlineRow(sqlite);
    const next = largePublication("next", 130);
    await persistAndMaterialize(db, currentInput(next));
    const env = JSON.parse(getV(sqlite, K.publication)!);
    expect(env).not.toHaveProperty("payload");
    expect(pubChunkRows(sqlite)).toHaveLength(env.payloadChunks.count);
    expect(await loadPub(db)).toEqual(next);
  });
});

describe("Safety Score V9 sharded publication writer", () => {
  it.each([false, true])("by default commits an over-row-limit admitted payload as bounded chunks with its envelope (deferred=%s)", async deferred => {
    const { sqlite, db } = database();
    enforceD1ValueLimit(sqlite);
    const write = async (pub: ReturnType<typeof largePublication>) => { const inp = currentInput(pub); if (deferred) await persistAndMaterialize(db, inp); else await persist(db, inp); };
    const { first, firstStored, next } = await overLimitFixturesForTest();
    expect(new TextEncoder().encode(firstStored).byteLength).toBeGreaterThan(D1_MAX_VALUE_BYTES);
    expect(() => insVU(sqlite, "inline-witness", firstStored, 1)).toThrow(/D1 value too large/);
    await write(first);
    const chunkKeys = () => pubChunkRows(sqlite).map(r => r.key), firstKeys = chunkKeys();
    expect(firstKeys.length).toBeGreaterThan(1);
    for (const c of pubChunkRows(sqlite)) expect(c.value.length).toBeLessThanOrEqual(CHUNK_MAX);
    expect(getV(sqlite, K.publication)!.length).toBeLessThan(4_096);
    expect((await loadStoredRow(db))?.value).toBe(firstStored);
    expect(await loadPub(db)).toEqual(first);
    expect((await hFull(db)).status).toBe(200);
    await write(next);
    const nextKeys = chunkKeys();
    expect(nextKeys.length).toBeGreaterThan(1);
    expect(nextKeys.some(k => firstKeys.includes(k))).toBe(false);
    expect(await loadPub(db)).toEqual(next);
    await expect(persist(db, currentInput(first))).rejects.toThrow();
    expect(chunkKeys()).toEqual(nextKeys);
  }, 60_000);
});

describe("Safety Score cohort payload chunks", () => {
  it("round-trips exact-cap ASCII and multi-byte JSON without splitting code points", () => {
    for (const value of [
      JSON.stringify("x".repeat(COHORT_MAX - 2)),
      JSON.stringify("\u20ac".repeat(Math.floor((COHORT_MAX - 2) / 3))),
      JSON.stringify("\ud83d\udef0".repeat(Math.floor((COHORT_MAX - 2) / 4))),
    ]) {
      const sharded = shardCohort(value);
      expect(reassembleCohort(sharded.envelope, sharded.chunks)).toBe(value);
      expect(Buffer.byteLength(sharded.envelope)).toBeLessThan(512);
      expect(sharded.chunks.length).toBeGreaterThanOrEqual(8);
      expect(sharded.chunks.length).toBeLessThanOrEqual(9);
      for (const c of sharded.chunks) {
        expect(Buffer.byteLength(c.value)).toBeLessThanOrEqual(CHUNK_MAX);
        expect(c.value).not.toContain("\ufffd");
        expect(c.key.startsWith(COHORT_PFX)).toBe(true);
      }
    }
    expect(() => shardCohort(JSON.stringify("x".repeat(COHORT_MAX - 1)))).toThrow(/exceeds/);
  });

  it("retains a literal BOM at a chunk boundary", () => {
    const value = JSON.stringify(`${"x".repeat(CHUNK_MAX - 1)}\ufefftail`), sharded = shardCohort(value);
    expect(sharded.chunks[1]!.value.startsWith("\ufeff")).toBe(true);
    expect(reassembleCohort(sharded.envelope, sharded.chunks)).toBe(value);
  });

  it("rejects incomplete, reordered, corrupt, oversized and foreign-namespace chunks", () => {
    const sharded = shardCohort(JSON.stringify("x".repeat(600_000)));
    expect(() => reassembleCohort(sharded.envelope, sharded.chunks.slice(1))).toThrow(/payload chunks/);
    expect(() => reassembleCohort(sharded.envelope, [...sharded.chunks].reverse())).toThrow(/out of order/);
    expect(() => reassembleCohort(sharded.envelope, sharded.chunks.map((c, i) => i === 0 ? { ...c, value: `y${c.value.slice(1)}` } : c))).toThrow(/digest mismatch/);
    expect(() => reassembleCohort(sharded.envelope, sharded.chunks.map((c, i) => i === 0 ? { ...c, value: `${c.value}x` } : c))).toThrow(/byte length/);
    expect(() => reassembleCohort(sharded.envelope, sharded.chunks.map(c => ({ ...c, key: c.key.replace(COHORT_PFX, PUB_PFX) })))).toThrow(/out of order/);
    expect(() => reassembleCohort(`${sharded.envelope} `, sharded.chunks)).toThrow(/canonical/);
    const shardedPub = shardPub(JSON.stringify({ payload: "x".repeat(600_000), payloadSha256: "a".repeat(64) }));
    expect(() => reassemblePub(`${shardedPub.envelope} `, shardedPub.chunks)).toThrow(/canonical/);
    const env = JSON.parse(sharded.envelope);
    env.payloadChunks.payloadBytes = COHORT_MAX + 1;
    expect(() => reassembleCohort(sjson(env), sharded.chunks)).toThrow();
    env.payloadChunks.payloadBytes = 600_002;
    env.payloadSha256 = "f".repeat(64);
    expect(() => reassembleCohort(sjson(env), sharded.chunks)).toThrow(/coherent/);
  });

  it("isolates namespaces and rolls back chunk cleanup/writes with a failed envelope commit", async () => {
    const { sqlite, db } = database();
    const canonical = shardPub(JSON.stringify({ payload: "a".repeat(600_000), payloadSha256: "a".repeat(64) }));
    await db.batch(pubChunkStmts(db, canonical, "a".repeat(64), 110));
    const first = shardCohort(JSON.stringify("b".repeat(600_000)));
    const write = (sharded: typeof first, clock: number) => db.batch([
      ...cohortChunkStmts(db, sharded, clock),
      db.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(K.cohort, sharded.envelope, clock),
    ]);
    await write(first, 110);
    const second = shardCohort(JSON.stringify("c".repeat(600_000)));
    await write(second, 120);
    const snapshot = cacheRows(sqlite);
    expect(snapshot.filter(r => String(r.key).startsWith(COHORT_PFX)).map(r => r.key)).toEqual(second.chunks.map(c => c.key));
    expect(snapshot.filter(r => String(r.key).startsWith(PUB_PFX))).toHaveLength(canonical.chunks.length);
    sqlite.exec(`CREATE TRIGGER reject_cohort BEFORE UPDATE ON cache WHEN NEW.key = '${K.cohort}' BEGIN SELECT RAISE(ABORT, 'failed cohort commit'); END`);
    await expect(write(first, 130)).rejects.toThrow(/failed cohort commit/);
    expect(cacheRows(sqlite)).toEqual(snapshot);
    await db.batch([db.prepare("DELETE FROM cache WHERE key >= ? AND key < ?").bind(...PUB_RANGE)]);
    expect(cacheRows(sqlite).filter(r => String(r.key).startsWith(COHORT_PFX))).toHaveLength(second.chunks.length);
  });
});
