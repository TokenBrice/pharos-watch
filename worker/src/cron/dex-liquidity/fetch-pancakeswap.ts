import { subgraphGatewayUrl, SubgraphPageSchema } from "./subgraph-helpers";
import { isDexApiRecord, parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import { z } from "zod";
import { chunkArray } from "@shared/lib/collections";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { fetchTextWithRetry } from "../../lib/fetch-retry";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { USER_AGENT } from "../../lib/constants";
import type { DexApiPool } from "../../lib/dex-api-types";
import { makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { classifyClPoolType } from "../../lib/dex-market-primitives/direct-source-helpers";
import { toErrorMessage } from "@shared/lib/error-utils";
import { DIRECT_API_REQUEST_TIMEOUT_MS } from "./direct-api-policy";
import { SUBGRAPH_PAGE_MAX_RESPONSE_BYTES } from "./constants";
import {
  readDexSourcePaginationState,
  type PaginatedDexApiFetchResult,
  type PendingDexSourcePaginationUpdate,
} from "../../lib/dex-market-primitives/source-pagination-state";

const PAGE_SIZE = 250;
const TAIL_PAGES_PER_RUN = 2;
// `poolHourDatas(first: 1000)` can safely cover 40 pools over 24 hourly buckets (40 * 24 = 960 rows max).
const HOUR_DATA_BATCH_SIZE = 40;
// Per-attempt budget for one subgraph request; the retrying helper applies it to
// every attempt, and the provider signal bounds the chain as a whole.
const SUBGRAPH_ATTEMPT_TIMEOUT_MS = DIRECT_API_REQUEST_TIMEOUT_MS;

// Keep Pancake coverage on the subgraphs that stay within the worker cron budget reliably.
// BSC (`Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ`) is deliberately absent: since
// 2026-09-04 its head page has never answered inside the 15s attempt budget, so every
// hourly run burned three attempts for zero pools and kept the whole source degraded,
// which also withheld PancakeSwap's census authority on Ethereum and Base. BSC
// PancakeSwap pools still arrive through the CoinGecko onchain and discovery lanes.
const PANCAKESWAP_V3_SUBGRAPHS: Record<string, { chain: string; subgraphId: string }> = {
  ethereum: { chain: "ethereum", subgraphId: "CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS" },
  base: { chain: "base", subgraphId: "BHWNsedAHtmTCzXxCCDfhPmm6iN9rxUhoRHdHKyujic3" },
};

export const PANCAKESWAP_SUPPORTED_CHAINS: readonly string[] = Object.keys(PANCAKESWAP_V3_SUBGRAPHS);

export function buildPancakePageSkips(cursor: string | null): number[] {
  const storedSkip = Number.parseInt(cursor ?? "", 10);
  const tailStartSkip = Number.isFinite(storedSkip) && storedSkip >= PAGE_SIZE ? storedSkip : PAGE_SIZE;
  return [
    0,
    ...Array.from({ length: TAIL_PAGES_PER_RUN }, (_, index) => tailStartSkip + index * PAGE_SIZE),
  ];
}

const TokenSchema = z.object({ id: z.string(), symbol: z.string(), decimals: z.unknown().optional() });
const PoolSchema = z.object({
  id: z.string().min(1), token0: TokenSchema, token1: TokenSchema,
  feeTier: z.unknown().optional(), totalValueLockedUSD: z.unknown().optional(), totalValueLockedToken0: z.unknown().optional(),
  totalValueLockedToken1: z.unknown().optional(), token1Price: z.unknown().optional(),
});
const PoolsDataSchema = z.object({ pools: z.array(z.unknown()) });
const PoolHourDataPageSchema = z.object({ poolHourDatas: z.array(z.unknown()) });
const HourSchema = z.object({ pool: z.object({ id: z.string() }), periodStartUnix: z.number(), volumeUSD: z.unknown().optional() });

function parseTokenDecimals(value: unknown): number {
  if (typeof value === "string" && value.trim() === "") return 18;
  if (typeof value !== "string" && typeof value !== "number") return 18;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 255 ? parsed : 18;
}

function buildPoolsQuery(skip: number): string {
  return `{
    pools(
      first: ${PAGE_SIZE},
      skip: ${skip},
      orderBy: totalValueLockedUSD,
      orderDirection: desc,
      where: { totalValueLockedUSD_gt: "10000" }
    ) {
      id
      feeTier
      totalValueLockedUSD
      totalValueLockedToken0
      totalValueLockedToken1
      token0Price
      token1Price
      token0 { id symbol decimals }
      token1 { id symbol decimals }
    }
  }`;
}

function buildPoolHourDataQuery(poolIds: string[], windowStartSec: number, windowEndSec: number): string {
  const ids = poolIds.map((id) => `"${id.toLowerCase()}"`).join(",");
  return `{
    poolHourDatas(
      first: 1000,
      orderBy: periodStartUnix,
      orderDirection: desc,
      where: {
        pool_in: [${ids}],
        periodStartUnix_gte: ${windowStartSec},
        periodStartUnix_lt: ${windowEndSec}
      }
    ) {
      periodStartUnix
      volumeUSD
      pool { id }
    }
  }`;
}

function summarizeBodySnippet(body: string): string {
  return body
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function describeSchemaFailure(error: z.ZodError): string {
  const issue = error.issues[0];
  return `${issue?.path.join(".") || "root"}: ${issue?.message}`;
}

async function fetchSubgraphJson<T>(
  subgraphUrl: string,
  query: string,
  dataSchema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  // `fetchTextWithRetry` owns a fresh per-attempt timeout, so the pre-armed
  // `buildDirectApiRequestSignal` wrapper must stay out of this call: passing an
  // outer 15s abort as `opts.signal` aborted attempt 1 and the helper rethrew
  // past the retry loop, which silently disabled the two retries. Only the
  // provider/phase signal is composed; it still bounds the chain as a whole.
  const result = await fetchTextWithRetry(
    subgraphUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify({ query }),
      signal,
    },
    2,
    {
      timeoutMs: SUBGRAPH_ATTEMPT_TIMEOUT_MS,
      throwOnFinalNetworkError: true,
      // Same 1,000-row page budget as the Uni V3 / V4 families.
      maxResponseBytes: SUBGRAPH_PAGE_MAX_RESPONSE_BYTES,
    },
  );
  if (!result?.response.ok) throw new Error(`returned ${result?.response.status ?? "unknown"}`);

  const rawBody = result.body;
  let body: unknown;
  try {
    body = JSON.parse(rawBody) as unknown;
  } catch (error) {
    throw new Error(
      `invalid-json: ${
        toErrorMessage(error)
      }; body=${summarizeBodySnippet(rawBody)}`,
    );
  }

  const envelope = SubgraphPageSchema.safeParse(body);
  if (!envelope.success) throw new Error(`malformed-response: ${describeSchemaFailure(envelope.error)}`);
  const json = envelope.data;
  if (json.errors?.length) {
    throw new Error(json.errors.map((entry) => entry.message ?? "unknown").join("; "));
  }
  if (!json.data) throw new Error("missing data");
  const data = dataSchema.safeParse(json.data);
  if (!data.success) throw new Error(`malformed-response: ${describeSchemaFailure(data.error)}`);
  return data.data;
}

export async function fetchPancakeSwapPools(
  graphApiKey: string | null,
  signal?: AbortSignal,
  db?: D1Database,
): Promise<PaginatedDexApiFetchResult> {
  if (!graphApiKey) {
    return makeDexApiFetchResult([], {
      ok: false,
      degraded: true,
      errors: ["missing GRAPH_API_KEY"],
    });
  }

  const pools: Array<DexApiPool & { volumeWindowEndSec: number | null }> = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const degradedChains: string[] = [];
  const physicalPoolKeys = new Set<string>();
  const incompleteChains: string[] = [];
  let exhaustiveChains = 0;
  let successfulChains = 0;
  let pagesFetched = 0;
  let partialChains = 0;
  const pendingPaginationUpdates: PendingDexSourcePaginationUpdate[] = [];
  const windowEndSec = Math.floor(Date.now() / 1000 / HOUR_SECONDS) * HOUR_SECONDS;
  const windowStartSec = windowEndSec - DAY_SECONDS;

  for (const { chain, subgraphId } of Object.values(PANCAKESWAP_V3_SUBGRAPHS)) {
    throwIfAborted(signal);
    const subgraphUrl = subgraphGatewayUrl(graphApiKey, subgraphId);
    const sourceKey = `pancakeswap-v3:${chain}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const paginationState = await readDexSourcePaginationState(db, sourceKey);
    const pageSkips = buildPancakePageSkips(paginationState.cursor);
    const tailStartSkip = pageSkips[1] ?? PAGE_SIZE;
    let nextCursor: number | null = tailStartSkip;
    let cycleCompleted = false;
    let chainCompletedOnPage1 = false;
    let chainCensusIncomplete = false;
    const chainPoolKeys: string[] = [];
    let chainPagesFetched = 0;
    let lastAttemptedSkip = 0;
    let chainError: string | null = null;
    try {
      for (let pageIndex = 0; pageIndex < pageSkips.length; pageIndex++) {
        const skip = pageSkips[pageIndex]!;
        const displayPage = skip / PAGE_SIZE + 1;
        lastAttemptedSkip = skip;
        throwIfAborted(signal);
        const data = await fetchSubgraphJson(subgraphUrl, buildPoolsQuery(skip), PoolsDataSchema, signal);
        if (!Array.isArray(data.pools)) throw new Error("malformed-response: pools must be an array");
        chainPagesFetched++;
        pagesFetched++;
        for (const rawRow of data.pools) {
          const poolAddress = isDexApiRecord(rawRow) && typeof rawRow.id === "string"
            ? canonicalEvmAddress(rawRow.id.trim(), { allowZero: false }) : null;
          if (poolAddress) chainPoolKeys.push(canonicalExitRouteScopedKey(chain, poolAddress));
          else chainCensusIncomplete = true;
        }
        const pagePools = data.pools.flatMap((row) => {
          const parsed = PoolSchema.safeParse(row);
          return parsed.success ? [parsed.data] : [];
        });
        if (pagePools.length !== data.pools.length) warnings.push(`${chain} page ${displayPage} skipped malformed pools`);
        if (data.pools.length === 0) {
          cycleCompleted = true;
          chainCompletedOnPage1 = skip === 0;
          nextCursor = PAGE_SIZE;
          break;
        }

        const volume24hByPool = new Map<string, number>();
        // Pools whose hour-data batch answered and whose rows all parsed. Only
        // these carry a measured 24h volume; a failed batch or a malformed row
        // leaves the pool's volume unobserved (null), never a measured zero.
        const volumeObservedPoolIds = new Set<string>();
        const hourDataPoolIdBatches = chunkArray(pagePools.map((pool) => pool.id), HOUR_DATA_BATCH_SIZE);
        let failedHourDataBatches = 0;
        for (let batchIndex = 0; batchIndex < hourDataPoolIdBatches.length; batchIndex++) {
          throwIfAborted(signal);
          const poolIdBatch = hourDataPoolIdBatches[batchIndex]!;
          try {
            const hourData = await fetchSubgraphJson(
              subgraphUrl,
              buildPoolHourDataQuery(poolIdBatch, windowStartSec, windowEndSec),
              PoolHourDataPageSchema,
              signal,
            );
            if (!Array.isArray(hourData.poolHourDatas)) {
              throw new Error("malformed-response: poolHourDatas must be an array");
            }

            const malformedPoolIds = new Set<string>();
            const requested = new Set(poolIdBatch.map((id) => id.toLowerCase()));
            const seenHours = new Set<string>();
            for (const raw of hourData.poolHourDatas) {
              const parsed = HourSchema.safeParse(raw);
              if (!parsed.success) {
                for (const id of requested) malformedPoolIds.add(id);
                continue;
              }
              const row = parsed.data;
              const poolId = row.pool.id.toLowerCase();
              if (!requested.has(poolId)) continue;
              const key = `${poolId}:${row.periodStartUnix}`;
              if (seenHours.has(key)) continue;
              seenHours.add(key);
              const volume = parseStrictFiniteDecimal(row.volumeUSD) ?? NaN;
              if (
                !Number.isFinite(volume) || volume < 0 ||
                row.periodStartUnix % HOUR_SECONDS !== 0 ||
                row.periodStartUnix < windowStartSec || row.periodStartUnix >= windowEndSec
              ) {
                malformedPoolIds.add(poolId);
                continue;
              }
              volume24hByPool.set(poolId, (volume24hByPool.get(poolId) ?? 0) + volume);
            }
            for (const poolId of poolIdBatch) {
              const normalizedPoolId = poolId.toLowerCase();
              if (!malformedPoolIds.has(normalizedPoolId)) volumeObservedPoolIds.add(normalizedPoolId);
            }
          } catch (error) {
            rethrowIfAborted(error, signal);
            failedHourDataBatches++;
            const message = toErrorMessage(error);
            logWorkerEventArgs("handler", "warn",
              "[fetch-pancakeswap]",
              chain,
              "poolHourDatas",
              `page ${displayPage} batch ${batchIndex + 1}/${hourDataPoolIdBatches.length}`,
              message,
            );
          }
        }
        if (failedHourDataBatches > 0) {
          logWorkerEventArgs("handler", "warn",
            "[fetch-pancakeswap]",
            chain,
            `page ${displayPage} completed with ${failedHourDataBatches}/${hourDataPoolIdBatches.length} hourData batch failures`,
          );
          warnings.push(
            `${chain} page ${displayPage} had ${failedHourDataBatches}/${hourDataPoolIdBatches.length} volume batch failures`,
          );
        }

        for (const pool of pagePools) {
          const tvlUsd = parseStrictFiniteDecimal(pool.totalValueLockedUSD) ?? NaN;
          if (!Number.isFinite(tvlUsd) || tvlUsd <= 0) continue;

          const feeTier = parseStrictFiniteDecimal(pool.feeTier) ?? NaN;
          const feeBps = Number.isFinite(feeTier) && feeTier > 0 ? feeTier / 100 : null;
          const reserve0 = parseStrictFiniteDecimal(pool.totalValueLockedToken0) ?? NaN;
          const reserve1 = parseStrictFiniteDecimal(pool.totalValueLockedToken1) ?? NaN;
          // DexApiPool.price is token1 per token0 — the ratio the subgraph publishes as token1Price.
          const token0PerToken1Price = parseStrictFiniteDecimal(pool.token1Price) ?? NaN;
          const volumeObserved = volumeObservedPoolIds.has(pool.id.toLowerCase());

          pools.push({
            source: "pancakeswap",
            chain,
            poolAddress: pool.id,
            poolType: classifyClPoolType("pancakeswap", feeBps),
            tokens: [
              {
                address: pool.token0.id,
                symbol: pool.token0.symbol,
                decimals: parseTokenDecimals(pool.token0.decimals),
              },
              {
                address: pool.token1.id,
                symbol: pool.token1.symbol,
                decimals: parseTokenDecimals(pool.token1.decimals),
              },
            ],
            price:
              Number.isFinite(token0PerToken1Price) && token0PerToken1Price > 0
                ? token0PerToken1Price
                : null,
            tvlUsd,
            // An answered query with no hour rows is a measured quiet day (0).
            volume24hUsd: volumeObserved ? volume24hByPool.get(pool.id.toLowerCase()) ?? 0 : null,
            volumeWindowEndSec: volumeObserved ? windowEndSec : null,
            feeRate: Number.isFinite(feeTier) && feeTier > 0 ? feeTier / 1_000_000 : null,
            balances: Number.isFinite(reserve0) && Number.isFinite(reserve1) ? [reserve0, reserve1] : null,
          });
        }

        if (data.pools.length < PAGE_SIZE) {
          cycleCompleted = true;
          chainCompletedOnPage1 = skip === 0;
          nextCursor = PAGE_SIZE;
          break;
        }
        if (skip > 0) nextCursor = skip + PAGE_SIZE;
      }
    } catch (error) {
      rethrowIfAborted(error, signal);
      chainError = toErrorMessage(error);
      degradedChains.push(chain);
      errors.push(`${chain}: ${chainError}`);
      logWorkerEventArgs("handler", "warn", "[fetch-pancakeswap]", chain, error);
    }

    for (const key of chainPoolKeys) physicalPoolKeys.add(key);
    // An empty first page can be a silent subgraph fault, so it proves nothing.
    if (chainError == null && chainCompletedOnPage1 && !chainCensusIncomplete && chainPoolKeys.length > 0) {
      exhaustiveChains++;
    } else {
      incompleteChains.push(chain);
    }

    if (chainPagesFetched > 0) {
      successfulChains++;
      if (!cycleCompleted) {
        partialChains++;
        warnings.push(`${chain}: pagination partial; resumeFromSkip=${nextCursor}`);
      }
    }

    // Pending only: the source-stage owner acknowledges durable observations.
    if (chainPagesFetched > 0 && paginationState.revision) {
      if (chainError != null) {
        nextCursor = lastAttemptedSkip > 0 ? lastAttemptedSkip : tailStartSkip;
      }
      const chainDiagnostics = warnings.filter(
        (warning) => warning.startsWith(`${chain}:`) || warning.startsWith(`${chain} page`),
      );
      pendingPaginationUpdates.push({
        sourceKey,
        cursor: String(nextCursor ?? PAGE_SIZE),
        cycleStartedAt: cycleCompleted ? nowSec : (paginationState.cycleStartedAt ?? nowSec),
        nowSec,
        completed: cycleCompleted,
        pagesFetched: chainPagesFetched,
        diagnostics: chainError == null
          ? chainDiagnostics
          : [...chainDiagnostics, `${chain} failure: ${chainError}`],
        expectedRevision: paginationState.revision,
        generation: crypto.randomUUID(),
      });
    }
  }

  if (pools.length > 0) {
    logWorkerEventArgs("handler", "info", `[fetch-pancakeswap] Fetched ${pools.length} pools`);
  }

  return { ...makeDexApiFetchResult(pools, {
    ok: successfulChains > 0,
    degraded: errors.length > 0,
    errors,
    warnings,
    ...(degradedChains.length > 0 ? { degradedChains } : {}),
    pagination: {
      state: partialChains > 0 ? "partial" : "complete",
      headRefreshed: successfulChains === Object.keys(PANCAKESWAP_V3_SUBGRAPHS).length,
      pagesFetched,
      cursor: partialChains > 0 ? `${partialChains}-chain-tail(s)` : null,
      cycleCompleted: partialChains === 0,
    },
  }),
  physicalPoolCensus: { exactPoolKeys: [...physicalPoolKeys], incompleteChains },
  pendingPaginationUpdates,
  censusScope: exhaustiveChains > 0 ? "exhaustive" : "bounded-sample" };
}
