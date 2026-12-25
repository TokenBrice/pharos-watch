import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { YIELD_HISTORY_RAW_DAYS } from "@shared/lib/yield-history-policy";
import {
  degradedResult,
  errorResult,
  failedResult,
  okResult,
  unavailableResult,
  type CanaryCheckOutcome,
} from "./canary-check-results";
import type { CanaryCheckContext, CanaryCheckDefinition } from "./canary-checks";
import { runWithOverloadRetry } from "./d1-overload-retry";

const HISTORY_FIRST_SNAPSHOT_GRACE_SEC = 4 * HOUR_SECONDS;
const RAW_YIELD_GAP_MAX_DAYS = 40;
const YIELD_DAILY_TIER_LATE_GRACE_DAYS = 2;

/** Earliest expected archive dates (UTC midnight seconds) and non-frozen yield sentinel. */
const HISTORY_START_FLOOR_SEC = {
  dex: 1_771_459_200, // 2026-02-19
  dews: 1_772_755_200, // 2026-03-06
  yieldDailySentinel: 1_783_641_600, // 2026-07-10
} as const;

const SPIKE_MIN_OVERLAP_COINS = 20;
const SPIKE_SAME_VERSION_JUMP_THRESHOLD = 5;
const SPIKE_VERSION_CHANGE_JUMP_THRESHOLD = 10;
const SPIKE_LARGE_JUMP_THRESHOLD = 1;
const AGGREGATE_RATIO_MIN = 0.5;
const AGGREGATE_RATIO_MAX = 2;

const PARITY_MISSING_DEGRADED_SHARE = 0.02;
const PARITY_MISSING_ERROR_SHARE = 0.10;
const YIELD_APY_MISMATCH_ERROR_SHARE = 0.10;

const HISTORY_WALK_SQL = {
  dex: `/* pharos:canary:history-continuity:dex_liquidity_history */
    WITH RECURSIVE days(day) AS (
      SELECT MIN(snapshot_date) FROM dex_liquidity_history
      UNION ALL
      SELECT (SELECT MIN(snapshot_date) FROM dex_liquidity_history WHERE snapshot_date > days.day)
        FROM days WHERE days.day IS NOT NULL)
    SELECT MIN(day) AS firstDay, MAX(day) AS lastDay, COUNT(day) AS dayCount,
      COALESCE(SUM(day % 86400 <> 0 OR day > ?1), 0) AS invalidBuckets
      FROM days WHERE day IS NOT NULL`,
  dews: `/* pharos:canary:history-continuity:stress_signal_history */
    WITH RECURSIVE days(day) AS (
      SELECT MIN(snapshot_date) FROM stress_signal_history
      UNION ALL
      SELECT (SELECT MIN(snapshot_date) FROM stress_signal_history WHERE snapshot_date > days.day)
        FROM days WHERE days.day IS NOT NULL)
    SELECT MIN(day) AS firstDay, MAX(day) AS lastDay, COUNT(day) AS dayCount,
      COALESCE(SUM(day % 86400 <> 0 OR day > ?1), 0) AS invalidBuckets
      FROM days WHERE day IS NOT NULL`,
  yieldDaily: `/* pharos:canary:history-continuity:yield_history_daily */
    WITH RECURSIVE days(day) AS (
      SELECT MIN(snapshot_date) FROM yield_history_daily
      UNION ALL
      SELECT (SELECT MIN(snapshot_date) FROM yield_history_daily WHERE snapshot_date > days.day)
        FROM days WHERE days.day IS NOT NULL)
    SELECT MIN(day) AS firstDay, MAX(day) AS lastDay, COUNT(day) AS dayCount,
      COALESCE(SUM(day % 86400 <> 0 OR day > ?1), 0) AS invalidBuckets
      FROM days WHERE day IS NOT NULL`,
} as const;

const HISTORY_SENTINELS_SQL = `/* pharos:canary:history-continuity:sentinels */
  SELECT (SELECT MIN(snapshot_date) FROM dex_liquidity_history WHERE stablecoin_id = 'usdc-circle') AS dex,
         (SELECT MIN(snapshot_date) FROM stress_signal_history WHERE stablecoin_id = 'usdc-circle') AS dews,
         (SELECT MIN(snapshot_date) FROM yield_history_daily WHERE stablecoin_id = 'dai-makerdao') AS yieldDaily`;

const RAW_YIELD_DAYS_SQL = `/* pharos:canary:history-continuity:yield-raw-days */
  WITH RECURSIVE d(day) AS (SELECT ?1 UNION ALL SELECT day + 86400 FROM d WHERE day < ?2)
  SELECT COUNT(*) AS expected, SUM(EXISTS(
    SELECT 1 FROM yield_history h INDEXED BY idx_yield_history_recorded_coin
     WHERE h.recorded_at >= d.day AND h.recorded_at < d.day + 86400)) AS present FROM d`;

const DEX_SPIKE_LATEST_DAY_SQL = `/* pharos:canary:dex-history-spike-latest-day */
  SELECT MAX(snapshot_date) AS latestDay FROM dex_liquidity_history`;

const DEX_SPIKE_SQL = `/* pharos:canary:dex-history-systemic-spike */
  SELECT COUNT(*) AS coins,
    SUM(a.methodology_version IS NOT b.methodology_version) AS boundaryCoins,
    SUM(b.total_tvl_usd >= 5 * a.total_tvl_usd OR a.total_tvl_usd >= 5 * b.total_tvl_usd) AS jumps,
    SUM(MAX(a.total_tvl_usd, b.total_tvl_usd) >= 100000000 AND
        (b.total_tvl_usd >= 10 * a.total_tvl_usd OR a.total_tvl_usd >= 10 * b.total_tvl_usd)) AS largeJumps,
    SUM(a.total_tvl_usd) AS previousTvl, SUM(b.total_tvl_usd) AS currentTvl
  FROM dex_liquidity_history b
  JOIN dex_liquidity_history a
    ON a.stablecoin_id = b.stablecoin_id AND a.snapshot_date = b.snapshot_date - 86400
  WHERE b.snapshot_date = ?1 AND a.total_tvl_usd > 0 AND b.total_tvl_usd > 0
    AND MAX(a.total_tvl_usd, b.total_tvl_usd) >= 1000000
    AND a.coverage_class <> 'unobserved' AND b.coverage_class <> 'unobserved'`;

const DEX_CURRENT_PARITY_SQL = `/* pharos:canary:dex-history-current-parity */
  SELECT COUNT(*) AS currentRows, SUM(h.stablecoin_id IS NULL) AS missingRows,
    SUM(h.methodology_version IS NOT d.methodology_version) AS versionMismatch,
    SUM(d.total_tvl_usd) AS currentTvl, SUM(h.total_tvl_usd) AS historyTvl
  FROM dex_liquidity d
  LEFT JOIN dex_liquidity_history h ON h.stablecoin_id = d.stablecoin_id AND h.snapshot_date = ?1
  WHERE d.publication_state = 'published' AND d.stablecoin_id <> '__global__'
    AND d.publication_generation_id =
      (SELECT publication_generation_id FROM dex_liquidity WHERE stablecoin_id = '__global__')`;

const DEWS_PUBLICATION_PARITY_SQL = `/* pharos:canary:dews-history-publication-parity */
  SELECT COUNT(*) AS currentRows, SUM(h.stablecoin_id IS NULL) AS missingRows
  FROM stress_signals_latest l
  LEFT JOIN stress_signal_history h ON h.stablecoin_id = l.stablecoin_id AND h.snapshot_date = ?1
  WHERE l.computed_at = (SELECT MAX(computed_at) FROM stress_signals_latest)`;

const YIELD_PUBLICATION_PARITY_SQL = `/* pharos:canary:yield-history-publication-parity */
  SELECT COUNT(*) AS currentRows, SUM(h.stablecoin_id IS NULL) AS missingRows,
    SUM(h.stablecoin_id IS NOT NULL AND h.apy IS NOT y.current_apy) AS apyMismatch
  FROM yield_data y
  LEFT JOIN yield_history h ON h.stablecoin_id = y.stablecoin_id AND h.source_key = y.source_key
    AND h.recorded_at = y.updated_at AND h.is_best = 1
  WHERE y.is_best = 1 AND y.updated_at = (SELECT MAX(updated_at) FROM yield_data)`;

interface DailyWalkRow {
  firstDay: number | null;
  lastDay: number | null;
  dayCount: number | null;
  invalidBuckets: number | null;
}

interface SentinelRow {
  dex: number | null;
  dews: number | null;
  yieldDaily: number | null;
}

interface RawYieldDaysRow {
  expected: number | null;
  present: number | null;
}

interface DexSpikeRow {
  coins: number | null;
  boundaryCoins: number | null;
  jumps: number | null;
  largeJumps: number | null;
  previousTvl: number | null;
  currentTvl: number | null;
}

interface DexCurrentParityRow {
  currentRows: number | null;
  missingRows: number | null;
  versionMismatch: number | null;
  currentTvl: number | null;
  historyTvl: number | null;
}

interface DewsParityRow {
  currentRows: number | null;
  missingRows: number | null;
}

interface YieldParityRow {
  currentRows: number | null;
  missingRows: number | null;
  apyMismatch: number | null;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidWalkRow(
  row: DailyWalkRow | null,
): row is { firstDay: number | null; lastDay: number | null; dayCount: number; invalidBuckets: number } {
  if (!row || !isNonNegativeSafeInt(row.dayCount) || !isNonNegativeSafeInt(row.invalidBuckets)) return false;
  if (row.dayCount === 0) return row.firstDay == null && row.lastDay == null && row.invalidBuckets === 0;
  return isNonNegativeSafeInt(row.firstDay) && isNonNegativeSafeInt(row.lastDay) && row.lastDay >= row.firstDay;
}

function hasDateGap(walk: { firstDay: number | null; lastDay: number | null; dayCount: number }): boolean {
  if (walk.dayCount === 0 || walk.firstDay == null || walk.lastDay == null) return false;
  const span = walk.lastDay - walk.firstDay;
  return span % DAY_SECONDS !== 0 || span / DAY_SECONDS + 1 !== walk.dayCount;
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) target.push(value);
}

function formatShare(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

async function checkHistoryDailyContinuity(
  db: D1Database,
  observedAt: number,
  context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const todayMidnight = bucketUnixSecondsToUtcDay(observedAt);
    const yesterdayMidnight = todayMidnight - DAY_SECONDS;
    const afterGrace = observedAt >= todayMidnight + HISTORY_FIRST_SNAPSHOT_GRACE_SEC;
    const expectedYieldDailyLastDay =
      bucketUnixSecondsToUtcDay(observedAt - YIELD_HISTORY_RAW_DAYS * DAY_SECONDS) - DAY_SECONDS;

    const dexWalk = await runWithOverloadRetry(
      () => db.prepare(HISTORY_WALK_SQL.dex).bind(todayMidnight).first<DailyWalkRow>(),
      undefined,
      signal,
    );
    if (!isValidWalkRow(dexWalk)) {
      return failedResult("history-continuity-query-unusable", { table: "dex_liquidity_history" });
    }
    if (dexWalk.invalidBuckets === 0) {
      context.latestDexHistoryDay = Promise.resolve(dexWalk.lastDay);
    }

    const dewsWalk = await runWithOverloadRetry(
      () => db.prepare(HISTORY_WALK_SQL.dews).bind(todayMidnight).first<DailyWalkRow>(),
      undefined,
      signal,
    );
    if (!isValidWalkRow(dewsWalk)) {
      return failedResult("history-continuity-query-unusable", { table: "stress_signal_history" });
    }

    const yieldWalk = await runWithOverloadRetry(
      () => db.prepare(HISTORY_WALK_SQL.yieldDaily).bind(todayMidnight).first<DailyWalkRow>(),
      undefined,
      signal,
    );
    if (!isValidWalkRow(yieldWalk)) {
      return failedResult("history-continuity-query-unusable", { table: "yield_history_daily" });
    }

    const sentinels = await runWithOverloadRetry(
      () => db.prepare(HISTORY_SENTINELS_SQL).first<SentinelRow>(),
      undefined,
      signal,
    );
    if (!sentinels) {
      return failedResult("history-continuity-sentinels-unusable");
    }

    let rawYield: { expected: number; present: number; startDay: number; endDay: number; capped: boolean } | null = null;
    if (yieldWalk.lastDay != null && yieldWalk.invalidBuckets === 0) {
      const afterDailyStart = yieldWalk.lastDay + DAY_SECONDS;
      if (afterDailyStart <= yesterdayMidnight) {
        const spanDays = Math.floor((yesterdayMidnight - afterDailyStart) / DAY_SECONDS) + 1;
        const capped = spanDays > RAW_YIELD_GAP_MAX_DAYS;
        const rawStartDay = capped
          ? yesterdayMidnight - (RAW_YIELD_GAP_MAX_DAYS - 1) * DAY_SECONDS
          : afterDailyStart;
        const rawRow = await runWithOverloadRetry(
          () => db.prepare(RAW_YIELD_DAYS_SQL).bind(rawStartDay, yesterdayMidnight).first<RawYieldDaysRow>(),
          undefined,
          signal,
        );
        if (!rawRow || !isNonNegativeSafeInt(rawRow.expected) || !isNonNegativeSafeInt(rawRow.present)) {
          return failedResult("history-continuity-yield-raw-unusable", { rawStartDay, yesterdayMidnight });
        }
        rawYield = {
          expected: rawRow.expected,
          present: rawRow.present,
          startDay: rawStartDay,
          endDay: yesterdayMidnight,
          capped,
        };
      }
    }

    const errorReasons: string[] = [];
    const degradedReasons: string[] = [];
    const details: string[] = [];

    const walks = [
      { key: "dex", walk: dexWalk, sentinel: sentinels.dex, floor: HISTORY_START_FLOOR_SEC.dex, checkGlobalFloor: true, dailyCurrent: true },
      { key: "dews", walk: dewsWalk, sentinel: sentinels.dews, floor: HISTORY_START_FLOOR_SEC.dews, checkGlobalFloor: true, dailyCurrent: true },
      { key: "yieldDaily", walk: yieldWalk, sentinel: sentinels.yieldDaily, floor: HISTORY_START_FLOOR_SEC.yieldDailySentinel, checkGlobalFloor: false, dailyCurrent: false },
    ] as const;

    for (const entry of walks) {
      const { key, walk, sentinel, floor, checkGlobalFloor, dailyCurrent } = entry;
      if (walk.dayCount === 0 || walk.firstDay == null || walk.lastDay == null || sentinel == null) {
        pushUnique(errorReasons, "history-start-missing");
        details.push(`${key}:history-start-missing`);
        continue;
      }
      if (walk.invalidBuckets > 0) {
        pushUnique(errorReasons, "history-invalid-bucket");
        details.push(`${key}:history-invalid-bucket(${walk.invalidBuckets})`);
      }
      if (hasDateGap(walk)) {
        pushUnique(errorReasons, "history-date-gap");
        const expectedDays = (walk.lastDay - walk.firstDay) / DAY_SECONDS + 1;
        details.push(`${key}:history-date-gap(${walk.dayCount}/${expectedDays})`);
      }
      if ((checkGlobalFloor && walk.firstDay > floor) || sentinel > floor) {
        pushUnique(errorReasons, "history-start-truncated");
        details.push(`${key}:history-start-truncated(first=${walk.firstDay},sentinel=${sentinel},floor=${floor})`);
      }
      if (dailyCurrent) {
        if (walk.lastDay < yesterdayMidnight) {
          pushUnique(errorReasons, "history-latest-day-missing");
          details.push(`${key}:history-latest-day-missing(last=${walk.lastDay})`);
        } else if (afterGrace && walk.lastDay < todayMidnight) {
          pushUnique(degradedReasons, "history-today-missing");
          details.push(`${key}:history-today-missing`);
        }
      } else if (walk.lastDay < expectedYieldDailyLastDay - YIELD_DAILY_TIER_LATE_GRACE_DAYS * DAY_SECONDS) {
        pushUnique(degradedReasons, "yield-daily-tier-late");
        details.push(`${key}:yield-daily-tier-late(last=${walk.lastDay},expected=${expectedYieldDailyLastDay})`);
      }
    }

    if (rawYield != null && rawYield.present < rawYield.expected) {
      pushUnique(errorReasons, "yield-raw-day-gap");
      details.push(`yieldRaw:yield-raw-day-gap(${rawYield.present}/${rawYield.expected})`);
    }

    const metadata = {
      todayMidnight,
      yesterdayMidnight,
      expectedYieldDailyLastDay,
      dex: dexWalk,
      dews: dewsWalk,
      yieldDaily: yieldWalk,
      sentinels,
      rawYield,
      reasons: [...errorReasons, ...degradedReasons],
    };

    if (errorReasons.length > 0) {
      return errorResult(`${errorReasons.join(", ")} (${details.join("; ")})`, metadata);
    }
    if (degradedReasons.length > 0) {
      return degradedResult(`${degradedReasons.join(", ")} (${details.join("; ")})`, metadata);
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

async function resolveLatestDexHistoryDay(
  db: D1Database,
  context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<number | null> {
  if (context.latestDexHistoryDay) return context.latestDexHistoryDay;
  const row = await runWithOverloadRetry(
    () => db.prepare(DEX_SPIKE_LATEST_DAY_SQL).first<{ latestDay: number | null }>(),
    undefined,
    signal,
  );
  return row?.latestDay ?? null;
}

async function checkDexHistorySystemicSpike(
  db: D1Database,
  _observedAt: number,
  context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const latestDay = await resolveLatestDexHistoryDay(db, context, signal);
    if (!isNonNegativeSafeInt(latestDay)) {
      return failedResult("dex-history-latest-day-missing");
    }
    const row = await runWithOverloadRetry(
      () => db.prepare(DEX_SPIKE_SQL).bind(latestDay).first<DexSpikeRow>(),
      undefined,
      signal,
    );
    if (!row || !isNonNegativeSafeInt(row.coins)) {
      return failedResult("dex-history-systemic-spike-unusable", { latestDay });
    }
    if (row.coins < SPIKE_MIN_OVERLAP_COINS) {
      return okResult({ latestDay, coins: row.coins, comparison: "insufficient-overlap" });
    }
    if (
      !isNonNegativeSafeInt(row.boundaryCoins)
      || !isNonNegativeSafeInt(row.jumps)
      || !isNonNegativeSafeInt(row.largeJumps)
      || !isFiniteNumber(row.previousTvl)
      || !isFiniteNumber(row.currentTvl)
      || row.previousTvl <= 0
      || row.currentTvl <= 0
    ) {
      return failedResult("dex-history-systemic-spike-unusable", { latestDay, coins: row.coins });
    }

    const aggregateRatio = row.currentTvl / row.previousTvl;
    const versionChanged = row.boundaryCoins > 0;
    const reasons: string[] = [];
    if (!versionChanged && row.jumps >= SPIKE_SAME_VERSION_JUMP_THRESHOLD) {
      reasons.push(`same-version-jumps:${row.jumps}`);
    }
    if (versionChanged && row.jumps >= SPIKE_VERSION_CHANGE_JUMP_THRESHOLD) {
      reasons.push(`version-change-jumps:${row.jumps}`);
    }
    if (row.largeJumps >= SPIKE_LARGE_JUMP_THRESHOLD) {
      reasons.push(`large-coin-jumps:${row.largeJumps}`);
    }
    if (!versionChanged && (aggregateRatio < AGGREGATE_RATIO_MIN || aggregateRatio > AGGREGATE_RATIO_MAX)) {
      reasons.push(`aggregate-tvl-ratio:${aggregateRatio.toFixed(3)}`);
    }

    const metadata = {
      latestDay,
      coins: row.coins,
      boundaryCoins: row.boundaryCoins,
      jumps: row.jumps,
      largeJumps: row.largeJumps,
      previousTvl: row.previousTvl,
      currentTvl: row.currentTvl,
      aggregateRatio: Number(aggregateRatio.toFixed(4)),
      reasons,
    };
    if (reasons.length > 0) {
      return degradedResult(`DEX history systemic TVL spike (${reasons.join(", ")})`, metadata);
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

async function checkDexHistoryCurrentParity(
  db: D1Database,
  observedAt: number,
  _context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const snapshotDate = bucketUnixSecondsToUtcDay(observedAt);
    if (observedAt < snapshotDate + HISTORY_FIRST_SNAPSHOT_GRACE_SEC) {
      return okResult({ snapshotDate, comparison: "awaiting-first-snapshot" });
    }
    const row = await runWithOverloadRetry(
      () => db.prepare(DEX_CURRENT_PARITY_SQL).bind(snapshotDate).first<DexCurrentParityRow>(),
      undefined,
      signal,
    );
    if (!row || !isNonNegativeSafeInt(row.currentRows)) {
      return failedResult("dex-history-current-parity-unusable", { snapshotDate });
    }
    if (row.currentRows === 0) {
      return failedResult("dex-history-current-rows-empty", { snapshotDate, currentRows: 0 });
    }
    const missingRows = row.missingRows ?? 0;
    const versionMismatch = row.versionMismatch ?? 0;
    if (!isNonNegativeSafeInt(missingRows) || !isNonNegativeSafeInt(versionMismatch)) {
      return failedResult("dex-history-current-parity-unusable", { snapshotDate, currentRows: row.currentRows });
    }

    const missingShare = missingRows / row.currentRows;
    const canCompareTvl = versionMismatch === 0 && missingRows === 0;
    let tvlRatio: number | null = null;
    let tvlRatioOutOfBounds = false;
    if (canCompareTvl && isFiniteNumber(row.currentTvl) && isFiniteNumber(row.historyTvl)) {
      if (row.currentTvl > 0) {
        tvlRatio = row.historyTvl / row.currentTvl;
        tvlRatioOutOfBounds = tvlRatio < AGGREGATE_RATIO_MIN || tvlRatio > AGGREGATE_RATIO_MAX;
      } else if (row.currentTvl === 0 && row.historyTvl === 0) {
        tvlRatio = 1;
      } else {
        tvlRatioOutOfBounds = true;
      }
    }

    const metadata = {
      snapshotDate,
      currentRows: row.currentRows,
      missingRows,
      missingShare: Number(missingShare.toFixed(4)),
      versionMismatch,
      currentTvl: row.currentTvl,
      historyTvl: row.historyTvl,
      tvlRatio: tvlRatio == null ? null : Number(tvlRatio.toFixed(4)),
    };
    if (missingShare > PARITY_MISSING_ERROR_SHARE) {
      return errorResult(
        `DEX daily history missing ${missingRows}/${row.currentRows} (${formatShare(missingShare)}) published coins`,
        metadata,
      );
    }
    if (missingShare > PARITY_MISSING_DEGRADED_SHARE) {
      return degradedResult(
        `DEX daily history missing ${missingRows}/${row.currentRows} (${formatShare(missingShare)}) published coins`,
        metadata,
      );
    }
    if (canCompareTvl && tvlRatioOutOfBounds) {
      return degradedResult(
        `DEX history/current coin TVL ratio ${tvlRatio == null ? "out-of-bounds" : tvlRatio.toFixed(3)} outside ${AGGREGATE_RATIO_MIN}-${AGGREGATE_RATIO_MAX}`,
        metadata,
      );
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

async function checkDewsHistoryPublicationParity(
  db: D1Database,
  observedAt: number,
  _context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const snapshotDate = bucketUnixSecondsToUtcDay(observedAt);
    if (observedAt < snapshotDate + HISTORY_FIRST_SNAPSHOT_GRACE_SEC) {
      return okResult({ snapshotDate, comparison: "awaiting-first-snapshot" });
    }
    const row = await runWithOverloadRetry(
      () => db.prepare(DEWS_PUBLICATION_PARITY_SQL).bind(snapshotDate).first<DewsParityRow>(),
      undefined,
      signal,
    );
    if (!row || !isNonNegativeSafeInt(row.currentRows)) {
      return failedResult("dews-history-publication-parity-unusable", { snapshotDate });
    }
    if (row.currentRows === 0) {
      return failedResult("dews-history-current-rows-empty", { snapshotDate, currentRows: 0 });
    }
    const missingRows = row.missingRows ?? 0;
    if (!isNonNegativeSafeInt(missingRows)) {
      return failedResult("dews-history-publication-parity-unusable", { snapshotDate, currentRows: row.currentRows });
    }

    const missingShare = missingRows / row.currentRows;
    const metadata = {
      snapshotDate,
      currentRows: row.currentRows,
      missingRows,
      missingShare: Number(missingShare.toFixed(4)),
    };
    if (missingShare > PARITY_MISSING_ERROR_SHARE) {
      return errorResult(
        `DEWS daily history missing ${missingRows}/${row.currentRows} (${formatShare(missingShare)}) latest coins`,
        metadata,
      );
    }
    if (missingShare > PARITY_MISSING_DEGRADED_SHARE) {
      return degradedResult(
        `DEWS daily history missing ${missingRows}/${row.currentRows} (${formatShare(missingShare)}) latest coins`,
        metadata,
      );
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

async function checkYieldHistoryPublicationParity(
  db: D1Database,
  _observedAt: number,
  _context: CanaryCheckContext,
  signal?: AbortSignal,
): Promise<CanaryCheckOutcome> {
  try {
    const row = await runWithOverloadRetry(
      () => db.prepare(YIELD_PUBLICATION_PARITY_SQL).first<YieldParityRow>(),
      undefined,
      signal,
    );
    if (!row || !isNonNegativeSafeInt(row.currentRows)) {
      return failedResult("yield-history-publication-parity-unusable");
    }
    if (row.currentRows === 0) {
      return failedResult("yield-history-current-rows-empty", { currentRows: 0 });
    }
    const missingRows = row.missingRows ?? 0;
    const apyMismatch = row.apyMismatch ?? 0;
    if (!isNonNegativeSafeInt(missingRows) || !isNonNegativeSafeInt(apyMismatch)) {
      return failedResult("yield-history-publication-parity-unusable", { currentRows: row.currentRows });
    }

    const missingShare = missingRows / row.currentRows;
    const apyMismatchShare = apyMismatch / row.currentRows;
    const metadata = {
      currentRows: row.currentRows,
      missingRows,
      missingShare: Number(missingShare.toFixed(4)),
      apyMismatch,
      apyMismatchShare: Number(apyMismatchShare.toFixed(4)),
    };
    const errors: string[] = [];
    const warnings: string[] = [];
    if (missingShare > PARITY_MISSING_ERROR_SHARE) {
      errors.push(`missing ${missingRows}/${row.currentRows} (${formatShare(missingShare)})`);
    } else if (missingShare > PARITY_MISSING_DEGRADED_SHARE) {
      warnings.push(`missing ${missingRows}/${row.currentRows} (${formatShare(missingShare)})`);
    }
    if (apyMismatchShare > YIELD_APY_MISMATCH_ERROR_SHARE) {
      errors.push(`apy mismatch ${apyMismatch}/${row.currentRows} (${formatShare(apyMismatchShare)})`);
    } else if (apyMismatch >= 1) {
      warnings.push(`apy mismatch ${apyMismatch}/${row.currentRows}`);
    }

    if (errors.length > 0) {
      return errorResult(`Yield history publication parity failed: ${[...errors, ...warnings].join("; ")}`, metadata);
    }
    if (warnings.length > 0) {
      return degradedResult(`Yield history publication parity degraded: ${warnings.join("; ")}`, metadata);
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

export const HISTORY_CANARY_CHECKS: readonly CanaryCheckDefinition[] = [
  {
    checkId: "history-daily-continuity",
    label: "Daily history continuity",
    description: "DEX, DEWS, and yield daily archives have unbroken date series from their start floors, current daily coverage, and unbroken raw yield days after the daily tier.",
    run: checkHistoryDailyContinuity,
  },
  {
    checkId: "dex-history-systemic-spike",
    label: "DEX history systemic spike",
    description: "Latest DEX liquidity daily snapshot shows no systemic multi-coin, large-coin, or same-version aggregate TVL jump against the prior day.",
    run: checkDexHistorySystemicSpike,
  },
  {
    checkId: "dex-history-current-parity",
    label: "DEX history current parity",
    description: "Today's DEX daily history matches published current coin rows and same-version coin-level TVL after 04:00 UTC.",
    run: checkDexHistoryCurrentParity,
  },
  {
    checkId: "dews-history-publication-parity",
    label: "DEWS history publication parity",
    description: "Today's DEWS daily history covers the latest published stress_signals_latest coin set after 04:00 UTC.",
    run: checkDewsHistoryPublicationParity,
  },
  {
    checkId: "yield-history-publication-parity",
    label: "Yield history publication parity",
    description: "Latest best yield_data publications have matching yield_history rows with consistent APY.",
    run: checkYieldHistoryPublicationParity,
  },
] as const;
