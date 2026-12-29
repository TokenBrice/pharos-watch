import { parseDeclaredLength } from "@shared/lib/bounded-stream";
import { canonicalTonAddress, tonAddressVariants } from "../../lib/dex-liquidity-pool-identity/ton-address";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import { toErrorMessage } from "@shared/lib/error-utils";
import { rethrowIfAborted, throwIfAborted, yieldToEventLoop } from "../../lib/abort";
import { USER_AGENT } from "../../lib/constants";
import type { DexApiFetchResult, DexApiPool } from "../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD, makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { parseJson } from "../../lib/json-parse";
import { cancelUnsuccessfulResponseBodyQuietly } from "../../lib/response-body";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { getTrackedContracts } from "../../lib/tracked-contract-index";
import { isDexApiRecord, parseStrictFiniteDecimal, readDexApiJson } from "../../lib/dex-market-primitives/direct-api-json";
import { buildDirectApiRequestSignal } from "./direct-api-policy";

async function waitForCancellation(cancelled: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  if (!signal) {
    await cancelled;
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([cancelled, new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const STONFI_POOLS_QUERY_URL = "https://api.ston.fi/v1/pools/query";
const STONFI_QUERY_CONDITION =
  "asset:liquidity:very_high | asset:liquidity:high | asset:liquidity:medium | asset:liquidity:low";
const STONFI_QUERY_LIMIT = 100;
const STONFI_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const DEDUST_POOLS_LITE_URL = "https://api.dedust.io/v2/pools-lite";
/** Live DeDust `/v2/pools-lite` measures ~14 MB; 32 MiB bounds runaway bodies without clipping normal responses. */
const DEDUST_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Single DeDust pool objects measure ~300 bytes; 64 KiB stops unclosed braces from growing isolate memory. */
const DEDUST_MAX_OBJECT_CHARS = 64 * 1024;
const DEDUST_REQUEST_TIMEOUT_MS = 30_000;

/** Canonical native TON placeholder address used by STON.fi and DefiLlama `coins.llama.fi`. */
export const TON_NATIVE_ADDRESS = "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c";
const TON_NATIVE_DECIMALS = 9;
// Retain only compact, shaped rows. Fail the venue if another distinct eligible pool would be lost.
const DEDUST_MAX_RETAINED_POOLS = 256;

export interface TonTrackedToken {
  stablecoinId: string;
  symbol: string;
  address: string;
  decimals: number;
}

export interface FetchTonDexOptions {
  signal?: AbortSignal;
  stablecoinPriceById?: ReadonlyMap<string, number>;
  trackedContracts?: readonly TonTrackedToken[];
}

interface StonfiPoolRow {
  address: string;
  token0_address: string;
  token1_address: string;
  reserve0: string;
  reserve1: string;
  lp_total_supply_usd: string;
  lp_fee?: string | null;
  protocol_fee?: string | null;
  volume_24h_usd?: string | null;
  amp?: string | number | null;
  deprecated?: boolean;
}

interface DedustPoolRow {
  address: string;
  type: string;
  tradeFee?: string | null;
  assets: [string, string];
  reserves: [string, string];
}

/** Dynamically derives all active tracked TON stablecoin deployments from Pharos metadata. */
export function getTrackedTonStablecoinContracts(): TonTrackedToken[] {
  const tokens: TonTrackedToken[] = [];
  const seenAddresses = new Set<string>();
  for (const coin of WORKER_ACTIVE_STABLECOINS) {
    for (const contract of getTrackedContracts(coin)) {
      if (canonicalExitRouteChain(contract.chain) !== "ton") continue;
      const address = canonicalTonAddress(contract.address);
      const decimals = contract.decimals;
      if (!address || seenAddresses.has(address) || typeof decimals !== "number" ||
          !Number.isInteger(decimals) || decimals < 0 || decimals > 255) continue;
      seenAddresses.add(address);
      tokens.push({
        stablecoinId: coin.id,
        symbol: coin.symbol,
        address,
        decimals,
      });
    }
  }
  return tokens;
}

function isStonfiPoolRow(value: unknown): value is StonfiPoolRow {
  return (
    isDexApiRecord(value) &&
    typeof value.address === "string" &&
    value.address.trim().length > 0 &&
    typeof value.token0_address === "string" &&
    value.token0_address.trim().length > 0 &&
    typeof value.token1_address === "string" &&
    value.token1_address.trim().length > 0 &&
    typeof value.reserve0 === "string" &&
    typeof value.reserve1 === "string" &&
    typeof value.lp_total_supply_usd === "string"
  );
}

function isDedustPoolRow(value: unknown): value is DedustPoolRow {
  if (!isDexApiRecord(value)) return false;
  if (typeof value.address !== "string" || value.address.trim().length === 0) return false;
  if (typeof value.type !== "string") return false;
  if (!Array.isArray(value.assets) || value.assets.length !== 2) return false;
  if (typeof value.assets[0] !== "string" || typeof value.assets[1] !== "string") return false;
  if (!Array.isArray(value.reserves) || value.reserves.length !== 2) return false;
  if (typeof value.reserves[0] !== "string" || typeof value.reserves[1] !== "string") return false;
  return true;
}

function resolveTonTokenMeta(
  address: string,
  trackedByAddress: ReadonlyMap<string, TonTrackedToken>,
): { address: string; symbol: string; decimals: number | null; tracked?: TonTrackedToken } {
  const tracked = trackedByAddress.get(address);
  if (tracked) {
    return {
      address: tracked.address,
      symbol: tracked.symbol,
      decimals: tracked.decimals,
      tracked,
    };
  }
  if (address === TON_NATIVE_ADDRESS) {
    return { address: TON_NATIVE_ADDRESS, symbol: "TON", decimals: TON_NATIVE_DECIMALS };
  }
  return { address, symbol: "", decimals: null };
}

function parseStonfiAmp(amp: StonfiPoolRow["amp"]): boolean {
  if (typeof amp === "number") return Number.isFinite(amp) && amp > 0;
  if (typeof amp === "string") {
    const parsed = parseStrictFiniteDecimal(amp);
    return parsed != null && parsed > 0;
  }
  return false;
}

function parseStonfiFeeRate(lpFee: string | null | undefined, protocolFee: string | null | undefined): number | null {
  const lpBps = lpFee != null ? parseStrictFiniteDecimal(lpFee) : null;
  const protocolBps = protocolFee != null ? parseStrictFiniteDecimal(protocolFee) : null;
  if (lpBps == null && protocolBps == null) return null;
  const validLp = lpBps != null && lpBps >= 0 ? lpBps : 0;
  const validProtocol = protocolBps != null && protocolBps >= 0 ? protocolBps : 0;
  const totalBps = validLp + validProtocol;
  return totalBps > 0 ? totalBps / 10_000 : null;
}

/** Unknown units cannot participate in a balance ratio or be priced by a counter-token quote. */
function tonReserves(
  meta0: ReturnType<typeof resolveTonTokenMeta>,
  meta1: ReturnType<typeof resolveTonTokenMeta>,
  reserve0: string,
  reserve1: string,
  prices: ReadonlyMap<string, number> | undefined,
  publishedUsd?: number,
) {
  const raw0 = parseStrictFiniteDecimal(reserve0);
  const raw1 = parseStrictFiniteDecimal(reserve1);
  if (raw0 == null || raw0 < 0 || raw1 == null || raw1 < 0) return null;
  const bal0 = meta0.decimals == null ? null : raw0 / 10 ** meta0.decimals;
  const bal1 = meta1.decimals == null ? null : raw1 / 10 ** meta1.decimals;
  const balances = bal0 != null && bal1 != null ? [bal0, bal1] : null;
  const usd = (meta: typeof meta0, amount: number | null) => {
    const price = meta.tracked && prices?.get(meta.tracked.stablecoinId);
    return amount != null && price != null && Number.isFinite(price) && price > 0 ? amount * price : null;
  };
  const leg0 = usd(meta0, bal0);
  const leg1 = usd(meta1, bal1);
  let tvlUsd = publishedUsd;
  if (!balances || tvlUsd == null) {
    if (leg0 == null && leg1 == null) return null;
    const tracked = (leg0 ?? 0) + (leg1 ?? 0);
    const unpriced = (leg0 == null && raw0 > 0) || (leg1 == null && raw1 > 0);
    tvlUsd = Math.min(tvlUsd ?? Infinity, tracked * (unpriced ? 2 : 1));
  }
  // A fully priced dust pool must reach exact identity registration. An
  // estimate based on just one leg cannot retire a remembered pool.
  const fullyValued = leg0 != null && leg1 != null && Number.isFinite(leg0 + leg1);
  if (fullyValued && leg0 + leg1 < DIRECT_API_POOL_MIN_TVL_USD) tvlUsd = Math.min(tvlUsd, leg0 + leg1);
  if (!Number.isFinite(tvlUsd) || (tvlUsd < DIRECT_API_POOL_MIN_TVL_USD && !fullyValued)) return null;
  return {
    tvlUsd,
    ...(tvlUsd < DIRECT_API_POOL_MIN_TVL_USD || (publishedUsd != null && tvlUsd < publishedUsd)
      ? { valueBounded: true as const } : {}),
    balances,
    balancesNormalized: balances != null,
    // Zero is the direct-API metadata sentinel for unresolved precision.
    tokens: [meta0, meta1].map(({ address, symbol, decimals }) => ({ address, symbol, decimals: decimals ?? 0 })),
    price: bal0 != null && bal1 != null && bal0 > 0 && bal1 > 0 ? bal1 / bal0 : null,
  };
}

function mapStonfiPool(
  row: StonfiPoolRow,
  trackedByAddress: ReadonlyMap<string, TonTrackedToken>,
  prices?: ReadonlyMap<string, number>,
): DexApiPool | null {
  if (row.deprecated === true) return null;
  const tvlUsd = parseStrictFiniteDecimal(row.lp_total_supply_usd);
  if (tvlUsd == null || tvlUsd < 0) return null;
  const addr0 = canonicalTonAddress(row.token0_address);
  const addr1 = canonicalTonAddress(row.token1_address);
  const poolAddress = canonicalTonAddress(row.address);
  if (!poolAddress || !addr0 || !addr1 || addr0 === addr1 ||
    (!trackedByAddress.has(addr0) && !trackedByAddress.has(addr1))) return null;
  const reserves = tonReserves(resolveTonTokenMeta(addr0, trackedByAddress), resolveTonTokenMeta(addr1, trackedByAddress),
    row.reserve0, row.reserve1, prices, tvlUsd);
  if (!reserves) return null;

  const rawVolume = row.volume_24h_usd != null ? parseStrictFiniteDecimal(row.volume_24h_usd) : null;
  const volume24hUsd = rawVolume != null && rawVolume >= 0 ? rawVolume : null;
  const isStable = parseStonfiAmp(row.amp);
  const poolType = isStable ? "stonfi-stable" : "generic";
  return {
    source: "stonfi",
    chain: "ton",
    poolAddress,
    poolType,
    ...reserves,
    price: isStable ? null : reserves.price,
    volume24hUsd,
    feeRate: parseStonfiFeeRate(row.lp_fee, row.protocol_fee),
  };
}

async function fetchStonfiPools(
  trackedContracts: readonly TonTrackedToken[],
  trackedByAddress: ReadonlyMap<string, TonTrackedToken>,
  prices?: ReadonlyMap<string, number>,
  signal?: AbortSignal,
): Promise<{
  pools: DexApiPool[];
  ok: boolean;
  degraded: boolean;
  errors: string[];
  warnings: string[];
}> {
  const pools: DexApiPool[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const seenPoolAddresses = new Set<string>();
  let successfulQueries = 0;

  for (let index = 0; index < trackedContracts.length; index++) {
    const token = trackedContracts[index]!;
    throwIfAborted(signal);

    const requestSignal = buildDirectApiRequestSignal(signal);
    let res: Response;
    try {
      res = await fetch(STONFI_POOLS_QUERY_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({
          search_terms: [token.address],
          condition: STONFI_QUERY_CONDITION,
          sort_by: ["lp_total_supply_usd:desc"],
          limit: STONFI_QUERY_LIMIT,
        }),
        signal: requestSignal,
      });
    } catch (err) {
      rethrowIfAborted(err, signal);
      errors.push(`stonfi query ${token.symbol} failed: ${toErrorMessage(err)}`);
      continue;
    }

    if (!res.ok) {
      await waitForCancellation(cancelUnsuccessfulResponseBodyQuietly(res), requestSignal);
      throwIfAborted(signal);
      errors.push(`stonfi query ${token.symbol} returned ${res.status}`);
      continue;
    }

    const parsed = await readDexApiJson<unknown>(res, `stonfi ${token.symbol}`, STONFI_MAX_RESPONSE_BYTES, requestSignal);
    throwIfAborted(signal);
    if (!parsed.ok) {
      errors.push(parsed.error);
      continue;
    }
    if (!isDexApiRecord(parsed.data) || !Array.isArray(parsed.data.pool_list)) {
      errors.push(`stonfi ${token.symbol} returned malformed pool_list`);
      continue;
    }

    successfulQueries++;
    let malformedRows = 0;
    for (const rawRow of parsed.data.pool_list) {
      if (!isStonfiPoolRow(rawRow)) {
        malformedRows++;
        continue;
      }
      const mapped = mapStonfiPool(rawRow, trackedByAddress, prices);
      if (!mapped || seenPoolAddresses.has(mapped.poolAddress)) continue;
      seenPoolAddresses.add(mapped.poolAddress);
      pools.push(mapped);
    }
    if (malformedRows > 0) {
      warnings.push(`stonfi ${token.symbol} skipped ${malformedRows} malformed pool rows`);
    }

    if (index + 1 < trackedContracts.length) {
      await yieldToEventLoop(signal);
    }
  }

  return {
    pools,
    ok: successfulQueries > 0,
    degraded: errors.length > 0,
    errors,
    warnings,
  };
}

/** Filter before parsing, then admit only valued, distinct pools. No raw rows survive the scan. */
export async function scanDedustPoolsStream(
  response: Response,
  trackedByAddress: ReadonlyMap<string, TonTrackedToken>,
  options?: {
    stablecoinPriceById?: ReadonlyMap<string, number>;
    maxBytes?: number;
    maxObjectChars?: number;
    signal?: AbortSignal;
  },
): Promise<{
  pools: DexApiPool[];
  malformedObjects: number;
  error: string | null;
}> {
  const maxBytes = options?.maxBytes ?? DEDUST_MAX_RESPONSE_BYTES;
  const maxObjectChars = options?.maxObjectChars ?? DEDUST_MAX_OBJECT_CHARS;
  const signal = options?.signal;
  if (!response.body) {
    return { pools: [], malformedObjects: 0, error: "dedust response body missing" };
  }

  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  const pools: DexApiPool[] = [];
  const seen = new Set<string>();
  const trackedNeedles = [...new Set([...trackedByAddress.keys()].flatMap(tonAddressVariants))].map((s) => `jetton:${s}`);
  let malformedObjects = 0;
  let totalBytes = 0;
  let seenArrayStart = false;
  let arrayClosed = false;
  let next: "first" | "object" | "separator" = "first";
  let depth = 0;
  let inString = false;
  let escaped = false;
  const objectChunks: string[] = [];
  let objectLength = 0;
  let streamDone = false;

  const processText = (text: string): string | null => {
    let sliceStart = depth > 0 ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (!seenArrayStart) {
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
        if (ch === "[") {
          seenArrayStart = true;
          continue;
        }
        return "dedust response root is not a JSON array";
      }
      if (arrayClosed) {
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
        return "dedust response has unexpected trailing content";
      }
      if (depth === 0) {
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
        if (ch === "{" && next !== "separator") {
          depth = 1;
          sliceStart = i;
          objectChunks.length = 0;
          objectLength = 0;
        } else if (ch === "]" && next !== "object") {
          arrayClosed = true;
        } else if (ch === "," && next === "separator") {
          next = "object";
        } else {
          return "dedust response has invalid array framing";
        }
        continue;
      }

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          next = "separator";
          const closingSegment = text.slice(sliceStart, i + 1);
          if (objectLength + closingSegment.length > maxObjectChars) {
            return `dedust pool object exceeded ${maxObjectChars} chars`;
          }
          const rawObject =
            objectChunks.length === 0 ? closingSegment : `${objectChunks.join("")}${closingSegment}`;
          objectChunks.length = 0;
          objectLength = 0;
          sliceStart = -1;

          const searchable = /jetton:(?:0|-1):/.test(rawObject)
            ? rawObject.replace(/jetton:(?:0|-1):[a-fA-F0-9]{64}/g, (s) => s.toLowerCase()) : rawObject;
          if (trackedNeedles.some((needle) => searchable.includes(needle)) || /\\(?:u|\/)/.test(rawObject)) {
            const parsed = parseJson(rawObject, { onFailure: () => {} });
            if (!parsed.ok || !isDedustPoolRow(parsed.value)) {
              malformedObjects++;
              continue;
            }
            const address = canonicalTonAddress(parsed.value.address);
            if (!address || seen.has(address)) continue;
            const pool = mapDedustPool(parsed.value, address, trackedByAddress, options?.stablecoinPriceById);
            if (!pool) continue;
            if (pools.length >= DEDUST_MAX_RETAINED_POOLS) return "dedust exceeded retained pool limit";
            seen.add(address);
            pools.push(pool);
          }
        }
      }
    }

    if (depth > 0 && sliceStart >= 0) {
      const tail = text.slice(sliceStart);
      if (objectLength + tail.length > maxObjectChars) {
        return `dedust pool object exceeded ${maxObjectChars} chars`;
      }
      objectChunks.push(tail);
      objectLength += tail.length;
    }
    return null;
  };

  try {
    const length = parseDeclaredLength(response.headers.get("Content-Length"));
    if ((length.status === "valid" && length.value > maxBytes) || length.status === "invalid") {
      return { pools: [], malformedObjects, error: `dedust invalid Content-Length or exceeded ${maxBytes} bytes` };
    }
    while (true) {
      throwIfAborted(signal);
      // One listener per pending read avoids accumulating promise reactions across small chunks.
      let abort: (() => void) | undefined;
      const aborted = signal && new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      const { value, done } = await (aborted ? Promise.race([reader.read(), aborted]) : reader.read())
        .finally(() => { if (abort) signal?.removeEventListener("abort", abort); });
      throwIfAborted(signal);
      if (done) {
        streamDone = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        return {
          pools: [],
          malformedObjects,
          error: `dedust response body exceeded ${maxBytes} bytes`,
        };
      }
      // A transport may deliver the entire response in one read. Bound the decoded working string too.
      const sliceBytes = 32 * 1024;
      for (let offset = 0; offset < value.byteLength; offset += sliceBytes) {
        const chunkError = processText(decoder.decode(value.subarray(offset, offset + sliceBytes), { stream: true }));
        if (chunkError) return { pools: [], malformedObjects, error: chunkError };
      }
    }
    const tailError = processText(decoder.decode());
    if (tailError) {
      return { pools: [], malformedObjects, error: tailError };
    }
    if (!seenArrayStart || !arrayClosed || depth !== 0) {
      return { pools: [], malformedObjects, error: "dedust response truncated before closing array" };
    }
    return { pools, malformedObjects, error: null };
  } catch (err) {
    rethrowIfAborted(err, signal);
    return { pools: [], malformedObjects, error: `dedust stream failed: ${toErrorMessage(err)}` };
  } finally {
    if (!streamDone) {
      let cancelled: Promise<unknown>;
      try {
        cancelled = Promise.resolve(reader.cancel()).catch(() => undefined);
      } catch {
        cancelled = Promise.resolve();
      }
      await waitForCancellation(cancelled, signal);
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancellation.
    }
  }
}

function parseDedustAssetAddress(rawAsset: string): string | null {
  const trimmed = rawAsset.trim();
  if (trimmed === "native") return TON_NATIVE_ADDRESS;
  if (trimmed.startsWith("jetton:")) {
    const addr = trimmed.slice("jetton:".length).trim();
    return canonicalTonAddress(addr);
  }
  return null;
}

function mapDedustPool(
  row: DedustPoolRow,
  poolAddress: string,
  trackedByAddress: ReadonlyMap<string, TonTrackedToken>,
  stablecoinPriceById?: ReadonlyMap<string, number>,
): DexApiPool | null {
  const addr0 = parseDedustAssetAddress(row.assets[0]);
  const addr1 = parseDedustAssetAddress(row.assets[1]);
  if (!addr0 || !addr1 || addr0 === addr1 || (!trackedByAddress.has(addr0) && !trackedByAddress.has(addr1))) return null;
  const reserves = tonReserves(resolveTonTokenMeta(addr0, trackedByAddress), resolveTonTokenMeta(addr1, trackedByAddress),
    row.reserves[0], row.reserves[1], stablecoinPriceById);
  if (!reserves) return null;

  const tradeFeePct = row.tradeFee != null ? parseStrictFiniteDecimal(row.tradeFee) : null;
  const feeRate = tradeFeePct != null && tradeFeePct > 0 ? tradeFeePct / 100 : null;
  const isStable = row.type.trim().toLowerCase() === "stable";
  const poolType = isStable ? "dedust-stable" : "generic";
  return {
    source: "dedust",
    chain: "ton",
    poolAddress,
    poolType,
    ...reserves,
    price: isStable ? null : reserves.price,
    // DeDust `/v2/pools-lite` omits live 24h volume; keep null (ADR-28) so staging-merge backfills from GT/CG.
    volume24hUsd: null,
    feeRate,
  };
}

async function fetchDedustPools(
  trackedByAddress: ReadonlyMap<string, TonTrackedToken>,
  stablecoinPriceById?: ReadonlyMap<string, number>,
  signal?: AbortSignal,
): Promise<{
  pools: DexApiPool[];
  ok: boolean;
  degraded: boolean;
  errors: string[];
  warnings: string[];
}> {
  throwIfAborted(signal);
  const requestSignal = buildDirectApiRequestSignal(signal, DEDUST_REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(DEDUST_POOLS_LITE_URL, {
      headers: { "User-Agent": USER_AGENT },
      signal: requestSignal,
    });
  } catch (err) {
    rethrowIfAborted(err, signal);
    return {
      pools: [],
      ok: false,
      degraded: true,
      errors: [`dedust request failed: ${toErrorMessage(err)}`],
      warnings: [],
    };
  }

  if (!res.ok) {
    await waitForCancellation(cancelUnsuccessfulResponseBodyQuietly(res), requestSignal);
    throwIfAborted(signal);
    return {
      pools: [],
      ok: false,
      degraded: true,
      errors: [`dedust returned ${res.status}`],
      warnings: [],
    };
  }

  const scanned = await scanDedustPoolsStream(res, trackedByAddress, {
    stablecoinPriceById,
    signal: requestSignal,
  }).catch((err) => {
    rethrowIfAborted(err, signal);
    return { pools: [], malformedObjects: 0, error: `dedust stream failed: ${toErrorMessage(err)}` };
  });
  if (scanned.error) {
    return {
      pools: [],
      ok: false,
      degraded: true,
      errors: [scanned.error],
      warnings: [],
    };
  }

  const { pools, malformedObjects: malformedRows } = scanned;
  const warnings: string[] = [];
  if (malformedRows > 0) {
    warnings.push(`dedust skipped ${malformedRows} malformed pool rows`);
  }

  return {
    pools,
    ok: true,
    degraded: false,
    errors: [],
    warnings,
  };
}

/**
 * Fetches TON DEX liquidity independently from STON.fi (`POST /v1/pools/query`)
 * and DeDust (`GET /v2/pools-lite`, streamed with pre-parse substring filtering).
 * Both venues execute serially (peak 1 connection) and feed into `capDirectApiPoolValues`
 * via `buildDexDirectApiFetchers` so `coins.llama.fi` independently bounds TVL.
 */
export async function fetchTonDexPools(options: FetchTonDexOptions = {}): Promise<DexApiFetchResult> {
  const trackedByAddress = new Map<string, TonTrackedToken>();
  for (const token of options.trackedContracts ?? getTrackedTonStablecoinContracts()) {
    const address = canonicalTonAddress(token.address);
    if (address && Number.isInteger(token.decimals) && token.decimals >= 0 && token.decimals <= 255) {
      trackedByAddress.set(address, { ...token, address });
    }
  }
  const trackedContracts = [...trackedByAddress.values()];
  if (trackedContracts.length === 0) {
    return makeDexApiFetchResult([], { ok: true, degraded: false, errors: [] });
  }

  const stonfi = await fetchStonfiPools(trackedContracts, trackedByAddress, options.stablecoinPriceById, options.signal);
  await yieldToEventLoop(options.signal);
  const dedust = await fetchDedustPools(
    trackedByAddress,
    options.stablecoinPriceById,
    options.signal,
  );

  const pools = [...stonfi.pools, ...dedust.pools];
  const errors = [...stonfi.errors, ...dedust.errors];
  const warnings = [...stonfi.warnings, ...dedust.warnings];
  const ok = stonfi.ok || dedust.ok;
  const degraded = stonfi.degraded || dedust.degraded || !stonfi.ok || !dedust.ok;

  if (pools.length > 0) {
    logWorkerEventArgs(
      "handler",
      "info",
      `[fetch-ton-dex] Fetched ${pools.length} pools (stonfi=${stonfi.pools.length}, dedust=${dedust.pools.length})`,
    );
  }
  for (const error of errors) {
    logWorkerEventArgs("handler", "warn", "[fetch-ton-dex]", error);
  }

  return makeDexApiFetchResult(pools, {
    ok,
    degraded,
    errors,
    warnings,
  });
}
