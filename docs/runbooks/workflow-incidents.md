# Workflow failure triage

## Scope and ownership

Use this runbook for failed GitHub Actions validation, deployment, and scheduled automation runs. Workflow YAML defines required jobs, advisory jobs, and intentionally skipped surfaces; the owning producer or deployment runbook defines operational acceptance.

Nightly and weekly validation each upsert and close one red issue (`ci:nightly-red`, `ci:weekly-red`). Scheduled refreshes, monitors, curation jobs, and daily ops reminders keep one bot-owned issue per marker through the shared incident action (`.github/actions/upsert-incident-issue`); the next good run closes incident issues while report issues (`#945`, `#1302`) update in place. Close a validation-archive issue by hand once its day is sealed. [Registry drift](#registry-drift), [assurance report age](#assurance-report-age), scheduled-delivery, curation and agent-maintenance issues keep their own owners.

## Notification channel

Failures surface as red GitHub Actions runs and GitHub notifications. Job logs, step summaries, and retained artifacts provide the failure evidence; notification delivery follows the operator's GitHub notification settings.

## Scheduled start delay

GitHub starts this repository's `schedule` runs hours after their cron time, consistently. Measured over 2026-10-12 → 2026-11-09 (#1949): `weekly-validation` (Mon 06:17 UTC) started 6.5–9.5 h late, the weekly maintenance candidates / expiry sweep jobs (now consolidated in `curation-weekly.yml`, Tue 05:45 UTC) started 4.5–9.5 h late, and daily follow-ups / DDR curation watch (now consolidated in `ops-daily.yml`, daily 07:30 UTC) started 6–10 h late. The cron minute is a not-before time, never a delivery time.

- Expect follow-up reminders and DDR follow-ups in the afternoon or evening UTC. A scheduled run that has not started by its cron time plus 12 h is the incident threshold; an earlier absence is the normal delay.
- Acceptance of a workflow change cannot rely on the same-day scheduled run. Where supported, verify a manual `workflow_dispatch` on `main` at the merged SHA (including `security.yml` with `tool=zizmor`, `codeql`, or `all`). In either case, confirm the next scheduled run when it arrives.
- Do not move a cron earlier to compensate: reports and overdue reminders are computed at run time, so an earlier nominal time changes their window whenever GitHub does start on time.

## Registry drift

The `registry-drift` job in `curation-weekly.yml` runs Tuesdays at 05:45 UTC (plus `workflow_dispatch` with `task=registry-drift`) and maintains one issue, “Registry differs from outside sources”. It also checks yield size, links and DefiLlama’s $5M list against the registry and cemetery.

- Confirm leads at the primary source. Fix the record or document the reason and expiry in `scripts/lib/registry-drift-accepted.ts`. The suffix after `#` identifies one address or difference. Supply acceptances cover only the reviewed ratio. The weekly digest lists expiring rows. The Operator decides listings.
- Only HTTP 404, HTTP 410 or a name that does not resolve counts as a dead link. A refusal such as 403 or 429 proves nothing.
- `deployments` checks CoinGecko addresses on resolved chains. `deployment-chains` reconciles DefiLlama chains, pegs and balances. An absent chain needs detail within two days showing minted stock above inventory and circulation above bridge copies. USD totals cover the whole chain. The list cannot detect second contracts. Detail requests share two minutes. Timeouts and malformed rows count against the separate 75% floor for required issuance reads. Unjudged findings persist.
- `supply` compares on-chain quantities with CoinGecko. `listed-supply` reverses the check for fresh, unrestored CoinGecko totals. It needs a complete reviewed roster and pinned decimals and supply at verified EVM blocks or finalized Solana slots. Unsupported plans, share conversions and wallet deductions stay out. Above 10% drift, a second operator must agree on the finding and within 1% on quantity. One can flag a difference but cannot clear it.
- CoinGecko sometimes lists more circulating than total supply, which contradicts itself. `supply` then compares its positive total, but only when the published figure is the whole token supply. It never does so when the figure leaves out reviewed stock or unread deployments, values shares or covers only a wrapper. The section's note names every such coin, both figures and whether the total was used. A total that matches cannot clear an earlier finding while the circulating figure still differs: the finding stays “not rechecked” until both agree or someone closes it.
- Zero comparisons or coverage below the floor leave the issue unchanged and fail the run absent findings. Read the counts and coverage notes. Unchecked leads remain “not rechecked”. Close manually after resolving them. Logs show counts. Rerun with `npm run check:registry-drift -- --only <check> --body <path>`.
- `controls` checks current proxy implementations, admins, owners, Safe rosters and thresholds, explicit EVM roles, timelocks and Solana mint and freeze authorities. Compare the stated delay including zero, since a bypass can shorten the effective delay. Grants need a contract, holder and role. Ambiguous assignments remain unread.
- `controls` reads current state only. It scans no role-grant, ownership or upgrade events, so an unrecorded holder or a grant made and revoked between runs goes unseen.
- Controls and listed supply each allow 10 minutes and 15,000 keyless requests. Blocks an hour old are stale. One reader can confirm an unflagged control. Differences, open leads and unexpected empty replies need a second read. Disagreement or unconfirmed absence stays unread. The report distinguishes single-reader leads, missing getters, unproven empties, ambiguous evidence and owners named elsewhere.
- The 75% floor for `controls` leaves out only getters shown not to exist: two operators must each return an empty answer (`0x`) from an address with code, or two empty admin slots for a proxy admin's owner. Reverts, malformed answers, an address without code and recorded values that read empty prove no absence and count as uncompared. An absence is never a comparison and never clears an earlier finding. The link floor is also 75%; do not lower it to hide refusals.

## Assurance report age

The `assurance-discovery` job in `curation-weekly.yml` runs `npm run check:assurance-freshness -- --probe-indexes` weekly on Tuesdays (05:45 UTC, plus `workflow_dispatch` with `task=assurance-discovery`) and keeps one issue for reviewed reports within 21 days of their live reserve or Safety Score age limit.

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
3. Interpret skipped jobs and steps through the workflow's classifier and dependencies. An unselected deploy surface may skip intentionally; the single Safety Map job intentionally skips browser setup and render/publish steps when planning finds today's map already published. Cancellation and unexpected dependency skips are not successful execution. Weekly's GA4 Web Vitals job is advisory.
4. Follow [CI failure triage](../testing-ci-pipeline.md#ci-pipeline) and the owning producer/deployment runbook. Reproduce narrowly, fix all causal failed-leaf defects in one revision, and run the smallest targeted checks. Provider or infrastructure failures do not justify unrelated code changes.
5. Before an authorized replacement push, run focused authoring checks; `npm run check:pr` is optional broader feedback under [Pre-push readiness](../testing.md#pre-push-readiness). Hosted CI owns readiness; local receipts are optional diagnostics. For production failures, [deployment acceptance](../deployment-process.md#operational-acceptance) distinguishes activation proof from live operational health.

Do not infer runtime recovery from a green workflow alone. The [memory monitor](./cron-slot-abandonment.md#first-checks), for example, can establish no currently observed alerting heavy kill with fresh available required Analytics evidence, not capacity or a fixed runtime defect; public kills and public broad-sample incompleteness remain report-only initially. Follow the owning runbook's observation and authority requirements before retries, production mutations, rollback, or lease changes.
