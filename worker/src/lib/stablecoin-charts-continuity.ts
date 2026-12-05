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
  reviewedAt: number;
  expiresAt: number;
  evidenceUrls: readonly `https://${string}`[];
  reason: string;
}

export const REVIEWED_CHART_BUCKET_REBASELINES: readonly ReviewedChartBucketRebaseline[] = [
  {
    bucket: "peggedCAD",
    previousUsd: 16_042_762.22,
    baselineUsd: 7_791_627.45,
    reviewedAt: Date.UTC(2026, 11, 5, 16, 1) / 1000,
    expiresAt: Date.UTC(2026, 11, 19, 16, 1) / 1000,
    evidenceUrls: [
      "https://stablecoins.llama.fi/stablecoin/387",
      "https://stablecoins.llama.fi/stablecoincharts/all",
      "https://basescan.org/token/0x16f93ebc5320c89efc8701577efe49d14a276a06",
      "https://etherscan.io/token/0x16f93ebc5320c89efc8701577efe49d14a276a06",
    ],
    reason: "CAD Digital (CADD, DefiLlama 387) supply fell from 17.93M to 6.24M CADD: totalSupply() reads 5,301,105.03 at Base block 66480549 and 942,038.10 at Ethereum block 26565035, matching the list. peggedCAD fell from $16,042,762.22 (2026-12-04) to $7,791,627.45 (2026-12-05).",
  },
];

/** Sibling cache key tracking the published aggregate perimeter identity for `stablecoin-charts`. */
export const STABLECOIN_CHARTS_PERIMETER_CACHE_KEY = "stablecoin-charts:perimeter" as const;

export interface StablecoinChartsPerimeterRecord {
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
  return {
    universe: universe.data,
    cutoverDate: value.cutoverDate,
    ...(acceptedFrom?.success ? { acceptedFromUniverse: acceptedFrom.data } : {}),
    ...(typeof value.acceptedAt === "number" ? { acceptedAt: value.acceptedAt } : {}),
  };
}

export type ChartContinuityCode =
  | "point-count-collapse"
  | "history-start-truncated"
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
): [string, number, number][] {
  const isPositive = (value: number | null | undefined): value is number =>
    value != null && Number.isFinite(value) && value > 0;
  const byDateDesc = [...previous].sort((a, b) => b.date - a.date);
  return Object.entries(previousLatest.totalCirculatingUSD).flatMap(([bucket, value]): [string, number, number][] => {
    if (isPositive(value)) return [[bucket, value, previousLatest.date]];
    if (value !== null) return [];
    for (const point of byDateDesc) {
      const accepted = point.totalCirculatingUSD[bucket];
      if (isPositive(accepted)) return [[bucket, accepted, point.date]];
    }
    return [];
  });
}

/**
 * R1/R8: publish each quarantined bucket as unavailable (null) after its last
 * accepted observation, never as a carried value, so aggregates over that
 * point inherit unavailability while every other bucket stays fresh.
 */
export function withholdQuarantinedChartBuckets(
  points: StablecoinChartPoint[],
  findings: readonly ChartContinuityFinding[],
): StablecoinChartPoint[] {
  if (findings.length === 0) return points;
  return points.map((point) => {
    const withheld = findings.filter(({ bucket, baselineDate }) =>
      bucket != null && baselineDate != null && point.date > baselineDate && bucket in point.totalCirculatingUSD);
    if (withheld.length === 0) return point;
    const nextBuckets: Record<string, number | null> = { ...point.totalCirculatingUSD };
    for (const { bucket } of withheld) {
      if (bucket != null) nextBuckets[bucket] = null;
    }
    return { ...point, totalCirculatingUSD: nextBuckets };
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
    const previousPositiveBuckets = previousBucketBaselines(previous, previousLatest);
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
      const ratio = nextValue / previousValue;
      if (ratio < STABLECOIN_CHART_CONTINUITY_THRESHOLDS.perBucketRatioFloor
        || ratio > STABLECOIN_CHART_CONTINUITY_THRESHOLDS.perBucketRatioCeiling) {
        const finding: ChartContinuityFinding = { code: "bucket-value-drift", previous: previousValue, next: nextValue, bucket };
        if (isPlannedCutover && bucket !== "peggedUSD") {
          acceptedCutoverFindings.push(finding);
        } else if (canRebaseline && bucket !== "peggedUSD" && rebaselines.some((review) =>
          review.bucket === bucket
          && nowSec >= review.reviewedAt
          && nowSec < review.expiresAt
          && previousValue >= review.previousUsd * (1 - REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE)
          && previousValue <= review.previousUsd * (1 + REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE)
          && review.baselineUsd > 0
          && nextValue >= review.baselineUsd * (1 - REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE)
          && nextValue <= review.baselineUsd * (1 + REVIEWED_CHART_BUCKET_REBASELINE_TOLERANCE)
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
