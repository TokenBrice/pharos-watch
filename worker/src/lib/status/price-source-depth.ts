import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  bucketSourceDepth,
  buildSourceDepthDistributionFromAssets,
  createEmptySourceDepthDistribution,
  type SourceDepthAssetInput,
} from "@shared/lib/price-source-depth";
import {
  hasUsableStablecoinsPayload,
  loadStablecoinsCache,
  type StablecoinsCacheLoadResult,
} from "../stablecoins-cache";
import type { PriceSourceDepthDistribution } from "@shared/types/status";

export { bucketSourceDepth, createEmptySourceDepthDistribution };

export function buildSourceDepthDistribution(
  assets: readonly SourceDepthAssetInput[],
  options?: {
    activeIds?: ReadonlySet<string>;
    includeAbsentActiveIds?: boolean;
    includePriceChecks?: boolean;
  },
): PriceSourceDepthDistribution {
  return buildSourceDepthDistributionFromAssets(assets, {
    activeIds: options?.activeIds ?? WORKER_ACTIVE_IDS,
    includeAbsentActiveIds: options?.includeAbsentActiveIds ?? false,
    includePriceChecks: options?.includePriceChecks ?? false,
  });
}

export async function loadSourceDepthDistribution(
  db: D1Database,
  preloadedCache?: StablecoinsCacheLoadResult,
): Promise<PriceSourceDepthDistribution | null> {
  const stablecoinsCache = preloadedCache
    ?? (await loadStablecoinsCache(db, { mode: "lenient" }));
  if (!hasUsableStablecoinsPayload(stablecoinsCache)) {
    return null;
  }

  return buildSourceDepthDistribution(stablecoinsCache.payload.peggedAssets, {
    includeAbsentActiveIds: true,
  });
}
