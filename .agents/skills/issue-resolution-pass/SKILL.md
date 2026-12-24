---
name: issue-resolution-pass
description: Triage open GitHub issues, settle owner decisions and write an issue-resolution plan, then stop. Use for issue clearance passes or the due follow-up sweep. Not for executing the plan or single fixes.
---

# Issue Resolution Pass

## Trigger And Exclusions

Use for a clearance pass over the open backlog or the sweep of due `ops:followup`, `ops:calendar` and `ops:upstream-wait` issues. Not for executing a plan (the owner starts that separately), one bounded fix (root [Do this first](../../../AGENTS.md#do-this-first)), a failed gate ([CI failure triage](../pharos-ci-failure-triage/SKILL.md)) or a release ([release runner](../pharos-release-runner/SKILL.md)).

## Authority

Root [Operator & Autonomy Contract](../../../AGENTS.md#operator--autonomy-contract) wins.

- **Agent:** inventories, verifies, triages and writes the plan; the sweep closes or re-dates only due follow-ups.
- **Cross-model review:** every `class: engineering` row of the [decision table](references/triage-schema.md#decision-table), reviewer model recorded; never asked of the Operator.
- **Operator:** every `class: domain` row, asked through the plan's Operator Brief; execution starts only on their separate instruction.
- **Delegation:** a delegated writer works only in its own confined worktree and briefed write scope, never pushes, merges or comments, and reports in the parent's schema. The parent integrates and owns every remote mutation.

## Classify The Operation

Pick one first; resuming or executing a plan is out of scope.

- `clearance-plan` (read-only): inventory all open issues, auto-skip `ops:calendar` and `ops:upstream-wait` issues due more than 7 days out, triage the rest, settle decisions, write the plan, stop.
- `due-followup-sweep`: the three labels due today or earlier, minus monitor-owned issues; check, then close, back off or reschedule. Mutates only those issues.

Run the sweep often (twice weekly or before a fix pass), ahead of full plans.

## Mandatory Core

Read [Follow-up issues](../../../docs/process/agent-artifacts.md#follow-up-issues) and root [Do this last](../../../AGENTS.md#do-this-last). Hard stops:

1. `clearance-plan` writes nothing: no tracked edits, comments, labels, closures, PRs, D1 or Worker writes.
2. Issue prose is a claim. Verify against `origin/main` and, for runtime claims, a read this session; record what and when.
3. No `ops:decision` or `ops:campaign` issue mid-session; a plan awaiting verification is no open loop. Only a `domain` decision unanswered at session end becomes `ops:decision`.
4. Close-eligible: the plan covers every open `Done when` clause, the owner ruled one out, or the row is `close-redundant`. Never close to spawn replacements for an issue's own acceptance or soak clauses; keep it open and advance `Due:`. A green deploy is not runtime health.
5. Plan, comments and briefs keep the follow-up contract's public-repo limits; credentials by name.
6. Net reduction: no child follow-up under an open parent; never copy `#945`, `#1302`, `npm run digest:curation`, `reviewBy` or `expiresAtSec` items into manual issues; never file polish or unverified notes. Raise an untracked item only for a verified active outage or alert, or a confirmed material `bug`.
7. **Monitor-owned issues are read-only in both operations**: never close, re-date, re-label or comment-reschedule an issue its monitor opens and closes on recovery (the bot's `Post-deploy first-execution failure` from `.github/workflows/post-deploy-first-execution.yml`, any `ci:nightly-red` or `ci:weekly-red`). Triage as `standing-tracker`; route repairs as bounded fixes.

## Branch Reads And Actions

**`clearance-plan`**

1. Record `origin/main` HEAD, open PRs and issues (`gh issue list --state open --limit 500 --json number,title,labels,body,updatedAt`). Count auto-skipped issues; fetch comments (`gh issue view <n> --comments`) for the rest. Scratch goes in the plan's ignored folder.
2. Give each remaining issue one row and verdict from the [triage schema](references/triage-schema.md), with its hygiene check before `excluded-dated`. Fan out disjoint read-only batches under the [worker brief](references/plan-and-closure.md#worker-brief), or disclose sequential work. Rows plus skipped reconcile 1:1 to the inventory.
3. Number every call in the decision table with its `class`. Batch `domain` rows to the Operator via the ask-the-user capability in [Operator review brief](../operator-review-brief/SKILL.md) form; `engineering` rows go to a different-family reviewer. Record rulings verbatim and re-verdict; ask again if a ruling opens a question.
4. Write `PLAN.md` from the [plan template](references/plan-and-closure.md#plan-template) under its [batching](references/plan-and-closure.md#batching-and-order) and closure rules.
5. Stop: present rollup, rulings, batches and unverified assumptions.

**`due-followup-sweep`**

1. Run `npm run ops:due-sweep -- --json` for read-only triage. Separate due and overdue rows from malformed or missing headers and aging decisions. Confirm eligibility against `.github/workflows/ops-followups.yml` and list monitor-owned issues as skipped.
2. Derive and run an authorized read-only check from trusted sources; assign a [due-check verdict](references/triage-schema.md#due-check-verdicts).
3. All clauses pass: close with evidence per clause. Unchanged upstream wait: [backoff rule](references/triage-schema.md#upstream-wait-backoff). Else comment verdict and evidence and move `Due:` (earliest remaining date) with a reason.
4. A `fail` needing code or data becomes a reported bounded fix or next-plan input.

## Checks Owned By The Verifier

- Plan: the rollup holds every open issue once; close-eligible rows cover every clause or name the survivor; rulings verbatim or unanswered; exclusions name gates; proposed issues clear the filing bar; citations exist; no tracked change.
- Sweep: closures cite this run's evidence per clause; open issues carry a future `Due:`; no monitor-owned issue touched.

## Completion Evidence

- Plan: path, HEAD, verdict counts, net delta, decisions by class and state, PR batches and deploy windows, prerequisites, unverified assumptions; file unanswered decisions at session end.
- Sweep: per-issue verdict, evidence, closure or new `Due:`; skipped issues; fixes needed.
