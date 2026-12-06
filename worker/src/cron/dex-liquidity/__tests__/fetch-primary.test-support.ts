import { canonicalExitRouteAssetKey, canonicalExitRouteChain } from "@shared/types/exit-route-identity";

export function buildChainAddressToId(addressToId: Map<string, string>, chains: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const chain of chains) {
    for (const [address, stablecoinId] of addressToId) {
      result.set(canonicalExitRouteAssetKey(chain, address), stablecoinId);
    }
  }
  return result;
}

export function buildSymbolToChainScopedIds(
  symbolToIds: Map<string, string[]>,
  chains: string[],
): Map<string, Map<string, string[]>> {
  const result = new Map<string, Map<string, string[]>>();
  for (const [symbol, ids] of symbolToIds) {
    const scoped = new Map<string, string[]>();
    for (const chain of chains) {
      scoped.set(canonicalExitRouteChain(chain), [...ids]);
    }
    result.set(symbol.trim().toUpperCase(), scoped);
  }
  return result;
}

export function makeApiPool(address: string, coins: Array<{ symbol: string; address: unknown }>, usdTotal = 200_000) {
  return {
    address,
    name: coins.map((coin) => coin.symbol).join("/"),
    amplificationCoefficient: "1000",
    coins: coins.map((coin) => ({ ...coin, poolBalance: "100000000000", usdPrice: 1, decimals: "6" })),
    usdTotal,
    isMetaPool: false,
    assetTypeName: "USD",
    totalSupply: 0,
    registryId: "factory-stable-ng",
    isBroken: false,
    virtualPrice: "1",
    creationTs: 123,
    basePoolAddress: null,
    gaugeCrvApy: null,
  };
}
