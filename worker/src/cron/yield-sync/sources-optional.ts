import { OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { type ChainRpcConfig } from "../../lib/chain-registry";
import { meetsYieldSafetyFloor } from "../../lib/yield-config/policy";
import { fetchZephyrZysSource } from "../../lib/yield-source-adapters/zephyr";
import { runTimedOptionalSource, type YieldPriceMap } from "./optional-source-runtime";
import type { ResolvedYield } from "./types";
import { fetchHiveHbdSavingsSource } from "./sources-optional-hbd";

import {
  fetchHashnoteUsycSource,
  fetchJpmorganJltxxSource,
  fetchReProtocolReusdSource,
} from "./sources-optional-nav";
import { fetchHermeticaStakingSource, fetchMetalXSource } from "./sources-optional-native-p3";
import {
  ENOSYS_SP_CONFIG,
  fetchBprotocolLqtyOnlySource,
  fetchCurveScrvusdCurrentRateSource,
  fetchIdleCdoFalconxSource,
  fetchLidoEarnUsdSource,
  fetchLiquityV2StabilityPoolSource,
  fetchMonetrixSusdmSource,
  LIQUITY_V2_SP_CONFIG,
} from "./sources-optional-onchain";
import { fetchMorphoNetVaultSource } from "./sources-morpho-rest";
import { fetchYearnYboldSource } from "./sources-yearn-beefy";
export interface TrackedOptionalSourceContext {
  db: D1Database;
  startSec: number;
  signal?: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
  prices?: YieldPriceMap;
  safetyScore?: number;
  coingeckoApiKey?: string | null;
  /** B15 — forwarded to `runTimedOptionalSource` so a swallowed failure reaches run metadata. */
  onOutcome?: (outcome: { label: string; outcome: "failed" | "timeout" }) => void;
}

interface TrackedOptionalSourceEntry {
  stablecoinId: string;
  sourceKey: string;
  /**
   * B15 — set only when the entry's coin is deliberately not in
   * `ACTIVE_YIELD_BEARING_STABLECOINS`, so the registry cannot silently strand a
   * source behind a coin that will never be iterated. Absent means "must be active".
   */
  intendedDormant?: string;
  run: (context: TrackedOptionalSourceContext) => Promise<ResolvedYield | null>;
}

const OPTIONAL_SOURCE_READERS = {
  jltxx: (signal) => fetchJpmorganJltxxSource(OPTIONAL_YIELD_SOURCES.jltxx, signal),
  hbd: (signal) => fetchHiveHbdSavingsSource(OPTIONAL_YIELD_SOURCES.hbd, signal),
  earnusd: (signal, context) => fetchLidoEarnUsdSource(context.startSec, signal, context.chainRpcs, context.prices, context.db),
  falconx: (signal, context) => fetchIdleCdoFalconxSource(context.startSec, signal, context.chainRpcs, context.prices, context.db),
  scrvusd: (signal, context) => fetchCurveScrvusdCurrentRateSource(context.startSec, signal, context.chainRpcs, context.prices),
  lusd: (signal, context) => fetchBprotocolLqtyOnlySource(context.startSec, signal, context.chainRpcs, context.coingeckoApiKey, context.prices),
  bold: (signal, context) => fetchLiquityV2StabilityPoolSource(context.startSec, LIQUITY_V2_SP_CONFIG, signal, context.chainRpcs, context.prices),
  enosys: (signal, context) => (
    meetsYieldSafetyFloor(context.safetyScore)
      ? fetchLiquityV2StabilityPoolSource(context.startSec, ENOSYS_SP_CONFIG, signal, context.chainRpcs, context.prices)
      : Promise.resolve(null)
  ),
  hermetica: (signal, context) => (
    meetsYieldSafetyFloor(context.safetyScore)
      ? fetchHermeticaStakingSource(context.startSec, signal, context.prices, context.safetyScore, context.db)
      : Promise.resolve(null)
  ),
  monetrix: (signal, context) => (
    meetsYieldSafetyFloor(context.safetyScore)
      ? fetchMonetrixSusdmSource(context.startSec, signal, context.prices, context.safetyScore, context.db)
      : Promise.resolve(null)
  ),
  metalX: (signal, context) => fetchMetalXSource(context.startSec, signal, context.prices, context.safetyScore),
  ybold: (signal) => fetchYearnYboldSource(signal),
  gtusdcMorpho: (signal, context) => fetchMorphoNetVaultSource(OPTIONAL_YIELD_SOURCES.gtusdcMorpho, context.startSec, signal, context.db),
  bbqusdcMorpho: (signal, context) => fetchMorphoNetVaultSource(OPTIONAL_YIELD_SOURCES.bbqusdcMorpho, context.startSec, signal, context.db),
  hashnote: (signal) => fetchHashnoteUsycSource(signal),
  re: (signal) => fetchReProtocolReusdSource(signal),
  zephyr: (signal) => fetchZephyrZysSource(signal),
} satisfies Record<keyof typeof OPTIONAL_YIELD_SOURCES,
  (signal: AbortSignal, context: TrackedOptionalSourceContext) => Promise<ResolvedYield | null>>;

const orderedSources = Object.entries(OPTIONAL_YIELD_SOURCES)
  .map(([key, source]) => ({ ...source, key: key as keyof typeof OPTIONAL_YIELD_SOURCES }))
  .sort((a, b) => a.dispatchOrder - b.dispatchOrder);

function attachOptionalSource(source: typeof orderedSources[number]): TrackedOptionalSourceEntry {
  return {
    stablecoinId: source.stablecoinId,
    sourceKey: source.sourceKey,
    intendedDormant: undefined,
    run: (context) => runTimedOptionalSource<ResolvedYield | null>(
      source.timeoutLabel,
      context.signal,
      (signal) => OPTIONAL_SOURCE_READERS[source.key](signal, context),
      null,
      context.onOutcome,
    ),
  };
}

export const TRACKED_OPTIONAL_SOURCE_REGISTRY = orderedSources
  .filter((source) => !source.standalone).map(attachOptionalSource);

export const TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID = new Map<string, TrackedOptionalSourceEntry[]>();
for (const entry of TRACKED_OPTIONAL_SOURCE_REGISTRY) {
  const list = TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID.get(entry.stablecoinId) ?? [];
  list.push(entry);
  TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID.set(entry.stablecoinId, list);
}

export const STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY: readonly TrackedOptionalSourceEntry[] = orderedSources
  .filter((source) => source.standalone).map(attachOptionalSource);
