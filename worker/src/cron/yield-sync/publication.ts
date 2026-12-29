import { usesDefiLlamaPools } from "@shared/lib/yield-pool-dependencies";
import {
  type YieldSourceInputMeta,
  type YieldBenchmarkMeta,
} from "@shared/types/yield";
import {
  logWorkerEvent,
  logWorkerEventArgs,
} from "../../lib/structured-log";
import { type EvaluatedYieldSource } from "./types";
import type {
  ResolvedYieldEntry,
} from "./types";
import {
  pruneYieldTables,
} from "./history";
import {
  toYieldBenchmarkRegistry,
  type ParsedYieldBenchmarkRegistry,
} from "../../lib/yield-config/benchmarks";
import {
  toErrorMessage,
} from "@shared/lib/error-utils";
import type {
  CronResult,
} from "../../lib/cron-logger";
import {
  createCronResult,
} from "../../lib/cron-result";
import {
  rethrowIfAborted,
  throwIfAborted,
} from "../../lib/abort";
import {
  type YieldRowsWriteResult,
  publishYieldRowsAtomically,
  type YieldRowsWriteStats,
} from "./publication-storage";
import {
  type YieldCoinPublicationView,
  buildYieldPublicationViews,
} from "./publication-decisions";
import {
  type PreviousYieldPublicationSnapshot,
  validateYieldRankingsPayloadForPublish,
} from "./publication-admission";
import {
  buildYieldStorageRows,
} from "./publication-rows";
import {
  buildYieldRankingsPayloadFromEvaluatedSources,
  type PreviousPublicationForAttribution,
  hasFiniteCandidateValues,
} from "./publication-rankings";
import {
  buildYieldPublicationGenerationId,
  finalizeYieldPublicationGeneration,
  attachYieldPublicationMetadata,
  stageYieldPublicationGeneration,
} from "./publication-generation";

export type YieldEvaluatedSourcesWriteResult =
  | {
      ok: false;
      updatedCount: number;
      validationFailures: number;
      reason?: string;
      cacheWrite?: YieldRowsWriteResult;
    }
  | {
      ok: true;
      updatedCount: number;
      validationFailures: number;
      cacheWrite: YieldRowsWriteResult;
    };

export async function persistEvaluatedYieldSources(
  db: D1Database,
  input: {
    signal?: AbortSignal;
    evaluatedSources: EvaluatedYieldSource[];
    anchorOnlySources?: ResolvedYieldEntry[];
    publicationViews: Map<string, YieldCoinPublicationView>;
    startSec: number;
    generationId: string;
    rankingsPayload: unknown;
    previousYieldPublicationSnapshot: PreviousYieldPublicationSnapshot;
  },
): Promise<YieldEvaluatedSourcesWriteResult> {
  const { yieldDataRows, historyRows, decisionRows, decisionAlternativeRows } = buildYieldStorageRows(input);

  const publishability = await validateYieldRankingsPayloadForPublish(
    input.rankingsPayload,
    input.previousYieldPublicationSnapshot,
  );
  if (!publishability.ok) {
    return {
      ok: false,
      updatedCount: 0,
      validationFailures: publishability.validationFailures,
      reason: publishability.reason,
    };
  }

  const cacheWrite = await publishYieldRowsAtomically(db, {
    signal: input.signal,
    rankingsPayload: input.rankingsPayload,
    startSec: input.startSec,
    generationId: input.generationId,
    yieldDataRows,
    historyRows,
    decisionRows,
    decisionAlternativeRows,
  });
  if (!cacheWrite.written) {
    return {
      ok: false,
      updatedCount: 0,
      validationFailures: 0,
      reason: cacheWrite.rejectionReason ?? "cache-write-skipped-newer",
      cacheWrite,
    };
  }

  return {
    ok: true,
    updatedCount: input.evaluatedSources.length,
    validationFailures: publishability.validationFailures,
    cacheWrite,
  };
}

function getD1FailureReason(prefix: string, error: unknown): string {
  const message = toErrorMessage(error);
  return message ? `${prefix}:${message.slice(0, 120)}` : prefix;
}

export function buildPreviewYieldRankingsArtifacts(params: {
  evaluatedSources: EvaluatedYieldSource[];
  bestSourceKeyByCoin: Map<string, string>;
  riskFreeRate: number;
  riskFreeRateMeta: YieldBenchmarkMeta;
  riskFreeRates: ParsedYieldBenchmarkRegistry;
  dlPoolsMeta: YieldSourceInputMeta;
  safetySnapshot: Parameters<typeof buildYieldRankingsPayloadFromEvaluatedSources>[0]["safetySnapshot"];
  medianApy: number | null;
  startSec: number;
  /**
   * B7/B31: previous publication, so the preview payload carries publish-time
   * rank-change attribution (`rankChangeAttribution`). Absent → no attribution.
   */
  previousPublication?: PreviousPublicationForAttribution | null;
}): {
  previewRankingsPayload: ReturnType<typeof buildYieldRankingsPayloadFromEvaluatedSources>;
  publicationViews: Map<string, YieldCoinPublicationView>;
  acceptedSources: EvaluatedYieldSource[];
  quarantineReasons: string[];
  publishedRowsUseDlPools: boolean;
} {
  const selectedByCoin = new Map(params.evaluatedSources
    .filter((source) => params.bestSourceKeyByCoin.get(source.id) === source.sourceKey)
    .map((source) => [source.id, source]));
  const quarantineReasons: string[] = [];
  const acceptedSources = params.evaluatedSources.filter((source) =>
    hasFiniteCandidateValues(source, selectedByCoin.get(source.id), (field) => {
      quarantineReasons.push(`yield-publication:quarantined-source:${source.id}:${field}`);
    }),
  );
  const { provenanceByKey, viewsByCoinId } = buildYieldPublicationViews({
    evaluatedSources: acceptedSources,
    bestSourceKeyByCoin: params.bestSourceKeyByCoin,
    startSec: params.startSec,
    dlPoolsMeta: params.dlPoolsMeta,
  });

  const previewRankingsPayload = buildYieldRankingsPayloadFromEvaluatedSources({
    evaluatedSources: acceptedSources,
    publicationViews: viewsByCoinId,
    rankingProvenanceByKey: provenanceByKey,
    riskFreeRate: params.riskFreeRate,
    riskFreeRateMeta: params.riskFreeRateMeta,
    riskFreeRateRegistry: toYieldBenchmarkRegistry(params.riskFreeRates),
    dlPoolsMeta: params.dlPoolsMeta,
    safetySnapshot: params.safetySnapshot,
    medianApy: params.medianApy,
    startSec: params.startSec,
    previousPublication: params.previousPublication,
  });
  return {
    acceptedSources,
    quarantineReasons,
    publicationViews: viewsByCoinId,
    previewRankingsPayload,
    // Cleanup depends on the final published cohort, including alternates. Quarantined inputs cannot block it.
    publishedRowsUseDlPools: usesDefiLlamaPools(previewRankingsPayload.rankings),
  };
}

export async function publishYieldCoordinatorResults(params: {
  db: D1Database;
  signal?: AbortSignal;
  previewRankingsPayload: ReturnType<typeof buildYieldRankingsPayloadFromEvaluatedSources>;
  evaluatedSources: EvaluatedYieldSource[];
  anchorOnlySources?: ResolvedYieldEntry[];
  publicationViews: Map<string, YieldCoinPublicationView>;
  startSec: number;
  degradationReasons: string[];
  safetySnapshotHeld: boolean;
  resolvedCount: number;
  rowsRejected: number;
  divergenceFlags: number;
  sourceSwitches: number;
  previousYieldPublicationSnapshot: PreviousYieldPublicationSnapshot;
}): Promise<
  | { ok: false; result: CronResult }
  | {
      ok: true;
      /** This attempt's generation, including a failed/CAS-skipped candidate; not publication proof. */
      generationId: string;
      updatedCount: number;
      degradationReasons: string[];
      validationFailures: number;
      cacheWriteSkipped: boolean;
      casSkipped: boolean;
      /** Why the atomic write did not apply, when it did not. */
      skipReason: string | null;
      publicationStats: YieldRowsWriteStats | null;
    }
> {
  throwIfAborted(params.signal);
  const generationId = buildYieldPublicationGenerationId(params.startSec);
  let generationFinalized = false;
  let publicationApplied = false;
  const finalizeFailedGeneration = async (reason: string): Promise<void> => {
    generationFinalized = true;
    await finalizeYieldPublicationGeneration(params.db, {
      generationId,
      state: "failed",
      timestamp: params.startSec,
      reason,
    });
  };
  const stagedRankingsPayload = attachYieldPublicationMetadata(params.previewRankingsPayload, {
    generationId,
    startSec: params.startSec,
    status: "staged",
  });
  await stageYieldPublicationGeneration(params.db, {
    generationId,
    startSec: params.startSec,
    rankingCount: params.previewRankingsPayload.rankings.length,
    sourceRowCount: params.evaluatedSources.length,
    // Views own the selection: one per coin with a selected best row.
    // Equivalent to the construction-time bestSourceKeyByCoin.size because
    // evaluation only records winners drawn from the evaluated rows.
    bestRowCount: params.publicationViews.size,
    rowsRejected: params.rowsRejected,
    divergenceFlags: params.divergenceFlags,
    sourceSwitches: params.sourceSwitches,
  });

  // Every exit from here must leave the generation in a terminal state: a
  // generation left `staged` reads as a live candidate on the publication
  // surface, so an abort mid-publication has to mark it failed (C11).
  try {
    throwIfAborted(params.signal);
    const previewPublishability = await validateYieldRankingsPayloadForPublish(
      stagedRankingsPayload,
      params.previousYieldPublicationSnapshot,
    );
    if (!previewPublishability.ok) {
      params.degradationReasons.push(previewPublishability.reason ?? "schema-validation-failed");
      await finalizeFailedGeneration(previewPublishability.reason ?? "schema-validation-failed");
      return {
        ok: false,
        result: createCronResult({
          status: "degraded",
          itemCount: params.resolvedCount,
          metadata: {
            reason: "yield-rankings-preflight-failed",
            publishFailure: previewPublishability.reason ?? "schema-validation-failed",
            validationFailures: previewPublishability.validationFailures,
            rowsRejected: params.rowsRejected,
            divergenceFlags: params.divergenceFlags,
            sourceSwitches: params.sourceSwitches,
          },
        }),
      };
    }

    let updatedCount = 0;
    const publishedRankingsPayload = attachYieldPublicationMetadata(params.previewRankingsPayload, {
      generationId,
      startSec: params.startSec,
      status: "published",
    });
    let publicationWrite: YieldEvaluatedSourcesWriteResult;
    try {
      throwIfAborted(params.signal);
      publicationWrite = await persistEvaluatedYieldSources(params.db, {
        signal: params.signal,
        evaluatedSources: params.evaluatedSources,
        anchorOnlySources: params.anchorOnlySources,
        publicationViews: params.publicationViews,
        startSec: params.startSec,
        generationId,
        rankingsPayload: publishedRankingsPayload,
        previousYieldPublicationSnapshot: params.previousYieldPublicationSnapshot,
      });
    } catch (error) {
      rethrowIfAborted(error, params.signal);
      const reason = getD1FailureReason("yield-publication-transaction-failed", error);
      params.degradationReasons.push(reason);
      await finalizeFailedGeneration(reason).catch((finalizeError: unknown) => {
        logWorkerEventArgs("handler", "warn", "[sync-yield-data] Failed to mark yield generation failed after publication transaction failure:", finalizeError);
      });
      return {
        ok: false,
        result: createCronResult({
          status: "degraded",
          itemCount: params.resolvedCount,
          metadata: {
            reason: "yield-publication-transaction-failed",
            publishFailure: reason,
            validationFailures: 0,
            rowsRejected: params.rowsRejected,
            divergenceFlags: params.divergenceFlags,
            sourceSwitches: params.sourceSwitches,
          },
        }),
      };
    }
    if (!publicationWrite.ok) {
      const reason = publicationWrite.reason ?? "schema-validation-failed";
      params.degradationReasons.push(reason);
      await finalizeFailedGeneration(reason);
      return {
        ok: true,
        generationId,
        updatedCount,
        degradationReasons: params.degradationReasons,
        validationFailures: publicationWrite.validationFailures,
        cacheWriteSkipped: true,
        casSkipped: publicationWrite.cacheWrite?.skippedBecauseNewer === true,
        skipReason: reason,
        publicationStats: publicationWrite.cacheWrite?.publicationStats ?? null,
      };
    }

    updatedCount = publicationWrite.updatedCount;
    publicationApplied = true;
    const publicationStats = publicationWrite.cacheWrite.publicationStats;
    throwIfAborted(params.signal);
    try {
      await pruneYieldTables(params.db, params.startSec, {
        allowDestructiveCleanup: params.degradationReasons.length === 0 && !params.safetySnapshotHeld,
        signal: params.signal,
      });
    } catch (error) {
      if (params.signal?.aborted) throw error;
      // Retention runs after the publication committed and resumes next run, so
      // a spent D1 window defers it instead of failing the published run.
      params.degradationReasons.push("yield-retention:deferred");
      logWorkerEvent({
        scope: "lib", level: "warn", event: "yield-retention-deferred", job: "sync-yield-data",
        message: "[sync-yield-data] Retention prune deferred after a committed publication",
        metadata: { generationId, error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) },
      });
    }

    return {
      ok: true,
      generationId,
      updatedCount,
      degradationReasons: params.degradationReasons,
      validationFailures: publicationWrite.validationFailures,
      cacheWriteSkipped: false,
      casSkipped: publicationWrite.cacheWrite.skippedBecauseNewer,
      skipReason: null,
      publicationStats,
    };
  } catch (error) {
    if (!publicationApplied && !generationFinalized) {
      const reason = params.signal?.aborted ? "aborted" : getD1FailureReason("yield-publication-failed", error);
      await finalizeFailedGeneration(reason).catch((finalizeError: unknown) => {
        logWorkerEventArgs("handler", "warn", "[sync-yield-data] Failed to mark yield generation failed after an aborted publication step:", finalizeError);
      });
    }
    throw error;
  }
}
