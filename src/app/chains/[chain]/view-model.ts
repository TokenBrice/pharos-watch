import type { ChainDetailCoin } from "@shared/types/chains";

function buildCompositionLayout(coins: ChainDetailCoin[]) {
  // The CSS grid owns the columns; above 11 coins the layout keeps 10 and pools the rest.
  const displayCount = coins.length > 11 ? 10 : coins.length;
  const displayCoins = coins.slice(0, displayCount);
  const rest = coins.slice(displayCount);
  const restTotal = rest.reduce((sum, coin) => sum + coin.supplyUsd, 0);

  return { displayCoins, rest, restTotal };
}

function buildBackingTotals(coins: ChainDetailCoin[]) {
  const totals: Record<string, number> = {
    "rwa-backed": 0,
    "crypto-backed": 0,
    other: 0,
  };

  for (const coin of coins) {
    const key = coin.backing && coin.backing in totals ? coin.backing : "other";
    totals[key] += coin.supplyUsd;
  }

  return totals;
}

export interface ChainRouteViewModel {
  coins: ChainDetailCoin[];
  totalUsd: number;
  backingTotals: ReturnType<typeof buildBackingTotals>;
  compositionLayout: ReturnType<typeof buildCompositionLayout>;
}

export function buildChainRouteViewModel(
  coins: ChainDetailCoin[],
  totalUsd: number,
): ChainRouteViewModel {
  return {
    coins,
    totalUsd,
    backingTotals: buildBackingTotals(coins),
    compositionLayout: buildCompositionLayout(coins),
  };
}
