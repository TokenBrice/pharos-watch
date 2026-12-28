import { CRON_SCHEDULE_CADENCES } from "./cron-cadences";
import { DAY_SECONDS } from "./time-constants";

export const SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC =
  60 * 60;
export const SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC =
  30 * 60;

/** Resolver pool and both natural/recovery connection reservations share this ceiling. */
export const REDEMPTION_BACKSTOP_RESOLVE_CONCURRENCY = 3;

export const TELEGRAM_SEND_CONCURRENCY = 4;
export const DEX_CURVE_FETCH_CONCURRENCY = 4;
export const DEX_SUBGRAPH_FETCH_CONCURRENCY = 4;
const DEX_SOURCE_MAX_CONNECTIONS = Math.max(DEX_CURVE_FETCH_CONCURRENCY, DEX_SUBGRAPH_FETCH_CONCURRENCY, 3);

export type CronGroupKey =
  | "quarter-hourly"
  | "five-minute"
  | "half-hourly"
  | "hourly"
  | "multi-hourly"
  | "daily"
  | "other";

interface CronScheduleDefinition {
  schedule: string;
  triggerSchedules?: readonly string[];
  intervalSec: number;
  offsetSec: number;
  calendarIdentity?: "utc-month";
  recoveryOpportunity?: { trigger: string; offsetSec: number };
  // Existing measured placement policy; reclassification requires workload review.
  cpuPlacement: "hourly-physical-required" | "sub-hourly-allowed";
}

/** Conditional publication recovery has its own fenced slot, while cadence stays hourly. */
export const V9_PUBLICATION_SECOND_CHANCE = {
  scheduleKey: "v9PublicationOffset",
  trigger: "52 * * * *",
  offsetSec: CRON_SCHEDULE_CADENCES.v9PublicationOffset.offsetSec + 30 * 60,
} as const;

/**
 * Cron expression + trigger topology for each lane. Cadence lengths and slot
 * offsets are imported from `cron-cadences.ts` (the Safety Score v9 evaluator
 * pins that module) so each number is authored once; this table stays the
 * ADR-7 schedule authority.
 */
export const CRON_SCHEDULE_DEFINITIONS = {
  // Paired hourly physical triggers, not "*/15 * * * *". Cloudflare caps Cron
  // expressions with intervals below one hour at 30 seconds of CPU time, and
  // this lane's sync-stablecoins leg parses the full DefiLlama payload and runs
  // price enrichment for every tracked coin. Under one sub-hourly expression the
  // isolate was killed mid `price-enrichment` on ~28% of slots (measured
  // 2026-08-21), which also starved the snapshot-supply/snapshot-chain-supply
  // tail that never got to start. Four hourly expressions keep the same :00/:15/
  // :30/:45 grid and the same logical 900s cadence while qualifying each
  // invocation for the 15-minute hourly CPU class.
  quarterHourly: {
    cpuPlacement: "hourly-physical-required",
    schedule: "*/15 * * * *",
    triggerSchedules: ["0 * * * *", "15 * * * *", "30 * * * *", "45 * * * *"],
    ...CRON_SCHEDULE_CADENCES.quarterHourly,
  },
  // A packet must precede the scoring clock: capture/completion clocks after
  // that clock are never admitted. The :08 opportunity normally provides the
  // :22 publication with an older packet that can be re-derived.
  // Fresh :16 preparation also requests the following :23 opportunity;
  // compilation may report bounded attribution-pending without applying packets
  // while that exact-source request remains unexpired. Keep this grid unchanged.
  // Paired hourly physical triggers preserve the :08/:23/:38/:53 grid above while
  // qualifying each invocation for the 15-minute hourly Cron CPU class. Under the
  // single sub-hourly expression the 30-second class killed the isolate on ~29% of
  // slots (measured 2026-08-21).
  v9SupplyAttributionOffset: {
    cpuPlacement: "hourly-physical-required",
    schedule: "8,23,38,53 * * * *",
    triggerSchedules: ["8 * * * *", "23 * * * *", "38 * * * *", "53 * * * *"],
    ...CRON_SCHEDULE_CADENCES.v9SupplyAttributionOffset,
  },
  // DDR used to follow supply attribution in the same isolate. After the CPU-class
  // fix, 43/45 post-rebalance V9-slot losses occurred when DDR loaded its large
  // review graph after capture. A separate zero-fetch invocation is the smallest
  // way to prevent those run-scoped heaps from overlapping; hourly aliases keep
  // its 15-minute cadence out of the sub-hourly 30-second CPU class. The same
  // Worker service may still reuse a warm isolate, so production observation is
  // required.
  depegResolverOffset: {
    cpuPlacement: "hourly-physical-required",
    schedule: "13,28,43,58 * * * *",
    triggerSchedules: ["13 * * * *", "28 * * * *", "43 * * * *", "58 * * * *"],
    ...CRON_SCHEDULE_CADENCES.depegResolverOffset,
  },
  // The one-shot V9 publication writer needs the hourly Cron CPU class; a single
  // hourly expression qualifies directly. :22 keeps the six-minute gap after
  // the :16 input preparation; a prepare that misses it is still admitted on
  // the next slot within SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC.
  // The :52 alias is a conditional second chance with its own fenced slot (see
  // V9_PUBLICATION_SECOND_CHANCE): Cloudflare can drop a delivery outright, and
  // the heavy Worker has no Queue catch-up.
  v9PublicationOffset: {
    cpuPlacement: "hourly-physical-required",
    schedule: "22 * * * *",
    triggerSchedules: ["22 * * * *", V9_PUBLICATION_SECOND_CHANCE.trigger],
    recoveryOpportunity: V9_PUBLICATION_SECOND_CHANCE,
    ...CRON_SCHEDULE_CADENCES.v9PublicationOffset,
  },
  // Paired hourly physical triggers for the hourly Cron CPU class. status-self-check
  // serializes a ~600KB status document, so the 30-second sub-hourly class killed
  // this isolate on ~29% of slots (measured 2026-08-21). The chain tail carried it:
  // data-invariant-canary and cron-staleness-watchdog were starved for stretches of
  // 75 and 90 minutes, blinding the very lanes that detect staleness.
  statusSelfCheckOffset: {
    cpuPlacement: "hourly-physical-required",
    schedule: "9,24,39,54 * * * *",
    triggerSchedules: ["9 * * * *", "24 * * * *", "39 * * * *", "54 * * * *"],
    ...CRON_SCHEDULE_CADENCES.statusSelfCheckOffset,
  },
  sixHourlyBlacklist: { cpuPlacement: "sub-hourly-allowed", schedule: "3 */2 * * *", ...CRON_SCHEDULE_CADENCES.sixHourlyBlacklist },
  halfHourlyMintBurnCritical: {
    cpuPlacement: "hourly-physical-required",
    schedule: "4,34 * * * *",
    triggerSchedules: ["4 * * * *", "34 * * * *"],
    ...CRON_SCHEDULE_CADENCES.halfHourlyMintBurnCritical,
  },
  twoHourlyDexDiscovery: { cpuPlacement: "sub-hourly-allowed", schedule: "6 */6 * * *", ...CRON_SCHEDULE_CADENCES.twoHourlyDexDiscovery },
  // Keep the minute-long extended scan clear of the DEX/V9 publication chain.
  // One hourly expression receives Cloudflare's hourly Cron CPU class. The
  // former combined sub-hourly expression was reconciled as platform-abandoned
  // on 2026-09-01; Workers analytics attributed those outcomes to memory (196),
  // not CPU (0), so CPU-class exhaustion was never proven.
  halfHourlyMintBurnExtended: {
    cpuPlacement: "hourly-physical-required",
    schedule: "18 * * * *",
    ...CRON_SCHEDULE_CADENCES.halfHourlyMintBurnExtended,
  },
  halfHourlyMeasuredExecution: {
    cpuPlacement: "hourly-physical-required",
    schedule: "0,30 * * * *",
    // Keep the logical :00/:30 evidence slots, but dispatch five minutes later
    // so this RPC-heavy graph does not overlap the rich quarter-hourly graph in
    // the same warm Worker isolate.
    triggerSchedules: ["5 * * * *", "35 * * * *"],
    ...CRON_SCHEDULE_CADENCES.halfHourlyMeasuredExecution,
  },
  // U-DEX-CAPACITY: a second bounded active EVM opportunity between the
  // original slots. Hourly aliases retain the CPU class and 3/6 peak.
  halfHourlyMeasuredExecutionSupplemental: {
    cpuPlacement: "hourly-physical-required",
    schedule: "15,45 * * * *",
    triggerSchedules: ["20 * * * *", "50 * * * *"],
    ...CRON_SCHEDULE_CADENCES.halfHourlyMeasuredExecutionSupplemental,
  },
  halfHourlyOffset: {
    cpuPlacement: "hourly-physical-required",
    schedule: "10 * * * *",
    ...CRON_SCHEDULE_CADENCES.halfHourlyOffset,
  },
  halfHourlyChartsOffset: {
    cpuPlacement: "hourly-physical-required",
    schedule: "16,46 * * * *",
    triggerSchedules: ["16 * * * *", "46 * * * *"],
    ...CRON_SCHEDULE_CADENCES.halfHourlyChartsOffset,
  },
  dewsPsiOffset: { cpuPlacement: "sub-hourly-allowed", schedule: "26,56 * * * *", ...CRON_SCHEDULE_CADENCES.dewsPsiOffset },
  fourHourlyReserveSync: { cpuPlacement: "sub-hourly-allowed", schedule: "11 */4 * * *", ...CRON_SCHEDULE_CADENCES.fourHourlyReserveSync },
  // Single hourly expression on purpose. Cloudflare caps Cron expressions with
  // intervals below one hour at 30 seconds of CPU time, and the yield source and
  // publication graph needs several minutes of runtime, so a twice-hourly expression
  // (":28,:58" or ":24,:54") gets the invocation killed mid `source-resolution`.
  // Recombining this into a sub-hourly expression requires the paired-trigger
  // form used by halfHourlyChartsOffset, which needs a physical
  // trigger beyond the reviewed budget. Even-hour :55 runs follow that hour's
  // :10 DEX source stage whose pools they read and stay clear of the :22 V9
  // publication, so the active safety identity does not roll over mid-run.
  // See docs/yield-intelligence-operations.md.
  hourlyYieldSync: { cpuPlacement: "sub-hourly-allowed", schedule: "55 */2 * * *", ...CRON_SCHEDULE_CADENCES.hourlyYieldSync },
  fourHourlyYieldSupplemental: {
    cpuPlacement: "sub-hourly-allowed",
    schedule: "25 */4 * * *",
    ...CRON_SCHEDULE_CADENCES.fourHourlyYieldSupplemental,
  },
  fiveMinuteTelegramAlerts: {
    cpuPlacement: "sub-hourly-allowed",
    schedule: "2,7,12,17,22,27,32,37,42,47,52,57 * * * *",
    ...CRON_SCHEDULE_CADENCES.fiveMinuteTelegramAlerts,
  },
  fiveMinuteReserveRecovery: {
    cpuPlacement: "sub-hourly-allowed",
    schedule: "1,6,11,16,21,26,31,36,41,46,51,56 * * * *",
    ...CRON_SCHEDULE_CADENCES.fiveMinuteReserveRecovery,
  },
  digestTriggerPoll: { cpuPlacement: "sub-hourly-allowed", schedule: "*/5 * * * *", ...CRON_SCHEDULE_CADENCES.digestTriggerPoll },
  // Preserve the 03:00 logical daily slot while moving its physical invocation
  // off the quarter-hourly + measured-execution :00 collision.
  daily0300Utc: {
    cpuPlacement: "sub-hourly-allowed",
    schedule: "0 3 * * *",
    triggerSchedules: ["3 3 * * *"],
    ...CRON_SCHEDULE_CADENCES.daily0300Utc,
  },
  daily0800Utc: { cpuPlacement: "sub-hourly-allowed", schedule: "0 8 * * *", ...CRON_SCHEDULE_CADENCES.daily0800Utc },
  // Slot keys stay `daily0805Utc` / `daily0810Utc` (durable lease, liveness and
  // trigger identity); the digest window itself runs at 08:29 / 08:33 UTC.
  daily0805Utc: { cpuPlacement: "sub-hourly-allowed", schedule: "29 8 * * *", ...CRON_SCHEDULE_CADENCES.daily0805Utc },
  daily0810Utc: { cpuPlacement: "sub-hourly-allowed", schedule: "33 8 * * *", ...CRON_SCHEDULE_CADENCES.daily0810Utc },
  monthlyYieldAudit: {
    cpuPlacement: "sub-hourly-allowed", schedule: "0 6 1 * *", calendarIdentity: "utc-month",
    ...CRON_SCHEDULE_CADENCES.monthlyYieldAudit,
  },
} as const satisfies Record<keyof typeof CRON_SCHEDULE_CADENCES, CronScheduleDefinition>;

export const CRON_CONNECTION_BUDGET = {
  maxPerTrigger: 6,
  failAt: 6,
  fullForNewFetchHeavyWorkAt: 5,
} as const;

/**
 * Growth limits for the reviewed cron topology. Raising either limit requires
 * the consolidation/rebalance and execution-substrate review in the cron
 * trigger policy.
 *
 * The physical-trigger gate counts deployed Cloudflare expressions, which is
 * deliberately not a count of logical lanes. Splitting one sub-hourly comma
 * expression into several single-minute hourly expressions adds physical
 * triggers without adding any scheduled work, connection pressure, or fetch
 * surface: it only moves those invocations from Cloudflare's sub-hourly Cron
 * CPU class (30 s default, 5 min maximum on Paid) into the 15-minute hourly
 * class; both Workers configure `cpu_ms = 300000`. ADR-20 raised the
 * gate from 25 to 34 for quarterHourly, v9SupplyAttributionOffset, and
 * statusSelfCheckOffset; ADR-21 raised it to 35 for the missed one-shot
 * v9PublicationOffset writer. Removing the neutral DEX `:40` trigger lowered
 * the reviewed topology to 34; ADR-22 raises it to 38 to isolate the zero-fetch
 * DDR heap from supply attribution; the same review pairs the existing mint/
 * burn cadence for one net expression, bringing the topology to 39. ADR-23
 * pairs the extended mint/burn cadence after same-version production runs were
 * platform-abandoned (attributed to CPU then; analytics later showed memory
 * outcomes, not CPU), bringing the topology to 40 without adding logical work,
 * fetch surface, or connection pressure.
 *
 * Dated note (2026-09-17, P2-09, 80aa18d0b): the hourly-alias split of the
 * RPC-heavy measured-execution lane moved the physical count from 40 to 41.
 * This was accounting-only: no added logical work, fetch surface, or connection
 * pressure. Per ADR-10, such alias/accounting-only changes are recorded as a
 * dated note here, not a new ADR. The binding constraints remain the
 * fetch-capable-entry and per-trigger connection limits below, plus
 * Cloudflare's 1,000-Cron-Triggers-per-account (Workers Paid) platform ceiling.
 *
 * Dated note (2026-10-23, WS8 slower non-price cadences): hourly V9
 * publication and hourly extended mint/burn retire the `:52` and `:48`
 * aliases, moving the physical count from 43 to 41. Slowing reserve recovery,
 * DEX discovery and yield changes expressions, not their count.
 *
 * Dated note (2026-10-23, #1614): a dropped `:22` delivery cost the hourly V9
 * publication about two hours, so the `:52` alias returns as a conditional
 * second chance that skips neutrally once the hour has an accepted
 * publication. Zero connections; the physical count moves from 41 to 42.
 */
export const CRON_GROWTH_HEADROOM_POLICY = {
  maxPhysicalTriggersBeforeRebalance: 43,
  // The digest publication watchdog is a one-connection serial sidecar on the
  // existing status lane; admit that reviewed entry without changing trigger
  // topology or the per-trigger peak (33). The 2026-10-07 redemption review
  // corrected `sync-redemption-backstops` from a declared weight of 0 to its
  // measured serial RPC peak of 1 (earnUSD queue observation); that is an
  // accounting correction of existing work, not new fetch surface, so the
  // reviewed count moves to 34 with per-trigger peaks unchanged (3/6, 2/6).
  // U-DEX-CAPACITY adds two hourly expressions and another schedule-bound
  // 3/6 entry for the existing shared job. Fetch-capable jobs are deduplicated,
  // so the ceiling remains 34. Neither existing 5/6 DEX slot gains work.
  // WS4/D12 admits one private project-tape service-binding fetch (2026-10-18):
  // dewsPsiOffset rises 0/6 -> 1/6; no expressions or headroom-full slots added.
  // 2026-10-20: move due Aave work into the stablecoins serial tail; shared
  // supplemental identity deduplicates the added schedule-bound reservation.
  // No new fetch surface, triggers or peak pressure (quarterHourly stays 4/6).
  // 2026-12-04: the one-connection serial cron-liveness kick (one claimed GitHub
  // dispatch per hour across both roles) takes the last reviewed entry (35/35)
  // without raising any trigger's peak or adding expressions.
  maxFetchCapableEntriesBeforeRebalance: 35,
  maxHeadroomFullTriggersBeforeRebalance: 2,
  queuesOrWorkflowsReview: {
    p95DurationMs: 10 * 60 * 1000,
    fanoutPerRun: 1_000,
    connectionPressureAt: 5,
  },
} as const;

export type CronScheduleKey = keyof typeof CRON_SCHEDULE_DEFINITIONS;
export type CronScheduleExpression = (typeof CRON_SCHEDULE_DEFINITIONS)[CronScheduleKey]["schedule"];

/**
 * Jobs that intentionally share one logical `cron_runs.job` identity across
 * more than one scheduled runner slot. Each listed slot needs its own exact
 * connection-budget entry even though status and lease identity stay shared.
 */
export const SHARED_SCHEDULED_JOB_IDENTITIES = {
  "cron-sentinel": ["statusSelfCheckOffset", "halfHourlyChartsOffset", "fourHourlyReserveSync", "daily0300Utc"],
  "daily-digest": ["digestTriggerPoll", "daily0805Utc"],
  "weekly-recap": ["digestTriggerPoll", "daily0810Utc"],
  "snapshot-supply": ["quarterHourly", "daily0800Utc"],
  "snapshot-psi": ["quarterHourly", "daily0800Utc"],
  "snapshot-public-dataset": ["quarterHourly", "daily0800Utc"],
  "sync-cl-exit-depth": ["halfHourlyMeasuredExecution", "halfHourlyMeasuredExecutionSupplemental", "daily0810Utc"],
  "sync-yield-supplemental": ["quarterHourly", "hourlyYieldSync", "fourHourlyYieldSupplemental"],
  "fetch-tbill-rate": ["hourlyYieldSync", "daily0800Utc"],
} as const satisfies Record<string, readonly CronScheduleKey[]>;
export type CronTriggerMode = "shared" | "isolated";
export type CronStatusImpact = "critical" | "watch";
export type CronFreshnessSurface = "consumer" | "none";

const _cronSchedules: Record<string, CronScheduleExpression> = {};
const _cronTriggerSchedules: Record<string, readonly string[]> = {};
for (const [scheduleKey, definition] of Object.entries(CRON_SCHEDULE_DEFINITIONS)) {
  _cronSchedules[scheduleKey] = definition.schedule;
  _cronTriggerSchedules[scheduleKey] =
    "triggerSchedules" in definition
      ? [...definition.triggerSchedules]
      : [definition.schedule];
}

export const CRON_SCHEDULES = Object.freeze(_cronSchedules as Record<CronScheduleKey, CronScheduleExpression>);
/**
 * Physical Cloudflare trigger expressions. A logical cadence may use multiple
 * hourly expressions so each invocation receives the hourly Cron CPU class
 * while status and slot identity retain the aggregate cadence.
 */
export const CRON_TRIGGER_SCHEDULES = Object.freeze(
  _cronTriggerSchedules as Record<CronScheduleKey, readonly string[]>,
);

export interface CronGroupDefinition {
  key: CronGroupKey;
  title: string;
  badge: string;
  description: string;
}

export interface CronJobDefinition {
  job: string;
  label: string;
  group: CronGroupKey;
  intervalSec: number;
  scheduleKey: CronScheduleKey;
  triggerMode: CronTriggerMode;
  /** Maximum simultaneous outbound fetches under the repo's six-per-trigger budget. */
  maxConnections?: number;
  /** Jobs with the same trigger and concurrency group are chained, so their peak is max(), not sum(). */
  connectionGroup?: string;
  /** Whether this job publishes data whose age is meaningful to consumers. */
  freshnessSurface?: CronFreshnessSurface;
  operatorFreshness?: { observation: "completed-run"; staleAfterIntervals: number };
  operatorCompletionGraceSec?: number;
  operatorSuccessfulFindingsAttention?: boolean;
  operatorRecoveryDependencies?: readonly { rootCacheKey: string; dependentCacheKey: string }[];
}

export interface CronJobMeta extends CronJobDefinition {
  schedule: CronScheduleExpression;
  statusImpact: CronStatusImpact;
  freshnessSurface: CronFreshnessSurface;
}

export interface CronConnectionBudgetDefinition {
  /** Override when side work runs less often than its containing trigger. */
  intervalSec?: number;
  job: string;
  label: string;
  scheduleKey: CronScheduleKey;
  /** Maximum simultaneous outbound fetches under the repo's six-per-trigger budget. */
  maxConnections: number;
  /** Work with the same trigger and connection group is chained, so its peak is max(), not sum(). */
  connectionGroup?: string;
  /** False for scheduled side work that is not represented as a separate cron_runs job. */
  statusTracked: boolean;
  notes?: string;
}

export interface CronConnectionBudgetMeta extends CronConnectionBudgetDefinition {
  schedule: CronScheduleExpression;
  intervalSec: number;
}

type CronJobDefinitionInput = Omit<CronJobDefinition, "intervalSec"> & {
  intervalSec?: number;
  statusImpact?: CronStatusImpact;
};

export const CRON_GROUPS: readonly CronGroupDefinition[] = [
  {
    key: "quarter-hourly",
    title: "15-minute slot",
    badge: "*/15",
    description: "Core ingestion, FX rates, and cache-dependent supply snapshots on the shared 15-minute lane.",
  },
  {
    key: "five-minute",
    title: "5-minute slot",
    badge: "~5 min",
    description:
      "Telegram alert dispatch with a dedicated connection pool, plus reserve cohort recovery with independently fenced continuation invocations.",
  },
  {
    key: "half-hourly",
    title: "30-minute slot",
    badge: "~30 min",
    description:
      "Dedicated DEX chart and measured-execution lanes, decoupled DEWS/PSI publication, and the isolated mint/burn critical trigger.",
  },
  {
    key: "hourly",
    title: "Hourly slot",
    badge: "~1h",
    description:
      "DEX source stage and scoring, Safety Score V9 input/publication, plus the isolated mint/burn extended trigger.",
  },
  {
    key: "multi-hourly",
    title: "Multi-hour slot",
    badge: "2-6h",
    description:
      "Isolated slower lanes: 2-hour core yield publication, 4-hour reserve/redemption/Kinesis and supplemental yield, plus 6-hour DEX discovery and critical blacklist sync.",
  },
  {
    key: "daily",
    title: "Daily slot",
    badge: "daily",
    description:
      "03:00 retention pruning plus 08:00 snapshots/monitors, 08:29 digest, and 08:33 weekly recap lanes.",
  },
  {
    key: "other",
    title: "Other cadence",
    badge: "unmapped",
    description: "Fallback bucket for jobs that do not yet have status-page display metadata.",
  },
] as const;

const CRON_JOB_DEFINITIONS_BASE: readonly CronJobDefinitionInput[] = [
  {
    job: "sync-stablecoins",
    label: "Stablecoin sync",
    group: "quarter-hourly",
    scheduleKey: "quarterHourly",
    triggerMode: "shared",
    statusImpact: "critical",
    maxConnections: 4, // Intake and supplemental families retain the slot reservation; primary provider fanout is lower for Worker heap headroom.
    connectionGroup: "quarter-hourly-chain",
  },
  {
    job: "sync-stablecoin-charts",
    label: "Stablecoin charts",
    group: "half-hourly",
    intervalSec: 3600,
    scheduleKey: "halfHourlyChartsOffset",
    triggerMode: "shared",
    maxConnections: 1, // Single DL stablecoincharts/all fetch
    connectionGroup: "half-hourly-scoring-charts-chain",
  },
  {
    job: "sync-fx-rates",
    label: "FX rates",
    group: "quarter-hourly",
    intervalSec: 1800, // Trigger fires every 15 min; the generation-fenced publication bucket is 30 min and TTL-gates corroboration sources.
    scheduleKey: "quarterHourly",
    triggerMode: "shared",
    statusImpact: "critical",
    maxConnections: 3, // Secondary FX races three mirrors; Chainlink feed pipelines are also bounded at three.
    connectionGroup: "quarter-hourly-chain",
  },
  {
    job: "stability-index",
    label: "PSI compute",
    group: "half-hourly",
    scheduleKey: "dewsPsiOffset",
    triggerMode: "shared",
    maxConnections: 0, // DB-only computation
    connectionGroup: "dews-psi-chain",
  },
  {
    job: "compute-dews",
    label: "DEWS compute",
    group: "half-hourly",
    scheduleKey: "dewsPsiOffset",
    triggerMode: "shared",
    maxConnections: 0, // DB-only computation
    connectionGroup: "dews-psi-chain",
  },
  {
    job: "project-tape",
    label: "Tape projector",
    group: "half-hourly",
    scheduleKey: "dewsPsiOffset",
    triggerMode: "shared",
    maxConnections: 1, // Private placed executor fetch; in-process rollback uses zero.
    connectionGroup: "dews-psi-chain",
  },
  {
    job: "reserve-recovery",
    label: "Reserve recovery",
    group: "five-minute",
    scheduleKey: "fiveMinuteReserveRecovery",
    triggerMode: "isolated",
    statusImpact: "critical",
    freshnessSurface: "none",
    maxConnections: REDEMPTION_BACKSTOP_RESOLVE_CONCURRENCY, // Serial phases: reserve adapters 2, redemption resolver pool 3
    connectionGroup: "reserve-recovery-chain",
  },
  {
    job: "status-self-check",
    label: "Status self-check",
    group: "quarter-hourly",
    scheduleKey: "statusSelfCheckOffset",
    triggerMode: "isolated",
    maxConnections: 2, // Optional D1 REST + GraphQL phase; monitor/status probes remain serial
    connectionGroup: "status-self-check-chain",
  },
  {
    job: "data-invariant-canary",
    label: "Data invariant canary",
    group: "quarter-hourly",
    scheduleKey: "statusSelfCheckOffset",
    triggerMode: "isolated",
    maxConnections: 0, // DB/cache-only structural checks; no outbound fetches
    connectionGroup: "status-self-check-chain",
  },
  {
    job: "cron-sentinel",
    label: "Cron sentinel",
    group: "quarter-hourly",
    scheduleKey: "statusSelfCheckOffset",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: 1, // One serial map-manifest fetch or operator alert; D1 reads are local binding work.
    connectionGroup: "status-self-check-chain",
  },
  {
    job: "dispatch-telegram-alerts",
    operatorFreshness: { observation: "completed-run", staleAfterIntervals: 2 },
    label: "Telegram alerts",
    group: "five-minute",
    scheduleKey: "fiveMinuteTelegramAlerts",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: TELEGRAM_SEND_CONCURRENCY, // Telegram sendMessage batches run with SEND_BATCH_SIZE=4
    connectionGroup: "five-minute-telegram-chain",
  },
  {
    job: "telegram-degradation-watchdog",
    label: "Telegram degradation watchdog",
    group: "five-minute",
    scheduleKey: "fiveMinuteTelegramAlerts",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: 1, // DB inspection plus one serial durable-broker webhook retry
    connectionGroup: "five-minute-telegram-chain",
  },
  {
    job: "telegram-pulse-snapshot",
    label: "Telegram pulse snapshot",
    group: "five-minute",
    scheduleKey: "fiveMinuteTelegramAlerts",
    triggerMode: "isolated",
    maxConnections: 0, // DB-only materialization for the public pulse endpoint
    connectionGroup: "five-minute-telegram-chain",
  },
  {
    job: "sync-blacklist",
    label: "Blacklist sync",
    group: "multi-hourly",
    scheduleKey: "sixHourlyBlacklist",
    // Three 2-hour cohort shards cover the full roster within the preserved 6-hour logical SLA.
    intervalSec: 6 * 3600,
    triggerMode: "isolated",
    statusImpact: "critical",
    maxConnections: 1, // Rate-limited sequential Etherscan/TronGrid/RPC calls
  },
  {
    job: "sync-mint-burn",
    label: "Mint/burn critical",
    group: "half-hourly",
    scheduleKey: "halfHourlyMintBurnCritical",
    triggerMode: "isolated",
    statusImpact: "critical",
    maxConnections: 3, // Three concurrent transaction-context POSTs; other RPC work is serial
  },
  {
    job: "sync-mint-burn-extended",
    label: "Mint/burn extended",
    group: "hourly",
    scheduleKey: "halfHourlyMintBurnExtended",
    triggerMode: "isolated",
    maxConnections: 3, // Three concurrent transaction-context POSTs; other RPC work is serial
  },
  {
    job: "sync-dex-discovery",
    label: "DEX pool discovery",
    group: "multi-hourly",
    scheduleKey: "twoHourlyDexDiscovery",
    triggerMode: "isolated",
    maxConnections: 2, // Curve census fetches run serially within the discovery budget
  },
  {
    job: "sync-cl-exit-depth",
    label: "CL exit depth",
    group: "half-hourly",
    scheduleKey: "halfHourlyMeasuredExecution",
    triggerMode: "isolated",
    maxConnections: 3, // Three EVM lanes; native Solana/Sui follow serially on the base slot. Supplemental/daily EVM keep the same peak.
  },
  {
    job: "sync-dex-liquidity-stage",
    operatorSuccessfulFindingsAttention: true,
    label: "DEX liquidity source stage",
    group: "hourly",
    intervalSec: 3600,
    scheduleKey: "halfHourlyOffset",
    triggerMode: "isolated",
    maxConnections: DEX_SOURCE_MAX_CONNECTIONS, // Curve/subgraph peak; serial direct families peak at 3, price refresh at 1.
  },
  {
    job: "sync-dex-liquidity",
    operatorSuccessfulFindingsAttention: true,
    operatorRecoveryDependencies: [{ rootCacheKey: "dex-liquidity", dependentCacheKey: "dews" }],
    label: "DEX liquidity scoring",
    group: "hourly",
    intervalSec: 3600,
    scheduleKey: "halfHourlyChartsOffset",
    triggerMode: "shared",
    maxConnections: DEX_SOURCE_MAX_CONNECTIONS, // D1-only consumer; bounded inline source recovery reuses the stage's Curve/subgraph peak.
    connectionGroup: "half-hourly-scoring-charts-chain",
  },
  {
    job: "sync-yield-data",
    label: "Yield sync",
    group: "multi-hourly",
    scheduleKey: "hourlyYieldSync",
    triggerMode: "isolated",
    // Stale rankings are public-critical (`yieldData` criticality in the
    // data-surface descriptors, and /status maps stale rankings to
    // public-critical), so a failed run must not be filed as a watch-only job.
    statusImpact: "critical",
    maxConnections: 3, // Metal X reads three pinned XPR rows together; everything else peaks at two (DL pools come from the sync-dex-liquidity-stage cache)
  },
  {
    job: "sync-yield-supplemental",
    label: "Yield supplemental sync",
    group: "multi-hourly",
    scheduleKey: "fourHourlyYieldSupplemental",
    triggerMode: "isolated",
    maxConnections: 3, // Serial families: Beefy, Royco details and Aave RPC each peak at 3; hourly parity adds 1 in its separate chain.
  },
  {
    // Runs on the quarter-hourly trigger after a safe stablecoins cache write.
    // The daily 08:00 UTC trigger is a safety-net fallback.
    // intervalSec stays DAY_SECONDS because the job only writes one snapshot per day.
    job: "snapshot-supply",
    label: "Supply snapshot",
    group: "quarter-hourly",
    intervalSec: DAY_SECONDS,
    scheduleKey: "quarterHourly",
    triggerMode: "shared",
    maxConnections: 0, // DB-only snapshot from cached stablecoins data
    connectionGroup: "quarter-hourly-chain",
  },
  {
    job: "snapshot-chain-supply",
    label: "Chain supply snapshot",
    group: "quarter-hourly",
    intervalSec: DAY_SECONDS,
    scheduleKey: "quarterHourly",
    triggerMode: "shared",
    maxConnections: 0,
    connectionGroup: "quarter-hourly-chain",
  },
  {
    job: "sync-v9-supply-attribution",
    label: "V9 supply attribution",
    group: "quarter-hourly",
    intervalSec: SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC,
    scheduleKey: "v9SupplyAttributionOffset",
    triggerMode: "isolated",
    // 3 is the attribution child peak (three EVM lanes; native phases follow
    // serially). After the generation settles, the same invocation runs the
    // deployment-supply-census shadow lane (3 serial chain tasks) on the
    // remaining slot time. It raises no peak and owns no separate budget row:
    // a second 3-connection phase allowed to overlap attribution would reach
    // 6/6 while `check:cron-connections` still reported 3/6, so the lane must
    // stay serial. Budget: docs/worker-and-api-limits.md#safety-score-production-budgets.
    maxConnections: 3,
    connectionGroup: "v9-supply-attribution-chain",
  },
  {
    job: "compute-safety-score-v9",
    label: "V9 publication compiler",
    group: "hourly",
    intervalSec: SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC,
    scheduleKey: "v9PublicationOffset",
    triggerMode: "isolated",
    maxConnections: 0,
    connectionGroup: "v9-publication-chain",
  },
  {
    job: "prepare-safety-score-v9-input",
    label: "V9 compiler input",
    group: "hourly",
    // Prepares on the :16 DEX publication tick; :46 ticks skip unless they
    // published a late stage or the hour's :16 capture never committed.
    intervalSec: SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC,
    scheduleKey: "halfHourlyChartsOffset",
    triggerMode: "shared",
    maxConnections: 3, // Transfer materiality observes up to three chains after the exact input is built.
    connectionGroup: "half-hourly-charts-chain",
  },
  {
    job: "compute-depeg-resolver",
    label: "Depeg Duration Resolver",
    group: "quarter-hourly",
    scheduleKey: "depegResolverOffset",
    triggerMode: "isolated",
    maxConnections: 0,
    connectionGroup: "depeg-resolver-chain",
  },
  {
    job: "snapshot-safety-grade-history",
    label: "Safety grade snapshot",
    group: "daily",
    scheduleKey: "daily0800Utc",
    triggerMode: "shared",
    maxConnections: 0, // DB-only snapshot
  },
  {
    job: "fetch-tbill-rate",
    label: "T-bill rate",
    group: "daily",
    // Canonical daily refresh. Every benchmark descriptor (USD, EFFR, and each
    // native currency feed) runs on every invocation — there is no weekly or
    // per-currency bucketing, so one failed 08:00 run leaves every keyed row
    // inside the same 48h NR window. `intervalSec` stays DAY_SECONDS because the
    // hourly yield lane re-invokes this job only as a retry, gated on the
    // published registry carrying no market observation younger than 24h; those
    // retries are skipped_neutral when the daily run already refreshed.
    intervalSec: DAY_SECONDS,
    scheduleKey: "daily0800Utc",
    triggerMode: "shared",
    maxConnections: 1, // Sequential benchmark fetches; the daily run and the hourly yield-lane retry serialize on this chain.
    connectionGroup: "daily-0800-fetch-chain",
  },
  {
    job: "snapshot-psi",
    label: "PSI snapshot",
    group: "daily",
    scheduleKey: "daily0800Utc",
    triggerMode: "shared",
    maxConnections: 0, // DB-only snapshot
  },
  {
    job: "snapshot-public-dataset",
    label: "Public dataset snapshot",
    group: "daily",
    scheduleKey: "daily0800Utc",
    triggerMode: "shared",
    maxConnections: 0, // D1 read + D1 write; no outbound fetches
  },
  {
    job: "sync-usds-status",
    operatorCompletionGraceSec: 2 * 3600,
    label: "USDS status",
    group: "daily",
    scheduleKey: "daily0800Utc",
    triggerMode: "shared",
    maxConnections: 1, // Sequential Etherscan eth_getStorageAt + eth_call probes
    connectionGroup: "daily-0800-fetch-chain",
  },
  {
    job: "sync-live-reserves",
    label: "Live reserve sync",
    group: "multi-hourly",
    scheduleKey: "fourHourlyReserveSync",
    triggerMode: "shared",
    maxConnections: 2, // Serial coins, adapter max2; Morpho uses serial 32-call chunks; the later redemption pool sets the chain peak
    connectionGroup: "reserve-sync-chain",
  },
  {
    job: "sync-redemption-backstops",
    label: "Redemption backstops",
    group: "multi-hourly",
    scheduleKey: "fourHourlyReserveSync",
    triggerMode: "shared",
    maxConnections: REDEMPTION_BACKSTOP_RESOLVE_CONCURRENCY, // Independent resolvers; each observer drains one request before the next
    connectionGroup: "reserve-sync-chain",
  },
  {
    job: "sync-kinesis-supply",
    label: "Kinesis supply",
    group: "multi-hourly",
    scheduleKey: "fourHourlyReserveSync",
    triggerMode: "shared",
    maxConnections: 1, // 2 sequential Kinesis Horizon fetches (KAU + KAG)
    // Runs beside the reserve-adapter chain, not behind it, so its peak adds
    // to the trigger total instead of folding into max().
    connectionGroup: "reserve-kinesis-chain",
  },
  {
    job: "daily-digest",
    label: "Daily digest",
    group: "daily",
    scheduleKey: "daily0805Utc",
    triggerMode: "shared",
    maxConnections: 1, // Anthropic, map readiness/media upload, Twitter, then Telegram (all sequential)
    connectionGroup: "digest-chain",
  },
  {
    job: "weekly-recap",
    label: "Weekly recap",
    group: "daily",
    intervalSec: 604800,
    scheduleKey: "daily0810Utc",
    triggerMode: "shared",
    maxConnections: 1, // Anthropic LLM call, then Telegram post (sequential)
    connectionGroup: "weekly-recap",
  },
  {
    job: "yield-coverage-audit",
    label: "Yield coverage audit",
    group: "other",
    scheduleKey: "monthlyYieldAudit",
    triggerMode: "isolated",
    maxConnections: 1,
  },
  {
    // Dwellir trial observation lane. Watch-tier on purpose: a parity finding is
    // evidence for the provider decision, not a public data surface, so it must
    // never register as availability-impacting or public-impacting (ADR-32
    // separates admin-watch from public-critical).
    job: "observe-rpc-provider-parity",
    label: "RPC provider parity",
    group: "multi-hourly",
    scheduleKey: "hourlyYieldSync",
    triggerMode: "shared",
    statusImpact: "watch",
    freshnessSurface: "none",
    maxConnections: 1, // Strictly serial probe: one request in flight, one chain at a time
  },
  {
    job: "prune-status-probe-runs",
    label: "Status probe TTL prune",
    group: "daily",
    scheduleKey: "daily0300Utc",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: 0, // DB-only DELETE
  },
  {
    job: "prune-cron-history",
    label: "Cron history TTL prune",
    group: "daily",
    scheduleKey: "daily0300Utc",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: 0, // DB-only DELETE of cron_runs + cron_slot_executions
  },
  {
    job: "prune-detail-cache",
    label: "Detail cache orphan/stale prune",
    group: "daily",
    scheduleKey: "daily0300Utc",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: 0, // DB-only scan + DELETE of detail:* cache rows
  },
  {
    job: "telegram-inactive-cleanup",
    label: "Telegram inactive subscriber cleanup",
    group: "daily",
    intervalSec: 7 * DAY_SECONDS,
    scheduleKey: "daily0300Utc",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: 0, // DB-only cascade DELETE per inactive chat
  },
  {
    job: "telegram-retention-cleanup",
    label: "Telegram audit retention cleanup",
    group: "daily",
    scheduleKey: "daily0300Utc",
    triggerMode: "isolated",
    freshnessSurface: "none",
    maxConnections: 0, // DB-only retention DELETEs and target reconciliation
  },
] as const;

export const CRON_JOB_DEFINITIONS: readonly CronJobMeta[] = CRON_JOB_DEFINITIONS_BASE.map((definition) => {
  const intervalSec = definition.intervalSec ?? CRON_SCHEDULE_DEFINITIONS[definition.scheduleKey].intervalSec;
  return {
    ...definition,
    intervalSec,
    schedule: CRON_SCHEDULES[definition.scheduleKey],
    statusImpact: definition.statusImpact ?? "watch",
    freshnessSurface: definition.freshnessSurface ?? "consumer",
  };
});

const CRON_CONNECTION_BUDGET_ONLY_DEFINITIONS: readonly CronConnectionBudgetDefinition[] = [
  {
    job: "price-corroboration",
    label: "Price observation collection",
    intervalSec: 900,
    scheduleKey: "statusSelfCheckOffset",
    maxConnections: 4, // Hourly peak; quarter-hour address, contract, Jupiter and DEX phases are serial.
    connectionGroup: "status-self-check-chain",
    statusTracked: false,
    notes:
      "Every 15 minutes after monitors, serially refreshes exact DEX, exact-address, DefiLlama-contract and Jupiter observations whose quote lifetime is one publication; broad fallback corroboration remains hourly at :09.",
  },
  {
    job: "telegram-registration-reconciliation",
    label: "Telegram registration reconciliation",
    scheduleKey: "fiveMinuteTelegramAlerts",
    maxConnections: 1,
    connectionGroup: "five-minute-telegram-chain",
    statusTracked: false,
    notes:
      "Best-effort command, profile, and webhook reconciliation runs serially before dispatch when 15-minute cache markers expire.",
  },
  {
    job: "telegram-digest-outbox-drain",
    label: "Telegram digest outbox drain",
    scheduleKey: "digestTriggerPoll",
    maxConnections: 1,
    connectionGroup: "digest-trigger-poll-chain",
    statusTracked: false,
    notes:
      "Retries immutable Telegram daily/weekly digest editions without regenerating copy and surfaces ambiguous sends for operator reconciliation.",
  },
  {
    job: "safety-map-producer-kick",
    label: "Safety map producer kick",
    intervalSec: DAY_SECONDS,
    scheduleKey: "digestTriggerPoll",
    maxConnections: 1,
    connectionGroup: "digest-trigger-poll-chain",
    statusTracked: false,
    notes:
      "Between 06:20 and 08:00 UTC, serially reads the Safety Score map manifest and, when it is not today's, dispatches the map workflow in ensure mode (at most three times a day, 15 minutes apart) so the map lands before the 08:29 digest.",
  },
  ...(["digestTriggerPoll", "v9SupplyAttributionOffset"] as const).map((scheduleKey) => ({
    job: "cron-liveness-kick",
    label: "Cron liveness monitor kick",
    intervalSec: 14_400,
    scheduleKey,
    maxConnections: 1,
    connectionGroup: "cron-liveness-kick",
    statusTracked: false,
    notes:
      "Both Workers' fastest owned lanes claim one D1 cache slot per 4-hour UTC window and dispatch the consolidated cron-liveness workflow once, so either role stalling is still reported; only the claimant records telemetry.",
  })),
  {
    job: "digest-trigger-poll",
    label: "Manual digest trigger poll",
    scheduleKey: "digestTriggerPoll",
    maxConnections: 1,
    connectionGroup: "digest-trigger-poll-chain",
    statusTracked: false,
    notes:
      "Polls the force-run cache key every 5 minutes; when pending, it runs daily-digest under the existing daily-digest lease.",
  },
] as const;

export const CRON_CONNECTION_BUDGET_ENTRIES: readonly CronConnectionBudgetMeta[] = [
  ...CRON_JOB_DEFINITIONS_BASE.flatMap((definition) => {
    const sharedScheduleKeys = (SHARED_SCHEDULED_JOB_IDENTITIES as Partial<
      Record<string, readonly CronScheduleKey[]>
    >)[definition.job];
    return (sharedScheduleKeys ?? [definition.scheduleKey]).map((scheduleKey) => ({
      job: definition.job,
      label: definition.label,
      scheduleKey,
      maxConnections: definition.maxConnections ?? 0,
      connectionGroup: definition.connectionGroup,
      statusTracked: true,
    }));
  }),
  ...CRON_CONNECTION_BUDGET_ONLY_DEFINITIONS,
].map((definition) => ({
  ...definition,
  schedule: CRON_SCHEDULES[definition.scheduleKey],
  intervalSec: ("intervalSec" in definition ? definition.intervalSec : undefined)
    ?? CRON_SCHEDULE_DEFINITIONS[definition.scheduleKey].intervalSec,
}));

/** ADR-26: one non-cron executor of existing reserve work, not another cron lane. */
export const RESERVE_CONTINUATION_CONNECTION_BUDGET = {
  surface: "reserve-continuation",
  worker: "public",
  maxConnections: Math.max(...CRON_CONNECTION_BUDGET_ENTRIES
    .filter((entry) => entry.scheduleKey === "fiveMinuteReserveRecovery").map((entry) => entry.maxConnections)),
  postSettlementSendConnections: 1,
  producerScheduleKeys: ["fourHourlyReserveSync", "fiveMinuteReserveRecovery"],
} as const;

/** Job name → expected interval in seconds, derived from definitions. */
export const CRON_INTERVALS = Object.freeze(
  Object.fromEntries(CRON_JOB_DEFINITIONS.map((item) => [item.job, item.intervalSec])) as Record<string, number>,
);

export const DEX_LIQUIDITY_STAGE_LEAD_SEC =
  CRON_SCHEDULE_DEFINITIONS.halfHourlyChartsOffset.offsetSec -
  CRON_SCHEDULE_DEFINITIONS.halfHourlyOffset.offsetSec;

const CRON_JOB_META_BY_ID = new Map(CRON_JOB_DEFINITIONS.map((definition) => [definition.job, definition]));

export function getCronJobMeta(job: string): CronJobMeta | null {
  return CRON_JOB_META_BY_ID.get(job) ?? null;
}


export function getCronStatusImpact(job: string): CronStatusImpact {
  return getCronJobMeta(job)?.statusImpact ?? "watch";
}

/**
 * Neutral-skip `metadata.reason` values that prove the period's write-once
 * artifact already exists. Each is recorded only after a successful precheck
 * read found the artifact (for example today's `public_snapshots` row), so a
 * fresh `skipped_neutral` run carrying one of these reasons is positive
 * evidence that the period's output exists — unlike a generic admission skip,
 * which proves nothing about the period (ADR-29). Cron-health availability,
 * its bounded history lookup, and the admin cron lanes all resolve neutral
 * skips through this single vocabulary (ADR-32).
 */
export const PROVEN_SATISFIED_NEUTRAL_SKIP_REASONS: readonly string[] = [
  // snapshot-psi / snapshot-public-dataset same-day catch-up precheck.
  "same_day_snapshot_exists",
  // weekly-recap already-generated precheck.
  "weekly-recap-exists",
  // Supplemental catch-up readback validates every current family artifact.
  "supplemental-catch-up-not-due",
];

export function isProvenSatisfiedNeutralSkipReason(reason: unknown): boolean {
  return typeof reason === "string" && PROVEN_SATISFIED_NEUTRAL_SKIP_REASONS.includes(reason);
}

function normalizeCronSlotStartedAt(timestampSec: number, intervalSec: number, offsetSec = 0): number {
  if (!Number.isFinite(timestampSec) || !Number.isFinite(intervalSec) || intervalSec <= 0) {
    return Math.floor(Date.now() / 1000);
  }

  const shifted = timestampSec - offsetSec;
  return Math.floor(shifted / intervalSec) * intervalSec + offsetSec;
}

/**
 * The hourly V9 publication's `:52` trigger publishes only when no publication
 * was accepted since the top of its hour (the `:22` slot was missed, abandoned,
 * skipped, held or failed). It claims its own `:52` slot, so a finished failed
 * `:22` row cannot deduplicate it and its delivery lag is measured from :52.
 * The logical cadence (and every pinned evidence budget) stays hourly.
 */
export function isV9PublicationSecondChanceTrigger(cron: string | null | undefined): boolean {
  return cron === V9_PUBLICATION_SECOND_CHANCE.trigger;
}

/** Slot identity for one physical delivery; only a second-chance alias differs from the logical slot. */
export function getCronSlotStartedAtForTrigger(
  scheduleKey: CronScheduleKey,
  cron: string,
  scheduledTimeMs?: number | null,
): number {
  const definition: CronScheduleDefinition = CRON_SCHEDULE_DEFINITIONS[scheduleKey];
  const opportunity = definition.recoveryOpportunity;
  if (!opportunity || opportunity.trigger !== cron) {
    return getCronSlotStartedAtForSchedule(scheduleKey, scheduledTimeMs);
  }
  const rawTimestampSec = Number.isFinite(scheduledTimeMs)
    ? Math.floor(Number(scheduledTimeMs) / 1000)
    : Math.floor(Date.now() / 1000);
  return normalizeCronSlotStartedAt(
    rawTimestampSec, definition.intervalSec, opportunity.offsetSec,
  );
}

export function getCronSlotStartedAtForSchedule(
  scheduleKey: CronScheduleKey | null | undefined,
  scheduledTimeMs?: number | null,
): number {
  const definition: CronScheduleDefinition | null = scheduleKey ? CRON_SCHEDULE_DEFINITIONS[scheduleKey] : null;
  const intervalSec = definition?.intervalSec;
  const offsetSec = definition?.offsetSec ?? 0;
  const rawTimestampSec = Number.isFinite(scheduledTimeMs)
    ? Math.floor(Number(scheduledTimeMs) / 1000)
    : Math.floor(Date.now() / 1000);

  if (!intervalSec) {
    return rawTimestampSec;
  }

  if (definition?.calendarIdentity === "utc-month") {
    const shiftedTimestampSec = rawTimestampSec - offsetSec;
    const shiftedDate = new Date(shiftedTimestampSec * 1000);
    const shiftedMonthStartSec = Math.floor(Date.UTC(
      shiftedDate.getUTCFullYear(),
      shiftedDate.getUTCMonth(),
      1,
    ) / 1000);
    return shiftedMonthStartSec + offsetSec;
  }

  return normalizeCronSlotStartedAt(rawTimestampSec, intervalSec, offsetSec);
}
