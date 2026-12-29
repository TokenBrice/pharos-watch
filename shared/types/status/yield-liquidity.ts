import { z } from "zod";
import { LiquidityCoverageClassSchema } from "../dex-liquidity";
import { MintBurnCoverageStatusSchema } from "../mint-burn";
import { StatusHealthValueSchema } from "./core";
import type { StatusHealthOrUnknown } from "./core";
import { StatusHealthOrUnknownSchema } from "./schema-primitives";

export const DexLiquidityBaselineReadFailureSchema = z.enum([
  "coverage-count-read-failed",
  "global-tvl-read-failed",
  "coverage-classes-read-failed",
  "top-ten-read-failed",
  "cron-history-read-failed",
  "watchlist-read-failed",
  "coin-tvl-read-failed",
  "anchor-review-decision-read-failed",
]);
export type DexLiquidityBaselineReadFailure = z.output<typeof DexLiquidityBaselineReadFailureSchema>;

export const LiquidityHealthSchema = z.object({
  lastRunStatus: z.string().nullable(),
  /**
   * Unix seconds of the cron run this health snapshot was derived from. The
   * half-hourly sync-dex-liquidity cadence only remeasures once per hour, so
   * the source run can be the previous `ok` run when the newest run is a
   * cadence-reuse `skipped_neutral` skip carrying `sourceCoverage: null`.
   * Absent on payloads written before this field existed.
   */
  sourceRunStartedAt: z.number().optional(),
  currentCoverage: z.number(),
  previousCoverage: z.number().nullable(),
  currentGlobalTvl: z.number().nullable(),
  previousGlobalTvl: z.number().nullable(),
  currentTop10CoveredTvl: z.number().nullable(),
  previousTop10CoveredTvl: z.number().nullable(),
  currentTop10GuardTvl: z.number().nullable(),
  previousTop10GuardTvl: z.number().nullable(),
  failedSources: z.array(z.string()),
  nearCoverageGuard: z.boolean(),
  nearValueGuard: z.boolean(),
  nearMajorCoverageGuard: z.boolean(),
  currentCoverageClasses: z.record(LiquidityCoverageClassSchema, z.number()),
  previousCoverageClasses: z.record(LiquidityCoverageClassSchema, z.number()).nullable(),
  baselineReadFailures: z.array(DexLiquidityBaselineReadFailureSchema).optional(),
});
export type LiquidityHealth = z.output<typeof LiquidityHealthSchema>;

export type YieldHealthFieldStatus = StatusHealthOrUnknown;

const YIELD_SOURCE_RISK_COVERAGE_FIELDS = [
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
] as const;
export type YieldSourceRiskCoverageField = (typeof YIELD_SOURCE_RISK_COVERAGE_FIELDS)[number];

const YieldSourceRiskCoverageFieldSchema = z.enum(YIELD_SOURCE_RISK_COVERAGE_FIELDS);

const YieldSourceRiskFieldCoverageSchema = z.object({
  /** Rows on which this field can exist at all (A7 per-field eligibility). */
  eligibleCount: z.number(),
  populatedCount: z.number(),
  nullCount: z.number(),
  /** `null` when no row is eligible: absent evidence never reads as full coverage. */
  coverageRatio: z.number().nullable(),
  nullRate: z.number().nullable(),
  /** Rows excluded from the denominator because the field cannot exist for them. */
  ineligibleCount: z.number().optional(),
  bestEligibleCount: z.number().optional(),
  bestPopulatedCount: z.number().optional(),
  bestCoverageRatio: z.number().nullable().optional(),
  altEligibleCount: z.number().optional(),
  altPopulatedCount: z.number().optional(),
  altCoverageRatio: z.number().nullable().optional(),
});
export type YieldSourceRiskFieldCoverage = z.output<typeof YieldSourceRiskFieldCoverageSchema>;

const YieldSourceRiskCoverageSummarySchema = z.object({
  status: StatusHealthOrUnknownSchema,
  threshold: z.number(),
  totalRows: z.number(),
  bestRows: z.number(),
  altRows: z.number(),
  rowsWithSourceRisk: z.number(),
  fields: z.record(YieldSourceRiskCoverageFieldSchema, YieldSourceRiskFieldCoverageSchema),
});
export type YieldSourceRiskCoverageSummary = z.output<typeof YieldSourceRiskCoverageSummarySchema>;

const YieldComparisonAnchorFreshnessExampleSchema = z.object({
  stablecoinId: z.string(),
  symbol: z.string(),
  sourceKey: z.string(),
  dataSource: z.string(),
  anchorAgeSeconds: z.number(),
  comparisonAnchorObservedAt: z.number(),
  maxAgeSeconds: z.number().nullable().optional(),
});

const YieldComparisonAnchorFreshnessSummarySchema = z.object({
  status: StatusHealthOrUnknownSchema,
  anchoredRowCount: z.number().nullable(),
  staleAnchorCount: z.number().nullable(),
  oldestAnchorAgeSeconds: z.number().nullable(),
  oldestAnchorStablecoinId: z.string().nullable(),
  oldestAnchorSourceKey: z.string().nullable(),
  staleAnchorExamples: z.array(YieldComparisonAnchorFreshnessExampleSchema),
  staleAnchorExamplesTruncated: z.boolean(),
  sourceRunStartedAt: z.number().nullable().optional(),
});

const YieldBenchmarkHealthEntrySchema = z.object({
  key: z.string(),
  label: z.string().nullable(),
  currency: z.string().nullable(),
  rowCount: z.number(),
  /** Rows that substituted this key for a peg with no native feed. */
  fallbackSelectionRowCount: z.number(),
  /** Rows whose benchmark is a documented proxy selection, not a feed incident (A1). */
  proxySelectionRowCount: z.number().optional(),
  fetchedAt: z.number().nullable(),
  ageSec: z.number().nullable(),
  maxAgeSec: z.number(),
  recordDate: z.string().nullable().optional(),
  recordAgeSec: z.number().nullable().optional(),
  maxRecordAgeSec: z.number().nullable().optional(),
  source: z.string().nullable(),
  isFallback: z.boolean().nullable(),
  fallbackMode: z.string().nullable(),
  status: StatusHealthOrUnknownSchema,
});

const YieldUnusedBenchmarkKeySchema = z.object({
  key: z.string(),
  source: z.string().nullable(),
  recordDate: z.string().nullable(),
  recordAgeSec: z.number().nullable(),
  ageSec: z.number().nullable(),
});

const YieldBenchmarkRegistryHealthSummarySchema = z.object({
  status: StatusHealthOrUnknownSchema,
  usedBenchmarkCount: z.number(),
  healthyBenchmarkCount: z.number(),
  degradedBenchmarkCount: z.number(),
  staleBenchmarkCount: z.number(),
  unknownBenchmarkCount: z.number(),
  benchmarks: z.record(z.string(), YieldBenchmarkHealthEntrySchema),
  /** Fetched keys no published row uses: monitored, but never status-bearing (A6). */
  unusedBenchmarkKeys: z.array(YieldUnusedBenchmarkKeySchema).optional(),
  /** Benchmark keys published by rows that the registry does not define (A6). */
  unknownKeys: z.array(z.string()).optional(),
  unknownKeyRowCount: z.number().optional(),
});

const YIELD_COVERAGE_AUDIT_QUEUE_ACTIONS = [
  "accept",
  "dismiss",
  "intentional-gap",
  "watch",
] as const;
export type YieldCoverageAuditQueueAction = (typeof YIELD_COVERAGE_AUDIT_QUEUE_ACTIONS)[number];

const YIELD_COVERAGE_AUDIT_QUEUE_ITEM_KINDS = [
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
] as const;
export type YieldCoverageAuditQueueItemKind = (typeof YIELD_COVERAGE_AUDIT_QUEUE_ITEM_KINDS)[number];

const YieldCoverageAuditQueueItemSchema = z.object({
  id: z.string(),
  kind: z.enum(YIELD_COVERAGE_AUDIT_QUEUE_ITEM_KINDS),
  title: z.string(),
  detail: z.string(),
  actionHint: z.enum(YIELD_COVERAGE_AUDIT_QUEUE_ACTIONS),
  stablecoinIds: z.array(z.string()).optional(),
  project: z.string().optional(),
  pool: z.string().optional(),
  symbol: z.string().optional(),
  chain: z.string().optional(),
  tvlUsd: z.number().optional(),
  apy: z.number().optional(),
  poolCount: z.number().optional(),
  totalTvlUsd: z.number().optional(),
  recommendedTier: z.enum(["high-confidence", "review-needed"]).optional(),
});
export type YieldCoverageAuditQueueItem = z.output<typeof YieldCoverageAuditQueueItemSchema>;

export const YieldHealthSummarySchema = z.object({
  status: StatusHealthValueSchema,
  statusImpact: z.enum(["public-critical", "admin-watch"]),
  runbookUrl: z.string(),
  rankingCount: z.number().nullable(),
  rankingCountDelta: z.number().nullable(),
  previousRankingCount: z.number().nullable(),
  rankingUpdatedAt: z.number().nullable(),
  rankingAgeSec: z.number().nullable(),
  rankingTimestampReason: z.string().nullable().optional(),
  rankingMaxAgeSec: z.number(),
  rankingStatus: StatusHealthOrUnknownSchema,
  rankingUnavailableReason: z.string().nullable().optional(),
  safetyCoverage: z.object({
    coveredCount: z.number().nullable(),
    trackedCount: z.number().nullable(),
    coverageRatio: z.number().nullable(),
    threshold: z.number(),
    status: StatusHealthOrUnknownSchema,
    reason: z.string().nullable(),
  }),
  supplemental: z.object({
    updatedAt: z.number().nullable(),
    ageSec: z.number().nullable(),
    timestampReason: z.string().nullable().optional(),
    maxAgeSec: z.number(),
    status: StatusHealthOrUnknownSchema,
    familyCount: z.number().optional(),
    freshFamilyCount: z.number().optional(),
    degradedFamilyCount: z.number().optional(),
    staleFamilyCount: z.number().optional(),
    missingFamilyCount: z.number().optional(),
    /**
     * SRC-SUPP-1: families the producer's run-outcome row
     * (`yield:supplemental-source-run:v1`) named as degraded, i.e. whose fetch
     * ended early and whose previous snapshot was kept. A family listed here is
     * never classified healthier than `degraded`.
     */
    degradedFamilies: z.array(z.string()).optional(),
    families: z.record(
      z.string(),
      z.object({
        updatedAt: z.number().nullable(),
        ageSec: z.number().nullable(),
        timestampReason: z.string().nullable().optional(),
        sourceCount: z.number().nullable(),
        status: StatusHealthOrUnknownSchema,
        unavailableReason: z.string().nullable().optional(),
        /** True when this row is the retained snapshot from the last degraded fetch. */
        retained: z.boolean().optional(),
        /**
         * PENDLE-RL: the per-family retained-row budget this row's freshness
         * was graded against (Pendle's daily lane carries a wider budget than
         * the lane default). Absent on older payloads.
         */
        maxAgeSec: z.number().optional(),
      }),
    ).optional(),
  }),
  benchmarkRegistry: YieldBenchmarkRegistryHealthSummarySchema,
  coverageAudit: z.object({
    dlPoolChecksSkipped: z.boolean().optional(),
    updatedAt: z.number().nullable(),
    ageSec: z.number().nullable(),
    timestampReason: z.string().nullable().optional(),
    maxAgeSec: z.number(),
    status: StatusHealthOrUnknownSchema,
    unavailableReason: z.string().nullable().optional(),
    headlineGapCount: z.number().nullable(),
    recommendationCandidateCount: z.number().nullable(),
    manifestMissingCount: z.number().nullable(),
    yieldBearingMissingFromRankingsCount: z.number().nullable(),
    unmatchedHighTvlPoolCount: z.number().nullable(),
    missingProtocolCount: z.number().nullable(),
    nativeExactPoolRecommendationCount: z.number().nullable(),
    sourceFamilyAdapterRecommendationCount: z.number().nullable(),
    lendingAllowlistRecommendationCount: z.number().nullable(),
    venueRiskConfigMissingCount: z.number().nullable(),
    staleAutoLendingOverrideCount: z.number().nullable(),
    staleVenueRiskScoreCount: z.number().nullable(),
    headlineGaps: z.array(YieldCoverageAuditQueueItemSchema),
    recommendationCandidates: z.array(YieldCoverageAuditQueueItemSchema),
    allowedActions: z.array(z.enum(YIELD_COVERAGE_AUDIT_QUEUE_ACTIONS)),
    queuePersistence: z.enum(["deferred", "durable"]),
    /** Full post-disposition counts, distinct from producer-published and UI-rendered samples. */
    queueTotals: z.object({
      byKind: z.record(z.string(), z.number()),
      totalItemCount: z.number().nullable().optional(),
      publishedItemCount: z.number().nullable().optional(),
      truncatedItemCount: z.number().nullable().optional(),
      byKindScope: z.enum(["full-visible", "published-sample"]).optional(),
      suppressedItemCount: z.number(),
      truncated: z.boolean(),
    }).nullable().optional(),
    /** Documented drain budget the queue backlog is measured against (C4). */
    queueBudget: z.object({
      headlineGaps: z.number(),
      recommendationCandidates: z.number(),
    }).optional(),
    queueBudgetBasis: z.enum(["post-disposition", "raw-detectors"]).optional(),
    /** Permanent nonactionable evidence display; no disposition UI/API. */
    queueDisplayOnly: z.boolean().optional(),
  }),
  sourceRiskCoverage: YieldSourceRiskCoverageSummarySchema,
  comparisonAnchorFreshness: YieldComparisonAnchorFreshnessSummarySchema,
  latestCronStatus: z.string().nullable(),
  latestCronStartedAt: z.number().nullable(),
  /** Read-time live-safety hydration state behind the publish-time snapshot (C5). */
  liveSafetyHydration: z.object({
    status: StatusHealthOrUnknownSchema,
    reason: z.string().nullable(),
    fallback: z.string().nullable(),
    staleCoherentMaxAgeSec: z.number(),
    cachedAgeSec: z.number().nullable(),
    yieldPublishedAt: z.number().nullable().optional(),
    safetyPublishedAt: z.number().nullable().optional(),
    safetyAgeSec: z.number().nullable().optional(),
  }).optional(),
  /** `pys_inputs_at_publish` persistence from the latest publisher run (C3). */
  pysInputs: z.object({
    status: StatusHealthOrUnknownSchema,
    persistedCount: z.number().nullable(),
    nullCount: z.number().nullable(),
    nullRate: z.number().nullable(),
    threshold: z.number(),
    reason: z.string().nullable().optional(),
    sourceRunStartedAt: z.number().nullable().optional(),
  }).optional(),
});
export type YieldHealthSummary = z.output<typeof YieldHealthSummarySchema>;

const ConservationUnsignedRawSchema = z.string().max(100).regex(/^(0|[1-9][0-9]*)$/);
const ConservationSignedRawSchema = z.string().max(100).regex(/^(0|-?[1-9][0-9]*)$/);
const ConservationBlockSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ConservationEvmAddressPattern = /^0x[0-9a-fA-F]{40}$/;
const ConservationTronAddressPattern = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
export const MintBurnConservationRecordSchema = z.object({
  version: z.literal(1),
  key: z.string(),
  // Required by cached evidence admission, omitted from the published status projection.
  configFingerprint: z.string().optional(),
  stablecoinId: z.string(),
  chainId: z.string(),
  // Wire shape only; checksum and reviewed identity admission remain in shared/lib and the Worker.
  address: z.union([z.string().regex(ConservationEvmAddressPattern), z.string().regex(ConservationTronAddressPattern)]),
  decimals: z.number().int().min(0).max(255),
  checkedAt: ConservationBlockSchema,
  maxAgeSec: z.number().positive().optional(),
  status: z.enum(["ok", "mismatch", "unavailable", "unsupported"]),
  reason: z.string().optional(),
  fromBlock: ConservationBlockSchema.nullable(),
  toBlock: ConservationBlockSchema.nullable(),
  fromBlockHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  toBlockHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  fromTimestamp: ConservationBlockSchema.optional(),
  toTimestamp: ConservationBlockSchema.optional(),
  mintRaw: ConservationUnsignedRawSchema.optional(),
  burnRaw: ConservationUnsignedRawSchema.optional(),
  supplyDeltaRaw: ConservationSignedRawSchema.optional(),
  residualRaw: ConservationSignedRawSchema.optional(),
  logCount: ConservationBlockSchema.optional(),
  units: z.string().max(32).optional(),
}).refine((record) => (record.chainId === "tron" ? ConservationTronAddressPattern : ConservationEvmAddressPattern).test(record.address), {
  path: ["address"], message: "Conservation address format must match its chain",
});
export type MintBurnConservationRecord = z.output<typeof MintBurnConservationRecordSchema>;

const MintBurnSupplyReconciliationStatusSchema = z.enum([
  "ok", "unexplained-residual", "review-suppression", "unavailable", "unsupported-law",
]);
const MintBurnSupplyReconciliationClassSchema = z.object({
  mintRaw: ConservationUnsignedRawSchema,
  burnRaw: ConservationUnsignedRawSchema,
  eventCount: ConservationBlockSchema,
});
const MintBurnSupplyReconciliationClassesSchema = z.object({
  counted: MintBurnSupplyReconciliationClassSchema,
  review: MintBurnSupplyReconciliationClassSchema,
  bridge: MintBurnSupplyReconciliationClassSchema,
  atomic: MintBurnSupplyReconciliationClassSchema,
  protocol_internal: MintBurnSupplyReconciliationClassSchema,
});
const MintBurnSupplyReconciliationCheckpointSchema = z.object({
  number: ConservationBlockSchema,
  hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  timestamp: ConservationBlockSchema,
  supplyRaw: ConservationUnsignedRawSchema,
});
export const MintBurnSupplyReconciliationReceiptSchema = z.object({
  configKey: z.string(),
  // Persisted evidence requires the fingerprint; status omits the internal configuration JSON.
  configFingerprint: z.string().optional(),
  chainId: z.string(),
  stablecoinId: z.string(),
  address: z.string(),
  decimals: z.number().int().min(0).max(255),
  law: z.string(),
  day: ConservationBlockSchema,
  checkedAt: ConservationBlockSchema,
  status: MintBurnSupplyReconciliationStatusSchema,
  reason: z.string(),
  opening: MintBurnSupplyReconciliationCheckpointSchema.nullable(),
  closing: MintBurnSupplyReconciliationCheckpointSchema.nullable(),
  classes: MintBurnSupplyReconciliationClassesSchema.nullable(),
  reviewByReason: z.record(z.string(), MintBurnSupplyReconciliationClassSchema).nullable(),
  lawTermRaw: ConservationSignedRawSchema.nullable(),
  residualRaw: ConservationSignedRawSchema.nullable(),
  priceUsd: z.number().finite().positive().nullable(),
});
export type MintBurnSupplyReconciliationReceipt = z.output<typeof MintBurnSupplyReconciliationReceiptSchema>;

const MintBurnSupplyReconciliationLegSchema = z.object({
  configKey: z.string(),
  chainId: z.string(),
  address: z.string(),
  decimals: z.number().int().min(0).max(255),
  latestDay: ConservationBlockSchema.nullable(),
  checkedAt: ConservationBlockSchema.nullable(),
  status: MintBurnSupplyReconciliationStatusSchema,
  reason: z.string(),
  latest: MintBurnSupplyReconciliationReceiptSchema.optional(),
  windows: z.array(z.object({
    days: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]),
    fromDay: ConservationBlockSchema,
    toDay: ConservationBlockSchema,
    status: MintBurnSupplyReconciliationStatusSchema,
    reason: z.string(),
    supplyDeltaRaw: ConservationSignedRawSchema.optional(),
    residualRaw: ConservationSignedRawSchema.optional(),
    classes: MintBurnSupplyReconciliationClassesSchema.optional(),
    reviewByReason: z.record(z.string(), MintBurnSupplyReconciliationClassSchema).optional(),
  })),
  activeFindings: z.array(z.object({
    day: ConservationBlockSchema,
    status: z.enum(["unexplained-residual", "review-suppression"]),
    reason: z.string(),
    residualRaw: ConservationSignedRawSchema.optional(),
  })),
});
export type MintBurnSupplyReconciliationLeg = z.output<typeof MintBurnSupplyReconciliationLegSchema>;

const MintBurnReconciliationRowSchema = z.object({
  stablecoinId: z.string(),
  symbol: z.string(),
  status: z.enum(["ok", "critical", "insufficient-source"]),
  coverageStatus: z.union([MintBurnCoverageStatusSchema, z.literal("unknown")]),
  conservationIssue: z.string().optional(),
  conservation: z.array(MintBurnConservationRecordSchema).optional(),
  dailyReconciliation: z.array(MintBurnSupplyReconciliationLegSchema).optional(),
});
export type MintBurnReconciliationRow = z.output<typeof MintBurnReconciliationRowSchema>;

export const MintBurnReconciliationSummarySchema = z.object({
  conservationVersion: z.literal(1).optional(),
  checkedAt: z.number(),
  criticalCount: z.number(),
  rows: z.array(MintBurnReconciliationRowSchema),
});
export type MintBurnReconciliationSummary = z.output<typeof MintBurnReconciliationSummarySchema>;

export const ReserveDriftEntrySchema = z.object({
  coinId: z.string(),
  liveCollateralScore: z.number(),
  curatedCollateralScore: z.number(),
  delta: z.number(),
});
export type ReserveDriftEntry = z.output<typeof ReserveDriftEntrySchema>;


const CoinGeckoPriceDiffRowSchema = z.object({
  stablecoinId: z.string(),
  symbol: z.string(),
  name: z.string(),
  geckoId: z.string(),
  ourPrice: z.number(),
  coinGeckoPrice: z.number(),
  diffPct: z.number(),
  priceSource: z.string(),
  priceConfidence: z.string().nullable(),
});

export const CoinGeckoPriceDiffSchema = z.object({
  checkedAt: z.number(),
  trackedWithGeckoId: z.number(),
  comparedCoins: z.number(),
  mismatchedCount: z.number(),
  thresholdPct: z.number(),
  /**
   * Over-threshold rows withheld because the Pharos price is itself CoinGecko-sourced and CoinGecko's 24h volume
   * is below `STATUS_COINGECKO_SELF_DIFF_MIN_VOLUME_USD`; absent on payloads written before the rule.
   */
  suppressedMicroVolumeSelfComparisons: z.number().int().nonnegative().optional(),
  rows: z.array(CoinGeckoPriceDiffRowSchema),
});
export type CoinGeckoPriceDiff = z.output<typeof CoinGeckoPriceDiffSchema>;
