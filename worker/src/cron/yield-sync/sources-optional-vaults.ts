import { z } from "zod";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { getCronJobMeta } from "@shared/lib/cron-jobs";
import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { isRecord } from "@shared/lib/type-guards";
import { MORPHO_NET_YIELD_SOURCES, OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { CHAIN_META, normalizeChainId } from "@shared/types/chain-identity";
import { FetchRequestNotStartedError, throwIfAborted } from "../../lib/abort";
import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { USER_AGENT } from "../../lib/constants";
import { DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES, fetchJsonWithRetry, fetchWithRetry } from "../../lib/fetch-retry";
import { getCache } from "../../lib/db-cache";
import {
  morphoRateLimitCacheKey,
  MORPHO_RATE_LIMIT_BACKOFF_REASON,
  parseMorphoRateLimitBackoff,
  persistMorphoRateLimitBackoff,
  resolveMorphoRateLimitBackoff,
  type MorphoRateLimitBackoff,
} from "../../lib/morpho-rate-limit";
import { cancelResponseBodyQuietly, readResponseJsonWithinLimitWithSignal } from "../../lib/response-body";
import { logWorkerEvent } from "../../lib/structured-log";
import { PENDLE_SUPPLEMENTAL_FETCH_CADENCE_SEC, STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import { MIN_LENDING_POOL_TVL_USD } from "../../lib/yield-config/policy";
import { isDeterministicApyWithinSanityBounds } from "../yield-helpers";
import {
  createOptionalSourceBudget,
  fetchProtocolJson,
  getFiniteNumber,
  OPTIONAL_PROTOCOL_API_BUDGET_MS,
  OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
} from "./sources-rpc";
import { buildMorphoFilters, resolveMorphoTrackedAsset } from "./optional-source-identity";
import type { ResolvedYield, ResolvedYieldCandidate } from "./types";

const KongYboldVaultFields = {
  address: z.string(),
  asset: z.object({ address: z.string() }),
  meta: z.object({ isRetired: z.boolean() }),
};
const KongYboldResponseSchema = z.object({
  data: z.object({
    ybold: z.object(KongYboldVaultFields),
    staked: z.object({
      ...KongYboldVaultFields,
      tvl: z.object({ close: z.number() }),
      apy: z.object({ weeklyNet: z.number(), monthlyNet: z.number(), blockTime: z.string().regex(/^[0-9]+$/) }),
    }),
  }),
});

const YEARN_YBOLD_VAULT = "0x9f4330700a36b29952869fac9b33f45eedd8a3d8";
const YEARN_YSYBOLD_VAULT = "0x23346b04a7f55b8760e5860aa5a77383d63491cd";
const LIQUITY_BOLD_TOKEN = "0x6440f144b7e50d6a8439336510312d2f54beb01d";
const YEARN_YBOLD_MIN_TVL_USD = 100_000;
const YEARN_YBOLD_MAX_APY_PERCENT = 100;

/**
 * Yearn's first-party yBOLD numbers, read from its Kong API.
 *
 * yBOLD itself holds a flat 1.0 price-per-share: Yearn routes the Liquity V2
 * Stability Pool return to holders who stake yBOLD into `ysyBOLD`, so the
 * published yield is the staked vault's and unstaked yBOLD earns nothing.
 * `weeklyNet` is the staked share price's 7-day return and `monthlyNet` its
 * 30-day one. TVL is the staked vault's: unstaked yBOLD earns no part of it.
 *
 * Every unusable answer throws, so the run records the source as failed. The
 * identity checks stop a Yearn restructure from publishing an unrelated
 * vault's return under yBOLD.
 */
export async function fetchYearnYboldSource(signal?: AbortSignal): Promise<ResolvedYield> {
  const result = await fetchJsonWithRetry<unknown>(
    "https://kong.yearn.fi/api/gql",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify({
        query: `query($chainId: Int!, $ybold: String!, $staked: String!) {
  ybold: vault(chainId: $chainId, address: $ybold) { address asset { address } meta { isRetired } }
  staked: vault(chainId: $chainId, address: $staked) { address asset { address } tvl { close } apy { weeklyNet monthlyNet blockTime } meta { isRetired } }
}`,
        variables: { chainId: 1, ybold: YEARN_YBOLD_VAULT, staked: YEARN_YSYBOLD_VAULT },
      }),
      signal,
    },
    0,
    { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
  );
  if (!result?.response.ok) throw new Error(`Yearn Kong yBOLD request failed (${result?.response.status ?? "no response"})`);
  const payload = KongYboldResponseSchema.safeParse(result.body);
  if (!payload.success) throw new Error("Yearn Kong yBOLD response is malformed or incomplete");
  const { ybold, staked } = payload.data.data;
  if (
    ybold.address.toLowerCase() !== YEARN_YBOLD_VAULT || ybold.asset.address.toLowerCase() !== LIQUITY_BOLD_TOKEN
    || staked.address.toLowerCase() !== YEARN_YSYBOLD_VAULT || staked.asset.address.toLowerCase() !== YEARN_YBOLD_VAULT
  ) throw new Error("Yearn Kong yBOLD vault identity changed");
  if (ybold.meta.isRetired || staked.meta.isRetired) throw new Error("Yearn retired a yBOLD vault");

  const sourceTvlUsd = staked.tvl.close;
  if (sourceTvlUsd < YEARN_YBOLD_MIN_TVL_USD) throw new Error(`Yearn staked yBOLD TVL ${sourceTvlUsd} is below the publication floor`);
  const apy = staked.apy.weeklyNet * 100;
  if (apy < 0 || apy > YEARN_YBOLD_MAX_APY_PERCENT) throw new Error(`Yearn staked yBOLD 7-day return ${apy}% is outside the accepted range`);
  const providerApy30d = staked.apy.monthlyNet * 100;
  if (providerApy30d < 0 || providerApy30d > YEARN_YBOLD_MAX_APY_PERCENT) throw new Error(`Yearn staked yBOLD 30-day return ${providerApy30d}% is outside the accepted range`);
  const sourceFetchedAt = Math.floor(Date.now() / 1000);
  const sourceObservedAt = Number(staked.apy.blockTime);
  if (sourceObservedAt <= 0 || sourceObservedAt > sourceFetchedAt) throw new Error("Yearn staked yBOLD observation time is invalid");

  return {
    currentApy: apy,
    apyBase: apy,
    apyReward: null,
    providerApy30d,
    sourcePool: YEARN_YBOLD_VAULT,
    sourceTvlUsd,
    dataSource: "protocol-api",
    exchangeRate: null,
    sourceKey: OPTIONAL_YIELD_SOURCES.ybold.sourceKey,
    yieldSource: OPTIONAL_YIELD_SOURCES.ybold.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.ybold.yieldType,
    sourceObservedAt,
    sourceFetchedAt,
    comparisonAnchorObservedAt: null,
  };
}

const MORPHO_REST_BASE_URL = "https://api.morpho.org";
const ETHEREUM_USDC_ADDRESS = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ETHEREUM_USDC_DECIMALS = 6;
const MORPHO_FEE_WAD_MAX = 10n ** 18n;
const MORPHO_PRICE_FUTURE_SKEW_SEC = 5 * 60;
const MORPHO_REST_MAX_RESPONSE_BYTES = 32 * 1024;
const MORPHO_REST_LIST_MAX_RESPONSE_BYTES = 1024 * 1024;
const MORPHO_REST_LIST_LIMIT = 1000;
const MORPHO_REST_LIST_MAX_PAGES = 10;
const MORPHO_REST_CONCURRENCY = getCronJobMeta("sync-yield-supplemental")!.maxConnections!;

function parseUnsignedBigInt(value: unknown): bigint | null {
  return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null;
}

function parseMorphoUnixTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseMorphoRestStateTotalAssets(
  stateBody: Record<string, unknown>,
  expectedChainId: number,
  expectedVaultAddressLower: string,
): bigint | null {
  if (stateBody.data === null) return null;
  if (!isRecord(stateBody.data)) throw new Error("Malformed Morpho vault state");
  if (
    stateBody.data.chain_id !== expectedChainId ||
    typeof stateBody.data.address !== "string" ||
    stateBody.data.address.toLowerCase() !== expectedVaultAddressLower
  ) {
    throw new Error("Morpho vault state identity mismatch");
  }
  if (stateBody.data.total_assets === undefined) throw new Error("Incomplete Morpho vault state");
  if (stateBody.data.total_assets === null) return null;
  const totalAssetsRaw = parseUnsignedBigInt(stateBody.data.total_assets);
  if (totalAssetsRaw == null) throw new Error("Malformed Morpho vault state");
  return totalAssetsRaw > 0n ? totalAssetsRaw : null;
}

function parseMorphoRestLatestApyPoint(
  historyBody: Record<string, unknown>,
  expectedChainId: number,
  expectedVaultAddressLower: string,
  referenceSec: number,
  apyCheckedAtSec: number,
): { netApy: number; sourceObservedAt: number } | null {
  const historyParams = historyBody.params;
  if (
    !isRecord(historyParams) ||
    (historyParams.chain_id !== String(expectedChainId) && historyParams.chain_id !== expectedChainId) ||
    typeof historyParams.vault_address !== "string" ||
    historyParams.vault_address.toLowerCase() !== expectedVaultAddressLower
  ) {
    throw new Error("Morpho vault APY history identity mismatch");
  }
  if (historyBody.data === null) return null;
  if (!Array.isArray(historyBody.data)) throw new Error("Malformed Morpho vault APY history");
  if (historyBody.data.length === 0) return null;

  let latestPoint: Record<string, unknown> | null = null;
  let sourceObservedAt = -Infinity;
  const lastHistoryItem: unknown = historyBody.data[historyBody.data.length - 1];
  for (const point of historyBody.data) {
    if (!isRecord(point) || point.timestamp === undefined || point.apy === undefined) {
      throw new Error("Incomplete Morpho vault APY history");
    }
    if (point.timestamp === null) {
      if (point === lastHistoryItem) return null;
      continue;
    }
    const ts = parseMorphoUnixTimestamp(point.timestamp);
    if (ts == null) throw new Error("Malformed Morpho vault APY history");
    if (ts >= sourceObservedAt) {
      sourceObservedAt = ts;
      latestPoint = point;
    }
  }
  if (!latestPoint) return null;
  if (latestPoint.apy === null) return null;
  if (typeof latestPoint.apy !== "number") throw new Error("Malformed Morpho vault APY history");
  const netApy = getFiniteNumber(latestPoint.apy);
  if (netApy == null) return null;

  if (
    sourceObservedAt > Math.min(referenceSec, apyCheckedAtSec) ||
    (referenceSec - sourceObservedAt) * 1000 > STALE_THRESHOLD_MS
  ) {
    return null;
  }
  return { netApy, sourceObservedAt };
}

function parseMorphoRestTokenPrice(
  priceBody: Record<string, unknown>,
  expectedChainId: number,
  expectedAssetAddressLower: string,
  referenceSec: number,
  fetchedAtSec: number,
): number | null {
  if (priceBody.data === null) return null;
  if (
    !isRecord(priceBody.data) ||
    priceBody.data.chain_id !== expectedChainId ||
    typeof priceBody.data.address !== "string" ||
    priceBody.data.address.toLowerCase() !== expectedAssetAddressLower
  ) {
    throw new Error("Morpho token price identity mismatch");
  }
  if (priceBody.data.price === undefined || priceBody.data.timestamp === undefined) {
    throw new Error("Incomplete Morpho token price");
  }
  if (priceBody.data.price === null || priceBody.data.timestamp === null) return null;
  if (typeof priceBody.data.price !== "number") throw new Error("Malformed Morpho token price");
  const assetPriceUsd = getFiniteNumber(priceBody.data.price);
  const priceTimestamp = parseMorphoUnixTimestamp(priceBody.data.timestamp);
  if (priceTimestamp == null) throw new Error("Malformed Morpho token price");

  const maxPriceTimestamp = Math.min(fetchedAtSec, referenceSec + MORPHO_PRICE_FUTURE_SKEW_SEC);
  if (
    assetPriceUsd == null ||
    assetPriceUsd <= 0 ||
    priceTimestamp > maxPriceTimestamp ||
    (referenceSec - priceTimestamp) * 1000 > STALE_THRESHOLD_MS
  ) {
    return null;
  }
  return assetPriceUsd;
}

async function fetchMorphoRestJson(
  db: D1Database,
  path: string,
  signal: AbortSignal,
  errorMessage: string,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal);
  let backoff: MorphoRateLimitBackoff | undefined;
  const result = await fetchJsonWithRetry<unknown>(
    `${MORPHO_REST_BASE_URL}/v0${path}`,
    { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal },
    0,
    {
      timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
      maxResponseBytes: MORPHO_REST_MAX_RESPONSE_BYTES,
      onResponse(response) {
        if (response.status === 429) backoff = resolveMorphoRateLimitBackoff(response, Date.now());
      },
    },
  );
  if (backoff) {
    await persistMorphoRateLimitBackoff(db, backoff, Math.floor(Date.now() / 1000), "yield-direct");
    throw new Error(MORPHO_RATE_LIMIT_BACKOFF_REASON);
  }
  if (!result?.response.ok || !isRecord(result.body)) {
    throw new Error(errorMessage);
  }
  return result.body;
}

export async function fetchMorphoNetVaultSource(
  config: typeof MORPHO_NET_YIELD_SOURCES[keyof typeof MORPHO_NET_YIELD_SOURCES],
  startSec: number,
  signal: AbortSignal,
  db: D1Database,
): Promise<ResolvedYield | null> {
  const row = await getCache(db, morphoRateLimitCacheKey("yield-direct"), signal);
  if (parseMorphoRateLimitBackoff(row?.value, Math.floor(Date.now() / 1000), "yield-direct")) {
    throw new Error(MORPHO_RATE_LIMIT_BACKOFF_REASON);
  }
  const vaultKey = `1:${config.vaultAddress}`;

  const vaultBody = await fetchMorphoRestJson(db, `/vaults-v1/${vaultKey}`, signal, "Morpho V1 vault query failed");
  const vault = vaultBody.data;
  if (
    !isRecord(vault) ||
    vault.chain_id !== 1 ||
    typeof vault.address !== "string" ||
    vault.address.toLowerCase() !== config.vaultAddress
  ) {
    throw new Error("Morpho V1 vault identity mismatch");
  }
  if (
    !isRecord(vault.asset) ||
    typeof vault.asset.address !== "string" ||
    vault.asset.address.toLowerCase() !== ETHEREUM_USDC_ADDRESS ||
    vault.asset.decimals !== ETHEREUM_USDC_DECIMALS
  ) {
    throw new Error("Morpho V1 vault asset identity mismatch");
  }
  if (vault.fee_wad === undefined) throw new Error("Incomplete Morpho V1 vault metadata");
  if (vault.fee_wad === null) return null;
  const feeWad = parseUnsignedBigInt(vault.fee_wad);
  if (feeWad == null) throw new Error("Malformed Morpho V1 vault metadata");
  if (feeWad <= 0n || feeWad > MORPHO_FEE_WAD_MAX) return null;

  const stateBody = await fetchMorphoRestJson(
    db,
    `/vaults-v1/${vaultKey}/state`,
    signal,
    "Morpho V1 vault state query failed",
  );
  const totalAssetsRaw = parseMorphoRestStateTotalAssets(stateBody, 1, config.vaultAddress);
  if (totalAssetsRaw == null) return null;

  const historyBody = await fetchMorphoRestJson(
    db,
    `/vaults-v1/${vaultKey}/apy/history?lookback=seven_days`,
    signal,
    "Morpho V1 vault APY history query failed",
  );
  const apyCheckedAt = Math.floor(Date.now() / 1000);
  const latestApy = parseMorphoRestLatestApyPoint(historyBody, 1, config.vaultAddress, startSec, apyCheckedAt);
  if (latestApy == null) return null;

  const currentApy = latestApy.netApy * 100;
  if (currentApy < -100 || !isDeterministicApyWithinSanityBounds(currentApy)) return null;

  const priceBody = await fetchMorphoRestJson(
    db,
    `/tokens/1:${ETHEREUM_USDC_ADDRESS}/price`,
    signal,
    "Morpho V1 token price query failed",
  );
  const sourceFetchedAt = Math.floor(Date.now() / 1000);
  const assetPriceUsd = parseMorphoRestTokenPrice(priceBody, 1, ETHEREUM_USDC_ADDRESS, startSec, sourceFetchedAt);
  if (assetPriceUsd == null) return null;

  const totalAssets = finiteDecimalNumberFromBigInt(totalAssetsRaw, ETHEREUM_USDC_DECIMALS);
  const sourceTvlUsd = totalAssets != null ? totalAssets * assetPriceUsd : null;
  if (sourceTvlUsd == null || !Number.isFinite(sourceTvlUsd) || sourceTvlUsd <= 0) return null;

  return {
    currentApy,
    apyBase: currentApy,
    apyReward: null,
    sourcePool: config.corroboratingPoolId,
    sourceTvlUsd,
    dataSource: "protocol-api",
    exchangeRate: null,
    sourceKey: config.sourceKey,
    yieldSource: config.yieldSource,
    yieldType: config.yieldType,
    project: config.venueProtocol,
    chain: "ethereum",
    sourceObservedAt: latestApy.sourceObservedAt,
    sourceFetchedAt,
    comparisonAnchorObservedAt: null,
  };
}

interface PendleAllMarket {
  name?: string;
  protocol?: string;
  address?: string;
  chainId?: number;
  isActive?: boolean;
  expiry?: string;
  underlyingAsset?: string;
  details?: {
    impliedApy?: number;
    liquidity?: number;
  };
  categoryIds?: string[];
}

const KongVaultSchema = z.object({
  address: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  yearn: z.boolean().nullable().optional(),
  asset: z.object({
    symbol: z.string().nullable().optional(),
    address: z.string().nullable().optional(),
  }).nullable().optional(),
  tvl: z.object({ close: z.number().nullable().optional() }).nullable().optional(),
  apy: z.object({
    net: z.number().nullable().optional(),
    blockTime: z.string().nullable().optional(),
  }).nullable().optional(),
  meta: z.object({
    category: z.string().nullable().optional(),
    isRetired: z.boolean().nullable().optional(),
  }).nullable().optional(),
});
const KongVaultsResponseSchema = z.object({
  data: z.object({ vaults: z.array(z.unknown()).nullable().optional() }).nullable().optional(),
  // Read by `hasGraphqlErrorTouchingField` to decide whether the vault list is complete.
  errors: z.unknown().optional(),
});

const BeefyVaultSchema = z.object({
  id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  assets: z.array(z.unknown()).nullable().optional(),
  status: z.string().nullable().optional(),
  chain: z.string().nullable().optional(),
  tokenAddress: z.string().nullable().optional(),
});
const BeefyVaultsSchema = z.array(z.unknown());
/** `/apy` and `/tvl` can carry non-numeric/unreferenced entries; active vaults validate their own lookups. */
const BeefyApySchema = z.record(z.string(), z.unknown());
const BeefyTvlSchema = z.record(z.string(), z.unknown());
type BeefyTvlPayload = z.infer<typeof BeefyTvlSchema>;

const BEEFY_CHAIN_ALIASES: Record<string, string> = {
  avax: "avalanche",
  one: "harmony",
  zkevm: "polygon-zkevm",
};

/**
 * B1: supplemental fetchers report whether an HTTP/parse failure or a partial
 * pagination ended the run early, so the writer can retain the previous family
 * snapshot instead of publishing a fresh, incomplete one.
 */
export interface SupplementalFamilyFetchResult {
  candidates: ResolvedYieldCandidate[];
  degraded: boolean;
  /** Machine-readable cause when degraded (R4). */
  degradedReason?: string;
  /** A 429's retry window, persisted by the supplemental producer. */
  rateLimited?: SupplementalRateLimitBackoff;
}

interface SupplementalRateLimitBackoff {
  backoffSec: number;
  source: "retry-after" | "x-ratelimit-weekly-reset" | "x-ratelimit-reset" | "default";
}

const PENDLE_MAX_BACKOFF_SEC = 7 * 86400;
const PENDLE_UNAUTHENTICATED_WEEKLY_BACKOFF_CAP_SEC = 12 * 3600;
const PENDLE_SUPPORTED_CHAIN_IDS = new Set([1, 42161, 8453]);
const PENDLE_ALL_MARKETS_URL = "https://api-v2.pendle.finance/core/v1/markets/all";

/**
 * Respect the exhausted quota window, not the weekly reset on an ordinary
 * minute-limit response. Unauthenticated Worker fetches share Cloudflare egress
 * IPs with other tenants, so cap weekly-reset backoffs to 12 hours instead of
 * locking the lane out for up to 7 days past its 48h stale threshold; keyed
 * runs own their quota and keep the full weekly bound.
 */
function resolvePendleRateLimitBackoff(
  response: Response,
  nowMs: number,
  authenticated = false,
): SupplementalRateLimitBackoff {
  const retryAfterSec = parseRetryAfterSeconds(response.headers.get("Retry-After"), { nowMs });
  const weeklyRemaining = response.headers.get("x-ratelimit-weekly-remaining");
  const weeklyExhausted = weeklyRemaining != null && Number(weeklyRemaining) === 0;
  const resetHeaders = weeklyExhausted || (weeklyRemaining == null && !retryAfterSec)
    ? ["x-ratelimit-weekly-reset", "x-ratelimit-reset"] as const
    : ["x-ratelimit-reset"] as const;
  let backoffSec = retryAfterSec && retryAfterSec > 0 ? retryAfterSec : 0;
  let source: SupplementalRateLimitBackoff["source"] = backoffSec ? "retry-after" : "default";
  for (const header of resetHeaders) {
    const resetSec = Number(response.headers.get(header));
    const delaySec = resetSec - Math.floor(nowMs / 1000);
    if (Number.isSafeInteger(resetSec) && delaySec > backoffSec) {
      backoffSec = delaySec;
      source = header;
    }
  }
  const maxBackoffSec =
    !authenticated && source === "x-ratelimit-weekly-reset"
      ? PENDLE_UNAUTHENTICATED_WEEKLY_BACKOFF_CAP_SEC
      : PENDLE_MAX_BACKOFF_SEC;
  return {
    backoffSec: backoffSec > 0 ? Math.min(backoffSec, maxBackoffSec) : PENDLE_SUPPLEMENTAL_FETCH_CADENCE_SEC,
    source,
  };
}

function parsePendleUnderlyingAddress(underlyingAsset: unknown, chainId: number): string | null {
  if (!isNonEmptyString(underlyingAsset)) return null;
  const prefix = `${chainId}-`;
  if (!underlyingAsset.startsWith(prefix)) return null;
  const address = underlyingAsset.slice(prefix.length).trim();
  return address.length > 0 ? address : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function resolveBeefyCanonicalChain(chain: string | null | undefined): string | null {
  if (!isNonEmptyString(chain)) return null;
  const alias = BEEFY_CHAIN_ALIASES[chain.toLowerCase()];
  return normalizeChainId(alias ?? chain);
}

function resolveBeefyTvl(tvlMap: BeefyTvlPayload, chain: string, vaultId: string): number | null {
  const evmChainId = CHAIN_META[chain]?.evmChainId;
  if (evmChainId != null) {
    const chainTvlMap = tvlMap[String(evmChainId)];
    if (isRecord(chainTvlMap)) {
      const value = chainTvlMap[vaultId];
      return typeof value === "number" ? value : null;
    }
  }

  const flatTvl = tvlMap[vaultId];
  return typeof flatTvl === "number" ? flatTvl : null;
}

const PENDLE_MIN_EXPIRY_DAYS = 3;
const PENDLE_MAX_EXPIRY_YEARS = 5;
const PENDLE_MAX_IMPLIED_APY = 1;
const PENDLE_MIN_TVL_USD = 100_000;
const KONG_MIN_TVL_USD = 100_000;
const BEEFY_MAX_APY = 0.5;
const BEEFY_MIN_TVL_USD = 100_000;

function isSanePendleExpiry(expiry: string, nowMs: number): boolean {
  const expiryMs = Date.parse(expiry);
  if (!Number.isFinite(expiryMs)) return false;

  const minExpiryMs = nowMs + PENDLE_MIN_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  const maxExpiryMs = nowMs + PENDLE_MAX_EXPIRY_YEARS * 365.25 * 24 * 60 * 60 * 1000;
  return expiryMs >= minExpiryMs && expiryMs <= maxExpiryMs;
}

function buildSupplementalCandidate(
  identity: Omit<ResolvedYieldCandidate, "yield">,
  currentApy: number,
  sourcePool: string,
  sourceTvlUsd: number,
  sourceKey: string,
  yieldSource: string,
  yieldType: NonNullable<ResolvedYield["yieldType"]>,
  sourceFetchedAt: number,
  sourceObservedAt: number | null = null,
  // A total-only provider APY carries no base/reward split: pass `null` so the
  // decomposition stays unknown instead of claiming a zero reward share.
  apyBase: number | null = currentApy,
): ResolvedYieldCandidate {
  return {
    ...identity,
    yield: {
      currentApy,
      apyBase,
      apyReward: null,
      sourcePool,
      sourceTvlUsd,
      dataSource: "protocol-api",
      exchangeRate: null,
      sourceKey,
      yieldSource,
      yieldType,
      sourceObservedAt,
      sourceFetchedAt,
      comparisonAnchorObservedAt: null,
    },
  };
}

type MorphoSupplementalFetchOutcome =
  | { kind: "ok"; body: Record<string, unknown> }
  | { kind: "rate-limited"; rateLimited: SupplementalRateLimitBackoff }
  | { kind: "http-error" }
  | { kind: "malformed" };

interface TrackedMorphoVault {
  version: "v1" | "v2";
  chainId: number;
  chain: string;
  vaultAddress: string;
  vaultAddressLower: string;
  name: string;
  assetAddress: string;
  assetAddressLower: string;
  assetSelector: string;
  stablecoinId: string;
  symbol: string;
  decimals: number;
}

export async function fetchMorphoVaultSources(
  signal?: AbortSignal,
  reviewedV2Vaults?: ReadonlyMap<string, string>,
): Promise<SupplementalFamilyFetchResult> {
  const budget = createOptionalSourceBudget("Morpho vault sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  const rateLimitController = new AbortController();
  const requestSignal = AbortSignal.any([budget.signal, rateLimitController.signal]);
  let sharedRateLimited: SupplementalRateLimitBackoff | null = null;

  const fetchMorphoSupplementalRestJson = async (
    path: string,
    maxResponseBytes: number,
    apiVersion: "v0" | "v1" = "v0",
  ): Promise<MorphoSupplementalFetchOutcome> => {
    if (sharedRateLimited) return { kind: "rate-limited", rateLimited: sharedRateLimited };
    throwIfAborted(budget.budgetController.signal);
    if (signal?.aborted) throwIfAborted(signal);
    try {
      const response = await fetchWithRetry(
        `${MORPHO_REST_BASE_URL}/${apiVersion}${path}`,
        {
          headers: { Accept: "application/json", "User-Agent": USER_AGENT },
          signal: requestSignal,
        },
        1,
        {
          timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
          deadlineMs: budget.deadlineMs,
          passthroughStatuses: [429],
          waitOnPassthrough429: false,
          beforeRequest: () => sharedRateLimited == null,
        },
      );
      if (sharedRateLimited) {
        if (response) await cancelResponseBodyQuietly(response);
        return { kind: "rate-limited", rateLimited: sharedRateLimited };
      }
      if (!response) return { kind: "http-error" };
      if (response.status === 429) {
        const rateLimited = resolveMorphoRateLimitBackoff(response, Date.now());
        await cancelResponseBodyQuietly(response);
        if (!sharedRateLimited) {
          sharedRateLimited = rateLimited;
          rateLimitController.abort(new Error("Morpho REST API rate limited"));
        }
        return { kind: "rate-limited", rateLimited };
      }
      if (response.status !== 200) {
        await cancelResponseBodyQuietly(response);
        return { kind: "http-error" };
      }
      const remainingMs = budget.deadlineMs - Date.now();
      if (remainingMs <= 0) {
        await cancelResponseBodyQuietly(response);
        throw new FetchRequestNotStartedError("deadline-exceeded", 1);
      }
      const bodyTimeout = createTimeoutSignal({
        timeoutMs: Math.min(OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS, remainingMs),
        timeoutReason: new DOMException("Morpho REST response body timed out", "TimeoutError"),
        parentSignal: requestSignal,
      });
      try {
        const body = await readResponseJsonWithinLimitWithSignal<unknown>(
          response,
          maxResponseBytes,
          bodyTimeout.signal,
        );
        if (!isRecord(body)) return { kind: "malformed" };
        return { kind: "ok", body };
      } finally {
        bodyTimeout.dispose();
      }
    } catch (error) {
      if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
      if (sharedRateLimited) return { kind: "rate-limited", rateLimited: sharedRateLimited };
      if (budget.budgetController.signal.aborted || error instanceof FetchRequestNotStartedError) {
        throw error instanceof Error ? error : new Error(String(error));
      }
      return { kind: "malformed" };
    }
  };

  try {
    const filters = buildMorphoFilters();
    if (filters.assetsByChainAddress.size === 0) return { candidates: [], degraded: false };
    const startSec = Math.floor(Date.now() / 1000);

    // Stage 1: exhaust each directory serially before any token or vault reads.
    const trackedVaults: TrackedMorphoVault[] = [];
    const seenVaultKeys = new Set<string>();
    for (const version of ["v1", "v2"] as const) {
      if (version === "v2" && !reviewedV2Vaults?.size) continue;
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let pageCount = 0;
      while (true) {
        throwIfAborted(budget.budgetController.signal);
        if (pageCount >= MORPHO_REST_LIST_MAX_PAGES) {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        const path = cursor
          ? `/vaults-${version}?limit=${MORPHO_REST_LIST_LIMIT}&cursor=${encodeURIComponent(cursor)}`
          : `/vaults-${version}?limit=${MORPHO_REST_LIST_LIMIT}`;
        const outcome = await fetchMorphoSupplementalRestJson(path, MORPHO_REST_LIST_MAX_RESPONSE_BYTES);
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok" || !Array.isArray(outcome.body.data)) {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        pageCount += 1;

        for (const item of outcome.body.data) {
          if (!isRecord(item)) continue;
          if (typeof item.chain_id !== "number" || !Number.isSafeInteger(item.chain_id) || item.chain_id <= 0) {
            continue;
          }
          const chain = normalizeChainId(item.chain_id);
          if (!chain) continue;
          if (!isNonEmptyString(item.vault_address)) continue;
          const vaultAddressLower = canonicalEvmAddress(item.vault_address, { allowZero: false });
          if (!vaultAddressLower) continue;
          const dedupeKey = `${item.chain_id}:${vaultAddressLower}`;
          const expectedId = reviewedV2Vaults?.get(dedupeKey);
          if (version === "v2" && !expectedId) continue;
          const assetAddressLower = canonicalEvmAddress(item.asset_address, { allowZero: false });
          const trackedAsset = resolveMorphoTrackedAsset(filters, chain, assetAddressLower);
          if (expectedId && (version !== "v2" || trackedAsset?.stablecoinId !== expectedId ||
              !isNonEmptyString(item.name) || seenVaultKeys.has(dedupeKey))) {
            return { candidates: [], degraded: true, degradedReason: "morpho-vault-identity-mismatch" };
          }
          if (!trackedAsset || !assetAddressLower || !isNonEmptyString(item.asset_address) ||
              !isNonEmptyString(item.name) || seenVaultKeys.has(dedupeKey)) continue;
          seenVaultKeys.add(dedupeKey);
          trackedVaults.push({
            version,
            chainId: item.chain_id,
            chain,
            vaultAddress: item.vault_address,
            vaultAddressLower,
            name: item.name,
            assetAddress: item.asset_address,
            assetAddressLower,
            assetSelector: `${item.chain_id}:${assetAddressLower}`,
            stablecoinId: trackedAsset.stablecoinId,
            symbol: trackedAsset.symbol,
            decimals: trackedAsset.decimals,
          });
        }

        const nextCursor = outcome.body.cursor;
        if (nextCursor === undefined || nextCursor === null || nextCursor === "") break;
        if (typeof nextCursor !== "string" || seenCursors.has(nextCursor)) {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    }

    if (trackedVaults.length === 0) return { candidates: [], degraded: false };

    // Stage 2: deduplicated underlying token USD prices (missing price degrades family).
    const uniqueAssets = new Map<string, { chainId: number; assetAddressLower: string }>();
    for (const vault of trackedVaults) {
      if (!uniqueAssets.has(vault.assetSelector)) {
        uniqueAssets.set(vault.assetSelector, {
          chainId: vault.chainId,
          assetAddressLower: vault.assetAddressLower,
        });
      }
    }
    const assetList = [...uniqueAssets.entries()];
    const priceByAssetSelector = new Map<string, number>();
    for (let offset = 0; offset < assetList.length; offset += MORPHO_REST_CONCURRENCY) {
      throwIfAborted(budget.budgetController.signal);
      const chunk = assetList.slice(offset, offset + MORPHO_REST_CONCURRENCY);
      const responses = await Promise.all(
        chunk.map(async ([selector, asset]) => ({
          selector,
          asset,
          outcome: await fetchMorphoSupplementalRestJson(`/tokens/${selector}/price`, MORPHO_REST_MAX_RESPONSE_BYTES),
          fetchedAt: Math.floor(Date.now() / 1000),
        })),
      );
      if (sharedRateLimited) {
        return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
      }
      for (const { selector, asset, outcome, fetchedAt } of responses) {
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok") {
          return { candidates: [], degraded: true, degradedReason: "morpho-token-price-unavailable" };
        }
        let priceUsd: number | null;
        try {
          priceUsd = parseMorphoRestTokenPrice(
            outcome.body,
            asset.chainId,
            asset.assetAddressLower,
            startSec,
            fetchedAt,
          );
        } catch {
          return { candidates: [], degraded: true, degradedReason: "morpho-token-price-unavailable" };
        }
        if (priceUsd == null) {
          return { candidates: [], degraded: true, degradedReason: "morpho-token-price-unavailable" };
        }
        priceByAssetSelector.set(selector, priceUsd);
      }
    }

    // Stage 3: vault state reads and $100k TVL pre-filter.
    const eligibleVaults: Array<TrackedMorphoVault & { sourceTvlUsd: number }> = [];
    for (let offset = 0; offset < trackedVaults.length; offset += MORPHO_REST_CONCURRENCY) {
      throwIfAborted(budget.budgetController.signal);
      const chunk = trackedVaults.slice(offset, offset + MORPHO_REST_CONCURRENCY);
      const responses = await Promise.all(
        chunk.map(async (vault) => ({
          vault,
          outcome: await fetchMorphoSupplementalRestJson(
            `/vaults-${vault.version}/${vault.chainId}:${vault.vaultAddressLower}/state`,
            MORPHO_REST_MAX_RESPONSE_BYTES,
            vault.version === "v2" ? "v1" : "v0",
          ),
        })),
      );
      if (sharedRateLimited) {
        return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
      }
      for (const { vault, outcome } of responses) {
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok") {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        let totalAssetsRaw: bigint | null;
        try {
          totalAssetsRaw = parseMorphoRestStateTotalAssets(
            outcome.body,
            vault.chainId,
            vault.vaultAddressLower,
          );
        } catch {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        if (totalAssetsRaw == null) continue;
        if (vault.version === "v2") {
          const state = outcome.body.data;
          const accruedAt = isRecord(state) ? parseMorphoUnixTimestamp(state.last_accrual_timestamp) : null;
          if (accruedAt == null || accruedAt > Math.floor(Date.now() / 1000) + MORPHO_PRICE_FUTURE_SKEW_SEC ||
              (startSec - accruedAt) * 1000 > STALE_THRESHOLD_MS) continue;
        }
        const totalAssets = finiteDecimalNumberFromBigInt(totalAssetsRaw, vault.decimals);
        const assetPriceUsd = priceByAssetSelector.get(vault.assetSelector)!;
        const sourceTvlUsd = totalAssets != null ? totalAssets * assetPriceUsd : null;
        if (sourceTvlUsd == null || !Number.isFinite(sourceTvlUsd) || sourceTvlUsd < MIN_LENDING_POOL_TVL_USD) {
          continue;
        }
        eligibleVaults.push({ ...vault, sourceTvlUsd });
      }
    }

    // Both versions use the clocked seven-day post-fee native APY, including
    // losses. Never substitute apy_excluding_loss or add external incentives.
    const results: ResolvedYieldCandidate[] = [];
    for (let offset = 0; offset < eligibleVaults.length; offset += MORPHO_REST_CONCURRENCY) {
      throwIfAborted(budget.budgetController.signal);
      const chunk = eligibleVaults.slice(offset, offset + MORPHO_REST_CONCURRENCY);
      const responses = await Promise.all(
        chunk.map(async (vault) => ({
          vault,
          outcome: await fetchMorphoSupplementalRestJson(
            `/vaults-${vault.version}/${vault.chainId}:${vault.vaultAddressLower}/apy/history?lookback=seven_days`,
            MORPHO_REST_MAX_RESPONSE_BYTES,
          ),
          apyCheckedAt: Math.floor(Date.now() / 1000),
        })),
      );
      if (sharedRateLimited) {
        return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
      }
      for (const { vault, outcome, apyCheckedAt } of responses) {
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok") {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        let latestApy: { netApy: number; sourceObservedAt: number } | null;
        try {
          latestApy = parseMorphoRestLatestApyPoint(
            outcome.body,
            vault.chainId,
            vault.vaultAddressLower,
            startSec,
            apyCheckedAt,
          );
        } catch {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        if (latestApy == null) continue;
        const currentApy = latestApy.netApy * 100;
        if (currentApy <= 0 || !isDeterministicApyWithinSanityBounds(currentApy)) continue;

        results.push(buildSupplementalCandidate(
          {
            stablecoinId: vault.stablecoinId,
            symbol: vault.symbol,
            chain: vault.chain,
            address: vault.assetAddress,
          },
          currentApy,
          vault.vaultAddress,
          vault.sourceTvlUsd,
          `protocol-api:morpho-vault:${vault.chain}:${vault.vaultAddressLower}${vault.version === "v2" ? ":v2" : ""}`,
          `Morpho: ${vault.name}`,
          "lending-opportunity",
          apyCheckedAt,
          latestApy.sourceObservedAt,
        ));
      }
    }

    return { candidates: results, degraded: budget.budgetController.signal.aborted };
  } catch (error) {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    if (sharedRateLimited) {
      return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
    }
    if (budget.budgetController.signal.aborted || error instanceof FetchRequestNotStartedError) {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-supplemental",
        level: "warn",
        event: "morpho-sources-budget-exhausted",
        message: "Morpho vault sources budget exhausted; continuing without this source family",
      });
      return { candidates: [], degraded: true, degradedReason: "morpho-budget-exhausted" };
    }
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-supplemental",
      level: "warn",
      event: "morpho-sources-failed",
      message: "Morpho vault sources failed",
      error,
    });
    return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
  } finally {
    budget.cleanup();
  }
}

export async function fetchPendleMarketSources(
  signal?: AbortSignal,
  pendleApiKey?: string | null,
): Promise<SupplementalFamilyFetchResult> {
  const results: ResolvedYieldCandidate[] = [];
  const budget = createOptionalSourceBudget("Pendle market sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  const nowMs = Date.now();
  const apiKey = pendleApiKey?.trim() || null;

  try {
    throwIfAborted(budget.budgetController.signal);
    const response = await fetchWithRetry(
      PENDLE_ALL_MARKETS_URL,
      {
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        signal: budget.signal,
      },
      0,
      { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS, passthroughStatuses: [429], waitOnPassthrough429: false },
    );
    if (!response?.ok) {
      if (response?.status === 429) {
        const rateLimited = resolvePendleRateLimitBackoff(response, Date.now(), apiKey != null);
        await cancelResponseBodyQuietly(response);
        return { candidates: [], degraded: true, rateLimited };
      }
      if (response) await cancelResponseBodyQuietly(response);
      return { candidates: [], degraded: true };
    }

    const body = await readResponseJsonWithinLimitWithSignal<{ markets?: PendleAllMarket[] }>(
      response, DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES, budget.signal,
    );
    const sourceFetchedAt = Math.floor(Date.now() / 1000);
    if (!isRecord(body) || !Array.isArray(body.markets)) {
      return { candidates: [], degraded: true };
    }

    for (const market of body.markets) {
      if (!market || typeof market !== "object") continue;
      if (typeof market.chainId !== "number" || !PENDLE_SUPPORTED_CHAIN_IDS.has(market.chainId)) continue;
      if (!Array.isArray(market.categoryIds) || !market.categoryIds.includes("stables")) continue;
      if (market.isActive !== undefined && market.isActive !== true) continue;
      if (!isNonEmptyString(market.expiry) || !isSanePendleExpiry(market.expiry, nowMs)) continue;

      const details = isRecord(market.details) ? market.details : null;
      const apy = details?.impliedApy;
      if (typeof apy !== "number" || !Number.isFinite(apy) || apy <= 0 || apy > PENDLE_MAX_IMPLIED_APY) {
        continue;
      }

      const tvl = details?.liquidity;
      if (typeof tvl !== "number" || !Number.isFinite(tvl) || tvl < PENDLE_MIN_TVL_USD) continue;
      const symbol = isNonEmptyString(market.name) ? market.name.trim() : "";
      const underlyingAddress = parsePendleUnderlyingAddress(market.underlyingAsset, market.chainId);
      if (!isNonEmptyString(market.address) || !symbol || !underlyingAddress) {
        continue;
      }
      const chain = normalizeChainId(market.chainId);
      if (!chain) continue;

      const protocol = isNonEmptyString(market.protocol) ? market.protocol.trim() : "";
      const yieldSource = protocol ? `Pendle fixed yield: ${protocol} ${symbol}` : `Pendle fixed yield: ${symbol}`;
      results.push(buildSupplementalCandidate(
        { symbol, chain, address: underlyingAddress },
        apy * 100, market.address, tvl,
        `protocol-api:pendle:${chain}:${market.address.toLowerCase()}`,
        yieldSource,
        "fixed-yield", sourceFetchedAt,
      ));
    }

    return { candidates: results, degraded: false };
  } catch (error) {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    if (budget.budgetController.signal.aborted) {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-data",
        level: "warn",
        event: "pendle-sources-budget-exhausted",
        message: "Pendle sources budget exhausted; keeping partial results",
        metadata: { resultCount: results.length },
      });
      return { candidates: results, degraded: true };
    }
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "pendle-sources-failed",
      message: "Pendle market sources failed",
      error,
    });
    return { candidates: results, degraded: true };
  } finally {
    budget.cleanup();
  }
}

function hasGraphqlErrorTouchingField(errors: unknown, field: string): boolean {
  if (errors == null) return false;
  if (!Array.isArray(errors)) return true;
  return errors.some((error) => {
    const path = isRecord(error) ? error.path : undefined;
    return !Array.isArray(path) || path.length === 0 || path[0] === field;
  });
}

export async function fetchYearnKongSources(signal?: AbortSignal): Promise<SupplementalFamilyFetchResult> {
  const results: ResolvedYieldCandidate[] = [];
  const budget = createOptionalSourceBudget("Yearn Kong sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  let degraded = false;

  try {
    for (const chainId of [1, 10, 137, 8453, 42161]) {
      const seenAddresses = new Set<string>();
      if (budget.budgetController.signal.aborted) break;
      try {
        const result = await fetchJsonWithRetry<unknown>(
          "https://kong.yearn.fi/api/gql",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
            body: JSON.stringify({
              query: `query($chainId: Int!) {
  vaults(chainId: $chainId) {
    address name yearn
    asset { symbol address }
    tvl { close }
    apy { net blockTime }
    meta { category isRetired }
  }
}`,
              variables: { chainId },
            }),
            signal: budget.signal,
          },
          0,
          { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
        );
        if (!result?.response.ok) {
          degraded = true;
          continue;
        }
        const payload = KongVaultsResponseSchema.safeParse(result.body);
        if (!payload.success) {
          degraded = true;
          continue;
        }
        const sourceFetchedAt = Math.floor(Date.now() / 1000);

        const body = payload.data;
        const vaults = body.data?.vaults;
        if (!Array.isArray(vaults)) {
          degraded = true;
          continue;
        }
        // GraphQL returns partial data beside field errors: an error on (or
        // without a path into) `vaults` means the list may be missing vaults.
        if (hasGraphqlErrorTouchingField(body.errors, "vaults")) degraded = true;

        for (const rawVault of vaults) {
          const parsedVault = KongVaultSchema.safeParse(rawVault);
          if (!parsedVault.success) continue;
          const vault = parsedVault.data;
          if (
            !isNonEmptyString(vault.address) ||
            !isNonEmptyString(vault.name) ||
            !isNonEmptyString(vault.asset?.symbol)
          ) {
            continue;
          }
          if (seenAddresses.has(vault.address.toLowerCase())) continue;
          if (vault.meta?.isRetired) continue;
          if (vault.meta?.category !== "Stablecoin") continue;

          const netApy = vault.apy?.net;
          if (typeof netApy !== "number" || !Number.isFinite(netApy) || netApy <= 0) continue;
          const blockTime = vault.apy?.blockTime;
          const blockSec = typeof blockTime === "string" && /^[0-9]+$/.test(blockTime) ? Number(blockTime) : NaN;
          const sourceObservedAt = Number.isSafeInteger(blockSec) && blockSec > 0 && blockSec <= sourceFetchedAt
            ? blockSec
            : null;

          const tvl = vault.tvl?.close;
          if (typeof tvl !== "number" || tvl < KONG_MIN_TVL_USD) continue;

          seenAddresses.add(vault.address.toLowerCase());
          const chain = normalizeChainId(chainId);
          if (!chain) continue;
          const normalizedAssetAddress = vault.asset?.address?.toLowerCase() ?? null;
          const isK3Sbold =
            chain === "ethereum" &&
            normalizedAssetAddress === "0x9f4330700a36b29952869fac9b33f45eedd8a3d8" &&
            vault.name.trim().toLowerCase() === "staked ybold";
          const sourcePrefix = vault.yearn ? "Yearn" : "Kong";
          const sourceNamespace = isK3Sbold ? "k3" : vault.yearn ? "yearn" : "kong";

          results.push(buildSupplementalCandidate(
            {
              stablecoinId: isK3Sbold ? "sbold-k3-capital" : undefined,
              symbol: vault.asset.symbol, chain, address: vault.asset?.address ?? null,
            },
            netApy * 100, vault.address, tvl,
            `protocol-api:${sourceNamespace}:${chain}:${vault.address.toLowerCase()}`,
            isK3Sbold ? "K3: sBOLD" : `${sourcePrefix}: ${vault.name}`,
            isK3Sbold ? "lending-vault" : "lending-opportunity", sourceFetchedAt, sourceObservedAt,
          ));
        }
      } catch (error) {
        if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
        if (budget.budgetController.signal.aborted) {
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "warn",
            event: "yearn-kong-sources-budget-exhausted",
            message: "Yearn Kong sources budget exhausted; keeping partial results",
            metadata: { resultCount: results.length },
          });
          degraded = true;
          break;
        }
        logWorkerEvent({
          scope: "lib",
          job: "sync-yield-data",
          level: "warn",
          event: "yearn-kong-chain-failed",
          message: "Yearn Kong chain source failed",
          metadata: { chainId },
          error,
        });
        degraded = true;
      }
    }
    return { candidates: results, degraded };
  } finally {
    budget.cleanup();
  }
}

export async function fetchBeefySources(signal?: AbortSignal): Promise<SupplementalFamilyFetchResult> {
  const budget = createOptionalSourceBudget("Beefy sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  try {
    const [apyRes, vaultsRes, tvlRes] = await Promise.all([
      fetchProtocolJson("https://api.beefy.finance/apy", budget.signal),
      fetchProtocolJson("https://api.beefy.finance/vaults", budget.signal),
      fetchProtocolJson("https://api.beefy.finance/tvl", budget.signal),
    ]);
    if (!apyRes?.response.ok || !vaultsRes?.response.ok || !tvlRes?.response.ok) {
      return { candidates: [], degraded: true };
    }
    const apyPayload = BeefyApySchema.safeParse(apyRes.body);
    const vaultsPayload = BeefyVaultsSchema.safeParse(vaultsRes.body);
    const tvlPayload = BeefyTvlSchema.safeParse(tvlRes.body);
    // A different document shape here silently matches nothing, so treat it as
    // a parse failure rather than as "the provider has no eligible vaults".
    if (!apyPayload.success || !vaultsPayload.success || !tvlPayload.success) {
      return { candidates: [], degraded: true };
    }
    const sourceFetchedAt = Math.floor(Date.now() / 1000);

    const apyMap = apyPayload.data;
    const vaults = vaultsPayload.data;
    const tvlMap = tvlPayload.data;

    const results: ResolvedYieldCandidate[] = [];
    for (const rawVault of vaults) {
      const parsedVault = BeefyVaultSchema.safeParse(rawVault);
      if (!parsedVault.success) continue;
      const vault = parsedVault.data;
      if (!isNonEmptyString(vault.id)) continue;
      if (vault.status !== "active") continue;
      if (!Array.isArray(vault.assets) || vault.assets.length !== 1 || !isNonEmptyString(vault.assets[0])) continue;
      const chain = resolveBeefyCanonicalChain(vault.chain);
      if (!chain) continue;
      if (!isNonEmptyString(vault.tokenAddress)) continue;

      const apy = apyMap[vault.id];
      if (typeof apy !== "number" || !Number.isFinite(apy) || apy <= 0 || apy > BEEFY_MAX_APY) continue;
      const tvl = resolveBeefyTvl(tvlMap, chain, vault.id);
      if (typeof tvl !== "number" || !Number.isFinite(tvl) || tvl < BEEFY_MIN_TVL_USD) continue;

      // `/apy` is a total (compounded) APY with no base/reward breakdown, so
      // both components stay unknown rather than asserting a zero reward share.
      results.push(buildSupplementalCandidate(
        { symbol: vault.assets[0], chain, address: vault.tokenAddress },
        apy * 100, vault.id, tvl,
        `protocol-api:beefy:${chain}:${vault.id}`,
        `Beefy: ${vault.name || vault.id}`, "lending-opportunity", sourceFetchedAt, null, null,
      ));
    }
    return { candidates: results, degraded: false };
  } catch (error) {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    if (budget.budgetController.signal.aborted) {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-data",
        level: "warn",
        event: "beefy-sources-budget-exhausted",
        message: "Beefy sources budget exhausted; continuing without this source family",
      });
      return { candidates: [], degraded: true };
    }
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "beefy-sources-failed",
      message: "Beefy sources failed",
      error,
    });
    return { candidates: [], degraded: true };
  } finally {
    budget.cleanup();
  }
}
