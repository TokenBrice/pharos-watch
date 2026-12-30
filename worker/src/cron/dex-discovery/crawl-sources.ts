import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isScrollPublicObservationUnavailable } from "@shared/lib/chains/public-observation-cutoff";
import { canonicalExitRouteAssetKey, canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { crawlCoinGeckoPoolsStage } from "./crawl-coingecko-pools";
import type { CgPoolValuer } from "./coingecko-pool-value";
import { crawlGeckoTerminalPoolsStage } from "./crawl-geckoterminal-pools";
import {
  createDexScreenerDiscoveryRunState,
  crawlDexScreenerPoolsStage,
  finalizeDexScreenerDiscoveryRun,
  type DexScreenerDiscoveryRunState,
} from "./crawl-dexscreener-pools";
import { crawlCoinGeckoTickersStage } from "./crawl-coingecko-tickers";
import { crawlCurvePoolsStage, type CurveCensusRunCache } from "./crawl-curve-pools";
import { crawlHorizonPoolsStage } from "./crawl-horizon-pools";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import { crawlSorobanPoolsStage } from "./crawl-soroban-pools";
import { crawlTezosPoolsStage } from "./crawl-tezos-pools";
import { crawlCosmosPoolsStage } from "./crawl-cosmos-pools";
import { crawlSundaeSwapPoolsStage, type SundaeSwapAdaUsdLoader } from "./crawl-sundaeswap-pools";
import { createCrawlStageContext } from "./staged-pool";
import type { DexDeploymentProviderCheck, StagedPool } from "./types";
import { classifyDexDeploymentOutcomes, type DexDeploymentOutcomeWrite } from "./deployment-outcomes";
import {
  DEX_DISCOVERY_PROVIDER_REGISTRY,
  getDexDiscoveryProviders,
  type DexDiscoveryCrawlerLeafId,
} from "@shared/lib/dex-deployment-coverage";

export interface CrawlResult {
  pools: StagedPool[];
  unresolvedChains: string[];
  deploymentOutcomes: DexDeploymentOutcomeWrite[];
  /** Deployments a provider stage actually queried, keyed like the census rows. */
  checkedDeploymentKeys: string[];
}

function checkedDeploymentKeys(providerChecks: readonly DexDeploymentProviderCheck[]): string[] {
  return [
    ...new Set(providerChecks.map((check) => canonicalExitRouteAssetKey(check.chain, check.address))),
  ];
}

/**
 * A successful provider check is the completion signal for a direct pool
 * query. It intentionally includes a completed-empty response, while price
 * observations and failed/degraded responses do not suppress the next pool
 * provider. The key is the same chain-scoped identity used by the census.
 */
function completedPoolQueryKeys(
  providerChecks: readonly DexDeploymentProviderCheck[],
  providers: readonly DexDeploymentProviderCheck["provider"][],
): Set<string> {
  const providerSet = new Set(providers);
  return new Set(
    providerChecks
      .filter((check) => check.status === "success" && check.paginationComplete === true && providerSet.has(check.provider))
      .map((check) => canonicalExitRouteAssetKey(check.chain, check.address)),
  );
}

function selectDexScreenerFallbackTargets(
  coinTargets: readonly ContractDeployment[],
  providerChecks: readonly DexDeploymentProviderCheck[],
): Array<readonly [string, string]> {
  const completedEarlierQueries = completedPoolQueryKeys(providerChecks, ["coingecko", "geckoterminal"]);
  return coinTargets
    .filter(({ chain, address }) => {
      if (!getDexDiscoveryProviders(chain, address).includes("dexscreener")) return false;
      return !completedEarlierQueries.has(canonicalExitRouteAssetKey(chain, address));
    })
    .map(({ chain, address }) => [chain, address] as const);
}

export async function crawlCoin(
  db: D1Database,
  stablecoinId: string,
  requestedTargets: ContractDeployment[],
  cgApiKey: string | null,
  knownPoolIds: Set<string>,
  signal?: AbortSignal,
  deadlineMs?: number,
  references?: PriceValidationReferences,
  sharedDexScreenerRunState?: DexScreenerDiscoveryRunState,
  onProviderStage?: (provider: DexDiscoveryCrawlerLeafId | "cg-tickers") => Promise<void>,
  loadMarketPrices?: () => Promise<DexValuationPrices | undefined>,
  loadAdaUsdReference?: SundaeSwapAdaUsdLoader,
  curveCensusCache?: CurveCensusRunCache,
  valuePools?: CgPoolValuer,
): Promise<CrawlResult> {
  const dexScreenerRunState = sharedDexScreenerRunState ?? createDexScreenerDiscoveryRunState();
  const finalizeOwnRun = async (result: CrawlResult): Promise<CrawlResult> => {
    if (!sharedDexScreenerRunState) {
      await finalizeDexScreenerDiscoveryRun(db, dexScreenerRunState);
    }
    return result;
  };
  const pools: StagedPool[] = [];
  const providerChecks: DexDeploymentProviderCheck[] = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const coinTargets = isScrollPublicObservationUnavailable(nowSec)
    ? requestedTargets.filter(({ chain }) => canonicalExitRouteChain(chain) !== "scroll")
    : requestedTargets;
  if (coinTargets.length === 0 && requestedTargets.length > 0) {
    return await finalizeOwnRun({
      pools, unresolvedChains: [], checkedDeploymentKeys: [],
      deploymentOutcomes: classifyDexDeploymentOutcomes({ stablecoinId, deployments: requestedTargets, pools, providerChecks, nowSec }),
    });
  }
  const stablecoinMeta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  const context = createCrawlStageContext({
    stablecoinId,
    knownPoolIds,
    nowSec,
    pools,
    signal,
    deadlineMs,
    references,
  });

  type ProviderStageResult = {
    providerChecks: DexDeploymentProviderCheck[];
    stoppedEarly?: boolean;
    unresolvedChains?: string[];
  };
  const providerLeaves: Record<DexDiscoveryCrawlerLeafId, () => Promise<ProviderStageResult>> = {
    coingecko: () => crawlCoinGeckoPoolsStage({ db, coinTargets, cgApiKey, context, valuePools }),
    geckoterminal: () => crawlGeckoTerminalPoolsStage({
      coinTargets,
      // Only a completed CoinGecko pool query may suppress GeckoTerminal.
      cgPriceObservationTargets: completedPoolQueryKeys(providerChecks, ["coingecko"]),
      context,
    }),
    dexscreener: () => crawlDexScreenerPoolsStage({
      db,
      targets: selectDexScreenerFallbackTargets(coinTargets, providerChecks),
      context,
      runState: dexScreenerRunState,
    }),
    curve: () => crawlCurvePoolsStage({ db, coinTargets, context, censusCache: curveCensusCache }),
    horizon: async () => crawlHorizonPoolsStage({
      db, coinTargets, context,
      trackedStablecoinPrices: coinTargets.some((target) => target.chain === "stellar") ? await loadMarketPrices?.() : undefined,
    }),
    aquarius: () => crawlSorobanPoolsStage({ coinTargets, context }),
    tezos: () => crawlTezosPoolsStage({ coinTargets, context }),
    cosmos: () => crawlCosmosPoolsStage({ coinTargets, context }),
    sundaeswap: () => crawlSundaeSwapPoolsStage({ db, coinTargets, context, loadAdaUsdReference }),
  };
  const executionLeaves = [...new Set(
    DEX_DISCOVERY_PROVIDER_REGISTRY
      .filter((provider) => provider.lifecycle === "active")
      .sort((left, right) => left.executionOrder - right.executionOrder)
      .flatMap((provider) => provider.crawlerLeaf ? [provider.crawlerLeaf] : []),
  )];
  let unresolvedChains: string[] = [];
  for (const leaf of executionLeaves) {
    if (onProviderStage && DEX_DISCOVERY_PROVIDER_REGISTRY.some((provider) =>
      provider.lifecycle === "active" && provider.crawlerLeaf === leaf &&
      coinTargets.some((target) => provider.supports(target.chain, target.address)))) {
      await onProviderStage(leaf);
    }
    const stage = await providerLeaves[leaf]();
    providerChecks.push(...stage.providerChecks);
    if (stage.unresolvedChains) unresolvedChains = stage.unresolvedChains;
    if (stage.stoppedEarly) break;
    if (leaf === "dexscreener") {
      if ((pools.length === 0 || !context.hasUsablePoolPrice) && stablecoinMeta?.geckoId && !context.timeExceeded()) {
        await onProviderStage?.("cg-tickers");
      }
      await crawlCoinGeckoTickersStage({
        cgApiKey,
        geckoId: stablecoinMeta?.geckoId,
        symbol: stablecoinMeta?.symbol,
        shouldRun: pools.length === 0 || !context.hasUsablePoolPrice,
        context,
      });
    }
  }

  return await finalizeOwnRun({
    pools,
    unresolvedChains,
    deploymentOutcomes: classifyDexDeploymentOutcomes({
      stablecoinId,
      deployments: requestedTargets,
      pools,
      providerChecks,
      nowSec,
    }),
    checkedDeploymentKeys: checkedDeploymentKeys(providerChecks),
  });
}
