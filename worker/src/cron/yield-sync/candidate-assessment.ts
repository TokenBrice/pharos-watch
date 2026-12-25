import type { YieldType } from "@shared/types/yield-vocabulary";
import type {
  YieldCalculationMode,
  YieldEvidenceClass,
  YieldSafetyProvenance,
  YieldSafetyReason,
} from "@shared/types/yield";
import {
  derivePysSourceRiskPenalty,
  PYS_MAX_SOURCE_RISK_PENALTY,
  type PysSourceRiskPenaltyInput,
  PYS_DEFAULT_SAFETY_SCORE as DEFAULT_SAFETY_SCORE,
} from "@shared/lib/yield-scoring";
import { isClocklessProviderSource } from "@shared/lib/yield-source-cadence";
import { resolveBenchmarkForStablecoin } from "./benchmarks";
import {
  classifyYieldBenchmarkFreshness,
  getYieldBenchmarkComparisonApy,
  getYieldBenchmarkRecordMaxAgeSeconds,
  YIELD_BENCHMARK_RECORD_MAX_AGE_SEC,
  type YieldBenchmarkFreshness,
} from "@shared/lib/yield-benchmark-freshness";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  qualifyYieldEvidence,
  classifyYieldSourceAgeTier,
  getComparisonAnchorStaleThresholdMs,
  getRankingStaleThresholdMs,
  isDefiLlamaDataSource,
  readDefiLlamaBatchTimestamp,
} from "../../lib/yield-ranking-helpers";
import type { ResolvedYield } from "./types";
import { buildHistoryKey, pickHistoryRowsForSource } from "./history-evidence";
import { resolveDependencyConcentration } from "@shared/lib/yield-source-risk-registry";
import { isCoinSupplyTvlSource, resolveYieldRowSafety } from "@shared/lib/yield-opportunity-risk";
import { resolveYieldBenchmarkDependencies } from "../../lib/yield-config/yield-benchmark-dependencies";
import { buildOnChainSourceKey } from "../../lib/yield-utils";
import { resolveLinkedVariantSourceOwnerId } from "../../lib/yield-source-links";
import type {
  ConfidenceTier,
  EvaluatedYieldSource,
  EvaluateYieldSourcesInput,
  PreparedYieldEvaluation,
  ResolvedYieldEntryWithYield,
} from "./evaluation";
import {
  resolveYieldSourceLabel,
  resolveYieldTypeLabel,
  resolveYieldVenueProtocol,
  resolveYieldRewardShare,
} from "./source-risk";
import { resolvePenaltyOrderingFields } from "./candidate-scoring";
import { computeYieldCandidateStatistics } from "./candidate-statistics";

/** Third-party venues: their API describes the venue, not what the coin itself earns. */
const EXTERNAL_VENUE_YIELD_TYPES: ReadonlySet<YieldType | undefined> = new Set<YieldType>(["lending-opportunity", "structured-tranche"]);

function getConfidenceTier(source: Pick<ResolvedYield, "dataSource" | "yieldType">): ConfidenceTier {
  if (EXTERNAL_VENUE_YIELD_TYPES.has(source.yieldType)) return "discovered";

  switch (source.dataSource) {
    case "onchain":
    case "rate-derived":
      return "deterministic";
    case "defillama":
    case "protocol-api":
      return "curated";
    case "defillama-auto":
      return "discovered";
    case "price-derived":
    default:
      return "fallback";
  }
}

function resolveCalculationMode(source: ResolvedYield): YieldCalculationMode {
  if (source.dataSource === "rate-derived") return "benchmark-model";
  if (source.dataSource === "price-derived") return "price-return";
  if (source.exchangeRate != null || source.comparisonAnchorObservedAt != null) {
    return "exchange-rate-math";
  }
  if (source.dataSource === "onchain") return "direct-read";
  return "market-api";
}

export function resolveEvidenceClass(source: ResolvedYield): YieldEvidenceClass {
  if (EXTERNAL_VENUE_YIELD_TYPES.has(source.yieldType)) return "discovered-observation";

  switch (source.dataSource) {
    case "onchain":
      return "direct-onchain";
    case "protocol-api":
      return source.sourceKey.startsWith("protocol-api:vaults-fyi:")
        ? "curated-observation"
        : "direct-first-party";
    case "defillama":
      return "curated-observation";
    case "defillama-auto":
      return "discovered-observation";
    case "rate-derived":
      return "modeled-proxy";
    case "price-derived":
    default:
      return "fallback";
  }
}

const LOW_SOURCE_TVL_USD = 250_000;

/**
 * A coin that earns the yield itself is its own venue, so its TVL is its
 * published supply on all chains, not the one vault or pool the rate was
 * read from. A missing supply stays null. Deposit venues and price-derived
 * proxies keep their own figure, and so does the parent row a vault projects.
 */
function withPublishedTvl(
  stablecoinId: string,
  source: ResolvedYield,
  yieldType: YieldType,
  supplyById: ReadonlyMap<string, number> | undefined,
): ResolvedYield {
  const { dataSource, sourceKey } = source;
  if (!isCoinSupplyTvlSource(WORKER_TRACKED_META_BY_ID.get(stablecoinId), { yieldType, dataSource, sourceKey })) return source;
  return {
    ...source,
    sourceTvlUsd: supplyById?.get(stablecoinId) ?? null,
    sourceTvlFromPool: undefined,
    sourceTvlBasis: "coin-supply",
  };
}

function computeSourceDepthRatio(sourceTvlUsd: number | null, supplyUsd: number | null | undefined): number | null {
  if (
    typeof sourceTvlUsd !== "number" ||
    !Number.isFinite(sourceTvlUsd) ||
    sourceTvlUsd < 0 ||
    typeof supplyUsd !== "number" ||
    !Number.isFinite(supplyUsd) ||
    supplyUsd <= 0
  ) {
    return null;
  }
  return sourceTvlUsd / supplyUsd;
}

function computeSourceAgeSeconds(startSec: number, sourceObservedAt: number | null | undefined): number | null {
  if (typeof sourceObservedAt !== "number" || !Number.isFinite(sourceObservedAt) || sourceObservedAt < 0) {
    return null;
  }
  return Math.max(0, Math.trunc(startSec - sourceObservedAt));
}

function resolveTransportAgeSeconds(input: EvaluateYieldSourcesInput, source: ResolvedYield) {
  if (!isDefiLlamaDataSource(source.dataSource)) return computeSourceAgeSeconds(input.startSec, source.sourceFetchedAt);
  const { dlPoolsMeta, dlPoolsAssessedAt = input.startSec } = input;
  const batchAt = dlPoolsMeta?.mode === "unavailable" ? null : readDefiLlamaBatchTimestamp(dlPoolsMeta?.updatedAt, dlPoolsAssessedAt);
  return batchAt == null ? null : dlPoolsAssessedAt - batchAt;
}

function assessYieldQuote(
  input: EvaluateYieldSourcesInput,
  stablecoinId: string,
  y: ResolvedYield,
  prepared: PreparedYieldEvaluation,
  productFreshness: YieldBenchmarkFreshness | undefined,
) {
  const { sourceKey } = y;
  const historySelection = pickHistoryRowsForSource(
    stablecoinId,
    sourceKey,
    y.dataSource,
    input.sourceHistory,
    input.onChainCompatibilityHistoryById,
    input.legacyDeterministicOnChainHistoryById,
    input.legacyHistoryById,
    prepared.resolvedCountByCoin,
  );
  const historyRows = historySelection.rows;
  const sourceObservedAt = y.sourceObservedAt ?? null;
  const sourceAgeSeconds = computeSourceAgeSeconds(input.startSec, sourceObservedAt);
  const transportAgeSeconds = resolveTransportAgeSeconds(input, y);
  const transportKnown = transportAgeSeconds != null && Number.isFinite(transportAgeSeconds) && transportAgeSeconds >= 0;
  const transportOverdue = y.dataSource !== "rate-derived" && transportKnown
    && transportAgeSeconds * 1000 > getRankingStaleThresholdMs(y.dataSource, sourceKey);
  const comparisonAnchorAgeSeconds = computeSourceAgeSeconds(input.startSec, y.comparisonAnchorObservedAt);
  const staleComparisonAnchor = comparisonAnchorAgeSeconds != null && comparisonAnchorAgeSeconds * 1000 >
    getComparisonAnchorStaleThresholdMs(y.dataSource, sourceKey);
  const ageTier = classifyYieldSourceAgeTier({
    dataSource: y.dataSource, sourceKey, sourceAgeSeconds, sourceObservedAt, nowSec: input.startSec,
    productFreshness,
  });
  const sourceOverdue = ageTier === "aging" || ageTier === "stale";
  const sourceFreshness: EvaluatedYieldSource["sourceFreshness"] = staleComparisonAnchor || transportOverdue || ageTier === "stale"
    ? "stale" : ageTier === "unknown" ? "unknown" : "fresh";
  const { distinctObservationDays30d: observationCount30d, ...statistics } = computeYieldCandidateStatistics(
    y, historyRows, historySelection.usedLegacyHistory, input.startSec, input.sevenDaysAgoSec, sourceFreshness,
  );
  const { apy30dSampleMean } = statistics;
  const anomalies: string[] = [];
  if (historySelection.usedLegacyHistory) anomalies.push("legacy-history-fallback");
  if (y.sourceTvlUsd != null && y.sourceTvlUsd < LOW_SOURCE_TVL_USD) anomalies.push("low-source-tvl");
  if (historyRows.length > 0 && apy30dSampleMean > 0 && y.currentApy / apy30dSampleMean > 2) anomalies.push("source-yield-spike");
  if (historyRows.length > 0 && apy30dSampleMean > 0.5 && y.currentApy === 0) anomalies.push("source-zero-vs-history");
  if (staleComparisonAnchor) anomalies.push("anchor-stale");
  if (sourceFreshness === "stale") anomalies.push("source-stale");
  if (sourceFreshness === "unknown") anomalies.push("source-freshness-unknown");
  return {
    ...statistics,
    observationCount30d,
    currentApy: y.currentApy,
    sourceObservedAt,
    sourceFetchedAt: y.sourceFetchedAt,
    comparisonAnchorObservedAt: y.comparisonAnchorObservedAt ?? null,
    sourceFreshness,
    sourceOverdue,
    deliveryFresh: sourceObservedAt == null && transportKnown && !transportOverdue
      && (isDefiLlamaDataSource(y.dataSource) || isClocklessProviderSource(sourceKey)),
    anomalies,
    usedLegacyHistory: historySelection.usedLegacyHistory,
    rejected: input.safetySnapshotAvailable === false || sourceFreshness === "stale"
      || (sourceFreshness === "unknown" && (!transportKnown || y.dataSource === "rate-derived")),
  };
}

export function assessYieldSourceGroup(
  input: EvaluateYieldSourcesInput,
  stablecoinId: string,
  entries: ResolvedYieldEntryWithYield[],
  prepared: PreparedYieldEvaluation,
) {
  const defaultSafetyIds = new Set<string>();
  const previousBestSourceKey = input.prevBestSourceKeyByCoin.get(stablecoinId) ?? null;
  const priorSwitches30d = input.sourceSwitchCount30dByCoin?.get(stablecoinId) ?? 0;
  // Derived penalty inputs per source key, kept so the row that wins can be re-derived
  // with its true 30d count after the arbitration role is known.
  const derivedPenaltyInputByKey = new Map<string, PysSourceRiskPenaltyInput>();

  const provisional: EvaluatedYieldSource[] = [];
  const finalizedProjections: EvaluatedYieldSource[] = [];
  for (const entry of entries) {
    const { yield: resolvedYield, vaultQuote } = entry;
    const yieldType = resolveYieldTypeLabel({
      id: stablecoinId,
      dataSource: resolvedYield.dataSource,
      explicitType: resolvedYield.yieldType,
    });
    const y = withPublishedTvl(stablecoinId, resolvedYield, yieldType, input.stablecoinSupplyById);
    const sourceKey = y.sourceKey;
    const sourceLabel = resolveYieldSourceLabel({
      id: stablecoinId,
      dataSource: y.dataSource,
      project: y.project,
      explicitSource: y.yieldSource,
    });
    const yieldSource = y.returnDenomination ? `${sourceLabel} (${y.returnDenomination})` : sourceLabel;
    const safetySnapshotUnavailable = input.safetySnapshotAvailable === false;
    const safety = safetySnapshotUnavailable ? undefined : input.safetyScores.get(stablecoinId);
    if (safety == null) defaultSafetyIds.add(stablecoinId);
    const linkedVariantOwnerId = resolveLinkedVariantSourceOwnerId(stablecoinId, sourceKey);
    const linkedVariantSafety = linkedVariantOwnerId == null
      ? undefined
      : safetySnapshotUnavailable
        ? undefined
        : input.safetyScores.get(linkedVariantOwnerId) ?? null;
    // Canonical safety-resolution ladder (yield v8.33): the same
    // `resolveYieldRowSafety` the read path runs during live-safety hydration.
    // Opportunity-level risk for external opportunities (yield v8.32): the
    // underlying stablecoin's report card is one component, not the score.
    // Royco Dawn tranches keep their bespoke market-health model and publish
    // the same contract; missing critical market evidence produces NR.
    const safetyResolution = resolveYieldRowSafety({
      yieldType,
      underlyingSafety: safety,
      defaultSafetyScore: DEFAULT_SAFETY_SCORE,
      safetySnapshotUnavailable,
      // A8: one venue resolver. The same call feeds the published row
      // (`buildYieldSourceRisk`), so a row can no longer be scored against one
      // venue and labelled with another — explicit venueProtocol, then the
      // variant child-id map, then the DeFiLlama project slug, then the
      // sourceKey route.
      venueProtocolHint: resolveYieldVenueProtocol({
        venueProtocol: y.sourceRisk?.venueProtocol ?? y.venueProtocol ?? null,
        sourceKey: y.sourceKey,
        project: y.project ?? null,
        stablecoinId,
      }),
      sourceRisk: y.sourceRisk ?? null,
      sourceTvlUsd: y.sourceTvlUsd,
      ratedProvenance: "cached-publish",
      linkedVariantSafety,
    });
    const {
      underlyingSafetyGrade,
      usedDefaultSafety,
      venueRiskWeighted: resolvedVenueRiskWeighted,
      venueRiskTier: resolvedVenueRiskTier,
    } = safetyResolution;
    const safetyScore = safetyResolution.safetyScore;
    const safetyGrade = safetyResolution.safetyGrade;
    const safetyProvenance: YieldSafetyProvenance = safetyResolution.safetyProvenance;
    const safetyReason: YieldSafetyReason | null = safetyResolution.safetyReason;
    let sourceRisk = safetyResolution.sourceRisk;
    const benchmarkSelection = resolveBenchmarkForStablecoin({
      stablecoinId,
      benchmarks: input.riskFreeRates,
      benchmarkCurrency: y.benchmarkOverrideKey ?? null,
    });
    const benchmarkMeta = benchmarkSelection.meta;
    // B24: the published currency is the benchmark's own, so an alternative USD
    // benchmark (USD_EFFR) is not re-based against the USD T-bill rate.
    const benchmarkCurrency = benchmarkMeta.currency ?? benchmarkSelection.key;
    const benchmarkUnitMismatch = y.returnDenomination != null && y.returnDenomination !== benchmarkCurrency;
    const benchmarkRate = benchmarkUnitMismatch ? null : getYieldBenchmarkComparisonApy({
      key: benchmarkSelection.key, source: benchmarkMeta.source, rate: benchmarkMeta.rate,
    });
    const returnDenomination = vaultQuote ? vaultQuote.returnDenomination
      : y.returnDenomination ?? (y.dataSource === "price-derived"
        ? "USD" : WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.flags.pegCurrency ?? null);
    const prevExchangeRate = vaultQuote ? vaultQuote.prevExchangeRate
      : sourceKey === buildOnChainSourceKey(stablecoinId) ? input.tier1PrevRates.get(stablecoinId) ?? null : null;
    const sourceDepthRatio = computeSourceDepthRatio(y.sourceTvlUsd, input.stablecoinSupplyById?.get(stablecoinId));

    // Use the same assessment clock as the hurdle and prepared USD re-base;
    // the run's source-observation clock must not give references a second verdict.
    const benchmarkDependencies = resolveYieldBenchmarkDependencies({
      stablecoinId,
      dataSource: y.dataSource,
      sourceKey,
      benchmarks: input.riskFreeRates,
      benchmarkCurrency,
    });
    const productKey = benchmarkDependencies.productKey;
    const sourceMaxAgeSeconds = productKey == null ? undefined : getYieldBenchmarkRecordMaxAgeSeconds(
      productKey, benchmarkDependencies.productMeta?.recordDate,
    );
    const quote = vaultQuote ?? assessYieldQuote(
      input, stablecoinId, y, prepared, productKey == null ? undefined : benchmarkDependencies.productFreshness,
    );
    const {
      currentApy, sourceObservedAt, sourceFetchedAt, sourceFreshness, sourceObservationVerified,
      comparisonAnchorObservedAt, apy7d, apy30d, apy30dSampleMean, apy30dAnchorObservedAt, yieldStability,
      apyVarianceScore, stdDev30d, apyMin30d, apyMax30d, observationCount30d, usedLegacyHistory,
    } = quote;
    // A9: the penalty input and the published field resolve the reward share
    // through the same helper, so a base-only payload (apyReward null while
    // apyBase already equals the current APY) scores the same zero it publishes.
    const rewardShare = resolveYieldRewardShare({
      apyReward: y.apyReward,
      apyBase: y.apyBase,
      currentApy,
    });
    const sourceOverdue = "sourceOverdue" in quote ? quote.sourceOverdue : quote.warnings.includes("aging");
    // Supply is compared with the supply pipeline's own week-ago figure: stored history can hold a venue's size.
    // A parent row shows the vault's assets, so it cannot borrow the vault coin's week-ago supply.
    const prevTvlUsd = vaultQuote ? (vaultQuote.sourceTvlBasis ? null : vaultQuote.prevTvlUsd)
      : y.sourceTvlBasis === "coin-supply" ? input.stablecoinPrevWeekSupplyById.get(stablecoinId) ?? null
      : y.sourceTvlFromPool ? null : usedLegacyHistory
      ? (input.legacyPrevTvlById.get(stablecoinId) ?? null)
      : (input.prevTvlBySource.get(buildHistoryKey(stablecoinId, sourceKey)) ?? null);
    const excessYield = benchmarkRate == null ? null : apy30d - benchmarkRate;
    // A1: classify the benchmark entry from the feed's own health only. A
    // `fallback-usd` selection is a documented per-row methodology decision
    // (the peg has no native feed), not a degraded feed, so it must not emit
    // `benchmark-degraded` or cap the row at `estimated`.
    // A2: the entry's own observation age is part of that health — the row's
    // benchmark is judged against its key's record bound (USD 5d, CAD 8d, ...).
    const benchmarkFreshness = benchmarkUnitMismatch ? undefined : classifyYieldBenchmarkFreshness({ ...benchmarkMeta, key: benchmarkSelection.key }, {
      recordDate: benchmarkMeta.recordDate,
      maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC[benchmarkSelection.key],
    });
    const rowReferenceBenchmarkFreshness = benchmarkDependencies.referenceFreshness;
    const referenceBenchmarkDegraded = rowReferenceBenchmarkFreshness !== "healthy";
    const calculationMode = resolveCalculationMode(y);
    const evidenceClass = resolveEvidenceClass(y);
    const evidenceAssessment = qualifyYieldEvidence({
      safety: safetyResolution,
      evidenceClass,
      sourceFreshness,
      deliveryFresh: "deliveryFresh" in quote && quote.deliveryFresh,
      // A missing hurdle fails the same completeness check as a stale hurdle.
      benchmarkFreshness: benchmarkFreshness ?? "stale",
      referenceBenchmarkFreshness: rowReferenceBenchmarkFreshness,
      sourceDepthRatio,
      observationCount30d,
      apyBase: y.apyBase,
      apyReward: y.apyReward,
      warnings: sourceFreshness === "stale" ? ["data-stale"]
        : sourceFreshness === "unknown" ? ["data-freshness-unknown"] : [],
    });
    const { evidenceCompleteness, scoreQualification } = evidenceAssessment;
    const effectiveScoreQualification = safetySnapshotUnavailable ? "NR" : scoreQualification;
    const scoreQualified = effectiveScoreQualification !== "NR";
    // Reviewer-set cross-venue dependency concentration (yield v8.292): resolve by
    // stablecoin id and attach it so it both penalizes PYS and surfaces on the row.
    const dependencyConcentration =
      sourceRisk?.dependencyConcentration ?? resolveDependencyConcentration(stablecoinId);
    if (dependencyConcentration && !sourceRisk?.dependencyConcentration) {
      sourceRisk = { ...(sourceRisk ?? {}), dependencyConcentration };
    }
    const derivedPenaltyInput: PysSourceRiskPenaltyInput = {
      rewardShare,
      sourceDepthRatio,
      sourceOverdue,
      sourceSwitchCount30d: priorSwitches30d,
      observationCount30d,
      venueRiskTier: resolvedVenueRiskTier,
      venueRiskWeighted: resolvedVenueRiskWeighted,
      dependencyConcentrationSeverity: dependencyConcentration?.severity ?? null,
    };
    let sourceRiskPenaltyInput = sourceRisk?.sourceRiskPenalty ?? null;
    if (sourceRiskPenaltyInput == null) {
      derivedPenaltyInputByKey.set(sourceKey, derivedPenaltyInput);
      // B3: arbitration basis = pre-run count, no switch term (never saturated).
      // The flat switch margin is applied after rejections are known, so the
      // margin and the 30d count share one still-candidate predicate (B2/F4).
      sourceRiskPenaltyInput = Math.min(
        PYS_MAX_SOURCE_RISK_PENALTY,
        derivePysSourceRiskPenalty(derivedPenaltyInput),
      );
    }
    const evidenceNullReason = benchmarkUnitMismatch ? "missing-inputs" : evidenceAssessment.evidenceNullReason;

    const penaltyDerivedFields = resolvePenaltyOrderingFields({
      apy30d,
      safetyScore,
      apyVarianceScore,
      benchmarkRate,
      benchmarkCurrency,
      // Re-base every row onto the reference (USD) risk-free rate (yield v8.43) so a
      // non-USD peg's inflation/policy-rate compensation is not scored as excess yield.
      // A3: null when the USD reference itself is degraded/stale.
      usdBenchmarkRate: prepared.usdBenchmarkRate,
      sourceRiskPenalty: sourceRiskPenaltyInput,
      safetySnapshotUnavailable,
      evidenceNullReason,
    });
    const yieldToRisk = !safetySnapshotUnavailable && 101 - safetyScore > 0 ? apy30d / (101 - safetyScore) : null;

    const anomalies = quote.anomalies.filter((reason) =>
      !reason.startsWith("safety-") && !reason.startsWith("benchmark-") && reason !== "previous-source-transiently-missing",
    );
    if (!usedDefaultSafety && underlyingSafetyGrade === "NR") anomalies.push("safety-unrated");
    if (usedDefaultSafety) anomalies.push("safety-missing");
    if (benchmarkFreshness === "degraded") anomalies.push("benchmark-degraded");
    if (benchmarkFreshness === "stale") anomalies.push("benchmark-stale");

    const freshnessWarnings = evidenceAssessment.warnings;
    if (sourceOverdue && sourceFreshness === "fresh") freshnessWarnings.push("aging");
    if (benchmarkUnitMismatch) freshnessWarnings.push("benchmark-unit-mismatch");
    if (benchmarkFreshness === "degraded") freshnessWarnings.push("benchmark-degraded");
    if (benchmarkFreshness === "stale") freshnessWarnings.push("benchmark-stale");
    // A3: the row's score is no longer re-based on the USD reference, so say so.
    if (referenceBenchmarkDegraded) freshnessWarnings.push("reference-benchmark-degraded");

    const candidate: EvaluatedYieldSource = {
      id: stablecoinId,
      symbol: entry.symbol,
      sourceKey,
      yieldSource,
      yieldType,
      currentApy,
      apyBase: y.apyBase,
      apyReward: y.apyReward,
      sourcePool: y.sourcePool,
      sourceTvlUsd: y.sourceTvlUsd,
      sourceTvlFromPool: y.sourceTvlFromPool,
      sourceTvlBasis: y.sourceTvlBasis,
      venueProtocol: y.project ?? null,
      venueChain: y.chain ?? null,
      sourceRisk,
      ...penaltyDerivedFields,
      dataSource: y.dataSource,
      exchangeRate: y.exchangeRate,
      sourceObservedAt,
      sourceFetchedAt,
      sourceObservationVerified,
      sourceMaxAgeSeconds,
      returnDenomination,
      comparisonAnchorObservedAt,
      apy7d,
      apy30d,
      apy30dSampleMean,
      apy30dAnchorObservedAt,
      apyVarianceScore,
      stdDev30d,
      apyMin30d,
      apyMax30d,
      yieldStability,
      safetyScore,
      safetyGrade,
      safetyProvenance,
      safetyReason,
      safetyScoreIdentity: input.safetyScoreIdentity ?? null,
      yieldToRisk,
      excessYield,
      benchmarkKey: benchmarkSelection.key,
      benchmarkLabel: benchmarkMeta.label ?? benchmarkSelection.key,
      benchmarkCurrency: benchmarkMeta.currency ?? benchmarkSelection.key,
      benchmarkRate,
      usdBenchmarkRate: prepared.usdBenchmarkRate,
      benchmarkRecordDate: benchmarkMeta.recordDate,
      benchmarkIsFallback: benchmarkMeta.isFallback,
      benchmarkFallbackMode: benchmarkMeta.fallbackMode,
      benchmarkSelectionMode: benchmarkSelection.selectionMode,
      benchmarkIsProxy: benchmarkMeta.isProxy ?? false,
      benchmarkMeta,
      sourceFreshness,
      benchmarkFreshness,
      calculationMode,
      evidenceClass,
      evidenceCompleteness,
      scoreQualification: effectiveScoreQualification,
      scoreQualified,
      prevExchangeRate,
      prevTvlUsd,
      sourceDepthRatio,
      observationCount30d,
      sourceSwitchCount30d: null,
      anomalies,
      warnings: freshnessWarnings,
      confidenceTier: getConfidenceTier(y),
      // Missing opportunity evidence withholds PYS but still leaves the observed APY publishable.
      // A stale benchmark belongs to the PYS-null-reason ladder: it withholds
      // the score, not the fresh observed row.
      rejected: quote.rejected,
      usedLegacyHistory,
      usedDefaultSafety,
      previousBestSourceKey,
    };
    (vaultQuote ? finalizedProjections : provisional).push(candidate);
  }

  return { provisional, finalizedProjections, derivedPenaltyInputByKey, defaultSafetyIds, previousBestSourceKey, priorSwitches30d };
}
