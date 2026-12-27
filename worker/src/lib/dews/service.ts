import { logWorkerEventArgs } from "../structured-log";
/**
 * Dynamic Early Warning Score (DEWS) — composite risk metric cron job.
 *
 * DEWS aggregates multiple real-time signals into a single 0-100 risk score
 * per stablecoin (higher = more risk). Its independent 30-minute lane admits
 * the stablecoins snapshot against the upstream producer's freshness budget.
 *
 * Signal sources (read from D1):
 * - Peg deviation: oracle/DEX price vs. expected peg reference
 * - Pool balance ratio: DEX pool imbalance indicating directional pressure
 * - Liquidity depth: current TVL vs. 7-day ago TVL (trend signal)
 * - Price confidence: consensus quality from the pricing engine
 * - Mint/burn flows: 24h vs. 30-day baseline (anomalous outflows = stress)
 * - Blacklist events: on-chain address freezes (24h + 7d windows)
 * - Yield warnings: anomalous APY signals from yield tracking
 * - PSI score: ecosystem-level stress context for individual coin scoring
 *
 * Persistence: current scores → `stress_signals` (7-day rolling);
 * daily snapshots → `stress_signal_history` (permanent daily archive).
 *
 */
// DEWS cron job — independent 30-minute DB-only lane.
// Reads existing D1 tables, computes DEWS per eligible coin,
// writes to stress_signals + stress_signal_history.
import { PSI_ELIGIBLE_STABLECOINS } from "@shared/lib/psi-eligible";
import { throwIfAborted } from "../abort";
import type { CronProgressReporter, CronResult } from "../cron-logger";
import { createD1CostTracker, withD1CostMetadata } from "../d1-cost";
import { logMalformedJsonPath } from "../json-decode-observability";
import { assembleDewsScoringInput } from "./input-assembly";
import { buildDewsScoringResult } from "./scoring";
import { persistDewsResults } from "./persistence";
import { buildStablecoinsCacheFailureResult, reportDewsProgress } from "./progress";
import type {
  MalformedPersistedInput,
  PersistedJsonDecodeReason,
  SourceFailure,
} from "./contracts";
import { malformedInputDegradesRun } from "./malformed-input";

/**
 * Main cron entry point: reads all signal sources from D1, computes DEWS for
 * every PSI-eligible non-NAV stablecoin, persists results, and returns a
 * structured {@link CronResult} with coverage diagnostics.
 *
 * Execution steps:
 * 1. Load stablecoins cache (hard dependency — aborts if unavailable).
 * 2. Read DEX liquidity, live-depeg-trusted DEX prices, and 7d liquidity history.
 * 3. Read blacklist event counts (24h + 7d per symbol).
 * 4. Read previous stress signals for EMA smoothing of pool/divergence signals.
 * 5. Read mint/burn hourly aggregates (24h totals + 30d daily baselines).
 * 6. Read yield warnings and latest PSI score.
 * 7. For each eligible coin: assemble {@link DEWSInput}, call `computeDEWS`,
 *    collect scored results.
 * 8. Batch-upsert current scores to `stress_signals`.
 * 9. Fold this generation into the day's `stress_signal_history` rows: close and
 *    daily summary.
 * 10. Delete orphan current/rolling rows for coins removed from the PSI universe (`stress_signal_history` is preserved).
 * 11. Prune stale rolling rows (`stress_signals` > 7d).
 *
 * Whole-source or unscopable cohort failures withhold the accepted generation.
 * Malformed eligible-asset core inputs are quarantined before scoring and
 * contagion, so healthy peers can publish with named quality findings.
 *
 * @param db - D1 database handle bound to the Worker environment.
 * @param signal - AbortSignal used for cron timeout and lease-loss propagation.
 * @returns CronResult with itemCount (coins computed) and JSON metadata
 *   containing rowsRead, rowsWritten, sourceCoverage, and sourceFailures.
 */
export async function computeAndStoreDEWS(
  db: D1Database,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
): Promise<CronResult> {
  const prepared = await prepareDewsScoring(db, signal, reportProgress);
  if (prepared.kind === "unavailable") {
    return withD1CostMetadata(buildStablecoinsCacheFailureResult(prepared.reason, prepared.stablecoinsDependency), prepared.d1Cost);
  }
  return persistPreparedDews(prepared);
}

/** Prepare one generation, including per-asset quarantine, without writing it. */
export async function prepareDewsScoring(
  db: D1Database,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
) {
  const d1Cost = createD1CostTracker(db, ["outer-cron-lifecycle-excluded"]);
  const nowSec = Math.floor(Date.now() / 1000);
  const eligibleIds = new Set(PSI_ELIGIBLE_STABLECOINS.map((meta) => meta.id));
  const sourceFailures: SourceFailure[] = [];
  const sourceCoverage: Record<string, number> = {};
  const malformedPersistedInputs: MalformedPersistedInput[] = [];
  const quarantinedStablecoinIds = new Set<string>();
  let validationFailures = 0;
  let malformedCoreInputRows = 0;

  const registerSourceFailure = (
    source: string,
    error: unknown,
  ): void => {
    sourceFailures.push({
      source,
      reason: String(error),
    });
    logWorkerEventArgs("lib", "warn", `[dews] ${source} unavailable:`, error);
  };
  const registerMalformedPersistedInput = (options: {
    source: string;
    context: string;
    stablecoinId: string;
    updatedAt?: number | null;
    reason: PersistedJsonDecodeReason;
    degradesRun: boolean;
  }): void => {
    validationFailures++;
    const degradesRun = malformedInputDegradesRun(options.degradesRun, options.stablecoinId);
    if (options.degradesRun) {
      malformedCoreInputRows++;
      if (eligibleIds.has(options.stablecoinId)) quarantinedStablecoinIds.add(options.stablecoinId);
    }
    malformedPersistedInputs.push({
      source: options.source,
      context: options.context,
      stablecoinId: options.stablecoinId,
      updatedAt: options.updatedAt ?? null,
      reason: options.reason,
      degradesRun,
    });
    logMalformedJsonPath({
      scope: "cron",
      owner: "compute-dews",
      context: options.context,
      reason: options.reason,
      source: options.source,
      updatedAt: options.updatedAt ?? null,
      extra: {
        stablecoinId: options.stablecoinId,
        degradesRun,
      },
    });
  };

  await reportDewsProgress(reportProgress, "stablecoins-cache", { validationFailures });
  const assembled = await assembleDewsScoringInput({
    db: d1Cost.db,
    nowSec,
    signal,
    registerSourceFailure,
    registerMalformedPersistedInput,
    onStablecoinsLoaded: async (eligibleAssetCount) => {
      await reportDewsProgress(reportProgress, "stablecoins-cache-loaded", {
        rowsComputed: eligibleAssetCount,
        validationFailures,
      });
    },
    onBeforeSourceHydration: async () => {
      await reportDewsProgress(reportProgress, "source-hydration", { validationFailures });
    },
    onSourceHydrationLoaded: async () => {
      await reportDewsProgress(reportProgress, "source-hydration-loaded", {
        sourceFailures: sourceFailures.length,
        validationFailures,
      });
    },
  });
  if (assembled.kind !== "ok") {
    return { ...assembled, d1Cost };
  }
  const {
    assets,
    eligibleAssets,
    assetById,
    pegRates,
    pegRateSources,
    pegRateContributorCounts,
    sourceState,
  } = assembled;
  sourceCoverage.stablecoins = eligibleAssets.length;
  Object.assign(sourceCoverage, sourceState.sourceCoverage);
  for (const stablecoinId of quarantinedStablecoinIds) assetById.delete(stablecoinId);

  await reportDewsProgress(reportProgress, "scoring", { validationFailures });
  const { results, liqHistCoverageCount, insufficientDataCount, noCurrentSupplyIds } = buildDewsScoringResult({
    assetById,
    nowSec,
    pegRates,
    pegRateSources,
    pegRateContributorCounts,
    sourceState,
    registerMalformedPersistedInput,
  });
  await reportDewsProgress(reportProgress, "scoring-complete", { rowsComputed: results.length, validationFailures });

  return {
    kind: "ok" as const, d1Cost, signal, reportProgress, nowSec, eligibleIds, results, noCurrentSupplyIds,
    insufficientDataCount, liqHistCoverageCount, sourceCoverage, sourceFailures, validationFailures,
    quarantinedStablecoinIds, malformedPersistedInputs, malformedCoreInputRows,
    rowsRead: assets.length + sourceState.dexLiquidity.dexLiqRows.results.length + sourceState.liquidityHistory.liqHistRowsRead,
    dependencies: { stablecoins: assembled.stablecoinsDependency, ...sourceState.dependencyDiagnostics },
  };
}

type PreparedDews = Extract<Awaited<ReturnType<typeof prepareDewsScoring>>, { kind: "ok" }>;

export async function persistPreparedDews(prepared: PreparedDews): Promise<CronResult> {
  const {
    d1Cost, signal, reportProgress, nowSec, eligibleIds, results, noCurrentSupplyIds,
    insufficientDataCount, liqHistCoverageCount, sourceFailures, validationFailures,
    quarantinedStablecoinIds, malformedPersistedInputs, malformedCoreInputRows, rowsRead, dependencies,
  } = prepared;
  const degradedByMalformedInputs = malformedPersistedInputs.some((input) => input.degradesRun);
  const degraded = sourceFailures.length > 0 || degradedByMalformedInputs || results.length === 0;
  const degradedSources = [
    ...sourceFailures.map((failure) => failure.source),
    ...(degradedByMalformedInputs ? ["malformed-persisted-inputs"] : []),
  ];

  await reportDewsProgress(reportProgress, "persistence", { rowsComputed: results.length, validationFailures });
  throwIfAborted(signal);
  const {
    rowsDropped,
    rowsRetiredCurrent,
    currentGenerationRows,
    latestGenerationRows,
    publicationPointerWritten,
    publishedGeneration,
  } = await persistDewsResults({
    db: d1Cost.db,
    results,
    eligibleIds,
    noCurrentSupplyIds,
    quarantinedStablecoinIds: [...quarantinedStablecoinIds],
    degradedSources,
    nowSec,
    signal,
  });
  throwIfAborted(signal);
  await reportDewsProgress(reportProgress, "persistence-complete", { rowsComputed: results.length, rowsWritten: results.length, validationFailures });

  const liqHistCoverage = results.length > 0 ? liqHistCoverageCount / results.length : 0;
  if (results.length > 0 && liqHistCoverage < 0.5) {
    logWorkerEventArgs("lib", "warn", `[dews] Low 7d liquidity history coverage: ${liqHistCoverageCount}/${results.length} (${(liqHistCoverage * 100).toFixed(1)}%)`);
  }

  const sourceCoverage = { ...prepared.sourceCoverage, liquidityHistoryCoveragePct: Number((liqHistCoverage * 100).toFixed(2)), coinsComputed: results.length, coinsSkippedInsufficientData: insufficientDataCount, coinsSkippedNoCurrentSupply: noCurrentSupplyIds.length };

  logWorkerEventArgs("lib", "info", `[dews] Computed DEWS for ${results.length} coins`);
  return withD1CostMetadata({
    itemCount: results.length,
    ...(degraded ? { status: "degraded" as const } : {}),
    productivity: {
      productive: publicationPointerWritten && publishedGeneration != null,
      reason: publicationPointerWritten
        ? "dews-generation-published"
        : degraded
          ? "dews-generation-withheld-degraded"
          : "dews-generation-not-published",
      publications: publicationPointerWritten && publishedGeneration != null
        ? [{
            surface: "dews" as const,
            generationId: `dews:${publishedGeneration}`,
            publishedAt: publishedGeneration,
            candidateRows: results.length,
            publishedRows: currentGenerationRows,
            expectedRows: latestGenerationRows,
            artifactCacheKey: "dews",
          }]
        : [],
    },
    metadata: JSON.stringify({
      rowsRead,
      reason: degraded
        ? degradedSources.length > 0
          ? "dews-cohort-dependency-unavailable"
          : "dews-no-publishable-assets"
        : publicationPointerWritten ? "dews-generation-published" : "dews-generation-not-published",
      ...(quarantinedStablecoinIds.size > 0 ? {
        quality: { reason: "dews-asset-inputs-quarantined", reasons: ["dews-asset-inputs-quarantined"] },
      } : {}),
      quarantinedStablecoinIds: [...quarantinedStablecoinIds],
      quarantinedAssetCount: quarantinedStablecoinIds.size,
      rowsWritten: results.length,
      rowsSkippedInsufficientData: insufficientDataCount,
      rowsSkippedNoCurrentSupply: noCurrentSupplyIds.length, rowsRetiredCurrent,
      rowsDropped,
      freshnessSentinelPublished: publicationPointerWritten,
      publicationPointerWritten,
      degradedSources,
      publishedGeneration,
      currentGenerationRows,
      latestGenerationRows,
      sourceCoverage,
      dependencies,
      sourceFailures,
      fallbackMode:
        sourceFailures.length > 0
          ? "degraded-inputs"
          : degradedByMalformedInputs
            ? "malformed-persisted-inputs"
            : null,
      validationFailures,
      malformedCoreInputRows,
      malformedPersistedInputs,
    }),
  }, d1Cost);
}
