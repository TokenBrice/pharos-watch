import { z } from "zod";
import { throwIfAborted } from "../../lib/abort";
import { admitDlYieldsFetch, dlYieldsCutoff, MIN_DL_YIELDS_DISTINCT_POOLS } from "../../lib/dl-yields-policy";
import type {
  YieldSourceInputMeta,
} from "@shared/types/yield";
import {
  USER_AGENT,
} from "../../lib/constants";
import {
  getCache,
} from "../../lib/db-cache";
import {
  fetchJsonWithRetry,
} from "../../lib/fetch-retry";
import {
  logWorkerEvent,
} from "../../lib/structured-log";
import {
  createYieldRelevantDlPoolPredicate,
  filterValidDlPools,
  parseDlStablecoinPoolsCache,
} from "../../lib/dl-yield-pools-cache";
import {
  STALE_THRESHOLD_MS,
} from "../../lib/yield-ranking-helpers";
import type {
  DlPool,
} from "./types";

const DL_YIELDS_URL = "https://yields.llama.fi/pools";
/** Rows stay opaque here; `filterValidDlPools` validates each one and reports rejects. */
const DlYieldsEnvelopeSchema = z.object({ data: z.array(z.unknown()) });
/**
 * DeFiLlama /pools omits per-pool timestamps. Batch age is transport evidence only;
 * past this budget, try a direct fetch without manufacturing a new observation clock.
 */
const MAX_DL_CACHE_AGE_SEC = STALE_THRESHOLD_MS / 1000;

/**
 * B12/SRC-SUPP-3: the loader always fills `envelopeRejectedCount` (0 when the
 * envelope dropped nothing); it is optional only so callers that already mock
 * this result by shape — `yield-coverage-audit.test.ts` — keep type-checking
 * while the count travels through `YieldSyncLoadedState`.
 */
export async function loadDlStablecoinPools(
  db: D1Database,
  signal?: AbortSignal,
  disabled = false,
): Promise<{
  pools: DlPool[];
  meta: YieldSourceInputMeta;
  envelopeRejectedCount?: number;
  envelopeRejectedPoolIds?: string[];
  /** Every identifiable row rejected by validation, a superset of the envelope ids. */
  rejectedPoolIds?: string[];
}> {
  const nowSec = Math.floor(Date.now() / 1000);
  let dlPools: DlPool[] = [];
  let fallbackMode: string | null = null;
  // B12/SRC-SUPP-3: rows dropped by the APY envelope are a source-math signal,
  // not noise — the loader carries the count out on every path so the run
  // metadata can publish it instead of losing it at the return. The ids let
  // pin-coverage consumers distinguish an unavailable row from an absent one.
  let envelopeRejectedCount = 0;
  let envelopeRejectedPoolIds: string[] = [];
  let rejectedPoolIds: string[] = [];
  throwIfAborted(signal);
  const cachedPools = disabled ? null : await getCache(db, "dl-stablecoin-pools", signal);
  const parsed = cachedPools ? parseDlStablecoinPoolsCache(cachedPools.value, nowSec) : null;
  const unavailableResult = (pools: DlPool[] = []) => ({
    pools,
    envelopeRejectedCount,
    envelopeRejectedPoolIds,
    rejectedPoolIds,
    meta: {
      mode: "unavailable" as const,
      updatedAt: parsed?.meta.updatedAt ?? null,
      ageSeconds: parsed?.meta.ageSeconds ?? null,
      poolCount: pools.length,
      fallbackMode,
    },
  });
  if (disabled) {
    fallbackMode = "disabled";
    return unavailableResult();
  }
  if (cachedPools) {
    if (parsed) {
      const cacheAgeSec = parsed.meta.ageSeconds ?? 0;
      if (cacheAgeSec > MAX_DL_CACHE_AGE_SEC) {
        logWorkerEvent({
          scope: "lib",
          job: "sync-yield-data",
          level: "warn",
          event: "dl-pool-cache-too-old",
          message: "DL pools cache too old; falling through to direct fetch",
          metadata: { cacheAgeHours: Math.round(cacheAgeSec / 3600) },
        });
        fallbackMode = "cache-too-old";
      } else {
        dlPools = parsed.pools.filter(createYieldRelevantDlPoolPredicate());
        envelopeRejectedCount = parsed.envelopeRejectedCount;
        envelopeRejectedPoolIds = parsed.envelopeRejectedPoolIds;
        rejectedPoolIds = parsed.rejectedPoolIds;
        const droppedNonRelevantCount = parsed.pools.length - dlPools.length;
        if (droppedNonRelevantCount > 0) {
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "warn",
            event: "non-yield-dl-pools-dropped",
            message: "Dropped non-yield-relevant cached DL pool rows",
            metadata: { droppedPoolCount: droppedNonRelevantCount },
          });
        }
        if (dlPools.length === 0) {
          fallbackMode = "cache-no-relevant-pools";
        } else {
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "info",
            event: "cached-dl-pools-used",
            message: "Using cached stablecoin pools from DEX sync",
            metadata: { poolCount: dlPools.length },
          });
          return {
            pools: dlPools,
            envelopeRejectedCount,
            envelopeRejectedPoolIds,
            rejectedPoolIds,
            meta: {
              ...parsed.meta,
              poolCount: dlPools.length,
            },
          };
        }
      }
    } else {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-data",
        level: "warn",
        event: "cached-dl-pools-parse-failed",
        message: "Failed to parse cached DL pools; falling back to direct fetch",
      });
      fallbackMode = "cache-parse-failed";
    }
  }

  const admission = await admitDlYieldsFetch(db, signal);
  if (admission) {
    try {
      let status: number | undefined;
      const result = await fetchJsonWithRetry<unknown>(DL_YIELDS_URL, {
        headers: { "User-Agent": USER_AGENT },
        signal,
      }, 2, { onResponse: (response) => { status = response.status; } });
      throwIfAborted(signal);
      status ??= result?.response.status;
      const cutoff = dlYieldsCutoff(status);
      if (cutoff) {
        await admission.settle(false, status);
        fallbackMode = `http-${status}`;
        return unavailableResult();
      }
      if (result?.response.ok) {
        const payload = DlYieldsEnvelopeSchema.safeParse(result.body);
        if (!payload.success) {
          const issue = payload.error.issues[0];
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "warn",
            event: "dl-yields-invalid-payload",
            message: "DL yields direct fetch returned an invalid payload shape",
            metadata: { issue: issue ? `${issue.path.join(".") || "root"}: ${issue.message}` : "unknown" },
          });
          await admission.settle(false);
          fallbackMode = "direct-fetch-invalid-payload";
          return unavailableResult();
        }
        const validated = filterValidDlPools(payload.data.data, "direct DeFiLlama yields fetch");
        envelopeRejectedCount = validated.envelopeRejectedCount;
        envelopeRejectedPoolIds = validated.envelopeRejectedPoolIds;
        rejectedPoolIds = validated.rejectedPoolIds;
        if (validated.pools.length < MIN_DL_YIELDS_DISTINCT_POOLS) {
          await admission.settle(false);
          fallbackMode = payload.data.data.length === 0 ? "direct-fetch-empty" : "direct-fetch-short";
          return unavailableResult();
        }
        dlPools = validated.pools.filter(createYieldRelevantDlPoolPredicate());
        if (dlPools.length === 0) {
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "warn",
            event: "dl-yields-no-relevant-pools",
            message: "DL yields direct fetch returned no relevant stablecoin pools",
          });
          await admission.settle(false);
          fallbackMode = "direct-fetch-empty";
          return unavailableResult();
        }
        await admission.settle(true);
        return {
          pools: dlPools,
          envelopeRejectedCount,
          envelopeRejectedPoolIds,
          rejectedPoolIds,
          meta: {
            mode: "direct-fetch",
            updatedAt: nowSec,
            ageSeconds: 0,
            poolCount: dlPools.length,
            fallbackMode,
          },
        };
      }
      await admission.settle(false);
      fallbackMode = "direct-fetch-failed";
    } catch (error) {
      if (signal?.aborted) await admission.cancel();
      throwIfAborted(signal);
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-data",
        level: "warn",
        event: "dl-yields-direct-fetch-failed",
        message: "DL yields direct fetch failed",
        error,
      });
      await admission.settle(false);
      fallbackMode = "direct-fetch-exception";
    }
  } else {
    fallbackMode = "circuit-open";
  }

  return unavailableResult(dlPools);
}
