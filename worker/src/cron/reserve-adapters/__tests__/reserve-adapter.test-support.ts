/** Registry integration harness. Unit tests can import adapter-network directly. */
import { TRACKED_SOURCE_COINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveAdapterKey, LiveReservesConfig } from "@shared/types/live-reserves";
import { getReserveAdapter } from "../index";
import { runAdapterWithDefinition, type AdapterRun, type RunAdapterOptions } from "./adapter-network.test-support";

export * from "./adapter-network.test-support";

/** Every catalog coin bound to the adapter, in catalog order. */
export function adapterCoins(adapterKey: LiveReserveAdapterKey): StablecoinMeta[] {
  return TRACKED_SOURCE_COINS.filter((coin) => coin.liveReservesConfig?.adapter === adapterKey);
}

export function resolveAdapterCoin(
  adapterKey: LiveReserveAdapterKey,
  coinId?: string,
): { coin: StablecoinMeta; config: LiveReservesConfig } {
  const bound = adapterCoins(adapterKey);
  const coin = coinId ? bound.find(candidate => candidate.id === coinId) : bound[0];
  if (!coin?.liveReservesConfig) {
    throw new Error(`runAdapter: ${adapterKey} has no catalog coin ${coinId ?? ""}`);
  }
  return { coin, config: coin.liveReservesConfig };
}

/** Bind a catalog coin and observation clock while giving every run its own network. */
export function adapterFixture(
  adapter: LiveReserveAdapterKey, coin: string | StablecoinMeta | (() => StablecoinMeta), nowSec?: number,
) {
  return (network: NonNullable<RunAdapterOptions["network"]>, options: Omit<RunAdapterOptions, "network"> = {}) =>
    runAdapter(adapter, typeof coin === "function" ? coin() : coin, { nowSec, ...options, network });
}

export async function runAdapter(
  adapterKey: LiveReserveAdapterKey,
  coinRef?: string | StablecoinMeta,
  options: RunAdapterOptions = {},
): Promise<AdapterRun> {
  const adapter = getReserveAdapter(adapterKey);
  if (!adapter) throw new Error(`runAdapter: unknown adapter ${adapterKey}`);
  const coin = typeof coinRef === "object" ? coinRef : resolveAdapterCoin(adapterKey, coinRef).coin;
  return runAdapterWithDefinition(adapter, coin, options);
}
