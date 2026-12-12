# Cron Trigger Budget Policy

This policy governs the union of cron trigger expressions in `worker/wrangler.toml` and `worker/wrangler.heavy.toml`.

## Source Of Truth

The committed `worker/wrangler.toml` and `worker/wrangler.heavy.toml` cron arrays are generated projections, not authored schedule definitions. Each expression occurs exactly once under its public/heavy owner in `shared/lib/scheduled-runner-registry.ts` and maps to one Cloudflare scheduled invocation dispatched through `worker/src/handlers/scheduled.ts`. `shared/lib/cron-jobs.ts` remains the logical/physical schedule authority. Run `npm run generate:wrangler-crons` after schedule or role edits. The generator rewrites only array contents between `crons = [` and its closing `]`; every other setting stays hand-written. It preserves registry order with the historical `daily0300Utc` and `v9PublicationOffset` tail lanes last. `npm run check:generated-artifacts -- --only=wrangler-cron-triggers` and `npm run check:cron-sync` reject any byte drift in those regions. Run `npm run check:cron-connections` for the aggregate capacity report.

Every logical lane in `CRON_SCHEDULE_DEFINITIONS` must explicitly declare `cpuPlacement` (no default): `hourly-physical-required` or `sub-hourly-allowed`. The former requires every physical alias to be a single-minute hourly `M * * * *` expression; the latter permits the lane's existing physical form. These declarations encode the existing reviewed classification, not a new workload assessment; changing placement requires measured workload review by the Worker operations owner. The registry-iterating assertion in `shared/lib/__tests__/cron-jobs.test.ts` checks every required-hourly lane, including newly added lanes, rather than maintaining a separate hand list.

Calendar slot identity (`calendarIdentity`) and a conditional physical recovery opportunity's trigger/slot offset (`recoveryOpportunity`) are declared on the schedule definition. Slot normalization and task descriptors consume that identity; `intervalSec` retains its existing observation/freshness meaning. Public Queue catch-up opt-ins and their processing order live beside each slot's chains and task policies as `catchUpQueueOrder` in `shared/lib/scheduled-runner-registry.ts`. The catch-up policy projects that roster; checkpoint recovery, same-role graph admission, evidence-age budgets and reviewed growth ceilings remain independent policies.

The platform header-wait limit and Pharos's stricter trigger-wide budget are owned by [Worker and API Limits: Connection-budget operating assumption](../worker-and-api-limits.md#connection-budget-operating-assumption). Per-slot measurement and enforcement are in [Worker Infrastructure Appendix: Cron Slot Capacity and Connection Pool Budget](worker-infrastructure-appendix.md#cron-slot-capacity-and-connection-pool-budget).

## Target

**Do not add a new cron trigger expression unless every existing 6-budget slot has been audited for headroom and rebalanced.**

`CRON_GROWTH_HEADROOM_POLICY` and [ADR-10](../architecture.md#adr-10) own the ceiling model. Added logical work, fetch surface or connection pressure requires a measured capacity review by the Worker operations owner, a consolidation/rebalance plan and a dated entry in [Current growth gate](#current-growth-gate); a new ADR is required only when changing the ceiling model, execution substrate or Worker role authority. Accounting/alias-only changes that add none of those require a note on the source policy, not a second narrative here. Failure-isolated recovery must remain independent of the invocation it recovers.

Read [Current growth gate](#current-growth-gate) before changing schedule topology, CPU placement, logical work, fetch surfaces or connection pressure, and [Process for new scheduled work](#process-for-new-scheduled-work) before adding a job. Existing job-local changes retain this target without requiring the full operating procedure.

## Current growth gate

Physical expressions, deduplicated fetch-capable entries and headroom-full (`5/6`) slots each have source-owned ceilings. A ceiling edit is policy change, not routine schedule work. The public/heavy union is the accounting boundary, never a separate allowance per script.

[ADR-10](../architecture.md#adr-10) owns graph/CPU-placement precedent: abandonment alone does not prove CPU exhaustion; covered analytics reported memory-limit outcomes ([incident evidence](adr-20-25-cron-incident-evidence.md)). [ADR-38](../architecture.md#adr-38) owns role redistribution without added work. [The measured-execution capacity contract](worker-infrastructure-appendix.md#measured-execution-capacity-expansion) owns supplemental capacity, shared lease/cursor, rollback and production acceptance. Those capacity decisions alone do not create DEX headroom. Source-stage and inline-recovery declarations remain `4/6` for the audited four-wide subgraph family; the later hourly exact-pool price pass is serial and adds no trigger.

Fluid availability and Monad Curve Lite reserves share the existing DEX source and recovery slots; [their capacity contract](dex-liquidity-appendix.md#fluid-availability-and-monad-curve-lite-capacity) owns the bounds.

Dated capacity reviews (each kept the ceiling model; current values live in `CRON_GROWTH_HEADROOM_POLICY`):

- **2026-10-08 — supplemental measured execution (`b386ebfb0`, formerly ADR-39).** `halfHourlyMeasuredExecutionSupplemental` adds interleaved logical opportunities on hourly physical aliases. The physical-union ceiling moved 41→43; fetch-capable-job and headroom-full ceilings were unchanged at adoption. Queues/Workflows were rejected for this bounded expansion because they would need new parity proof for slot takeover, leases, terminal rows and replay-safe publication. The original `dexcap`/`budget` approval record is unavailable in verified docs. Owner: [capacity contract](worker-infrastructure-appendix.md#measured-execution-capacity-expansion).
- **2026-10-19 — native Hive pricing (`614bed7d0`, formerly ADR-41).** Owner-approved Hive public-node surface and launch policy. One serial observer runs inside the existing public quarter-hourly `sync-stablecoins` publication; the declared job peak stays 4/6 with no cron, slot, D1 cache or per-trade writes. Owner: [Native Hive order book](pricing-pipeline-appendix.md#native-hive-order-book).
- **2026-11-20 — Kraken clocked top-of-book (`85e769494`, formerly ADR-46; REST `Depth` replaced WebSocket v2 on 2026-11-23, #2144).** Serial reads inside the existing serial CEX stage use one connection at a time within the slot's declared 4/6 peak; job identities, trigger expressions and CPU placement stay fixed. Owner: [provider-specific normalization](pricing-pipeline-appendix.md#provider-specific-normalization).
- **2026-11-28 — Fluid availability and Monad Curve Lite (`d04d72341`, formerly ADR-47).** Serial reads inside existing DEX source/recovery slots; trigger count, slot ownership and connection ceilings stay fixed. Owner: [capacity contract](dex-liquidity-appendix.md#fluid-availability-and-monad-curve-lite-capacity).

Reserve recovery polls every five minutes (`:01/:06/…/:56`) on the existing public expression, preserving its durable key and all growth ceilings. Role-qualified graph admission removes only cross-Worker charts/V9 vetoes; same-role/producer and checkpoint/lease fences remain. Every poll is also a config opportunity. ADR-26 separately admits bounded public-Worker Queue wakeups for reserve continuation and its sealed cohort tail, with cron retained as fallback; [reserve behavior](live-reserves-appendix.md#queue-continuation-contract) owns execution and the explicitly declared non-cron capacity surface.

A sub-hourly logical cadence carrying heavy CPU work must use the paired-hourly physical form: one hourly `M * * * *` alias per logical offset, with the logical schedule and slot identity retained in `shared/lib/cron-jobs.ts`. Splitting an existing comma expression into hourly aliases is a topology rebalance of existing logical work, not new scheduled work. Hourly aliases preserve the reviewed placement without increasing the current effective CPU ceiling. Both classes are capped at 300 seconds under the [configured limits](../worker-and-api-limits.md#per-job-resource-evidence). For suspected CPU exhaustion, see [`docs/runbooks/cron-slot-abandonment.md`](../runbooks/cron-slot-abandonment.md).

Before adding fetch-heavy scheduled work, the Worker operations owner is the required reviewer and must review the measured workload before one of these consolidation/rebalance paths is executed:

1. Preserve the active/shadow measured-execution surfaces. A bounded native collector may share the active measured-execution trigger (physical aliases `5 * * * *` and `35 * * * *`, logical `0,30 * * * *` slots) only as a serialized phase with a proven unchanged connection peak and a producer runtime below the slot fence; broad diagnostic fan-out remains daily.
2. Preserve the audited `4/6` source/recovery peak and hourly `:10` source cadence. The contributor-price repair reduced subgraph chain width from five to four; later price refresh is serial and stalest first within its 150-second slice, clipped by ordinary source readiness or the explicit recovery source ceiling with the [shared native/persistence tail](dex-liquidity-appendix.md#hourly-contributor-price-refresh). Any additional workload still requires the measured owner review and topology checks above.
3. If that path does not preserve required freshness, move the bounded unit of work to Cloudflare Queues or Workflows rather than adding another fetch-heavy cron surface.

The same owner must explicitly consider Queues/Workflows when a proposed workload has measured p95 duration of **10 minutes or more**, fan-out of **1,000 units per run or more**, or static connection pressure of **5/6**. Record the measured duration, fan-out, and connection-budget report in the PR; a threshold crossing requires a decision and rationale, not an automatic migration.

## Process for new scheduled work

When proposing a new cron job:

For a simple job joining an existing lane, follow the generated checklist/topology in the [Worker Infrastructure Appendix](worker-infrastructure-appendix.md#scheduled-task-topology). Its four production authorities are the job implementation, existing lane handler, `shared/lib/cron-jobs.ts` metadata and the existing slot input in `shared/lib/scheduled-runner-registry.ts`. The descriptor supplies timeout/lease/due defaults; exceptional policies belong beside that slot's chains, not in separate Worker override maps. Tests, owning prose and generated output are evidence, not additional runtime authorities. New lanes/expressions still require the full review below.

1. **Audit existing slots.** Run `npm run check:cron-connections`. The checker derives each trigger's peak from `shared/lib/scheduled-runner-registry.ts`: serial chains use the max child budget, parallel chains are summed, and budget-only side work is modeled as a separate serial stage. The CLI prints only headroom-full (`5/6`) and failing triggers plus a summary count, so read `evaluateCronConnectionBudget()`'s `triggerReports` when you need each slot's individual peak and the slots at or below `4/6`.
2. **Fit into an existing trigger.** Map the new job into a slot plan in `shared/lib/scheduled-runner-registry.ts` to share an existing trigger that has headroom. Jobs sharing a slot must consume or cancel any fetch response bodies before opening more fetches; see `docs/worker-and-api-limits.md`.
   For a new logical lane, explicitly choose `cpuPlacement` in `CRON_SCHEDULE_DEFINITIONS` using the measured CPU workload; a lane marked `hourly-physical-required` must use only single-minute hourly physical aliases. Preserve existing placement declarations unless a measured owner review approves reclassification. Regenerate both deployed arrays with `npm run generate:wrangler-crons`, then review their combined inventory; do not hand-edit cron lines.
3. **Only add a new cron expression after** the current growth gate has been re-reviewed and the consolidation/rebalance path above is complete. A fetch-isolated job still documents why it cannot share a slot (e.g. dedicated rate-limit budget for blacklist sync, mint-burn, dex-discovery, telegram dispatch).
4. **Update `CRON_CONNECTION_BUDGET_ENTRIES`** in `shared/lib/cron-jobs.ts` to declare the new job's `maxConnections`, `connectionGroup`, and exact `scheduleKey`. A budget row does not follow a job across schedule identities: moving a job requires moving its budget row in the same change. `connectionGroup` documents serial sharing within a chain, but it does not reduce the peak across independent parallel chains. The CI guardrail `scripts/ci/check-cron-connection-budget.ts` (invoked via `npm run check:cron-connections`) blocks merges when any trigger is at or above `6/6`.
5. **Update `docs/worker-infrastructure.md`** with the new trigger's purpose, expected steady-state connection usage, and rationale for the cadence.

## Why this matters

- Adding triggers without auditing inflates the Workers cron surface and increases the chance of one slot's failure mode interfering with another.
- The platform limit is per invocation, not per Worker, so every scheduled tick needs its own bounded fetch plan. The repo's stricter trigger-wide model prevents nested phases from producing queued or failed `fetch()` calls at the platform ceiling.
- Re-architecting batched dispatch (one trigger fanning out to many logical jobs via the slot plans in `shared/lib/scheduled-runner-registry.ts`) is the supported path once any `CRON_GROWTH_HEADROOM_POLICY` gate is reached; bespoke new triggers should be the exception.

## Enforcement

- `npm run check:cron-connections` (`scripts/ci/check-cron-connection-budget.ts`) — runs for Worker-impacting PRs; rejects missing/stale schedule-bound budget rows, triggers at or above `6/6`, and counts above `CRON_GROWTH_HEADROOM_POLICY`'s fetch-capable-job or headroom-full-slot ceilings.
- `npm run check:cron-sync` (canonical path: `scripts/ci/check-cron-schedule-sync.ts`) — keeps the duplicate-free union of both Wrangler configs aligned with `shared/lib/cron-jobs.ts` and `shared/lib/scheduled-runner-registry.ts`, rejects omitted, duplicate or misowned expressions, and enforces the unchanged aggregate physical-trigger gate in `CRON_GROWTH_HEADROOM_POLICY`.
- `shared/lib/__tests__/cron-jobs.test.ts` — asserts an explicit `cpuPlacement` on every logical schedule and single-minute hourly physical aliases for every `hourly-physical-required` lane; placement reclassification still requires measured owner review.

## Queue/Workflow proposals

[ADR-26](../architecture.md#adr-26) owns the parity gate; its [measurement record](adr-26-workflows-measurements.md#parity-answers-and-lane-decisions) defines the six questions future proposals must answer against current code and observed execution. Historical evidence is not new deployment authorization. The [sunset record](worker-infrastructure-appendix.md#safety-score-v9-workflow-shadow-pilot) alone owns V9 retirement status, rollback floor and pending observation/cleanup. Workflow IDs, retries and restarts do not supply D1 fencing, exactly-once writes or cron accounting.

The former 41-expression proposal remains git-only history and authorizes no current removal. Beyond the bounded reserve Queue wakeup amendment, future Queue/Workflow/DDR/DEX proposals need separately approved current capacity, heap and replay evidence, unchanged logical slot identity, updated shared schedule metadata, and passing cron-sync/connection gates. Reserve heads and fallback remain Cron-native; no expression or fence is freed.
