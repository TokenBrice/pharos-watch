import type { SafetyScorePublicationIdentity } from "@shared/types/safety-score-publication";
import { safetyScorePublicationIdentitiesShareScoringContract } from "@shared/lib/safety-score-publication";
import { isYieldSafetyFallbackWithinWindow } from "@shared/lib/yield-safety-fallback";
import {
  YIELD_BENCHMARK_KEY_CURRENCY,
  type YieldCalculationMode,
  type YieldEvidenceClass,
  type YieldRanking,
  type YieldRankingsResponse,
  type YieldSafetyReason,
} from "@shared/types/yield";
import {
  yieldStabilityToApyVarianceScore,
  PYS_DEFAULT_SAFETY_SCORE as DEFAULT_SAFETY_SCORE,
} from "@shared/lib/yield-scoring";
import { numberValue as finiteNumber } from "@shared/lib/type-guards";
import { resolveYieldRowSafety, stripSafetyDerivedSourceRisk } from "@shared/lib/yield-opportunity-risk";
import {
  classifyYieldSourceAgeTier,
  qualifyYieldEvidence,
  scoreYieldPys,
  getRankingStaleThresholdMs,
  isComparisonAnchorStale,
  resolveEvidenceNullReason,
  type YieldSourceAgeTier,
} from "../lib/yield-ranking-helpers";
import {
  classifyYieldBenchmarkFreshness,
  getYieldBenchmarkComparisonApy,
  getYieldBenchmarkRecordMaxAgeSeconds,
  hasYieldBenchmarkUnitMismatch,
  type YieldBenchmarkFreshness,
} from "@shared/lib/yield-benchmark-freshness";
import { getUsycNavReportWindow, OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { unwrapLinkedVariantSourceKey } from "@shared/lib/yield-source-history";
import {
  buildYieldRankBaseline,
  buildYieldRankChangeAttribution,
  compareYieldRankRows,
} from "../lib/yield-rank-attribution";
import { YIELD_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/yield.generated";
import { type ActiveSafetyScoreIndex, type SafetyScoreGradeSnapshot } from "../lib/safety-score-index";
import { resolveYieldBenchmarkDependencies } from "../lib/yield-config/yield-benchmark-dependencies";
import { resolveLinkedVariantSourceOwnerId } from "../lib/yield-source-links";
import {
  getDefiLlamaDeliveryAt,
  getRowDeliveryAt,
  resolvePublishedBenchmarks,
  resolveHydratedBenchmarkFreshness,
} from "./yield-rankings-cache-freshness";

function resolveHydratedEvidenceClass(row: YieldRanking): YieldEvidenceClass {
  if (row.provenance?.evidenceClass) return row.provenance.evidenceClass;
  switch (row.dataSource) {
    case "onchain":
      return "direct-onchain";
    case "protocol-api":
      return row.provenance?.sourceKey.startsWith("protocol-api:vaults-fyi:")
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

function resolveHydratedCalculationMode(row: YieldRanking): YieldCalculationMode {
  if (row.provenance?.calculationMode) return row.provenance.calculationMode;
  if (row.dataSource === "rate-derived") return "benchmark-model";
  if (row.dataSource === "price-derived") return "price-return";
  if (row.dataSource === "onchain") return "direct-read";
  return "market-api";
}

function resolveHydratedSourceFreshness(row: YieldRanking, ageTier: YieldSourceAgeTier, deliveryStale: boolean): "fresh" | "stale" | "unknown" {
  const anchorAge = finiteNumber(row.provenance?.comparisonAnchorAgeSeconds);
  const anchorClockRejected = row.provenance?.comparisonAnchorObservedAt != null && anchorAge == null;
  const staleAnchor = isComparisonAnchorStale({
    dataSource: row.dataSource,
    sourceKey: row.provenance?.sourceKey,
    comparisonAnchorAgeSeconds: anchorAge,
    sourceObservedAt: finiteNumber(row.provenance?.sourceObservedAt),
    comparisonAnchorObservedAt: finiteNumber(row.provenance?.comparisonAnchorObservedAt),
  });
  // Retain independently degraded product-input evidence; elapsed time can
  // make a source worse, never rehabilitate a rejected observation.
  if (deliveryStale || staleAnchor || ageTier === "stale" || row.provenance?.sourceFreshness === "stale" || row.warningSignals.includes("data-stale")) return "stale";
  return anchorClockRejected || ageTier === "unknown" || row.provenance?.sourceFreshness === "unknown" ? "unknown" : "fresh";
}

/**
 * Live-safety hydration re-runs the canonical yield safety-resolution ladder
 * (`resolveYieldRowSafety`) against the freshly published report-card scores -
 * the same engine the yield-sync write path runs, so the read path re-bins
 * rather than re-deriving (ADR-19).
 */
function resolveLinkedVariantSafetyCard(
  parentId: string,
  sourceKey: string | null | undefined,
  scores: ReadonlyMap<string, SafetyScoreGradeSnapshot["cards"][number]>,
  preservePublishedSafety: boolean,
): { score: number | null; grade: string | null; pipelineGap?: boolean } | null | undefined {
  if (preservePublishedSafety) return undefined;
  const ownerId = resolveLinkedVariantSourceOwnerId(parentId, sourceKey);
  if (ownerId == null) return undefined;
  const card = scores.get(ownerId);
  if (card == null) return null;
  return {
    score: card.score ?? null,
    grade: card.grade ?? null,
    pipelineGap: card.ratingStatus === "pipeline-gap",
  };
}

function resolveHydratedSafety(params: {
  row: YieldRanking;
  safety: { score: number; grade: string } | undefined;
  linkedVariantSafety?: { score: number | null; grade: string | null; pipelineGap?: boolean } | null;
}) {
  return resolveYieldRowSafety({
    yieldType: params.row.yieldType,
    underlyingSafety: params.safety,
    defaultSafetyScore: DEFAULT_SAFETY_SCORE,
    sourceRisk: params.row.sourceRisk,
    sourceTvlUsd: params.row.sourceTvlUsd,
    ratedProvenance: "live-report-card",
    linkedVariantSafety: params.linkedVariantSafety,
  });
}

function hydrateAltSourcesWithLiveSafety(
  row: YieldRanking,
  safety: { score: number; grade: string } | undefined,
  scores: ReadonlyMap<string, SafetyScoreGradeSnapshot["cards"][number]>,
): YieldRanking["altSources"] {
  return row.altSources.map((source) => {
    const linkedVariantSafety = resolveLinkedVariantSafetyCard(row.id, source.sourceKey, scores, false);
    const { sourceRisk } = resolveYieldRowSafety({
      yieldType: source.yieldType,
      underlyingSafety: safety,
      defaultSafetyScore: DEFAULT_SAFETY_SCORE,
      sourceRisk: source.sourceRisk ?? null,
      sourceTvlUsd: source.sourceTvlUsd,
      ratedProvenance: "live-report-card",
      linkedVariantSafety,
    });
    return sourceRisk === source.sourceRisk ? source : { ...source, sourceRisk };
  });
}

interface LiveSafetyHydrationSource {
  source: "safety-score-v9-publication";
  safetyScoreIdentity: SafetyScorePublicationIdentity | null;
  publicationGenerationId: string | null;
  methodologyVersion: string | null;
  publishedAt: number | null;
  degradationReasons: string[];
}

/**
 * C17: one coverage definition for every live-safety state. A row counts as
 * covered only when its safety came from the live report card (or from an
 * opportunity score that did not substitute the default) - the previous
 * fallback-path count of `safetyScore !== null` reported the cached
 * publish-time snapshot as covered.
 */
function countRowSafetyCoverage(rankings: YieldRanking[]): {
  coveredCount: number;
  trackedCount: number;
  coverageRatio: number;
} {
  const coveredCount = rankings.filter(
    (row) =>
      (row.safetyScore != null && row.provenance?.safetyProvenance === "live-report-card") ||
      (row.safetyScore != null && row.provenance?.safetyProvenance === "opportunity-safety" && row.provenance.usedDefaultSafety !== true),
  ).length;
  const trackedCount = rankings.length;
  return {
    coveredCount,
    trackedCount,
    coverageRatio: trackedCount > 0 ? Number((coveredCount / trackedCount).toFixed(4)) : 1,
  };
}

/**
 * A3: publication re-bases a non-USD row's hurdle onto the USD reference only
 * while that entry classifies healthy on its own feed evidence; a degraded or
 * stale reference is published with re-base 0 plus a
 * `reference-benchmark-degraded` warning. The payload publishes the registry
 * entry's own evidence (`recordDate`, `maxRecordAgeSec`), so the read path
 * classifies it exactly as `prepareYieldEvaluation` does - consuming the raw
 * `riskFreeRate` regardless re-scored EUR/GBP/CHF rows ~15 points above the
 * published value.
 */
function resolvePublishedReferenceBenchmark(payload: YieldRankingsResponse, now: number): {
  freshness: YieldBenchmarkFreshness;
  usdBenchmarkRate: number | null;
} {
  const meta = payload.benchmarks?.USD ?? null;
  // A payload that publishes no registry entry cannot prove the reference
  // healthy: that is `degraded` (no re-base, rows stay `estimated`), never
  // `stale` - the reference is unverified, not known-unusable.
  const freshness =
    meta == null
      ? "degraded"
      : classifyYieldBenchmarkFreshness(meta, {
          recordDate: meta.recordDate,
          maxRecordAgeSec: getYieldBenchmarkRecordMaxAgeSeconds("USD", meta.recordDate, meta.maxRecordAgeSec),
          nowSec: now,
        });
  return {
    freshness,
    usdBenchmarkRate:
      freshness === "healthy"
        ? finiteNumber(payload.riskFreeRate) ?? (meta ? getYieldBenchmarkComparisonApy({ ...meta, key: "USD" }) : null)
        : null,
  };
}

function hydrateYieldRankingsWithLiveSafety(
  payload: YieldRankingsResponse,
  scores: ReadonlyMap<string, SafetyScoreGradeSnapshot["cards"][number]>,
  source: LiveSafetyHydrationSource,
  now: number,
  preservePublishedSafety = false,
): { payload: YieldRankingsResponse; degradationReasons: string[] } {
  // Reference (USD) risk-free rate the re-based effective yield anchors on (yield v8.43).
  const { usdBenchmarkRate } = resolvePublishedReferenceBenchmark(payload, now);
  const benchmarks = resolvePublishedBenchmarks(payload);
  const poolDeliveryAt = getDefiLlamaDeliveryAt(payload, now);
  const hydratedRows = payload.rankings
    .map((publishedRow) => {
      const benchmarkUnitMismatch = hasYieldBenchmarkUnitMismatch(publishedRow);
      const row = benchmarkUnitMismatch ? {
        ...publishedRow,
        excessYield: null,
        benchmarkKey: undefined, benchmarkLabel: undefined, benchmarkCurrency: undefined, benchmarkRate: undefined,
        benchmarkRecordDate: null, benchmarkIsFallback: false, benchmarkFallbackMode: null,
        benchmarkSelectionMode: undefined, benchmarkIsProxy: undefined,
        warningSignals: [...new Set([...publishedRow.warningSignals.filter((signal) =>
          signal !== "benchmark-stale" && signal !== "benchmark-degraded" && signal !== "reference-benchmark-degraded"),
          "benchmark-unit-mismatch"])],
        provenance: publishedRow.provenance ? {
          ...publishedRow.provenance,
          benchmarkKey: undefined, benchmarkLabel: undefined, benchmarkCurrency: undefined, benchmarkRate: undefined,
          benchmarkRecordDate: null, benchmarkIsFallback: false, benchmarkFallbackMode: null,
          benchmarkSelectionMode: undefined, benchmarkIsProxy: undefined, benchmarkFreshness: undefined,
        } : publishedRow.provenance,
      } : publishedRow;
      const benchmarkFreshness = benchmarkUnitMismatch ? "stale" : resolveHydratedBenchmarkFreshness(row, benchmarks, now);
      const evidenceClass = resolveHydratedEvidenceClass(row);
      const benchmarkCurrency =
        row.benchmarkCurrency ??
        row.provenance?.benchmarkCurrency ??
        (row.benchmarkKey != null ? YIELD_BENCHMARK_KEY_CURRENCY[row.benchmarkKey] : null) ??
        null;
      const benchmarkDependencies = resolveYieldBenchmarkDependencies({
        stablecoinId: row.id,
        dataSource: row.dataSource,
        sourceKey: row.provenance?.sourceKey,
        benchmarks: row.dataSource === "rate-derived" ? benchmarks : payload.benchmarks ?? {},
        benchmarkCurrency,
        nowSec: now,
      });
      const { productKey, productMeta, productFreshness } = benchmarkDependencies;
      const sourceKey = row.provenance?.sourceKey;
      const sourceObservedAt = row.provenance?.sourceObservedAt;
      const isUsycNav = unwrapLinkedVariantSourceKey(sourceKey) === OPTIONAL_YIELD_SOURCES.hashnote.sourceKey;
      const sourceAgeTier = classifyYieldSourceAgeTier({
        dataSource: row.dataSource, sourceKey, sourceObservedAt, nowSec: now,
        sourceAgeSeconds: finiteNumber(row.provenance?.sourceAgeSeconds),
        productFreshness: productKey == null ? undefined : productFreshness,
      });
      const deliveryAt = getRowDeliveryAt(row, poolDeliveryAt, now);
      const deliveryAgeSeconds = sourceObservedAt === null && sourceAgeTier === "unknown" && deliveryAt != null
        ? now - deliveryAt : null;
      const deliveryStale = deliveryAgeSeconds != null
        && deliveryAgeSeconds * 1000 > getRankingStaleThresholdMs(row.dataSource, sourceKey);
      const deliveryFresh = deliveryAgeSeconds != null && !deliveryStale;
      const sourceFreshness = resolveHydratedSourceFreshness(row, sourceAgeTier, deliveryStale);
      const usycWindow = isUsycNav ? getUsycNavReportWindow(sourceObservedAt) : null;
      const sourceMaxAgeSeconds = isUsycNav
        ? usycWindow && sourceObservedAt != null ? usycWindow.staleAfterSec - sourceObservedAt : null
        : productKey != null
          ? productMeta && getYieldBenchmarkRecordMaxAgeSeconds(productKey, productMeta.recordDate, productMeta.maxRecordAgeSec)
          : getRankingStaleThresholdMs(row.dataSource, sourceKey) / 1000;
      const rowReferenceBenchmarkFreshness = benchmarkDependencies.referenceFreshness;
      const referenceBenchmarkDegraded = !benchmarkUnitMismatch && rowReferenceBenchmarkFreshness !== "healthy";
      const independentWarnings = row.warningSignals.filter((signal) => {
        if (signal === "reference-benchmark-degraded") return referenceBenchmarkDegraded;
        if (signal === "aging" && (isUsycNav || productKey != null)) return sourceAgeTier === "aging";
        return true;
      });
      if (referenceBenchmarkDegraded && !independentWarnings.includes("reference-benchmark-degraded")) {
        independentWarnings.push("reference-benchmark-degraded");
      }
      if (!benchmarkUnitMismatch && benchmarkFreshness !== "healthy" && !independentWarnings.includes(`benchmark-${benchmarkFreshness}`)) {
        independentWarnings.push(`benchmark-${benchmarkFreshness}`);
      }
      // B21: second-tier observation-age signals, so a row whose source stopped
      // refreshing is not served as fresh for the whole stale window.
      if (sourceAgeTier === "aging" && !independentWarnings.includes("aging")) {
        independentWarnings.push("aging");
      }
      if (sourceFreshness === "stale" && !independentWarnings.includes("data-stale")) {
        independentWarnings.push("data-stale");
      }
      const currentSafety = preservePublishedSafety ? undefined : scores.get(row.id);
      const linkedVariantSafety = resolveLinkedVariantSafetyCard(row.id, sourceKey, scores, preservePublishedSafety);
      const pipelineGap = currentSafety?.ratingStatus === "pipeline-gap" || linkedVariantSafety?.pipelineGap === true;
      const linkedUnrated = linkedVariantSafety !== undefined
        && (linkedVariantSafety?.grade === "NR" && linkedVariantSafety.score == null);
      if (pipelineGap || (currentSafety?.grade === "NR" && currentSafety.score == null) || linkedUnrated) {
        const reason = pipelineGap ? "safety-snapshot-unavailable" as const : "report-card-grade-not-rated" as const;
        return {
          originalRow: publishedRow,
          // A row published with a rating lost it when live hydration returned
          // pipeline-gap/NR, so its movement is not an APY change. A row already
          // published as NR did not change.
          safetyChanged: row.safetyScore !== null && row.safetyGrade !== "NR",
          row: {
            ...row,
            safetyScore: null,
            safetyGrade: pipelineGap ? null : "NR" as const,
            safetyReason: reason,
            pharosYieldScore: null,
            pysNullReason: benchmarkUnitMismatch ? "missing-inputs" as const : resolveEvidenceNullReason({
              sourceFreshness, deliveryFresh, benchmarkFreshness, referenceBenchmarkFreshness: rowReferenceBenchmarkFreshness,
              opportunityEvidenceComplete: true,
            }) ?? row.pysNullReason ?? "safety-unrated" as const,
            yieldToRisk: null,
            warningSignals: [...new Set([...independentWarnings, "safety-unrated"])],
            rankChangeAttribution: removeSafetyDerivedRankChangeAttribution(row.rankChangeAttribution),
            sourceRisk: row.sourceRisk ? {
              ...stripSafetyDerivedSourceRisk(row.sourceRisk),
              underlyingSafetyGrade: pipelineGap ? null : "NR",
            } : null,
            altSources: row.altSources.map((alternate) => ({
              ...alternate,
              sourceRisk: alternate.sourceRisk ? {
                ...stripSafetyDerivedSourceRisk(alternate.sourceRisk),
                underlyingSafetyGrade: pipelineGap ? null : "NR",
              } : alternate.sourceRisk,
            })),
            provenance: row.provenance ? {
              ...row.provenance,
              calculationMode: resolveHydratedCalculationMode(row),
              evidenceClass,
              sourceFreshness,
              sourceMaxAgeSeconds,
              benchmarkFreshness: benchmarkUnitMismatch ? undefined : benchmarkFreshness,
              safetyProvenance: pipelineGap ? "safety-snapshot-unavailable" as const : "live-report-card" as const,
              safetyReason: reason,
              safetyScoreIdentity: source.safetyScoreIdentity,
              usedDefaultSafety: false,
              scoreQualification: "NR" as const,
              scoreQualified: false,
            } : null,
          },
        };
      }
      const safety = preservePublishedSafety
        ? row.provenance?.usedDefaultSafety || row.safetyScore == null || row.safetyGrade == null
          ? undefined
          : { score: row.sourceRisk?.underlyingSafetyScore ?? row.safetyScore, grade: row.safetyGrade }
        : currentSafety?.score != null && currentSafety.grade != null
          ? { score: currentSafety.score, grade: currentSafety.grade }
          : undefined;
      const resolvedSafety = resolveHydratedSafety({ row, safety, linkedVariantSafety });
      const hydratedSafety = preservePublishedSafety ? {
        ...resolvedSafety,
        safetyScore: row.safetyScore ?? DEFAULT_SAFETY_SCORE,
        safetyGrade: row.safetyGrade,
        safetyReason: row.safetyReason ?? null,
        sourceRisk: row.sourceRisk,
        safetyProvenance: row.provenance?.safetyProvenance,
        usedDefaultSafety: row.provenance?.usedDefaultSafety ?? true,
      } : resolvedSafety;
      const safetyInputScore = hydratedSafety.safetyScore;
      const evidenceAssessment = qualifyYieldEvidence({
        safety: hydratedSafety,
        evidenceClass,
        sourceFreshness,
        deliveryFresh,
        benchmarkFreshness,
        referenceBenchmarkFreshness: rowReferenceBenchmarkFreshness,
        sourceDepthRatio: finiteNumber(hydratedSafety.sourceRisk?.sourceDepthRatio),
        observationCount30d: finiteNumber(hydratedSafety.sourceRisk?.observationCount30d),
        apyBase: row.apyBase,
        apyReward: row.apyReward,
        warnings: independentWarnings,
      });
      // Score from the emitted penalty so the served evidence remains replayable.
      const { pharosYieldScore, pysNullReason } = scoreYieldPys({
        apy30d: row.apy30d,
        safetyScore: safetyInputScore,
        apyVarianceScore: yieldStabilityToApyVarianceScore(row.yieldStability),
        scalingFactor: payload.scalingFactor,
        benchmarkRate: row.benchmarkRate ?? null,
        benchmarkCurrency,
        usdBenchmarkRate,
        sourceRiskPenalty: hydratedSafety.sourceRisk?.sourceRiskPenalty ?? null,
        nullReason: benchmarkUnitMismatch ? "missing-inputs" : evidenceAssessment.evidenceNullReason ??
          (preservePublishedSafety && row.safetyScore == null ? "safety-unrated" : null),
      });

      return {
        originalRow: publishedRow,
        safetyChanged: row.safetyScore !== safetyInputScore,
        row: {
          ...row,
          safetyScore: preservePublishedSafety ? row.safetyScore : safetyInputScore,
          safetyGrade: hydratedSafety.safetyGrade as YieldRanking["safetyGrade"],
          safetyReason: hydratedSafety.safetyReason,
          pharosYieldScore,
          pysNullReason,
          warningSignals: evidenceAssessment.warnings,
          yieldToRisk: preservePublishedSafety ? row.yieldToRisk
            : 101 - safetyInputScore > 0 ? row.apy30d / (101 - safetyInputScore) : null,
          sourceRisk: hydratedSafety.sourceRisk,
          altSources: preservePublishedSafety ? row.altSources : hydrateAltSourcesWithLiveSafety(row, safety, scores),
          provenance: row.provenance
            ? {
                ...row.provenance,
                usedDefaultSafety: hydratedSafety.usedDefaultSafety,
                safetyProvenance: hydratedSafety.safetyProvenance,
                safetyReason: hydratedSafety.safetyReason,
                safetyScoreIdentity: preservePublishedSafety ? row.provenance.safetyScoreIdentity : source.safetyScoreIdentity,
                calculationMode: resolveHydratedCalculationMode(row),
                evidenceClass,
                evidenceCompleteness: evidenceAssessment.evidenceCompleteness,
                scoreQualification: evidenceAssessment.scoreQualification,
                sourceFreshness,
                sourceMaxAgeSeconds,
                benchmarkFreshness: benchmarkUnitMismatch ? undefined : benchmarkFreshness,
                scoreQualified: evidenceAssessment.scoreQualification !== "NR",
              }
            : null,
        },
      };
    })
    .sort((a, b) => compareYieldRankRows(a.row, b.row));

  // B7: the baseline rank comes from the served comparator over the pre-hydration
  // rows, so tie-group re-sorting (the publisher ranks by PYS alone) is not
  // reported as movement.
  const previousRankById = buildYieldRankBaseline(payload.rankings);
  const methodologyChanged =
    payload.methodology != null && payload.methodology.version !== YIELD_METHODOLOGY_VERSION;
  const rankings = hydratedRows.map((entry, index) => {
    const row = {
      ...entry.row,
      liveRank: index + 1,
    };
    if (methodologyChanged || !(Number.isInteger(entry.originalRow.publishedRank) && (entry.originalRow.publishedRank ?? 0) > 0)) {
      const { rankChangeAttribution: _unavailableAttribution, ...withoutAttribution } = row;
      return withoutAttribution;
    }
    const rankChangeAttribution = buildYieldRankChangeAttribution({
      originalRow: entry.originalRow,
      hydratedRow: row,
      previousRank: previousRankById.get(entry.originalRow.id) ?? null,
      safetyChanged: entry.safetyChanged,
      methodologyChanged,
    });
    return rankChangeAttribution == null && entry.originalRow.rankChangeAttribution === undefined
      ? row
      : { ...row, rankChangeAttribution };
  });
  if (preservePublishedSafety) {
    return { payload: { ...payload, rankings }, degradationReasons: [] };
  }

  const { coveredCount, trackedCount, coverageRatio } = countRowSafetyCoverage(rankings);
  const degradationReasons = [
    ...source.degradationReasons,
    ...(coverageRatio < 0.75 ? ["low-row-safety-coverage"] : []),
  ];
  const { degradationReasons: _sourceDegradationReasons, ...liveSafetySource } = source;

  return {
    degradationReasons,
    payload: {
      ...payload,
      ...(degradationReasons.length > 0
        ? {
            warnings: [
              ...(payload.warnings ?? []),
              {
                code: "yield-safety-hydration-degraded",
                message: "Live safety hydration is degraded for public yield rankings.",
                reasons: degradationReasons,
              },
            ],
          }
        : {}),
      rankings,
      provenance: payload.provenance
        ? {
            ...payload.provenance,
            liveSafetyHydration: {
              kind: degradationReasons.length > 0 ? "degraded" : "ok",
              coveredCount,
              trackedCount,
              coverageRatio,
              reason: degradationReasons.length > 0 ? degradationReasons.join(",") : null,
              ...liveSafetySource,
            },
          }
        : payload.provenance,
    },
  };
}

function hasCompatibleSafetyIdentity(
  payload: YieldRankingsResponse,
  identity: SafetyScorePublicationIdentity,
): boolean {
  const published = payload.provenance?.safetySnapshot.safetyScoreIdentity;
  return (
    published != null &&
    safetyScorePublicationIdentitiesShareScoringContract(published, identity)
  );
}

function removeSafetyDerivedRankChangeAttribution(
  attribution: YieldRanking["rankChangeAttribution"],
): YieldRanking["rankChangeAttribution"] {
  if (attribution == null) return attribution;

  return {
    ...attribution,
    previousPys: null,
    pysDelta: null,
    primaryDriver: attribution.primaryDriver === "stablecoin-safety" ? null : attribution.primaryDriver,
    driverContributions: attribution.driverContributions
      ? { ...attribution.driverContributions, stablecoinSafety: null }
      : attribution.driverContributions,
  };
}

/**
 * The cached payload was published under one safety identity, so its own
 * safety-derived values are coherent by construction. When live hydration is
 * unusable, serving them stale (bounded by the stale-coherent window) beats
 * blanking every safety field.
 */
function canServePublishTimeSafety(
  payload: YieldRankingsResponse,
  cached: { updatedAt: number },
  now: number,
): boolean {
  const safetyPublishedAt = finiteNumber(payload.provenance?.safetySnapshot.publishedAt);
  return (
    payload.provenance?.safetySnapshot.safetyScoreIdentity != null &&
    isYieldSafetyFallbackWithinWindow(cached.updatedAt, safetyPublishedAt, now)
  );
}

function markYieldRankingsSafetyStale(
  payload: YieldRankingsResponse,
  reason: "safety-snapshot-unavailable" | "safety-hydration-error" | "safety-identity-missing" | "safety-identity-mismatch",
  source: LiveSafetyHydrationSource,
): YieldRankingsResponse {
  const { coveredCount, trackedCount, coverageRatio } = countRowSafetyCoverage(payload.rankings);
  // C17: the upstream snapshot reason (`active-safety-score:held`, D1 error, ...)
  // is part of why hydration is unavailable; surfacing only the read path's own
  // reason made held, error and missing states indistinguishable.
  const reasons = [...new Set([reason, ...source.degradationReasons])];
  const { degradationReasons: _degradationReasons, ...liveSafetySource } = source;
  return {
    ...payload,
    warnings: [
      ...(payload.warnings ?? []),
      {
        code: "yield-safety-hydration-stale",
        message:
          "Live yield safety hydration is unavailable; serving the last coherent published safety snapshot.",
        reasons,
      },
    ],
    provenance: payload.provenance
      ? {
          ...payload.provenance,
          liveSafetyHydration: {
            kind: "degraded" as const,
            fallback: "publish-time-snapshot" as const,
            coveredCount,
            trackedCount,
            coverageRatio,
            reason: reasons.join(","),
            ...liveSafetySource,
            safetyScoreIdentity: payload.provenance.safetySnapshot.safetyScoreIdentity,
            publicationGenerationId: payload.provenance.safetySnapshot.publicationGenerationId ?? null,
            methodologyVersion: payload.provenance.safetySnapshot.methodologyVersion ?? null,
            publishedAt: payload.provenance.safetySnapshot.publishedAt ?? null,
          },
        }
      : payload.provenance,
  };
}

function degradeYieldRankingsSafety(
  payload: YieldRankingsResponse,
  reason: "safety-snapshot-unavailable" | "safety-hydration-error" | "safety-identity-missing" | "safety-identity-mismatch",
  source: LiveSafetyHydrationSource,
): YieldRankingsResponse {
  const safetyReason: YieldSafetyReason =
    reason === "safety-hydration-error" ? "safety-snapshot-unavailable" : reason;
  const rankings = payload.rankings.map((row) => ({
    ...row,
    safetyScore: null,
    safetyGrade: null,
    safetyReason,
    pharosYieldScore: null,
    // B37: the row's own reason survived the safety loss (source-stale,
    // benchmark-stale, apy-non-positive, ...) - rewriting it to `safety-unrated`
    // discarded why the score was unusable in the first place.
    pysNullReason:
      row.pysNullReason != null && row.pysNullReason !== "safety-unrated"
        ? row.pysNullReason
        : ("safety-unrated" as const),
    yieldToRisk: null,
    sourceRisk: stripSafetyDerivedSourceRisk(row.sourceRisk),
    altSources: row.altSources.map((alternate) => ({
      ...alternate,
      sourceRisk: stripSafetyDerivedSourceRisk(alternate.sourceRisk),
    })),
    rankChangeAttribution: removeSafetyDerivedRankChangeAttribution(row.rankChangeAttribution),
    warningSignals: row.warningSignals.includes("safety-unrated")
      ? row.warningSignals
      : [...row.warningSignals, "safety-unrated"],
    provenance: row.provenance
      ? {
          ...row.provenance,
          usedDefaultSafety: true,
          safetyProvenance: "safety-snapshot-unavailable" as const,
          safetyReason,
          safetyScoreIdentity: source.safetyScoreIdentity,
          scoreQualification: "NR" as const,
          scoreQualified: false,
        }
      : null,
  }));
  const { coveredCount, trackedCount, coverageRatio } = countRowSafetyCoverage(rankings);
  // C17: surface the upstream snapshot reason alongside the read path's own.
  const reasons = [...new Set([reason, ...source.degradationReasons])];
  const { degradationReasons: _degradationReasons, ...liveSafetyHydration } = source;
  return {
    ...payload,
    rankings,
    warnings: [
      ...(payload.warnings ?? []),
      {
        code: "yield-safety-hydration-degraded",
        message: "Yield safety is unavailable because the published compact safety snapshot cannot be used.",
        reasons,
      },
    ],
    provenance: payload.provenance
      ? {
          ...payload.provenance,
          liveSafetyHydration: {
            kind: "degraded" as const,
            coveredCount,
            trackedCount,
            coverageRatio,
            reason: reasons.join(","),
            ...liveSafetyHydration,
          },
        }
      : payload.provenance,
  };
}

export function resolveDegradedYieldRankings(
  payload: YieldRankingsResponse,
  cached: { updatedAt: number },
  reason: "safety-snapshot-unavailable" | "safety-hydration-error" | "safety-identity-missing" | "safety-identity-mismatch",
  source: LiveSafetyHydrationSource,
  now: number,
): { payload: YieldRankingsResponse; degradationReasons: string[] } {
  const servePublishTime = !source.degradationReasons.some(reason => reason.startsWith("safety-score-index-"))
    && canServePublishTimeSafety(payload, cached, now);
  const reassessed = hydrateYieldRankingsWithLiveSafety(payload, new Map(), source, now, true).payload;
  return {
    payload: servePublishTime ? markYieldRankingsSafetyStale(reassessed, reason, source)
      : degradeYieldRankingsSafety(reassessed, reason, source),
    degradationReasons: servePublishTime ? [] : [reason],
  };
}

export function hydrateYieldPayload(
  payload: YieldRankingsResponse,
  cached: { updatedAt: number },
  active: ActiveSafetyScoreIndex,
  now: number,
): { payload: YieldRankingsResponse; degradationReasons: string[] } {
  const snapshot = active.kind === "error" ? null : active.snapshot;
  const source: LiveSafetyHydrationSource = {
    source: "safety-score-v9-publication",
    safetyScoreIdentity: snapshot?.safetyScoreIdentity ?? null,
    publicationGenerationId: snapshot?.safetyScoreIdentity.publicationGenerationId ?? null,
    methodologyVersion: snapshot?.methodology.version ?? null,
    publishedAt: snapshot?.updatedAt ?? null,
    degradationReasons: active.kind === "v9" ? [] : [active.reason],
  };
  if (active.kind !== "v9" || snapshot == null) {
    return resolveDegradedYieldRankings(payload, cached, "safety-snapshot-unavailable", source, now);
  }
  if (!isYieldSafetyFallbackWithinWindow(now, snapshot.updatedAt, now)) {
    source.degradationReasons.push("safety-publication-clock-out-of-budget");
    return resolveDegradedYieldRankings(payload, cached, "safety-snapshot-unavailable", source, now);
  }
  if (!hasCompatibleSafetyIdentity(payload, snapshot.safetyScoreIdentity)) {
    const reason = payload.provenance?.safetySnapshot.safetyScoreIdentity == null ? "safety-identity-missing" : "safety-identity-mismatch";
    return resolveDegradedYieldRankings(payload, cached, reason, source, now);
  }
  return hydrateYieldRankingsWithLiveSafety(payload, new Map(snapshot.cards.map((card) => [card.id, card])), source, now);
}
