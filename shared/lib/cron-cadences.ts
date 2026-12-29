import { DAY_SECONDS } from "./time-constants";

/**
 * Cadence lengths (and slot offsets) for every cron lane.
 *
 * Split out of `cron-jobs.ts` so the Safety Score v9 evaluator can bind its
 * evidence-freshness bounds to real producer cadence without pinning the whole
 * schedule authority into the evaluation-build manifest. `cron-jobs.ts` remains
 * the ADR-7 schedule authority (expressions, trigger topology, job table,
 * connection budgets) and imports these numbers back, so every cadence value is
 * still authored exactly once.
 *
 * Editing a value here is a real evidence-freshness change and *should* rotate
 * the Safety Score v9 evaluation-build digest. Editing a cron expression, label,
 * or connection budget in `cron-jobs.ts` must not.
 *
 * Keys are durable slot identities (`cron_slot_executions.slot_key`), so a lane
 * keeps its key when its cadence changes: `hourlyYieldSync` runs every two
 * hours, `halfHourlyMintBurnExtended` hourly and `twoHourlyDexDiscovery` every
 * six.
 */
export const CRON_SCHEDULE_CADENCES = {
  quarterHourly: { intervalSec: 900, offsetSec: 0 },
  v9SupplyAttributionOffset: { intervalSec: 900, offsetSec: 8 * 60 },
  depegResolverOffset: { intervalSec: 900, offsetSec: 13 * 60 },
  v9PublicationOffset: { intervalSec: 3600, offsetSec: 22 * 60 },
  statusSelfCheckOffset: { intervalSec: 900, offsetSec: 9 * 60 },
  sixHourlyBlacklist: { intervalSec: 2 * 3600, offsetSec: 3 * 60 },
  halfHourlyMintBurnCritical: { intervalSec: 1800, offsetSec: 4 * 60 },
  twoHourlyDexDiscovery: { intervalSec: 6 * 3600, offsetSec: 6 * 60 },
  halfHourlyMintBurnExtended: { intervalSec: 3600, offsetSec: 18 * 60 },
  halfHourlyMeasuredExecution: { intervalSec: 1800, offsetSec: 0 },
  halfHourlyMeasuredExecutionSupplemental: { intervalSec: 1800, offsetSec: 15 * 60 },
  halfHourlyOffset: { intervalSec: 3600, offsetSec: 10 * 60 },
  halfHourlyChartsOffset: { intervalSec: 1800, offsetSec: 16 * 60 },
  dewsPsiOffset: { intervalSec: 1800, offsetSec: 26 * 60 },
  fourHourlyReserveSync: { intervalSec: 4 * 3600, offsetSec: 11 * 60 },
  hourlyYieldSync: { intervalSec: 2 * 3600, offsetSec: 55 * 60 },
  fourHourlyYieldSupplemental: { intervalSec: 4 * 3600, offsetSec: 25 * 60 },
  fiveMinuteTelegramAlerts: { intervalSec: 300, offsetSec: 2 * 60 },
  fiveMinuteReserveRecovery: { intervalSec: 300, offsetSec: 60 },
  digestTriggerPoll: { intervalSec: 300, offsetSec: 0 },
  daily0300Utc: { intervalSec: DAY_SECONDS, offsetSec: 3 * 3600 },
  daily0800Utc: { intervalSec: DAY_SECONDS, offsetSec: 8 * 3600 },
  // Durable slot keys keep their historical names; the physical digest window
  // is 08:29 / 08:33 UTC.
  daily0805Utc: { intervalSec: DAY_SECONDS, offsetSec: 8 * 3600 + 29 * 60 },
  daily0810Utc: { intervalSec: DAY_SECONDS, offsetSec: 8 * 3600 + 33 * 60 },
  monthlyYieldAudit: { intervalSec: 30 * 86400, offsetSec: 6 * 3600 },
} as const;

export const SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC = CRON_SCHEDULE_CADENCES.v9PublicationOffset.intervalSec;

// Config/prerequisite recovery keeps the original :01/:06/... opportunities,
// which are again every reserve-recovery slot.
const RESERVE_CONFIG_RECOVERY_CADENCE = CRON_SCHEDULE_CADENCES.fiveMinuteReserveRecovery;

export function isReserveConfigRecoverySlot(slotStartedAtSec: number): boolean {
  const { intervalSec, offsetSec } = RESERVE_CONFIG_RECOVERY_CADENCE;
  return Number.isSafeInteger(slotStartedAtSec) && (slotStartedAtSec - offsetSec) % intervalSec === 0;
}

export function isHourlyDexPriceSlot(slotStartedAtSec: number): boolean {
  return new Date(slotStartedAtSec * 1_000).getUTCMinutes() === 16;
}

export function isDexLiquidityPublicationSlot(slotStartedAtSec: number): boolean {
  return isHourlyDexPriceSlot(slotStartedAtSec);
}

export function isDailyDexShadowTargetPublicationSlot(slotStartedAtSec: number): boolean {
  const slot = new Date(slotStartedAtSec * 1_000);
  return slot.getUTCMinutes() === 16 && slot.getUTCHours() === 6;
}

/**
 * Producer cadences the Safety Score v9 fact-set extension binds evidence
 * freshness to. Kept beside the cadence table (rather than reading
 * `CRON_INTERVALS`) so the evaluator pins this module instead of the whole
 * schedule authority.
 *
 * DEX retains its reviewed two-hour baseline even though publication now runs
 * hourly: faster recovery must not tighten the existing four-hour evidence
 * window or the separate three-hour measured-history confidence window.
 * Tests pin that exception and match the other entries to `CRON_INTERVALS`.
 */
export const DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC = 4 * 3600;

export const V9_EVIDENCE_PRODUCER_INTERVAL_SEC = {
  "sync-live-reserves": CRON_SCHEDULE_CADENCES.fourHourlyReserveSync.intervalSec,
  "sync-stablecoins": CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec,
  "sync-dex-liquidity": DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC / 2,
  "sync-redemption-backstops": CRON_SCHEDULE_CADENCES.fourHourlyReserveSync.intervalSec,
} as const;
