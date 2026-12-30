# Runbook: Blacklist Sync

> **Agent navigation** — Incident response only: [Symptom](#symptom) · [First checks](#first-checks) · [Remediation](#remediation) · [Current-balance rebuild](#blacklist-current-balance-rebuild) · [Prevention](#prevention). Methodology, exposure projections, provider paths, event proof, storage, cursor state, producer flow, API and frontend contracts, and the long recovery procedures live in [Blacklist Sync Architecture](../process/blacklist-sync-architecture.md). [Public methodology](../blacklist-tracker.md) owns reader-facing interpretation.

## Symptom

Triggered by `StatusCause.code`:

- `blacklist_gaps_degraded` (missing-amount share ≥ 1%)
- `blacklist_gaps_stale` (missing-amount share ≥ 2%)
- `blacklist_gaps_recent` (info only: ≥ 5 gaps in the last 24h or queued EVM freezes within 72h, below the 1% share; never degrades status)

The thresholds live in `shared/lib/status-thresholds.ts`. Internal classification excludes non-Tron `blacklist` rows still `recoverable_pending` within `BLACKLIST_PROOF_CATCHUP_WINDOW_SEC` (72h) from the degrading share; its watch counts these plus gaps within 24h. Older or failed (`provider_failed` / `ambiguous`) freezes, Tron and destroy gaps retain ordinary accounting. Published gap counts/ratios still include all gaps and the ordinary 24h recent window.

## First checks

1. **Admin page → Debug sync state:** GET `/api/debug-sync-state` (Actions section: under Complete action catalog → Inspect, or in Recommended now while a blacklist gap cause is active). Shows last processed block per `config_key` (one row per contract/config, sorted by `config_key`).
2. **Config-level lag:** compare `config_key` rows, not only chain names. Same-symbol/same-chain deployments can have separate contract/config cursors, and new freeze-ledger snapshots are contract/config scoped.
3. **Stuck chain:** look for a `last_block` that has not advanced for many hours relative to network tip. Remember Tron `last_block` is a millisecond timestamp. The freshness watchdog independently raises `blacklist-config-stale` for any config whose `last_succeeded_at` is older than two six-hourly producer intervals (12h) or ahead of the watchdog clock, or that has never succeeded (including a never-succeeded config whose latest attempt is still `running` more than 15 minutes after `last_attempted_at`, labelled `latest run abandoned`), naming the config in the operator Telegram and in the run's `metadata.blacklistConfigWatch` conditions (`metadata.quality.reasons` carries only the `blacklist-config-stale` id). A `running` attempt inside those 15 minutes holds the config's previous alert state; once past 15 minutes, established configs fall back to their 12h `last_succeeded_at` budget.
   - **Never-succeeded configs** are exempt only while they onboard: the cursor has started and advanced within the last 12h, the latest attempt is within 12h, nothing was skipped, and there are no failures or the latest outcome is `incomplete`. `incomplete` alone proves nothing: an unverifiable log identity or an explorer-only range ends that way on every run without moving the cursor, so an alert on a recently attempted `incomplete` config means its cursor is frozen.
   - **Progress clock:** the watchdog keeps each never-succeeded config's cursor and last advance in the `operator-watch:blacklist-onboarding:v1` cache row. If it cannot read, parse or save that row, every blacklist config holds its previous state and the run reports `blacklist-config-watch-unavailable`. Deleting a corrupt row restarts each clock from that config's latest attempt.
4. **Circuit-open skips:** inspect recent `sync-blacklist` `cron_runs.metadata` for `apiErrorConfigs`, `apiErrorClasses`, budget exhaustion, or circuit-open source skips before resetting cursors.
5. **Upstream RPC health:** if a specific config is stuck, check the relevant provider lane for that chain/config (Dwellir/dRPC/chain RPC/Etherscan/TronGrid).

### Cron lane unavailable or abandoned

`sync-blacklist` runs at minute 03 of each even UTC hour. [Three shards](../process/blacklist-sync-architecture.md#schedule-and-runtime) cover a six-hour cycle. A successful slot can clear the latest **Unavailable** or **Abandoned** label while an individual config still trails its safe head. Check that config's cursor and last success. The row's `errors 1` counts consecutive errors. Keep freshness thresholds and cursors intact.

Compare `cron_runs` with `cron_slot_executions` and `worker_producer_history`: run rows retain seven days, slot rows provide a longer retained execution trail, and regular producer history retains 30 days of per-job outcomes, errors, versions, and `metadata_json`. Use the latter for a monthly pattern rather than assuming the short Crons workspace display window is the full incident history. Global `status_transitions` keeps longer history but its aggregate cron causes do not name individual jobs; direct operator freshness alerts retain only their latest state/cooldown in `cache`, not an append-only Telegram delivery history.

For a D1 internal/overload error, cursor reads, claims, finalization, event batches, and the final retained-decode diagnostic read already use the shared bounded retry helper. A terminal ordinary exception has no producer metadata, so a null `cron_runs.metadata` alone cannot identify its failing statement or prove that retries were absent. If the exception recurs, correlate its reference with Worker logs before expanding retry scope.

For an abandonment, inspect `metadata.progressStage`, `progressUpdatedAt`, `progressSnapshot`, and Worker activation timing using the [Cron Slot Abandonment runbook](./cron-slot-abandonment.md). A scan-stage snapshot precedes maintenance; it is not evidence that a historical repair tail exhausted the invocation. The blacklist lane has one serial producer and one declared live provider connection. A death before the first slot-heartbeat tick can leave the initial slot timestamp unchanged without proving a broken heartbeat loop.

## Remediation

Pick the narrowest repair that matches the First checks evidence. Never use `reset-blacklist-sync` for amount gaps, missed event families or transient provider failures.

- **Missed events after an event-family configuration fix:** run the guarded [config-scoped historical topic recovery](../process/blacklist-sync-architecture.md#config-scoped-historical-topic-recovery). It replays only the current configured topics inside an inclusive window ending at or below the existing EVM cursor and never changes sync state.
- **Stale or wrong current balances:** use the current-balance rebuild below.

### Blacklist Current-Balance Rebuild

The reviewed Ethereum USDT exception keeps an address eligible while it remains blocked after a wipe. Rebuild using finalized balance evidence dated by the observation and retain the 12-hour age boundary. Historical wipe amounts remain ledger evidence.

Use `worker/scripts/rebuild-blacklist-current-balances.ts` only after the source event set is complete:

1. Preview, then arm the writer pause with `--arm-writer-pause`; live changes require `--execute --confirm rebuild-blacklist-current-balances`; the target defaults to local D1, so pass `--remote` deliberately for the production ledger.
2. Wait for the `sync-blacklist` cron lease to expire. Live rebuilds check both the pause key and lease before provider work and again immediately before publication; dry-runs do not require those guards.
3. Run the rebuild as a dry-run first. Provider lookups still run, but D1 remains unchanged; inspect `failedCount` before proceeding.
4. Run the confirmed rebuild. More than 10% provider failures abort before D1 mutation. `--force` bypasses only this failure-rate guard and should be used only after reviewing the provider failures.
5. Verify current balances, then preview and execute `--clear-writer-pause`. Do not clear the pause after a failed rebuild until the retained rows have been checked.

Rebuilds refresh only active, non-destroyed, unambiguous records for the selected configured contract. The complete contract/config-scoped ledger stays in place, including released addresses, destroy snapshots, and other contracts on the same asset/chain. Observations reuse the runtime upsert policy: a transient `provider_failed` result retains the last resolved native/USD amounts, source, observation time, and last-success timestamp while updating attempts, failure streaks, and error metadata.

Both balance-maintenance tools first admit all observations into a unique `blacklist_balance_stage_<uuid>` scratch table, validate the admitted row count, then publish one bounded file import containing canonical derived-cache invalidation, a scoped `INSERT ... SELECT ... ON CONFLICT` upsert, and scratch-table removal. Wrangler treats each `--file` import as its own transaction; explicit `BEGIN TRANSACTION` / `COMMIT` statements are not emitted because D1 rejects them. Admission chunks may commit independently, but a failed admission leaves the authoritative ledger and its caches unchanged. Publication either commits both ledger updates and invalidation or neither. Caught failures remove the scratch table; if cleanup fails, the error names the scratch table for review. After an interrupted process, inspect and remove only its abandoned scratch table, never retained ledger rows.

Do not run older delete-and-replace revisions of either balance tool: they can erase retained scoped history and partially commit replacement rows.

#### KYC balance observation admission

`worker/scripts/reconcile-blacklist-current-balances-from-kyc-rip.ts` is dry-run by default and supports the runtime-configured USDT/Ethereum, USDC/Ethereum, and USDT/Tron scopes. Review the normalized count, asset/chain distribution, and `rowsToUpsert`; live admission requires `--execute --confirm worker/scripts/reconcile-blacklist-current-balances-from-kyc-rip.ts`. Unsupported, malformed, duplicate, or below-minimum normalized results do not reach staging. The tool writes current-state observations only, not event-time amounts, and never deletes rows absent from the provider response. A successful publication invalidates the canonical producer summary and gap-metric caches so the next summary request reads the changed D1 ledger without waiting for the next scheduled sync.

## Prevention

- **Historical amount gaps:** inspect provider/decoding evidence and the repair lane, not the cursor. Current balances cannot prove event-time amounts. For unresolved Tron rows, review [replay, zero and destroy proof](../process/blacklist-sync-architecture.md#event-and-coverage-rules); unavailable never means zero.
- **No repair attempts:** inspect `blacklist_amount_repair_queue.available_at`. Parked rows remain `status=retry` for seven days; deployment does not reset due times. `neverAttempted=0` and `repeatedFailures=0` can coexist with one or two attempts (`repeatedFailures` starts at three).
- **JPYC native amount resolved but USD missing:** `tracked` gaps include retained snapshots without USD even when no provider failed. With a fresh coin-specific quote, preview `npx tsx worker/scripts/one-shot-backfill.ts backfill-blacklist-current-balances --query 'stablecoin=JPYC&chainId=ethereum&limit=500&dryRun=true'`, then apply with `--execute --allow-atomic-import` and `dryRun=false` in the same query scope. This repairs current snapshots, not historical event USD or Tron event amounts.
- **Stale snapshot:** the total remains last-known successful value, not live confirmation. Use status/source distributions and `observed_at` age to choose a balance backfill, provider investigation or the next scheduled refresh.
- **Reset stop:** use `reset-blacklist-sync` only after debug-sync-state proves a stuck cursor, never for amount gaps or transient quality failures. [Cursor State](../process/blacklist-sync-architecture.md#cursor-state) owns units and safe-frontier rules; [Producer Flow](../process/blacklist-sync-architecture.md#producer-flow) owns scan/maintenance behavior.
- **Provider diagnosis:** inspect `sync-blacklist` run metadata (`blacklistProviderCalls`, `maxProviderSplitDepth`, `coverageOutcomeCounts`, `apiErrorConfigs`, `apiErrorClasses`, `etherscanLimiterRequestsPerSecond`, `tronLimiterRequestsPerSecond`). Rates describe the run's actual limiters. Per-config evidence is in `blacklist_sync_state`: `last_observed_safe_head`, `last_safe_head_observed_at`, `last_outcome`, `consecutive_failures`.
