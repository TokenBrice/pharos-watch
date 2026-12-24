import { z } from "zod";
import {
  CORE_STABLECOIN_AGGREGATE_UNIVERSE,
  CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1,
  CoreStablecoinAggregateUniverseSchema,
  type CoreStablecoinAggregateUniverse,
} from "@shared/lib/stablecoins/aggregate-universe";
import type { StablecoinChartPoint } from "@shared/types/supply";
import { parseJson } from "./json-parse";

/**
 * Continuity budgets for the published stablecoin chart history. The producer
 * samples daily/weekly/monthly points, so a healthy publication only adds a
 * point and moves the oldest boundary by one sampling interval (30 days in the
 * oldest tier). The bands are wide enough for sampling-boundary drift and FX
 * repairs while catching a truncated history or a lost currency series.
 */
export const STABLECOIN_CHART_CONTINUITY_THRESHOLDS = {
  /** New publications below this share of the previous point count are truncated. */
  minPointShare: 0.8,
  /** Tolerated forward movement of the oldest point beyond the 30-day sampling tier. */
  maxOldestDateAdvanceSec: 45 * 24 * 3600,
  perBucketRatioFloor: 0.5,
  perBucketRatioCeiling: 2,
} as const;

const REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE = 0.02;

export interface ReviewedChartBucketRebaseline {
  bucket: string;
  previousUsd: number;
  baselineUsd: number;
  /**
   * Optional reviewed bounds for historical dates in `(baselineDate, throughDate]`
   * that preceded `reviewedAt` inside the same step (e.g. a multi-day ramp).
   * When omitted, rejected historical observations must satisfy `withinReviewTolerance(value, baselineUsd)`.
   */
  intervalRangeUsd?: {
    fromDate: number;
    throughDate: number;
    minUsd: number;
    maxUsd: number;
  };
  reviewedAt: number;
  expiresAt: number;
  evidenceUrls: readonly `https://${string}`[];
  reason: string;
}

export const REVIEWED_CHART_BUCKET_REBASELINES: readonly ReviewedChartBucketRebaseline[] = [
  {
    bucket: "peggedCAD",
    previousUsd: 7_565_234,
    baselineUsd: 22_023_779.99,
    intervalRangeUsd: {
      fromDate: Date.UTC(2026, 11, 9) / 1000,
      throughDate: Date.UTC(2026, 11, 12, 23, 59, 59) / 1000,
      minUsd: 20_363_646,
      maxUsd: 22_464_256,
    },
    reviewedAt: Date.UTC(2026, 11, 12, 3, 2) / 1000,
    expiresAt: Date.UTC(2026, 11, 19, 3, 2) / 1000,
    evidenceUrls: [
      "https://stablecoins.llama.fi/stablecoin/387",
      "https://stablecoins.llama.fi/stablecoincharts/all",
      "https://tetradg.com/supported-blockchains/",
      "https://explore.tempo.xyz/address/0x20c000000000000000000000d65b4808c85dbb81?tab=token",
    ],
    reason: "DefiLlama added Tempo and Solana to CAD Digital (387) on Dec 9. Tempo totalSupply() at block 53418929 matched 23,659,873.48 CADD on Dec 12. The five CAD list rows sum to $22,023,779.99 vs the Dec 8 accepted $7,565,234.",
  },
  {
    bucket: "peggedMYR",
    previousUsd: 2_987_785.98,
    baselineUsd: 1_471_304.97,
    reviewedAt: Date.UTC(2026, 11, 18, 7, 10) / 1000,
    expiresAt: Date.UTC(2027, 0, 1, 7, 10) / 1000,
    evidenceUrls: [
      "https://stablecoins.llama.fi/stablecoin/512",
      "https://stablecoins.llama.fi/stablecoincharts/all",
    ],
    reason: "Reviewed 2026-12-18 07:10 UTC. DefiLlama began charting MYRC (id 512, matching contract arbitrum:0x3ed03e95dd894235090b3d4a49e0c3239edce59e) on 2026-12-17, causing Pharos's unlinked supplemental overlay ($1,516,496) to double-count it ($2,987,785.98). Date-fencing myrc-blox at 2026-12-17 restores the DefiLlama total ($1,471,304.97, 0.492x).",
  },
  {
    bucket: "peggedNGN",
    previousUsd: 4_498_370.90,
    baselineUsd: 1_873_097.62,
    reviewedAt: Date.UTC(2026, 11, 18, 7, 10) / 1000,
    expiresAt: Date.UTC(2027, 0, 1, 7, 10) / 1000,
    evidenceUrls: [
      "https://stablecoins.llama.fi/stablecoin/509",
      "https://stablecoins.llama.fi/stablecoincharts/all",
    ],
    reason: "Reviewed 2026-12-18 07:10 UTC. DefiLlama began charting cNGN (id 509, matching contract bsc:0xa8aea66b361a8d53e8865c62d142167af28af058 across all 7 tracked chains) on 2026-12-17, causing Pharos's unlinked supplemental overlay ($2,625,246) to double-count it ($4,498,370.90). Date-fencing cngn-compliant-naira at 2026-12-17 restores the DefiLlama total ($1,873,097.62, 0.416x).",
  },
];

/** Sibling cache key tracking the published aggregate perimeter identity for `stablecoin-charts`. */
export const STABLECOIN_CHARTS_PERIMETER_CACHE_KEY = "stablecoin-charts:perimeter" as const;

// A provider replay can still contain the rejected dates after the latest
// bucket recovers. Keep only the accepted evidence and the affected interval.
const ChartBucketQuarantinesSchema = z.array(z.object({
  bucket: z.string().min(1).refine((bucket) => bucket !== "peggedUSD"),
  previous: z.number().positive(),
  baselineDate: z.number().int().positive(),
  throughDate: z.number().int().positive(),
}).refine(({ baselineDate, throughDate }) => baselineDate <= throughDate));
type ChartBucketQuarantine = z.infer<typeof ChartBucketQuarantinesSchema>[number];

export interface StablecoinChartsPerimeterRecord {
  quarantines?: ChartBucketQuarantine[];
  universe: CoreStablecoinAggregateUniverse;
  cutoverDate: string;
  acceptedFromUniverse?: CoreStablecoinAggregateUniverse;
  acceptedAt?: number;
}

export function isPlannedChartPerimeterCutover(
  previousUniverse: CoreStablecoinAggregateUniverse | null | undefined,
  nextUniverse: CoreStablecoinAggregateUniverse | null | undefined,
): boolean {
  return previousUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1
    && nextUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE;
}

function isChartPerimeterUniverseRegression(
  previousUniverse: CoreStablecoinAggregateUniverse | null | undefined,
  nextUniverse: CoreStablecoinAggregateUniverse | null | undefined,
): boolean {
  return previousUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE
    && nextUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1;
}

export function parseStablecoinChartsPerimeterRecord(raw: string): StablecoinChartsPerimeterRecord | null {
  const parsed = parseJson(raw);
  if (!parsed.ok || parsed.value == null || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return null;
  }
  const value = parsed.value as Record<string, unknown>;
  const universe = CoreStablecoinAggregateUniverseSchema.safeParse(value.universe);
  if (!universe.success || typeof value.cutoverDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.cutoverDate)) {
    return null;
  }
  const acceptedFrom = value.acceptedFromUniverse === undefined
    ? null
    : CoreStablecoinAggregateUniverseSchema.safeParse(value.acceptedFromUniverse);
  if (acceptedFrom && (!acceptedFrom.success || !isPlannedChartPerimeterCutover(acceptedFrom.data, universe.data))) {
    return null;
  }
  if (value.acceptedAt !== undefined && (typeof value.acceptedAt !== "number" || !Number.isFinite(value.acceptedAt) || value.acceptedAt <= 0)) {
    return null;
  }
  const quarantines = ChartBucketQuarantinesSchema.optional().safeParse(value.quarantines);
  if (!quarantines.success) return null;
  return {
    ...(quarantines.data ? { quarantines: quarantines.data } : {}),
    universe: universe.data,
    cutoverDate: value.cutoverDate,
    ...(acceptedFrom?.success ? { acceptedFromUniverse: acceptedFrom.data } : {}),
    ...(typeof value.acceptedAt === "number" ? { acceptedAt: value.acceptedAt } : {}),
  };
}

export type ChartContinuityCode =
  | "point-count-collapse"
  | "history-start-truncated"
  | "history-end-truncated"
  | "bucket-missing"
  | "bucket-value-drift"
  | "perimeter-universe-regression";

export interface ChartContinuityFinding {
  code: ChartContinuityCode;
  previous: number;
  next: number;
  bucket?: string;
  /** Date of the bucket's last accepted observation (the comparison baseline). */
  baselineDate?: number;
}

export interface ChartContinuityOptions {
  quarantines?: readonly ChartBucketQuarantine[];
  previousUniverse?: CoreStablecoinAggregateUniverse | null;
  nextUniverse?: CoreStablecoinAggregateUniverse | null;
  nowSec?: number;
  rebaselines?: readonly ReviewedChartBucketRebaseline[];
}

export interface ChartContinuityAssessment {
  blockingFindings: ChartContinuityFinding[];
  acceptedCutoverFindings: ChartContinuityFinding[];
  acceptedRebaselineFindings: ChartContinuityFinding[];
  /** Unreviewed non-USD drift: withheld per bucket while the rest of the chart publishes (R8). */
  quarantinedFindings: ChartContinuityFinding[];
}

function latestPoint(points: readonly StablecoinChartPoint[]): StablecoinChartPoint | null {
  let latest: StablecoinChartPoint | null = null;
  for (const point of points) {
    if (latest == null || point.date > latest.date) latest = point;
  }
  return latest;
}

/**
 * The last positive observation per bucket of the previous latest point. A
 * withheld (null) latest value falls back to its last accepted observation,
 * so a quarantine persists until upstream returns to the band or a reviewed
 * re-baseline matches it.
 */
function previousBucketBaselines(
  previous: readonly StablecoinChartPoint[],
  previousLatest: StablecoinChartPoint,
  quarantines: readonly ChartBucketQuarantine[] = [],
): [string, number, number][] {
  const isPositive = (value: number | null | undefined): value is number =>
    value != null && Number.isFinite(value) && value > 0;
  const byDateDesc = [...previous].sort((a, b) => b.date - a.date);
  return Object.entries(previousLatest.totalCirculatingUSD).flatMap(([bucket, value]): [string, number, number][] => {
    if (isPositive(value)) return [[bucket, value, previousLatest.date]];
    if (value !== null) return [];
    // The sampler may have dropped the original observation during quarantine.
    const held = quarantines.find((q) => q.bucket === bucket && q.throughDate === previousLatest.date);
    if (held) return [[bucket, held.previous, held.baselineDate]];
    for (const point of byDateDesc) {
      const accepted = point.totalCirculatingUSD[bucket];
      if (isPositive(accepted)) return [[bucket, accepted, point.date]];
    }
    return [];
  });
}

function outsideChartBand(value: number, previous: number): boolean {
  const ratio = value / previous;
  return ratio < STABLECOIN_CHART_CONTINUITY_THRESHOLDS.perBucketRatioFloor
    || ratio > STABLECOIN_CHART_CONTINUITY_THRESHOLDS.perBucketRatioCeiling;
}

function withinReviewTolerance(value: number, reviewed: number): boolean {
  return value >= reviewed * (1 - REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE)
    && value <= reviewed * (1 + REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE);
}

const QUARANTINE_INTERVAL_DAILY_STEP_SEC = 24 * 3600;

function withinReviewedIntervalEvidence(
  date: number,
  value: number,
  review: ReviewedChartBucketRebaseline,
): boolean {
  if (withinReviewTolerance(value, review.baselineUsd)) return true;
  const range = review.intervalRangeUsd;
  return range != null
    && date >= range.fromDate
    && date <= range.throughDate
    && value >= range.minUsd
    && value <= range.maxUsd;
}

/**
 * A review vouches only for its own step: every daily slot across
 * `(baselineDate, throughDate]` must be continuously observed (no missing or
 * null interior/endpoint dates) and every rejected observation must sit within
 * the review's admitted tolerance (`REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE`)
 * or its explicitly reviewed historical ramp bounds (`intervalRangeUsd`).
 * An unrelated excursion or uncovered date keeps the quarantine intact.
 */
function rejectedIntervalAtReviewedLevel(
  points: readonly StablecoinChartPoint[],
  held: ChartBucketQuarantine,
  review: ReviewedChartBucketRebaseline,
): boolean {
  const intervalPoints = points
    .filter((point) => point.date > held.baselineDate && point.date <= held.throughDate)
    .sort((a, b) => a.date - b.date);
  if (intervalPoints.length === 0) return false;
  let previousCoveredDate = held.baselineDate;
  let verifiedRejectedPoint = false;
  for (const point of intervalPoints) {
    if (point.date - previousCoveredDate > QUARANTINE_INTERVAL_DAILY_STEP_SEC) return false;
    const value = point.totalCirculatingUSD[held.bucket];
    if (value == null) return false;
    previousCoveredDate = point.date;
    if (!outsideChartBand(value, held.previous)) continue;
    if (!withinReviewedIntervalEvidence(point.date, value, review)) return false;
    verifiedRejectedPoint = true;
  }
  return previousCoveredDate === held.throughDate && verifiedRejectedPoint;
}

/**
 * Keep active baselines and historical rejection intervals across sampling gaps.
 * A recovered interval whose accepted value a later review re-baselined from is
 * released while the bucket holds the reviewed level and the interval's rejected
 * observations are that reviewed step: the review vouches for the step, so its
 * dates publish provider values.
 */
export function chartQuarantinesForPublication(
  prior: readonly ChartBucketQuarantine[],
  findings: readonly ChartContinuityFinding[],
  points: readonly StablecoinChartPoint[],
  previousLatestDate: number,
  rebaselines: readonly ReviewedChartBucketRebaseline[] = REVIEWED_CHART_BUCKET_REBASELINES,
): ChartBucketQuarantine[] {
  const latest = latestPoint(points);
  if (!latest) return [];
  const quarantines = findings.flatMap(({ bucket, previous, baselineDate }) =>
    bucket != null && baselineDate != null ? [{ bucket, previous, baselineDate, throughDate: latest.date }] : []);
  for (const held of prior) {
    if (quarantines.some((q) => q.bucket === held.bucket && q.baselineDate === held.baselineDate)) continue;
    if (held.throughDate === previousLatestDate && latest.totalCirculatingUSD[held.bucket] === null) {
      quarantines.push({ ...held, throughDate: latest.date });
      continue;
    }
    const value = latest.totalCirculatingUSD[held.bucket];
    if (value != null && rebaselines.some((review) => review.bucket === held.bucket
      && review.reviewedAt >= held.baselineDate && withinReviewTolerance(held.previous, review.previousUsd)
      && !outsideChartBand(value, review.baselineUsd)
      && rejectedIntervalAtReviewedLevel(points, held, review))) continue;
    // Recovery admits the latest observation, even on a same-date revision.
    // An absent sample says nothing about the rest of the rejected interval.
    const throughDate = Math.min(held.throughDate, latest.date - 1);
    if (throughDate >= held.baselineDate) quarantines.push({ ...held, throughDate });
  }
  return quarantines;
}

/** Preserve accepted evidence only at its exact date. Later rejected observations stay unavailable. */
export function withholdQuarantinedChartBuckets(
  points: StablecoinChartPoint[],
  findings: readonly (ChartContinuityFinding | ChartBucketQuarantine)[],
): StablecoinChartPoint[] {
  if (findings.length === 0) return points;
  const latestDate = latestPoint(points)?.date;
  return points.map((point) => {
    let buckets: Record<string, number | null> | undefined;
    for (const finding of findings) {
      const { bucket, baselineDate, previous } = finding;
      if (bucket == null || baselineDate == null || point.date < baselineDate) continue;
      const value = point.totalCirculatingUSD[bucket];
      if (value == null) continue;
      const throughDate = "throughDate" in finding ? finding.throughDate : latestDate;
      if (throughDate == null || point.date > throughDate) continue;
      if (throughDate !== latestDate && !outsideChartBand(value, previous)) continue;
      buckets ??= { ...point.totalCirculatingUSD };
      buckets[bucket] = point.date === baselineDate ? previous : null;
    }
    return buckets ? { ...point, totalCirculatingUSD: buckets } : point;
  });
}

/**
 * Compare a candidate publication with the previously published payload.
 * A forward `core-stablecoins-v1` -> `core-stablecoins-v2` cutover accepts
 * finite non-negative non-USD bucket-value drift and non-USD bucket removals
 * once. A dated re-baseline can accept a specific non-USD value change within
 * `core-stablecoins-v2` when the latest date and previously positive buckets
 * are preserved. Other non-USD drift is quarantined per bucket. Truncation,
 * point-count collapse, invalid bucket values, bucket disappearance,
 * `peggedUSD` drift, and backward `v2` -> `v1` universe regressions always
 * remain blocking.
 */
export function assessStablecoinChartContinuityWithCutover(
  previous: readonly StablecoinChartPoint[],
  next: readonly StablecoinChartPoint[],
  options: ChartContinuityOptions = {},
): ChartContinuityAssessment {
  const assessment: ChartContinuityAssessment = {
    blockingFindings: [],
    acceptedCutoverFindings: [],
    acceptedRebaselineFindings: [],
    quarantinedFindings: [],
  };
  const { blockingFindings, acceptedCutoverFindings, acceptedRebaselineFindings, quarantinedFindings } = assessment;
  if (previous.length === 0) return assessment;
  if (next.length === 0) {
    blockingFindings.push({ code: "point-count-collapse", previous: previous.length, next: 0 });
    return assessment;
  }
  if (next.length < previous.length * STABLECOIN_CHART_CONTINUITY_THRESHOLDS.minPointShare) {
    blockingFindings.push({ code: "point-count-collapse", previous: previous.length, next: next.length });
  }

  const previousOldest = Math.min(...previous.map((point) => point.date));
  const nextOldest = Math.min(...next.map((point) => point.date));
  if (nextOldest - previousOldest > STABLECOIN_CHART_CONTINUITY_THRESHOLDS.maxOldestDateAdvanceSec) {
    blockingFindings.push({ code: "history-start-truncated", previous: previousOldest, next: nextOldest });
  }

  if (isChartPerimeterUniverseRegression(options.previousUniverse, options.nextUniverse)) {
    blockingFindings.push({ code: "perimeter-universe-regression", previous: 2, next: 1 });
  }

  const isPlannedCutover = isPlannedChartPerimeterCutover(options.previousUniverse, options.nextUniverse);
  const isCurrentPerimeter = options.previousUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE
    && options.nextUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE;
  const { nowSec = Math.floor(Date.now() / 1000), rebaselines = REVIEWED_CHART_BUCKET_REBASELINES } = options;

  const previousLatest = latestPoint(previous);
  const nextLatest = latestPoint(next);
  if (previousLatest && nextLatest) {
    if (nextLatest.date < previousLatest.date) {
      blockingFindings.push({ code: "history-end-truncated", previous: previousLatest.date, next: nextLatest.date });
    }
    const previousPositiveBuckets = previousBucketBaselines(previous, previousLatest, options.quarantines);
    const nextBuckets = nextLatest.totalCirculatingUSD;
    const canRebaseline = isCurrentPerimeter
      && nextLatest.date >= previousLatest.date
      && previousPositiveBuckets.every(([bucket]) => {
        const value = nextBuckets[bucket];
        return value != null && Number.isFinite(value) && value >= 0;
      });

    for (const [bucket, previousValue, baselineDate] of previousPositiveBuckets) {
      const nextValue = nextBuckets[bucket];
      if (nextValue === undefined || (nextValue === null && bucket === "peggedUSD")) {
        const finding: ChartContinuityFinding = { code: "bucket-missing", previous: 1, next: 0, bucket };
        if (isPlannedCutover && bucket !== "peggedUSD") {
          acceptedCutoverFindings.push(finding);
        } else {
          blockingFindings.push(finding);
        }
        continue;
      }
      if (nextValue == null) continue;
      if (!Number.isFinite(nextValue) || nextValue < 0) {
        blockingFindings.push({ code: "bucket-value-drift", previous: previousValue, next: nextValue, bucket });
        continue;
      }
      if (outsideChartBand(nextValue, previousValue)) {
        const finding: ChartContinuityFinding = { code: "bucket-value-drift", previous: previousValue, next: nextValue, bucket };
        if (isPlannedCutover && bucket !== "peggedUSD") {
          acceptedCutoverFindings.push(finding);
        } else if (canRebaseline && bucket !== "peggedUSD" && rebaselines.some((review) =>
          review.bucket === bucket
          && nowSec >= review.reviewedAt
          && nowSec < review.expiresAt
          && withinReviewTolerance(previousValue, review.previousUsd)
          && review.baselineUsd > 0
          && withinReviewTolerance(nextValue, review.baselineUsd)
        )) {
          acceptedRebaselineFindings.push(finding);
        } else if (bucket !== "peggedUSD") {
          quarantinedFindings.push({ ...finding, baselineDate });
        } else {
          blockingFindings.push(finding);
        }
      }
    }
  }
  return assessment;
}
