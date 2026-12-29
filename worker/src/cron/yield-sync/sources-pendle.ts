import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { isRecord } from "@shared/lib/type-guards";
import { normalizeChainId } from "@shared/types/chain-identity";
import { throwIfAborted } from "../../lib/abort";
import { USER_AGENT } from "../../lib/constants";
import { DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES, fetchWithRetry } from "../../lib/fetch-retry";
import { cancelResponseBodyQuietly, readResponseJsonWithinLimitWithSignal } from "../../lib/response-body";
import { logWorkerEvent } from "../../lib/structured-log";
import { PENDLE_SUPPLEMENTAL_FETCH_CADENCE_SEC } from "../../lib/yield-ranking-helpers";
import {
  buildSupplementalCandidate,
  createOptionalSourceBudget,
  isNonEmptyString,
  OPTIONAL_PROTOCOL_API_BUDGET_MS,
  OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
  type SupplementalFamilyFetchResult,
  type SupplementalRateLimitBackoff,
} from "./optional-source-runtime";
import type { ResolvedYieldCandidate } from "./types";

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

const PENDLE_MAX_BACKOFF_SEC = 7 * 86400;
const PENDLE_UNAUTHENTICATED_WEEKLY_BACKOFF_CAP_SEC = 12 * 3600;
const PENDLE_SUPPORTED_CHAIN_IDS = new Set([1, 42161, 8453]);
const PENDLE_ALL_MARKETS_URL = "https://api-v2.pendle.finance/core/v1/markets/all";
const PENDLE_MIN_EXPIRY_DAYS = 3;
const PENDLE_MAX_EXPIRY_YEARS = 5;
const PENDLE_MAX_IMPLIED_APY = 1;
const PENDLE_MIN_TVL_USD = 100_000;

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

function isSanePendleExpiry(expiry: string, nowMs: number): boolean {
  const expiryMs = Date.parse(expiry);
  if (!Number.isFinite(expiryMs)) return false;

  const minExpiryMs = nowMs + PENDLE_MIN_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  const maxExpiryMs = nowMs + PENDLE_MAX_EXPIRY_YEARS * 365.25 * 24 * 60 * 60 * 1000;
  return expiryMs >= minExpiryMs && expiryMs <= maxExpiryMs;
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
