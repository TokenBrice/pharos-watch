import { afterEach, describe, expect, it, vi } from "vitest";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import type { AaveV3RateTarget } from "../yield-sync/sources-aave-v3";

vi.mock("../../lib/yield-config/family-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/yield-config/family-registry")>();
  return {
    ...actual,
    COMPOUND_V3_COMETS: [],
  };
});

vi.mock("../yield-sync/optional-source-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/optional-source-runtime")>();
  const { emptyRpcTelemetry } = await import("./yield-cache.test-support");
  return {
    ...actual,
    createOptionalRpcFamilyTelemetry: (targetCount: number) => ({ ...emptyRpcTelemetry(), targetCount }),
  };
});

vi.mock("../yield-sync/sources-compound-v3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-compound-v3")>();
  const { emptyRpcTelemetry } = await import("./yield-cache.test-support");
  return {
    ...actual,
    fetchCompoundV3SupplyRates: async () => ({ results: [], telemetry: emptyRpcTelemetry() }),
  };
});

vi.mock("../yield-sync/sources-aave-v3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-aave-v3")>();
  const { emptyRpcTelemetry } = await import("./yield-cache.test-support");
  return {
    ...actual,
    fetchAaveV3SupplyRates: vi.fn(async (targets: AaveV3RateTarget[]) => ({
      results: targets.map((target) => ({ ...target, sourceObservedAt: Date.now() / 1000 - 10, apy: 4, sourceTvlUsd: 100_000_000 })),
      telemetry: { ...emptyRpcTelemetry(), targetCount: targets.length, attemptedCount: targets.length,
        resolvedTargetCount: targets.length, emittedCount: targets.length },
    })),
  };
});

vi.mock("../yield-sync/sources-morpho-vaults", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-morpho-vaults")>();
  const { healthyFamilyFetch } = await import("./yield-cache.test-support");
  return {
    ...actual,
    fetchMorphoVaultSources: async () => healthyFamilyFetch(),
  };
});

vi.mock("../yield-sync/sources-pendle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-pendle")>();
  const { healthyFamilyFetch } = await import("./yield-cache.test-support");
  return {
    ...actual,
    fetchPendleMarketSources: async () => healthyFamilyFetch(),
  };
});

vi.mock("../yield-sync/sources-yearn-beefy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-yearn-beefy")>();
  const { healthyFamilyFetch } = await import("./yield-cache.test-support");
  return {
    ...actual,
    fetchYearnKongSources: async () => healthyFamilyFetch(),
    fetchBeefySources: async () => healthyFamilyFetch(),
  };
});

vi.mock("../yield-sync/sources-optional-royco", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-optional-royco")>();

  return {
    ...actual,
    fetchRoycoDawnSources: async () => ({ candidates: [], degraded: false }),
  };
});
vi.mock("../../lib/db-cache", () => ({
  getCaches: vi.fn(async () => new Map()),
  getCache: vi.fn(),
  setCache: vi.fn(async () => undefined),
  setCacheIfNewer: vi.fn(async () => ({ written: true, skippedBecauseNewer: false })),
}));

import { getCache, setCacheIfNewer } from "../../lib/db-cache";
import { fetchAaveV3SupplyRates } from "../yield-sync/sources-aave-v3";
import { syncYieldSupplemental } from "../sync-yield-supplemental";
import type { ResolvedYieldCandidate } from "../yield-sync/types";

describe("Aave full Multicall3 inventory snapshots", () => {
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  it("refreshes the full Aave V3, SparkLend, and HyperLend inventory every run without stale rotating windows", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-27T12:25:00Z") / 1000;
    const snapshots: ResolvedYieldCandidate[][] = [];
    for (const time of [now, now + 4 * 3600]) {
      vi.setSystemTime(time * 1000);
      vi.mocked(getCache).mockResolvedValue({
        value: JSON.stringify({ peggedAssets: [
          { id: "usdc-circle", symbol: "USDC", price: 0.98, priceSource: "coingecko",
            priceObservedAt: time - 60, priceObservedAtMode: "upstream" },
          { id: "usde-ethena", symbol: "USDe", price: 1.0, priceSource: "coingecko",
            priceObservedAt: time - 60, priceObservedAtMode: "upstream" },
        ] }),
        updatedAt: time,
      });
      await syncYieldSupplemental({} as D1Database, undefined, new Map());
      const targets = vi.mocked(fetchAaveV3SupplyRates).mock.calls.slice(-1)[0]![0];
      const usdcTargets = targets.filter((target) => target.stablecoinId === "usdc-circle");
      expect(usdcTargets.length).toBeGreaterThan(0);
      expect(usdcTargets.every((target) => target.usdPriceEvidence?.price === 0.98 &&
        target.usdPriceEvidence.priceObservedAt === time - 60)).toBe(true);
      expect(targets.some((target) => target.poolVenue?.venueProtocol === "sparklend")).toBe(true);
      expect(targets.some((target) => target.poolVenue?.venueProtocol === "hyperlend-pooled")).toBe(true);
      const calls = vi.mocked(setCacheIfNewer).mock.calls.filter((call) => call[1] === "yield:supplemental-sources:v1:aaveV3");
      const snapshot = JSON.parse(String(calls[calls.length - 1]?.[2])) as { data: ResolvedYieldCandidate[] };
      snapshots.push(snapshot.data);
      expect(snapshot.data.length).toBe(targets.length);
      const coreReserves = [
        { stablecoinId: "usdc-circle", chain: "ethereum", assetAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
        { stablecoinId: "usdt-tether", chain: "arbitrum", assetAddress: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9" },
        { stablecoinId: "usdc-circle", chain: "base", assetAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
      ] as const;
      for (const pin of coreReserves) {
        expect(snapshot.data.find((row) => row.stablecoinId === pin.stablecoinId && row.chain === pin.chain && row.yield.sourceKey.startsWith("aave-v3-onchain:"))?.yield)
          .toMatchObject({ sourceKey: `aave-v3-onchain:${pin.chain}:${pin.assetAddress}`, sourceObservedAt: time - 10 });
      }
      expect(snapshot.data.some((row) => row.yield.sourceKey.startsWith("sparklend-onchain:ethereum:") && row.yield.venueProtocol === "sparklend")).toBe(true);
      expect(snapshot.data.some((row) => row.yield.sourceKey.startsWith("hyperlend-onchain:hyperevm:") && row.yield.venueProtocol === "hyperlend-pooled")).toBe(true);
    }
    const [first, second] = snapshots;
    const secondKeys = new Set(second!.map((row) => row.yield.sourceKey));
    const departed = first!.filter((row) => !secondKeys.has(row.yield.sourceKey));
    expect(departed).toHaveLength(0);
    expect(second!.every((row) => row.yield.sourceObservedAt === now + 4 * 3600 - 10)).toBe(true);
  });

  it("uses the inclusive producer-generation budget independently of the quote clock", async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000;
    vi.setSystemTime(now * 1000);
    for (const age of [STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC, STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC + 1, -1]) {
      vi.mocked(getCache).mockResolvedValue({
        value: JSON.stringify({ peggedAssets: [
          { id: "usdc-circle", symbol: "USDC", price: 1.2, priceSource: "coingecko", priceObservedAt: now },
        ] }),
        updatedAt: now - age,
      });
      await syncYieldSupplemental({} as D1Database, undefined, new Map());
      const targets = vi.mocked(fetchAaveV3SupplyRates).mock.calls.slice(-1)[0]![0];
      expect(targets.some((target) => target.usdPriceEvidence?.price === 1.2))
        .toBe(age === STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC);
      if (age !== STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC) {
        expect(targets.every((target) => target.usdPriceEvidence === undefined)).toBe(true);
      }
    }
  });
});
