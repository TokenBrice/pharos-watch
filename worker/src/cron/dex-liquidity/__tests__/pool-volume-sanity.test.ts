import { describe, expect, it } from "vitest";
import {
  LARGE_POOL_MIN_VOLUME_USD,
  LARGE_POOL_TVL_MIN_USD,
  UNVERIFIED_LARGE_POOL_MIN_VOLUME_USD,
  UNVERIFIED_LARGE_POOL_TVL_MIN_USD,
  passesRawTokenVolumeSourcePreflight,
  passesUsdVolumeSourcePreflight,
  retainedPoolVolumeSanityRejection,
} from "../../../lib/dex-market-primitives/pool-volume-sanity";

it("exports the exact global ($50M/$50K) and unverified ($10M/$10K) bounds", () => {
  expect(LARGE_POOL_TVL_MIN_USD).toBe(50_000_000);
  expect(LARGE_POOL_MIN_VOLUME_USD).toBe(50_000);
  expect(UNVERIFIED_LARGE_POOL_TVL_MIN_USD).toBe(10_000_000);
  expect(UNVERIFIED_LARGE_POOL_MIN_VOLUME_USD).toBe(10_000);
});

describe("volume sanity guard", () => {
  it("enforces the $50M / $50K global floor even for reserve-verified pools", () => {
    expect(retainedPoolVolumeSanityRejection(50_000_000, 0, { reserveVerified: true })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(50_000_000, null, { reserveVerified: true })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(50_000_001, 49_999, { reserveVerified: true })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(50_000_001, null, { reserveVerified: true })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(50_000_001, 50_000, { reserveVerified: true })).toBeNull();
  });

  it("holds unverified pools >= $10M to >= $10K 24h volume and catches the phantom $90.4M DeDust PEPE-USDT pool", () => {
    // Phantom $90.4M DeDust PEPE-USDT reported with near-zero or missing volume
    expect(retainedPoolVolumeSanityRejection(90_400_000, 0)).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(90_400_000, null, { reserveVerified: false })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(90_400_000, 120, { reserveVerified: false })).toBe("large-pool-low-volume");

    // $10M unverified boundary
    expect(retainedPoolVolumeSanityRejection(9_999_999, 0, { reserveVerified: false })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(10_000_000, null, { reserveVerified: false })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(10_000_000, 9_999, { reserveVerified: false })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(10_000_000, 10_000, { reserveVerified: false })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(25_000_000, 10_000, { reserveVerified: false })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(25_000_000, 9_999, { reserveVerified: false })).toBe("large-pool-low-volume");
  });

  it("produces 0 false positives across quiet reserve-verified pools in the $10M-$50M band", () => {
    const legitimateQuietPools = [
      { label: "quiet-curve-1", tvlUsd: 12_500_000, volume24hUsd: 2_400 },
      { label: "quiet-curve-2", tvlUsd: 18_200_000, volume24hUsd: 0 },
      { label: "quiet-direct-3", tvlUsd: 23_667_525, volume24hUsd: 4_500 },
      { label: "quiet-cg-reviewed-4", tvlUsd: 31_000_000, volume24hUsd: 1_200 },
      { label: "quiet-direct-5", tvlUsd: 42_000_000, volume24hUsd: null },
      { label: "quiet-curve-6", tvlUsd: 49_500_000, volume24hUsd: 8_900 },
    ];
    for (const pool of legitimateQuietPools) {
      expect(
        retainedPoolVolumeSanityRejection(pool.tvlUsd, pool.volume24hUsd, { reserveVerified: true }),
        pool.label,
      ).toBeNull();
      expect(
        retainedPoolVolumeSanityRejection(pool.tvlUsd, pool.volume24hUsd, { reserveVerified: false }),
        `${pool.label} unverified`,
      ).toBe("large-pool-low-volume");
    }
  });

  it("still rejects extreme turnover ratios (>50x TVL) regardless of reserve verification", () => {
    expect(retainedPoolVolumeSanityRejection(100_000, 5_000_001, { reserveVerified: true })).toBe("volume-to-tvl-ratio");
    expect(retainedPoolVolumeSanityRejection(100_000, 5_000_000, { reserveVerified: true })).toBeNull();
  });

  it("applies the updated floors in USD and raw-token preflights", () => {
    expect(passesUsdVolumeSourcePreflight(12_000_000, 5_000)).toBe(false);
    expect(passesUsdVolumeSourcePreflight(12_000_000, 5_000, { reserveVerified: true })).toBe(true);
    expect(passesRawTokenVolumeSourcePreflight(50_000_000, [0, 0])).toBe(true);
    expect(passesRawTokenVolumeSourcePreflight(50_000_001, [49_999, 0])).toBe(false);
    expect(passesRawTokenVolumeSourcePreflight(50_000_001, [50_000, 0])).toBe(true);
  });
});
