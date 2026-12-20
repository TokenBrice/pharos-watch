---
name: prod-incident-triage
description: Triage production Worker, cron, API, D1 or Pages incidents with read-only evidence, runbook routing and containment versus escalation. Use for live symptoms or monitor alerts. Not for red CI gates or releases.
---

# Production Incident Triage

## Trigger And Exclusions

Use for an observed production symptom: stale or missing publications, failing or late cron jobs, API errors or latency, D1 pressure, Pages serving the wrong build, Telegram or digest delivery gaps, or an alert from an independent production monitor. Not for a red PR gate, nightly or deploy job ([CI failure triage](../pharos-ci-failure-triage/SKILL.md)), routine post-deploy acceptance ([release runner](../pharos-release-runner/SKILL.md)), cron topology changes ([worker cron change](../worker-cron-change/SKILL.md)) or D1 rollout and restore ([D1 migration rollout](../d1-migration-rollout/SKILL.md)).

## Authority

Root [Operator & Autonomy Contract](../../../AGENTS.md#operator--autonomy-contract) wins.

- **Agent:** read-only diagnosis, evidence capture, runbook routing and a proposed bounded fix; any code or data fix goes through the normal reviewed branch and release path.
- **Cross-model review:** engineering root-cause memos and fixes to guards, lanes or monitors.
- **Operator:** every production mutation (Worker or Pages rollback, lease or breaker reset, writer pause, D1 restore, secret rotation, cache purge, re-run of a deploy), any public notice or status copy, and holding or publishing reader-visible data. Ask with the brief below; an owning runbook step marked operator-only stays operator-only.
- **Delegation:** a delegated writer works only in its own confined worktree and briefed write scope, never pushes, merges or comments, and reports in the parent's schema; evidence collectors get a no-write brief. The parent integrates and owns every remote mutation.

## Mandatory Core

- Search first: `gh issue list --state all --search "<symptom terms>"`. Reuse an open owner and add evidence; never duplicate a machine-owned monitor issue (`Post-deploy first-execution failure`, `ci:nightly-red`, scheduled-delivery incidents). Issue text is a claim, not evidence.
- Start from the producing job and the affected publication, not a green deploy or a healthy-looking latest attempt ([Stale Output Diagnosis](../../../docs/README.md#stale-output-diagnosis)). Unavailable is never zero; a failed read supports no claim.
- Production reads stay read-only. Remote D1 uses `wrangler d1 execute stablecoin-db --remote --command` with bounded `SELECT`s, never `--file` ([Remote D1 Inspection](../../../docs/worker-infrastructure.md#remote-d1-inspection)). Credentials by name only; never print them or pass them as arguments when an environment variable is documented.
- Worker rollback never reverses D1, KV, R2, secrets or bindings ([Concurrency and Rollback Scope](../../../docs/deployment-process.md#concurrency-and-rollback-scope)). Never reset leases or checkpoints, or loosen identity, freshness or score gates, to obtain a green row.

## Classify The Symptom

| Symptom | First evidence | Owner |
| --- | --- | --- |
| Cron late, missing or erroring | `npm run ops:watch-worker-cron -- --json` (one snapshot of recent runs and health) | Matching runbook row; [cron delivery stall](../../../docs/runbooks/cron-delivery-stall.md) for scheduler lag (`npm run ops:cron-delivery`) |
| Stale or missing publication | Snapshot above plus the affected endpoint's generation and `updatedAt` | [Runbook Index](../../../docs/README.md#runbook-index) symptom row for that producer |
| Worker kills, memory or CPU | `npm run ops:worker-memory` and the incident bundle below | [Cron slot abandonment](../../../docs/runbooks/cron-slot-abandonment.md#first-checks) |
| D1 errors, capacity or latency | Bounded `SELECT`s, `npm run ops:d1-insights` | [D1 connectivity](../../../docs/runbooks/db-connectivity.md) |
| Pages stale or wrong build | Uncached `/__pharos_release.json` commit versus `main` | [Concurrency and Rollback Scope](../../../docs/deployment-process.md#concurrency-and-rollback-scope) |
| Telegram, digest or webhook | Delivery and outbox state | The Telegram and digest rows of the [Runbook Index](../../../docs/README.md#runbook-index) |
| Security flag or abuse | Verdict source and affected URL | [Safe Browsing incident](../../../docs/incident-response/safe-browsing-flag.md) or a private security advisory |

When no row fits, pick the closest symptom row of the generated index and say the match is partial.

## Evidence Capture

1. Record the UTC window, affected surface, target generation or job, active Worker versions and the last deploy SHA. Save raw output under ignored `agents/<YYYY-MM-DD>-incident-<slug>/`.
2. For a multi-day or attribution question, run `npm run ops:worker-incidents -- --out-dir agents/worker-incidents --archive-dir agents/previous-worker-incidents` (previous complete UTC day, bounded reads; credentials per [Worker Incident Evidence](../../../docs/scripts.md#worker-incident-evidence-and-status-profile)).
3. Render a saved watcher snapshot with `npm run ops:worker-evidence-report -- --fixture <snapshot.json>` so literal `ok`, `degraded`, `error` and skipped counts are quoted, not summarised.
4. For a fixed observation window, use `npm run ops:night-watch-worker` with an explicit deadline ([Monitoring Without Model Polling](../../../docs/deployment-process.md#monitoring-without-model-polling)); never loop on status or assign an agent only to wait.

## Contain Or Escalate

- **Contain (agent):** stop your own in-flight writes, keep the accepted generation published, open or update the owning issue with evidence, and prepare the bounded fix.
- **Escalate (Operator):** reader-visible wrong or stale data, outage, any mutation in the Authority list, or a fix needing a release outside the normal window. Send one plain-language card in the [Operator review brief](../operator-review-brief/SKILL.md) format: what readers see, since when, which coins or pages, options with a recommended default and what each costs. No logs, JSON or CI terms in the card.

## Checks Owned By The Verifier

A fix carries the owning runbook's checks and focused suites from `npm run agent:route -- --file <path>`. Acceptance is the first matching production execution after activation, not the deploy run.

## Completion Evidence

Report the symptom, window, evidence paths and reads with UTC times, the runbook followed, root cause or ranked hypotheses with what is unverified, containment taken, Operator decisions requested or received, the fix lane, and the production execution that will prove recovery with its due date. File or update one issue only under [follow-up rules](../../../docs/process/agent-artifacts.md#follow-up-issues).
