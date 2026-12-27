import { LIVE_RESERVE_FRESHNESS_SEC } from "../lib/live-reserve-policy";
import { z } from "zod";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import { getLiveReserveAdapterDefinition } from "@shared/lib/live-reserve-adapters";
import { STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS } from "@shared/lib/status-thresholds";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isRecord } from "@shared/lib/type-guards";
import type { LiveReserveAdapterKey, LiveReserveAdapterValidationPolicy } from "@shared/types/live-reserve-core";
import { buildAlertReserveSourceEnvelope } from "../lib/alert-reserve-source-cache";
import { rethrowIfAborted, throwIfAborted } from "../lib/abort";
import { checkCollateralDrift, type CollateralDriftCheckResult } from "../lib/collateral-drift";
import type { CronResult } from "../lib/cron-logger";
import { recordCronFailure } from "../lib/cron-logger";
import { buildInClause, chunkArray, D1_SAFE_IN_CLAUSE_BIND_LIMIT } from "../lib/db";
import { getCache, setCache } from "../lib/db-cache";
import { runWithOverloadRetry } from "../lib/d1-overload-retry";
import { parseJsonObjectWithSchema } from "../lib/json-parse";
import { computeReserveCompositionOverview, getMaxSyncAge, loadPublishedReserveScoringEvidence, loadReserveSyncStateMap } from "../lib/live-reserves/store";
import {
  evaluateReserveCompositionCensus,
  parseReserveCompositionCensusState,
} from "../lib/live-reserves/reserve-composition-census";
import {
  type ReserveSyncStateRecord,
} from "../lib/live-reserves/store-shared";
import { resolveAcknowledgedReserveFeedIds } from "../lib/reserve-feed-reviews";
import { logWorkerEventArgs } from "../lib/structured-log";
import { SYNC_ORDERED_CONFIGURED_COINS } from "./sync-live-reserves-shared";
import { SNAPSHOT_KEYS, buildReserveDriftScoreMap } from "./telegram/sources/telegram-alert-snapshots";
import { resolveScheduledSlotPolicy } from "../lib/scheduled-slot-policy";

const PERSISTENTLY_STALE_WARNING_COUNT_THRESHOLD = 3;
const PERSISTENTLY_STALE_WARNING_MAX_AGE_SEC = 21 * DAY_SECONDS;
const CURATED_FALLBACK_WARNING_COUNT_THRESHOLD = 5;

const RESERVE_ALERT_STATE_KEY = "reserve-post-sync-watchdog:adapter-alerts:v1";
const RESERVE_CENSUS_STATE_KEY = "reserve-post-sync-watchdog:composition-census:v1";
const REDEMPTION_STATE_KEY = "reserve-post-sync-watchdog:redemption:v1";
const RedemptionBaselineSchema = z.object({
  runId: z.string().min(1),
  updatedAt: z.int().positive(),
  resolved: z.array(z.string().min(1)),
});
// These adapters can publish an otherwise healthy composition, silently or with
// only an informational warning, when the separate redemption read fails.
// evm-branch-balances also owns the evm-branch-redemptions probes.
export const REDEMPTION_INFO_ADAPTERS = new Set<LiveReserveAdapterKey>([
  "cap-vault", "monolith-lender", "dola-inverse", "reservoir", "infinifi", "erc4626-single-asset", "yamato", "river-protocol-info", "makina-strategy",
  "re-metrics", "krwq-custodian", "usdxl-facilitators", "curated-validated", "evm-branch-balances",
  "sky-makercore", "fx", "ethena", "reserve-protocol-dtf",
]);

async function checkRedemptionTransitions(
  db: D1Database,
  states: ReadonlyMap<string, ReserveSyncStateRecord>,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const { getRedemptionBackstopConfig } = await import("@shared/lib/redemption-backstops");
  const watched = SYNC_ORDERED_CONFIGURED_COINS.filter(({ id, liveReservesConfig: config }) =>
    config && !config.suspended && REDEMPTION_INFO_ADAPTERS.has(config.adapter)
      && getRedemptionBackstopConfig(id)?.capacityModel.kind === "reserve-sync-metadata");
  if (!watched.length) return null;

  const { selectAdmittedRedemptionBackstopRun } = await import("../lib/redemption-backstops-store");
  throwIfAborted(signal);
  const { run, map } = await selectAdmittedRedemptionBackstopRun(db, new Set(watched.map(({ id }) => id)));
  const updatedAt = run.max_updated_at;
  const now = Math.floor(Date.now() / 1000);
  const maxAgeSec = API_FRESHNESS_MAX_AGE_SEC.redemptionBackstops;
  // A held publication from before this reserve sync cannot report a new transition.
  if (updatedAt == null || !Number.isSafeInteger(updatedAt) || updatedAt <= 0 || updatedAt > now || now - updatedAt > maxAgeSec) {
    throw new Error("Missing or stale redemption run clock");
  }
  const cached = await getCache(db, REDEMPTION_STATE_KEY, signal);
  const prior = parseJsonObjectWithSchema(cached?.value, RedemptionBaselineSchema);
  if (prior && prior.updatedAt > updatedAt) throw new Error("Redemption run predates watchdog baseline");
  const resolved: string[] = [];
  const losses = [];
  for (const { id, liveReservesConfig } of watched) {
    const attemptedAt = states.get(id)?.lastAttemptedAt;
    if (!map[id] || (attemptedAt != null && attemptedAt > updatedAt)) {
      throw new Error(`Missing current redemption coverage for ${id}`);
    }
    const { resolutionState, capacityRejectionReason } = map[id];
    if (resolutionState === "resolved") resolved.push(id);
    if ((resolutionState === "missing-capacity" || resolutionState === "failed") && prior?.resolved.includes(id)) {
      losses.push({ stablecoinId: id, adapter: liveReservesConfig?.adapter, reason: capacityRejectionReason ?? resolutionState });
    }
  }
  const runId = run.run_id;
  if (prior?.runId !== runId) {
    await setCache(db, REDEMPTION_STATE_KEY, JSON.stringify({ runId, updatedAt, resolved }), signal);
  }
  if (cached && !prior) throw new Error("Unreadable redemption baseline reseeded");
  return { runId, updatedAt, maxAgeSec, previousRunId: prior?.runId ?? null, losses };
}

/** Bounded newest-attempt scan: covers the sustain count, a success between stalls, plus margin. */
const RESERVE_ALERT_ATTEMPT_SCAN_LIMIT = Math.max(
  STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS.failureSustainedCycles,
  STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS.sourceClockStalledCycles,
) + 2;

export type ReserveAdapterAlertRuleId =
  | "reserve-adapter-failure-sustained"
  | "reserve-score-ineligible-sustained"
  | "reserve-source-clock-stalled";

export interface ReserveAdapterAlertAttempt {
  attemptedAt: number;
  status: string;
  failureCategory: string | null;
  sourceTimestamp: number | null;
  freshnessMode: string | null;
}

interface ReserveAdapterAlertCoinState {
  failureRaised: boolean;
  scoreIneligibleRaised: boolean;
  clockRaised: boolean;
}

export interface ReserveAdapterAlertState {
  version: 1;
  coins: Record<string, ReserveAdapterAlertCoinState>;
}

export interface ReserveAdapterAlertEvaluation {
  state: ReserveAdapterAlertState;
  raised: ReserveAdapterAlertRuleId[];
  recovered: ReserveAdapterAlertRuleId[];
  failedSources: Array<{ stablecoinId: string; failedCycles: number }>;
  scoreIneligibleSources: Array<{ stablecoinId: string; degradedCycles: number }>;
  /** Unreadable published scoring evidence that suppressed a verdict; `heldRaised` marks a held prior raise. */
  scoreIneligibleUnknownSources: Array<{ stablecoinId: string; heldRaised: boolean }>;
  stalledSources: Array<{
    stablecoinId: string;
    sourceTimestamp: number;
    sourceAgeSec: number;
    sourceAgeBudgetSec: number;
  }>;
}

const RESERVE_ADAPTER_ALERT_RULES: ReadonlyArray<readonly [ReserveAdapterAlertRuleId, keyof ReserveAdapterAlertCoinState]> = [
  ["reserve-adapter-failure-sustained", "failureRaised"],
  ["reserve-score-ineligible-sustained", "scoreIneligibleRaised"],
  ["reserve-source-clock-stalled", "clockRaised"],
];

function activeRuleIds(coins: Record<string, ReserveAdapterAlertCoinState>): Set<ReserveAdapterAlertRuleId> {
  const active = new Set<ReserveAdapterAlertRuleId>();
  for (const state of Object.values(coins)) {
    for (const [ruleId, flag] of RESERVE_ADAPTER_ALERT_RULES) {
      if (state[flag]) active.add(ruleId);
    }
  }
  return active;
}

/**
 * Transition-only reserve alert predicates. A condition raises once when it
 * crosses its threshold and recovers once when it clears; a matching feed
 * review suppresses a new raise for that exact failure but never reports a
 * recovery. Failed evidence stays failed: a circuit skip withholds an attempt,
 * so it continues the streak, while a budget deferral does not. Unreadable
 * published score evidence holds its prior verdict instead of raising or
 * recovering.
 */
export function evaluateReserveAdapterAlerts(params: {
  nowSec: number;
  attemptsByCoin: ReadonlyMap<string, readonly ReserveAdapterAlertAttempt[]>;
  sourceAgeBudgetByCoin: ReadonlyMap<string, number>;
  /** Coins whose published warnings keep the snapshot out of scoring; status alone is not proof. */
  scoreIneligibleCoinIds: ReadonlySet<string>;
  /** Coins whose published composition could not be decoded or attributed; the verdict is unknown. */
  scoreIneligibleUnknownCoinIds: ReadonlySet<string>;
  acknowledgedCoinIds: ReadonlySet<string>;
  previous: ReserveAdapterAlertState;
}): ReserveAdapterAlertEvaluation {
  const coins: Record<string, ReserveAdapterAlertCoinState> = {};
  const failedSources: ReserveAdapterAlertEvaluation["failedSources"] = [];
  const scoreIneligibleSources: ReserveAdapterAlertEvaluation["scoreIneligibleSources"] = [];
  const scoreIneligibleUnknownSources: ReserveAdapterAlertEvaluation["scoreIneligibleUnknownSources"] = [];
  const stalledSources: ReserveAdapterAlertEvaluation["stalledSources"] = [];

  for (const coinId of new Set([
    ...params.attemptsByCoin.keys(),
    ...Object.keys(params.previous.coins),
  ])) {
    const prior = params.previous.coins[coinId]
      ?? { failureRaised: false, scoreIneligibleRaised: false, clockRaised: false };
    const attempts = [...(params.attemptsByCoin.get(coinId) ?? [])]
      .sort((left, right) => right.attemptedAt - left.attemptedAt);

    let failedCycles = 0;
    for (const attempt of attempts) {
      if (attempt.status !== "error"
        && !(attempt.status === "skipped" && attempt.failureCategory === "circuit-open")) break;
      failedCycles++;
    }
    const failureCondition =
      failedCycles >= STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS.failureSustainedCycles;

    // A degraded success still advances the success clock, but a non-allowlisted
    // degraded warning keeps its snapshot out of scoring, so it needs a streak
    // of its own rather than the 14-day stale gate (keyed on lastSuccessAt and
    // therefore unreachable here). Only snapshot-writing successes count: a
    // degraded *failure* (withheld fallback, stale source) records a failure
    // category and leaves the published snapshot untouched.
    let degradedCycles = 0;
    for (const attempt of attempts) {
      if (attempt.status !== "degraded" || attempt.failureCategory != null) break;
      degradedCycles++;
    }
    const scoreIneligibleUnknown = params.scoreIneligibleUnknownCoinIds.has(coinId);
    const scoreIneligibleEvidence = params.scoreIneligibleCoinIds.has(coinId);
    const scoreIneligibleCondition = scoreIneligibleEvidence
      && (degradedCycles >= STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS.failureSustainedCycles
        || prior.scoreIneligibleRaised);

    const successful = attempts.filter((attempt) =>
      attempt.status === "ok" || attempt.status === "degraded");
    const stalledWindow = successful.slice(
      0,
      STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS.sourceClockStalledCycles,
    );
    const latestSuccess = stalledWindow[0];
    const latestSourceTimestamp = latestSuccess?.sourceTimestamp ?? null;
    const sourceAgeBudgetSec = params.sourceAgeBudgetByCoin.get(coinId) ?? null;
    const clockCondition =
      stalledWindow.length === STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS.sourceClockStalledCycles
      && attempts[0] !== undefined
      && (attempts[0].status === "ok" || attempts[0].status === "degraded")
      && stalledWindow.every((attempt) =>
        attempt.freshnessMode === "verified"
        && attempt.sourceTimestamp != null
        && attempt.sourceTimestamp === latestSourceTimestamp)
      && latestSourceTimestamp != null
      && sourceAgeBudgetSec != null
      && params.nowSec - latestSourceTimestamp > sourceAgeBudgetSec;

    const acknowledged = params.acknowledgedCoinIds.has(coinId);
    const failureRaised = failureCondition && (prior.failureRaised || !acknowledged);
    // Unreadable published evidence neither raises nor reports recovery: it
    // holds whatever the prior run concluded.
    const scoreIneligibleRaised = scoreIneligibleUnknown
      ? prior.scoreIneligibleRaised
      : scoreIneligibleCondition && (prior.scoreIneligibleRaised || !acknowledged);
    const clockRaised = clockCondition && (prior.clockRaised || !acknowledged);
    if (failureCondition) failedSources.push({ stablecoinId: coinId, failedCycles });
    if (scoreIneligibleCondition) {
      scoreIneligibleSources.push({ stablecoinId: coinId, degradedCycles });
    }
    if (scoreIneligibleUnknown
      && (prior.scoreIneligibleRaised
        || degradedCycles >= STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS.failureSustainedCycles)) {
      scoreIneligibleUnknownSources.push({ stablecoinId: coinId, heldRaised: prior.scoreIneligibleRaised });
    }
    if (clockCondition && latestSourceTimestamp != null && sourceAgeBudgetSec != null) {
      stalledSources.push({
        stablecoinId: coinId,
        sourceTimestamp: latestSourceTimestamp,
        sourceAgeSec: params.nowSec - latestSourceTimestamp,
        sourceAgeBudgetSec,
      });
    }
    if (failureRaised || scoreIneligibleRaised || clockRaised) {
      coins[coinId] = { failureRaised, scoreIneligibleRaised, clockRaised };
    }
  }

  // Rule-level transitions over the persisted per-coin state: one coin clearing
  // does not recover a rule another coin still holds.
  const priorActiveRuleIds = activeRuleIds(params.previous.coins);
  const nextActiveRuleIds = activeRuleIds(coins);
  return {
    state: { version: 1, coins },
    raised: [...nextActiveRuleIds].filter((ruleId) => !priorActiveRuleIds.has(ruleId)),
    recovered: [...priorActiveRuleIds].filter((ruleId) => !nextActiveRuleIds.has(ruleId)),
    failedSources,
    scoreIneligibleSources,
    scoreIneligibleUnknownSources,
    stalledSources,
  };
}

function parseReserveAdapterAlertState(value: string | null | undefined):
  | { state: ReserveAdapterAlertState; issue: null }
  | { state: null; issue: "invalid-json" | "invalid-state" } {
  if (value == null) return { state: { version: 1, coins: {} }, issue: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { state: null, issue: "invalid-json" };
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.coins)) {
    return { state: null, issue: "invalid-state" };
  }
  const coins: Record<string, ReserveAdapterAlertCoinState> = {};
  for (const [coinId, entry] of Object.entries(parsed.coins)) {
    if (!isRecord(entry)) return { state: null, issue: "invalid-state" };
    const { failureRaised, scoreIneligibleRaised, clockRaised } = entry;
    if (typeof failureRaised !== "boolean" || typeof clockRaised !== "boolean"
      || (scoreIneligibleRaised !== undefined && typeof scoreIneligibleRaised !== "boolean")) {
      return { state: null, issue: "invalid-state" };
    }
    // Older state entries predate the score-ineligible rule; absent means not raised.
    const scoreRaised = scoreIneligibleRaised ?? false;
    if (!failureRaised && !scoreRaised && !clockRaised) continue;
    coins[coinId] = { failureRaised, scoreIneligibleRaised: scoreRaised, clockRaised };
  }
  return { state: { version: 1, coins }, issue: null };
}

interface ReserveAdapterAlertAttemptRow {
  stablecoin_id: string;
  attempted_at: number;
  status: string;
  failure_category: string | null;
  source_timestamp: number | null;
  freshness_mode: string | null;
}

async function loadReserveAdapterAlertAttempts(
  db: D1Database,
  stablecoinIds: readonly string[],
): Promise<Map<string, ReserveAdapterAlertAttempt[]>> {
  const attemptsByCoin = new Map<string, ReserveAdapterAlertAttempt[]>();
  for (const batch of chunkArray([...new Set(stablecoinIds)], D1_SAFE_IN_CLAUSE_BIND_LIMIT)) {
    const inClause = buildInClause(batch);
    const rows = await runWithOverloadRetry(() => db.prepare(
      `WITH ranked AS (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY stablecoin_id ORDER BY attempted_at DESC, id DESC
                ) AS rn
           FROM reserve_sync_attempt_history
          WHERE stablecoin_id IN (${inClause.sql})
       )
       SELECT stablecoin_id, attempted_at, status,
              json_extract(metadata, '$.failureCategory') AS failure_category,
              json_extract(metadata, '$.sourceTimestamp') AS source_timestamp,
              json_extract(metadata, '$.freshnessMode') AS freshness_mode
         FROM ranked JOIN reserve_sync_attempt_history USING (id)
        WHERE rn <= ?
        ORDER BY stablecoin_id ASC, rn ASC`,
    ).bind(...inClause.binds, RESERVE_ALERT_ATTEMPT_SCAN_LIMIT).all<ReserveAdapterAlertAttemptRow>());
    for (const row of rows.results ?? []) {
      if (typeof row.stablecoin_id !== "string" || !Number.isFinite(row.attempted_at)
        || typeof row.status !== "string") continue;
      const attempts = attemptsByCoin.get(row.stablecoin_id) ?? [];
      attempts.push({
        attemptedAt: row.attempted_at,
        status: row.status,
        failureCategory: typeof row.failure_category === "string" ? row.failure_category : null,
        sourceTimestamp: typeof row.source_timestamp === "number" && Number.isFinite(row.source_timestamp)
          ? row.source_timestamp
          : null,
        freshnessMode: typeof row.freshness_mode === "string" ? row.freshness_mode : null,
      });
      attemptsByCoin.set(row.stablecoin_id, attempts);
    }
  }
  return attemptsByCoin;
}

/** Effective source-age budget per configured coin; the coin/adapter policy owns the numbers. */
function resolveReserveAdapterSourceAgeBudgets(): Map<string, number> {
  const budgets = new Map<string, number>();
  for (const coin of SYNC_ORDERED_CONFIGURED_COINS) {
    const config = coin.liveReservesConfig;
    if (!config) continue;
    const adapter = getLiveReserveAdapterDefinition(config.adapter);
    const validation: LiveReserveAdapterValidationPolicy | undefined =
      adapter && "validation" in adapter ? adapter.validation : undefined;
    budgets.set(coin.id, resolveLiveReserveSourceAgeBudget(
      config.scoring?.maxSourceAgeSec,
      validation?.maxSourceAgeSec,
      LIVE_RESERVE_FRESHNESS_SEC,
    ).sourceAgeBudgetSec);
  }
  return budgets;
}

export async function runReservePostSyncWatchdog(
  db: D1Database,
  signal?: AbortSignal,
): Promise<CronResult> {
  const degradedReasons: string[] = [];
  const firedRuleIds: string[] = [];
  let driftCoinCount = 0;
  let fallbackCoinCount = 0;
  let maxSyncAgeSec: number | null = null;
  let persistentlyStaleIndependentCoinCount = 0;
  let maxPersistentlyStaleAgeSec = 0;
  let liveReserveMap: CollateralDriftCheckResult["liveReserveMap"] | null = null;

  try {
    throwIfAborted(signal);
    const drift = await checkCollateralDrift(db);
    throwIfAborted(signal);
    liveReserveMap = drift.liveReserveMap;
    driftCoinCount = drift.driftCoins.length;
    fallbackCoinCount = drift.fallbackCoins.length;
    if (drift.driftCoins.length > 0) {
      const driftSummary = drift.driftCoins
        .map((entry) => `${entry.id}: live=${entry.liveScore}, curated=${entry.curatedScore} (\u0394${entry.delta})`)
        .join("\n");
      logWorkerEventArgs("handler", "warn", `[live-reserves] Collateral drift detected:\n${driftSummary}`);
      firedRuleIds.push("reserve-collateral-drift");
    }
    if (drift.fallbackCoins.length > CURATED_FALLBACK_WARNING_COUNT_THRESHOLD) {
      logWorkerEventArgs("handler", "warn", `[live-reserves] ${drift.fallbackCoins.length} live-enabled coins using curated fallback`);
      firedRuleIds.push("reserve-curated-fallback");
    }

    const reservePublishedAt = Math.floor(Date.now() / 1000);
    // Publish an envelope every slot. An empty observed census cannot certify a
    // complete no-drift set, so it publishes an explicit non-continuous gap
    // instead of an `ok` source state (and instead of withholding the write: a
    // retained healthy envelope stays fresh for two producer intervals, which
    // would let the next publish inherit the pre-gap observation epochs and
    // report drift that began during the blind cycle).
    if (drift.observedIds.length > 0 || drift.fallbackCoins.length === 0) {
      const previousReserveSource = await getCache(db, SNAPSHOT_KEYS.reserve);
      const reserveSourceEnvelope = buildAlertReserveSourceEnvelope(
        drift.driftCoins.map((entry) => entry.id),
        previousReserveSource,
        {
          nowSec: reservePublishedAt,
          producerIntervalSec: CRON_INTERVALS["sync-live-reserves"],
          observedIds: drift.observedIds,
          unavailableIds: drift.fallbackCoins,
        },
      );
      const driftScores = buildReserveDriftScoreMap(drift.driftCoins);
      const serializedReserveSource = Object.keys(driftScores).length > 0
        ? { ...reserveSourceEnvelope, driftScores }
        : reserveSourceEnvelope;
      await setCache(db, SNAPSHOT_KEYS.reserve, JSON.stringify(serializedReserveSource), signal);
    } else {
      degradedReasons.push("reserve-drift-census-empty");
      // No previous envelope: continuity is broken, every observation epoch is
      // reset, and dispatch cold-seeds instead of adopting an empty drift set
      // as a verified no-drift result.
      const reserveSourceEnvelope = buildAlertReserveSourceEnvelope([], null, {
        nowSec: reservePublishedAt,
        producerIntervalSec: CRON_INTERVALS["sync-live-reserves"],
        observedIds: [],
        unavailableIds: drift.fallbackCoins,
      });
      await setCache(db, SNAPSHOT_KEYS.reserve, JSON.stringify(reserveSourceEnvelope), signal);
    }

    maxSyncAgeSec = await getMaxSyncAge(
      db,
      Math.floor(Date.now() / 1000),
      SYNC_ORDERED_CONFIGURED_COINS.map((coin) => coin.id),
    );
    throwIfAborted(signal);
  } catch (error) {
    rethrowIfAborted(error, signal);
    degradedReasons.push("drift-cache-age-check-failed");
    recordCronFailure("reserve-post-sync-watchdog", error, { metadata: { stage: "drift-cache-age" } });
  }

  let compositionCensus: {
    observedCoins: number;
    findings: ReturnType<typeof evaluateReserveCompositionCensus>["findings"];
  } | null = null;
  try {
    throwIfAborted(signal);
    // A failed drift read already staged its own degraded reason; never turn
    // the missing comparison map into an empty, healthy census observation.
    if (liveReserveMap) {
      const previousCensus = parseReserveCompositionCensusState(
        (await getCache(db, RESERVE_CENSUS_STATE_KEY, signal))?.value,
      );
      throwIfAborted(signal);
      const evaluation = evaluateReserveCompositionCensus(
        liveReserveMap,
        previousCensus.state ?? { version: 1, coins: {} },
      );
      await setCache(db, RESERVE_CENSUS_STATE_KEY, JSON.stringify(evaluation.state), signal);
      if (previousCensus.issue) {
        // Nothing can be diffed against unreadable state, so this run publishes
        // no census verdict; the fresh baseline only serves the next run.
        logWorkerEventArgs("handler", "warn", `[live-reserves] Composition census baseline unreadable (${previousCensus.issue}); reseeding it`);
        degradedReasons.push("composition-census-state-unreadable");
      } else {
        compositionCensus = { observedCoins: evaluation.observedCoins, findings: evaluation.findings };
        if (evaluation.findings.length > 0) {
          const summary = evaluation.findings
            .map((entry) => `${entry.stablecoinId}: ${entry.added.length} added, ${entry.removed.length} removed, share \u0394${entry.shareDriftPct}pt`)
            .join("\n");
          logWorkerEventArgs("handler", "warn", `[live-reserves] Composition census drift detected:\n${summary}`);
          firedRuleIds.push("reserve-composition-census-drift");
        }
      }
    }
  } catch (error) {
    rethrowIfAborted(error, signal);
    degradedReasons.push("composition-census-diff-failed");
    recordCronFailure("reserve-post-sync-watchdog", error, { metadata: { stage: "composition-census" } });
  }

  try {
    throwIfAborted(signal);
    const overview = await computeReserveCompositionOverview(db, Math.floor(Date.now() / 1000), resolveScheduledSlotPolicy("fourHourlyReserveSync"), undefined, { adapterReliability: false });
    throwIfAborted(signal);
    const persistentlyStale = overview.persistentlyStaleIndependentCoins;
    persistentlyStaleIndependentCoinCount = persistentlyStale.length;
    maxPersistentlyStaleAgeSec = persistentlyStale.length > 0 ? persistentlyStale[0].ageSec : 0;
    const shouldWarn =
      persistentlyStale.length > PERSISTENTLY_STALE_WARNING_COUNT_THRESHOLD
      || maxPersistentlyStaleAgeSec > PERSISTENTLY_STALE_WARNING_MAX_AGE_SEC;
    if (shouldWarn) {
      const staleSummary = persistentlyStale
        .map((entry) => `${entry.stablecoinId}: ${Math.round(entry.ageSec / DAY_SECONDS)}d`)
        .join("\n");
      logWorkerEventArgs("handler", "warn", `[live-reserves] Persistently-stale independent sources:\n${staleSummary}`);
      firedRuleIds.push("reserve-persistent-stale-warning");
    }
  } catch (error) {
    rethrowIfAborted(error, signal);
    degradedReasons.push("persistent-stale-overview-failed");
    recordCronFailure("reserve-post-sync-watchdog", error, { metadata: { stage: "persistent-stale-overview" } });
  }

  let syncDegradedCoinCount = 0;
  let reserveSyncById = new Map<string, ReserveSyncStateRecord>();
  try {
    throwIfAborted(signal);
    const configuredIds = SYNC_ORDERED_CONFIGURED_COINS.map((coin) => coin.id);
    reserveSyncById = await loadReserveSyncStateMap(db, configuredIds);
    throwIfAborted(signal);
    syncDegradedCoinCount = configuredIds.filter((id) => {
      const status = reserveSyncById.get(id)?.lastStatus;
      return status === "degraded" || status === "error";
    }).length;
    if (syncDegradedCoinCount > 0) firedRuleIds.push("reserve-sync-degraded");
  } catch (error) {
    rethrowIfAborted(error, signal);
    degradedReasons.push("reserve-sync-state-read-failed");
    recordCronFailure("reserve-post-sync-watchdog", error, { metadata: { stage: "reserve-sync-state" } });
  }

  let activeAlertReasons: string[] = [];
  let adapterAlert: {
    assessedAt: number;
    failedSources: ReserveAdapterAlertEvaluation["failedSources"];
    scoreIneligibleSources: ReserveAdapterAlertEvaluation["scoreIneligibleSources"];
    scoreIneligibleUnknownSources: ReserveAdapterAlertEvaluation["scoreIneligibleUnknownSources"];
    stalledSources: ReserveAdapterAlertEvaluation["stalledSources"];
    acknowledgedCoinIds: string[];
    raised: ReserveAdapterAlertRuleId[];
    recovered: ReserveAdapterAlertRuleId[];
  } | null = null;
  try {
    throwIfAborted(signal);
    // No configured state evidence means no alert evaluation either; never let a
    // failed state read above turn into an empty "healthy" assessment here.
    if (reserveSyncById.size > 0) {
      const nowSec = Math.floor(Date.now() / 1000);
      const previousState = parseReserveAdapterAlertState(
        (await getCache(db, RESERVE_ALERT_STATE_KEY, signal))?.value,
      );
      throwIfAborted(signal);
      const [attemptsByCoin, acknowledgedCoinIds, scoringEvidence] = await Promise.all([
        loadReserveAdapterAlertAttempts(db, [...reserveSyncById.keys()]),
        resolveAcknowledgedReserveFeedIds(db, reserveSyncById.values(), nowSec),
        loadPublishedReserveScoringEvidence(db, reserveSyncById, [...reserveSyncById.keys()], nowSec),
      ]);
      throwIfAborted(signal);
      const evaluation = evaluateReserveAdapterAlerts({
        nowSec,
        attemptsByCoin,
        sourceAgeBudgetByCoin: resolveReserveAdapterSourceAgeBudgets(),
        scoreIneligibleCoinIds: scoringEvidence.scoreIneligibleIds,
        scoreIneligibleUnknownCoinIds: scoringEvidence.unknownIds,
        acknowledgedCoinIds,
        previous: previousState.state ?? { version: 1, coins: {} },
      });
      await setCache(db, RESERVE_ALERT_STATE_KEY, JSON.stringify(evaluation.state), signal);
      if (previousState.issue) {
        // Reseeding repairs the next run, never a verdict against unreadable state.
        throw new Error(`Reserve adapter alert baseline unreadable (${previousState.issue}); reseeded for the next run`);
      }
      const activeRuleIds = new Set<ReserveAdapterAlertRuleId>();
      const alertReasons: string[] = [];
      for (const [coinId, state] of Object.entries(evaluation.state.coins)) {
        // A review removes current alert reasons, never the raw verdict or persisted flags.
        if (acknowledgedCoinIds.has(coinId)) continue;
        if (state.failureRaised) {
          activeRuleIds.add("reserve-adapter-failure-sustained");
          alertReasons.push(`reserve-adapter-failure-sustained:${coinId}`);
        }
        if (state.scoreIneligibleRaised) {
          activeRuleIds.add("reserve-score-ineligible-sustained");
          alertReasons.push(`reserve-score-ineligible-sustained:${coinId}`);
        }
        if (state.clockRaised) {
          activeRuleIds.add("reserve-source-clock-stalled");
          alertReasons.push(`reserve-source-clock-stalled:${coinId}`);
        }
      }
      if ([...scoringEvidence.unknownIds].some((coinId) => !acknowledgedCoinIds.has(coinId)
        || reserveSyncById.get(coinId)?.metadata?.failureCategory == null)) {
        degradedReasons.push("reserve-score-ineligible-evidence-unknown");
      }
      // Completed structural observations remain quality findings (ADR-31/42).
      activeAlertReasons = alertReasons;
      for (const ruleId of activeRuleIds) {
        if (!firedRuleIds.includes(ruleId)) firedRuleIds.push(ruleId);
      }
      if (evaluation.failedSources.length > 0 || evaluation.scoreIneligibleSources.length > 0
        || evaluation.stalledSources.length > 0) {
        logWorkerEventArgs("handler", "warn", `[live-reserves] Reserve adapter alerts: ${evaluation.failedSources.length} sustained failure(s), ${evaluation.scoreIneligibleSources.length} score-ineligible feed(s), ${evaluation.stalledSources.length} stalled source clock(s)`);
      }
      adapterAlert = {
        assessedAt: nowSec,
        failedSources: evaluation.failedSources,
        scoreIneligibleSources: evaluation.scoreIneligibleSources,
        scoreIneligibleUnknownSources: evaluation.scoreIneligibleUnknownSources,
        stalledSources: evaluation.stalledSources,
        acknowledgedCoinIds: [...acknowledgedCoinIds].sort(),
        raised: evaluation.raised,
        recovered: evaluation.recovered,
      };
    }
  } catch (error) {
    rethrowIfAborted(error, signal);
    degradedReasons.push("reserve-adapter-alert-evidence-read-failed");
    recordCronFailure("reserve-post-sync-watchdog", error, { metadata: { stage: "reserve-adapter-alerts" } });
  }

  let redemptionAlert = null;
  if (reserveSyncById.size > 0) {
    try {
      redemptionAlert = await checkRedemptionTransitions(db, reserveSyncById, signal);
      if (redemptionAlert?.losses.length) {
        firedRuleIds.push("reserve-redemption-unobserved");
        for (const { stablecoinId } of redemptionAlert.losses) {
          activeAlertReasons.push(`reserve-redemption-unobserved:${stablecoinId}`);
        }
      }
    } catch (error) {
      rethrowIfAborted(error, signal);
      degradedReasons.push("reserve-redemption-evidence-unavailable");
      recordCronFailure("reserve-post-sync-watchdog", error, { metadata: { stage: "redemption-evidence" } });
    }
  }

  const activeRuleIds = [...new Set(firedRuleIds)];
  // One quality object carries both findings: the per-coin adapter transitions
  // with their machine reason, plus every fired rule id. A rule already named
  // per coin is not repeated as a bare id.
  const qualityReasons = [
    ...activeAlertReasons,
    ...activeRuleIds.filter((ruleId) =>
      !activeAlertReasons.some((reason) => reason.startsWith(`${ruleId}:`))),
  ];
  return {
    status: degradedReasons.length > 0 ? "degraded" : "ok",
    itemCount: driftCoinCount + persistentlyStaleIndependentCoinCount,
    metadata: JSON.stringify({
      ...(degradedReasons.length > 0 ? { reason: degradedReasons[0] } : {}),
      degradedReasons,
      driftCoinCount,
      fallbackCoinCount,
      maxSyncAgeSec,
      persistentlyStaleIndependentCoinCount,
      maxPersistentlyStaleAgeSec,
      syncDegradedCoinCount,
      compositionCensus,
      redemptionAlert,
      reserveAdapterAlert: adapterAlert,
      activeAdapterAlertReasons: activeAlertReasons,
      reserveAdapterAlertThresholds: STATUS_RESERVE_ADAPTER_ALERT_THRESHOLDS,
      firedRuleIds: activeRuleIds,
      // Operator findings, not run outcomes: the sentinel lifts this into
      // `metadata.quality.sources` and the default `/api/status` run summary.
      ...(qualityReasons.length > 0
        ? {
            quality: {
              ...(activeAlertReasons.length > 0 ? { reason: "reserve-adapter-alert-raised" } : {}),
              reasons: qualityReasons,
            },
          }
        : {}),
    }),
  };
}
