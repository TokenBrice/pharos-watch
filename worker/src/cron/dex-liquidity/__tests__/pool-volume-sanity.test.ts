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

describe.each(["yields-absent", "direct-only", "replay"] as const)("%s volume sanity guard", (mode) => {
  it("enforces the $50M / $50K global floor even for reserve-verified pools", () => {
    expect(retainedPoolVolumeSanityRejection(50_000_000, 0, { mode, reserveVerified: true })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(50_000_000, null, { mode, reserveVerified: true })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(50_000_001, 49_999, { mode, reserveVerified: true })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(50_000_001, null, { mode, reserveVerified: true })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(50_000_001, 50_000, { mode, reserveVerified: true })).toBeNull();
  });

  it("holds unverified pools >= $10M to >= $10K 24h volume and catches the phantom $90.4M DeDust PEPE-USDT pool", () => {
    // Phantom $90.4M DeDust PEPE-USDT reported with near-zero or missing volume
    expect(retainedPoolVolumeSanityRejection(90_400_000, 0, { mode })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(90_400_000, null, { mode, reserveVerified: false })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(90_400_000, 120, { mode, reserveVerified: false })).toBe("large-pool-low-volume");

    // $10M unverified boundary
    expect(retainedPoolVolumeSanityRejection(9_999_999, 0, { mode, reserveVerified: false })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(10_000_000, null, { mode, reserveVerified: false })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(10_000_000, 9_999, { mode, reserveVerified: false })).toBe("large-pool-low-volume");
    expect(retainedPoolVolumeSanityRejection(10_000_000, 10_000, { mode, reserveVerified: false })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(25_000_000, 10_000, { mode, reserveVerified: false })).toBeNull();
    expect(retainedPoolVolumeSanityRejection(25_000_000, 9_999, { mode, reserveVerified: false })).toBe("large-pool-low-volume");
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
        retainedPoolVolumeSanityRejection(pool.tvlUsd, pool.volume24hUsd, { mode, reserveVerified: true }),
        pool.label,
      ).toBeNull();
      expect(
        retainedPoolVolumeSanityRejection(pool.tvlUsd, pool.volume24hUsd, { mode, reserveVerified: false }),
        `${pool.label} unverified`,
      ).toBe("large-pool-low-volume");
    }
  });

  it("still rejects extreme turnover ratios (>50x TVL) regardless of reserve verification", () => {
    expect(retainedPoolVolumeSanityRejection(100_000, 5_000_001, { mode, reserveVerified: true })).toBe("volume-to-tvl-ratio");
    expect(retainedPoolVolumeSanityRejection(100_000, 5_000_000, { mode, reserveVerified: true })).toBeNull();
  });

  it("applies the updated floors in USD and raw-token preflights", () => {
    expect(passesUsdVolumeSourcePreflight(12_000_000, 5_000, { mode })).toBe(false);
    expect(passesUsdVolumeSourcePreflight(12_000_000, 5_000, { mode, reserveVerified: true })).toBe(true);
    expect(passesRawTokenVolumeSourcePreflight(50_000_000, [0, 0], mode)).toBe(true);
    expect(passesRawTokenVolumeSourcePreflight(50_000_001, [49_999, 0], mode)).toBe(false);
    expect(passesRawTokenVolumeSourcePreflight(50_000_001, [50_000, 0], mode)).toBe(true);
  });
});

it("keeps live full mode and unscoped preflights on v7.75's strict >$100M threshold", () => {
  for (const mode of ["full", undefined] as const) {
    for (const reserveVerified of [true, false]) {
      for (const tvl of [10_000_000, 50_000_001, 100_000_000]) {
        expect(retainedPoolVolumeSanityRejection(tvl, null, { mode, reserveVerified })).toBeNull();
        expect(passesUsdVolumeSourcePreflight(tvl, 0, { mode, reserveVerified })).toBe(true);
        expect(passesRawTokenVolumeSourcePreflight(tvl, null, mode)).toBe(true);
      }
      expect(retainedPoolVolumeSanityRejection(100_000_001, 49_999, { mode, reserveVerified })).toBe("large-pool-low-volume");
      expect(passesUsdVolumeSourcePreflight(100_000_001, 50_000, { mode, reserveVerified })).toBe(true);
      expect(passesRawTokenVolumeSourcePreflight(100_000_001, [49_999], mode)).toBe(false);
    }
  }
});
