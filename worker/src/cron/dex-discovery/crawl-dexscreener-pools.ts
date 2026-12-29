import { exceedsPoolTurnoverLimit } from "../../lib/dex-market-primitives/pool-volume-sanity";
import { isBlockedDexId } from "../../lib/dex-cron-constants";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { canonicalExitRouteScopedId, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { throwIfAborted } from "../../lib/abort";
import { shouldAttemptFetch, recordOutcome, settleHalfOpenNeutral, type CircuitOutcomeDecision } from "../../lib/circuit-breaker";
import { DS_CHAIN_MAP } from "../../lib/chain-registry";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { dsRateLimit, fetchDsTokenPairsWithStatus, getDsTrackedTokenPriceUsd, type DsPair } from "../../lib/dexscreener";
import { logWorkerEvent } from "../../lib/structured-log";
import { getGtDexQuality } from "../../lib/dex-market-primitives/pool-normalization";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { resolvePairViewPoolId } from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import { DISCOVERY_STAGE_TIMEOUT_MS, type CrawlStageContext, toStagedPool } from "./staged-pool";
import { makeDexDeploymentProviderCheck, type DexDeploymentProviderCheck } from "./types";

type DexScreenerTarget = readonly [string, string];
const DEXSCREENER_LIQUIDITY_CIRCUIT = CIRCUIT_SOURCE.DEXSCREENER_LIQUIDITY;

export interface DexScreenerPoolsStageResult {
  stoppedEarly: boolean;
  providerChecks: DexDeploymentProviderCheck[];
}

export interface DexScreenerDiscoveryRunState {
  allowed: boolean | null;
  attemptedRequests: number;
  successfulRequests: number;
  hardRefusal: {
    status: number | null;
    contentType: string | null;
    error: string | null;
  } | null;
  outcomeRecorded: boolean;
}

export interface DexScreenerPoolsStageDependencies {
  shouldAttemptFetch: typeof shouldAttemptFetch;
  recordOutcome: typeof recordOutcome;
  settleHalfOpenNeutral?: typeof settleHalfOpenNeutral;
  dsRateLimit: typeof dsRateLimit;
  fetchDsTokenPairsWithStatus: typeof fetchDsTokenPairsWithStatus;
}

const defaultDexScreenerPoolsStageDependencies: DexScreenerPoolsStageDependencies = {
  shouldAttemptFetch,
  recordOutcome,
  settleHalfOpenNeutral,
  dsRateLimit,
  fetchDsTokenPairsWithStatus,
};

interface CrawlDexScreenerPoolsStageOptions {
  db: D1Database;
  targets: DexScreenerTarget[];
  context: CrawlStageContext;
  runState: DexScreenerDiscoveryRunState;
  dependencies?: DexScreenerPoolsStageDependencies;
}

export function createDexScreenerDiscoveryRunState(): DexScreenerDiscoveryRunState {
  return {
    allowed: null,
    attemptedRequests: 0,
    successfulRequests: 0,
    hardRefusal: null,
    outcomeRecorded: false,
  };
}

const CLOUDFLARE_RATE_LIMIT_1015 = /\berror code:\s*1015\b/i;

/**
 * A hard refusal poisons the whole run even when earlier requests succeeded:
 * the provider refused us, so a success count is no longer evidence that it is
 * healthy. Recording those successes let intermittent 429/1015 traffic heal the
 * circuit forever, so the run kept paying the pacing delay per target.
 *
 * A Cloudflare 1015 HTTP 429 before any request succeeded is neutral instead:
 * DexScreener's zone throttles the Worker's shared egress IP before Pharos did
 * any provider work, so it is no evidence about DexScreener's health. Neutral
 * neither heals nor trips the breaker; other refusals (403, challenge pages,
 * 5xx, a 1015 body under 2xx) stay failures.
 */
export function classifyDexScreenerDiscoveryOutcome(runState: DexScreenerDiscoveryRunState): CircuitOutcomeDecision {
  const refusal = runState.hardRefusal;
  if (refusal == null) return runState.successfulRequests > 0 ? "success" : "failure";
  return runState.successfulRequests === 0 && refusal.status === 429 &&
    CLOUDFLARE_RATE_LIMIT_1015.test(refusal.error ?? "")
    ? "neutral"
    : "failure";
}

export async function finalizeDexScreenerDiscoveryRun(
  db: D1Database,
  runState: DexScreenerDiscoveryRunState,
  dependencies = defaultDexScreenerPoolsStageDependencies,
): Promise<void> {
  if (runState.outcomeRecorded || runState.attemptedRequests === 0) return;
  const outcome = classifyDexScreenerDiscoveryOutcome(runState);
  if (outcome === "neutral") {
    await (dependencies.settleHalfOpenNeutral ?? settleHalfOpenNeutral)(db, DEXSCREENER_LIQUIDITY_CIRCUIT);
  } else {
    await dependencies.recordOutcome(db, DEXSCREENER_LIQUIDITY_CIRCUIT, outcome === "success");
  }
  runState.outcomeRecorded = true;
}

/**
 * One multi-token pool arrives as one row per token pair, each valued at its own
 * two sides. Fold them into one row at the whole pool value: every distinct
 * token's side once. Pair volumes are separate trades and add up. If a side
 * cannot be read, the deepest pair stays as a lower bound.
 */
function collapsePairViews(pairs: readonly DsPair[], chain: string): DsPair[] {
  const collapsed: DsPair[] = [];
  const viewsByPool = new Map<string, DsPair[]>();
  for (const pair of pairs) {
    const poolId = resolvePairViewPoolId(chain, pair.pairAddress ?? "", pair.baseToken?.address, pair.quoteToken?.address);
    if (poolId && pair.liquidity != null && pair.liquidity.usd >= 0) viewsByPool.set(poolId, [...(viewsByPool.get(poolId) ?? []), pair]);
    else collapsed.push(pair);
  }
  for (const [poolId, views] of viewsByPool) {
    const deepest = views.reduce((best, pair) => pair.liquidity!.usd > best.liquidity!.usd ? pair : best);
    const sideUsd = new Map<string, number>();
    for (const { liquidity, priceUsd, baseToken, quoteToken } of views) {
      const baseUsd = liquidity!.base * Number(priceUsd ?? NaN);
      for (const [token, usd] of [[baseToken.address, baseUsd], [quoteToken.address, liquidity!.usd - baseUsd]] as const) {
        const key = canonicalExitRouteScopedId(chain, token);
        if (!sideUsd.has(key)) sideUsd.set(key, usd);
      }
    }
    const sides = [...sideUsd.values()];
    const wholeUsd = sides.every((usd) => usd >= 0) ? sides.reduce((sum, usd) => sum + usd, 0) : 0;
    const volumes = views.flatMap((pair) => pair.volume != null && pair.volume.h24 >= 0 ? [pair.volume.h24] : []);
    collapsed.push({
      ...deepest,
      pairAddress: poolId,
      liquidity: { ...deepest.liquidity!, usd: Math.max(wholeUsd, deepest.liquidity!.usd) },
      volume: deepest.volume && volumes.length > 0
        ? { ...deepest.volume, h24: volumes.reduce((sum, volume) => sum + volume, 0) }
        : deepest.volume,
    });
  }
  return collapsed;
}

export async function crawlDexScreenerPoolsStage({
  db,
  targets,
  context,
  runState,
  dependencies = defaultDexScreenerPoolsStageDependencies,
}: CrawlDexScreenerPoolsStageOptions): Promise<DexScreenerPoolsStageResult> {
  const mappedTargets = targets.filter(([chain]) => Boolean(DS_CHAIN_MAP[chain]));
  if (mappedTargets.length === 0 || context.timeExceeded() || runState.hardRefusal != null) {
    return { stoppedEarly: false, providerChecks: [] };
  }

  if (runState.allowed == null) {
    runState.allowed = await dependencies.shouldAttemptFetch(db, DEXSCREENER_LIQUIDITY_CIRCUIT);
  }
  if (!runState.allowed) {
    return { stoppedEarly: false, providerChecks: [] };
  }

  const providerChecks: DexDeploymentProviderCheck[] = [];

  for (const [chain, address] of mappedTargets) {
    throwIfAborted(context.signal);
    if (context.timeExceeded()) {
      return { stoppedEarly: true, providerChecks };
    }

    // Pace the first request too so consecutive one-target coin crawls retain a
    // delay at their shared run boundary.
    await dependencies.dsRateLimit(context.signal);
    runState.attemptedRequests++;

    try {
      const result = await dependencies.fetchDsTokenPairsWithStatus(
        chain,
        address,
        context.buildStageSignal(DISCOVERY_STAGE_TIMEOUT_MS.dexscreener),
        DISCOVERY_STAGE_TIMEOUT_MS.dexscreener,
        0,
      );
      if (!result.ok) {
        providerChecks.push(makeDexDeploymentProviderCheck(
          { chain, address },
          "dexscreener",
          "failure",
          // A hard refusal (429 or 1015) too: a deferral, not a provider outage.
          { retryable: true },
        ));
        if (result.hardRefusal) {
          runState.hardRefusal = {
            status: result.status ?? null,
            contentType: result.contentType ?? null,
            error: result.error ?? null,
          };
          logWorkerEvent({
            scope: "lib",
            level: "warn",
            event: "dex_discovery.dexscreener_hard_refusal",
            job: "sync-dex-discovery",
            provider: "dexscreener",
            status: result.status ?? null,
            message: "DexScreener hard refusal; suppressing requests for the rest of the run",
            metadata: {
              contentType: result.contentType ?? null,
              error: result.error ?? null,
            },
          });
          try {
            // Finalize immediately so the refusal is recorded before the next
            // coin crawl and cannot be healed by this run's earlier successes.
            await finalizeDexScreenerDiscoveryRun(db, runState, dependencies);
          } catch (err) {
            logWorkerEvent({
              scope: "lib",
              level: "warn",
              event: "dex_discovery.dexscreener_hard_refusal_outcome_failed",
              job: "sync-dex-discovery",
              provider: "dexscreener",
              message: "Failed to record DexScreener hard-refusal outcome",
              error: err,
            });
          }
          break;
        }
        continue;
      }
      runState.successfulRequests++;
      let observedPoolCount = 0;
      let unreadablePairCount = 0;
      let providerReturnedRows = 0;

      for (const pair of collapsePairViews(result.pairs, chain)) {
        // An absent liquidity reading is unreadable evidence, not a measured
        // sub-$1K pool: it degrades the check instead of certifying an empty
        // census (deployment-outcomes exhaustive authority).
        const liquidityUsd = pair.liquidity?.usd;
        if (typeof liquidityUsd !== "number" || !Number.isFinite(liquidityUsd) || liquidityUsd < 0) {
          unreadablePairCount++;
          continue;
        }
        const poolAddress = canonicalExitRouteScopedId(chain, pair.pairAddress ?? "");
        const dexId = pair.dexId;
        const baseAddr = canonicalExitRouteScopedId(chain, pair.baseToken?.address ?? "");
        const quoteAddr = canonicalExitRouteScopedId(chain, pair.quoteToken?.address ?? "");
        if (!poolAddress || !dexId || !baseAddr || !quoteAddr) {
          unreadablePairCount++;
          logWorkerEventArgs("handler", "warn", `[dex-discovery] dexscreener malformed pair for ${chain}:${address}`, {
            pairAddress: pair.pairAddress ?? null,
            dexId: pair.dexId ?? null,
            baseToken: pair.baseToken?.address ?? null,
            quoteToken: pair.quoteToken?.address ?? null,
          });
          continue;
        }
        const { side, priceUsd } = getDsTrackedTokenPriceUsd(pair, address, chain);
        if (!side) continue;
        providerReturnedRows++;
        if (liquidityUsd < 1_000) continue;

        // DEC-19: an absent or invalid 24h volume is no reading (null, stored
        // absent), never a fresh 0; an explicit 0 stays a measured zero.
        const rawVol24h: unknown = pair.volume?.h24;
        const vol24h = typeof rawVol24h === "number" && Number.isFinite(rawVol24h) && rawVol24h >= 0 ? rawVol24h : null;
        if (!(vol24h != null && vol24h > 0) && liquidityUsd < 10_000) continue;
        if (exceedsPoolTurnoverLimit(liquidityUsd, vol24h)) continue;

        if (isBlockedDexId(dexId)) continue;

        const poolId = canonicalExitRouteScopedKey(chain, poolAddress);
        observedPoolCount++;
        if (context.hasKnownPool(poolId)) continue;

        context.addPool(
          toStagedPool(context, {
            poolId,
            source: "dexscreener",
            chain,
            protocol: normalizeProtocol(dexId),
            dexId,
            symbol: `${pair.baseToken.symbol ?? context.stablecoinId} / ${pair.quoteToken.symbol ?? "UNKNOWN"}`,
            tvlUsd: liquidityUsd,
            volume24h: vol24h,
            qualityMultiplier: getGtDexQuality(dexId),
            poolType:
              // The API returns both "v3" and "V3".
              pair.labels?.some((label) => /^(?:clmm|v3)$/i.test(label))
                ? "ds-concentrated"
                : pair.labels?.some((label) => /^stableswap$/i.test(label))
                  ? "ds-stableswap"
                  : "ds-amm",
            feeTier: null,
            balanceRatio: null,
            isStable: null,
            baseToken: baseAddr,
            quoteToken: quoteAddr,
            quoteSymbol: pair.quoteToken?.symbol ?? null,
            priceUsd,
            lockedLiqPct: null,
            rawJson: null,
          }),
        );

        if (
          priceUsd != null &&
          liquidityUsd >= DEX_PRICE_OBSERVATION_MIN_TVL_USD &&
          isPlausibleDexObservationPrice(context.stablecoinId, priceUsd, context.references)
        ) {
          context.hasUsablePoolPrice = true;
        }
      }
      const degraded = result.degraded === true || unreadablePairCount > 0;
      providerChecks.push(makeDexDeploymentProviderCheck(
        { chain, address },
        "dexscreener",
        degraded ? "degraded" : "success",
        { observedPoolCount, providerReturnedRows, ...(degraded ? { retryable: true } : {}) },
      ));
    } catch (err) {
      if (context.signal?.aborted) throw err;
      logWorkerEventArgs("handler", "warn", `[dex-discovery] dexscreener error for ${chain}:${address}`, err);
      providerChecks.push(makeDexDeploymentProviderCheck(
        { chain, address },
        "dexscreener",
        "failure",
        { retryable: true },
      ));
    }
  }

  return { stoppedEarly: false, providerChecks };
}
