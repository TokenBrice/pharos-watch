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
import { classifyCgPool, parseCgPool } from "../dex-liquidity/coingecko-onchain-shared";
import type { ParsedPool } from "../dex-liquidity/crawl-helpers";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import {
  createPoolPriceCoherenceAdmissionGate,
  type PoolPriceCoherenceAdmissionGate,
} from "../dex-liquidity/pool-price-coherence";
import { CG_POOL_VALUE_MIN_RESERVE_USD, needsCgPoolValue, type CgPoolValuer, type CgPoolValues } from "./coingecko-pool-value";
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
  /** The pool's entry in `CgPoolValues`; admission gates still read CoinGecko's own reserve. */
  valueUsd: number | null | undefined;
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
  if (volume24h != null && tvlUsd > 0 && volume24h / tvlUsd > 50) return { reason: "turnover-ceiling" };
  if (valueUsd === null) return { reason: "value-unavailable" };
  return {
    pool: buildCgStagedPool({ pool, parsed, poolId, chain, context }, {
      tvlUsd: valueUsd ?? tvlUsd,
      volume24h,
      priceUsd: hasUsablePrice ? priceRaw : null,
    }),
  };
}

export function buildCgStagedPool(
  { pool, parsed, poolId, chain, context }: Pick<CgOnchainPoolAdmissionInput, "pool" | "parsed" | "poolId" | "chain" | "context">,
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
    rawJson: (reading.tvlUsd ?? 0) >= CG_POOL_VALUE_MIN_RESERVE_USD
      ? JSON.stringify({ identityReviewVersion: CG_POOL_REVIEW_VERSION }) : null,
    ...reading,
  });
}

/**
 * The token-pools endpoint has no balances, so its large pools are read again by
 * address, with composition. A pool missing from that answer has no value. One
 * returned without a composition has more than two tokens and keeps its reserve.
 */
async function readLargePoolValues({ chain, cgNetwork, pools, apiKey, context, valuePools, dependencies }: {
  chain: string;
  cgNetwork: string;
  pools: readonly CgPool[];
  apiKey: string;
  context: CrawlStageContext;
  valuePools: CgPoolValuer;
  dependencies: CoinGeckoPoolsStageDependencies;
}): Promise<CgPoolValues> {
  const values = new Map<string, number | null>();
  const batches: string[][] = [];
  for (const pool of pools) {
    const parsed = parseCgPool(pool, chain);
    if (!parsed || !needsCgPoolValue(chain, parsed) || !isAddressableCgPoolId(cgNetwork, parsed.poolAddress) ||
      context.hasKnownPool(canonicalExitRouteScopedKey(chain, parsed.poolAddress))) continue;
    const open = batches.at(-1);
    if (open && fitsCgPoolBatch(cgNetwork, [...open, parsed.poolAddress])) open.push(parsed.poolAddress);
    else batches.push([parsed.poolAddress]);
  }
  for (const batch of batches) {
    for (const address of batch) values.set(address, null);
    await dependencies.sleepWithSignal(RATE_LIMITS.COINGECKO_ONCHAIN_MS, context.signal);
    const read = await dependencies.fetchCgPoolsByAddressesWithStatus(
      cgNetwork, batch, context.buildStageSignal(DISCOVERY_STAGE_TIMEOUT_MS.cgOnchain), apiKey,
      { maxRetries: 0, timeoutMs: DISCOVERY_STAGE_TIMEOUT_MS.cgOnchain },
    );
    if (!read.transportOk) continue;
    for (const pool of read.pools) values.delete(parseCgPool(pool, chain)?.poolAddress ?? "");
    for (const [address, value] of await valuePools(chain, read.pools, context.signal, context.deadlineMs)) values.set(address, value);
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
      const values = valuePools
        ? await readLargePoolValues({ chain, cgNetwork, pools: result.pools, apiKey, context, valuePools, dependencies })
        : undefined;
      const trackedAddress = canonicalExitRouteScopedId(chain, address);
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
        });
        if (!("pool" in admission)) {
          if (admission.reason === "value-unavailable" || admission.reason === "shared-exchange-balance") {
            // The pool exists but nothing bounds its value: later providers must not stage their own unbounded reading.
            withheldPools = true;
            valueUnavailable ||= admission.reason === "value-unavailable";
            context.knownPoolIds.add(knownPoolIdKey(context.stablecoinId, poolId));
          }
          continue;
        }
        const stagedPool = admission.pool;

        context.addPool(stagedPool);

        if (stagedPool.priceUsd != null && parsed.tvlUsd >= DEX_PRICE_OBSERVATION_MIN_TVL_USD) {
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
