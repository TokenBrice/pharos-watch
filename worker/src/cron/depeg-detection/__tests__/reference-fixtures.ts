import type { PegAssetBase } from "@shared/types/price";
import type { RepricingByPeg } from "../../../lib/peg-reference-admission/reference-policy";
import type { FxRateState } from "../../../lib/fx-rate-state";

export function referenceState(rates: Record<string, number>, observedAt: number, repriced = true): FxRateState & { repricingByPeg?: RepricingByPeg } {
  const byPeg = <T>(value: (peg: string) => T): Record<string, T> =>
    Object.fromEntries(Object.keys(rates).map((peg) => [peg, value(peg)]));
  return {
    rates,
    usableSyncAt: observedAt,
    usableAgeSec: 0,
    mode: "live",
    sourceUpdatedAtByPeg: byPeg(() => observedAt),
    sourceModeByPeg: byPeg(() => "live"),
    sourceCadenceByPeg: byPeg(() => "intraday"),
    sourceDateByPeg: {},
    sources: byPeg((peg) => peg === "peggedGOLD" ? "gold-api.com" : "openExchangeRates"),
    sourceLastSuccessAtBySource: {},
    consecutiveFallbackRuns: 0,
    metadataIdentity: "verified",
    repricingByPeg: repriced ? byPeg((peg) => ({ source: peg === "peggedGOLD" ? "gold-api.com" : "openExchangeRates", preCloseUsdPerUnit: rates[peg] * 0.999 })) : undefined,
  };
}

export const tradedPair = { kind: "traded-pair", lineage: { venue: "bitso", pair: "asset-fiat" } } as const;

export const T0 = 1_750_259_200, T0_60 = T0 - 60, T1 = 1_750_260_100, T1_60 = T1 - 60, T2 = 1_780_630_000, T3 = 1_790_231_427;
export const USDT = "usdt-tether", BRZ = "brz-transfero", D = 86_400;
export const usdPeg = { pegRates: { peggedUSD: 1 }, pegRateSources: { peggedUSD: "median" as const }, pegRateCounts: { peggedUSD: 4 } };

export function makeAsset(overrides: Partial<PegAssetBase> = {}): PegAssetBase {
  return { id: USDT, symbol: "USDT", price: 0.98, priceSource: "pyth", priceConfidence: "single-source", priceUpdatedAt: T0_60, pegType: "peggedUSD", circulating: { ethereum: 50_000_000 }, ...overrides };
}

export const makeDexRow = (dex_price_usd: number, overrides = {}) => ({
  dex_price_usd, stablecoin_id: USDT, deviation_from_primary_bps: null, source_pool_count: 2, source_total_tvl: 5_000_000, updated_at: T1_60, aggregateObservedAt: T1_60, ...overrides,
});

export const upAt = (at: number) => ({ priceObservedAt: at, priceUpdatedAt: at, priceObservedAtMode: "upstream" as const });
export const cgDlAsset = (price: number, at: number, extra: Partial<PegAssetBase> = {}) =>
  makeAsset({ price, priceSource: "coingecko+defillama-list", priceConfidence: "high", agreeSources: ["coingecko", "defillama-list"], priceUpdatedAt: at, circulating: { ethereum: 353_000_000 }, ...extra });
export const cgUpAsset = (price: number, at: number, extra: Partial<PegAssetBase> = {}) =>
  makeAsset({ price, priceSource: "coingecko", agreeSources: ["coingecko"], ...upAt(at), ...extra });
export const pool = (price: number, tvlUsd: number, protocol: string, chain = "ethereum", sourceFamily = "cg_onchain", observedAt?: number) =>
  ({ price, tvlUsd, protocol, chain, sourceFamily, ...(observedAt !== undefined ? { observedAt } : {}) });
export const proto = (protocol: string, price: number, tvl = 2_500_000, at = T1_60, sourceFamily = protocol, extra: Record<string, unknown> = {}) =>
  ({ protocol, chain: "ethereum", sourceFamily, price, tvl, observedAt: at, updatedAt: at, ...extra });
export const twoProtos = (p1: number, p2 = p1, tvl = 2_500_000, at = T1_60, second = "uniswap-v3") => [proto("curve", p1, tvl, at), proto(second, p2, tvl, at)];
export const recWin = (now: number) => ({ recovery_first_seen_at: now - 1_000, recovery_last_seen_at: now - 450 });
