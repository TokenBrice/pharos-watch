# Plan Template

Write `agents/<YYYY-MM-DD>-issue-resolution/PLAN.md` in the main checkout. The executor has no memory of the planning session: the plan must stand alone, with the triage table and evidence files beside it.

```markdown
# Issue resolution plan — <YYYY-MM-DD>

## Operator Brief
(at most one page, plain stablecoin language; no repo paths, lane names, test or CI jargon)
- What readers will notice after this pass: <2–4 bullets, or "nothing visible">
- Coins, grades or pages that would move: <plain table, or none>
- Your decisions (domain class only):
  | D# | Question | Options, recommended first | Default if silent | Preview |
- Shipping: <what would be released and when; nothing ships without your explicit approval>
- Settled without you: <n> engineering calls by cross-model review (section 2)

- Status: awaiting Operator verification (nothing executed)
- origin/main at planning: <sha> · open issues: <n> · open PRs: <list>
- Retention: keep until every row is closed or moved to an issue; delete after owner confirmation

## 1. Scope rollup
| Verdict | Count | Issues |
(every triaged open issue once; triaged counts plus auto-skipped sum 1:1 to the open inventory)
- Auto-skipped (ops:calendar / ops:upstream-wait, Due > +7d): <n> (<#list or none>)
- Expected net issue delta: closed (<n>) − newly filed (<n>) = <delta>
- Consolidation / pruning: <tracker duplicates, split-date merges, and retired low-value rows>

## 2. Decisions
(the decision table with `class`, rulings verbatim with who ruled; unanswered rows marked)

## 3. Resolvable issues
### #<n> <title> — <verdict>
- Done when: <clause> → met / covered by <lane> / spun off (D#)
- Root-cause hypothesis: <what the evidence shows, not the issue's guess>
- Evidence read: <files at sha, commands, live reads with UTC time>
- Unverified: <assumptions the executor must confirm first>
- Change sketch: <files, owning skill, methodology or generated-artifact impact>
- Checks: <focused checks, owning suites>
- Closure criteria: <evidence that proves each clause after the change is live>
- Acceptance: <first production execution to observe, and when>

## 4. Excluded issues
| # | Verdict | Reason | Next gate or date | `Due:` move needed |

## 5. Lanes, batches and order
| Wave | Lane | Issues | Write scope | Depends on | Release PR batch |
- Ordering constraints: <shared generated artifacts, methodology versions, budget, expiries>
- Design-first lanes (cap 1–2 bounded, buildable in-pass): <design memo → review → approval (Operator for `domain`, cross-model review for `engineering`) → Build-ready: comment → build>

## 6. Review
Every write lane gets an independent diff review before integration. Cap: 3 rounds per lane, then re-scope through cross-model review; only a resulting `domain` question goes to the Operator.

## 7. Deploy windows
| Release PR | Surfaces | Window constraint | First execution to observe |

## 8. Executor prerequisites
<installed dependencies, tool logins by name, Operator-only steps, files to leave untouched>

## 9. Worker common brief
<the brief from references/worker-common-brief.md, with the evidence path filled in>

## 10. Ledger
| Lane | Issues | Worktree / branch | Status | Review rounds | PR | Merge SHA | Deploy run | Acceptance | Notes |

## 11. Closure rules
<the closure audit from references/closure-and-batching.md; proposed new issues (default none — each must pass the filing bar and name why no existing open issue or standing tracker can hold it)>
- Resolution-efficiency metrics to report in `CLOSURE.md`:
  1. Actionable open backlog (excluding standing trackers, `ops:calendar` >7d, `ops:upstream-wait`): <before> → <after>
  2. Full-closure ratio (`closed / (closed + partial-advance + design-first)`): <ratio>
  3. Net issue delta (`closed − newly filed`): <delta>
```

## Filling Rules

- The Operator Brief comes first and stands alone: it lists only `domain`-class decisions, each with a default if silent, and links local preview screenshots or a visual QA contact sheet for every visible change. Engineering detail stays in sections 1–11.
- Section 3 holds only `close-now`, `close-redundant`, `fix`, `partial-advance` and `design-first` rows; a `partial-advance` row names the clauses that stay open and their gate.
- Every hypothesis cites the evidence that supports it. A hypothesis with no supporting read goes under `Unverified`, not under `Root-cause hypothesis`.
- A lane's write scope is a file or directory list. Two lanes that write the same file are one lane or strictly ordered.
- Section 7 follows [Operational Acceptance](../../../../docs/deployment-process.md#operational-acceptance); copy the constraint that applies to each release and name the production execution that proves it.
- The ledger starts with one row per lane at status `planned`. Statuses: `planned`, `running`, `in-review`, `held`, `superseded`, `dropped`, `merged`, `accepted`; a held, superseded or dropped row states why.
- Leave no placeholder: a field with nothing to say is `none`.
