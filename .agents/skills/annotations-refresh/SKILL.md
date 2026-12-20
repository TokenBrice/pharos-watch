---
name: annotations-refresh
description: Review the annotation candidate queue and curate per-coin editorial history. Use weekly in active periods, monthly otherwise, or on queue warnings. Not for restoring the retired chart overlay.
---

Annotation prose follows the `technical-evidence` row of [Registers by surface](../../../docs/editorial-style.md#registers-by-surface) and the [hard patterns](../../../docs/editorial-style.md#hard-exact-patterns); [Punctuation and labels](../../../docs/editorial-style.md#punctuation-and-labels) governs titles. Read only those sections.

# Annotation Refresh

## Trigger And Exclusions

`npm run candidates:annotations` writes machine-found events to ignored `agents/annotation-candidates.{md,json}`. Classify each row as promoted, dismissed, deferred, or watched in the tracked ledger `shared/data/annotations/review-ledger.json`; never auto-publish a producer signal. The chart overlay is retired and stays retired. Retention of artifacts, queues and review files follows [Recurring Maintenance](../../../docs/process/agent-artifacts.md#recurring-maintenance).

## Authority

Root [Operator & Autonomy Contract](../../../AGENTS.md#operator--autonomy-contract) wins.

- **Agent:** runs the queue, classifies every row in the review ledger and drafts promoted rows.
- **Cross-model review:** producer heuristics and ledger-schema changes.
- **Operator:** promoted rows are public copy: batch them into one brief for approval before they publish.
- **Delegation:** a delegated writer works only in its own confined worktree and briefed write scope, never pushes, merges or comments, and reports in the parent's schema. The parent integrates and owns every remote mutation.

## Mandatory Core

The curated corpus has two live readers; weigh every promotion against them:

- **Depeg event pages** (`findCuratedAnnotation` in `src/app/depeg/[event]/page.tsx`): the best `kind: "depeg"` row within the match window of the event start supplies the heading and structured-data headline for open events or a historical note for closed events. The structured-data breadcrumb uses the symbol and event timestamp. `severity` breaks ties before proximity, and `href` renders the Primary source card. Date a depeg row to the event start and give it the primary-source `href`.
- **Daily digest cause context** (`collectCauseContext` in `worker/src/cron/daily-digest/cause-context.ts`): for each top depeg, rows of any kind from 90 days before onset through now can supply causal context. If onset is unknown, the window covers the last 90 days. The digest may cite only documented causes. The input retains optional `href` values, while the prompt shows the symbol, date, kind and label.

Prioritize depegs, exploits, freeze or blacklist surges, and regulatory or other material incidents. Drop routine launches and milestones unless they relate to a stress event, including developments after onset. Both source files own their windows and caps.

For pinned RPC reads and provenance, follow [Pinned On-Chain Evidence](../../../docs/process/agent-artifacts.md#pinned-on-chain-evidence).

## Recover And Review

The issue holds excerpts, not the backlog. Before a sweep, download every retained run since the last handoff (include failed runs with partial artifacts), from the repository root with GitHub read access:

```bash
history_dir=agents/annotation-history
mkdir -p "$history_dir"
since_date=$(node -e 'process.stdout.write(new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10))')
run_ids=$(gh api --paginate -X GET 'repos/{owner}/{repo}/actions/workflows/agent-maintenance-candidates.yml/runs' \
  -f created=">=$since_date" -f status=completed -f per_page=100 --jq '.workflow_runs[].id') || exit 1
gaps=()
for run_id in $run_ids; do
  gh run download "$run_id" --pattern 'agent-maintenance-candidates-*' --dir "$history_dir/$run_id" || gaps+=("$run_id")
done
npm run candidates:annotations -- --replay "$history_dir"
if ((${#gaps[@]})); then echo "coverage gaps (expired or missing artifacts): ${gaps[*]}" >&2; fi
```

A failed run listing stops the sweep; it is not an empty history. Every listed gap is unreviewed coverage to report, never a silent skip. Reuse existing download directories. `--replay` is offline: it merges every retained `annotation-candidates.json` with the local queue, keeping legacy rows and deferrals, and writes no decisions. Decisions are read from the tracked ledger; `--review-ledger <path>` is only for tests or migration. If `agents/annotation-candidates.legacy.md` exists, read it for deferral evidence the row parser cannot interpret and keep it in the handoff.

The queue's top banner and the snapshot's `collection` block (`status`, `unresolvedGaps`, `missingSources`) are derived from JSON `coverage`: an incomplete window resolves only when a complete window of the same source spans it. A `degraded` collection turns the weekly run red while preserving collected rows. Missing pages or sources stay pending evidence even when the command succeeds, and a complete window is not a completed review.

1. Read the queue oldest-first with its coverage and the tracked ledger, `shared/types/chart-annotation.ts`, `shared/data/annotations/curated-annotations.ts`, and each referenced `shared/data/annotations/coins/<id>.json`. Source files own shape, enum, severity and validation. Match same-day events by printed `id`, not date/coin/kind.
2. Promote only a discrete event with a primary source (issuer post-mortem, regulator filing, methodology changelog, transaction or on-chain proof) not already represented in the same incident window. Secondary reporting corroborates; it never replaces missing primary evidence.
3. Dismiss duplicates, promotional or low-signal items, unsupported chatter, and announcements without a live transition. Defer real events whose decisive source is not yet available, and watch incidents still unfolding; both name the reason and trigger.
4. A producer `launch` hint is not an annotation kind. Use an established curated kind only when the evidence supports it; never invent one.

## Apply And Validate

Add promoted rows as `{ date, kind, label, severity?, href?, note?, quoted? }` to the per-coin JSON in ascending date order. Keep labels within the source limit, put rationale in `note`, and set `quoted: true` on a verbatim external title. Create and register a new coin file only when needed, following the loader's pattern.

Record each decision under its exact printed row `id`; the command upserts one entry and rewrites the ledger with sorted keys (`ReviewLedgerSchema` in `shared/types/review-ledgers.ts`):

```bash
npm run candidates:annotations -- --record-decision <id> --status <promoted|dismissed|deferred|watched> \
  --reason "<why>" [--trigger "<what reopens it>"] [--reviewed-by <name>]
```

`deferred` and `watched` require `--trigger`. Apply the annotation edit before recording a promotion, commit the ledger with it, keep promoted and dismissed IDs so replay does not requeue them, then rerun the replay command. After the quarterly hand-check of top coins for annotations older than 24 months, run `npm run candidates:annotations -- --record-quarterly-review`; `npm run digest:curation` counts down from that `lastQuarterlyReviewAt` only. Never advance `last_swept_at` or claim a reviewed interval from incomplete collection.

```bash
npm run check:stablecoin-data
npm test -- curated-annotations
```

## Completion Evidence

Report promoted counts by coin, dismissal reasons, each deferral or watch trigger, collection status and coverage gaps, remaining rows with the oldest date, and checks run. Never invent dates, collapse distinct multi-day events, or treat a producer signal as its own evidence.
