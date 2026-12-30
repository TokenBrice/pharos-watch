import { EXECUTION_SOURCES } from "./price-execution-sources";
import { assessFreshnessTimestamp } from "./api-freshness-age";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { isMentoMarketClosed } from "@shared/lib/reference-market-hours";
import { readRecord as asRecord } from "@shared/lib/type-guards";
import { median } from "@shared/lib/stats";
import { countActivePriceBreadthGaps, getActiveAssetServiceBreadthThreshold, getActivePriceCoverageBreadthStatus } from "@shared/lib/status-thresholds";
import { degradedResult, errorResult, failedResult, okResult, unavailableResult, type CanaryCheckOutcome } from "./canary-check-results";
import type { CanaryCheckContext, CanaryCheckDefinition } from "./canary-checks";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { getCache, setCache } from "./db-cache";
import { boundedJson, parseObjectMetadata } from "./json-metadata";
import { depegCensusCountsAddUp, parseDepegObservationCensus as parseCensus } from "./depeg-ledger-clock";
import { assessDepegObservationGaps } from "./canary-checks-depeg";
import { parseStablecoinCoverageHealth } from "./stablecoin-publication-health";
import { logWorkerEventArgs } from "./structured-log";
import type { DepegObservationCensus } from "./depeg-detection-types";

/**
 * Pricing and FX canaries read the producer's already-persisted cron metadata
 * instead of re-reading payloads: one indexed `cron_runs` row (bounded LIMIT)
 * per measurement, and the counts the producer itself published. They close the
 * "producer reports ok while the priced or depeg-observed cohort is partial"
 * gap without adding an outbound fetch or a new table. Only a published
 * generation carries coverage evidence: a newer lease/priority skip, blocked
 * payload or stale-slot reconciliation row must not outrank it (ADR-29).
 */

const MAX_CANARY_METADATA_JSON_CHARS = 4_000;
/** Two producer intervals: older evidence is not a current measurement (R3). */
const STABLECOINS_RUN_MAX_AGE_SEC = CRON_INTERVALS["sync-stablecoins"] * 2;
const HOURLY_RUN_LOOKBACK_SEC = 4 * 3_600;
const DEX_ELIGIBLE_MIN_TVL_USD = 50_000;
const KNOWN_OUTAGE_MAX_DURATION_SEC = 31 * 86_400;

const PRICING_PROVIDER_YIELD_STATE_KEY = "canary:pricing-provider-yield:v1";
const PRICING_DEX_PROMOTION_STATE_KEY = "canary:pricing-dex-promotion-yield:v3";
const LEGACY_PRICING_DEX_PROMOTION_STATE_KEY = "canary:pricing-dex-promotion-yield:v2";
const PRICING_SOURCE_DEPTH_STATE_KEY = "canary:pricing-source-depth:v2";
const LEGACY_PRICING_SOURCE_DEPTH_STATE_KEY = "canary:pricing-source-depth:v1";

/** Older evidence no longer describes the current cohort; same horizon as `canary-checks-mintburn.ts`. */
const BASELINE_MAX_AGE_SEC = 7 * 86_400;
/** One sample per bucket makes the window span seven days at any producer cadence. */
const BASELINE_BUCKET_SEC = 6 * 3_600;
const ROLLING_BASELINE_MAX_BUCKETS = BASELINE_MAX_AGE_SEC / BASELINE_BUCKET_SEC;

const CORE_PRICING_YIELD_PROVIDERS = [
  "binance",
  "kraken",
  "coinbase",
  "bitstamp",
  "curve-onchain",
  "dexscreener-exact",
] as const;

type CorePricingYieldProvider = (typeof CORE_PRICING_YIELD_PROVIDERS)[number];

const ACTIVE_EXECUTION_ADAPTERS = [...EXECUTION_SOURCES.values()];

export interface PricingProviderKnownOutageReview {
  provider: CorePricingYieldProvider;
  /** Approved 4xx block statuses, strictly ascending. Every host's status must be in this set. */
  blockedStatuses: readonly [number, ...number[]];
  owner: string;
  reason: string;
  sources: readonly string[];
  reviewedAt: number;
  expiresAt: number;
}

/** Explicit owned, expiring exemptions for reviewed provider outages. */
export const PRICING_PROVIDER_KNOWN_OUTAGES: readonly PricingProviderKnownOutageReview[] = [
  {
    provider: "binance",
    blockedStatuses: [403, 451],
    owner: "ops",
    reason: "DEC-20261228-24 (supersedes DEC-20261227-4). Binance blocks Cloudflare Worker egress on both queried hosts: at the 2026-12-28 17:48 UTC probe data-api.binance.vision returned HTTP 403 and api.binance.com returned HTTP 451 (\"restricted location\"), the 671st consecutive blocked check. Scoped to blocked zero yield where every host status is known and within {403, 451}; any other status, an unknown status set, and unblocked zero or partial yield remain alertable.",
    sources: [
      "https://data-api.binance.vision/api/v3/ticker/price",
      "https://api.binance.com/api/v3/ticker/price",
      "https://developers.binance.com/docs/binance-spot-api-docs/rest-api/market-data-endpoints",
      "https://github.com/TokenBrice/pharos-watch/issues/2867#issuecomment-8119020504",
    ],
    reviewedAt: Date.UTC(2026, 11, 28, 19, 32) / 1000,
    expiresAt: Date.UTC(2027, 0, 26, 11, 15) / 1000,
  },
];

function isValidReviewedStatusSet(statuses: readonly number[]): boolean {
  return Array.isArray(statuses) && statuses.length > 0 && statuses.every((status, index) =>
    Number.isSafeInteger(status) && status >= 400 && status <= 499 && (index === 0 || status > statuses[index - 1]!));
}

/**
 * A review covers a block only when every host's status is known and approved.
 * A set that disagrees with the yield status or the unanimous status, or sits
 * beside an unreadable unanimous status, is contradictory, so unknown.
 */
function matchesReviewedBlock(cur: ParsedProviderYield, review: PricingProviderKnownOutageReview): boolean {
  const observed = cur.blockedStatuses;
  if (!cur.blocked || cur.status !== "blocked" || cur.blockedStatusMalformed || cur.resolved !== 0 || observed == null || observed.length === 0) return false;
  if ((observed.length === 1 ? observed[0] : null) !== cur.blockedStatus) return false;
  return observed.every((status) => review.blockedStatuses.includes(status));
}

function resolvePricingProviderKnownOutages(
  nowSec: number,
  reviews: readonly PricingProviderKnownOutageReview[] = PRICING_PROVIDER_KNOWN_OUTAGES,
): { activeByProvider: ReadonlyMap<CorePricingYieldProvider, PricingProviderKnownOutageReview>; expired: string[]; invalid: string[] } {
  const activeByProvider = new Map<CorePricingYieldProvider, PricingProviderKnownOutageReview>();
  const expired = new Set<string>();
  const invalid = new Set<string>();
  const counts = new Map<string, number>();
  for (const review of reviews) {
    counts.set(review.provider, (counts.get(review.provider) ?? 0) + 1);
  }
  for (const review of reviews) {
    const validHttps = review.sources.length > 0 && review.sources.every((s) => typeof s === "string" && /^https:\/\/\S+$/.test(s.trim()));
    const validClocks =
      Number.isFinite(review.reviewedAt) && review.reviewedAt > 0 && review.reviewedAt <= nowSec &&
      Number.isFinite(review.expiresAt) && review.expiresAt > review.reviewedAt &&
      review.expiresAt - review.reviewedAt <= KNOWN_OUTAGE_MAX_DURATION_SEC;
    if (
      (counts.get(review.provider) ?? 0) > 1 ||
      !(CORE_PRICING_YIELD_PROVIDERS as readonly string[]).includes(review.provider) ||
      !isValidReviewedStatusSet(review.blockedStatuses) ||
      review.owner.trim().length === 0 ||
      review.reason.trim().length === 0 ||
      !validHttps ||
      !validClocks
    ) {
      invalid.add(review.provider);
      continue;
    }
    if (review.expiresAt <= nowSec) {
      expired.add(review.provider);
      continue;
    }
    activeByProvider.set(review.provider, review);
  }
  return { activeByProvider, expired: [...expired].sort(), invalid: [...invalid].sort() };
}

interface StablecoinsRunRow {
  started_at: number;
  status: string | null;
  metadata: string | null;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function boundedSourceDistribution(value: unknown): Record<string, unknown> | undefined {
  const distribution = asRecord(value);
  if (!distribution) return undefined;
  return parseObjectMetadata(boundedJson(distribution, MAX_CANARY_METADATA_JSON_CHARS / 2));
}

async function loadRecentStablecoinsRuns(
  db: D1Database,
  limit: number,
  signal?: AbortSignal,
): Promise<StablecoinsRunRow[]> {
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT /* canary-stablecoins-pricing-runs */
           started_at, status, metadata
         FROM cron_runs
        WHERE job = 'sync-stablecoins'
          AND metadata IS NOT NULL
        ORDER BY started_at DESC, id DESC
        LIMIT ?`,
      )
      .bind(limit)
      .all<StablecoinsRunRow>(),
    undefined,
    signal,
  );
  return (rows.results ?? []).slice(0, limit);
}

/** Only a published generation wrote coverage; every other status is an attempt. */
function isPublishedStablecoinsRun(row: StablecoinsRunRow): boolean {
  return parseObjectMetadata(row.metadata)?.cacheWriteMode === "published";
}

/**
 * Newest published generations inside the producer's own freshness budget. The
 * time bound keeps this an indexed `(job, started_at)` range seek even when a
 * long run of attempts never publishes.
 */
async function loadPublishedStablecoinsRuns(
  db: D1Database,
  observedAt: number,
  limit: number,
  signal?: AbortSignal,
  lookbackSec: number = STABLECOINS_RUN_MAX_AGE_SEC,
): Promise<StablecoinsRunRow[]> {
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT /* canary-stablecoins-published-runs */
           started_at, status, metadata
         FROM cron_runs
        WHERE job = 'sync-stablecoins'
          AND metadata IS NOT NULL
          AND started_at >= ?
          AND CASE WHEN json_valid(metadata)
                THEN json_extract(metadata, '$.cacheWriteMode') END = 'published'
        ORDER BY started_at DESC, id DESC
        LIMIT ?`,
      )
      .bind(observedAt - lookbackSec, limit)
      .all<StablecoinsRunRow>(),
    undefined,
    signal,
  );
  return (rows.results ?? []).slice(0, limit).filter(isPublishedStablecoinsRun);
}

type StablecoinsMeasurementRows =
  | { ok: true; rows: StablecoinsRunRow[] }
  | { ok: false; finding: CanaryCheckOutcome };

/**
 * Rows a pricing canary may grade. The newest attempt still owns the stale
 * verdict, but a non-publishing attempt is not coverage evidence: the last
 * published generation inside the two-interval budget is graded instead. When
 * none exists, the measurement fails closed rather than reporting a cohort the
 * producer never published.
 */
async function loadStablecoinsMeasurementRows(
  db: D1Database,
  observedAt: number,
  signal?: AbortSignal,
): Promise<StablecoinsMeasurementRows> {
  const recent = await loadRecentStablecoinsRuns(db, 2, signal);
  const newestAttempt = recent[0];
  if (!newestAttempt) {
    return { ok: false, finding: failedResult("sync-stablecoins-run-unavailable") };
  }
  const staleReason = staleRunReason(newestAttempt, observedAt);
  if (staleReason) {
    return {
      ok: false,
      finding: failedResult(staleReason, runTimeMetadata(newestAttempt, observedAt)),
    };
  }
  if (recent.every(isPublishedStablecoinsRun)) return { ok: true, rows: recent };
  const published = await loadPublishedStablecoinsRuns(db, observedAt, 2, signal);
  if (published.length === 0) {
    return {
      ok: false,
      finding: failedResult(
        "sync-stablecoins-run-unavailable",
        runTimeMetadata(newestAttempt, observedAt),
      ),
    };
  }
  return { ok: true, rows: published };
}

function runTimeMetadata(row: StablecoinsRunRow, observedAt: number): Record<string, unknown> {
  return {
    producer: "sync-stablecoins",
    runStartedAt: row.started_at,
    runStatus: row.status,
    runAgeSec: assessFreshnessTimestamp(observedAt, row.started_at).ageSeconds,
    maxAgeSec: STABLECOINS_RUN_MAX_AGE_SEC,
  };
}

function staleRunReason(row: StablecoinsRunRow, observedAt: number): string | null {
  const clock = assessFreshnessTimestamp(observedAt, row.started_at);
  if (clock.reason != null) return `sync-stablecoins-run-${clock.reason}`;
  return clock.ageSeconds > STABLECOINS_RUN_MAX_AGE_SEC ? "sync-stablecoins-run-stale" : null;
}

/**
 * Published priced-cohort coverage: an empty cohort is an error, and undocumented
 * gaps at the shared 5% active-asset breadth are degraded. The count, threshold
 * and review/calendar resolution come from the status authority and the public
 * coverage reader; the check adds a named cohort entry, not a new band. The
 * producer-side collapse rule is separate (`stablecoin-price-coverage-collapse`).
 */
async function checkStablecoinsActivePriceCoverage(
  db: D1Database,
  observedAt: number,
  _context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    // The latest published generation plus its predecessor for the diagnostic
    // baseline. Both checks share one bounded read path; the published-only
    // select runs only when a newer attempt did not publish.
    const measurement = await loadStablecoinsMeasurementRows(db, observedAt, signal);
    if (!measurement.ok) return measurement.finding;
    const row = measurement.rows[0];
    if (!row) return failedResult("sync-stablecoins-run-unavailable");
    const previousRow = measurement.rows[1];
    const metadata = parseObjectMetadata(row.metadata);
    const coverage = asRecord(metadata?.activePriceCoverage);
    const expectedActiveCount = integerOrNull(coverage?.expectedActiveCount);
    const pricedActiveCount = integerOrNull(coverage?.pricedActiveCount);
    const missingPriceCount = integerOrNull(coverage?.missingPriceCount);
    const nominalReferenceCount = integerOrNull(coverage?.nominalReferenceCount);
    const { publication, activePriceCoverage } = parseStablecoinCoverageHealth(row.metadata ?? "", row.started_at, observedAt);
    const hasPublicationMetadata = metadata?.activePublicationCoverage != null;
    const publicationMissingIds = publication.status === "incomplete" ? publication.missingActiveIds : [];
    const breadthGapCount = countActivePriceBreadthGaps(activePriceCoverage, publicationMissingIds);
    const priceSourceHealth = asRecord(metadata?.priceSourceHealth);
    const sizeGuardEvidenceDropped = metadata?.sizeGuardEvidenceDropped === true;
    const finding = {
      ...runTimeMetadata(row, observedAt),
      expectedActiveCount,
      pricedActiveCount,
      missingPriceCount,
      nominalReferenceCount,
      breadthGapCount,
      acknowledgedGapCount: activePriceCoverage.acknowledgedGapCount ?? null,
      scheduledClosureGapCount: activePriceCoverage.status === "unknown"
        ? null : activePriceCoverage.scheduledClosureGapIds?.length ?? null,
      ...(sizeGuardEvidenceDropped ? { sizeGuardEvidenceDropped: true } : {}),
      previousPricedActiveCount: integerOrNull(
        asRecord(parseObjectMetadata(previousRow?.metadata)?.activePriceCoverage)?.pricedActiveCount,
      ),
      sourceDistribution: boundedSourceDistribution(
        asRecord(priceSourceHealth?.active)?.sourceDistribution ?? priceSourceHealth?.sourceDistribution,
      ),
    };
    const staleReason = staleRunReason(row, observedAt);
    if (staleReason) return failedResult(staleReason, finding);
    // Terminal size-guard compaction drops the exact ID arrays, which forces
    // public health to `unknown`; fail closed here so the canary never reports
    // `ok` while public health reports unavailable evidence.
    if (sizeGuardEvidenceDropped) {
      return failedResult("active-price-coverage-evidence-dropped", finding);
    }
    if (expectedActiveCount == null || pricedActiveCount == null || missingPriceCount == null) {
      return failedResult("active-price-coverage-unreported", finding);
    }
    if (expectedActiveCount <= 0) return failedResult("active-price-coverage-cohort-unknown", finding);
    if (nominalReferenceCount != null
      && pricedActiveCount + missingPriceCount + nominalReferenceCount !== expectedActiveCount) {
      return degradedResult(
        `active price coverage counts do not add up: priced ${pricedActiveCount} + missing ${missingPriceCount} ` +
        `+ nominal ${nominalReferenceCount} != expected ${expectedActiveCount}`,
        finding,
      );
    }
    if (pricedActiveCount === 0) {
      return errorResult(`priced active cohort is empty (${expectedActiveCount} expected)`, finding);
    }
    // Counts without readable gap detail cannot be graded; public health is `unknown` too.
    if (activePriceCoverage.status === "unknown" || breadthGapCount == null) {
      return failedResult(`active-price-${activePriceCoverage.unavailableReason ?? "coverage-malformed"}`, finding);
    }
    if (hasPublicationMetadata && publication.status === "unknown") {
      return failedResult("active-price-publication-malformed", finding);
    }
    if (getActivePriceCoverageBreadthStatus(activePriceCoverage, publicationMissingIds) !== "healthy") {
      return degradedResult(
        `${breadthGapCount}/${expectedActiveCount} active assets have undocumented price gaps ` +
        `(breadth ${getActiveAssetServiceBreadthThreshold(expectedActiveCount)}, ${missingPriceCount} unpriced in total)`,
        finding,
      );
    }
    return okResult(finding);
  } catch (error) {
    return unavailableResult(error);
  }
}

function reasonDelta(
  previous: DepegObservationCensus["reasonCounts"],
  current: DepegObservationCensus["reasonCounts"],
): Record<string, number> {
  const delta: Record<string, number> = {};
  for (const [reason, count] of Object.entries(current)) {
    const increase = count - (previous[reason as keyof typeof previous] ?? 0);
    if (increase > 0) delta[reason] = increase;
  }
  return delta;
}

/**
 * Depeg observation coverage: a held or failed detection stage has no census
 * and is named; a census that stops observing previously observed assets (for
 * example a non-USD fiat peg losing its authoritative FX reference) is a
 * machine-readable shrunken cohort. Comparing against the previous published
 * generation grades only unacknowledged gaps, preserving raw census evidence.
 */
async function checkDepegObservationCoverage(
  db: D1Database,
  observedAt: number,
  _context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const measurement = await loadStablecoinsMeasurementRows(db, observedAt, signal);
    if (!measurement.ok) return measurement.finding;
    const rows = measurement.rows;
    const row = rows[0];
    if (!row) return failedResult("sync-stablecoins-run-unavailable");
    const metadata = parseObjectMetadata(row.metadata);
    const quality = asRecord(metadata?.quality);
    const reason = typeof quality?.depegObservationUnavailableReason === "string"
      ? quality.depegObservationUnavailableReason
      : null;
    const censusValue = quality ? quality.depegObservation : undefined;
    const finding = {
      ...runTimeMetadata(row, observedAt),
      censusScope: asRecord(censusValue)?.scope ?? null,
      eligibleCount: null as number | null,
      observedCount: null as number | null,
      unavailableCount: null as number | null,
      belowFloorCount: null as number | null,
      reasonCounts: null as Record<string, number> | null,
      baselineAvailable: false,
      unavailableReason: reason,
    };
    const staleReason = staleRunReason(row, observedAt);
    if (staleReason) return failedResult(staleReason, finding);

    if (censusValue === null || censusValue === undefined) {
      // A held or failed depeg stage publishes `depegObservation: null` plus a
      // reason; an absent field means the producer did not report at all (R2).
      if (reason && "depegObservation" in (quality ?? {})) {
        return degradedResult(`depeg observation census unavailable: ${reason}`, finding);
      }
      return failedResult("depeg-observation-unreported", finding);
    }
    const census = parseCensus(censusValue);
    if (!census || !depegCensusCountsAddUp(census)) return failedResult("depeg-observation-census-invalid", finding);
    if (census.eligibleCount <= 0) return failedResult("depeg-observation-cohort-unknown", finding);
    const gaps = assessDepegObservationGaps(census, observedAt);
    Object.assign(finding, {
      eligibleCount: census.eligibleCount,
      observedCount: census.observedCount,
      unavailableCount: census.unavailableCount,
      belowFloorCount: census.belowFloorCount,
      reasonCounts: census.reasonCounts,
      unavailableShare: census.unavailableCount / census.eligibleCount,
      ...gaps,
    });
    if (census.observedCount === 0 && gaps.actionableUnavailableCount > 0) {
      return errorResult(`depeg observation observed 0 of ${census.eligibleCount} eligible assets`, finding);
    }
    const previous = rows[1] ? parseCensus(asRecord(parseObjectMetadata(rows[1].metadata)?.quality)?.depegObservation) : null;
    if (!previous || !depegCensusCountsAddUp(previous)) return okResult(finding);
    finding.baselineAvailable = true;
    const priorGaps = assessDepegObservationGaps(previous, observedAt);
    if (gaps.actionableUnavailableCount > priorGaps.actionableUnavailableCount) {
      const delta = reasonDelta(priorGaps.actionableReasonCounts, gaps.actionableReasonCounts);
      const reasons = Object.entries(delta).map(([name, count]) => `${name}+${count}`).join(",") || "no-reason";
      return degradedResult(
        `depeg observation cohort shrank: actionable unavailable ${priorGaps.actionableUnavailableCount} -> ${gaps.actionableUnavailableCount} ` +
        `(${reasons})`,
        { ...finding, unavailableDelta: census.unavailableCount - previous.unavailableCount,
          actionableUnavailableDelta: gaps.actionableUnavailableCount - priorGaps.actionableUnavailableCount, reasonDelta: delta },
      );
    }
    return okResult(finding);
  } catch (error) {
    return unavailableResult(error);
  }
}

interface WatermarkEntry {
  baseline: number;
  active: boolean;
  /** When the high-water mark last advanced; absent on entries written before baselines expired. */
  observedAt?: number;
}

type WatermarkReadResult<T> =
  | { kind: "absent" }
  | { kind: "ok"; value: T }
  | { kind: "read-error"; error: unknown }
  | { kind: "malformed" };

function parseWatermarkEntryStrict(value: unknown, nowSec: number): WatermarkEntry | null {
  const entry = asRecord(value);
  const observedAt = entry?.observedAt === undefined ? undefined : integerOrNull(entry.observedAt);
  if (
    !entry ||
    typeof entry.baseline !== "number" ||
    !Number.isFinite(entry.baseline) ||
    entry.baseline < 0 ||
    typeof entry.active !== "boolean" ||
    observedAt === null ||
    (observedAt !== undefined && observedAt > nowSec)
  ) {
    return null;
  }
  return { baseline: entry.baseline, active: entry.active, ...(observedAt !== undefined ? { observedAt } : {}) };
}

function parseMapStrict<T>(value: unknown, parseEntry: (raw: unknown) => T | null): Record<string, T> | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const out: Record<string, T> = {};
  for (const [key, raw] of Object.entries(rec)) {
    const entry = parseEntry(raw);
    if (!entry) return null;
    out[key] = entry;
  }
  return out;
}

export interface RollingBaselineSample {
  at: number;
  value: number;
  /** Running intra-bucket sum and count so a single cold-start peak cannot overwrite earlier healthy runs in the same 6h bucket. */
  sum?: number;
  count?: number;
}

/**
 * Seven days of recent healthy observations, one per six-hour bucket, oldest
 * first. Their median is the comparison level: one outlier run cannot raise it,
 * a slide over hours cannot drag it along, and unlike a high-water mark it
 * follows a legitimately smaller cohort. The window is frozen while `active`,
 * so a real sustained drop never becomes the baseline.
 */
export interface RollingBaseline {
  samples: RollingBaselineSample[];
  active: boolean;
}

function parseRollingBaseline(value: unknown, nowSec: number): RollingBaseline | null {
  const entry = asRecord(value);
  if (!entry || typeof entry.active !== "boolean" || !Array.isArray(entry.samples)) return null;
  const samples: RollingBaselineSample[] = [];
  for (const raw of entry.samples) {
    const sample = asRecord(raw);
    const at = integerOrNull(sample?.at);
    const count = integerOrNull(sample?.value);
    if (at == null || count == null || at <= (samples.at(-1)?.at ?? -1)) return null;
    const hasSum = sample?.sum !== undefined;
    const hasCount = sample?.count !== undefined;
    if (hasSum !== hasCount) return null;
    if (hasSum) {
      const sum = integerOrNull(sample?.sum);
      const bucketCount = integerOrNull(sample?.count);
      if (sum == null || bucketCount == null || bucketCount < 1) return null;
      samples.push({ at, value: count, sum, count: bucketCount });
    } else {
      samples.push({ at, value: count });
    }
  }
  // Future samples are pruned on use. An active loss with no other level cannot
  // be judged, so it is unreadable rather than recovered.
  if (entry.active && samples.length > 0 && samples[0]!.at > nowSec) return null;
  return { samples, active: entry.active };
}

export function parseRollingBaselineMap(value: unknown, nowSec: number): Record<string, RollingBaseline> | null {
  return parseMapStrict(value, (entry) => parseRollingBaseline(entry, nowSec));
}

function unexpiredSamples(samples: readonly RollingBaselineSample[], nowSec: number): RollingBaselineSample[] {
  return samples.filter((sample) => nowSec - sample.at <= BASELINE_MAX_AGE_SEC);
}

function baselineSamples(stored: RollingBaseline | undefined, nowSec: number): RollingBaselineSample[] {
  if (!stored) return [];
  const past = stored.samples.filter((sample) => sample.at <= nowSec);
  return stored.active ? past : unexpiredSamples(past, nowSec);
}

/**
 * Observations in the same six-hour bucket fold into a rounded intra-bucket
 * mean, and only a newer evidence clock records: re-reading a generation cannot
 * move the window, and a single late-bucket peak cannot erase earlier normal runs.
 */
function recordSample(
  samples: readonly RollingBaselineSample[],
  current: { at: number | null; value: number },
  nowSec: number,
): RollingBaselineSample[] {
  const kept = unexpiredSamples(samples, nowSec);
  const { at, value } = current;
  if (at == null || at > nowSec || at <= (kept.at(-1)?.at ?? -1)) return kept;
  const buckets = new Map<number, RollingBaselineSample>();
  for (const sample of kept) {
    buckets.set(Math.floor(sample.at / BASELINE_BUCKET_SEC), sample);
  }
  const bucketKey = Math.floor(at / BASELINE_BUCKET_SEC);
  const existing = buckets.get(bucketKey);
  if (existing) {
    const count = (existing.count ?? 1) + 1;
    const sum = (existing.sum ?? existing.value) + value;
    buckets.set(bucketKey, { at, value: Math.round(sum / count), sum, count });
  } else {
    buckets.set(bucketKey, { at, value });
  }
  return [...buckets.values()].slice(-ROLLING_BASELINE_MAX_BUCKETS);
}

interface AdapterPresenceBucket {
  at: number;
  seen: number;
  populated: number;
  /** Completed confirmed outages that recovered inside this 6h bucket. */
  outages?: number;
}

interface AdapterPendingZeroBucket {
  at: number;
  zeros: number;
}

export interface AdapterPresenceBaseline {
  buckets: AdapterPresenceBucket[];
  active: boolean;
  /**
   * Unconfirmed or active zero observations held out of `buckets` by their
   * original 6h bucket (bounded to the 7-day / 28-bucket window) until the
   * adapter populates again, so presence ratios remain exact on recovery.
   */
  pendingZeroBuckets?: AdapterPendingZeroBucket[];
  /**
   * Timestamp of recovery from a single isolated outage after established
   * healthy history (>= 48 populated hours, 0 prior outages in 7d). Keeps
   * the adapter expected through one immediate relapse without letting
   * repeated periodic outages re-arm it.
   */
  relapseWatchAt?: number;
  lastAt?: number;
}

const RELAPSE_WATCH_MIN_POPULATED_OBS = 48;

function parseAdapterPresenceBaseline(value: unknown, nowSec: number): AdapterPresenceBaseline | null {
  const entry = asRecord(value);
  if (!entry || typeof entry.active !== "boolean") return null;
  if (Array.isArray(entry.buckets)) {
    const buckets: AdapterPresenceBucket[] = [];
    for (const raw of entry.buckets) {
      const bucket = asRecord(raw);
      const at = integerOrNull(bucket?.at);
      const seen = integerOrNull(bucket?.seen);
      const populated = integerOrNull(bucket?.populated);
      const outages = bucket?.outages === undefined ? undefined : integerOrNull(bucket.outages);
      if (
        at == null || seen == null || populated == null || outages === null ||
        seen < 1 || populated > seen || (outages ?? 0) > populated ||
        at <= (buckets.at(-1)?.at ?? -1)
      ) return null;
      buckets.push({
        at,
        seen,
        populated,
        ...(outages != null && outages > 0 ? { outages } : {}),
      });
    }
    let pendingZeroBuckets: AdapterPendingZeroBucket[] | undefined;
    if (entry.pendingZeroBuckets !== undefined) {
      if (!Array.isArray(entry.pendingZeroBuckets)) return null;
      pendingZeroBuckets = [];
      for (const raw of entry.pendingZeroBuckets) {
        const bucket = asRecord(raw);
        const at = integerOrNull(bucket?.at);
        const zeros = integerOrNull(bucket?.zeros);
        if (at == null || zeros == null || zeros < 1 || at <= (pendingZeroBuckets.at(-1)?.at ?? -1)) return null;
        pendingZeroBuckets.push({ at, zeros });
      }
    }
    const relapseWatchAt = entry.relapseWatchAt === undefined ? undefined : integerOrNull(entry.relapseWatchAt);
    const lastAt = entry.lastAt === undefined ? undefined : integerOrNull(entry.lastAt);
    if (relapseWatchAt === null || lastAt === null) return null;
    if (entry.active && buckets.length > 0 && buckets[0]!.at > nowSec) return null;
    if (entry.active && relapseWatchAt != null && relapseWatchAt > nowSec) return null;
    return {
      buckets,
      active: entry.active,
      ...(pendingZeroBuckets && pendingZeroBuckets.length > 0 ? { pendingZeroBuckets } : {}),
      ...(relapseWatchAt != null ? { relapseWatchAt } : {}),
      ...(lastAt != null ? { lastAt } : {}),
    };
  }
  // Backward-compatible reader for test fixtures or v3 pre-bucket `{ samples, active }` shapes.
  const legacy = parseRollingBaseline(value, nowSec);
  if (!legacy) return null;
  return {
    buckets: legacy.samples.map((sample) => ({
      at: sample.at,
      seen: 1,
      populated: sample.value > 0 ? 1 : 0,
    })),
    active: legacy.active,
  };
}

function parseAdapterPresenceMap(value: unknown, nowSec: number): Record<string, AdapterPresenceBaseline> | null {
  return parseMapStrict(value, (entry) => parseAdapterPresenceBaseline(entry, nowSec));
}

function activeAdapterBuckets(stored: AdapterPresenceBaseline | undefined, nowSec: number): AdapterPresenceBucket[] {
  if (!stored) return [];
  const past = stored.buckets.filter((bucket) => bucket.at <= nowSec);
  return stored.active ? past : past.filter((bucket) => nowSec - bucket.at <= BASELINE_MAX_AGE_SEC);
}

function recordPendingZeroBucket(
  pending: readonly AdapterPendingZeroBucket[],
  at: number,
  nowSec: number,
): AdapterPendingZeroBucket[] {
  const byBucket = new Map<number, AdapterPendingZeroBucket>();
  for (const bucket of pending) {
    if (bucket.at > nowSec || nowSec - bucket.at > BASELINE_MAX_AGE_SEC) continue;
    const key = Math.floor(bucket.at / BASELINE_BUCKET_SEC);
    const existing = byBucket.get(key);
    if (existing) {
      existing.at = Math.max(existing.at, bucket.at);
      existing.zeros += bucket.zeros;
    } else {
      byBucket.set(key, { ...bucket });
    }
  }
  const key = Math.floor(at / BASELINE_BUCKET_SEC);
  const existing = byBucket.get(key);
  if (existing) {
    existing.at = Math.max(existing.at, at);
    existing.zeros += 1;
  } else {
    byBucket.set(key, { at, zeros: 1 });
  }
  return [...byBucket.values()]
    .sort((left, right) => left.at - right.at)
    .slice(-ROLLING_BASELINE_MAX_BUCKETS);
}

function recordAdapterBucket(
  buckets: readonly AdapterPresenceBucket[],
  at: number,
  seenDelta: number,
  populatedDelta: number,
  nowSec: number,
  pendingZeroBuckets: readonly AdapterPendingZeroBucket[] = [],
  outageDelta = 0,
): AdapterPresenceBucket[] {
  const kept = buckets.filter((bucket) => bucket.at <= nowSec && nowSec - bucket.at <= BASELINE_MAX_AGE_SEC);
  const byBucket = new Map<number, AdapterPresenceBucket>();
  for (const bucket of kept) {
    const key = Math.floor(bucket.at / BASELINE_BUCKET_SEC);
    const existing = byBucket.get(key);
    if (existing) {
      existing.at = Math.max(existing.at, bucket.at);
      existing.seen += bucket.seen;
      existing.populated += bucket.populated;
      if (bucket.outages) existing.outages = (existing.outages ?? 0) + bucket.outages;
    } else {
      byBucket.set(key, { ...bucket });
    }
  }
  for (const pending of pendingZeroBuckets) {
    if (pending.at > nowSec || nowSec - pending.at > BASELINE_MAX_AGE_SEC) continue;
    const key = Math.floor(pending.at / BASELINE_BUCKET_SEC);
    const existing = byBucket.get(key);
    if (existing) {
      existing.at = Math.max(existing.at, pending.at);
      existing.seen += pending.zeros;
    } else {
      byBucket.set(key, { at: pending.at, seen: pending.zeros, populated: 0 });
    }
  }
  const bucketKey = Math.floor(at / BASELINE_BUCKET_SEC);
  const existing = byBucket.get(bucketKey);
  if (existing) {
    existing.at = Math.max(existing.at, at);
    existing.seen += seenDelta;
    existing.populated += populatedDelta;
    if (outageDelta > 0) existing.outages = (existing.outages ?? 0) + outageDelta;
  } else {
    byBucket.set(bucketKey, {
      at,
      seen: seenDelta,
      populated: populatedDelta,
      ...(outageDelta > 0 ? { outages: outageDelta } : {}),
    });
  }
  return [...byBucket.values()]
    .sort((left, right) => left.at - right.at)
    .slice(-ROLLING_BASELINE_MAX_BUCKETS);
}

export function evaluateAdapterPresence(input: {
  stored: AdapterPresenceBaseline | undefined;
  currentAt: number | null;
  curCount: number;
  priorAt: number | null;
  prevCount: number | null;
  nowSec: number;
}): { active: boolean; next: AdapterPresenceBaseline } {
  const { stored, currentAt, curCount, priorAt, prevCount, nowSec } = input;
  const history = activeAdapterBuckets(stored, nowSec);
  const buckets = history.length > 0 || priorAt == null || prevCount == null || priorAt > nowSec
    ? history
    : [{ at: priorAt, seen: 1, populated: prevCount > 0 ? 1 : 0 }];
  const totalSeen = buckets.reduce((sum, bucket) => sum + bucket.seen, 0);
  const totalPopulated = buckets.reduce((sum, bucket) => sum + bucket.populated, 0);
  const priorRelapseWatchAt = stored?.relapseWatchAt != null
    && stored.relapseWatchAt <= nowSec
    && (stored.active || nowSec - stored.relapseWatchAt <= BASELINE_MAX_AGE_SEC)
    ? stored.relapseWatchAt
    : undefined;
  // Expected when strictly more than half of observed generations in the 7-day
  // window were populated, or during a 1-shot relapse watch after an isolated outage.
  const majorityPopulated = totalPopulated * 2 > totalSeen;
  const adapterExpected = majorityPopulated || priorRelapseWatchAt != null;
  const active = adapterExpected && curCount === 0 && (stored?.active === true || prevCount === 0);
  const lastRecordedAt = stored?.lastAt ?? buckets.at(-1)?.at ?? -1;
  const isNewGeneration = currentAt != null && currentAt <= nowSec && currentAt > lastRecordedAt;
  const priorPendingZeroBuckets = (stored?.pendingZeroBuckets ?? [])
    .filter((bucket) => bucket.at <= nowSec && nowSec - bucket.at <= BASELINE_MAX_AGE_SEC);

  if (!isNewGeneration) {
    // Preserve an active outage across duplicate/undated polls until a distinct
    // populated generation records the recovery, merges pending zeros, and arms relapse watch.
    const persistedActive = stored?.active === true || active;
    return {
      active,
      next: {
        buckets,
        active: persistedActive,
        ...(priorPendingZeroBuckets.length > 0 ? { pendingZeroBuckets: priorPendingZeroBuckets } : {}),
        ...(priorRelapseWatchAt != null ? { relapseWatchAt: priorRelapseWatchAt } : {}),
        ...(stored?.lastAt != null ? { lastAt: stored.lastAt } : {}),
      },
    };
  }

  if (active || (adapterExpected && curCount === 0)) {
    // Hold zeros by their original 6h buckets while unconfirmed or active so a
    // first zero cannot disarm a genuine outage, then merge unexpired buckets on recovery.
    return {
      active,
      next: {
        buckets,
        active,
        pendingZeroBuckets: recordPendingZeroBucket(priorPendingZeroBuckets, currentAt, nowSec),
        ...(priorRelapseWatchAt != null ? { relapseWatchAt: priorRelapseWatchAt } : {}),
        lastAt: currentAt,
      },
    };
  }

  if (curCount > 0) {
    const recoveredFromConfirmedOutage = stored?.active === true;
    const recentPriorOutages = buckets
      .filter((bucket) => nowSec - bucket.at <= BASELINE_MAX_AGE_SEC)
      .reduce((sum, bucket) => sum + (bucket.outages ?? 0), 0);
    const nextRelapseWatchAt = recoveredFromConfirmedOutage
      ? (priorRelapseWatchAt == null
          && recentPriorOutages === 0
          && majorityPopulated
          && totalPopulated >= RELAPSE_WATCH_MIN_POPULATED_OBS
          ? currentAt
          : undefined)
      : priorRelapseWatchAt;
    const nextBuckets = recordAdapterBucket(
      buckets,
      currentAt,
      1,
      1,
      nowSec,
      priorPendingZeroBuckets,
      recoveredFromConfirmedOutage ? 1 : 0,
    );
    return {
      active: false,
      next: {
        buckets: nextBuckets,
        active: false,
        ...(nextRelapseWatchAt != null ? { relapseWatchAt: nextRelapseWatchAt } : {}),
        lastAt: currentAt,
      },
    };
  }

  const nextBuckets = recordAdapterBucket(buckets, currentAt, 1, 0, nowSec, priorPendingZeroBuckets);
  return { active: false, next: { buckets: nextBuckets, active: false, lastAt: currentAt } };
}

function legacyActiveRollingBaseline(
  entry: WatermarkEntry | undefined,
  checkedAt: number,
  allowZeroBaseline = false,
): RollingBaseline | undefined {
  if (!entry || !entry.active || entry.baseline < 0) return undefined;
  if (entry.baseline === 0) {
    return allowZeroBaseline ? { samples: [], active: true } : undefined;
  }
  return { samples: [{ at: checkedAt, value: Math.round(entry.baseline) }], active: true };
}

function legacyActiveAdapterPresence(entry: WatermarkEntry | undefined, checkedAt: number): AdapterPresenceBaseline | undefined {
  if (!entry || !entry.active || entry.baseline <= 0) return undefined;
  return { buckets: [{ at: checkedAt, seen: 1, populated: 1 }], active: true };
}

/**
 * Two consecutive observations below the rolling median raise; one back inside
 * the budget clears. A breached observation is never recorded, even before it
 * is confirmed, so the pre-event level survives the confirmation run. Without
 * a window the higher of the two observations is the level: averaging them would
 * hide a loss that lands on the first comparison.
 */
export function evaluateRollingDrop(input: {
  stored: RollingBaseline | undefined;
  /** `at: null` marks evidence whose generation is unknown: compared, never recorded. */
  current: { at: number | null; value: number };
  previous: RollingBaselineSample | null;
  breached: (value: number, baseline: number) => boolean;
  nowSec: number;
}): { baseline: number; active: boolean; next: RollingBaseline } {
  const { stored, current, breached, nowSec } = input;
  const previous = input.previous != null && input.previous.at <= nowSec ? input.previous : null;
  const history = baselineSamples(stored, nowSec);
  const baseline = median(history.map((sample) => sample.value))
    ?? Math.max(current.value, previous?.value ?? current.value);
  const currentBreached = breached(current.value, baseline);
  const previousBreached = previous != null && breached(previous.value, baseline);
  const active = currentBreached && (stored?.active === true || previousBreached);
  const samples = history.length > 0 || previous == null || previousBreached ? history : [previous];
  return {
    baseline,
    active,
    next: { samples: currentBreached ? samples : recordSample(samples, current, nowSec), active },
  };
}

async function readCanaryWatermark<T>(
  db: D1Database,
  key: string,
  parse: (raw: Record<string, unknown>) => T | null,
  signal?: AbortSignal,
): Promise<WatermarkReadResult<T>> {
  let cached: { value: string; updatedAt: number } | null;
  try {
    cached = await getCache(db, key, signal);
  } catch (error) {
    return { kind: "read-error", error };
  }
  if (cached === null) return { kind: "absent" };
  const raw = parseObjectMetadata(cached.value);
  if (!raw || raw.version !== 1) return { kind: "malformed" };
  const parsed = parse(raw);
  return parsed ? { kind: "ok", value: parsed } : { kind: "malformed" };
}

function watermarkFailureOutcome(
  read: Extract<WatermarkReadResult<unknown>, { kind: "read-error" | "malformed" }>,
  key: string,
  baseMetadata: Record<string, unknown>,
): CanaryCheckOutcome {
  return failedResult(
    read.kind === "read-error" ? "pricing-watermark-read-failed" : "pricing-watermark-malformed",
    {
      ...baseMetadata,
      watermarkKey: key,
      ...(read.kind === "read-error"
        ? { error: read.error instanceof Error ? read.error.message : String(read.error) }
        : {}),
    },
  );
}

async function writeCanaryWatermarkJson(
  db: D1Database,
  key: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await setCache(db, key, JSON.stringify(payload), signal);
  } catch (error) {
    logWorkerEventArgs("lib", "warn", `[canary-pricing] Watermark write failed for ${key}:`, error);
  }
}

interface ParsedProviderYield {
  configured: number;
  attempted: number | null;
  resolved: number;
  blocked: boolean;
  blockedStatus: number | null;
  /** The producer sent a unanimous status that is not a status integer; absent (null) is not malformed. */
  blockedStatusMalformed: boolean;
  /** Null when the producer could not name every host's block status. */
  blockedStatuses: number[] | null;
  /** The producer sent a blockedStatuses payload that was empty or not an array of status integers. */
  blockedStatusesMalformed: boolean;
  /** The producer omitted or corrupted a required counter (configured, attempted, resolved). */
  countersMalformed: boolean;
  errorClasses: string[];
  acknowledgedCohort: number | null;
  confirmedNoWork: boolean;
  consecutiveBlocked: number | null;
  consecutiveBlockedMalformed: boolean;
  blockedAgeSec: number | null;
  blockedAgeMalformed: boolean;
  status: string;
}

function parseBlockedStatuses(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const statuses = value.map(integerOrNull).filter((status) => status != null);
  return statuses.length === value.length ? [...new Set(statuses)].sort((a, b) => a - b) : null;
}

function parseProviderYieldMap(
  metadata: Record<string, unknown> | undefined,
): Partial<Record<CorePricingYieldProvider, ParsedProviderYield>> | null {
  const providers = asRecord(asRecord(metadata?.pricingYield)?.providers);
  if (!providers) return null;
  const parsed: Partial<Record<CorePricingYieldProvider, ParsedProviderYield>> = {};
  for (const provider of CORE_PRICING_YIELD_PROVIDERS) {
    const rawEntry = providers[provider];
    if (rawEntry === undefined) continue;
    const entry = asRecord(rawEntry);
    const configured = entry ? integerOrNull(entry.configured) : null;
    const attempted = entry ? (entry.attempted === null ? null : integerOrNull(entry.attempted)) : null;
    const resolved = entry ? integerOrNull(entry.resolved) : null;
    const countersMalformed = !entry || configured == null || (entry.attempted !== null && attempted == null) || resolved == null;
    const blockedStatus = entry ? integerOrNull(entry.blockedStatus) : null;
    const blockedStatuses = entry ? parseBlockedStatuses(entry.blockedStatuses) : null;
    const consecutiveBlocked = entry ? integerOrNull(entry.consecutiveBlocked) : null;
    const blockedAgeSec = entry ? integerOrNull(entry.blockedAgeSec) : null;
    parsed[provider] = {
      configured: configured ?? 0,
      attempted,
      resolved: resolved ?? 0,
      blocked: entry?.blocked === true,
      blockedStatus,
      blockedStatusMalformed: entry != null && entry.blockedStatus != null && blockedStatus == null,
      blockedStatuses,
      blockedStatusesMalformed: entry != null && entry.blockedStatuses != null && blockedStatuses == null,
      countersMalformed,
      errorClasses: entry && Array.isArray(entry.errorClasses)
        ? entry.errorClasses.filter((errorClass): errorClass is string => typeof errorClass === "string") : [],
      acknowledgedCohort: entry ? integerOrNull(entry.acknowledgedCohort) : null,
      confirmedNoWork: !countersMalformed && entry?.confirmedNoWork === true && configured === 0 && attempted === 0 && resolved === 0,
      consecutiveBlocked,
      consecutiveBlockedMalformed: entry != null && entry.consecutiveBlocked != null && consecutiveBlocked == null,
      blockedAgeSec,
      blockedAgeMalformed: entry != null && entry.blockedAgeSec != null && blockedAgeSec == null,
      status: entry && typeof entry.status === "string" ? entry.status : "ok",
    };
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

/** Any block field, readable or not, contradicts a claim that the provider had nothing to do. */
function hasNoBlockEvidence(cur: ParsedProviderYield): boolean {
  return (
    !cur.blocked &&
    cur.status !== "blocked" &&
    cur.blockedStatus == null &&
    !cur.blockedStatusMalformed &&
    cur.blockedStatuses == null &&
    !cur.blockedStatusesMalformed &&
    cur.consecutiveBlocked == null &&
    !cur.consecutiveBlockedMalformed &&
    cur.blockedAgeSec == null &&
    !cur.blockedAgeMalformed
  );
}

function isCoherentNotRunProviderYield(cur: ParsedProviderYield): boolean {
  return (
    cur.status === "not-run" &&
    !cur.countersMalformed &&
    hasNoBlockEvidence(cur) &&
    (cur.attempted === 0 || cur.attempted == null) &&
    cur.resolved === 0 &&
    cur.errorClasses.length === 0
  );
}

/**
 * Every candidate was already acknowledged, so there was nothing to resolve: 0
 * of 0 measures no provider failure, whatever the lane's circuit reported.
 */
function hasNoUnacknowledgedWork(cur: ParsedProviderYield): boolean {
  return cur.configured === 0 && cur.resolved === 0 && hasNoBlockEvidence(cur) && !cur.countersMalformed && cur.status !== "not-run";
}

/**
 * Zero-fetch regression canary for core pricing providers. Flags `degraded`
 * when any enabled core provider resolves 0 across 2 published generations
 * (naming environment blocks explicitly) or drops below 50% of configured pairs.
 */
async function checkPricingProviderZeroYield(
  db: D1Database,
  observedAt: number,
  context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  const knownOutageReviews = context.pricingProviderKnownOutages ?? PRICING_PROVIDER_KNOWN_OUTAGES;
  try {
    const measurement = await loadStablecoinsMeasurementRows(db, observedAt, signal);
    if (!measurement.ok) return measurement.finding;
    const [latestRow, previousRow] = measurement.rows;
    if (!latestRow) return failedResult("sync-stablecoins-run-unavailable");
    const staleReason = staleRunReason(latestRow, observedAt);
    if (staleReason) return failedResult(staleReason, runTimeMetadata(latestRow, observedAt));

    const currentMap = parseProviderYieldMap(parseObjectMetadata(latestRow.metadata));
    if (!currentMap) {
      return failedResult("pricing-yield-unreported", runTimeMetadata(latestRow, observedAt));
    }
    const previousMap = previousRow ? parseProviderYieldMap(parseObjectMetadata(previousRow.metadata)) : null;
    const watermarkRead = await readCanaryWatermark(
      db,
      PRICING_PROVIDER_YIELD_STATE_KEY,
      (raw) => parseMapStrict(raw.providers, (entry) => parseWatermarkEntryStrict(entry, observedAt)),
      signal,
    );
    if (watermarkRead.kind === "read-error" || watermarkRead.kind === "malformed") {
      return watermarkFailureOutcome(watermarkRead, PRICING_PROVIDER_YIELD_STATE_KEY, runTimeMetadata(latestRow, observedAt));
    }
    const priorWatermarks = watermarkRead.kind === "ok" ? watermarkRead.value : {};
    const nextWatermarks: Record<string, WatermarkEntry> = { ...priorWatermarks };
    const outages = resolvePricingProviderKnownOutages(observedAt, knownOutageReviews);

    const issues: string[] = [];
    const acknowledgedProviders: string[] = [];
    const providerSummary: Record<string, Record<string, unknown>> = {};

    for (const provider of CORE_PRICING_YIELD_PROVIDERS) {
      const cur = currentMap[provider];
      if (!cur) continue;
      if (isCoherentNotRunProviderYield(cur)) {
        // Unlatch a previously active fallback-only watermark when the fallback did not need to run.
        if (cur.confirmedNoWork && priorWatermarks[provider]?.active === true) {
          nextWatermarks[provider] = { ...priorWatermarks[provider], active: false };
        }
        continue;
      }
      if (hasNoUnacknowledgedWork(cur)) {
        if (priorWatermarks[provider]?.active === true) {
          nextWatermarks[provider] = { ...priorWatermarks[provider], active: false };
        }
        providerSummary[provider] = {
          configured: 0,
          resolved: 0,
          status: cur.status,
          noUnacknowledgedWork: true,
          ...(cur.errorClasses.length > 0 ? { errorClasses: cur.errorClasses } : {}),
          ...(cur.acknowledgedCohort != null ? { acknowledgedCohort: cur.acknowledgedCohort } : {}),
        };
        continue;
      }
      const prev = previousMap?.[provider];
      const prevRan = prev != null && !prev.countersMalformed
        && !isCoherentNotRunProviderYield(prev) && !hasNoUnacknowledgedWork(prev);
      const priorWatermark = priorWatermarks[provider];
      // An active latch never expires; only its idle high-water mark does.
      const expired = priorWatermark?.active === false && priorWatermark.observedAt != null
        && observedAt - priorWatermark.observedAt > BASELINE_MAX_AGE_SEC;
      const stored = expired ? undefined : priorWatermark;
      const baseline = stored?.baseline ?? Math.max(cur.resolved, prevRan ? prev.resolved : 0);
      // Renew the clock only when the mark advances, so an unmatched peak still expires.
      const watermark = (nextBaseline: number, nextActive: boolean): WatermarkEntry => ({
        baseline: nextBaseline,
        active: nextActive,
        observedAt: stored?.observedAt != null && stored.baseline === nextBaseline ? stored.observedAt : observedAt,
      });

      const curZero = cur.resolved === 0;
      const prevZero = prevRan && prev.resolved === 0;
      const curBelowHalf = cur.configured >= 4 && cur.resolved < cur.configured * 0.5;
      const prevBelowHalf = prevRan && prev.configured >= 4 && prev.resolved < prev.configured * 0.5;

      const zeroActive = curZero && (stored?.active === true || prevZero);
      const halfActive = !zeroActive && curBelowHalf && (stored?.active === true || prevBelowHalf);
      const active = zeroActive || halfActive;
      const malformedNotRun = cur.status === "not-run";

      providerSummary[provider] = {
        configured: cur.configured,
        ...(malformedNotRun && cur.attempted != null ? { attempted: cur.attempted } : {}),
        resolved: cur.resolved,
        status: cur.status,
        ...(malformedNotRun ? { malformedNotRun: true } : {}),
        ...(cur.countersMalformed ? { countersMalformed: true } : {}),
        ...(cur.blocked ? { blocked: true, blockedStatus: cur.blockedStatus, blockedStatuses: cur.blockedStatuses } : {}),
        ...(cur.blockedStatusMalformed ? { blockedStatusMalformed: true } : {}),
        ...(cur.blockedStatusesMalformed ? { blockedStatusesMalformed: true } : {}),
        ...(cur.errorClasses.length > 0 ? { errorClasses: cur.errorClasses } : {}),
        ...(cur.acknowledgedCohort != null ? { acknowledgedCohort: cur.acknowledgedCohort } : {}),
        ...(cur.consecutiveBlocked != null ? { consecutiveBlocked: cur.consecutiveBlocked } : {}),
        ...(cur.blockedAgeSec != null ? { blockedAgeSec: cur.blockedAgeSec } : {}),
        baseline,
      };

      if (malformedNotRun || cur.countersMalformed) {
        const contradictions = [
          ...(cur.countersMalformed ? ["malformed counters"] : []),
          ...(cur.blocked ? [`blocked (statuses=${cur.blockedStatuses?.join("/") ?? cur.blockedStatus ?? "unknown"})`] : []),
          ...(cur.blockedStatusMalformed ? ["malformed blockedStatus"] : []),
          ...(cur.blockedStatusesMalformed ? ["malformed blockedStatuses"] : []),
          ...(cur.attempted != null && cur.attempted > 0 ? [`attempted=${cur.attempted}`] : []),
          ...(cur.resolved > 0 ? [`resolved=${cur.resolved}`] : []),
          ...(cur.errorClasses.length > 0 ? [`errors=${cur.errorClasses.join(",")}`] : []),
          ...(!cur.blocked && (cur.blockedStatus != null || cur.blockedStatuses != null || cur.consecutiveBlocked != null || cur.blockedAgeSec != null) ? ["block-metadata-present"] : []),
        ];
        issues.push(malformedNotRun
          ? `${provider} reported contradictory not-run status (${contradictions.join(", ")})`
          : `${provider} reported malformed pricing yield counters (${contradictions.join(", ")})`);
        if (!cur.countersMalformed && active) nextWatermarks[provider] = watermark(baseline, true);
        continue;
      }

      if (active) {
        nextWatermarks[provider] = watermark(baseline, true);
        const review = outages.activeByProvider.get(provider);
        if (review && matchesReviewedBlock(cur, review)) {
          acknowledgedProviders.push(provider);
          continue;
        }
        const errors = cur.errorClasses.length > 0 ? ` (errors: ${cur.errorClasses.join(", ")})` : "";
        if (cur.blocked) {
          const details = [
            `${cur.resolved}/${cur.configured}`,
            `statuses=${cur.blockedStatuses?.join("/") ?? cur.blockedStatus ?? "unknown"}`,
            ...(cur.consecutiveBlocked != null ? [`consecutive_blocked=${cur.consecutiveBlocked}`] : []),
            ...(cur.blockedAgeSec != null ? [`age=${cur.blockedAgeSec}s`] : []),
          ].join(", ");
          issues.push(`${provider} blocked (${details})`);
        } else if (zeroActive) {
          issues.push(`${provider} resolved 0/${cur.configured} across 2 published generations${errors}`);
        } else {
          issues.push(`${provider} resolved ${cur.resolved}/${cur.configured} (<50% configured) across 2 published generations${errors}`);
        }
      } else {
        nextWatermarks[provider] = watermark(Math.max(baseline, cur.resolved), false);
      }
    }

    if (JSON.stringify(nextWatermarks) !== JSON.stringify(priorWatermarks)) {
      await writeCanaryWatermarkJson(
        db,
        PRICING_PROVIDER_YIELD_STATE_KEY,
        { version: 1, checkedAt: observedAt, providers: nextWatermarks },
        signal,
      );
    }

    const finding = {
      ...runTimeMetadata(latestRow, observedAt),
      baselineAvailable: previousMap != null,
      providers: providerSummary,
      ...(acknowledgedProviders.length > 0 ? { acknowledgedProviders } : {}),
      ...(outages.expired.length > 0 ? { expiredKnownOutages: outages.expired } : {}),
      ...(outages.invalid.length > 0 ? { invalidKnownOutages: outages.invalid } : {}),
    };

    if (issues.length > 0) {
      return degradedResult(issues.join("; "), finding);
    }
    return okResult(finding);
  } catch (error) {
    return unavailableResult(error);
  }
}

interface ParsedDexYield {
  dexYieldVersion: number | null;
  ammTotal: number;
  promotedAggregate: number;
  promotedByProtocol: Record<string, number>;
  priceChecksByProtocol: Record<string, number>;
  exclusionReasons: Record<string, number>;
  dexGenerationAt: number | null;
  dexGenerationState: "timestamp" | "unavailable" | "legacy";
  ammCandidateCount: number | null;
  ammResolvedCount: number | null;
}

function parseNumberRecord(value: unknown): Record<string, number> {
  const rec = asRecord(value);
  if (!rec) return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(rec)) {
    const n = integerOrNull(raw);
    if (n != null) out[key] = n;
  }
  return out;
}

function parseDexYield(metadata: Record<string, unknown> | undefined): ParsedDexYield | null {
  const dex = asRecord(asRecord(metadata?.pricingYield)?.dex);
  if (!dex) return null;
  const promotedAggregate = integerOrNull(dex.promotedAggregate);
  if (promotedAggregate == null) return null;
  const hasGenKey = "dexGenerationAt" in dex;
  const rawGen = hasGenKey ? integerOrNull(dex.dexGenerationAt) : null;
  const dexGenerationState: ParsedDexYield["dexGenerationState"] = !hasGenKey
    ? "legacy"
    : rawGen != null && rawGen > 0
      ? "timestamp"
      : "unavailable";
  const promotedByProtocol = parseNumberRecord(dex.promotedByProtocol);
  const priceChecksByProtocol = parseNumberRecord(dex.priceChecksByProtocol);
  const ammTotal = [...Object.values(promotedByProtocol), ...Object.values(priceChecksByProtocol)]
    .reduce((sum, n) => sum + n, 0);
  const exclusionReasons = parseNumberRecord(dex.exclusionReasons);
  return {
    dexYieldVersion: integerOrNull(dex.dexYieldVersion),
    ammTotal,
    promotedAggregate,
    promotedByProtocol,
    priceChecksByProtocol,
    exclusionReasons,
    dexGenerationAt: dexGenerationState === "timestamp" ? rawGen : null,
    dexGenerationState,
    ammCandidateCount: integerOrNull(dex.ammCandidateCount),
    ammResolvedCount: integerOrNull(dex.ammResolvedCount),
  };
}

function adapterDexCount(dex: ParsedDexYield, adapter: string): number {
  return (dex.promotedByProtocol[adapter] ?? 0) + (dex.priceChecksByProtocol[adapter] ?? 0);
}

/**
 * Exclusions that say the lane failed this run. Structural ones such as
 * `unsupported-derivation` are permanent and usually far more numerous, so
 * ranking by count alone would never name the actual cause of a drop.
 */
const OPERATIONAL_EXCLUSION_REASONS: ReadonlySet<string> = new Set([
  "timeout",
  "blocked",
  "missing-provider",
  "expired-at-check",
  "primary-age",
  "primary-changed",
  "sourceExpired",
  "deadline",
  "runtime-deadline-exceeded",
  "request-budget-exhausted",
]);

function dominantExclusionReason(reasons: Record<string, number>): string {
  const sorted = Object.entries(reasons)
    .filter(([, count]) => count > 0)
    .sort((a, b) =>
      Number(OPERATIONAL_EXCLUSION_REASONS.has(b[0])) - Number(OPERATIONAL_EXCLUSION_REASONS.has(a[0]))
      || b[1] - a[1] || a[0].localeCompare(b[0]));
  return sorted.length > 0 ? `${sorted[0][0]}(${sorted[0][1]})` : "none";
}

async function loadEligibleDexProtocolRowCount(
  db: D1Database,
  observedAt: number,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    const row = await runWithOverloadRetry(
      () =>
        db
          .prepare(
            `SELECT /* canary-dex-eligible-protocols */
               COUNT(*) AS eligible_rows
             FROM dex_prices
            WHERE source_total_tvl >= ?
              AND updated_at >= ?`,
          )
          .bind(DEX_ELIGIBLE_MIN_TVL_USD, observedAt - HOURLY_RUN_LOOKBACK_SEC)
          .first<{ eligible_rows: number | null }>(),
      undefined,
      signal,
    );
    return row ? integerOrNull(row.eligible_rows) : null;
  } catch {
    return null;
  }
}

/**
 * Zero-fetch canary for DEX promotion & execution-adapter yield across
 * consecutive hourly generations, naming the dominant exclusion reason.
 */
async function checkPricingDexPromotionYield(
  db: D1Database,
  observedAt: number,
  _context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const measurement = await loadStablecoinsMeasurementRows(db, observedAt, signal);
    if (!measurement.ok) return measurement.finding;
    const latestRow = measurement.rows[0];
    if (!latestRow) return failedResult("sync-stablecoins-run-unavailable");
    const staleReason = staleRunReason(latestRow, observedAt);
    if (staleReason) return failedResult(staleReason, runTimeMetadata(latestRow, observedAt));

    const currentDex = parseDexYield(parseObjectMetadata(latestRow.metadata));
    if (!currentDex) {
      return failedResult("pricing-dex-yield-unreported", runTimeMetadata(latestRow, observedAt));
    }

    const currentTotal = currentDex.promotedAggregate + currentDex.ammTotal;
    if (currentDex.dexYieldVersion !== 2) {
      return okResult({ ...runTimeMetadata(latestRow, observedAt), rolloutPending: true, currentTotal });
    }
    if (currentDex.dexGenerationState === "timestamp" && currentDex.dexGenerationAt! > observedAt) {
      return failedResult("pricing-dex-generation-future-timestamp", {
        ...runTimeMetadata(latestRow, observedAt),
        dexGenerationAt: currentDex.dexGenerationAt,
      });
    }

    const findPriorDistinctGeneration = (rows: readonly StablecoinsRunRow[]): { row: StablecoinsRunRow; dex: ParsedDexYield } | null => {
      if (currentDex.dexGenerationState === "unavailable") return null;
      for (const row of rows) {
        if (row.started_at >= latestRow.started_at) continue;
        const parsed = parseDexYield(parseObjectMetadata(row.metadata));
        if (parsed?.dexYieldVersion !== 2) continue;
        if (currentDex.dexGenerationState === "timestamp") {
          if (parsed.dexGenerationState === "timestamp" && parsed.dexGenerationAt! < currentDex.dexGenerationAt!) {
            return { row, dex: parsed };
          }
          continue;
        }
        if (parsed.dexGenerationState === "legacy" && latestRow.started_at - row.started_at >= 3_600) {
          return { row, dex: parsed };
        }
      }
      return null;
    };
    let priorMatch = findPriorDistinctGeneration(measurement.rows.slice(1));
    if (!priorMatch) {
      const wider = await loadPublishedStablecoinsRuns(db, observedAt, 16, signal, HOURLY_RUN_LOOKBACK_SEC);
      priorMatch = findPriorDistinctGeneration(wider);
    }
    const priorHourlyRow = priorMatch?.row;
    const priorDex = priorMatch?.dex ?? null;

    const [eligibleDexRows, watermarkRead] = await Promise.all([
      loadEligibleDexProtocolRowCount(db, observedAt, signal),
      readCanaryWatermark(
        db,
        PRICING_DEX_PROMOTION_STATE_KEY,
        (raw) => {
          const total = parseRollingBaseline(raw.total, observedAt);
          const adapters = parseAdapterPresenceMap(raw.adapters, observedAt);
          if (!total || !adapters) return null;
          return { total, adapters };
        },
        signal,
      ),
    ]);
    if (watermarkRead.kind === "read-error" || watermarkRead.kind === "malformed") {
      return watermarkFailureOutcome(watermarkRead, PRICING_DEX_PROMOTION_STATE_KEY, runTimeMetadata(latestRow, observedAt));
    }

    let priorTotalEntry = watermarkRead.kind === "ok" ? watermarkRead.value.total : undefined;
    let priorAdapters: Record<string, AdapterPresenceBaseline> = watermarkRead.kind === "ok" ? watermarkRead.value.adapters : {};
    if (watermarkRead.kind === "absent") {
      const legacyRead = await readCanaryWatermark(
        db,
        LEGACY_PRICING_DEX_PROMOTION_STATE_KEY,
        (raw) => {
          const total = parseWatermarkEntryStrict(raw.total, observedAt);
          const adapters = parseMapStrict(raw.adapters, (entry) => parseWatermarkEntryStrict(entry, observedAt));
          if (!total || !adapters) return null;
          const rawChecked = integerOrNull(raw.checkedAt);
          const checkedAt = rawChecked != null && rawChecked <= observedAt ? rawChecked : observedAt;
          return { checkedAt, total, adapters };
        },
        signal,
      );
      if (legacyRead.kind === "read-error" || legacyRead.kind === "malformed") {
        return watermarkFailureOutcome(legacyRead, LEGACY_PRICING_DEX_PROMOTION_STATE_KEY, runTimeMetadata(latestRow, observedAt));
      }
      if (legacyRead.kind === "ok") {
        priorTotalEntry = legacyActiveRollingBaseline(legacyRead.value.total, legacyRead.value.checkedAt, true);
        const migratedAdapters: Record<string, AdapterPresenceBaseline> = {};
        for (const [adapter, entry] of Object.entries(legacyRead.value.adapters)) {
          const migrated = legacyActiveAdapterPresence(entry, legacyRead.value.checkedAt);
          if (migrated) migratedAdapters[adapter] = migrated;
        }
        priorAdapters = migratedAdapters;
      }
    }

    const dominant = dominantExclusionReason(currentDex.exclusionReasons);
    const priorTotal = priorDex ? priorDex.promotedAggregate + priorDex.ammTotal : null;

    if (eligibleDexRows === 0) {
      return okResult({
        ...runTimeMetadata(latestRow, observedAt),
        eligibleDexRows: 0,
        currentTotal,
        dominantExclusionReason: dominant,
      });
    }

    const nextAdapters: Record<string, AdapterPresenceBaseline> = { ...priorAdapters };
    // Runs share a DEX generation for an hour, so its clock is the sample identity.
    const currentAt = currentDex.dexGenerationState === "unavailable"
      ? null
      : currentDex.dexGenerationAt ?? latestRow.started_at;
    const priorClock = priorMatch ? priorMatch.dex.dexGenerationAt ?? priorMatch.row.started_at : null;
    const priorAt = priorClock != null && priorClock <= observedAt ? priorClock : null;

    const { baseline: totalBaseline, active: totalActive, next: nextTotalEntry } = evaluateRollingDrop({
      stored: priorTotalEntry,
      current: { at: currentAt, value: currentTotal },
      previous: priorAt != null && priorTotal != null ? { at: priorAt, value: priorTotal } : null,
      breached: (value, baseline) =>
        (baseline >= 5 && value < baseline * 0.5) ||
        (eligibleDexRows != null && eligibleDexRows > 0 && value === 0),
      nowSec: observedAt,
    });

    const issues: string[] = [];
    if (totalActive) {
      issues.push(
        `promoted DEX lanes + priceChecks collapsed (${currentTotal} vs baseline ${totalBaseline})`,
      );
    }

    const adapterYields: Record<string, number> = {};
    for (const adapter of ACTIVE_EXECUTION_ADAPTERS) {
      const curCount = adapterDexCount(currentDex, adapter);
      const prevCount = priorDex ? adapterDexCount(priorDex, adapter) : null;
      adapterYields[adapter] = curCount;
      const evaluated = evaluateAdapterPresence({
        stored: priorAdapters[adapter],
        currentAt,
        curCount,
        priorAt,
        prevCount,
        nowSec: observedAt,
      });
      nextAdapters[adapter] = evaluated.next;
      if (evaluated.active) {
        issues.push(`${adapter} resolved 0 across 2 consecutive hourly generations`);
      }
    }

    const prevStateShape = watermarkRead.kind === "ok"
      ? JSON.stringify({ total: priorTotalEntry ?? null, adapters: priorAdapters })
      : null;
    const nextStateShape = JSON.stringify({ total: nextTotalEntry, adapters: nextAdapters });
    if (nextStateShape !== prevStateShape) {
      await writeCanaryWatermarkJson(
        db,
        PRICING_DEX_PROMOTION_STATE_KEY,
        {
          version: 1,
          checkedAt: observedAt,
          total: nextTotalEntry,
          adapters: nextAdapters,
        },
        signal,
      );
    }

    const finding = {
      ...runTimeMetadata(latestRow, observedAt),
      eligibleDexRows,
      currentTotal,
      priorTotal,
      totalBaseline,
      ...(currentDex.ammCandidateCount != null ? { ammCandidateCount: currentDex.ammCandidateCount } : {}),
      ...(currentDex.ammResolvedCount != null ? { ammResolvedCount: currentDex.ammResolvedCount } : {}),
      adapterYields,
      dominantExclusionReason: dominant,
      exclusionReasons: currentDex.exclusionReasons,
      priorHourlyRunStartedAt: priorHourlyRow?.started_at ?? null,
    };

    if (issues.length > 0) {
      return degradedResult(`${issues.join("; ")} (dominant exclusion: ${dominant})`, finding);
    }
    return okResult(finding);
  } catch (error) {
    return unavailableResult(error);
  }
}

interface ParsedNonNavSourceDepth {
  ge3: number;
  ge2: number;
  exact1: number;
  missing: number;
  agreeingFamiliesGe2: number;
}

function parseNonNavSourceDepth(metadata: Record<string, unknown> | undefined): ParsedNonNavSourceDepth | null {
  const depth = asRecord(metadata?.nonNavSourceDepth);
  if (!depth) return null;
  const ge3 = integerOrNull(depth.ge3);
  const ge2 = integerOrNull(depth.ge2);
  const exact1 = integerOrNull(depth.exact1);
  const missing = integerOrNull(depth.missing);
  const agreeingFamiliesGe2 = integerOrNull(depth.agreeingFamiliesGe2);
  if (ge3 == null || ge2 == null || exact1 == null || missing == null || agreeingFamiliesGe2 == null) {
    return null;
  }
  return { ge3, ge2, exact1, missing, agreeingFamiliesGe2 };
}

const DEPTH_REGRESSION_SERIES = [
  { key: "ge2", label: "≥2 observed", minDropPct: 0.15, minDropCoins: 5 },
  { key: "agreeingFamiliesGe2", label: "≥2 families agree", minDropPct: 0.15, minDropCoins: 5 },
  { key: "ge3", label: "≥3 observed", minDropPct: 0.15, minDropCoins: 3 },
] as const;

type DepthRegime = "weekday" | "weekend";

function sourceDepthRegime(atSec: number): DepthRegime {
  return isMentoMarketClosed(atSec) ? "weekend" : "weekday";
}

/**
 * Zero-fetch regression canary for non-NAV source depth against a persisted
 * weekday/weekend-aware rolling median, frozen while a drop is active, so
 * permanent step-drops never fade and Saturday Mento closures never false-alarm.
 */
async function checkPricingSourceDepthRegression(
  db: D1Database,
  observedAt: number,
  _context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const measurement = await loadStablecoinsMeasurementRows(db, observedAt, signal);
    if (!measurement.ok) return measurement.finding;
    const [latestRow, previousRow] = measurement.rows;
    if (!latestRow) return failedResult("sync-stablecoins-run-unavailable");
    const staleReason = staleRunReason(latestRow, observedAt);
    if (staleReason) return failedResult(staleReason, runTimeMetadata(latestRow, observedAt));

    const currentDepth = parseNonNavSourceDepth(parseObjectMetadata(latestRow.metadata));
    if (!currentDepth) {
      return failedResult("pricing-source-depth-unreported", runTimeMetadata(latestRow, observedAt));
    }

    const regime = sourceDepthRegime(latestRow.started_at);
    const sameRegimePrevious =
      previousRow && sourceDepthRegime(previousRow.started_at) === regime
        ? parseNonNavSourceDepth(parseObjectMetadata(previousRow.metadata))
        : null;

    const watermarkRead = await readCanaryWatermark(
      db,
      PRICING_SOURCE_DEPTH_STATE_KEY,
      (raw) => {
        const regimes = asRecord(raw.regimes);
        if (!regimes) return null;
        const out: Record<string, Record<string, RollingBaseline>> = {};
        for (const [regimeKey, rawMap] of Object.entries(regimes)) {
          const parsedMap = parseRollingBaselineMap(rawMap, observedAt);
          if (!parsedMap) return null;
          out[regimeKey] = parsedMap;
        }
        return out;
      },
      signal,
    );
    if (watermarkRead.kind === "read-error" || watermarkRead.kind === "malformed") {
      return watermarkFailureOutcome(watermarkRead, PRICING_SOURCE_DEPTH_STATE_KEY, runTimeMetadata(latestRow, observedAt));
    }
    let storedRegimes = watermarkRead.kind === "ok" ? watermarkRead.value : {};
    if (watermarkRead.kind === "absent") {
      const legacyRead = await readCanaryWatermark(
        db,
        LEGACY_PRICING_SOURCE_DEPTH_STATE_KEY,
        (raw) => {
          const regimes = asRecord(raw.regimes);
          if (!regimes) return null;
          const out: Record<string, Record<string, WatermarkEntry>> = {};
          for (const [regimeKey, rawMap] of Object.entries(regimes)) {
            const parsedMap = parseMapStrict(rawMap, (entry) => parseWatermarkEntryStrict(entry, observedAt));
            if (!parsedMap) return null;
            out[regimeKey] = parsedMap;
          }
          const rawChecked = integerOrNull(raw.checkedAt);
          const checkedAt = rawChecked != null && rawChecked <= observedAt ? rawChecked : observedAt;
          return { checkedAt, regimes: out };
        },
        signal,
      );
      if (legacyRead.kind === "read-error" || legacyRead.kind === "malformed") {
        return watermarkFailureOutcome(legacyRead, LEGACY_PRICING_SOURCE_DEPTH_STATE_KEY, runTimeMetadata(latestRow, observedAt));
      }
      if (legacyRead.kind === "ok") {
        const migrated: Record<string, Record<string, RollingBaseline>> = {};
        for (const [regimeKey, map] of Object.entries(legacyRead.value.regimes)) {
          const regimeOut: Record<string, RollingBaseline> = {};
          for (const [seriesKey, entry] of Object.entries(map)) {
            const rolling = legacyActiveRollingBaseline(entry, legacyRead.value.checkedAt);
            if (rolling) regimeOut[seriesKey] = rolling;
          }
          if (Object.keys(regimeOut).length > 0) migrated[regimeKey] = regimeOut;
        }
        storedRegimes = migrated;
      }
    }
    const priorRegimeMap = storedRegimes[regime] ?? {};
    const nextRegimeMap: Record<string, RollingBaseline> = { ...priorRegimeMap };

    const issues: string[] = [];
    const baselines: Record<string, number> = {};

    for (const series of DEPTH_REGRESSION_SERIES) {
      const curVal = currentDepth[series.key];
      const { baseline, active, next } = evaluateRollingDrop({
        stored: priorRegimeMap[series.key],
        current: { at: latestRow.started_at, value: curVal },
        previous: previousRow && sameRegimePrevious
          ? { at: previousRow.started_at, value: sameRegimePrevious[series.key] }
          : null,
        breached: (value, level) =>
          level > 0 && level - value >= series.minDropCoins && (level - value) / level >= series.minDropPct,
        nowSec: observedAt,
      });
      baselines[series.key] = baseline;
      nextRegimeMap[series.key] = next;

      if (active) {
        const dropCoins = baseline - curVal;
        const dropPct = ((dropCoins / baseline) * 100).toFixed(1);
        issues.push(`${series.label} dropped ${baseline} -> ${curVal} (-${dropCoins}, -${dropPct}%) [${regime}]`);
      }
    }

    if (watermarkRead.kind !== "ok" || JSON.stringify(nextRegimeMap) !== JSON.stringify(priorRegimeMap)) {
      await writeCanaryWatermarkJson(
        db,
        PRICING_SOURCE_DEPTH_STATE_KEY,
        {
          version: 1,
          checkedAt: observedAt,
          regimes: {
            ...storedRegimes,
            [regime]: nextRegimeMap,
          },
        },
        signal,
      );
    }

    const finding = {
      ...runTimeMetadata(latestRow, observedAt),
      regime,
      current: currentDepth,
      baselines,
      sameRegimeBaselineAvailable: sameRegimePrevious != null,
    };

    if (issues.length > 0) {
      return degradedResult(issues.join("; "), finding);
    }
    return okResult(finding);
  } catch (error) {
    return unavailableResult(error);
  }
}

export const PRICING_CANARY_CHECKS: readonly CanaryCheckDefinition[] = [
  {
    checkId: "stablecoins-active-price-coverage",
    label: "Stablecoins active price coverage",
    description: "The latest sync-stablecoins run reports a non-empty priced active cohort and keeps unpriced active assets below the shared 5% breadth share.",
    run: checkStablecoinsActivePriceCoverage,
  },
  {
    checkId: "depeg-observation-coverage",
    label: "Depeg observation coverage",
    description: "The latest sync-stablecoins run reports a depeg observation census whose unacknowledged unavailable cohort did not grow against the previous generation.",
    run: checkDepegObservationCoverage,
  },
  {
    checkId: "pricing-provider-zero-yield",
    label: "Pricing provider yield",
    description: "Enabled core pricing providers resolve quotes and maintain configured pair coverage across published generations.",
    run: checkPricingProviderZeroYield,
  },
  {
    checkId: "pricing-dex-promotion-yield",
    label: "DEX promotion & check yield",
    description: "Promoted DEX lanes and active execution-check adapters stay populated across consecutive hourly generations when eligible DEX pools exist.",
    run: checkPricingDexPromotionYield,
  },
  {
    checkId: "pricing-source-depth-regression",
    label: "Non-NAV price source depth",
    description: "Non-NAV source depth and family agreement stay within regression budgets relative to the weekday/weekend rolling median of recent healthy runs.",
    run: checkPricingSourceDepthRegression,
  },
] as const;
