import { YIELD_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/yield.generated";
import { buildYieldMethodology } from "./publication-generation";
import {
  type YieldPublicationMetadata,
  type YieldPublicDecisionLedger,
  type YieldSourceInputMeta,
  type AltYieldSource,
  type YieldAlternateSummary,
  type YieldAlternateSourceSummary,
  type YieldBenchmarkMeta,
  type YieldBenchmarkRegistry,
  type YieldRankChangeAttribution,
  type YieldRanking,
  type YieldSafetySnapshotMeta,
  YIELD_BENCHMARK_KEY_VALUES,
  YieldRankingsResponseSchema,
} from "@shared/types/yield";
import {
  logWorkerEventArgs,
} from "../../lib/structured-log";
import { type EvaluatedYieldSource } from "./types";
import { getUsycNavFreshness, OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { unwrapLinkedVariantSourceKey } from "@shared/lib/yield-source-history";
import { compareCandidates } from "./candidate-selection";
import { buildYieldSourceRisk } from "./source-risk";
import { getRankingStaleThresholdMs, isComparisonAnchorStale } from "../../lib/yield-ranking-helpers";
import {
  buildHistoryKey,
} from "./history-evidence";
import {
  WORKER_TRACKED_META_BY_ID,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { getListingClass } from "@shared/lib/stablecoins/listing-governance";
import {
  EVIDENCE_FIELD_COUNT,
} from "@shared/lib/yield-evidence";
import {
  buildYieldRankBaseline,
  buildYieldRankChangeAttribution,
  compareYieldRankRows,
} from "../../lib/yield-rank-attribution";
import {
  PYS_SCALING_FACTOR,
} from "../../lib/yield-config/policy";
import {
  resolveYieldSourceUrl,
} from "../../lib/yield-source-links";
import {
  benchmarkRecordAgeSeconds,
  classifyYieldBenchmarkFreshness,
  getYieldBenchmarkComparisonApy,
  getYieldBenchmarkRecordMaxAgeSeconds,
} from "@shared/lib/yield-benchmark-freshness";
import {
  YIELD_BENCHMARK_SCORE_TTL_SEC,
} from "../../lib/yield-config/benchmarks";
import {
  deriveYieldSourceRole,
  deriveRejectionReasonCode,
  buildSelectionRankBySourceKey,
  type YieldCoinPublicationView,
  buildPublicDecisionLedger,
} from "./publication-decisions";

/**
 * B23: a non-finite measurement serializes to `null`, and the row schema accepts
 * null only where "no measurement" is a meaningful value. `benchmarkRate` is
 * optional but *not* nullable, so one NaN there fails publish validation for the
 * whole generation — every row is skipped behind a generic
 * `schema-validation-failed`. Non-finite values are therefore named in the log
 * and either omitted or published as null, degrading the one row that lost its
 * measurement.
 */
function logNonFiniteBaseValue(field: string, rowId: string, disposition: string): void {
  logWorkerEventArgs(
    "handler",
    "warn",
    `[sync-yield-data] Non-finite ${field} on ${rowId}: ${disposition}`,
  );
}

function finiteBaseValue(value: number | null | undefined, field: string, rowId: string): number | null {
  if (value == null) return null;
  if (Number.isFinite(value)) return value;
  logNonFiniteBaseValue(field, rowId, "published as null");
  return null;
}

const YieldRankingSchema = YieldRankingsResponseSchema.shape.rankings.element;

export function hasFiniteCandidateValues(
  candidate: EvaluatedYieldSource,
  selected?: EvaluatedYieldSource,
  onInvalid?: (field: string) => void,
): boolean {
  const rowId = `${candidate.id}:${candidate.sourceKey}`;
  for (const [field, value] of [
    ["currentApy", candidate.currentApy],
    ["apy30d", candidate.apy30d],
  ] as const) {
    if (Number.isFinite(value)) continue;
    logNonFiniteBaseValue(field, rowId, "candidate rejected");
    onInvalid?.(field);
    return false;
  }
  if (candidate.apy7d != null && !Number.isFinite(candidate.apy7d)) {
    logNonFiniteBaseValue("apy7d", rowId, "candidate rejected");
    onInvalid?.("apy7d");
    return false;
  }
  if (
    selected &&
    candidate.sourceKey !== selected.sourceKey &&
    candidate.sourceTvlUsd != null &&
    !Number.isFinite(candidate.sourceTvlUsd)
  ) {
    logNonFiniteBaseValue("sourceTvlUsd", rowId, "candidate rejected");
    onInvalid?.("sourceTvlUsd");
    return false;
  }
  if (
    selected &&
    candidate.sourceKey !== selected.sourceKey &&
    !Number.isFinite(candidate.apy30d - selected.apy30d)
  ) {
    logNonFiniteBaseValue("apy30dDelta", rowId, "candidate rejected");
    onInvalid?.("apy30dDelta");
    return false;
  }
  return true;
}

function evaluatedSourceToRanking(
  source: EvaluatedYieldSource,
  provenance: Record<string, unknown> | null,
  publicationGenerationId?: string | null,
  publishedRank?: number,
  decisionLedger?: YieldPublicDecisionLedger | null,
) {
  const meta = WORKER_TRACKED_META_BY_ID.get(source.id);
  const benchmarkRate = finiteBaseValue(source.benchmarkRate, "benchmarkRate", source.id);
  const { benchmarkFreshness: _benchmarkFreshness, ...sourceProvenance } = provenance ?? {};
  const sourceRisk = buildYieldSourceRisk({ source, provenance, isBest: true });
  return {
    id: source.id,
    symbol: source.symbol,
    name: meta?.name ?? source.symbol,
    listingClass: getListingClass(source.id),
    currentApy: source.currentApy,
    apy7d: source.apy7d,
    apy30d: source.apy30d,
    apyBase: finiteBaseValue(source.apyBase, "apyBase", source.id),
    apyReward: finiteBaseValue(source.apyReward, "apyReward", source.id),
    yieldSource: source.yieldSource,
    yieldSourceUrl: resolveYieldSourceUrl({
      stablecoinId: source.id,
      sourceKey: source.sourceKey,
      yieldSource: source.yieldSource,
      venueProtocol: sourceRisk?.venueProtocol,
    }),
    yieldType: source.yieldType,
    dataSource: source.dataSource,
    sourceTvlUsd: finiteBaseValue(source.sourceTvlUsd, "sourceTvlUsd", source.id),
    ...(source.sourceTvlBasis ? { sourceTvlBasis: source.sourceTvlBasis } : {}),
    pharosYieldScore: finiteBaseValue(source.pharosYieldScore, "pharosYieldScore", source.id),
    pysNullReason: source.pysNullReason,
    safetyScore: source.safetyProvenance === "safety-snapshot-unavailable"
      ? null
      : finiteBaseValue(source.safetyScore, "safetyScore", source.id),
    safetyGrade: source.safetyGrade,
    safetyReason: source.safetyReason,
    yieldToRisk: finiteBaseValue(source.yieldToRisk, "yieldToRisk", source.id),
    excessYield: finiteBaseValue(source.excessYield, "excessYield", source.id),
    ...(source.benchmarkRate != null ? {
      benchmarkKey: source.benchmarkKey,
      benchmarkLabel: source.benchmarkLabel,
      benchmarkCurrency: source.benchmarkCurrency,
      ...(benchmarkRate != null ? { benchmarkRate } : {}),
      benchmarkRecordDate: source.benchmarkRecordDate,
      benchmarkIsFallback: source.benchmarkIsFallback,
      benchmarkFallbackMode: source.benchmarkFallbackMode,
      benchmarkSelectionMode: source.benchmarkSelectionMode,
      benchmarkIsProxy: source.benchmarkIsProxy,
    } : {}),
    yieldStability: finiteBaseValue(source.yieldStability, "yieldStability", source.id),
    apyVariance30d: finiteBaseValue(source.stdDev30d, "apyVariance30d", source.id),
    apyMin30d: finiteBaseValue(source.apyMin30d, "apyMin30d", source.id),
    apyMax30d: finiteBaseValue(source.apyMax30d, "apyMax30d", source.id),
    warningSignals: [...source.warnings],
    altSources: [] as AltYieldSource[],
    alternateSummary: undefined as YieldAlternateSummary | null | undefined,
    rankChangeAttribution: undefined as YieldRankChangeAttribution | null | undefined,
    sourceRisk,
    sourceRole: deriveYieldSourceRole(source, { isSelected: true }),
    ...(publicationGenerationId ? { publicationGenerationId } : {}),
    ...(publishedRank ? { publishedRank } : {}),
    ...(decisionLedger ? { decisionLedger } : {}),
    provenance: provenance
      ? {
          ...sourceProvenance,
          safetyProvenance: source.safetyProvenance,
          safetyReason: source.safetyReason,
          safetyScoreIdentity: source.safetyScoreIdentity ?? null,
          sourceFreshness: source.sourceFreshness,
          calculationMode: source.calculationMode,
          evidenceClass: source.evidenceClass,
          evidenceCompleteness: source.evidenceCompleteness,
          scoreQualification: source.scoreQualification,
          scoreQualified: source.scoreQualified,
        }
      : null,
  };
}

function buildAltYieldSource(params: {
  selected: EvaluatedYieldSource;
  candidate: EvaluatedYieldSource;
  provenance: Record<string, unknown> | null;
  selectionRank: number | undefined;
}): AltYieldSource {
  const sourceRisk = buildYieldSourceRisk({
    source: params.candidate,
    provenance: params.provenance,
    isBest: false,
  });
  return {
    sourceKey: params.candidate.sourceKey,
    yieldSource: params.candidate.yieldSource,
    yieldSourceUrl: resolveYieldSourceUrl({
      stablecoinId: params.candidate.id,
      sourceKey: params.candidate.sourceKey,
      yieldSource: params.candidate.yieldSource,
      venueProtocol: sourceRisk?.venueProtocol,
    }),
    yieldType: params.candidate.yieldType as AltYieldSource["yieldType"],
    currentApy: params.candidate.currentApy,
    apy30d: params.candidate.apy30d,
    sourceTvlUsd: params.candidate.sourceTvlUsd,
    ...(params.candidate.sourceTvlBasis ? { sourceTvlBasis: params.candidate.sourceTvlBasis } : {}),
    dataSource: params.candidate.dataSource,
    sourceRisk,
    sourceRole: deriveYieldSourceRole(params.candidate, { isSelected: false }),
    confidenceTier: params.candidate.confidenceTier,
    calculationMode: params.candidate.calculationMode,
    evidenceClass: params.candidate.evidenceClass,
    evidenceCompleteness: params.candidate.evidenceCompleteness,
    scoreQualification: params.candidate.scoreQualification,
    selectionRank: params.selectionRank,
    rejectionReasonCode: deriveRejectionReasonCode(params.selected, params.candidate),
  };
}

function buildAltSourcesForRanking(params: {
  selected: EvaluatedYieldSource;
  candidates: EvaluatedYieldSource[];
  rankingProvenanceByKey: Map<string, Record<string, unknown>>;
}): AltYieldSource[] {
  const selectionRankBySourceKey = buildSelectionRankBySourceKey(params.candidates);
  const alts: AltYieldSource[] = [];
  for (const candidate of buildUniqueAltCandidates(params.selected, params.candidates)) {
    const key = buildHistoryKey(candidate.id, candidate.sourceKey);
    const provenance = params.rankingProvenanceByKey.get(key) ?? null;
    alts.push(
      buildAltYieldSource({
        selected: params.selected,
        candidate,
        provenance,
        selectionRank: selectionRankBySourceKey.get(candidate.sourceKey),
      }),
    );
  }
  return alts;
}

function buildUniqueAltCandidates(
  selected: EvaluatedYieldSource,
  candidates: EvaluatedYieldSource[],
): EvaluatedYieldSource[] {
  const bySourceKey = new Map<string, EvaluatedYieldSource>();
  for (const candidate of candidates) {
    if (candidate.rejected || candidate.sourceKey === selected.sourceKey) {
      continue;
    }
    const existing = bySourceKey.get(candidate.sourceKey);
    if (!existing || candidate.currentApy > existing.currentApy) {
      bySourceKey.set(candidate.sourceKey, candidate);
    }
  }
  return [...bySourceKey.values()];
}

function toAlternateSourceSummary(
  selected: EvaluatedYieldSource,
  candidate: EvaluatedYieldSource,
): YieldAlternateSourceSummary {
  const sourceRiskPenalty = Number.isFinite(candidate.sourceRiskPenalty)
    ? candidate.sourceRiskPenalty
    : null;
  const riskAdjustedUtility = Number.isFinite(candidate.sourceRiskAdjustedUtility)
    ? candidate.sourceRiskAdjustedUtility
    : null;
  return {
    sourceKey: candidate.sourceKey,
    yieldSource: candidate.yieldSource,
    yieldType: candidate.yieldType,
    dataSource: candidate.dataSource,
    currentApy: candidate.currentApy,
    apy30d: candidate.apy30d,
    apy30dDelta: candidate.apy30d - selected.apy30d,
    sourceTvlUsd: candidate.sourceTvlUsd,
    confidenceTier: candidate.confidenceTier,
    sourceRole: deriveYieldSourceRole(candidate, { isSelected: false }),
    sourceRiskPenalty,
    riskAdjustedUtility,
  };
}

function buildAlternateSummary(
  selected: EvaluatedYieldSource,
  altCandidates: EvaluatedYieldSource[],
): YieldAlternateSummary | null {
  if (altCandidates.length === 0) return null;
  const bestAlternateByApy = [...altCandidates].sort((a, b) => {
    if (b.apy30d !== a.apy30d) return b.apy30d - a.apy30d;
    return compareCandidates(a, b);
  })[0];
  const bestRiskAdjustedAlternate = [...altCandidates].sort((a, b) => {
    const utilityDiff = b.sourceRiskAdjustedUtility - a.sourceRiskAdjustedUtility;
    if (utilityDiff !== 0) return utilityDiff;
    return compareCandidates(a, b);
  })[0];
  return {
    count: altCandidates.length,
    bestAlternateByApy: bestAlternateByApy
      ? toAlternateSourceSummary(selected, bestAlternateByApy)
      : null,
    bestRiskAdjustedAlternate: bestRiskAdjustedAlternate
      ? toAlternateSourceSummary(selected, bestRiskAdjustedAlternate)
      : null,
    alternateApySpread: bestAlternateByApy ? bestAlternateByApy.apy30d - selected.apy30d : null,
  };
}

/** Previous publication rows, loose because they are read back off the cache. */
export interface PreviousPublicationForAttribution {
  rankings: readonly unknown[];
  methodologyVersion?: string | null;
}

/**
 * A cached row is usable as an attribution baseline only when it carries the
 * three fields the served comparator reads; anything else would make the
 * baseline order (and so every reported rank delta) undefined.
 */
function toBaselineRow(value: unknown): YieldRanking | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Partial<YieldRanking>;
  if (typeof row.id !== "string" || typeof row.name !== "string") return null;
  if (typeof row.currentApy !== "number" || !Number.isFinite(row.currentApy)) return null;
  return row as YieldRanking;
}

/**
 * B7/B31: attribution used to exist only in the read path, so the cached
 * payload DEWS hydrates never carried it and both rank branches were dead. It
 * is built here instead, generation over generation: the baseline rank is the
 * previous publication re-ranked with the served comparator, the new rank is
 * this publication under the same comparator, and only a comparator-consistent
 * move is attributed.
 */
function attachRankChangeAttribution(
  rankings: YieldRanking[],
  previous: PreviousPublicationForAttribution | null | undefined,
): void {
  if (previous == null) return;
  const baselineRows: YieldRanking[] = [];
  for (const row of previous.rankings) {
    const baselineRow = toBaselineRow(row);
    if (baselineRow) baselineRows.push(baselineRow);
  }
  if (baselineRows.length === 0) return;

  const previousRankById = buildYieldRankBaseline(baselineRows);
  const previousRowById = new Map(baselineRows.map((row) => [row.id, row]));
  const methodologyChanged =
    previous.methodologyVersion != null && previous.methodologyVersion !== YIELD_METHODOLOGY_VERSION;

  const liveRankById = new Map<string, number>();
  [...rankings]
    .sort((a, b) => compareYieldRankRows(a, b))
    .forEach((row, index) => liveRankById.set(row.id, index + 1));

  for (const ranking of rankings) {
    const originalRow = previousRowById.get(ranking.id);
    if (originalRow == null) continue;
    const attribution = buildYieldRankChangeAttribution({
      originalRow,
      hydratedRow: {
        ...ranking,
        liveRank: liveRankById.get(ranking.id) ?? null,
      },
      previousRank: previousRankById.get(ranking.id) ?? null,
      safetyChanged: (originalRow.safetyScore ?? null) !== (ranking.safetyScore ?? null),
      methodologyChanged,
      comparison: "publication",
    });
    if (!methodologyChanged && originalRow.publishedRank != null) {
      // Explicit null means measured unchanged; absent means no comparison.
      ranking.rankChangeAttribution = attribution;
    }
  }
}

/**
 * A2/E9: publish each registry entry with its own observation bound and the
 * observation age at publication time. Without them every consumer measures
 * every key against one fallback bound, which amber-tints a healthy 3-day-old
 * USD observation on the 5-day daily series.
 */
function publishBenchmarkRecordBounds(
  registry: YieldBenchmarkRegistry | undefined,
  publishedAtSec: number,
): YieldBenchmarkRegistry | undefined {
  if (registry == null) return undefined;
  return Object.fromEntries(
    YIELD_BENCHMARK_KEY_VALUES.map((key) => {
      const meta = registry[key];
      return [
        key,
        meta == null
          ? meta
          : {
            ...meta,
            maxFetchAgeSec: YIELD_BENCHMARK_SCORE_TTL_SEC,
            maxRecordAgeSec: getYieldBenchmarkRecordMaxAgeSeconds(key, meta.recordDate),
            recordAgeSec: benchmarkRecordAgeSeconds(meta.recordDate, publishedAtSec),
          },
      ];
    }),
  ) as YieldBenchmarkRegistry;
}

export function buildYieldRankingsPayloadFromEvaluatedSources(
  input: {
    evaluatedSources: EvaluatedYieldSource[];
    publicationViews: Map<string, YieldCoinPublicationView>;
    rankingProvenanceByKey: Map<string, Record<string, unknown>>;
    riskFreeRate: number;
    riskFreeRateMeta: YieldBenchmarkMeta;
    riskFreeRateRegistry?: YieldBenchmarkRegistry;
    dlPoolsMeta: YieldSourceInputMeta;
    safetySnapshot: YieldSafetySnapshotMeta;
    medianApy: number | null;
    startSec: number;
    publication?: YieldPublicationMetadata | null;
    /**
     * Previous publication, as loaded from the `yield-rankings` cache. Present
     * only when the caller can supply it; without it the payload publishes no
     * rank-change attribution (B7/B31).
     */
    previousPublication?: PreviousPublicationForAttribution | null;
  },
) {
  // The publication views are the sole owner of the selection decision: each
  // view froze the winning source key when it was built, so rankings cannot
  // mix a different best-source map with the frozen decision evidence.
  const bestRows = input.evaluatedSources
    .filter((source) =>
      input.publicationViews.get(source.id)?.selected.sourceKey === source.sourceKey
    )
    .sort((a, b) =>
      (b.pharosYieldScore ?? Number.NEGATIVE_INFINITY) -
      (a.pharosYieldScore ?? Number.NEGATIVE_INFINITY)
    );
  const publicationGenerationId = input.publication?.generationId ?? null;
  const rankings: YieldRanking[] = [];
  for (const source of bestRows) {
    const key = buildHistoryKey(source.id, source.sourceKey);
    const provenance = input.rankingProvenanceByKey.get(key) ?? null;
    const view = input.publicationViews.get(source.id);
    if (view == null) {
      throw new Error(
        `yield-publication view missing for selected source ${source.id}:${source.sourceKey}`,
      );
    }
    const candidates = view.candidates;
    const previousCandidateRetained =
      view.previousBestSourceKey == null ||
      candidates.some((candidate) => candidate.sourceKey === view.previousBestSourceKey);
    const decisionLedger = buildPublicDecisionLedger({
      selected: source,
      candidates,
      rejectedCount: candidates.filter((candidate) => candidate.rejected).length,
      previousBestSourceKey: previousCandidateRetained ? view.previousBestSourceKey : null,
      sourceSwitch: previousCandidateRetained ? view.sourceSwitch : false,
      apy30dDeltaFromPrevious: previousCandidateRetained ? view.apy30dDeltaFromPrevious : null,
    });
    const ranking = evaluatedSourceToRanking(
      source,
      provenance,
      publicationGenerationId,
      rankings.length + 1,
      decisionLedger,
    );
    const altCandidates = buildUniqueAltCandidates(source, candidates);
    ranking.altSources = buildAltSourcesForRanking({
      selected: source,
      candidates,
      rankingProvenanceByKey: input.rankingProvenanceByKey,
    });
    const alternateSummary = buildAlternateSummary(source, altCandidates);
    if (alternateSummary) {
      ranking.alternateSummary = alternateSummary;
    }

    const sourceObservedAt =
      provenance != null && typeof provenance.sourceObservedAt === "number"
        ? provenance.sourceObservedAt
        : source.sourceObservedAt;
    const staleThresholdMs = getRankingStaleThresholdMs(source.dataSource, source.sourceKey);
    const comparisonAnchorAgeSeconds =
      provenance != null && typeof provenance.comparisonAnchorAgeSeconds === "number"
        ? provenance.comparisonAnchorAgeSeconds
        : null;
    const comparisonAnchorObservedAt =
      provenance != null && typeof provenance.comparisonAnchorObservedAt === "number"
        ? provenance.comparisonAnchorObservedAt
        : source.comparisonAnchorObservedAt;
    const staleComparisonAnchor = isComparisonAnchorStale({
      dataSource: source.dataSource,
      sourceKey: source.sourceKey,
      comparisonAnchorAgeSeconds,
      sourceObservedAt,
      comparisonAnchorObservedAt,
    });
    const overdueObservation = unwrapLinkedVariantSourceKey(source.sourceKey) === OPTIONAL_YIELD_SOURCES.hashnote.sourceKey
      ? getUsycNavFreshness(sourceObservedAt, input.startSec) === "stale"
      : source.sourceMaxAgeSeconds == null && sourceObservedAt != null && sourceObservedAt > 0
        && (input.startSec - sourceObservedAt) * 1000 > staleThresholdMs;
    const staleSource = source.sourceFreshness === "stale" || overdueObservation || staleComparisonAnchor;
    const benchmarkFreshness = source.benchmarkRate == null ? undefined : source.benchmarkFreshness ??
      classifyYieldBenchmarkFreshness(source.benchmarkMeta, {
        recordDate: source.benchmarkMeta.recordDate,
        maxRecordAgeSec: getYieldBenchmarkRecordMaxAgeSeconds(source.benchmarkKey, source.benchmarkMeta.recordDate),
      });
    if (staleSource) {
      if (!ranking.warningSignals.includes("data-stale")) {
        ranking.warningSignals = [...ranking.warningSignals, "data-stale"];
      }
      ranking.pharosYieldScore = null;
      ranking.pysNullReason = "source-stale";
    }
    if (benchmarkFreshness === "degraded" && !ranking.warningSignals.includes("benchmark-degraded")) {
      ranking.warningSignals = [...ranking.warningSignals, "benchmark-degraded"];
    }
    if (benchmarkFreshness === "stale") {
      if (!ranking.warningSignals.includes("benchmark-stale")) {
        ranking.warningSignals = [...ranking.warningSignals, "benchmark-stale"];
      }
      ranking.pharosYieldScore = null;
      ranking.pysNullReason = ranking.pysNullReason === "source-stale"
        ? ranking.pysNullReason
        : "benchmark-stale";
    }
    if (ranking.provenance) {
      const effectiveSourceFreshness = staleSource ? "stale" : (source.sourceFreshness ?? "unknown");
      const qualificationInvalidated = staleSource || benchmarkFreshness === "stale";
      const scoreQualification = qualificationInvalidated ? "NR" : source.scoreQualification;
      const newlyMissingEvidenceFields =
        (staleSource && source.sourceFreshness === "fresh" ? 1 : 0) +
        (benchmarkFreshness === "stale" && source.benchmarkFreshness !== "stale" ? 1 : 0);
      ranking.provenance = {
        ...ranking.provenance,
        sourceFreshness: effectiveSourceFreshness,
        ...(benchmarkFreshness != null ? { benchmarkFreshness } : {}),
        evidenceCompleteness: Math.max(
          0,
          Number(
            (source.evidenceCompleteness - newlyMissingEvidenceFields / EVIDENCE_FIELD_COUNT).toFixed(4),
          ),
        ),
        scoreQualification,
        scoreQualified: scoreQualification !== "NR",
      };
    }
    ranking.sourceRole = deriveYieldSourceRole(
      { ...source, warnings: ranking.warningSignals },
      { isSelected: true },
    );

    const validation = YieldRankingSchema.safeParse(ranking);
    if (!validation.success) {
      const paths = validation.error.issues.map((issue) => issue.path.join(".")).join(",");
      logWorkerEventArgs(
        "handler",
        "warn",
        `[sync-yield-data] Rejected invalid ranking ${source.id}:${source.sourceKey}: ${paths}`,
      );
      continue;
    }
    rankings.push(validation.data);
  }
  attachRankChangeAttribution(rankings, input.previousPublication);

  const benchmarks = publishBenchmarkRecordBounds(input.riskFreeRateRegistry, input.startSec);

  return {
    rankings,
    riskFreeRate: getYieldBenchmarkComparisonApy({ ...input.riskFreeRateMeta, key: "USD", rate: input.riskFreeRate }),
    benchmarks,
    scalingFactor: PYS_SCALING_FACTOR,
    medianApy: input.medianApy,
    updatedAt: input.startSec,
    methodology: buildYieldMethodology(input.startSec),
    ...(input.publication ? { publication: input.publication } : {}),
    provenance: {
      selectionMethod: "confidence-weighted" as const,
      benchmark: {
        ...input.riskFreeRateMeta,
        maxFetchAgeSec: YIELD_BENCHMARK_SCORE_TTL_SEC,
        maxRecordAgeSec: getYieldBenchmarkRecordMaxAgeSeconds(input.riskFreeRateMeta.key ?? "USD", input.riskFreeRateMeta.recordDate),
        recordAgeSec: benchmarkRecordAgeSeconds(input.riskFreeRateMeta.recordDate, input.startSec),
      },
      benchmarks,
      dlPools: input.dlPoolsMeta,
      safetySnapshot: input.safetySnapshot,
    },
  };
}
