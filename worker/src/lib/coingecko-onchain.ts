/**
 * CoinGecko Onchain API helper.
 * Wraps /onchain endpoints for DEX pool discovery.
 * The liquidity cron uses these endpoints for canonical chains that have an
 * explicit CoinGecko network mapping and keeps GeckoTerminal for GT-only chains.
 */
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { isRecord } from "@shared/lib/type-guards";
import { cgUrl, cgHeaders } from "./coingecko";
import { fetchWithRetry } from "./fetch-retry";
import { USER_AGENT } from "./constants";
import { fetchPagedTokenPools } from "./paged-token-pools";
import { RATE_LIMITS } from "./rate-limit";
import { sleepWithSignal } from "./abort";
import { cancelResponseBodyQuietly, readResponseTextWithinLimitWithSignal } from "./response-body";
import { CG_ONCHAIN_TOKEN_POOLS_MAX_PAGES, CG_ONCHAIN_TOKEN_POOLS_PAGE_SIZE } from "./dex-cron-constants";

// ---------------------------------------------------------------------------
// Response types (matching CoinGecko /onchain response shapes)
// ---------------------------------------------------------------------------

export interface CgPoolAttributes {
  address: string;
  name: string;
  pool_created_at?: string | null;
  base_token_price_usd?: string | null;
  quote_token_price_usd?: string | null;
  reserve_in_usd?: string | null;
  h24_volume_usd?: string | null;
  pool_fee_percentage?: string | null;
  locked_liquidity_percentage?: string | null;
  // GT-compat fields (CG onchain returns the same shape); `h1` is unvalidated, read only as a trade-probe screen.
  volume_usd?: { h24: string | null; h1?: unknown } | null;
  /** Unvalidated: read only as zero-volume corroboration by `cgPoolVolume24hReading`. */
  transactions?: { h24?: { buys?: unknown; sells?: unknown } | null } | null;
}

export interface CgPoolRelationships {
  base_token: { data: { id: string; type: string } };
  quote_token: { data: { id: string; type: string } };
  dex: { data: { id: string; type: string } };
}

export interface CgPool {
  id: string;
  type: string;
  attributes: CgPoolAttributes;
  relationships: CgPoolRelationships;
}

export interface CgFetchOptions {
  maxRetries?: number;
  timeoutMs?: number;
}

export interface CgTokenPoolsResult {
  transportOk: boolean;
  schemaDegraded: boolean;
  /** Run-scoped pagination contiguity: a page shorter than the page size was read. */
  complete: boolean;
  pools: CgPool[];
}

export interface CgPoolsByAddressResult {
  transportOk: boolean;
  schemaDegraded: boolean;
  /** Invalid request identities were excluded before any provider read. */
  rejectedAddresses?: string[];
  /** A rejected multi-address request is not evidence of per-pool absence. */
  batchRejected?: true;
  pools: CgPool[];
}

/**
 * Address ceiling for `/pools/multi`: CoinGecko documents 30 addresses per
 * request on every plan (50 on Analyst and above), so 30 never depends on the
 * key's tier.
 */
export const CG_ONCHAIN_MULTI_POOL_MAX_ADDRESSES = 30;
export const CG_ONCHAIN_MULTI_POOL_MAX_PATH_LENGTH = 1_800;
export const CG_ONCHAIN_MIN_RESERVE_USD = 1_000;

function cgPoolsMultiPath(network: string, addresses: readonly string[]): string {
  return `/onchain/networks/${network}/pools/multi/${addresses.map(encodeURIComponent).join(",")}?include=base_token,quote_token`;
}

export function fitsCgPoolBatch(network: string, addresses: readonly string[]): boolean {
  return addresses.length <= CG_ONCHAIN_MULTI_POOL_MAX_ADDRESSES &&
    cgPoolsMultiPath(network, addresses).length <= CG_ONCHAIN_MULTI_POOL_MAX_PATH_LENGTH;
}

const CG_ONCHAIN_LOOKUP_MISS_STATUSES = new Set([400, 404]);
const CG_ONCHAIN_DEFAULT_TIMEOUT_MS = 15_000;
/**
 * Hard per-response byte cap for onchain pool pages. A 20-row page is tens of
 * kilobytes, so this leaves two orders of magnitude of headroom while keeping a
 * mis-served response (HTML error page, upstream body blow-up) from being
 * buffered and parsed inside a 128 MiB isolate. The reader streams and aborts
 * at the cap and rejects the declared `Content-Length` before reading, so an
 * oversized body never reaches memory.
 */
const CG_ONCHAIN_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Documented plan boundary: pages past this need a higher CoinGecko tier. */
const CG_ONCHAIN_PLAN_MAX_PAGE = 10;

function isStringOrNull(value: unknown): value is string | null {
  return typeof value === "string" || value === null;
}

function isOptionalStringOrNull(value: unknown): value is string | null | undefined {
  return value === undefined || isStringOrNull(value);
}

function isCgPoolAttributes(value: unknown): value is CgPoolAttributes {
  if (!isRecord(value)) return false;
  return (
    typeof value.address === "string" &&
    typeof value.name === "string" &&
    isOptionalStringOrNull(value.pool_created_at) &&
    isOptionalStringOrNull(value.base_token_price_usd) &&
    isOptionalStringOrNull(value.quote_token_price_usd) &&
    isOptionalStringOrNull(value.reserve_in_usd) &&
    isOptionalStringOrNull(value.h24_volume_usd) &&
    isOptionalStringOrNull(value.pool_fee_percentage) &&
    isOptionalStringOrNull(value.locked_liquidity_percentage) &&
    (value.volume_usd === undefined ||
      value.volume_usd === null ||
      (isRecord(value.volume_usd) && isStringOrNull(value.volume_usd.h24)))
  );
}

function isCgPoolRelationship(value: unknown): value is { data: { id: string; type: string } } {
  return (
    isRecord(value) &&
    isRecord(value.data) &&
    typeof value.data.id === "string" &&
    typeof value.data.type === "string"
  );
}

function isCgPool(value: unknown): value is CgPool {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.type === "string" &&
    isCgPoolAttributes(value.attributes) &&
    isRecord(value.relationships) &&
    isCgPoolRelationship(value.relationships.base_token) &&
    isCgPoolRelationship(value.relationships.quote_token) &&
    isCgPoolRelationship(value.relationships.dex)
  );
}

async function readCgOnchainJsonBody<T>(
  response: Response,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = createTimeoutSignal({
    timeoutMs,
    timeoutReason: new DOMException(`response body timed out after ${timeoutMs}ms`, "TimeoutError"),
    parentSignal: signal,
  });
  try {
    return JSON.parse(
      await readResponseTextWithinLimitWithSignal(response, CG_ONCHAIN_MAX_RESPONSE_BYTES, timeout.signal),
    ) as T;
  } finally {
    timeout.dispose();
  }
}

export async function onchainRateLimit(requestCount: number, signal?: AbortSignal): Promise<void> {
  if (requestCount > 0) {
    await sleepWithSignal(RATE_LIMITS.COINGECKO_ONCHAIN_MS, signal);
  }
}

/**
 * Fetch top pools for a token by contract address.
 * GET /onchain/networks/{network}/tokens/{address}/pools
 * Returns up to 20 pools per page. `complete` is the run-scoped contiguity
 * claim; a capped or failed scan never certifies the token's pool set.
 */
export async function fetchCgTokenPoolsWithStatus(
  network: string,
  address: string,
  signal?: AbortSignal,
  apiKey: string | null = null,
  options?: CgFetchOptions,
): Promise<CgTokenPoolsResult> {
  let transportOk = true;
  let schemaDegraded = false;
  const paged = await fetchPagedTokenPools<unknown>({
    // The documented plan boundary is page 10, but a live paid key still served
    // rows on page 11: neither bound is an inventory end, so a scan that
    // reaches one returns `complete: false`.
    maxPages: Math.min(CG_ONCHAIN_TOKEN_POOLS_MAX_PAGES, CG_ONCHAIN_PLAN_MAX_PAGE),
    pageSize: CG_ONCHAIN_TOKEN_POOLS_PAGE_SIZE,
    fetchPage: async (page) => {
      const url = cgUrl(
        `/onchain/networks/${network}/tokens/${address}/pools?include=base_token,quote_token&page=${page}`,
        apiKey,
      );
      const res = await fetchWithRetry(url, {
        headers: cgHeaders({ "User-Agent": USER_AGENT, Accept: "application/json" }, apiKey),
        signal,
      }, options?.maxRetries ?? 1, {
        timeoutMs: options?.timeoutMs,
        passthroughStatuses: [...CG_ONCHAIN_LOOKUP_MISS_STATUSES],
      });
      if (!res?.ok) {
        if (res?.status === 404) {
          await cancelResponseBodyQuietly(res);
          return [];
        }
        if (res) await cancelResponseBodyQuietly(res);
        transportOk = false;
        return { pageFailed: true };
      }
      let json: { data?: unknown };
      try {
        json = await readCgOnchainJsonBody(res, options?.timeoutMs ?? CG_ONCHAIN_DEFAULT_TIMEOUT_MS, signal);
      } catch (error) {
        if (page === 1 || signal?.aborted) throw error;
        transportOk = false;
        return { pageFailed: true };
      }
      if (!Array.isArray(json?.data)) {
        schemaDegraded = true;
        return { pageFailed: true };
      }
      return json.data as unknown[];
    },
  });
  const pools = paged.rows.filter((pool): pool is CgPool => {
    const valid = isCgPool(pool);
    if (!valid) schemaDegraded = true;
    return valid;
  });
  return { transportOk, schemaDegraded, complete: paged.complete, pools };
}

export function isAddressableCgPoolId(network: string, address: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(address) && address !== "." && address !== ".." && fitsCgPoolBatch(network, [address]);
}

/**
 * Fetch current data for up to 30 pools on one network by pool address.
 * GET /onchain/networks/{network}/pools/multi/{address,...}
 * One request, no pagination. Addresses the provider does not index are
 * omitted from the response, so callers must match returned pools back to the
 * requested set instead of assuming positional or complete answers.
 */
export async function fetchCgPoolsByAddressesWithStatus(
  network: string,
  addresses: readonly string[],
  signal?: AbortSignal,
  apiKey: string | null = null,
  options?: CgFetchOptions,
): Promise<CgPoolsByAddressResult> {
  if (addresses.length === 0) return { transportOk: true, schemaDegraded: false, pools: [] };
  const validAddresses: string[] = [], rejectedAddresses: string[] = [];
  for (const address of addresses) {
    (isAddressableCgPoolId(network, address)
      ? validAddresses : rejectedAddresses).push(address);
  }
  const rejected = rejectedAddresses.length ? { rejectedAddresses } : {};
  if (!validAddresses.length) return { transportOk: true, schemaDegraded: false, pools: [], ...rejected };
  if (!fitsCgPoolBatch(network, validAddresses)) {
    throw new RangeError("pools/multi batch exceeds its address or encoded-path limit");
  }
  const url = cgUrl(cgPoolsMultiPath(network, validAddresses), apiKey);
  const res = await fetchWithRetry(url, {
    headers: cgHeaders({ "User-Agent": USER_AGENT, Accept: "application/json" }, apiKey),
    signal,
  }, options?.maxRetries ?? 1, {
    timeoutMs: options?.timeoutMs,
    passthroughStatuses: [...CG_ONCHAIN_LOOKUP_MISS_STATUSES],
  });
  if (!res?.ok) {
    if (res && CG_ONCHAIN_LOOKUP_MISS_STATUSES.has(res.status)) {
      await cancelResponseBodyQuietly(res);
      return res.status === 400
        ? { transportOk: false, schemaDegraded: false, batchRejected: true, pools: [], ...rejected }
        : { transportOk: true, schemaDegraded: false, pools: [], ...rejected };
    }
    return { transportOk: false, schemaDegraded: false, pools: [], ...rejected };
  }
  const json = await readCgOnchainJsonBody<{ data?: unknown }>(
    res,
    options?.timeoutMs ?? CG_ONCHAIN_DEFAULT_TIMEOUT_MS,
    signal,
  );
  if (!Array.isArray(json.data)) return { transportOk: true, schemaDegraded: true, pools: [], ...rejected };
  let schemaDegraded = false;
  const pools = json.data.filter((pool): pool is CgPool => {
    const valid = isCgPool(pool);
    if (!valid) schemaDegraded = true;
    return valid;
  });
  return { transportOk: true, schemaDegraded, pools, ...rejected };
}

/** One schema-admitted swap; prices and volume stay NaN when unparseable so callers fail closed. */
export interface CgPoolTrade {
  blockTimestampSec: number;
  fromToken: string;
  toToken: string;
  priceFromUsd: number;
  priceToUsd: number;
  volumeUsd: number;
  anomalous: boolean;
}

export interface CgPoolTradesResult {
  transportOk: boolean;
  schemaDegraded: boolean;
  trades: CgPoolTrade[];
}

function parseCgPoolTrade(value: unknown): CgPoolTrade | null {
  if (!isRecord(value) || value.type !== "trade" || !isRecord(value.attributes)) return null;
  const a = value.attributes;
  const fields = [a.block_timestamp, a.from_token_address, a.to_token_address, a.price_from_in_usd, a.price_to_in_usd, a.volume_in_usd];
  if (!fields.every((field) => typeof field === "string") || (a.is_anomalous !== undefined && typeof a.is_anomalous !== "boolean")) return null;
  const [clock, fromToken, toToken, priceFrom, priceTo, volume] = fields as string[];
  const ms = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(clock!) ? Date.parse(clock!) : NaN;
  if (!Number.isFinite(ms)) return null;
  return {
    blockTimestampSec: ms / 1000, fromToken: fromToken!, toToken: toToken!,
    priceFromUsd: Number(priceFrom), priceToUsd: Number(priceTo), volumeUsd: Number(volume), anomalous: a.is_anomalous === true,
  };
}

/**
 * Fetch the pool's recent swaps (newest first, last 24h) at or above a USD size floor.
 * GET /onchain/networks/{network}/pools/{address}/trades
 * `block_timestamp` is the upstream market clock; an unindexed pool (404) is an empty read.
 */
export async function fetchCgPoolTradesWithStatus(
  network: string,
  address: string,
  minVolumeUsd: number,
  signal?: AbortSignal,
  apiKey: string | null = null,
  options?: CgFetchOptions,
): Promise<CgPoolTradesResult> {
  const url = cgUrl(`/onchain/networks/${network}/pools/${encodeURIComponent(address)}/trades?trade_volume_in_usd_greater_than=${minVolumeUsd}`, apiKey);
  const res = await fetchWithRetry(url, {
    headers: cgHeaders({ "User-Agent": USER_AGENT, Accept: "application/json" }, apiKey),
    signal,
  }, options?.maxRetries ?? 1, { timeoutMs: options?.timeoutMs, passthroughStatuses: [404] });
  if (!res?.ok) {
    if (res?.status === 404) {
      await cancelResponseBodyQuietly(res);
      return { transportOk: true, schemaDegraded: false, trades: [] };
    }
    return { transportOk: false, schemaDegraded: false, trades: [] };
  }
  const json = await readCgOnchainJsonBody<{ data?: unknown }>(res, options?.timeoutMs ?? CG_ONCHAIN_DEFAULT_TIMEOUT_MS, signal);
  if (!Array.isArray(json.data)) return { transportOk: true, schemaDegraded: true, trades: [] };
  const trades = json.data.map(parseCgPoolTrade);
  return { transportOk: true, schemaDegraded: trades.includes(null), trades: trades.filter((row) => row !== null) };
}

/**
 * Parse a CoinGecko pool's volume. The CG Pro API uses flat `h24_volume_usd`,
 * while the GT-compat format uses nested `volume_usd.h24`. Handle both.
 */
export function parseCgPoolVolume(attrs: CgPoolAttributes): number {
  // Try CG Pro flat field first
  if (attrs.h24_volume_usd != null) {
    const v = parseFloat(attrs.h24_volume_usd);
    if (!isNaN(v) && v > 0) return v;
  }
  // Fallback to GT-compat nested field
  if (attrs.volume_usd?.h24 != null) {
    const v = parseFloat(attrs.volume_usd.h24);
    if (!isNaN(v) && v > 0) return v;
  }
  return 0;
}

/**
 * The pool's 24h volume as an observation: the positive reading when one
 * exists, `0` only when the provider publishes an explicit zero volume *and*
 * zero 24h buys and sells, otherwise `null`. An absent or null volume field, or
 * a zero volume beside nonzero or unpublished trade counts, is not evidence of
 * a pool that did not trade.
 */
export function cgPoolVolume24hReading(attrs: CgPoolAttributes): number | null {
  const positive = parseCgPoolVolume(attrs);
  if (positive > 0) return positive;
  const publishedZero = [attrs.h24_volume_usd, attrs.volume_usd?.h24]
    .some((value) => value != null && Number.parseFloat(value) === 0);
  const trades = attrs.transactions?.h24;
  const noTrades = typeof trades?.buys === "number" && typeof trades.sells === "number" &&
    trades.buys === 0 && trades.sells === 0;
  return publishedZero && noTrades ? 0 : null;
}
