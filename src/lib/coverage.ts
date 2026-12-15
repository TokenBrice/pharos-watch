import {
  BACKING_LABELS_SHORT,
  COVERAGE_BADGE_TONE_CLASSES,
  GOVERNANCE_LABELS_SHORT,
  PEG_LABELS_SHORT,
} from "@shared/lib/classification";
import type { BlacklistStatus } from "@shared/lib/report-card-blacklist-matchers";
import { COVERAGE_FEATURE_MODULES as modules } from "@/lib/coverage-feature-modules";
import { DATA_UNAVAILABLE_KIND } from "@/lib/coverage/shared";
import { COVERAGE_FEATURES } from "@/lib/coverage-features";
import type {
  CoverageFeatureDefinition,
  CoverageFeatureKey,
  CoverageFeatureSummary,
  CoverageRow,
  CoverageStatus,
  CoverageTone,
} from "@/lib/coverage-types";
import type {
  LiquidityCoverageClass,
} from "@shared/types/dex-liquidity";
import type {
  MintBurnCoverageStatus,
} from "@shared/types/mint-burn";
import type {
  RedemptionBackstopEntry,
} from "@shared/types/redemption";
import type {
  StablecoinMeta,
} from "@shared/types/stablecoin-meta-schemas";
import type { ListingClass } from "@shared/types/stablecoin-taxonomy";
import { isTokenizedFundListingClass } from "@shared/lib/stablecoins/listing-class";
import type { GeniusClientProfile, MintAuthorityCoverageSummary } from "@shared/types/stablecoin-client-meta";
import type { DependencyCoverageFact } from "@/lib/dependency-coverage-facts";
import type { PublishedMintComponent } from "@/lib/mint-authority-display";
import type { SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";

export type {
  CoverageBreakdownItem,
  CoverageFeatureDefinition,
  CoverageFeatureKey,
  CoverageFeatureSummary,
  CoverageRow,
  CoverageStatus,
  CoverageTone,
} from "@/lib/coverage-types";

export { COVERAGE_FEATURES };

/**
 * Minimal coin shape consumed by `buildCoverageRow` and the per-feature
 * resolvers. Both the fat registry meta and the slim client-registry meta
 * satisfy this without casting; resolvers that need a field not listed here
 * must add it (and ensure the client registry actually carries it).
 */
export type CoverageCoinMeta = Pick<
  StablecoinMeta,
  "id" | "name" | "symbol" | "flags" | "reserves" | "collateralQuality"
> & {
  mica?: Parameters<typeof modules.mica.resolve>[0];
  listingClass?: ListingClass;
  genius?: GeniusClientProfile;
  liveReservesConfig?: StablecoinMeta["liveReservesConfig"];
  liveReserveAdapter?: NonNullable<StablecoinMeta["liveReservesConfig"]>["adapter"];
  hasCuratedReserves?: boolean;
  mintAuthoritySummary?: MintAuthorityCoverageSummary | null;
};

interface BuildCoverageRowInput {
  coin: CoverageCoinMeta;
  marketCapUsd: number;
  /** False when the market cap was never observed; `marketCapUsd` then carries a 0 placeholder. */
  marketCapAvailable?: boolean;
  hasPegCoverage: boolean;
  consensusSources?: string[];
  priceConfidence?: string;
  /** True when the peg-summary row publishes no usable current market price. */
  currentPriceUnavailable?: boolean;
  safetyScore: number | null | undefined;
  safetyRatingStatus: SafetyScoreV9CurrentCard["ratingStatus"] | null | undefined;
  safetyReasonCodes?: readonly string[];
  dexCoverageClass: LiquidityCoverageClass | null | undefined;
  redemptionEntry?: RedemptionBackstopEntry | null | undefined;
  hasYieldCoverage: boolean;
  flowCoverageStatus: MintBurnCoverageStatus | null | undefined;
  dependencyCoverage?: DependencyCoverageFact | null;
  blacklistStatus?: BlacklistStatus | null;
  /** Published V9 mint component; absent publications render a not-rated mint band. */
  publishedMint?: PublishedMintComponent | null;
  liveReserveFresh?: boolean | null;
  dataAvailability?: Partial<Record<CoverageFeatureKey, boolean>>;
}

export const COVERAGE_BADGE_TONE_CLASS: Record<CoverageTone, string> = COVERAGE_BADGE_TONE_CLASSES;

export function buildCoverageFeatureSummary(
  feature: CoverageFeatureDefinition,
  rows: CoverageRow[],
): CoverageFeatureSummary {
  const scopedRows = feature.scopeFilter ? rows.filter((row) => feature.scopeFilter!(row)) : rows;
  // `data-unavailable` rows are neither covered nor uncovered: they leave the
  // count and cap denominators entirely and surface through their own
  // breakdown bucket. The raw scoped total stays visible in that bucket.
  // A feature's denominatorFilter may narrow the known population further.
  const knownRows = scopedRows.filter((row) => row.statuses[feature.key].kind !== DATA_UNAVAILABLE_KIND);
  const denominatorRows = feature.denominatorFilter
    ? knownRows.filter((row) => feature.denominatorFilter!(row))
    : knownRows;
  const availableRows = denominatorRows.filter((row) => row.statuses[feature.key].available);
  const primaryRows = feature.headlineFilter
    ? denominatorRows.filter((row) => feature.headlineFilter!(row))
    : feature.headlineKinds?.length
      ? denominatorRows.filter((row) => feature.headlineKinds?.includes(row.statuses[feature.key].kind))
      : availableRows;
  const coveredCap = summarizeCoverageMarketCap(primaryRows);
  const scopedCap = summarizeCoverageMarketCap(denominatorRows);
  const breakdownMap = new Map<string, number>();
  const denominatorBreakdownMap = new Map<string, number>();
  // A narrowed denominator leaves known rows outside the ratio, so its cap
  // share is partial even when every admitted row has an observed cap.
  const marketCapComplete = scopedCap.complete && denominatorRows.length === knownRows.length;
  const coverageUnavailable = scopedRows.length > 0 && knownRows.length === 0;
  const coveragePct =
    denominatorRows.length > 0 ? (primaryRows.length / denominatorRows.length) * 100 : scopedRows.length > 0 ? null : 0;

  for (const row of scopedRows) {
    const kind = row.statuses[feature.key].kind;
    breakdownMap.set(kind, (breakdownMap.get(kind) ?? 0) + 1);
  }
  for (const row of denominatorRows) {
    const kind = row.statuses[feature.key].kind;
    denominatorBreakdownMap.set(kind, (denominatorBreakdownMap.get(kind) ?? 0) + 1);
  }

  return {
    feature,
    availableCount: primaryRows.length,
    totalCount: denominatorRows.length,
    coveragePct,
    coverageUnavailable,
    coveredMcapUsd: coveredCap.totalUsd,
    marketCapObservedCount: scopedCap.observedCount,
    marketCapComplete,
    mcapSharePct: coveredCap.totalUsd != null && scopedCap.totalUsd != null && scopedCap.totalUsd > 0
      ? (coveredCap.totalUsd / scopedCap.totalUsd) * 100
      : null,
    countLabel: feature.headlineCountLabel ?? "Coin count",
    coverageLabel:
      coveragePct == null
        ? coverageUnavailable
          ? "Data n/a"
          : "n/a"
        : feature.headlineCoverageLabel?.(coveragePct) ?? `${coveragePct.toFixed(0)}% of active coins`,
    shareLabel: marketCapComplete
      ? feature.headlineShareLabel ?? "Active market-cap reach"
      : `${feature.headlineShareLabel ?? "Market-cap reach"} (known market cap)`,
    breakdown: feature.formatBreakdown(scopedRows, breakdownMap),
    denominatorBreakdown: feature.formatBreakdown(denominatorRows, denominatorBreakdownMap),
  };
}

export function summarizeCoverageMarketCap(rows: readonly CoverageRow[]) {
  let totalUsd = 0;
  let observedCount = 0;
  for (const row of rows) {
    if (!row.marketCapAvailable) continue;
    totalUsd += row.marketCapUsd;
    observedCount++;
  }
  return {
    totalUsd: observedCount > 0 ? totalUsd : null,
    observedCount,
    totalCount: rows.length,
    // No observations is unavailable, not vacuously complete.
    complete: observedCount > 0 && observedCount === rows.length,
  };
}

function countAvailableFeatures(
  statuses: Record<CoverageFeatureKey, CoverageStatus>,
  keys?: readonly CoverageFeatureKey[],
): number {
  const targetKeys = keys ?? (Object.keys(statuses) as CoverageFeatureKey[]);
  return targetKeys.reduce((count, key) => count + (statuses[key].available ? 1 : 0), 0);
}

function isHeadlineFeatureCovered(featureKey: CoverageFeatureKey, status: CoverageStatus): boolean {
  if (featureKey === "price") {
    return (status.sourceCount ?? 0) >= 3;
  }
  if (featureKey === "reserves") {
    return status.kind === "live";
  }
  return status.available;
}

function countHeadlineFeatures(
  statuses: Record<CoverageFeatureKey, CoverageStatus>,
  keys?: readonly CoverageFeatureKey[],
): number {
  const targetKeys = keys ?? (Object.keys(statuses) as CoverageFeatureKey[]);
  return targetKeys.reduce((count, key) => count + (isHeadlineFeatureCovered(key, statuses[key]) ? 1 : 0), 0);
}

export function buildCoverageRow({
  coin,
  marketCapUsd,
  marketCapAvailable = true,
  hasPegCoverage,
  consensusSources,
  priceConfidence,
  currentPriceUnavailable,
  safetyScore,
  safetyRatingStatus,
  safetyReasonCodes,
  dexCoverageClass,
  redemptionEntry,
  hasYieldCoverage,
  flowCoverageStatus,
  dependencyCoverage,
  blacklistStatus = null,
  publishedMint = null,
  liveReserveFresh = null,
  dataAvailability,
}: BuildCoverageRowInput): CoverageRow {
  const hasData = (key: CoverageFeatureKey) => dataAvailability?.[key] !== false;
  const statuses = {
    price: modules.price.resolve(coin, hasPegCoverage, consensusSources, priceConfidence, currentPriceUnavailable, hasData("price")),
    safety: modules.safety.resolve(
      safetyScore,
      safetyRatingStatus,
      hasData("safety"),
      safetyReasonCodes,
      isTokenizedFundListingClass(coin.listingClass),
    ),
    dex: modules.dex.resolve(dexCoverageClass, hasData("dex")),
    reserves: modules.reserves.resolve(coin, liveReserveFresh, hasData("reserves")),
    redemption: modules.redemption.resolve(redemptionEntry, hasData("redemption")),
    yield: modules.yield.resolve(hasYieldCoverage, hasData("yield")),
    flows: modules.flows.resolve(flowCoverageStatus, hasData("flows")),
    blacklist: modules.blacklist.resolve(coin, blacklistStatus),
    mica: modules.mica.resolve(coin.mica),
    genius: modules.genius.resolve(coin.genius),
    dependency: modules.dependency.resolve(dependencyCoverage, hasData("dependency")),
    mintAuthority: modules.mintAuthority.resolve(coin.mintAuthoritySummary, publishedMint, hasData("mintAuthority")),
  } satisfies Record<CoverageFeatureKey, CoverageStatus>;

  return {
    id: coin.id,
    symbol: coin.symbol,
    name: coin.name,
    marketCapUsd,
    marketCapAvailable,
    pegLabel: PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency,
    backingLabel: BACKING_LABELS_SHORT[coin.flags.backing] ?? coin.flags.backing,
    governanceLabel: GOVERNANCE_LABELS_SHORT[coin.flags.governance] ?? coin.flags.governance,
    blacklistStatus,
    coverageCount: countAvailableFeatures(statuses),
    headlineCoverageCount: countHeadlineFeatures(statuses),
    advancedCoverageCount: countAvailableFeatures(statuses, [
      "safety",
      "dex",
      "reserves",
      "redemption",
      "yield",
      "flows",
      "blacklist",
      "mica",
      "genius",
      "dependency",
      "mintAuthority",
    ]),
    statuses,
  };
}
