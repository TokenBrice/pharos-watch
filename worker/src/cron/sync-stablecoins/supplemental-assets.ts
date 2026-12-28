import type { PriceCacheEntry } from "../../lib/price-cache";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { fetchTextWithRetry } from "../../lib/fetch-retry";
import { CIRCUIT_SOURCE, USER_AGENT } from "../../lib/constants";
import { cgHeaders, cgSimplePricePath, cgUrl } from "../../lib/coingecko";
import { throwIfAborted } from "../../lib/abort";
import { recordOutcomeSafe, shouldAttemptFetch } from "../../lib/circuit-breaker";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { DwellirNativeCapability } from "../../lib/dwellir-native";
import type { PeggedAsset } from "./enrich-prices";
import type { OnchainPartitionSummary } from "@shared/types/status/cron";
import { readRecord } from "@shared/lib/type-guards";
import { FIAT_CG_METAS, FIAT_CG_NAV_PARENT_METAS, fetchFiatCoinGeckoTokens } from "./supplemental-assets/fiat-cg";
import { fetchGoldTokens } from "./supplemental-assets/gold";
import { fetchSilverTokens } from "./supplemental-assets/silver";
import type { CuratedSupplyReader } from "./fallback-intake";

export type { CoinGeckoMcapData } from "./supplemental-assets/shared";
export {
  getSupplementalDefiLlamaContractPriceKey,
  resolveLowVolumeCoinGeckoPrice,
  resolveSupplementalContractPrice,
  resolveSupplementalPrice,
} from "./supplemental-assets/shared";
export {
  computeExcludedBalanceAdjustedSupplyRaw,
} from "./supplemental-assets/onchain-supply";

import type { CoinGeckoMcapData, CommodityValuationEvidence } from "./supplemental-assets/shared";

const COMMODITY_TOKENS = WORKER_ACTIVE_STABLECOINS.filter(
  (stablecoin) => stablecoin.flags.pegCurrency === "GOLD" || stablecoin.flags.pegCurrency === "SILVER",
);

const SUPPLY_GECKO_IDS = [
  // Protocol-backed commodity tokens still need CoinGecko spot + mcap fallback
  // when DefiLlama omits their `coins.llama.fi` price or protocol mcap.
  ...COMMODITY_TOKENS.map((token) => token.geckoId).filter(Boolean),
  ...FIAT_CG_METAS.map((token) => token.geckoId).filter(Boolean),
];
// Same-run NAV parent quotes for fiat-cg vault supply valuation (K-033).
export const NAV_PARENT_ONLY_GECKO_IDS: ReadonlySet<string> = new Set(FIAT_CG_NAV_PARENT_METAS
  .map((parent) => parent.geckoId!).filter((geckoId) => !SUPPLY_GECKO_IDS.includes(geckoId)));

export async function fetchCoinGeckoMarketData(db: D1Database, signal?: AbortSignal, coingeckoApiKey?: string | null): Promise<CoinGeckoMcapData> {
  const ids = [...SUPPLY_GECKO_IDS, ...NAV_PARENT_ONLY_GECKO_IDS].join(",");

  if (!ids) return {};
  throwIfAborted(signal);

  const cgAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.CG_MCAP);
  if (!cgAllowed) {
    logWorkerEventArgs("handler", "warn", "[sync-stablecoins] CoinGecko market-cap circuit open — skipping supplemental mcap fetch");
    return {};
  }

  const result = await fetchTextWithRetry(
    cgUrl(cgSimplePricePath(`ids=${ids}&vs_currencies=usd&include_market_cap=true&include_last_updated_at=true`), coingeckoApiKey ?? null),
    {
      headers: cgHeaders({ Accept: "application/json", "User-Agent": USER_AGENT }, coingeckoApiKey ?? null),
      signal,
    },
    2,
    { returnFinalResponse: true },
  );

  if (!result?.response.ok) {
    logWorkerEventArgs("handler", "error", `[sync-stablecoins] CoinGecko batch mcap fetch failed: ${result?.response.status ?? "no response"}`);
    await recordOutcomeSafe(db, CIRCUIT_SOURCE.CG_MCAP, false);
    return {};
  }

  try {
    const data = readRecord(JSON.parse(result.body));
    if (!data) {
      logWorkerEventArgs("handler", "error", "[sync-stablecoins] CoinGecko batch mcap payload is not an object");
      await recordOutcomeSafe(db, CIRCUIT_SOURCE.CG_MCAP, false);
      return {};
    }
    await recordOutcomeSafe(db, CIRCUIT_SOURCE.CG_MCAP, true);
    return data as CoinGeckoMcapData;
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("handler", "error", "[sync-stablecoins] CoinGecko batch mcap payload parse failed:", err);
    await recordOutcomeSafe(db, CIRCUIT_SOURCE.CG_MCAP, false);
    return {};
  }
}

export async function fetchSupplementalTrackedTokens(
  cgData: CoinGeckoMcapData,
  signal?: AbortSignal,
  coingeckoApiKey?: string | null,
  chainRpcs?: Map<string, ChainRpcConfig>,
  fxFallbackRates?: Record<string, number>,
  db?: D1Database,
  previousAssetsById?: ReadonlyMap<string, PeggedAsset>,
  dwellirNative?: DwellirNativeCapability,
  reportPartitionSummary?: (summary: OnchainPartitionSummary) => void,
  syncStartSec?: number,
  replayPriceCache?: Map<string, PriceCacheEntry> | null,
  commodityValuationEvidence?: CommodityValuationEvidence,
  partitionStageGate?: Promise<void>,
  ...runSupplyReader: [CuratedSupplyReader?]
): Promise<{
  goldTokens: PeggedAsset[];
  silverTokens: PeggedAsset[];
  fiatCgTokens: PeggedAsset[];
}> {
  throwIfAborted(signal);
  // Keep supplemental families serial. This path overlaps with the main
  // DefiLlama stablecoins fetch, so gold's batched protocol reads, silver's CG
  // pair, and fiat-cg's on-chain fallbacks must not stack in one trigger.
  // `partitionStageGate` holds fiat-cg's four-read partition stage until the
  // overlapping DefiLlama read settles.
  const goldTokens = await fetchGoldTokens(cgData, signal, db, chainRpcs, dwellirNative, commodityValuationEvidence, previousAssetsById);
  const silverTokens = await fetchSilverTokens(cgData, signal, coingeckoApiKey, db, chainRpcs, dwellirNative, commodityValuationEvidence);
  const fiatCgTokens = await fetchFiatCoinGeckoTokens(cgData, signal, chainRpcs, fxFallbackRates, db, previousAssetsById, dwellirNative, reportPartitionSummary, syncStartSec, replayPriceCache, partitionStageGate, commodityValuationEvidence?.validationReferences, ...runSupplyReader);

  return { goldTokens, silverTokens, fiatCgTokens };
}
