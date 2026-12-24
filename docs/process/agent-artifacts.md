# Agent Artifacts

## Source Of Truth

`docs/` and `README.md` are the verified corpus. Keep plans, audits, calibration reports, screenshots and handoffs in ignored `agents/` unless explicitly asked to preserve them. Distill reusable findings into verified docs.

## Where To Put Durable Material

Feature and route docs own behavior, structured methodology changelogs own version history, `docs/process/` owns repeatable policy and `docs/runbooks/` owns remediation. Use commit, PR, issue-comment and run permalinks for durable receipts.

## Campaign Index And Handoff

Bounded fixes need a concise outcome and focused checks. For substantial cross-session work, leave `CLOSURE.md` in `agents/<YYYY-MM-DD>-<slug>/`. Record the goal, invariants, authority, owner, status, changed files, checks and CI, deployment and operational evidence. Reconcile each task ID as completed, deferred, superseded or blocked with a reason. Include durable destinations, next action and owner, retention review date or event, removal conditions and required confirmation. Add a README, ledgers, dispatch packets or evidence folders only when useful.

A machine-readable `closure.json` has nonempty `campaignId`, `summary` and `retentionOwner`, a `status` of `open` or `settled`, and four arrays.

- `pendingChecks` lists outstanding checks. Settled campaigns require an empty list.
- `artifacts` lists retained file or directory paths.
- `evidenceLinks` lists supporting paths or HTTP(S) URLs. Local paths resolve from the campaign, except `agents/` and `docs/` paths resolve from the checkout. Only local existence is checked.
- `issues` contains objects such as `{"number":1302,"labels":["ops:tracker"]}` with optional `evidenceLinks`. For `ops:*` issues, both shared and issue-specific evidence must survive scratch cleanup.

Run `npm run agent:closure-check -- --dir <campaign-dir>` or pass `--file <closure.json>`. Use `--json` for validation results or `--render-md` to print the summary. Review it before saving as `CLOSURE.md`.

## Cleanup Rule

Before removing scratch, search verified docs, tests, source comments and changelogs for references. Migrate durable findings and update references. Remove your own bulky intermediates, including replays, captures, D1 copies, heap snapshots, logs, copied checkouts, `worktree-files` and completed worktrees. Preserve summaries and evidence through their recorded gates. Record when any retained large file can go.

`npm run agent:gc -- --json` previews regular-file bytes for SQLite files, logs, archives and replays in settled campaigns or dated directories inactive for 30 days (`--min-age-days`). Open manifests and retained links are protected. The plan also checks clean detached and `hbt/child/` worktrees merged into local `main`, excluding primary and current checkouts and trees with ignored files. Branches stay intact. Use `--execute` only after reviewing the entire plan and confirming authority over every item. Age and ignore status grant no permission to delete another session’s work.

### Follow-up issues

Default to `Follow-ups: none`. Under [Do this last](../../AGENTS.md#do-this-last), file only work that would silently slip after the session. Search all issue states first and reuse existing owners. Keep one issue per rollout or theme, advance its earliest remaining due date, and avoid child or replacement tickets. Finish buildable fixes separately from passive waits and verification.

| Label | When to use it |
| --- | --- |
| `ops:followup` | Unowned, unmonitored high-risk Worker, D1, ingestion or methodology checks or soaks whose proving window falls after the session |
| `bug` | Confirmed material out-of-scope defects that cannot be fixed in-session |
| `ops:calendar` | Hard external deadlines or 4–12 week experiment readouts without a calendar owner. Clearance passes skip until within seven days |
| `ops:upstream-wait` | Confirmed material vendor, issuer or protocol blockers. Recheck after 14 then 30 days, then request an owner choice to document and close or revisit every 90 days |
| `ops:decision` | Operator decisions still unanswered after asking in-session |
| `ops:campaign` | Owner-requested multi-PR tracking only |
| `ops:tracker` | Standing automation, discoverable with `is:issue is:open label:ops:tracker` |

Check #945, #1302, `npm run digest:curation`, review registries, nightly and weekly CI, cron liveness, Worker memory and [first-execution monitors](../deployment-process.md#independent-production-monitors) before filing. Confirm the job and proving window are covered. Put special renewal caveats in the registry or owning doc. Avoid duplicate CI or user intake, polish, optional refactors, unverified hypotheses and unrequested plans.

Public issues must stand alone after scratch cleanup. Omit row-level D1 data, chat IDs, partner or commercial details and credentials. Use private advisories for security gaps. The [follow-up form](../../.github/ISSUE_TEMPLATE/ops_followup.yml) supplies the block below. Use the [acceptance form](../../.github/ISSUE_TEMPLATE/ops_acceptance.yml) for plain domain choices, default, affected coins and pages, and local preview evidence.

```
Due: YYYY-MM-DD
Origin: PR #N / commit / ADR-N
Check: exact query, command or URL that answers it
Done when: closing condition
Evidence: PR, run, issue-comment permalink or verified doc anchor
```

For follow-ups, calendar entries and upstream waits, put the next check date alone on the Due line. The [daily reminder](../../.github/workflows/ops-followups.yml) reads the first matching date, includes today UTC and ignores trailing text. Close with the PR (`Closes #N`) or an evidence comment after recording durable facts.

## Pinned On-Chain Evidence

See [pinned capture and provider rules](pinned-onchain-evidence.md).

## Architectural decisions

See the [ADR charter and enforcement rules](adr-charter.md#architectural-decisions).

## Agent Skills

See [skill layout, metadata and budgets](harness-and-hooks.md#agent-skills).

## Harness Configuration

See [harness parity and delegation](harness-and-hooks.md#harness-configuration).

## Recurring Maintenance

See [weekly queues and retention](harness-and-hooks.md#recurring-maintenance).

## Plugins And MCP

See [plugin policy](harness-and-hooks.md#plugins-and-mcp).

## Local Hook Setup

See [hook installation and diagnostics](harness-and-hooks.md#local-hook-setup).
