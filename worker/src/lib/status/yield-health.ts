import { MATCHING_CACHE_VERSION_KEY_SQL } from "../db-cache";
import { YIELD_RANKINGS_READ_KEYS, YIELD_RANKINGS_VERSION_KEY } from "../yield-rankings-coin-cache";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import {
  getCacheRatioThresholds,
  STATUS_CACHE_RATIO_THRESHOLDS,
  STATUS_YIELD_HEALTH_THRESHOLDS,
  YIELD_BENCHMARK_SCORE_TTL_SEC,
} from "@shared/lib/status-thresholds";
import { safetyScorePublicationIdentitiesShareScoringContract } from "@shared/lib/safety-score-publication";
import { SafetyScorePublicationIdentitySchema } from "@shared/types/safety-score-publication";
import { isYieldSafetyFallbackWithinWindow, YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC } from "@shared/lib/yield-safety-fallback";
import {
  booleanValue as getBoolean,
  numberValue as getNumber,
  readRecord as getObject,
  stringValue as getString,
} from "@shared/lib/type-guards";
import {
  YIELD_BENCHMARK_KEY_VALUES,
  type YieldBenchmarkKey,
  YieldCoverageAuditRankingsSchema,
} from "@shared/types/yield";
import type {
  CronStatusDetail,
  YieldCoverageAuditQueueAction,
  YieldCoverageAuditQueueItem,
  YieldCoverageAuditQueueItemKind,
  YieldHealthFieldStatus,
  YieldHealthSummary,
  YieldSourceRiskCoverageField,
  YieldSourceRiskCoverageSummary,
} from "@shared/types/status";
import {
  getYieldSupplementalFamilyCacheKey,
  getYieldSupplementalRunOutcomeCacheKey,
  parseYieldSupplementalRunOutcomeDetailed,
  parseYieldSupplementalSourcesCache,
  supplementalFamilySnapshotHash,
} from "../yield-cache-readers";
import { getSupplementalFamilyStaleThresholdSec } from "../yield-config/family-registry";
import {
  REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  type SupplementalSourceFamilyKey,
} from "../yield-config/family-registry";
import { safeJsonParse } from "../api-cache-read";
import { loadActiveSafetyScoreIndex } from "../safety-score-index";
import {
  benchmarkRecordAgeSeconds,
  classifyYieldBenchmarkFreshness,
  getYieldBenchmarkRecordMaxAgeSeconds,
  hasYieldBenchmarkUnitMismatch,
} from "@shared/lib/yield-benchmark-freshness";
import { assessFreshnessTimestamp } from "../api-freshness-age";
import { isClocklessProviderSource } from "@shared/lib/yield-source-cadence";
import { isDefiLlamaDataSource } from "../yield-ranking-helpers";

const YIELD_RUNBOOK_URL = "https://github.com/TokenBrice/pharos-watch/blob/main/docs/runbooks/yield-health.md";
const YIELD_RANKINGS_CACHE_KEY = "yield-rankings";
const YIELD_COVERAGE_AUDIT_CACHE_KEY = "yield-coverage-audit";
const YIELD_RANKING_MAX_AGE_SEC = CRON_INTERVALS["sync-yield-data"];
// ADR-9: the admin card classifies ranking age on the same bands the public
// `yield-data` availability rule uses, so /status/ and this card cannot disagree.
const YIELD_RANKING_RATIO_THRESHOLDS = getCacheRatioThresholds("yield-data");
const COVERAGE_AUDIT_QUEUE_ITEM_LIMIT = 6;
// One monthly audit cycle can absorb roughly this much triage; a backlog above
// it is growing faster than operators drain it, which is a status signal rather
// than a queue listing. Measured against the audit's own deduped kind counts.
const COVERAGE_AUDIT_QUEUE_BUDGET = {
  headlineGaps: 150,
  recommendationCandidates: 100,
} as const;
// Share of published rows allowed to lose their `pys_inputs_at_publish` evidence
// before the publisher's persistence is treated as degraded.
const PYS_INPUTS_NULL_RATE_BUDGET = 0.05;
// Lanes whose provider publishes an apyBase/apyReward split. Every other lane
// reports one undivided rate, so `rewardShare` cannot exist there unless the row
// itself carries an `apyReward` (A7).
const REWARD_SPLIT_CAPABLE_DATA_SOURCES: Record<string, boolean> = {
  defillama: true,
  "defillama-auto": true,
};
// Derivation methods where the asset is its own venue: no pool, no venue, so no
// depth ratio and no venue risk tier can exist (A7).
const ASSET_AS_VENUE_DATA_SOURCES: Record<string, boolean> = {
  "price-derived": true,
  "rate-derived": true,
};
// Deployment places that are the issuer's own rail rather than a third-party
// venue: a staked/savings wrapper the issuer operates (`native-wrapper`) or the
// issuer's own savings module (`issuer-savings`). The same A7 principle applies
// as for the derivation methods above — the coin IS the venue, so there is no
// independent venue tier to review, and the coin's Safety Score already prices
// that risk. Scoring one here would double-count it.
//
// Evidence (yield reliability review, 2026-09-12): ~90 fetched sources across 30
// published slugs still missing a tier — Sky sUSDS/SSR, Circle/Hashnote USYC,
// Ethena USDe/sUSDe, Ondo USDY/OUSG, BlackRock BUIDL, Invesco/Superstate USTB,
// FRAX sfrxUSD, Liquity V1/V2 Stability Pools, Base Dollar SP, Curve scrvUSD,
// Reserve USD3, Origin OUSD, Reservoir sr/wsrUSD, Avant savUSD, Noon sUSN,
// Yuzu syzUSD, dTRINITY sdUSD, Theo thBILL, YO yoUSD — each an issuer-native
// product rail, none an independent lending venue. Genuine third-party venues
// (`strategy-vault`, `lending-market`) stay in the denominator and are queued
// for review via the coverage-audit `venue-risk-config-missing` path.
const ISSUER_RAIL_DEPLOYMENT_PLACES: Record<string, boolean> = {
  "native-wrapper": true,
  "issuer-savings": true,
};
const COVERAGE_AUDIT_QUEUE_ACTIONS = ["accept", "dismiss", "intentional-gap", "watch"] satisfies YieldCoverageAuditQueueAction[];
const COVERAGE_AUDIT_QUEUE_ITEM_KINDS = [
  "manifest-missing",
  "ranking-missing",
  "unmatched-high-tvl-pool",
  "missing-protocol",
  "native-exact-pool",
  "source-family-adapter",
  "lending-allowlist",
  "venue-risk-config-missing",
  "stale-auto-lending-override",
  "quarantine-ready-to-restore",
  "stale-venue-risk-score",
] satisfies YieldCoverageAuditQueueItemKind[];
const SOURCE_RISK_COVERAGE_FIELDS = [
  "sourceRiskScore",
  "sourceRiskPenalty",
  "sourceDepthRatio",
  "rewardShare",
  "sourceAgeSeconds",
  "observationCount30d",
  "sourceSwitchCount30d",
  "deploymentPlace",
  "venueProtocol",
  "venueChain",
  "venueRiskTier",
] satisfies YieldSourceRiskCoverageField[];
const SOURCE_RISK_CORE_COVERAGE_FIELDS = [
  "sourceRiskPenalty",
  "rewardShare",
  "sourceAgeSeconds",
  "sourceDepthRatio",
  "venueRiskTier",
  "sourceRiskScore",
] satisfies YieldSourceRiskCoverageField[];

interface CacheRow {
  key: string;
  value: string | null;
  updated_at: number | null;
}

function safeJsonObjectParse(json: string | null | undefined, context: string): Record<string, unknown> | null {
  const parsed = safeJsonParse<unknown>(json, null, context);
  return parsed != null && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
}

function ageSeconds(now: number, updatedAt: number | null | undefined): number | null {
  return assessFreshnessTimestamp(now, updatedAt).ageSeconds;
}

function freshnessStatus(
  ageSec: number | null,
  maxAgeSec: number,
  options?: {
    missingIs?: YieldHealthFieldStatus;
    degradedAfterOne?: boolean;
    thresholds?: { degraded: number; stale: number };
  },
): YieldHealthFieldStatus {
  if (ageSec == null) return options?.missingIs ?? "unknown";
  const thresholds = options?.thresholds ?? STATUS_CACHE_RATIO_THRESHOLDS;
  const ratio = ageSec / maxAgeSec;
  if (ratio > thresholds.stale) return "stale";
  if (options?.degradedAfterOne && ageSec > maxAgeSec) return "degraded";
  if (ratio > thresholds.degraded) return "degraded";
  return "healthy";
}

function worstStatus(statuses: YieldHealthFieldStatus[]): Exclude<YieldHealthFieldStatus, "unknown"> {
  if (statuses.includes("stale")) return "stale";
  if (statuses.includes("degraded") || statuses.includes("unknown")) return "degraded";
  return "healthy";
}

function getStringArray(value: unknown): string[] | null {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : null;
}

function readComparisonAnchorExamples(value: unknown): YieldHealthSummary["comparisonAnchorFreshness"]["staleAnchorExamples"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const row = getObject(entry);
    const stablecoinId = getString(row?.stablecoinId);
    const symbol = getString(row?.symbol);
    const sourceKey = getString(row?.sourceKey);
    const dataSource = getString(row?.dataSource);
    const anchorAgeSeconds = getNumber(row?.anchorAgeSeconds);
    const comparisonAnchorObservedAt = getNumber(row?.comparisonAnchorObservedAt);
    return stablecoinId && symbol && sourceKey && dataSource && anchorAgeSeconds != null && comparisonAnchorObservedAt != null
      ? [{
          stablecoinId,
          symbol,
          sourceKey,
          dataSource,
          anchorAgeSeconds,
          comparisonAnchorObservedAt,
          maxAgeSeconds: getNumber(row?.maxAgeSeconds),
        }]
      : [];
  });
}

function buildComparisonAnchorFreshnessSummary(
  crons: Readonly<Record<string, CronStatusDetail>>,
): YieldHealthSummary["comparisonAnchorFreshness"] {
  const sourceCoverage = getObject(crons["sync-yield-data"]?.runs[0]?.metadata?.sourceCoverage);
  const summary = getObject(sourceCoverage?.comparisonAnchorFreshness);
  const staleAnchorCount = getNumber(summary?.staleAnchorCount);

  return {
    status: staleAnchorCount == null
      ? "unknown"
      : staleAnchorCount > 0
        ? "degraded"
        : "healthy",
    anchoredRowCount: getNumber(summary?.anchoredRowCount),
    staleAnchorCount,
    oldestAnchorAgeSeconds: getNumber(summary?.oldestAnchorAgeSeconds),
    oldestAnchorStablecoinId: getString(summary?.oldestAnchorStablecoinId),
    oldestAnchorSourceKey: getString(summary?.oldestAnchorSourceKey),
    staleAnchorExamples: readComparisonAnchorExamples(summary?.staleAnchorExamples),
    staleAnchorExamplesTruncated: getBoolean(summary?.staleAnchorExamplesTruncated) ?? false,
    sourceRunStartedAt: crons["sync-yield-data"]?.runs[0]?.startedAt ?? null,
  };
}

function getSyncYieldDataMetadata(crons: Readonly<Record<string, CronStatusDetail>>): Record<string, unknown> | null {
  return getObject(crons["sync-yield-data"]?.runs[0]?.metadata);
}

function getSyncYieldRankingDeltaMetadata(crons: Readonly<Record<string, CronStatusDetail>>): {
  previousRankingCount: number | null;
  rankingCountDelta: number | null;
} {
  const metadata = getSyncYieldDataMetadata(crons);
  const sourceCoverage = getObject(metadata?.sourceCoverage);
  return {
    previousRankingCount:
      getNumber(sourceCoverage?.previousPublishedRankingCount)
      ?? getNumber(metadata?.previousPublishedRankingCount),
    rankingCountDelta:
      getNumber(sourceCoverage?.publishedRankingCountDelta)
      ?? getNumber(metadata?.publishedRankingCountDelta),
  };
}

function getQueueAction(value: unknown): YieldCoverageAuditQueueAction {
  return COVERAGE_AUDIT_QUEUE_ACTIONS.includes(value as YieldCoverageAuditQueueAction)
    ? value as YieldCoverageAuditQueueAction
    : "watch";
}

function getQueueKind(value: unknown): YieldCoverageAuditQueueItemKind | null {
  return COVERAGE_AUDIT_QUEUE_ITEM_KINDS.includes(value as YieldCoverageAuditQueueItemKind)
    ? value as YieldCoverageAuditQueueItemKind
    : null;
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Number((numerator / denominator).toFixed(4));
}

function sourceRiskValuePopulated(field: YieldSourceRiskCoverageField, value: unknown): boolean {
  if (field === "venueRiskTier") {
    return value === "low" || value === "medium" || value === "high";
  }
  if (field === "deploymentPlace" || field === "venueProtocol" || field === "venueChain") {
    return typeof value === "string" && value.length > 0;
  }
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * A penalty is evidenced only when at least two independent evidence families
 * back it (A11). A finite `sourceAgeSeconds` alone is published on every row,
 * so accepting it made the field a tautology that reported 100% unconditionally.
 */
function hasSourceRiskPenaltyEvidence(sourceRisk: Record<string, unknown> | null): boolean {
  if (!sourceRisk) return false;
  const families = [
    getNumber(sourceRisk.rewardShare) != null,
    getNumber(sourceRisk.sourceDepthRatio) != null,
    getNumber(sourceRisk.sourceAgeSeconds) != null,
    getNumber(sourceRisk.observationCount30d) != null || getNumber(sourceRisk.sourceSwitchCount30d) != null,
    sourceRisk.venueRiskTier === "low"
      || sourceRisk.venueRiskTier === "medium"
      || sourceRisk.venueRiskTier === "high",
  ];
  return families.filter(Boolean).length >= 2;
}

interface SourceRiskCoverageRow {
  sourceRisk: Record<string, unknown> | null;
  isBest: boolean;
  /** The asset is its own venue: no pool depth and no venue tier can exist. */
  assetIsVenue: boolean;
  /** The source publishes (or proves) an incentive split. */
  rewardSplitPossible: boolean;
  /** The provider publishes per-row observation clocks. */
  expectsObservationClock: boolean;
}

function readSourceRiskCoverageRow(
  row: Record<string, unknown>,
  isBest: boolean,
): SourceRiskCoverageRow {
  const sourceRisk = getObject(row.sourceRisk);
  const dataSource = getString(row.dataSource) ?? "";
  const deploymentPlace = getString(sourceRisk?.deploymentPlace) ?? "";
  return {
    sourceRisk,
    isBest,
    assetIsVenue:
      ASSET_AS_VENUE_DATA_SOURCES[dataSource] === true
      || ASSET_AS_VENUE_DATA_SOURCES[deploymentPlace] === true
      || ISSUER_RAIL_DEPLOYMENT_PLACES[deploymentPlace] === true,
    rewardSplitPossible:
      REWARD_SPLIT_CAPABLE_DATA_SOURCES[dataSource] === true || getNumber(row.apyReward) != null,
    expectsObservationClock: !isDefiLlamaDataSource(dataSource)
      && !isClocklessProviderSource(getString(row.sourceKey) ?? getString(getObject(row.provenance)?.sourceKey)),
  };
}

function sourceRiskRowEligible(field: YieldSourceRiskCoverageField, row: SourceRiskCoverageRow): boolean {
  if (field === "sourceSwitchCount30d") return row.isBest;
  if (field === "sourceDepthRatio" || field === "venueRiskTier") return !row.assetIsVenue;
  if (field === "rewardShare") return row.rewardSplitPossible;
  if (field === "sourceAgeSeconds") return row.expectsObservationClock;
  return true;
}

function sourceRiskFieldPopulated(field: YieldSourceRiskCoverageField, row: SourceRiskCoverageRow): boolean {
  if (!sourceRiskValuePopulated(field, row.sourceRisk?.[field])) return false;
  return field !== "sourceRiskPenalty" || hasSourceRiskPenaltyEvidence(row.sourceRisk);
}

function buildSourceRiskCoverage(rankings: unknown[] | null): YieldSourceRiskCoverageSummary {
  const sourceRows: SourceRiskCoverageRow[] = [];

  for (const ranking of rankings ?? []) {
    const row = getObject(ranking);
    if (!row) continue;
    sourceRows.push(readSourceRiskCoverageRow(row, true));

    if (Array.isArray(row.altSources)) {
      for (const alt of row.altSources) {
        const altRow = getObject(alt);
        if (!altRow) continue;
        sourceRows.push(readSourceRiskCoverageRow(altRow, false));
      }
    }
  }

  const fields = Object.fromEntries(
    SOURCE_RISK_COVERAGE_FIELDS.map((field) => {
      const eligibleRows = sourceRows.filter((row) => sourceRiskRowEligible(field, row));
      const populatedRows = eligibleRows.filter((row) => sourceRiskFieldPopulated(field, row));
      const bestEligible = eligibleRows.filter((row) => row.isBest);
      const bestPopulated = populatedRows.filter((row) => row.isBest);
      const nullCount = eligibleRows.length - populatedRows.length;
      return [
        field,
        {
          eligibleCount: eligibleRows.length,
          populatedCount: populatedRows.length,
          nullCount,
          coverageRatio: ratio(populatedRows.length, eligibleRows.length),
          nullRate: ratio(nullCount, eligibleRows.length),
          ineligibleCount: sourceRows.length - eligibleRows.length,
          bestEligibleCount: bestEligible.length,
          bestPopulatedCount: bestPopulated.length,
          bestCoverageRatio: ratio(bestPopulated.length, bestEligible.length),
          altEligibleCount: eligibleRows.length - bestEligible.length,
          altPopulatedCount: populatedRows.length - bestPopulated.length,
          altCoverageRatio: ratio(
            populatedRows.length - bestPopulated.length,
            eligibleRows.length - bestEligible.length,
          ),
        },
      ];
    }),
  ) as YieldSourceRiskCoverageSummary["fields"];

  const coreRatios = SOURCE_RISK_CORE_COVERAGE_FIELDS
    .map((field) => fields[field].coverageRatio)
    .filter((coverageRatio): coverageRatio is number => coverageRatio != null);
  const status: YieldHealthFieldStatus = coreRatios.length === 0
    ? "unknown"
    : Math.min(...coreRatios) >= STATUS_YIELD_HEALTH_THRESHOLDS.sourceRiskCoverageRatio
      ? "healthy"
      : "degraded";

  return {
    status,
    threshold: STATUS_YIELD_HEALTH_THRESHOLDS.sourceRiskCoverageRatio,
    totalRows: sourceRows.length,
    bestRows: sourceRows.filter((row) => row.isBest).length,
    altRows: sourceRows.filter((row) => !row.isBest).length,
    // A bare `{}` is not source-risk evidence (A11): a row counts only when it
    // carries at least one populated coverage field.
    rowsWithSourceRisk: sourceRows.filter((row) =>
      row.sourceRisk != null
      && SOURCE_RISK_COVERAGE_FIELDS.some((field) => sourceRiskValuePopulated(field, row.sourceRisk?.[field])),
    ).length,
    fields,
  };
}

function getPublishedBenchmarkKey(row: Record<string, unknown>): YieldBenchmarkKey | string {
  const provenance = getObject(row.provenance);
  return getString(row.benchmarkKey) ?? getString(provenance?.benchmarkKey) ?? "USD";
}

function benchmarkAgeSeconds(
  now: number,
  meta: Record<string, unknown> | null,
): { fetchedAt: number | null; ageSec: number | null } {
  const fetchedAt = getNumber(meta?.fetchedAt);
  return {
    fetchedAt,
    ageSec: fetchedAt != null ? ageSeconds(now, fetchedAt) : getNumber(meta?.ageSeconds),
  };
}

function buildBenchmarkRegistryHealth(params: {
  now: number;
  rankings: unknown[] | null;
  rankingsPayload: Record<string, unknown> | null;
  provenance: Record<string, unknown> | null;
}): YieldHealthSummary["benchmarkRegistry"] {
  const usage = new Map<YieldBenchmarkKey, {
    rowCount: number;
    fallbackSelectionRowCount: number;
    proxySelectionRowCount: number;
  }>();
  const unknownKeyRowCounts: Record<string, number> = {};
  for (const ranking of params.rankings ?? []) {
    const row = getObject(ranking);
    if (!row) continue;
    const provenance = getObject(row.provenance);
    if (hasYieldBenchmarkUnitMismatch({
      warningSignals: getStringArray(row.warningSignals) ?? [],
      provenance: { sourceKey: getString(provenance?.sourceKey) },
    })) continue;
    const publishedKey = getPublishedBenchmarkKey(row);
    if (!YIELD_BENCHMARK_KEY_VALUES.includes(publishedKey as YieldBenchmarkKey)) {
      // A6: an unrecognised key used to be coerced to USD, hiding it entirely.
      unknownKeyRowCounts[publishedKey] = (unknownKeyRowCounts[publishedKey] ?? 0) + 1;
      continue;
    }
    const key = publishedKey as YieldBenchmarkKey;
    const current = usage.get(key) ?? { rowCount: 0, fallbackSelectionRowCount: 0, proxySelectionRowCount: 0 };
    current.rowCount += 1;
    const selectionMode =
      getString(row.benchmarkSelectionMode) ?? getString(provenance?.benchmarkSelectionMode);
    if (selectionMode === "fallback-usd") current.fallbackSelectionRowCount += 1;
    if (selectionMode === "fallback-usd" || getBoolean(row.benchmarkIsProxy) === true) {
      current.proxySelectionRowCount += 1;
    }
    usage.set(key, current);
  }

  const registry =
    getObject(params.rankingsPayload?.benchmarks) ??
    getObject(params.provenance?.benchmarks);
  const legacyUsdMeta = registry == null ? getObject(params.provenance?.benchmark) : null;
  const benchmarks = Object.fromEntries(
    [...usage.entries()].map(([key, counts]) => {
      const meta = getObject(registry?.[key]) ?? (key === "USD" ? legacyUsdMeta : null);
      const { fetchedAt, ageSec } = benchmarkAgeSeconds(params.now, meta);
      const isFallback = getBoolean(meta?.isFallback);
      const fallbackMode = getString(meta?.fallbackMode);
      const recordDate = getString(meta?.recordDate);
      const maxRecordAgeSec = getYieldBenchmarkRecordMaxAgeSeconds(key, recordDate);
      const recordAgeSec = benchmarkRecordAgeSeconds(recordDate, params.now);
      // A1: the entry's health is a property of the feed only. Rows selecting
      // this key as a documented proxy are counted, never classified.
      // Assess both fetch and observation freshness against the status clock.
      const status: YieldHealthFieldStatus = meta == null
        ? "unknown"
        : classifyYieldBenchmarkFreshness({
            key,
            ageSeconds: ageSec,
            isFallback: isFallback === true,
            fallbackMode,
          }, {
            recordDate,
            maxRecordAgeSec,
            nowSec: params.now,
          });
      return [
        key,
        {
          key,
          label: getString(meta?.label),
          currency: getString(meta?.currency),
          rowCount: counts.rowCount,
          fallbackSelectionRowCount: counts.fallbackSelectionRowCount,
          proxySelectionRowCount: counts.proxySelectionRowCount,
          fetchedAt,
          ageSec,
          maxAgeSec: YIELD_BENCHMARK_SCORE_TTL_SEC,
          recordDate,
          recordAgeSec,
          maxRecordAgeSec,
          source: getString(meta?.source),
          isFallback,
          fallbackMode,
          status,
        },
      ];
    }),
  ) as YieldHealthSummary["benchmarkRegistry"]["benchmarks"];
  const entries = Object.values(benchmarks);
  // A6: keys the producer fetched that no published row uses are monitored but
  // never status-bearing — a stale unused key (CAD) is not an incident.
  // R2: an unreadable ranking cohort proves nothing about usage, and a null
  // registry slot was never fetched, so neither may become an unused-key claim.
  const unusedBenchmarkKeys = params.rankings == null ? [] : Object.entries(registry ?? {})
    .filter(([key, value]) => !usage.has(key as YieldBenchmarkKey) && getObject(value) != null)
    .map(([key, value]) => {
      const meta = getObject(value);
      const recordDate = getString(meta?.recordDate);
      return {
        key,
        source: getString(meta?.source),
        recordDate,
        recordAgeSec: benchmarkRecordAgeSeconds(recordDate, params.now),
        ageSec: benchmarkAgeSeconds(params.now, meta).ageSec,
      };
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  const unknownKeys = Object.keys(unknownKeyRowCounts).sort();
  const nonHealthyCount = entries.filter((entry) => entry.status !== "healthy").length;

  return {
    status: entries.length === 0
      ? "unknown"
      : nonHealthyCount > 0 || unknownKeys.length > 0
        ? "degraded"
        : "healthy",
    usedBenchmarkCount: entries.length,
    healthyBenchmarkCount: entries.filter((entry) => entry.status === "healthy").length,
    degradedBenchmarkCount: entries.filter((entry) => entry.status === "degraded").length,
    staleBenchmarkCount: entries.filter((entry) => entry.status === "stale").length,
    unknownBenchmarkCount: entries.filter((entry) => entry.status === "unknown").length,
    benchmarks,
    unusedBenchmarkKeys,
    unknownKeys,
    unknownKeyRowCount: Object.values(unknownKeyRowCounts).reduce((total, count) => total + count, 0),
  };
}

function getArrayCount(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null;
}

function getCount(payload: Record<string, unknown> | null, countKey: string, arrayKey?: string): number | null {
  return getNumber(payload?.[countKey]) ?? (arrayKey ? getArrayCount(payload?.[arrayKey]) : null);
}

function sumKnown(values: Array<number | null>): number | null {
  let hasKnownValue = false;
  let total = 0;
  for (const value of values) {
    if (value == null) continue;
    hasKnownValue = true;
    total += value;
  }
  return hasKnownValue ? total : null;
}

const NON_DL_COVERAGE_AUDIT_COUNT_FIELDS = [
  ["manifestMissingCount", "manifestMissingIds"],
  ["yieldBearingMissingFromRankingsCount", "yieldBearingMissingFromRankings"],
  ["venueRiskConfigMissingCount", "venueRiskConfigMissing"],
  ["staleVenueRiskScoreCount", "staleVenueRiskScores"],
] as const;

const DL_POOL_AUDIT_COUNT_FIELDS = [
  ["unmatchedHighTvlPoolCount", "unmatchedHighTvlPools"],
  ["missingProtocolCount", "missingProtocols"],
  ["nativeExactPoolRecommendationCount", "nativeExactPoolRecommendations"],
  ["sourceFamilyAdapterRecommendationCount", "sourceFamilyAdapterRecommendations"],
  ["lendingAllowlistRecommendationCount", "lendingAllowlistRecommendations"],
  ["staleAutoLendingOverrideCount", "staleAutoLendingOverrides"],
] as const;

const COVERAGE_AUDIT_COUNT_FIELDS = [
  ...NON_DL_COVERAGE_AUDIT_COUNT_FIELDS,
  ...DL_POOL_AUDIT_COUNT_FIELDS,
] as const;

type CoverageAuditCountKey = typeof COVERAGE_AUDIT_COUNT_FIELDS[number][0];
type CoverageAuditCounts = Record<CoverageAuditCountKey, number | null>;

function skippedPoolCount(payload: Record<string, unknown> | null, key: CoverageAuditCountKey): boolean {
  return (payload?.dlPoolChecksSkipped === true || payload?.mode === "non-dl")
    && DL_POOL_AUDIT_COUNT_FIELDS.some(([field]) => field === key);
}

function buildCoverageAuditCounts(payload: Record<string, unknown> | null): CoverageAuditCounts {
  return Object.fromEntries(
    COVERAGE_AUDIT_COUNT_FIELDS.map(([countKey, arrayKey]) => [
      countKey,
      skippedPoolCount(payload, countKey) ? null : getCount(payload, countKey, arrayKey),
    ]),
  ) as CoverageAuditCounts;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasValidCoverageAuditFieldPair(
  payload: Record<string, unknown>,
  countKey: string,
  arrayKey: string,
  required: boolean,
): boolean {
  const count = payload[countKey];
  const rows = payload[arrayKey];
  const typesValid = (count == null || isNonNegativeSafeInteger(count))
    && (rows == null || Array.isArray(rows));
  return typesValid && (!required || count != null || Array.isArray(rows));
}

function hasValidNonDlSupplementalInventory(value: unknown): boolean {
  const inventory = getObject(value);
  return inventory != null
    && isNonNegativeSafeInteger(inventory.healthyCount)
    && Array.isArray(inventory.findings);
}

function hasCoverageAuditEvidence(payload: Record<string, unknown> | null): boolean {
  if (payload == null) return false;
  if (payload.mode === "non-dl") {
    // Non-DL coverage audits intentionally omit or null DL-only count/array pairs (ADR-28:
    // unavailable DL counts remain null rather than zero). Admit them via their
    // required non-DL evidence while still rejecting malformed optional DL fields.
    return NON_DL_COVERAGE_AUDIT_COUNT_FIELDS.every(([countKey, arrayKey]) =>
      hasValidCoverageAuditFieldPair(payload, countKey, arrayKey, true),
    )
      && DL_POOL_AUDIT_COUNT_FIELDS.every(([countKey, arrayKey]) =>
        hasValidCoverageAuditFieldPair(payload, countKey, arrayKey, false),
      )
      && hasValidNonDlSupplementalInventory(payload.supplementalInventory)
      && Array.isArray(payload.anchorHygiene)
      && Array.isArray(payload.lifecycleReviews);
  }
  if (payload.mode != null && payload.mode !== "dl") return false;
  return COVERAGE_AUDIT_COUNT_FIELDS.every(([countKey, arrayKey]) =>
    hasValidCoverageAuditFieldPair(payload, countKey, arrayKey, !skippedPoolCount(payload, countKey)),
  );
}

function sanitizeQueueItem(value: unknown): YieldCoverageAuditQueueItem | null {
  const row = getObject(value);
  const kind = getQueueKind(row?.kind);
  const id = getString(row?.id);
  const title = getString(row?.title);
  const detail = getString(row?.detail);
  if (!row || !kind || !id || !title || !detail) return null;

  const item: YieldCoverageAuditQueueItem = {
    id,
    kind,
    title,
    detail,
    actionHint: getQueueAction(row.actionHint),
  };
  const stablecoinIds = getStringArray(row.stablecoinIds);
  if (stablecoinIds && stablecoinIds.length > 0) item.stablecoinIds = stablecoinIds;
  const project = getString(row.project);
  if (project) item.project = project;
  const pool = getString(row.pool);
  if (pool) item.pool = pool;
  const symbol = getString(row.symbol);
  if (symbol) item.symbol = symbol;
  const chain = getString(row.chain);
  if (chain) item.chain = chain;
  const tvlUsd = getNumber(row.tvlUsd);
  if (tvlUsd != null) item.tvlUsd = tvlUsd;
  const apy = getNumber(row.apy);
  if (apy != null) item.apy = apy;
  const poolCount = getNumber(row.poolCount);
  if (poolCount != null) item.poolCount = poolCount;
  const totalTvlUsd = getNumber(row.totalTvlUsd);
  if (totalTvlUsd != null) item.totalTvlUsd = totalTvlUsd;
  const recommendedTier = getString(row.recommendedTier);
  if (recommendedTier === "high-confidence" || recommendedTier === "review-needed") {
    item.recommendedTier = recommendedTier;
  }
  return item;
}

function readQueueItems(value: unknown): YieldCoverageAuditQueueItem[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.map(sanitizeQueueItem);
  if (items.some((item) => item == null)) return null;
  return items as YieldCoverageAuditQueueItem[];
}

function readAllowedQueueActions(operatorQueue: Record<string, unknown> | null): YieldCoverageAuditQueueAction[] {
  const published = Array.isArray(operatorQueue?.allowedActions)
    ? operatorQueue.allowedActions.filter((action): action is YieldCoverageAuditQueueAction =>
        COVERAGE_AUDIT_QUEUE_ACTIONS.includes(action as YieldCoverageAuditQueueAction))
    : [];
  return published.length > 0 ? published : COVERAGE_AUDIT_QUEUE_ACTIONS;
}

function readQueueTotals(payload: Record<string, unknown> | null): YieldHealthSummary["coverageAudit"]["queueTotals"] {
  const totals = getObject(payload?.queueTotals);
  if (!totals) return null;
  const byKind = getObject(totals.byKind);
  return {
    byKind: Object.fromEntries(
      Object.entries(byKind ?? {}).flatMap(([kind, value]) => {
        const count = getNumber(value);
        return count != null ? [[kind, count] as const] : [];
      }),
    ),
    totalItemCount: getNumber(totals.totalItemCount) ?? getNumber(getObject(payload?.operatorReviewSummary)?.visibleItemCount),
    publishedItemCount: getNumber(totals.publishedItemCount) ?? getNumber(getObject(payload?.operatorReviewSummary)?.publishedItemCount),
    truncatedItemCount: getNumber(totals.truncatedItemCount) ?? getNumber(getObject(payload?.operatorReviewSummary)?.truncatedItemCount),
    byKindScope: totals.byKindScope === "full-visible" ? "full-visible" : "published-sample",
    suppressedItemCount: getNumber(totals.suppressedItemCount) ?? 0,
    truncated: getBoolean(totals.truncated) ?? false,
  };
}

function buildCoverageAuditQueue(payload: Record<string, unknown> | null): Pick<
  YieldHealthSummary["coverageAudit"],
  "headlineGaps" | "recommendationCandidates" | "allowedActions" | "queuePersistence" | "queueTotals" | "queueDisplayOnly"
> {
  const operatorQueue = getObject(payload?.operatorQueue);
  const queuedHeadlineGaps = readQueueItems(operatorQueue?.headlineGaps);
  const queuedRecommendations = readQueueItems(operatorQueue?.recommendationCandidates);
  const queuePersistence = operatorQueue?.persistence;
  const queueTotals = readQueueTotals(payload);
  // Permanent operator evidence only: no disposition UI/API is authorized.
  const shared = {
    allowedActions: readAllowedQueueActions(operatorQueue),
    queueTotals,
    queueDisplayOnly: true,
  };
  // The current queue is authoritative when its required arrays are present,
  // including when both arrays are empty after disposition filtering.
  if (
    queuedHeadlineGaps &&
    queuedRecommendations &&
    (queuePersistence === "deferred" || queuePersistence === "durable")
  ) {
    return {
      ...shared,
      headlineGaps: queuedHeadlineGaps.slice(0, COVERAGE_AUDIT_QUEUE_ITEM_LIMIT),
      recommendationCandidates: queuedRecommendations.slice(0, COVERAGE_AUDIT_QUEUE_ITEM_LIMIT),
      queuePersistence,
    };
  }

  return {
    ...shared,
    headlineGaps: [],
    recommendationCandidates: [],
    queuePersistence: "deferred",
  };
}

function buildSupplementalHealth(
  now: number,
  byKey: Map<string, CacheRow>,
): YieldHealthSummary["supplemental"] {
  // SRC-SUPP-1: the family rows alone cannot show a degraded fetch, because a
  // retained snapshot keeps its old marker while the run outcome records that
  // this run's fetch failed. Without it a failing family reads healthy until its
  // marker crosses the age band.
  const runOutcomeRow = byKey.get(getYieldSupplementalRunOutcomeCacheKey()) ?? null;
  const runOutcome = runOutcomeRow?.value != null
    ? parseYieldSupplementalRunOutcomeDetailed(runOutcomeRow.value)
    : null;
  const familySnapshot = (family: SupplementalSourceFamilyKey): { value: string; updatedAt: number } | null => {
    const row = byKey.get(getYieldSupplementalFamilyCacheKey(family)) ?? null;
    return row && typeof row.updated_at === "number" && row.value != null
      ? { value: row.value, updatedAt: row.updated_at }
      : null;
  };
  // R6 (ADR-33): honour a degraded outcome only when it binds the exact family
  // value/publication clock that is published now. A leftover or legacy unbound
  // outcome must not attribute a previous run's degradation to a replacement row.
  const degradedFamilies = (runOutcome?.degradedFamilies ?? []).filter((family) =>
    runOutcome?.familySnapshotHashes[family] === supplementalFamilySnapshotHash(familySnapshot(family)));
  const degradedFamilySet = new Set<string>(degradedFamilies);
  const familyRows = SUPPLEMENTAL_SOURCE_FAMILY_KEYS.map((family) => {
    const row = byKey.get(getYieldSupplementalFamilyCacheKey(family)) ?? null;
    const value = row?.value ?? null;
    const ageSec = ageSeconds(now, row?.updated_at);
    const payload = safeJsonObjectParse(
      value,
      `yield-health:supplemental:${family}`,
    );
    const parsed = row && typeof row.updated_at === "number" && value != null && payload?.source === "sync-yield-supplemental"
      && typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt)
      && typeof payload.sourceCount === "number" && Number.isSafeInteger(payload.sourceCount) && payload.sourceCount >= 0
      && Array.isArray(payload.data) && payload.sourceCount === payload.data.length
      ? parseYieldSupplementalSourcesCache(value, row.updated_at, now, family)
      : null;
    const payloadValid = parsed != null;
    const sourceCount = payloadValid ? parsed.candidates.length : null;
    const unavailableReason = !row ? "supplemental-missing" : !payloadValid ? "supplemental-malformed" : null;
    const degraded = degradedFamilySet.has(family);
    // Share the producer's per-family budget; retained reuse never advances its marker.
    const familyMaxAgeSec = getSupplementalFamilyStaleThresholdSec(family);
    const freshness = freshnessStatus(
      ageSec,
      familyMaxAgeSec,
      { missingIs: "unknown", degradedAfterOne: true },
    );
    // A degraded family can only read worse than its marker age: the retained
    // snapshot is stale once its marker ages out, but it is never healthy.
    const status: YieldHealthFieldStatus = !payloadValid
      ? "unknown"
      : degraded
        ? freshness === "stale" ? "stale" : "degraded"
        : freshness;
    return {
      family,
      updatedAt: row?.updated_at ?? null,
      ageSec,
      timestampReason: assessFreshnessTimestamp(now, row?.updated_at).reason,
      sourceCount,
      unavailableReason,
      maxAgeSec: familyMaxAgeSec,
      // Only a family that still holds a previous snapshot has one to retain.
      retained: degraded && payloadValid,
      status,
    };
  });
  const requiredFamilySet = new Set(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS);
  const requiredFamilyRows = familyRows.filter((row) => requiredFamilySet.has(row.family));
  const families = Object.fromEntries(
    familyRows.map((row) => [
      row.family,
      {
        updatedAt: row.updatedAt,
        ageSec: row.ageSec,
        timestampReason: row.timestampReason,
        sourceCount: row.sourceCount,
        unavailableReason: row.unavailableReason,
        maxAgeSec: row.maxAgeSec,
        status: row.status,
        retained: row.retained,
      },
    ]),
  );

  if (!requiredFamilyRows.some((row) => row.updatedAt != null)) {
    return {
      updatedAt: null,
      ageSec: null,
      maxAgeSec: STATUS_YIELD_HEALTH_THRESHOLDS.supplementalMaxAgeSec,
      status: "unknown",
      familyCount: 0,
      freshFamilyCount: 0,
      degradedFamilyCount: 0,
      staleFamilyCount: 0,
      missingFamilyCount: REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length,
      degradedFamilies,
      families,
    };
  }

  const familyStatuses = requiredFamilyRows.map((row) => row.status);
  const latestFamilyUpdatedAt = Math.max(
    ...requiredFamilyRows.map((row) => row.updatedAt ?? 0),
  ) || null;
  return {
    updatedAt: latestFamilyUpdatedAt,
    ageSec: ageSeconds(now, latestFamilyUpdatedAt),
    timestampReason: assessFreshnessTimestamp(now, latestFamilyUpdatedAt).reason,
    maxAgeSec: STATUS_YIELD_HEALTH_THRESHOLDS.supplementalMaxAgeSec,
    status: familyStatuses.every((status) => status === "unknown") ? "unknown" : worstStatus(familyStatuses),
    familyCount: requiredFamilyRows.length,
    freshFamilyCount: requiredFamilyRows.filter((row) => row.status === "healthy").length,
    degradedFamilyCount: requiredFamilyRows.filter((row) => row.status === "degraded").length,
    staleFamilyCount: requiredFamilyRows.filter((row) => row.status === "stale").length,
    missingFamilyCount: requiredFamilyRows.filter((row) => row.status === "unknown").length,
    degradedFamilies,
    families,
  };
}

/** Permanent diagnostic of the public compact-index/two-clock read policy. */
async function buildLiveSafetyHydration(
  db: D1Database,
  now: number,
  safetySnapshot: Record<string, unknown> | null,
  rankingUpdatedAt: number | null,
): Promise<NonNullable<YieldHealthSummary["liveSafetyHydration"]>> {
  const safetyPublishedAt = getNumber(safetySnapshot?.publishedAt);
  const base = {
    staleCoherentMaxAgeSec: YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC,
    cachedAgeSec: ageSeconds(now, rankingUpdatedAt),
    yieldPublishedAt: rankingUpdatedAt,
    safetyPublishedAt,
    safetyAgeSec: ageSeconds(now, safetyPublishedAt),
  };
  if (safetySnapshot == null) {
    return { ...base, status: "unknown", reason: "publish-time-safety-missing", fallback: null };
  }
  const active = await loadActiveSafetyScoreIndex(db);
  const stamped = SafetyScorePublicationIdentitySchema.safeParse(safetySnapshot.safetyScoreIdentity);
  const liveWithinBudget = active.kind === "v9"
    && isYieldSafetyFallbackWithinWindow(now, active.snapshot.updatedAt, now);
  if (active.kind === "v9" && liveWithinBudget && stamped.success
    && safetyScorePublicationIdentitiesShareScoringContract(stamped.data, active.snapshot.safetyScoreIdentity)) {
    return { ...base, safetyPublishedAt: active.snapshot.updatedAt, safetyAgeSec: ageSeconds(now, active.snapshot.updatedAt),
      status: "healthy", reason: null, fallback: null };
  }
  if (active.kind === "error" && active.reason === "safety-score-index-read-failed") {
    return { ...base, status: "unknown", reason: active.reason, fallback: null };
  }
  const reason = active.kind !== "v9" ? active.reason
    : !liveWithinBudget ? "safety-publication-clock-out-of-budget"
    : stamped.success ? "safety-identity-mismatch" : "safety-identity-missing";
  const fallbackAllowed = !(active.kind === "error" && active.reason.startsWith("safety-score-index-"))
    && stamped.success && rankingUpdatedAt != null
    && isYieldSafetyFallbackWithinWindow(rankingUpdatedAt, safetyPublishedAt, now);
  return {
    ...base,
    ...(!fallbackAllowed && active.kind === "v9" ? {
      safetyPublishedAt: active.snapshot.updatedAt, safetyAgeSec: ageSeconds(now, active.snapshot.updatedAt),
    } : {}),
    status: fallbackAllowed ? "degraded" : "stale",
    reason,
    fallback: fallbackAllowed ? "publish-time-snapshot" : null,
  };
}

/**
 * C3: `pys_inputs_at_publish` is written as null whenever the safety snapshot is
 * unavailable, which silently loses the reproducibility evidence for those rows.
 */
function buildPysInputsPersistence(
  crons: Readonly<Record<string, CronStatusDetail>>,
): NonNullable<YieldHealthSummary["pysInputs"]> {
  const metadata = getSyncYieldDataMetadata(crons);
  // The writer (`buildYieldSyncMetadata`) publishes the replay-evidence
  // counters under `metadata.publicationStats`; runs that skip publication
  // emit no entry, which stays `unknown` instead of counting as zero (R1).
  const publicationStats = getObject(metadata?.publicationStats);
  const measuredCount = (value: unknown): number | null => {
    const count = getNumber(value);
    return count != null && Number.isSafeInteger(count) && count >= 0 ? count : null;
  };
  const persistedCount = measuredCount(publicationStats?.pysInputsPersistedCount);
  const nullCount = measuredCount(publicationStats?.pysInputsNullCount);
  const total = persistedCount != null && nullCount != null ? persistedCount + nullCount : null;
  const nullRate = total != null && total > 0 ? ratio(nullCount!, total) : null;
  return {
    status: nullRate == null
      ? "unknown"
      : nullRate > PYS_INPUTS_NULL_RATE_BUDGET
        ? "degraded"
        : "healthy",
    persistedCount,
    nullCount,
    nullRate,
    threshold: PYS_INPUTS_NULL_RATE_BUDGET,
    reason: nullRate != null ? null : total === 0 ? "zero-published-rows" : "publisher-counters-incomplete-or-invalid",
    sourceRunStartedAt: crons["sync-yield-data"]?.runs[0]?.startedAt ?? null,
  };
}

export async function loadYieldHealthSummary(
  db: D1Database,
  now: number,
  crons: Readonly<Record<string, CronStatusDetail>>,
): Promise<YieldHealthSummary> {
  const rows = await db
    .prepare(
      `SELECT /* pharos:yield-rankings-health */ key, value, updated_at
       FROM cache
       WHERE key IN (${MATCHING_CACHE_VERSION_KEY_SQL}, 'yield-coverage-audit', ?)
          OR (key >= 'yield:supplemental-sources:v1:' AND key < 'yield:supplemental-sources:v1;')`,
    )
    .bind(...YIELD_RANKINGS_READ_KEYS, getYieldSupplementalRunOutcomeCacheKey())
    .all<CacheRow>();
  const byKey = new Map((rows.results ?? []).map((row) => [row.key, row]));

  const rankingsRow = byKey.get(YIELD_RANKINGS_VERSION_KEY) ?? byKey.get(YIELD_RANKINGS_CACHE_KEY) ?? null;
  const rankingsPayload = safeJsonObjectParse(
    rankingsRow?.value ?? null,
    `yield-health:cache:${YIELD_RANKINGS_CACHE_KEY}`,
  );
  const rankings = rankingsPayload && YieldCoverageAuditRankingsSchema.safeParse(rankingsPayload).success
    && Array.isArray(rankingsPayload.rankings) ? rankingsPayload.rankings : null;
  const rankingUnavailableReason = !rankingsRow ? "rankings-missing" : rankings == null ? "rankings-malformed" : null;
  const rankingUpdatedAt = rankingsRow?.updated_at ?? getNumber(rankingsPayload?.updatedAt);
  const rankingAgeSec = ageSeconds(now, rankingUpdatedAt);
  const rankingStatus = rankings == null
    ? "stale"
    : freshnessStatus(rankingAgeSec, YIELD_RANKING_MAX_AGE_SEC, {
        missingIs: "stale",
        thresholds: YIELD_RANKING_RATIO_THRESHOLDS,
      });
  const sourceRiskCoverage = buildSourceRiskCoverage(rankings);
  const { previousRankingCount, rankingCountDelta } = getSyncYieldRankingDeltaMetadata(crons);

  const provenance = getObject(rankingsPayload?.provenance);
  const safetySnapshot = getObject(provenance?.safetySnapshot);
  const safetyCoverageRatio = getNumber(safetySnapshot?.coverageRatio);
  const safetyCoverageStatus: YieldHealthFieldStatus = safetyCoverageRatio == null
    ? "unknown"
    : safetyCoverageRatio < STATUS_YIELD_HEALTH_THRESHOLDS.safetyCoverageRatio
      ? "degraded"
      : "healthy";

  const supplemental = buildSupplementalHealth(now, byKey);

  const benchmarkRegistry = buildBenchmarkRegistryHealth({
    now,
    rankings,
    rankingsPayload,
    provenance,
  });

  const coverageAuditUpdatedAt = byKey.get(YIELD_COVERAGE_AUDIT_CACHE_KEY)?.updated_at ?? null;
  const coverageAuditPayload = safeJsonObjectParse(
    byKey.get(YIELD_COVERAGE_AUDIT_CACHE_KEY)?.value ?? null,
    `yield-health:cache:${YIELD_COVERAGE_AUDIT_CACHE_KEY}`,
  );
  const coverageAuditAgeSec = ageSeconds(now, coverageAuditUpdatedAt);
  const coverageAuditUnavailableReason = !byKey.has(YIELD_COVERAGE_AUDIT_CACHE_KEY)
    ? "coverage-audit-missing"
    : !hasCoverageAuditEvidence(coverageAuditPayload) ? "coverage-audit-malformed" : null;
  const coverageAuditFreshness = coverageAuditUnavailableReason != null ? "unknown" : freshnessStatus(
    coverageAuditAgeSec,
    STATUS_YIELD_HEALTH_THRESHOLDS.coverageAuditMaxAgeSec,
    { missingIs: "unknown", degradedAfterOne: true },
  );
  const isNonDlAudit = coverageAuditPayload?.mode === "non-dl";
  const dlPoolChecksSkipped = isNonDlAudit || coverageAuditPayload?.dlPoolChecksSkipped === true;
  const poolFallback = getString(getObject(coverageAuditPayload?.poolMeta)?.fallbackMode);
  const poolFailure = !isNonDlAudit && dlPoolChecksSkipped && poolFallback !== "disabled";
  const coverageAuditCounts = buildCoverageAuditCounts(coverageAuditPayload);
  const reviewSummary = getObject(coverageAuditPayload?.operatorReviewSummary);
  const visibleHeadlineGapCount = getNumber(reviewSummary?.visibleHeadlineGapCount);
  const visibleRecommendationCandidateCount = getNumber(reviewSummary?.visibleRecommendationCandidateCount);
  const hasPostDispositionCounts =
    visibleHeadlineGapCount != null && visibleRecommendationCandidateCount != null;
  const queueBudgetBasis = hasPostDispositionCounts ? "post-disposition" : "raw-detectors";
  const headlineGapCount = hasPostDispositionCounts ? visibleHeadlineGapCount : sumKnown([
    coverageAuditCounts.manifestMissingCount,
    coverageAuditCounts.yieldBearingMissingFromRankingsCount,
    coverageAuditCounts.staleAutoLendingOverrideCount,
    coverageAuditCounts.unmatchedHighTvlPoolCount,
    coverageAuditCounts.missingProtocolCount,
  ]);
  const recommendationCandidateCount = hasPostDispositionCounts ? visibleRecommendationCandidateCount : sumKnown([
    coverageAuditCounts.nativeExactPoolRecommendationCount,
    coverageAuditCounts.sourceFamilyAdapterRecommendationCount,
    coverageAuditCounts.lendingAllowlistRecommendationCount,
    coverageAuditCounts.venueRiskConfigMissingCount,
    coverageAuditCounts.staleVenueRiskScoreCount,
  ]);
  // C4: a queue nobody can drain within a cycle is a status signal, not a list.
  const queueOverBudget =
    (headlineGapCount ?? 0) > COVERAGE_AUDIT_QUEUE_BUDGET.headlineGaps ||
    (recommendationCandidateCount ?? 0) > COVERAGE_AUDIT_QUEUE_BUDGET.recommendationCandidates;
  const coverageAuditStatus: YieldHealthFieldStatus =
    (queueOverBudget || poolFailure) && coverageAuditFreshness === "healthy" ? "degraded" : coverageAuditFreshness;
  const coverageAuditQueue = buildCoverageAuditQueue(coverageAuditPayload);
  const comparisonAnchorFreshness = buildComparisonAnchorFreshnessSummary(crons);
  const liveSafetyHydration = await buildLiveSafetyHydration(db, now, safetySnapshot, rankingUpdatedAt);
  const pysInputs = buildPysInputsPersistence(crons);

  const status = worstStatus([
    rankingStatus,
    safetyCoverageStatus,
    supplemental.status,
    benchmarkRegistry.status,
    coverageAuditStatus,
    sourceRiskCoverage.status,
    ...(getBoolean(getObject(getSyncYieldDataMetadata(crons)?.quality)?.degraded) === true
      ? ["degraded" as const]
      : []),
    // Unmeasurable is not degraded for these two: both depend on evidence the
    // producer may not have emitted for this run.
    ...(liveSafetyHydration.status === "unknown" ? [] : [liveSafetyHydration.status]),
    ...(pysInputs.status === "unknown" ? [] : [pysInputs.status]),
  ]);

  return {
    status,
    statusImpact: rankingStatus === "stale" ? "public-critical" : "admin-watch",
    runbookUrl: YIELD_RUNBOOK_URL,
    rankingCount: rankings?.length ?? null,
    rankingCountDelta,
    previousRankingCount,
    rankingUpdatedAt,
    rankingAgeSec,
    rankingTimestampReason: assessFreshnessTimestamp(now, rankingUpdatedAt).reason,
    rankingMaxAgeSec: YIELD_RANKING_MAX_AGE_SEC,
    rankingStatus,
    rankingUnavailableReason,
    safetyCoverage: {
      coveredCount: getNumber(safetySnapshot?.coveredCount),
      trackedCount: getNumber(safetySnapshot?.trackedCount),
      coverageRatio: safetyCoverageRatio,
      threshold: STATUS_YIELD_HEALTH_THRESHOLDS.safetyCoverageRatio,
      status: safetyCoverageStatus,
      reason: getString(safetySnapshot?.reason),
    },
    supplemental,
    benchmarkRegistry,
    coverageAudit: {
      updatedAt: coverageAuditUpdatedAt,
      ageSec: coverageAuditAgeSec,
      timestampReason: assessFreshnessTimestamp(now, coverageAuditUpdatedAt).reason,
      maxAgeSec: STATUS_YIELD_HEALTH_THRESHOLDS.coverageAuditMaxAgeSec,
      status: coverageAuditStatus,
      dlPoolChecksSkipped,
      unavailableReason: coverageAuditUnavailableReason ?? (poolFailure ? `dl-pools:${poolFallback ?? "unavailable"}` : null),
      headlineGapCount,
      recommendationCandidateCount,
      queueBudget: COVERAGE_AUDIT_QUEUE_BUDGET,
      queueBudgetBasis,
      ...coverageAuditCounts,
      ...coverageAuditQueue,
    },
    sourceRiskCoverage,
    comparisonAnchorFreshness,
    latestCronStatus: crons["sync-yield-data"]?.runs[0]?.status ?? null,
    latestCronStartedAt: crons["sync-yield-data"]?.runs[0]?.startedAt ?? null,
    liveSafetyHydration,
    pysInputs,
  };
}
