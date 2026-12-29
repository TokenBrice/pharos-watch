import type { WorkerRuntimeStablecoinMeta } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { PublicCoinIdentity } from "@shared/types/public-coin-identity";

export function publicCoinIdentity(meta: WorkerRuntimeStablecoinMeta): PublicCoinIdentity {
  return {
    id: meta.id,
    symbol: meta.symbol,
    name: meta.name,
    status: meta.status ?? "active",
    pegCurrency: meta.pegCurrency,
    governance: meta.governance,
    backing: meta.flags.backing ?? null,
    navToken: meta.flags.navToken === true,
    yieldBearing: meta.flags.yieldBearing === true,
  };
}
