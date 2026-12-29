#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mapWithConcurrency } from "@shared/lib/concurrency";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { assessFreshnessTimestampMs } from "@shared/lib/api-freshness-age";
import { FRESHNESS_RATIOS } from "@shared/lib/status-thresholds";
import { API_ORIGIN, PAGES_APP_ORIGIN, SITE_API_ORIGIN } from "@shared/lib/runtime-origins";
import { SITE_DATA_PATH_PREFIX } from "@shared/lib/site-data-lane";
import {
  DETAIL_SNAPSHOT_INPUT_ENTRY_MAX_BYTES,
  detailSnapshotSourceUpdatedAt,
} from "@shared/lib/detail-snapshot-inputs";
import {
  DETAIL_SNAPSHOT_INPUT_BATCH_SIZE,
  DETAIL_SNAPSHOT_INPUT_LEGACY_BATCH_SIZE,
  DetailSnapshotInputsResponseSchema,
  type DetailSnapshotInputEntry,
} from "@shared/types/detail-snapshot-inputs";
import { TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { classifySupplyCoverage } from "@shared/lib/supply-provenance";
import {
  StablecoinDetailResponseSchema,
  SupplyHistoryResponseSchema,
  SupplyObservationProvenanceSchema,
  type SupplyHistoryPoint,
  type SupplyObservationProvenance,
} from "@shared/types/supply";
import type { DetailSnapshotSupplyHistoryProvenance, StablecoinDetailSnapshot } from "../../src/lib/api";
import { readDetailSnapshotSupplyHistory } from "../../src/lib/detail-snapshot";
import { normalizeStablecoinLiveSummary, projectStablecoinLiveSummary } from "@shared/lib/stablecoin-live-summary";
import { StablecoinLiveSummarySchema, type StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS } from "../../src/lib/api-query-descriptors";
import { getScoresLatestSnapshotRow, type ScoresLatestSnapshotRow } from "../../src/lib/safety-grade-snapshot";
import {
  fetchWithRetry,
  generatorFetchHeaders,
  GENERATOR_API_KEY_ENV_NAMES,
  resolveApiPathUrl,
  resolveGeneratorApiBase,
} from "../lib/sync-from-api";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DETAIL_SNAPSHOT_OUTPUT_DIR = resolve(REPO_ROOT, "data/generated/stablecoin-detail-snapshots");
// 12 KiB: frxUSD's 33-chain 90-day supply envelope (9,179 B) overflowed the
// previous 8 KiB target, which dropped its supply lane and left the dossier in
// its loading state in the static export. The bound stays a hard cap; every
// other envelope is well under it.
export const DETAIL_SNAPSHOT_TARGET_BYTES = 12 * 1024;
// Each coin fetches detail + history concurrently; 3 coins x 2 lanes stays within the 6-connection budget.
const MAX_PARALLEL_COIN_REQUESTS = 3;
// Match the six-connection budget; bulk bodies finish before fallback reads begin.
const MAX_PARALLEL_BULK_REQUESTS = 6;
// Weighted socket cap for post-bulk stale refreshes (1 socket) and unavailable fallbacks (1 or 2 sockets).
const MAX_PARALLEL_FALLBACK_SOCKETS = 6;
// This is the UI stale band, not the endpoint's much stricter advisory budget.
export const DETAIL_SNAPSHOT_UI_STALE_AFTER_MS =
  API_FRESHNESS_MAX_AGE_SEC.stablecoins * FRESHNESS_RATIOS.DEGRADED * 1000;
export const DETAIL_SNAPSHOT_STALE_REFRESH_LIMIT = 24;
/**
 * The detail route materializes a new generation only for an active catalog
 * record; the predicate is the same one behind its `inactive catalog record`
 * 404 (`isActiveStablecoinMeta`). A frozen or otherwise non-active row can only
 * replay the cache row the bulk route already inspected.
 */
function detailGenerationRefreshable(coinId: string): boolean {
  const meta = TRACKED_META_BY_ID.get(coinId);
  return meta != null && isActiveStablecoinMeta(meta);
}

type UnavailableEntry = Extract<DetailSnapshotInputEntry, { status: "unavailable" }>;

function reusableExpiredHistory(entry: UnavailableEntry, assessedAt: number) {
  const { history, sources } = entry;
  const { supplySnapshotDate } = sources;
  if (entry.reason !== "detail-cache-too-old" || !history || !detailGenerationRefreshable(entry.id)
      || sources.detailCacheUpdatedAt === null || sources.publicationUpdatedAt === null
      || sources.supplySnapshotUpdatedAt === null || supplySnapshotDate === null
      || history.data.some((point) => point.date > supplySnapshotDate)
      || history.freshness.maxAgeSec !== API_FRESHNESS_MAX_AGE_SEC.supplyHistory
      || assessFreshnessTimestampMs(assessedAt, history.updatedAt).reason !== null
      || Buffer.byteLength(JSON.stringify(entry)) > DETAIL_SNAPSHOT_INPUT_ENTRY_MAX_BYTES) return undefined;
  return history;
}

/**
 * Bulk reasons a non-active record reports when its detail cache row is absent:
 * the row itself, or the inline history lane failing closed (missing supply
 * marker, non-empty rows without a clock). The latter two also follow a cached
 * row, so only a null `sources.detailCacheUpdatedAt` proves the absence.
 */
const DETAIL_CACHE_ABSENT_REASONS = new Set<UnavailableEntry["reason"]>([
  "detail-cache-missing", "supply-marker-missing", "source-clock-unavailable",
]);
/**
 * Supply-history numbers keep 10 significant digits: far finer than any chart,
 * delta or depeg reading, and 1-1.5 KB lighter on a 90-day history, so the
 * small dated scores-latest lane still fits beside both live lanes.
 */
export const DETAIL_SNAPSHOT_HISTORY_SIGNIFICANT_DIGITS = 10;

/** Significant digits, not decimals: a tiny observed value never rounds to zero. */
function roundSignificant(value: number): number {
  return Number(value.toPrecision(DETAIL_SNAPSHOT_HISTORY_SIGNIFICANT_DIGITS));
}

type SupplyChainGuardChain = NonNullable<SupplyObservationProvenance["supplyChainGuard"]>["chains"][number];

/**
 * The partial-chain provenance the detail chart acts on, reduced to schema-required real fields so that
 * `classifySupplyCoverage` and `classifySupplyAmountCoverage` read exactly as on the full record: source,
 * clock, guard reason/status, `partialCoverage` when set, and its unavailable chains (the first chain when the
 * guard publishes a remainder without one). Optional chain evidence (`chainId`, reviewed-exclusion URLs,
 * repairs, read clocks), the market quote and the native-quantity flag are dropped; duplicate chains collapse.
 */
function compactPartialSupplyProvenance(provenance: SupplyObservationProvenance): SupplyObservationProvenance {
  const guard = provenance.supplyChainGuard!;
  const unavailable = guard.chains.filter((chain) => chain.resolution === "unavailable");
  const chains = new Map<string, SupplyChainGuardChain>();
  for (const chain of unavailable.length ? unavailable : guard.chains.slice(0, 1)) {
    const compact: SupplyChainGuardChain = {
      chainLabel: chain.chainLabel,
      listCurrentUsd: chain.listCurrentUsd === null ? null : roundSignificant(chain.listCurrentUsd),
      baselineUsd: roundSignificant(chain.baselineUsd),
      baselineObservedAt: chain.baselineObservedAt,
      baselineSource: chain.baselineSource,
      resolution: chain.resolution,
    };
    chains.set(JSON.stringify(compact), compact);
  }
  return {
    supplySource: provenance.supplySource,
    supplyObservedAt: provenance.supplyObservedAt,
    supplyChainGuard: {
      reason: guard.reason,
      status: guard.status,
      ...(guard.partialCoverage === true ? { partialCoverage: true as const } : {}),
      chains: [...chains.values()],
    },
  };
}

interface CompactSupplyHistory {
  points: SupplyHistoryPoint[];
  provenance?: DetailSnapshotSupplyHistoryProvenance;
}

/**
 * Same points and dates; an unavailable price stays null. Native-quantity and valuation fields, which no
 * snapshot reader uses, are dropped (absent reads as unrecorded, never zero). Only partial-chain provenance
 * (the one state the detail chart acts on) is kept, compacted and factored into a deduplicated sidecar that
 * `readDetailSnapshotSupplyHistory` rejoins: a guard repeats verbatim across days, so a 90-day partial history
 * costs one record. Other provenance is dropped to fit the byte budget and reads as unrecorded there, never as
 * complete.
 */
function compactSupplyHistory(source: readonly SupplyHistoryPoint[]): CompactSupplyHistory {
  const records: SupplyObservationProvenance[] = [];
  const recordIndexByKey = new Map<string, number>();
  const pairs: DetailSnapshotSupplyHistoryProvenance["points"] = [];
  const points = source.map((point, pointIndex): SupplyHistoryPoint => {
    if (classifySupplyCoverage(point.supplyProvenance) === "partial") {
      const record = compactPartialSupplyProvenance(point.supplyProvenance!);
      const key = JSON.stringify(record);
      let recordIndex = recordIndexByKey.get(key);
      if (recordIndex === undefined) {
        recordIndex = records.push(record) - 1;
        recordIndexByKey.set(key, recordIndex);
      }
      pairs.push([pointIndex, recordIndex]);
    }
    return {
      date: point.date,
      circulatingUsd: roundSignificant(point.circulatingUsd),
      price: point.price === null ? null : roundSignificant(point.price),
    };
  });
  return { points, ...(pairs.length ? { provenance: { records, points: pairs } } : {}) };
}

export function selectStaleDetailSnapshotRefreshIds(
  entries: readonly DetailSnapshotInputEntry[],
  assessedAt: number,
  limit = DETAIL_SNAPSHOT_STALE_REFRESH_LIMIT,
): string[] {
  if (!Number.isInteger(limit) || limit < 0 || limit > DETAIL_SNAPSHOT_STALE_REFRESH_LIMIT) {
    throw new Error(`Detail snapshot stale refresh limit must be an integer from 0 to ${DETAIL_SNAPSHOT_STALE_REFRESH_LIMIT}`);
  }
  return entries
    .filter((entry): entry is Extract<DetailSnapshotInputEntry, { status: "available" }> =>
      entry.status === "available" && assessedAt - entry.updatedAt.liveSummary > DETAIL_SNAPSHOT_UI_STALE_AFTER_MS)
    .sort((left, right) => left.updatedAt.liveSummary - right.updatedAt.liveSummary || left.id.localeCompare(right.id))
    .slice(0, limit)
    .map((entry) => entry.id);
}

/** Only emitted detail-summary lanes enter these statistics, never artifact clocks. */
export function reportSnapshotProducerAges(
  snapshots: readonly StablecoinDetailSnapshot[],
  assessedAt = Date.now(),
): string {
  const clocks = snapshots.filter((snapshot) => snapshot.lanes.liveSummary != null)
    .map((snapshot) => snapshot.updatedAt?.liveSummary);
  const validClocks = clocks.filter((clock): clock is number =>
    clock != null && Number.isFinite(clock) && clock > 0 && clock <= assessedAt);
  const ages = validClocks.map((clock) => assessedAt - clock).sort((left, right) => left - right);
  const percentile = (ratio: number): string => ages.length
    ? `${(ages[Math.ceil(ages.length * ratio) - 1] / 60_000).toFixed(1)} min`
    : "unavailable";
  return `Detail snapshot producer age (liveSummary; assessedAt=${new Date(assessedAt).toISOString()}; ` +
    `oldestProducerAt=${validClocks.length ? new Date(Math.min(...validClocks)).toISOString() : "unavailable"}): ` +
    `max=${percentile(1)}, p50=${percentile(0.5)}, p95=${percentile(0.95)}; ` +
    `above UI stale budget ${DETAIL_SNAPSHOT_UI_STALE_AFTER_MS / 60_000} min: ` +
    `${ages.filter((age) => age > DETAIL_SNAPSHOT_UI_STALE_AFTER_MS).length}/${ages.length}; ` +
    `unavailable clocks=${clocks.length - ages.length}; no summary lane=${snapshots.length - clocks.length}`;
}

export class DetailSnapshotHttpError extends Error {
  readonly status: number;

  constructor(url: string, status: number, body: string) {
    super(`Failed to fetch ${url}: HTTP ${status}${body ? ` (${body.slice(0, 160)})` : ""}`);
    this.name = "DetailSnapshotHttpError";
    this.status = status;
  }
}

export interface SnapshotInputs {
  generatedAt: number;
  liveSummariesById: ReadonlyMap<string, StablecoinLiveSummary | null>;
  supplyHistoryById: ReadonlyMap<string, SupplyHistoryPoint[] | null>;
  updatedAtById: ReadonlyMap<string, StablecoinDetailSnapshot["updatedAt"]>;
  /** The release's committed scores-latest rows; defaults to the current mirror. */
  readScoresLatestRow?: (id: string) => ScoresLatestSnapshotRow | null;
}

export function buildStablecoinDetailSnapshots(inputs: SnapshotInputs): StablecoinDetailSnapshot[] {
  const readScoresLatestRow = inputs.readScoresLatestRow ?? getScoresLatestSnapshotRow;
  return TRACKED_STABLECOINS.map((coin) => {
    const liveSummary = inputs.liveSummariesById.get(coin.id);
    const sourceHistory = inputs.supplyHistoryById.get(coin.id);
    const supplyHistory = sourceHistory ? compactSupplyHistory(sourceHistory) : null;
    const snapshot: StablecoinDetailSnapshot = {
      version: 1,
      stablecoinId: coin.id,
      generatedAt: inputs.generatedAt,
      updatedAt: inputs.updatedAtById.get(coin.id) ?? {},
      lanes: {
        ...(liveSummary ? { liveSummary } : {}),
        ...(supplyHistory ? { supplyHistory: supplyHistory.points } : {}),
        ...(supplyHistory?.provenance ? { supplyHistoryProvenance: supplyHistory.provenance } : {}),
      },
    };
    let cappedSnapshot = snapshot;
    let snapshotBytes = serializedSnapshotBytes(cappedSnapshot);
    if (snapshotBytes > DETAIL_SNAPSHOT_TARGET_BYTES && cappedSnapshot.lanes.supplyHistory) {
      const {
        supplyHistory: _oversizedSupplyHistory, supplyHistoryProvenance: _oversizedProvenance, ...lanes
      } = cappedSnapshot.lanes;
      console.warn(
        `[stablecoin-detail-snapshots] Omitting supply history for ${coin.id}: ` +
        `${snapshotBytes} byte envelope exceeds the ${DETAIL_SNAPSHOT_TARGET_BYTES / 1024} KiB target`,
      );
      cappedSnapshot = { ...cappedSnapshot, lanes };
      snapshotBytes = serializedSnapshotBytes(cappedSnapshot);
    }
    if (snapshotBytes > DETAIL_SNAPSHOT_TARGET_BYTES && cappedSnapshot.lanes.liveSummary) {
      const { liveSummary: _oversizedLiveSummary, ...lanes } = cappedSnapshot.lanes;
      console.warn(
        `[stablecoin-detail-snapshots] Omitting live summary for ${coin.id}: ` +
        `${snapshotBytes} byte envelope still exceeds the ${DETAIL_SNAPSHOT_TARGET_BYTES / 1024} KiB target`,
      );
      cappedSnapshot = { ...cappedSnapshot, lanes };
      snapshotBytes = serializedSnapshotBytes(cappedSnapshot);
    }
    if (snapshotBytes > DETAIL_SNAPSHOT_TARGET_BYTES) {
      throw new Error(
        `[stablecoin-detail-snapshots] Empty envelope for ${coin.id} is ${snapshotBytes} bytes; ` +
        `cannot satisfy the ${DETAIL_SNAPSHOT_TARGET_BYTES / 1024} KiB hard cap`,
      );
    }
    // Display-only release values, dated by the dataset clock; never a query
    // seed. They never displace a live lane (the dossier needs both to leave
    // its loading state), so they join only the capped envelope.
    const scoresRow = readScoresLatestRow(coin.id);
    if (scoresRow) {
      const { asOfMs, ...safetyAssessment } = scoresRow;
      const withAssessment: StablecoinDetailSnapshot = {
        ...cappedSnapshot,
        updatedAt: { ...cappedSnapshot.updatedAt, safetyAssessment: asOfMs },
        lanes: { ...cappedSnapshot.lanes, safetyAssessment },
      };
      const withAssessmentBytes = serializedSnapshotBytes(withAssessment);
      if (withAssessmentBytes <= DETAIL_SNAPSHOT_TARGET_BYTES) return withAssessment;
      console.warn(
        `[stablecoin-detail-snapshots] Omitting saved safety assessment for ${coin.id}: ` +
        `${withAssessmentBytes} byte envelope exceeds the ${DETAIL_SNAPSHOT_TARGET_BYTES / 1024} KiB target`,
      );
    }
    return cappedSnapshot;
  });
}

export function serializedSnapshotBytes(snapshot: StablecoinDetailSnapshot): number {
  return Buffer.byteLength(`${JSON.stringify(snapshot)}\n`);
}

export function validateStablecoinDetailSnapshot(snapshot: unknown): StablecoinDetailSnapshot {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("Detail snapshot must be an object");
  }
  const candidate = snapshot as Partial<StablecoinDetailSnapshot>;
  if (candidate.version !== 1 || typeof candidate.stablecoinId !== "string" ||
      typeof candidate.generatedAt !== "number" || !Number.isFinite(candidate.generatedAt) ||
      !candidate.lanes || typeof candidate.lanes !== "object") {
    throw new Error("Detail snapshot header is invalid");
  }
  if (candidate.lanes.liveSummary) StablecoinLiveSummarySchema.parse(candidate.lanes.liveSummary);
  if (candidate.lanes.supplyHistory) SupplyHistoryResponseSchema.parse(candidate.lanes.supplyHistory);
  if (candidate.lanes.supplyHistoryProvenance) {
    const { records, points } = candidate.lanes.supplyHistoryProvenance;
    if (!Array.isArray(records) || !Array.isArray(points) || points.length === 0
      || points.some((pair) => !Array.isArray(pair) || pair.length !== 2)) {
      throw new Error("Detail snapshot supply-history provenance is malformed");
    }
    for (const record of records) SupplyObservationProvenanceSchema.parse(record);
    if (!readDetailSnapshotSupplyHistory(candidate as StablecoinDetailSnapshot)) {
      throw new Error("Detail snapshot supply-history provenance does not align with its supply-history lane");
    }
  }
  if (candidate.lanes.safetyAssessment) {
    const assessment = candidate.lanes.safetyAssessment;
    const nullableNumber = (value: unknown) => value === null || (typeof value === "number" && Number.isFinite(value));
    if (!nullableNumber(assessment.score) || !nullableNumber(assessment.dewsScore)
      || !nullableNumber(assessment.liquidityScore)
      || (assessment.grade !== null && typeof assessment.grade !== "string")
      || (assessment.dewsBand !== null && typeof assessment.dewsBand !== "string")
      || !(candidate.updatedAt?.safetyAssessment != null && candidate.updatedAt.safetyAssessment > 0)) {
      throw new Error("Detail snapshot safety assessment lane is invalid or undated");
    }
  }
  for (const updatedAt of Object.values(candidate.updatedAt ?? {})) {
    if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt < 0) {
      throw new Error("Detail snapshot source clock is invalid");
    }
  }
  return candidate as StablecoinDetailSnapshot;
}

function loadBuildAuthentication(): void {
  if (process.env.PHAROS_API_KEY?.trim() || process.env.SITE_API_SHARED_SECRET?.trim()) return;
  const envFile = resolve(REPO_ROOT, ".env.local");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
}

function hasGeneratorCredential(): boolean {
  return GENERATOR_API_KEY_ENV_NAMES.some((name) => process.env[name]?.trim());
}

/**
 * Credentialed runs read the authoritative API; Pages
 * release builds carry no API secret and read the public GET-only
 * `/_site-data` lane the release refresh already uses.
 */
export function resolveSnapshotApiBase(): string {
  const configured = resolveGeneratorApiBase();
  if (configured) return configured;
  if (process.env.SITE_API_SHARED_SECRET?.trim()) return SITE_API_ORIGIN;
  if (hasGeneratorCredential()) return API_ORIGIN;
  return `${PAGES_APP_ORIGIN}${SITE_DATA_PATH_PREFIX}`;
}

async function authenticatedGeneratorHeaders(url: string): Promise<Record<string, string>> {
  const headers = await generatorFetchHeaders(url);
  const isSiteDataRequest = new URL(url).pathname.startsWith(`${SITE_DATA_PATH_PREFIX}/`);
  const hasCredential = Object.keys(headers).some((name) => !["accept", "origin"].includes(name.toLowerCase()));
  if (!isSiteDataRequest && !hasCredential) {
    throw new Error("PHAROS_API_KEY or SITE_API_SHARED_SECRET is required for detail snapshot generation");
  }
  return headers;
}

async function fetchDetailSnapshotJson(url: string): Promise<{ data: unknown; updatedAt: number | null }> {
  const response = await fetchWithRetry(url, { headers: await authenticatedGeneratorHeaders(url) }, {
    logLabel: "stablecoin-detail-snapshots",
  });
  if (!response.ok) {
    const body = await response.text();
    throw new DetailSnapshotHttpError(url, response.status, body);
  }
  const data: unknown = await response.json();
  return { data, updatedAt: detailSnapshotSourceUpdatedAt(data, response.headers) };
}

export async function fetchOptionalDetailSnapshotLane<T>(
  label: string,
  url: string,
  schema: { parse(value: unknown): T },
): Promise<{ data: T; updatedAt?: number } | null> {
  try {
    const payload = await fetchDetailSnapshotJson(url);
    return { data: schema.parse(payload.data), ...(payload.updatedAt !== null ? { updatedAt: payload.updatedAt } : {}) };
  } catch (error) {
    if (error instanceof DetailSnapshotHttpError && (error.status === 404 || error.status === 410)) {
      console.warn(`[stablecoin-detail-snapshots] Omitting ${label} lane: ${error.message}`);
      return null;
    }
    throw error;
  }
}

class WeightedSemaphore {
  private available: number;
  private readonly capacity: number;
  private readonly waiters: Array<{ permits: number; resolve: () => void }> = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error(`Semaphore capacity must be a positive integer, received ${capacity}`);
    }
    this.capacity = capacity;
    this.available = capacity;
  }

  async acquire(permits: number): Promise<void> {
    if (!Number.isInteger(permits) || permits < 0 || permits > this.capacity) {
      throw new Error(`Semaphore permits must be an integer from 0 to ${this.capacity}, received ${permits}`);
    }
    if (permits === 0) return;
    if (this.waiters.length === 0 && this.available >= permits) {
      this.available -= permits;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push({ permits, resolve });
    });
  }

  release(permits: number): void {
    if (!Number.isInteger(permits) || permits < 0 || permits > this.capacity) {
      throw new Error(`Semaphore permits must be an integer from 0 to ${this.capacity}, received ${permits}`);
    }
    if (permits === 0) return;
    this.available += permits;
    if (this.available > this.capacity) {
      throw new Error("Semaphore released more permits than its capacity");
    }
    while (this.waiters.length > 0 && this.available >= this.waiters[0].permits) {
      const next = this.waiters.shift()!;
      this.available -= next.permits;
      next.resolve();
    }
  }
}

export interface DetailSnapshotGenerationOptions {
  source?: "per-coin" | "bulk";
  generatedAt?: number;
  staleRefreshLimit?: number;
}

interface SnapshotCoinLanes {
  id: string;
  liveSummary: StablecoinLiveSummary | null;
  supplyHistory: SupplyHistoryPoint[] | null;
  updatedAt: StablecoinDetailSnapshot["updatedAt"];
}

export async function generateSnapshots(
  bootstrap = process.env.PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP === "1",
  options: DetailSnapshotGenerationOptions = {},
): Promise<StablecoinDetailSnapshot[]> {
  if (bootstrap) {
    // Bootstrap needs valid importable envelopes, not live data or credentials.
    return buildStablecoinDetailSnapshots({
      generatedAt: 0,
      liveSummariesById: new Map(),
      supplyHistoryById: new Map(),
      updatedAtById: new Map(),
    });
  }
  loadBuildAuthentication();
  const apiBase = resolveSnapshotApiBase();
  const liveIds = TRACKED_STABLECOINS
    .filter((coin) => coin.status == null || coin.status === "active" || coin.status === "frozen")
    .map((coin) => coin.id);
  let source = options.source ?? process.env.PHAROS_DETAIL_SNAPSHOT_SOURCE ?? "per-coin";
  if (source !== "per-coin" && source !== "bulk") {
    throw new Error(`Invalid PHAROS_DETAIL_SNAPSHOT_SOURCE: ${source}`);
  }
  if (source === "bulk" && !process.env.SITE_API_SHARED_SECRET?.trim()) {
    // Credentialless Pages releases retain the ordinary public per-coin transport.
    console.warn("[stablecoin-detail-snapshots] bulk requires SITE_API_SHARED_SECRET; using per-coin acquisition");
    source = "per-coin";
  }
  const fetchDetailLane = (id: string) => fetchOptionalDetailSnapshotLane(
    `coin detail for ${id}`,
    resolveApiPathUrl(apiBase, API_PATHS.stablecoinDetail(id)),
    StablecoinDetailResponseSchema,
  );
  const fetchHistoryLane = (id: string) => fetchOptionalDetailSnapshotLane(
    `supply history for ${id}`,
    resolveApiPathUrl(apiBase, API_PATHS.supplyHistory(id, STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS)),
    SupplyHistoryResponseSchema,
  );
  const assessedAt = options.generatedAt ?? Date.now();
  const assessedAtSec = Math.floor(assessedAt / 1000);
  const fetchCoin = async (
    id: string,
    detailLane = true,
    bulkHistory?: { data: SupplyHistoryPoint[]; updatedAt: number },
  ): Promise<SnapshotCoinLanes> => {
    const [detail, history] = await Promise.all([
      detailLane ? fetchDetailLane(id) : Promise.resolve(null),
      bulkHistory ?? fetchHistoryLane(id),
    ]);
    if (!detail && !history) {
      throw new Error(`No detail snapshot lanes were available for live stablecoin ${id}.`);
    }
    return {
      id,
      liveSummary: detail ? projectStablecoinLiveSummary(detail.data, id, assessedAtSec, TRACKED_META_BY_ID.get(id)?.detailProvider) : null,
      supplyHistory: history?.data ?? null,
      updatedAt: {
        ...(detail?.updatedAt != null ? { liveSummary: detail.updatedAt } : {}),
        ...(history?.updatedAt != null ? { supplyHistory: history.updatedAt } : {}),
      },
    };
  };
  const lanes: SnapshotCoinLanes[] = [];
  const acquisition: Array<{
    id: string;
    source: "per-coin" | "bulk-cache-only" | "bulk-history-only" | "bulk-unavailable-fallback"
      | "bulk-unavailable-history-only" | "bulk-unavailable-detail-only" | "bulk-stale-refresh";
    updatedAt: SnapshotCoinLanes["updatedAt"];
    bulkUpdatedAt?: SnapshotCoinLanes["updatedAt"];
    bulkSources?: DetailSnapshotInputEntry["sources"];
    reason?: string;
  }> = [];
  let staleCandidateCount = 0;
  if (source === "per-coin") {
    lanes.push(...await mapWithConcurrency(liveIds, MAX_PARALLEL_COIN_REQUESTS, (id) => fetchCoin(id)));
    acquisition.push(...lanes.map((lane) => ({ id: lane.id, source: "per-coin" as const, updatedAt: lane.updatedAt })));
  } else {
    // Bulk is an internal site-only transport even when ordinary per-coin reads
    // use the public API key lane. Explicit site/preview bases remain supported.
    const bulkApiBase = apiBase === API_ORIGIN || new URL(apiBase).pathname.startsWith(SITE_DATA_PATH_PREFIX)
      ? SITE_API_ORIGIN
      : apiBase;
    const batches: string[][] = [];
    for (let offset = 0; offset < liveIds.length; offset += DETAIL_SNAPSHOT_INPUT_BATCH_SIZE) {
      batches.push(liveIds.slice(offset, offset + DETAIL_SNAPSHOT_INPUT_BATCH_SIZE));
    }
    const fetchBulkChunk = async (ids: readonly string[]): Promise<DetailSnapshotInputEntry[]> => {
      const payload = await fetchDetailSnapshotJson(
        resolveApiPathUrl(bulkApiBase, API_PATHS.stablecoinDetailSnapshotInputs(ids)),
      );
      const { entries } = DetailSnapshotInputsResponseSchema.parse(payload.data);
      const requested = new Set(ids);
      const received = new Set(entries.map((entry) => entry.id));
      if (entries.length !== ids.length || received.size !== ids.length || entries.some((entry) => !requested.has(entry.id))) {
        throw new Error("Bulk detail snapshot response did not account for every requested coin exactly once");
      }
      return entries;
    };
    let legacyBatchCap = false;
    const fetchLegacySplit = async (ids: readonly string[]): Promise<DetailSnapshotInputEntry[]> => {
      const split: DetailSnapshotInputEntry[] = [];
      for (let offset = 0; offset < ids.length; offset += DETAIL_SNAPSHOT_INPUT_LEGACY_BATCH_SIZE) {
        split.push(...await fetchBulkChunk(ids.slice(offset, offset + DETAIL_SNAPSHOT_INPUT_LEGACY_BATCH_SIZE)));
      }
      return split;
    };
    const responses = await mapWithConcurrency(batches, MAX_PARALLEL_BULK_REQUESTS, async (ids) => {
      if (legacyBatchCap && ids.length > DETAIL_SNAPSHOT_INPUT_LEGACY_BATCH_SIZE) {
        return fetchLegacySplit(ids);
      }
      try {
        return await fetchBulkChunk(ids);
      } catch (error) {
        if (
          error instanceof DetailSnapshotHttpError
          && error.status === 400
          && ids.length > DETAIL_SNAPSHOT_INPUT_LEGACY_BATCH_SIZE
        ) {
          if (!legacyBatchCap) {
            legacyBatchCap = true;
            console.warn(
              `[stablecoin-detail-snapshots] Bulk batch of ${ids.length} rejected with HTTP 400; ` +
              `falling back to legacy batch size ${DETAIL_SNAPSHOT_INPUT_LEGACY_BATCH_SIZE}`,
            );
          }
          return fetchLegacySplit(ids);
        }
        throw error;
      }
    });
    const entries = responses.flat();
    staleCandidateCount = entries.filter((entry) =>
      entry.status === "available" && assessedAt - entry.updatedAt.liveSummary > DETAIL_SNAPSHOT_UI_STALE_AFTER_MS).length;
    // Only a refreshable record can spend the capped stale-refresh budget on new
    // data; a non-active row would re-read the generation the bulk route returned.
    const refreshIds = new Set(selectStaleDetailSnapshotRefreshIds(
      entries.filter((entry) => detailGenerationRefreshable(entry.id)),
      assessedAt,
      options.staleRefreshLimit,
    ));
    // Stale refreshes (1 socket) and unavailable fallbacks (1 or 2 sockets) share a FIFO 6-permit
    // socket semaphore through body reads and retries; cache-only and history-only rows take 0 permits.
    const semaphore = new WeightedSemaphore(MAX_PARALLEL_FALLBACK_SOCKETS);
    let acquisitionFailed = false;
    const buildProvenance = (
      entry: DetailSnapshotInputEntry,
      entrySource: (typeof acquisition)[number]["source"],
      lane: SnapshotCoinLanes,
    ) => ({
      id: entry.id,
      source: entrySource,
      updatedAt: lane.updatedAt,
      bulkSources: entry.sources,
      ...(entry.status !== "available" && { reason: entry.reason }),
      ...(entry.status !== "unavailable"
        ? { bulkUpdatedAt: entry.updatedAt }
        : entrySource === "bulk-unavailable-detail-only" && { bulkUpdatedAt: { supplyHistory: lane.updatedAt.supplyHistory } }),
    });
    const acquired = await Promise.all(entries.map((entry) => {
      if (entry.status === "history-only") {
        const lane: SnapshotCoinLanes = {
          id: entry.id,
          liveSummary: null,
          supplyHistory: entry.supplyHistory,
          updatedAt: entry.updatedAt.supplyHistory != null
            ? { supplyHistory: entry.updatedAt.supplyHistory }
            : {},
        };
        return { lane, provenance: buildProvenance(entry, "bulk-history-only", lane) };
      }
      if (entry.status === "available" && !refreshIds.has(entry.id)) {
        const lane: SnapshotCoinLanes = {
          id: entry.id,
          liveSummary: normalizeStablecoinLiveSummary(entry.liveSummary),
          supplyHistory: entry.supplyHistory,
          updatedAt: entry.updatedAt,
        };
        return { lane, provenance: buildProvenance(entry, "bulk-cache-only", lane) };
      }
      // The detail route can only return an inactive 404 for a cache-absent inactive record.
      const historyOnly = entry.status === "unavailable" && DETAIL_CACHE_ABSENT_REASONS.has(entry.reason)
        && entry.sources.detailCacheUpdatedAt === null && !detailGenerationRefreshable(entry.id);
      const bulkHistory = entry.status === "available"
        ? { data: entry.supplyHistory, updatedAt: entry.updatedAt.supplyHistory }
        : reusableExpiredHistory(entry, assessedAt);
      const entrySource = entry.status === "available" ? "bulk-stale-refresh"
        : historyOnly ? "bulk-unavailable-history-only"
        : bulkHistory ? "bulk-unavailable-detail-only" : "bulk-unavailable-fallback";
      const permits = historyOnly || bulkHistory ? 1 : 2;
      return (async () => {
        await semaphore.acquire(permits);
        try {
          if (acquisitionFailed) {
            throw new Error(`Aborted ${entrySource} for ${entry.id} after earlier fallback failure`);
          }
          console.warn(`[stablecoin-detail-snapshots] ${entrySource} for ${entry.id}`);
          const lane = await fetchCoin(entry.id, !historyOnly, bulkHistory);
          return { lane, provenance: buildProvenance(entry, entrySource, lane) };
        } catch (error) {
          acquisitionFailed = true;
          throw error;
        } finally {
          semaphore.release(permits);
        }
      })();
    }));
    lanes.push(...acquired.map(({ lane }) => lane));
    acquisition.push(...acquired.map(({ provenance }) => provenance));
  }
  // Keep run-scoped provenance in build evidence, not the byte-equivalent seed
  // envelope. "stale-refresh" names the path read, not a claim of newer data.
  console.log(JSON.stringify({ detailSnapshotAcquisition: {
    assessedAt, staleRefreshBudgetMs: DETAIL_SNAPSHOT_UI_STALE_AFTER_MS,
    staleRefreshLimit: options.staleRefreshLimit ?? DETAIL_SNAPSHOT_STALE_REFRESH_LIMIT,
    staleCandidateCount, entries: acquisition,
  } }));
  return buildStablecoinDetailSnapshots({
    generatedAt: options.generatedAt ?? Date.now(),
    liveSummariesById: new Map(lanes.map((lane) => [lane.id, lane.liveSummary])),
    supplyHistoryById: new Map(lanes.map((lane) => [lane.id, lane.supplyHistory])),
    updatedAtById: new Map(lanes.map((lane) => [lane.id, lane.updatedAt])),
  });
}

function reportSizes(snapshots: readonly StablecoinDetailSnapshot[]): Record<string, number> {
  return Object.fromEntries(snapshots.map((snapshot) => [
    snapshot.stablecoinId,
    serializedSnapshotBytes(snapshot),
  ]));
}

export function writeSnapshots(snapshots: readonly StablecoinDetailSnapshot[], outputDir = DETAIL_SNAPSHOT_OUTPUT_DIR): void {
  mkdirSync(outputDir, { recursive: true });
  const expectedFiles = new Set(snapshots.map((snapshot) => `${snapshot.stablecoinId}.json`));
  for (const file of readdirSync(outputDir)) {
    if (file.endsWith(".json") && !expectedFiles.has(file)) unlinkSync(resolve(outputDir, file));
  }
  for (const snapshot of snapshots) {
    validateStablecoinDetailSnapshot(snapshot);
    writeFileSync(resolve(outputDir, `${snapshot.stablecoinId}.json`), `${JSON.stringify(snapshot)}\n`);
  }
}

export function checkSnapshots(outputDir = DETAIL_SNAPSHOT_OUTPUT_DIR): StablecoinDetailSnapshot[] {
  if (!existsSync(outputDir)) throw new Error("Stablecoin detail snapshots are not generated");
  const expectedFiles = new Set(TRACKED_STABLECOINS.map((coin) => `${coin.id}.json`));
  const obsolete = readdirSync(outputDir).filter((file) => file.endsWith(".json") && !expectedFiles.has(file));
  if (obsolete.length > 0) throw new Error(`Obsolete stablecoin detail snapshots: ${obsolete.join(", ")}`);
  return TRACKED_STABLECOINS.map((coin) => {
    const path = resolve(outputDir, `${coin.id}.json`);
    if (!existsSync(path)) throw new Error(`Missing stablecoin detail snapshot: ${coin.id}`);
    const snapshot = validateStablecoinDetailSnapshot(JSON.parse(readFileSync(path, "utf8")));
    if (snapshot.stablecoinId !== coin.id) throw new Error(`Snapshot ID mismatch for ${coin.id}`);
    return snapshot;
  });
}

export type DetailSnapshotCliMode = "offline" | "validate" | "live";

const VALID_DETAIL_SNAPSHOT_MODES = new Set<string>(["offline", "validate", "live"]);

function parseDetailSnapshotMode(value: string, source: string, isUsage: boolean): DetailSnapshotCliMode {
  if (VALID_DETAIL_SNAPSHOT_MODES.has(value)) return value as DetailSnapshotCliMode;
  const message = `Invalid ${source}: ${value}. Expected one of: offline, validate, live`;
  throw isUsage ? new CliUsageError(message) : new Error(message);
}

export function resolveDetailSnapshotCliMode(
  values: { check?: boolean; execute?: boolean; mode?: string },
  env: Record<string, string | undefined> = process.env,
): DetailSnapshotCliMode | "dry-run" {
  if (typeof values.mode === "string") {
    return parseDetailSnapshotMode(values.mode, "--mode", true);
  }
  // Pages replay forces validation even when the lifecycle command passes --execute.
  if (values.check === true || env.PHAROS_DETAIL_SNAPSHOT_CHECK === "1") {
    return "validate";
  }
  const envMode = env.PHAROS_DETAIL_SNAPSHOT_MODE?.trim();
  const parsedEnvMode = envMode
    ? parseDetailSnapshotMode(envMode, "PHAROS_DETAIL_SNAPSHOT_MODE", false)
    : null;
  // The offline bootstrap is explicitly requested by the workspace and Pages lanes
  // and must stay offline even if the shell inherited PHAROS_DETAIL_SNAPSHOT_MODE=live.
  if (env.PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP === "1") {
    return "offline";
  }
  if (parsedEnvMode) {
    return parsedEnvMode;
  }
  if (values.execute === true) {
    return "live";
  }
  return "dry-run";
}

export async function runCli(argv = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      check: { type: "boolean" },
      execute: { type: "boolean" },
      json: { type: "boolean" },
      mode: { type: "string" },
    },
    conflicts: [["check", "execute"], ["mode", "check"], ["mode", "execute"]],
  });
  if (writeCliHelpIfRequested(
    values,
    "Usage: node --import tsx scripts/build-data/build-stablecoin-detail-snapshots.ts [--mode=offline|validate|live | --check | --execute] [--json]",
  )) return;

  const mode = resolveDetailSnapshotCliMode({
    check: values.check === true,
    execute: values.execute === true,
    mode: typeof values.mode === "string" ? values.mode : undefined,
  }, env);
  if (mode === "dry-run") {
    console.log(values.json ? JSON.stringify({ dryRun: true, count: TRACKED_STABLECOINS.length })
      : "Dry run. Pass --mode=live (or --execute) to acquire and write stablecoin detail snapshots, or --mode=offline for offline envelopes.");
    return;
  }
  const isValidate = mode === "validate";
  const snapshots = isValidate ? checkSnapshots() : await generateSnapshots(mode === "offline");
  if (!isValidate) writeSnapshots(snapshots);
  const sizes = reportSizes(snapshots);
  const oversized = Object.entries(sizes).filter(([, bytes]) => bytes > DETAIL_SNAPSHOT_TARGET_BYTES);
  const laneCounts = {
    liveSummary: snapshots.filter((snapshot) => snapshot.lanes.liveSummary != null).length,
    supplyHistory: snapshots.filter((snapshot) => snapshot.lanes.supplyHistory != null).length,
    safetyAssessment: snapshots.filter((snapshot) => snapshot.lanes.safetyAssessment != null).length,
    empty: snapshots.filter((snapshot) => Object.keys(snapshot.lanes).length === 0).length,
  };
  console.log(JSON.stringify({
    snapshotBytesByCoin: sizes,
    laneCounts,
    maxSnapshotBytes: Math.max(...Object.values(sizes)),
  }));
  if (oversized.length > 0) {
    console.warn(`[stablecoin-detail-snapshots] ${oversized.length} snapshots exceed the ${DETAIL_SNAPSHOT_TARGET_BYTES / 1024} KiB target`);
  }
  if (!values.json) console.log(`[stablecoin-detail-snapshots] ${isValidate ? "validated" : "wrote"} ${snapshots.length} snapshots`);
}

// Importing this module from the equivalence tool must never write repo outputs.
runDirectCli(import.meta.url, runCli, { label: "stablecoin-detail-snapshots" });
