import { getCronQualityReasons } from "@shared/lib/cron-quality-reasons";
import { OnchainPartitionSummarySchema, ResourcePressureSchema } from "@shared/types/status/cron";
import {
  readMetadataArray as readArray,
  readMetadataBoolean as readBoolean,
  readMetadataNumber as readNumber,
  readMetadataRecord as readRecord,
  readMetadataString as readString,
} from "@shared/lib/status-metadata";

function formatApiErrorClasses(value: unknown): string | null {
  const record = readRecord(value);
  if (!record) return null;

  const parts = Object.entries(record)
    .map(([key, raw]) => {
      const count = readNumber(raw);
      return count != null ? `${key} x${count}` : null;
    })
    .filter((item): item is string => item != null)
    .sort((a, b) => a.localeCompare(b));

  return parts.length > 0 ? parts.join(", ") : null;
}

function formatSlowestProbes(value: unknown): string | null {
  const probes = readArray(value);
  if (!probes || probes.length === 0) return null;

  const parts = probes
    .map((probe) => {
      const record = readRecord(probe);
      const path = readString(record?.path);
      const latencyMs = readNumber(record?.latencyMs);
      if (!path || latencyMs == null) return null;
      return `${path} ${latencyMs}ms`;
    })
    .filter((item): item is string => item != null)
    .slice(0, 2);

  return parts.length > 0 ? `slowest ${parts.join(", ")}` : null;
}

function formatStringList(value: unknown): string | null {
  const items = readArray(value)?.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items && items.length > 0 ? items.join(", ") : null;
}

function readStringArray(value: unknown): string[] {
  return readArray(value)?.filter((item): item is string => typeof item === "string" && item.length > 0) ?? [];
}

function formatTierBreakdown(value: unknown): string | null {
  const record = readRecord(value);
  if (!record) return null;

  const orderedKeys = ["t1", "t2", "t3", "dormant"] as const;
  const parts = orderedKeys
    .map((key) => {
      const count = readNumber(record[key]);
      return count != null && count > 0 ? `${key} ${count}` : null;
    })
    .filter((item): item is string => item != null);

  return parts.length > 0 ? `eligible tiers ${parts.join(", ")}` : null;
}

function summarizeStablecoins(metadata: Record<string, unknown>): string[] {
  const parsed = OnchainPartitionSummarySchema.safeParse(metadata.onchainPartition);
  if (!parsed.success) return ["partition evidence unavailable"];
  const value = parsed.data;
  return [
    `partition candidates ${value.candidates}: entered ${value.entered}, retained ${value.retained}, carried ${value.carried}`,
    `partition outcomes: divergent ${value.divergent}, unreadable ${value.unreadable}, deadline-skipped ${value.deadlineSkipped}, carry-expired ${value.carryExpired}`,
    ...(value.divergent > 0 ? [
      `divergent partitions: ${value.divergences.map(({ id, ratio }) => `${id} ${ratio}x`).join(", ")}${value.divergencesTruncated > 0 ? ` (+${value.divergencesTruncated} omitted)` : ""}`,
    ] : []),
  ];
}

function summarizeStatusSelfCheck(metadata: Record<string, unknown>): string[] {
  const sampleCount = readNumber(metadata.sampleCount);
  const passCount = readNumber(metadata.passCount);
  const failCount = readNumber(metadata.failCount);
  const passedProbes = passCount ?? (sampleCount != null && failCount != null ? sampleCount - failCount : null);
  const probeStatus = readString(metadata.probeStatus);
  const rawOverallStatus = readString(metadata.rawOverallStatus);
  const effectiveStatus = readString(metadata.effectiveStatus);
  const discrepancyStreak = readNumber(metadata.discrepancyStreak);
  const probeFailureStreak = readNumber(metadata.probeFailureStreak);
  const p95LatencyMs = readNumber(metadata.p95LatencyMs);
  const probeMode = readString(metadata.probeMode);
  const latencySummary = readRecord(metadata.latencySummary);
  const medianLatencyMs = readNumber(latencySummary?.medianMs);
  const maxLatencyMs = readNumber(latencySummary?.maxMs);
  const slowestProbes = formatSlowestProbes(metadata.slowestProbes);

  return [
    passedProbes != null && sampleCount != null && sampleCount > 0 && failCount != null && probeStatus
      ? `probes ${passedProbes}/${sampleCount} ok, ${failCount} failed (${probeStatus})`
      : null,
    rawOverallStatus && effectiveStatus ? `status raw ${rawOverallStatus} -> effective ${effectiveStatus}` : null,
    probeMode ? `probe mode ${probeMode}` : null,
    p95LatencyMs != null && sampleCount !== 0
      ? `latency${medianLatencyMs != null ? ` median ${medianLatencyMs}ms,` : ""} p95 ${p95LatencyMs}ms${maxLatencyMs != null ? `, max ${maxLatencyMs}ms` : ""}`
      : null,
    slowestProbes,
    discrepancyStreak != null && discrepancyStreak > 0 ? `divergence streak ${discrepancyStreak}` : null,
    probeFailureStreak != null && probeFailureStreak > 0 ? `probe failure streak ${probeFailureStreak}` : null,
  ].filter((line): line is string => line != null);
}

function summarizeDexDiscovery(metadata: Record<string, unknown>): string[] {
  const coinsCrawled = readNumber(metadata.coinsCrawled);
  const poolsDiscovered = readNumber(metadata.poolsDiscovered);
  const runSeq = readNumber(metadata.runSeq);
  const budgetExhausted = readBoolean(metadata.budgetExhausted);
  const failedCoins = readArray(metadata.failedCoins)?.filter((coin): coin is string => typeof coin === "string");

  return [
    coinsCrawled != null && poolsDiscovered != null
      ? `crawled ${coinsCrawled} coins, discovered ${poolsDiscovered} pools${runSeq != null ? ` (run #${runSeq})` : ""}`
      : null,
    formatTierBreakdown(metadata.tierBreakdown),
    budgetExhausted ? "budget exhausted before the full discovery queue finished" : null,
    failedCoins && failedCoins.length > 0 ? `coin crawl failures ${failedCoins.length}` : null,
  ].filter((line): line is string => line != null);
}

function summarizeDexLiquidity(metadata: Record<string, unknown>): string[] {
  const stagedPoolsMerged = readNumber(metadata.stagedPoolsMerged);
  const stagedPoolsSkipped = readNumber(metadata.stagedPoolsSkipped);
  const stagedPoolsSkippedByExactIdentity =
    readNumber(metadata.stagedPoolsSkippedByExactIdentity) ?? readNumber(metadata.stagedPoolsSkippedByAddress);
  const stagedPoolsSkippedByUniqueDerivedIdentity =
    readNumber(metadata.stagedPoolsSkippedByUniqueDerivedIdentity) ?? readNumber(metadata.stagedPoolsSkippedByFingerprint);
  const failedSources = formatStringList(metadata.failedSources);
  const fallbackMode = formatStringList(metadata.fallbackMode);
  const sourceCoverage = readRecord(metadata.sourceCoverage);
  const currentCoverage = readNumber(sourceCoverage?.currentCoverage);
  const previousCoverage = readNumber(sourceCoverage?.previousCoverage);
  const minExpectedCoverage = readNumber(sourceCoverage?.minExpectedCoverage);
  const priceObservationCoins = readNumber(sourceCoverage?.priceObservationCoins);
  const weakCoverageCoins = readNumber(sourceCoverage?.weakCoverageCoins);
  const coverageRecoveredCoins = readNumber(sourceCoverage?.coverageRecoveredCoins);
  const measuredBalanceCoveragePct = readNumber(sourceCoverage?.measuredBalanceCoveragePct);
  const syntheticOnlyCoins = readNumber(sourceCoverage?.syntheticOnlyCoins);
  const coinsWithoutMeasuredBalances = readNumber(sourceCoverage?.coinsWithoutMeasuredBalances);
  const coinsGtOnly = readNumber(sourceCoverage?.coinsGtOnly);
  const coinsCrawlerOnly = readNumber(sourceCoverage?.coinsCrawlerOnly);
  const coinsPriceOnlyNoMeasuredLiquidity = readNumber(sourceCoverage?.coinsPriceOnlyNoMeasuredLiquidity);
  const qualityDriftSeverity = readString(sourceCoverage?.qualityDriftSeverity);
  const qualityDriftFlags = formatStringList(sourceCoverage?.qualityDriftFlags);
  const qualityDriftMetrics = readRecord(sourceCoverage?.qualityDriftMetrics);
  const priceObservationPctDelta = readNumber(qualityDriftMetrics?.priceObservationPctDelta);
  const measuredBalanceCoverageDelta = readNumber(qualityDriftMetrics?.measuredBalanceCoverageDelta);
  const topAssetCoverageDeltas = readArray(sourceCoverage?.topAssetCoverageDeltas);
  const protocolTvlQuarantine = readRecord(sourceCoverage?.protocolTvlQuarantine);
  const quarantinedPoolCount = readNumber(protocolTvlQuarantine?.poolCount);
  const quarantinedTvlUsd = readNumber(protocolTvlQuarantine?.tvlUsd);
  const quarantineReason = readString(protocolTvlQuarantine?.reason);
  const globalProtocolOverCapUsd = readNumber(sourceCoverage?.globalProtocolOverCapUsd);
  const nearCoverageGuard = readBoolean(sourceCoverage?.nearCoverageGuard);
  const skipBreakdown =
    stagedPoolsSkippedByExactIdentity != null || stagedPoolsSkippedByUniqueDerivedIdentity != null
      ? [
          stagedPoolsSkippedByUniqueDerivedIdentity != null ? `derived ${stagedPoolsSkippedByUniqueDerivedIdentity}` : null,
          stagedPoolsSkippedByExactIdentity != null ? `exact ${stagedPoolsSkippedByExactIdentity}` : null,
        ]
          .filter((part): part is string => part != null)
          .join(", ")
      : null;

  return [
    stagedPoolsMerged != null
      ? `staged pools merged ${stagedPoolsMerged}${stagedPoolsSkipped != null ? `, skipped ${stagedPoolsSkipped}${skipBreakdown ? ` (${skipBreakdown})` : ""}` : ""}`
      : null,
    currentCoverage != null
      ? `coverage ${currentCoverage}${previousCoverage != null ? ` vs ${previousCoverage} previous` : ""}${minExpectedCoverage != null ? `, floor ${minExpectedCoverage}` : ""}`
      : null,
    priceObservationCoins != null ? `dex price observations ${priceObservationCoins} coins` : null,
    weakCoverageCoins != null
      ? `weak coverage ${weakCoverageCoins}${coverageRecoveredCoins != null ? `, recovered ${coverageRecoveredCoins}` : ""}`
      : null,
    measuredBalanceCoveragePct != null ? `measured balance coverage ${(measuredBalanceCoveragePct * 100).toFixed(1)}%` : null,
    coinsWithoutMeasuredBalances != null && coinsWithoutMeasuredBalances > 0
      ? `rows without measured balances ${coinsWithoutMeasuredBalances}`
      : null,
    coinsGtOnly != null && coinsGtOnly > 0 ? `GT-only rows ${coinsGtOnly}` : null,
    coinsCrawlerOnly != null && coinsCrawlerOnly > 0 ? `crawler-only rows ${coinsCrawlerOnly}` : null,
    coinsPriceOnlyNoMeasuredLiquidity != null && coinsPriceOnlyNoMeasuredLiquidity > 0
      ? `price-only/no-measured-liquidity rows ${coinsPriceOnlyNoMeasuredLiquidity}`
      : null,
    syntheticOnlyCoins != null && syntheticOnlyCoins > 0 ? `synthetic-only rows ${syntheticOnlyCoins}` : null,
    quarantinedPoolCount != null && quarantinedTvlUsd != null && quarantinedPoolCount > 0
      ? `protocol TVL quarantine ${quarantinedPoolCount} pools, ${Math.round(quarantinedTvlUsd).toLocaleString()} TVL excluded${quarantineReason ? ` (${quarantineReason})` : ""}`
      : null,
    globalProtocolOverCapUsd != null && globalProtocolOverCapUsd > 0
      ? `global protocol TVL excess ${Math.round(globalProtocolOverCapUsd).toLocaleString()} observed (not reduced)`
      : null,
    qualityDriftSeverity && qualityDriftSeverity !== "none"
      ? `quality drift ${qualityDriftSeverity}${qualityDriftFlags ? ` (${qualityDriftFlags})` : ""}`
      : null,
    priceObservationPctDelta != null && priceObservationPctDelta <= -0.1
      ? `price observations ${(priceObservationPctDelta * 100).toFixed(1)}% vs previous`
      : null,
    measuredBalanceCoverageDelta != null && measuredBalanceCoverageDelta <= -0.05
      ? `measured coverage ${(measuredBalanceCoverageDelta * 100).toFixed(1)}pp vs previous`
      : null,
    topAssetCoverageDeltas && topAssetCoverageDeltas.length > 0
      ? (() => {
        const flagged = topAssetCoverageDeltas
          .map((entry) => readRecord(entry))
          .map((record) => {
            const stablecoinId = readString(record?.stablecoinId);
            const poolCountPctDelta = readNumber(record?.poolCountPctDelta);
            return stablecoinId && poolCountPctDelta != null && poolCountPctDelta <= -0.2
              ? `${stablecoinId} ${(poolCountPctDelta * 100).toFixed(1)}%`
              : null;
          })
          .filter((part): part is string => part != null)
          .slice(0, 2);
        return flagged.length > 0 ? `watchlist pool drops ${flagged.join(", ")}` : null;
      })()
      : null,
    failedSources ? `failed sources ${failedSources}` : null,
    fallbackMode ? `fallback mode ${fallbackMode}` : null,
    nearCoverageGuard ? "coverage near guardrail band" : null,
  ].filter((line): line is string => line != null);
}

function summarizeBlacklist(metadata: Record<string, unknown>): string[] {
  const apiErrors = readNumber(metadata.apiErrors);
  const contractsSkipped = readNumber(metadata.contractsSkipped);
  const budgetUsed = readNumber(metadata.budgetUsed);
  const budgetLimit = readNumber(metadata.budgetLimit);
  const rpcLogConfigs = readNumber(metadata.rpcLogConfigs);
  const apiErrorClasses = formatApiErrorClasses(metadata.apiErrorClasses);

  return [
    apiErrors != null ? `api errors ${apiErrors}` : null,
    contractsSkipped != null && contractsSkipped > 0 ? `contracts skipped ${contractsSkipped}` : null,
    budgetUsed != null && budgetLimit != null ? `budget ${budgetUsed}/${budgetLimit}` : null,
    rpcLogConfigs != null && rpcLogConfigs > 0 ? `rpc-log configs ${rpcLogConfigs}` : null,
    apiErrorClasses ? `error classes ${apiErrorClasses}` : null,
  ].filter((line): line is string => line != null);
}

function summarizeMintBurn(metadata: Record<string, unknown>): string[] {
  const lane = readString(metadata.lane);
  const contractsProcessed = readNumber(metadata.contractsProcessed);
  const contractsSkipped = readNumber(metadata.contractsSkipped);
  const contractsDeferredExtended = readNumber(metadata.contractsDeferredExtended);
  const degradedStreak = readNumber(metadata.degradedStreak);
  const budgetUsed = readNumber(metadata.budgetUsed);
  const budgetLimit = readNumber(metadata.budgetLimit);
  const criticalCoverage = readRecord(metadata.criticalCoverage);
  const criticalSatisfied = readNumber(criticalCoverage?.contractsSatisfied);
  const criticalEnabled = readNumber(criticalCoverage?.contractsEnabled);
  const laggingConfigs = readArray(metadata.laggingConfigs) ?? [];
  let positiveLagSampleCount = 0;
  let unknownLagSampleCount = 0;
  for (const entry of laggingConfigs) {
    const record = readRecord(entry);
    const lagBlocks = readNumber(record?.lagBlocks);
    if (lagBlocks == null) unknownLagSampleCount += 1;
    else if (lagBlocks > 0) positiveLagSampleCount += 1;
  }

  return [
    lane ? `lane ${lane}` : null,
    contractsProcessed != null
      ? `processed ${contractsProcessed}${contractsSkipped != null ? `, skipped ${contractsSkipped}` : ""}`
      : null,
    budgetUsed != null && budgetLimit != null ? `budget ${budgetUsed}/${budgetLimit}` : null,
    criticalEnabled != null && criticalSatisfied != null && criticalEnabled > 0
      ? `critical coverage ${criticalSatisfied}/${criticalEnabled}`
      : null,
    contractsDeferredExtended != null && contractsDeferredExtended > 0
      ? `extended deferred ${contractsDeferredExtended}`
      : null,
    positiveLagSampleCount > 0 || unknownLagSampleCount > 0
      ? `top-${laggingConfigs.length} lag sample: ${positiveLagSampleCount} lagging${unknownLagSampleCount > 0 ? `, ${unknownLagSampleCount} unknown` : ""}`
      : null,
    degradedStreak != null && degradedStreak > 0 ? `degraded streak ${degradedStreak}` : null,
  ].filter((line): line is string => line != null);
}

function summarizeLiveReserves(metadata: Record<string, unknown>): string[] {
  const synced = readNumber(metadata.synced);
  const failed = readNumber(metadata.failed);
  const skipped = readNumber(metadata.skipped);
  const total = readNumber(metadata.total);
  const warningCount = readNumber(metadata.warningCount);
  const runBudgetTruncated = readBoolean(metadata.runBudgetTruncated);
  const deferredCoins = readNumber(metadata.deferredCoins);
  const nextCursorStablecoinId = readString(metadata.nextCursorStablecoinId);
  const cursorTailState = readString(metadata.cursorTailState);
  const runBudgetTruncationCount = readNumber(metadata.runBudgetTruncationCount);
  const coinsWithWarnings = readArray(metadata.coinsWithWarnings)?.length ?? 0;
  const breakerKeys = formatStringList(metadata.breakerKeys);
  const artifactCleanup = readRecord(metadata.artifactCleanup);
  const artifactSyncStateDeleted = readNumber(artifactCleanup?.syncStateDeleted);
  const artifactCompositionDeleted = readNumber(artifactCleanup?.compositionDeleted);
  const artifactBreakerCacheDeleted = readNumber(artifactCleanup?.breakerCacheDeleted);
  const artifactCleanupWarningCount = readNumber(metadata.artifactCleanupWarningCount);
  const artifactCleanupDeletedTotal =
    (artifactSyncStateDeleted ?? 0) +
    (artifactCompositionDeleted ?? 0) +
    (artifactBreakerCacheDeleted ?? 0);

  return [
    synced != null && total != null
      ? `synced ${synced}/${total}${failed != null ? `, failed ${failed}` : ""}${skipped != null && skipped > 0 ? `, skipped ${skipped}` : ""}`
      : null,
    warningCount != null && warningCount > 0
      ? `warnings ${warningCount}${coinsWithWarnings > 0 ? ` across ${coinsWithWarnings} coin(s)` : ""}`
      : null,
    runBudgetTruncated
      ? `run budget truncated; deferred ${deferredCoins ?? 0}${nextCursorStablecoinId ? `, resumes at ${nextCursorStablecoinId}` : ""}`
      : null,
    cursorTailState
      ? `cursor tail ${cursorTailState}${runBudgetTruncationCount != null && runBudgetTruncationCount > 0 ? `, truncations ${runBudgetTruncationCount}` : ""}`
      : null,
    artifactCleanupDeletedTotal > 0
      ? `artifact cleanup deleted sync ${artifactSyncStateDeleted ?? 0}, composition ${artifactCompositionDeleted ?? 0}, breakers ${artifactBreakerCacheDeleted ?? 0}`
      : null,
    artifactCleanupWarningCount != null && artifactCleanupWarningCount > 0
      ? `artifact cleanup warnings ${artifactCleanupWarningCount}`
      : null,
    breakerKeys ? `breaker keys ${breakerKeys}` : null,
  ].filter((line): line is string => line != null);
}

function summarizeRedemptionBackstops(metadata: Record<string, unknown>): string[] {
  const synced = readNumber(metadata.synced);
  const configured = readNumber(metadata.configured);
  const activeConfigured = readNumber(metadata.activeConfigured);
  const cacheAbsentConfigured = readNumber(metadata.cacheAbsentConfigured);
  const failed = readNumber(metadata.failed);
  const resolved = readNumber(metadata.resolved);
  const activeResolved = readNumber(metadata.activeResolved);
  const unresolved = readNumber(metadata.unresolved);
  const unresolvedMissingCapacity = readNumber(metadata.unresolvedMissingCapacity);
  // The tolerance grades runtime missing capacity only; structural rows are
  // config/capability-derived and published separately. Legacy generations
  // without the field are graded on their total, as before.
  const structuralMissingCapacity = readNumber(metadata.structuralMissingCapacity);
  const runtimeMissingCapacity = unresolvedMissingCapacity == null
    ? null
    : unresolvedMissingCapacity - Math.min(Math.max(structuralMissingCapacity ?? 0, 0), unresolvedMissingCapacity);
  const unresolvedCritical = readNumber(metadata.unresolvedCritical);
  const availabilityDegraded = readNumber(metadata.availabilityDegraded);
  const missingCapacityOkThreshold = readNumber(metadata.missingCapacityOkThreshold);
  const coverageRatio = readNumber(metadata.coverageRatio);
  const dynamic = readNumber(metadata.dynamic);
  const estimated = readNumber(metadata.estimated);
  const staticCount = readNumber(metadata.static);
  const missingFromCacheSample = readArray(metadata.missingFromCache)?.length ?? 0;
  const missingFromCacheTruncated = readBoolean(metadata.missingFromCacheTruncated) === true;
  const resolvedNumerator = activeResolved ?? resolved;
  const resolvedDenominator = activeConfigured ?? configured;
  const resolvedExtraConfigured =
    activeConfigured != null && configured != null && activeConfigured !== configured
      ? ` of ${configured} configured`
      : "";

  return [
    synced != null && configured != null
      ? `synced ${synced}/${configured}${failed != null && failed > 0 ? `, failed ${failed}` : ""}`
      : null,
    resolvedNumerator != null
      ? `resolved ${resolvedNumerator}${resolvedDenominator != null ? `/${resolvedDenominator}` : ""}${coverageRatio != null ? ` (${Math.round(coverageRatio * 100)}%)` : ""}${resolvedExtraConfigured}${unresolved != null && unresolved > 0 ? `, unrated ${unresolved}` : ""}`
      : null,
    unresolvedMissingCapacity != null && runtimeMissingCapacity != null && unresolvedMissingCapacity > 0
      && unresolvedCritical === 0 && missingCapacityOkThreshold != null
      ? `missing-capacity tail ${unresolvedMissingCapacity}`
        + (structuralMissingCapacity != null && structuralMissingCapacity > 0
          ? ` (${structuralMissingCapacity} structural, ${runtimeMissingCapacity} runtime)`
          : "")
        + (runtimeMissingCapacity <= missingCapacityOkThreshold
          ? ` within ${missingCapacityOkThreshold}-coin tolerance`
          : ` exceeds ${missingCapacityOkThreshold}-coin tolerance`)
      : null,
    availabilityDegraded != null && availabilityDegraded > 0
      ? `availability impaired ${availabilityDegraded}`
      : null,
    dynamic != null || estimated != null || staticCount != null
      ? `source mix${dynamic != null ? ` dynamic ${dynamic}` : ""}${estimated != null ? `, estimated ${estimated}` : ""}${staticCount != null ? `, static ${staticCount}` : ""}`
      : null,
    cacheAbsentConfigured != null && cacheAbsentConfigured > 0
      ? `missing from cache ${cacheAbsentConfigured}`
      : missingFromCacheSample > 0
        ? `missing from cache ${missingFromCacheTruncated ? "≥" : ""}${missingFromCacheSample}`
        : null,
  ].filter((line): line is string => line != null);
}

function summarizeTelegramAlerts(metadata: Record<string, unknown>): string[] {
  const safetyAlertSourceState = readString(metadata.safetyAlertSourceState);
  const safetyAlertSourceAgeSeconds = readNumber(metadata.safetyAlertSourceAgeSeconds);
  const safetyAlertsSuppressed = readBoolean(metadata.safetyAlertsSuppressed);
  const safetyAlertSourceGeneration = readString(metadata.safetyAlertSourceGeneration);

  return [
    safetyAlertSourceState ? `safety source ${safetyAlertSourceState}` : null,
    safetyAlertsSuppressed ? "safety alerts suppressed" : null,
    safetyAlertSourceAgeSeconds != null ? `source age ${safetyAlertSourceAgeSeconds}s` : null,
    safetyAlertSourceGeneration ? `generation ${safetyAlertSourceGeneration}` : null,
  ].filter((line): line is string => line != null);
}

function summarizeSnapshotSupply(metadata: Record<string, unknown>): string[] {
  const reason = readString(metadata.reason);
  const validRows = readNumber(metadata.validRows);
  const expectedCount = readNumber(metadata.expectedCount);
  const invalidSupplyIds = readStringArray(metadata.invalidSupplyIds);
  const missingActiveIds = readStringArray(metadata.missingActiveIds);

  return [
    reason ? `reason ${reason}` : null,
    validRows != null && expectedCount != null ? `active supply coverage ${validRows}/${expectedCount}` : null,
    invalidSupplyIds.length > 0 ? `invalid supply ${invalidSupplyIds.join(", ")}` : null,
    missingActiveIds.length > 0 ? `missing active ${missingActiveIds.join(", ")}` : null,
  ].filter((line): line is string => line != null);
}

function summarizeTelegramWatchdog(metadata: Record<string, unknown>): string[] {
  const pending = readRecord(metadata.pendingBacklog);
  const safety = readRecord(metadata.safetySource);
  const zeroSend = readRecord(metadata.zeroSend);
  const executionUnknown = readNumber(pending?.executionUnknown);
  const oldestUnknownAgeSec = readNumber(pending?.oldestExecutionUnknownAgeSec);

  return [
    pending && readBoolean(pending.triggered) ? "pending-delivery incident triggered" : null,
    executionUnknown != null && executionUnknown > 0 ? `execution unknown ${executionUnknown}` : null,
    oldestUnknownAgeSec != null ? `oldest ambiguous effect ${oldestUnknownAgeSec}s` : null,
    pending ? readString(pending.detail) : null,
    safety && readBoolean(safety.triggered) ? "safety-source incident triggered" : null,
    zeroSend && readBoolean(zeroSend.triggered) ? "zero-send incident triggered" : null,
  ].filter((line): line is string => line != null);
}

function formatBreachList(value: unknown): string {
  const items = readArray(value);
  if (!items || !items.every((item): item is string => typeof item === "string" && item.trim().length > 0)) {
    return "unavailable";
  }
  return items.length > 0 ? items.join(", ") : "none";
}

function summarizeCronDurationWatchdog(metadata: Record<string, unknown>): string[] {
  return [
    `runtime breaches ${formatBreachList(metadata.runtimeBreaching)}`,
    `slot abandonment ${formatBreachList(metadata.slotAbandonmentBreaching)}`,
  ];
}

function summarizeCronSentinel(metadata: Record<string, unknown>): string[] {
  const mode = readString(metadata.mode);
  const sources = readRecord(metadata.sources);
  const sourceStatuses = sources
    ? Object.entries(sources).map(([source, value]) => {
        const record = readRecord(value);
        const status = readString(record?.status);
        const reason = readString(record?.reason) ?? readString(readRecord(record?.metadata)?.reason) ?? readString(record?.error);
        return `${source}${status ? ` ${status}` : ""}${reason ? ` (${reason})` : ""}`;
      })
    : [];
  const durationMetadata = readRecord(readRecord(sources?.duration)?.metadata);

  return [
    mode ? `mode ${mode}` : null,
    sourceStatuses.length > 0 ? `sources ${sourceStatuses.join(", ")}` : null,
    ...(durationMetadata ? summarizeCronDurationWatchdog(durationMetadata) : []),
  ].filter((line): line is string => line != null);
}

const SUMMARIZER_BY_JOB: Record<string, (metadata: Record<string, unknown>) => string[]> = {
  "sync-stablecoins": summarizeStablecoins,
  "status-self-check": summarizeStatusSelfCheck,
  "sync-dex-discovery": summarizeDexDiscovery,
  "sync-dex-liquidity": summarizeDexLiquidity,
  "sync-blacklist": summarizeBlacklist,
  "sync-mint-burn": summarizeMintBurn,
  "sync-mint-burn-extended": summarizeMintBurn,
  "sync-live-reserves": summarizeLiveReserves,
  "sync-redemption-backstops": summarizeRedemptionBackstops,
  "dispatch-telegram-alerts": summarizeTelegramAlerts,
  "snapshot-supply": summarizeSnapshotSupply,
  "telegram-degradation-watchdog": summarizeTelegramWatchdog,
  "cron-sentinel": summarizeCronSentinel,
};

export function summarizeCronMetadata(
  job: string,
  metadata: Record<string, unknown> | undefined,
  degradedReason?: string,
): string[] {
  const reason = degradedReason?.trim() || readString(metadata?.reason)?.trim();
  const summaryMetadata = metadata && reason && reason !== metadata.reason ? { ...metadata, reason } : metadata;
  const lines = [
    ...(summaryMetadata ? SUMMARIZER_BY_JOB[job]?.(summaryMetadata) ?? [] : []),
    ...getCronQualityReasons(metadata).map((reason) => `finding ${reason}`),
  ];
  const pressure = ResourcePressureSchema.safeParse(metadata?.resourcePressure);
  if (pressure.success) {
    const value = pressure.data;
    lines.push(
      `resource ${value.phase} @${value.observedAt}: ${value.guard}`,
      `intake ${value.intakeBytes == null ? "unavailable" : `${value.intakeBytes} bytes`} (${value.intakeBasis}); estimated cache ${value.cacheBytes == null ? "unavailable" : `${value.cacheBytes} bytes`} (${value.cacheBasis})`,
      `rejected bodies ${value.rejectedBodies ?? "unavailable"}; platform ${value.platformOutcome ?? "unavailable"}; heap unavailable`,
    );
  } else if (metadata?.resourcePressure !== undefined) {
    lines.push("resource evidence unavailable");
  }
  if (reason && !lines.some((line) => line.includes(reason))) lines.push(`reason ${reason}`);
  return lines;
}
