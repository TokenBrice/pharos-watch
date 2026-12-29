import { z } from "zod";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import type { NativePoolCandidate } from "./native-scoring-pools";
import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isRecord } from "@shared/lib/type-guards";
import { canonicalExitRouteChain, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { throwIfAborted } from "../../lib/abort";
import { fetchJsonWithRetry, type FetchWithRetryBodyResult } from "../../lib/fetch-retry";
import { isResponseBodyTooLargeError } from "../../lib/response-body";
import { mapWithConcurrency } from "../../lib/concurrency";
import { setCache } from "../../lib/db-cache";
import { USER_AGENT, CIRCUIT_SOURCE } from "../../lib/constants";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import { normalizeDexSymbol, trackedSideBalanceRatio } from "../../lib/dex-cron-constants";
import type {
  CurveApiPayload,
  CurvePool,
  CurvePoolEntry,
  DexPriceObs,
  DataSources,
  CurveLookups,
} from "./types";
import {
  DEFILLAMA_PROTOCOLS_URL,
  curvePoolsApiUrl,
  CURVE_CHAINS,
  DEX_LIQUIDITY_POOL_MIN_TVL_USD,
  recordBelowFloorReserve,
  type BelowFloorReserveMap,
} from "./constants";
import {
  isCryptoSwap,
} from "./pool-helpers";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { resolvePermanentLiquidity } from "./permanent-liquidity";
import { resolveCurveBasePoolOverlap } from "./process-pool-protocol-enrichment";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import type { PriceValidationReferences } from "../../lib/price-validation";
import {
  buildDexPriceObservationIdentity,
  buildPoolIdentity,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { resolveTrackedStablecoinId } from "../../lib/dex-liquidity-token-resolution";
import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEvent } from "../../lib/structured-log";
import { shouldRetainCurveCompositePoolIdentity } from "@shared/lib/curve-composite-policies";
import {
  curveApiCoinBalance, curveApiTotalBalance, sameCurveApiValuation, sameCurveReserves, type NativeCurveCandidate,
} from "./curve-api-balances";
import { parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import { DEX_CURVE_FETCH_CONCURRENCY } from "@shared/lib/cron-jobs";
const PRIMARY_SOURCE_JSON_TIMEOUT_MS = 30_000;
// Drain the Protocols body before the four-wide Curve census. Each source
// has its own byte ceiling so one oversized response cannot exhaust the isolate.
const DEFILLAMA_PROTOCOLS_MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const CURVE_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const CurveApiPayloadSchema = z.object({
  success: z.boolean().optional(),
  generatedTimeMs: z.unknown().optional(),
  data: z.object({ poolData: z.array(z.unknown()).nullable().optional() }).nullable().optional(),
});

interface DefiLlamaProtocolRow {
  slug?: string;
  category?: string;
  tvl?: number | null;
  deadFrom?: number | null;
  rugged?: boolean | null;
  deprecated?: boolean | null;
}

function buildProtocolCategoryCachePayload(protocols: DefiLlamaProtocolRow[]): string {
  const compactProtocols = protocols
    .filter((protocol) => typeof protocol.slug === "string" && typeof protocol.category === "string")
    .map((protocol) => ({
      slug: protocol.slug,
      category: protocol.category,
    }));

  return JSON.stringify({ protocols: compactProtocols });
}

export interface PrimaryDataSources extends DataSources {
  /** Bounded reason the Protocols index is unavailable; absent when it loaded. */
  dlProtocolsFailureReason?: string;
}

/** Names the failure class only; provider text never reaches run metadata. */
function classifyPrimaryReadError(error: unknown): string {
  if (isResponseBodyTooLargeError(error)) return "body-over-cap";
  const name = error instanceof Error ? error.name : typeof error;
  return name === "TimeoutError" ? "timeout" : `error:${name.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "unknown"}`;
}

/** The retry helper returns null for a final HTTP error, so its status comes from the observer. */
async function fetchDefiLlamaProtocols(
  signal?: AbortSignal,
): Promise<{ result: FetchWithRetryBodyResult<unknown> | null; failureReason?: string }> {
  let status: number | undefined;
  try {
    const result = await fetchJsonWithRetry<unknown>(
      DEFILLAMA_PROTOCOLS_URL,
      { headers: { "User-Agent": USER_AGENT }, signal },
      2,
      {
        timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS,
        maxResponseBytes: DEFILLAMA_PROTOCOLS_MAX_RESPONSE_BYTES,
        throwOnFinalNetworkError: true,
        onResponse: (response) => {
          status = response.status;
        },
      },
    );
    if (result?.response.ok) return { result };
    return { result: null, failureReason: status == null ? "no-response" : `http-${status}` };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { result: null, failureReason: classifyPrimaryReadError(error) };
  }
}

/** Load independent sources. Only the consumer can evaluate the direct and registry evidence. */
export async function fetchDataSources(
  db: D1Database,
  signal?: AbortSignal,
): Promise<PrimaryDataSources> {
  throwIfAborted(signal);
  const dlProtocolsAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.DL_PROTOCOLS, { signal });
  let protocolsRead = dlProtocolsAllowed ? await fetchDefiLlamaProtocols(signal) : null;
  throwIfAborted(signal);
  const dexProjects = new Set<string>();
  if (Array.isArray(protocolsRead?.result?.body)) {
    const rows: unknown[] = protocolsRead.result.body;
    for (const row of rows) {
      if (isRecord(row) && typeof row.slug === "string" && row.category === "Dexs" &&
          !row.deadFrom && !row.rugged && !row.deprecated) {
        dexProjects.add(row.slug);
      }
    }
  }
  // --- DL Protocols (consume body to release connection) ---
  const nonDexProjects = new Set<string>();
  const protocolTvlCaps = new Map<string, number>();
  let dlProtocolsAvailable = false;
  let dlProtocolsFailureReason = protocolsRead ? protocolsRead.failureReason : "circuit-open";

  if (dlProtocolsAllowed) {
    if (protocolsRead?.result) {
      try {
        if (!Array.isArray(protocolsRead.result.body)) {
          dlProtocolsFailureReason = "invalid-payload";
          throw new Error("DefiLlama protocols payload is not an array");
        }
        const protocols = protocolsRead.result.body as DefiLlamaProtocolRow[];
        try {
          await setCache(db, CIRCUIT_SOURCE.DL_PROTOCOLS, buildProtocolCategoryCachePayload(protocols), signal);
        } catch (cacheError) {
          if (signal?.aborted) {
            throw cacheError;
          }
          // Non-critical: the run has already loaded the categories it needs.
        }
        for (const p of protocols) {
          if (typeof p.slug !== "string") continue;
          if (p.category !== "Dexs") {
            if (typeof p.category === "string" && p.category.trim()) nonDexProjects.add(p.slug);
            continue;
          }
          if (!dexProjects.has(p.slug)) continue;
          // Store TVL cap keyed by normalized protocol name for CG/GT pool sanity checks
          if (p.tvl && p.tvl > 0) {
            const norm = normalizeProtocol(p.slug);
            protocolTvlCaps.set(norm, (protocolTvlCaps.get(norm) ?? 0) + p.tvl);
          }
        }
        dlProtocolsAvailable = dexProjects.size > 0;
        if (!dlProtocolsAvailable) dlProtocolsFailureReason = "no-active-dex-projects";
        await recordOutcome(db, CIRCUIT_SOURCE.DL_PROTOCOLS, dlProtocolsAvailable);
        if (dlProtocolsAvailable) {
          logWorkerEvent({
            scope: "lib",
            level: "info",
            event: "active_dex_projects_loaded",
            job: "sync-dex-liquidity",
            provider: "defillama",
            message: "Active DEX projects loaded",
            metadata: { projectCount: dexProjects.size, tvlCapCount: protocolTvlCaps.size },
          });
        } else {
          logWorkerEvent({
            scope: "lib",
            job: "sync-dex-liquidity",
            level: "warn",
            event: "defillama-protocols-empty",
            message: "DeFiLlama protocols response had zero active DEX projects",
          });
        }
      } catch (e) {
        if (!dlProtocolsAvailable) dlProtocolsFailureReason ??= classifyPrimaryReadError(e);
        logWorkerEvent({
          scope: "lib",
          job: "sync-dex-liquidity",
          level: "warn",
          event: "defillama-protocols-parse-failed",
          message: "DeFiLlama protocols response parse failed",
          error: toErrorMessage(e),
        });
        await recordOutcome(db, CIRCUIT_SOURCE.DL_PROTOCOLS, false);
      }
    } else {
      logWorkerEvent({
        scope: "lib",
        job: "sync-dex-liquidity",
        level: "warn",
        event: "defillama-protocols-fetch-failed",
        message: "DeFiLlama protocols fetch failed; dead-protocol filtering is degraded",
        metadata: { reason: dlProtocolsFailureReason },
      });
      await recordOutcome(db, CIRCUIT_SOURCE.DL_PROTOCOLS, false);
    }
  } else {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "defillama-protocols-circuit-open",
      message: "DL protocols circuit open; dead-protocol filtering is degraded",
    });
  }
  protocolsRead = null;

  // The Protocols response is consumed before Curve opens its bounded request batch.
  let curvePayloads: (CurveApiPayload | null)[];
  let curveFailedChains: string[];
  const curveCircuitAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.CURVE_LIQUIDITY_API);

  if (curveCircuitAllowed) {
    curvePayloads = await fetchCurveCensus(signal);
    curveFailedChains = CURVE_CHAINS.filter((_, index) => curvePayloads[index] == null);
    await recordOutcome(db, CIRCUIT_SOURCE.CURVE_LIQUIDITY_API, curveFailedChains.length === 0);
  } else {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "curve-liquidity-circuit-open",
      message: "Curve liquidity API circuit open; skipping Curve pool data",
    });
    curvePayloads = CURVE_CHAINS.map(() => null);
    // The circuit skipped the fan-out; nothing was read, so no chain failed.
    curveFailedChains = [];
  }

  throwIfAborted(signal);
  return {
    dexProjects,
    nonDexProjects,
    protocolTvlCaps,
    curvePayloads,
    curveFailedChains,
    dlProtocolsAvailable,
    ...(dlProtocolsFailureReason == null ? {} : { dlProtocolsFailureReason }),
  };
}

/** Shared body-bounded census for the live lane and read-only replay. */
export async function fetchCurveCensus(signal?: AbortSignal): Promise<(CurveApiPayload | null)[]> {
  return mapWithConcurrency(CURVE_CHAINS, DEX_CURVE_FETCH_CONCURRENCY, async (chain) => {
    const readStartedAtSec = Math.floor(Date.now() / 1000);
    const result = await fetchJsonWithRetry<unknown>(
      curvePoolsApiUrl(chain),
      { headers: { "User-Agent": USER_AGENT }, signal },
      2,
      { timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS, maxResponseBytes: CURVE_MAX_RESPONSE_BYTES },
    ).catch(() => {
      throwIfAborted(signal);
      return null;
    });
    const payload = result && CurveApiPayloadSchema.safeParse(result.body);
    if (!payload?.success || !payload.data.data?.poolData) return null;
    return {
      success: payload.data.success,
      generatedTimeMs: payload.data.generatedTimeMs,
      data: { poolData: payload.data.data.poolData },
      readStartedAtSec,
    };
  });
}

function parseCurveAmplification(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return parseStrictFiniteDecimal(value);
}

/**
 * Full row validation that runs before any lookup map is touched: a row that
 * could change pool identity or coin-set uniqueness is quarantined whole and
 * marks its chain census incomplete instead of being skipped silently.
 */
function isMalformedCurveApiRow(pool: unknown): boolean {
  const isObjectArray = (value: unknown) =>
    Array.isArray(value) && value.every((entry) => entry != null && typeof entry === "object");
  const optional = (value: unknown, type: "string" | "number" | "boolean") =>
    value == null || typeof value === type;
  if (pool == null || typeof pool !== "object") return true;
  const row = pool as Partial<Record<keyof CurvePool, unknown>>;
  return (
    typeof row.address !== "string" ||
    row.address.trim().length === 0 ||
    !isObjectArray(row.coins) ||
    (row.coins as unknown[]).length < 2 ||
    (row.coins as Record<string, unknown>[]).some(
      (coin) => typeof coin.symbol !== "string" || !optional(coin.address, "string"),
    ) ||
    (row.underlyingCoins != null && !isObjectArray(row.underlyingCoins)) ||
    parseCurveAmplification(row.amplificationCoefficient) == null ||
    typeof row.usdTotal !== "number" ||
    !Number.isFinite(row.usdTotal) ||
    !optional(row.registryId, "string") ||
    !optional(row.isMetaPool, "boolean") ||
    !optional(row.isBroken, "boolean") ||
    !optional(row.basePoolAddress, "string") ||
    !optional(row.creationTs, "number")
  );
}

/** Parse Curve API responses into pool lookup maps and per-token price observations. */
export async function buildCurveLookups(
  curvePayloads: (CurveApiPayload | null)[],
  symbolToIds: Map<string, string[]>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  chainAddressToId: Map<string, string>,
  references?: PriceValidationReferences,
): Promise<CurveLookups> {
  const curvePoolMap = new Map<string, CurvePoolEntry>();
  const nativeCandidates: NativePoolCandidate[] = [];
  const belowFloorKeys: BelowFloorReserveMap = new Map();
  const priceObservations = new Map<string, DexPriceObs[]>();
  const curveIncompleteCensusChains = new Set<string>();
  const quarantinedRowsByChain: Record<string, number> = {};
  const parseErrorLoggedChains = new Set<string>();
  const quarantineRow = (chain: string, error?: unknown) => {
    curveIncompleteCensusChains.add(canonicalExitRouteChain(chain));
    quarantinedRowsByChain[chain] = (quarantinedRowsByChain[chain] ?? 0) + 1;
    // One sample error per chain; the census summary below carries the counts.
    if (error !== undefined && !parseErrorLoggedChains.has(chain)) {
      parseErrorLoggedChains.add(chain);
      logWorkerEvent({
        scope: "lib",
        job: "sync-dex-liquidity",
        level: "warn",
        event: "curve-pool-row-parse-failed",
        message: "Quarantined a Curve pool row that failed to parse",
        metadata: { chain },
        error,
      });
    }
  };

  for (let i = 0; i < CURVE_CHAINS.length; i++) {
    const json = curvePayloads[i];
    if (!json) continue;
    const chain = CURVE_CHAINS[i];
    const curvePools: unknown = json.data?.poolData;
    if (!Array.isArray(curvePools)) {
      quarantineRow(chain);
      continue;
    }
    // Registry aliases must agree on physical reserves and pool shape. A later
    // malformed, broken or below-floor twin cannot leave the first row live.
    const generated = json.generatedTimeMs;
    const nowMs = Date.now();
    // This clock attests the census only. REST token marks still lack a price clock.
    const freshCensus = json.success === true && typeof generated === "number" &&
      Number.isSafeInteger(generated) && generated > 0 && generated <= nowMs &&
      nowMs - generated <= DEX_FRESHNESS_SEC * 1000;
    const nativeByAddress = new Map<string, NativeCurveCandidate | null>();
    const reserveTotalByAddress = new Map<string, number>();
    const firstAliasByAddress = new Map<string, CurvePool>();
    const conflictingAliases = new Set<string>();
    const prepared: {
      entry: CurvePoolEntry;
      lowerAddress: string;
      observations: [string, DexPriceObs][];
    }[] = [];
    for (const pool of curvePools as CurvePool[]) {
      const physicalId = canonicalEvmAddress(pool?.address, { allowZero: false });
      const prior = physicalId ? nativeByAddress.get(physicalId) : undefined;
      if (physicalId) nativeByAddress.set(physicalId, null);
      // v2: skip broken/deprecated pools before active-pool field validation.
      if (pool != null && typeof pool === "object" && (pool as { isBroken?: unknown }).isBroken === true) continue;
      if (isMalformedCurveApiRow(pool)) {
        quarantineRow(chain);
        continue;
      }
      // Everything is derived before any lookup map is mutated, so a row that
      // throws mid-way never leaves a partial address/symbol/fingerprint trace.
      try {
        // Keep the first valuation even if an intervening row disqualifies the native candidate.
        const lowerAddress = physicalId ?? pool.address.toLowerCase();
        const firstAlias = firstAliasByAddress.get(lowerAddress);
        if (!firstAlias) firstAliasByAddress.set(lowerAddress, pool);
        else if (!sameCurveApiValuation(firstAlias, pool)) {
          conflictingAliases.add(lowerAddress);
          quarantineRow(chain);
          continue;
        }
        const A = parseCurveAmplification(pool.amplificationCoefficient);
        if (A == null) {
          quarantineRow(chain);
          continue;
        }

        const lite = CURVE_LITE_DEPLOYMENTS.has(chain);
        const coinBalances = pool.coins.map(curveApiCoinBalance);
        const totalUsd = curveApiTotalBalance(coinBalances);
        const balanceComplete = Number.isFinite(totalUsd);
        let balanceRatio: number | null = null;
        if (balanceComplete) {
          const minBal = coinBalances.reduce((m, { usdBalance }) => Math.min(m, usdBalance!), Infinity);
          const maxBal = coinBalances.reduce((m, { usdBalance }) => Math.max(m, usdBalance!), -Infinity);
          balanceRatio = maxBal > 0 ? minBal / maxBal : 0;
        }
        const balanceDetails = balanceComplete
          ? coinBalances.map(({ coin, usdBalance }) => ({
              symbol: coin.symbol,
              balancePct: totalUsd > 0 ? Math.round((usdBalance! / totalUsd) * 1000) / 10 : 0,
              isTracked: symbolToIds.has(normalizeDexSymbol(coin.symbol)),
            }))
          : undefined;
        // v7.2: each tracked coin is penalised only for its own excess.
        let balanceRatioById: Record<string, number> | undefined;
        if (balanceComplete && totalUsd > 0) {
          const sides = new Map<string, { share: number; coins: number }>();
          for (const { coin, usdBalance } of coinBalances) {
            const resolved = resolveTrackedStablecoinId(
              { chain, address: typeof coin.address === "string" ? coin.address : "", symbol: coin.symbol },
              { chainAddressToId, symbolToChainScopedIds },
            );
            if (resolved.status !== "matched" || !resolved.stablecoinId) continue;
            const side = sides.get(resolved.stablecoinId) ?? { share: 0, coins: 0 };
            side.share += usdBalance! / totalUsd;
            side.coins += 1;
            sides.set(resolved.stablecoinId, side);
          }
          for (const [id, side] of sides) {
            const ratio = trackedSideBalanceRatio(side.share, side.coins / pool.coins.length);
            if (ratio != null) (balanceRatioById ??= {})[id] = ratio;
          }
        }

        const tokenPrices: Record<string, number> = {};
        // Exact physical coin identity is retained for reviewed direct-quote
        // adapters, including the base LP leg of a metapool. Reserve
        // simulation remains limited to complete non-meta, non-LP rows.
        const poolCoins = coinBalances.map(({ coin, decimals }) => {
          if (
            !coin.address?.trim() ||
            decimals == null ||
            !Number.isInteger(decimals) ||
            decimals < 0 ||
            decimals > 255 ||
            !Number.isFinite(coin.usdPrice) || !(coin.usdPrice > 0)
          ) {
            return null;
          }
          return {
            address: coin.address,
            symbol: coin.symbol,
            decimals,
            usdPrice: coin.usdPrice,
            isBasePoolLpToken: coin.isBasePoolLpToken === true,
          };
        });
        const executionCoins = coinBalances.map(({ raw, usdBalance }, index) => {
          const identity = poolCoins[index];
          const balance = identity != null && raw != null ? raw / 10 ** identity.decimals : null;
          if (
            identity == null ||
            identity.isBasePoolLpToken ||
            balance == null || !Number.isFinite(balance) ||
            usdBalance == null || !Number.isFinite(usdBalance) ||
            balance <= 0
          ) return null;
          return {
            address: identity.address,
            symbol: identity.symbol,
            decimals: identity.decimals,
            balance,
            usdPrice: identity.usdPrice,
          };
        });
        const poolIdentityComplete = poolCoins.every((coin) => coin !== null);
        const retainCompositePoolIdentity = shouldRetainCurveCompositePoolIdentity(
          chain,
          pool.address,
        );
        const underlyingCoins = pool.underlyingCoins?.map((coin) => {
          const decimals = parseStrictFiniteDecimal(coin.decimals);
          if (
            !coin.address?.trim() ||
            !coin.symbol?.trim() ||
            decimals == null ||
            !Number.isInteger(decimals) ||
            decimals < 0 ||
            decimals > 255 ||
            !Number.isFinite(coin.usdPrice) || !(coin.usdPrice > 0)
          ) return null;
          return {
            address: coin.address,
            symbol: coin.symbol,
            decimals,
            usdPrice: coin.usdPrice,
          };
        });
        const underlyingIdentityComplete =
          underlyingCoins != null &&
          underlyingCoins.length >= 2 &&
          underlyingCoins.length <= 8 &&
          underlyingCoins.every((coin) => coin !== null);
        const executionComplete =
          pool.isMetaPool !== true &&
          pool.coins.length >= 2 &&
          pool.coins.length <= 8 &&
          executionCoins.every((coin) => coin !== null);

        const liteNgCoins = !executionComplete && lite && !pool.isMetaPool &&
          pool.registryId === "factory-stable-ng" && coinBalances.every(({ coin, decimals }) =>
            !coin.isBasePoolLpToken && decimals != null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36)
          ? coinBalances.map(({ coin, decimals }) => ({ address: coin.address, symbol: coin.symbol, decimals: decimals! }))
          : undefined;
        const permanentLiquidity = resolvePermanentLiquidity(chain, pool.address, pool.totalSupply);
        const curveBasePoolOverlap = resolveCurveBasePoolOverlap(chain, pool, coinBalances);
        const entry: CurvePoolEntry = {
          poolAddress: pool.address,
          apiIsBroken: false,
          A,
          balanceRatio,
          ...(balanceRatioById ? { balanceRatioById } : {}),
          // A metapool's TVL includes its base-LP leg: that leg is the counterparty
          // depth, and no tracked coin is credited with it through this pool.
          tvl: pool.usdTotal,
          registryId: pool.registryId ?? "",
          isMetaPool: pool.isMetaPool ?? false,
          ...(pool.basePoolAddress && retainCompositePoolIdentity
            ? { basePoolAddress: pool.basePoolAddress }
            : {}),
          creationTs: pool.creationTs ?? 0,
          balanceDetails,
          tokenPrices,
          ...(permanentLiquidity ? { permanentLiquidity } : {}),
          ...(curveBasePoolOverlap ? { curveBasePoolOverlap } : {}),
          priceObservedAt: null,
          ...(poolIdentityComplete && retainCompositePoolIdentity
            ? { poolCoins: poolCoins as NonNullable<CurvePoolEntry["poolCoins"]> }
            : {}),
          ...(underlyingIdentityComplete && retainCompositePoolIdentity
            ? {
                underlyingCoins:
                  underlyingCoins as NonNullable<CurvePoolEntry["underlyingCoins"]>,
              }
            : {}),
          ...(liteNgCoins ? { liteNgCoins } : {}),
          ...(executionComplete
            ? { executionCoins: executionCoins as NonNullable<CurvePoolEntry["executionCoins"]> }
            : {}),
        };
        const curveCoinAddresses = pool.coins.map((coin) => coin.address);
        const hasCompleteCurveCoinAddresses = curveCoinAddresses.every(
          (address): address is string => typeof address === "string" && address.trim().length > 0,
        );
        if (!hasCompleteCurveCoinAddresses) curveIncompleteCensusChains.add(canonicalExitRouteChain(chain));
        const observations: [string, DexPriceObs][] = [];
        // Extract per-token price observations for DEX cross-validation
        // Filter: pool TVL >= $50K, balance ratio >= 0.3, coin has valid usdPrice
        // API Core can infer its USD prices from this same pool, without an observation clock.
        if (!lite && pool.usdTotal >= DEX_PRICE_OBSERVATION_MIN_TVL_USD && balanceRatio != null && balanceRatio >= 0.3) {
          const identity = buildPoolIdentity({
            chain,
            protocol: "curve",
            poolAddressOrId: pool.address,
            tokenAddresses: hasCompleteCurveCoinAddresses ? curveCoinAddresses : [],
            poolType: isCryptoSwap(pool.registryId ?? "") ? "curve-cryptoswap" : "curve-stableswap",
            isStable: true,
          });
          for (const coin of pool.coins) {
            if (!coin.usdPrice || coin.usdPrice <= 0) continue;
            const resolved = resolveTrackedStablecoinId(
              { chain, address: typeof coin.address === "string" ? coin.address : "", symbol: coin.symbol },
              { chainAddressToId, symbolToChainScopedIds },
            );
            if (resolved.status !== "matched" || !resolved.stablecoinId) continue;
            if (!isPlausibleDexObservationPrice(resolved.stablecoinId, coin.usdPrice, references)) continue;
            tokenPrices[resolved.stablecoinId] = coin.usdPrice;
            observations.push([resolved.stablecoinId, {
              price: coin.usdPrice,
              observedAt: null,
              tvl: pool.usdTotal,
              chain,
              protocol: "curve",
              ...buildDexPriceObservationIdentity(identity),
              sourceFamily: "direct_api",
            }]);
          }
        }
        if (physicalId && prior !== null && poolIdentityComplete && balanceComplete &&
            pool.usdTotal >= 0 && pool.registryId?.trim() &&
            curveCoinAddresses.every((address) => canonicalEvmAddress(address) != null) &&
            new Set(curveCoinAddresses.map((address) => address.toLowerCase())).size === curveCoinAddresses.length &&
            coinBalances.some(({ coin }) => chainAddressToId.has(`${chain}:${coin.address.toLowerCase()}`))) {
          const candidate: NativePoolCandidate = {
            chain, physicalId, protocol: "curve", curve: entry,
            tokens: poolCoins.map((coin) => ({ ...coin!, address: coin!.address.toLowerCase() })),
            balances: coinBalances.map(({ raw, decimals }) => raw! / 10 ** decimals!),
            tvlUsd: Math.min(pool.usdTotal, totalUsd),
            creationTs: Number.isSafeInteger(pool.creationTs) && pool.creationTs > 0 ? pool.creationTs : null,
            indexedAtSec: null,
          };
          if (!prior || sameCurveReserves(prior, candidate)) {
            nativeByAddress.set(physicalId, candidate);
            reserveTotalByAddress.set(physicalId, totalUsd);
          } else {
            conflictingAliases.add(physicalId);
            quarantineRow(chain);
          }
        }
        prepared.push({ entry, lowerAddress, observations });
      } catch (err) {
        quarantineRow(chain, err);
      }
    }
    // Project only after comparing every alias, so no arrival order can leak
    // a conflicting reserve or price into the native inventory.
    for (const { entry, lowerAddress, observations } of prepared) {
      if (conflictingAliases.has(lowerAddress)) continue;
      curvePoolMap.set(`${chain}:${lowerAddress}`, entry);

      for (const [stablecoinId, observation] of observations) {
        const obs = priceObservations.get(stablecoinId) ?? [];
        obs.push(observation);
        priceObservations.set(stablecoinId, obs);
      }
    }
    // Positive proof and conclusive negative observations require the same census clock.
    if (!freshCensus) continue;
    for (const candidate of nativeByAddress.values()) {
      if (!candidate || conflictingAliases.has(candidate.physicalId)) continue;
      if (candidate.tvlUsd < DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
        const reserveTotalUsd = reserveTotalByAddress.get(candidate.physicalId);
        if (reserveTotalUsd != null && reserveTotalUsd < DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
          recordBelowFloorReserve(belowFloorKeys, canonicalExitRouteScopedKey(chain, candidate.physicalId), reserveTotalUsd);
        }
        continue;
      }
      candidate.curve.censusReservesConfirmed = true;
      nativeCandidates.push(candidate);
    }
  }
  if (curveIncompleteCensusChains.size > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "curve-census-incomplete",
      message: "Quarantined malformed Curve census rows",
      metadata: { quarantinedRowsByChain },
    });
  }
  logWorkerEvent({
    scope: "lib",
    job: "sync-dex-liquidity",
    level: "info",
    event: "curve-pools-indexed",
    message: "Indexed Curve pools and price observations",
    metadata: { curvePoolCount: curvePoolMap.size, priceObservationCount: priceObservations.size },
  });

  return {
    nativeCandidates,
    belowFloorKeys,
    curvePoolMap,
    curveIncompleteCensusChains,
    priceObservations,
  };
}
