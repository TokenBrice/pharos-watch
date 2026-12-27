# Workflow failure triage

## Scope and ownership

Use this runbook for failed GitHub Actions validation, deployment, and scheduled automation runs. Workflow YAML defines required jobs, advisory jobs, and intentionally skipped surfaces; the owning producer or deployment runbook defines operational acceptance.

Nightly and weekly validation each upsert and close one red issue (`ci:nightly-red`, `ci:weekly-red`), and the weekly run replaces one `ci:weekly-report` report issue in place. Scheduled refreshes, reminders and security scans keep one incident issue each through [`upsert-incident-issue.yml`](../../.github/workflows/upsert-incident-issue.yml); the next good run closes it. Close a validation-archive issue by hand once its day is sealed. [Registry drift](#registry-drift), [assurance report age](#assurance-report-age), scheduled-delivery, curation and agent-maintenance issues keep their own owners.

## Notification channel

Failures surface as red GitHub Actions runs and GitHub notifications. Job logs, step summaries, and retained artifacts provide the failure evidence; notification delivery follows the operator's GitHub notification settings.

## Scheduled start delay

GitHub starts this repository's `schedule` runs hours after their cron time, consistently. Measured over 2026-10-12 → 2026-11-09 (#1949): `weekly-validation` (Mon 06:17 UTC) started 6.5–9.5 h late, `agent-maintenance-candidates` (Mon 07:15) 7–9.5 h, `ops-followups` (then Mon 07:30, daily since 2026-11-18) 7–10 h, `ddr-curation-watch` (daily 09:27) 6–8 h and `curation-expiry-sweep` (Tue 05:45) 4.5–7 h. The cron minute is a not-before time, never a delivery time.

- Expect follow-up reminders, the weekly CI report and DDR follow-ups in the afternoon or evening UTC. A scheduled run that has not started by its cron time plus 12 h is the incident threshold; an earlier absence is the normal delay.
- Acceptance of a workflow change cannot rely on the same-day scheduled run. Where supported, verify a manual `workflow_dispatch` on `main` at the merged SHA. For Zizmor, verify the qualifying push to `main`. In either case, confirm the next scheduled run when it arrives.
- Do not move a cron earlier to compensate: reports and overdue reminders are computed at run time, so an earlier nominal time changes their window whenever GitHub does start on time.

## Registry drift

`registry-drift.yml` runs weekly (Wed 05:41 UTC) and keeps one issue, "Registry differs from outside sources". It compares contracts and on-chain supply with CoinGecko, a coin's own yield-source size with its supply, DefiLlama's list of $5M or more with tracked coins and the cemetery, and recorded proxy implementations, proxy admins, owners and Safe signers with the chain. It also checks coin links and notice sources.

- A finding is a lead. Confirm it at the primary source, then correct the registry or add a dated row to `scripts/lib/registry-drift-accepted.ts` with the reason. The code after `#` in a key names one address or difference, so an accepted row does not hide a later one. A supply row hides only its reviewed ratio. The weekly digest lists rows that are about to expire. Whether to list an untracked token is the owner's decision.
- Only HTTP 404, HTTP 410 or a name that does not resolve counts as a dead link. A refusal such as 403 or 429 proves nothing.
- A deployment comparison requires a resolved chain and nonempty address. Below 75% coverage of eligible coins or platform entries the audit cannot report clean. An unjudged platform keeps its earlier finding even if other chains matched.
- Zero comparisons show as unread. Partial reads below the coverage floor show the count and any coverage note. Either leaves the issue unchanged and the run red if there are no findings. Unchecked findings remain listed as "not rechecked". After resolving them at source, close the issue manually. Logs show counts only. Rerun one part with `npm run check:registry-drift -- --only <check> --body <path>`.
- Controls are read at the latest block from keyless public RPCs, at most 10 minutes and 15,000 requests. An operator whose latest block is more than an hour old is not used. A match needs one operator, or two when the open issue lists the value. A difference, or an unexpected empty or zero value, is read again from a second one. Two different values, or an empty value nobody confirms, count as not read; a difference nobody else answers is marked "one operator". Without findings, the part fails only when over a quarter of the values were not read. On a chain with one working operator a listed finding stays until you close the issue by hand. The report counts unread values and those it could not compare: no `owner()` or proxy admin on chain, owners that the record names only elsewhere, and chains without a working public RPC (Harmony, Moonbeam and Polygon zkEVM).
- The check cannot judge coins whose published supply already comes from CoinGecko, controls outside EVM chains, timelock delays, or proxies recorded without a chain. Proxy implementations and admins use aligned proxy positions or a shared address. Ambiguous mappings stay unread. A record may name several possible owners. A renounced owner counts as nothing to compare. The report counts contracts without a recorded control on their chain.

## Assurance report age

`assurance-report-discovery.yml` runs `npm run check:assurance-freshness -- --probe-indexes` daily (07:15 UTC) and keeps one issue for reviewed reports within 21 days of their live reserve or Safety Score age limit.

- `newer-report-published`: review it under [report-backed registration](../live-reserves.md#adding-a-new-adapter).
- `period-desync`: renew the coin's `latestReport`, reserve composition and custody review together.
- `index-probe-unavailable`: the index was not read. It never means that no newer report exists. The summary counts these apart from successful probes.
- Each limit names its own report; the two can differ.

## Response and verification

1. Capture the run URL/ID, attempt, event, head SHA, and whether that SHA is still current. Read the run and failed logs:

   ```bash
   gh run view <run-id> --repo TokenBrice/pharos-watch --json status,conclusion,event,headSha,workflowName,url,jobs
   gh run view <run-id> --repo TokenBrice/pharos-watch --log-failed
   ```

2. Collect **every failed leaf job and step**, its exact command, and the first actionable error. Expand matrix and reusable-workflow failures rather than stopping at their failed parent. If logs are unavailable or expired, record that limitation and preserve available summaries/artifacts; do not invent an error.
3. Interpret skipped jobs and steps through the workflow's classifier and dependencies. An unselected deploy surface may skip intentionally; the single Safety Map job intentionally skips browser setup and render/publish steps when planning finds today's map already published. Cancellation and unexpected dependency skips are not successful execution. Weekly's Node 26 compatibility job is advisory.
4. Follow [CI failure triage](../testing.md#ci-pipeline) and the owning producer/deployment runbook. Reproduce narrowly, fix all causal failed-leaf defects in one revision, and run the smallest targeted checks. Provider or infrastructure failures do not justify unrelated code changes.
5. Before an authorized replacement push, run focused authoring checks; `npm run check:pr` is optional broader feedback under [Pre-push readiness](../testing.md#pre-push-readiness). Hosted CI owns readiness; local receipts are optional diagnostics. For production failures, [deployment acceptance](../deployment-process.md#operational-acceptance) distinguishes activation proof from live operational health.

Do not infer runtime recovery from a green workflow alone. The [memory monitor](./cron-slot-abandonment.md#first-checks), for example, can establish no currently observed alerting heavy kill with fresh available required Analytics evidence, not capacity or a fixed runtime defect; public kills and public broad-sample incompleteness remain report-only initially. Follow the owning runbook's observation and authority requirements before retries, production mutations, rollback, or lease changes.
