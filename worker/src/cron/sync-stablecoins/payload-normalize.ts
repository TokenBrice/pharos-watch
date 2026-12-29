import { createCronResult, type CronMetadataRecord } from "../../lib/cron-result";
import { StablecoinListResponseSchema, SupplyChainGuardProvenanceSchema, SupplyObservedAtKindSchema } from "@shared/types/supply";
import { canCarryPriceChecks, PriceChecksSchema, PriceDerivationSchema, PricePublicationReasonSchema } from "@shared/types/price";
import type { PriceSourceHealth } from "@shared/types/status";
import { getListingClass } from "@shared/lib/stablecoins/listing-governance";
import { SFRAX_STOCK_PERIMETER } from "@shared/lib/onchain-supply-probe";
import { getCirculatingRawOrNull, projectUsdMarketCapBaselineBuckets } from "@shared/lib/supply";
import { setCacheIfNewer, getCache } from "../../lib/db-cache";
import type { CronResult } from "../../lib/cron-logger";
import { pendingPriceChecks, type PeggedAsset } from "../../lib/pegged-asset";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";
import { assetPriceObservationClock } from "./price-metadata";
import {
  normalizeOptionalTimestamp,
  reviewedOnchainSupplyHoldFields,
  type StablecoinsPayload,
} from "./supply-restore";

const INVALID_STABLECOINS_CACHE_KEY = "stablecoins:invalid-last";
const VALIDATION_ISSUES_MAX_CHARS = 400;
const MISSING_PRICE_SOURCE = "missing";
const SEVERE_STALENESS_REPRESENTATIVE_COMPARED = 50;
const SEVERE_STALENESS_REPRESENTATIVE_COVERAGE = 0.5;

/**
 * Severe price staleness blocks publication when nearly every compared price is
 * identical to the previous cache. The ratio alone is meaningless on a tiny
 * overlap, so the block also needs a representative comparison: fifty compared
 * rows stand on their own, and below that the overlap must still cover at least
 * half of the current payload. Without the coverage floor a payload that
 * collapsed to a handful of assets would fail open and publish frozen prices.
 */
export const SEVERE_PRICE_STALENESS_RATIO = 0.98;

export function isSevereStalenessOverlapRepresentative(compared: number, currentAssetCount: number): boolean {
  if (compared >= SEVERE_STALENESS_REPRESENTATIVE_COMPARED) return true;
  return compared > 0 && compared >= Math.ceil(currentAssetCount * SEVERE_STALENESS_REPRESENTATIVE_COVERAGE);
}

export type SyncCacheWriteMode = "published" | "skipped-newer" | "blocked-invalid-payload" | "no-write";

interface SyncCapabilities {
  stablecoinsCache: boolean;
  depegPipeline: boolean;
}

function resolveGeckoId(asset: PeggedAsset): string | undefined {
  if (typeof asset.geckoId === "string" && asset.geckoId.length > 0) {
    return asset.geckoId;
  }
  const snakeCase = asset["gecko_id"];
  if (typeof snakeCase === "string" && snakeCase.length > 0) {
    return snakeCase;
  }
  return undefined;
}

function toPegBuckets(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      out[key] = raw;
    }
  }
  return out;
}

export function normalizeStablecoinsPayload(payload: StablecoinsPayload, runStartedAt?: number): StablecoinsPayload {
  return {
    ...payload,
    peggedAssets: payload.peggedAssets.map((asset) => {
      const {
        gecko_id: _ignoredSnakeCase,
        listingClass: _ignoredListingClass,
        supplyObservedAt: _ignoredSupplyObservedAt,
        supplyObservedAtKind: _ignoredSupplyObservedAtKind,
        supplyRestored: _ignoredSupplyRestored,
        supplyRestoreMode: _ignoredSupplyRestoreMode,
        supplyUnavailableReason: _ignoredSupplyUnavailableReason,
        supplyPerimeter: _ignoredSupplyPerimeter,
        supplyChainGuard: _ignoredSupplyChainGuard,
        priceDerivation: _ignoredPriceDerivation,
        pricePublicationReason: _ignoredPricePublicationReason,
        priceListFillDefault: _ignoredPriceListFillDefault,
        priceChecks: _ignoredPriceChecks,
        [pendingPriceChecks]: pending,
        ...rest
      } = asset as PeggedAsset & { gecko_id?: unknown; priceChecks?: unknown };
      const hasUsablePrice = typeof asset.price === "number" && Number.isFinite(asset.price) && asset.price > 0;
      const confidence = asset.priceConfidence;
      const observationClock = assetPriceObservationClock(asset);
      const priceObservedAt = Number.isFinite(observationClock) ? observationClock : null;
      const priceObservedAtMode =
        asset.priceObservedAtMode === "upstream" ||
        asset.priceObservedAtMode === "local_fetch" ||
        asset.priceObservedAtMode === "unknown" ||
        asset.priceObservedAtMode === "nominal_reference"
          ? asset.priceObservedAtMode
          : null;
      const priceSyncedAt =
        typeof asset.priceSyncedAt === "number" && Number.isFinite(asset.priceSyncedAt) ? asset.priceSyncedAt : null;
      // Keep diagnostic comparisons outside both source arrays. Restored
      // sources can survive into price_cache after the receipt itself expires.
      const checks = pending && pending.syncedAt === runStartedAt && pending.syncedAt === priceSyncedAt &&
        pending.price === asset.price && pending.source === asset.priceSource && pending.observedAt === priceObservedAt &&
        canCarryPriceChecks(asset) && asset.agreeSources?.slice().sort().join("+") === pending.source &&
        asset.consensusSources?.length === asset.agreeSources.length &&
        asset.agreeSources.every(source => asset.consensusSources?.includes(source))
        ? PriceChecksSchema.safeParse(pending.checks).data : undefined;
      const priceSelectedSource = !hasUsablePrice
        ? null
        : typeof asset.priceSelectedSource === "string" && asset.priceSelectedSource.length > 0
          ? asset.priceSelectedSource
          : (asset.priceSource ?? MISSING_PRICE_SOURCE);
      const normalizedConfidence =
        confidence === "high" || confidence === "single-source" || confidence === "low" || confidence === "fallback"
          ? confidence
          : null;
      const supplyObservedAt = normalizeOptionalTimestamp(asset.supplyObservedAt);
      const supplyChainGuard = SupplyChainGuardProvenanceSchema.safeParse(asset.supplyChainGuard);
      const supplyObservedAtKind = SupplyObservedAtKindSchema.safeParse(asset.supplyObservedAtKind);
      const priceDerivation = PriceDerivationSchema.safeParse(asset.priceDerivation);
      const pricePublicationReason = PricePublicationReasonSchema.safeParse(asset.pricePublicationReason);
      const hold = reviewedOnchainSupplyHoldFields(asset, runStartedAt);
      const historicalBuckets = (window: "day" | "week" | "month", previous: PeggedAsset["circulatingPrevDay"]) => {
        const legacy = toPegBuckets(previous);
        // An outage carry without assessed closes retains its previous packet on the v1 wire.
        if (asset.supplyRestored && Object.keys(asset.supplyChangeBaselines ?? {}).length === 0) return legacy;
        return projectUsdMarketCapBaselineBuckets(asset, window, legacy);
      };

      return {
        ...rest,
        geckoId: resolveGeckoId(asset),
        listingClass: getListingClass(String(asset.id)),
        price: hasUsablePrice ? asset.price : null,
        priceSource: hasUsablePrice ? (asset.priceSource ?? MISSING_PRICE_SOURCE) : MISSING_PRICE_SOURCE,
        priceConfidence: hasUsablePrice ? normalizedConfidence : null,
        ...(hasUsablePrice && normalizedConfidence === "low" && pricePublicationReason.success
          ? { pricePublicationReason: pricePublicationReason.data }
          : {}),
        priceUpdatedAt: hasUsablePrice ? priceObservedAt : null,
        priceObservedAt: hasUsablePrice ? priceObservedAt : null,
        priceObservedAtMode: hasUsablePrice ? priceObservedAtMode : null,
        priceSyncedAt: hasUsablePrice ? priceSyncedAt : null,
        priceSelectedSource,
        consensusSources: hasUsablePrice ? (asset.consensusSources ?? []) : [],
        ...(checks?.length ? { priceChecks: checks } : {}),
        agreeSources: hasUsablePrice ? (asset.agreeSources ?? []) : [],
        priceSourceConfidenceProfile: hasUsablePrice ? (asset.priceSourceConfidenceProfile ?? null) : null,
        ...(hasUsablePrice && priceDerivation.success ? { priceDerivation: priceDerivation.data } : {}),
        ...(supplyObservedAt != null ? { supplyObservedAt } : {}),
        ...(supplyObservedAt != null && supplyObservedAtKind.success ? { supplyObservedAtKind: supplyObservedAtKind.data } : {}),
        ...(asset.supplyUnavailableReason === "supply-chain-dropout" && getCirculatingRawOrNull(asset) == null
          ? { supplyUnavailableReason: "supply-chain-dropout" as const } : {}),
        ...(asset.supplyRestored === true ? { supplyRestored: true } : {}),
        ...(asset.supplyRestored === true && asset.supplyRestoreMode === "outage-fallback"
          ? { supplyRestoreMode: "outage-fallback" as const }
          : {}),
        ...(asset.id === SFRAX_STOCK_PERIMETER.assetId && !hold && asset.supplyPerimeter ? { supplyPerimeter: asset.supplyPerimeter } : {}),
        ...(supplyChainGuard.success ? { supplyChainGuard: supplyChainGuard.data } : {}),
        circulatingPrevDay: historicalBuckets("day", asset.circulatingPrevDay),
        circulatingPrevWeek: historicalBuckets("week", asset.circulatingPrevWeek),
        circulatingPrevMonth: historicalBuckets("month", asset.circulatingPrevMonth),
        ...hold,
      };
    }),
  };
}

export function summarizeValidationIssues(issues: string): string {
  if (issues.length <= VALIDATION_ISSUES_MAX_CHARS) return issues;
  return `${issues.slice(0, VALIDATION_ISSUES_MAX_CHARS)}...`;
}

interface SyncMetadataOptions {
  cacheWriteMode?: SyncCacheWriteMode;
  casSkipped?: boolean;
  downstreamSafe?: boolean;
  capabilities?: Partial<SyncCapabilities>;
}

function buildSyncMetadataRecord<T extends Record<string, unknown>>(metadata: T, options?: SyncMetadataOptions) {
  const capabilities: SyncCapabilities = {
    stablecoinsCache: options?.capabilities?.stablecoinsCache ?? options?.downstreamSafe ?? false,
    depegPipeline: options?.capabilities?.depegPipeline ?? false,
  };
  return {
    ...metadata,
    cacheWriteMode: options?.cacheWriteMode ?? "no-write",
    casSkipped: options?.casSkipped ?? options?.cacheWriteMode === "skipped-newer",
    downstreamSafe: capabilities.stablecoinsCache,
    capabilities,
  };
}

export function buildSyncMetadata(metadata: Record<string, unknown>, options?: SyncMetadataOptions): string {
  return JSON.stringify(buildSyncMetadataRecord(metadata, options));
}

/** Every degraded early return names a machine-readable reason (ADR-31). */
export function createDegradedSyncResult(
  itemCount: number, metadata: Record<string, unknown> & { reason: string }, options?: SyncMetadataOptions,
): CronResult {
  return createCronResult({
    status: "degraded", itemCount,
    metadata: buildSyncMetadataRecord(metadata, options) as unknown as CronMetadataRecord & { reason: string },
  });
}

export async function getStablecoinsCacheAgeSec(db: D1Database): Promise<number | null> {
  const stablecoinsCache = await getCache(db, "stablecoins");
  if (!stablecoinsCache) return null;
  // Null (not 0) on a future-dated clock: skew must not read as "fresh".
  return assessFreshnessTimestamp(Math.floor(Date.now() / 1000), stablecoinsCache.updatedAt).ageSeconds;
}

export async function writeInvalidStablecoinsDiagnostic(
  db: D1Database,
  syncStartSec: number,
  context: "main" | "fallback",
  payload: StablecoinsPayload,
  validationIssues: string,
  stablecoinsCacheAgeSec: number | null,
): Promise<void> {
  await setCacheIfNewer(
    db,
    INVALID_STABLECOINS_CACHE_KEY,
    JSON.stringify({
      context,
      detectedAt: syncStartSec,
      stablecoinsCacheAgeSec,
      validationIssues: summarizeValidationIssues(validationIssues),
      payload,
    }),
    syncStartSec,
  );
}

export function hydrateGeckoIdAliases(assets: PeggedAsset[]): void {
  for (const asset of assets) {
    if (typeof asset.geckoId === "string" && asset.geckoId.length > 0) continue;
    const geckoId = resolveGeckoId(asset);
    if (geckoId) asset.geckoId = geckoId;
  }
}

export { StablecoinListResponseSchema };
export type { PriceSourceHealth, CronResult, StablecoinsPayload };
