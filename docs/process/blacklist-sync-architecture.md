# Blacklist Sync — Architecture And Implementation Contract

> **Agent navigation** — Incident triage starts in [Runbook: Blacklist Sync](../runbooks/blacklist-sync.md#first-checks). Owners: [Methodology and registries](#methodology-and-ownership) ~3 KB · [Exposure projections](#public-exposure-contract) ~10 KB · [Schedule/provider paths](#schedule-and-runtime) ~12 KB · [Event proof](#event-and-coverage-rules) ~14 KB · [Storage](#storage-semantics) ~15 KB · [Cursor state](#cursor-state) · [Producer flow](#producer-flow) ~5 KB · [API](#api-and-operator-contract) ~1 KB · [Frontend](#frontend-contract) ~5 KB · [Maintenance](#maintenance-checklist) ~1 KB · [Recovery procedures](#recovery-procedures) ~19 KB. [Public methodology](../blacklist-tracker.md) owns reader-facing interpretation.

Implementation contract for the `sync-blacklist` producer, its storage and its API/frontend projections. Incident response stays in the [runbook](../runbooks/blacklist-sync.md).

## Methodology And Ownership

Multi-chain blacklist/freeze event tracker for stablecoins. Every two hours across three shards (completing a full roster cycle every six hours), the runtime scans the live contract configurations in `worker/src/lib/blacklist-contracts.ts` derived from `shared/lib/blacklist-contract-specs.ts`. Deferred and out-of-scope deployments are owned by `worker/src/lib/blacklist-coverage-manifest.ts`.

- **Version source:** `shared/lib/methodology-versions/registry.ts`
- **Public changelog:** `/methodology/blacklist-tracker-changelog/`
- **Structured changelog:** `shared/data/methodology-changelogs/blacklist-tracker/`

The tracker counts canonical account/log identities once and stores Tron accounts as validated lowercase `0x` bytes (never provider Base58). Numeric local order and proven cross-transaction evidence govern lifecycle and amounts; matching block hashes govern RPC event timestamps. Bounded scan progress is not caught-up coverage and never renews success/publication clocks. Durable snapshot debt retries budget-skipped or ambiguous work. Unknown USD valuations stay unavailable, mixed totals disclose partial coverage, and gold totals include every canonical cohort (including XAUM) with explicit provenance for zero substitution. Historical repair never uses current quotes as event-time USD evidence.

Fresh admitted producer observations and production resource evidence are separate gates from fixed-clock supply/valuation/coverage comparison and do not assert completed replay or runtime health. Release chronology lives in the structured changelog above; provisional activation targets, release obligations, owner-ruling history, and provider-admission notes stay in `git:a23e12b91:docs/blacklist-tracker.md`, not as live claims.

Three registries have deliberately different jobs:

- `CONTRACT_CONFIGS` in `worker/src/lib/blacklist-contracts.ts` is the cron-backed scan set. The Worker resolves `BLACKLIST_CONTRACT_SPECS` from `shared/lib/blacklist-contract-specs.ts` into chain and contract configurations with the selected event family's topics and decoding metadata.
- `BLACKLIST_STABLECOINS` in `shared/types/blacklist.ts` is the API and UI filter universe. It may retain archived identities after a live scan is retired.
- `worker/src/lib/blacklist-coverage-manifest.ts` derives supported coverage and owns explicit deferred and out-of-scope deployment records.

Do not copy any of those rosters into documentation. Contract addresses and decimals resolve from the shared stablecoin registry except for explicit traded-contract selections or tracker-specific overrides in `shared/lib/blacklist-contract-specs.ts`.

An override may reuse decimals only for its exact chain/address in the configured primary/traded inventory. Otherwise it must supply reviewed `decimalsOverride`; missing scale rejects configuration rather than borrowing another deployment's decimals or assuming 18. EVM address case normalizes, while case-sensitive native identities remain distinct.

Every stablecoin ID in `CONTRACT_CONFIGS` must resolve to direct `Freezable: Yes` metadata. `worker/src/lib/__tests__/blacklist-contracts.test.ts` enforces that boundary so direct tracker coverage cannot be mislabeled as only upstream exposure.

## Public Exposure Contract

The `/freezewatch/` exposure summary uses `buildBlacklistStatusBuckets()` and the same reviewed
four-state model as Report Cards: **Yes** (`true`), **Possible** (`"possible"`), **Upstream**
(`"inherited"`), and **No** (`false`). These are exposure classes, not probabilities or evidence of
an observed freeze. Apply the following procedure in order; a direct verdict takes precedence over
upstream exposure.

Retracting an observed freeze claim does not change issuer-control exposure. Source-suppressed claims, including recovered mirror-zero events, are removed from public Tape readers and unsent alert admission under the [source reconciliation contract](../tape-page.md#source-reconciliation); their exact permalink lookup returns `404` with reason `freeze-claim-retracted`, not an empty event.

The [public decision procedure](../blacklist-tracker.md#freezewatch-decision-procedure) owns deployment materiality, direct-control precedence, parent/reserve tests and evidence requirements. Its materiality threshold is `semantic.materiality.deploymentMaterialSharePct` in the Safety Score policy.

The public buckets read `blacklistabilityReview.reviewedStatus` through the generated client-registry
`blacklistStatus`. That reviewed registry value is the sole product-level status authority. Safety
Score V9 consumes the same review for evidence freshness, scoring gaps, and failure-domain attribution,
but its `accessPosture.freezeExposure` is not a fallback status source.

Static detail quick answers advertise live freeze/blacklist events only for active assets whose
canonical ID passes `isBlacklistTrackedStablecoinId(coin.id)`.
An active listing or a reviewed freeze verdict alone does not establish event-tracker coverage.

Bucket **counts** come from the reviewed registry and never depend on runtime supply. Bucket **market
cap** sums only observed current supply read through `getCirculatingRawOrNull()`: a reviewed active coin
that is missing from `/api/stablecoins`, or whose peg buckets are absent, empty or wholly invalid, is
counted in `supplyUnavailableCount` and excluded from every total rather than added as `$0`.
`computeFreezableSummary()` (`shared/lib/freezewatch/freezable-summary.ts`; shared by the hero, meter,
stats band and the FreezeWatch share card) classifies coverage as
`complete`, `partial` or `unavailable`. `unavailable` (no reviewed coin reported supply, including a
schema-valid empty list) publishes no supply total or share (`—`) while registry counts stay visible.
`partial` keeps the freezable and unfreezable headline shares but qualifies them as observed-only: the
freezable-supply meter adds the `Observed supply only · N assets without supply data excluded` coverage
note (`describeFreezableSupplyCoverage()`), and the unfreezable card's secondary text names the observed totals
and excluded count ("$X of $Y observed · N without supply data excluded") while the figure itself carries
no marker, so a partial list can never read as a full-market share. FreezeWatch's tracked frozen total and
total wiped value likewise show their subtotal without a `(partial)` qualifier (owner decision 2026-11-03:
the ledger is the most exhaustive tracker available); per-coin lattice rows and stablecoin detail cards keep
the shared `formatBlacklistValuation` qualifier. The FreezeWatch share card is still withheld for `partial` coverage. A bucket whose every member lacks supply shows `—` for its value
and share; the combined freeze-exposed value and share are likewise `—` when a nonempty exposed population has no observed supply, even if non-freezable assets are observed; an explicit observed zero remains a real `$0`. The FreezeWatch data-quality notice also lists
`dataQuality.ambiguousOrderCount` events (with the plain-language `ambiguousOrderReason`, currently Tron
transfers in separate transactions whose order cannot be confirmed) when the count is positive.

The hero's coin denominator is the sum of all four bucket counts (every active coin with a reviewed
status), named by an `Active · N coins classified` `UniverseChip`; the freezable-coins figure reads
`freezable / classified`. The four bucket cards share one row grammar so their figures align; `Yes`
differs only by its wider span.

### Upstream Exposure And The Safety Score V9 Access Branch

An `upstream` review needs no parent asset. It may come from a tracked parent or wrapper, full CEX
custody, or reserve exposure that strictly exceeds the 50% threshold under the policy above. A direct
`Possible` token review stays in the `possible` tier even when it also carries upstream exposure. The
Safety Score V9 access branch consumes that same reviewed verdict. `adaptAccessReview()` in
`worker/src/lib/safety-score-v9/extension-access-lookthrough.ts` grants `structuralDisposition: "inherited-upstream"` —
which reclassifies the access gap from `missing-access-review` to the measured
`inherited-access-exposure` — when the reviewed status is `inherited` and an upstream asset can be
**named**, either by `variantOf`/`mintAuthority.inheritedFrom` or by a curated reserve slice.

The reserve-slice attribution path is deliberately strict: the slice must
carry an explicit `coinId`, that id must be in the fact set's active asset set, and the named asset must
be directly freeze-capable — either its own review resolves to a direct holder freeze, or it carries no
blacklistability review at all and its governance flag is `centralized`, mirroring the report card's
blacklistable seed set. A declared parent takes precedence and keeps its
`mint-control` failure domain; a reserve-slice upstream carries `reserve-issuer` instead. Scoring is
unchanged either way — the freeze facts stay `bounded-unknown`, and the disposition only changes how
the gap is attributed.

The reserve-slice fallback applies only when no compiled reviewed access claim graph exists.
With a [reviewed look-through graph](../access-lookthrough.md), graph authority/path diagnostics
take precedence: raw registry slices cannot fill partial, stale or unresolved graph branches or add
a second reserve failure-domain attribution. Independently reviewed declared-parent and local
facts remain. Without a graph, the largest qualifying reserve share wins, with lexicographic asset
id breaking ties; the existing structural disposition and bounded scoring state are preserved.

When the same current `inherited` verdict names **no** tracked upstream, the review is retained with
`structuralDisposition: "inherited-untracked-upstream"`: no `upstreamAssetId` and no failure domain
are asserted (the branch verifies neither), the freeze review keeps its `possible` reach, and the gap
is still the measured `inherited-access-exposure` rather than `missing-access-review`. Dropping that
review would publish assets such as `dai-makerdao` and `crvusd-curve` as never reviewed and erase
the exposure the reviewer had measured.

The transfer half of the branch has its own structural case. `resolveSafetyScoreV9ReviewedTransferFact()`
in `worker/src/lib/safety-score-v9/extension-transfer.ts` normally requires the curated
`transfer-review-overlays-v1.json` entry to cover every material *contract* deployment, which a
chain-native asset with no `contracts[]` by design (fUSD on Zano, the Zephyr protocol assets) can
never satisfy. When the registry offers nothing contract-addressable — no supported-chain contract
and no material supported-chain supply — **and** every reviewed deployment sits on a chain outside
the supported chain registry, the curated review is the complete deployment scope, so the transfer
fact publishes as known with `structuralDisposition: "non-contract-native"` recording that
applicability basis. Every leg is fail-closed: one supported-chain deployment, or a missing curated
review, and the asset keeps gapping as `missing-access-review`.

Observed tracker history is evidence, not policy probability. Event counts describe supported observed history and are symbol-level in the current summary payload; the UI must not label them as contract-level totals.
The published `goldBlacklisted` counter sums per-symbol blacklist counts through `isGoldBlacklistStablecoin()`, which also controls gold display precision. GDLR contributes to that count and retains its observed balance.

The tracker has two amount layers:

- `blacklist_events` stores immutable event history and event-time amounts only when Pharos can justify historical attribution.
- `blacklist_current_balances` stores last-known successful freeze-ledger snapshots used by the public tracked frozen-total summary.

The snapshot total is not a live balance guarantee and is distinct from the local net-active event-state view.

The producer summary cache admits fail-closed against the shared response schema requiring current-version `coverage`, `freezeLedgerMeta`, `dataQuality`, and `methodology`. Invalid or missing fields invoke the canonical materializer; concurrent cold misses coordinate via a durable D1 cache claim so only one rebuild runs while waiters poll with jittered exponential backoff inside a ~2-second budget. A valid snapshot whose only defect is a superseded `blacklist:derived-generation` serves stale with `Cache-Control: no-store` while one per-isolate coalesced `waitUntil` rebuild runs (callers without an execution context rebuild synchronously); rollback-superseded, post-wipe-expired, or invalid snapshots never serve stale. Valid retained snapshots preserve producer freshness and all additive fields without re-projecting through the parser. The producer payload is statically typed to the same contract; public optionality is unchanged.

A winning v6 snapshot retires the captured v5 row in the same D1 batch. A v5 write at the same or later second forces the v6 reader to rebuild from the ledger. Both cron and request writers compare captured v5/v6 values before writing so an older cron cannot overwrite a request rebuild after same-second v5 retirement.

## Schedule And Runtime

- **Expression:** `3 */2 * * *` (slot `sixHourlyBlacklist`; `shardCount = 3` stratified oldest-first cohorts preserving 6h full-cycle `intervalSec`)
- **Slot:** `worker/src/handlers/scheduled/hourly-blacklist.ts`
- **Producer:** `syncBlacklist()` in `worker/src/cron/sync-blacklist.ts`
- **Runtime budget:** scans and their balance captures stop at 470 s (60 s minimum before starting another config). Cutoff requests report `runtime-budget` (not provider failure), keeping cursor/debt with no circuit charge. The next 30 s cover final writes and queue admission (D1 overload waits end by 500 s), reserving 90 s for EVM repair before its 590 s cutoff; run budget is 600 s, maintenance tail 645 s
- **Subrequest budget:** 3,000 total: 2,000 scan ceiling + 1,000 maintenance reserve (`600` for EVM `backfillAmounts` under a 2,600 shared-counter cap; `400` strictly reserved for Tron order/replay, balance debt, and coverage publication, whose last `100` the debt drain cannot spend). Self-imposed inside the 10,000 Workers cap; wall deadlines bind first on slow providers
- **Provider limiter:** serial per-provider limiters — Tron shares 3 req/s across Dwellir/TronGrid; Etherscan uses 4 req/s from the slot (3/s default only without an injected limiter)
- **Scan shares.** When the shard includes onboarding work, `createBlacklistConfigBudget` recomputes each share from the remaining scan requests and queued configs. Established configs run first and may use surplus requests after reserving 10 calls per waiting established config and 101 per waiting onboarding config (one head read plus 100 base calls). When capacity is scarce or the next config is onboarding, it gets an equal share rounded down, with a minimum of one request while any remain. Onboarding configs also share the paging time left after reserving the minimum config window. All caps share one counter.
- **Balance capture.** Each config admits up to 24 live captures (`MAX_SCAN_PHASE_BALANCE_CAPTURES`). Hitting that cap or spending only the config's share leaves deferred work in durable `blacklist:current-balance-debt:` and increments `currentBalanceCacheDeferredToDebt`. Only the shared scan deadline or request ceiling sets `currentBalanceCacheBudgetExhausted` and counts remaining rows in `currentBalanceCacheSkippedDueBudget`.

`itemCount` counts inserted `blacklist_events` rows; `eventsFetched` counts parsed rows ahead of cursor before `INSERT OR IGNORE` (excluding event-index re-reads). Other counters live beside `SyncBlacklistResult` in `sync-blacklist.ts`.

The final retained-decode read uses the shared abort-aware D1 retry policy (up to 3 retries), matching cursor claims/finalization; exhausted retries and non-transient errors still fail the run.

Outcome truth: a summary/gap publication exception raises `ok` to `degraded` (never lowering `error`; `blacklist-snapshot-publication-failed`, 500-char `producerSnapshotError`, `producerSnapshotErrorOperation`) while preserving sibling writes and retained artifacts. Publication retries once on retriable D1 overload within live signal and maintenance time, preserving timestamps, coverage inputs, and generation fence (`producerSnapshotAttempts`: `0` skipped, `1` first try, `2` retried). `producerSnapshotSkipped` triggers only when total subrequests or maintenance window are exhausted; scan deadline/cap stops still degrade the run but publish from maintenance reserve. A Tron amount-replay tail stopped solely by its 120-page cap sets `tronAmountRepairOutcome: partial` / `blacklist-tron-amount-repair-page-cap`, staying `ok` with a `quality.reason` notice when budget remains (isolated-partial keeps priority). Real runtime-budget/deadline stops degrade with `blacklist-budget-exhausted` while still publishing if admission passes. Repair stages emit flat `amountRepair*`, `tronOrder*`, `tronAmountRepair*`, and `currentBalanceDebt*` `Outcome` (`ok|partial|failed|skipped`) and `Reason` fields. Thrown stages are `failed` and append `blacklist-{evm-amount,tron-order,tron-amount,current-balance-debt}-repair-failed` to `metadata.reasons` without discarding the scan; skipped stages report `provider-circuit-open`, `maintenance-budget-exhausted`, `subrequest-budget-exhausted`, or `tron-order-repair-failed`. Failed/skipped counters are `null`; empty runs are `ok` with zero; runtime-budget stops are `partial` (`blacklist-budget-exhausted`, observed counts). Reason priority: scan, publication, first failed stage.

`metadata.tronRpc[configKey]` records source, calls, fallback reason, and skips separately: observed positions carry `rpc-transaction-index-observed` and emitted amounts carry `rpc-event-amount-observed` (skipping redundant lookups). Amountless RPC freezes still require TronGrid transfer replay.

### Provider Paths

- Etherscan v2 handles supported EVM log scans, destroy-amount receipt recovery, and best-effort final current-balance fallback. Explorer intake normalizes exact `logIndex: "0x"` to `"0x0"`, rejecting other malformed quantities. An open circuit blocks explorer requests even with a cached head. Destroy rows, and freeze or release rows on chains without log-scan RPC, then wait without spending attempts, both during ingestion and in scheduled repair. RPC-provable rows still repair, and the stage reports `partial` / `provider-circuit-open`. RPC rescue preserves the explorer failure and keeps EVM scans and balance debt eligible. Successful RPC head reads are shared per chain and endpoint for one run.
- Ethereum, Arbitrum, Polygon, Linea, Mantle, Plasma and Celo try the explorer first. Other EVM chains prefer RPC. Before [Celo block 31,056,500](https://docs.celo.org/operate/specification/deployments), RPC can omit logs. Only explorer logs can advance a scan or prove transfers around a freeze or release. Blocked proofs wait without spending attempts. Later RPC scans cover up to 10,000 blocks per request.
- Current EVM balance snapshots use `fetchEvmTokenBalance` at `latest` (dRPC → chain RPC → best-effort Etherscan); neither current snapshots nor rebuild CLI supply historical event-proof amounts.
- Scheduled `logScanRpcEndpoints` prefers Dwellir (Gnosis 9k blocks; Base/Optimism/Avalanche/BSC `api-bsc-mainnet-archive` 10k blocks; Alchemy/dRPC/public failover). Onboarding (never-succeeded) configs try keyed endpoints first, widest window first (Alchemy → Dwellir → public on Base/Optimism/BSC), returning to Dwellir-first after first success. Robinhood onboarding alone starts at the official RPC with 100k-block windows, then falls back to Dwellir's 10k. Robinhood log scans never use publicnode, which keeps only recent blocks. `DWELLIR_ROUTING_DISABLED_CHAINS` restores incumbents; EVM mint/burn keeps Alchemy.
- Ranges use the smaller caller/provider span. Only explicit range/result-size/query-timeout errors split serially within depth/call/deadline budgets. HTTP 429/5xx, transport errors and `-32005` trigger failover without splitting. Cursors advance only through proven contiguous prefixes. Retained endpoints reject starts before `head - retainedBlocks + 1` (zkSync excluded). Receipt singleton retries honor abort/deadline/budget (max 8/batch).
- Dwellir and onboarding RPC catch-up share up to 600 serial log calls across splits, failovers, windows and topics. RPC-first scans and onboarding scans without an explorer head combine topic hashes in one OR query when their indexed predicates match. Separate groups split the allowance evenly. After a page finds events, queued catch-up leaves up to four requests per group for timestamp batches before admitting more pages or splits. The first undated block still bounds the cursor. Identity conflicts replay the full range.
- Without onboarding, extended catch-up beyond the 100-call base yields at 150 scan requests or 240 seconds remaining. With queue shares, extended reads observe the config's paging deadline and request reserve. Reaching that paging deadline is a planned stop (`behind-safe-head`), even inside the run's last 60 seconds. Fallback windows are BSC 250k/50k, Base and Optimism 500k/50k, Avalanche 8×10k/8×2k. Arbitrum explorer scans walk 25M-block windows against the first observed head. A lagging failover can shorten the read but cannot lower that target.
- Local stops checkpoint only the prefix proven for all topics. A spent config share adds `config-subrequest-limit` to incomplete scan diagnostics while later configs can continue. This counts as backlog and never triggers `blacklist-budget-exhausted` on its own. Lag tolerance requires `behind-safe-head` as the sole reason. Shared exhaustion reports `runtime-budget` or `subrequest-budget-exhausted`. Local stops before any topic proof leave the circuit neutral. Provider gaps remain separate failures.
- Tron scans prefer Dwellir `/jsonrpc`, then TronGrid `/jsonrpc` (Dwellir shares scheduled key, ledger, circuit, and disabled-chain gates; TronGrid event API handles absent native admission, bootstrap cursors, and incomplete/unusable RPC). Configs admit up to three 10k-block windows (`tronRpcBootstrap`: up to 200, leaving EVM catch-up reserve after the third). A boundary header dates the checkpoint after every tenth hydrated window and at every stop, and one request stays reserved for it. If no provider can serve that header, up to nine undated windows are read again next run. Boundary headers must exceed the last checkpoint/resumed cursor and stay within safe head, else fail `tron-rpc-boundary-outside-window`. Planned stops report `tron-rpc-range-budget`. A `tron-rpc-budget-exhausted` stop with `config-subrequest-limit` identifies a local cap. Range/body errors split; rate-limit/provider errors fail over. Reads share the 2,000 scan ceiling, 3 rps limiter, scan deadline, and native [body caps](../process/worker-infrastructure-appendix.md#initialization-and-rpc-boundaries).
- Solidified head must be ≤10 minutes old (`tron-rpc-stale-solid-head`) and ≤30 seconds ahead (`tron-rpc-future-solid-head`); rejected heads fail over to the next JSON-RPC provider rather than certifying catch-up, and cached heads are rechecked. Unreplaceable stale evidence retains the stale-head reason and blocks event-API fallback advancement. Both the admitted solidified head and 15-minute indexing margin bound the timestamp frontier; event-API fallback clips to the solidified ceiling when present. Timestamp lookup brackets via nominal 3-second blocks, widens if needed, and searches validated block timestamps for the exact boundary without ever turning estimates into cursors or coverage claims.
- Tron JSON-RPC `logIndex` is block-global, whereas retained event IDs use TronGrid's transaction-local `event_index`. A bounded full-block log read must prove contiguous global indices and matching event context before deriving local index; observed `transactionIndex` persists for cross-transaction order and block-header hashes bind timestamps. Incomplete or oversized block context cannot advance the RPC frontier; fallback rows keep existing identity/repair rules.
- Tron current-balance reads and unresolved event-amount replay still use TronGrid. Event-API pagination URLs are origin/path validated before forwarding credentials; transfer replay pins every hop to the initial URL's exact encoded account pathname (refusing changed accounts or extra path segments pre-fetch, even if empty). Transfer and destroy windows reject repeated fingerprints as `provider_null` and keep token, time, order and confirmation filters fixed.

A full 200-row TronGrid page without a validated continuation is incomplete, not a terminal page. It retains parsed rows but cannot certify the safe timestamp frontier.

All credentials in `worker/src/lib/env.ts` are optional at the type boundary:

| Variable            | Purpose                                 |
| ------------------- | --------------------------------------- |
| `ETHERSCAN_API_KEY` | Explorer log and historical-call access |
| `TRONGRID_API_KEY`  | Higher-limit TronGrid access            |
| `DWELLIR_API_KEY`   | Admitted native and EVM RPC reads       |
| `DRPC_API_KEY`      | Archive-capable EVM balance lookups     |
| `ALCHEMY_API_KEY`   | Preferred chain RPC endpoints           |

Missing or unhealthy providers reduce the paths available to the affected config; they must surface through coverage outcomes, circuit state, and cron health rather than silently advancing an unproven cursor.

Run-level coverage is three-state per config in `metadata.coverageVerdicts`: `covered`,
`lagging-within-tolerance`, or `failed`. `BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS` in
`worker/src/cron/blacklist/config-scan.ts` is the sole tolerance authority (64 EVM blocks).
The bound accommodates the measured 2–52-block residuals in otherwise successful scans.
Tolerance requires every topic covered, finite integral frontier/head evidence, no API error,
and only `behind-safe-head` as the incomplete reason. Unknown frontiers, missing topics,
provider/decode failures, Tron timestamp lag, and residuals above the bound remain failures.
Run metadata retains uncapped verdict/count evidence plus the bounded `coverageFailureConfigs`
diagnostic samples, including tolerated residuals. Only failed coverage degrades an otherwise
healthy run; budget/circuit/state errors retain their independent degradation.
Tolerance never certifies full catch-up: durable config success clocks and producer full-coverage
freshness still advance only at the proven safe head, not at a tolerated frontier.


## Event And Coverage Rules

`worker/src/lib/blacklist-contracts.ts` is the only registry for event signatures, topic hashes, address/amount decoding indices, array encodings, and direction booleans. `shared/lib/blacklist-contract-specs.ts` owns deployment start blocks. Reviewed event arrays are composed directly; configurations still clone their event lists. Parsing is implemented in:

- `worker/src/cron/blacklist/evm-source.ts`
- `worker/src/lib/blacklist/evm-payload.ts` for the registry-defined payload decoding shared by EVM ingestion and destroy receipt recovery; identity/timestamps and receipt matching remain caller-owned
- `worker/src/cron/blacklist/tron-source.ts`
- `worker/src/lib/blacklist/shared.ts` for the shared row construction and suppression contract both sources use

The durable rules are:

1. Registry-defined topic/data/array/Tron fields determine decoding. Batch addresses expand to deterministic per-address rows; oversized batches are never truncated. Incomplete persistence withholds coverage beyond that block.
2. Malformed required addresses (including non-zero ABI padding), ABI booleans (only `0`/`1`), arrays or log identities are typed failures, never default freezes. Ingestion and receipt recovery use the same payload checks. The frontier holds before the failed block/millisecond for two distinct scans; a third scan may release it only after durable bounded evidence is written under `blacklist:decode-retry:<config>:<identity>`, without TTL. The record keeps the original reason, truncation flag and exhausted disposition; repeated observations in one run do not consume attempts. Valid empty arrays are complete. `decodeRetryCounts` reports pending retries per config and `decodeQuarantineCounts` reports exhausted receipts.
3. Prefer an emitted destroy/seize amount. Ingestion, scheduled recovery and admin remediation prove amountless EVM freezes/releases with raw-integer `balanceOf` reads at blocks `b-1` and `b`, plus all affected-account `Transfer` logs in `b`. Two topic-filtered queries deduplicate `(txHash, logIndex)`; self-transfers net to zero. The full ledger must reconcile exactly with the closing balance before replaying transfers strictly before the canonical event log. Ambiguous identities, negative intermediate balances or unreconciled evidence are terminal `event_time_unreconciled`; provider failures remain retryable. Success stores `historical_balance`, including measured zero. Reads bind block numbers: scans ingest only blocks behind the 15-minute safe-head margin, and retained rows lack block hashes. Admitted balance/log RPC routes batch the four reads into one request, except dRPC, whose free plan rejects batches over three calls and which serves only the sequential path. An empty (`0x`) batched balance at `b-1` counts as zero only when `eth_getCode` at `b-1` on the same endpoint proves the contract had no code; present code or a failed read stays unresolved. The batch and code proof accept only strict JSON-RPC 2.0 success envelopes (`jsonrpc: "2.0"`, a `result`, no `error` member). Etherscan stays at four sequential calls, and fallback costs extra. Proofs retain a sixth-subrequest reserve: ingestion tries the ten newest rows per config batch, then post-scan repair pages by budget/deadline with a 500-row repair ceiling, ordered by priority, fewest attempts, status class, then newest event so retries cannot starve untouched older rows; deferred rows stay pending and queued. Destroy recovery requires one unambiguous receipt proof. For reviewed Ethereum PAXG and USDP, match the stored wipe's exact transaction, block and log index to `FrozenAddressWiped`, then verify same-contract `SupplyDecreased` and zero-address `Transfer` at the next two positions. The two amounts must agree in raw units for the same wiped account. Missing or ambiguous evidence stays unresolved and retryable. History replay retains its separate emitted-amount requirement.
   Scheduled repair automatically queues unsuppressed, permanently-unavailable EVM freeze/release rows with `event_time_unproven` for at most three re-review attempts. Pending/provider-failed re-reviews keep that event status/error, outside missing-amount gap statuses; the queue retains provider errors and backoff. Proof failure or exhausted retries terminates the queue. Exact-state CAS permits only this legacy permanent-to-resolved transition and pairs it atomically with queue completion. Suppressed and other permanently-unavailable rows stay untouched; no migration or operator step is required.
4. Tron replay derives a freeze amount from complete confirmed signed token flows through the freeze millisecond. It requires the exact freeze receipt, unique composite transfer identities, no shared-millisecond transfer, and a complete ledger reconciling exactly with `balanceOf` reads bracketing the same solidified head. Negative freeze balances or duplicate records are rejected, even when offsetting duplicates leave the final balance unchanged. Writes require the amount still to be null and never overwrite snapshots or operator repairs. Amountless Tron `unblacklist` events are not replayed: ingestion writes them directly as terminal `permanently_unavailable` with `amount_last_error_class = 'tron_release_amount_not_tracked'`, and `refreshBlacklistAmountRepairQueue` excludes Tron `unblacklist` rows (migration `0322_tron_unblacklist_amount_status.sql` backfills pre-existing rows and closes their repair-queue entries as `unrecoverable`).

Transfer and quiet-settle windows must retain their filters, complete pagination and a minimum page response time at or after their proof boundary. A landing transfer or stale response is a state race, not a mismatch or counted attempt. TronGrid's [`meta.at`](https://developers.tron.network/reference/get-trc20-transaction-info-by-account-address) is a response timestamp, **not** indexed coverage: fresh timestamps and matching net flow cannot independently exclude omitted offsetting transfers; replay still trusts provider completeness.

Both transfer-ledger and quiet-settle reads require a short terminal raw provider page. A page with at least 200 records and no continuation is retryable `provider_null` evidence, including when non-transfer records would be filtered out; it cannot yield or persist a recovered amount. This is not deterministic `history_over_cap`, which remains reserved for explicit page-cap truncation with continuation. Valid short terminal pages, per-page metering and quiet-settle bounds are unchanged.

The [public event rules](../blacklist-tracker.md#event-and-coverage-rules) own the replay-zero evidence requirements; the destroy-family window still runs through the balance-proof boundary. Proven zeroes use `trongrid-transfer-replay-zero` (operator repairs append the evidence hash) and do not re-enter legacy-derived-zero retries.

Destroy proof uses each family's configured victim key and same-origin/contract pagination preserving confirmation, family and time filters. It shares the replay page budget; failed/rejected pages count too. Stale evidence is `state_raced`, runtime stops are `runtime_budget` (neither consumes an attempt), invalid provider data is `provider_null`, and matching destroys or exceeded evidence caps are `evidence_mismatch`. Operator zero repair reads this window live even in dry-run and audits request URLs, minimum watermark, pages and outcome alongside the capture hash.

`shared/lib/blacklist-event-order.ts` owns execution order: timestamp/block, numeric EVM log index or proven Tron `transactionIndex`, then event/array position. Transaction hashes are never execution order. Conflicting same-address/block Tron effects with missing/contradictory positions remain `tron-cross-transaction-order`: unknown amounts, excluded from confirmed active counts and snapshot/rebuild candidates. Same-direction repetition is unambiguous; a later ordered transition may resolve state, but repairs never fall back before the conflict. All folds retain relevant address history; admin limits count canonical addresses, not transitions. Night Watch's lexical ordering is only for its immutable manifest hash.

RPC timestamp caches are block-hash-bound (`0267`); unknown/mismatching hashes are refetched and log/header fork disagreement leaves the frontier unresolved.

`worker/src/lib/blacklist/tron-order-recovery.ts` enriches at most eight conflicting blocks per maintenance pass using confirmed block number/time, unique transaction hashes and exact stored membership. Missing proof remains NULL. Serial requests share the limiter, circuit, maintenance deadline and subrequest budget; provider failures back off, while clean but unprovable blocks park for a week so they cannot starve later work. Durable `blacklist:order-retry:<block>` state is removed only on resolution. `tronOrderBlocksAttempted`, `tronOrderPositionsResolved` and `tronOrderBlocksDeferred` expose progress. Apply migration `0254` before the Worker; verify positions and a fresh summary after cache expiry, without rewinding cursors. Order repair does not infer historical amounts or rewrite retained snapshots. Freeze-then-destroy is confirmed blacklisted with destroyed funds, not active frozen value.

`worker/src/lib/blacklist/tron-amount-recovery.ts` reads the durable repair queue least-attempted first under the shared circuit/runtime/subrequest fence: up to 24 rows, 40 history pages/row, and 120 pages/run (including destroy proof and failed requests). Each queue transition runs with its guarded event update in one atomic batch requiring an affected row, so concurrent protected edits leave the queue and counters unchanged; failure bookkeeping compares selected evidence generation to preserve concurrent permanent decisions. Provider outages retry normally; unsupported providers and missing/ambiguous configs become `unrecoverable` immediately. Evidence mismatches (including duplicate transfers and unreconciled ledgers) retry only on the first attempt; over-cap histories park 7 days on attempts 1–2, then become `unrecoverable`. Same-millisecond transfers park 7 days on every ambiguous attempt. Freezes <15 minutes old, closed runtime windows, and state races stay untouched without consuming attempts.

5. Non-USD, gold, and NAV event valuation uses the DEC-08 event-time price resolver (`±86,400s` observed/replay-safe `supply_history` or `price_cache` quote, fail-closed `unavailable` when absent), never repair-time spot prices; each sync also pages every unpriced candidate through a D1 backfill (200 rows per page, each reading only its own days of `supply_history`, 0 external subrequests), stopping early enough to keep the snapshot publication window. Fresh coin-specific quotes remain valid for current-balance observations.
6. Circle mirror actions can produce auditable zero-balance EURC rows. Mirror suppression requires an emitted event-time zero (`amount_source=event`), never a preceding-block, current-balance or legacy-derived zero. `circle_mirror_zero_balance` rows remain stored but are excluded from public events, active records, and frozen-value aggregates.
7. Seize-only BUIDL coverage records destroy events; it does not create an active blacklist/freeze state.

PAXG Ethereum scans both historical `AddressFrozen` / `AddressUnfrozen` and current
`FreezeAddress` / `UnfreezeAddress` topics, with one shared amountless `FrozenAddressWiped`
definition. Avalanche USDT uses indexed `BlockPlaced` / `BlockReleased` /
`DestroyedBlockedFunds` events from its deployment block; its history does not use the legacy
Tether family. Arbitrum and Polygon USDT retain both families for historical replay.

Explicit current limitations are published in the [public coverage limits](../blacklist-tracker.md#coverage-and-limitations).
Supporting RLUSD clawbacks would require transaction-input classification.
`worker/src/lib/__tests__/blacklist-contracts.test.ts` keeps the non-emitting Binance-Peg USDT (BSC) and
legacy bridged USDT (Optimism) deployments out of the scan set; removing a non-emitting scan preserves
stored event history and `blacklist_sync_state` cursor rows.

Canonical coverage and parser tests live in:

- `worker/src/lib/__tests__/blacklist-contracts.test.ts`
- `worker/src/cron/blacklist/__tests__/evm-source.test.ts`
- `worker/src/cron/blacklist/__tests__/evm-source-coverage.test.ts`
- `worker/src/cron/blacklist/__tests__/tron-source.test.ts`

## Storage Semantics

The migration files and `worker/migrations/MANIFEST.md` are the exact schema and index inventory. This section owns semantics, not copied SQL DDL.

Tron order recovery's pending-position reads, remaining-conflict checks and balance-debt capture share an exact chain/block access path. This non-unique index does not change stored ordering, provenance, semantic identity or public pagination; those existing indexes remain authoritative. Assess mixed-chain plans and index storage/write cost before rollout, then observe the first maintenance execution under the [migration rollout requirements](../../worker/migrations/MANIFEST.md#rollout-safety). Worker rollback leaves the additive access path installed.

EVM timestamp cache writes require an atomic header with the exact requested block number, a 32-byte hash and a positive safe-integer timestamp. Duplicate response IDs invalidate their member before projection; out-of-range IDs cannot contribute evidence. Missing or malformed members retry within the existing request budget, and an expected log hash must match before caching. This does not rewrite historical cache rows or renew their freshness.

### Event History

`blacklist_events` records:

- `blacklist`, `unblacklist`, and `destroy` transitions;
- stablecoin, chain, contract/config, transaction, block, and event-signature provenance;
- authoritative `amount_native` and justified `amount_usd_at_event` values;
- the deployed legacy `amount` column remains pending a separately operated schema cleanup; normal ingestion/recovery and the operator tools (`worker/scripts/reconcile-blacklist-events-from-kyc-rip.ts`, `worker/scripts/reconcile-night-watch-blacklist.ts`, `worker/scripts/replay-blacklist-config-history.ts`) read/write canonical amount fields only;
- amount source, resolution status, recovery attempts, provider, and bounded error diagnostics;
- optional suppression reason for audit-only rows.

Canonical repair eligibility ignores legacy `amount`; exact identity, canonical-null/state/suppression, evidence freshness/hash, atomic row-count audit and Time Travel guards still apply. Re-review old plans where legacy `amount` is populated but canonical values are null; prior signed/generated SQL is not approval under that eligibility. JS input `amount` remains an evidence-derived quantity, not a database alias. Neither legacy values nor current balances prove event-time USD.

Scheduled EVM recovery and admin remediation compare the selected canonical amount, source/status, attempt generation, contract/config identity and evidence provenance before writing either success or failure. Suppressed rows are ineligible. A concurrent operator repair wins without losing its amount or provenance. This exact-state guard permits reviewed legacy-derived-zero retries and provenance-only repairs; a blanket null-amount guard would strand those candidates.

The event-position admission rule does not rewrite existing resolved amounts or blindly unsuppress historical mirror rows. Re-review previously suppressed/approximated rows only with sufficient ordered same-block evidence; a preceding-block zero alone cannot establish either an empty freeze or a mirror action. Current-balance snapshots remain a separate observation and continue to be read normally.

Before any column drop, reconcile/export legacy-only identity/value tuples, obtain external SQL/schema-owner signoff, retain a durable R2 export indefinitely and record a pre-window Time Travel bookmark. The compatible tool/Worker release must establish the rollback floor and pass its first six-hourly sync/API soak. DROP or a rehearsed identity/default/index/FK/repair-queue-preserving rebuild is a separate destructive release, not part of this cutover. Post-drop rollback requires compatible tools or verified schema/data restoration; Worker rollback alone cannot restore the column.

Normal EVM row identity is `{chainId}-{lowercaseTxHash}-{minimalHexLogIndex}`; expanded arrays retain numeric element suffixes. An indexed semantic identity also admits retained decimal/padded-hex spellings without inserting another event generation. The shared public-event predicate excludes equivalent duplicates immediately; reconciliation retains redundant history as `duplicate_log_identity` audit rows without changing event IDs or repair-queue references.

The KYC event-repair operator deduplicates Ethereum freeze candidates by stablecoin, chain, contract, transaction and affected address, not by address history alone. A later refreeze transaction still reaches the exact receipt parser after an earlier freeze/release pair. Receipt evidence must match the configured contract, requested transaction, address and blacklist event family; `INSERT OR IGNORE` remains the final guard against repeated canonical event IDs.

The guarded [config-history replay](#config-scoped-historical-topic-recovery) recovers missing current-family EVM events inside an explicit inclusive window ending at or below the existing cursor; it never rewinds or advances cursors. It reuses the canonical parser, semantic identity and insert builder. A single atomic import records an `admin_action_audit` entry, evidence SHA-256/run/tool provenance on inserted rows, affected contract-scoped lifecycle/balance rebuilds and canonical summary/gap-cache invalidation. The writer pause, inactive sync lease and in-transaction cursor-generation/missing-identity guard protect publication; existing events remain untouched. Immediately before import, the tool captures a Time Travel restore point for stdout, hashed evidence and the durable audit. The bookmark is recovery evidence, not a global concurrency token; unrelated D1 writes do not invalidate it.

Tron ingestion, existing-row folds and snapshot keys use validated lowercase `0x` byte identities for Base58/`41`/`0x` inputs. Base58 is never case-folded for account identity; it is derived only for provider calls and exact historical spelling lookups. SQL retains relevant Tron rows for the canonical fold. Snapshot consolidation atomically preserves the newest successful value and removes representation-only aliases, respecting the writer pause.

`identity-reconciliation.ts` runs before summary materialization, paging at most 100 events and 100 Tron snapshots with durable keyset cursors. Each call reads two cursors, two indexed pages and at most 100 bounded alias sets; `0267` indexes avoid inventory rescans. Only changed addresses, newly suppressed duplicates or unconsolidated snapshots write rows; cursors still wrap to catch operator imports. Public folds remain canonical during cutover.

Canonical event rows retain these amount-source meanings:

- `event`: amount emitted by the event.
- `historical_balance`: bracket-reconciled EVM event-position balances and retained legacy balance-read attribution; a preceding-block read alone cannot admit a new amount.
- `unavailable`: no defensible amount.

`current_balance_snapshot` is retained for legacy read compatibility only. Current snapshots live in `blacklist_current_balances` and are never written into event-time columns. Tron rows that still carry it hold a later wallet balance, not the amount at the event ([#2781](https://github.com/TokenBrice/pharos-watch/issues/2781)).

`derived` is written by confirmed Tron transfer-replay recovery, not by initial event ingestion. Eligible unresolved rows enter the durable repair queue. Legacy derived-zero rows receive bounded recovery attempts before becoming permanently unavailable. `legacy_migration` records historical amount provenance only; it does not indicate a remaining identity repair.

`data-invariant-canary` reports an error if either event or balance rows lack both `config_key` and `contract_address`. `syncBlacklist()` does not rescan or rewrite that legacy identity set; investigate any non-zero count as an invariant failure. Its `blacklist-roster-coverage` check also compares the published summary's event population with a seven-day high-water baseline and requires a non-empty current-balance row count and supported config roster; unreadable snapshot evidence is a failed observation, never a healthy one.

### Freeze Ledger

`blacklist_current_balances` is a persistent, contract/config-scoped last-known snapshot ledger. It feeds:

- `trackedFrozenTotal`
- `trackedAddressCount`
- `trackedAmountGapCount`

Provider refresh failures preserve the last successful value (including observed zero) and its successful-observation clock while updating failure/attempt metadata. Net-active hydration uses this retained successful evidence even when the latest attempt is `provider_failed`; it falls back to an EVM event-time amount, or unavailable on Tron, only without a successful ledger value. A failed first read is not successful evidence, and failed refreshes do not renew freshness or turn a known total into zero.

Capture and replay use `allowsBlacklistZeroBalanceSubstitution()` only for PAXG, XAUT and XAUM after an observed zero and a positive event-native amount. The ledger records `source=gold_event_zero_balance`. A null gold provider read is still `provider_failed` and preserves the previous value and successful-observation timestamp.

Before cursor finalization, capture work (including budget-skipped and order-withheld rows) is retained without TTL in D1 `cache` under `blacklist:current-balance-debt:`. The maintenance tail admits at most 72 debt rows (`MAX_DEBT_DRAIN_CAPTURES`), separate from the scan's 24-capture cap. It stops 30 seconds before the maintenance deadline and spaces out its history reads, respecting the same runtime, subrequest budget, serial limiters and provider circuit gates. TronGrid admission filters Tron debt before that limit. A retry folds the address history without enqueuing it again, so a failed read leaves only the existing debt and moves every debt row for that address to the back. `currentBalanceDebtPending`, `currentBalanceDebtDrained` and `currentBalanceDebtOldestAgeSec` report all rows left, rows retired this run and the longest wait since a row was queued or last retried. They are `null` when the stage did not finish or the backlog could not be read. `currentBalanceDebtWarning` (also logged) is `backlog-stale` once that wait exceeds six hours, or `backlog-exceeds-drain-cap` when more rows remain than `currentBalanceDebtCaptureLimit`. It does not change the run status. Quiet scans can reconcile missing snapshots without rewinding cursors. Successful Tron block-order recovery also enqueues affected rows, including pre-deploy conflicts; release markers preserve prior ledger captures and destroy snapshots use the emitted historical value.

The summary loader reads the complete retained ledger — released addresses, destroy snapshots, and legacy rows whose successful-observation timestamp is NULL or old — so historical rows keep feeding the tracked totals and the quarterly chart. Their age surfaces through `freezeLedgerMeta` freshness distributions and provider-failure counts rather than rows silently disappearing from totals.

Unblacklist events do not delete historical snapshot rows. Destroy events may replace a stored amount with a better emitted seizure/burn amount. When a blacklist and release arrive in the same batch, the blacklist snapshot is still captured before the release marker is treated as non-deleting.

Operator rebuilds and KYC current-balance admission also preserve this complete ledger. They use runtime contract/config identities and the same last-known-value upsert policy, stage every observation before any authoritative write, and publish scoped upserts with canonical summary/gap-cache invalidation in one file transaction. A failed admission cannot remove or partially replace retained rows; rows absent from the active/provider set are not deletion candidates. The [balance-maintenance procedure](../runbooks/blacklist-sync.md#blacklist-current-balance-rebuild) owns staging, failure recovery, and writer-pause handling.

The shared KYC input validator admits only finite, nonnegative decimal balances (including exponent notation and explicit numeric/string zero). It trims surrounding whitespace, rejects empty/whitespace-only, negative, nonnumeric and alternate-base strings, and counts rejected rows as malformed rather than successful zero observations. Current-balance reconciliation and Night Watch consume this same admission authority; rejected observations leave prior successful balances and timestamps intact.

Legacy `activeAddressCount`, `activeFrozenTotal`, and `activeAmountGapCount` remain in `/api/blacklist-summary` for wire compatibility. They represent the local net-active event state, not the public historical freeze-ledger total. Retained successful balances do not reactivate released addresses or add destroyed balances to the active frozen total; those snapshots remain part of the historical ledger.

### Cursor State

`blacklist_sync_state.last_block` stores EVM block numbers or Tron millisecond scan timestamps, never interchangeable units. State also retains attempt generations, outcome timestamps, streaks, and safe-head evidence.

A config attempt claims its starting cursor and increments `attempt_generation`. Finalization succeeds only when the generation and starting cursor still match, preventing a late writer from overwriting newer progress. EVM config keys canonicalize the contract address to lowercase while reads retain compatibility with legacy mixed-case rows.

EVM cursors advance only through the minimum contiguous block proven across every required topic. Missing-topic or partial coverage pins the unproven tail. Tron cursors remain millisecond timestamps: RPC scans map the cursor to observed block timestamps, and advance only after every configured event family completes through a contiguous safe timestamp frontier. A provider switch never reinterprets the stored value as a block number.

An event index can answer completely and still lack a recent event. Explorer and TronGrid event-API scans therefore start `BLACKLIST_INDEX_REREAD_SEC` (24 hours) before the cursor, clamped at the deployment start block. The range widens the existing requests. A widened request never splits: past the result cap, only the blocks ahead of the cursor are read; RPC log scans keep their range because the logs and the head come from the same node. Coverage and cursor accounting still start at the cursor. `postFetch` drops stored rows found behind the cursor before enrichment, capture and D1 writes. A new row behind the cursor gets its balance debt first, because no later scan retries it, and is then inserted at its own position. The debt lane then settles the address from its full stored history. A scan served by RPC while the explorer is down does not re-read. An index more than 24 hours behind, or a first read of older ranges, remains a single observation.

A fully scanned bounded EVM subrange is contiguous progress, not current coverage: until its frontier reaches the observed safe head, the outcome is incomplete and the success clock is retained. Summary materialization may refresh observed totals during catch-up, but cannot renew coverage freshness. The producer snapshot's `refresh` names the rebuild time and every config behind its safe head; catch-up is a `degraded` operator finding, so public pages show no notice while those totals are within budget ([ADR-42](../architecture.md#adr-42)). The hold is capped: once the coverage clock is older than twice its public stale budget (`2 × degradedBudgetSec`), `deriveDataHealth` stops treating the lag as catch-up and the lane reads `stale`. Cron metadata reports `configLag` with the frontier, observed safe head, cursor kind and remaining lag (blocks or milliseconds). Avalanche fallback scans admit up to eight serial provider windows per config (80,000 blocks per run on Alchemy, 16,000 on public endpoints), exceeding the assumed 10,800-block six-hour chain growth without increasing any individual request range.

Cron metadata also retains `coverageFailureConfigs`: at most six current-run source scans with non-complete/non-quiet outcomes, including their config key, outcome, cursor kind, observed frontier/safe head/lag, and existing bounded failure samples. EVM cursor units are blocks; Tron cursor units are milliseconds. Unavailable observations stay null. Oversized metadata compacts each entry to its key, outcome, lag, and first and last samples. This is diagnostic detail, not a relaxed coverage verdict or an exhaustive failure count: source skips, exceptions, or state conflicts without a returned source result remain in their existing counters and reasons. Use `coverageFailures` for the aggregate and the sampled entries to investigate the source shortfall.

## Producer Flow

Each run performs these phases under one scan deadline, one separately capped maintenance tail, and one shared subrequest budget:

1. **Fair admission:** load typed config states, order cohorts by oldest attempt, alternate equal-age EVM and Tron work, and claim the generation-fenced attempt.
2. **Safe scan:** resolve the safe head using the 15-minute indexing margin (EVM blocks from the reviewed `CHAIN_META` `nominalBlockIntervalSec`, 2-second fallback) and, for Tron RPC, the observed solidified head; scan bounded windows, validate provider coverage, and parse rows. Event definitions with `indexedTopicFilter` (such as Ethena `sUSDe` `FULL_RESTRICTED_STAKER_ROLE`) pass `topicN` + `topic0_N_opr=and` to Etherscan v2, pass positional `topics` predicates to `eth_getLogs` (batching multiple topics only when they share the same predicate), and enforce exact case-insensitive topic equality during local decode. A config's reviewed `bootstrapWindows` cap each EVM scan at the current window end, and the scan stops between windows once either the per-config reserve (`minimumConfigWindowMs`) or the shared subrequest budget is reached. The resumable frontier is the last contiguous block proven for every topic, persisted only at config finalization (step 4): a hard crash before finalization replays from the prior durable cursor, while a handled provider gap or budget stop after proving a prefix checkpoints that contiguous frontier.
3. **Historical enrichment:** enrich only defensible event amounts before insertion. Duplicate event IDs skip unnecessary enrichment and cache work.
4. **Persistence and cursor finalization:** insert event rows before advancing the claimed cursor; incomplete coverage never advances beyond its proven contiguous frontier.
5. **Freeze-ledger refresh:** snapshot newly blocked addresses and preserve last-known values across provider failures. The snapshot is current-state ledger data only; it never supplies an event-time Tron amount.
6. **Bounded maintenance:** retry durable EVM amount repairs first, replay unprovable Tron freeze amounts from confirmed transfers, migrate unambiguous legacy identities, and leave ambiguous same-symbol/chain identities explicit. When a scan overruns the full 600 s run budget, EVM repair keeps a 10-row ceiling inside its own deadline reserving 45s + snapshot window for later stages (up to 500 attempted rows in 100-row pages; early stop is partial repair, not runtime exhaustion). Maintenance reuses the scan's subrequest budget and serial provider limiter without raising concurrency or stealing scan time. Tron replay is capped at 24 rows and 120 pages/run, needs TronGrid only (running even if Etherscan's circuit is open), and emits `tronAmountRepair*` metadata.
  The durable amount-repair queue refreshes immediately after scanning, before maintenance admission gates, so newly inserted amount-gap rows are queued even if all repair stages are skipped.
7. **Publication and telemetry:** refresh the summary from persisted observations whenever maintenance/subrequest budget permits, independent of overall ingestion status, so one catching-up/failing config cannot block others. Freshness still uses the oldest required config success (missing if any required config never succeeded), never materialization/completion time. One live gap read, taken after repairs and duplicate folding, feeds both the gap snapshots and the summary. Gap snapshots are written only with that full-coverage timestamp, while their TTL runs from their own materialization time. The tail runs its heavy aggregates one at a time, idling after each for three times its wall time (at most 10 seconds) while the maintenance window allows. Exhausted budgets withhold snapshots, failed aggregate reads never overwrite retained summaries, and publication exceptions degrade the run with `blacklist-snapshot-publication-failed`.

EVM maintenance commits each event compare-and-set and its queue completion in the same bounded atomic batch. A lost event comparison leaves the queue untouched, and repair outcome counters include only changed event rows. Admin remediation likewise reports applied changes, not merely provider responses, and does not invalidate derived caches for an entirely stale write set.

Provider telemetry retains bounded config-level mode, coverage, frontier, count, call-depth, and failure-sample evidence. The operational response is documented in [Runbook: Blacklist Sync](../runbooks/blacklist-sync.md#first-checks).

RPC failover samples preserve the provider's failure reason (for example, `primary-failover:split-limit`); `primary-failover:no-coverage` is used only when the primary proves no contiguous coverage without a specific reason. Serial catch-up windows retain that diagnostic while merging their covered frontier.

## Telegram Freeze Alerts

PharosWatchBot consumes explicit, unsuppressed transitions only after the 30-minute Tape projector writes immutable `freeze.blocked`, `freeze.unblocked`, or `freeze.destroyed` rows.

New Tape payloads carry the canonical stablecoin ID resolved from the verified `config_key`. Legacy symbol-only rows are accepted only when the symbol is unique. The consumer fails closed when the latest successful Tape projection is older than 60 minutes and cold-seeds without replay when its cursor is absent.

Worst-case source latency is the six-hour tracker scan plus the 30-minute Tape projection and five-minute Telegram poll. Alert messages keep both Tape and source event identities and describe a missing historical amount as unavailable, not zero. See [Telegram Alerts](../telegram-alerts.md#freeze-alert-source-and-cadence).

## API And Operator Contract

The API reference is authoritative for parameters, schemas, cache/freshness headers, status codes, and admin mutation contracts:

- [`GET /api/blacklist`](../api-reference.md#get-apiblacklist)
- [`GET /api/blacklist-summary`](../api-reference.md#get-apiblacklist-summary)
- [`POST /api/reset-blacklist-sync`](../api-reference-admin.md#post-apireset-blacklist-sync)
- [`GET /api/debug-sync-state`](../api-reference-admin.md#get-apidebug-sync-state)
- [`POST /api/remediate-blacklist-amount-gaps`](../api-reference-admin.md#post-apiremediate-blacklist-amount-gaps)
- [Historical current-balance operator CLI](../runbooks/one-shot-backfills.md#backfill-blacklist-current-balances)

Public event queries exclude rows with a suppression reason. Accepted filter symbols come from `BLACKLIST_STABLECOINS`; supported/deferred deployment coverage comes from the runtime coverage manifest. Summary coverage fields are contract/config-level and must not be relabeled as symbol-level coverage.

Use the admin actions and decision order in [Runbook: Blacklist Sync](../runbooks/blacklist-sync.md#first-checks). A generic amount gap is not evidence that a cursor reset is appropriate.

## Frontend Contract

- **Route:** `src/app/freezewatch/page.tsx`
- **Queries:** `src/hooks/use-blacklist-events.ts`
- **Query policy:** `src/lib/api-query-descriptors.ts`
- **Shared response types:** `shared/types/blacklist.ts`

The summary query supplies aggregate cards, exposure drilldowns, chart data, and filter metadata. The event query supplies the current server-filtered, sorted, searched, and paginated ledger slice. Both endpoints use the same six-hour producer freshness source.

FreezeWatch assesses blacklist summary, blacklist ledger, supply, and report-card freshness independently, retaining each source's receipt time, error and original producer metadata under its own preset budget. Fresh blacklist data cannot renew supply or score evidence; support failures name the affected source, and only the blacklist summary carries scan catch-up context. First-read support loading is not an unavailable warning, while failed refreshes retain valid saved values with a notice.

The coverage lattice and intervention seismograph admit summary data before making coverage or count claims. Pending reads show loading; absent evidence shows unavailable with a summary retry; failed refreshes preserve saved summary facts with an explicit notice. Only a successful empty summary can establish zero quarterly events or no live coverage configurations.

A missing ungrouped aggregate row is a failed read, not a measured empty cohort. Gap metrics and summary materialization reject it with `blacklist-gap-aggregate-missing` or `blacklist-summary-aggregate-missing`; no fabricated summary snapshot is written. On a cold request the summary API responds 503/no-store with that reason. Successful aggregates with an observed zero count retain empty-cohort semantics.

`dataQuality.ambiguousOrderCount` counts unresolved contract-scoped active-state records excluded from confirmed counts. `dataQuality.ambiguousOrderReason` is `tron-cross-transaction-order` when that count is positive, otherwise `null`; the same reason appears in `warnings` and degrades quality. Both fields are additive/optional for retained old summaries; missing fields mean legacy unknown coverage, not a measured zero. Tracked ledger totals remain retained snapshots, not a claim that ambiguous current state is resolved.

Summary USD aggregates (`destroyedTotal`, recent freeze amounts, and per-coin frozen/destroyed totals) are nullable and carry `stats.valuationCoverage` known/unavailable observation counts. All-unpriced cohorts publish null; mixed cohorts publish the known subtotal with partial coverage; observed zero remains zero. An empty cohort publishes zero with zero observations. Current producer snapshots require valuation coverage; optional coverage on legacy public payloads means unknown coverage, not complete valuation. The Tracked frozen total and Total wiped value cards omit the partial label. The coverage lattice, homepage recent freezes, and coin detail cards retain it, even when unresolved values are permanently unavailable and general quality otherwise reads healthy.

The page must preserve these distinctions:

- missing or unresolved amounts display their status/source instead of a confirmed zero;
- native amounts below the ordinary two-decimal precision (four for gold tokens) use three significant digits so nonzero observations never display as zero; event-time USD values remain separate and are never inferred from a current price;
- non-USD current-balance observations may use a fresh coin-specific price, but historical events require an event-time quote and stay unavailable without one;
- tracked frozen totals are last-known freeze-ledger snapshots;
- event history and local net-active state remain separate from those snapshots;
- mobile cards and desktop table share server filters/sort; cursor navigation retains previous-page cursors and resets on ledger filters/sort;
- a lattice cell selects its stablecoin and chain together in one URL replacement, preserving the other filters and the existing hash-aware URL writer; the combined ledger key resets cursor navigation once;
- CSV export represents only the currently loaded server page.
- CSV native amounts serialize the actual finite number without locale grouping or display rounding, with separate native-unit and USD-at-event columns; unavailable or non-finite native values leave an empty cell;
- stablecoin filters group only explicit per-coin zero event counts as tracked without events; missing keys remain unknown and selectable, and an existing selection stays visible as summary counts change; while a zero-event coin is selected, the group stays open and the disclosure is disabled with its existing "Hide … (N)" label;
- an empty chart means no valued ledger snapshots, not no recorded events; failed summary reads remain unavailable.

Stablecoin detail visibility is derived by `src/lib/stablecoin-detail-view-model.ts`. A tracked symbol needs at least one real, non-suppressed event before the Activity and History blocks appear. The component entrypoints are `src/components/stablecoin-detail/blacklist-section.tsx` and `src/components/stablecoin-detail/blacklist-detail-event-feed.tsx`.

## Maintenance Checklist

When changing blacklist coverage or behavior:

1. Edit the canonical registry, manifest, parser, or schema owner rather than this document's prose inventory.
2. Add focused parser and coverage tests for every new event layout or deployment.
3. Preserve contract/config identity, contiguous coverage, amount provenance, and last-known snapshot semantics.
4. Update the methodology version and structured changelog only when user-visible methodology changes.
5. Update the API reference for wire-contract changes and the sync runbook for operator-procedure changes.
6. Run:

   ```bash
   npm run check:verified-doc-links
   npm run check:generated-artifacts -- --only=api-reference
   npm run check:cron-connections
   ```

## Blacklist Sync State Semantics

See [Cursor State](#cursor-state) for chain-specific units and contiguous-frontier rules.

A first isolated EVM partial scan stays `ok` with `quality.reason = "blacklist-isolated-partial-coverage"` and `quality.configKey` only when its prior success is timestamp-admitted and within `BLACKLIST_CONFIG_STALE_AGE_SEC`, its config durably advances an all-topic frontier, has `consecutiveFailures = 1`, and another required config on that chain is covered. Every other config must be covered or within the existing lag tolerance. Raw `apiErrors` and failed coverage remain visible; the partial never renews `last_succeeded_at`. A repeated or multi-config failure, no progress, unavailable head, never-successful config, conflict, circuit skip, budget exhaustion or publication/repair failure still degrades. `apiErrorConfigs` prioritize config identities and compact source error codes. The final persistence boundary, after scheduler enrichment, fits optional forensic details to the existing serialized-byte budget: it drops samples/text before numeric frontier evidence and records removed field counts in `apiErrorDetailsOmitted`. Samples remain capped at four sanitized strings of at most 120 characters each; error classes are capped at ten buckets (including `other`) and 64 ASCII characters, with overflow counts aggregated. Returned source reasons are not inferred transport exceptions.

## Recovery procedures

Both procedures are operator-only, guarded and dry-run first. Start from the [runbook](../runbooks/blacklist-sync.md#first-checks) to confirm which one applies.

### Config-scoped historical topic recovery

The replay refuses Celo ranges starting before block 31,056,500. [Legacy block queries](https://docs.celo.org/infra-partners/operators/archive-node) can return empty logs despite successful receipts. Do not reset the cursor.

Use `worker/scripts/replay-blacklist-config-history.ts` after a corrected event-family configuration has shipped but its chain+contract cursor already passed the missed events. It enumerates the **current configured topics**, not every historical implementation's ABI. This is not a cursor reset: the inclusive window must end at or below that deployment's current EVM cursor, and the tool never changes sync state. Do not use `reset-blacklist-sync` for this recovery.

PR #1510 (`acbbb3364`) corrected PAXG/Ethereum's `FreezeAddress(address)` / `UnfreezeAddress(address)` coverage and USDT/Avalanche's `BlockPlaced` / `BlockReleased` / `DestroyedBlockedFunds` family. Replay PAXG from block **25,232,808**, where the proxy upgraded to the implementation that emits the current family (first observed current-family freeze: 25,547,674); earlier `AddressFrozen` / `AddressUnfrozen` history was already tracked. Replay Avalanche USDT from deployment block **4,663,628**; the prior legacy-family configuration did not match that deployment.

From the repository root, set `BLACKLIST_REPLAY_RPC_URL` to the appropriate chain's trusted RPC URL (use an archive endpoint for historical amounts). The RPC must support complete `eth_getLogs`, block headers, and hash-pinned EIP-1898 `eth_call` with `requireCanonical`; unsupported historical balance reads remain NULL, never become current-state guesses. The command validates `eth_chainId` before scanning. Do not put keyed URLs in command arguments or committed evidence.

Capture the chosen deployment's current cursor with these **read-only** commands, then run the exact dry-run invocation. Each end block is captured once, remains explicit, and is rechecked against D1 by the replay:

```bash
DEPLOYMENT=ethereum-0x45804880de22913dafe09f4980848ece6ecbaf78
PAXG_TO_BLOCK=$(mise exec -- npx wrangler d1 execute stablecoin-db --config worker/wrangler.toml --remote --json --command \
  "SELECT COALESCE(cursor_value,last_block) AS to_block FROM blacklist_sync_state WHERE config_key='$DEPLOYMENT'" \
  | jq -er '.[0].results[0].to_block | select(type == "number")')
# Export BLACKLIST_REPLAY_RPC_URL for Ethereum before this command.
# 25,232,808 is the Upgraded(0x7da4c5d9…fa543) block that introduced FreezeAddress/UnfreezeAddress.
mise exec -- npx tsx worker/scripts/replay-blacklist-config-history.ts \
  --config-key "$DEPLOYMENT" \
  --from-block 25232808 --to-block "$PAXG_TO_BLOCK" --dry-run

DEPLOYMENT=avalanche-0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7
AVALANCHE_USDT_TO_BLOCK=$(mise exec -- npx wrangler d1 execute stablecoin-db --config worker/wrangler.toml --remote --json --command \
  "SELECT COALESCE(cursor_value,last_block) AS to_block FROM blacklist_sync_state WHERE config_key='$DEPLOYMENT'" \
  | jq -er '.[0].results[0].to_block | select(type == "number")')
# Switch BLACKLIST_REPLAY_RPC_URL to Avalanche before this command.
mise exec -- npx tsx worker/scripts/replay-blacklist-config-history.ts \
  --config-key "$DEPLOYMENT" \
  --from-block 4663628 --to-block "$AVALANCHE_USDT_TO_BLOCK" --dry-run
```

Review `currentTopics`, `missingEventIds`, event counts, `unresolvedAmountCount`, affected balance count, and `evidenceSha256`. Dry-run performs RPC reads and D1 SELECTs only: it does not write D1, files, audits, caches, balances, or cursors. The default 100,000-block pages use the runtime's complete-range RPC splitter; a failed/capped page, unresolved timestamp, or canonical decode failure aborts the entire replay before writes. Canonical identity deduplication also recognizes legacy decimal/hex log-index spellings; existing rows are never changed.

For application:

1. Preview and arm the existing writer pause with `mise exec -- npx tsx worker/scripts/rebuild-blacklist-current-balances.ts --remote --arm-writer-pause --execute --confirm rebuild-blacklist-current-balances`. Wait until the `sync-blacklist` lease is inactive. This replay does not arm or clear the pause itself.
2. Repeat the reviewed dry-run command with the **same config and block bounds**, replacing `--dry-run` with `--execute --confirm worker/scripts/replay-blacklist-config-history.ts`. Execute each chain separately with its own RPC URL. After provider work and the final writer-pause/lease checks, the tool captures a Time Travel restore point immediately before building its atomic import. It prints `status=restore-point-captured` and `timeTravelBookmark` before writing, includes that bookmark in the hashed evidence and durable audit, and repeats it in the final summary. Capture failure aborts without writes.
3. Require `status=verified`, `insertedEventCount=missingEventCount`, and unchanged `cursorBefore` / `cursorAfter`. A no-op rerun reports `status=unchanged` without writes or restore-point capture. Review the `admin_action_audit` action `replay-blacklist-config-history`, its captured `timeTravelBookmark`, run ID/evidence SHA-256, and inserted rows' `reconciliation_run_id`, `reconciliation_manifest_id`, `provenance_source`, and `provenance_observed_at`. Historical amounts require emitted values; pre-block balances cannot prove log-position amounts, so otherwise they stay unavailable (NULL) while an emitted zero stays zero. Non-USD historical USD amounts remain unavailable without an attributed quote.
4. Inspect affected contract-scoped current-balance identities and a newly computed `/api/blacklist-summary`; only then preview and execute `--clear-writer-pause` with the rebuild CLI's same confirmation.

One atomic D1 file import bundles the audit, missing-only canonical inserts, per-row provenance, affected contract-scoped balance upserts, and canonical summary/producer-gap/request-gap cache invalidation (briefly blocking D1 writes). An in-transaction SQL guard rechecks cursor generation, writer pause, inactive sync lease, and missing identities, rolling back on races. Balance folding reads each address's full retained lifecycle (including post-window events) so an old replay cannot overwrite a later destroy; runtime helpers retain unrelated contracts and keep last-successful values on provider failure. On error or uncertainty, inspect the audit and inserted run IDs before retrying; never clear the pause solely from a failed command.

The restore point is recovery evidence, **not** a global concurrency token (other crons advance the bookmark during scans, so `--time-travel-bookmark` is not accepted; concurrency relies on the SQL guard above). Retain it on failure or uncertainty; full-DB restoration requires separate review because it undoes unrelated later writes.

Durable audit details record `status=applied`, SQL-counted `insertedEventCount`, zero remaining `missingEventCount`, and `plannedMissingEventCount` inside the transaction before verified readback. Replay keeps EURC mirror-zero events as `circle_mirror_zero_balance` audit rows excluded from balance capture, and skips balance upserts on a latest destroy without a proven amount.

Block evidence keeps only validated block number, hash, and timestamp — never full RPC blocks or tx arrays, which can exceed D1's [100,000-byte per-statement limit](https://developers.cloudflare.com/d1/platform/limits/) on the audit `INSERT`.

On import failure, replay surfaces Wrangler's stdout/stderr (with JSON errors) and keeps credential-free SQL at `agents/blacklist-history-replay-failures/<run>/statements.sql` (owner-only permissions; removed on success, never created on dry-run). Inspect the error and audit/run identity, fix the cause, and rerun the guarded CLI rather than applying the retained SQL directly.


### Frozen Night Watch reconciliation

Use the guarded reconciliation only for the immutable `night-watch-usdt-tron-2026-07-09` manifest. It contains the exact 86 confirmed events after the audited cursor through `2026-07-09T20:28:03Z`: 72 blacklist additions, 3 removals, and 11 destroys totaling `8,874,287.612325 USDT`. The tool never invokes the global reset path.

1. Confirm the deployed Worker has the guarded reconciliation writers and production D1 has the required blacklist reconciliation/run/repair schema from the active baseline. Historical migration 0181 is squashed; use `worker/migrations/MANIFEST.md` only for lineage. If code or schema is missing in a fresh or recovered environment, use the standard deployment flow before running this action.
2. Run the read-only preflight from the repository root:

   ```bash
   npx tsx worker/scripts/reconcile-night-watch-blacklist.ts --dry-run
   ```

   The preflight re-fetches confirmed TronGrid events, rejects any mismatch with the committed SHA-256 manifest, compares exact D1 identities, builds the affected-address balance replay, and reports Tron plus all required Arbitrum frontiers. It performs no D1 writes.

3. Immediately before mutation, obtain the current bookmark:

   ```bash
   cd worker
   npx wrangler d1 time-travel info stablecoin-db --json
   cd ..
   ```

4. Apply with that exact bookmark and the explicit script confirmation:

   ```bash
   npx tsx worker/scripts/reconcile-night-watch-blacklist.ts \
     --execute \
     --confirm worker/scripts/reconcile-night-watch-blacklist.ts \
     --time-travel-bookmark '<bookmark>'
   ```

   The tool checks that the bookmark is still current both before building the mutation and immediately before writing. If D1 changed, acquire a fresh bookmark and rerun. Writes are idempotent per canonical event ID, attach manifest/run/provider provenance, rebuild only affected contract-scoped balance identities, and advance the Tron cursor only after the full confirmed interval is enumerated. Balance upserts also require the stored observation and attempt timestamps to be no newer than the replay row; a concurrent fresher balance is preserved and causes verification to fail so the operator can review and retry with a fresh bookmark. The tool never deletes all events or balances.

   The first mutation import invalidates the canonical producer summary and producer/request gap-metric caches before authoritative event or balance writes. Earlier file imports may remain committed if a later import fails; the next public summary request therefore recomputes from the persisted partial result rather than serving the pre-maintenance producer snapshot. Require the verification below before treating a partial run as recovered.

5. Require `status=verified`, `presentEventCount=86`, `missingEventCount=0`, `duplicateIdentityCount=0`, `destroyedAmountActualRaw=8874287612325`, exact balance replay parity, `tron.atSafeHead=true`, all seven Arbitrum configs at safe head, and `unresolvedManifestGapCount=0`.
6. Confirm the same durable result in `GET /api/blacklist-summary` at `reconciliation` and in admin `GET /api/status` at `dataQuality.blacklistReconciliation`; public run IDs must not include the Time Travel bookmark. A failed run remains recorded for forensic review and can be rerun idempotently with a fresh bookmark after its stated gap is fixed.

- **Backfill active balances:** Operator CLI (`npx tsx worker/scripts/one-shot-backfill.ts backfill-blacklist-current-balances --execute --allow-atomic-import`, preview with `--query 'dryRun=true'` first without execution flags) when `blacklist_current_balances` is missing, stale, or provider-failed. Provider failures preserve prior values with error metadata; this refreshes current balances only (not historical Tron amounts). The [atomic import gate](../runbooks/one-shot-backfills.md#transport-safety) preserves Tron alias reconciliation and acknowledges brief D1 unavailability.
- **Debug sync state:** Admin page → Recommended now / Complete action catalog → `Debug sync state` (`GET /api/debug-sync-state`) to inspect cursors before moving pointers.
- **Remediate amount gaps:** Admin page → `Remediate Blacklist Gaps` (`POST /api/remediate-blacklist-amount-gaps`, dry-run first). Default pass targets recoverable EVM gaps even with provenance present (`onlyMissingProvenance=true` for legacy provenance only). Tron freezes resolve in the scheduled replay tail, so inspect `sync-blacklist` metadata (`tronAmountRepairAttempted`, `tronAmountRepairResolved`, `tronAmountRepairRetried`, `tronAmountRepairParked`, `tronAmountRepairUnrecoverable`, `tronAmountRepairOutcome="skipped"` / `tronAmountRepairReason="provider-circuit-open"`) before treating Tron gaps as unactionable. Failed/skipped counters are `null`; empty `ok` stages report zero; `failed` appends `blacklist-*-repair-failed` to `metadata.reasons`.
- **Onboarding an amountless config:** `hasAmount: false` configs insert historical rows as `recoverable_pending` (immediately counting in `blacklist_gaps_*`). Leave Dwellir-only chains (`DWELLIR_ONLY_REGISTRY_CHAINS`, e.g. `linea`) to scheduled `sync-blacklist` repair. Without HTTP log-scan RPC, explicit chain requests return `400` and unfiltered runs skip freezes and releases as `unsupported_rpc`. Destroy events always count as `unsupported` here and wait for scheduled repair. For supported chains above ~1–2% of `blacklistTotal`, dry-run after first sync, then send sequential writes to `POST /api/remediate-blacklist-amount-gaps` scoped to `stablecoin`/`chainId` with `limit: 99`, fresh `Idempotency-Key` per call, clear of `sync-blacklist` slots. Stop on high `applied.providerFailed` or `503 execution_unknown`, reconcile via `GET /api/admin-action-log`, and verify `dataQuality.blacklistMissingAmounts` on `/api/status?refresh=live` and `/api/health`.
- Successful live balance backfills and amount-gap remediations invalidate summary/gap caches for `/api/health` and `/api/blacklist-summary`; verify immediately with `/api/status?refresh=live`.
- Runtime invalidation deletes derived cache rows and rotates `blacklist:derived-generation` atomically with overload retry. It keeps the v6 producer snapshot, now under a superseded generation, so readers serve it `no-store` while one rebuild runs; it deletes v6 only when a v5 rollback row already superseded it. Offline imports that rewrite the ledger still delete every derived row. `sync-blacklist` captures its fence pre-scan; after a proven self-owned repair rotation (Tron order or historical USD), the fence advances to the retained v6 value and an absent v5. Foreign maintenance supersedes publication (`producerSummarySnapshot: false`, `producerSnapshotReason: "superseded"`, `superseded` in failure reasons). Summary builders bypass gap caches against stale unfenced writers; retain the generation row and rotate only on invalidation.
- **Backfill missing Ethereum events from kyc.rip:** `worker/scripts/reconcile-blacklist-events-from-kyc-rip.ts` inserts missed USDT/USDC Ethereum `blacklist_events` (dry-run default; remote D1 writes require `--execute --confirm worker/scripts/reconcile-blacklist-events-from-kyc-rip.ts`; flags in [`../scripts.md`](../scripts.md)). Apply opens Ethereum JSON-RPC from `ETHEREUM_RPC_URL` (default unauthenticated `https://ethereum-rpc.publicnode.com` — use a keyed endpoint for production). Failed/throttled receipts log redacted URLs and skip without aborting (`inserted` < `candidates`); fix the endpoint and rerun idempotently. Scoped to this script only.
- **Circuit-open provider:** do not reset sync state first. Verify provider health and wait for the 30-minute probe, or delete only `circuit:etherscan` or `circuit:trongrid` via [`stablecoins-cache.md`](../runbooks/stablecoins-cache.md).
- **Reset sync pointer:** `reset-blacklist-sync` only after `debug-sync-state` confirms a stuck pointer. Each call rewinds another interval (EVM: 50,000 blocks; Tron: 604,800,000 ms); rows deduplicate, not resets. Never first response for generic amount gaps.
- **Per-chain investigation:** inspect `cron_runs.metadata` for `sync-blacklist` in the admin Crons section.
- **Tron ordering deployment:** apply `0254_blacklist_transaction_index.sql` before Worker deploy. Maintenance resolves up to 8 conflicting blocks/run without cursor rewind or backfill; verify `(6,108)` at block `77068121` and `(131,585)` at `82329223`, then confirm `ambiguousOrderCount=0` after cache expiry. Unprovable rows stay NULL and warned.
- **After ordering repair:** positions restore folding but do not recreate snapshots dropped on ambiguous order. Preview `npx tsx worker/scripts/one-shot-backfill.ts backfill-blacklist-current-balances --query 'stablecoin=USDT&chainId=tron&limit=500&dryRun=true'`, then apply with `--execute --allow-atomic-import` and `dryRun=false` in the same scope; do not substitute cursor reset or historical-amount repair.
