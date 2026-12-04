import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import {
  hasUsableStablecoinsPayload,
  loadStablecoinsCache,
  type StablecoinsCacheLoadResult,
} from "../stablecoins-cache";
import type {
  PriceSourceDepthBucket,
  PriceSourceDepthDistribution,
} from "@shared/types/status";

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

function normalizeSourceCount(sources: unknown): number {
  if (!Array.isArray(sources)) return 0;
  let count = 0;
  for (const source of sources) {
    if (typeof source !== "string") continue;
    const normalized = source.trim();
    if (normalized.length > 0 && isObservedPrice({ priceSource: normalized })) count++;
  }
  return count;
}

export function buildSourceDepthDistribution(
  assets: Array<{ id: string; consensusSources?: unknown; priceSource?: string | null; priceObservedAtMode?: string | null }>,
): PriceSourceDepthDistribution {
  const distribution = createEmptySourceDepthDistribution();

  for (const asset of assets) {
    if (!WORKER_ACTIVE_IDS.has(asset.id)) continue;
    distribution[bucketSourceDepth(isObservedPrice(asset) ? normalizeSourceCount(asset.consensusSources) : 0)] += 1;
  }

  return distribution;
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

  return buildSourceDepthDistribution(stablecoinsCache.payload.peggedAssets);
}
