import { EXPLICIT_YIELD_SOURCE_POOL_MAP } from "../../lib/yield-config/yield-config-explicit-pools";
import { findReviewedYieldSourceExclusion } from "../../lib/yield-config/yield-opportunity-exclusions";
import { YIELD_POOL_MAP, YIELD_POOL_RESTRICTED_REWARD_IDS } from "../../lib/yield-config/yield-config-pools";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import type {
  DlPool,
  ResolvedYieldCandidate,
} from "./types";
import {
  logWorkerEventArgs,
} from "../../lib/structured-log";
import type {
  YieldSourceInputMeta,
} from "@shared/types/yield";
import {
  coerceFiniteNumber,
  isFiniteNumber,
  isRecord,
} from "@shared/lib/type-guards";
import {
  getYieldBenchmarkStaticMeta,
  type ParsedYieldBenchmarkMeta,
} from "./benchmarks";
import {
  DETERMINISTIC_APY_SANITY_MAX,
} from "../yield-helpers";
import {
  getSupplementalFamilyStaleThresholdSec,
  resolveYieldSourceKeyRoute,
  type SupplementalSourceFamilyKey,
  type SupplementalFamiliesWithRunner,
  SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY,
  SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
} from "./family-registry";
import { getRankingStaleThresholdMs, readDefiLlamaBatchTimestamp } from "../../lib/yield-ranking-helpers";
import {
  MORPHO_RATE_LIMIT_BACKOFF_REASON,
  morphoRateLimitCacheKey,
  parseMorphoRateLimitBackoff,
} from "../../lib/morpho-rate-limit";
import {
  isNullableFiniteNumber,
  summarizeInvalidRows,
  toNonNegativeInteger,
  YIELD_SUPPLEMENTAL_FAMILY_CACHE_PREFIX,
  YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION,
  type SupplementalFamilyCacheResult,
} from "../../lib/yield-cache-readers";

// ADR-2: read-side parsers moved into worker/src/lib; cron callers keep this path.
export {
  getYieldSupplementalFamilyCacheKey,
  getYieldSupplementalRunOutcomeCacheKey,
  parseRiskFreeRateCache,
  parseRiskFreeRatesCache,
  parseRiskFreeRatesCacheDetailed,
  parseYieldSupplementalRunOutcomeDetailed,
  parseYieldSupplementalSourcesCache,
  supplementalFamilySnapshotHash,
  type SupplementalFamilyCacheResult,
} from "../../lib/yield-cache-readers";

// UUIDs are case-insensitive. Other provider keys keep their exact spelling.
function canonicalDlPoolId(id: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : id;
}

function canonicalDlPoolRow<T extends { pool?: unknown }>(row: T): T {
  if (typeof row.pool !== "string") return row;
  const pool = canonicalDlPoolId(row.pool);
  return pool === row.pool ? row : { ...row, pool };
}

/**
 * The cache producer applies this to raw provider rows before validation, so a
 * malformed symbol must not hide a stablecoin or pinned row: it reaches
 * `filterValidDlPools`, which names its id as unavailable rather than letting
 * the pin read as absent (R2/R6).
 */
export function createYieldRelevantDlPoolPredicate(): (
  pool: Pick<DlPool, "pool" | "stablecoin" | "exposure"> & { symbol?: unknown; project?: unknown },
) => boolean {
  const pinnedPoolIds = new Set([
    ...Object.values(YIELD_POOL_MAP),
    ...Object.values(EXPLICIT_YIELD_SOURCE_POOL_MAP).flat().map(({ poolId }) => poolId),
  ]);
  const variantSymbols = new Set(
    Object.values(YIELD_VARIANT_MAP).map(({ variantSymbol }) => variantSymbol.toLowerCase()),
  );
  return (pool) => {
    const id = typeof pool.pool === "string" ? canonicalDlPoolId(pool.pool) : undefined;
    if (findReviewedYieldSourceExclusion({
      project: typeof pool.project === "string" ? pool.project : undefined,
      pool: id,
    })?.disposition === "terminal") return true;
    return pool.exposure === "single" && (
      pool.stablecoin
      || (id != null && pinnedPoolIds.has(id))
      || (typeof pool.symbol === "string" && variantSymbols.has(pool.symbol.toLowerCase()))
    );
  };
}

export const DETERMINISTIC_ONCHAIN_COOLDOWN_SEC = 6 * 3600;
// Cache writers may lead the reading worker briefly during deploy/clock skew.
// A cooldown beyond its fixed six-hour window plus this allowance is corrupt.
const YIELD_CACHE_MAX_FUTURE_SKEW_SEC = 5 * 60;


function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
}

export { isFiniteNumber };


type RiskFreeRateCachePayload = Omit<
  ParsedYieldBenchmarkMeta,
  "ageSeconds" | "maxFetchAgeSec" | "maxRecordAgeSec" | "recordAgeSec"
>;

interface RiskFreeRatesCachePayload {
  version: 1;
  benchmarks: {
    USD: RiskFreeRateCachePayload;
    USD_EFFR?: RiskFreeRateCachePayload | null;
    EUR: RiskFreeRateCachePayload | null;
    CHF: RiskFreeRateCachePayload | null;
    GBP: RiskFreeRateCachePayload | null;
    JPY: RiskFreeRateCachePayload | null;
    MXN: RiskFreeRateCachePayload | null;
    BRL: RiskFreeRateCachePayload | null;
    AUD: RiskFreeRateCachePayload | null;
    CAD: RiskFreeRateCachePayload | null;
    RUB: RiskFreeRateCachePayload | null;
    TRY: RiskFreeRateCachePayload | null;
    SGD: RiskFreeRateCachePayload | null;
  };
}

export function buildRiskFreeRateCachePayload(
  fields: Partial<RiskFreeRateCachePayload> & Pick<RiskFreeRateCachePayload, "rate" | "source">,
): RiskFreeRateCachePayload {
  const inferredLastMarketRate =
    fields.lastMarketRate ??
    (fields.isFallback === true || fields.source === "hardcoded-fallback" ? null : fields.rate);
  const inferredLastMarketRecordDate =
    fields.lastMarketRecordDate ??
    (inferredLastMarketRate != null ? fields.recordDate ?? null : null);
  const inferredLastMarketFetchedAt =
    fields.lastMarketFetchedAt ??
    (inferredLastMarketRate != null ? fields.fetchedAt ?? null : null);
  const inferredLastMarketSource =
    fields.lastMarketSource ??
    (inferredLastMarketRate != null ? fields.source : null);
  const staticMeta =
    fields.key != null
      ? getYieldBenchmarkStaticMeta(fields.key)
      : getYieldBenchmarkStaticMeta("USD");
  return {
    key: fields.key ?? "USD",
    label: fields.label ?? staticMeta.label,
    currency: fields.currency ?? staticMeta.currency,
    rate: fields.rate,
    recordDate: fields.recordDate ?? null,
    fetchedAt: fields.fetchedAt ?? null,
    source: fields.source,
    isFallback: fields.isFallback ?? false,
    fallbackMode: fields.fallbackMode ?? null,
    isProxy: fields.isProxy ?? staticMeta.isProxy,
    lastMarketRate: inferredLastMarketRate,
    lastMarketRecordDate: inferredLastMarketRecordDate,
    lastMarketFetchedAt: inferredLastMarketFetchedAt,
    lastMarketSource: inferredLastMarketSource,
    lastRejectedMarketRate: fields.lastRejectedMarketRate ?? null,
    lastRejectedMarketRecordDate: fields.lastRejectedMarketRecordDate ?? null,
    lastRejectedMarketFetchedAt: fields.lastRejectedMarketFetchedAt ?? null,
  };
}

export function serializeRiskFreeRateCache(payload: RiskFreeRateCachePayload): string {
  return JSON.stringify(payload);
}

export function buildRiskFreeRatesCachePayload(
  benchmarks: RiskFreeRatesCachePayload["benchmarks"],
): RiskFreeRatesCachePayload {
  return {
    version: 1,
    benchmarks,
  };
}

export function serializeRiskFreeRatesCache(payload: RiskFreeRatesCachePayload): string {
  return JSON.stringify(payload);
}

interface DeterministicOnChainHealthStateCachePayload {
  version: 1;
  consecutiveAllFailRuns: number;
  consecutiveMaskedAllFailRuns: number;
  cooldownUntil: number | null;
  lastAttemptedAt: number | null;
  lastAllFailedAt: number | null;
  lastSuccessAt: number | null;
  lastSkippedAt: number | null;
  lastFailureMissingIds: string[];
}

export interface DeterministicOnChainHealthState {
  consecutiveAllFailRuns: number;
  consecutiveMaskedAllFailRuns: number;
  cooldownUntil: number | null;
  lastAttemptedAt: number | null;
  lastAllFailedAt: number | null;
  lastSuccessAt: number | null;
  lastSkippedAt: number | null;
  lastFailureMissingIds: string[];
}

export function getDefaultDeterministicOnChainHealthState(): DeterministicOnChainHealthState {
  return {
    consecutiveAllFailRuns: 0,
    consecutiveMaskedAllFailRuns: 0,
    cooldownUntil: null,
    lastAttemptedAt: null,
    lastAllFailedAt: null,
    lastSuccessAt: null,
    lastSkippedAt: null,
    lastFailureMissingIds: [],
  };
}

export function serializeDeterministicOnChainHealthState(
  state: DeterministicOnChainHealthState,
): string {
  const payload: DeterministicOnChainHealthStateCachePayload = {
    version: 1,
    consecutiveAllFailRuns: state.consecutiveAllFailRuns,
    consecutiveMaskedAllFailRuns: state.consecutiveMaskedAllFailRuns,
    cooldownUntil: state.cooldownUntil,
    lastAttemptedAt: state.lastAttemptedAt,
    lastAllFailedAt: state.lastAllFailedAt,
    lastSuccessAt: state.lastSuccessAt,
    lastSkippedAt: state.lastSkippedAt,
    lastFailureMissingIds: state.lastFailureMissingIds,
  };
  return JSON.stringify(payload);
}

export function parseDeterministicOnChainHealthState(
  raw: string,
  nowSec = Math.floor(Date.now() / 1000),
): DeterministicOnChainHealthState {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) {
      return getDefaultDeterministicOnChainHealthState();
    }
    const cooldownUntil = coerceFiniteNumber(parsed.cooldownUntil);
    if (
      cooldownUntil != null &&
      cooldownUntil > nowSec + DETERMINISTIC_ONCHAIN_COOLDOWN_SEC + YIELD_CACHE_MAX_FUTURE_SKEW_SEC
    ) {
      return getDefaultDeterministicOnChainHealthState();
    }

    return {
      consecutiveAllFailRuns: toNonNegativeInteger(parsed.consecutiveAllFailRuns),
      consecutiveMaskedAllFailRuns: toNonNegativeInteger(parsed.consecutiveMaskedAllFailRuns),
      cooldownUntil,
      lastAttemptedAt: coerceFiniteNumber(parsed.lastAttemptedAt),
      lastAllFailedAt: coerceFiniteNumber(parsed.lastAllFailedAt),
      lastSuccessAt: coerceFiniteNumber(parsed.lastSuccessAt),
      lastSkippedAt: coerceFiniteNumber(parsed.lastSkippedAt),
      lastFailureMissingIds: toStringArray(parsed.lastFailureMissingIds),
    };
  } catch {
    // Expected when the health-state cache is missing, truncated, or from an older schema.
    return getDefaultDeterministicOnChainHealthState();
  }
}

interface DlStablecoinPoolsCachePayload {
  updatedAt: number;
  source: string;
  poolCount: number;
  data: DlPool[];
}

/**
 * B12 — upper envelope for a single-exposure stablecoin pool's APY. Siblings cap at
 * 100/100/20/500/300; this lane accepted any finite value (a 1e9% row passed
 * `isValidDlPool` and a 1000% pool reached the board). Aligns with the scorer's
 * `PYS_APY_SANITY_MAX` so a row that clears this gate cannot be clamped to a
 * perfect PYS downstream.
 */
const DL_POOL_APY_ENVELOPE_PERCENT = DETERMINISTIC_APY_SANITY_MAX;

/**
 * DeFiLlama's `apy` is `apyBase + apyReward`. A pool in `YIELD_POOL_RESTRICTED_REWARD_IDS` pays its reward only
 * to eligible depositors, so every lane reads it as a base-only payload. The envelope bounds that published base; a
 * restricted row without a finite base has no publishable APY and is rejected, never published at its gated total (R2).
 */
function isRestrictedRewardDlPool(row: { pool?: unknown }): boolean {
  return typeof row.pool === "string" && YIELD_POOL_RESTRICTED_REWARD_IDS.has(row.pool);
}

function exceedsDlPoolApyEnvelope(row: Record<string, unknown>): boolean {
  if (isRestrictedRewardDlPool(row)) return !isFiniteNumber(row.apyBase) || row.apyBase > DL_POOL_APY_ENVELOPE_PERCENT;
  return isFiniteNumber(row.apy) && row.apy > DL_POOL_APY_ENVELOPE_PERCENT;
}

function isValidDlPool(value: unknown): value is DlPool {
  if (!isRecord(value)) return false;
  if (typeof value.pool !== "string" || value.pool.trim() === "") return false;
  if (typeof value.chain !== "string" || value.chain.trim() === "") return false;
  if (typeof value.project !== "string" || value.project.trim() === "") return false;
  if (typeof value.symbol !== "string" || value.symbol.trim() === "") return false;
  if (value.poolMeta != null && typeof value.poolMeta !== "string") return false;
  if (!isFiniteNumber(value.tvlUsd) || value.tvlUsd < 0) return false;
  if (!isFiniteNumber(value.apy) || exceedsDlPoolApyEnvelope(value)) return false;
  if (!isNullableFiniteNumber(value.apyBase)) return false;
  if (!isNullableFiniteNumber(value.apyReward)) return false;
  if (value.apyMean30d != null && !isFiniteNumber(value.apyMean30d)) return false;
  if (typeof value.stablecoin !== "boolean") return false;
  if (typeof value.exposure !== "string") return false;
  if (
    value.underlyingTokens != null &&
    (!Array.isArray(value.underlyingTokens) || value.underlyingTokens.some((token) => typeof token !== "string"))
  ) {
    return false;
  }
  return true;
}

/**
 * Cache-producer admission: yield-relevant rows plus every identifiable row the
 * reader's validator rejects (e.g. a pinned row without `exposure`), so the
 * cached path names the same `rejectedPoolIds` as a direct fetch (R2/R6).
 */
export function createDlStablecoinPoolsCacheRowPredicate() {
  const isRelevant = createYieldRelevantDlPoolPredicate();
  let duplicates: Set<string> | undefined;
  return (input: unknown, index?: number, rows?: unknown[]): input is DlPool => {
    // Keep both sides even if only one would survive relevance filtering.
    if (index === 0 && rows) {
      const seen = new Set<string>();
      duplicates = new Set();
      for (const entry of rows) {
        if (!isRecord(entry) || typeof entry.pool !== "string") continue;
        const id = canonicalDlPoolId(entry.pool);
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
      }
    }
    if (!isRecord(input)) return false;
    const row = canonicalDlPoolRow(input);
    if (typeof row.pool === "string" && row.pool.trim() !== "" && (duplicates?.has(row.pool) || !isValidDlPool(row))) return true;
    return isRelevant(row as Parameters<typeof isRelevant>[0]);
  };
}

// Compare the fields retained by the DEX cache, independent of provider key order.
function dlPoolEvidence(row: DlPool) {
  return JSON.stringify([
    row.chain, row.project, row.symbol, row.poolMeta, row.tvlUsd, row.apy, row.apyBase, row.apyReward,
    row.apyMean30d ?? row.apy, row.stablecoin, row.exposure, row.underlyingTokens,
  ]);
}

export function indexUniqueDlPools(rows: DlPool[], rejectedIds = new Set<string>()): Map<string, DlPool> {
  const byId = new Map<string, DlPool>();
  for (const input of rows) {
    const row = canonicalDlPoolRow(input);
    if (rejectedIds.has(row.pool)) continue;
    const previous = byId.get(row.pool);
    if (!previous) byId.set(row.pool, row);
    else if (dlPoolEvidence(previous) !== dlPoolEvidence(row)) {
      byId.delete(row.pool);
      rejectedIds.add(row.pool);
    }
  }
  return byId;
}

export function filterValidDlPools(
  rows: unknown[],
  context: string,
): {
  pools: DlPool[];
  rejectedCount: number;
  rejectedExamples: string[];
  envelopeRejectedCount: number;
  envelopeRejectedPoolIds: string[];
  rejectedPoolIds: string[];
} {
  const valid: DlPool[] = [];
  const rejected: unknown[] = [];
  for (const input of rows) {
    const row = isRecord(input) ? canonicalDlPoolRow(input) : input;
    if (isValidDlPool(row)) valid.push(row);
    else rejected.push(row);
  }
  const envelopeRejected = rejected.filter((row) => isRecord(row) && exceedsDlPoolApyEnvelope(row));
  const identifiablePoolIds = (rows: unknown[]) => rows.flatMap((row) =>
    isRecord(row) && typeof row.pool === "string" && row.pool.trim() !== "" ? [row.pool] : []);
  const rejectedIds = new Set(identifiablePoolIds(rejected));
  const unique = indexUniqueDlPools(valid, rejectedIds);
  if (rejectedIds.size) {
    for (const row of valid) if (rejectedIds.has(row.pool)) rejected.push(row);
  }
  const pools = Array.from(unique.values(), row =>
    isRestrictedRewardDlPool(row) ? { ...row, apy: row.apyBase!, apyReward: null } : row);
  const rejectedExamples = summarizeInvalidRows(rejected, (row, index) => {
    if (isRecord(row) && typeof row.pool === "string") return row.pool;
    return `row-${index}`;
  });
  if (envelopeRejected.length > 0) {
    logWorkerEventArgs("handler", "warn",
      `[yield-sync] Rejected ${envelopeRejected.length} DL pool row(s) above the ${DL_POOL_APY_ENVELOPE_PERCENT}% APY envelope or without a restricted-reward base from ${context}: ${
        summarizeInvalidRows(envelopeRejected, (row, index) => {
          if (isRecord(row) && typeof row.pool === "string") return row.pool;
          return `row-${index}`;
        }).join(", ")
      }`,
    );
  }
  if (rejected.length > 0) {
    logWorkerEventArgs("handler", "warn",
      `[yield-sync] Dropped ${rejected.length} invalid DL pool rows from ${context}: ${rejectedExamples.join(", ")}`,
    );
  }
  return {
    pools,
    rejectedCount: rejected.length,
    rejectedExamples,
    envelopeRejectedCount: envelopeRejected.length,
    // Envelope-rejected rows were read this run but are not publishable
    // evidence. Consumers that treat an absent curated pin as a dead config
    // need their ids to distinguish unavailable from missing (R2/R6).
    envelopeRejectedPoolIds: identifiablePoolIds(envelopeRejected),
    // Every identifiable rejected row (envelope, missing symbol, null TVL, ...)
    // was read this run; a curated pin among them is unavailable, not dead.
    rejectedPoolIds: [...rejectedIds],
  };
}

export function buildDlStablecoinPoolsCache(
  pools: DlPool[],
  updatedAt = Math.floor(Date.now() / 1000),
): string {
  const payload: DlStablecoinPoolsCachePayload = {
    updatedAt,
    source: "sync-dex-liquidity",
    poolCount: pools.length,
    data: pools,
  };
  return JSON.stringify(payload);
}

export function parseDlStablecoinPoolsCache(
  raw: string,
  nowSec = Math.floor(Date.now() / 1000),
): {
  pools: DlPool[];
  meta: YieldSourceInputMeta;
  envelopeRejectedCount: number;
  envelopeRejectedPoolIds: string[];
  rejectedPoolIds: string[];
} | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed) && Array.isArray(parsed.data)) {
      const updatedAt = readDefiLlamaBatchTimestamp(parsed.updatedAt, nowSec);
      if (updatedAt == null) {
        logWorkerEventArgs("handler", "warn", "[yield-sync] Rejected DL pools cache with missing or invalid batch timestamp");
        return null;
      }
      const { pools, envelopeRejectedCount, envelopeRejectedPoolIds, rejectedPoolIds } = filterValidDlPools(
        parsed.data,
        "structured dl-stablecoin-pools cache",
      );
      return {
        pools,
        envelopeRejectedCount,
        envelopeRejectedPoolIds,
        rejectedPoolIds,
        meta: {
          mode: "dex-cache",
          updatedAt,
          ageSeconds: nowSec - updatedAt,
          poolCount: pools.length,
          fallbackMode: null,
        },
      };
    }
  } catch { /* expected: corrupted or unrecognised cache format */
    return null;
  }

  return null;
}

export interface YieldSupplementalRunOutcome {
  version: number;
  checkedAt: number;
  familyCacheResults: Record<SupplementalSourceFamilyKey, SupplementalFamilyCacheResult>;
  familySnapshotHashes?: Partial<Record<SupplementalSourceFamilyKey, string>>;
  degradedFamilies: SupplementalSourceFamilyKey[];
  /**
   * PENDLE-RL: machine-readable cause per degraded family (R4). Additive:
   * rows written before the field exists parse as no reasons.
   */
  degradedFamilyReasons?: Record<string, string>;
  /**
   * Last catch-up timestamp per still-degraded family that was already proven.
   * Caps degraded-only catch-up retries to once per cadence so they cannot
   * starve the hourly T-bill benchmark retry.
   */
  degradedCatchUpAttemptedAt?: Partial<Record<SupplementalSourceFamilyKey, number>>;
}

export function buildYieldSupplementalRunOutcome(
  familyCacheResults: Record<SupplementalSourceFamilyKey, SupplementalFamilyCacheResult>,
  degradedFamilies: SupplementalSourceFamilyKey[],
  checkedAt = Math.floor(Date.now() / 1000),
  degradedFamilyReasons?: Record<string, string>,
  familySnapshotHashes?: Partial<Record<SupplementalSourceFamilyKey, string>>,
  degradedCatchUpAttemptedAt?: Partial<Record<SupplementalSourceFamilyKey, number>>,
): string {
  const payload: YieldSupplementalRunOutcome = {
    version: YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION,
    checkedAt,
    familyCacheResults,
    familySnapshotHashes,
    degradedFamilies,
    ...(degradedFamilyReasons && Object.keys(degradedFamilyReasons).length > 0
      ? { degradedFamilyReasons }
      : {}),
    ...(degradedCatchUpAttemptedAt && Object.keys(degradedCatchUpAttemptedAt).length > 0
      ? { degradedCatchUpAttemptedAt }
      : {}),
  };
  return JSON.stringify(payload);
}

const YIELD_SUPPLEMENTAL_COUNT_DROP_STATE_KEY = "yield:supplemental-source-count-drops:v1";

/**
 * Per-family count-drop state. Kept beside the family rows instead of inside
 * the run outcome because the scheduled full-family run intentionally does not
 * read the outcome row (a failed sibling-outcome read must never abort it).
 * `baseline` is the last accepted (pre-drop) count, `strikes` counts consecutive
 * dropping runs and `consistentRuns` counts consecutive runs that hold the new
 * lower level after the retention window, until it is accepted as the baseline.
 */
export interface YieldSupplementalCountDropStateEntry {
  baseline: number;
  strikes: number;
  consistentRuns: number;
}

export interface YieldSupplementalCountDropState {
  families: Partial<Record<SupplementalSourceFamilyKey, YieldSupplementalCountDropStateEntry>>;
}

export function getYieldSupplementalCountDropStateCacheKey(): string {
  return YIELD_SUPPLEMENTAL_COUNT_DROP_STATE_KEY;
}

export function buildYieldSupplementalCountDropState(
  families: Partial<Record<SupplementalSourceFamilyKey, YieldSupplementalCountDropStateEntry>>,
  checkedAt = Math.floor(Date.now() / 1000),
): string {
  return JSON.stringify({
    version: YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION,
    checkedAt,
    families: Object.fromEntries(
      SUPPLEMENTAL_SOURCE_FAMILY_KEYS.flatMap((family) => {
        const entry = families[family];
        if (
          entry == null
          || !Number.isSafeInteger(entry.baseline) || entry.baseline <= 0
          || !Number.isSafeInteger(entry.strikes) || entry.strikes < 0
          || !Number.isSafeInteger(entry.consistentRuns) || entry.consistentRuns < 0
        ) {
          return [];
        }
        return [[family, entry] as const];
      }),
    ),
  });
}

/** Missing or malformed state reads as "no drop": detection restarts, it never invents recovery. */
export function parseYieldSupplementalCountDropState(
  raw: string | null | undefined,
): YieldSupplementalCountDropState {
  if (!raw) return { families: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || parsed.version !== YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION || !isRecord(parsed.families)) {
      return { families: {} };
    }
    const families: Partial<Record<SupplementalSourceFamilyKey, YieldSupplementalCountDropStateEntry>> = {};
    for (const family of SUPPLEMENTAL_SOURCE_FAMILY_KEYS) {
      const entry = parsed.families[family];
      if (!isRecord(entry)) continue;
      if (
        !Number.isSafeInteger(entry.baseline) || (entry.baseline as number) <= 0
        || !Number.isSafeInteger(entry.strikes) || (entry.strikes as number) < 0
        || !Number.isSafeInteger(entry.consistentRuns) || (entry.consistentRuns as number) < 0
      ) {
        continue;
      }
      families[family] = {
        baseline: entry.baseline as number,
        strikes: entry.strikes as number,
        consistentRuns: entry.consistentRuns as number,
      };
    }
    return { families };
  } catch {
    return { families: {} };
  }
}

export type RateLimitedSupplementalFamilyKey = SupplementalFamiliesWithRunner<"rate-limited">;

export const RATE_LIMITED_SUPPLEMENTAL_FAMILY_KEYS = SUPPLEMENTAL_SOURCE_FAMILY_KEYS.filter(
  (family): family is RateLimitedSupplementalFamilyKey =>
    SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].capabilities.runner === "rate-limited",
);

/** PENDLE-RL / MORPHO-RL: machine-readable causes recorded when unkeyed quota backoff degrades the family. */
export const PENDLE_RATE_LIMIT_BACKOFF_REASON = "pendle-rate-limited-backoff";
export { MORPHO_RATE_LIMIT_BACKOFF_REASON };

export const SUPPLEMENTAL_FAMILY_RATE_LIMIT_BACKOFF_REASONS = {
  pendle: PENDLE_RATE_LIMIT_BACKOFF_REASON,
  morpho: MORPHO_RATE_LIMIT_BACKOFF_REASON,
} as const satisfies Record<RateLimitedSupplementalFamilyKey, string>;

export type YieldSupplementalFamilyBackoffSource =
  | "retry-after"
  | "x-ratelimit-weekly-reset"
  | "x-ratelimit-reset"
  | "default";

export interface YieldSupplementalFamilyBackoff {
  backoffUntilSec: number;
  reason: string;
  source: YieldSupplementalFamilyBackoffSource;
  recordedAtSec: number;
  origin?: NonNullable<ReturnType<typeof parseMorphoRateLimitBackoff>>["origin"];
}

/**
 * Persisted 429 backoff for unkeyed supplemental APIs (Pendle and Morpho).
 * The row records when the per-IP quota window is expected to replenish; the
 * family loader refuses to call the upstream again before that time. An
 * expired or malformed row reads as "no active backoff", so a lost or corrupt
 * row can only cost one request, never wedge the lane.
 */
export function getYieldSupplementalFamilyBackoffCacheKey(
  family: RateLimitedSupplementalFamilyKey,
): string {
  if (family === "morpho") return morphoRateLimitCacheKey("yield-supplemental");
  return `${YIELD_SUPPLEMENTAL_FAMILY_CACHE_PREFIX}${family}-backoff`;
}

const SUPPLEMENTAL_FAMILY_BACKOFF_SOURCES: readonly YieldSupplementalFamilyBackoffSource[] = [
  "retry-after",
  "x-ratelimit-weekly-reset",
  "x-ratelimit-reset",
  "default",
];

export function buildYieldSupplementalFamilyBackoff(
  family: RateLimitedSupplementalFamilyKey,
  input: {
    backoffUntilSec: number;
    source: YieldSupplementalFamilyBackoffSource;
    recordedAtSec: number;
  },
): string {
  return JSON.stringify({
    backoffUntilSec: input.backoffUntilSec,
    reason: SUPPLEMENTAL_FAMILY_RATE_LIMIT_BACKOFF_REASONS[family],
    source: input.source,
    recordedAtSec: input.recordedAtSec,
  } satisfies YieldSupplementalFamilyBackoff);
}

export function parseYieldSupplementalFamilyBackoff(
  family: RateLimitedSupplementalFamilyKey,
  raw: string | null | undefined,
  nowSec: number,
): YieldSupplementalFamilyBackoff | null {
  if (family === "morpho") return parseMorphoRateLimitBackoff(raw, nowSec, "yield-supplemental");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    const backoffUntilSec = parsed.backoffUntilSec;
    if (
      typeof backoffUntilSec !== "number"
      || !Number.isInteger(backoffUntilSec)
      || backoffUntilSec <= nowSec
      || typeof parsed.recordedAtSec !== "number"
      || !Number.isSafeInteger(parsed.recordedAtSec)
      || parsed.recordedAtSec < 0
      || parsed.recordedAtSec > nowSec + 60
      || backoffUntilSec <= parsed.recordedAtSec
      || backoffUntilSec - parsed.recordedAtSec > 7 * 86400
    ) {
      return null;
    }
    const source = SUPPLEMENTAL_FAMILY_BACKOFF_SOURCES.includes(parsed.source as YieldSupplementalFamilyBackoffSource)
      ? (parsed.source as YieldSupplementalFamilyBackoffSource)
      : "default";
    return {
      backoffUntilSec,
      reason: SUPPLEMENTAL_FAMILY_RATE_LIMIT_BACKOFF_REASONS[family],
      source,
      recordedAtSec: parsed.recordedAtSec,
    };
  } catch {
    return null;
  }
}

export function buildYieldSupplementalFamilyCache(
  candidates: ResolvedYieldCandidate[],
  updatedAt = Math.floor(Date.now() / 1000),
): string {
  const safeClocks = candidates.map(({ yield: source }) => {
    if (source.sourceFetchedAt == null || source.sourceObservedAt == null) return updatedAt;
    const family = resolveYieldSourceKeyRoute(source.sourceKey)?.family;
    if (family == null) return updatedAt;
    const validUntil = source.sourceObservedAt + getRankingStaleThresholdMs(source.dataSource, source.sourceKey) / 1000;
    if (validUntil < Math.max(updatedAt, source.sourceFetchedAt)) return null;
    return Math.min(updatedAt, validUntil - getSupplementalFamilyStaleThresholdSec(family));
  });
  // Main can still sample rejected rows. Use the longest safe family lifetime,
  // and withhold rows that would expire before that shared clock.
  const rollbackUpdatedAt = safeClocks.reduce<number | null>((latest, clock) =>
    clock == null ? latest : Math.max(latest ?? clock, clock), null) ?? updatedAt;
  const data = candidates.map((candidate, index) => {
    const source = candidate.yield;
    if (source.sourceFetchedAt == null) return candidate;
    const safeClock = safeClocks[index];
    const unavailableForRollback = safeClock == null || safeClock < rollbackUpdatedAt;
    return {
      ...candidate,
      yield: {
        ...source,
        sourceObservedAt: source.sourceObservedAt ?? source.sourceFetchedAt,
        sourceObservedAtV2: source.sourceObservedAt ?? null,
        ...(unavailableForRollback ? { currentApy: null, currentApyV2: source.currentApy } : {}),
      },
    };
  });
  return JSON.stringify({
    version: YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION,
    updatedAt: rollbackUpdatedAt,
    ...(rollbackUpdatedAt === updatedAt ? {} : { updatedAtV2: updatedAt }),
    source: "sync-yield-supplemental",
    sourceCount: candidates.length,
    data,
  });
}
