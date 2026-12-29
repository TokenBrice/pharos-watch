import type { DexLiquidityCronMetadata } from "../schemas";

export type PoolVolumeMode = NonNullable<DexLiquidityCronMetadata["sourceMode"]> | "replay";

const FULL_MODE_LARGE_POOL_TVL_MIN_USD = 100_000_000;
const POOL_VOL_TO_TVL_RATIO_MAX = 50;
export const LARGE_POOL_TVL_MIN_USD = 50_000_000;
export const LARGE_POOL_MIN_VOLUME_USD = 50_000;
export const UNVERIFIED_LARGE_POOL_TVL_MIN_USD = 10_000_000;
export const UNVERIFIED_LARGE_POOL_MIN_VOLUME_USD = 10_000;

function largePoolThreshold(mode: PoolVolumeMode = "full"): number {
  return mode === "full" ? FULL_MODE_LARGE_POOL_TVL_MIN_USD : LARGE_POOL_TVL_MIN_USD;
}

export interface RetainedPoolVolumeSanityOptions {
  /** Until the methodology changes, ordinary publication and unscoped reads use v7.75. */
  mode?: PoolVolumeMode;
  /**
   * True when the pool's TVL was independently reserve-verified (direct API
   * post-cap, native Curve REST / Curve-enriched reserves, or reviewed
   * CoinGecko pool-value rows). Only emergency and replay modes distinguish
   * the $10M / $10K unverified tier from the $50M / $50K global tier.
   */
  reserveVerified?: boolean;
}

export function exceedsPoolTurnoverLimit(tvlUsd: number, volume24hUsd: number | null): boolean {
  return volume24hUsd != null && tvlUsd > 0 && volume24hUsd / tvlUsd > POOL_VOL_TO_TVL_RATIO_MAX;
}

export function retainedPoolVolumeSanityRejection(
  tvlUsd: number,
  volumeUsd1d: number | null,
  options?: RetainedPoolVolumeSanityOptions,
): "volume-to-tvl-ratio" | "large-pool-low-volume" | null {
  if (exceedsPoolTurnoverLimit(tvlUsd, volumeUsd1d)) {
    return "volume-to-tvl-ratio";
  }
  if (tvlUsd > largePoolThreshold(options?.mode) && !(volumeUsd1d != null && volumeUsd1d >= LARGE_POOL_MIN_VOLUME_USD)) {
    return "large-pool-low-volume";
  }
  if (
    (options?.mode ?? "full") !== "full" &&
    !options?.reserveVerified &&
    tvlUsd >= UNVERIFIED_LARGE_POOL_TVL_MIN_USD &&
    !(volumeUsd1d != null && volumeUsd1d >= UNVERIFIED_LARGE_POOL_MIN_VOLUME_USD)
  ) {
    return "large-pool-low-volume";
  }
  return null;
}

export function passesUsdVolumeSourcePreflight(
  tvlUsd: number,
  volume24hUsd: number | null,
  options?: RetainedPoolVolumeSanityOptions,
): boolean {
  if (tvlUsd <= 0 || !Number.isFinite(tvlUsd)) return false;
  // Liquidity 6.9 admission semantics: only a measured (finite, non-negative)
  // reading participates. An absent reading is not a zero — it excludes
  // nothing from the vol/TVL sanity check and never clears the large-pool
  // volume floor, so small pools stay eligible without any volume evidence.
  const measuredVolume = volume24hUsd != null && Number.isFinite(volume24hUsd) && volume24hUsd >= 0 ? volume24hUsd : null;
  return retainedPoolVolumeSanityRejection(tvlUsd, measuredVolume, options) == null;
}

export function passesRawTokenVolumeSourcePreflight(
  tvlUsd: number, tokenVolumes: number[] | null | undefined, mode?: PoolVolumeMode,
): boolean {
  if (tvlUsd <= largePoolThreshold(mode)) return true;
  if (tokenVolumes == null) return false;
  return tokenVolumes.some((volume) => Number.isFinite(volume) && volume >= LARGE_POOL_MIN_VOLUME_USD);
}
