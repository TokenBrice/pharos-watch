/**
 * Shared fixture builders for the `sync-stablecoins` test family.
 *
 * Seven suites had each re-authored a local `makeAsset` over the same
 * `PeggedAsset` shape, and two had re-authored `makePrimaryPriceResult`. The
 * bases below carry only the fields every variant agreed on; a suite keeps its
 * own defaults by wrapping these with the deltas it actually asserts on.
 */
import type { MockRoute } from "@shared/test-utils/mock-fetch";
import { mockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import type { PeggedAsset, PrimaryPriceResult } from "../enrich-prices";

/** The identity fields every `PeggedAsset` fixture in this family sets. */
export function makePeggedAsset(overrides: Partial<PeggedAsset> = {}): PeggedAsset {
  return {
    id: "usdt-tether",
    name: "Tether",
    symbol: "USDT",
    pegType: "peggedUSD",
    ...overrides,
  };
}

/** A single-source primary-price result; every field is overridable. */
export function makePrimaryPriceResultFixture(
  overrides: Partial<PrimaryPriceResult> = {},
): PrimaryPriceResult {
  return {
    price: 1,
    source: "coingecko",
    selectedSource: "coingecko",
    confidence: "single-source",
    dlPrice: null,
    cgPrice: 1,
    candidateSources: ["coingecko"],
    agreeSources: ["coingecko"],
    allPrices: { coingecko: 1 },
    observedAt: 1_700_000_000,
    observedAtMode: "upstream",
    ...overrides,
  };
}

export function defaultSyncRoutes(dlData: unknown, cgData: unknown = {}): MockRoute[] {
  return [
    { match: "api.coingecko.com", body: cgData },
    { match: "stablecoins.llama.fi", body: dlData },
    { match: "coins.llama.fi/prices", body: { coins: {} } },
  ];
}

export function makeDlResponse(assetCount: number): { peggedAssets: PeggedAsset[] } {
  return {
    peggedAssets: Array.from({ length: assetCount }, (_, i) => makePeggedAsset({
      id: String(i + 1),
      name: `Stablecoin ${i + 1}`,
      symbol: `SC${i + 1}`,
      geckoId: undefined,
      // Near-par but not the exact reference: an exact-par DefiLlama-only quote
      // is no longer admitted as an observed price (exact-par list guard).
      // Prices are unique per row: a value repeated across the list is a
      // per-response fill default and is rejected as an observation.
      price: 0.9998 + i * 1e-6,
      priceSource: "defillama",
      priceConfidence: "high",
      supplySource: "defillama",
      pegType: "peggedUSD",
      pegMechanism: "fiat-backed",
      circulating: { peggedUSD: 1_000_000 },
      circulatingPrevDay: { peggedUSD: 1_000_000 },
      circulatingPrevWeek: { peggedUSD: 1_000_000 },
      circulatingPrevMonth: { peggedUSD: 1_000_000 },
      chainCirculating: {},
      chains: ["Ethereum"],
    })),
  };
}

export function makeSyncDb(extra: MockTableConfig[] = []) {
  return mockD1([
    ...extra,
    { match: "cache", rows: [] },
    { match: "supply_history", rows: [] },
    { match: "price_cache", rows: [] },
    { match: "circuit", rows: [] },
  ]);
}

export function trackCacheWrites(db: D1Database): Array<{ key: string; value: string }> {
  const writes: Array<{ key: string; value: string }> = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const statement = originalPrepare(sql);
    if (!sql.includes("INSERT INTO cache")) return statement;
    return {
      ...statement,
      bind: (...args: unknown[]) => {
        writes.push({ key: String(args[0] ?? ""), value: String(args[1] ?? "") });
        return statement.bind(...args);
      },
    };
  }) as typeof db.prepare;
  return writes;
}
