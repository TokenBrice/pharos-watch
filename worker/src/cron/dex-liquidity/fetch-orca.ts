import { logWorkerEventArgs } from "../../lib/structured-log";
import type { DexApiPool } from "../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD, makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { rethrowIfAborted, sleepWithSignal } from "../../lib/abort";
import { USER_AGENT } from "../../lib/constants";
import {
  cancelResponseBodyQuietly,
  isResponseBodyTooLargeError,
  readResponseJsonWithinLimitWithSignal,
} from "../../lib/response-body";
import { resolveRateLimitDelayMs } from "../../lib/fetch-retry";
import {
  buildDirectApiRequestSignal,
} from "./direct-api-policy";
import { isDexApiRecord, parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import { toErrorMessage } from "@shared/lib/error-utils";
import {
  readDexSourcePaginationState,
  type PaginatedDexApiFetchResult,
  type PendingDexSourcePaginationUpdate,
} from "../../lib/dex-market-primitives/source-pagination-state";

const ORCA_API = "https://api.orca.so/v2/solana/pools";
/**
 * Hard per-response byte cap for one Orca page. Measured 2026-09-23 against the
 * live endpoint (see `docs/worker-and-api-limits.md#response-body-limits`): a
 * `size=200` page returned 672 KB, i.e. ~3.4 KB per pool. 4 MiB is ~6x that
 * page, so the cap cannot touch a legitimate page while keeping a mis-served
 * body out of the isolate.
 */
const ORCA_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const ORCA_RATE_LIMIT_RETRIES = 3;
const ORCA_RATE_LIMIT_BACKOFF_MS = 1_000;
// Ceiling for an upstream-declared Retry-After wait: the paginated run must stay
// inside its half-hourly slot rather than sleeping out a two-minute header.
const ORCA_RATE_LIMIT_MAX_BACKOFF_MS = 15_000;
const ORCA_PAGES_PER_RUN = 4;
const ORCA_PAGE_SIZE = 200;
const ORCA_SOURCE_KEY = "orca:solana";

function buildOrcaPoolsUrl(cursor?: string | null): string {
  const url = new URL(ORCA_API);
  url.searchParams.set("sortBy", "tvl");
  url.searchParams.set("sortDirection", "desc");
  url.searchParams.set("minTvl", String(DIRECT_API_POOL_MIN_TVL_USD));
  url.searchParams.set("size", String(ORCA_PAGE_SIZE));
  if (cursor) url.searchParams.set("next", cursor);
  return url.toString();
}

interface OrcaPool {
  address: string;
  price: string;
  tvlUsdc: string;
  feeRate: number;
  tokenA: { address: string; symbol: string; decimals: number };
  tokenB: { address: string; symbol: string; decimals: number };
  tokenBalanceA: string;
  tokenBalanceB: string;
  stats: { "24h"?: { volume?: string }; "7d"?: { volume?: string | null } };
}

interface OrcaResponse {
  data: unknown[];
  meta?: unknown;
}

function isOrcaToken(value: unknown): value is OrcaPool["tokenA"] {
  return isDexApiRecord(value) &&
    typeof value.address === "string" &&
    typeof value.symbol === "string" &&
    typeof value.decimals === "number";
}

function isOrcaPool(value: unknown): value is OrcaPool {
  return isDexApiRecord(value) &&
    typeof value.address === "string" &&
    typeof value.price === "string" &&
    typeof value.tvlUsdc === "string" &&
    typeof value.feeRate === "number" &&
    Number.isFinite(value.feeRate) &&
    isOrcaToken(value.tokenA) &&
    isOrcaToken(value.tokenB) &&
    typeof value.tokenBalanceA === "string" &&
    typeof value.tokenBalanceB === "string" &&
    (value.stats == null || isDexApiRecord(value.stats));
}

function isOrcaResponse(value: unknown): value is OrcaResponse {
  return isDexApiRecord(value) && Array.isArray(value.data);
}

function getOrcaNextCursor(meta: unknown): string | null {
  if (!isDexApiRecord(meta)) return null;
  const cursor = meta.cursor;
  if (isDexApiRecord(cursor) && typeof cursor.next === "string") return cursor.next;
  return typeof meta.next === "string" ? meta.next : null;
}

/**
 * An explicit `next: null` is the provider declaring the end of the
 * inventory. A missing or malformed marker is unreadable metadata, not
 * exhaustion: a full page with no readable cursor may still have a tail.
 */
function hasOrcaExplicitEnd(meta: unknown): boolean {
  if (!isDexApiRecord(meta)) return false;
  const cursor = meta.cursor;
  if (isDexApiRecord(cursor) && "next" in cursor) return cursor.next == null;
  return "next" in meta && meta.next == null;
}

export async function fetchOrcaPools(signal?: AbortSignal, db?: D1Database): Promise<PaginatedDexApiFetchResult> {
  const results: DexApiPool[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const physicalPoolKeys = new Set<string>();
  let censusIncomplete = false;
  let successfulPages = 0;
  let degraded = false;
  let url: string | null = buildOrcaPoolsUrl();
  const nowSec = Math.floor(Date.now() / 1000);
  const paginationState = await readDexSourcePaginationState(db, ORCA_SOURCE_KEY);
  const storedTailCursor = paginationState.cursor;
  let refreshedHeadCursor: string | null = null;
  let resumeCursor: string | null = storedTailCursor;
  let cycleCompleted = false;
  const seenCursors = new Set<string>();
  const pendingPaginationUpdates: PendingDexSourcePaginationUpdate[] = [];
  let page = 0;

  while (url) {
    page++;
    let res: Response | null = null;
    let pageError: string | null = null;

    for (let attempt = 0; attempt <= ORCA_RATE_LIMIT_RETRIES; attempt++) {
      try {
        res = await fetch(url, {
          headers: { "User-Agent": USER_AGENT },
          signal: buildDirectApiRequestSignal(signal),
        });
      } catch (err) {
        rethrowIfAborted(err, signal);
        pageError = toErrorMessage(err);
        break;
      }

      if (res.status !== 429) break;

      degraded = true;
      if (attempt === ORCA_RATE_LIMIT_RETRIES) {
        pageError = "rate limited (429) after retries";
        await cancelResponseBodyQuietly(res);
        break;
      }
      // Honour Retry-After through the shared fetch-retry parse; the exponential
      // backoff is only the fallback when the header is absent or unusable.
      const rateLimitDelayMs = resolveRateLimitDelayMs(
        res,
        ORCA_RATE_LIMIT_BACKOFF_MS * 2 ** attempt,
        ORCA_RATE_LIMIT_MAX_BACKOFF_MS,
      );
      await cancelResponseBodyQuietly(res);
      await sleepWithSignal(rateLimitDelayMs, signal);
    }

    if (!res) {
      errors.push(pageError ?? "request failed");
      break;
    }

    if (pageError) {
      errors.push(pageError);
      break;
    }

    if (!res.ok) {
      const tailCursorRejected = page > 1 && (res.status === 400 || res.status === 404);
      errors.push(tailCursorRejected
        ? `API rejected tail cursor (${res.status}); restarting from refreshed head`
        : `API returned ${res.status}`);
      await cancelResponseBodyQuietly(res);
      if (tailCursorRejected) resumeCursor = refreshedHeadCursor;
      break;
    }

    let json: unknown;
    try {
      json = await readResponseJsonWithinLimitWithSignal<unknown>(res, ORCA_MAX_RESPONSE_BYTES, signal);
    } catch (error) {
      rethrowIfAborted(error, signal);
      errors.push(isResponseBodyTooLargeError(error)
        ? `response body exceeded ${ORCA_MAX_RESPONSE_BYTES} bytes`
        : `returned invalid JSON: ${toErrorMessage(error)}`);
      break;
    }
    if (!isOrcaResponse(json)) {
      errors.push("returned malformed body");
      break;
    }

    successfulPages++;
    if (json.data.length === 0 && !getOrcaNextCursor(json.meta)) {
      cycleCompleted = true;
      resumeCursor = null;
      break;
    }

    const observedAtSec = Math.floor(Date.now() / 1000);
    let pageHasEligiblePool = false;
    let malformedRows = 0;
    for (const rawPool of json.data) {
      const address = isDexApiRecord(rawPool) && typeof rawPool.address === "string" ? rawPool.address.trim() : "";
      if (address) physicalPoolKeys.add(`solana:${address}`);
      else censusIncomplete = true;
      if (!address || !isOrcaPool(rawPool)) {
        malformedRows++;
        continue;
      }

      const pool = rawPool;
      const tvlUsd = parseStrictFiniteDecimal(pool.tvlUsdc) ?? NaN;
      const price = parseStrictFiniteDecimal(pool.price) ?? NaN;
      const volumeText = pool.stats?.["24h"]?.volume;
      const volume = parseStrictFiniteDecimal(volumeText) ?? NaN;
      const volume7dText = pool.stats?.["7d"]?.volume;
      const volume7d = parseStrictFiniteDecimal(volume7dText) ?? NaN;
      const balA = parseStrictFiniteDecimal(pool.tokenBalanceA) ?? NaN;
      const balB = parseStrictFiniteDecimal(pool.tokenBalanceB) ?? NaN;
      const decimalsValid = Number.isInteger(pool.tokenA.decimals) &&
        pool.tokenA.decimals >= 0 && pool.tokenA.decimals <= 255 &&
        Number.isInteger(pool.tokenB.decimals) &&
        pool.tokenB.decimals >= 0 && pool.tokenB.decimals <= 255;
      const normalizedBalA = decimalsValid && Number.isFinite(balA) ? balA / 10 ** pool.tokenA.decimals : NaN;
      const normalizedBalB = decimalsValid && Number.isFinite(balB) ? balB / 10 ** pool.tokenB.decimals : NaN;
      const balances = Number.isFinite(normalizedBalA) && Number.isFinite(normalizedBalB)
        ? [normalizedBalA, normalizedBalB]
        : null;

      if (!Number.isFinite(tvlUsd) || tvlUsd < DIRECT_API_POOL_MIN_TVL_USD) continue;
      pageHasEligiblePool = true;
      if (!decimalsValid) warnings.push(`pool ${pool.address}: invalid-token-decimals; balances unavailable`);

      results.push({
        source: "orca",
        chain: "solana",
        poolAddress: pool.address,
        poolType: "orca-whirlpool",
        tokens: [
          { address: pool.tokenA.address, symbol: pool.tokenA.symbol, decimals: pool.tokenA.decimals },
          { address: pool.tokenB.address, symbol: pool.tokenB.symbol, decimals: pool.tokenB.decimals },
        ],
        price: Number.isFinite(price) && price > 0 ? price : null,
        tvlUsd,
        // An absent or malformed 24h stat is no observation, never a measured zero.
        volume24hUsd: Number.isFinite(volume) && volume >= 0 ? volume : null,
        volume7dUsd: Number.isFinite(volume7d) && volume7d >= 0 ? volume7d : null,
        volume7dObservedAtSec: Number.isFinite(volume7d) && volume7d >= 0 ? observedAtSec : null,
        // Orca feeRate is in hundredths of a basis point (100 = 1bp = 0.0001)
        feeRate: Number.isFinite(pool.feeRate) ? pool.feeRate / 1_000_000 : null,
        balances,
        balancesNormalized: balances != null,
      });
    }
    if (malformedRows > 0) {
      warnings.push(`page ${page} skipped ${malformedRows} malformed pool rows`);
    }

    if (!pageHasEligiblePool) {
      degraded = true;
      errors.push(`page ${page} had no eligible pools despite minTvl filter`);
    }

    const nextCursor = getOrcaNextCursor(json.meta);
    if (nextCursor && seenCursors.has(nextCursor)) {
      degraded = true;
      errors.push("cursor loop detected");
      resumeCursor = refreshedHeadCursor;
      break;
    }
    if (nextCursor) seenCursors.add(nextCursor);
    // A short page proves exhaustion; a full page only does so when the
    // provider explicitly returned `next: null`. Without either, a full page
    // is a bounded sample, never the end of the inventory.
    const pageExhausted = json.data.length < ORCA_PAGE_SIZE || hasOrcaExplicitEnd(json.meta);
    if (page === 1) {
      refreshedHeadCursor = nextCursor;
      if (!nextCursor && !pageExhausted) {
        degraded = true;
        errors.push(`page 1 returned a full page without a readable next cursor`);
        resumeCursor = storedTailCursor;
        break;
      }
      resumeCursor = nextCursor ? (storedTailCursor ?? nextCursor) : null;
      url = resumeCursor ? buildOrcaPoolsUrl(resumeCursor) : null;
      if (!url) {
        cycleCompleted = true;
        resumeCursor = null;
      }
      continue;
    }
    resumeCursor = nextCursor;
    if (!nextCursor) {
      if (!pageExhausted) {
        degraded = true;
        errors.push(`page ${page} returned a full page without a readable next cursor`);
        resumeCursor = refreshedHeadCursor;
        break;
      }
      cycleCompleted = true;
      resumeCursor = null;
      url = null;
      break;
    }
    if (page >= ORCA_PAGES_PER_RUN) {
      warnings.push(`pagination partial; resumeFromCursor=${nextCursor}`);
      break;
    }
    url = nextCursor ? buildOrcaPoolsUrl(nextCursor) : null;
  }

  if (successfulPages > 0 && paginationState.revision && !censusIncomplete) {
    pendingPaginationUpdates.push({
      sourceKey: ORCA_SOURCE_KEY,
      cursor: resumeCursor,
      cycleStartedAt: cycleCompleted ? nowSec : (paginationState.cycleStartedAt ?? nowSec),
      nowSec,
      completed: cycleCompleted,
      pagesFetched: successfulPages,
      diagnostics: [...errors, ...warnings],
      expectedRevision: paginationState.revision,
      generation: crypto.randomUUID(),
    });
  }
  // Finishing a rotating tail is not a census of the skipped middle pages.
  const exhaustive = cycleCompleted && !censusIncomplete && !degraded && errors.length === 0 &&
    (storedTailCursor == null || storedTailCursor === refreshedHeadCursor);

  if (results.length > 0) {
    logWorkerEventArgs("handler", "info", `[fetch-orca] Fetched ${results.length} pools`);
  }
  for (const error of errors) {
    logWorkerEventArgs("handler", "warn", "[fetch-orca]", error);
  }
  return { ...makeDexApiFetchResult(results, {
    ok: results.length > 0,
    degraded: degraded || errors.length > 0,
    errors,
    warnings,
    pagination: {
      state: exhaustive ? "complete" : "partial",
      headRefreshed: successfulPages > 0,
      pagesFetched: successfulPages,
      cursor: resumeCursor,
      cycleCompleted,
    },
  }), physicalPoolCensus: { exactPoolKeys: [...physicalPoolKeys], incompleteChains: censusIncomplete ? ["solana"] : [] },
  pendingPaginationUpdates, censusScope: exhaustive ? "exhaustive" : "bounded-sample" };
}
