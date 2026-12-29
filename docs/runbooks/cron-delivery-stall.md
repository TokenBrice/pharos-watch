# Scheduled delivery stall

## Evidence and prerequisite

`scheduled_delivery_stalled` means at least one of the three canonical short-cadence lanes has had no actual start for strictly more than 600 seconds; strictly more than 1200 seconds is stale. Reserve recovery, Telegram and digest polls all run every five minutes, and each must deliver. The historical `lastFiveMinuteStartedAt` field (now the oldest lane's latest start) and delivery budgets are unchanged. `scheduler_liveness_unavailable` means missing, future, or unreadable evidence, not healthy delivery. When the slot-start query itself was rejected (`slot-start-query-failed` with `readFailed: true`; an invalid observation clock was read and still degrades) the cause is `info` and holds the status rather than colouring it, on `/api/status` and on the public data-refresh component ([Overall status](../status-dashboard.md#overall-status)); the external delivery monitor still reads the field. `/api/health` and authenticated `/api/status?refresh=live` read this without waiting for a cron. Silence on any one canonical lane escalates even while the others start; a lane with no retained start is `scheduler_liveness_unavailable`. Hourly activity cannot clear the gate. Edge caching and polling can add visibility lag.

`heavy_scheduled_delivery_stalled` independently checks `schedulerLiveness.heavy`: the fastest lane owned by `worker: "heavy"` in `shared/lib/scheduled-runner-registry/slot-plans.ts`; see the [canonical cron table](../worker-infrastructure.md#cron-scheduling) for its logical cadence, physical aliases and slot identity. Strictly more than 1800 seconds (two missed 15-minute slots) warns; strictly more than 2700 seconds is stale. `heavy_scheduler_liveness_unavailable` means absent, invalid, or unreadable heavy start evidence, not zero age or healthy delivery. Both budgets come from `STATUS_HEAVY_SCHEDULER_LIVENESS_THRESHOLDS` in `shared/lib/status-thresholds.ts`. Healthy public starts cannot clear a heavy delivery failure; both roles contribute to public health and admin availability.

`schedulerLiveness.expectedLanes` covers every slot plan whose 3x cadence fits `CRON_SLOT_EXECUTIONS_RETENTION_SEC` (warn at 2x, stale at 3x; the monthly audit is excluded). The 4-hourly external monitor warns on a degraded expected lane and fails/upserts this incident on any stale or unavailable lane, so a never-delivered daily/4-hourly slot cannot stay silent behind a watch-tier info cause. The top-level `operatorAlerts` field carries the operator-alert receipt (`operatorConfigured`, `pendingSince`, `pendingAgeSec`, 24h budget); the same monitor fails when the channel is unconfigured, pending past budget, unreadable, or a producer stops writing receipts, and warns without opening an incident while the field is absent from a pre-deploy snapshot.

The required sub-daily receipt roster is `freshness`, `digest`, `turnover` and `telegramDelivery` (`OPERATOR_ALERT_RECEIPT_KEYS` in `worker/src/lib/status/operator-alert-health.ts`), under `operator-alert:receipt:<producer>:v1`. The daily `supplyReconciliation` receipt (`OPERATOR_ALERT_DAILY_RECEIPT_KEYS`) is also validated once written using a 26h freshness ceiling so post-deploy bootstrap never blocks before the 03:00 UTC daily run. Missing or malformed required receipts remain unavailable during bootstrap; never seed a healthy row. Turnover starts only after an admitted heavy-Worker evaluation; a skipped upstream publication is not receipt evidence. Observe real writers for every producer before declaring the operator channel operational ([health contract](../status-dashboard.md#synthetic-self-check)).

For platform evidence, provide `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN` (the generic name wins when both are set) in the environment with Cloudflare Analytics read permission for the account. Never print the token or scrape Wrangler OAuth files. Optional `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_WORKER_NAME` select another explicit target. The D1 source uses ordinary Wrangler auth and a read-only SELECT.

```bash
npm run ops:cron-delivery -- --minutes 240
CLOUDFLARE_WORKER_NAME=stablecoin-heavy npm run ops:cron-delivery -- --minutes 240 --source analytics
npm run ops:cron-delivery -- --minutes 60 --source d1
```

The default `--source all` reads both sources; when one is unavailable it names it on stderr, still prints the other, and exits non-zero. `--raw` emits JSON rows (an object keyed by source for `all`).

- **analytics** reads GraphQL `workersInvocationsScheduled` for the selected script (default `stablecoin-api`, printed). It rejects transport, GraphQL, schema and possible truncation failures; reduce the window on truncation. Compare `datetime`, `scheduledDatetime`, `cron`, `status` and `cpuTimeUs` against the missing lane clocks for each script separately. Status values other than "success" are platform evidence; child `cron_runs` alone cannot prove the trigger was delivered. On 2026-10-23 this dataset returned `[]` account-wide without errors while delivery was observably running, so an empty window is absent evidence, not success. `workersInvocationsAdaptive` was checked as a replacement and exposes no event-type or cron dimension, so it cannot isolate scheduled invocations.
- **d1** lists `cron_slot_executions` rows whose actual `started_at` falls in the window, with `lag_sec = started_at - slot_started_at` and `delivery_lag_sec = lag_sec - dispatch_offset_sec`, and prints each slot whose delivery lag exceeds 300 seconds. `SCHEDULED_SLOT_DISPATCH_OFFSET_SEC` in `shared/lib/scheduled-runner-registry.ts` derives each lane's planned trigger delay (for example :05/:35 dispatch of the :00/:30 measured-execution slots) from its physical aliases. It covers both Worker roles. A slot appears only after an invocation claimed it: lag measures late delivery, never lost delivery, and duplicate deliveries collapse into one row.

Admin `/api/status` raises the ops-only `scheduled_delivery_lag_elevated` warning when at least 10 slots that started in the trailing hour were more than 300 seconds late ([status contract](../status-dashboard.md#cron-health-model)). It never changes public health; treat it as a prompt to collect platform evidence, not as a stall.

Since approximately 2026-10-23, `workersInvocationsScheduled` has returned successful empty arrays across scripts/days. An empty dataset does not establish non-delivery: corroborate actual D1 slot starts and Workers Logs, whose retention and sampling also make absence non-proof. The capacity monitor no longer uses this dataset; its CPU source, token permissions, unavailable reasons and `warn > unavailable > ok` precedence are owned by [per-job resource evidence](../worker-and-api-limits.md#per-job-resource-evidence).

For numeric memory and OOM attribution, use [`npm run ops:worker-memory`](./cron-slot-abandonment.md#first-checks) and the daily Worker Memory Monitor artifacts. No Scheduled non-success label alone establishes an OOM; the [OOM first checks](./cron-slot-abandonment.md#first-checks) own the independent Adaptive kill query, correlation requirements and artifact retention.

## Triage and lost slots

1. Read public health and admin live status. Retain `observedAt`, `lastAnyStartedAt`, `lastFiveMinuteStartedAt`, public lane clocks, `heavy.scheduleKey` / `heavy.lastStartedAt`, every `expectedLanes` entry with its age/budget/status/unavailable reason, and `operatorAlerts`.
   `lastAnyStartedAt` is permanent investigative context subject to clock validity, never the public short-cadence or heavy freshness clock. An unrelated lane start cannot conceal delivery stalls; a malformed/future overall clock makes evidence unavailable.
2. Use approved read-only D1 SELECT access: `SELECT slot_key, MAX(started_at) AS last_start FROM cron_slot_executions GROUP BY slot_key`. Use actual `started_at`, not scheduled time, leases, heartbeats or child completion.
3. Correlate platform scheduled invocations, deployed Worker version, recent rollout and Cloudflare incident evidence. Separate delivery absence from a delivered slot whose child crashed or held publication.
4. Inspect producer generations and dependent publication clocks. Missed triggers are lost opportunities, not proof that a later run replayed them. Historical gap repair requires the lane's existing generation-bound procedure; never invent completed rows.

## Monitor kick and blind spot

GitHub's `schedule` start is best-effort (30-day review: median gap ~4.7 h), so both Workers also dispatch `cron-liveness.yml` (which runs both scheduled delivery liveness and post-deploy first-execution monitoring) through the GitHub API. The budget-only `cron-liveness-kick` (`worker/src/cron/cron-liveness-kick.ts`) runs serially on the public five-minute `digestTriggerPoll` and ahead of attribution on heavy's fastest lane, `v9SupplyAttributionOffset`. The first poll of each 4-hour UTC window claims the D1 `cache` row `cron-liveness:kick-claim:v1` with a conditional upsert that only replaces a claim older than the window (no migration), then sends one dispatch for `cron-liveness.yml`. The two roles therefore dispatch the workflow at most once per 4-hour window together, a lost response costs only that window, and later polls in a claimed window read the row and record nothing. Because either role can claim, one role's stall still starts the monitor that reports it.

Public polls first in every window, so an ordinary window never exercises heavy's kick. In every fourth 4-hour window (every 16 hours) public waits until `:20`, which leaves the claim to heavy's `:08` poll. A healthy reserved window records `worker: heavy`, `action: dispatched` at about `:08`. If `worker: public` records a reserved window at `:20` or later, heavy did not dispatch: check its delivery and its `GITHUB_PAT`. The monitor start then slips by at most 20 minutes.

Each role reads its own `GITHUB_PAT` Worker secret (fine-grained, this repository, Actions read and write). The owner sets the heavy copy separately; from `worker/`:

```bash
npx wrangler secret put GITHUB_PAT --config wrangler.heavy.toml
```

Without it the heavy kick reports degraded `token-missing` budget-only telemetry, and only in windows the public Worker has not claimed (in practice the reserved windows); it never claims the window and never fails the attribution slot. A rejected or failed request is reported as `dispatch-failed` and waits for the next window, never an in-line retry.

**Blind spot:** a full Cloudflare outage (or both roles' delivery stalling together) silences both kicks. The monitor then runs only on GitHub's best-effort schedule, so detection can lag by hours: corroborate with Cloudflare status and the platform evidence above. A GitHub API outage degrades the kick's telemetry, not scheduled delivery.

## Recovery

No automatic schedule PUT/reset is permitted. Do not reset leases, checkpoints or cron rows. The external GitHub monitor declares `43 */4 * * *` UTC (every 4 hours) plus manual dispatch and the [Worker kick](#monitor-kick-and-blind-spot), but GitHub's own schedule is best-effort, not a ten-minute external SLA. It upserts one open incident issue before failing on stall/unavailability or transport/schema failure, and closes that issue on the next passing run.

A platform delivery stall may recover without a configuration change. Keep observing platform events and successive live requests. The passing run closes the incident only after actual starts resume for the affected role and the lane/receipt evidence is current; other independent blockers may remain. An operator-directed schedule change requires a reviewed Cloudflare/deployment procedure and preserved before/after evidence, never an in-dashboard repair button.

If the paired deploy is verified but Analytics shows zero heavy-script invocations while public delivery continues, an authorized operator can re-PUT the heavy trigger configuration without redeploying code. Execute from `worker/`:

```bash
npx wrangler triggers deploy --config wrangler.heavy.toml
```

This remedy is not automatic and does not reset leases, checkpoints, or replay lost slots. Preserve the pre-change schedule and version evidence, then verify new `stablecoin-heavy` Analytics invocations and actual `v9SupplyAttributionOffset` starts. A successful trigger PUT alone is not recovery evidence.

## Rollback

Worker/Pages rollback restores code behavior, not lost events or D1 state. Additive migration `0259` indexes remain installed (after reserve-lane `0258`); do not drop them or reset state as part of rollback. Preserve the pre-window Time Travel bookmark, migration ledger and Worker version through the normal deployment procedure. A stall entirely between cron observations cannot acquire fabricated status-history transitions; retain the external workflow/issue evidence separately.
