import { exceedsPoolTurnoverLimit } from "../../lib/dex-market-primitives/pool-volume-sanity";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { getDexDiscoveryProviders, getGeckoTerminalDiscoveryNetwork } from "@shared/lib/dex-deployment-coverage";
import { canonicalExitRouteScopedId, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { sleepWithSignal, throwIfAborted } from "../../lib/abort";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import { CHAIN_META } from "@shared/types/chain-identity";
import { CG_CHAIN_MAP, DS_CHAIN_MAP } from "../../lib/chain-registry";
import { isBlockedDexId, isSharedExchangeBalance } from "../../lib/dex-cron-constants";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import {
  cgPoolVolume24hReading,
  CG_ONCHAIN_MIN_RESERVE_USD,
  fetchCgPoolsByAddressesWithStatus,
  fetchCgTokenPoolsWithStatus,
  fitsCgPoolBatch,
  isAddressableCgPoolId,
  type CgPool,
  type CgPoolsByAddressResult,
} from "../../lib/coingecko-onchain";
import { RATE_LIMITS } from "../../lib/rate-limit";
import { classifyCgPool, parseCgPool } from "../../lib/dex-market-primitives/coingecko-onchain-shared";
import type { ParsedPool } from "../../lib/dex-market-primitives/geckoterminal-shared";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import {
  createPoolPriceCoherenceAdmissionGate,
  type PoolPriceCoherenceAdmissionGate,
} from "../../lib/dex-market-primitives/pool-price-coherence";
import {
  CG_POOL_VALUE_MIN_RESERVE_USD,
  cgPoolComposition,
  isBelowFloorReading,
  needsCgPoolValue,
  type CgPoolValuer,
  createCgPoolValues,
  type CgPoolValues,
} from "./coingecko-pool-value";
import { DISCOVERY_STAGE_TIMEOUT_MS, type CrawlStageContext, knownPoolIdKey, toStagedPool } from "./staged-pool";
import { CG_POOL_REVIEW_VERSION, makeDexDeploymentProviderCheck, type DexDeploymentProviderCheck, type StagedPool } from "./types";

export interface CoinGeckoPoolsStageResult {
  unresolvedChains: string[];
  stoppedEarly: boolean;
  providerChecks: DexDeploymentProviderCheck[];
}

export interface CoinGeckoPoolsStageDependencies {
  shouldAttemptFetch: typeof shouldAttemptFetch;
  recordOutcome: typeof recordOutcome;
  fetchCgTokenPoolsWithStatus: typeof fetchCgTokenPoolsWithStatus;
  fetchCgPoolsByAddressesWithStatus: typeof fetchCgPoolsByAddressesWithStatus;
  sleepWithSignal: typeof sleepWithSignal;
}

const defaultCoinGeckoPoolsStageDependencies: CoinGeckoPoolsStageDependencies = {
  shouldAttemptFetch,
  recordOutcome,
  fetchCgTokenPoolsWithStatus,
  fetchCgPoolsByAddressesWithStatus,
  sleepWithSignal,
};

interface CrawlCoinGeckoPoolsStageOptions {
  db: D1Database;
  coinTargets: ContractDeployment[];
  cgApiKey: string | null;
  context: CrawlStageContext;
  valuePools?: CgPoolValuer;
  dependencies?: CoinGeckoPoolsStageDependencies;
}

type CoinGeckoProviderCheck = DexDeploymentProviderCheck & {
  /** Stable provider-local diagnostic class; the shared check type stays unchanged. */
  error?: string;
};

interface CoinGeckoCheckClassification {
  status: DexDeploymentProviderCheck["status"];
  retryable?: true;
  error?: string;
}

function errorName(error: unknown): string {
  if (error && typeof error === "object" && "name" in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name;
  }
  return typeof error;
}

export function classifyCoinGeckoResult(
  result: Pick<CgPoolsByAddressResult, "transportOk" | "schemaDegraded">,
): CoinGeckoCheckClassification {
  // The helper intentionally separates schema health from transport health.
  // Keep malformed/schema-degraded responses non-retryable even if both flags
  // are ever set on a partial response.
  if (result.schemaDegraded) {
    return {
      status: result.transportOk ? "degraded" : "failure",
      error: "coingecko-malformed-payload",
    };
  }
  if (!result.transportOk) {
    // fetchCgTokenPoolsWithStatus currently collapses HTTP 429/5xx and fetch
    // failures into transportOk=false, so retain that provider-specific class
    // rather than pretending the exact HTTP status is available here.
    return {
      status: "failure",
      retryable: true,
      error: "coingecko-transport-failure",
    };
  }
  return { status: "success" };
}

export function classifyCoinGeckoThrownError(error: unknown): CoinGeckoCheckClassification {
  const name = errorName(error);
  if (name === "SyntaxError") {
    return { status: "degraded", error: "coingecko-malformed-payload" };
  }
  if (name === "TimeoutError" || name === "AbortError") {
    return { status: "failure", retryable: true, error: "coingecko-timeout" };
  }
  return { status: "failure", retryable: true, error: "coingecko-fetch-error" };
}

interface CgOnchainPoolAdmissionInput {
  pool: CgPool;
  parsed: ParsedPool;
  poolId: string;
  chain: string;
  /** Canonical tracked deployment address this row is attributed to. */
  trackedAddress: string;
  context: Pick<CrawlStageContext, "stablecoinId" | "nowSec" | "references">;
  coherence: PoolPriceCoherenceAdmissionGate;
  /** The pool's entry in `CgPoolValues`; turnover uses the lower reserve. */
  valueUsd: number | null | undefined;
  reserveVerified?: boolean;
}

/** Why the CG onchain admission policy refused a pool row, in gate order. */
export type CgOnchainPoolRejectReason =
  | "blocked-dex"
  | "shared-exchange-balance"
  | "untracked-leg"
  | "min-tvl"
  | "incoherent-price"
  | "implausible-price"
  | "turnover-ceiling"
  | "value-unavailable";

export type CgOnchainPoolAdmission = { pool: StagedPool } | { reason: CgOnchainPoolRejectReason };

/**
 * The single CG onchain row admission policy, shared by the token-pool crawl
 * and the stale-pool refresh pass: the DEX id must not be blocked, the tracked
 * address must be a pool leg, TVL must reach the $1k floor, the pool's own pair
 * ratio must agree with its leg prices, a usable price must be plausible for
 * the stablecoin, and turnover above 50x TVL is rejected as malformed. Volume
 * is stored as `0` only when the provider also reports zero 24h trades;
 * otherwise an unproven zero is `null`. A refusal names the first failing gate.
 */
export function admitCgOnchainPool({
  pool,
  parsed,
  poolId,
  chain,
  trackedAddress,
  context,
  coherence,
  valueUsd,
  reserveVerified,
}: CgOnchainPoolAdmissionInput): CgOnchainPoolAdmission {
  if (isBlockedDexId(parsed.dexId)) return { reason: "blocked-dex" };
  if (isSharedExchangeBalance(chain, parsed.dexId)) return { reason: "shared-exchange-balance" };
  const side =
    trackedAddress === parsed.baseTokenAddress
      ? "base"
      : trackedAddress === parsed.quoteTokenAddress
        ? "quote"
        : null;
  if (!side) return { reason: "untracked-leg" };
  const priceRaw = side === "base" ? parsed.baseTokenPriceUsd : parsed.quoteTokenPriceUsd;
  const tvlUsd = parsed.tvlUsd;
  if (!Number.isFinite(tvlUsd) || tvlUsd < CG_ONCHAIN_MIN_RESERVE_USD) return { reason: "min-tvl" };

  if (!coherence.admits(side, parsed)) return { reason: "incoherent-price" };

  const hasUsablePrice = Number.isFinite(priceRaw) && priceRaw > 0;
  if (hasUsablePrice && !isPlausibleDexObservationPrice(context.stablecoinId, priceRaw, context.references)) {
    return { reason: "implausible-price" };
  }

  const volume24h = cgPoolVolume24hReading(pool.attributes);
  if (valueUsd === null || (valueUsd != null && (!Number.isFinite(valueUsd) || valueUsd < 0))) {
    return { reason: "value-unavailable" };
  }
  const bounded = Math.min(tvlUsd, valueUsd ?? tvlUsd);
  const retired = bounded < CG_ONCHAIN_MIN_RESERVE_USD;
  if (!retired && exceedsPoolTurnoverLimit(bounded, volume24h)) return { reason: "turnover-ceiling" };
  return {
    pool: buildCgStagedPool({ pool, parsed, poolId, chain, context, reserveVerified: reserveVerified && valueUsd != null }, {
      tvlUsd: bounded,
      volume24h: retired ? null : volume24h,
      priceUsd: !retired && hasUsablePrice ? priceRaw : null,
    }),
  };
}

export function buildCgStagedPool(
  { pool, parsed, poolId, chain, context, reserveVerified }: Pick<CgOnchainPoolAdmissionInput, "reserveVerified" | "pool" | "parsed" | "poolId" | "chain" | "context">,
  reading: Pick<StagedPool, "tvlUsd" | "volume24h" | "priceUsd">,
): StagedPool {
  const { qualityMultiplier, poolType, feePercentage, lockedLiquidityPct, balanceRatio } = classifyCgPool(
    parsed,
    pool.attributes,
  );
  const dexId = parsed.dexId;
  return toStagedPool(context, {
    poolId,
    source: "cg_onchain",
    chain,
    protocol: normalizeProtocol(dexId),
    dexId,
    symbol: parsed.poolName,
    qualityMultiplier,
    poolType,
    feeTier: feePercentage != null ? Math.round(feePercentage * 100) : null,
    balanceRatio,
    isStable: null,
    baseToken: parsed.baseTokenAddress,
    quoteToken: parsed.quoteTokenAddress,
    quoteSymbol: null,
    lockedLiqPct: lockedLiquidityPct,
    rawJson: reading.tvlUsd != null && (reading.tvlUsd >= CG_POOL_VALUE_MIN_RESERVE_USD || reading.tvlUsd < CG_ONCHAIN_MIN_RESERVE_USD)
      ? JSON.stringify({
          identityReviewVersion: CG_POOL_REVIEW_VERSION,
          ...(reserveVerified && reading.tvlUsd > 0 ? { reserveVerified: true, reserveVerifiedTvlUsd: reading.tvlUsd } : {}),
        }) : null,
    ...reading,
  });
}

/**
 * The token-pools endpoint has no balances, so its large pools are read again by
 * address, with composition. Only a matching, readable answer may replace the
 * initial refusal, including when the second reserve falls below the large-pool gate.
 */
async function readLargePoolValues({ chain, cgNetwork, pools, apiKey, context, trackedAddress, valuePools, dependencies }: {
  trackedAddress: string;
  chain: string;
  cgNetwork: string;
  pools: readonly CgPool[];
  apiKey: string;
  context: CrawlStageContext;
  valuePools: CgPoolValuer;
  dependencies: CoinGeckoPoolsStageDependencies;
}): Promise<CgPoolValues> {
  const values = createCgPoolValues();
  const listings = new Map<string, ParsedPool>();
  const batches: string[][] = [];
  for (const pool of pools) {
    const parsed = parseCgPool(pool, chain);
    if (!parsed || !needsCgPoolValue(chain, parsed) ||
      context.hasKnownPool(canonicalExitRouteScopedKey(chain, parsed.poolAddress)) || values.has(parsed.poolAddress)) continue;
    values.set(parsed.poolAddress, null);
    if (!isAddressableCgPoolId(cgNetwork, parsed.poolAddress)) continue;
    listings.set(parsed.poolAddress, parsed);
    const open = batches.at(-1);
    if (open && fitsCgPoolBatch(cgNetwork, [...open, parsed.poolAddress])) open.push(parsed.poolAddress);
    else batches.push([parsed.poolAddress]);
  }
  async function readBatch(batch: string[]) {
    await dependencies.sleepWithSignal(RATE_LIMITS.COINGECKO_ONCHAIN_MS, context.signal);
    const read = await dependencies.fetchCgPoolsByAddressesWithStatus(
      cgNetwork, batch, context.buildStageSignal(DISCOVERY_STAGE_TIMEOUT_MS.cgOnchain), apiKey,
      { maxRetries: 0, timeoutMs: DISCOVERY_STAGE_TIMEOUT_MS.cgOnchain },
    );
    if (!read.transportOk) return;
    const answers = new Map<string, CgPool | null>();
    for (const pool of read.pools) {
      const address = canonicalExitRouteScopedId(chain, pool.attributes.address);
      if (batch.includes(address)) answers.set(address, answers.has(address) ? null : pool);
    }
    const large = new Map<string, { pool: CgPool; reserve: number }>();
    for (const [address, pool] of answers) {
      if (!pool) continue;
      const parsed = parseCgPool(pool, chain);
      const listing = listings.get(address)!;
      if (!parsed || parsed.dexId !== listing.dexId || !Number.isFinite(parsed.tvlUsd) || parsed.tvlUsd < 0) continue;
      const tokens = new Set([parsed.baseTokenAddress, parsed.quoteTokenAddress]);
      if (tokens.size !== 2 || !tokens.has(listing.baseTokenAddress) || !tokens.has(listing.quoteTokenAddress)) continue;

      if (needsCgPoolValue(chain, parsed)) {
        large.set(address, { pool, reserve: parsed.tvlUsd });
      } else if (parsed.tvlUsd < CG_ONCHAIN_MIN_RESERVE_USD) {
        if (isBelowFloorReading(pool, parsed, trackedAddress, chain)) values.set(address, parsed.tvlUsd);
      } else if (cgPoolComposition(pool, chain) != null) {
        values.set(address, parsed.tvlUsd);
      }
    }
    if (!large.size) return;
    const bounded = await valuePools(chain, [...large.values()].map(({ pool }) => pool), context.signal, context.deadlineMs);
    for (const [address, { reserve }] of large) {
      const value = bounded.get(address);
      if (value != null) {
        values.set(address, Math.min(value, reserve));
        if (bounded.reserveVerified?.has(address)) values.reserveVerified.add(address);
      }
    }
  }

  for (const batch of batches) {
    throwIfAborted(context.signal);
    if (context.timeExceeded()) break;
    try {
      await readBatch(batch);
    } catch (error) {
      throwIfAborted(context.signal);
      // Keep the initial refusals so fallback cannot restore an unbounded reserve.
      for (const address of batch) values.set(address, null);
      logWorkerEventArgs("handler", "warn", `[dex-discovery] CG composition batch failed for ${chain}`,
        classifyCoinGeckoThrownError(error).error);
    }
  }
  return values;
}

export async function crawlCoinGeckoPoolsStage({
  db,
  coinTargets,
  cgApiKey,
  context,
  valuePools,
  dependencies = defaultCoinGeckoPoolsStageDependencies,
}: CrawlCoinGeckoPoolsStageOptions): Promise<CoinGeckoPoolsStageResult> {
  const unresolvedChains: string[] = [];
  const apiKey = cgApiKey?.trim() ? cgApiKey : null;
  const coherenceRejections = createPoolPriceCoherenceAdmissionGate("dex-discovery", "CG onchain");
  const providerChecks: CoinGeckoProviderCheck[] = [];

  if (!apiKey) {
    logWorkerEventArgs("handler", "warn",
      `[dex-discovery] CG API key not configured — Stage 1 (CG onchain) skipped for ${context.stablecoinId}`,
    );
  }

  const cgOnchainAllowed = apiKey ? await dependencies.shouldAttemptFetch(db, CIRCUIT_SOURCE.CG_ONCHAIN) : false;

  if (apiKey && !cgOnchainAllowed) {
    logWorkerEventArgs("handler", "warn", `[dex-discovery] CG onchain circuit open — Stage 1 skipped for ${context.stablecoinId}`);
  }

  if (!apiKey || !cgOnchainAllowed) {
    return { unresolvedChains, stoppedEarly: false, providerChecks };
  }

  let cgRequests = 0;

  for (const { chain, address } of coinTargets) {
    throwIfAborted(context.signal);
    if (context.timeExceeded()) {
      return { unresolvedChains, stoppedEarly: true, providerChecks };
    }

    const providers = CHAIN_META[chain]?.providers;
    const cgNetwork = CG_CHAIN_MAP[chain] ?? providers?.coingecko;
    if (!cgNetwork) {
      const gtNetwork = getGeckoTerminalDiscoveryNetwork(chain, address);
      const dsNetwork = DS_CHAIN_MAP[chain] ?? providers?.dexscreener;
      if (!gtNetwork && !dsNetwork) {
        logWorkerEventArgs("handler", "warn",
          `[dex-discovery] Chain "${chain}" not in discovery provider registry for ${context.stablecoinId}, skipping`,
        );
        unresolvedChains.push(chain);
      }
      continue;
    }

    // The shared registry owns which providers may query one deployment: a chain
    // can also carry a Cosmos bank rail whose denoms have no CoinGecko onchain
    // identity (Kava USDX), and a lookup miss there is not a pool census.
    if (!getDexDiscoveryProviders(chain, address).includes("coingecko")) continue;

    if (cgRequests > 0) {
      await dependencies.sleepWithSignal(RATE_LIMITS.COINGECKO_ONCHAIN_MS, context.signal);
    }
    cgRequests++;

    try {
      const result = await dependencies.fetchCgTokenPoolsWithStatus(
        cgNetwork,
        canonicalExitRouteScopedId(chain, address),
        context.buildStageSignal(DISCOVERY_STAGE_TIMEOUT_MS.cgOnchain),
        apiKey,
        { maxRetries: 0, timeoutMs: DISCOVERY_STAGE_TIMEOUT_MS.cgOnchain },
      );
      let schemaDegraded = result.schemaDegraded;
      const trackedAddress = canonicalExitRouteScopedId(chain, address);
      const values = valuePools
        ? await readLargePoolValues({ chain, cgNetwork, pools: result.pools, apiKey, context, trackedAddress, valuePools, dependencies })
        : undefined;
      // Readable rows naming the tracked leg, counted before known-pool dedupe and
      // admission: Pharos rejecting every returned pool is not a provider-empty census.
      let providerReturnedRows = 0;
      let withheldPools = false;
      let valueUnavailable = false;
      for (const pool of result.pools) {
        let parsed: ParsedPool | null;
        try {
          parsed = parseCgPool(pool, chain);
        } catch {
          schemaDegraded = true;
          continue;
        }
        // Required evidence must be readable even for a known or excluded pool.
        if (!parsed || typeof parsed.dexId !== "string" || !parsed.dexId.trim() ||
          !Number.isFinite(parsed.tvlUsd) || parsed.tvlUsd < 0) {
          schemaDegraded = true;
          continue;
        }

        if (parsed.baseTokenAddress === trackedAddress || parsed.quoteTokenAddress === trackedAddress) {
          providerReturnedRows++;
        }

        const poolId = canonicalExitRouteScopedKey(chain, parsed.poolAddress);
        if (context.hasKnownPool(poolId)) continue;

        const admission = admitCgOnchainPool({
          pool,
          parsed,
          poolId,
          chain,
          trackedAddress,
          context,
          coherence: coherenceRejections,
          valueUsd: values?.get(parsed.poolAddress),
          reserveVerified: values?.reserveVerified?.has(parsed.poolAddress),
        });
        if (!("pool" in admission)) {
          const refused = values?.get(parsed.poolAddress) === null || admission.reason === "value-unavailable";
          if (refused || admission.reason === "shared-exchange-balance" ||
              (admission.reason === "turnover-ceiling" && values?.has(parsed.poolAddress))) {
            // Later providers must not restore an unbounded reading.
            withheldPools = true;
            valueUnavailable ||= refused;
            context.knownPoolIds.add(knownPoolIdKey(context.stablecoinId, poolId));
          }
          continue;
        }
        const stagedPool = admission.pool;

        context.addPool(stagedPool);

        if (stagedPool.priceUsd != null && stagedPool.tvlUsd != null && stagedPool.tvlUsd >= DEX_PRICE_OBSERVATION_MIN_TVL_USD) {
          context.hasUsablePoolPrice = true;
        }
      }
      let classification = classifyCoinGeckoResult({ ...result, schemaDegraded });
      await dependencies.recordOutcome(db, CIRCUIT_SOURCE.CG_ONCHAIN, classification.retryable !== true);
      if (classification.status === "success" && valueUnavailable) {
        classification = { status: "degraded", error: "coingecko-pool-value-unavailable" };
      }
      providerChecks.push({
        ...makeDexDeploymentProviderCheck(
          { chain, address },
          "coingecko",
          classification.status,
          {
            retryable: classification.retryable,
            paginationComplete: result.complete,
            withheldPools,
            // A failed or degraded read is no row count (R1).
            ...(classification.status === "success" ? { providerReturnedRows } : {}),
          },
        ),
        ...(classification.error ? { error: classification.error } : {}),
      });
    } catch (err) {
      if (context.signal?.aborted) throw err;
      logWorkerEventArgs("handler", "warn", `[dex-discovery] cg_onchain error for ${chain}:${address}`, err);
      const classification = classifyCoinGeckoThrownError(err);
      providerChecks.push({
        ...makeDexDeploymentProviderCheck(
          { chain, address },
          "coingecko",
          classification.status,
          { retryable: classification.retryable },
        ),
        ...(classification.error ? { error: classification.error } : {}),
      });
      await dependencies.recordOutcome(db, CIRCUIT_SOURCE.CG_ONCHAIN, classification.retryable !== true);
    }
  }

  coherenceRejections.flush();

  return { unresolvedChains, stoppedEarly: false, providerChecks };
}
