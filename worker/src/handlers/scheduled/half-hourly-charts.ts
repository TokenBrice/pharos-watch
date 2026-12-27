/**
 * Half-hourly charts trigger (physical 16 * * * * and 46 * * * * aliases):
 *   sync-dex-liquidity (0 normally, 4 during source recovery) → cron-sentinel turnover source (0)
 *   → prepare-safety-score-v9-input (3; hourly at :16, or :46 after a late publication
 *     or when the hour's :16 capture never committed, for the :52 second chance)
 *   sync-stablecoin-charts (1), failure-independent and serial
 * Both ticks use one exact source-slot consume/reuse decision. A new accepted
 * publication, not the calendar minute, drives turnover. Heavy has Graph
 * credentials for terminal/missing-stage reconstruction under the source lease
 * and inherited deadline. A live producer still yields a neutral wait.
 * The serial chain peaks at 3 normally and 4 during bounded recovery.
 * Scheduled deliveries share one retryable publication bucket per hour.
 */
import { resolveDdrRepairTaskRunnerConfig } from "../../lib/env";
import { consumeDexLiquidityScoringStage } from "../../cron/dex-liquidity/orchestrator";
import {
  DEX_CURVE_IDENTITY_HOLD_REASON,
  DEX_SCORING_STAGE_PRODUCER_RUNNING_REASON,
  DEX_SCORING_STAGE_READY_WAIT_MS,
  DEX_SCORING_STAGE_VERSION_MISMATCH_REASON,
} from "../../cron/dex-liquidity/lifecycle/source-slot";
import {
  CRON_SCHEDULE_CADENCES,
  DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC,
  isDailyDexShadowTargetPublicationSlot,
  isDexLiquidityPublicationSlot,
} from "@shared/lib/cron-cadences";
import { getCronSlotStartedAtForSchedule } from "@shared/lib/cron-jobs";
import { prepareSafetyScoreV9Input } from "../../cron/prepare-safety-score-v9-input";
import { SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY } from "../../lib/safety-score-v9/capture-control";
import { IncidentProjectionUnavailableError } from "../../lib/depeg-event-projection";
import { derivePegAnalyticsSnapshot } from "../../lib/peg-analytics";
import { publishPegAnalyticsCache } from "../../lib/peg-analytics-cache";
import { loadStablecoinsCache } from "../../lib/stablecoins-cache";
import { runCronSentinel } from "../../cron/cron-sentinel";
import { buildTelegramOperatorCreds } from "../../lib/runtime-credentials";
import { syncStablecoinCharts } from "../../cron/sync-stablecoin-charts";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { parseObjectMetadata } from "../../lib/json-metadata";
import { loadExactDexPublicationGeneration } from "../../lib/report-cards-snapshot";
import type { CronResult } from "../../lib/cron-logger";
import { tryParseJson } from "../../lib/json-parse";
import type { ScheduledRuntimeContext } from "./context";
import { bindScheduledSlotPlan, runScheduledSlotGroups } from "./slot-groups";

interface DexPublication {
  status: NonNullable<CronResult["status"]>;
  generationId: string | null;
  skipped: boolean;
  skippedReason: string | null;
}

function readDexPublication(result: CronResult): DexPublication {
  const metadata = tryParseJson(
    result.metadata ?? "{}",
    "half-hourly charts DEX publication metadata",
  );
  const persistence =
    metadata !== null
    && typeof metadata === "object"
    && !Array.isArray(metadata)
    && "persistence" in metadata
    && metadata.persistence !== null
    && typeof metadata.persistence === "object"
    && !Array.isArray(metadata.persistence)
      ? metadata.persistence
      : null;
  const generationId =
    persistence !== null
    && "generationId" in persistence
    && typeof persistence.generationId === "string"
    && persistence.generationId.trim().length > 0
      ? persistence.generationId
      : null;
  const skippedReason =
    persistence !== null
    && "skippedReason" in persistence
    && typeof persistence.skippedReason === "string"
      ? persistence.skippedReason
      : null;
  return {
    status: result.status ?? "ok",
    generationId,
    skipped:
      persistence !== null
      && "skipped" in persistence
      && persistence.skipped === true,
    skippedReason,
  };
}

type DexPublicationRecovery =
  | {
      outcome: "reused";
      generationId: string;
      publicationAgeSec: number;
      budgetSec: number;
    }
  | {
      outcome: "outside-freshness-budget";
      publicationAgeSec: number;
      budgetSec: number;
    }
  | {
      outcome: "generation-unavailable";
      code: string;
    };

/**
 * A failed current-slot DEX scoring run does not withdraw the last accepted
 * publication: the published `dex_liquidity` rows are unchanged until a later
 * successful run replaces them. When that accepted generation is still inside
 * the same reviewed evidence budget the V9 capture itself applies
 * (`DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC`, the budget a :46
 * `liquidity-cadence-reuse` slot already consumes it under), preparation can
 * proceed on it exactly like a cadence reuse; beyond the budget — or when no
 * consistent accepted generation can even be read — it fails closed.
 */
async function recoverLastAcceptedDexPublication(
  db: D1Database,
  slotStartedAt: number,
  signal?: AbortSignal,
): Promise<DexPublicationRecovery> {
  try {
    const accepted = await runWithOverloadRetry(
      () => loadExactDexPublicationGeneration(db),
      3,
      signal,
    );
    const publicationAgeSec = slotStartedAt - accepted.updatedAt;
    if (publicationAgeSec > DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC) {
      return {
        outcome: "outside-freshness-budget",
        publicationAgeSec,
        budgetSec: DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC,
      };
    }
    return {
      outcome: "reused",
      generationId: accepted.generationId,
      publicationAgeSec,
      budgetSec: DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      outcome: "generation-unavailable",
      code:
        error instanceof Error && error.name
          ? error.name.slice(0, 160)
          : "Error",
    };
  }
}

/**
 * Whether the hour's :16 preparation committed a capture. The capture-control
 * row's `updated_at` is written only by the commit, stamped with its commit
 * wall clock; a recapture request leaves it in place. An unreadable row
 * re-prepares: extra work, never a public claim.
 */
async function loadHourlyV9CaptureState(
  db: D1Database,
  slotStartedAt: number,
): Promise<"committed" | "missing" | "unreadable"> {
  const hourlySlotStartedAt = slotStartedAt - CRON_SCHEDULE_CADENCES.halfHourlyChartsOffset.intervalSec;
  try {
    const row = await runWithOverloadRetry(() =>
      db.prepare("SELECT updated_at FROM cache WHERE key = ?")
        .bind(SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY)
        .first<{ updated_at: number }>(),
    );
    return row != null && row.updated_at >= hourlySlotStartedAt ? "committed" : "missing";
  } catch {
    return "unreadable";
  }
}

async function refreshPegAnalyticsCache(db: D1Database): Promise<boolean> {
  const stablecoins = await loadStablecoinsCache(db, { mode: "strict" });
  if (stablecoins.kind !== "ok") return false;
  const { peggedAssets, fxFallbackRates, fxReferenceObservations } = stablecoins.payload;
  try {
    return await publishPegAnalyticsCache(db, await derivePegAnalyticsSnapshot(db, {
      peggedAssets,
      fxFallbackRates,
      fxReferenceObservations,
      methodologyAsOf: stablecoins.updatedAt,
      includeNavTokens: true,
      allowCorruptRecovery: true,
    }));
  } catch (error) {
    if (error instanceof IncidentProjectionUnavailableError) return false;
    throw error;
  }
}

export function buildHalfHourlyChartsSlotGroups(runtime: ScheduledRuntimeContext) {
  let dexPublication: DexPublication | null = null;
  return bindScheduledSlotPlan("halfHourlyChartsOffset", {
    implementations: {
      "sync-dex-liquidity": async (signal, reportProgress) => {
        let result: CronResult;
        try {
          result = await consumeDexLiquidityScoringStage(
            runtime.db,
            signal,
            reportProgress,
            runtime.slotStartedAt,
            {
              deadline: runtime.deadline,
              publishShadowTargets: isDailyDexShadowTargetPublicationSlot(runtime.slotStartedAt),
              stageReadyDeadlineMs:
                (runtime.scheduledTimeMs ?? runtime.slotStartedAt * 1_000)
                + DEX_SCORING_STAGE_READY_WAIT_MS,
              stageRecovery: {
                graphApiKey: runtime.env.GRAPH_API_KEY ?? null,
                coingeckoApiKey: runtime.coingeckoApiKey,
                chainRpcs: runtime.chainRpcs,
              },
            },
          );
        } catch (error) {
          dexPublication = {
            status: "error",
            generationId: null,
            skipped: false,
            skippedReason: null,
          };
          throw error;
        }
        dexPublication = readDexPublication(result);
        return result;
      },
      "cron-sentinel": (signal) => {
        const publication = dexPublication;
        if (
          publication == null
          || publication.status === "error"
          || publication.status === "skipped_locked"
          || publication.status === "skipped_neutral"
          || publication.skipped
          || publication.generationId === null
        ) {
          return Promise.resolve({
            status: "skipped_neutral" as const,
            itemCount: 0,
            metadata: JSON.stringify({
              reason: "upstream-dex-publication-unavailable",
              upstreamJob: "sync-dex-liquidity",
              upstreamStatus: publication?.status ?? "not-started",
              upstreamSkippedReason: publication?.skippedReason ?? null,
            }),
          });
        }
        return runCronSentinel(runtime.db, {
          repairRunnerEnabled: resolveDdrRepairTaskRunnerConfig(runtime.env).enabled,
          mintBurnDisabledIds: runtime.mintBurnDisabledIds,
          mintBurnDisabledSymbols: runtime.mintBurnDisabledSymbols,
          mode: "turnover",
          signal,
          operatorTelegramCreds: buildTelegramOperatorCreds(runtime.env),
        });
      },
      "prepare-safety-score-v9-input": async (signal) => {
        const publication = dexPublication;
        // The hourly :22 publisher consumes one input per hour. The :46 tick
        // prepares only when it published the hour's late stage itself or the
        // :16 capture never committed (so the :52 second chance gets a fresh
        // one), but still refreshes the peg-analytics cache whose 30-minute
        // read budget otherwise forces peg-summary onto its direct-compute
        // fallback.
        const hourlyCaptureState =
          !isDexLiquidityPublicationSlot(runtime.slotStartedAt)
          && !((publication?.status === "ok" || publication?.status === "degraded")
            && publication.generationId !== null && !publication.skipped)
            ? await loadHourlyV9CaptureState(runtime.db, runtime.slotStartedAt)
            : null;
        if (hourlyCaptureState === "committed") {
          return {
            status: "skipped_neutral" as const,
            itemCount: 0,
            metadata: JSON.stringify({
              reason: "v9-input-hourly-cadence",
              pegAnalyticsPublished: await refreshPegAnalyticsCache(runtime.db),
            }),
            productivity: { productive: false, reason: "v9-input-hourly-cadence" },
          };
        }
        const isExactCadenceReuse =
          publication?.status === "skipped_neutral"
          && publication.generationId !== null
          && publication.skipped === false
          && publication.skippedReason === "liquidity-cadence-reuse";
        // Neutral holds that leave the last accepted publication in force.
        const isAcceptedGenerationHold =
          publication?.status === "skipped_neutral"
          && publication.generationId === null
          && publication.skipped
          && (publication.skippedReason === DEX_SCORING_STAGE_PRODUCER_RUNNING_REASON
            || publication.skippedReason === DEX_CURVE_IDENTITY_HOLD_REASON
            || publication.skippedReason === DEX_SCORING_STAGE_VERSION_MISMATCH_REASON);
        const dexPublicationUnavailable = (
          recovery?: { outcome: string } & Record<string, unknown>,
        ) => ({
          status: "skipped_neutral" as const,
          itemCount: 0,
          metadata: JSON.stringify({
            reason: "upstream-dex-publication-unavailable",
            upstreamJob: "sync-dex-liquidity",
            upstreamStatus: publication?.status ?? "not-started",
            upstreamSkippedReason: publication?.skippedReason ?? null,
            ...(recovery === undefined ? {} : { upstreamRecovery: recovery }),
            childDisposition: "not_started",
          }),
        });
        if (publication == null) return dexPublicationUnavailable();
        if (
          !isAcceptedGenerationHold
          && (publication.status === "skipped_locked"
            || (publication.status === "skipped_neutral" && !isExactCadenceReuse)
            || publication.skipped)
        ) {
          return dexPublicationUnavailable();
        }
        let generationId = publication.generationId;
        let recovery: DexPublicationRecovery | null = null;
        if (publication.status === "error" || isAcceptedGenerationHold) {
          const recovered = await recoverLastAcceptedDexPublication(
            runtime.db,
            runtime.slotStartedAt,
            signal,
          );
          if (recovered.outcome !== "reused") {
            return dexPublicationUnavailable(recovered);
          }
          generationId = recovered.generationId;
          recovery = recovered;
        }
        if (generationId === null) {
          throw new Error("DEX publication result omitted its exact generation id");
        }
        const result = await prepareSafetyScoreV9Input(
          runtime.db,
          signal,
          generationId,
          runtime.chainRpcs,
          runtime.env.CF_VERSION_METADATA,
          runtime.deadline,
          runtime.dwellirNative,
          getCronSlotStartedAtForSchedule("quarterHourly", runtime.slotStartedAt * 1_000),
        );
        if (recovery === null && hourlyCaptureState === null) {
          return result;
        }
        return {
          ...result,
          metadata: JSON.stringify({
            ...parseObjectMetadata(result.metadata),
            ...(hourlyCaptureState === null ? {} : { hourlyCaptureRecovery: hourlyCaptureState }),
            ...(recovery === null ? {} : {
              dexPublicationRecovery: {
                upstreamJob: "sync-dex-liquidity",
                upstreamStatus: publication.status,
                reusedGenerationId: recovery.generationId,
                publicationAgeSec: recovery.publicationAgeSec,
                budgetSec: recovery.budgetSec,
              },
            }),
          }),
        };
      },
      "sync-stablecoin-charts": (signal) =>
        syncStablecoinCharts(runtime.db, signal, { scheduledAtSec: runtime.slotStartedAt }),
    },
  });
}

export async function runHalfHourlyChartsSlot(runtime: ScheduledRuntimeContext) {
  return runScheduledSlotGroups(
    runtime,
    "half-hour scoring and charts slot",
    buildHalfHourlyChartsSlotGroups(runtime),
  );
}
