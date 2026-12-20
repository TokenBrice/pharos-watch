---
name: operator-review-brief
description: Write the plain-language decision card and local preview package the non-developer Operator rules on. Use for methodology, grade, listing, waiver, copy, UX or release decisions. Not for engineering calls or PR bodies.
---

# Operator Review Brief

## Trigger And Exclusions

Use whenever work needs an Operator ruling: methodology, score or grade moves, listings, delistings, waivers, public copy, UX and explicit release approval. Other skills hand their domain questions here. Not for engineering, CI, test-budget or architecture calls, which go to cross-model review, nor for the PR engineering section.

## Authority

Root [Operator & Autonomy Contract](../../../AGENTS.md#operator--autonomy-contract) wins.

- **Agent:** prepares evidence, impact tables and previews, recommends a default, records the ruling verbatim.
- **Cross-model review:** settles every engineering question before the card is written, so the card asks only domain questions.
- **Operator:** the stablecoin domain expert decides; they read no code. Silence is not approval for anything that ships.
- **Delegation:** a delegated writer works only in its own confined worktree and briefed write scope, never pushes, merges or comments, and reports in the parent's schema; the parent sends the card. The parent integrates and owns every remote mutation.

## Mandatory Core

- Write for a stablecoin expert, not a developer: coin names with tickers, grades, pages and dates. No repo paths, branch or lane names, JSON, schema fields, test or CI terms, model names or commit hashes.
- One decision per row. Options are concrete and mutually exclusive, the recommended default comes first with a one-line reason, and every option states what readers would see.
- Show impact, do not describe it: before/after grades from a reproducible comparison and screenshots for anything visible. Data captured locally is labelled simulated.
- Never ask what code, docs or an earlier ruling already settles, or what cannot be decided until data exists; prepare that evidence and come back.
- Follow [Pharos Editorial Style](../../../docs/editorial-style.md#claim-safety) for claim safety; grades read `NR` as "Not rated", distinct from "Rating unavailable".

## Build The Evidence

1. **Coin impact.** Run `npm run curation:impact` (base `origin/main` against the working tree; `--base`/`--head` for commits). It lists score and grade movers, score-neutral changes and per-coin curation changes, with local preview links. For a Safety Score change, pass replay files with `--before <path> --after <path> --strict` so every grade move must match the declared movers; an unreconciled move is fixed or disclosed before asking. Add `--out agents/<campaign>/impact.md` to keep the brief.
2. **Visuals.** For a visible change, capture before/after contact sheets with [frontend visual QA](../frontend-visual-qa/SKILL.md) and pick the two or three images that show the difference. Previews open on the local `npm run preview:agent` server, whose default port matches the impact links.
3. **Precedent.** Search prior rulings (`gh issue list --state all --search "<coin or topic>"`) and cite the `DEC-YYYYMMDD-N` id or issue-comment permalink a new option would follow or overturn.

## Card Format

```markdown
### D<n>. <Plain question, e.g. "Should Pharos list XYZ as a stablecoin?">
What changes for readers: <one or two sentences>
| Coin | Today | After | Why |
| <Name (TICKER)> | <grade, or Not listed> | <grade> | <plain reason> |
Options (recommended first):
- A. <option>: <what readers see>. Recommended because <reason>.
- B. <option>: <what readers see>.
If you say nothing: <default; nothing ships without your explicit yes>
Preview: <screenshots or local preview links>
Precedent: <DEC id or permalink, or none>
```

Lead a multi-decision brief with a short summary: what readers will notice, the decisions in order of urgency, what ships and when, and how many engineering calls were settled without them. Keep the whole brief to about one page.

## Ask And Record

Ask in-session with the harness's ask-the-user capability, batching related cards; each question must stand alone because the Operator may see only the question. Record the answer verbatim with who ruled and the date, assign the next `DEC-YYYYMMDD-N`, and re-check the plan against any override before acting. The executor posts `Operator decision DEC-YYYYMMDD-N, YYYY-MM-DD: …` on the owning issue and cites it in the PR's Owner Decisions Applied. A decision still unanswered when the session ends becomes one `ops:decision` issue under [follow-up rules](../../../docs/process/agent-artifacts.md#follow-up-issues).

## Completion Evidence

Report each decision with its ruling or unanswered state, the impact table source (command and refs), preview and screenshot paths, precedent cited, and where the ruling was recorded.
