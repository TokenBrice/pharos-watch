import { logWorkerEvent, logWorkerEventArgs } from "../../lib/structured-log";
import { ChainPartitionProvenanceSchema, decodePublishedPegType } from "@shared/types/supply";
import { WORKER_ACTIVE_META_BY_ID, WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import {
  CURATED_AGGREGATE_ESCROW_RESIDUALS,
  getOnchainSupplyHoldReason,
  getStrictCanonicalNativePegBucket,
  hasReconciledStrictNativeSupplyPacket,
  isAdmittedCanonicalNativeSupplySource,
  isKinesisWrapperSupplyId,
  isOnchainSupplyPartitionExcluded,
  isPinnedNativeSharesWorkflow,
  isSfraxStockContractRoster,
  prefersOnChainSupplyMcap,
  requiresOriginalSupplyObservedAt,
  selectCuratedAggregateOnchainSupplyProbeContracts,
  selectSupplementalOnchainSupplyProbeContract,
  SFRAX_STOCK_PERIMETER,
} from "@shared/lib/onchain-supply-probe";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import { deriveSfraxStockPerimeter } from "@shared/lib/sfrax-supply";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { chainSupplyReconciles } from "@shared/lib/chains/circulating";
import { SFRAX_STOCK_MAX_AGE_SEC } from "@shared/types/sfrax-supply";
import {
  getCirculatingRawOrNull,
  SUPPLEMENTAL_RESTORE_MAX_AGE_SEC,
  SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC,
} from "@shared/lib/supply";
import { getCache } from "../../lib/db-cache";
import { parseJsonObject } from "../../lib/json-parse";
import { getPriceCache, type PriceCacheEntry } from "../../lib/price-cache";
import { isContractNavOnlyPrice } from "../../lib/authoritative-price-sources/route-capabilities";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isCommodityPeg } from "@shared/lib/filter-tags";
import type { BackingType, PegCurrency } from "@shared/types/core";
import { readNativeChainPartition, type PeggedAsset } from "../../lib/pegged-asset";
import { reviewedGapFillDecision } from "./supply-gap-reviewed-pairs";
import {
  assetPriceObservationClock,
  clearPriceMetadata,
  hasRetiredPrice,
  validateAssetPricingSourceFreshness,
} from "./price-metadata";

export type StablecoinsPayload = {
  peggedAssets: PeggedAsset[];
  fxFallbackRates?: Record<string, number>;
};

const CURATED_AGGREGATE_SUPPLY_CHAIN_LABELS_BY_ID = new Map(
  WORKER_ACTIVE_STABLECOINS.flatMap((meta) => {
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    if (selected === null) return [];
    return [[
      meta.id,
      [...new Set(selected.map(({ contract }) => CHAIN_META[contract.chain]?.name ?? contract.chain))].sort(),
    ] as const];
  }),
);

function parseStablecoinsCachePayload(value: string): StablecoinsPayload | null {
  const parsed = parseJsonObject(value);
  if (!parsed || !Array.isArray(parsed.peggedAssets)) return null;
  return {
    peggedAssets: parsed.peggedAssets as PeggedAsset[],
    fxFallbackRates: parsed.fxFallbackRates as Record<string, number> | undefined,
  };
}

export function normalizeOptionalTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * B2 supply evidence contract. `supplyRestored` is provenance: this run's reads
 * did not produce the value. `supplyObservedAt` is the evidence clock: when the
 * read that did produce the value observed it. Only the clock ages evidence, so
 * a carried value keeps its original clock and is never re-dated to the run
 * that republished it. When the original clock is unknown the value is not a
 * publishable supply observation (R1/R2): a consumer with no clock ages the row
 * from the payload and would read a stale carry as a current one.
 */
export function supplyObservationClock(asset: Pick<PeggedAsset, "supplyObservedAt">): number | null {
  return normalizeOptionalTimestamp(asset.supplyObservedAt);
}

/** Same refusal applies to fresh, provider and restored rows at final publication. */
export function reviewedOnchainSupplyHoldFields(asset: Pick<PeggedAsset,
  "id" | "supplySource" | "supplyObservedAt" | "supplyRestored" | "supplyUnavailableReason" | "supplyPerimeter" | "circulating" | "chainCirculating" | "chainPartition" | "nativeChainPartition"
>, runStartedAt?: number): Pick<PeggedAsset,
  "supplySource" | "supplyUnavailableReason" | "supplyObservedAt" | "supplyObservedAtKind" | "supplyRestored" | "supplyRestoreMode" | "supplyGapFill" | "supplyChainGuard"
  | "circulating" | "circulatingPrevDay" | "circulatingPrevWeek" | "circulatingPrevMonth" | "chainCirculating" | "chains" | "supplyPerimeter" | "chainPartition" | "nativeChainPartition"
  | "circulatingNative" | "valuationPriceUsd" | "valuationObservedAtSec" | "supplyChangeBaselines"
> | null {
  const assetId = String(asset.id);
  const reason = getOnchainSupplyHoldReason(assetId);
  if (!reason && !((prefersOnChainSupplyMcap(asset) || isPinnedNativeSharesWorkflow(asset)) && asset.supplySource === "onchain-supply-withheld")) return null;
  const meta = WORKER_ACTIVE_META_BY_ID.get(assetId);
  if (meta && runStartedAt != null && asset.supplyPerimeter && !asset.supplyRestored && !asset.supplyUnavailableReason
    && asset.supplySource === "onchain-circulating-supply" && isSfraxStockContractRoster(meta)) {
    const derived = deriveSfraxStockPerimeter(asset.supplyPerimeter);
    const now = Math.floor(Date.now() / 1000);
    if (derived && derived.observation.readStartedAt >= runStartedAt && derived.observation.readCompletedAt <= now
      && now - derived.observedAt <= SFRAX_STOCK_MAX_AGE_SEC && asset.supplyObservedAt === derived.observedAt
      && Object.keys(asset.circulating ?? {}).length === 1 && asset.circulating?.peggedUSD === derived.mcap
      && Object.keys(asset.chainCirculating ?? {}).length === SFRAX_STOCK_PERIMETER.contracts.length
      && Object.entries(derived.chainCirculating).every(([label, row]) => {
        const actual = asset.chainCirculating?.[label];
        return actual?.chainId === row.chainId && actual.current === row.current;
      })) return null;
  }
  const chainCirculating = Object.fromEntries((meta?.contracts ?? []).map(({ chain }) => [
    CHAIN_META[chain]?.name ?? chain, { chainId: chain, current: null },
  ]));
  return {
    supplySource: "onchain-supply-withheld",
    supplyUnavailableReason: reason ?? undefined,
    supplyObservedAt: undefined,
    supplyObservedAtKind: undefined,
    supplyRestored: undefined,
    supplyRestoreMode: undefined,
    supplyGapFill: undefined,
    supplyChainGuard: undefined,
    supplyPerimeter: undefined,
    chainPartition: undefined,
    nativeChainPartition: undefined,
    circulatingNative: undefined,
    valuationPriceUsd: undefined,
    valuationObservedAtSec: undefined,
    supplyChangeBaselines: undefined,
    circulating: {},
    circulatingPrevDay: null,
    circulatingPrevWeek: null,
    circulatingPrevMonth: null,
    chainCirculating,
    chains: Object.keys(chainCirculating),
  };
}

function cloneCachedAsset(asset: PeggedAsset): PeggedAsset {
  return {
    ...asset,
    chains: Array.isArray(asset.chains) ? [...asset.chains] : asset.chains,
  };
}

function stampPreviousSupplyObservedAt(asset: PeggedAsset, cacheUpdatedAt: number | null): PeggedAsset {
  const cloned = cloneCachedAsset(asset);
  const supply = getCirculatingRawOrNull(cloned);
  if (supply === null || supply <= 0) {
    return cloned;
  }
  const observedAt = supplyObservationClock(asset);
  if (observedAt == null && (asset.supplyRestored === true || asset.nativeChainPartition !== undefined || requiresOriginalSupplyObservedAt(asset))) {
    // A carried value or clocked/pinned native packet must carry its own
    // original observation clock, never inherit the cache-write timestamp.
    delete cloned.supplyObservedAt;
    delete cloned.supplyObservedAtKind;
    return cloned;
  }
  // A row the producer observed now (its own lane read or the DefiLlama list
  // payload) names this publication as its observation clock.
  if (observedAt == null) delete cloned.supplyObservedAtKind;
  cloned.supplyObservedAt = observedAt ?? cacheUpdatedAt;
  return cloned;
}

// Omitted-list restores and upstream failures spend the same two-run allowance.
const MAX_GAP_FILL_CARRY_RUNS = 2;
export function nextGapFillCarry(asset: PeggedAsset, nowSec: number) {
  const fill = asset.supplyGapFill;
  if (asset.supplySource !== "coingecko-gap-fill" || !fill) return null;
  const decision = reviewedGapFillDecision(asset.id, fill.missingChainId, nowSec);
  if (decision !== "eligible") {
    logWorkerEvent({
      scope: "lib", job: "sync-stablecoins", level: "warn", event: "tracked-asset-refused-gap-fill-withheld",
      message: "Previous CoinGecko gap-fill is no longer eligible for carry",
      metadata: { stablecoinId: asset.id, missingChainId: fill.missingChainId,
        reason: decision === "refused" ? "missing-chain-refused" : "missing-chain-unreviewed" },
    });
    return null;
  }
  const runs = fill.carryForwardRuns ?? 0;
  if (!Number.isInteger(runs) || runs < 0 || runs >= MAX_GAP_FILL_CARRY_RUNS) return null;
  return { ...fill, carryForwardRuns: runs + 1 };
}

/** Carries a prior observation, or refuses when it cannot name that observation. */
function markRestoredSupply(asset: PeggedAsset, nowSec: number): PeggedAsset | null {
  const observedAt = supplyObservationClock(asset);
  if (observedAt == null) return null;
  const restored = cloneCachedAsset(asset);
  if (asset.supplySource === "coingecko-gap-fill" || asset.supplyGapFill) {
    const fill = nextGapFillCarry(asset, nowSec);
    if (!fill) return null;
    restored.supplyGapFill = fill;
  }
  restored.supplyRestored = true;
  // Routine restores stay unmarked; the outage fallback tags its own carries.
  delete restored.supplyRestoreMode;
  restored.supplyObservedAt = observedAt;
  if (asset.nativeChainPartition !== undefined) {
    const proof = readNativeChainPartition(asset);
    if (!proof || proof.observedAt > nowSec) return null;
    restored.nativeChainPartition = { ...proof, admission: "carried" };
  } else if (asset.chainPartition || (asset.supplySource === "coingecko-fallback" && isOnchainSupplyPartitionExcluded(String(asset.id)))) {
    const partition = restoreCuratedAggregateChainPartition({ ...restored, chainCirculating: {} }, asset, nowSec, true);
    restored.chainCirculating = partition && !partition.expired ? partition.asset.chainCirculating : {};
    if (partition && !partition.expired) restored.chainPartition = partition.asset.chainPartition;
    else delete restored.chainPartition;
  }
  const priceObservedAt = assetPriceObservationClock(restored);
  if (isContractNavOnlyPrice(restored.id) || hasRetiredPrice(restored, nowSec) || !validateAssetPricingSourceFreshness(restored.id, {
    source: restored.priceSource ?? "",
    observedAt: priceObservedAt,
    observedAtMode: restored.priceObservedAtMode,
    nowSec,
    requireObservedAt: true,
  }).accepted) {
    clearPriceMetadata(restored);
  } else {
    restored.priceObservedAt = priceObservedAt;
    restored.priceUpdatedAt = priceObservedAt;
  }
  return restored;
}

/**
 * Why the previous stablecoins map is (or is not) populated. The price
 * staleness check derives its missing/malformed/error outcomes from this
 * instead of re-reading and re-parsing the whole cache a second time per run.
 */
export type PreviousStablecoinsCacheState =
  | { state: "ok" }
  | { state: "missing" }
  | { state: "malformed" }
  | { state: "error"; message: string };

export interface PreviousStablecoinsLoadResult {
  previousAssetsById: Map<string, PeggedAsset>;
  cacheState: PreviousStablecoinsCacheState;
}

export async function loadPreviousStablecoinsById(db: D1Database): Promise<PreviousStablecoinsLoadResult> {
  try {
    const prevCache = await getCache(db, "stablecoins");
    if (!prevCache) return { previousAssetsById: new Map(), cacheState: { state: "missing" } };
    const prevData = parseStablecoinsCachePayload(prevCache.value);
    if (!prevData) return { previousAssetsById: new Map(), cacheState: { state: "malformed" } };
    const cacheUpdatedAt = normalizeOptionalTimestamp(prevCache.updatedAt);
    return {
      previousAssetsById: new Map(
        prevData.peggedAssets.map((asset) => {
          // Older current-only packets serialized unknown history as zero. Never
          // carry that synthetic history into a fresh or restored publication.
          if (asset.supplySource === "onchain-total-supply" || asset.supplySource === "onchain-circulating-supply") {
            for (const row of Object.values(asset.chainCirculating ?? {})) {
              delete row.circulatingPrevDay;
              delete row.circulatingPrevWeek;
              delete row.circulatingPrevMonth;
            }
          }
          if (asset.pegType !== undefined) asset.pegType = decodePublishedPegType(asset.id, asset.pegType);
          return [String(asset.id), stampPreviousSupplyObservedAt(asset, cacheUpdatedAt)];
        }),
      ),
      cacheState: { state: "ok" },
    };
  } catch (err) {
    logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Failed to parse previous stablecoins cache:", err);
    return { previousAssetsById: new Map(), cacheState: { state: "error", message: toErrorMessage(err) } };
  }
}

export async function loadReplayPriceCacheForTrustedContinuity(db: D1Database, throwOnError = false): Promise<Map<string, PriceCacheEntry>> {
  try {
    return await getPriceCache(db);
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Failed to load replay price cache for trusted-price continuity:", error);
    if (throwOnError) throw error;
    return new Map<string, PriceCacheEntry>();
  }
}

export function isSupplyObservationWithinRestoreCeiling(observedAt: number, nowSec: number): boolean {
  return (
    Number.isSafeInteger(observedAt) &&
    observedAt >= 0 &&
    observedAt <= nowSec + SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC &&
    nowSec - observedAt <= SUPPLEMENTAL_RESTORE_MAX_AGE_SEC
  );
}

function isWithinRestoreCeiling(previous: PeggedAsset, nowSec: number): boolean {
  const kinesis = isKinesisWrapperSupplyId(previous.id);
  if (kinesis && isKinesisWrapperSupplyCutoverActive(previous.id, nowSec) !== (previous.supplySource === "onchain-total-supply")) {
    return false;
  }
  if (previous.id === "xaut-tether" && previous.supplySource !== "onchain-circulating-supply") return false;
  if (requiresOriginalSupplyObservedAt(previous)) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(String(previous.id));
    if (!hasReconciledStrictNativeSupplyPacket(previous, meta, nowSec)
      || !isSupplyObservationWithinRestoreCeiling(previous.supplyObservedAt!, nowSec)) return false;
    // Strict and pinned packets reconciled their roster above; state-clocked aggregates still check it below.
    if (getStrictCanonicalNativePegBucket(previous) !== null || isPinnedNativeSharesWorkflow(previous)) return true;
  }
  if (previous.supplySource === "coingecko-fallback" && prefersOnChainSupplyMcap(previous) && !kinesis) return false;
  // Cached on-chain packets must still satisfy today's deployment roster. A
  // removed or expanded aggregate, an ambiguous multi-contract footprint or a
  // reviewed hold cannot re-enter through generic carry-forward. Ordinary
  // circulating packets that are not a preferred native read (HBD) keep the
  // generic seven-day carry contract below.
  if (previous.supplySource === "onchain-total-supply" || previous.supplySource === "onchain-circulating-supply") {
    const meta = WORKER_ACTIVE_STABLECOINS.find((entry) => entry.id === String(previous.id));
    if (!meta) return false;
    if (previous.supplySource === "onchain-total-supply" || prefersOnChainSupplyMcap(meta)) {
      if (getOnchainSupplyHoldReason(meta.id)) return false;
      const labels = CURATED_AGGREGATE_SUPPLY_CHAIN_LABELS_BY_ID.get(meta.id);
      if (labels) {
        const bucket = getSinglePositiveCirculatingBucket(previous);
        if (!bucket || !hasReconciledCuratedAggregateSupplyPacket(previous, labels, bucket)) return false;
      } else if (!selectSupplementalOnchainSupplyProbeContract(meta)) {
        return false;
      }
    }
  }
  const observedAt = normalizeOptionalTimestamp(previous.supplyObservedAt);
  // Rows without provenance get one restore; the cache read path stamps
  // supplyObservedAt from the cache row, so age accrues from there.
  if (observedAt == null) return true;
  return isSupplyObservationWithinRestoreCeiling(observedAt, nowSec);
}

/** Preserve current price/identity while carrying eligible supply under its original provenance. */
export function restorePreferredNativeSupply(
  asset: PeggedAsset,
  previous: PeggedAsset | undefined,
  nowSec: number,
): PeggedAsset {
  // Only the immediately previous legacy carry can bootstrap BUIDL. Native success
  // replaces that cache lineage; fresh provider rows never enter this path.
  const legacyBootstrap = asset.id === "buidl-blackrock" && previous?.id === asset.id
    && previous.supplySource === "defillama" && previous.supplyRestored === true;
  const restorableSource = (
    (previous?.supplySource === "onchain-total-supply" || previous?.supplySource === "onchain-circulating-supply")
    && isAdmittedCanonicalNativeSupplySource(previous, previous.supplySource)
  ) || legacyBootstrap;
  const restored = restorableSource && previous.id === asset.id && !previous.supplyUnavailableReason
    && getCirculatingRawOrNull(previous) !== null && isWithinRestoreCeiling(previous, nowSec)
    ? markRestoredSupply(previous, nowSec) : null;
  const unavailable = reviewedOnchainSupplyHoldFields({
    id: asset.id, supplySource: "onchain-supply-withheld",
  })!;
  logWorkerEvent({
    scope: "handler", level: "warn", job: "sync-stablecoins", event: "preferred-native-supply-unavailable",
    message: "Preferred native supply read unavailable; retaining the asset and independent price",
    metadata: { stablecoinId: String(asset.id), reason: "preferred-native-supply-unavailable",
      resolution: restored ? "restored" : "unavailable", supplyObservedAt: restored?.supplyObservedAt ?? null },
  });
  return {
    ...asset,
    ...unavailable,
    ...(restored ? {
      circulating: restored.circulating,
      circulatingPrevDay: restored.circulatingPrevDay,
      circulatingPrevWeek: restored.circulatingPrevWeek,
      circulatingPrevMonth: restored.circulatingPrevMonth,
      chainCirculating: restored.chainCirculating,
      chainPartition: restored.chainPartition,
      nativeChainPartition: restored.nativeChainPartition,
      chains: restored.chains,
      supplySource: restored.supplySource,
      supplyObservedAt: restored.supplyObservedAt,
      supplyObservedAtKind: restored.supplyObservedAtKind,
      circulatingNative: restored.circulatingNative,
      valuationPriceUsd: restored.valuationPriceUsd,
      valuationObservedAtSec: restored.valuationObservedAtSec,
      supplyChangeBaselines: restored.supplyChangeBaselines,
      supplyChainGuard: restored.supplyChainGuard,
      supplyRestored: true,
      supplyUnavailableReason: undefined,
    } : {}),
  };
}

function getSinglePositiveCirculatingBucket(asset: PeggedAsset): string | null {
  const buckets = Object.entries(asset.circulating ?? {});
  if (buckets.length !== 1) return null;
  const [label, value] = buckets[0];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? label : null;
}

function hasReconciledCuratedAggregateSupplyPacket(
  asset: PeggedAsset,
  expectedChainLabels: readonly string[],
  expectedCirculatingBucket: string,
  freshAggregateSupply?: number | null,
): boolean {
  if (
    asset.supplySource !== "onchain-total-supply" &&
    asset.supplySource !== "onchain-circulating-supply" &&
    !(asset.supplySource === "coingecko-fallback" && asset.chainPartition)
  ) return false;
  const aggregateSupply = getCirculatingRawOrNull(asset);
  const chainCirculating = asset.chainCirculating;
  const observedChainLabels = Object.keys(chainCirculating ?? {}).sort();
  const residualLabel = CURATED_AGGREGATE_ESCROW_RESIDUALS[String(asset.id)]?.unattributedChainLabel;
  if (asset.id === "susds-sky" && residualLabel && !observedChainLabels.includes(residualLabel)) return false;
  if (residualLabel && observedChainLabels.includes(residualLabel)) {
    expectedChainLabels = [...expectedChainLabels, residualLabel].sort();
  }
  if (
    aggregateSupply === null ||
    aggregateSupply <= 0 ||
    getSinglePositiveCirculatingBucket(asset) !== expectedCirculatingBucket ||
    !chainCirculating ||
    expectedChainLabels.length === 0 ||
    observedChainLabels.length !== expectedChainLabels.length ||
    expectedChainLabels.some((chain, index) => observedChainLabels[index] !== chain)
  ) {
    return false;
  }

  let chainSupply = 0;
  for (const row of Object.values(chainCirculating)) {
    // On-chain packets observe current supply only; historical baselines are optional.
    const requiredValues = [
      row?.current,
      ...[row?.circulatingPrevDay, row?.circulatingPrevWeek, row?.circulatingPrevMonth]
        .filter((value) => value !== undefined),
    ];
    if (
      requiredValues.some(
        (value) => typeof value !== "number" || !Number.isFinite(value) || value < 0,
      )
    ) {
      return false;
    }
    const current = row.current as number;
    chainSupply += current;
  }
  if (!Number.isFinite(chainSupply) || chainSupply <= 0) return false;
  if (!chainSupplyReconciles(chainSupply, aggregateSupply)) return false;
  // A partition carried onto a fresh aggregate must still add up to that
  // aggregate, otherwise the published breakdown contradicts the published total.
  return (
    freshAggregateSupply === undefined ||
    (freshAggregateSupply !== null && chainSupplyReconciles(chainSupply, freshAggregateSupply))
  );
}

/** Scale complete shares only; preserve unattributed residuals and omit unobserved chain history. */
export function rescaleChainPartition(
  rows: PeggedAsset["chainCirculating"],
  observedTotal: number,
  currentTotal: number,
): PeggedAsset["chainCirculating"] | null {
  const entries = Object.entries(rows ?? {});
  if (!Number.isFinite(observedTotal) || observedTotal <= 0 || !Number.isFinite(currentTotal) || currentTotal <= 0 || entries.length === 0) return null;
  let sum = 0;
  for (const [, row] of entries) {
    if (typeof row.current !== "number" || !Number.isFinite(row.current) || row.current < 0) return null;
    sum += row.current;
  }
  if (!Number.isFinite(sum) || !chainSupplyReconciles(sum, observedTotal)) return null;
  const scaled: NonNullable<PeggedAsset["chainCirculating"]> = {};
  let largestLabel = entries[0][0];
  let scaledSum = 0;
  for (const [label, row] of entries) {
    const current = (row.current as number) / sum * currentTotal;
    if (!Number.isFinite(current)) return null;
    scaled[label] = { ...(row.chainId ? { chainId: row.chainId } : {}), current };
    scaledSum += current;
    if (current > (scaled[largestLabel].current as number)) largestLabel = label;
  }
  if (!Number.isFinite(scaledSum)) return null;
  // Put floating-point dust on the largest row so a tiny residual cannot turn negative.
  scaled[largestLabel].current = (scaled[largestLabel].current as number) + (currentTotal - scaledSum);
  return scaled;
}

/** Restore complete current-roster packets; explicit share carry preserves its original evidence clock. */
export function restoreCuratedAggregateChainPartition(
  current: PeggedAsset,
  previous: PeggedAsset | undefined,
  nowSec: number,
  rescaleShares = false,
): { asset: PeggedAsset; expired: boolean } | null {
  if (isOnchainSupplyPartitionExcluded(String(current.id)) ||
      current.nativeChainPartition !== undefined || previous?.nativeChainPartition !== undefined) return null;
  let expectedChainLabels = CURATED_AGGREGATE_SUPPLY_CHAIN_LABELS_BY_ID.get(String(current.id));
  if (rescaleShares && !expectedChainLabels) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(String(current.id));
    const single = meta && selectSupplementalOnchainSupplyProbeContract(meta);
    if (single) expectedChainLabels = [CHAIN_META[single.chain]?.name ?? single.chain];
  }
  const provenance = ChainPartitionProvenanceSchema.safeParse(previous?.chainPartition);
  const expectedCirculatingBucket = getSinglePositiveCirculatingBucket(current);
  if (
    !expectedChainLabels ||
    expectedCirculatingBucket === null ||
    current.supplySource !== "coingecko-fallback" ||
    Object.keys(current.chainCirculating ?? {}).length > 0 ||
    !previous ||
    (rescaleShares ? !provenance.success || previous.supplySource !== "coingecko-fallback" :
      previous.supplySource !== "onchain-total-supply" || normalizeOptionalTimestamp(previous.supplyObservedAt) === null) ||
    !hasReconciledCuratedAggregateSupplyPacket(
      previous,
      expectedChainLabels,
      expectedCirculatingBucket,
      rescaleShares ? undefined : getCirculatingRawOrNull(current),
    )
  ) {
    return null;
  }
  if (!isWithinRestoreCeiling(previous, nowSec) || (rescaleShares && provenance.success
    && !isSupplyObservationWithinRestoreCeiling(provenance.data.observedAt, nowSec))) {
    if (rescaleShares && provenance.success) logWorkerEvent({
      scope: "handler", level: "warn", job: "sync-stablecoins", event: "onchain-partition-divergence",
      message: "[fiat-cg] On-chain partition carry expired",
      metadata: { stablecoinId: String(current.id), reason: "carry-expired", ratio: provenance.data.ratio },
    });
    return { asset: current, expired: true };
  }

  if (rescaleShares && provenance.success) {
    const chainCirculating = rescaleChainPartition(previous.chainCirculating, getCirculatingRawOrNull(previous)!, getCirculatingRawOrNull(current)!);
    if (!chainCirculating) return null;
    return {
      asset: { ...current, chainCirculating, chainPartition: { ...provenance.data, admission: "carried" } },
      expired: false,
    };
  }

  return {
    asset: {
      ...current,
      chainCirculating: Object.fromEntries(
        Object.entries(previous.chainCirculating ?? {}).map(([chain, row]) => [chain, { ...row }]),
      ),
    },
    expired: false,
  };
}

export function mergeSupplementalLastKnownGood(
  supplementalAssets: PeggedAsset[],
  previousAssetsById: Map<string, PeggedAsset>,
  primaryAssetIds: Set<string>,
  nowSec: number = Math.floor(Date.now() / 1000),
): {
  assets: PeggedAsset[];
  restoredCount: number;
  skippedDuplicates: number;
  expiredRestoreIds: string[];
  unclockedRestoreIds: string[];
} {
  const resolved = new Map<string, PeggedAsset>();
  const expiredRestoreIds: string[] = [];
  const unclockedRestoreIds: string[] = [];
  let restoredCount = 0;
  let skippedDuplicates = 0;

  for (const asset of supplementalAssets) {
    const id = String(asset.id);
    if (primaryAssetIds.has(id)) {
      skippedDuplicates++;
      continue;
    }

    const hold = reviewedOnchainSupplyHoldFields(asset, nowSec);
    if (hold) {
      resolved.set(id, { ...asset, ...hold });
      continue;
    }

    const previous = previousAssetsById.get(id);
    // CG-detail partitions now restore only after this run attempted an unreadable leg.
    const curatedPartitionRestore = WORKER_ACTIVE_META_BY_ID.get(id)?.detailProvider === "coingecko" ? null
      : restoreCuratedAggregateChainPartition(asset, previous, nowSec);
    if (curatedPartitionRestore) {
      if (curatedPartitionRestore.expired) expiredRestoreIds.push(id);
      else restoredCount++;
      resolved.set(id, curatedPartitionRestore.asset);
      continue;
    }

    // An admitted zero is a current observation (ADR-28); only unavailable supply restores.
    const supply = getCirculatingRawOrNull(asset);
    if (supply !== null) {
      resolved.set(id, asset);
      continue;
    }

    const previousSupply = getCirculatingRawOrNull(previous);
    if (previous && previousSupply !== null && previousSupply > 0) {
      if (!isWithinRestoreCeiling(previous, nowSec)) {
        expiredRestoreIds.push(id);
        resolved.set(id, asset);
        continue;
      }
      const merged = markRestoredSupply(previous, nowSec);
      if (merged === null) {
        // The prior value cannot name its observation clock, so it is a carry of
        // unknown age rather than a supply observation: publish the current
        // (unavailable) row instead of re-dating it to this run.
        unclockedRestoreIds.push(id);
        resolved.set(id, asset);
        continue;
      }
      if (asset.price != null && typeof asset.price === "number" && asset.price > 0) {
        merged.price = asset.price;
        merged.priceListFillDefault = asset.priceListFillDefault;
        merged.priceSource = asset.priceSource;
        merged.priceSelectedSource = asset.priceSelectedSource ?? null;
        merged.priceConfidence = asset.priceConfidence ?? null;
        merged.priceObservedAt = assetPriceObservationClock(asset);
        merged.priceUpdatedAt = merged.priceObservedAt;
        merged.priceObservedAtMode = asset.priceObservedAtMode ?? null;
        merged.priceSyncedAt = asset.priceSyncedAt ?? null;
        merged.consensusSources = asset.consensusSources;
        merged.agreeSources = asset.agreeSources;
      }
      resolved.set(id, merged);
      restoredCount++;
      continue;
    }

    resolved.set(id, asset);
  }

  return {
    assets: [...resolved.values()],
    restoredCount,
    skippedDuplicates,
    expiredRestoreIds,
    unclockedRestoreIds,
  };
}

/**
 * Published `pegMechanism` keeps DefiLlama's vocabulary, which has no distinct
 * `rwa-backed` value. Tracked intake rows publish the reviewed registry backing
 * in that vocabulary; untracked rows keep the upstream label untouched.
 * Commodity pegs are the exception: the gold/silver supplemental lane publishes
 * the registry backing unchanged, so the same coin must not flip to
 * `fiat-backed` when this path rebuilds its row.
 */
const PUBLISHED_PEG_MECHANISM_BY_BACKING = {
  "rwa-backed": "fiat-backed",
  "crypto-backed": "crypto-backed",
  algorithmic: "algorithmic",
} as const satisfies Record<BackingType, string>;

export function pegMechanismFromBacking(backing: BackingType, pegCurrency: PegCurrency): string {
  return isCommodityPeg(pegCurrency) ? backing : PUBLISHED_PEG_MECHANISM_BY_BACKING[backing];
}

const ACTIVE_TRACKED_IDS = new Set(WORKER_ACTIVE_STABLECOINS.map((meta) => meta.id));

export interface TrackedCoverageRestoreResult {
  assets: PeggedAsset[];
  restoredIds: string[];
  droppedIds: string[];
}

/**
 * HBD's newest dated market price, for up to a day: the one published last, or the one its supply was valued at.
 * Before Pricing 7.72 its supply was valued at $1 without a date, which is no market price (DEC-20261225-2).
 */
export function latestHbdQuote(previous: PeggedAsset | undefined, nowSec: number): { price: number; observedAt: number } | null {
  const quotes = [[previous?.price, previous?.priceObservedAt], [previous?.valuationPriceUsd, previous?.valuationObservedAtSec]]
    .flatMap(([price, observedAt]) => price != null && observedAt != null && nowSec - observedAt <= DAY_SECONDS ? [{ price, observedAt }] : []);
  return quotes.sort((a, b) => b.observedAt - a.observedAt)[0] ?? null;
}

/** The last HBD count under its own clock, at the newest price, so that a later run cannot fall back to an older one. */
function restoreHbdSupply(previous: PeggedAsset | undefined, nowSec: number): PeggedAsset | null {
  const quote = latestHbdQuote(previous, nowSec);
  const valued = previous && quote && previous.circulatingNative != null && getCirculatingRawOrNull(previous) !== null ? {
    ...previous, circulating: { peggedUSD: previous.circulatingNative * quote.price },
    valuationPriceUsd: quote.price, valuationObservedAtSec: quote.observedAt,
  } : previous;
  if (valued?.valuationObservedAtSec == null || getCirculatingRawOrNull(valued) === null || !isWithinRestoreCeiling(valued, nowSec)) return null;
  return markRestoredSupply(valued, nowSec);
}

/**
 * Restore-or-degrade for tracked-id coverage regressions: when the DefiLlama
 * list omits an active tracked coin that was published last cycle, re-publish
 * the previous row (marked supplyRestored, same 7-day ceiling as supplemental
 * carry-forward) instead of silently dropping the coin for a cycle. Preferred
 * native assets without eligible supply remain published as unavailable, and
 * reviewed holds remain published withheld; other unrestorable rows are
 * reported as dropped. droppedIds is derived from the active
 * tracked universe (not the previous payload), so an already-dropped coin
 * keeps reporting every cycle instead of going silent after one run.
 */
export function restoreMissingTrackedAssets(
  currentAssets: PeggedAsset[],
  previousAssetsById: Map<string, PeggedAsset>,
  nowSec: number = Math.floor(Date.now() / 1000),
): TrackedCoverageRestoreResult {
  const presentIds = new Set(currentAssets.map((asset) => String(asset.id)));
  const restoredAssets: PeggedAsset[] = [];
  const restoredIds: string[] = [];
  const droppedIds: string[] = [];

  for (const id of ACTIVE_TRACKED_IDS) {
    if (presentIds.has(id)) continue;
    const previous = previousAssetsById.get(id);
    const meta = WORKER_ACTIVE_META_BY_ID.get(id)!;
    const pegMechanism = pegMechanismFromBacking(meta.flags.backing, meta.flags.pegCurrency);
    if (getOnchainSupplyHoldReason(id)) {
      // Publication withholds a reviewed hold whatever is carried, so its prior row has no supply to
      // restore. Keep the coin registered with withheld supply, as its supplemental lane publishes it.
      restoredAssets.push({
        id, name: meta.name, symbol: meta.symbol, geckoId: meta.geckoId,
        pegType: pegTypeFromCurrency(meta.flags.pegCurrency), pegMechanism, price: null,
        ...reviewedOnchainSupplyHoldFields({ id }, nowSec)!,
      });
      continue;
    }
    if ((prefersOnChainSupplyMcap(meta) || isPinnedNativeSharesWorkflow(meta)) && (!isKinesisWrapperSupplyId(id) || isKinesisWrapperSupplyCutoverActive(id, nowSec))) {
      const restoredBase = previous ? markRestoredSupply(previous, nowSec) : null;
      // A prior row that cannot name its observation clock keeps only identity
      // and price: the native supply packet is withheld, never re-dated.
      // Contract-NAV-only coins never carry a prior price across supply restore;
      // the current run's override or guarded price_cache replay must price them.
      const current = restoredBase ?? (previous ? cloneCachedAsset(previous) : {
        id, name: meta.name, symbol: meta.symbol, geckoId: meta.geckoId,
        pegType: pegTypeFromCurrency(meta.flags.pegCurrency), pegMechanism, price: null,
      });
      if (isContractNavOnlyPrice(current.id) || hasRetiredPrice(current, nowSec)) clearPriceMetadata(current);
      current.pegMechanism = pegMechanism;
      const retained = restorePreferredNativeSupply(current, previous, nowSec);
      restoredAssets.push(retained);
      if (retained.supplyRestored) restoredIds.push(id);
      continue;
    }
    if (id === "hbd-hive") {
      const restored = restoreHbdSupply(previous, nowSec);
      if (restored) restoredIds.push(id);
      // Without a figure to carry the row stays, so that the Hive market can price it later in the run.
      restoredAssets.push({ ...(restored ?? {
        id, name: meta.name, symbol: meta.symbol, geckoId: meta.geckoId, pegType: pegTypeFromCurrency(meta.flags.pegCurrency),
        price: null, supplySource: "onchain-supply-withheld", circulating: {}, chainCirculating: {}, chains: ["Hive"],
      }), pegMechanism });
      continue;
    }
    const previousSupply = getCirculatingRawOrNull(previous);
    if (!previous || previousSupply === null || previousSupply <= 0 || !isWithinRestoreCeiling(previous, nowSec)) {
      droppedIds.push(id);
      continue;
    }
    const restored = markRestoredSupply(previous, nowSec);
    if (restored === null) {
      droppedIds.push(id);
      continue;
    }
    restored.pegMechanism = pegMechanism;
    restoredAssets.push(restored);
    restoredIds.push(id);
  }

  return { assets: restoredAssets, restoredIds, droppedIds };
}

/** Logs the restore-or-degrade outcome; the primary and DefiLlama-outage intakes share these events. */
export function logTrackedCoverageRestore(trackedCoverage: TrackedCoverageRestoreResult): void {
  if (trackedCoverage.restoredIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "tracked-assets-restored",
      message: "Intake omitted tracked coins; restored last-known-good rows",
      metadata: { restoredIds: trackedCoverage.restoredIds },
    });
  }
  if (trackedCoverage.droppedIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      event: "tracked-assets-unrestorable",
      message: "Tracked coins are missing from intake with no restorable row; publishing without them",
      metadata: { droppedIds: trackedCoverage.droppedIds },
    });
  }
}

/**
 * B2 final admission for the published payload. A carried value whose
 * observation clock is unknown cannot be aged by any consumer, so it is
 * withheld (empty aggregate, null chain currents) instead of being republished
 * with an implied current clock. Covers rows written by a previous Worker and
 * any lane that publishes a carry without its clock; returns the withheld ids.
 */
export function withholdUnclockedCarriedSupply(assets: PeggedAsset[]): string[] {
  const withheldIds: string[] = [];
  for (const asset of assets) {
    if (asset.supplyRestored !== true || supplyObservationClock(asset) != null) continue;
    for (const [label, row] of Object.entries(asset.chainCirculating ?? {})) {
      asset.chainCirculating![label] = {
        ...(row.chainId ? { chainId: row.chainId } : {}),
        current: null,
      };
    }
    asset.circulating = {};
    asset.circulatingPrevDay = null;
    asset.circulatingPrevWeek = null;
    asset.circulatingPrevMonth = null;
    delete asset.supplyRestored;
    delete asset.supplyRestoreMode;
    delete asset.supplyObservedAt;
    delete asset.supplyObservedAtKind;
    delete asset.supplyGapFill;
    delete asset.supplyMissingLegs;
    delete asset.chainPartition;
    delete asset.nativeChainPartition;
    delete asset.supplyPerimeter;
    delete asset.circulatingNative;
    delete asset.valuationPriceUsd;
    delete asset.valuationObservedAtSec;
    delete asset.supplyChangeBaselines;
    withheldIds.push(String(asset.id));
  }
  return withheldIds;
}
