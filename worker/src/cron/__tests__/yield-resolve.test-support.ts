import type { DlPool } from "../yield-sync/types";

export function makeDlYieldPool(
  overrides: Partial<DlPool> = {},
): DlPool {
  return {
    pool: "pool-sdai-native",
    chain: "Ethereum",
    project: "maker",
    symbol: "sDAI",
    tvlUsd: 2_000_000_000,
    apy: 5,
    apyBase: 5,
    apyReward: null,
    apyMean30d: 5,
    stablecoin: true,
    exposure: "single",
    underlyingTokens: null,
    ...overrides,
  };
}

/** Full provider envelope with unrelated rows for direct-feed tests. */
export function completeDlYieldFeed(rows: unknown[]) {
  return [...rows, ...Array.from({ length: 1_000 - rows.length }, (_, i) =>
    makeDlYieldPool({ pool: `irrelevant-${i}`, stablecoin: false, symbol: "ETH-BTC", exposure: "multi" }))];
}
