import { STATUS_YIELD_DATA_COVERAGE_WATCH } from "@shared/lib/status-thresholds";
import {
  evaluateRollingDrop,
  parseRollingBaselineMap,
  type RollingBaseline,
} from "../lib/canary-checks-pricing";
import { runWithOverloadRetry } from "../lib/d1-overload-retry";
import { getCache, setCache } from "../lib/db-cache";
import { logWorkerEventArgs } from "../lib/structured-log";
import type { CronSentinelFreshnessRuleId } from "./cron-sentinel-rules";

/**
 * Operator conditions for producers whose "ok" run can still publish a
 * collapsed cohort. They share the freshness watchdog's transition, cooldown
 * and recovery machinery but live in their own section so a failed evidence
 * read keeps only these conditions pending, not every producer clock.
 */
export interface DexYieldWatchCondition {
  section: "producer-quality";
  /** Doubles as the freshness sentinel rule id when active. */
  id: Extract<CronSentinelFreshnessRuleId,
    "yield-data-coverage" | "yield-supplemental-family-degraded" | "measured-execution-chain-coverage">;
  label?: string;
  active: boolean;
  unknown?: boolean;
}

export interface DexYieldWatchResult {
  conditions: DexYieldWatchCondition[];
}

const YIELD_COVERAGE_STATE_KEY = "operator-watch:yield-data-coverage:v2";
const LEGACY_YIELD_COVERAGE_STATE_KEY = "operator-watch:yield-data-coverage:v1";
const MAX_LABEL_ITEMS = 3;

interface YieldCoverageState {
  /** Yield methodology the samples were published under; null until a run reports one. */
  methodologyVersion: string | null;
  series: Record<string, RollingBaseline>;
}

interface YieldCoverageRow {
  started_at: number;
  methodology_version: string | null;
  published_ranking_count: number | null;
  published_tracked_count: number | null;
  published_opportunity_count: number | null;
  quality_reasons: string | null;
  metadata_valid: number | null;
}

const YIELD_COVERAGE_SERIES = [
  { key: "rankings", label: "rankings", column: "published_ranking_count" },
  { key: "tracked", label: "yield-bearing", column: "published_tracked_count" },
  { key: "opportunity", label: "opportunity", column: "published_opportunity_count" },
] as const;

function parseYieldCoverageState(raw: string | null | undefined, nowSec: number): YieldCoverageState | null {
  if (raw == null) return { methodologyVersion: null, series: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const methodologyVersion = record.methodologyVersion ?? null;
    const series = parseRollingBaselineMap(record.series, nowSec);
    if (record.version !== 1 || series == null) return null;
    if (methodologyVersion !== null && typeof methodologyVersion !== "string") return null;
    return { methodologyVersion, series };
  } catch {
    return null;
  }
}

function parseLegacyActiveYieldCoverageState(
  raw: string | null | undefined,
  nowSec: number,
): YieldCoverageState | null {
  if (raw == null) return { methodologyVersion: null, series: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || record.series == null || typeof record.series !== "object" || Array.isArray(record.series)) {
      return null;
    }
    const rawCheckedAt = typeof record.checkedAt === "number" && Number.isSafeInteger(record.checkedAt) && record.checkedAt >= 0
      ? record.checkedAt
      : nowSec;
    const checkedAt = Math.min(rawCheckedAt, nowSec);
    const series: Record<string, RollingBaseline> = {};
    for (const [key, value] of Object.entries(record.series as Record<string, unknown>)) {
      if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
      const entry = value as Record<string, unknown>;
      if (typeof entry.baseline !== "number" || !Number.isFinite(entry.baseline) || entry.baseline < 0) return null;
      if (typeof entry.active !== "boolean") return null;
      if (entry.active && entry.baseline > 0) {
        series[key] = { samples: [{ at: checkedAt, value: Math.round(entry.baseline) }], active: true };
      }
    }
    return { methodologyVersion: null, series };
  } catch {
    return null;
  }
}

function buildYieldCoverageState(state: YieldCoverageState, checkedAt: number): string {
  return JSON.stringify({ version: 1, checkedAt, ...state });
}

/** A run that reports no version proves no change, so only two different known versions disagree. */
function isMethodologyChange(left: string | null, right: string | null): boolean {
  return left != null && right != null && left !== right;
}

function parseQualityReasons(value: string | null): string[] | null {
  if (value == null) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every((reason) => typeof reason === "string")
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function toCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function toMethodologyVersion(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function boundedLabels(labels: readonly string[]): string {
  if (labels.length <= MAX_LABEL_ITEMS) return labels.join(", ");
  return `${labels.slice(0, MAX_LABEL_ITEMS).join(", ")} +${labels.length - MAX_LABEL_ITEMS} more`;
}

/**
 * Two consecutive published generations below the seven-day median of healthy
 * ones, one per six-hour bucket. The window is frozen while a loss is active,
 * which keeps a lasting step loss reported instead of silently becoming the next
 * comparison level; recovery requires the latest generation back inside the
 * budget. A new yield methodology redefines the cohort, so its counts start a
 * new window.
 */
export async function loadYieldDataCoverageWatch(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<DexYieldWatchResult> {
  const unknownCoverage = (): DexYieldWatchCondition => ({
    section: "producer-quality",
    id: "yield-data-coverage",
    active: false,
    unknown: true,
  });
  const unknownFamilies = (): DexYieldWatchCondition => ({
    section: "producer-quality",
    id: "yield-supplemental-family-degraded",
    active: false,
    unknown: true,
  });

  let rows: YieldCoverageRow[];
  let stateRow: { value: string; updatedAt: number } | null;
  try {
    [rows, stateRow] = await Promise.all([
      runWithOverloadRetry(
        () =>
          db
            .prepare(
              `SELECT started_at,
                      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.methodologyVersion') END AS methodology_version,
                      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.sourceCoverage.publishedRankingCount') END AS published_ranking_count,
                      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.sourceCoverage.publishedYieldBearingCount') END AS published_tracked_count,
                      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.sourceCoverage.publishedOpportunityCount') END AS published_opportunity_count,
                      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.quality.reasons') END AS quality_reasons,
                      CASE WHEN json_valid(metadata) THEN 1 ELSE 0 END AS metadata_valid
                 FROM cron_runs
                WHERE job = 'sync-yield-data' AND status = 'ok'
                ORDER BY started_at DESC, id DESC
                LIMIT 2`,
            )
            .all<YieldCoverageRow>(),
        3,
        signal,
      ).then((result) => result.results ?? []),
      getCache(db, YIELD_COVERAGE_STATE_KEY, signal),
    ]);
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[operator-watch] Yield coverage evidence unavailable", error);
    return { conditions: [unknownCoverage(), unknownFamilies()] };
  }

  const latest = rows[0] ?? null;
  const previous = rows[1] ?? null;
  // A future-dated producer clock proves neither health nor recovery: hold prior state.
  if (latest != null && (!Number.isSafeInteger(latest.started_at) || latest.started_at > nowSec)) {
    return { conditions: [unknownCoverage(), unknownFamilies()] };
  }
  let state = parseYieldCoverageState(stateRow?.value, nowSec);
  const seededFromLegacy = stateRow == null;
  if (seededFromLegacy) {
    try {
      const legacyRow = await getCache(db, LEGACY_YIELD_COVERAGE_STATE_KEY, signal);
      state = parseLegacyActiveYieldCoverageState(legacyRow?.value, nowSec);
    } catch (error) {
      logWorkerEventArgs("handler", "warn", "[operator-watch] Legacy yield coverage baseline unavailable", error);
      state = null;
    }
  }
  const familyReasons = latest ? parseQualityReasons(latest.quality_reasons) : [];
  const degradedFamilies = (familyReasons ?? [])
    .filter((reason) => reason.startsWith("yield-supplemental:family-degraded:"))
    .map((reason) => reason.slice("yield-supplemental:family-degraded:".length));
  const familyCondition: DexYieldWatchCondition =
    latest == null || latest.metadata_valid !== 1 || familyReasons == null
      ? unknownFamilies()
      : {
          section: "producer-quality",
          id: "yield-supplemental-family-degraded",
          label: degradedFamilies.length > 0
            ? `sync-yield-data yield-supplemental ${boundedLabels(degradedFamilies)}`
            : undefined,
          active: degradedFamilies.length > 0,
        };

  if (latest == null || state == null) {
    return { conditions: [unknownCoverage(), familyCondition] };
  }

  const latestVersion = toMethodologyVersion(latest.methodology_version);
  const priorSeries = isMethodologyChange(state.methodologyVersion, latestVersion) ? {} : state.series;
  const comparablePrevious = previous
    && Number.isSafeInteger(previous.started_at)
    && previous.started_at <= nowSec
    && !isMethodologyChange(toMethodologyVersion(previous.methodology_version), latestVersion)
    ? previous
    : null;
  const nextState: YieldCoverageState = {
    methodologyVersion: latestVersion ?? state.methodologyVersion,
    series: { ...priorSeries },
  };
  const activeSeries: string[] = [];
  let unknownSeries = false;
  for (const series of YIELD_COVERAGE_SERIES) {
    const latestCount = toCount(latest[series.column]);
    const previousCount = toCount(comparablePrevious?.[series.column]);
    if (latestCount == null) {
      unknownSeries = true;
      continue;
    }
    const { baseline, active, next } = evaluateRollingDrop({
      stored: priorSeries[series.key],
      current: { at: latest.started_at, value: latestCount },
      previous: comparablePrevious && previousCount != null
        ? { at: comparablePrevious.started_at, value: previousCount }
        : null,
      breached: (value, level) =>
        level >= STATUS_YIELD_DATA_COVERAGE_WATCH.minBaselineCount
        && value < level * STATUS_YIELD_DATA_COVERAGE_WATCH.dropRatio,
      nowSec,
    });
    nextState.series[series.key] = next;
    if (active) activeSeries.push(`${series.label} ${latestCount} vs ${baseline}`);
  }

  const nextStateValue = buildYieldCoverageState(nextState, nowSec);
  if (seededFromLegacy || buildYieldCoverageState(nextState, 0) !== buildYieldCoverageState(state, 0)) {
    try {
      await setCache(db, YIELD_COVERAGE_STATE_KEY, nextStateValue, signal);
    } catch (error) {
      logWorkerEventArgs("handler", "warn", "[operator-watch] Yield coverage baseline write failed", error);
    }
  }

  const coverageCondition: DexYieldWatchCondition = activeSeries.length > 0
    ? {
        section: "producer-quality",
        id: "yield-data-coverage",
        label: `sync-yield-data ${boundedLabels(activeSeries)} (2 runs; budget ${STATUS_YIELD_DATA_COVERAGE_WATCH.dropRatio * 100}%)`,
        active: true,
      }
    : unknownSeries
      ? unknownCoverage()
      : { section: "producer-quality", id: "yield-data-coverage", active: false };

  return { conditions: [coverageCondition, familyCondition] };
}

interface MeasuredExecutionChainSummary {
  scoreEligibleTargets: number;
  measured: number;
  failed: number;
  deferred: number;
}

interface MeasuredExecutionRunRow {
  started_at: number;
  chains_json: string | null;
}

function parseMeasuredExecutionChains(value: string | null): Record<string, MeasuredExecutionChainSummary> | null {
  if (value == null) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const chains: Record<string, MeasuredExecutionChainSummary> = {};
    for (const [chain, raw] of Object.entries(parsed as Record<string, unknown>)) {
      if (raw == null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const counts = [entry.scoreEligibleTargets, entry.measured, entry.failed, entry.deferred].map(toCount);
      if (counts.some((count) => count == null)) continue;
      chains[chain] = {
        scoreEligibleTargets: counts[0]!,
        measured: counts[1]!,
        failed: counts[2]!,
        deferred: counts[3]!,
      };
    }
    return chains;
  } catch {
    return null;
  }
}

/**
 * A chain keeps score-eligible targets but publishes no measured quote in two
 * consecutive generations (~60 minutes). Any single target publishing renews
 * the lane's output clock, so the producer-staleness rule cannot see a starved
 * chain; this condition names it instead.
 */
export async function loadMeasuredExecutionChainWatch(
  db: D1Database,
  signal?: AbortSignal,
): Promise<DexYieldWatchResult> {
  const condition = (value: Omit<DexYieldWatchCondition, "section">): DexYieldWatchResult => ({
    conditions: [{ section: "producer-quality", ...value }],
  });
  let rows: MeasuredExecutionRunRow[];
  try {
    const result = await runWithOverloadRetry(
      () =>
        db
          .prepare(
            `SELECT started_at,
                    CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.chains') END AS chains_json
               FROM cron_runs
              WHERE job = 'sync-cl-exit-depth' AND status IN ('ok', 'degraded')
                AND COALESCE(
                      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.lane') END,
                      'active'
                    ) <> 'shadow'
              ORDER BY started_at DESC, id DESC
              LIMIT 2`,
          )
          .all<MeasuredExecutionRunRow>(),
      3,
      signal,
    );
    rows = result.results ?? [];
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[operator-watch] Measured-execution chain evidence unavailable", error);
    return condition({ id: "measured-execution-chain-coverage", active: false, unknown: true });
  }

  const latest = rows[0] ?? null;
  const previous = rows[1] ?? null;
  if (latest == null || previous == null) {
    return condition({ id: "measured-execution-chain-coverage", active: false, unknown: true });
  }
  const latestChains = parseMeasuredExecutionChains(latest.chains_json);
  const previousChains = parseMeasuredExecutionChains(previous.chains_json);
  // An empty map means no score-eligible target was observed, so the pair
  // cannot establish starvation. Treat absent evidence as unknown, never as a
  // healthy generation.
  if (
    latestChains == null || previousChains == null
    || Object.keys(latestChains).length === 0 || Object.keys(previousChains).length === 0
  ) {
    return condition({ id: "measured-execution-chain-coverage", active: false, unknown: true });
  }
  const starved: string[] = [];
  for (const [chain, current] of Object.entries(latestChains)) {
    const prior = previousChains[chain];
    if (!prior) continue;
    if (current.scoreEligibleTargets === 0 || prior.scoreEligibleTargets === 0) continue;
    // Budget deferrals are the producer's designed admission rotation, not
    // starvation. The pair proves starvation only when both generations
    // attempted every score-eligible target and none measured.
    if (current.deferred > 0 || prior.deferred > 0) continue;
    if (current.failed === 0 || prior.failed === 0) continue;
    if (current.measured > 0 || prior.measured > 0) continue;
    starved.push(`${chain} 0/${current.scoreEligibleTargets}`);
  }
  starved.sort();
  return condition({
    id: "measured-execution-chain-coverage",
    label: starved.length > 0
      ? `sync-cl-exit-depth ${boundedLabels(starved)} over 2 generations`
      : undefined,
    active: starved.length > 0,
  });
}

export async function loadDexYieldWatchConditions(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<DexYieldWatchResult> {
  try {
    const [yieldCoverage, measuredExecution] = await Promise.all([
      loadYieldDataCoverageWatch(db, nowSec, signal),
      loadMeasuredExecutionChainWatch(db, signal),
    ]);
    return { conditions: [...yieldCoverage.conditions, ...measuredExecution.conditions] };
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[operator-watch] Dex/yield operator evidence unavailable", error);
    return buildDexYieldWatchUnknownConditions();
  }
}

/** A failed detector read keeps prior transitions instead of reporting recovery. */
function buildDexYieldWatchUnknownConditions(): DexYieldWatchResult {
  return {
    conditions: [
      { section: "producer-quality", id: "yield-data-coverage", active: false, unknown: true },
      { section: "producer-quality", id: "yield-supplemental-family-degraded", active: false, unknown: true },
      { section: "producer-quality", id: "measured-execution-chain-coverage", active: false, unknown: true },
    ],
  };
}
