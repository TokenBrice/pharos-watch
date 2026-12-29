# Runbook: Yield Supplemental Empty Or Stale Snapshot

Triggered by:
- `sync-yield-supplemental` returning `degraded` with `fallbackMode: "empty-snapshot"`
- `sync-yield-supplemental` returning `degraded` with `reason: "retained-family-state-unavailable"` after the retained family/count-drop read failed; the run publishes nothing
- `sync-yield-data` metadata `sourceCoverage.supplementalSourceMode` is `unavailable` or `stale-cache`
- Optional family rows disappear; `SUPPLEMENTAL_SOURCE_FAMILY_KEYS` owns the current family roster
- The run-outcome row `yield:supplemental-source-run:v1` names `degradedFamilies`; publication findings appear in `metadata.quality`

## Symptom

Supplemental family evidence is missing, malformed, empty, or expired. The publisher excludes unavailable families but still consumes other fresh family snapshots.

## Impact

Core publication can continue with reduced optional coverage; [Persistence and Publication](../yield-intelligence-operations.md#persistence-and-publication) distinguishes required-family failures from Pendle-only advisory loss. Read empty, absent and retained outcomes under [Common Causes](#common-causes); acceptance expires per family at six hours by default, eight hours for Morpho supplemental vaults, and 48 hours for daily Pendle.

On every successful run, Aave refreshes the full active tracked-contract inventory across Aave V3 (Ethereum, Arbitrum, Base), SparkLend (Ethereum), and HyperLend (HyperEVM via `HYPEREVM_HISTORY_RPC_URL`) in bounded Multicall3 `aggregate3` chunks (`multicallBatchSize = 64`), plus pinned SomniaLend; pool definitions are owned by `worker/src/lib/yield-config/family-registry.ts` and `worker/src/cron/yield-sync/sources-supplemental.ts`. Its batching and family budget are owned by the [connection-budget operating assumption](../worker-and-api-limits.md#connection-budget-operating-assumption) and [Runtime Guardrails](../yield-intelligence-operations.md#runtime-guardrails). A successful generation replaces the family snapshot; failed/degraded fetches—including wholesale Pass-2 `aToken.totalSupply()` failures or any whole-chain outage—retain the prior snapshot under the usual rules.

Morpho, Beefy, Royco, and Aave each cap concurrent outbound work at three. The standalone supplemental peak is three; two-hourly catch-up alongside parity is declared at four in the [connection-budget operating assumption](../worker-and-api-limits.md#connection-budget-operating-assumption). Do not restore nested fan-out that can exceed these limits.

The unsuffixed aggregate `yield:supplemental-sources:v1` and retired vaults family/budget/circuit rows remain retained pending the reviewed cleanup in [MANIFEST](../../worker/migrations/MANIFEST.md) C18/U-C18-12; a tracker checkbox, a healthy rankings state or a normal deployment never authorizes deleting them. SQL `length(value)` measures text characters, not physical D1 shrinkage.

## First Checks

Start with the [shared read-only Yield Health checks](./yield-health.md#first-checks), focusing on `yieldHealth.supplemental` and `sync-yield-supplemental` / `sync-yield-data` metadata and leases. Then compare `altSources` and `dataSource` distribution in `GET https://api.pharos.watch/api/yield-rankings`.

## Read-Only D1 Snippets

```sql
SELECT key, updated_at, length(value) AS bytes, substr(value, 1, 1200) AS value_prefix
FROM cache
WHERE key LIKE 'yield:supplemental-%'
ORDER BY key;
```

Use the [shared cron-history SELECT](./yield-health.md#read-only-d1-snippets) with jobs `sync-yield-supplemental` and `sync-yield-data`, newest 12 runs.

```sql
SELECT data_source, COUNT(*) AS rows, MAX(updated_at) AS newest
FROM yield_data
GROUP BY data_source
ORDER BY rows DESC;
```

## Common Causes

- A successful zero-candidate family publishes an explicit empty row and can clear that family's stale candidates. All-empty surviving families remain valid available evidence. `SUPPLEMENTAL_SOURCE_FAMILY_KEYS` owns required membership; retired vaults rows are not inputs.
- A malformed, stale or missing family is excluded independently (`partial-family-cache`), not a reason to discard other fresh families. Only wholly absent `missing-cache` plus zero sources is unprovisioned; two-hourly catch-up can provision it once due.
- HTTP/parse/pagination failure or family-budget exhaustion retains the previous snapshot (`retained-previous`) and names `degradedFamilies`; it must not publish a fresh empty result. Optional RPC targets may also exhaust their fair share; inspect family summaries.
- A successful response that returns fewer than half the family's accepted candidate count is a count-drop, not an empty success: the first run retains, the second degrades with `family-count-drop:<family>`. Retention is bounded by the family freshness budget; afterwards the smaller snapshot publishes with its real clock and the family stays degraded through six consistent runs before the new level is accepted. Retained rows keep their original publication clock.
- Fetcher partial rows are diagnostic, not permission to publish a degraded family. Thrown Morpho/Beefy failures discard accumulated candidates; Pendle and Kong keep earlier rows, but only Kong isolates ordinary failures to the current chain. Parent cancellation propagates, and each family budget is cleaned up once. Pendle and Morpho cancel a 429 body and stop all remaining requests immediately; Kong deduplicates within each chain, Morpho paginates `/v0/vaults-v1` (and `/v0/vaults-v2` for the bounded V2 list, with V2 state from `/v1`) cursors with cycle/page-cap checks before fetching deduplicated token prices, `/state` TVL pre-filters, and clocked `/apy/history` (a V2 directory failure or identity mismatch degrades the whole Morpho family, retaining prior V1/V2 rows), and Beefy joins APY/vault/TVL documents before emitting rows.
- `fetchPendleMarketSources` reads `GET /core/v1/markets/all` in a single request (1 CU/day) and filters locally to Ethereum, Arbitrum, and Base active stablecoin markets; when `PENDLE_API_KEY` is configured it sends `Authorization: Bearer`. Its 24h cadence yields `skipped-not-due`; recorded 429 backoff yields `skipped-backoff`. Both are neutral only while the retained row is within 48h; expiry emits `pendle-rate-limited-backoff`. Morpho likewise persists HTTP 429 `Retry-After` windows with independent per-consumer keys (`yield:supplemental-sources:v1:morpho-backoff` for supplemental yield, plus dedicated suffixes for `yield-direct` and `reserve-adapter`, each via atomic max-`backoffUntilSec` upsert capped at six hours), ignoring foreign origins on legacy reads (note an upstream IP ban can still affect multiple readers). Supplemental runs yield `skipped-backoff` while their retained row is within 8h and `morpho-rate-limited-backoff` once expired (across four-hourly primary runs and two-hourly catch-up runs).
- Inspect `yield:supplemental-sources:v1:pendle-backoff` source/deadline rather than forcing retries. `resolvePendleRateLimitBackoff` chooses the longest applicable Retry-After/reset delay: weekly reset applies to weekly exhaustion or absent quota evidence, capped at 12 hours (`43200s`) for unauthenticated requests (so subsequent runs on different Cloudflare egress IPs recover before the 48h stale threshold) and up to 7 days when `PENDLE_API_KEY` is configured, with a 24h default without usable headers. Unreadable Pendle or Morpho lane-state gate reads skip the fetch and degrade that family with `<family>-lane-state-read-failed` while retaining prior rows at their original clocks; persist failures are still logged.
- Unauthenticated `x-ratelimit-weekly-reset` exhaustion is usually co-tenant traffic, not ours: Pendle's free tier meters 200 CU/minute and 200,000 CU/week per calling IP, and unauthenticated Worker fetches share Cloudflare egress addresses with other tenants while our single `/core/v1/markets/all` sweep costs 1 CU/day. Configure `PENDLE_API_KEY` (`Authorization: Bearer`) to isolate Pharos from shared egress quotas.
- `setCacheIfNewer` skipped the write because a newer snapshot already existed.

## Remediation

- For `empty-snapshot`, verify successful family markers using [Validation](#validation); do not interpret zero candidates as a failed write.
- For family-dominated misses, inspect `sourceCoverage.sourceFamilySummaries` status/raw/emitted counts, budgets, miss reasons and bounded examples; `sourceFamilyCounts` counts candidates. Keep heavy fetches off the publisher.
- If the job is stale due to a stuck lease, follow [`lease-and-breaker-recovery.md`](./lease-and-breaker-recovery.md) for `sync-yield-supplemental`; never clear a live owner. Verify the next due Aave producer tail or independent-family slot, as applicable.
- If the cache is malformed, preserve the malformed value for debugging and let a later successful supplemental run replace it.

## Abort Conditions

- Do not recreate, write, or use the retained aggregate supplemental row as a fallback; coordinated cleanup is a separate operation.
- Do not increase Worker connection pressure by moving supplemental readers into `sync-yield-data`.
- Do not hand-create supplemental candidate rows in `yield_data`; the post-V9 publisher owns evaluation and arbitration.

## Validation

- Confirm `familyCacheResults` contains `published`, `empty-published`, or an understood `skipped-newer`/neutral Pendle skip, and `sourceCoverage.sourceFamilySummaries` explains failed or budget-exhausted families. `rowsWritten` counts candidates, not cache markers: successful empty writes have zero rows.
- For Aave sequencing acceptance, observe a natural due refresh immediately after a safe stablecoins publication: original quotes must remain within each composite source's budget, productive reserves must emit USD-valued rows, and the Aave family cache/outcome must advance without changing sibling diagnostics. Confirm the next main yield publication no longer carries the recovered Aave failure. Genuinely stale/missing quotes must still retain the old family with `usd-price-unavailable`; do not force runs or widen budgets to manufacture recovery.
- Require following snapshots to retain their reserved time. `aave-refresh-deferred-deadline` means insufficient headroom (neutral before admission) or an admitted timeout (degraded/error, never a successful refresh); inspect the slot outcome and child terminal together. Unsettled attempts retain the shared lease until normal expiry, not a manual reset.
- The registry-enumerated `yield:supplemental-sources:v1:<family>` rows are present when expected, parseable, and recent. A per-family row with `sourceCount: 0` is valid when that family completed successfully with no deduplicated candidates. A single malformed family row should not block other fresh family rows; an all-empty surviving family snapshot remains valid.
- The next yield run's `sourceCoverage.supplementalSourceMode` is `cache`; `sourceCoverage.supplementalSourceCount` may be zero for valid all-empty snapshots.
- Public rankings/source board show expected optional family rows or alternatives.

- Run-outcome `familySnapshotHashes` bind claims to exact family value/publication clocks. A failed outcome upsert cannot attribute old degradation to a replacement row: mismatches/legacy unbound outcomes appear under `supplementalUnknownOutcomeFamilies`, with independent age checks unchanged. Matching degraded families retain their previous snapshot, including Compound targets missing `no-rpc-config`. Pendle `skipped-not-due` / `skipped-backoff` reuse retained rows; verify their age remains within 48h.

## Rollback Notes

The supplemental lane rollback retains family rows for failed/malformed families while successful zero-candidate family snapshots may clear stale family-owned rows. The legacy aggregate row is not part of rollback authority. If a code deploy caused persistent malformed snapshots or unexpected zero-candidate family output, roll back the Worker version and allow the next supplemental cycle to repopulate the family caches.
