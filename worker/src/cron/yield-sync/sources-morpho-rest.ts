import { getCronJobMeta } from "@shared/lib/cron-jobs";
import { isRecord } from "@shared/lib/type-guards";
import { MORPHO_NET_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { throwIfAborted } from "../../lib/abort";
import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { USER_AGENT } from "../../lib/constants";
import { getCache } from "../../lib/db-cache";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import {
  morphoRateLimitCacheKey,
  MORPHO_RATE_LIMIT_BACKOFF_REASON,
  parseMorphoRateLimitBackoff,
  persistMorphoRateLimitBackoff,
  resolveMorphoRateLimitBackoff,
  type MorphoRateLimitBackoff,
} from "../../lib/morpho-rate-limit";
import { STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import { isDeterministicApyWithinSanityBounds } from "../yield-helpers";
import { getFiniteNumber, OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS } from "./optional-source-runtime";
import type { ResolvedYield } from "./types";

export const MORPHO_REST_BASE_URL = "https://api.morpho.org";
const ETHEREUM_USDC_ADDRESS = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ETHEREUM_USDC_DECIMALS = 6;
const MORPHO_FEE_WAD_MAX = 10n ** 18n;
export const MORPHO_PRICE_FUTURE_SKEW_SEC = 5 * 60;
export const MORPHO_REST_MAX_RESPONSE_BYTES = 32 * 1024;
export const MORPHO_REST_LIST_MAX_RESPONSE_BYTES = 1024 * 1024;
export const MORPHO_REST_LIST_LIMIT = 1000;
export const MORPHO_REST_LIST_MAX_PAGES = 10;
export const MORPHO_REST_CONCURRENCY = getCronJobMeta("sync-yield-supplemental")!.maxConnections!;

function parseUnsignedBigInt(value: unknown): bigint | null {
  return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null;
}

export function parseMorphoUnixTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function parseMorphoRestStateTotalAssets(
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

export function parseMorphoRestLatestApyPoint(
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

export function parseMorphoRestTokenPrice(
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
