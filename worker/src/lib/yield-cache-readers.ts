import { YIELD_BENCHMARK_KEY_VALUES } from "@shared/types/yield-vocabulary";
import type { YieldBenchmarkKey } from "@shared/types/yield";
import {
  coerceFiniteNumber,
  isFiniteNumber,
  isRecord,
} from "@shared/lib/type-guards";
import {
  toErrorMessage,
} from "@shared/lib/error-utils";
import {
  PYS_APY_SANITY_MAX,
} from "@shared/lib/yield-scoring";
import {
  sha256Hex,
} from "@shared/lib/sha256";
import {
  logWorkerEventArgs,
} from "./structured-log";
import { assessFreshnessTimestamp } from "./api-freshness-age";
import {
  RISK_FREE_RATE_FALLBACK,
} from "./yield-config/policy";
import {
  buildHardcodedUsdBenchmark,
  getYieldBenchmarkStaticMeta,
  type ParsedYieldBenchmarkMeta,
  type ParsedYieldBenchmarkRegistry,
} from "./yield-config/benchmarks";
import {
  isAdmittedCompoundV3Candidate,
  isCompoundV3SupplementalCandidate,
  SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  type SupplementalSourceFamilyKey,
} from "./yield-config/family-registry";
import type { ResolvedYieldCandidate } from "../cron/yield-sync/types";

function toNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export function toNonNegativeInteger(value: unknown): number {
  const parsed = coerceFiniteNumber(value);
  if (parsed == null || parsed < 0) return 0;
  return Math.floor(parsed);
}

export function isNullableFiniteNumber(value: unknown): value is number | null | undefined {
  return value == null || isFiniteNumber(value);
}

function isNullableNonNegativeFiniteNumber(
  value: unknown,
): value is number | null | undefined {
  return value == null || (isFiniteNumber(value) && value >= 0);
}

function isNullableStringValue(value: unknown): value is string | null | undefined {
  return value == null || typeof value === "string";
}

function isObservedAt(value: unknown, nowSec: number): value is number | null | undefined {
  return value == null || (isFiniteNumber(value) && value >= 0 && value <= nowSec);
}

function parseCachePayloadUpdatedAt(
  value: unknown,
  cacheUpdatedAt: number,
  nowSec: number,
): number | null {
  const updatedAt = coerceFiniteNumber(value) ?? cacheUpdatedAt;
  return updatedAt <= nowSec ? updatedAt : null;
}

export function summarizeInvalidRows(
  rows: unknown[],
  getKey: (row: unknown, index: number) => string,
): string[] {
  return rows.slice(0, 5).map(getKey);
}

type RiskFreeRateParseDefaults = {
  key?: YieldBenchmarkKey;
  label?: string;
  currency?: string;
  isProxy?: boolean;
};

function parseRiskFreeRateRecord(
  parsed: unknown,
  cacheUpdatedAt: number,
  nowSec: number,
  defaults?: RiskFreeRateParseDefaults,
  legacyFallbackValue: unknown = parsed,
): ParsedYieldBenchmarkMeta | null {
  if (isRecord(parsed)) {
    const rate = coerceFiniteNumber(parsed.rate);
    const fetchedAt = coerceFiniteNumber(parsed.fetchedAt);
    if (rate != null) {
      const isFallback = parsed.isFallback === true;
      const source = toNullableString(parsed.source) ?? "unknown";
      const parsedKey = toNullableString(parsed.key) as YieldBenchmarkKey | null;
      const key = defaults?.key ?? parsedKey ?? "USD";
      const staticMeta = getYieldBenchmarkStaticMeta(key);
      const lastMarketRate =
        coerceFiniteNumber(parsed.lastMarketRate) ??
        (!isFallback && source !== "hardcoded-fallback" ? rate : null);
      return {
        key,
        label: defaults?.label ?? toNullableString(parsed.label) ?? staticMeta.label,
        currency: defaults?.currency ?? toNullableString(parsed.currency) ?? staticMeta.currency,
        rate,
        recordDate: toNullableString(parsed.recordDate),
        fetchedAt,
        ageSeconds: fetchedAt != null ? nowSec - fetchedAt : null,
        source,
        isFallback,
        fallbackMode: toNullableString(parsed.fallbackMode),
        isProxy: defaults?.isProxy ?? (typeof parsed.isProxy === "boolean" ? parsed.isProxy : staticMeta.isProxy),
        lastMarketRate,
        lastMarketRecordDate:
          toNullableString(parsed.lastMarketRecordDate) ??
          (lastMarketRate != null ? toNullableString(parsed.recordDate) : null),
        lastMarketFetchedAt: coerceFiniteNumber(parsed.lastMarketFetchedAt),
        lastMarketSource:
          toNullableString(parsed.lastMarketSource) ??
          (lastMarketRate != null ? source : null),
        lastRejectedMarketRate: coerceFiniteNumber(parsed.lastRejectedMarketRate),
        lastRejectedMarketRecordDate: toNullableString(parsed.lastRejectedMarketRecordDate),
        lastRejectedMarketFetchedAt: coerceFiniteNumber(parsed.lastRejectedMarketFetchedAt),
      };
    }
  }

  const legacyRate = coerceFiniteNumber(legacyFallbackValue);
  if (legacyRate == null) return null;
  const key = defaults?.key ?? "USD";
  const staticMeta = getYieldBenchmarkStaticMeta(key);
  return {
    key,
    label: defaults?.label ?? staticMeta.label,
    currency: defaults?.currency ?? staticMeta.currency,
    rate: legacyRate,
    recordDate: null,
    fetchedAt: cacheUpdatedAt,
    ageSeconds: nowSec - cacheUpdatedAt,
    source: "legacy-scalar",
    isFallback: legacyRate === RISK_FREE_RATE_FALLBACK,
    fallbackMode: legacyRate === RISK_FREE_RATE_FALLBACK ? "legacy-scalar-fallback" : null,
    isProxy: defaults?.isProxy ?? staticMeta.isProxy,
    lastMarketRate: legacyRate === RISK_FREE_RATE_FALLBACK ? null : legacyRate,
    lastMarketRecordDate: null,
    lastMarketFetchedAt: legacyRate === RISK_FREE_RATE_FALLBACK ? null : cacheUpdatedAt,
    lastMarketSource: legacyRate === RISK_FREE_RATE_FALLBACK ? null : "legacy-scalar",
    lastRejectedMarketRate: null,
    lastRejectedMarketRecordDate: null,
    lastRejectedMarketFetchedAt: null,
  };
}

export function parseRiskFreeRateCache(
  raw: string,
  cacheUpdatedAt: number,
  nowSec = Math.floor(Date.now() / 1000),
  defaults?: RiskFreeRateParseDefaults,
): ParsedYieldBenchmarkMeta | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parseRiskFreeRateRecord(parsed, cacheUpdatedAt, nowSec, defaults, raw);
  } catch { /* expected: legacy scalar format — fall through to numeric parsing */
  }

  return parseRiskFreeRateRecord(raw, cacheUpdatedAt, nowSec, defaults, raw);
}

export interface ParsedRiskFreeRatesCache {
  registry: ParsedYieldBenchmarkRegistry;
  /** Keys whose stored sub-entry exists but did not parse on this read. */
  invalidKeys: readonly YieldBenchmarkKey[];
}

/**
 * Per-key registry parse. USD is non-nullable in the registry contract, but a
 * single unparseable sub-entry must not discard the other keys: a corrupt USD
 * row degrades USD alone (to the hardcoded fallback, carrying the reason) while
 * every readable key is preserved. `invalidKeys` lets the loader prefer the
 * legacy scalar row for USD when that row is still readable.
 */
export function parseRiskFreeRatesCacheDetailed(
  raw: string,
  cacheUpdatedAt: number,
  nowSec = Math.floor(Date.now() / 1000),
): ParsedRiskFreeRatesCache | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.benchmarks)) return null;
    const benchmarks = parsed.benchmarks as Record<string, unknown>;

    const parseBundledBenchmark = (
      rawEntry: unknown,
      key: YieldBenchmarkKey,
    ): ParsedYieldBenchmarkMeta | null => {
      const legacyFallbackValue = isRecord(rawEntry) ? rawEntry : JSON.stringify(rawEntry);
      return parseRiskFreeRateRecord(rawEntry, cacheUpdatedAt, nowSec, { key }, legacyFallbackValue);
    };

    const invalidKeys: YieldBenchmarkKey[] = [];
    const parseOptional = (
      key: YieldBenchmarkKey,
    ): ParsedYieldBenchmarkMeta | null => {
      const rawEntry = benchmarks[key];
      if (rawEntry == null) return null;
      const parsedEntry = parseBundledBenchmark(rawEntry, key);
      if (!parsedEntry) invalidKeys.push(key);
      return parsedEntry;
    };

    const usdEntry = benchmarks.USD;
    const usd = usdEntry == null ? null : parseBundledBenchmark(usdEntry, "USD");
    if (!usd) invalidKeys.push("USD");

    return {
      registry: Object.fromEntries(YIELD_BENCHMARK_KEY_VALUES.map((key) => [
        key,
        key === "USD"
          ? usd ?? buildHardcodedUsdBenchmark(usdEntry == null ? "missing-usd-entry" : "invalid-usd-entry")
          : parseOptional(key),
      ])) as ParsedYieldBenchmarkRegistry,
      invalidKeys,
    };
  } catch (err) {
    logWorkerEventArgs("handler", "warn", `[yield-sync] Failed to parse bundled benchmarks cache: ${toErrorMessage(err)}`);
    return null;
  }
}

export function parseRiskFreeRatesCache(
  raw: string,
  cacheUpdatedAt: number,
  nowSec = Math.floor(Date.now() / 1000),
): ParsedYieldBenchmarkRegistry | null {
  return parseRiskFreeRatesCacheDetailed(raw, cacheUpdatedAt, nowSec)?.registry ?? null;
}

/**
 * B28: one version constant owns the family cache key prefix, the persisted
 * payload and the run-outcome row, so a payload-shape change invalidates every
 * family across a deploy or a rollback instead of being silently re-read.
 */
export const YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION = 1;
export const YIELD_SUPPLEMENTAL_FAMILY_CACHE_PREFIX =
  `yield:supplemental-sources:v${YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION}:`;
const YIELD_SUPPLEMENTAL_RUN_OUTCOME_CACHE_PREFIX =
  `yield:supplemental-source-run:v${YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION}`;

export function getYieldSupplementalFamilyCacheKey(family: SupplementalSourceFamilyKey): string {
  return `${YIELD_SUPPLEMENTAL_FAMILY_CACHE_PREFIX}${family}`;
}

/**
 * B1: per-run family outcomes. The writer records which families kept their
 * previous snapshot so the publication can name them in
 * `supplementalMeta.degradedFamilies` (B16 degradation reasons).
 */
export function getYieldSupplementalRunOutcomeCacheKey(): string {
  return YIELD_SUPPLEMENTAL_RUN_OUTCOME_CACHE_PREFIX;
}

export type SupplementalFamilyCacheResult =
  | "published"
  | "skipped-newer"
  | "empty"
  | "empty-published"
  | "retained-previous"
  /** PENDLE-RL: neutral skip — the family kept its retained row because its per-family fetch cadence had not elapsed. */
  | "skipped-not-due"
  /** PENDLE-RL: neutral skip — the family kept its retained row because an active 429 backoff refused the call. */
  | "skipped-backoff";

export interface ParsedYieldSupplementalRunOutcome {
  degradedFamilies: SupplementalSourceFamilyKey[];
  degradedFamilyReasons: Record<string, string>;
  familySnapshotHashes: Partial<Record<SupplementalSourceFamilyKey, string>>;
  familyCacheResults?: Partial<Record<SupplementalSourceFamilyKey, SupplementalFamilyCacheResult>>;
  degradedCatchUpAttemptedAt?: Partial<Record<SupplementalSourceFamilyKey, number>>;
}

export function parseYieldSupplementalRunOutcomeDetailed(
  raw: string,
): ParsedYieldSupplementalRunOutcome {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return { degradedFamilies: [], degradedFamilyReasons: {}, familySnapshotHashes: {} };
    if (parsed.version !== YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION) {
      logWorkerEventArgs("handler", "warn",
        `[yield-sync] Ignored supplemental run outcome written by cache version ${String(parsed.version)}`,
      );
      return { degradedFamilies: [], degradedFamilyReasons: {}, familySnapshotHashes: {} };
    }
    const degradedFamilies = Array.isArray(parsed.degradedFamilies)
      ? parsed.degradedFamilies.filter(isSupplementalSourceFamilyKey)
      : [];
    const degradedFamilyReasons: Record<string, string> = {};
    if (isRecord(parsed.degradedFamilyReasons)) {
      for (const family of degradedFamilies) {
        const reason = parsed.degradedFamilyReasons[family];
        if (typeof reason === "string" && reason.trim()) {
          degradedFamilyReasons[family] = reason.trim();
        }
      }
    }
    const familySnapshotHashes: Partial<Record<SupplementalSourceFamilyKey, string>> = {};
    if (isRecord(parsed.familySnapshotHashes)) {
      for (const family of SUPPLEMENTAL_SOURCE_FAMILY_KEYS) {
        const hash = parsed.familySnapshotHashes[family];
        if (typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)) familySnapshotHashes[family] = hash;
      }
    }
    const familyCacheResults: Partial<Record<SupplementalSourceFamilyKey, SupplementalFamilyCacheResult>> = {};
    if (isRecord(parsed.familyCacheResults)) {
      for (const family of SUPPLEMENTAL_SOURCE_FAMILY_KEYS) {
        const result = parsed.familyCacheResults[family];
        if (result === "published" || result === "skipped-newer" || result === "empty"
          || result === "empty-published" || result === "retained-previous"
          || result === "skipped-not-due" || result === "skipped-backoff") {
          familyCacheResults[family] = result;
        }
      }
    }
    const degradedCatchUpAttemptedAt: Partial<Record<SupplementalSourceFamilyKey, number>> = {};
    if (isRecord(parsed.degradedCatchUpAttemptedAt)) {
      for (const family of SUPPLEMENTAL_SOURCE_FAMILY_KEYS) {
        const ts = parsed.degradedCatchUpAttemptedAt[family];
        if (typeof ts === "number" && Number.isSafeInteger(ts) && ts > 0) degradedCatchUpAttemptedAt[family] = ts;
      }
    }
    return { degradedFamilies, degradedFamilyReasons, familySnapshotHashes, familyCacheResults, degradedCatchUpAttemptedAt };
  } catch (err) {
    logWorkerEventArgs("handler", "warn",
      `[yield-sync] Failed to parse supplemental run outcome: ${toErrorMessage(err)}`,
    );
    return { degradedFamilies: [], degradedFamilyReasons: {}, familySnapshotHashes: {} };
  }
}

/** Bind outcome evidence to exactly the family value and cache publication it consumed. */
export function supplementalFamilySnapshotHash(row: { value: string; updatedAt: number } | null): string {
  return sha256Hex(row == null ? "missing" : JSON.stringify([row.updatedAt, row.value]));
}

function isSupplementalSourceFamilyKey(value: unknown): value is SupplementalSourceFamilyKey {
  return typeof value === "string"
    && (SUPPLEMENTAL_SOURCE_FAMILY_KEYS as readonly string[]).includes(value);
}

interface ParsedYieldSupplementalSourcesCache {
  candidates: ResolvedYieldCandidate[];
  updatedAt: number;
  ageSeconds: number;
  sourceCount: number;
  /** Rows the stored snapshot listed that no longer pass read validation. */
  rejectedCount: number;
}

function isResolvedYieldCandidate(value: unknown, nowSec: number): value is ResolvedYieldCandidate {
  if (!isRecord(value)) return false;
  if (!isNullableStringValue(value.stablecoinId)) return false;
  if (typeof value.symbol !== "string" || value.symbol.trim() === "") return false;
  if (value.chain != null && typeof value.chain !== "string") return false;
  if (value.address != null && typeof value.address !== "string") return false;
  if (!isRecord(value.yield)) return false;
  const candidateYield = value.yield;
  if (typeof candidateYield.sourceKey !== "string" || candidateYield.sourceKey.trim() === "") return false;
  if (!isFiniteNumber(candidateYield.currentApy) || candidateYield.currentApy > PYS_APY_SANITY_MAX) return false;
  if (!isNullableFiniteNumber(candidateYield.apyBase)) return false;
  if (!isNullableFiniteNumber(candidateYield.apyReward)) return false;
  if (!isNullableStringValue(candidateYield.sourcePool)) return false;
  if (!isNullableNonNegativeFiniteNumber(candidateYield.sourceTvlUsd)) return false;
  if (
    candidateYield.dataSource !== "onchain" &&
    candidateYield.dataSource !== "defillama" &&
    candidateYield.dataSource !== "defillama-auto" &&
    candidateYield.dataSource !== "price-derived" &&
    candidateYield.dataSource !== "rate-derived" &&
    candidateYield.dataSource !== "protocol-api"
  ) {
    return false;
  }
  if (!isNullableFiniteNumber(candidateYield.exchangeRate)) return false;
  if (!isObservedAt(candidateYield.sourceObservedAt, nowSec)) return false;
  if (!isObservedAt(candidateYield.sourceFetchedAt, nowSec)) return false;
  if (!isObservedAt(candidateYield.comparisonAnchorObservedAt, nowSec)) return false;
  if (candidateYield.yieldSource != null && typeof candidateYield.yieldSource !== "string") return false;
  if (candidateYield.project != null && typeof candidateYield.project !== "string") return false;
  if (!isNullableStringValue(candidateYield.chain)) return false;
  return true;
}

function filterValidSupplementalCandidates(
  rows: unknown[],
  nowSec: number,
  family?: SupplementalSourceFamilyKey,
): { candidates: ResolvedYieldCandidate[]; rejectedCount: number; rejectedExamples: string[] } {
  const candidates: ResolvedYieldCandidate[] = [];
  const rejected: unknown[] = [];
  for (const row of rows) {
    let candidate = row;
    if (isRecord(row) && isRecord(row.yield) && "sourceObservedAtV2" in row.yield) {
      const { sourceObservedAtV2, currentApyV2, ...source } = row.yield;
      candidate = { ...row, yield: {
        ...source,
        sourceObservedAt: sourceObservedAtV2,
        ...("currentApyV2" in row.yield ? { currentApy: currentApyV2 } : {}),
      } };
    }
    if (!isResolvedYieldCandidate(candidate, nowSec)) {
      rejected.push(row);
      continue;
    }
    const requiresCompoundV3Admission = family === "compoundV3"
      || isCompoundV3SupplementalCandidate(candidate.yield.sourceKey);
    if (requiresCompoundV3Admission && !isAdmittedCompoundV3Candidate(candidate)) {
      rejected.push(row);
      continue;
    }
    candidates.push(candidate);
  }
  const rejectedExamples = summarizeInvalidRows(rejected, (row, index) => {
    if (isRecord(row) && isRecord(row.yield) && typeof row.yield.sourceKey === "string") {
      return row.yield.sourceKey;
    }
    return `row-${index}`;
  });
  if (rejected.length > 0) {
    logWorkerEventArgs("handler", "warn",
      `[yield-sync] Dropped ${rejected.length} invalid or unadmitted supplemental yield source rows: ${rejectedExamples.join(", ")}`,
    );
  }
  return { candidates, rejectedCount: rejected.length, rejectedExamples };
}

export function parseYieldSupplementalSourcesCache(
  raw: string,
  cacheUpdatedAt: number,
  nowSec = Math.floor(Date.now() / 1000),
  family?: SupplementalSourceFamilyKey,
): ParsedYieldSupplementalSourcesCache | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed) && parsed.version !== YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION) {
      logWorkerEventArgs("handler", "warn",
        `[yield-sync] Rejected supplemental sources cache written by version ${String(parsed.version)}; expected ${YIELD_SUPPLEMENTAL_SOURCES_CACHE_VERSION}`,
      );
      return null;
    }
    if (isRecord(parsed) && Array.isArray(parsed.data)) {
      const { candidates, rejectedCount } = filterValidSupplementalCandidates(parsed.data, nowSec, family);
      const updatedAt = parseCachePayloadUpdatedAt(parsed.updatedAtV2 ?? parsed.updatedAt, cacheUpdatedAt, nowSec);
      const ageSeconds = updatedAt == null ? null : assessFreshnessTimestamp(nowSec, updatedAt).ageSeconds;
      if (updatedAt == null || ageSeconds == null) {
        logWorkerEventArgs("handler", "warn", "[yield-sync] Rejected supplemental sources cache with future updatedAt");
        return null;
      }
      const sourceCount = toNonNegativeInteger(parsed.sourceCount) || candidates.length;
      // A nonempty snapshot from which no row survives schema and family
      // admission is unavailable evidence, not a clean family that merely lost
      // some rows (R2). Legitimately empty snapshots (`sourceCount === 0` and
      // `data: []`) stay valid, and partial snapshots keep surviving siblings (R8).
      if (candidates.length === 0 && (rejectedCount > 0 || sourceCount > 0)) {
        logWorkerEventArgs("handler", "warn",
          `[yield-sync] Rejected supplemental sources cache with zero surviving candidates`
          + `${family ? ` (${family})` : ""} (declared=${sourceCount}, rejected=${rejectedCount})`,
        );
        return null;
      }
      return {
        candidates,
        updatedAt,
        ageSeconds,
        sourceCount,
        rejectedCount,
      };
    }
  } catch (err) {
    logWorkerEventArgs("handler", "warn", `[yield-sync] Failed to parse supplemental sources cache: ${toErrorMessage(err)}`);
    return null;
  }

  return null;
}
