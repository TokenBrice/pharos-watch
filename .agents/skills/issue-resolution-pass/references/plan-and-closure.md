# Plan, Batching And Closure

## Plan Template

`agents/<YYYY-MM-DD>-issue-resolution/PLAN.md` (main checkout) stands alone for an executor without session memory, beside the triage table and evidence. Empty fields say `none`.

1. **Operator Brief** first, one page, in [Operator review brief](../../operator-review-brief/SKILL.md) form: reader-visible effects; moving coins, grades or pages; `domain` decisions only (`| D# | Question | Options, recommended first | Default if silent | Preview |`, screenshots for visible changes); what ships when (only on explicit approval); engineering calls settled by cross-model review. Then status, `origin/main` SHA, open issues and PRs, retention.
2. Rollup (`| Verdict | Count | Issues |`, auto-skipped count, net delta `closed − filed`, consolidations).
3. Decisions with verbatim rulings.
4. Resolvable rows: clause coverage, evidence-backed hypothesis (else Unverified), evidence read, change sketch (skill, artifacts), checks, closure criteria, proving execution; `partial-advance` names open clauses.
5. Excluded rows with gate or date and `Due:` move.
6. Lanes (`| Wave | Lane | Issues | Write scope | Depends on | Release PR |`); lanes writing one file merge or serialize.
7. Review, deploy windows, prerequisites, worker brief, ledger (`planned`, `running`, `in-review`, `held`, `superseded`, `dropped`, `merged`, `accepted`; held, superseded and dropped say why), closure rules, proposed issues (default none).

## Batching And Order

1. Parallel worktree lanes, then few release PRs, one commit per lane.
2. First: red nightly, reviews or waivers expiring before next session, [test-corpus](../../../../docs/testing.md#test-corpus-budget) debt (overrides need cross-model-approved `Test-Budget-Justification:`), secret-scan policy entries later PRs need ([CI guardrails](../../../../docs/security-governance.md#ci-guardrails)).
3. Lanes sharing a generated artifact or methodology version share one regeneration and bump, or serialize ([ADR-3](../../../../docs/architecture.md#adr-3)).
4. `design-first`: at most 1–2 bounded designs per pass, approved by the Operator (`domain`) or cross-model review (`engineering`), then `Build-ready: <memo>` on the issue; multi-PR architecture gets its own session.
5. Data lanes wait for the scoring or schema change they need.
6. Name prerequisites: dependencies, expiring logins, owner-only steps, dirty files.

Each write lane gets an independent read-only diff review (else a disclosed self-review), at most 3 rounds, then cross-model re-scope; only a `domain` question reaches the Operator. [Operational Acceptance](../../../../docs/deployment-process.md#operational-acceptance) owns deploy windows; each release names its proving execution, and an unmonitored check after the session keeps its issue open with a moved `Due:` (or one rollout issue), unless [independent monitors](../../../../docs/deployment-process.md#independent-production-monitors) catch it.

## Closure Audit

1. Close on evidence per clause read after the change is live, or `close-redundant` pointing at the survivor.
2. Partial advance: comment progress, move `Due:` to the earliest gate; never close-and-spin-off. One issue per theme or rollout.
3. Fix material findings before merge; polish and hypotheses stay in the PR or summary. Search issues and trackers before filing.
4. First executor step: post `Operator decision DEC-YYYYMMDD-N, YYYY-MM-DD: …` or `Cross-model review (<model>), YYYY-MM-DD: …` on each issue.
5. Monitor-owned issues stay untouched even after the fix; record them as `standing-tracker` with the clearing run.
6. `CLOSURE.md` reconciles every row as closed, advanced, excluded, held or reopened and reports actionable open backlog (excluding standing trackers, `ops:calendar` >7d, `ops:upstream-wait`), full-closure ratio `closed / (closed + partial-advance + design-first)` and net delta `closed − newly filed`; keep it current.
7. Remove worktrees and bulky scratch you created ([Cleanup Rule](../../../../docs/process/agent-artifacts.md#cleanup-rule)).

## Worker Brief

Prepend to every delegated job with its task, scope and word cap; triage batches add issues and the [triage schema](triage-schema.md).

```markdown
Pharos worker: read root AGENTS.md, run `npm run agent:route -- --file <path>` per file you cite or edit, apply root hard rules. Issue prose is a claim: verify against origin/main and, for runtime claims, a timed read-only production read.
Do only your task. Read-only unless granted a write scope; then edit only it in your own worktree and commit locally. Never push, touch PRs or issues, deploy or write D1; never stash, reset, stage or delete others' files. Credentials by name; no row-level D1, chat IDs or partner detail.
Write evidence to [absolute agents/<date>-issue-resolution/ path in the main checkout]. Report in at most [N] words with unverified assumptions; write lanes add files, checks and generated-artifact changes. Stop at your time-box.
```
