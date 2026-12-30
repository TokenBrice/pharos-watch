import type { CronResult } from "../lib/cron-logger";
import type { OnchainPartitionSummary } from "@shared/types/status/cron";
import { mergeAbortSignals } from "@shared/lib/abort-signals";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { readRecord } from "@shared/lib/type-guards";
import { isMissingTableError } from "../lib/db";
import { logWorkerEventArgs } from "../lib/structured-log";
import {
  loadStablecoinsPublicationContinuity,
  runStablecoinsPostIntakePublication,
  type StablecoinsRunReporter,
} from "./sync-stablecoins/publication";
import {
  returnIfAborted,
} from "./sync-stablecoins/runtime";
import {
  runStablecoinsPricingStage,
} from "./sync-stablecoins/stages";
import type { ChainRpcConfig } from "../lib/chain-registry";
import type { DwellirNativeCapability } from "../lib/dwellir-native";
import type { CronProgressReporter } from "../lib/cron-logger";
import { CRON_TIMEOUT_MS } from "../lib/cron-timeouts";
import { createBinanceFetchSession } from "../lib/cex-tickers";
import { createNativePegQuoteSession } from "../lib/native-peg-quotes";
import { createD1CostTracker } from "../lib/d1-cost";
import { loadStablecoinsIntake } from "./sync-stablecoins/intake";
import { deriveExactParListNativeQuantities } from "./sync-stablecoins/phase-helpers";
import { syncViaCoingeckoFallback } from "./sync-stablecoins/fallback";
import { createRunSupplyReader } from "./sync-stablecoins/fallback-intake";

// Dormant dual path (intentionally off since the 2026-11-19 owner decision, #2118):
// review by 2027-03-04 and either enable it or retire the clocked-evidence branch so
// legacy `fxFallbackRates` stays the only publication path.
const PUBLISH_FX_REFERENCE_EVIDENCE = false;

export interface SyncStablecoinsOptions {
  /** Enable only after the deployed Worker cohort and rollback target both understand clocked publications. */
  publishFxReferenceEvidence?: boolean;
  cmcApiKey?: string;
  coingeckoApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  reportProgress?: CronProgressReporter;
  jupiterApiKey?: string | null;
  /** Absolute instant the runner stops this run; standalone calls fall back to the configured timeout from now. */
  deadlineMs?: number;
}

/**
 * Settlement window before the run's hard stop. The hard abort allows about one
 * second to settle, after which the runner records an abandoned run and discards a
 * generation readers are already served.
 */
const POST_PUBLICATION_SETTLEMENT_MS = 20_000;

/**
 * Progress stages that open a timed phase; other stages stay inside the phase that
 * reported them. The commit signal, not a stage, opens `postPublication`.
 */
const STAGE_TIMING_PHASES: Readonly<Record<string, string>> = {
  "fallback-intake": "fallbackIntake",
  "price-enrichment": "pricing",
  "fallback-price-enrichment": "pricing",
  "price-validation": "publication",
  "fallback-price-validation": "publication",
  "depeg-pipeline": "depegPipeline",
  "fallback-depeg-pipeline": "depegPipeline",
};

/**
 * Times the run by phase and stops post-publication work at the soft deadline,
 * reserved against the caller's absolute deadline: lease acquisition or a short
 * slot has already spent part of the configured timeout. An uncommitted run keeps
 * its full hard timeout: stopping it early could only lose a publication.
 */
function superviseRun(
  parentSignal: AbortSignal | undefined,
  reportProgress: CronProgressReporter | undefined,
  deadlineMs: number | undefined,
) {
  const startedAtMs = Date.now();
  const softDeadlineMs = (deadlineMs ?? startedAtMs + CRON_TIMEOUT_MS["sync-stablecoins"]) - POST_PUBLICATION_SETTLEMENT_MS;
  const stageTimingsMs: Record<string, number> = {};
  let phase = "intake";
  let phaseStartedAtMs = startedAtMs;
  let committed = false;
  const closePhase = (nowMs: number) => {
    stageTimingsMs[phase] = (stageTimingsMs[phase] ?? 0) + nowMs - phaseStartedAtMs;
    phaseStartedAtMs = nowMs;
  };
  const enterPhase = (nextPhase: string) => {
    if (nextPhase === phase) return;
    closePhase(Date.now());
    phase = nextPhase;
  };

  const postPublication = new AbortController();
  const stopReason = new DOMException("sync-stablecoins post-publication deadline", "TimeoutError");
  const deadline = createTimeoutSignal({ timeoutMs: Math.max(0, softDeadlineMs - startedAtMs), timeoutReason: stopReason });
  // The clock also decides: synchronous work can commit past the deadline before its timer runs.
  const stopCommittedRun = () => {
    if (committed && (deadline.signal.aborted || Date.now() >= softDeadlineMs)) postPublication.abort(stopReason);
  };
  deadline.signal.addEventListener("abort", stopCommittedRun, { once: true });
  const merged = mergeAbortSignals([parentSignal, postPublication.signal]);

  const report: StablecoinsRunReporter = async (update) => {
    const nextPhase = update.stage == null ? undefined : STAGE_TIMING_PHASES[update.stage];
    if (nextPhase !== undefined) enterPhase(nextPhase);
    await reportProgress?.(update);
  };
  report.publicationCommitted = () => {
    enterPhase("postPublication");
    committed = true;
    stopCommittedRun();
  };
  return {
    signal: merged.signal,
    reportProgress: report,
    /** Phases the run never reached are absent, not zero. */
    snapshotTimings: (): Record<string, number> => {
      const nowMs = Date.now();
      closePhase(nowMs);
      return { ...stageTimingsMs, total: nowMs - startedAtMs };
    },
    dispose: () => {
      deadline.dispose();
      merged.dispose();
    },
  };
}

interface BinanceRuntimeBlockedRow {
  availability: string;
  blocked_status: number | null;
  blocked_at: number | null;
  consecutive_blocked: number | null;
}

/** Optional diagnostics: a stopped run skips or abandons the read rather than spend its settlement window. */
async function readBinanceRuntimeBlockedState(
  db: D1Database,
  signal: AbortSignal | undefined,
): Promise<BinanceRuntimeBlockedRow | null> {
  if (signal?.aborted) return null;
  const read = queryBinanceRuntimeBlockedState(db);
  if (!signal) return read;
  let stop = () => {};
  const stopped = new Promise<null>((resolve) => { stop = () => resolve(null); });
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([read, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Never rejects, so an abandoned read cannot surface as an unhandled rejection. */
async function queryBinanceRuntimeBlockedState(db: D1Database): Promise<BinanceRuntimeBlockedRow | null> {
  try {
    return await db.prepare(
      `SELECT availability, blocked_status, blocked_at, consecutive_blocked
         FROM pricing_provider_runtime_state
        WHERE provider_id = 'binance'`,
    ).first<BinanceRuntimeBlockedRow>();
  } catch (error) {
    if (!isMissingTableError(error)) {
      logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Failed to read Binance runtime state:", error);
    }
    return null;
  }
}

export async function syncStablecoins(
  db: D1Database,
  signal?: AbortSignal,
  options: SyncStablecoinsOptions = {},
): Promise<CronResult> {
  const supervision = superviseRun(signal, options.reportProgress, options.deadlineMs);
  try {
    return await runStablecoinsSync(
      db, supervision.signal, { ...options, reportProgress: supervision.reportProgress }, supervision.snapshotTimings,
    );
  } finally {
    supervision.dispose();
  }
}

async function runStablecoinsSync(
  db: D1Database,
  signal: AbortSignal | undefined,
  options: SyncStablecoinsOptions,
  snapshotTimings: () => Record<string, number>,
): Promise<CronResult> {
  const d1Cost = createD1CostTracker(db, ["outer-cron-lifecycle-excluded"]);
  db = d1Cost.db;
  let onchainPartition: OnchainPartitionSummary | null = null;
  let syncStartSecForMetadata = Math.floor(Date.now() / 1000);
  const withD1Cost = async (result: CronResult): Promise<CronResult> => {
    const parsed = readRecord(JSON.parse(result.metadata ?? "{}") as unknown) ?? {};
    const pricingYield = readRecord(parsed.pricingYield);
    const providers = readRecord(pricingYield?.providers);
    const binance = readRecord(providers?.binance);
    if (parsed.cacheWriteMode === "published" && binance && binance.blocked === true) {
      const state = await readBinanceRuntimeBlockedState(db, signal);
      if (state?.availability === "blocked") {
        const blockedAgeSec =
          typeof state.blocked_at === "number" && Number.isFinite(state.blocked_at)
            ? Math.max(0, syncStartSecForMetadata - state.blocked_at)
            : null;
        if (typeof state.consecutive_blocked === "number" && Number.isFinite(state.consecutive_blocked)) {
          binance.consecutiveBlocked = state.consecutive_blocked;
        }
        binance.blockedAgeSec = blockedAgeSec;
      }
    }
    return {
      ...result,
      metadata: JSON.stringify({
        ...parsed,
        d1Cost: d1Cost.snapshot(),
        onchainPartition,
        stageTimingsMs: snapshotTimings(),
      }),
    };
  };
  const {
    cmcApiKey,
    coingeckoApiKey,
    chainRpcs,
    dwellirNative,
    reportProgress,
    jupiterApiKey,
    publishFxReferenceEvidence = PUBLISH_FX_REFERENCE_EVIDENCE,
  } = options;
  const startAbort = returnIfAborted(signal, "start");
  if (startAbort) return withD1Cost(startAbort);
  const syncStartSec = Math.floor(Date.now() / 1000);
  syncStartSecForMetadata = syncStartSec;
  const binanceSession = createBinanceFetchSession();
  // Per-run memo shared by depeg detection and pending-depeg confirmation.
  // Their geckoId sets overlap but are rarely identical, so a later caller
  // reuses a cached batch only when it already covers every id that caller
  // needs — coverage-based reuse, not general partial-overlap deduplication.
  // Failed/non-2xx/malformed batches are evicted so they never suppress a
  // later caller's own attempt.
  const nativePegSession = createNativePegQuoteSession({ disableConversionFallback: true });
  const readCuratedSupply = createRunSupplyReader();
  const intake = await loadStablecoinsIntake({
    readCuratedSupply,
    reportPartitionSummary: (summary) => { onchainPartition = summary; },
    db,
    syncStartSec,
    signal,
    coingeckoApiKey,
    chainRpcs,
    dwellirNative,
    reportProgress,
    fallbackToCoingecko: (cgData) => syncViaCoingeckoFallback(
      db, cgData, cmcApiKey, syncStartSec, signal, coingeckoApiKey,
      reportProgress, jupiterApiKey, chainRpcs, dwellirNative, publishFxReferenceEvidence, readCuratedSupply,
    ),
  });
  if (intake.kind === "withheld") return withD1Cost(intake.result);
  if (intake.kind === "fallback") {
    let fallbackCacheWriteMode: unknown = null;
    try {
      fallbackCacheWriteMode = readRecord(JSON.parse(intake.result.metadata ?? "{}") as unknown)?.cacheWriteMode;
    } catch { /* non-JSON fallback metadata stays treated as unaccepted */ }
    if ((intake.result.itemCount && intake.result.itemCount > 0) || fallbackCacheWriteMode === "skipped-newer") {
      return withD1Cost(intake.result);
    }
    throw new Error(intake.errorMessage);
  }
  // Destructure every consumed field so nothing references `intake` past this
  // point: the intake result also carries cgData, canonicalDeduplication's
  // deduped rows, and other intake-only payloads that would otherwise stay
  // pinned on the isolate heap for the rest of the run.
  const {
    assets,
    rawAssetCount,
    droppedMalformedAssets,
    canonicalDeduplication: { duplicateRows, affectedIds },
    supplyGapReconciliation,
    supplyChainGuard,
    missingLegsNotStarted,
    trackedCoverage,
    previousAssetsById,
    previousCacheState,
    fxFallbackRates, fxReferenceObservations, detectionFxState,
    validationReferences,
    replayPriceCache,
    exactParUsdListObservations,
  } = intake;
  const { state: _guardState, ...supplyChainGuardMetadata } = supplyChainGuard;
  const { previousActivePriceCoverage, previousMissingGenerationsById } =
    await loadStablecoinsPublicationContinuity(db, syncStartSec);
  const pricingStage = await runStablecoinsPricingStage({
    replayPriceCache,
    db,
    assets,
    previousAssetsById,
    previousMissingGenerationsById,
    syncStartSec,
    runDeadlineMs: options.deadlineMs,
    fxFallbackRates,
    validationReferences,
    signal,
    coingeckoApiKey,
    chainRpcs,
    binanceSession,
    reportProgress,
  });
  if (!("priceCacheEntries" in pricingStage)) return withD1Cost(pricingStage);
  deriveExactParListNativeQuantities(
    assets,
    exactParUsdListObservations,
    Math.max(syncStartSec, Math.floor(Date.now() / 1000)),
  );
  const {
    metadata: pricingMetadata,
    priceCacheEntries,
    providerDiagnostics,
    primaryPriceResults,
    vetoedQuoteAssetIds,
    withheldSevereQuotes,
    tradedPairNativeQuotes,
  } = pricingStage;
  if (tradedPairNativeQuotes && tradedPairNativeQuotes.size > 0) {
    nativePegSession.tradedPairQuotes = tradedPairNativeQuotes;
  }
  return runStablecoinsPostIntakePublication({
    assets,
    previousAssetsById,
    previousCacheState,
    previousActivePriceCoverage,
    fxFallbackRates, detectionFxState,
    fxReferenceObservations,
    publishFxReferenceEvidence,
    db,
    syncStartSec,
    signal,
    coingeckoApiKey,
    chainRpcs,
    priceCacheEntries,
    supplyChainGuard,
    providerDiagnostics,
    primaryPriceResults,
    vetoedQuoteAssetIds,
    withheldSevereQuotes,
    reportProgress,
    binanceSession,
    nativePegSession,
    metadata: {
      path: "main",
      input: {
        rawAssetCount,
        droppedMalformedAssets,
        canonicalDeduplication: { duplicateRows, affectedIds },
        ...pricingMetadata,
        supplyGapReconciliation,
        supplyChainGuard: supplyChainGuardMetadata,
        missingLegsNotStarted,
        trackedCoverage,
        upstreamFetchOk: true,
        payloadAccepted: true,
        cacheWriteSucceeded: true,
      },
    },
  }).then(withD1Cost);
}
