import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { canonicalExitRouteScopedId, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { getGeckoTerminalDiscoveryTarget } from "@shared/lib/dex-deployment-coverage";
import { sleepWithSignal, throwIfAborted } from "../../lib/abort";
import { RATE_LIMITS } from "../../lib/rate-limit";
import { fetchGtTokenPools, getGtPoolType, parseGtPool } from "../../lib/dex-market-primitives/geckoterminal-shared";
import { classifyCgPool } from "../../lib/dex-market-primitives/coingecko-onchain-shared";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { buildChainAddressKey } from "../../lib/dex-liquidity-token-resolution";
import { DISCOVERY_STAGE_TIMEOUT_MS, type CrawlStageContext, toStagedPool } from "./staged-pool";
import type { DexDeploymentProviderCheck } from "./types";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD, isBlockedDexId } from "../../lib/dex-cron-constants";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import { CURVE_CHAINS } from "../dex-liquidity/constants";
import { createPoolPriceCoherenceAdmissionGate } from "../../lib/dex-market-primitives/pool-price-coherence";
import { buildPoolFingerprint } from "../../lib/dex-market-primitives/pool-normalization";
import { exceedsPoolTurnoverLimit } from "../../lib/dex-market-primitives/pool-volume-sanity";

const NATIVE_CURVE_API_CHAINS = new Set<string>(CURVE_CHAINS);

export interface GeckoTerminalPoolsStageDependencies {
  fetchGtTokenPools: typeof fetchGtTokenPools;
  sleepWithSignal: typeof sleepWithSignal;
}

export interface GeckoTerminalPoolsStageResult {
  providerChecks: DexDeploymentProviderCheck[];
}

const defaultGeckoTerminalPoolsStageDependencies: GeckoTerminalPoolsStageDependencies = {
  fetchGtTokenPools,
  sleepWithSignal,
};

interface CrawlGeckoTerminalPoolsStageOptions {
  coinTargets: ContractDeployment[];
  cgPriceObservationTargets: Set<string>;
  context: CrawlStageContext;
  dependencies?: GeckoTerminalPoolsStageDependencies;
}

export async function crawlGeckoTerminalPoolsStage({
  coinTargets,
  cgPriceObservationTargets,
  context,
  dependencies = defaultGeckoTerminalPoolsStageDependencies,
}: CrawlGeckoTerminalPoolsStageOptions): Promise<GeckoTerminalPoolsStageResult> {
  const targets = [];
  const queryKeys = new Set<string>();
  const providerChecks: DexDeploymentProviderCheck[] = [];
  for (const { chain, address } of coinTargets) {
    const target = getGeckoTerminalDiscoveryTarget(chain, address);
    if (!target || cgPriceObservationTargets.has(buildChainAddressKey(chain, address))) continue;
    targets.push({ chain, address, target });
    queryKeys.add(buildChainAddressKey(chain, target.address));
  }

  const coherence = createPoolPriceCoherenceAdmissionGate("dex-discovery", "GT");
  const timeoutMs = DISCOVERY_STAGE_TIMEOUT_MS.geckoTerminal;
  let first = true;
  for (const { chain, address, target } of targets) {
    throwIfAborted(context.signal);
    if (context.timeExceeded()) break;
    if (!first) {
      await dependencies.sleepWithSignal(RATE_LIMITS.GECKO_TERMINAL_MS, context.signal);
      if (context.timeExceeded()) break;
    }
    first = false;
    try {
      const page = await dependencies.fetchGtTokenPools(
        target.address, target.network, context.buildStageSignal(timeoutMs), 0, timeoutMs,
      );
      // Unreadable rows prevent an exhaustive census. Count matched rows before
      // policy filters so rejected pools do not look like provider-empty reads.
      let unreadable = false;
      let providerReturnedRows = 0;
      const queried = canonicalExitRouteScopedId(chain, target.address);
      for (const rawPool of page.rows) {
        let pool;
        try {
          pool = parseGtPool(rawPool, chain);
        } catch {
          unreadable = true;
          continue;
        }
        if (!pool?.dexId.trim() || !Number.isFinite(pool.tvlUsd) || pool.tvlUsd < 0) {
          unreadable = true;
          continue;
        }
        const { baseTokenAddress, quoteTokenAddress, dexId, tvlUsd, volume24hUsd } = pool;
        // Prefer an exact match before another deployment of the same coin.
        const side = baseTokenAddress === queried ? "base" : quoteTokenAddress === queried ? "quote"
          : queryKeys.has(buildChainAddressKey(chain, baseTokenAddress)) ? "base"
          : queryKeys.has(buildChainAddressKey(chain, quoteTokenAddress)) ? "quote" : null;
        if (!side) continue;
        providerReturnedRows++;
        if (tvlUsd < 1_000 || tvlUsd > 1e12 || isBlockedDexId(dexId)) continue;
        if (dexId.startsWith("curve") && NATIVE_CURVE_API_CHAINS.has(chain)) continue;
        if (!coherence.admits(side, pool)) continue;

        const price = side === "base" ? pool.baseTokenPriceUsd : pool.quoteTokenPriceUsd;
        const hasPrice = Number.isFinite(price) && price > 0;
        if (hasPrice && !isPlausibleDexObservationPrice(context.stablecoinId, price, context.references)) continue;
        if (exceedsPoolTurnoverLimit(tvlUsd, volume24hUsd)) continue;
        if (hasPrice && tvlUsd >= DEX_PRICE_OBSERVATION_MIN_TVL_USD) context.hasUsablePoolPrice = true;

        const poolId = canonicalExitRouteScopedKey(chain, pool.poolAddress);
        const fingerprint = buildPoolFingerprint(chain, dexId, [baseTokenAddress, quoteTokenAddress]);
        if (context.hasKnownPool(poolId) || (fingerprint != null && context.hasKnownPool(fingerprint))) continue;
        if (!(volume24hUsd != null && volume24hUsd > 0) && tvlUsd < 10_000) continue;
        context.addPool(toStagedPool(context, {
          poolId, chain, source: "gecko_terminal", protocol: normalizeProtocol(dexId), dexId,
          symbol: pool.poolName, tvlUsd, volume24h: volume24hUsd,
          qualityMultiplier: classifyCgPool(pool, {}).qualityMultiplier, poolType: getGtPoolType(dexId),
          feeTier: null, balanceRatio: null, isStable: null,
          baseToken: baseTokenAddress, quoteToken: quoteTokenAddress, quoteSymbol: null,
          priceUsd: hasPrice ? price : null, lockedLiqPct: null, rawJson: null,
        }));
      }
      providerChecks.push({
        chain, address, provider: "geckoterminal", status: page.complete && !unreadable ? "success" : "degraded",
        paginationComplete: page.complete, providerReturnedRows,
      });
    } catch (err) {
      if (context.signal?.aborted) throw err;
      providerChecks.push({ chain, address, provider: "geckoterminal", status: "failure", retryable: true });
      logWorkerEventArgs("handler", "warn", `[dex-discovery] GT pool crawl error for ${chain}:${target.address}:`, err);
    }
  }
  coherence.flush();
  return { providerChecks };
}
