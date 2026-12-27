---
name: yield-coverage-audit-drain
description: Drain the Yield Intelligence coverage-audit queue into reviewed source mappings, intentional gaps, or deferrals. Use monthly after the audit or a coverage drop. Not for hunting outside the queue.
---

# Yield Coverage Audit Drain

## Trigger And Exclusions

Run after the monthly `yield-coverage-audit`, on a Yield Health coverage alert, or when the weekly curation digest (`scripts/maintenance/weekly-curation-digest.mjs`) lists overdue yield reviews. Every queue item is a lead: verify live source data, local identity, safety and publication gates, and current methodology before changing config. The queue is display-only; classifications live in the tracked ledger `shared/data/yield/review-ledger.json` and accepted items become config changes. Never write D1 dispositions or mutate D1 to drain it.

## Authority

Root [Operator & Autonomy Contract](../../../AGENTS.md#operator--autonomy-contract) wins.

- **Agent:** drains the queue into reviewed mappings, intentional gaps or deferrals.
- **Cross-model review:** config-schema, producer and source-risk-registry changes.
- **Operator:** mappings that move published yield rankings or scores, and new intentional gaps on listed coins.
- **Delegation:** a delegated writer works only in its own confined worktree and briefed write scope, never pushes, merges or comments, and reports in the parent's schema. The parent integrates and owns every remote mutation.

## Mandatory Core

1. Read routed yield docs and scoped instructions, then [Coverage Audit Queue](../../../docs/yield-intelligence-operations.md#coverage-audit-queue) for accounting, suppression, display caps and the accept/dismiss/intentional-gap/watch vocabulary.
2. Take a read-only snapshot. Use `yieldHealth.coverageAudit` from [Yield Health first checks](../../../docs/runbooks/yield-health.md#first-checks) for initial triage only. Save the cached monthly report from `worker/` with an already authenticated session, then replay it against the checkout and today's registry state from the repository root:

   ```bash
   (cd worker && npx wrangler d1 execute stablecoin-db --remote --json --command "select value from cache where key = 'yield-coverage-audit';") \
     | jq -er '.[0].results[0].value' > agents/yield-coverage-audit.json
   npm run audit:coverage -- --domain=yield --replay agents/yield-coverage-audit.json --as-of "$(date -u +%F)" --json
   npm run digest:curation
   ```

   Keep production D1 inspection SELECT-only. If remote D1 is unavailable, use the latest fixture or prior run output and label it.
3. Record the date, `reportedAt`, the full pre-cap `queueTotals` and their basis (never the bounded samples), `reviewDueAdapters` with its full count, and whether evidence is production, local or fixture-derived.
4. The work set is the union of the cached pre-cap queue, `operatorQueue.terminalHoldAdvisories`, `reviewDueAdapters`, the replay's uncapped `staleVenueRiskScores`, and every expired yield row (venue-risk, dependency-concentration, opportunity-exclusion and adapter-lifecycle registries) in the digest's dated-review lookahead. A month-old cached zero misses reviews that expired since; drop only `nowReviewed` venues the checkout already resolves. Report a production zero and stop only when every component is zero and `queueTotals` is present. A null `queueTotals` is unknown, never zero. When `truncatedItemCount` is above zero the cached rows are a sample: drain them and report the truncated remainder as undrained, never a stop.

Hard stops:

- Do not lower global lending APY, TVL or safety gates to win coverage.
- Do not add protocol allowlist entries beyond queue and category-gated evidence.
- Do not scrape product pages without a confirmed durable machine-readable source.
- Do not force coverage around a publication, safety or benchmark guard without written rationale.
- Do not bump a `reviewedAt` or `nextReviewAt` without a new review.

## Review Ledger

Record each classified item under its queue `id` (stale venue or dependency reviews outside the cached queue as `stale-venue-risk-score:<protocol>`, matching the detector; other registry rows as `exclusion:<id>` or `lifecycle:<adapter>`) in `shared/data/yield/review-ledger.json`, keys sorted (`ReviewLedgerSchema` in `shared/types/review-ledgers.ts`). Map accept to `promoted` once the config change lands, dismiss and intentional gap to `dismissed` (name the gap in `reason`), and watch or defer to `watched` or `deferred` with the required `trigger`. Before re-triaging, read the ledger: a closed entry reopens only on changed evidence or its trigger. `npm run digest:curation` validates the ledger.

## Branch Reads And Actions

- Non-empty queue or due reviews: [queue-triage.md](references/queue-triage.md) owns per-kind triage, identity checks, the authored config targets and the reject/defer gate.
- Kind semantics: `YieldCoverageAuditQueueItemKind` in `shared/types/status/yield-liquidity.ts` and its emitters in `worker/src/cron/yield-coverage-audit/detectors.ts`; the source files win over any list here.
- Budget interpretation, unavailable supply and incident handling: [Yield Health remediation](../../../docs/runbooks/yield-health.md#remediation).
- Source or config, queue, or publication change: update the routed owner. Follow [Methodology Versioning](../../../docs/yield-intelligence.md#methodology-versioning) and [ADR-3](../../../docs/architecture.md#adr-3) only when methodology changes; a new provider also updates `docs/about-page.md`.

## Validation

```bash
npx vitest run worker/src/cron/__tests__/yield-config-registry.test.ts worker/src/cron/__tests__/yield-coverage-audit.test.ts worker/src/cron/__tests__/yield-helpers.test.ts worker/src/lib/status/__tests__/yield-health.test.ts
npm run check:stablecoin-data
```

Add `shared/lib/__tests__/yield-source-risk-registry.test.ts` for any venue-risk edit, `worker/src/cron/__tests__/fetch-tbill-rate.test.ts` when benchmarks change, and the frontend status or methodology tests when public status or copy changes.

Publish through `pharos-release-runner` when requested. After the deploy, prove the drained items cleared with [Recompute after a coverage drain](../../../docs/runbooks/yield-health.md#recompute-after-a-coverage-drain); an hourly publication does not clear a monthly cached item.

## Completion Evidence

Report the snapshot source and date, pre-cap totals, the replay and digest additions to the work set, promotions by config file, rejections and deferrals each with its next trigger and ledger entry, lifecycle and exclusion reviews updated, any truncated remainder, checks run, and remaining queue-health risk.
