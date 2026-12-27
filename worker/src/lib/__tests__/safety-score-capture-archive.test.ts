import { makeExecutionContext } from "../../test-helpers/__shared/worker-env";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { SafetyScoreCaptureArchiveCacheRows } from "@shared/types/safety-score-capture-archive";
import { SafetyScoreCaptureArchiveObjectSchema } from "@shared/types/safety-score-capture-archive";
import {
  SAFETY_SCORE_V9_CACHE_KEYS,
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY,
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY,
} from "@shared/types/safety-score-cache-keys";
import { makeWorkerSafetyScoreV9Publication as makePublication } from "../../test-helpers/report-cards-v9";
import { currentInput } from "./safety-score-v9-publication-store.test-support";
import { persistSafetyScoreV9Publication } from "../safety-score-v9/publication-store";
import { loadSafetyScoreV9PublicationStoredRow } from "../safety-score-v9/publication-chunks";
import { SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES } from "@shared/lib/safety-score-v9-publication-limits";
import {
  archiveSafetyScoreCapture,
  SAFETY_SCORE_CAPTURE_ARCHIVE_MAX_OBJECT_BYTES,
  SAFETY_SCORE_CAPTURE_ARCHIVE_MAX_REPLAY_STORED_BYTES,
  SAFETY_SCORE_CAPTURE_ARCHIVE_WAIT_MS,
  SAFETY_SCORE_CAPTURE_ARCHIVE_CONTINUATION_MS,
} from "../safety-score-v9/capture-archive";
import * as structuredLog from "../structured-log";
import { buildSafetyScoreV9InputIdentity } from "@shared/lib/safety-score-v9-input-identity";
import type { SafetyScoreV9CaptureTuple } from "@shared/types/safety-score-v9-capture-control";
import {
  buildSafetyScoreV9CaptureControl, commitCaptureControl, hasPendingAttribution,
  parseSafetyScoreV9CaptureControl, prepareAttributionSettlement, requestRecapture,
  SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY,
} from "../safety-score-v9/capture-control";
import { SOURCE_FIXED_INPUT_MAX_AGE_SEC } from "../safety-score-v9/supply-attribution-source-contract";
import { prepareCacheUpsert } from "../db-cache";
import { batchExecute } from "../d1-primitives";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => { fixtures.closeAll(); vi.useRealTimers(); vi.restoreAllMocks(); });

function bucketFixture() {
  const put = vi.fn().mockResolvedValue({ key: "stored" });
  return { put, bucket: { put } as unknown as R2Bucket };
}
function rows(): SafetyScoreCaptureArchiveCacheRows {
  return {
    base: { key: "report-cards:v9:accepted-replay-base:v1", value: "base", updatedAt: 10 },
    delta: { key: "report-cards:v9:accepted-replay:v1", value: "delta", updatedAt: 10 },
    cards: { key: "report-cards:v9", value: "cards", updatedAt: 10 },
  };
}

function deferredUpload() {
  let resolve!: (object: R2Object) => void;
  let reject!: (error: Error) => void;
  let started!: () => void;
  const uploadStarted = new Promise<void>(done => { started = done; });
  const pending = new Promise<R2Object>((done, fail) => { resolve = done; reject = fail; });
  const put = vi.fn().mockImplementation(() => { started(); return pending; });
  return { put, pending, resolve, reject, uploadStarted, bucket: { put } as unknown as R2Bucket };
}


const archiveRowCount = (sqlite: { prepare(sql: string): { get(): { n?: unknown } | undefined } }) => sqlite.prepare("SELECT count(*) AS n FROM safety_score_capture_archive").get()?.n;

describe("accepted Safety capture archive", () => {
  /** A background-continuation archive whose R2 PUT never settles on its own. */
  function pendingArchive(deadlineOffsetMs?: number) {
    vi.useFakeTimers();
    const { sqlite, db } = fixtures.open();
    const upload = deferredUpload();
    const { ctx, waits } = makeExecutionContext();
    const logger = vi.spyOn(structuredLog, "logWorkerEvent");
    const deadlineMs = deadlineOffsetMs === undefined ? undefined : Date.now() + deadlineOffsetMs;
    const result = archiveSafetyScoreCapture({ db, bucket: upload.bucket, ctx, ...(deadlineMs === undefined ? {} : { deadlineMs }),
      publication: makePublication(), cacheRows: rows() });
    return { sqlite, upload, waits, logger, result };
  }

  it("stores exact committed strings/clocks and indexes the exact R2 SHA/bytes after upload", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-08T12:00:00Z"));
    const { sqlite, db } = fixtures.open();
    const publication = makePublication();
    const { captureArchiveCacheRows: cacheRows } = await persistSafetyScoreV9Publication(db, {
      ...currentInput(publication), publicationReplayBaseValue: ' {"base":"é"} ',
      publicationReplayCaptureValue: '{"delta":"雪"}\n',
    });
    const { bucket, put } = bucketFixture();
    put.mockImplementation(async () => {
      expect(archiveRowCount(sqlite)).toBe(0);
      return { key: "stored" };
    });
    const result = await archiveSafetyScoreCapture({ db, bucket, publication, cacheRows });
    expect(result.status).toBe("written");
    expect(put).toHaveBeenCalledOnce();
    const [key, value, options] = put.mock.calls[0]!;
    const object = SafetyScoreCaptureArchiveObjectSchema.parse(JSON.parse(value));
    expect([object.base.key, object.delta.key, object.cards.key]).toEqual([
      SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY,
      SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY,
      SAFETY_SCORE_V9_CACHE_KEYS.publication,
    ]);
    for (const row of [object.base, object.delta]) {
      const stored = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(row.key);
      expect(row.value).toBe(stored?.value);
      expect(row.updatedAt).toBe(stored?.updated_at);
    }
    // The canonical row is a sharded envelope; the archive keeps the reassembled stored value.
    expect(await loadSafetyScoreV9PublicationStoredRow(db)).toEqual({ value: object.cards.value, updatedAt: object.cards.updatedAt });
    const digest = createHash("sha256").update(value).digest("hex");
    const bytes = Buffer.byteLength(value, "utf8");
    expect(key).toBe(`captures/safety-score-v9-accepted/${new Date(publication.publishedAtSec * 1_000).toISOString().slice(0, 10)}/${publication.publicationGenerationId}.json`);
    expect(options).toMatchObject({ httpMetadata: { contentType: "application/json" }, customMetadata: {
      sha256: digest, generationId: publication.publicationGenerationId,
      methodologyVersion: publication.policyVersion, policyDigest: publication.policy.semanticDigest,
      evaluationBuildDigest: publication.evaluationBuildDigest,
    } });
    expect(sqlite.prepare("SELECT * FROM safety_score_capture_archive").get()).toEqual({
      generation_id: publication.publicationGenerationId, published_at: publication.publishedAtSec,
      methodology_version: publication.policyVersion, policy_digest: publication.policy.semanticDigest,
      evaluation_build_digest: publication.evaluationBuildDigest, r2_key: key,
      object_sha256: digest, object_bytes: bytes, archived_at: Math.floor(Date.now() / 1_000),
    });
    expect(result.bytes).toBe(bytes);
    // D1 stores only discovery/integrity metadata, never the three large values.
    expect(sqlite.prepare("PRAGMA table_info(safety_score_capture_archive)").all().map(row => row.name))
      .not.toContain("base_value");
  });

  it("isolates an R2 failure without writing the index", async () => {
    const { sqlite, db } = fixtures.open();
    const { bucket, put } = bucketFixture();
    put.mockRejectedValue(new Error("R2 unavailable"));
    await expect(archiveSafetyScoreCapture({ db, bucket, publication: makePublication(), cacheRows: rows() }))
      .resolves.toMatchObject({ status: "failed", reason: "capture-upload-failed" });
    expect(archiveRowCount(sqlite)).toBe(0);
  });

  it("isolates index failure after upload, leaving object expiry to the lifecycle", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec("DROP TABLE safety_score_capture_archive");
    const { bucket, put } = bucketFixture();
    await expect(archiveSafetyScoreCapture({ db, bucket, publication: makePublication(), cacheRows: rows() }))
      .resolves.toMatchObject({ status: "failed", reason: "capture-index-write-failed" });
    expect(put).toHaveBeenCalledOnce();
  });

  it.each(["base", "delta", "cards"] as const)("skips an oversized %s transport before R2/D1 writes", async field => {
    const { sqlite, db } = fixtures.open();
    const { bucket, put } = bucketFixture();
    const cacheRows = rows();
    const limit = field === "cards" ? SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES : SAFETY_SCORE_CAPTURE_ARCHIVE_MAX_REPLAY_STORED_BYTES;
    cacheRows[field].value = "é".repeat(Math.floor(limit / 2) + 1);
    await expect(archiveSafetyScoreCapture({ db, bucket, publication: makePublication(), cacheRows }))
      .resolves.toMatchObject({ status: "skipped", reason: "capture-too-large", bytes: Buffer.byteLength(cacheRows[field].value) });
    expect(put).not.toHaveBeenCalled();
    expect(archiveRowCount(sqlite)).toBe(0);
  });

  it("guards total JSON bytes including escaping even when each value fits", async () => {
    const { db } = fixtures.open();
    const { bucket, put } = bucketFixture();
    const cacheRows = rows();
    for (const row of Object.values(cacheRows)) row.value = "\u0000".repeat(500_000);
    const result = await archiveSafetyScoreCapture({ db, bucket, publication: makePublication(), cacheRows });
    expect(result).toMatchObject({ status: "skipped", reason: "capture-too-large" });
    expect(result.bytes).toBeGreaterThan(SAFETY_SCORE_CAPTURE_ARCHIVE_MAX_OBJECT_BYTES);
    expect(put).not.toHaveBeenCalled();
  });

  it.each(["base", "delta", "cards"] as const)("accepts %s at its exact stored-byte boundary", async field => {
    const { db } = fixtures.open();
    const { bucket, put } = bucketFixture();
    const cacheRows = rows();
    cacheRows[field].value = "a".repeat(field === "cards" ? SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES : SAFETY_SCORE_CAPTURE_ARCHIVE_MAX_REPLAY_STORED_BYTES);
    await expect(archiveSafetyScoreCapture({ db, bucket, publication: makePublication(), cacheRows }))
      .resolves.toMatchObject({ status: "written" });
    expect(put).toHaveBeenCalledOnce();
  });

  it("skips absent binding or absent accepted replay without I/O", async () => {
    const { db } = fixtures.open();
    const publication = makePublication();
    const { bucket, put } = bucketFixture();
    await expect(archiveSafetyScoreCapture({ db, publication, cacheRows: rows() }))
      .resolves.toEqual({ status: "skipped", reason: "archive-binding-unavailable" });
    await expect(archiveSafetyScoreCapture({ db, bucket, publication, cacheRows: null }))
      .resolves.toEqual({ status: "skipped", reason: "accepted-replay-unavailable" });
    expect(put).not.toHaveBeenCalled();
  });
  it("records abort before upload without starting any R2/D1 work", async () => {
    const { sqlite, db } = fixtures.open();
    const { bucket, put } = bucketFixture();
    const signal = AbortSignal.abort(new Error("caller cancelled"));
    await expect(archiveSafetyScoreCapture({ db, bucket, signal,
      publication: makePublication(), cacheRows: rows() }))
      .resolves.toMatchObject({ status: "failed", reason: "capture-aborted" });
    expect(put).not.toHaveBeenCalled();
    expect(archiveRowCount(sqlite)).toBe(0);
  });

  it("settles abort during PUT promptly and owns late success with waitUntil", async () => {
    const { sqlite, db } = fixtures.open();
    const upload = deferredUpload();
    const { ctx, waits } = makeExecutionContext();
    const caller = new AbortController();
    const result = archiveSafetyScoreCapture({ db, bucket: upload.bucket, ctx, signal: caller.signal,
      publication: makePublication(), cacheRows: rows() });
    await upload.uploadStarted;
    caller.abort(new Error("caller cancelled"));
    await expect(result).resolves.toMatchObject({ status: "failed", reason: "capture-aborted",
      outcome: "pending-continuation" });
    expect(waits).toHaveLength(1);
    expect(archiveRowCount(sqlite)).toBe(0);
    upload.resolve({ key: "stored" } as R2Object);
    await Promise.all(waits);
    expect(archiveRowCount(sqlite)).toBe(1);
  });

  it("times out within the remaining publication budget and indexes a late upload independently", async () => {
    const { sqlite, upload, waits, logger, result } = pendingArchive(3_000);
    await upload.uploadStarted;
    await vi.advanceTimersByTimeAsync(999);
    expect(waits).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ status: "failed", reason: "capture-upload-timeout",
      outcome: "pending-continuation" });
    upload.resolve({ key: "stored" } as R2Object);
    await Promise.all(waits);
    expect(archiveRowCount(sqlite)).toBe(1);
    expect(logger).toHaveBeenCalledWith(expect.objectContaining({
      event: "safety_score_capture_archive_late_indexed",
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles late R2 failure without indexing or rejecting the owned continuation", async () => {
    const { sqlite, upload, waits, logger, result } = pendingArchive();
    await upload.uploadStarted;
    await vi.advanceTimersByTimeAsync(SAFETY_SCORE_CAPTURE_ARCHIVE_WAIT_MS);
    await expect(result).resolves.toMatchObject({ reason: "capture-upload-timeout" });
    upload.reject(new Error("late R2 failure"));
    await Promise.all(waits);
    expect(archiveRowCount(sqlite)).toBe(0);
    expect(logger).toHaveBeenCalledWith(expect.objectContaining({
      event: "safety_score_capture_archive_late_failed",
      metadata: expect.objectContaining({ reason: "capture-upload-failed" }),
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the continuation and records outcome unknown if R2 never settles", async () => {
    const { sqlite, upload, waits, logger, result } = pendingArchive();
    await upload.uploadStarted;
    await vi.advanceTimersByTimeAsync(SAFETY_SCORE_CAPTURE_ARCHIVE_WAIT_MS);
    await result;
    await vi.advanceTimersByTimeAsync(SAFETY_SCORE_CAPTURE_ARCHIVE_CONTINUATION_MS);
    await Promise.all(waits);
    expect(logger).toHaveBeenCalledWith(expect.objectContaining({
      event: "safety_score_capture_archive_late_failed",
      metadata: expect.objectContaining({ reason: "capture-continuation-timeout", outcome: "outcome-unknown" }),
    }));
    upload.resolve({ key: "stored" } as R2Object);
    await upload.pending;
    expect(archiveRowCount(sqlite)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records outcome unknown when no ExecutionContext can own a pending PUT", async () => {
    vi.useFakeTimers();
    const { sqlite, db } = fixtures.open();
    const upload = deferredUpload();
    const result = archiveSafetyScoreCapture({ db, bucket: upload.bucket,
      publication: makePublication(), cacheRows: rows() });
    await upload.uploadStarted;
    await vi.advanceTimersByTimeAsync(SAFETY_SCORE_CAPTURE_ARCHIVE_WAIT_MS);
    await expect(result).resolves.toMatchObject({ status: "failed", reason: "capture-upload-timeout",
      outcome: "outcome-unknown" });
    upload.resolve({ key: "stored" } as R2Object);
    await upload.pending;
    expect(archiveRowCount(sqlite)).toBe(0);
  });

  it("reuses only identical objects and index rows on a create-only retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sqlite, db } = fixtures.open();
    const { bucket, put } = bucketFixture();
    const input = { db, bucket, publication: makePublication(), cacheRows: rows() };
    await expect(archiveSafetyScoreCapture(input)).resolves.toMatchObject({ status: "written" });
    const firstIndex = sqlite.prepare("SELECT * FROM safety_score_capture_archive").get();
    const [, value, options] = put.mock.calls[0]!;
    expect(options.onlyIf).toEqual({ etagDoesNotMatch: "*" });
    put.mockResolvedValue(null);
    const get = vi.fn().mockImplementation(() => ({ size: Buffer.byteLength(value), arrayBuffer: async () => Buffer.from(value) }));
    Object.assign(bucket, { get });
    vi.setSystemTime(Date.now() + 1_000);
    await expect(archiveSafetyScoreCapture(input)).resolves.toMatchObject({ status: "written" });
    expect(put.mock.calls[1]).toEqual(put.mock.calls[0]);
    get.mockResolvedValueOnce({ size: Buffer.byteLength(value), arrayBuffer: async () => Buffer.alloc(Buffer.byteLength(value)) });
    expect(await archiveSafetyScoreCapture(input)).toMatchObject({ status: "failed", reason: "capture-object-conflict" });
    const cancel = vi.fn();
    get.mockResolvedValueOnce({ size: Buffer.byteLength(value) + 1, body: { cancel } });
    expect(await archiveSafetyScoreCapture(input)).toMatchObject({ status: "failed", reason: "capture-object-conflict" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(sqlite.prepare("SELECT * FROM safety_score_capture_archive").all()).toEqual([firstIndex]);
    sqlite.exec("UPDATE safety_score_capture_archive SET object_bytes = 1");
    expect(await archiveSafetyScoreCapture(input)).toMatchObject({ status: "failed", reason: "capture-index-write-failed" });
  });
});

function capture(clockSec = Date.parse("2026-10-07T20:17:00Z") / 1_000): SafetyScoreV9CaptureTuple {
  const baseInputGenerationId = `report-cards-input:v1:${"a".repeat(64)}`;
  const sourceGeneration = "report-cards:10.05:fixture";
  return {
    safetyScoreIdentity: buildSafetyScoreV9InputIdentity({ methodologyVersion: "10.05", baseInputGenerationId, publicationGenerationId: sourceGeneration }),
    baseInputGenerationId, sourceGeneration, clockSec, registryFingerprint: "b".repeat(64),
    workerVersion: "worker-old", workerUploadedAtSec: clockSec - 60,
  };
}
const target = { workerVersion: "worker-new", workerUploadedAtSec: Date.parse("2026-10-07T20:18:00Z") / 1_000,
  evaluationBuildDigest: "c".repeat(64), registryFingerprint: "d".repeat(64) };

async function loadControl(db: D1Database) {
  const row = await db.prepare("SELECT value FROM cache WHERE key = ?").bind(SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY).first<{ value: string }>();
  return parseSafetyScoreV9CaptureControl(row!.value);
}

describe("V9 prepare-owned capture control", () => {
  it.each([
    ["2026-10-07T20:17:00Z", "2026-10-07T20:23:00Z", "2026-10-07T20:26:00Z"],
    ["2026-10-07T20:47:00Z", "2026-10-07T20:53:00Z", "2026-10-07T20:56:00Z"],
    ["2026-10-07T20:59:00Z", "2026-10-07T21:08:00Z", "2026-10-07T21:11:00Z"],
    ["2026-10-07T20:23:00Z", "2026-10-07T20:38:00Z", "2026-10-07T20:41:00Z"],
  ])("derives the first eligible slot after commit %s", (commit, due, expiry) => {
    const sec = Date.parse(commit) / 1_000;
    const control = buildSafetyScoreV9CaptureControl(capture(sec), sec);
    expect(control.attribution.dueSlotStartedAtSec).toBe(Date.parse(due) / 1_000);
    expect(control.attribution.pendingUntilSec).toBe(Date.parse(expiry) / 1_000);
  });

  it("expires at deadline equality and never extends the source budget", () => {
    const tuple = capture();
    const maxAgeSec = SOURCE_FIXED_INPUT_MAX_AGE_SEC;
    const control = buildSafetyScoreV9CaptureControl(tuple, tuple.clockSec + maxAgeSec - 100);
    const source = { ...tuple, activeAssetIds: [], aggregateCirculatingById: {}, chainCirculatingById: {} };
    expect(control.attribution.pendingUntilSec).toBe(tuple.clockSec + maxAgeSec);
    expect(hasPendingAttribution(control, source, tuple.clockSec + maxAgeSec - 1)).toBe(true);
    expect(hasPendingAttribution(control, source, tuple.clockSec + maxAgeSec)).toBe(false);
    expect(hasPendingAttribution(control, { ...source, clockSec: source.clockSec + 1 }, tuple.clockSec + maxAgeSec - 1)).toBe(false);
  });

  it("rolls every capture row back if the sidecar transaction fails", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.exec(`CREATE TRIGGER reject_capture_control BEFORE INSERT ON cache
      WHEN NEW.key = '${SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY}' BEGIN SELECT RAISE(ABORT, 'sidecar failed'); END`);
    const tuple = capture();
    await expect(commitCaptureControl(db, [{ key: "input", value: "base" }, { key: "seed", value: "seed" }],
      buildSafetyScoreV9CaptureControl(tuple, tuple.clockSec), true, tuple.clockSec)).rejects.toThrow();
    expect(sqlite.prepare("SELECT count(*) count FROM cache WHERE key IN ('input','seed')").get()).toEqual({ count: 0 });
  });

  it("preserves concurrent newer requests until a matching complete seed commit", async () => {
    const { db } = fixtures.open();
    const tuple = capture();
    const control = buildSafetyScoreV9CaptureControl(tuple, tuple.clockSec);
    await commitCaptureControl(db, [], control, true, tuple.clockSec);
    await requestRecapture(db, tuple, target);
    await commitCaptureControl(db, [], control, true, tuple.clockSec + 1);
    expect((await loadControl(db)).recaptureRequest?.targetWorkerVersion).toBe(target.workerVersion);
    const matching = buildSafetyScoreV9CaptureControl({ ...tuple,
      workerVersion: target.workerVersion, workerUploadedAtSec: target.workerUploadedAtSec,
      registryFingerprint: target.registryFingerprint,
      safetyScoreIdentity: { ...tuple.safetyScoreIdentity, evaluationBuildDigest: target.evaluationBuildDigest },
    }, tuple.clockSec + 2);
    await commitCaptureControl(db, [], matching, false, tuple.clockSec + 2);
    expect((await loadControl(db)).recaptureRequest).not.toBeNull();
    await commitCaptureControl(db, [{ key: "input", value: "complete" }, { key: "seed", value: "complete" }], matching, true, tuple.clockSec + 3);
    expect((await loadControl(db)).recaptureRequest).toBeNull();
  });

  it("fails closed on an unpersisted request but names a proven advanced capture", async () => {
    const { db, sqlite } = fixtures.open();
    const tuple = capture();
    await expect(requestRecapture(db, tuple, target)).rejects.toThrow("not persisted");
    const next = { ...tuple, clockSec: tuple.clockSec + 1 };
    await commitCaptureControl(db, [], buildSafetyScoreV9CaptureControl(next, next.clockSec), true, next.clockSec);
    expect(await requestRecapture(db, tuple, target)).toBe("advanced");
    sqlite.exec(`CREATE TRIGGER reject_request BEFORE UPDATE ON cache BEGIN SELECT RAISE(ABORT, 'request failed'); END`);
    await expect(requestRecapture(db, next, target)).rejects.toThrow("request failed");
  });

  it("an older requester cannot replace a newer deployment request", async () => {
    const { db } = fixtures.open();
    const tuple = capture();
    await commitCaptureControl(db, [], buildSafetyScoreV9CaptureControl(tuple, tuple.clockSec), true, tuple.clockSec);
    await requestRecapture(db, tuple, target);
    await expect(requestRecapture(db, tuple, { ...target, workerVersion: "intermediate", workerUploadedAtSec: target.workerUploadedAtSec - 1 }))
      .rejects.toThrow("not persisted");
    expect((await loadControl(db)).recaptureRequest?.targetWorkerVersion).toBe(target.workerVersion);
  });

  it("settles only the exact source and admitted slot, atomically with a monotonic generation", async () => {
    const { db } = fixtures.open();
    const tuple = capture();
    const control = buildSafetyScoreV9CaptureControl(tuple, tuple.clockSec);
    await commitCaptureControl(db, [], control, true, tuple.clockSec);
    expect(prepareAttributionSettlement(db, control, { ...tuple, sourceGeneration: "other" }, control.attribution.dueSlotStartedAtSec, "ok", "generation")).toBeNull();
    expect(prepareAttributionSettlement(db, control, tuple, control.attribution.dueSlotStartedAtSec - 900, "ok", "generation")).toBeNull();
    const publication = { key: "generation", value: "newer", updatedAt: tuple.clockSec + 1 };
    await prepareCacheUpsert(db, publication).run();
    const oldPublication = { ...publication, value: "older", updatedAt: tuple.clockSec };
    await batchExecute(db, [prepareCacheUpsert(db, oldPublication, "if-newer"),
      prepareAttributionSettlement(db, control, tuple, control.attribution.dueSlotStartedAtSec, "ok", "older", oldPublication)!]);
    expect((await loadControl(db)).attribution.status).toBe("pending");
    await batchExecute(db, [prepareCacheUpsert(db, publication, "if-newer"),
      prepareAttributionSettlement(db, control, tuple, control.attribution.dueSlotStartedAtSec, "degraded", "newer", publication)!]);
    expect((await loadControl(db)).attribution).toMatchObject({ status: "settled", outcome: "degraded", generationId: "newer", pendingUntilSec: control.attribution.pendingUntilSec });
  });

  it("settlement misses cannot revoke a newer source request", async () => {
    const { db } = fixtures.open();
    const tuple = capture();
    const old = buildSafetyScoreV9CaptureControl(tuple, tuple.clockSec);
    await commitCaptureControl(db, [], old, true, tuple.clockSec);
    const next = buildSafetyScoreV9CaptureControl({ ...tuple, clockSec: tuple.clockSec + 1 }, tuple.clockSec + 1);
    await commitCaptureControl(db, [], next, true, tuple.clockSec + 1);
    const result = await prepareAttributionSettlement(db, old, tuple, old.attribution.dueSlotStartedAtSec, "error", null)!.run();
    expect(result.meta.changes).toBe(0);
    expect((await loadControl(db)).attribution.status).toBe("pending");
  });
});
