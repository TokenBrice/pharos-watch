import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { isMonthlyEpochYieldSource } from "@shared/lib/yield-source-cadence";
import { ACTIVE_YIELD_BEARING_STABLECOINS } from "@shared/lib/tracked-stablecoin-utils";
import {
  findStaleVenueRiskScores,
  resolveReviewedYieldRiskConfig,
  type StaleVenueRiskScore,
} from "@shared/lib/yield-source-risk-registry";
import type {
  YieldCoverageAuditQueueAction,
  YieldCoverageAuditQueueItem,
  YieldCoverageAuditQueueItemKind,
} from "@shared/types/status";
import { YIELD_ADAPTER_LIFECYCLE } from "../../lib/yield-config/yield-config-rate-sources";
import type { YieldAdapterLifecycleEntry, YieldAdapterManifestEntry } from "../../lib/yield-config/yield-config-registry";
import { YIELD_OPPORTUNITY_EXCLUSIONS } from "../../lib/yield-config/yield-opportunity-exclusions";
import {
  getRankingStaleThresholdMs,
  isComparisonAnchorStale,
} from "../../lib/yield-ranking-helpers";
import {
  getSupplementalFamilyStaleThresholdSec,
  REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  resolveYieldSourceKeyRoute,
  type SupplementalSourceFamilyKey,
} from "../../lib/yield-config/family-registry";

/** Minimum TVL (USD) for a published venue row to be flagged as missing venue-risk review. */
const HIGH_TVL_THRESHOLD_USD = 5_000_000;
const OPERATOR_QUEUE_ACTIONS = [
  "accept",
  "dismiss",
  "intentional-gap",
  "watch",
] as const satisfies readonly YieldCoverageAuditQueueAction[];

export interface TerminalHoldAdvisory {
  project: string;
  examplePool: string;
  poolCount: number;
  reopenTrigger: string;
}

export interface CoverageAuditOperatorQueue {
  /** Review signals stay outside disposition, truncation and health budgets. */
  terminalHoldAdvisories: TerminalHoldAdvisory[];
  persistence: "deferred" | "durable";
  promotionMode: "human-reviewed";
  allowedActions: YieldCoverageAuditQueueAction[];
  headlineGaps: CoverageAuditQueueItem[];
  recommendationCandidates: CoverageAuditQueueItem[];
  suppressedItemCount: number;
}

export interface ProtocolRecommendationSourceLink {
  label: string;
  url: string;
}

export interface ProtocolRecommendationExamplePool {
  pool: string;
  project: string;
  protocolCategory: string | null;
  symbol: string;
  chain: string;
  tvlUsd: number;
  apy: number;
  sourceUrl: string;
}

export interface ProtocolRecommendationPromotionMetadata {
  sourceQueue: "monthly-unmatched-high-tvl" | "uncovered-stablecoin-pools";
  sourceQueueField: "unmatchedHighTvlPools" | "uncoveredStablecoinPools";
  minPoolTvlUsd: number;
  queueQualifiedPoolCount: number;
  categoryGate: string[];
  passedCategoryGate: boolean;
  existingAllowlistMember: boolean;
}

export interface ProtocolRecommendationSuggestedConfig {
  targetFile: "worker/src/lib/yield-config/yield-config-lending-venues.ts";
  exportName: "LENDING_PROTOCOLS";
  anchor: string;
  snippet: string;
  notes: string[];
}

export interface VenueRiskConfigMissing {
  /** Slug an operator would add to the reviewed venue-risk registry. */
  project: string;
  protocolCategory: string | null;
  poolCount: number;
  totalTvlUsd: number;
  examplePools: string[];
  examplePoolDetails: ProtocolRecommendationExamplePool[];
  sourceLinks: ProtocolRecommendationSourceLink[];
  /** Published ranking assets behind a row-derived candidate. */
  stablecoinIds?: string[];
  /** Source keys of those rows; they show which route or alias is unreviewed. */
  sourceKeys?: string[];
}

/** Published ranking row reduced to the venue evidence the audit needs (A10). */
export interface PublishedYieldVenueRow {
  stablecoinId: string;
  /** Venue slug published in `sourceRisk.venueProtocol`, or null when unresolved. */
  venueProtocol: string | null;
  /** Publication provenance source key, used to recover a venue through the route table. */
  sourceKey: string | null;
  sourceTvlUsd: number | null;
}

export interface CoverageAuditQueueItem extends YieldCoverageAuditQueueItem {
  protocolCategory?: string | null;
  examplePools?: string[];
  examplePoolDetails?: ProtocolRecommendationExamplePool[];
  sourceLinks?: ProtocolRecommendationSourceLink[];
  suggestedConfig?: ProtocolRecommendationSuggestedConfig | null;
  promotionMetadata?: ProtocolRecommendationPromotionMetadata;
  reasonCodes?: string[];
  sourceKey?: string;
  reviewedAt?: string;
  reviewConfidence?: string;
}

function queueId(kind: YieldCoverageAuditQueueItemKind, value: string): string {
  return `${kind}:${value.toLowerCase().replace(/[^a-z0-9_.:-]+/gu, "-")}`;
}

function buildVenueRiskConfigMissingQueueItem(
  missing: VenueRiskConfigMissing,
): CoverageAuditQueueItem {
  const unattributed = missing.project.startsWith("linked-variant:");
  const publishedRowCount = missing.stablecoinIds?.length ?? 0;
  const detail = `${publishedRowCount || missing.poolCount} published row(s) above the high-TVL floor resolve to unknown venue risk; add a reviewed registry entry or alias.`;
  return {
    id: queueId("venue-risk-config-missing", missing.project),
    kind: "venue-risk-config-missing" as const,
    title: missing.project,
    detail: unattributed ? "Linked opportunity has no venue attribution. Verify its venue before reviewing risk." : detail,
    actionHint: unattributed ? "watch" : "accept",
    ...(unattributed ? { reasonCodes: ["venue-attribution-missing"] } : { project: missing.project }),
    poolCount: missing.poolCount,
    totalTvlUsd: missing.totalTvlUsd,
    protocolCategory: missing.protocolCategory,
    examplePools: missing.examplePools,
    examplePoolDetails: missing.examplePoolDetails,
    sourceLinks: missing.sourceLinks,
    ...(missing.stablecoinIds?.length ? { stablecoinIds: missing.stablecoinIds } : {}),
    ...(missing.sourceKeys?.length ? { sourceKey: missing.sourceKeys[0] } : {}),
  };
}

export function buildCoverageAuditOperatorQueue({
  manifestMissingIds,
  yieldBearingMissingFromRankings,
  venueRiskConfigMissing = [],
  terminalHoldAdvisories = [],
  nowMs = Date.now(),
  staleVenueRiskScores = findStaleVenueRiskScores(nowMs),
}: {
  manifestMissingIds: string[];
  yieldBearingMissingFromRankings: string[];
  venueRiskConfigMissing?: VenueRiskConfigMissing[];
  terminalHoldAdvisories?: TerminalHoldAdvisory[];
  nowMs?: number;
  staleVenueRiskScores?: StaleVenueRiskScore[];
}): CoverageAuditOperatorQueue {
  const headlineGaps: CoverageAuditQueueItem[] = [
    ...manifestMissingIds.map((stablecoinId) => ({
      id: queueId("manifest-missing", stablecoinId),
      kind: "manifest-missing" as const,
      title: stablecoinId,
      detail: "Yield-bearing tracked asset has no adapter-manifest entry.",
      actionHint: "accept" as const,
      stablecoinIds: [stablecoinId],
    })),
    ...yieldBearingMissingFromRankings.map((stablecoinId) => ({
      id: queueId("ranking-missing", stablecoinId),
      kind: "ranking-missing" as const,
      title: stablecoinId,
      detail: "Manifest-covered yield-bearing asset is absent from the latest rankings cache.",
      actionHint: "watch" as const,
      stablecoinIds: [stablecoinId],
    })),
  ];

  const recommendationCandidates: CoverageAuditQueueItem[] = [
    ...venueRiskConfigMissing.map(buildVenueRiskConfigMissingQueueItem),
    ...staleVenueRiskScores.map((stale) => ({
      id: queueId("stale-venue-risk-score", stale.protocol),
      kind: "stale-venue-risk-score" as const,
      title: stale.protocol,
      detail: `Venue-risk score last reviewed ${stale.reviewedAt} (${stale.ageDays}d ago${
        stale.confidence && stale.confidence !== "verified" ? `, ${stale.confidence} confidence` : ""
      }); re-verify audits, governance, and TVL.`,
      actionHint: "watch" as const,
      project: stale.protocol,
      reviewedAt: stale.reviewedAt,
      reviewConfidence: stale.confidence,
    })),
  ];

  return {
    persistence: "deferred",
    terminalHoldAdvisories,
    promotionMode: "human-reviewed",
    allowedActions: [...OPERATOR_QUEUE_ACTIONS],
    headlineGaps,
    recommendationCandidates,
    suppressedItemCount: 0,
  };
}

/**
 * Venue slug an operator still has to review for a published row: the published
 * venue when it carries no reviewed config, otherwise the venue the source-key
 * route table attributes to the row's prefix. Returns null when the row already
 * resolves to a reviewed venue. Unattributed linked rows retain a receipt key.
 */
function resolvePublishedVenueSlug(row: PublishedYieldVenueRow): string | null {
  const published = row.venueProtocol?.trim().toLowerCase();
  if (published) {
    return resolveReviewedYieldRiskConfig(published) == null ? published : null;
  }
  const routed = resolveYieldSourceKeyRoute(row.sourceKey)?.venueProtocol ?? null;
  // No venue to score. Keep the receipt identity as the review key only.
  if (routed == null) return row.sourceKey?.match(/^linked-variant:[^:]+(?=:)/)?.[0] ?? null;
  return resolveReviewedYieldRiskConfig(routed) == null ? routed : null;
}

/**
 * Published rows above the high-TVL floor whose resolved venue slug has no
 * reviewed entry or alias in the venue-risk registry (A10).
 */
export function buildPublishedVenueRiskConfigMissing(
  rows: readonly PublishedYieldVenueRow[],
): VenueRiskConfigMissing[] {
  const byVenue = new Map<string, { rows: PublishedYieldVenueRow[]; totalTvlUsd: number }>();
  for (const row of rows) {
    const tvlUsd = row.sourceTvlUsd;
    if (tvlUsd == null || !Number.isFinite(tvlUsd) || tvlUsd < HIGH_TVL_THRESHOLD_USD) continue;
    const venue = resolvePublishedVenueSlug(row);
    if (venue == null) continue;
    const entry = byVenue.get(venue) ?? { rows: [], totalTvlUsd: 0 };
    entry.rows.push(row);
    entry.totalTvlUsd += tvlUsd;
    byVenue.set(venue, entry);
  }

  return [...byVenue.entries()]
    .map(([project, entry]) => ({
      project,
      protocolCategory: null,
      poolCount: entry.rows.length,
      totalTvlUsd: entry.totalTvlUsd,
      examplePools: [],
      examplePoolDetails: [],
      sourceLinks: [],
      stablecoinIds: [...new Set(entry.rows.map((row) => row.stablecoinId))].sort(),
      sourceKeys: [...new Set(entry.rows.flatMap((row) => (row.sourceKey ? [row.sourceKey] : [])))].sort(),
    }))
    .sort((a, b) => b.totalTvlUsd - a.totalTvlUsd);
}

// ── Non-DL Coverage Audit Detectors (#2936) ─────────────────────────────────
// Self-contained detectors that audit Yield Intelligence health directly:
// supplemental family inventory, manifest/ranking completeness, on-chain
// anchor hygiene, lifecycle reviews, and published venue risk coverage.

export interface SupplementalInventorySnapshotInput {
  updatedAt: number;
  candidateCount: number;
  degraded?: boolean;
}

export type SupplementalInventoryAuditReason =
  | "missing-snapshot"
  | "stale-snapshot"
  | "empty-inventory"
  | "degraded-family";

export interface SupplementalInventoryAuditFinding {
  family: SupplementalSourceFamilyKey;
  reasons: SupplementalInventoryAuditReason[];
  updatedAt: number | null;
  ageSeconds: number | null;
  staleThresholdSec: number;
  candidateCount: number | null;
}

function isSnapshotMap(
  value: ReadonlyMap<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput>
    | Readonly<Partial<Record<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput>>>,
): value is ReadonlyMap<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput> {
  return value instanceof Map;
}

export function auditSupplementalInventory(
  snapshots: ReadonlyMap<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput>
    | Readonly<Partial<Record<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput>>>,
  nowSec: number,
  families: readonly SupplementalSourceFamilyKey[] = REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
): { healthyCount: number; findings: SupplementalInventoryAuditFinding[] } {
  const lookup = isSnapshotMap(snapshots)
    ? (family: SupplementalSourceFamilyKey) => snapshots.get(family)
    : (family: SupplementalSourceFamilyKey) => snapshots[family];
  const findings: SupplementalInventoryAuditFinding[] = [];
  let healthyCount = 0;

  for (const family of families) {
    const staleThresholdSec = getSupplementalFamilyStaleThresholdSec(family);
    const snapshot = lookup(family);
    if (!snapshot) {
      findings.push({
        family,
        reasons: ["missing-snapshot"],
        updatedAt: null,
        ageSeconds: null,
        staleThresholdSec,
        candidateCount: null,
      });
      continue;
    }

    const reasons: SupplementalInventoryAuditReason[] = [];
    const assessed = snapshot.updatedAt > 0
      ? assessFreshnessTimestamp(nowSec, snapshot.updatedAt)
      : { ageSeconds: null, reason: "invalid-timestamp" as const };
    const ageSeconds = assessed.ageSeconds;
    if (assessed.reason != null || ageSeconds == null || ageSeconds > staleThresholdSec) {
      reasons.push("stale-snapshot");
    }
    if (snapshot.degraded === true) {
      reasons.push("degraded-family");
    }
    if (!Number.isFinite(snapshot.candidateCount) || snapshot.candidateCount <= 0) {
      reasons.push("empty-inventory");
    }

    if (reasons.length === 0) {
      healthyCount += 1;
    } else {
      findings.push({
        family,
        reasons,
        updatedAt: snapshot.updatedAt,
        ageSeconds,
        staleThresholdSec,
        candidateCount: snapshot.candidateCount,
      });
    }
  }

  return { healthyCount, findings };
}

export interface ManifestAndRankingAuditResult {
  activeYieldBearingCount: number;
  manifestCoveredCount: number;
  intentionalGapIds: string[];
  manifestMissingIds: string[];
  yieldBearingMissingFromRankings: string[];
}

export function auditManifestAndRankingCompleteness(params: {
  manifestEntries: readonly Pick<YieldAdapterManifestEntry, "stablecoinId" | "status">[];
  publishedStablecoinIds: ReadonlySet<string>;
  activeYieldBearingIds?: readonly string[];
}): ManifestAndRankingAuditResult {
  const activeIds = [...new Set(
    params.activeYieldBearingIds ?? ACTIVE_YIELD_BEARING_STABLECOINS.map((coin) => coin.id),
  )].sort((a, b) => a.localeCompare(b));
  const manifestById = new Map(
    params.manifestEntries.map((entry) => [entry.stablecoinId, entry] as const),
  );

  const manifestMissingIds: string[] = [];
  const yieldBearingMissingFromRankings: string[] = [];
  const intentionalGapIds: string[] = [];
  let manifestCoveredCount = 0;

  for (const id of activeIds) {
    const entry = manifestById.get(id);
    if (!entry) {
      manifestMissingIds.push(id);
      continue;
    }
    if (entry.status === "intentional-gap") {
      intentionalGapIds.push(id);
      continue;
    }
    manifestCoveredCount += 1;
    if (!params.publishedStablecoinIds.has(id)) {
      yieldBearingMissingFromRankings.push(id);
    }
  }

  return {
    activeYieldBearingCount: activeIds.length,
    manifestCoveredCount,
    intentionalGapIds,
    manifestMissingIds,
    yieldBearingMissingFromRankings,
  };
}

export interface OnchainAnchorHygieneRow {
  stablecoinId: string;
  sourceKey: string;
  dataSource: string;
  observationKind?: "full" | "anchor-only" | null;
  sourceObservedAt: number | null;
  comparisonAnchorObservedAt: number | null;
  /** Earliest recorded observation timestamp for this `(stablecoinId, sourceKey)` series. */
  firstObservedAt?: number | null;
}

export type OnchainAnchorHygieneReason =
  | "stale-source-observation"
  | "stuck-anchor-only"
  | "stale-comparison-anchor";

export interface OnchainAnchorHygieneFinding {
  stablecoinId: string;
  sourceKey: string;
  reasons: OnchainAnchorHygieneReason[];
  sourceAgeSeconds: number | null;
  anchorAgeSeconds: number | null;
}

const ANCHOR_MATURATION_GRACE_SEC = 8 * DAY_SECONDS;
const MONTHLY_EPOCH_ANCHOR_MATURATION_GRACE_SEC = 45 * DAY_SECONDS;

export function auditOnchainAnchorHygiene(
  rows: readonly OnchainAnchorHygieneRow[],
  nowSec: number,
): OnchainAnchorHygieneFinding[] {
  const findings: OnchainAnchorHygieneFinding[] = [];

  for (const row of rows) {
    const reasons: OnchainAnchorHygieneReason[] = [];
    const sourceThresholdSec = getRankingStaleThresholdMs(row.dataSource, row.sourceKey) / 1000;
    const maturationGraceSec = isMonthlyEpochYieldSource(row.dataSource, row.sourceKey)
      ? MONTHLY_EPOCH_ANCHOR_MATURATION_GRACE_SEC
      : ANCHOR_MATURATION_GRACE_SEC;

    const sourceAgeSeconds = row.sourceObservedAt != null && Number.isFinite(row.sourceObservedAt)
      ? Math.trunc(nowSec - row.sourceObservedAt)
      : null;
    if (sourceAgeSeconds == null || sourceAgeSeconds < -300 || sourceAgeSeconds > sourceThresholdSec) {
      reasons.push("stale-source-observation");
    }

    const anchorAgeSeconds =
      row.comparisonAnchorObservedAt != null && Number.isFinite(row.comparisonAnchorObservedAt)
        ? Math.trunc(nowSec - row.comparisonAnchorObservedAt)
        : null;

    if (row.observationKind === "anchor-only") {
      const seriesAgeSec = row.firstObservedAt != null && Number.isFinite(row.firstObservedAt)
        ? Math.trunc(nowSec - row.firstObservedAt)
        : null;
      if (seriesAgeSec != null && seriesAgeSec > maturationGraceSec) {
        reasons.push("stuck-anchor-only");
      }
    } else if (
      (anchorAgeSeconds != null && anchorAgeSeconds < 0)
      || (
        (anchorAgeSeconds != null || isMonthlyEpochYieldSource(row.dataSource, row.sourceKey))
        && isComparisonAnchorStale({
          dataSource: row.dataSource,
          sourceKey: row.sourceKey,
          comparisonAnchorAgeSeconds: anchorAgeSeconds,
          sourceObservedAt: row.sourceObservedAt,
          comparisonAnchorObservedAt: row.comparisonAnchorObservedAt,
          observationKind: row.observationKind,
        })
      )
    ) {
      reasons.push("stale-comparison-anchor");
    }
    // Direct-read on-chain sources (Liquity, Enosys, Metal X, Curve scrvUSD, Hive HBD,
    // supplemental pools) have observationKind !== "anchor-only" and no comparison anchor;
    // never flag them as stuck-anchor-only.

    if (reasons.length > 0) {
      findings.push({
        stablecoinId: row.stablecoinId,
        sourceKey: row.sourceKey,
        reasons,
        sourceAgeSeconds,
        anchorAgeSeconds,
      });
    }
  }

  return findings.sort(
    (a, b) => a.stablecoinId.localeCompare(b.stablecoinId) || a.sourceKey.localeCompare(b.sourceKey),
  );
}

export interface LifecycleReviewAuditFinding {
  kind: "adapter-lifecycle" | "opportunity-exclusion";
  id: string;
  code: string;
  nextReviewAt: string | null;
  overdueDays: number | null;
  reason: "review-due" | "invalid-review-date";
}

export function auditLifecycleReviews(
  nowMs: number,
  options?: {
    lifecycleRegistry?: Readonly<Record<string, YieldAdapterLifecycleEntry>>;
    includeOpportunityExclusions?: boolean;
  },
): LifecycleReviewAuditFinding[] {
  const lifecycleRegistry = options?.lifecycleRegistry ?? YIELD_ADAPTER_LIFECYCLE;
  const findings: LifecycleReviewAuditFinding[] = [];

  for (const [stablecoinId, entry] of Object.entries(lifecycleRegistry).sort(([a], [b]) => a.localeCompare(b))) {
    const nextReviewAt = entry.reason?.nextReviewAt;
    if (!nextReviewAt) continue;
    if (!isValidIsoDateOnly(nextReviewAt)) {
      findings.push({
        kind: "adapter-lifecycle",
        id: stablecoinId,
        code: entry.reason?.code ?? entry.lifecycle,
        nextReviewAt,
        overdueDays: null,
        reason: "invalid-review-date",
      });
      continue;
    }
    const reviewMs = Date.parse(`${nextReviewAt}T00:00:00Z`);
    if (reviewMs <= nowMs) {
      findings.push({
        kind: "adapter-lifecycle",
        id: stablecoinId,
        code: entry.reason?.code ?? entry.lifecycle,
        nextReviewAt,
        overdueDays: Math.floor((nowMs - reviewMs) / (DAY_SECONDS * 1000)),
        reason: "review-due",
      });
    }
  }

  if (options?.includeOpportunityExclusions !== false) {
    for (const exclusion of YIELD_OPPORTUNITY_EXCLUSIONS) {
      if (exclusion.disposition === "terminal") continue;
      const nextReviewAt = exclusion.nextReviewAt;
      const id = exclusion.projects.join(",");
      if (!isValidIsoDateOnly(nextReviewAt)) {
        findings.push({
          kind: "opportunity-exclusion",
          id,
          code: exclusion.disposition,
          nextReviewAt,
          overdueDays: null,
          reason: "invalid-review-date",
        });
        continue;
      }
      const reviewMs = Date.parse(`${nextReviewAt}T00:00:00Z`);
      if (reviewMs <= nowMs) {
        findings.push({
          kind: "opportunity-exclusion",
          id,
          code: exclusion.disposition,
          nextReviewAt,
          overdueDays: Math.floor((nowMs - reviewMs) / (DAY_SECONDS * 1000)),
          reason: "review-due",
        });
      }
    }
  }

  return findings.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

export interface NonDlCoverageAuditSummary {
  supplementalInventory: ReturnType<typeof auditSupplementalInventory>;
  manifestAndRanking: ManifestAndRankingAuditResult;
  anchorHygiene: OnchainAnchorHygieneFinding[];
  lifecycleReviews: LifecycleReviewAuditFinding[];
  venueRiskConfigMissing: VenueRiskConfigMissing[];
  staleVenueRiskScores: StaleVenueRiskScore[];
  operatorQueue: CoverageAuditOperatorQueue;
}

/**
 * Self-contained non-DL coverage audit composer.
 * Audits supplemental family inventory, manifest/ranking completeness, on-chain
 * anchor hygiene, lifecycle review deadlines, and published venue-risk coverage.
 */
export function buildNonDlCoverageAuditSummary(params: {
  nowSec: number;
  supplementalSnapshots: ReadonlyMap<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput>
    | Readonly<Partial<Record<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput>>>;
  manifestEntries: readonly Pick<YieldAdapterManifestEntry, "stablecoinId" | "status">[];
  publishedStablecoinIds: ReadonlySet<string>;
  publishedVenueRows: readonly PublishedYieldVenueRow[];
  anchorRows?: readonly OnchainAnchorHygieneRow[];
  activeYieldBearingIds?: readonly string[];
  lifecycleRegistry?: Readonly<Record<string, YieldAdapterLifecycleEntry>>;
  includeOpportunityExclusions?: boolean;
}): NonDlCoverageAuditSummary {
  const nowMs = params.nowSec * 1000;
  const supplementalInventory = auditSupplementalInventory(params.supplementalSnapshots, params.nowSec);
  const manifestAndRanking = auditManifestAndRankingCompleteness({
    manifestEntries: params.manifestEntries,
    publishedStablecoinIds: params.publishedStablecoinIds,
    activeYieldBearingIds: params.activeYieldBearingIds,
  });
  const anchorHygiene = auditOnchainAnchorHygiene(params.anchorRows ?? [], params.nowSec);
  const lifecycleReviews = auditLifecycleReviews(nowMs, {
    lifecycleRegistry: params.lifecycleRegistry,
    includeOpportunityExclusions: params.includeOpportunityExclusions,
  });
  const venueRiskConfigMissing = buildPublishedVenueRiskConfigMissing(params.publishedVenueRows);
  const staleVenueRiskScores = findStaleVenueRiskScores(nowMs);
  const operatorQueue = buildCoverageAuditOperatorQueue({
    manifestMissingIds: manifestAndRanking.manifestMissingIds,
    yieldBearingMissingFromRankings: manifestAndRanking.yieldBearingMissingFromRankings,
    venueRiskConfigMissing,
    nowMs,
    staleVenueRiskScores,
  });

  return {
    supplementalInventory,
    manifestAndRanking,
    anchorHygiene,
    lifecycleReviews,
    venueRiskConfigMissing,
    staleVenueRiskScores,
    operatorQueue,
  };
}
