import type { classifyRegime } from "./prompt/regime";
import { loadPsiSampleAverage } from "../../lib/psi-sample-projection";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { DigestInputData } from "@shared/types/digest";
import { DigestSafetyMapCaptureSchema, type DigestSafetyMapCapture } from "@shared/types/digest-safety-map-contract";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { isRecord } from "@shared/lib/type-guards";
import { round1 } from "@shared/lib/math";
import type { StablecoinData } from "@shared/types/supply";
import { getCirculatingRawOrNull, getUsdMarketCapBaselineOrNull, isOutageFallbackCarry } from "@shared/lib/supply";
import { getDisplayedPsi } from "@shared/lib/psi-view-model";
import { WORKER_CORE_AGGREGATE_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-aggregate-registry";
import { CORE_STABLECOIN_AGGREGATE_UNIVERSE } from "@shared/lib/stablecoins/aggregate-universe";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { getConditionBand } from "@shared/lib/psi-policy";
import { loadStablecoinsCache } from "../../lib/stablecoins-cache";
import { loadActiveSafetyScoreCohort } from "../../lib/safety-score-active-source";
import { deriveCurrentPegObservationMap } from "../../lib/current-peg-observations";
import { sha256Hex } from "../../lib/hash";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";
import {
  collectActiveDepegs,
  collectBlacklistActivity,
  collectLiquidityShifts,
  collectMintBurnFlows,
  collectResolvedDepegs,
  collectNativeSupplyMovers,
  computeChainSupplyRotation,
} from "./collectors-market";
import {
  collectDewsStress,
  collectGradeTransitions,
  collectRedemptionBackstops,
  collectSafetyScores,
  collectYieldAnomalies,
} from "./collectors-risk";
import {
  collectCrossDayTrends,
  collectHistoricalContext,
  collectPsiContributors,
  collectTotalMcapAth,
} from "./collectors-history";
import type {
  CollectorContext,
  CollectorResult,
} from "./collectors-shared";
import { collectorDegraded, collectorResult } from "./collectors-shared";
import { reconcilePartialDigestLifecycleQueue, type DigestLifecycleFlag } from "./lifecycle-review";
import { buildRecentDigestMeta, type RecentDigestMetaEntry } from "./runtime-helpers";
import {
  NON_BLOCKED_DIGEST_SQL_FILTER,
  NON_INTERNAL_DIGEST_SQL_FILTER,
  NON_WEEKLY_DIGEST_SQL_FILTER,
} from "../../lib/digest-sql-filters";
import { buildEditorialCandidates } from "./editorial-candidates";
import { buildStandingConditions, collectCauseContext } from "./cause-context";
import { buildDigestIntelligence, parseStoredDigestInput } from "./digest-intelligence";
import { tryParseJson } from "../../lib/json-parse";
import type { DigestEvidence } from "./digest-evidence";

function aggregateCollectorReasons(
  results: readonly CollectorResult<unknown>[],
  channel: "degradedReasons" | "qualityReasons",
): string[] {
  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const result of results) {
    for (const reason of result[channel] ?? []) {
      if (seen.has(reason)) continue;
      seen.add(reason);
      reasons.push(reason);
    }
  }
  return reasons;
}

export interface DailyDigestInputBuildResult {
  regime?: ReturnType<typeof classifyRegime>;
  inputData: DigestInputData;
  degradedReasons: string[];
  recentMeta: RecentDigestMetaEntry[];
  /** Parsed previous edition input, for lead re-escalation checks. */
  previousInputData: DigestInputData | null;
  /** leadSignalIds of recent editions (newest first), for the lead quota. */
  recentLeadSignalIds: (string | null)[];
  /** Owner-review lifecycle flags over the full open depeg-event set. */
  lifecycleFlags: DigestLifecycleFlag[];
  /** Trailing titles (newest first, up to 30) for long-window title dedupe. */
  recentTitles: string[];
  stablecoinsCacheReason: string | null;
  llmSignals: {
    activeDepegCount: number | null;
    topDepegs: NonNullable<DigestInputData["topDepegs"]>;
    resolvedDepegs: NonNullable<DigestInputData["resolvedDepegs"]>;
    yieldAnomalies: NonNullable<DigestInputData["yieldAnomalies"]>;
    liquidityShifts: NonNullable<DigestInputData["liquidityShifts"]>;
  };
}

export function buildDigestSafetyMapCapture(
  inputData: DigestInputData,
  resolution: unknown,
): DigestSafetyMapCapture | null {
  if (inputData.safetyContext?.status !== "available" || !isRecord(resolution) || resolution.kind !== "available") {
    return null;
  }
  if (!isRecord(resolution.manifest)) return null;
  const manifest = resolution.manifest;
  const parsed = DigestSafetyMapCaptureSchema.safeParse({
    imageUrl: resolution.imageUrl,
    freshness: resolution.freshness,
    ageDays: resolution.ageDays,
    manifest: {
      date: manifest.date,
      asOfSec: manifest.asOfSec,
      renderedAtSec: manifest.renderedAtSec,
      edition: manifest.edition,
      bytes: manifest.bytes,
      mapSummary: manifest.mapSummary,
    },
  });
  return parsed.success ? parsed.data : null;
}

export async function buildDailyDigestInput(db: D1Database): Promise<DailyDigestInputBuildResult> {
  // One read serves three windows: 7-edition variety copy, 14-edition lead
  // history and 30-edition title dedupe. Bodies load only for the first seven.
  const historyRows = await db
    .prepare(
      `SELECT digest_title, digest_meta,
              CASE WHEN rn <= 7 THEN digest_text END AS digest_text,
              CASE WHEN rn <= 7 THEN digest_extended END AS digest_extended,
              CASE WHEN rn <= 7 THEN input_data END AS input_data
       FROM (SELECT ROW_NUMBER() OVER () AS rn, recent.* FROM (
         SELECT digest_title, digest_text, digest_extended, digest_meta, input_data
       FROM daily_digest
       WHERE (${NON_WEEKLY_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
         AND (${NON_INTERNAL_DIGEST_SQL_FILTER})
       ORDER BY generated_at DESC LIMIT 30) AS recent)
       ORDER BY rn`,
    )
    .all<{
      digest_title: string | null;
      digest_text: string | null;
      digest_extended: string | null;
      digest_meta: string | null;
      input_data: string | null;
    }>();
  const history = historyRows.results ?? [];
  const recentMeta = buildRecentDigestMeta(history.slice(0, 7).map((row) => ({ ...row, digest_text: row.digest_text ?? "" })));
  const previousInputData = parseStoredDigestInput(history[0]?.input_data ?? null);
  const recentTitles = history
    .map((row) => row.digest_title)
    .filter((title): title is string => Boolean(title));
  const recentLeadSignalIds = history.slice(0, 14).map((row) => {
    if (!row.digest_meta) return null;
    const parsed = tryParseJson(row.digest_meta, { onFailure: () => undefined });
    return parsed && typeof parsed === "object" && typeof (parsed as { leadSignalId?: unknown }).leadSignalId === "string"
      ? (parsed as { leadSignalId: string }).leadSignalId
      : null;
  });
  const stablecoinsCacheResult = await loadStablecoinsCache(db, { mode: "lenient" });
  if (stablecoinsCacheResult.kind !== "ok") {
    logWorkerEventArgs("handler", "warn",
      `[daily-digest] stablecoins cache unavailable (${stablecoinsCacheResult.reason}), skipping regeneration`,
    );
    return {
      inputData: {
        digestVersion: 2,
        aggregateUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE,
        totalMcapUsd: 0,
        supplyCoverage: { complete: false, observedCount: 0, unavailableCount: WORKER_CORE_AGGREGATE_ACTIVE_IDS.size },
        mcap7dDelta: null,
        degradedSources: [stablecoinsCacheResult.reason],
        activeDepegCount: null,
        resolvedDepegCount: null,
        depegSignalKeys: { active: null, resolved: null },
        topDepegs: [],
        biggestSupplyChange: null,
        stabilityIndex: null,
        yesterdayIndex: null,
      },
      degradedReasons: [],
      recentMeta,
      previousInputData,
      recentLeadSignalIds,
      lifecycleFlags: [],
      recentTitles,
      stablecoinsCacheReason: stablecoinsCacheResult.reason,
      llmSignals: {
        activeDepegCount: null,
        topDepegs: [],
        resolvedDepegs: [],
        yieldAnomalies: [],
        liquidityShifts: [],
      },
    };
  }

  const stablecoinAssets = stablecoinsCacheResult.payload.peggedAssets as StablecoinData[];
  const trackedStablecoinAssets = stablecoinAssets.filter((coin) => WORKER_ACTIVE_IDS.has(coin.id));
  const coreAggregateStablecoinAssets = trackedStablecoinAssets.filter((coin) =>
    WORKER_CORE_AGGREGATE_ACTIVE_IDS.has(coin.id),
  );
  const stablecoinAssetById = new Map<string, StablecoinData>();
  const mcapById = new Map<string, number>();
  for (const coin of trackedStablecoinAssets) {
    stablecoinAssetById.set(coin.id, coin);
    const raw = getCirculatingRawOrNull(coin);
    if (raw !== null) mcapById.set(coin.id, raw);
  }

  let totalMcapUsd = 0;
  let totalPrevWeek = 0;
  let baselineMcapUsd = 0;
  let coreCoinCount = 0;
  let baselineCoinCount = 0;
  const carriedSupplyIds: string[] = [];
  for (const coin of coreAggregateStablecoinAssets) {
    const mcap = getCirculatingRawOrNull(coin);
    // Producer baselines first; legacy peg buckets only when the producer is silent.
    const prevWeek = getUsdMarketCapBaselineOrNull(coin, "week");
    if (mcap === null) continue;
    // An outage-fallback restore keeps the clock of the publication that read
    // it; it is a carried weight, not an observation this digest run can count
    // (R6). Routine main-path carries stay observed.
    if (isOutageFallbackCarry(coin)) {
      carriedSupplyIds.push(coin.id);
      continue;
    }
    totalMcapUsd += mcap;
    coreCoinCount += 1;
    // A coin with no prior-week bucket has no measurable 7-day change. Counting
    // its whole market cap as growth publishes a fabricated delta, so it leaves
    // both sides of the aggregate.
    if (prevWeek == null) continue;
    baselineCoinCount += 1;
    baselineMcapUsd += mcap;
    totalPrevWeek += prevWeek;

  }

  const nowSec = Math.floor(Date.now() / 1000);
  const todayTs = bucketUnixSecondsToUtcDay(nowSec);
  const yesterdayTs = todayTs - DAY_SECONDS;
  const evidence: DigestEvidence = {};
  const stablecoinsCacheIsFresh =
    stablecoinsCacheResult.updatedAt != null &&
    stablecoinsCacheResult.updatedAt <= nowSec &&
    nowSec - stablecoinsCacheResult.updatedAt <= STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC;
  // Use the full stablecoins payload for peg references. The collector also
  // checks each published reference verdict against the selected quote clock.
  const currentPegObservationById = stablecoinsCacheIsFresh
    ? deriveCurrentPegObservationMap({
        peggedAssets: stablecoinAssets,
        fxFallbackRates: stablecoinsCacheResult.payload.fxFallbackRates,
        fxReferenceObservations: stablecoinsCacheResult.payload.fxReferenceObservations,
        generation: `stablecoins:${stablecoinsCacheResult.updatedAt}`,
        asOf: stablecoinsCacheResult.updatedAt,
        now: nowSec,
      })
    : new Map();

  const ctx: CollectorContext = {
    db,
    evidence,
    trackedStablecoinAssets,
    trackedStablecoinIds: WORKER_ACTIVE_IDS,
    coreAggregateStablecoinAssets,
    coreAggregateStablecoinIds: WORKER_CORE_AGGREGATE_ACTIVE_IDS,
    coreSupplyCoverageComplete: coreCoinCount === WORKER_CORE_AGGREGATE_ACTIVE_IDS.size && carriedSupplyIds.length === 0,
    stablecoinAssetById,
    mcapById,
    currentPegObservationById,
    stablecoinsCacheIsFresh,
    nowSec,
    todayTs,
    yesterdayTs,
  };

  // Stablecoins prices are quoted as live/current in the digest. Use the
  // consumer generation budget (STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC);
  // once stale, collectors may still use market-cap context but must not treat
  // the cached price as a current depeg-severity signal.
  const collectorResults: CollectorResult<unknown>[] = [];
  if (!ctx.stablecoinsCacheIsFresh) {
    collectorResults.push(collectorDegraded(undefined, "stablecoins-cache-stale"));
  }
  if (coreCoinCount < WORKER_CORE_AGGREGATE_ACTIVE_IDS.size) {
    collectorResults.push(collectorResult(undefined, [], ["supply-current-unavailable"]));
  }
  if (baselineCoinCount < coreCoinCount) {
    collectorResults.push(collectorResult(undefined, [], ["supply-prev-week-baseline"]));
  }

  const activeDepegsResult = await collectActiveDepegs(ctx);
  const { activeDepegCount, activeDepegSignalKeys, topDepegs } = activeDepegsResult.value;
  const reconciledLifecycleFlags = ctx.stablecoinsCacheIsFresh
    ? await reconcilePartialDigestLifecycleQueue(db, activeDepegsResult.value, nowSec)
    : null;
  const lifecycleFlags = reconciledLifecycleFlags ?? activeDepegsResult.value.lifecycleFlags;
  // A partial result can update the queue only after unreadable incidents have
  // been reconciled with prior evidence. Keep the writer's source-wide guard.
  collectorResults.push(reconciledLifecycleFlags == null ? activeDepegsResult : {
    ...activeDepegsResult,
    qualityReasons: activeDepegsResult.qualityReasons?.map((reason) => `${reason}:partial`),
  });

  const [latestSample, latestDaily, avg24hRow] = await Promise.all([
    db
      .prepare("SELECT score, band, components, stored_at FROM stability_index_samples ORDER BY stored_at DESC LIMIT 1")
      .first<{ score: number; band: string; components: string; stored_at: number }>(),
    db
      .prepare(
        "SELECT score, band, components, computed_at as stored_at FROM stability_index ORDER BY computed_at DESC LIMIT 1",
      )
      .first<{ score: number; band: string; components: string; stored_at: number }>(),
    loadPsiSampleAverage(db, nowSec - DAY_SECONDS, nowSec),
  ]);
  const sampleAge = assessFreshnessTimestamp(nowSec, latestSample?.stored_at, 0);
  // Daily rows key the completed UTC observation day, not their publication instant.
  const dailyWindowEnd = latestDaily == null ? undefined : latestDaily.stored_at + DAY_SECONDS;
  const dailyAge = assessFreshnessTimestamp(nowSec, dailyWindowEnd, 0);
  const sampleFresh = sampleAge.reason == null && sampleAge.ageSeconds <= 2 * HOUR_SECONDS;
  const dailyFresh = dailyAge.reason == null && dailyAge.ageSeconds <= DAY_SECONDS;
  if (latestSample && !sampleFresh) {
    collectorResults.push(collectorDegraded(undefined, sampleAge.reason == null ? "psi-sample-stale" : `psi-sample-${sampleAge.reason}`));
  }
  const currentPsiSource = sampleFresh ? latestSample : dailyFresh ? latestDaily : null;

  const avg24h = avg24hRow?.avg != null ? round1(avg24hRow.avg) : null;

  const displayPsi = currentPsiSource
    ? getDisplayedPsi({
        score: currentPsiSource.score,
        band: currentPsiSource.band,
        avg24h: avg24h ?? undefined,
        avg24hBand: avg24h != null ? getConditionBand(avg24h) : undefined,
        computedAt: currentPsiSource.stored_at,
      })
    : null;
  const displayScore = displayPsi?.score ?? null;
  const displayBand = displayPsi?.band ?? null;

  let parsedComponents: NonNullable<DigestInputData["stabilityIndex"]>["components"] | null = null;
  if (currentPsiSource) {
    const parsed = tryParseJson(currentPsiSource.components, {
      context: "daily-digest PSI components",
      onFailure: (failure) => logWorkerEventArgs("handler", "warn", "[daily-digest] Failed to parse PSI components JSON:", failure.message),
    });
    parsedComponents = parsed as typeof parsedComponents;
  }
  const stabilityIndex =
    currentPsiSource && displayScore != null && displayBand && parsedComponents != null
      ? { score: displayScore, band: displayBand, components: parsedComponents }
      : null;
  if (!stabilityIndex) collectorResults.push(collectorDegraded(undefined, "psi-unavailable"));

  // The comparison day precedes the day being shown: when today's reading is
  // yesterday's daily row (sample fallback), the prior is the day before it.
  const priorDay = currentPsiSource != null && currentPsiSource === latestDaily
    ? latestDaily.stored_at - DAY_SECONDS
    : yesterdayTs;
  const yesterdayRow = await db
    .prepare("SELECT score, band FROM stability_index WHERE computed_at = ?")
    .bind(priorDay)
    .first<{ score: number; band: string }>();
  const yesterdayIndex = yesterdayRow ? { score: yesterdayRow.score, band: yesterdayRow.band } : null;

  const [blacklistActivityResult, nativeSupplyResult] = await Promise.all([
    collectBlacklistActivity(ctx),
    collectNativeSupplyMovers(ctx),
  ]);
  collectorResults.push(blacklistActivityResult, nativeSupplyResult);
  const blacklistActivity = blacklistActivityResult.value;
  const { supplyVelocity, supplyChanges7d, biggestSupplyChange } = nativeSupplyResult.value;

  const mentionedSymbols = new Set<string>();
  for (const d of topDepegs) mentionedSymbols.add(d.symbol);
  if (biggestSupplyChange) mentionedSymbols.add(biggestSupplyChange.symbol);
  if (supplyVelocity) for (const v of supplyVelocity) mentionedSymbols.add(v.coin);
  // One canonical V9 cohort read serves Safety Scores and flight-to-quality.
  const safetyCohort = await loadActiveSafetyScoreCohort(db).catch(() => undefined);
  const safetyScoresResult = await collectSafetyScores(ctx, mentionedSymbols, safetyCohort);
  collectorResults.push(safetyScoresResult);
  const { safetyScores, safetyGrades, safetyIdentity, safetyContext } = safetyScoresResult.value;

  // These eight collectors are independent (no cross-collector inputs) and only
  // issue D1 queries, so run them concurrently. Their results are reduced below
  // in this explicit order so degraded-reason serialization is stable.
  const [
    resolvedDepegsResult,
    mintBurnFlowsResult,
    dewsStressResult,
    psiContributorsResult,
    yieldAnomaliesResult,
    liquidityShiftsResult,
    crossDayTrendsResult,
    totalMcapAthResult,
  ] = await Promise.all([
    collectResolvedDepegs(ctx),
    collectMintBurnFlows(ctx, safetyCohort),
    collectDewsStress(ctx),
    collectPsiContributors(ctx),
    collectYieldAnomalies(ctx),
    collectLiquidityShifts(ctx),
    collectCrossDayTrends(ctx),
    collectTotalMcapAth(ctx),
  ]);
  collectorResults.push(
    resolvedDepegsResult,
    mintBurnFlowsResult,
    dewsStressResult,
    psiContributorsResult,
    yieldAnomaliesResult,
    liquidityShiftsResult,
    crossDayTrendsResult,
    totalMcapAthResult,
  );
  const historicalContextResult = await collectHistoricalContext(ctx, displayScore, displayBand, currentPsiSource?.stored_at ?? null, biggestSupplyChange);
  collectorResults.push(historicalContextResult);
  const gradeTransitionsResult = await collectGradeTransitions(ctx, safetyGrades, safetyIdentity);
  collectorResults.push(gradeTransitionsResult);
  // Exit context for every stressed coin: active depegs (full census), ALERT+
  // DEWS coins and worsening band changes.
  const stressedCoins = new Map<string, string>();
  for (const depeg of evidence.activeDepegs ?? topDepegs) {
    if (depeg.stablecoinId) stressedCoins.set(depeg.stablecoinId, depeg.symbol);
  }
  for (const coin of [...(dewsStressResult.value?.elevatedCoins ?? []), ...(dewsStressResult.value?.bandChanges ?? [])]) {
    if (coin.stablecoinId) stressedCoins.set(coin.stablecoinId, coin.symbol);
  }
  const redemptionBackstopsResult = await collectRedemptionBackstops(ctx, stressedCoins, safetyGrades);
  collectorResults.push(redemptionBackstopsResult);

  const degradedReasons = aggregateCollectorReasons(collectorResults, "degradedReasons");
  // Soft findings (an absent upstream publication, not a failed query) never
  // degrade the run, but the prompt and editorial scoring must still see the
  // section as missing, so both channels feed the recorded data-quality sources.
  const missingSources = [
    ...degradedReasons,
    ...aggregateCollectorReasons(collectorResults, "qualityReasons"),
  ];
  const { resolvedDepegs, resolvedDepegCount, resolvedDepegSignalKeys } = resolvedDepegsResult.value;
  const mintBurnFlows = mintBurnFlowsResult.value;
  const dewsStress = dewsStressResult.value;
  const psiContributors = psiContributorsResult.value;
  const yieldAnomalies = yieldAnomaliesResult.value;
  const liquidityShifts = liquidityShiftsResult.value;
  const crossDayTrends = crossDayTrendsResult.value;
  const totalMcapAth = totalMcapAthResult.value;
  const historicalContext = historicalContextResult.value;
  const { gradeTransitions, gradeTransitionAccounting } = gradeTransitionsResult.value;
  const redemptionBackstops = redemptionBackstopsResult.value;
  const chainSupplyRotation = computeChainSupplyRotation(ctx);
  // Deterministic caveat ledger: input-level coverage notes, then collector notes.
  const dataNotes = [
    ...(baselineCoinCount < coreCoinCount
      ? [`supply-7d-baseline-partial: ${baselineCoinCount} of ${coreCoinCount} observed core coins carry a prior-week baseline`]
      : []),
    ...(currentPsiSource != null && currentPsiSource === latestDaily
      ? ["psi-daily-snapshot-fallback: the latest 30-minute PSI sample is missing or stale"]
      : []),
    ...(mintBurnFlows && !mintBurnFlows.provenance?.window ? ["mint-burn-window-unavailable: the gauge publication carries no exact flow window"] : []),
    ...collectorResults.flatMap((result) => result.dataNotes ?? []),
  ];

  const inputData: DigestInputData = {
    digestVersion: 2,
    aggregateUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE,
    totalMcapUsd,
    supplyCoverage: { complete: coreCoinCount === WORKER_CORE_AGGREGATE_ACTIVE_IDS.size,
      observedCount: coreCoinCount,
      unavailableCount: WORKER_CORE_AGGREGATE_ACTIVE_IDS.size - coreCoinCount - carriedSupplyIds.length,
      ...(carriedSupplyIds.length > 0 ? {
        carriedCount: carriedSupplyIds.length,
        carriedIds: [...carriedSupplyIds].sort(),
      } : {}),
      memberFingerprint: await sha256Hex(JSON.stringify([
        CORE_STABLECOIN_AGGREGATE_UNIVERSE, [...WORKER_CORE_AGGREGATE_ACTIVE_IDS].sort(),
      ])) },
    mcap7dDelta: baselineCoinCount === 0 ? null : baselineMcapUsd - totalPrevWeek,
    mcap7dDeltaCoverage: {
      coveredCoins: baselineCoinCount,
      totalCoins: WORKER_CORE_AGGREGATE_ACTIVE_IDS.size,
      coveredMcapUsd: baselineMcapUsd,
    },
    totalMcapAth,
    dataQuality: {
      generatedAt: nowSec,
      stablecoinsCacheUpdatedAt: stablecoinsCacheResult.updatedAt,
      stablecoinsCacheAgeSec: stablecoinsCacheResult.updatedAt > 0
        ? assessFreshnessTimestamp(nowSec, stablecoinsCacheResult.updatedAt).ageSeconds
        : null,
      // Intentional dual-write of the missing/degraded sources (mirrored at top
      // level below): this nested copy feeds the LLM prompt data-quality block
      // (prompt/data-fmt.ts reads quality.degradedSources), while the top-level
      // copy feeds editorial confidence scoring (editorial-candidates.ts reads
      // data.degradedSources). Both are snapshotted from the same array at the
      // same time and must stay in sync.
      ...(missingSources.length > 0 ? { degradedSources: [...missingSources] } : {}),
      windows: {
        blacklistActivity: {
          label: "rolling last 24h",
          start: nowSec - DAY_SECONDS,
          end: nowSec,
        },
        mintBurnFlows: {
          label: mintBurnFlows?.provenance?.window ? "24 closed UTC hours" : "unavailable",
          start: mintBurnFlows?.provenance?.window?.start ?? null,
          end: mintBurnFlows?.provenance?.window?.end ?? null,
        },
        supplyVelocity: {
          label: "Native quantity checkpoints: today, yesterday, 7d ago",
          dates: [todayTs, yesterdayTs, todayTs - 7 * DAY_SECONDS],
        },
        psi: {
          label: latestSample
            ? "latest 30-minute sample with daily snapshot fallback"
            : "latest daily snapshot fallback",
          sampleAt: latestSample?.stored_at ?? null,
          dailySnapshotAt: latestDaily?.stored_at ?? null,
        },
      },
    },
    // Top-level mirror of dataQuality.degradedSources (see comment above): consumed
    // by editorial-candidates.ts for confidence scoring; kept separate so the LLM
    // prompt block and editorial scoring read from their own stable field.
    ...(missingSources.length > 0 ? { degradedSources: [...missingSources] } : {}),
    safetyContext,
    activeDepegCount,
    resolvedDepegCount,
    depegSignalKeys: { active: activeDepegSignalKeys, resolved: resolvedDepegSignalKeys },
    topDepegs,
    biggestSupplyChange,
    stabilityIndex,
    yesterdayIndex,
    blacklistActivity,
    supplyVelocity,
    supplyChanges7d,
    safetyScores,
    resolvedDepegs,
    mintBurnFlows,
    dewsStress,
    historicalContext,
    psiContributors,
    gradeTransitions,
    gradeTransitionAccounting,
    yieldAnomalies,
    liquidityShifts,
    crossDayTrends,
    ...(dataNotes.length > 0 ? { dataNotes } : {}),
    ...(redemptionBackstops ? { redemptionBackstops } : {}),
    ...(chainSupplyRotation ? { chainSupplyRotation } : {}),
  };
  inputData.causeContext = collectCauseContext(topDepegs, nowSec);
  inputData.standingConditions = buildStandingConditions(evidence.activeDepegs ?? topDepegs);
  inputData.editorialCandidates = buildEditorialCandidates(inputData, previousInputData);
  const { regime, ...intelligence } = buildDigestIntelligence(inputData, previousInputData, evidence);
  Object.assign(inputData, intelligence);

  return {
    inputData,
    degradedReasons,
    recentMeta,
    previousInputData,
    recentLeadSignalIds,
    lifecycleFlags,
    recentTitles,
    regime,
    stablecoinsCacheReason: null,
    llmSignals: {
      activeDepegCount,
      topDepegs,
      resolvedDepegs: resolvedDepegs ?? [],
      yieldAnomalies: yieldAnomalies ?? [],
      liquidityShifts: liquidityShifts ?? [],
    },
  };
}
