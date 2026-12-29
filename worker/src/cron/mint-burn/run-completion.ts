import { drainMintBurnMaterializationDebt, rebuildMintBurnMaterializationHours } from "../../lib/mint-burn-pipeline/materialization-debt";
import { getNullPriceBacklog, healNullPrices } from "../../lib/mint-burn-pipeline/price-heal";
import { sweepRecentRoundtrips } from "../../lib/mint-burn-pipeline/roundtrip-detection";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import type { SyncMintBurnStatus, MintBurnLane } from "../../lib/mint-burn-pipeline/types";
import type { MintBurnContractConfig } from "../../lib/mint-burn-contracts";
import { withBudgetMetadata } from "../../lib/cron-progress";
import {
  setMintBurnRunState,
  type MintBurnAttemptCoverageSummary,
  type MintBurnCoverageCycleSummary,
  type MintBurnRunStateRow,
} from "./run-state";
import type { MintBurnRunConfigPhaseResult } from "./run-configs";
import { logWorkerEvent } from "../../lib/structured-log";
import { throwIfAborted } from "../../lib/abort";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { toErrorMessage } from "@shared/lib/error-utils";
import { rebuildRetainedLegacyValuationHours } from "./valuation-rebuild";
import { isMintBurnCapacityOnlyRepairDebt } from "./repair-coverage";

// healNullPrices only heals events inside its 48h LOOKBACK_SEC window; events older
// than that are intentionally left unhealed (their cached prices are no longer
// replay-safe). A non-zero historical backlog still permanently skews burn_volume_usd
// and DEWS flow signals, so we surface it as a structured warning once it crosses this
// threshold rather than letting it silently accumulate in run metadata.
const NULL_PRICE_HISTORICAL_BACKLOG_WARN_THRESHOLD = 50;

export interface MintBurnCapacityTelemetry {
  requests: {
    admitted: number;
    returning: number;
    neverAdmitted: number;
    overhead: number;
    repairs: number;
    total: number;
  };
  durationMs: {
    setupAndHeads: number;
    conservationPrepass: number;
    configPhase: number;
    repairs: number;
    publishAndRecalc: number;
    total: number;
  };
}

export function buildMintBurnCapacityTelemetry(input: {
  budgetCount: number;
  configBreakdown: readonly Pick<MintBurnRunConfigPhaseResult["configBreakdown"][number], "key" | "requestBudgetUsed">[];
  coverageRepairs?: readonly Pick<NonNullable<MintBurnRunConfigPhaseResult["coverageRepairs"]>[number], "requestBudgetUsed">[];
  pendingAdmissionKeys?: ReadonlySet<string>;
  reactivationKeys?: ReadonlySet<string>;
  durationMs?: Partial<MintBurnCapacityTelemetry["durationMs"]>;
}): MintBurnCapacityTelemetry {
  let admitted = 0;
  let returning = 0;
  let neverAdmitted = 0;
  for (const summary of input.configBreakdown) {
    const used = Math.max(0, summary.requestBudgetUsed ?? 0);
    if (input.pendingAdmissionKeys?.has(summary.key)) {
      if (input.reactivationKeys?.has(summary.key)) returning += used;
      else neverAdmitted += used;
    } else {
      admitted += used;
    }
  }
  let repairs = 0;
  for (const repair of input.coverageRepairs ?? []) {
    repairs += Math.max(0, repair.requestBudgetUsed ?? 0);
  }
  const total = Math.max(0, input.budgetCount);
  const overhead = Math.max(0, total - admitted - returning - neverAdmitted - repairs);
  const d = input.durationMs ?? {};
  const setupAndHeads = Math.max(0, d.setupAndHeads ?? 0);
  const conservationPrepass = Math.max(0, d.conservationPrepass ?? 0);
  const configPhase = Math.max(0, d.configPhase ?? 0);
  const repairsMs = Math.max(0, d.repairs ?? 0);
  const publishAndRecalc = Math.max(0, d.publishAndRecalc ?? 0);
  const totalMs = Math.max(
    0,
    d.total ?? (setupAndHeads + conservationPrepass + configPhase + repairsMs + publishAndRecalc),
  );
  return {
    requests: { admitted, returning, neverAdmitted, overhead, repairs, total },
    durationMs: {
      setupAndHeads,
      conservationPrepass,
      configPhase,
      repairs: repairsMs,
      publishAndRecalc,
      total: totalMs,
    },
  };
}

export interface CompleteMintBurnRunInput {
  db: D1Database;
  budget: { limit: number; count: number };
  lane: MintBurnLane;
  jobName: string;
  chainHeads: Map<string, number>;
  resumeConfigKey: string | null;
  enabledConfigs: MintBurnContractConfig[];
  configs: MintBurnContractConfig[];
  pendingAdmissionKeys?: ReadonlySet<string>;
  reactivationKeys?: ReadonlySet<string>;
  configsDisabled: number;
  contractsTotal: number;
  lastBlocksAfterRun: Map<string, number>;
  runState: MintBurnRunStateRow;
  runStatePersistenceFailed: boolean;
  degradeConsecutiveThreshold: number;
  errorConsecutiveThreshold: number;
  phase: MintBurnRunConfigPhaseResult;
  criticalContractsEnabled: number;
  attemptCoverage: MintBurnAttemptCoverageSummary;
  /** Extended-lane full-pass verdict; `null` for the critical/all lanes. */
  coverageCycle: MintBurnCoverageCycleSummary | null;
  runDrilldown: { cacheKey: string; persistenceFailed: boolean };
  phaseDurationsMs?: Partial<MintBurnCapacityTelemetry["durationMs"]>;
  recalcFailed?: boolean;
  signal?: AbortSignal;
}

export async function completeMintBurnRun(input: CompleteMintBurnRunInput): Promise<{ status: SyncMintBurnStatus; metadata: Record<string, unknown>; error: string | null }> {
  const phase = input.phase;
  const isPending = (key: string) => input.pendingAdmissionKeys?.has(key) === true;
  const admittedBreakdown = phase.configBreakdown.filter((summary) => !isPending(summary.key));
  const laggingConfigs = input.configs
    .map((config) => {
      const key = mintBurnConfigKey(config);
      const last = input.lastBlocksAfterRun.get(key) ?? (config.startBlock - 1);
      const head = input.chainHeads.get(config.chain.chainId) ?? null;
      return {
        key,
        admissionStatus: isPending(key) ? "pending-admission" : "admitted",
        symbol: config.symbol,
        chainId: config.chain.chainId,
        lagBlocks: head != null ? Math.max(0, head - last) : null,
        head,
        lastBlock: last,
      };
    })
    .sort((a, b) => (b.lagBlocks ?? -1) - (a.lagBlocks ?? -1))
    .slice(0, 6);

  const coverageRatio = input.enabledConfigs.length > 0 ? phase.contractsProcessed / input.enabledConfigs.length : 1;
  const criticalCoverageRatio =
    input.criticalContractsEnabled > 0 ? phase.criticalContractsSatisfied / input.criticalContractsEnabled : 1;
  const conservationFailures = [...phase.configBreakdown, ...(phase.coverageRepairs ?? [])]
    .filter((summary) => summary.conservationFailure).length;
  const admittedConservationFailures = [...admittedBreakdown, ...(phase.coverageRepairs ?? [])]
    .filter((summary) => !isPending(summary.key) && summary.conservationFailure).length;
  const readbackDeadline = admittedBreakdown.some((summary) =>
    summary.supplyProofReason === "persisted-event-readback-deadline"
    || summary.conservationReason === "persisted-event-readback-deadline");
  const capacityOnlyRepairDebt = (phase.coverageRepairs ?? []).some(isMintBurnCapacityOnlyRepairDebt);
  const repairFailure = (phase.coverageRepairs ?? []).some((summary) => !isPending(summary.key)
    && !isMintBurnCapacityOnlyRepairDebt(summary) && summary.errors > 0);
  const materializationFailure = input.recalcFailed === true && input.lane !== "extended";
  const conservationUnavailable = phase.configBreakdown.filter((summary) => summary.conservationStatus === "unavailable").length;
  const scanCoverageUnproven = phase.configBreakdown.filter((summary) =>
    summary.advanceReason === "scan-coverage-unproven").length;
  const admittedScanCoverageUnproven = admittedBreakdown.filter((summary) =>
    summary.advanceReason === "scan-coverage-unproven").length;
  // Completed cursor work over a disclosed, permanently unproved hole: an input-quality
  // finding (R4), never silent success and never a forever-unproven degraded signal.
  const decodeQuarantineAdvances = [...phase.configBreakdown, ...(phase.coverageRepairs ?? [])].filter((summary) =>
    summary.advanceReason === "decode-quarantine-advance").length;
  const admittedApiErrors = phase.admittedApiErrors ?? phase.apiErrors;
  const finalityUnavailableChains = [...new Set(input.configs
    .filter((config) => !input.chainHeads.has(config.chain.chainId))
    .map((config) => config.chain.chainId))];
  const admittedFinalityUnavailableChains = [...new Set(input.configs
    .filter((config) => !isPending(mintBurnConfigKey(config)) && !input.chainHeads.has(config.chain.chainId))
    .map((config) => config.chain.chainId))];
  // The extended lane is judged on full-pass completion inside the expected
  // window, never on a per-config attempt age: a rotated roster that drains
  // 39–44 of 129 configs per run is healthy while the pass is still inside the
  // window. `cycle-in-progress` (no completed pass yet) stays neutral.
  const coverageCycleStalled = input.coverageCycle?.status === "stalled";
  const coverageCycleStuck = (input.coverageCycle?.stuckConfigCount ?? 0) > 0;
  const degradedSignal = materializationFailure || repairFailure || readbackDeadline || admittedScanCoverageUnproven > 0 || admittedFinalityUnavailableChains.length > 0 || admittedConservationFailures > 0 || (
    input.lane === "extended"
      ? admittedApiErrors > 1 || coverageCycleStalled || coverageCycleStuck
      : criticalCoverageRatio < 1 || admittedApiErrors > 1);
  const degradedStreak = degradedSignal ? input.runState.degradedStreak + 1 : 0;

  let status: SyncMintBurnStatus = "ok";
  let error: string | null = null;
  if (input.lane !== "extended" && degradedStreak >= input.errorConsecutiveThreshold) {
    status = "error";
    error =
      `Degraded for ${degradedStreak} consecutive runs: ` +
      `critical coverage ${phase.criticalContractsSatisfied}/${input.criticalContractsEnabled}, ` +
      `admittedApiErrors=${admittedApiErrors}`;
  } else if (degradedStreak >= input.degradeConsecutiveThreshold) {
    status = "degraded";
  }
  if (
    status === "ok"
    && (
      admittedConservationFailures > 0
      || readbackDeadline
      || repairFailure
      || materializationFailure
      || admittedFinalityUnavailableChains.length > 0
      || coverageCycleStalled
      || coverageCycleStuck
      || input.attemptCoverage.persistenceFailed
      || input.runDrilldown.persistenceFailed
    )
  ) {
    status = "degraded";
  }

  throwIfAborted(input.signal);

  const runStatePersisted = await setMintBurnRunState(
    input.db, input.jobName, degradedStreak, input.resumeConfigKey,
  );
  const runStatePersistenceFailed = input.runStatePersistenceFailed || !runStatePersisted;
  if (runStatePersistenceFailed && status === "ok") {
    status = "degraded";
  }

  throwIfAborted(input.signal);
  const nowSec = Math.floor(Date.now() / 1000);
  let nullPricesHealed = 0;
  let legacyValuationHoursRebuilt = 0;
  let nullPriceBacklog: { recent: number; historical: number } | null = null;
  let nullPriceBacklogError: string | null = null;
  try {
    nullPriceBacklog = await runWithOverloadRetry(
      () => getNullPriceBacklog(input.db, nowSec),
      3,
      input.signal,
    );
    throwIfAborted(input.signal);
    if (nullPriceBacklog.historical > NULL_PRICE_HISTORICAL_BACKLOG_WARN_THRESHOLD) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "sync-mint-burn.historical-null-price-backlog",
        job: "sync-mint-burn",
        message: "Historical NULL amount_usd backlog exceeds threshold",
        metadata: {
          historical: nullPriceBacklog.historical,
          threshold: NULL_PRICE_HISTORICAL_BACKLOG_WARN_THRESHOLD,
        },
      });
    }
  } catch (backlogError) {
    throwIfAborted(input.signal);
    nullPriceBacklogError = toErrorMessage(backlogError);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "sync-mint-burn.null-price-backlog-query-failed",
      job: "sync-mint-burn",
      message: "NULL-price backlog query failed after overload retries; continuing completion",
      error: backlogError,
    });
  }
  if (status !== "error") {
    try {
      throwIfAborted(input.signal);
      const healResult = await healNullPrices(input.db, nowSec);
      nullPricesHealed = healResult.healed;
      if (healResult.affectedHours.size > 0) {
        await rebuildMintBurnMaterializationHours(input.db, healResult.affectedHours, {
          signal: input.signal,
        });
      }
    } catch (error) {
      throwIfAborted(input.signal);
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "sync-mint-burn.price-heal-failed",
        job: "sync-mint-burn",
        message: "Price heal failed",
        error,
      });
    }
  }
  if (status !== "error") {
    try {
      legacyValuationHoursRebuilt = await rebuildRetainedLegacyValuationHours(input.db, nowSec, { signal: input.signal });
    } catch (error) {
      throwIfAborted(input.signal);
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "sync-mint-burn.legacy-valuation-rebuild-failed",
        job: "sync-mint-burn",
        message: "Legacy hourly valuation rebuild failed; affected buckets stay unknown coverage",
        error,
      });
    }
  }

  let roundtripSweepCount = 0;
  let roundtripsBacklogSaturated = false;
  if (status !== "error") {
    try {
      throwIfAborted(input.signal);
      const sweepResult = await sweepRecentRoundtrips(input.db, nowSec, undefined, input.signal);
      roundtripSweepCount = sweepResult.reclassified;
      roundtripsBacklogSaturated = sweepResult.saturated;
      if (roundtripSweepCount > 0) {
        logWorkerEvent({
          scope: "lib",
          level: "info",
          event: "sync-mint-burn.roundtrip-sweep-reclassified",
          job: "sync-mint-burn",
          message: "Roundtrip sweep reclassified rows",
          metadata: { reclassified: roundtripSweepCount },
        });
      }
    } catch (error) {
      throwIfAborted(input.signal);
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "sync-mint-burn.roundtrip-sweep-failed",
        job: "sync-mint-burn",
        message: "Roundtrip sweep failed",
        error,
      });
    }
  }

  if (status !== "error") {
    try {
      await drainMintBurnMaterializationDebt(input.db, { signal: input.signal });
    } catch (error) {
      throwIfAborted(input.signal);
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "sync-mint-burn.materialization-debt-drain-failed",
        job: "sync-mint-burn",
        message: "Hourly materialization debt retained for the next run",
        error,
      });
    }
  }

  // Legacy compatibility field for rows written before per-chain `chainHeads`.
  // Never substitute a sibling chain's head for Ethereum (ADR-30).
  const compatibilityChainHead = input.chainHeads.get("ethereum") ?? null;
  const skippedReasonCounts: Record<string, number> = {};
  for (const summary of phase.configBreakdown) {
    if (summary.skippedReason) {
      skippedReasonCounts[summary.skippedReason] = (skippedReasonCounts[summary.skippedReason] ?? 0) + 1;
    }
  }
  const sampledConfigKeys = new Set<string>();
  const sampledConfigs = [
    ...phase.configBreakdown.slice(0, 6),
    ...phase.configBreakdown.filter(
      (summary) => summary.errors > 0 || summary.skippedReason != null || summary.rowsInserted > 0
        || summary.supplyProofStatus === "residual" || summary.supplyProofStatus === "unavailable",
    ),
  ].filter((summary) => {
    if (sampledConfigKeys.has(summary.key)) return false;
    sampledConfigKeys.add(summary.key);
    return true;
  });
  const configSamples = sampledConfigs
    .slice(0, 12)
    .map((summary) => ({
      key: summary.key,
      admissionStatus: isPending(summary.key) ? "pending-admission" : "admitted",
      symbol: summary.symbol,
      chainId: summary.chainId,
      tier: summary.tier,
      attempted: summary.attempted,
      skippedReason: summary.skippedReason,
      rowsRead: summary.rowsRead,
      rowsInserted: summary.rowsInserted,
      rowsDropped: summary.rowsDropped,
      errors: summary.errors,
      conservationStatus: summary.conservationStatus,
      conservationReason: summary.conservationReason,
      conservationFailure: summary.conservationFailure,
      supplyProofStatus: summary.supplyProofStatus,
      supplyProofReason: summary.supplyProofReason,
      scanFrom: summary.scanFrom,
      scanTo: summary.scanTo,
      advancedTo: summary.advancedTo,
      coverageFrontier: summary.coverageFrontier,
      advanceReason: summary.advanceReason,
      failedEventDefs: summary.failedEventDefs.slice(0, 8),
      sourceFailureReason: summary.sourceFailureReason,
      headFailureReason: summary.headFailureReason,
      missingTimestampCount: summary.missingTimestampCount,
      earliestMissingTimestampBlock: summary.earliestMissingTimestampBlock,
      txContextShortfalls: summary.txContextShortfalls,
      bridgeClassificationDeferredRows: summary.bridgeClassificationDeferredRows,
      requestBudgetUsed: summary.requestBudgetUsed,
      requestBudgetLimit: summary.requestBudgetLimit,
      scanAttempts: summary.scanAttempts,
      scanAttemptRanges: summary.scanAttemptRanges,
    }));

  const qualityReasons = [
    ...(capacityOnlyRepairDebt ? ["mint-burn-capacity-only-repair-debt"] : []),
    ...(nullPriceBacklogError != null ? ["mint-burn-null-price-backlog-unavailable"] : []),
    ...(decodeQuarantineAdvances > 0 ? ["mint-burn-decode-quarantine-advanced"] : []),
  ];
  const metadata = withBudgetMetadata(input.budget, {
    ...(qualityReasons.length > 0 ? { quality: { reasons: qualityReasons } } : {}),
    scanCoverageUnproven,
    admittedScanCoverageUnproven,
    decodeQuarantineAdvances,
    outputPublishedAt: status !== "error" && !materializationFailure && admittedBreakdown.some((summary) =>
      summary.rowsInserted > 0
      || (summary.advancedTo != null && summary.scanFrom != null && summary.advancedTo >= summary.scanFrom)
    ) ? Math.floor(Date.now() / 1000) : null,
    ...(status !== "ok" ? {
      reason: admittedConservationFailures > 0 ? "mint-burn-conservation-failure"
        : materializationFailure ? "mint-burn-hourly-recalc-failed"
        : admittedFinalityUnavailableChains.length > 0 ? "finality-head-unavailable"
        : coverageCycleStalled ? "mint-burn-coverage-cycle-stalled"
        : coverageCycleStuck ? "mint-burn-config-stuck"
        : runStatePersistenceFailed || input.attemptCoverage.persistenceFailed || input.runDrilldown.persistenceFailed
          ? "mint-burn-state-persistence-failed"
          : "mint-burn-source-coverage-degraded",
    } : {}),
    lane: input.lane,
    jobName: input.jobName,
    chainHead: compatibilityChainHead || null,
    chainHeads: Object.fromEntries(input.chainHeads),
    rowsRead: phase.rowsRead,
    rowsParsed: phase.rowsParsed,
    rowsInserted: phase.rowsInserted,
    rowsIgnored: phase.rowsIgnored,
    rowsDropped: phase.rowsDropped,
    sourceCoverage: {
      contractsProcessed: phase.contractsProcessed,
      contractsSkipped: phase.contractsSkipped,
      contractsEnabled: input.enabledConfigs.length,
      contractsDisabled: input.configsDisabled,
      contractsTotal: input.contractsTotal,
    },
    finality: { tag: "finalized", unavailableChains: finalityUnavailableChains },
    admittedFinalityUnavailableChains,
    configsDisabled: input.configsDisabled,
    contractsProcessed: phase.contractsProcessed,
    contractsSkipped: phase.contractsSkipped,
    contractsDeferredExtended: phase.contractsDeferredExtended,
    apiErrors: phase.apiErrors,
    admittedApiErrors,
    capacityOnlyRepairDebt,
    conservationFailures,
    admittedConservationFailures,
    conservationUnavailable,
    burnClassification: {
      effectiveBurns: phase.effectiveBurns,
      bridgeBurns: phase.bridgeBurns,
      reviewBurns: phase.reviewBurns,
    },
    atomicRoundtripsDetected: phase.atomicRoundtripsTotal,
    bridgeClassification: {
      txContextShortfalls: phase.txContextShortfalls,
      deferredRows: phase.bridgeClassificationDeferredRows,
    },
    criticalCoverage: {
      contractsEnabled: input.criticalContractsEnabled,
      contractsSatisfied: phase.criticalContractsSatisfied,
      contractsUnsatisfied: phase.criticalContractsUnsatisfied,
      ratio: criticalCoverageRatio,
    },
    configBreakdownSummary: {
      total: phase.configBreakdown.length,
      attempted: phase.configBreakdown.filter((summary) => summary.attempted).length,
      skipped: phase.configBreakdown.filter((summary) => summary.skippedReason != null).length,
      withErrors: phase.configBreakdown.filter((summary) => summary.errors > 0).length,
      skippedReasonCounts,
    },
    configSamples,
    runDrilldownCacheKey: input.runDrilldown.cacheKey,
    runDrilldownPersistenceFailed: input.runDrilldown.persistenceFailed,
    resumeConfigKey: input.resumeConfigKey,
    attemptCoverage: input.attemptCoverage,
    ...(input.coverageCycle ? { coverageCycle: input.coverageCycle } : {}),
    laggingConfigs,
    coverageRatio,
    runtimeBudgetHit: phase.runtimeBudgetHit,
    degradedSignal,
    degradedStreak,
    runStatePersistenceFailed,
    nullPricesHealed,
    legacyValuationHoursRebuilt,
    nullPriceBacklog,
    nullPriceBacklogRecent: nullPriceBacklog?.recent ?? null,
    nullPriceBacklogHistorical: nullPriceBacklog?.historical ?? null,
    nullPriceBacklogAvailable: nullPriceBacklogError == null,
    nullPriceBacklogError,
    roundtripSweepCount,
    roundtripsBacklogSaturated,
    capacityTelemetry: buildMintBurnCapacityTelemetry({
      budgetCount: input.budget.count,
      configBreakdown: phase.configBreakdown,
      coverageRepairs: phase.coverageRepairs,
      pendingAdmissionKeys: input.pendingAdmissionKeys,
      reactivationKeys: input.reactivationKeys,
      durationMs: {
        ...phase.phaseDurationsMs,
        ...input.phaseDurationsMs,
      },
    }),
  });

  return { status, metadata, error };
}
