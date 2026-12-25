import { SELECTOR_SNAPSHOT_DAILY_QUOTA, SITE_DATA_REQUEST_SAMPLES } from "./pages-storage";
import { CRON_EVENT_CACHE_PREFIX, BUDGET_SURFACE_CACHE_PREFIX, D1_CAPACITY_CACHE_KEY, D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY } from "./operational-cache-keys";
import { SAFETY_SCORE_CAPTURE_ARCHIVE_RETENTION_SEC } from "./safety-score-capture-archive";
import { MINT_BURN_RECONCILIATION_POLICY } from "./mint-burn-reconciliation-policy";
import { API_KEY_EMAIL_DELIVERY_RETENTION_DAYS } from "./ops-limits";

const DAY = 86_400;
/** Owned here (re-exported by request-attribution) so retention consumers avoid the API endpoint graph. */
export const REQUEST_ATTRIBUTION_RETENTION_DAYS = 35;
export const WORKER_CANARY_RUN_RETENTION_SEC = 14 * DAY;
/** Oldest cron run clock retained by housekeeping and offline gap diagnostics. */
export const CRON_RUNS_RETENTION_SEC = 7 * DAY;
/** Oldest slot-start evidence retained; per-lane delivery budgets must fit this window. */
export const CRON_SLOT_EXECUTIONS_RETENTION_SEC = 14 * DAY;

/** Limits are injected from worker/src/lib/bounded-prune.ts, never duplicated here. */
export interface RetentionLimits {
  batchLimit: number;
  runLimit: number;
}

export interface WindowedRetentionPolicy extends RetentionLimits {
  table: string;
  timestampColumn: string;
  windowSec: number;
  predicate: string;
  owner: string;
  permanent: false;
  clockFormat?: "utc-date";
  orderBy?: string;
  /** Multiple disjoint windows share ONE table budget. */
  windows?: readonly { windowSec: number; predicate: string }[];
  /** Sequential tables can share a single historical run ceiling. */
  budgetGroup?: string;
}

export interface PermanentRetentionPolicy {
  table: string;
  timestampColumn: string;
  windowSec: null;
  predicate: string;
  batchLimit: null;
  runLimit: null;
  owner: string;
  permanent: true;
}

export type RetentionPolicy = WindowedRetentionPolicy | PermanentRetentionPolicy | OwnerManagedRetentionPolicy;

const PRODUCER_HISTORY_WINDOWS = [
  { windowSec: 550 * DAY, predicate: "calendar_period IS NOT NULL" },
  { windowSec: 90 * DAY, predicate: "calendar_period IS NULL AND producer_kind = 'budget-only'" },
  { windowSec: 30 * DAY, predicate: "calendar_period IS NULL AND producer_kind != 'budget-only'" },
] as const;

export function producerHistoryRetentionPolicy(limits: RetentionLimits): WindowedRetentionPolicy {
  return {
    table: "worker_producer_history", timestampColumn: "completed_at", windowSec: 30 * DAY,
    predicate: "1 = 1", owner: "prune-cron-history", permanent: false,
    windows: PRODUCER_HISTORY_WINDOWS, ...limits,
  };
}

/** Worker-local evidence-window authorities are passed in without crossing runtimes. */
export function cronHistoryRetentionPolicies(
  limits: RetentionLimits & { smallBatchLimit: number; smallRunLimit: number },
  evidence: { safetyScoreJournalSec: number },
) {
  const policy = (
    table: string, timestampColumn: string, windowSec: number,
    options: Partial<WindowedRetentionPolicy> = {},
  ): WindowedRetentionPolicy => ({
    table, timestampColumn, windowSec, predicate: "1 = 1", owner: "prune-cron-history",
    permanent: false, ...limits, ...options,
  });
  return {
    cronRuns: policy("cron_runs", "started_at", CRON_RUNS_RETENTION_SEC),
    producerHistory: producerHistoryRetentionPolicy(limits),
    // The redundant IN names the partial terminal index's WHERE so SQLite can seek it;
    // the equality keeps 'closed'-only semantics ('cancelled' rows stay forensic evidence).
    repairTasks: policy("worker_repair_tasks", "updated_at", 7 * DAY, {
      predicate: "state = 'closed' AND state IN ('closed', 'cancelled')", batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    canaryRuns: policy("worker_canary_runs", "observed_at", WORKER_CANARY_RUN_RETENTION_SEC, { batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit }),
    recoveryCheckpoints: policy("worker_scheduled_checkpoints", "updated_at", 14 * DAY, {
      predicate: "state IN ('completed', 'failed', 'platform_abandoned')", batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    selectorSnapshotDailyQuota: policy(SELECTOR_SNAPSHOT_DAILY_QUOTA.table, SELECTOR_SNAPSHOT_DAILY_QUOTA.timestampColumn, 2 * DAY, { clockFormat: "utc-date" }),
    blockTimestampCache: policy("block_timestamp_cache", "updated_at", 14 * DAY),
    mintBurnSupplyReconciliation: policy("mint_burn_supply_reconciliation", "day_ts", MINT_BURN_RECONCILIATION_POLICY.retentionSec, {
      batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    slotExecutions: policy("cron_slot_executions", "slot_started_at", CRON_SLOT_EXECUTIONS_RETENTION_SEC),
    reserveContinuationExecutions: policy("reserve_continuation_executions", "finished_at", 14 * DAY, {
      predicate: "state = 'finished'", batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    v9EvalQueueExecutions: policy("v9_eval_queue_executions", "finished_at", 14 * DAY, {
      predicate: "state = 'finished'", batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    v9EvalRuns: policy("v9_eval_runs", "finished_at", 14 * DAY, {
      predicate: "state IN ('completed', 'failed', 'superseded')", batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    apiRequestConsumerStats: policy("api_request_consumer_stats", "bucket_start", REQUEST_ATTRIBUTION_RETENTION_DAYS * DAY, { batchLimit: limits.smallBatchLimit }),
    siteDataRequestStats: policy("site_data_request_stats", "bucket_start", REQUEST_ATTRIBUTION_RETENTION_DAYS * DAY, { batchLimit: limits.smallBatchLimit }),
    apiKeyRequestStats: policy("api_key_request_stats", "bucket_start", REQUEST_ATTRIBUTION_RETENTION_DAYS * DAY, { batchLimit: limits.smallBatchLimit }),
    apiKeyEmailGrants: policy("api_key_email_grants", "expires_at", API_KEY_EMAIL_DELIVERY_RETENTION_DAYS * DAY, {
      batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    apiKeyMonthlyUsage: policy("api_key_monthly_usage", "month_start", 400 * DAY, { batchLimit: limits.smallBatchLimit }),
    safetyScoreJournal: policy("safety_score_publication_journal", "published_at", evidence.safetyScoreJournalSec),
    safetyScoreAttempts: policy("safety_score_publication_attempts", "attempted_at", evidence.safetyScoreJournalSec),
    safetyScoreCaptureArchive: policy("safety_score_capture_archive", "published_at", SAFETY_SCORE_CAPTURE_ARCHIVE_RETENTION_SEC, {
      orderBy: "published_at ASC, generation_id ASC",
    }),
    apiRequestSourceSamples: policy("api_request_source_samples", "bucket_start", REQUEST_ATTRIBUTION_RETENTION_DAYS * DAY, {
      batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
    siteDataRequestSamples: policy(SITE_DATA_REQUEST_SAMPLES.table, SITE_DATA_REQUEST_SAMPLES.timestampColumn, REQUEST_ATTRIBUTION_RETENTION_DAYS * DAY, {
      batchLimit: limits.smallBatchLimit, runLimit: limits.smallRunLimit,
    }),
  };
}

/** Registry-owned SQL only; callers drain windows under one shared budget. Values stay bound. */
export function retentionDeleteStatement(
  policy: WindowedRetentionPolicy,
  nowSec: number,
  window: Pick<WindowedRetentionPolicy, "windowSec" | "predicate"> = policy.windows?.[0] ?? policy,
): {
  sql: string;
  bindsForLimit: (limit: number) => unknown[];
  batchLimit: number;
  runLimit: number;
} {
  const cutoff = nowSec - window.windowSec;
  const boundCutoff = policy.clockFormat === "utc-date" ? new Date(cutoff * 1000).toISOString().slice(0, 10) : cutoff;
  const where = `(${window.predicate} AND ${policy.timestampColumn} < ?)`;
  return {
    // SAFETY: table, columns, predicate and order are literal registry entries from this file; cutoff and limit are bound.
    sql: `DELETE FROM ${policy.table} WHERE rowid IN (SELECT rowid FROM ${policy.table} WHERE ${where} ORDER BY ${policy.orderBy ?? `${policy.timestampColumn} ASC`} LIMIT ?)`,
    bindsForLimit: (limit) => [boundCutoff, limit],
    batchLimit: policy.batchLimit,
    runLimit: policy.runLimit,
  };
}

export const TELEGRAM_RETENTION_WINDOWS = {
  alertAudit: 90 * DAY,
  usageDaily: 400 * DAY,
  chatDiagnostics: 90 * DAY,
  shortLivedChatCache: 7 * DAY,
  reEngagementWarningCache: 30 * DAY,
} as const;

export interface CacheRetentionPolicy {
  name: string;
  match: "prefix" | "exact";
  key: string;
  /** NULL means a reviewed retired namespace, independent of last write time. */
  windowSec: number | null;
  owner: "prune-detail-cache";
}

// No global cache TTL: product snapshots, provider ledgers and frozen detail
// rows must not be swept. These are telemetry-only namespaces and exact ops keys.
export const CACHE_RETENTION_POLICIES: readonly CacheRetentionPolicy[] = [
  { name: "cronEvents", match: "prefix", key: `${CRON_EVENT_CACHE_PREFIX}:`, windowSec: 30 * DAY, owner: "prune-detail-cache" },
  { name: "budgetSurfaceTelemetry", match: "prefix", key: BUDGET_SURFACE_CACHE_PREFIX, windowSec: 30 * DAY, owner: "prune-detail-cache" },
  { name: "d1CapacityTelemetry", match: "exact", key: D1_CAPACITY_CACHE_KEY, windowSec: 30 * DAY, owner: "prune-detail-cache" },
  { name: "d1GrowthTelemetry", match: "exact", key: D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY, windowSec: 30 * DAY, owner: "prune-detail-cache" },
  { name: "retiredMintBurnV1", match: "prefix", key: "mint-burn-flows:v1:", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredMintBurnV2", match: "prefix", key: "mint-burn-flows:v2:", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredMintBurnV3", match: "prefix", key: "mint-burn-flows:v3:", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredBlacklistSummaryV1", match: "exact", key: "blacklist:summary:producer:v1", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredBlacklistSummaryV2", match: "exact", key: "blacklist:summary:producer:v2", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredBlacklistSummaryV3", match: "exact", key: "blacklist:summary:producer:v3", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredBlacklistSummaryV4", match: "exact", key: "blacklist:summary:producer:v4", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredBlacklistGapMetricsV2", match: "prefix", key: "blacklist:gap-metrics:v2:", windowSec: null, owner: "prune-detail-cache" },
  { name: "retiredBlacklistGapMetricsProducerV2", match: "prefix", key: "blacklist:gap-metrics:producer:v2:", windowSec: null, owner: "prune-detail-cache" },
];

/** Domain owners remain the sole executable authority for specialized policies. */
export interface OwnerManagedRetentionPolicy {
  table: string;
  timestampColumn: string;
  windowSec: { authority: string; description: string };
  predicate: { authority: string; description: string };
  batchLimit: { authority: string };
  runLimit: { authority: string };
  owner: string;
  permanent: false;
  execution: "owner";
}

const PERMANENT_TABLE_CLOCKS = [
  ["admin_action_audit", "created_at", "admin audit"],
  ["api_key_audit_log", "created_at", "credential audit"],
  ["api_key_donor_claims", "claimed_at", "supporter claims"],
  ["api_key_donor_credits", "credited_at", "supporter-key donation credits"],
  ["api_key_donor_transfer_credits", "credited_at", "supporter-key transfer credit ledger"],
  ["blacklist_events", "timestamp", "blacklist event ledger"],
  ["blacklist_reconciliation_runs", "started_at", "blacklist reconciliation audit"],
  ["chain_supply_history", "snapshot_date", "chain supply archive"],
  ["daily_digest", "generated_at", "digest archive"],
  ["depeg_backfill_runs", "started_at", "depeg backfill audit"],
  ["depeg_events", "started_at", "depeg event archive"],
  ["depeg_pending_outcomes", "outcome_at", "depeg candidate audit"],
  ["depeg_resolver_event_repair_authorizations", "created_at", "DDR repair authorization"],
  ["depeg_resolver_event_repair_authorization_uses", "used_at", "DDR repair audit"],
  ["depeg_resolver_event_repair_authorization_consumptions", "consumed_at", "DDR repair audit"],
  ["depeg_resolver_first_publications_v2", "published_at", "DDR first publication"],
  ["depeg_resolver_incident_event_links", "linked_at", "DDR identity audit"],
  ["depeg_resolver_incident_lineage", "created_at", "DDR identity audit"],
  ["depeg_resolver_incident_policy_membership", "created_at", "DDR policy audit"],
  ["depeg_resolver_incident_revisions", "created_at", "DDR identity audit"],
  ["depeg_resolver_lock_opportunity_audit", "run_at", "DDR lock audit"],
  ["depeg_resolver_prediction_errata", "created_at", "DDR errata"],
  ["depeg_resolver_public_predictions", "created_at", "DDR public predictions"],
  ["depeg_resolver_publication_snapshot_errata", "created_at", "DDR publication audit"],
  ["depeg_resolver_publication_snapshot_finalizations", "finalized_at", "DDR publication audit"],
  ["depeg_resolver_publication_snapshot_refs", "published_at", "DDR publication audit"],
  ["depeg_resolver_publication_snapshots", "published_at", "DDR publication audit"],
  ["depeg_resolver_publication_snapshots_v2", "published_at", "DDR publication audit"],
  ["dex_native_shadow_quotes", "quoted_at", "stopped diagnostics; separately gated cleanup"],
  ["dex_native_shadow_quotes_v2", "quoted_at", "stopped diagnostics; separately gated cleanup"],
  ["dex_meteora_dlmm_shadow_quotes", "quoted_at", "stopped diagnostics; separately gated cleanup"],
  ["mint_burn_scan_coverage", "accepted_at", "finalized scan proof; lossless compaction, no age delete"],
  ["public_snapshot_archive", "archived_at", "public snapshot archive pointers"],
  ["public_snapshots", "created_at", "public snapshot archive"],
  ["safety_grade_history", "recorded_at", "legacy Safety history"],
  ["safety_score_history_v2", "recorded_at", "versioned Safety history"],
  ["stability_index", "computed_at", "legacy stability history"],
  ["status_transitions", "created_at", "status incident archive"],
  ["supply_history", "snapshot_date", "supply product history (D15)"],
  ["tape_events", "ts", "Tape product archive (D15)"],
] as const;

const PERMANENT_RETENTION_POLICIES: readonly PermanentRetentionPolicy[] = PERMANENT_TABLE_CLOCKS.map(
  ([table, timestampColumn, owner]) => ({
    table, timestampColumn, owner, permanent: true,
    windowSec: null, predicate: "no automatic age delete", batchLimit: null, runLimit: null,
  }),
);

// References document the existing rule; descriptions never build SQL or caps.
const OWNER_MANAGED_TABLES = [
  ["status_probe_runs", "created_at", "worker/src/cron/prune-status-probe-runs.ts", "90 days", "strict cutoff; 10,000 rows per invocation"],
  ["d1_capacity_observations", "observed_at", "worker/src/lib/status/d1-capacity-store.ts", "180 days", "hourly observation age"],
  ["stability_index_samples", "stored_at", "worker/src/cron/stability-index.ts", "90 days", "strict sample age"],
  ["reserve_composition_history", "fetched_at", "worker/src/lib/live-reserves/store-write.ts", "LIVE_RESERVE_HISTORY_RETENTION_SEC (30 days)", "protect frozen IDs and current/referenced attempts; bounded batches"],
  ["reserve_sync_attempt_history", "attempted_at", "worker/src/lib/live-reserves/store-write.ts", "LIVE_RESERVE_HISTORY_RETENTION_SEC (30 days)", "protect frozen IDs and current/referenced attempts; bounded batches"],
  ["mint_burn_events", "timestamp", "worker/src/cron/mint-burn/retention.ts", "8 days", "finalized pricing, Tape cursor and aggregate/frontier guards"],
  ["mint_burn_hourly", "hour_ts", "worker/src/cron/mint-burn/retention.ts", "95 days", "only once corresponding source rows are gone"],
  ["mint_burn_writer_epoch_hours", "hour_ts", "worker/src/cron/mint-burn/retention.ts", "95 days", "only once no hourly, raw-event or materialization-debt sibling remains for the hour"],
  ["mint_burn_supply_proofs", "checked_at", "worker/src/cron/mint-burn/retention.ts", "8 days", "range end older than raw retention and no retained event references"],
  ["report_card_evidence_journal", "recorded_at", "worker/src/lib/bounded-journal-store.ts", "BOUNDED_JOURNAL_RETENTION_SEC (45 days)", "age plus 32 rows per asset"],
  ["safety_score_v9_supply_attribution_journal", "recorded_at", "worker/src/lib/bounded-journal-store.ts", "BOUNDED_JOURNAL_RETENTION_SEC (45 days)", "age plus 32 rows per asset"],
  ["dependency_scenario_payload_chunks", "created_at", "worker/scripts/compute-dependency-scenarios.ts", "DEPENDENCY_SCENARIO_ORPHAN_GRACE_SEC (24 hours)", "protect latest/recent payloads, live writers and cached manifests; 500 chunks per run"],
  ["dex_liquidity_history", "snapshot_date", "worker/src/cron/dex-liquidity/persistence.ts", "DEX_LIQUIDITY_HISTORY_RETENTION_SEC (365 days)", "strict snapshot cutoff"],
  ["dex_price_challenger_publications_v2", "published_at", "worker/src/cron/dex-liquidity/challenger-publish.ts", "superseded sealed or abandoned beyond twice the scheduled wall-clock ceiling", "accepted-head protected; bounded child-before-parent cleanup"],
  ["yield_history", "recorded_at", "worker/src/cron/yield-sync/history.ts", "YIELD_HISTORY_RAW_DAYS (30 days)", "non-frozen IDs; matching daily close at least as new as raw row"],
  ["yield_history_daily", "snapshot_date", "worker/src/cron/yield-sync/history.ts", "YIELD_HISTORY_MAX_DAYS (365 days)", "non-frozen IDs; strict snapshot cutoff"],
  ["yield_source_decisions", "created_at", "worker/src/cron/yield-sync/history.ts", "AUDIT_DECISION_RETENTION_DAYS (30 days)", "DECISION_RETENTION_DELETE_PREDICATE: retention_reason = 'audit' AND COALESCE(source_switch, 0) != 1; bounded drain"],
  ["yield_source_decision_alternatives", "recorded_at", "worker/src/cron/yield-sync/history.ts", "AUDIT_DECISION_RETENTION_DAYS (30 days)", "only orphan alternatives with no matching selected decision"],
  ["scheduled_child_attempts", "slot_started_at", "worker/migrations/0260_scheduled_child_attempts.sql", "parent cron slot window (14 days)", "ON DELETE CASCADE from executing cron_slot_executions identity"],
  ["reserve_continuation_child_attempts", "terminal_at", "worker/migrations/0276_reserve_continuation_executions.sql", "parent Queue execution window (14 days after terminal)", "ON DELETE CASCADE from reserve_continuation_executions; active events are retained"],
  ["telegram_processed_updates", "received_at", "worker/src/cron/telegram/maintenance/telegram-retention-cleanup.ts", "7 days", "processed-update eligibility; 5,000 rows and time budget"],
  ["telegram_usage_daily", "day", "worker/src/cron/telegram/maintenance/telegram-retention-cleanup.ts", "400 days", "UTC date-string cutoff"],
  ["telegram_watcher_lifecycle_daily", "day", "worker/src/cron/telegram/maintenance/telegram-retention-cleanup.ts", "400 days", "UTC date-string cutoff"],
  ["telegram_chat_delivery_diagnostics", "updated_at", "worker/src/cron/telegram/maintenance/telegram-retention-cleanup.ts", "90 days", "strict updated_at cutoff"],
  ["telegram_change_log", "observed_at", "worker/src/cron/telegram/rollup/change-log.ts", "TELEGRAM_ALERT_POLICY.rollup.changeLogRetentionSec (8 days)", "strict observed_at cutoff; pruned by the roll-up scan"],
] as const;

const OWNER_MANAGED_RETENTION_POLICIES: readonly OwnerManagedRetentionPolicy[] = OWNER_MANAGED_TABLES.map(
  ([table, timestampColumn, owner, window, predicate]) => ({
    table, timestampColumn, owner, permanent: false, execution: "owner",
    windowSec: { authority: owner, description: window },
    predicate: { authority: owner, description: predicate },
    batchLimit: { authority: owner }, runLimit: { authority: owner },
  }),
);

export function retentionPolicyRegistry(
  limits: Parameters<typeof cronHistoryRetentionPolicies>[0],
  evidence: Parameters<typeof cronHistoryRetentionPolicies>[1],
): readonly RetentionPolicy[] {
  return [
    ...Object.values(cronHistoryRetentionPolicies(limits, evidence)),
    ...PERMANENT_RETENTION_POLICIES,
    ...OWNER_MANAGED_RETENTION_POLICIES,
  ];
}

/** Telegram legacy tables with no reader or writer since delivery v2; dropped by the Telegram legacy-table cleanup migration. */
const TELEGRAM_RETIRED_TABLE = "retired Telegram legacy table; no reader or writer, dropped by the cleanup migration";

/** Explicit non-append classifications; a newly clocked table must be reviewed. */
export const RETENTION_NON_APPEND_TABLES: Readonly<Record<string, string>> = {
  admin_idempotency_keys: "mutable request reservations",
  api_key_rate_limit: "request-owned rolling rate buckets",
  api_key_requests: "retired mutable request workflow; separately gated cleanup",
  api_key_request_rate_limit_v2: "retired self-serve limiter; no writer, class (i) operated drop",
  api_key_self_serve_email_claims: "retired keyed claims; separately gated cleanup",
  api_key_self_serve_issuance_limits: "retired self-serve limiter; no writer, class (i) operated drop",
  api_key_self_serve_revocations: "credential revocation state",
  api_keys: "mutable credential state",
  authoritative_vault_rates: "last-good per-asset state",
  blacklist_amount_repair_queue: "mutable repair queue",
  blacklist_current_balances: "current address balance state",
  blacklist_sync_state: "per-config cursors",
  cache: "mixed keyed cache; separately allowlisted namespace policies",
  cron_leases: "current lease state",
  cron_run_progress: "latest per-job progress",
  depeg_event_provenance: "one mutable provenance projection per event",
  depeg_pending: "in-flight candidate state",
  depeg_resolver_assessments: "updateable event/checkpoint/methodology identity",
  depeg_resolver_training_corpus: "trigger-maintained replaceable event/assessment rollup; source-owned lifetime",
  depeg_resolver_incidents: "mutable canonical incident lifecycle",
  depeg_resolver_prediction_lock_state: "mutable incident lock state",
  depeg_resolver_publication_snapshot_rows: "parent-owned publication projection; no independent clock",
  detail_cache_write_generations: "current per-asset write fence",
  dex_deployment_outcomes: "current per-deployment crawl evidence",
  dex_discovery_meta: "current discovery cursor",
  dex_liquidity: "current published per-asset rows",
  dex_liquidity_publication_generations: "generation/pointer-aware domain retention",
  dex_liquidity_run_rows: "generation-owned staging rows",
  dex_liquidity_scoring_stage_chunks: "generation-owned stage chunks",
  dex_liquidity_scoring_stages: "mutable stage lifecycle",
  dex_measured_execution_quote_cohorts: "generation-owned cohort-packed quote outcomes",
  dex_measured_execution_quotes: "generation-owned quote outcomes",
  dex_measured_execution_target_cohorts: "generation-owned cohort-packed captured targets",
  dex_measured_execution_targets: "generation-owned captured targets",
  dex_native_generation_quotes: "generation-owned quote outcomes",
  dex_native_generations: "generation/pointer-aware domain retention",
  dex_native_publication_pointers: "current publication pointers",
  dex_pool_registry: "current source pool state",
  dex_pool_staging: "retired mutable staging; separately gated cleanup",
  dex_price_challenger_heads_v2: "current per-asset challenger publication pointers",
  dex_price_challenger_payloads_v2: "publication-owned payload rows; challenger-publish.ts bounds pointer-aware and abandoned-generation cleanup",
  dex_price_challenger_snapshots: "current per-asset challenger snapshot",
  dex_price_challengers: "current challenger snapshot rows",
  dex_price_run_rows: "generation-owned price staging",
  dex_prices: "current per-asset price state",
  dex_source_pagination_state: "current source cursor",
  feedback_rate_limit: "request-owned rolling rate buckets",
  kv_config: "keyed configuration without a history clock",
  mint_burn_admission: "current per-config admission keyed by reviewed config fingerprint",
  mint_burn_config_deferral: "current config admission state",
  mint_burn_dirty_hours: "mutable materialization debt; only atomic rebuild settles each key",
  mint_burn_publication_policy: "singleton publication kill-switch and pause policy",
  mint_burn_run_state: "current per-job cursor",
  mint_burn_sync_state: "current per-config cursor",
  mint_burn_writer_epoch_coverage: "merged per-config writer proof segments; compacted by the accepted scan writer",
  mint_burn_supply_proof_configs: "durable current per-config supply-law fingerprint and removed-config tombstone; survives proof pruning",
  onchain_supply: "current per-chain supply state",
  price_cache: "current per-asset price state",
  pricing_provider_negative_cache: "retired current provider response state",
  pricing_provider_runtime_state: "current provider availability",
  redemption_backstop: "current per-asset publication",
  redemption_backstop_history: "replaceable daily close; redemption owner retains 90 days",
  redemption_backstop_run_rows: "generation-owned staging",
  redemption_backstop_runs: "mutable generation lifecycle",
  reserve_composition: "current per-asset reserve state",
  reserve_sync_state: "current per-asset attempt state",
  safety_score_public_manifests: "generation/version-owned derived representation; writer retires replaced selection with in-flight read grace",
  safety_score_public_fragments: "manifest-owned immutable fragments; cascade retirement from safety_score_public_manifests",
  safety_score_site_manifests: "generation/version/representation-owned derived website response; writer retires replaced selection with in-flight read grace",
  safety_score_site_fragments: "manifest-owned immutable website fragments; cascade retirement from safety_score_site_manifests",
  social_scorecard_daily_quota: "mutable per-day IP/global creation-attempt counters; shared/lib/pages-storage.ts owns bounded request-path pruning",
  status_discrepancy_state: "current discrepancy counters",
  status_state: "current status hysteresis state",
  stress_signal_history: "replaceable daily DEWS materialization",
  stress_signal_history_generations: "daily DEWS history ledger; each daily reconcile prunes days older than the 365-day history",
  stress_signal_publication_rows: "generation-owned publication buffer",
  stress_signals: "bounded rolling DEWS computation buffer",
  stress_signals_latest: "current per-asset DEWS publication",
  surface_publication_generations: "mutable generation/pointer lifecycle",
  telegram_digest_outbox: "mutable delivery lifecycle; dedicated outbox owner",
  telegram_jobs: "mutable delivery v2 job state (planning/ready/done); telegram-retention-cleanup prunes completed jobs with no rows after 90 days",
  telegram_reference_alert_plans: "mutable reference-aware planning state; terminal plans move to telegram_jobs",
  telegram_deliveries: "mutable delivery v2 rows (claim, attempts, terminal state); telegram-retention-cleanup prunes terminal rows by done_at after 90 days",
  telegram_rollup_state: "one upserted last-roll-up marker per chat; removed by /forget",
  telegram_preset_subscriptions: "current subscriber preferences",
  telegram_subscribers: "mutable subscriber lifecycle",
  telegram_subscriptions: "current subscriber preferences",
  telegram_watcher_lifecycle_events_daily: "upserted daily transition counters",
  telegram_adoption_client_quota: TELEGRAM_RETIRED_TABLE,
  telegram_adoption_daily: TELEGRAM_RETIRED_TABLE,
  telegram_adoption_ingress_quota: TELEGRAM_RETIRED_TABLE,
  telegram_adoption_retention_daily: TELEGRAM_RETIRED_TABLE,
  telegram_alert_dead_letters: TELEGRAM_RETIRED_TABLE,
  telegram_alert_job_target_items: TELEGRAM_RETIRED_TABLE,
  telegram_alert_job_targets: TELEGRAM_RETIRED_TABLE,
  telegram_alert_jobs: TELEGRAM_RETIRED_TABLE,
  telegram_alert_planning_subscribers: TELEGRAM_RETIRED_TABLE,
  telegram_alert_source_events: TELEGRAM_RETIRED_TABLE,
  telegram_alert_source_resolution_memberships: TELEGRAM_RETIRED_TABLE,
  telegram_alert_source_resolution_pages: TELEGRAM_RETIRED_TABLE,
  telegram_alert_source_resolution_targets: TELEGRAM_RETIRED_TABLE,
  telegram_alert_target_expiry_progress: TELEGRAM_RETIRED_TABLE,
  telegram_alert_target_plan_items: TELEGRAM_RETIRED_TABLE,
  telegram_alert_target_plan_pages: TELEGRAM_RETIRED_TABLE,
  telegram_alert_target_plans: TELEGRAM_RETIRED_TABLE,
  telegram_delivery_pauses: TELEGRAM_RETIRED_TABLE,
  telegram_freeze_alert_events: TELEGRAM_RETIRED_TABLE,
  telegram_freeze_alert_targets: TELEGRAM_RETIRED_TABLE,
  telegram_pending_alerts: TELEGRAM_RETIRED_TABLE,
  telegram_pending_disambiguation: TELEGRAM_RETIRED_TABLE,
  telegram_recap_preferences: TELEGRAM_RETIRED_TABLE,
  telegram_recap_targets: TELEGRAM_RETIRED_TABLE,
  telegram_transport_circuit: TELEGRAM_RETIRED_TABLE,
  telegram_transport_failure_observations: TELEGRAM_RETIRED_TABLE,
  telegram_webhook_operation_mutations: TELEGRAM_RETIRED_TABLE,
  v9_eval_chunks: "run-owned V9 evaluation staging blobs; pruned on select/supersession, >1h sweep at Seed/:52, and ON DELETE CASCADE from v9_eval_runs",
  worker_producer_heads: "current producer summaries",
  worker_producer_retained_counts: "trigger-maintained current retained-history counters per producer identity; zero rows persist with heads, no independent age delete",
  yield_coverage_review_dispositions: "mutable reviewed evidence dispositions",
  yield_data: "current selected-source yield state",
  yield_publication_generations: "mutable generation/pointer lifecycle",
};
