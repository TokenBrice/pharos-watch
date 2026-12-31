# Runbook: Cron Slot Abandonment

> **Agent navigation** — Start with [First checks](#first-checks). Grep the matching heading for Symptom · Remediation · Safety Score accepted projection recovery · Safety Score V9 dead-letter queue · Prevention · Related instead of reading wholesale.

Triggered by synthetic `cron_runs` rows written by `worker/src/lib/scheduled-slot-reconciliation.ts`:

- `scheduled slot abandoned before child job started`
- `scheduled slot heartbeat stale; child job progress abandoned`

Stale-child rows carry `metadata.reason = "stale-slot-reconciled"`, `metadata.failureCategory = "platform-abandoned"` and status `error`, whatever deploy coincided with the death; slot catch-up (`SLOT_CATCH_UP_POLICIES`), not neutral reclassification, absorbs deploy evictions. `metadata.slotWorkerVersion` (falling back to the dying invocation's `cron_run_progress.metadata.workerVersion` when the slot row has none) and `metadata.reconciledByWorkerVersion` (the registry owner's current verified version, public or heavy) are forensic evidence only. Historical rows written before 2026-10-23 may still carry `status = "skipped_neutral"`, `failureCategory = "platform-interrupted"` and `childDisposition = "interrupted-by-deploy"` from the retired deploy-interruption classifier.

Also triggered by duration findings in the daily `cron-sentinel` run (`worker/src/cron/cron-sentinel-daily.ts`). Its `metadata.sources.duration.metadata` contains the last-7-day observations from `worker/src/cron/cron-duration-watchdog.ts`, with `breaching` split into `runtimeBreaching` (job names) and `slotAbandonmentBreaching` (schedule keys). When any threshold fires, the duration source's own metadata carries `quality.reason = "cron-duration-findings"` and the sentinel's top-level `metadata.quality.reason` is `"sentinel-source-findings"`; there is no standalone status-tracked `cron-duration-watchdog` job. Any one of these is enough:

- **Duration trend.** A job's 7-day average duration reaches 80% of its `CRON_TIMEOUT_MS` ceiling (`worker/src/lib/cron-timeouts.ts`), so the slot is near budget and the next provider added to it would tip it over. Daily jobs require five runs and more frequent jobs require 20. Weekly or rarer jobs such as `weekly-recap`, `telegram-inactive-cleanup` and `yield-coverage-audit` never reach five scheduled runs in the seven-day lookback.
- **Cap hits.** 3 or more runs in the last 24 hours at or above that ceiling. Counted in absolute terms, with no minimum run count.
- **Budget truncations.** 3 or more runs in the last 24 hours that set `metadata.runBudgetTruncated` **without** persisting a deferral cursor. A truncation that ends with `metadata.cursorTailState = "complete"` is the designed graceful-deferral path — the next run drains the tail — and never counts.
- **Slot abandonment.** A schedule key with 3 or more abandoned slots that are also at least 10% of its 7-day slots, plus at least one abandonment in the last 24 hours so a healed lane stops alerting. Suppressed below 20 slots in the window.

The watchdog only observes: it never pauses, throttles, or reschedules a lane, and it measures app-level timeout headroom, not Cloudflare's CPU-time class — a CPU kill before terminal persistence can surface as slot abandonment. Reconciled rows are excluded from duration statistics.

## Symptom

Jobs report `status = 'error'` without a real child exception. The invocation died without a terminal row, so a same-slot stale takeover or the bounded sweep-only stage at the start of five-minute `digestTriggerPoll` reconciled it afterward. Global cleanup no longer waits behind reserve-recovery's lease/replay and is independent of digest demand. `status-self-check` runs last in its status chain, so its death leaves the canary and sentinel rows terminal. Public caches can stay healthy because later slots re-publish, while durable harm includes missed one-shot work and blind observability windows.

Loss concentrates on the **tail of a serial job chain**. The chains in `shared/lib/scheduled-runner-registry/slot-plans.ts` group jobs that run serially in one invocation. The required `scheduled_child_attempts` marker proves a child was attempted even when detailed progress is suppressed. A due protocol-v1 child without a marker can be recorded as synthetic `not_started`; legacy missing evidence becomes `execution_unknown` (`scheduled slot abandoned; child execution unknown`), never proof of nonexecution. Reconciliation enumerates every unterminated attempt by its immutable executing schedule key and slot timestamp, including replay attempts whose producer source slot differs; it does not filter by the slot row's current owner, generation, or invocation. After a failed reconciliation claim, a later sweep therefore still finds the original attempts. Synthetic terminals retain each attempt's own identity and require the current reconciler's CAS fence; already-terminal attempts are not re-terminated or treated as missing-start children. The reconciliation pass excludes unstarted conditional retry/poll work unless demand admission is evidenced, as detailed below.

The synthetic child row retains `progressSnapshot`; the abandonment event exposes the same fields in its shallow `abandonedProgress` list from the last durable progress read before cleanup. It includes validated nonnegative item counts, reserve coin/adapter/breaker identifiers, and bounded aggregate adapter counters when available. `metadataStatus` distinguishes parsed, missing, malformed, and oversized input; the parser's input-length ceiling comes from `MAX_PERSISTED_CRON_METADATA_BYTES` in `worker/src/lib/cron-metadata-persistence.ts`. Free-text messages, provider errors, URLs, response bodies, and arbitrary fields are excluded. The snapshot is last-known progress, not proof that the named adapter caused the interruption; it may precede later checkpointed work. Missing fields are unknown, not zero. This diagnostic projection does not change lease ownership, takeover fencing, or synthetic chronology.

Delivery and admission are different evidence. Inspect `scheduled-slot-delivery` structured events for `metadata.disposition = "delivered-not-admitted"` when D1 stalled before admission or the delivery was refused as duplicate/already running; `claimed-failed` identifies admitted failures. Events carry executing slot, invocation and absolute event-entry deadline. No-slot cases cannot be reconstructed reliably from D1 alone. Late claim continuations cannot start work after expiry, and old cleanup/heartbeat/terminal writes cannot overwrite takeover. Do not manufacture producer slots or clear live leases.

For transient `Network connection lost` during a takeover or reserve-checkpoint claim, distinguish a lost response from a failed commit. A zero-change replay can acknowledge only the exact resulting owner/invocation/generation at the original slot or checkpoint primary key; checkpoint recovery also matches its exact unexpired lease. The checkpoint invocation becomes the recovering owner, not the old producer invocation, and a slot heartbeat may advance after claim. A newer/foreign fence or expired inherited event deadline still refuses work. Keep D1 retries enabled and preserve live ownership; do not reset the slot/checkpoint to force a second claim.

Group reconciled children by `metadata.parentIncidentId`, also on the abandonment event. Present `childIncidentCounts` as, for example, "1 started + 4 not-started" under one parent. Required proven-unstarted children remain errors; legacy unknown execution remains distinct.

Inspect successive `scheduled-slot-sweep` events on `digestTriggerPoll`. `maxReconciliationLagSec` measures policy-eligibility-to-observation lag, not runtime; null means no reconciled observation. Require lag within two poll intervals after deployment outside documented stalls. `scheduled-slot-sweep-deadline` and `scheduled-slot-sweep-failed` name maintenance failures; reserve replay success is not global sweep evidence.

## First checks

**Confirm an OOM independently.** Open the daily **Worker Memory Monitor** Action, its step summary and 30-day `worker-memory-<run>-<attempt>` artifact (`report.json`, `report.md`, `capacity.md`, `samples.ndjson`, `exceeded-memory.ndjson`, `queries.json`). Its separate **Heavy kill observed** and **Collection incomplete** steps surface failures as red runs and GitHub notifications; use [workflow failure triage](./workflow-incidents.md) to inspect their evidence. The heavy-kill annotation/summary names the physical/logical lane when uniquely correlated, otherwise `unattributed`; candidate jobs are not culprit proof. Neither incomplete nor stale evidence is a fresh zero-kill finding. The report's own `window.from`/`window.to` bound every kill or no-kill finding, and the verdict's trailing 24-hour alert window is narrower still; a run directory or note that names a longer window does not extend either. Read the fields, not the name. Sampling, coverage and correlation semantics are owned by [per-job resource evidence](../worker-and-api-limits.md#per-job-resource-evidence). Locally export `CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN` ([required permissions](../deployment-process.md#github-deploy-inputs)) and `CLOUDFLARE_ACCOUNT_ID`, then run:

```bash
npm run ops:worker-memory -- --from 2026-10-13T00:00:00Z --to 2026-10-15T00:00:00Z
```

The independent Adaptive `status:"exceededMemory"` query is kill authority; a broad success/memory query can miss rare kills. Historical Scheduled evidence can label the same event `internalError` or `clientDisconnected`; current CPU/correlation reads use Workers Logs invocation events. Grouped, sampled/unknown, ambiguous and unjoined kills remain in the inventory. Sample and kill rows also retain Adaptive `coloCode` when Cloudflare returns it; a colo change is a separate lane/day stratum and memory distributions are never pooled across it, while role/day provider quantiles stay colo-free. Slot normalization requires an explicit log event scheduled clock (`$workers.event.scheduledTime`, normalized as `scheduledDatetime`), never invocation/child start; missing scheduled clocks remain unattributed. The collector revision's registry supplies **candidate jobs**, not historical execution or culprit proof; a `:16` shared-lane kill is not a canonical `:22` compiler kill. Unattributed public kills do not identify an HTTP route.

For returned V9 publication timeouts, inspect `publication.stage`, `publicationAbortCause`, `publicationPhaseElapsedMs` and `publicationPhaseTimingBasis` (preserved at their original top-level paths after metadata compaction), plus `report-cards:v9:last-failed-attempt`. The stage is the real interrupted phase, not `aborted`; phase deltas are I/O-boundary-attributed on Workers, so CPU-bound compile can read 0 ms and must be corroborated with invocation CPU/wall telemetry. The [publisher budget](../worker-and-api-limits.md#safety-score-production-budgets) derives from the inherited slot deadline with a settlement reserve. Publisher-deadline cancellation after confirmed commit returns `published` with a warning, but outer caller/window cancellation can still record an aborted scheduled attempt; neither implies rollback. Recovery requires the intended accepted publication/build identity, fresh capture/base generation and matching retained replay pair. A green deploy, stale `current` health row, or unrelated successful slot is not recovery proof.

For deeper corroboration, use the reported execution `scheduleKey` and `slotStartedAt` with approved read-only D1 access (replace the example identity, retain `LIMIT`):

```sql
SELECT s.slot_key, s.slot_started_at, s.worker_version AS current_slot_version,
       a.*, r.status, r.degraded_reason, r.metadata
FROM cron_slot_executions AS s
JOIN scheduled_child_attempts AS a
  ON a.execution_schedule_key = s.slot_key
 AND a.execution_slot_started_at = s.slot_started_at
LEFT JOIN cron_runs AS r ON r.idempotency_key = a.attempt_key
WHERE s.slot_key = 'halfHourlyChartsOffset' AND s.slot_started_at = 1791940560
ORDER BY a.attempt_key LIMIT 50;
```

Compare the Adaptive version to the **attempt's** execution version/invocation/generation, not just the slot's current owner after takeover. Preserve producer identity separately and inspect `child_marker_version`, `childDisposition`, `progressSnapshot`, `failureCategory` and `degraded_reason`. `not_started` is not a culprit; legacy `execution_unknown` is not nonexecution proof. Slot/attempt retention is 14 days and ordinary cron history seven days; bounded recent `/api/status` rows cannot establish historical absence.

Before treating a downstream `not_started` row as required work, check its exact job/schedule pair against `CONDITIONALLY_ADMITTED_SCHEDULED_TASKS`, the view derived from `ScheduledTaskDescriptor.due` in `shared/lib/scheduled-runner-registry.ts`. PSI/public daily catch-up, quarter-hourly Aave V3 catch-up, two-hourly supplemental yield catch-up and benchmark retries, and digest polls need demand admission beyond the slot clock. Current reconciliation does not synthesize missing-start failures for these lanes; status also excludes the narrowly identified historical false failures without deleting database evidence. Their canonical scheduled runs and any actually started attempts remain subject to failure and publication-freshness checks.

Run the Wrangler SQL examples below from `worker/`, where `wrangler.toml` declares `stablecoin-db`.

Reserve recovery `producer-slot-priority` / `same-role-slot-co-tenancy` rows are neutral admission deferrals, not publication proof or abandonment; `heavy-slot-co-tenancy` is historical evidence. Inspect the protected slot's state/finished clock and actual `blockedBy` holder, not the requester or lease key. Missing producer delivery is protected only for the cadence-derived grace (`RESERVE_SLOT_NEVER_DELIVERED_GRACE_SEC`, 10 minutes, the same rule as missed-slot catch-up). Past it, a current slot with no `cron_slot_executions` row is treated as never delivered: recovery proceeds and stamps `currentSlot.reason = "current-slot-never-delivered"` on its result, and a late original that claims its row wins every admission fence again. Diagnose delivery rather than manufacture a slot or reset a checkpoint. Incompatible debt retires only against a newer real finished full cohort with exact `superseded_by_json`; an operator-only cohort cannot supersede it. See [lease safety and scheduling acceptance](./lease-and-breaker-recovery.md#safety-precondition).

Synthetic abandonment rows persist `degraded_reason` alongside `metadata.reason`.
Error text preserves the operational abandonment prefix and appends `[reason]`; historical neutral
deploy-interruption rows keep null error text. Inspect both the column and metadata, including reconciled rows
whose `started_at` still names an older slot.

Inspect `cron_slot_executions.child_marker_version` and the attempt ledger before treating missing progress as a never-started child. The terminal key and `schedulerAttemptKey`, `schedulerTerminalSource`, `schedulerTerminalToken`, and `childDisposition` metadata tie an accepted terminal to its full producer identity and executing fence. Real and reconciled contenders share SQL-fenced terminal arbitration; a late child cannot overwrite the accepted synthetic terminal, and distinct replay attempts are not duplicates. Unknown item counts stay null.

1. **Did a deploy coincide, or was it an in-place kill?** Compare `metadata.slotWorkerVersion` with `metadata.reconciledByWorkerVersion`. Different versions only show a deploy happened before reconciliation; they do not prove the deploy evicted the child, and the row stays an error either way. A non-null `slotWorkerVersion` may come from the dying invocation's own progress metadata when the slot row had none, so it does not prove the slot row recorded a version. **Equal versions** means the event needs the checks below (memory, platform termination, CPU class, or a D1 stall).

   ```bash
   npx --no-install wrangler d1 execute stablecoin-db --remote --command \
    "SELECT job, slot_started_at, status, duration_ms, degraded_reason, metadata
       FROM cron_runs
      WHERE json_valid(metadata) AND json_extract(metadata, '\$.reason') = 'stale-slot-reconciled'
         AND started_at >= unixepoch() - 86400
       ORDER BY started_at DESC LIMIT 50;"
   ```

2. **Abandonment rate per slot key.** A rate above a few percent on one slot key is a topology problem, not platform noise. Compare against `cron_slot_executions` to get the denominator.

   ```bash
   npx --no-install wrangler d1 execute stablecoin-db --remote --command \
     "SELECT slot_key, count(DISTINCT slot_started_at) AS slots
        FROM cron_slot_executions
       WHERE slot_started_at >= unixepoch() - 86400
       GROUP BY slot_key ORDER BY slots DESC;"
   ```

3. **Chain position.** Count abandonments per job and order them by their position in the owning chain. Monotonically increasing counts down the chain confirm invocation exhaustion rather than a per-job bug.

4. **Consecutive-loss runs.** A single missed slot is usually absorbed by the next one. Consecutive losses are the real availability event: six consecutive quarter-hour losses leave a lane blind for 90 minutes. Order that job's rows by `slot_started_at` and look for adjacent `error` runs.

5. **Cron CPU class.** Find the lane's logical slot, Worker owner and physical expressions in the [canonical cron table](../worker-infrastructure.md#cron-scheduling), then compare the actual deployed triggers with the owning config: public `worker/wrangler.toml` or heavy `worker/wrangler.heavy.toml`, as assigned by `shared/lib/scheduled-runner-registry.ts`. Both Workers currently cap either Cron class at **300 seconds of CPU time** ([capacity policy](../worker-and-api-limits.md#per-job-resource-evidence)). Check invocation CPU against the effective ceiling, look for `exceededCpu` and independently correlate `exceededMemory` before attributing abandonment to CPU exhaustion.

6. **Duration shape.** Compare abandoned `duration_ms` against healthy percentiles, but inspect `childDisposition` and marker protocol first. Schema-required zero duration can represent either proven `not_started` or legacy `execution_unknown`; it does not establish observed zero runtime. Started-child duration is a lower bound from last durable activity, not total execution time. A short duration cannot attribute the interruption to CPU or memory: correlate Cloudflare invocation analytics and the last durable phase rather than interpreting missing activity as a controlled timeout.

## Remediation

Diagnose from evidence before choosing a remedy. First establish whether the invocation was delivered and whether it wrote an attempt-start marker ([First checks](#first-checks)), then correlate independently observed platform kill outcomes, deployed-version/activation timing, and finally CPU-class headroom. Attribution is not a fixed ranking: memory kills, unattributed terminals and windows with no observed kills all occur. No kill observed is not proof that none occurred; leave unexplained losses unknown rather than assigning the most familiar cause.

- **Confirmed CPU exhaustion.** Reduce per-invocation CPU or isolate the expensive leg under the [trigger policy](../process/cron-trigger-policy.md) and [ADR-10](../architecture.md#adr-10). Preserve reviewed `cpuPlacement` and logical slot identity. Hourly aliases alone do not raise the current configured ceiling.
- **Same-isolate heap accumulation.** If a later serial child dies after an earlier large graph completed, CPU-class aliases and reordering are not a memory boundary. Move the later job to a separate physical invocation while preserving its logical cadence and admission fences; this prevents run-scoped overlap but does not guarantee that the same Worker service will allocate a new isolate. [ADR-10](../architecture.md#adr-10) records this DDR precedent after 43 of 45 post-CPU-rebalance V9 losses landed on the resolver child ([incident evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-22)).
- **Genuinely too much work for one invocation.** Reduce per-invocation CPU, or move the offending leg to its own logical schedule key and runner plan. Adding another alias to an existing key does not separate the jobs — every alias resolves to the same chain.
- **Memory rather than CPU.** The isolate limit is 128 MB and is shared by every job in the chain. `worker/src/lib/v9-slot-window.ts` already serializes the Safety Score V9 heap lane for this reason. Reorder so a large graph is built after any capture that must survive it, and import heavy modules only at the point of use.
- **Automatic catch-up (opt-in lanes).** For lanes in `SLOT_CATCH_UP_POLICIES`, a stale-abandoned or never-delivered latest slot is retried once by the Queue consumer under its own slot fence ([Missed-slot catch-up](../worker-infrastructure.md#missed-slot-catch-up)). Detection runs from the five-minute `fiveMinuteReserveRecovery` lane (log host `minute-lane`), which also reconciles a stale due slot itself, and from the five-minute `digestTriggerPoll` (log host `digest-poll`); the log events carry `host`. Confirm the slot row's `metadata.catchUp` (with `recoveredFrom` for a reopened abandonment) and the `scheduled-slot-catch-up-armed` / `scheduled-slot-catch-up` log events before acting manually. A slot with `catchUp` already set is never re-armed; the next natural slot is the fallback. It is active only while `WORKER_SLOT_CATCH_UP_MODE = "on"` (checked in `on`); deploy `off` to disable.
- **Do not clear a lease to "fix" this.** Reconciliation already releases or expires the dead slot's lease. Clearing a live lease while `/api/status` shows a fresh `inFlight` progress row for the same job risks a concurrent second writer.
- **Observed memory kill versus telemetry unavailable.** The collector alerts on heavy kills in its trailing 24-hour window and incomplete required collection; public kills and incomplete public broad sampling are report-only initially (review after one week of baseline). Preserve source/version/lane evidence before changing code. Do not retry/rebalance automatically, infer OOM from abandonment alone, or subtract sampled bytes from 128 MiB; shared sampled isolate memory is not live phase headroom.

## Safety Score accepted projection recovery

**Symptom:** the monolithic `publication-gate` or Queue Seed or Commit can fail with `safety-score-v9-accepted-baseline-projection-missing`, `-invalid`, `-publication-mismatch` or `-read-failed`. Accepted publication/health remain unchanged; the failed attempt is recorded separately. Missing/invalid projections beside accepted state can follow a D1 restore to a pre-writer point, manual deletion or writer/reader skew. Preparation may report `accepted-source-unavailable` instead of previous-accepted lender backing. This is not by itself an OOM.

1. Preserve the named failure, deployed heavy/public versions and read-only cache evidence. Compare both projection identities, result digests and `publishedAtSec`/row clocks with the envelope identity and health's accepted generation/clock. Check D1 availability first for `-read-failed`; do not treat read errors or orphan replay/index/projection rows as bootstrap.
2. Make a **minimal temporary reader-only recovery change on the current head**, retaining subsequent fixes, current full-catalog/runtime-registry imports and Release A's atomic projection writers. The cutover spans `ef096e16a` (call sites) and `53e3425a3` (loaders): revert neither, and deploy no historical Release A build.
   - In `worker/src/lib/safety-score-v9/capture.ts`, switch `captureLenderCollateralBacking` from `loadSafetyScoreV9LenderCollateralState` to `loadSafetyScoreV9Publication(db)` from `publication-store.ts` plus `loadSafetyScoreV9PublicationHealth(db)` from `publication-health.ts`. Restore the full-publication lender extraction: require current health and matching accepted generation/clock; retain future-clock and 7,200-second age checks; select required tokens' eligible cards, resolve D>C>U causes and stable gap IDs, and hash each canonical card. Take only this function's reader/extraction body and its needed imports from `git show 'ef096e16a^:worker/src/lib/safety-score-v9/capture.ts'`, not the whole file or its registry imports.
   - In `worker/src/lib/safety-score-v9/publication-runner.ts`, replace the `loadSafetyScoreV9AcceptedBaselineState` block at `publication-gate` with `Promise.all([loadSafetyScoreV9Publication(input.db, publicationSignal), loadSafetyScoreV9PublicationHealth(input.db, publicationSignal)])`. Set `acceptedPublication` to `publication === null ? null : buildSafetyScoreV9AcceptedPublicationBaseline(publication)` and `previousHealth` to the loaded health. Import the loaders from `publication-store.ts` and `publication-health.ts` and the builder from `publication-assessment.ts`; let read/decode errors propagate through the existing failed-attempt path. Remove the now-unused strict-reader error class/type imports.
   - Leave `accepted-projections.ts`, both projection writers and `accepted-projection-readers.ts` in place. Apply the same full-publication and health reads to Seed and Commit in `worker/src/lib/safety-score-v9/chunked-eval-pipeline.ts`. Require matching accepted generation and clock, preserve Seed's baseline SHA-256 and generation pins, and retain Commit's drift checks and exact already-committed recovery. Confirm `git grep -n -E 'loadSafetyScoreV9(LenderCollateralState|AcceptedBaselineState)' -- worker/src/lib/safety-score-v9/{capture,publication-runner,chunked-eval-pipeline}.ts` returns no matches. Review and test all four call sites through the normal process, record it as a separate temporary recovery commit, and deploy heavy before public; allow any earlier publication lease to settle.
3. Let **one normal accepted hourly `:22` cycle** reseed both projections. A held or failed cycle does not reseed; wait for acceptance. Run these read-only queries against one production database snapshot:

   ```sql
   SELECT key, updated_at, length(value) AS bytes,
          json_extract(value, '$.safetyScoreIdentity.model') AS model,
          json_extract(value, '$.safetyScoreIdentity.schemaVersion') AS identity_schema,
          json_extract(value, '$.safetyScoreIdentity.methodologyVersion') AS policy_version,
          json_extract(value, '$.safetyScoreIdentity.policyId') AS policy_id,
          json_extract(value, '$.safetyScoreIdentity.policyDigest') AS policy_digest,
          json_extract(value, '$.safetyScoreIdentity.evaluationBuildDigest') AS build_digest,
          json_extract(value, '$.safetyScoreIdentity.baseInputGenerationId') AS base_generation,
          json_extract(value, '$.safetyScoreIdentity.publicationGenerationId') AS generation,
          json_extract(value, '$.publicationResultDigest') AS result_digest,
          json_extract(value, '$.publishedAtSec') AS published_at
     FROM cache
    WHERE key IN ('report-cards:v9:accepted-baseline:v1',
                  'report-cards:v9:lender-collateral:v1')
    ORDER BY key;

   SELECT updated_at, 'v9' AS model, 1 AS identity_schema,
          json_extract(value, '$.identity.policyVersion') AS policy_version,
          json_extract(value, '$.identity.policyId') AS policy_id,
          json_extract(value, '$.identity.policyDigest') AS policy_digest,
          json_extract(value, '$.identity.evaluationBuildDigest') AS build_digest,
          json_extract(value, '$.identity.baseInputGenerationId') AS base_generation,
          json_extract(value, '$.identity.publicationGenerationId') AS generation,
          json_extract(value, '$.identity.resultDigest') AS result_digest
     FROM cache WHERE key = 'report-cards:v9';

   SELECT updated_at,
          json_extract(value, '$.status') AS status,
          json_extract(value, '$.acceptedPublicationGenerationId') AS generation,
          json_extract(value, '$.acceptedAtSec') AS accepted_at,
          json_extract(value, '$.attemptedAtSec') AS attempted_at
     FROM cache WHERE key = 'report-cards:v9:publication-health';
   ```

   Require exactly two projection rows and one envelope/health row, with no null identity/digest/clock fields. Every same-named identity/digest column in both projections must equal the envelope's; `policyVersion` in the envelope maps to projection `methodologyVersion`, and its decoder supplies `model = 'v9'` / identity schema `1`. Both projection `published_at` and `updated_at` must equal envelope `updated_at` and health `accepted_at`; health generation must equal that envelope generation, and health `updated_at` must equal `attempted_at`. A later held attempt may have a newer health attempt clock. Any missing row, SQL/decode failure or mismatch means reseeding is not verified: stop, preserve evidence and investigate.
4. Revert only the recorded temporary recovery commit on the then-current head (resolve any intervening edits by restoring all four strict-reader call sites and their imports, not by replacing whole files) and deploy normally. Observe the first `:16` preparation using the lender projection and the first accepted `:22` publication, verifying both Seed and Commit read the baseline projection in Queue mode.

Never hand-write projections, delete accepted state or clear a live lease to force reseeding. A fenced reseed tool requires separate owner approval.

**One exception: rollback from Safety Score 10.73.** Older heavy Workers reject the baseline's new witness fields (`payoutKeys`, `scoreCeiling`, `chainRows`, `inputMissingAtSec`) as `-invalid`, so no run publishes. Once the older Worker is active and earlier leases have settled, the owner runs this with the `generation` from the first query above. It must change one row and not `updated_at`:

```sql
UPDATE cache SET value = json_replace(value, '$.baseline.verifiedEmptyExitByAssetId', json((
  SELECT json_group_object(w.key, json_object('dexGenerationId', w.value ->> 'dexGenerationId',
           'publicationGenerationId', w.value ->> 'publicationGenerationId', 'verifiedAtSec', w.value ->> 'verifiedAtSec'))
    FROM json_each(cache.value, '$.baseline.verifiedEmptyExitByAssetId') AS w
   WHERE w.value ->> 'scoreCeiling' IS NULL)))
 WHERE key = 'report-cards:v9:accepted-baseline:v1'
   AND json_extract(value, '$.safetyScoreIdentity.publicationGenerationId') = '<generation>';
```

It keeps proven-empty Exits and drops weak ones (`scoreCeiling`), which older code would read as 0.

## Safety Score V9 dead-letter queue

**Symptom:** the `dead-letter-queue-depth` incident lists `pharos-v9-continuation-dlq`. A continuation used its first delivery and three retries without an ack. Publication does not depend on that message: `:52` resumes or replaces the run and `:38` retries pending materialization.

1. **Keep the messages.** They are diagnostic evidence for 14 days. Do not purge, pull with acknowledgement or replay them. A body is a wakeup hint; the D1 run state and fences decide whether work may run.
2. **Match the message to its run.** Take `runId`, `stage`, `chunkIndex` and `executionGeneration` from the body, then read D1:

   ```sql
   SELECT run_id, stage, state, next_chunk_index, execution_generation, worker_version, updated_at
     FROM v9_eval_runs WHERE run_id = '<runId>';
   SELECT delivery_id, stage, chunk_index, state, result_status, worker_version, started_at, finished_at
     FROM v9_eval_queue_executions WHERE run_id = '<runId>' ORDER BY started_at LIMIT 50;
   SELECT lease_owner, lease_until, heartbeat_at FROM cron_leases
    WHERE job = 'worker-memory-lane:safety-score-v9';
   ```

3. **Read a missing execution row with care.** The memory-lane lease is taken before the ledger row is written, so a delivery that was locked out on every attempt leaves no row. No row does not prove that the message was never delivered. Check Workers Logs for the delivery and for the consumer that held the lease. A finished row with `result_status = 'error'`, or one still `running` past its deadline, points to the stage itself.
4. **Lease-locked retries.** `leaseLockedRetryDelaySec()` in `worker/src/handlers/v9-continuation.ts` redelivers one second after the observed expiry, from 60 seconds to one day. One dead consumer therefore no longer uses up the retries. Repeated lockouts mean that a live holder kept renewing or that new holders took the lane. Find that holder; do not clear the lease.
5. **Confirm recovery from output.** Require a later accepted publication and its materialization, not an empty queue. If the run is `completed`, `failed` or `superseded`, the message is stale and needs no action beyond the diagnosis.

## Prevention

- Treat a sub-hourly logical cadence carrying CPU-heavy work as requiring the paired-hourly physical form. `shared/lib/__tests__/cron-jobs.test.ts` asserts the converted lanes keep single-minute hourly aliases so a regression to one comma expression fails CI.
- Order jobs by their load and failure cost. The status chain runs `data-invariant-canary` and `cron-sentinel` before `status-self-check` so a self-check kill leaves observer rows terminal; the bounded `digestTriggerPoll` sweep stage reconciles abandonment independently of reserve replay and digest demand. In `daily0300Utc`, retention precedes `cron-sentinel` so completed maintenance survives an observer death; the observer inherits the residual slot budget, with prunes typically using about 20 seconds of the 840-second slot. This preserves the sentinel's evidence: cron retention keeps its full seven-day duration window, slot retention keeps fourteen days, repair-task retention removes only closed debt, and mint/burn growth reads producer-owned tables untouched by daily maintenance. Reordering protects completed maintenance; it does not establish a separate memory boundary or fix the sentinel's abandonment.
- Watch the tail, not the average. The sentinel's duration source (`worker/src/cron/cron-duration-watchdog.ts`) excludes synthetic reconciled rows from duration statistics and counts slot abandonment separately, so a lane can look healthy on duration while losing a quarter of its runs.
- Prefer durable queues for delivery work, but distinguish retryable pending rows from claimed deliveries. `dispatch-telegram-alerts` retries eligible `pending`/`retry` rows; a delivery claim that expires in `sending` becomes terminal `unknown` and is never retried. An abandoned slot can therefore lose or ambiguously deliver alerts; see [ADR-27](../architecture.md#adr-27) and `worker/src/telegram/delivery/job-drain.ts`. One-shot writers such as time-series snapshot jobs have no equivalent pending-queue retry path.
- Keep thresholds source-owned by `resolveScheduledSlotPolicy()` in `worker/src/lib/scheduled-slot-policy.ts`. Targeted preparation, same-slot takeover and global sweeps apply that policy before candidate limits and again in CAS; never reconstruct thresholds in a lane. Slot execution and sweep options expose no `staleAfterSec` override.
- Retain the external memory reports alongside first post-deploy lane/publication observations. A green monitor means only no currently observed alerting kills with fresh available required query evidence, not established heap margin, runway or proof a production defect is fixed.
- Carry one event-entry `SlotDeadline` through child waits and replay; clip local enrichment caps with `childCeilingMs()` rather than rebuilding a deadline from the producer slot or granting fresh time after admission waits. Readiness and output freshness clocks remain separate.

## Related

- `docs/worker-infrastructure.md` — deployed trigger topology and slot fencing
- `docs/worker-and-api-limits.md` — CPU, connection, and trigger budgets
- `docs/process/cron-trigger-policy.md` — physical-trigger growth gate
- `docs/status-dashboard.md` — how abandonment surfaces in `/api/status`
- `docs/yield-intelligence-operations.md` — the 2026-08-18 yield-lane precedent
