import type {
  ResolvedYieldCandidate,
} from "./types";
import {
  coerceFiniteNumber,
  isRecord,
} from "@shared/lib/type-guards";
import {
  getYieldBenchmarkStaticMeta,
  type ParsedYieldBenchmarkMeta,
} from "../../lib/yield-config/benchmarks";
import {
  getSupplementalFamilyStaleThresholdSec,
  resolveYieldSourceKeyRoute,
  type SupplementalSourceFamilyKey,
  type SupplementalFamiliesWithRunner,
  SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY,
  SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
} from "../../lib/yield-config/family-registry";
import { getRankingStaleThresholdMs } from "../../lib/yield-ranking-helpers";
import {
  MORPHO_RATE_LIMIT_BACKOFF_REASON,
  morphoRateLimitCacheKey,
  parseMorphoRateLimitBackoff,
} from "../../lib/morpho-rate-limit";
import {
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
