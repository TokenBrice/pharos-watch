import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import { DEX_CURVE_FETCH_CONCURRENCY, DEX_SUBGRAPH_FETCH_CONCURRENCY } from "@shared/lib/cron-jobs";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isRecord } from "@shared/lib/type-guards";
import { throwIfAborted } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import { USER_AGENT } from "../../lib/constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  curveApiOrigin, CURVE_API_CHAIN_PATHS, UNISWAP_V4_SUBGRAPHS, UNIV3_MESSARI_SCHEMA_CHAINS, UNIV3_SUBGRAPHS,
} from "./constants";
import { parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import { subgraphGatewayUrl } from "./subgraph-helpers";
import type { NativeScoringPool } from "./native-scoring-pools";

// 140 pools x 7 rows fits one Graph page. Never paginate a partial window.
// One batch per deployment first, then the next highest-TVL pools within the cap.
const GRAPH_BATCH_SIZE = 140;
const GRAPH_BATCH_LIMIT = 12;
const CURVE_HISTORY_LIMIT = 24;
const WEEK = 7 * DAY_SECONDS;

type Daily = { date: number; volume: number | null };

export function applyCompletedDays(pool: NativeScoringPool, rows: Daily[], end: number): void {
  const days = new Map<number, number | null>();
  for (const { date, volume } of rows) {
    if (!Number.isSafeInteger(date) || date % DAY_SECONDS !== 0 || date < end - WEEK || date >= end) continue;
    days.set(date, days.has(date) || volume == null || !Number.isFinite(volume) || volume < 0 ? null : volume);
  }
  const reading = pool.volumeReading;
  const lastDay = days.get(end - DAY_SECONDS);
  if (reading.volume24hUsd == null && lastDay != null) {
    reading.volume24hUsd = lastDay;
    reading.observedAtSec = end;
    reading.volume24hSource = "direct_api";
  }
  let week = 0;
  for (let date = end - WEEK; date < end; date += DAY_SECONDS) {
    const value = days.get(date);
    if (value == null) return;
    week += value;
  }
  if (!Number.isFinite(week)) return;
  reading.volume7dUsd = week;
  reading.volume7dObservedAtSec = end;
  reading.volume7dSource = "direct_api";
}

export function applyCurveBulkVolume(pools: NativeScoringPool[], payload: unknown, receivedMs: number): void {
  if (!isRecord(payload) || payload.success !== true || !isRecord(payload.data) || !Array.isArray(payload.data.pools)) return;
  const clock = payload.generatedTimeMs;
  if (typeof clock !== "number" || !Number.isSafeInteger(clock) || clock < 1000 || clock > receivedMs ||
      receivedMs - clock > DEX_VOLUME_OBSERVATION_MAX_AGE_SEC * 1000) return;
  const volumes = new Map<string, number | null>();
  for (const row of payload.data.pools) {
    if (!isRecord(row) || typeof row.address !== "string") continue;
    const id = canonicalEvmAddress(row.address);
    if (!id) continue;
    const usd = row.volumeUSD;
    volumes.set(id, typeof usd === "number" && Number.isFinite(usd) && usd >= 0 &&
      (!volumes.has(id) || volumes.get(id) === usd) ? usd : null);
  }
  for (const pool of pools) {
    const usd = volumes.get(pool.physicalId);
    if (usd == null) continue;
    pool.volumeReading.volume24hUsd = usd;
    pool.volumeReading.observedAtSec = Math.floor(clock / 1000);
    pool.volumeReading.volume24hSource = "direct_api";
  }
}

function applyGraphVolume(pools: NativeScoringPool[], data: unknown, end: number) {
  if (!isRecord(data) || (data.errors != null && (!Array.isArray(data.errors) || data.errors.length)) ||
      !isRecord(data.data) || !isRecord(data.data._meta) || !isRecord(data.data._meta.block)) return;
  const timestamp = data.data._meta.block.timestamp;
  const clock = typeof timestamp === "number" ? timestamp : parseStrictFiniteDecimal(timestamp);
  const rows = data.data.poolDayDatas;
  if (!clock || !Number.isSafeInteger(clock) || clock < end || clock > Date.now() / 1000 ||
      !Array.isArray(rows) || rows.length >= 1000) return;
  const byPool = new Map<string, Daily[]>();
  for (const row of rows) {
    if (!isRecord(row) || !isRecord(row.pool) || typeof row.pool.id !== "string") continue;
    const id = row.pool.id.toLowerCase();
    const days = byPool.get(id) ?? [];
    const date = typeof row.date === "number" ? row.date : parseStrictFiniteDecimal(row.date);
    if (date != null) days.push({ date, volume: parseStrictFiniteDecimal(row.volumeUSD) });
    byPool.set(id, days);
  }
  for (const pool of pools) applyCompletedDays(pool, byPool.get(pool.physicalId) ?? [], end);
}

async function readVolume(url: string, deadlineMs: number, signal?: AbortSignal, query?: string): Promise<unknown> {
  throwIfAborted(signal);
  if (Date.now() >= deadlineMs) return null;
  const result = await fetchJsonWithRetry<unknown>(url, {
    headers: { "User-Agent": USER_AGENT, "Content-Type": "application/json" },
    ...(query ? { method: "POST", body: JSON.stringify({ query }) } : {}), signal,
  }, 0, { timeoutMs: 4_000, deadlineMs, maxResponseBytes: 2 * 1024 * 1024 }).catch(() => null);
  throwIfAborted(signal);
  return result?.response.ok ? result.body : null;
}

function groupPools(rows: NativeScoringPool[], key: (row: NativeScoringPool) => string) {
  const groups = new Map<string, NativeScoringPool[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return groups;
}

/** The phases drain serially. Missing schemas, clocks and days affect only the relevant windows. */
export async function populateNativeVolume(
  pools: NativeScoringPool[], graphApiKey: string | null, deadlineMs: number, signal?: AbortSignal,
  replayAsOfSec?: number,
): Promise<void> {
  const asOfSec = Math.min(replayAsOfSec ?? Infinity, Date.now() / 1000);
  const end = Math.floor(asOfSec / DAY_SECONDS) * DAY_SECONDS;
  const sorted = [...pools].sort((a, b) => b.tvlUsd - a.tvlUsd || a.physicalId.localeCompare(b.physicalId));
  const curve = sorted.filter((pool) => pool.protocol === "curve");
  const byChain = groupPools(curve, (pool) => pool.chain);
  const bulkEnd = Math.min(deadlineMs, Date.now() + 8_000);
  await mapWithConcurrency([...byChain], DEX_CURVE_FETCH_CONCURRENCY, async ([chain, entries]) => {
    const body = await readVolume(`${curveApiOrigin(chain)}/v1/getVolumes/${CURVE_API_CHAIN_PATHS[chain] ?? chain}`, bulkEnd, signal);
    // A replay can use the prior completed UTC day when the current rolling
    // number postdates its pinned clock. Never re-date the live observation.
    applyCurveBulkVolume(entries, body, Math.min(Date.now(), (replayAsOfSec ?? Infinity) * 1000));
  }, { signal });

  if (graphApiKey) {
    const groups = groupPools(sorted.filter((pool) => pool.protocol !== "curve" &&
      !UNIV3_MESSARI_SCHEMA_CHAINS[pool.chain]), (pool) => `${pool.protocol}:${pool.chain}`);
    const batches = [...groups.values()].flatMap((group) => Array.from(
      { length: Math.ceil(group.length / GRAPH_BATCH_SIZE) },
      (_, page) => ({ page, entries: group.slice(page * GRAPH_BATCH_SIZE, (page + 1) * GRAPH_BATCH_SIZE) }),
    )).sort((a, b) => a.page - b.page || b.entries[0]!.tvlUsd - a.entries[0]!.tvlUsd);
    const graphEnd = Math.min(deadlineMs, Date.now() + 10_000);
    await mapWithConcurrency(batches.slice(0, GRAPH_BATCH_LIMIT), DEX_SUBGRAPH_FETCH_CONCURRENCY, async ({ entries }) => {
      const { protocol, chain } = entries[0]!;
      const subgraph = (protocol === "uniswap-v3" ? UNIV3_SUBGRAPHS : UNISWAP_V4_SUBGRAPHS)[chain];
      if (!subgraph) return;
      const ids = entries.map((row) => row.physicalId);
      const query = `{ poolDayDatas(first: 1000, where: { pool_in: ${JSON.stringify(ids)}, date_gte: ${end - WEEK}, date_lt: ${end} }) {
        pool { id } date volumeUSD
      } _meta { block { timestamp } } }`;
      applyGraphVolume(entries, await readVolume(subgraphGatewayUrl(graphApiKey, subgraph), graphEnd, signal, query), end);
    }, { signal });
  }

  await mapWithConcurrency(curve.slice(0, CURVE_HISTORY_LIMIT), DEX_CURVE_FETCH_CONCURRENCY, async (pool) => {
    const chain = CURVE_API_CHAIN_PATHS[pool.chain] ?? pool.chain;
    const url = `https://prices.curve.finance/v1/volume/usd/${chain}/${pool.physicalId}?interval=day&start=${end - WEEK}&end=${end - 1}`;
    const body = await readVolume(url, deadlineMs, signal);
    if (!isRecord(body) || body.chain !== chain || typeof body.address !== "string" ||
        canonicalEvmAddress(body.address) !== pool.physicalId || !Array.isArray(body.data)) return;
    applyCompletedDays(pool, body.data.flatMap((row) => isRecord(row) && typeof row.timestamp === "number"
      ? [{ date: row.timestamp, volume: typeof row.volume === "number" ? row.volume : null }] : []), end);
  }, { signal });
  logWorkerEvent({ scope: "handler", job: "sync-dex-liquidity", level: "info", event: "native-volume-coverage",
    message: "Measured independent native volume windows", metadata: {
      pools: pools.length, measuredDay: pools.filter((p) => p.volumeReading.volume24hUsd != null).length,
      measuredWeek: pools.filter((p) => p.volumeReading.volume7dUsd != null).length,
      deadlineReached: Date.now() >= deadlineMs,
    } });
}
