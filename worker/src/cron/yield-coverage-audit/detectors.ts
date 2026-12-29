import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { isMonthlyEpochYieldSource, MORPHO_NET_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { resolveChainId } from "@shared/types/chain-identity";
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
import { AUTO_LENDING_POOL_MAP, LENDING_PROTOCOL_ALLOWLIST } from "../../lib/yield-config/yield-config-lending-protocols";
import { EXPLICIT_YIELD_SOURCE_POOL_MAP } from "../../lib/yield-config/yield-config-explicit-pools";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import { YIELD_ADAPTER_LIFECYCLE } from "../../lib/yield-config/yield-config-rate-sources";
import type { YieldAdapterLifecycleEntry, YieldAdapterManifestEntry } from "../../lib/yield-config/yield-config-registry";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import { findReviewedYieldSourceExclusion, YIELD_OPPORTUNITY_EXCLUSIONS } from "../../lib/yield-config/yield-opportunity-exclusions";
import {
  getRankingStaleThresholdMs,
  isComparisonAnchorStale,
} from "../../lib/yield-ranking-helpers";
import { isBlockedYieldOpportunitySource, selectVariantDlPool } from "../yield-helpers";
import {
  getSupplementalFamilyStaleThresholdSec,
  REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  resolveYieldSourceKeyRoute,
  type SupplementalSourceFamilyKey,
} from "../../lib/yield-config/family-registry";
import { explainExplicitYieldPoolEligibility, explainDeterministicAutoLendingEligibility, finalOpportunityTvlFloor, type AutoLendingEligibilityReasonCode } from "../yield-sync/resolve-pools";
import type { DlPool } from "../yield-sync/types";

/** Minimum TVL (USD) for a pool to be flagged as an unmatched high-TVL pool. */
const HIGH_TVL_THRESHOLD_USD = 5_000_000;
/** TVL floor (USD) for a protocol to be promoted to the high-confidence recommendation tier. */
const HIGH_CONFIDENCE_TVL_USD = 10_000_000;
/** Minimum pool count for a protocol to reach the high-confidence recommendation tier. */
const HIGH_CONFIDENCE_MIN_POOL_COUNT = 3;
const ALLOWLIST_AUDIT_QUEUE_ANCHOR = "YIELD_ALLOWLIST_AUDIT_QUEUE_ANCHOR";
const DEFILLAMA_PROTOCOLS_SOURCE_URL = "https://api.llama.fi/protocols";
const DEFILLAMA_YIELD_POOL_CHART_URL = "https://yields.llama.fi/chart";
const OPERATOR_QUEUE_ACTIONS = [
  "accept",
  "dismiss",
  "intentional-gap",
  "watch",
] as const satisfies readonly YieldCoverageAuditQueueAction[];
const HIGH_CONFIDENCE_PROTOCOL_CATEGORIES = new Set([
  "cdp",
  "lending",
  "rwa lending",
  "uncollateralized lending",
]);

function normalizeProtocolProjectKey(project: string): string {
  return project.trim().toLowerCase();
}

function normalizeProtocolCategory(category: string | null | undefined): string | null {
  const normalized = category?.trim();
  return normalized ? normalized : null;
}

export function isHighConfidenceProtocolCategory(category: string | null | undefined): boolean {
  const normalized = normalizeProtocolCategory(category)?.toLowerCase();
  return normalized != null && HIGH_CONFIDENCE_PROTOCOL_CATEGORIES.has(normalized);
}

export function buildProtocolCategoryLookupFromCachePayload(payload: unknown): {
  protocolCount: number;
  categoriesByProject: Map<string, string>;
} | null {
  let rows: unknown;
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (payload != null && typeof payload === "object") {
    const envelope = payload as { protocols?: unknown; data?: unknown };
    if (("protocols" in envelope && !Array.isArray(envelope.protocols))
      || ("data" in envelope && !Array.isArray(envelope.data))) return null;
    rows = envelope.protocols ?? envelope.data;
  }
  if (!Array.isArray(rows)) return null;

  const categoriesByProject = new Map<string, string>();
  for (const row of rows) {
    if (row == null || typeof row !== "object" || Array.isArray(row)) return null;
    const protocol = row as { category?: unknown; slug?: unknown };
    if (typeof protocol.slug !== "string" || !protocol.slug.trim()) return null;
    if (protocol.category != null && typeof protocol.category !== "string") return null;
    // A missing category is valid provider evidence, but cannot pass the category gate.
    const category = normalizeProtocolCategory(typeof protocol.category === "string" ? protocol.category : null);
    if (category) categoriesByProject.set(normalizeProtocolProjectKey(protocol.slug), category);
  }
  return { protocolCount: rows.length, categoriesByProject };
}

interface TerminalHoldAdvisory {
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

export interface StaleAutoLendingOverride {
  stablecoinId: string;
  pool: string;
  reasons: string[];
  project: string | null;
  symbol: string | null;
  chain: string | null;
  tvlUsd: number | null;
  apy: number | null;
  requiredMinTvlUsd: number | null;
}

interface IdentifyStaleAutoLendingOverrideOptions {
  stablecoinSupplyById?: Map<string, number>;
  stablecoinSupplyMapState?: "ok" | "missing" | "malformed";
  safetyScores?: Map<string, { score: number }>;
  /**
   * Identifiable provider rows read this run but rejected by validation (APY
   * envelope, missing symbol, exposure, ...): their pin is unavailable, not missing.
   */
  rejectedPoolIds?: ReadonlySet<string>;
  overridePoolMap?: Readonly<Record<string, string>>;
  /**
   * Set false when auditing without a DeFiLlama snapshot (retired/empty DL feed)
   * so DL-only override checks return no false-positive `missing-pool` findings.
   */
  dlSnapshotAvailable?: boolean;
}

/** Registry that pins a curated DeFiLlama yield surface for one asset (B20). */
export type CuratedPinRegistry = "native-pool" | "variant-pool";

/**
 * A curated pin whose DeFiLlama surface has disappeared. `missing-pool` is the
 * only reason this detector emits; `coverage` cross-references the published
 * rankings so a dead config is distinguishable from a live coverage outage.
 */
export interface DeadCuratedPin {
  stablecoinId: string;
  registry: CuratedPinRegistry;
  /** Representative pin value: the absent pool id, or the variant identity. */
  pin: string;
  /** Absent curated pool ids (empty for a variant pin, which resolves by symbol). */
  missingPoolIds: string[];
  /** Curated pool ids still in the snapshot. */
  presentPoolIds: string[];
  reasons: string[];
  /**
   * `coverage-outage` when the asset publishes no ranking row, `dead-config`
   * when it still publishes through another source, `null` when the caller did
   * not supply the published ranking ids.
   */
  coverage: "coverage-outage" | "dead-config" | null;
}

export interface IdentifyDeadCuratedPinsOptions {
  /** Stablecoin ids present in the latest published yield rankings cache. */
  publishedStablecoinIds?: ReadonlySet<string>;
  /**
   * Curated pools whose provider row was read this run but rejected by
   * validation (APY envelope, missing symbol, null TVL, ...). Their absence from
   * the accepted snapshot is unavailable evidence, not proof that the pin is
   * dead (R2/R6).
   */
  unavailablePoolIds?: ReadonlySet<string>;
  publishedVenueRows?: readonly PublishedYieldVenueRow[];
  /**
   * Set false when auditing without a DeFiLlama snapshot (retired/empty DL feed)
   * so DL-only curated pin checks return no false-positive `missing-pool` findings.
   */
  dlSnapshotAvailable?: boolean;
}

const AUTO_LENDING_AUDIT_REASON: Record<AutoLendingEligibilityReasonCode, string> = {
  collision: "collision-blocked",
  "safety-score": "below-safety-score",
  "pool-exposure": "non-single-exposure",
  "pool-stablecoin": "not-stablecoin",
  "protocol-allowlist": "project-not-allowlisted",
  "apy-floor": "below-apy-floor",
  "tvl-floor": "below-tvl-floor",
  "supply-map-unavailable": "supply-map-unavailable",
  "source-blocked": "blocked-source",
};

/** An ok snapshot can omit a coin's card entirely; that is unrated, not score 0. */
const SAFETY_SCORE_UNAVAILABLE_AUDIT_REASON = "safety-score-unavailable";

export interface CoverageGapPool {
  pool: string;
  project: string;
  protocolCategory: string | null;
  symbol: string;
  chain: string;
  tvlUsd: number;
  apy: number;
}

export interface ProtocolRecommendationExamplePool extends CoverageGapPool {
  sourceUrl: string;
}

export interface ProtocolRecommendationSourceLink {
  label: string;
  url: string;
}

export interface ProtocolRecommendationSuggestedConfig {
  targetFile: "worker/src/lib/yield-config/yield-config-lending-venues.ts";
  exportName: "LENDING_PROTOCOLS";
  anchor: typeof ALLOWLIST_AUDIT_QUEUE_ANCHOR;
  snippet: string;
  notes: string[];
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

export interface ProtocolRecommendation {
  project: string;
  protocolCategory: string | null;
  poolCount: number;
  totalTvlUsd: number;
  recommendedTier: "high-confidence" | "review-needed";
  examplePools: string[];
  examplePoolDetails: ProtocolRecommendationExamplePool[];
  sourceLinks: ProtocolRecommendationSourceLink[];
  suggestedConfig: ProtocolRecommendationSuggestedConfig | null;
  promotionMetadata: ProtocolRecommendationPromotionMetadata;
}

/**
 * One tracked yield-bearing asset (or symbol-sharing asset set) with uncovered
 * high-TVL DeFiLlama pools that look like its native yield surface. Grouped per
 * resolved asset so a six-chain deployment is one decision, not six queue rows.
 * The `CoverageGapPool` fields describe the group's largest pool.
 */
export interface NativeExactPoolRecommendation extends CoverageGapPool {
  stablecoinIds: string[];
  /** Every grouped pool id, highest TVL first. */
  poolIds: string[];
  /** Distinct chains in the group, highest TVL first. */
  chains: string[];
  poolCount: number;
  totalTvlUsd: number;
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
  /** Published ranking assets behind a row-derived candidate (empty for pool-derived). */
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

export interface IdentifyCoverageGapsOptions {
  /** Latest published ranking rows, for row-derived venue-risk candidates (A10). */
  publishedVenueRows?: readonly PublishedYieldVenueRow[];
  /** Stablecoin ids already present in the published rankings (native-pool gate, C7). */
  publishedStablecoinIds?: ReadonlySet<string>;
}

export interface CoverageGaps {
  terminalHoldAdvisories: TerminalHoldAdvisory[];
  /**
   * High-TVL uncovered pools on unsupported protocols whose DeFiLlama category
   * is a lending family or unknown, so an allowlist entry can still fix them.
   */
  unmatchedHighTvlPools: CoverageGapPool[];
  /**
   * One representative pool per unsupported protocol whose known DeFiLlama
   * category is outside the lending families, so the lending allowlist is not
   * the remedy. Gated on the same high-TVL floor as the headline queue.
   */
  missingProtocols: CoverageGapPool[];
  /** Actionable protocol recommendations based on TVL and pool count. */
  protocolRecommendations: ProtocolRecommendation[];
  /** High-TVL pools that look like native yield surfaces for tracked yield-bearing assets. */
  nativeExactPoolRecommendations: NativeExactPoolRecommendation[];
  /** High-TVL pools on protocol families that should be handled by source-family adapters. */
  sourceFamilyAdapterRecommendations: ProtocolRecommendation[];
  /** High-TVL non-allowlisted lending protocols that may warrant allowlist review. */
  lendingAllowlistRecommendations: ProtocolRecommendation[];
  /** Covered pools and published rows whose venue slug has no reviewed venue-risk config. */
  venueRiskConfigMissing: VenueRiskConfigMissing[];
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

const MORPHO_PROJECTS = new Set(["morpho", "morpho-blue", "morpho-v1"]);

function publishedMorphoVaults(rows: readonly PublishedYieldVenueRow[]): Set<string> {
  const vaults = new Set<string>();
  for (const row of rows) {
    const key = row.sourceKey?.replace(/^linked-variant:[^:]+:/, "").toLowerCase();
    const route = resolveYieldSourceKeyRoute(key);
    if (!key || route?.family !== "morpho") continue;
    const [chain, address, extra] = key.slice(route.prefix.length).split(":");
    const vault = canonicalEvmAddress(address, { allowZero: false });
    const chainId = chain && resolveChainId(chain);
    if (chainId && vault && extra == null) vaults.add(`${route.prefix}${chainId}:${vault}`);
  }
  return vaults;
}

const SOURCE_FAMILY_ADAPTER_PROJECTS = new Set([
  "aave-v3",
  "aave-v4",
  "beefy",
  "compound-v3",
  ...MORPHO_PROJECTS,
  "pendle",
  "yearn-finance",
]);

function buildCoverageGapPool(pool: DlPool, protocolCategory: string | null): CoverageGapPool {
  return {
    pool: pool.pool,
    project: pool.project,
    protocolCategory,
    symbol: pool.symbol,
    chain: pool.chain,
    tvlUsd: pool.tvlUsd,
    apy: pool.apy,
  };
}

function buildYieldPoolSourceUrl(poolId: string): string {
  return `${DEFILLAMA_YIELD_POOL_CHART_URL}/${encodeURIComponent(poolId)}`;
}

function inferProtocolLabel(project: string): string {
  return project
    .split(/[-_.]+/u)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function buildSuggestedLendingAllowlistConfig(project: string): ProtocolRecommendationSuggestedConfig {
  return {
    targetFile: "worker/src/lib/yield-config/yield-config-lending-venues.ts",
    exportName: "LENDING_PROTOCOLS",
    anchor: ALLOWLIST_AUDIT_QUEUE_ANCHOR,
    snippet: `  ${JSON.stringify(project)}: { label: ${JSON.stringify(inferProtocolLabel(project))} },`,
    notes: [
      "Verify the display label before promoting.",
      "Keep the protocol near the audit-queue comment anchor for the current round.",
    ],
  };
}

interface ProjectPoolAggregation {
  base: VenueRiskConfigMissing;
  sortedPools: CoverageGapPool[];
}

function aggregatePoolsByProject(
  pools: CoverageGapPool[],
  options: {
    minTotalTvlUsd?: number;
    hasProtocolCategory?: (category: string | null) => boolean;
  } = {},
): ProjectPoolAggregation[] {
  const byProject = new Map<string, { pools: CoverageGapPool[]; tvl: number }>();
  for (const pool of pools) {
    const entry = byProject.get(pool.project) ?? { pools: [], tvl: 0 };
    entry.pools.push(pool);
    entry.tvl += pool.tvlUsd;
    byProject.set(pool.project, entry);
  }

  return [...byProject.entries()]
    .filter(([, value]) => options.minTotalTvlUsd == null || value.tvl >= options.minTotalTvlUsd)
    .map(([project, value]) => {
      const sortedPools = [...value.pools].sort((a, b) => b.tvlUsd - a.tvlUsd);
      const hasProtocolCategory = options.hasProtocolCategory ?? ((category) => category != null);
      const protocolCategory = sortedPools.find((pool) => hasProtocolCategory(pool.protocolCategory))
        ?.protocolCategory ?? null;
      const examplePoolDetails = sortedPools.slice(0, 3).map((pool) => ({
        ...pool,
        sourceUrl: buildYieldPoolSourceUrl(pool.pool),
      }));
      const base: VenueRiskConfigMissing = {
        project,
        protocolCategory,
        poolCount: value.pools.length,
        totalTvlUsd: value.tvl,
        examplePools: examplePoolDetails.map((pool) => pool.pool),
        examplePoolDetails,
        sourceLinks: [
          {
            label: "DeFiLlama protocols category source",
            url: DEFILLAMA_PROTOCOLS_SOURCE_URL,
          },
          ...examplePoolDetails.map((pool) => ({
            label: `DeFiLlama yield chart: ${pool.symbol} on ${pool.chain}`,
            url: pool.sourceUrl,
          })),
        ],
      };
      return { base, sortedPools };
    })
    .sort((a, b) => b.base.totalTvlUsd - a.base.totalTvlUsd);
}

function buildProtocolRecommendations(
  pools: CoverageGapPool[],
  options: {
    sourceQueue: ProtocolRecommendationPromotionMetadata["sourceQueue"];
    sourceQueueField: ProtocolRecommendationPromotionMetadata["sourceQueueField"];
    includeAllowlistConfig: boolean;
  } = {
    sourceQueue: "uncovered-stablecoin-pools",
    sourceQueueField: "uncoveredStablecoinPools",
    includeAllowlistConfig: false,
  },
): ProtocolRecommendation[] {
  return aggregatePoolsByProject(pools, { minTotalTvlUsd: HIGH_TVL_THRESHOLD_USD })
    .map(({ base, sortedPools }) => {
      const recommendedTier: ProtocolRecommendation["recommendedTier"] =
        base.totalTvlUsd >= HIGH_CONFIDENCE_TVL_USD &&
        base.poolCount >= HIGH_CONFIDENCE_MIN_POOL_COUNT &&
        isHighConfidenceProtocolCategory(base.protocolCategory)
          ? "high-confidence"
          : "review-needed";
      const queueQualifiedPoolCount = sortedPools
        .filter((pool) => pool.tvlUsd >= HIGH_TVL_THRESHOLD_USD).length;
      return {
        project: base.project,
        protocolCategory: base.protocolCategory,
        poolCount: base.poolCount,
        totalTvlUsd: base.totalTvlUsd,
        recommendedTier,
        examplePools: base.examplePools,
        examplePoolDetails: base.examplePoolDetails,
        sourceLinks: base.sourceLinks,
        suggestedConfig: options.includeAllowlistConfig
          ? buildSuggestedLendingAllowlistConfig(base.project)
          : null,
        promotionMetadata: {
          sourceQueue: options.sourceQueue,
          sourceQueueField: options.sourceQueueField,
          minPoolTvlUsd: HIGH_TVL_THRESHOLD_USD,
          queueQualifiedPoolCount,
          categoryGate: [...HIGH_CONFIDENCE_PROTOCOL_CATEGORIES].sort(),
          passedCategoryGate: isHighConfidenceProtocolCategory(base.protocolCategory),
          existingAllowlistMember: LENDING_PROTOCOL_ALLOWLIST.has(base.project),
        },
      };
    });
}

function buildVenueRiskConfigMissing(pools: CoverageGapPool[]): VenueRiskConfigMissing[] {
  return aggregatePoolsByProject(pools, {
    hasProtocolCategory: (category) => Boolean(category),
  }).map(({ base }) => base);
}

function normalizeRecommendationSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

function buildYieldBearingSymbolIndex(): Map<string, string[]> {
  const bySymbol = new Map<string, string[]>();
  for (const coin of ACTIVE_YIELD_BEARING_STABLECOINS) {
    const symbol = normalizeRecommendationSymbol(coin.symbol);
    const ids = bySymbol.get(symbol) ?? [];
    ids.push(coin.id);
    bySymbol.set(symbol, ids);
  }
  return bySymbol;
}

function queueId(kind: YieldCoverageAuditQueueItemKind, value: string): string {
  return `${kind}:${value.toLowerCase().replace(/[^a-z0-9_.:-]+/gu, "-")}`;
}

function poolTitle(pool: CoverageGapPool): string {
  return `${pool.symbol} on ${pool.project}`;
}

function buildPoolQueueItem(
  kind: Extract<YieldCoverageAuditQueueItemKind, "unmatched-high-tvl-pool" | "missing-protocol">,
  pool: CoverageGapPool,
  actionHint: YieldCoverageAuditQueueAction,
): YieldCoverageAuditQueueItem {
  return {
    id: queueId(kind, pool.pool),
    kind,
    title: poolTitle(pool),
    detail: `${pool.chain} pool ${pool.pool}`,
    actionHint,
    project: pool.project,
    pool: pool.pool,
    symbol: pool.symbol,
    chain: pool.chain,
    tvlUsd: pool.tvlUsd,
    apy: pool.apy,
  };
}

function buildStaleOverrideQueueItem(override: StaleAutoLendingOverride): CoverageAuditQueueItem {
  const sizeGatedPin = override.reasons.includes("below-tvl-floor") &&
    EXPLICIT_YIELD_SOURCE_POOL_MAP[override.stablecoinId]?.some((pin) => pin.poolId === override.pool);
  return {
    id: queueId("stale-auto-lending-override", `${override.stablecoinId}:${override.pool}`),
    kind: "stale-auto-lending-override" as const,
    title: override.stablecoinId,
    detail: sizeGatedPin && override.requiredMinTvlUsd != null
      ? `Pool ${override.pool} is size-gated. Required TVL is $${Math.ceil(override.requiredMinTvlUsd)}.`
      : `Override ${override.pool} no longer qualifies: ${override.reasons.join(", ")}`,
    actionHint: sizeGatedPin ? "watch" : "accept",
    stablecoinIds: [override.stablecoinId],
    pool: override.pool,
    project: override.project ?? undefined,
    symbol: override.symbol ?? undefined,
    chain: override.chain ?? undefined,
    tvlUsd: override.tvlUsd ?? undefined,
    apy: override.apy ?? undefined,
    reasonCodes: [...override.reasons],
  };
}

function buildProtocolQueueItem(
  kind: Extract<YieldCoverageAuditQueueItemKind, "source-family-adapter" | "lending-allowlist">,
  recommendation: ProtocolRecommendation,
): CoverageAuditQueueItem {
  return {
    id: queueId(kind, recommendation.project),
    kind,
    title: recommendation.project,
    detail: `${recommendation.poolCount} pools across ${recommendation.examplePools.slice(0, 3).join(", ")}`,
    actionHint: recommendation.recommendedTier === "high-confidence" ? "accept" : "watch",
    project: recommendation.project,
    poolCount: recommendation.poolCount,
    totalTvlUsd: recommendation.totalTvlUsd,
    recommendedTier: recommendation.recommendedTier,
    protocolCategory: recommendation.protocolCategory,
    examplePools: recommendation.examplePools,
    examplePoolDetails: recommendation.examplePoolDetails,
    sourceLinks: recommendation.sourceLinks,
    suggestedConfig: kind === "lending-allowlist" ? recommendation.suggestedConfig : null,
    promotionMetadata: recommendation.promotionMetadata,
  };
}

function buildVenueRiskConfigMissingQueueItem(
  missing: VenueRiskConfigMissing,
): CoverageAuditQueueItem {
  // SRC-SUPP-4: a merged candidate carries both a covered-pool aggregate and
  // the published rows that resolved to the same venue slug.
  const unattributed = missing.project.startsWith("linked-variant:");
  const publishedRowCount = missing.stablecoinIds?.length ?? 0;
  const poolDerived = missing.examplePools.length > 0;
  const detail = publishedRowCount > 0
    ? poolDerived
      ? `${missing.poolCount} covered high-TVL pool(s) and ${publishedRowCount} published row(s) resolve to unknown venue risk; add a reviewed registry entry or alias.`
      : `${publishedRowCount} published row(s) above the high-TVL floor resolve to unknown venue risk; add a reviewed registry entry or alias.`
    : `${missing.poolCount} covered high-TVL pool(s) resolve to unknown venue risk; add a reviewed registry entry or alias.`;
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

const CURATED_PIN_REGISTRY_LABEL: Record<CuratedPinRegistry, string> = {
  "native-pool": "Curated native pool pin",
  "variant-pool": "Curated variant pin",
};

function buildDeadCuratedPinQueueItem(pin: DeadCuratedPin): CoverageAuditQueueItem {
  const coverageDetail = pin.coverage === "coverage-outage"
    ? "the asset publishes no ranking row"
    : pin.coverage === "dead-config"
      ? "the asset still publishes through another source"
      : "published coverage was not checked";
  return {
    id: queueId("stale-auto-lending-override", `${pin.stablecoinId}:${pin.pin}`),
    kind: "stale-auto-lending-override" as const,
    title: pin.stablecoinId,
    detail: `${CURATED_PIN_REGISTRY_LABEL[pin.registry]} ${pin.pin} is absent from the DeFiLlama snapshot; ${coverageDetail}.`,
    actionHint: "accept" as const,
    stablecoinIds: [pin.stablecoinId],
    pool: pin.pin,
    reasonCodes: [...pin.reasons, ...(pin.coverage ? [pin.coverage] : [])],
  };
}

export function buildCoverageAuditOperatorQueue({
  gaps,
  manifestMissingIds,
  yieldBearingMissingFromRankings,
  staleAutoLendingOverrides = [],
  deadCuratedPins = [],
  nowMs = Date.now(),
  staleVenueRiskScores = findStaleVenueRiskScores(nowMs),
}: {
  gaps: CoverageGaps;
  manifestMissingIds: string[];
  yieldBearingMissingFromRankings: string[];
  staleAutoLendingOverrides?: StaleAutoLendingOverride[];
  deadCuratedPins?: DeadCuratedPin[];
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
    ...staleAutoLendingOverrides.map(buildStaleOverrideQueueItem),
    ...deadCuratedPins.map(buildDeadCuratedPinQueueItem),
    ...gaps.unmatchedHighTvlPools.map((pool) => buildPoolQueueItem("unmatched-high-tvl-pool", pool, "watch")),
    ...gaps.missingProtocols.map((pool) => buildPoolQueueItem("missing-protocol", pool, "watch")),
  ];

  const recommendationCandidates: CoverageAuditQueueItem[] = [
    ...gaps.nativeExactPoolRecommendations.map((group) => ({
      id: queueId("native-exact-pool", group.stablecoinIds.join("-")),
      kind: "native-exact-pool" as const,
      title: poolTitle(group),
      detail: `${group.poolCount} uncovered pool(s) on ${group.chains.join(", ")} for ${group.stablecoinIds.join(", ")}`,
      actionHint: "accept" as const,
      stablecoinIds: group.stablecoinIds,
      project: group.project,
      pool: group.pool,
      symbol: group.symbol,
      chain: group.chain,
      poolCount: group.poolCount,
      totalTvlUsd: group.totalTvlUsd,
      examplePools: group.poolIds,
    })),
    ...gaps.sourceFamilyAdapterRecommendations.map((recommendation) =>
      buildProtocolQueueItem("source-family-adapter", recommendation),
    ),
    ...gaps.lendingAllowlistRecommendations.map((recommendation) =>
      buildProtocolQueueItem("lending-allowlist", recommendation),
    ),
    ...gaps.venueRiskConfigMissing.map(buildVenueRiskConfigMissingQueueItem),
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
    terminalHoldAdvisories: gaps.terminalHoldAdvisories,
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
 * A10: the DeFiLlama pool loop only sees venues that publish a DL pool, so
 * protocol-api, on-chain, linked-variant and supplemental venues never queued.
 * Published rows above the high-TVL floor carry the same registry gap.
 */
function buildPublishedVenueRiskConfigMissing(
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

/**
 * Pure function: given a list of DL pools and the exact DL pool IDs already
 * covered by Pharos, returns coverage gaps.
 *
 * Every pool id lands in at most one of the three pool-backed queue buckets
 * (`nativeExactPoolRecommendations`, `unmatchedHighTvlPools`, `missingProtocols`):
 * the native-pool candidate is the most specific action, the remaining high-TVL
 * pools route on DeFiLlama protocol category, and a routed protocol contributes
 * one representative pool instead of one row per pool.
 *
 * @param dlPools       - Full list of DL stablecoin pools.
 * @param coveredPools  - Set of exact covered DL pool UUIDs.
 */
export function identifyCoverageGaps(
  dlPools: DlPool[],
  coveredPools: Set<string>,
  supportedProtocols: Set<string> = LENDING_PROTOCOL_ALLOWLIST,
  protocolCategoriesByProject: Map<string, string> = new Map(),
  options: IdentifyCoverageGapsOptions = {},
): CoverageGaps {
  const terminalHolds = new Map<string, TerminalHoldAdvisory>();
  const highTvlUnsupportedPools: CoverageGapPool[] = [];
  const uncoveredStablecoinPools: CoverageGapPool[] = [];
  const venueRiskConfigMissingPools: CoverageGapPool[] = [];
  const morphoVaults = publishedMorphoVaults(options.publishedVenueRows ?? []);
  const coveredMorphoPools = new Set(Object.values(MORPHO_NET_YIELD_SOURCES)
    .filter(({ supplementalSourceKey }) => morphoVaults.has(supplementalSourceKey))
    .map(({ corroboratingPoolId }) => corroboratingPoolId));

  for (const pool of dlPools) {
    const hold = findReviewedYieldSourceExclusion({ project: pool.project, pool: pool.pool });
    if (hold) {
      if (hold.disposition === "terminal") {
        const project = hold.projects[0];
        const advisory = terminalHolds.get(project);
        if (advisory) advisory.poolCount++;
        else terminalHolds.set(project, { project, examplePool: pool.pool, poolCount: 1, reopenTrigger: hold.reopenTrigger });
      }
      continue;
    }
    const protocolCategory = protocolCategoriesByProject.get(normalizeProtocolProjectKey(pool.project)) ?? null;
    const poolEntry = buildCoverageGapPool(pool, protocolCategory);
    const coveredByProtocolOrExactPool = supportedProtocols.has(pool.project) || coveredPools.has(pool.pool);
    if (
      coveredByProtocolOrExactPool &&
      pool.exposure === "single" &&
      pool.stablecoin &&
      pool.tvlUsd >= HIGH_TVL_THRESHOLD_USD &&
      resolveReviewedYieldRiskConfig(pool.project) == null
    ) {
      venueRiskConfigMissingPools.push(poolEntry);
    }

    // Skip pools already covered for generic coverage-gap queues. Venue-risk
    // drift is checked above because exact covered pools can still expose a
    // project slug that no reviewed venue-risk config or alias recognizes.
    if (coveredPools.has(pool.pool)) continue;
    // A live supplemental vault proves the family adapter exists. Only an
    // exact vault link can claim a native pool; deposit tokens are not vaults.
    const morpho = MORPHO_PROJECTS.has(normalizeProtocolProjectKey(pool.project));
    if (morpho && coveredMorphoPools.has(pool.pool)) continue;

    if (pool.exposure === "single" && pool.stablecoin) {
      uncoveredStablecoinPools.push(poolEntry);
    }

    // High-TVL gaps should focus on surfaces outside the already-supported
    // allowlisted protocol universe; otherwise the report is dominated by
    // pools the runtime already treats as covered opportunities.
    if (morpho && morphoVaults.size > 0) continue;
    if (pool.tvlUsd >= HIGH_TVL_THRESHOLD_USD && !supportedProtocols.has(pool.project)) {
      highTvlUnsupportedPools.push(poolEntry);
    }
  }

  // Native candidates are keyed per tracked asset, not per pool: a multi-chain
  // deployment is one decision. A non-positive or non-finite APY carries no
  // opportunity, and an asset that already publishes a ranking row is covered
  // by another source.
  const yieldBearingIdsBySymbol = buildYieldBearingSymbolIndex();
  const publishedStablecoinIds = options.publishedStablecoinIds ?? new Set<string>();
  const nativeGroups = new Map<string, { stablecoinIds: string[]; pools: CoverageGapPool[] }>();
  for (const pool of uncoveredStablecoinPools) {
    if (pool.tvlUsd < HIGH_TVL_THRESHOLD_USD) continue;
    if (!Number.isFinite(pool.apy) || pool.apy <= 0) continue;
    const resolvedIds = yieldBearingIdsBySymbol.get(normalizeRecommendationSymbol(pool.symbol)) ?? [];
    const stablecoinIds = resolvedIds.filter((id) =>
      !publishedStablecoinIds.has(id) && !isBlockedYieldOpportunitySource({ stablecoinId: id, sourceKey: pool.pool }));
    if (stablecoinIds.length === 0) continue;
    const groupKey = stablecoinIds.join("|");
    const group = nativeGroups.get(groupKey) ?? { stablecoinIds, pools: [] };
    group.pools.push(pool);
    nativeGroups.set(groupKey, group);
  }
  const nativeExactPoolRecommendations: NativeExactPoolRecommendation[] = [...nativeGroups.values()]
    .map(({ stablecoinIds, pools }) => {
      const sortedPools = [...pools].sort((a, b) => b.tvlUsd - a.tvlUsd);
      return {
        ...sortedPools[0],
        stablecoinIds,
        poolIds: sortedPools.map((pool) => pool.pool),
        chains: [...new Set(sortedPools.map((pool) => pool.chain))],
        poolCount: sortedPools.length,
        totalTvlUsd: sortedPools.reduce((total, pool) => total + pool.tvlUsd, 0),
      };
    })
    .sort((a, b) => b.totalTvlUsd - a.totalTvlUsd);

  // C7: one pool, one bucket. Native candidates claim their pools first; the
  // rest route on category, because a known non-lending protocol cannot be
  // fixed by a lending-allowlist entry while an unclassified one still can.
  const claimedPoolIds = new Set(nativeExactPoolRecommendations.flatMap((group) => group.poolIds));
  const unmatchedHighTvlPools: CoverageGapPool[] = [];
  const missingProtocolByProject = new Map<string, CoverageGapPool>();
  for (const pool of highTvlUnsupportedPools) {
    if (claimedPoolIds.has(pool.pool)) continue;
    // Source-family projects carry their own `source-family-adapter` candidates.
    if (SOURCE_FAMILY_ADAPTER_PROJECTS.has(pool.project)) continue;
    if (pool.protocolCategory == null || isHighConfidenceProtocolCategory(pool.protocolCategory)) {
      unmatchedHighTvlPools.push(pool);
      continue;
    }
    const representative = missingProtocolByProject.get(pool.project);
    if (!representative || pool.tvlUsd > representative.tvlUsd) {
      missingProtocolByProject.set(pool.project, pool);
    }
  }
  const missingProtocols = [...missingProtocolByProject.values()].sort((a, b) => b.tvlUsd - a.tvlUsd);
  unmatchedHighTvlPools.sort((a, b) => b.tvlUsd - a.tvlUsd);

  const protocolCandidates = uncoveredStablecoinPools.filter(({ project }) =>
    morphoVaults.size === 0 || !MORPHO_PROJECTS.has(normalizeProtocolProjectKey(project)));
  const sourceFamilyAdapterRecommendations = buildProtocolRecommendations(
    protocolCandidates.filter((pool) => SOURCE_FAMILY_ADAPTER_PROJECTS.has(pool.project)),
  );
  const unmatchedHighTvlStablecoinPoolIds = new Set(unmatchedHighTvlPools.map((pool) => pool.pool));
  const lendingAllowlistRecommendations = buildProtocolRecommendations(
    uncoveredStablecoinPools.filter((pool) =>
      unmatchedHighTvlStablecoinPoolIds.has(pool.pool) &&
      !supportedProtocols.has(pool.project) &&
      !SOURCE_FAMILY_ADAPTER_PROJECTS.has(pool.project) &&
      isHighConfidenceProtocolCategory(pool.protocolCategory)
    ),
    {
      sourceQueue: "monthly-unmatched-high-tvl",
      sourceQueueField: "unmatchedHighTvlPools",
      includeAllowlistConfig: true,
    },
  );
  const protocolRecommendations = buildProtocolRecommendations(
    protocolCandidates.filter((pool) => !supportedProtocols.has(pool.project)),
  );
  const poolDerivedVenueCandidates = buildVenueRiskConfigMissing(venueRiskConfigMissingPools);
  const poolDerivedVenueProjects = new Set(
    poolDerivedVenueCandidates.map((candidate) => normalizeProtocolProjectKey(candidate.project)),
  );
  const publishedVenueCandidates = buildPublishedVenueRiskConfigMissing(options.publishedVenueRows ?? []);
  const publishedVenueByProject = new Map(
    publishedVenueCandidates.map((candidate) => [normalizeProtocolProjectKey(candidate.project), candidate]),
  );
  // SRC-SUPP-4: a project can be both a covered pool and a published-row venue.
  // First-wins filtering dropped the row-derived attribution — the publishing
  // assets and their unreviewed source keys — from such a project, so the two
  // views merge instead: the pool aggregation keeps the examples and the
  // published rows contribute the asset ids and source keys.
  const venueRiskConfigMissing = [
    ...poolDerivedVenueCandidates.map((candidate) => {
      const published = publishedVenueByProject.get(normalizeProtocolProjectKey(candidate.project));
      return published == null
        ? candidate
        : {
            ...candidate,
            stablecoinIds: published.stablecoinIds,
            sourceKeys: published.sourceKeys,
          };
    }),
    ...publishedVenueCandidates.filter(
      (candidate) => !poolDerivedVenueProjects.has(normalizeProtocolProjectKey(candidate.project)),
    ),
  ];

  return {
    terminalHoldAdvisories: [...terminalHolds.values()],
    unmatchedHighTvlPools,
    missingProtocols,
    protocolRecommendations,
    nativeExactPoolRecommendations,
    sourceFamilyAdapterRecommendations,
    lendingAllowlistRecommendations,
    venueRiskConfigMissing,
  };
}

export function identifyStaleAutoLendingOverrides(
  dlPools: DlPool[],
  options: IdentifyStaleAutoLendingOverrideOptions = {},
): StaleAutoLendingOverride[] {
  if (options.dlSnapshotAvailable === false) return [];
  const poolById = new Map(dlPools.map((pool) => [pool.pool, pool] as const));
  const staleOverrides: StaleAutoLendingOverride[] = [];
  const stablecoinSupplyById = options.stablecoinSupplyById ?? new Map<string, number>();
  const safetyScores = options.safetyScores;
  const rejectedPoolIds = options.rejectedPoolIds;

  for (const [stablecoinId, poolId] of Object.entries(options.overridePoolMap ?? AUTO_LENDING_POOL_MAP).sort(([a], [b]) => a.localeCompare(b))) {
    const pool = poolById.get(poolId);
    if (!pool) {
      if (rejectedPoolIds?.has(poolId)) continue;
      staleOverrides.push({
        stablecoinId,
        pool: poolId,
        reasons: ["missing-pool"],
        project: null,
        symbol: null,
        chain: null,
        tvlUsd: null,
        apy: null,
        requiredMinTvlUsd: null,
      });
      continue;
    }

    const verdict = explainDeterministicAutoLendingEligibility({
      stablecoinId,
      pool,
      safetyScore: safetyScores?.get(stablecoinId)?.score,
      safetySnapshotAvailable: safetyScores != null,
      stablecoinSupplyById,
      stablecoinSupplyMapState: options.stablecoinSupplyMapState ?? (options.stablecoinSupplyById ? "ok" : "missing"),
    });
    // Discovery may use the absolute floor alone. Publication requires this coin's supply.
    const missingSupply = !verdict.reasonCodes.includes("supply-map-unavailable")
      && finalOpportunityTvlFloor(stablecoinId, pool.chain, stablecoinSupplyById) == null;
    if (verdict.eligible && !missingSupply) continue;
    // The shared runtime predicate fails closed with score 0 when a coin has no
    // rated card; the audit must name that as unavailable rather than below 50.
    const safetyScoreUnavailable = safetyScores != null && !safetyScores.has(stablecoinId);
    const reasons = verdict.reasonCodes.map((reason) =>
      reason === "safety-score" && safetyScoreUnavailable
        ? SAFETY_SCORE_UNAVAILABLE_AUDIT_REASON
        : AUTO_LENDING_AUDIT_REASON[reason]);
    if (missingSupply) reasons.push("supply-unavailable");

    staleOverrides.push({
      stablecoinId,
      pool: poolId,
      reasons,
      project: pool.project,
      symbol: pool.symbol,
      chain: pool.chain,
      tvlUsd: pool.tvlUsd,
      apy: pool.apy,
      requiredMinTvlUsd: missingSupply ? null : verdict.requiredMinTvlUsd,
    });
  }

  return staleOverrides.sort((a, b) => a.stablecoinId.localeCompare(b.stablecoinId));
}

/** Exact pins bypass generic lending discovery, but still need final supply and size admission. */
export function auditExplicitYieldPools(
  pools: DlPool[],
  supply: Map<string, number>,
  unavailable: ReadonlySet<string>,
  safetyScores?: ReadonlyMap<string, { score: number }>,
  options?: { dlSnapshotAvailable?: boolean },
) {
  const eligible = new Set<string>();
  const failures: StaleAutoLendingOverride[] = [];
  if (options?.dlSnapshotAvailable === false) {
    return { eligible, failures };
  }
  for (const [stablecoinId, configs] of Object.entries(EXPLICIT_YIELD_SOURCE_POOL_MAP)) {
    for (const config of configs) {
      const pool = pools.find((row) => row.pool === config.poolId);
      if (!pool && unavailable.has(config.poolId)) continue;
      const verdict = pool
        ? explainExplicitYieldPoolEligibility(stablecoinId, config, pool, supply, safetyScores?.get(stablecoinId)?.score)
        : { reason: "missing-pool", requiredMinTvlUsd: null };
      if (!verdict.reason) {
        eligible.add(config.poolId);
        continue;
      }
      failures.push({
        stablecoinId,
        pool: config.poolId,
        reasons: [verdict.reason],
        project: pool?.project ?? config.expectedProject ?? null,
        symbol: pool?.symbol ?? config.expectedSymbol ?? null,
        chain: pool?.chain ?? config.expectedChain ?? null,
        tvlUsd: pool?.tvlUsd ?? null,
        apy: pool?.apy ?? null,
        requiredMinTvlUsd: verdict.requiredMinTvlUsd,
      });
    }
  }
  return { eligible, failures };
}

/**
 * B20: curated pins resolve silently — a missing DeFiLlama pool falls through
 * with a log line and no queue item, so a dead pin can zero an asset's yield
 * coverage for months. This walks every curated pin registry against the loaded
 * snapshot and cross-references the published rankings, so a dead config is
 * distinguishable from a live coverage outage.
 */
export function identifyDeadCuratedPins(
  dlPools: DlPool[],
  options: IdentifyDeadCuratedPinsOptions = {},
): DeadCuratedPin[] {
  if (options.dlSnapshotAvailable === false) return [];
  const snapshotPoolIds = new Set(dlPools.map((pool) => pool.pool));
  const publishedStablecoinIds = options.publishedStablecoinIds;
  const unavailablePoolIds = options.unavailablePoolIds;
  const classifyCoverage = (stablecoinId: string): DeadCuratedPin["coverage"] => {
    if (publishedStablecoinIds == null) return null;
    return publishedStablecoinIds.has(stablecoinId) ? "dead-config" : "coverage-outage";
  };
  const pins: DeadCuratedPin[] = [];

  for (const [stablecoinId, poolId] of Object.entries(YIELD_POOL_MAP).sort(([a], [b]) => a.localeCompare(b))) {
    // A pin whose provider row was read but rejected by validation is
    // unavailable this run, not absent from the provider (R2/R6).
    if (snapshotPoolIds.has(poolId) || unavailablePoolIds?.has(poolId)) continue;
    pins.push({
      stablecoinId,
      registry: "native-pool",
      pin: poolId,
      missingPoolIds: [poolId],
      presentPoolIds: [],
      reasons: ["missing-pool"],
      coverage: classifyCoverage(stablecoinId),
    });
  }

  for (const [stablecoinId, variant] of Object.entries(YIELD_VARIANT_MAP).sort(([a], [b]) => a.localeCompare(b))) {
    // The variant pin is alive only when the runtime layer would resolve it:
    // address/underlying corroboration, tokenization exclusion, chain/project
    // scoping and an unambiguous candidate set.
    const selection = selectVariantDlPool(variant, dlPools, {
      isExcluded: (pool) => pool.pool === YIELD_POOL_MAP[stablecoinId],
    });
    if (selection.selected) continue;
    // Variant pins resolve dynamically. Join rejected IDs to the last published
    // pool keys for this asset without suppressing unrelated variants.
    if (options.publishedVenueRows?.some((row) => row.stablecoinId === stablecoinId &&
      row.sourceKey != null && row.sourceKey !== YIELD_POOL_MAP[stablecoinId] &&
      unavailablePoolIds?.has(row.sourceKey))) continue;
    pins.push({
      stablecoinId,
      registry: "variant-pool",
      pin: variant.variantChain
        ? `${variant.variantSymbol} on ${variant.variantChain}`
        : variant.variantSymbol,
      missingPoolIds: [],
      presentPoolIds: [],
      reasons: ["missing-pool"],
      coverage: classifyCoverage(stablecoinId),
    });
  }

  return pins.sort((a, b) =>
    a.stablecoinId.localeCompare(b.stablecoinId) || a.pin.localeCompare(b.pin));
}

// ── Non-DL Coverage Audit Detectors (#2936) ─────────────────────────────────
// Self-contained detectors that audit Yield Intelligence health without any
// DefiLlama `yields.llama.fi` pool snapshot: supplemental family inventory,
// manifest/ranking completeness, on-chain anchor hygiene, lifecycle reviews,
// and published venue risk coverage.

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
 * Self-contained non-DL coverage audit composer for empty/retired `dlPools`.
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
  const gaps = identifyCoverageGaps([], new Set(), LENDING_PROTOCOL_ALLOWLIST, new Map(), {
    publishedVenueRows: params.publishedVenueRows,
    publishedStablecoinIds: params.publishedStablecoinIds,
  });
  const staleVenueRiskScores = findStaleVenueRiskScores(nowMs);
  const operatorQueue = buildCoverageAuditOperatorQueue({
    gaps,
    manifestMissingIds: manifestAndRanking.manifestMissingIds,
    yieldBearingMissingFromRankings: manifestAndRanking.yieldBearingMissingFromRankings,
    staleAutoLendingOverrides: [],
    deadCuratedPins: [],
    nowMs,
    staleVenueRiskScores,
  });

  return {
    supplementalInventory,
    manifestAndRanking,
    anchorHygiene,
    lifecycleReviews,
    venueRiskConfigMissing: gaps.venueRiskConfigMissing,
    staleVenueRiskScores,
    operatorQueue,
  };
}
