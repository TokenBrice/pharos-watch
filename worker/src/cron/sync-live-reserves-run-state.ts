import type { ConfiguredCoin } from "./sync-live-reserves-shared";

export function selectConfiguredCoinRunQueue(
  configuredCoins: readonly ConfiguredCoin[],
  nextStablecoinId: string | null,
): ConfiguredCoin[] {
  if (!nextStablecoinId) return [...configuredCoins];

  const cursorIndex = configuredCoins.findIndex((coin) => coin.id === nextStablecoinId);
  if (cursorIndex < 0) return [...configuredCoins];

  return configuredCoins.slice(cursorIndex);
}
