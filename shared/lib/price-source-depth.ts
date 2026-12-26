import { isObservedPrice } from "./pricing-source-policy";
import { getPricingSourceRegistryEntry } from "./pricing-source-registry";
import { canCarryPriceChecks, type PegAssetBase, type PriceCheck } from "../types/price";
import type { PriceSourceDepthBucket, PriceSourceDepthDistribution } from "../types/pricing-source-health";

export const SOURCE_DEPTH_TARGET = 3;

/**
 * Bounded forward clock skew tolerated when an upstream quote's `priceObservedAt`
 * slightly leads the Worker clock at `checkedAt`, while still requiring
 * `checkedAt >= priceSyncedAt` so receipts from older syncs never attach.
 */
export const PRICE_CHECK_MAX_FUTURE_OBSERVED_SKEW_SEC = 60;

export type PriceSourceQuote = Pick<
  PegAssetBase,
  | "consensusSources"
  | "priceConfidence"
  | "price"
  | "priceSource"
  | "priceObservedAtMode"
  | "priceObservedAt"
  | "priceUpdatedAt"
  | "priceSyncedAt"
> & {
  currentPriceUnavailable?: boolean;
  priceChecks?: readonly PriceCheck[];
};

export interface ReadPriceSourcesResult {
  /** Deduplicated voting candidates (undefined when `candidates` is null/undefined). */
  votingCandidates: string[] | undefined;
  /** Deduplicated union of voting candidates and admitted market checks. */
  observedWithChecks: string[] | undefined;
  /** Backwards-compatible alias for `observedWithChecks`. */
  names: string[] | undefined;
  checks: PriceCheck[];
}

export interface SourceDepthAssetInput {
  id: string;
  price?: number | null;
  priceSource?: string | null;
  priceConfidence?: PegAssetBase["priceConfidence"];
  priceObservedAt?: number | null;
  priceObservedAtMode?: PegAssetBase["priceObservedAtMode"];
  priceUpdatedAt?: number | null;
  priceSyncedAt?: number | null;
  consensusSources?: unknown;
  agreeSources?: readonly string[];
  currentPriceUnavailable?: boolean;
  priceChecks?: readonly PriceCheck[];
}

export interface SourceDepthCohortSummary {
  expectedCount: number;
  presentCount: number;
  absentCount: number;
  votingDistribution: PriceSourceDepthDistribution;
  observedWithChecksDistribution: PriceSourceDepthDistribution;
  ge3: number;
  ge2: number;
  exact1: number;
  missing: number;
  votingGe3: number;
  votingGe2: number;
  votingExact1: number;
  votingMissing: number;
  agreeingFamiliesGe2: number;
  agreementObservedCount: number;
}

export interface CompactNonNavSourceDepth {
  ge3: number;
  ge2: number;
  exact1: number;
  missing: number;
  agreeingFamiliesGe2: number;
}

export interface UnifiedSourceDepthSummary {
  nonNav: SourceDepthCohortSummary;
  nav: SourceDepthCohortSummary;
  all: SourceDepthCohortSummary;
}

function deduplicateSourceNames(sources: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    if (typeof source !== "string") continue;
    const normalized = source.trim();
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** Count each source once, without turning a market comparison into a candidate or a vote. */
export function readPriceSources(
  quote: PriceSourceQuote,
  candidates: readonly string[] | null | undefined = quote.consensusSources,
): ReadPriceSourcesResult {
  const syncedAt = quote.priceSyncedAt ?? 0;
  const observedAt = quote.priceObservedAt ?? quote.priceUpdatedAt ?? 0;
  const checks =
    quote.priceChecks &&
    !quote.currentPriceUnavailable &&
    isObservedPrice(quote) &&
    canCarryPriceChecks(quote)
      ? quote.priceChecks.filter(
          (check) =>
            check.checkedAt >= syncedAt &&
            (observedAt <= 0 || check.checkedAt + PRICE_CHECK_MAX_FUTURE_OBSERVED_SKEW_SEC >= observedAt),
        )
      : [];
  const votingCandidates = candidates == null ? undefined : deduplicateSourceNames(candidates);
  const observedWithChecks =
    votingCandidates == null
      ? undefined
      : deduplicateSourceNames([...votingCandidates, ...checks.map((check) => check.source)]);
  return {
    votingCandidates,
    observedWithChecks,
    names: observedWithChecks,
    checks,
  };
}

/**
 * Live multi-family agreement over reported candidates. Cached replay rows
 * carry prior-run candidate metadata rather than a current live vote, so they
 * report unknown (`null`) rather than claiming live family agreement.
 */
export function hasLiveFamilyAgreement(
  candidates: readonly string[] | undefined,
  agreeing: readonly string[] | undefined,
  priceSource?: string | null,
): boolean | null {
  if (priceSource === "cached") return null;
  if (!candidates || !agreeing) return null;
  const candidateSet = new Set(candidates);
  const families = new Set<string>();
  let unresolved = false;
  for (const key of agreeing) {
    const entry = getPricingSourceRegistryEntry(key);
    if (
      !entry ||
      !candidateSet.has(key) ||
      entry.trustTier === "nominal_reference" ||
      entry.trustTier === "cached_replay"
    ) {
      unresolved = true;
      continue;
    }
    families.add(entry.depegSourceFamily);
    if (families.size >= 2) return true;
  }
  return unresolved ? null : false;
}

export function createEmptySourceDepthDistribution(): PriceSourceDepthDistribution {
  return {
    "0": 0,
    "1": 0,
    "2": 0,
    "3": 0,
    "4": 0,
    "5+": 0,
  };
}

export function bucketSourceDepth(count: number): PriceSourceDepthBucket {
  if (count >= 5) return "5+";
  if (count <= 0) return "0";
  return String(count) as PriceSourceDepthBucket;
}

function isAssetPricedForDepth(asset: SourceDepthAssetInput): boolean {
  if (asset.currentPriceUnavailable === true) return false;
  if (!isObservedPrice(asset)) return false;
  if (asset.price === undefined) return true;
  return typeof asset.price === "number" && Number.isFinite(asset.price) && asset.price > 0;
}

export function measureAssetSourceDepth(asset: SourceDepthAssetInput): {
  votingCandidates: string[];
  observedWithChecks: string[];
  votingCount: number;
  observedWithChecksCount: number;
  familyAgreement: boolean | null;
} {
  if (!isAssetPricedForDepth(asset)) {
    return {
      votingCandidates: [],
      observedWithChecks: [],
      votingCount: 0,
      observedWithChecksCount: 0,
      familyAgreement: null,
    };
  }
  const rawCandidates = Array.isArray(asset.consensusSources)
    ? deduplicateSourceNames(asset.consensusSources).filter((source) =>
        isObservedPrice({ priceSource: source }),
      )
    : [];
  const { checks } = readPriceSources({ ...asset, consensusSources: rawCandidates }, rawCandidates);
  const observedWithChecks = deduplicateSourceNames([
    ...rawCandidates,
    ...checks.map((check) => check.source).filter((source) => isObservedPrice({ priceSource: source })),
  ]);
  const familyAgreement = hasLiveFamilyAgreement(rawCandidates, asset.agreeSources, asset.priceSource);
  return {
    votingCandidates: rawCandidates,
    observedWithChecks,
    votingCount: rawCandidates.length,
    observedWithChecksCount: observedWithChecks.length,
    familyAgreement,
  };
}

export function buildSourceDepthDistributionFromAssets(
  assets: readonly SourceDepthAssetInput[],
  options: {
    activeIds: ReadonlySet<string>;
    includeAbsentActiveIds?: boolean;
    includePriceChecks?: boolean;
  },
): PriceSourceDepthDistribution {
  const { activeIds, includeAbsentActiveIds = true, includePriceChecks = false } = options;
  const distribution = createEmptySourceDepthDistribution();
  const byId = new Map<string, SourceDepthAssetInput>();
  for (const asset of assets) {
    if (!activeIds.has(asset.id)) continue;
    byId.set(asset.id, asset);
  }

  if (includeAbsentActiveIds) {
    for (const id of activeIds) {
      const asset = byId.get(id);
      if (!asset) {
        distribution["0"] += 1;
        continue;
      }
      const depth = measureAssetSourceDepth(asset);
      const count = includePriceChecks ? depth.observedWithChecksCount : depth.votingCount;
      distribution[bucketSourceDepth(count)] += 1;
    }
    return distribution;
  }

  for (const asset of byId.values()) {
    const depth = measureAssetSourceDepth(asset);
    const count = includePriceChecks ? depth.observedWithChecksCount : depth.votingCount;
    distribution[bucketSourceDepth(count)] += 1;
  }
  return distribution;
}

export function computeCohortSourceDepth(
  assets: readonly SourceDepthAssetInput[],
  cohortIds: ReadonlySet<string>,
): SourceDepthCohortSummary {
  const votingDistribution = createEmptySourceDepthDistribution();
  const observedWithChecksDistribution = createEmptySourceDepthDistribution();
  const byId = new Map<string, SourceDepthAssetInput>();
  for (const asset of assets) {
    if (cohortIds.has(asset.id)) byId.set(asset.id, asset);
  }

  let presentCount = 0;
  let absentCount = 0;
  let ge3 = 0;
  let ge2 = 0;
  let exact1 = 0;
  let missing = 0;
  let votingGe3 = 0;
  let votingGe2 = 0;
  let votingExact1 = 0;
  let votingMissing = 0;
  let agreeingFamiliesGe2 = 0;
  let agreementObservedCount = 0;

  for (const id of cohortIds) {
    const asset = byId.get(id);
    if (!asset) {
      absentCount += 1;
      votingDistribution["0"] += 1;
      observedWithChecksDistribution["0"] += 1;
      missing += 1;
      votingMissing += 1;
      continue;
    }
    presentCount += 1;
    const depth = measureAssetSourceDepth(asset);
    votingDistribution[bucketSourceDepth(depth.votingCount)] += 1;
    observedWithChecksDistribution[bucketSourceDepth(depth.observedWithChecksCount)] += 1;

    if (depth.observedWithChecksCount >= SOURCE_DEPTH_TARGET) ge3 += 1;
    if (depth.observedWithChecksCount >= 2) ge2 += 1;
    else if (depth.observedWithChecksCount === 1) exact1 += 1;
    else missing += 1;

    if (depth.votingCount >= SOURCE_DEPTH_TARGET) votingGe3 += 1;
    if (depth.votingCount >= 2) votingGe2 += 1;
    else if (depth.votingCount === 1) votingExact1 += 1;
    else votingMissing += 1;

    if (depth.familyAgreement != null) {
      agreementObservedCount += 1;
      if (depth.familyAgreement) agreeingFamiliesGe2 += 1;
    }
  }

  return {
    expectedCount: cohortIds.size,
    presentCount,
    absentCount,
    votingDistribution,
    observedWithChecksDistribution,
    ge3,
    ge2,
    exact1,
    missing,
    votingGe3,
    votingGe2,
    votingExact1,
    votingMissing,
    agreeingFamiliesGe2,
    agreementObservedCount,
  };
}

export function computeNonNavSourceDepth(
  assets: readonly SourceDepthAssetInput[],
  options: { activeIds: ReadonlySet<string>; navIds?: ReadonlySet<string> },
): SourceDepthCohortSummary {
  const navIds = options.navIds;
  const nonNavIds = navIds && navIds.size > 0
    ? new Set([...options.activeIds].filter((id) => !navIds.has(id)))
    : options.activeIds;
  return computeCohortSourceDepth(assets, nonNavIds);
}

export function computeNavSourceDepth(
  assets: readonly SourceDepthAssetInput[],
  options: { activeIds: ReadonlySet<string>; navIds: ReadonlySet<string> },
): SourceDepthCohortSummary {
  const navActiveIds = new Set([...options.activeIds].filter((id) => options.navIds.has(id)));
  return computeCohortSourceDepth(assets, navActiveIds);
}

export function computeUnifiedSourceDepth(
  assets: readonly SourceDepthAssetInput[],
  options: { activeIds: ReadonlySet<string>; navIds?: ReadonlySet<string> },
): UnifiedSourceDepthSummary {
  const navIds = options.navIds ?? new Set<string>();
  return {
    nonNav: computeNonNavSourceDepth(assets, { activeIds: options.activeIds, navIds }),
    nav: computeNavSourceDepth(assets, { activeIds: options.activeIds, navIds }),
    all: computeCohortSourceDepth(assets, options.activeIds),
  };
}

export function toCompactNonNavSourceDepth(summary: SourceDepthCohortSummary): CompactNonNavSourceDepth {
  return {
    ge3: summary.ge3,
    ge2: summary.ge2,
    exact1: summary.exact1,
    missing: summary.missing,
    agreeingFamiliesGe2: summary.agreeingFamiliesGe2,
  };
}
