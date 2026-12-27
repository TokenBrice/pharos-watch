import { setCache } from "../db-cache";
import { createCronResult } from "../cron-result";
import { logWorkerEvent } from "../structured-log";
import type { CronResult } from "../cron-logger";
import { materializeV9AcceptedPublication, V9_PUBLIC_MATERIALIZATION_CENSUS_SQL, type V9AcceptedPublicMaterializationSource, type V9PublicMaterializationResult, type V9PublicMaterializationTiming, type V9PublicMaterializationWork } from "../report-cards-v9-materialization";
import { V9_PUBLIC_MATERIALIZATION_CACHE_KEY, V9_PUBLIC_REPRESENTATION_VERSION } from "@shared/types/report-cards-v9-materialization";
import { z } from "zod";
import { throwIfAborted } from "../abort";
import { loadSafetyScoreV9PublicationStoredRow } from "./publication-chunks";
import { parseSafetyScoreV9Publication } from "./publication-codec";
import { loadSafetyScoreV9PublicationHealth, resolveSafetyScoreV9EffectivePublicationHealth, SAFETY_SCORE_V9_CACHE_KEYS } from "./publication-health";
import { safeFailure, SAFETY_SCORE_V9_PUBLICATION_DIAGNOSTIC_BUDGET_MS } from "./publication-failure";

const StoredEnvelopePayloadSha256Schema = z.object({ payloadSha256: z.unknown().optional() });

export type SafetyScoreV9PublicMaterializationRunResult =
  | V9PublicMaterializationResult
  | { status: "failed"; publicationGenerationId: string; attempts: number; code: string; message: string }
  | { status: "skipped"; reason: "post-commit-interrupted" }
  | { status: "skipped"; reason: "insufficient-budget"; remainingMs: number; requiredMs: number };

export interface SafetyScoreV9PublicMaterializationRetryOptions {
  expectedPublicationGenerationId?: string;
  /** Skip generations that already recorded a failed recovery attempt. */
  skipPriorFailedGeneration?: boolean;
}

/**
 * Minimum time left to the publisher's deadline before an in-run attempt
 * starts; below it the :38 piggyback or :52 second chance owns materialization.
 * Evidence (publicationWork, 2026-11-13): the 15:22 run timed out with 44.3 s
 * left, while every run with 64 s or more materialized.
 */
export const SAFETY_SCORE_V9_PUBLIC_MATERIALIZATION_MIN_REMAINING_MS = 45_000;

/**
 * Best-effort post-acceptance materialization. Acceptance is already durable;
 * a failure leaves readers on the previously selected generation and is retried
 * once in-run, then in the :38 piggyback or :52 second-chance slot without
 * another compute.
 */
export async function materializeAcceptedPublication(
  db: D1Database,
  source: V9AcceptedPublicMaterializationSource,
  signal: AbortSignal,
  timing: V9PublicMaterializationTiming,
  publisherDeadlineMs: number,
  work?: V9PublicMaterializationWork,
): Promise<SafetyScoreV9PublicMaterializationRunResult> {
  const maxAttempts = 2;
  const requiredMs = SAFETY_SCORE_V9_PUBLIC_MATERIALIZATION_MIN_REMAINING_MS;
  const remainingMs = publisherDeadlineMs - Date.now();
  if (remainingMs < requiredMs) {
    logWorkerEvent({
      scope: "lib", level: "info", event: "safety_score_v9_public_materialization_deferred",
      job: "compute-safety-score-v9", message: "Accepted publication retained; materialization deferred to the :52 second chance",
      metadata: { publicationGenerationId: source.publication.publicationGenerationId, remainingMs, requiredMs },
    });
    return { status: "skipped", reason: "insufficient-budget", remainingMs, requiredMs };
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await materializeV9AcceptedPublication(db, source, signal, timing, work);
    } catch (error) {
      if (attempt < maxAttempts && !signal.aborted) {
        const retryRemainingMs = publisherDeadlineMs - Date.now();
        if (retryRemainingMs >= requiredMs) continue;
        // A deferral never hides a real failure: report this attempt's error.
        logWorkerEvent({
          scope: "lib", level: "warn", event: "safety_score_v9_public_materialization_retry_not_attempted",
          job: "compute-safety-score-v9", message: "In-run materialization retry not attempted: insufficient budget",
          metadata: { publicationGenerationId: source.publication.publicationGenerationId, attempts: attempt, remainingMs: retryRemainingMs, requiredMs },
        });
      }
      const failure = safeFailure(error, "publication-write");
      logWorkerEvent({
        scope: "lib", level: "warn", event: "safety_score_v9_public_materialization_failed",
        job: "compute-safety-score-v9", message: "Accepted publication retained; public representations not yet materialized",
        metadata: { publicationGenerationId: source.publication.publicationGenerationId, attempts: attempt, ...failure },
      });
      return {
        status: "failed", publicationGenerationId: source.publication.publicationGenerationId,
        attempts: attempt, code: failure.code.replace("publication-write", "public-materialization"), message: failure.message,
      };
    }
  }
}

/** The :38 piggyback and :52 recovery paths own this invocation; candidate inputs are never loaded. */
export async function retryPendingSafetyScoreV9PublicMaterialization(
  db: D1Database,
  signal: AbortSignal | undefined,
  deadlineMs: number,
  options?: SafetyScoreV9PublicMaterializationRetryOptions,
): Promise<{
  status: SafetyScoreV9PublicMaterializationRunResult["status"]; publishedAtSec: number | null;
  publicationGenerationId: string | null; reason: string; budgetMs: number;
} | null> {
  // Use the remaining slot, retaining 5s for commit confirmation and cron settlement.
  const budgetMs = Math.max(0, deadlineMs - Date.now() - SAFETY_SCORE_V9_PUBLICATION_DIAGNOSTIC_BUDGET_MS);
  if (budgetMs === 0) return { status: "skipped", publishedAtSec: null, publicationGenerationId: null,
    reason: "v9-public-materialization-retry-insufficient-budget", budgetMs };
  const retryDeadlineMs = Date.now() + budgetMs;
  const retrySignal = AbortSignal.any([AbortSignal.timeout(budgetMs), ...(signal ? [signal] : [])]);
  const checkBudget = () => {
    if (Date.now() >= retryDeadlineMs) throw new DOMException("Materialization retry budget exhausted", "TimeoutError");
    throwIfAborted(retrySignal);
  };
  checkBudget();
  const row = await db.prepare(`SELECT p.updated_at AS published_at,
    json_extract(p.value, '$.identity.publicationGenerationId') AS generation_id,
    json_extract(p.value, '$.payloadSha256') AS payload_sha256,
    CASE WHEN json_extract(m.value, '$.publicationGenerationId') = json_extract(p.value, '$.identity.publicationGenerationId')
      AND json_extract(m.value, '$.payloadSha256') = json_extract(p.value, '$.payloadSha256')
      AND json_extract(m.value, '$.projectionVersion') = ?
      AND json_extract(m.value, '$.publishedAtSec') = p.updated_at
      AND EXISTS (SELECT 1 FROM safety_score_public_manifests pub
        WHERE pub.generation_id = json_extract(m.value, '$.publicationGenerationId')
          AND pub.projection_version = json_extract(m.value, '$.projectionVersion')
          AND pub.payload_sha256 = json_extract(m.value, '$.payloadSha256') AND pub.retired_at IS NULL
          AND json_extract(pub.manifest, '$.safetyScoreIdentity.publicationGenerationId') = pub.generation_id
          AND json_extract(pub.manifest, '$.payloadSha256') = pub.payload_sha256
          AND json_extract(pub.manifest, '$.version') = pub.projection_version
          AND json_extract(pub.manifest, '$.publishedAtSec') = p.updated_at
          AND (SELECT count(*) FROM safety_score_site_manifests s
            WHERE s.generation_id = pub.generation_id AND s.projection_version = pub.projection_version
              AND s.payload_sha256 = pub.payload_sha256 AND s.retired_at IS NULL) = json_extract(m.value, '$.siteRepresentationCount')
          AND ${V9_PUBLIC_MATERIALIZATION_CENSUS_SQL}) THEN 1 ELSE 0 END AS materialized,
    CASE WHEN json_extract(f.value, '$.publicationGenerationId') = json_extract(p.value, '$.identity.publicationGenerationId')
      THEN 1 ELSE 0 END AS failed
    FROM cache p LEFT JOIN cache m ON m.key = ? LEFT JOIN cache f ON f.key = ? WHERE p.key = ?`)
    .bind(
      V9_PUBLIC_REPRESENTATION_VERSION,
      V9_PUBLIC_MATERIALIZATION_CACHE_KEY,
      SAFETY_SCORE_V9_CACHE_KEYS.publicMaterializationFailure,
      SAFETY_SCORE_V9_CACHE_KEYS.publication,
    )
    .first<{ published_at: number; generation_id: string; payload_sha256: string; materialized: number; failed: number }>();
  if (!row) {
    checkBudget();
    return { status: "skipped", publishedAtSec: null, publicationGenerationId: null,
      reason: "v9-public-materialization-retry-source-unavailable", budgetMs };
  }
  // The accepted pointer can move between slot election and acquisition of the memory lease.
  if (options?.expectedPublicationGenerationId && options.expectedPublicationGenerationId !== row.generation_id) {
    return { status: "superseded", publishedAtSec: null, publicationGenerationId: options.expectedPublicationGenerationId,
      reason: "v9-public-materialization-retry-superseded", budgetMs };
  }
  if (row.materialized === 1) return null;
  if (options?.skipPriorFailedGeneration && row.failed === 1) {
    return {
      status: "skipped",
      publishedAtSec: row.published_at,
      publicationGenerationId: row.generation_id,
      reason: "v9-public-materialization-retry-already-failed",
      budgetMs,
    };
  }
  try {
    checkBudget();
    let source = await loadSafetyScoreV9PublicationStoredRow(db, retrySignal);
    checkBudget();
    if (!source || source.updatedAt !== row.published_at || StoredEnvelopePayloadSha256Schema.parse(JSON.parse(source.value)).payloadSha256 !== row.payload_sha256) {
      throw new Error("v9-public-materialization-retry-source-changed");
    }
    const publication = await parseSafetyScoreV9Publication(source.value, retrySignal);
    // Recovery owns this row; release its stored text before staging wire fragments.
    source = null;
    checkBudget();
    const health = await loadSafetyScoreV9PublicationHealth(db, retrySignal);
    checkBudget();
    if (!health || publication.publicationGenerationId !== row.generation_id || publication.publishedAtSec !== row.published_at) {
      throw new Error("v9-public-materialization-retry-source-unavailable");
    }
    const result = await materializeV9AcceptedPublication(db, {
      publication, health: resolveSafetyScoreV9EffectivePublicationHealth(publication, health), payloadSha256: row.payload_sha256,
    }, retrySignal);
    // The materializer confirms its committed marker even if the retry signal expired.
    return { status: result.status, publishedAtSec: row.published_at, publicationGenerationId: row.generation_id, budgetMs,
      reason: `v9-public-materialization-retry-${result.status}` };
  } catch (error) {
    const reason = (error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError"
      ? "v9-public-materialization-retry-timeout" : retrySignal.aborted
        ? `v9-public-materialization-retry-${signal?.aborted ? "aborted" : "timeout"}` : "v9-public-materialization-retry-failed";
    // Persist independently of the expired retry signal so later holding hours can compute.
    await setCache(db, SAFETY_SCORE_V9_CACHE_KEYS.publicMaterializationFailure,
      JSON.stringify({ publicationGenerationId: row.generation_id, reason }));
    logWorkerEvent({
      scope: "lib", level: "warn", event: "safety_score_v9_public_materialization_retry_failed",
      job: "compute-safety-score-v9", message: "Accepted publication retained; second-chance materialization failed", error,
      metadata: { reason, publicationGenerationId: row.generation_id },
    });
    return { status: "failed", publishedAtSec: row.published_at, publicationGenerationId: row.generation_id, reason, budgetMs };
  }
}

export async function recoverSafetyScoreV9PublicMaterialization(
  db: D1Database,
  signal: AbortSignal,
  deadlineMs: number,
  options?: SafetyScoreV9PublicMaterializationRetryOptions,
): Promise<CronResult> {
  try {
    const retry = await retryPendingSafetyScoreV9PublicMaterialization(db, signal, deadlineMs, options);
    const reason = retry?.reason ?? "v9-public-materialization-already-selected";
    const neutral =
      retry === null ||
      retry.status === "superseded" ||
      retry.reason === "v9-public-materialization-retry-already-failed";
    return createCronResult({
      status: neutral ? "skipped_neutral" : retry.status === "materialized" ? "ok" : "degraded",
      itemCount: retry?.status === "materialized" ? 1 : 0,
      metadata: { reason, publicMaterialization: retry },
      productivity: { productive: retry?.status === "materialized", reason },
    });
  } catch (error) {
    const reason = (error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError"
      ? "v9-public-materialization-retry-timeout" : signal.aborted
        ? "v9-public-materialization-retry-aborted" : "v9-public-materialization-retry-failed";
    logWorkerEvent({
      scope: "lib", level: "warn", event: "safety_score_v9_public_materialization_retry_failed",
      job: "compute-safety-score-v9", message: "Accepted publication retained; second-chance materialization did not complete", error,
      metadata: { reason },
    });
    return createCronResult({ status: "degraded", itemCount: 0, metadata: { reason },
      productivity: { productive: false, reason } });
  }
}
