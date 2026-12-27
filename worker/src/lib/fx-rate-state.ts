import { z } from "zod";
import type { CacheStatus } from "@shared/types/status";
import { FRESHNESS_RATIOS, STATUS_CACHE_RATIO_THRESHOLDS } from "@shared/lib/status-thresholds";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { getPegTaxonomyByType } from "@shared/lib/peg-taxonomy";
import { heldCloseBenchmarkExtensionSec, REFERENCE_INTRADAY_BUDGET_SEC } from "@shared/lib/reference-admission";
import { getReferenceMarket, isTargetFixingDay } from "@shared/lib/reference-market-hours";
import { FxReferenceObservationSchema, FxReferenceSourceSchema, FxSourceCadenceSchema, type FxReferenceEvidenceMap, type FxReferenceObservation, type FxReferenceObservationMap } from "@shared/types/fx-reference";
import { formatIsoDate } from "@shared/lib/format";
import { sha256Hex } from "@shared/lib/sha256";
import { getCaches, type CacheWriteResult } from "./db-cache";
import { executeAtomicBatch } from "./db";
import { logWorkerEvent } from "./structured-log";
import { decodeJsonString } from "./cache-json";
import { sanitizeRecordValues } from "./normalizers";
import { inferFxSourceCadence, type FxSourceCadence } from "./fx-cadence";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import { EXPECTED_FX_PEG_KEYS } from "./fx-config";
import { API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC, assessFreshnessTimestamp } from "./api-freshness-age";
import { fxSourceSampleKey, parseFxBaselines, parseFxMedianContributors, parseFxRegimeChanges, parseFxSourceSamples, type FxBaseline, type FxMedianContributorsByPeg, type FxRegimeChanges, type FxReferenceSessionEvidence, type FxReferenceSourceSamples } from "./fx-observations";

const FX_RATES_KEY = "fx-rates";
const FX_RATES_META_KEY = "fx-rates-meta";
const FX_INTRADAY_SOURCE_STALE_AGE_SEC = 24 * 3600;
const FX_CALENDAR_DAILY_ROLLOVER_HOUR_UTC = 6;
const ECB_PUBLICATION_OFFSET_SEC = 16 * HOUR_SECONDS;
const berlinHour = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" });
/** A persisted per-peg source time further ahead of the reader clock than the canonical skew allowance is not admissible provenance. */
const FX_SOURCE_MAX_FUTURE_SKEW_SEC = API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export type FxRateSyncMode = "live" | "cached-fallback";
export type FxRateSourceMode = "live" | "cached";
export type { FxSourceCadence } from "./fx-cadence";
export type FxSourceStatus = "fresh" | "degraded" | "stale" | "none";

/**
 * How the `fx-rates-meta` row was bound to the `fx-rates` row it describes.
 * - `verified`: both rows carry one `updated_at` and the metadata's `ratesSha256`
 *   matches the stored rates bytes, so the pair is one publication even when two
 *   runs share a clock second.
 * - `missing` / `malformed` / `generation-mismatch`: the rates are usable numbers,
 *   but no per-peg provenance can be attached to them.
 */
export type FxMetadataIdentity = "verified" | "missing" | "malformed" | "generation-mismatch";
export type FxUnverifiableMetadataIdentity = Exclude<FxMetadataIdentity, "verified">;

/**
 * Why a present non-USD rate has no admissible source provenance. Shared by pricing
 * (`getFxReferenceTypeFromState`) and health (`buildFxCacheStatus`) so the two can
 * never disagree about an unknown source.
 */
export type FxPegAdmissionIssue =
  | `metadata-${FxUnverifiableMetadataIdentity}`
  | "source-provenance-missing"
  | "source-time-missing"
  | "source-time-future"
  | "source-date-invalid"
  | "source-date-future"
  | "reference-contested";

const FX_CONTESTED_REFERENCE_MAX_AGE_SEC = 72 * HOUR_SECONDS;

const contestedReferenceSchema = z.object({
  candidateUsdPerUnit: z.number().finite().positive(),
  observedAtSec: z.number().int().positive(),
  source: FxReferenceSourceSchema,
  incumbentUsdPerUnit: z.number().finite().positive(),
  contestedAtSec: z.number().int().positive().optional(),
});
export type FxContestedReference = z.output<typeof contestedReferenceSchema>;
export type FxContestedReferences = Record<string, FxContestedReference>;

export function isContestedReferenceExpired(
  contested: FxContestedReference,
  nowSec: number,
): boolean {
  const onsetSec = contested.contestedAtSec ?? contested.observedAtSec;
  return nowSec - onsetSec > FX_CONTESTED_REFERENCE_MAX_AGE_SEC;
}

const legacyRepricingSchema = z.object({
  source: FxReferenceSourceSchema,
  preCloseUsdPerUnit: z.number().finite().positive().nullish(),
  firstInSessionObservedAtSec: z.number().int().positive().nullish(),
});
export type LegacyFxRepricingByPeg = Record<string, z.output<typeof legacyRepricingSchema>>;

export interface FxRatesMeta {
  directMetalReferences?: Partial<Record<"peggedGOLD" | "peggedSILVER",
    { observation: FxReferenceObservation; generation: string } &
    Pick<FxReferenceSessionEvidence, "firstInSessionObservedAtSec" | "preCloseUsdPerUnit">>>;
  usableSyncAt: number;
  mode: FxRateSyncMode;
  sourceUpdatedAtByPeg: Record<string, number | null>;
  sourceModeByPeg: Record<string, FxRateSourceMode>;
  sourceCadenceByPeg?: Record<string, FxSourceCadence>;
  sourceDateByPeg?: Record<string, string | null>;
  observations?: FxReferenceObservationMap;
  legacyDetectionPegs?: string[];
  omittedCloseCarryPegs?: string[];
  legacyRepricingByPeg?: LegacyFxRepricingByPeg;
  referenceMedianContributorsByPeg?: FxMedianContributorsByPeg;
  dailyObservations?: FxReferenceObservationMap;
  lastAcceptedBaselines?: Record<string, FxBaseline>;
  referenceSourceSamples?: FxReferenceSourceSamples;
  previousRegimeByPeg?: FxRegimeChanges;
  contestedByPeg?: FxContestedReferences;
  sources?: Record<string, string>;
  sourceLastSuccessAtBySource?: Record<string, number>;
  ecbDate?: string | null;
  previousCacheUpdatedAt?: number | null;
  consecutiveFallbackRuns: number;
}

export interface FxRateState {
  selectedReferenceEvidence?: FxReferenceEvidenceMap;
  rates: Record<string, number>;
  usableSyncAt: number;
  usableAgeSec: number;
  mode: FxRateSyncMode;
  sourceUpdatedAtByPeg: Record<string, number | null>;
  sourceModeByPeg: Record<string, FxRateSourceMode>;
  sourceCadenceByPeg: Record<string, FxSourceCadence>;
  sourceDateByPeg: Record<string, string | null>;
  observations?: FxReferenceObservationMap;
  legacyDetectionPegs?: string[];
  omittedCloseCarryPegs?: string[];
  legacyRepricingByPeg?: LegacyFxRepricingByPeg;
  referenceMedianContributorsByPeg?: FxMedianContributorsByPeg;
  dailyObservations?: FxReferenceObservationMap;
  lastAcceptedBaselines?: Record<string, FxBaseline>;
  referenceSourceSamples?: FxReferenceSourceSamples;
  previousRegimeByPeg?: FxRegimeChanges;
  contestedByPeg?: FxContestedReferences;
  referenceSessionEvidenceByPeg?: Record<string, FxReferenceSessionEvidence>;
  sources?: Record<string, string>;
  sourceLastSuccessAtBySource: Record<string, number>;
  ecbDate?: string | null;
  previousCacheUpdatedAt?: number | null;
  consecutiveFallbackRuns: number;
  metadataIdentity: FxMetadataIdentity;
}

interface CacheRow {
  value: string;
  updatedAt: number;
}

export function sanitizeFxRates(input: unknown): Record<string, number> {
  return sanitizeRecordValues(input, (value) => (
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
  ));
}

function sanitizeSourceUpdatedAtByPeg(input: unknown): Record<string, number | null> {
  return sanitizeRecordValues(input, (value) => (
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.floor(value)
      : null
  ));
}

function sanitizeSourceModeByPeg(input: unknown): Record<string, FxRateSourceMode> {
  return sanitizeRecordValues(input, (value) => (
    value === "live" || value === "cached" ? value : undefined
  ));
}

function sanitizeSourceCadenceByPeg(input: unknown): Record<string, FxSourceCadence> {
  return sanitizeRecordValues(input, (value) => FxSourceCadenceSchema.safeParse(value).data);
}

function sanitizeSourceDateByPeg(input: unknown): Record<string, string | null> {
  return sanitizeRecordValues(input, (value) => (
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
  ));
}

function sanitizeSources(input: unknown): Record<string, string> | undefined {
  const out = sanitizeRecordValues(input, (value) => (
    typeof value === "string" && value.length > 0 ? value : undefined
  ));
  return Object.keys(out).length > 0 ? out : undefined;
}

const FX_SOURCE_SUCCESS_KEYS = [
  "secondary:jsdelivr",
  "secondary:pages.dev",
  "secondary:jsdelivr-versioned",
  "openExchangeRates",
  "metals",
  "chainlink",
] as const;

function sanitizeSourceLastSuccess(input: unknown): Record<string, number> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const record = input as Record<string, unknown>;
  const result: Record<string, number> = {};
  for (const source of FX_SOURCE_SUCCESS_KEYS) {
    const timestamp = record[source];
    if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
      result[source] = Math.floor(timestamp);
    }
  }
  return result;
}

/**
 * Rates without an attachable metadata row keep their real publication clock
 * (`usableSyncAt` = the rates row's `updated_at`) but no per-peg source provenance:
 * the cache write time is never substituted for a source observation time.
 */
function buildUnverifiableMeta(ratesCache: CacheRow, rates: Record<string, number>): FxRatesMeta {
  return {
    usableSyncAt: ratesCache.updatedAt,
    mode: "live",
    sourceUpdatedAtByPeg: Object.fromEntries(Object.keys(rates).map((pegKey) => [pegKey, null])),
    sourceModeByPeg: {},
    previousCacheUpdatedAt: ratesCache.updatedAt,
    consecutiveFallbackRuns: 0,
  };
}

function parseFxMeta(
  value: string,
  ratesCache: CacheRow,
): { meta: FxRatesMeta; ratesSha256: string } | null {
  const decoded = decodeJsonString<{ meta: FxRatesMeta; ratesSha256: string }, "json-parse-failed" | "invalid-payload">(value, {
    parseErrorReason: "json-parse-failed",
    normalize: (parsed) => {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, reason: "invalid-payload" };
      }

      const record = parsed as Record<string, unknown>;
      if (typeof record.ratesSha256 !== "string" || !SHA256_HEX_PATTERN.test(record.ratesSha256)) {
        return { ok: false, reason: "invalid-payload" };
      }
      const usableSyncAt =
        typeof record.usableSyncAt === "number" && Number.isFinite(record.usableSyncAt) && record.usableSyncAt > 0
          ? Math.floor(record.usableSyncAt)
          : ratesCache.updatedAt;
      const rawObservations = record.observations;
      const observations = rawObservations === undefined ? undefined : sanitizeRecordValues(rawObservations, (value, pegKey) => {
        const row = FxReferenceObservationSchema.safeParse(value);
        return row.success && row.data.pegKey === pegKey ? row.data : undefined;
      });
      const hasObservations = observations !== undefined && Object.keys(observations).length > 0;
      const mode: FxRateSyncMode = record.mode === "cached-fallback" ? "cached-fallback" : "live";
      return {
        ok: true,
        payload: {
          ratesSha256: record.ratesSha256,
          meta: {
            usableSyncAt,
            mode,
            sourceUpdatedAtByPeg: sanitizeSourceUpdatedAtByPeg(record.sourceUpdatedAtByPeg),
            sourceModeByPeg: sanitizeSourceModeByPeg(record.sourceModeByPeg),
            sourceCadenceByPeg: sanitizeSourceCadenceByPeg(record.sourceCadenceByPeg),
            sourceDateByPeg: sanitizeSourceDateByPeg(record.sourceDateByPeg),
            legacyRepricingByPeg: record.observations === undefined && record.repricingByPeg !== undefined
              ? sanitizeRecordValues(record.repricingByPeg, (value) => legacyRepricingSchema.safeParse(value).data) : undefined,
            observations,
            legacyDetectionPegs: Array.isArray(record.legacyDetectionPegs)
              ? record.legacyDetectionPegs.filter((peg): peg is string => typeof peg === "string" &&
                (observations === undefined || (hasObservations &&
                  (!Object.prototype.hasOwnProperty.call(rawObservations, peg) || !!observations[peg])))) : undefined,
            omittedCloseCarryPegs: z.array(z.string()).safeParse(record.omittedCloseCarryPegs).data,
            dailyObservations: sanitizeRecordValues(record.dailyObservations, (value, pegKey) => {
              const row = FxReferenceObservationSchema.safeParse(value);
              return row.success && fxSourceSampleKey(row.data) === pegKey && row.data.cadence !== "intraday"
                && (row.data.publishedAtSec ?? row.data.observedAtSec) <= usableSyncAt ? row.data : undefined;
            }),
            lastAcceptedBaselines: parseFxBaselines(record.lastAcceptedBaselines),
            referenceMedianContributorsByPeg: parseFxMedianContributors(record.referenceMedianContributorsByPeg),
            referenceSourceSamples: parseFxSourceSamples(record.referenceSourceSamples),
            previousRegimeByPeg: parseFxRegimeChanges(record.previousRegimeByPeg),
            contestedByPeg: sanitizeRecordValues(record.contestedByPeg, (value) => contestedReferenceSchema.safeParse(value).data),
            sources: sanitizeSources(record.sources),
            sourceLastSuccessAtBySource: sanitizeSourceLastSuccess(record.sourceLastSuccessAtBySource),
            ecbDate: typeof record.ecbDate === "string" && record.ecbDate.length > 0 ? record.ecbDate : null,
            previousCacheUpdatedAt:
              typeof record.previousCacheUpdatedAt === "number" && Number.isFinite(record.previousCacheUpdatedAt)
                ? Math.floor(record.previousCacheUpdatedAt)
                : ratesCache.updatedAt,
            consecutiveFallbackRuns:
              typeof record.consecutiveFallbackRuns === "number" && Number.isFinite(record.consecutiveFallbackRuns) && record.consecutiveFallbackRuns >= 0
                ? Math.floor(record.consecutiveFallbackRuns)
                : 0,
          },
        },
      };
    },
  });
  return decoded.ok ? decoded.payload : null;
}

/**
 * Binds the metadata row to the rates row it describes. A row pair from two
 * different publications (legacy split writes, a failed second write, or two runs
 * sharing one clock second) never hydrates as matched provenance.
 */
function resolveFxMetadata(
  ratesCache: CacheRow,
  metaCache: CacheRow | null,
  rates: Record<string, number>,
): { meta: FxRatesMeta; identity: FxMetadataIdentity } {
  if (!metaCache) return { meta: buildUnverifiableMeta(ratesCache, rates), identity: "missing" };
  const parsed = parseFxMeta(metaCache.value, ratesCache);
  if (!parsed) return { meta: buildUnverifiableMeta(ratesCache, rates), identity: "malformed" };
  if (
    metaCache.updatedAt !== ratesCache.updatedAt
    || parsed.ratesSha256 !== sha256Hex(ratesCache.value)
  ) {
    return { meta: buildUnverifiableMeta(ratesCache, rates), identity: "generation-mismatch" };
  }
  return { meta: parsed.meta, identity: "verified" };
}

export function getFxRatesMetaKey(): string {
  return FX_RATES_META_KEY;
}

function formatUtcDate(dayStartSec: number): string {
  return formatIsoDate(dayStartSec);
}

function parseIsoDayStartSec(dateText: string | null | undefined): number | null {
  if (!dateText || !/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return null;
  const parsed = Date.parse(`${dateText}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== dateText) return null;
  return Math.floor(parsed / 1000);
}

/** Date-only providers may publish today's date before their nominal publication hour. */
export function isAdmissibleFxSourceDate(dateText: string | null | undefined, nowSec: number): boolean {
  const dayStartSec = parseIsoDayStartSec(dateText);
  return dayStartSec != null && dayStartSec <= startOfUtcDaySec(new Date(nowSec * 1000));
}

function berlinMidnightSec(dayStartSec: number): number {
  const noon = 12;
  const localHour = Number(berlinHour.format((dayStartSec + noon * HOUR_SECONDS) * 1000));
  return dayStartSec + (noon - localHour) * HOUR_SECONDS;
}

export function getEcbFixingClocks(date: string, nowSec: number): { observedAtSec: number; publishedAtSec?: number } | null {
  const day = parseIsoDayStartSec(date);
  if (day == null || !isTargetFixingDay(day)) return null;
  const midnight = berlinMidnightSec(day);
  const observedAtSec = midnight + 14 * HOUR_SECONDS + 10 * 60;
  if (observedAtSec > nowSec) return null;
  const publishedAtSec = midnight + ECB_PUBLICATION_OFFSET_SEC;
  return { observedAtSec, publishedAtSec: publishedAtSec <= nowSec ? publishedAtSec : undefined };
}

function previousBusinessDailyPublishDaySec(dayStartSec: number): number {
  let current = dayStartSec - DAY_SECONDS;
  while (!isTargetFixingDay(current)) {
    current -= DAY_SECONDS;
  }
  return current;
}

function countBusinessDailyPublishesBehind(sourceDaySec: number, expectedDaySec: number): number {
  if (sourceDaySec >= expectedDaySec) return 0;
  let missed = 0;
  for (let cursor = sourceDaySec + DAY_SECONDS; cursor <= expectedDaySec; cursor += DAY_SECONDS) {
    if (isTargetFixingDay(cursor)) {
      missed++;
    }
  }
  return missed;
}

function resolveBusinessDailyExpectedDaySec(nowSec: number, legacy: boolean): number {
  const dayStartSec = startOfUtcDaySec(new Date(nowSec * 1000));
  const cutoffSec = legacy ? dayStartSec + 16 * HOUR_SECONDS : berlinMidnightSec(dayStartSec) + ECB_PUBLICATION_OFFSET_SEC;
  return isTargetFixingDay(dayStartSec) && nowSec >= cutoffSec
    ? dayStartSec
    : previousBusinessDailyPublishDaySec(dayStartSec);
}

export function assessEcbRelease(sourceDaySec: number, nowSec: number, legacy = false): { expectedDate: string; missedPublishes: number } {
  const expected = resolveBusinessDailyExpectedDaySec(nowSec, legacy);
  return { expectedDate: formatUtcDate(expected), missedPublishes: countBusinessDailyPublishesBehind(sourceDaySec, expected) };
}

function resolveCalendarDailyExpectedDaySec(nowSec: number): number {
  const dayStartSec = startOfUtcDaySec(new Date(nowSec * 1000));
  const hourUtc = new Date(nowSec * 1000).getUTCHours();
  return hourUtc >= FX_CALENDAR_DAILY_ROLLOVER_HOUR_UTC
    ? dayStartSec
    : dayStartSec - DAY_SECONDS;
}

interface FxSourceFreshness {
  status: FxSourceStatus;
  ageSec: number | null;
  cadence: FxSourceCadence | null;
  warning: string | null;
}

function evaluateFxSourceFreshness(
  pegKey: string,
  updatedAt: number | null,
  mode: FxRateSourceMode | undefined,
  cadence: FxSourceCadence | undefined,
  sourceDate: string | null | undefined,
  nowSec: number,
  legacy = false,
): FxSourceFreshness {
  if (mode !== "live" && mode !== "cached") {
    return { status: "none", ageSec: null, cadence: null, warning: null };
  }

  const normalizedCadence = inferFxSourceCadence(pegKey, cadence);
  const ageSec =
    updatedAt != null && updatedAt > 0
      ? assessFreshnessTimestamp(nowSec, updatedAt, FX_SOURCE_MAX_FUTURE_SKEW_SEC).ageSeconds
      : null;
  const sourceDaySec = parseIsoDayStartSec(sourceDate);
  if (
    (updatedAt != null && updatedAt - nowSec > FX_SOURCE_MAX_FUTURE_SKEW_SEC)
    || (sourceDate != null && !isAdmissibleFxSourceDate(sourceDate, nowSec))
  ) {
    return { status: "none", ageSec: null, cadence: normalizedCadence, warning: null };
  }

  if (normalizedCadence === "business-daily" && sourceDaySec != null) {
    const { expectedDate, missedPublishes } = assessEcbRelease(sourceDaySec, nowSec, legacy);
    if (missedPublishes === 0) {
      return { status: "fresh", ageSec, cadence: normalizedCadence, warning: null };
    }
    return {
      status: missedPublishes === 1 ? "degraded" : "stale",
      ageSec,
      cadence: normalizedCadence,
      warning:
        `${pegKey} business-daily reference is ${missedPublishes} publish` +
        `${missedPublishes === 1 ? "" : "es"} behind (latest ${formatUtcDate(sourceDaySec)}, expected ${expectedDate})`,
    };
  }

  if (normalizedCadence === "calendar-daily" && sourceDaySec != null) {
    const expectedDaySec = resolveCalendarDailyExpectedDaySec(nowSec);
    const missedDays = Math.max(0, Math.floor((expectedDaySec - sourceDaySec) / DAY_SECONDS));
    if (missedDays <= 0) {
      return { status: "fresh", ageSec, cadence: normalizedCadence, warning: null };
    }
    return {
      status: missedDays === 1 ? "degraded" : "stale",
      ageSec,
      cadence: normalizedCadence,
      warning:
        `${pegKey} calendar-daily reference is ${missedDays} day` +
        `${missedDays === 1 ? "" : "s"} behind (latest ${formatUtcDate(sourceDaySec)}, expected ${formatUtcDate(expectedDaySec)})`,
    };
  }

  if (ageSec == null) {
    return { status: "none", ageSec: null, cadence: normalizedCadence, warning: null };
  }
  if (ageSec > FX_INTRADAY_SOURCE_STALE_AGE_SEC) {
    return {
      status: "stale",
      ageSec,
      cadence: normalizedCadence,
      warning: `${pegKey} intraday reference is ${Math.round(ageSec / 3600)}h old`,
    };
  }
  if (ageSec > REFERENCE_INTRADAY_BUDGET_SEC) {
    return {
      status: "degraded",
      ageSec,
      cadence: normalizedCadence,
      warning: `${pegKey} intraday reference is ${Math.round(ageSec / 3600)}h old`,
    };
  }
  return { status: "fresh", ageSec, cadence: normalizedCadence, warning: null };
}

export function getFxSourceStatus(
  updatedAt: number | null,
  mode: FxRateSourceMode | undefined,
  nowSec = Math.floor(Date.now() / 1000),
  opts?: {
    pegKey?: string;
    cadence?: FxSourceCadence;
    sourceDate?: string | null;
    legacy?: boolean;
  },
): FxSourceStatus {
  return evaluateFxSourceFreshness(
    opts?.pegKey ?? "unknown",
    updatedAt,
    mode,
    opts?.cadence,
    opts?.sourceDate,
    nowSec,
    opts?.legacy,
  ).status;
}

/**
 * Whether an incumbent per-peg observation may veto or bound a replacement
 * quote. An unknown clock is never fresh: missing provenance and stale
 * evidence both lack veto authority (R1, R5).
 */
export function isFreshFxObservation(
  updatedAt: number | null,
  mode: FxRateSourceMode | undefined,
  nowSec: number,
  opts?: {
    pegKey?: string;
    cadence?: FxSourceCadence;
    sourceDate?: string | null;
  },
): boolean {
  return getFxSourceStatus(updatedAt, mode, nowSec, opts) === "fresh";
}

export function hasVerifiedLegacyRate(fxState: FxRateState | null | undefined, pegKey: string): boolean {
  return fxState?.metadataIdentity === "verified" && Number.isFinite(fxState.rates[pegKey]) && fxState.rates[pegKey] > 0 &&
    fxState.legacyDetectionPegs?.includes(pegKey) === true && !fxState.observations?.[pegKey];
}

export interface FxPegAdmission {
  /** Cadence-aware source freshness; `none` whenever `issue` is set. */
  status: FxSourceStatus;
  /** Non-null when the present rate has no admissible source provenance. */
  issue: FxPegAdmissionIssue | null;
  ageSec: number | null;
  cadence: FxSourceCadence | null;
  updatedAt: number | null;
  warning: string | null;
}

/**
 * The single per-peg admission assessment for a hydrated FX generation. Pricing
 * and health both derive their verdicts from it, so an unknown or unverifiable
 * source can never be healthy in one and unusable in the other.
 */
function assessFxPegAdmission(state: FxRateState, pegKey: string, nowSec: number): FxPegAdmission {
  if (state.metadataIdentity !== "verified") {
    return {
      status: "none",
      issue: `metadata-${state.metadataIdentity}`,
      ageSec: null,
      cadence: null,
      updatedAt: null,
      warning: null,
    };
  }
  const updatedAt = state.sourceUpdatedAtByPeg[pegKey] ?? null;
  const contested = state.contestedByPeg?.[pegKey];
  if (contested && !isContestedReferenceExpired(contested, nowSec)) {
    return {
      status: "none",
      issue: "reference-contested",
      ageSec: null,
      cadence: null,
      updatedAt,
      warning: `${pegKey} reference is contested after a >5% live divergence awaiting corroboration`,
    };
  }
  if (updatedAt != null && updatedAt - nowSec > FX_SOURCE_MAX_FUTURE_SKEW_SEC) {
    return { status: "none", issue: "source-time-future", ageSec: null, cadence: null, updatedAt, warning: null };
  }
  const sourceDate = state.sourceDateByPeg[pegKey];
  if (sourceDate != null && !isAdmissibleFxSourceDate(sourceDate, nowSec)) {
    return {
      status: "none",
      issue: parseIsoDayStartSec(sourceDate) == null ? "source-date-invalid" : "source-date-future",
      ageSec: null, cadence: null, updatedAt, warning: null,
    };
  }
  const mode = state.sourceModeByPeg[pegKey];
  const freshness = evaluateFxSourceFreshness(
    pegKey,
    updatedAt,
    mode,
    state.sourceCadenceByPeg[pegKey],
    state.sourceDateByPeg[pegKey],
    nowSec,
    state.observations === undefined || hasVerifiedLegacyRate(state, pegKey),
  );
  if (freshness.status !== "none") return { ...freshness, issue: null, updatedAt };
  return {
    ...freshness,
    issue: mode === "live" || mode === "cached" ? "source-time-missing" : "source-provenance-missing",
    updatedAt,
  };
}

export function getFxReferenceTypeFromState(
  state: FxRateState | null,
  pegKey: string,
  maxAgeSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): "fresh" | "stale" | "none" {
  if (!state) return "none";
  const rate = state.rates[pegKey];
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return "none";

  // Unverifiable metadata keeps its established pricing verdict: the rate exists
  // but can never be a fresh reference.
  if (state.metadataIdentity !== "verified") return "stale";
  const admission = assessFxPegAdmission(state, pegKey, nowSec);
  if (admission.issue) return "none";
  if (
    admission.status === "degraded" &&
    admission.cadence === "intraday" &&
    admission.ageSec != null &&
    admission.ageSec > maxAgeSec
  ) {
    return "stale";
  }
  return admission.status === "stale" ? "stale" : "fresh";
}

/**
 * Reads both FX rows in ONE statement, so a concurrent publication can never be
 * observed half-applied (both-old or both-new only).
 */
export async function loadFxRateState(db: D1Database): Promise<FxRateState | null> {
  const rows = await getCaches(db, [FX_RATES_KEY, FX_RATES_META_KEY]);
  return hydrateFxRateState(rows.get(FX_RATES_KEY) ?? null, rows.get(FX_RATES_META_KEY) ?? null);
}

export function hydrateFxRateStateFromCacheRows(
  cacheRowsByKey: ReadonlyMap<string, { value?: string | null; updated_at: number }>,
): FxRateState | null {
  return hydrateFxRateState(
    (() => {
      const row = cacheRowsByKey.get(FX_RATES_KEY);
      return row?.value != null ? { value: row.value, updatedAt: row.updated_at } : null;
    })(),
    (() => {
      const row = cacheRowsByKey.get(FX_RATES_META_KEY);
      return row?.value != null ? { value: row.value, updatedAt: row.updated_at } : null;
    })(),
  );
}

export function hydrateFxRateState(
  ratesCache: CacheRow | null,
  metaCache: CacheRow | null,
): FxRateState | null {
  if (!ratesCache) return null;

  const decodedRates = decodeJsonString<Record<string, number>, "json-parse-failed">(
    ratesCache.value,
    {
      parseErrorReason: "json-parse-failed",
      normalize: (parsed) => ({ ok: true, payload: sanitizeFxRates(parsed) }),
    },
  );
  if (!decodedRates.ok) {
    return null;
  }
  const rates = decodedRates.payload;
  if (Object.keys(rates).length === 0) return null;

  const { meta, identity } = resolveFxMetadata(ratesCache, metaCache, rates);
  const observations: FxReferenceObservationMap = {};
  const selectedReferenceEvidence: FxReferenceEvidenceMap = {};
  const referenceSourceSamples = meta.referenceSourceSamples ?? {};
  const referenceSessionEvidenceByPeg: Record<string, FxReferenceSessionEvidence> = {};
  const referenceMedianContributorsByPeg: FxMedianContributorsByPeg = {};
  for (const [pegKey, row] of Object.entries(meta.observations ?? {})) {
    if (row.usdPerUnit !== rates[pegKey] || row.observedAtSec !== meta.sourceUpdatedAtByPeg[pegKey]
      || row.cadence !== meta.sourceCadenceByPeg?.[pegKey]
      || (row.publishedAtSec ?? row.observedAtSec) > meta.usableSyncAt) continue;
    observations[pegKey] = row;
    const contributors = meta.referenceMedianContributorsByPeg?.[pegKey];
    if (row.source === "peer-median" && contributors
      && contributors.some(({ observedAtSec }) => observedAtSec === row.observedAtSec)
      && contributors.every(({ observedAtSec }) => observedAtSec != null
        && observedAtSec >= row.observedAtSec && observedAtSec <= meta.usableSyncAt)) {
      referenceMedianContributorsByPeg[pegKey] = contributors;
    }
    const sample = referenceSourceSamples[fxSourceSampleKey(row)];
    if (sample?.observation.observedAtSec === row.observedAtSec && sample.observation.usdPerUnit === row.usdPerUnit) {
      referenceSessionEvidenceByPeg[pegKey] = sample.evidence;
    }
    const contested = meta.contestedByPeg?.[pegKey];
    const activelyContested = contested != null && !isContestedReferenceExpired(contested, meta.usableSyncAt);
    if (identity === "verified" && meta.usableSyncAt === ratesCache.updatedAt && !activelyContested) {
      const evidence = referenceSessionEvidenceByPeg[pegKey];
      selectedReferenceEvidence[pegKey] = {
        ...row,
        ...(row.source === "peer-median" ? { contributors: referenceMedianContributorsByPeg[pegKey] ?? [] }
          : evidence ? { repricing: { source: row.source, ...evidence } } : {}),
      };
    }
  }

  const legacy = identity === "verified" && meta.usableSyncAt === ratesCache.updatedAt && meta.observations === undefined;
  const omittedCloseCarryPegs = identity === "verified" && meta.usableSyncAt === ratesCache.updatedAt
    ? meta.omittedCloseCarryPegs?.filter((peg) => !(peg in rates) &&
      Object.values(referenceSourceSamples).some(({ observation }) =>
        observation.pegKey === peg && observation.source !== "peer-median" &&
        (observation.publishedAtSec ?? observation.observedAtSec) <= meta.usableSyncAt))
    : undefined;
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    rates,
    ...(legacy ? { legacyRepricingByPeg: meta.legacyRepricingByPeg } : { observations, selectedReferenceEvidence }),
    legacyDetectionPegs: identity === "verified" && meta.usableSyncAt === ratesCache.updatedAt
      ? meta.legacyDetectionPegs?.filter((peg) => !meta.observations?.[peg] || observations[peg]) : undefined,
    ...(omittedCloseCarryPegs?.length ? { omittedCloseCarryPegs } : {}),
    referenceMedianContributorsByPeg,
    dailyObservations: meta.dailyObservations,
    lastAcceptedBaselines: meta.lastAcceptedBaselines,
    referenceSourceSamples,
    previousRegimeByPeg: meta.previousRegimeByPeg,
    ...(identity === "verified" && meta.contestedByPeg && Object.keys(meta.contestedByPeg).length > 0
      ? { contestedByPeg: meta.contestedByPeg }
      : {}),
    referenceSessionEvidenceByPeg,
    usableSyncAt: meta.usableSyncAt,
    usableAgeSec: Math.max(0, nowSec - meta.usableSyncAt),
    mode: meta.mode,
    sourceUpdatedAtByPeg: meta.sourceUpdatedAtByPeg,
    sourceModeByPeg: meta.sourceModeByPeg,
    sourceCadenceByPeg: Object.fromEntries(
      Object.keys(rates).map((pegKey) => [
        pegKey,
        inferFxSourceCadence(pegKey, meta.sourceCadenceByPeg?.[pegKey]),
      ]),
    ),
    sourceDateByPeg: Object.fromEntries(
      Object.keys(rates).map((pegKey) => {
        const explicitCadence = meta.sourceCadenceByPeg?.[pegKey];
        const updatedAt = meta.sourceUpdatedAtByPeg[pegKey];
        const legacyDailyDate = explicitCadence == null
          && inferFxSourceCadence(pegKey) !== "intraday"
          && updatedAt != null
          ? formatIsoDate(updatedAt)
          : null;
        return [pegKey, meta.sourceDateByPeg?.[pegKey] ?? legacyDailyDate];
      }),
    ),
    sources: meta.sources,
    sourceLastSuccessAtBySource: meta.sourceLastSuccessAtBySource ?? {},
    ecbDate: meta.ecbDate ?? null,
    previousCacheUpdatedAt: meta.previousCacheUpdatedAt ?? ratesCache.updatedAt,
    consecutiveFallbackRuns: meta.consecutiveFallbackRuns,
    metadataIdentity: identity,
  };
}

// Pair-level generation fence: each row is written only while NEITHER FX row is
// newer than this publication's clock. Two independent per-key conditions would let
// a legacy split pair (one row newer, one older) accept exactly one of the writes.
const FX_PAIR_FENCED_UPSERT_SQL = `INSERT INTO cache (key, value, updated_at)
  SELECT ?, ?, ?
  WHERE NOT EXISTS (SELECT 1 FROM cache WHERE key IN (?, ?) AND updated_at > ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

/**
 * Publishes the rates and their metadata as one generation: one atomic D1 batch
 * under a pair-level clock fence, with the metadata bound to the exact rates bytes
 * by `ratesSha256`. Either both rows advance or neither does; a failed statement
 * rolls back the whole pair.
 */
export async function persistFxRateState(
  db: D1Database,
  rates: Record<string, number>,
  meta: FxRatesMeta,
  syncStartSec: number,
): Promise<CacheWriteResult> {
  const ratesValue = JSON.stringify(rates);
  const metaValue = JSON.stringify({ ...meta, ratesSha256: sha256Hex(ratesValue) });
  const [ratesResult, metaResult] = await executeAtomicBatch(
    db,
    [
      [FX_RATES_KEY, ratesValue],
      [FX_RATES_META_KEY, metaValue],
    ].map(([key, value]) => db
      .prepare(FX_PAIR_FENCED_UPSERT_SQL)
      .bind(key, value, syncStartSec, FX_RATES_KEY, FX_RATES_META_KEY, syncStartSec)),
    { returnResults: true },
  );
  const ratesWritten = Number(ratesResult?.meta?.changes ?? 0) > 0;
  const metaWritten = Number(metaResult?.meta?.changes ?? 0) > 0;
  if (ratesWritten !== metaWritten) {
    // Unreachable under the pair fence inside one transaction; fail loudly rather
    // than report a split pair as published.
    throw new Error(`fx rate pair publication diverged (rates=${ratesWritten}, meta=${metaWritten})`);
  }
  if (!ratesWritten) {
    logWorkerEvent({
      scope: "lib",
      level: "info",
      event: "cache_write_skipped_newer",
      message: "Skipped FX rate pair publication because a newer FX generation exists",
      metadata: { key: FX_RATES_KEY, pairKey: FX_RATES_META_KEY, syncStartSec },
    });
  }
  return { written: ratesWritten, skippedBecauseNewer: !ratesWritten };
}

/** Scheduled closures suppress age alerts only. Pricing and replacement still use elapsed age. */
function assessFxPegHealth(state: FxRateState, pegKey: string, nowSec: number): FxPegAdmission {
  const admission = assessFxPegAdmission(state, pegKey, nowSec);
  if (admission.issue || admission.status === "fresh" || admission.cadence !== "intraday") return admission;
  // Hydration binds the selected, uncontested observation to this generation's rate, cadence and clock.
  const observation = state.selectedReferenceEvidence?.[pegKey];
  if (!observation || observation.source === "peer-median") return admission;
  const market = getReferenceMarket(getPegTaxonomyByType(pegKey)?.currency);
  return market != null && heldCloseBenchmarkExtensionSec(market, observation.observedAtSec, nowSec) !== null
    ? { ...admission, status: "fresh", warning: null }
    : admission;
}

export function buildFxCacheStatus(
  state: FxRateState | null,
  maxAgeSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): { cacheStatus: CacheStatus; statusFloor: "healthy" | "degraded" | "stale"; warning?: string } {
  if (!state) {
    return {
      cacheStatus: { ageSeconds: null, maxAge: maxAgeSec, healthy: false },
      statusFloor: "stale",
    };
  }

  const timestamp = assessFreshnessTimestamp(nowSec, state.usableSyncAt);
  const ageSeconds = timestamp.ageSeconds;
  const ratio = ageSeconds == null ? null : ageSeconds / maxAgeSec;
  let statusFloor: "healthy" | "degraded" | "stale" =
    ratio == null || ratio > STATUS_CACHE_RATIO_THRESHOLDS.stale
      ? "stale"
      : ratio > STATUS_CACHE_RATIO_THRESHOLDS.degraded
        ? "degraded"
        : "healthy";

  let oldestSourceUpdatedAt: number | null = null;
  let maxSourceAgeSeconds: number | null = null;
  let sourceStatus: FxSourceStatus = "none";
  let sourceWarning: string | null = null;
  let sourceStatusAgeSeconds: number | null = null;
  let sourceStatusUpdatedAt: number | null = null;
  const admissionIssues: Array<{ pegKey: string; issue: FxPegAdmissionIssue }> = [];
  const missingPegKeys = EXPECTED_FX_PEG_KEYS.filter((pegKey) => !(state.rates[pegKey] > 0));

  const severityRank = (status: FxSourceStatus): number =>
    status === "stale" ? 3 : status === "degraded" ? 2 : status === "fresh" ? 1 : 0;

  for (const pegKey of Object.keys(state.rates)) {
    if (pegKey === "peggedUSD") continue;
    const admission = assessFxPegHealth(state, pegKey, nowSec);
    if (admission.issue) {
      admissionIssues.push({ pegKey, issue: admission.issue });
      continue;
    }
    const { updatedAt } = admission;
    if (updatedAt != null) {
      oldestSourceUpdatedAt = oldestSourceUpdatedAt == null ? updatedAt : Math.min(oldestSourceUpdatedAt, updatedAt);
      const sourceAge = assessFreshnessTimestamp(nowSec, updatedAt, FX_SOURCE_MAX_FUTURE_SKEW_SEC).ageSeconds;
      if (sourceAge != null) {
        maxSourceAgeSeconds = maxSourceAgeSeconds == null ? sourceAge : Math.max(maxSourceAgeSeconds, sourceAge);
      }
    }
    if (severityRank(admission.status) > severityRank(sourceStatus)) {
      sourceStatus = admission.status;
      sourceWarning = admission.warning;
      sourceStatusAgeSeconds = admission.ageSec;
      sourceStatusUpdatedAt = updatedAt;
    }
  }

  // A present non-USD rate without admissible provenance is at least degraded:
  // recency of the cache write can never make an unknown source healthy.
  let degradedReason: string | null = null;
  let admissionWarning: string | null = null;
  if (admissionIssues.length > 0) {
    if (state.metadataIdentity !== "verified") {
      degradedReason = `fx-metadata-${state.metadataIdentity}`;
      admissionWarning = `FX metadata ${state.metadataIdentity}: no verifiable source provenance for ${admissionIssues.length} rate${admissionIssues.length === 1 ? "" : "s"}`;
    } else {
      const perPeg = admissionIssues.map(({ pegKey, issue }) => `${pegKey}=${issue}`).join(",");
      degradedReason = `fx-source-provenance-unknown:${perPeg}`;
      admissionWarning = `source provenance unknown for ${admissionIssues.map(({ pegKey, issue }) => `${pegKey} (${issue})`).join(", ")}`;
    }
    if (severityRank(sourceStatus) < severityRank("degraded")) {
      sourceStatus = "degraded";
      sourceWarning = null;
      sourceStatusAgeSeconds = null;
      sourceStatusUpdatedAt = null;
    }
  }
  if (missingPegKeys.length > 0) {
    degradedReason ??= `incomplete-expected-fx-coverage:${missingPegKeys.join(",")}`;
    admissionWarning = [admissionWarning, `missing expected FX rates: ${missingPegKeys.join(", ")}`]
      .filter(Boolean).join("; ");
    statusFloor = statusFloor === "stale" ? "stale" : "degraded";
  }

  if (sourceStatus === "stale") {
    statusFloor = "stale";
  } else if (
    sourceStatus === "degraded" ||
    (state.mode === "cached-fallback" && state.consecutiveFallbackRuns >= 4)
  ) {
    statusFloor = statusFloor === "stale" ? "stale" : "degraded";
  }

  const warningParts: string[] = [];
  if (state.mode === "cached-fallback") {
    warningParts.push(`using cached fallback FX rates (${state.consecutiveFallbackRuns} consecutive run${state.consecutiveFallbackRuns === 1 ? "" : "s"})`);
  }
  if ((sourceStatus === "degraded" || sourceStatus === "stale") && sourceWarning) {
    warningParts.push(sourceWarning);
  }
  if (admissionWarning) warningParts.push(admissionWarning);

  const cacheStatus: CacheStatus = {
    ageSeconds,
    timestampReason: timestamp.reason ?? undefined,
    maxAge: maxAgeSec,
    healthy: ratio != null && ratio <= FRESHNESS_RATIOS.DEGRADED && admissionIssues.length === 0 && missingPegKeys.length === 0,
    degraded: admissionIssues.length > 0 || missingPegKeys.length > 0,
    degradedReason,
    mode: state.mode,
    sourceUpdatedAt:
      sourceStatus === "degraded" || sourceStatus === "stale"
        ? sourceStatusUpdatedAt
        : oldestSourceUpdatedAt,
    sourceAgeSeconds:
      sourceStatus === "degraded" || sourceStatus === "stale"
        ? sourceStatusAgeSeconds
        : maxSourceAgeSeconds,
    sourceStatus,
    warning: warningParts.length > 0 ? warningParts.join("; ") : null,
    consecutiveFallbackRuns: state.consecutiveFallbackRuns,
  };

  return {
    cacheStatus,
    statusFloor,
    warning: cacheStatus.warning ?? undefined,
  };
}
