# Depeg Detection — Implementation Appendix

> **Agent navigation** — Worker, D1, replay and frontend internals behind the public [Depeg Detection](../depeg-detection.md) methodology, which owns thresholds, reference admission, the two detection stages, the event lifecycle and the public API. Sections: [Database Schema](#database-schema) ~10 KB · [Cron Scheduling](#cron-scheduling) ~10 KB · [Detection Initialization](#detection-initialization) ~7 KB · [Orphan Cleanup](#orphan-cleanup) · [Historical Backfill Validation](#historical-backfill-validation) ~10 KB · [Types](#types) · [Frontend](#frontend).

## Database Schema

Exact DDL and indexes are owned by `worker/migrations/0000_baseline.sql` plus the
active tail in `worker/migrations/MANIFEST.md`. The baseline alone is not the
cumulative schema: `0232_depeg_recovery_continuity.sql` adds recovery continuity,
`0252_depeg_audit_verdict_vocabulary.sql` guards audit verdicts,
`0255_depeg_trusted_price_coverage.sql` adds nullable trusted-price coverage, and
`0323_depeg_event_peak_escalation.sql` adds nullable `peak_escalated_at`,
`peak_escalation_anchor_bps`, `peak_escalation_candidate_at`, and `peak_escalation_candidate_seen_at` columns for
Day-30-seeded upward-ratcheting two-sample re-escalation tracking on long-running open events.
The semantics below distinguish recovery, unobserved time and immutable audit evidence.

### depeg_events

Confirmed live/backfill rows retain coin/peg/direction identity, onset and nullable
closure, observed peak prices, confirmation provenance and trusted-price coverage.
Uniqueness is `(stablecoin_id, started_at, source)`; open rows have `ended_at = NULL`.

`close_reason` distinguishes real recovery from non-recovery terminal boundaries:

- `recovered-primary`, `recovered-dex`, `recovered-native`
- `coverage-lost-supply` (only an observed sub-floor supply, including an explicit zero; unavailable supply never closes a row)
- `superseded-direction`
- `orphan-tracking-removed`

Live non-USD events opened from native-fiat quotes retain native prices and `peg_reference = 1`. Admission matches asset/currency identities; peaks exclude mismatched domains. Native confirmers of USD-origin pending rows use the admitted USD reference. Native-domain open rows require an admitted native quote to progress; USD prices never become their recovery price.

Pending onset survives only matching direction, continuity, peg identity and quote domain. USD-primary / `native-origin` transitions or peg changes reset onset, reference and prices; other reason-flag changes preserve continuity. Historical provenance remains authoritative; unknown conversions are not invented.

Current deviation and reference are independent of circulating supply: any observed non-NAV price with an authoritative reference can populate `currentDeviationBps` and `pegReference`, including below $1M or when supply is unknown. The supply floor remains an event-creation/coverage gate, not a price-observation gate. Nominal par and unavailable prices remain unobserved; `depegEventCoverageLimited` still warns that no new events are created for a positive sub-floor supply.

### depeg_pending

At most one candidate per coin holds its first/last/peak observations, quote
reference, direction, peg identity and trust/severity reasons until a terminal
confirmation decision. Continuity rules below govern whether onset is preserved.

### depeg_pending_outcomes (migration 0126)

The append-only outcome schema is in the baseline; `outcome` distinguishes
`promoted`, `rejected`, `expired`, `recovered`, `superseded` and `unconfirmed-severe`.

Append-only terminal ledger for every candidate that leaves `depeg_pending`. Each row is written in the same batch that deletes the pending row (`buildOutcomeAndDeleteStmts()` in `worker/src/cron/pending-depeg-confirmation.ts`), so the candidate transition and its evidence land together. Because `depeg_pending` holds at most one row per coin and is deleted on every terminal path, this is the only record of candidates that never became events -- rejections, expiries, recoveries, and rows superseded by an already-open event leave no trace in `depeg_events`.

The four source columns record which confirmation families agreed, opposed, were unavailable, or were skipped behind an open circuit at decision time, which is what distinguishes "no evidence was reachable" from "evidence disagreed" when auditing a REJECT or an `unconfirmed-severe` expiry after the fact.

DDR depends on the `outcome = 'promoted'` rows: `loadPendingPromotionConfirmationTimes()` in `worker/src/cron/depeg-resolver/incident-state.ts` matches them to events on `(stablecoin_id, peg_type, direction, first_seen_at = started_at)` and uses the latest `outcome_at` as the incident `confirmedAt`. That timestamp decides `late_confirmation` lock timing, so deleting or rewriting promoted rows changes DDR lock verdicts for historical incidents.

Retention policy: never pruned. `prune-cron-history` does not touch this table, and no other job deletes from it; only growth telemetry reads it (`worker/src/lib/status/d1-usage.ts`). Growth is bounded by candidate volume, not by a cutoff.

### depeg_event_provenance (migration 0127)

Side-table provenance for depeg rows. Legacy `depeg_events` rows remain valid when no provenance row exists. The public API reads through `depeg_events_with_provenance`, which projects a compact `provenance` object without exposing raw diagnostics.

Stored fields include source kind, replay run ID/version, source price providers, quote mode, peg-reference source, supply source, confirmation policy, confirmation point count, market diagnostics, policy adjustments, confidence tier, audit verdict, and created/updated timestamps.

Audit vocabulary is owned by `shared/types/depeg-audit.ts`: `confirmed`, `disputed`, `false_positive`, `no_data`, and `repaired`. Archived event parsing rejects unknown verdicts rather than coercing them to null. Migration `0252_depeg_audit_verdict_vocabulary.sql` rejects unknown insert/update values while preserving stored archives. Null continues to mean legacy unaudited evidence.

### depeg_backfill_runs (migration 0128)

Backfill replay manifest table. Each mutating replay records stablecoin/window, source type, expected event count, expected fingerprint, removed/added/inserted counts, status (`started`, `complete`, or `incomplete`), timestamps, and any failure message. Chunked insert failures mark the run `incomplete` so operators can repair or re-run instead of assuming the historical slice is complete.

Retention policy: `depeg_backfill_runs` is a backfill audit archive kept forever. Replays are rare, and the run manifest is the durable evidence for repair provenance, expected fingerprints, and incomplete-run follow-up.

### Non-USD threshold cleanup (folded into baseline)

Historical non-USD rows below the current 150 bps threshold are excluded by the
baseline cleanup; threshold history belongs to the structured methodology changelog.

### Build-time event archive

The Pages build snapshot is maintained by `scripts/maintenance/sync-depeg-events.ts` under `data/depeg-events/`. `index.json` is the compact route-bearing projection used to enumerate permanent `/depeg/<event>/` pages and build the command-palette payload. It carries each route's slug, coin identity, direction, start date, and peak severity. The full event ledger is partitioned into UTC-year shards (`YYYY.json`); feeds, public dataset generation, and page hydration read those shards. A refresh therefore changes the index and only the affected year shard instead of rewriting one monolithic archive file.

Synchronization follows the API cursor until exhaustion, not a display-sized page cap. An outstanding cursor at the 1,000-page safety ceiling, an empty continuation page, or a unique-event count that disagrees with the initial API total is a `SnapshotIntegrityError` before any output write. Fetch-failure fallback cannot turn these integrity failures into successful refreshes; the Pages release wrapper retains the committed directory on producer failure. Published static-page preservation checks remain in force.

Every incoming API page is admitted through the shared depeg response schema, including event chronology, before accumulation. Legacy responses may omit `total` and optional provenance; supplied totals must be nonnegative safe integers and remain consistent across pages, and supplied continuation cursors must be nonempty strings or null. The complete stored projection must pass `DepegEventStoredSnapshotSchema` before preservation checks or writes. Invalid JSON, schema failures and chronology failures are integrity errors, so fetch fallback cannot renew capture metadata or overwrite archive bytes with rejected rows.

Slug assignment first reserves every prior ledger slug by durable event ID. Existing IDs reuse their exact URLs; only newcomers receive collision suffixes, including when duplicate symbols belong to different coins. A missing ID's slug stays reserved during assignment, so a newcomer cannot mask a true deletion. Reusing an ID for a different stablecoin fails closed. An identity-rewriting backfill requires a reviewed old-ID/slug → surviving-ID/slug mapping, archive shrink approval and direct redirects; symbols are not an identity migration.

Every successful sync also writes `data/depeg-events/metadata/capture.json`: the SHA-256 identity of the exact yearly shard bytes, event count, API total when supplied, source URL, methodology label, and observation start/end clocks. `eventCount` covers every retained record; `apiTotal` is the API's pageable row count, including reviewed disputes. Capture metadata lives in a subdirectory so top-level JSON archive enumeration sees only the route index and event shards; synchronization removes the superseded top-level `capture.json`. Keeping metadata within the archive directory also preserves the Pages release wrapper's directory-level copy and replacement; the release archive allowlist admits only this metadata directory and its capture file, not arbitrary metadata contents. Dataset generation validates this identity before using the ledger; legacy shards without a capture must be synchronized first. The ledger is a current capture, not a reconstruction of event peaks or recoveries at an older market snapshot's clock. Dated `depeg-history` exports therefore publish explicitly retrospective windowed history with this capture's provenance, not as-of market observations; the [public API guide](https://pharos.watch/api/) explains the surface split.

## Cron Scheduling

Detection runs as part of the `*/15 * * * *` sync cycle. After `syncStablecoins()` enriches prices, it calls:

1. `detectDepegEvents(db, peggedAssets, fxFallbackRates, signal, coingeckoApiKey, nativePegSession)` -- detection
2. `confirmPendingDepegs(db, peggedAssets, fxFallbackRates, signal, coingeckoApiKey, binanceSession, nativePegSession)` -- confirmation

Both calls are in `worker/src/cron/sync-stablecoins/post-enrichment.ts` (invoked from the parent `sync-stablecoins.ts` orchestrator). Errors from either are captured in the sync metadata as a `depegErrors` array and degrade, rather than abort, the parent cron.

Each stage returns `completed` or a typed `held` result. At `MAX_OPEN_DEPEG_EVENTS`, detection reports `held` with `depeg-open-event-limit-reached` and skips pending upserts. It still hydrates all open rows, repairs duplicates, updates coverage, evaluates recovery and closes orphans. Confirmation rereads capacity and counts each committed promotion before considering another candidate. Remaining candidates wait when the limit is reached. For promoted outcomes, `first_seen_at` matches the admitted event `started_at` used by DDR even when a session boundary or prior close shifts onset to discovery. The evidence receipt retains the original observation clock. A hold is not a thrown error and does not increment `depegErrorCount`. On both main and fallback publication paths, it sets sync `status = "degraded"`, `metadata.reason` and `depegHeldReason` to that reason, and `depegPipelineSucceeded` / `capabilities.depegPipeline` to false. Stablecoin cache publication remains independent. DDR therefore defers forecast locks with `depeg-pipeline-unhealthy`, rather than treating a fulfilled capacity-limited stage as healthy.

Detection also records an observation census of PSI-eligible, non-NAV assets, including historical members that supply a row: each is counted as observed, unavailable or below the supply floor, and every gap carries a reason (`native-quote-implausible` for an open native-domain row whose native quote was withheld). Unavailable supply is not observed zero, and a completed run does not prove complete coverage. The census is diagnostic and does not change detection, confirmation or event writes; the [status canary cohort](../status-dashboard.md#cron-health-model) reads it back from `cron_runs`, and the `depegs` dataset clock is the newest completed-census run.

The operator-only `depeg-open-coverage` canary counts an open event as blind only after 75 minutes without a trusted price observation, derived from `DEX_FRESHNESS_SEC` to cover the hourly refresh plus margin; public coverage keeps its 1,200-second continuity budget. It grades unreviewed blindness. `DEPEG_BLIND_EVENT_REVIEWS` in `worker/src/lib/canary-checks-depeg.ts` records `ops` reviews naming one positive-integer `eventId` and its exact `stablecoinId` for structurally single-source coins without an authoritative primary or an independent DEX aggregate above the unchanged $1M/two-family floor. Reviews require HTTPS evidence, a nonfuture `reviewedAt` and a later `expiresAt` within 14 days; malformed, duplicate, future or expired reviews acknowledge nothing. Raw blind counts, events and coverage clocks remain intact. Separately, a blind open event with a fresh detector receipt for admitted DEX evidence outside its recovery band and below its full trigger according to the detector's unmodified raw signal and comparison helpers is an automatic unresolved operator notice, counted separately from acknowledged and actionable blind events. The receipt binds the exact event and detector generation, aggregate price and clocks, and per-family contributor prices, depth and observation clocks; admission reuses the existing TVL, independent-family and freshness budgets; receipt samples are bounded by count and bytes before metadata assembly, report shown/omitted counts, and are discarded before any coverage-detail compaction, with omitted events remaining actionable. Missing, stale, future, truncated or unreadable evidence restores ordinary actionable blindness on the next evaluation. Entry sends an informational operator notice through the freshness watchdog's existing delivery mechanism with separate informational entry memory and delivery clock using the same 30-minute duration, including the aggregate, recovery band, trigger and all contributor values. Informational sends never consume or extend the error cooldown. Same-run error delivery takes priority; notice delivery waits for a quiet run and complete text, repeats only after exit and re-entry past the cooldown, and never calls an exit recovery. Valid reviews remain acknowledged; neither class changes trusted duration, recovery, public depeg output or score inputs, and independent failures remain actionable. A new blind event for the same coin re-alerts and needs its own review. Detection, DDR, DEWS, closure and alerts are unchanged. The [operator canary contract](../status-dashboard.md#cron-error-escalation) owns standing notices and 48-hour renewal reminders.

The API layer reuses this event dataset through `worker/src/lib/peg-analytics.ts` (`derivePegAnalyticsSnapshot()`), which builds shared `eventsByCoin` and `pegDataById` maps. The charts lane writes the producer-published `peg-analytics` D1 cache row every 30 minutes: the hourly, DEX-publication-triggered `prepare-safety-score-v9-input` job at `:16` (also the only writer of the exact V9 peg-provenance seed) and the same job's standalone refresh when it skips preparation at `:46`. `/api/peg-summary` accepts the analytics row for up to 30 minutes (one producer interval) and falls back to direct compute on a miss or stale/invalid row. Future-clock recovery deletes a row only while its inspected value and `updated_at` still match; concurrent replacements survive, and writers retry publication under normal timestamp ordering. Its day-scoped event counters are re-bucketed against the request's UTC day from a bounded two-day `depeg_events` read when the row was published on an earlier UTC day, so midnight never relabels a previous day's counts, forces a full recompute, or turns a projection read failure into an outage. `GET /api/report-cards/v9` reads only the separately accepted canonical V9 publication.

A DEX cross-check uses its own observation clock and reference admission. A held primary quote can coexist with an admitted DEX comparison across reopening. For a USD NAV token, the DEX comparison uses the usable NAV denominator.

Current quote-adjacent displays use the optional `currentPeg` block on `/api/stablecoins`, with that same row's price observation and source-agreement lists. It is derived by the shared current-observation helper used below; null price/reference remains null deviation, and the new block has no DEX agreement without an admitted quote. Peg-summary retains its independent live fields and historical analytics; legacy list rows without `currentPeg` retain the previous reader fallback.

Current peg-summary observations are rederived from the latest stablecoins snapshot through `deriveCurrentPegObservationMap`, not from a numeric price plus an older cached analytics reference. The optional nullable `price` is the same admitted live observation used for current deviation and provenance, including retained-history responses. It is null when that observation is unavailable or nominal even if the raw asset has a positive price; an observed NAV quote may remain present with null deviation. Invalid or nonpositive quotes emit null, and legacy responses may omit the field. A snapshot `pegType` that disagrees with the curated registry peg currency withholds the reference (`pegReferenceUnavailable: true`) instead of anchoring a cross-unit deviation; the admitted unit (registry first, snapshot label only where the registry has no canonical type) also drives the DEX cross-check, the at-peg threshold and the published per-coin `pegType`, so a cached generation's older `pegType` never overrides it. Nominal or missing primary observations publish `currentPriceUnavailable: true` and `currentDeviationBps: null`; they are excluded from observed at-peg counts, and omit `dexPriceCheck` because a missing primary is never compared against par. At-peg summaries use the detector's raw-precision trigger boundaries, not rounded display deviations. A deviation below the severe band, observed while the coin's FX or metal reference market is closed (judged at the price observation's own time), stays on its row but is left out of the summary aggregates (`totalTracked`, `coinsAtPeg`, median and worst current deviation), as it is from the OG at-peg cohort. Historical analytics fields remain attached to their accepted generation, except that `depegEventsToday` / `depegEventsYesterday` are re-bucketed against the request's UTC day from a bounded two-day `depeg_events` read when the accepted generation was published on an earlier UTC day. The re-bucketing counts the same effective onset the public feed publishes (an active incident's projected first onset, falling back to the fragment's `started_at`), so a fragment that starts after midnight still counts on its incident's first day. If that read fails, the endpoint returns explicit `503` with `peg-event-day-count-read-failed` and `no-store` rather than defaulting the counters to zero. If canonical incident projections cannot be read during a fallback recompute, the endpoint retains an available accepted analytics snapshot with `incident-projection-read-failed` and `no-store`, or returns explicit `503` when none exists.

If a retained historical analytics row has no current observation-map entry, `/api/peg-summary` publishes `pegReference: null` with `pegReferenceUnavailable: true`; missing live evidence must not be labelled as an available reference.

## Detection Initialization

1. Load PSI-eligible stablecoins into `metaById` map
2. Derive peg rates (handles FX lookups once)
3. Load DEX prices from `dex_prices` table (silently skip if table missing)
4. Merge duplicate open events: same-direction duplicates keep the earliest verified-clean row (escalation metadata hydrated and dispute state read as not disputed) for live processing. Without a verified-clean keeper, repair is deferred and the earliest row stays live. An unverified duplicate (base hydration fallback or unread dispute state) is deferred completely: it contributes no coverage, peak or escalation evidence and is not deleted. A verified disputed duplicate contributes no evidence and is deleted. Clean duplicates union their trusted off-peg and at-par intervals into the keeper, which keeps its own unresolved gap and the earliest duplicate gap that is still open. A duplicate's gap is superseded only when the keeper's last trusted observation (off-peg or at-par) is strictly newer than both duplicate clocks (gap onset and last trusted observation). Newer duplicate at-par or blind evidence keeps the gap, and so does a tie or keeper coverage that is unreadable or has no trusted clock. A merged open gap reads `trusted-at-par` only when every row observed at the latest trusted clock (a same-clock tie cannot be ordered) and every open gap are at-par; otherwise it reads `blind`. A retained duplicate's older gap therefore never reopens newer keeper coverage or resets an armed re-escalation candidate, and its newer evidence never leaves the keeper reading current trusted coverage. Admitted coverage is compared separately (v6.59): a readable keeper ledger absorbs the readable ledgers of clean duplicates with the same disposition, while a legacy, unreadable or differently disposed ledger leaves the keeper's ledger unchanged. The repair write (`repair-coverage`) updates only price and admitted coverage, writes admitted coverage alone when only it changes, and never clears the keeper's `reference_hold_json`. The keeper absorbs only same-direction peaks measured in its own quote domain against the same peg reference (1% relative bound). A cross-domain or reference-drifted duplicate is still deleted, but its peak is not copied: the keeper keeps the peak its own reference reproduces. Persistence deletes only duplicates with no canonical incident first/current pointer or constituent link; referenced duplicates remain intact, including before sealing. If opposite directions are open, the newest verified-clean direction remains live and older direction rows close with `close_reason = 'superseded-direction'` and `recovery_price = NULL`. This decision reads only each direction's selected row: its verified-clean keeper, or its earliest row when that direction's repair was deferred. Superseding is deferred while any selected row is unverified. An unverified same-direction duplicate deferred behind a verified keeper does not block it and stays open, untouched, when that keeper closes. A row is never closed when `keeper.started_at <= stale.started_at` (a newer disputed row or a same-second tie), so `ended_at` cannot precede its onset.

Open-event hydration explicitly joins `depeg_event_provenance.quote_mode`. This structured quote domain is authoritative for both live and backfilled rows: `native-peg` events keep native-currency peak and recovery prices with reference 1, while USD-domain rows use USD prices. Only legacy live non-USD events without quote-mode provenance use the reference-1 native heuristic.

The DEX publisher selects deduplicated plausible contributors with original clocks strictly younger than `DEX_FRESHNESS_SEC` (75 minutes), then applies the existing outlier filter. The selected median inputs define the aggregate clock (oldest input), source count, source TVL and protocol provenance. If none qualify, the full blend and its oldest clock remain available for conservative vetoes.

Aggregate `dex_prices` admission requires a publication age strictly below 75 minutes and `source_total_tvl >= $1M`. Affirmative direction, recovery, trusted coverage and public confirmation-source availability also require an original aggregate age strictly below 75 minutes. The shared reader validates the oldest repeated `aggregateObservedAt` from legacy nonempty arrays, or the independent `{aggregateObservedAt,sources:[]}` envelope, before protocol filtering; any missing, invalid, nonpositive, nonfinite or future clock withholds affirmative admission. A valid aggregate remains available when no protocol lane survives its separate gates. Thin DEX rows remain visible in storage for analytics, but they do not suppress or confirm events.

Protocol corroboration additionally requires original per-protocol/source-family `observedAt` within the caller's 35-minute source budget and that entry's original `aggregateObservedAt` within 75 minutes; those source gates remain inclusive and reject future clocks. A fresh publication wrapping a six-hour quote fails admission. Legacy unclocked sources, including those with a fresh compatibility `updatedAt`, cannot prove current corroboration or recovery: neither clock falls back to publication `updated_at`. A publication-fresh DEX aggregate can veto primary recovery only with an independent aggregate and sufficient protocol groups independent of the primary. Pool challengers retain their separate veto policy. Pending confirmation, recovery and contradiction require admitted original clocks; an old same-direction confirmation can only veto rejection, without becoming affirmative confirmation or a stale opposing signal beside unavailable evidence. Native extreme admission likewise needs original-clock-fresh DEX corroboration, while native-quote veto corroboration retains its publication-fresh conservative policy. Rejecting affirmative evidence cannot remove a veto and create recovery or confirmation. Activate this reader only after observing an accepted clocked-writer generation; historical events and sealed artifacts are not rewritten.

The `dex_prices.updated_at` run-start clock is retained for row-age telemetry and independent aggregate-row policies, not as an affirmative source-admission veto. A row older than 35 minutes can still contain later original observations inside both source budgets; those source groups remain admissible.

A DEX challenger with verified venue lineage that overlaps the named primary venue cannot corroborate that primary. This also applies to USD primaries whose ancestry array was omitted.

For XAGm, aggregate DEX prices, protocol quotes and pool challengers need a silver entitlement matched to their own observation time, including when detection uses a legacy FX rate.

The stablecoin detail page can show live deviation below the event-creation floor with an explicit coverage-limited label. An existing row closes as `coverage-lost-supply` with `recovery_price = NULL` only on observed sub-floor supply, including zero. Unavailable supply opens no new row and leaves the existing lifecycle and peak unchanged, but records blind price coverage rather than extending trusted intervals.

## Orphan Cleanup

After the main loop, reread all open events and close any rows that were not in the `seen` set and were not created during the current run. Rows for frozen coins are also exempt and are never force-closed -- preserved historical data must not be falsified by a lifecycle change (`shouldCloseOrphanedDepeg` in `worker/src/cron/depeg-detection/repair.ts`). These are true "orphans" -- the coin was removed from tracking or exited the PSI-eligible set. Tracked coins are intentionally kept open through transient missing-price or ambiguous-input cycles and are **not** force-closed just because one run lacked a trusted recovery signal. Orphans are closed with `close_reason = 'orphan-tracking-removed'` and `recovery_price = NULL`.

## Historical Backfill Validation

Replay pairs dated observations with same-unit references available at the observation time. Historical metal medians exclude the asset being scored and require three independent peers when independent spot is unavailable. Keep onset, peak and recovery evidence distinct and preserve the existing incident where a replacement boundary cannot be proven. When per-observation reference evidence is missing, replay reports a degraded result. Targeted history repair preserves IDs and uses admitted intervals, with separately reviewed restoration and PSI receipts.

Historical backfills in `worker/scripts/backfills/backfill-depegs.ts` consult the authoritative-provider registry before market history, but use a distinct episode policy: raw absolute bps for triggers, a flat timestamp-valued $1B large-cap confirmation cutoff, and closure on the first sample at or inside the half-threshold recovery band. Historical extraction and Tape allow one unit of floating-point precision at par when comparing the inclusive boundary. A deeper sample replaces an open episode's peak only when another sample of the same episode is within 1,000 bps of it: a lone wick between par readings can still open a sub-$1B episode under the one-point policy, but it cannot become the published peak. An episode whose opening print is never corroborated (and is not extreme) is withheld at close instead of publishing that print as the peak; extreme single-point crashes keep their existing exemption.

The earlier repair removed selected closure-origin artifacts. The current [repair workflow](../runbooks/one-shot-backfills.md#repair-reference-market-artifacts) records analytic disposition and admitted intervals while preserving incident identities. It includes reviewed restorations of PAXG event 24994 and EURS event 89640 and targeted PSI reversals. Apply the write only after reviewing its dry run.

Backfill rewrites delete prior `source='backfill'` rows even when a trusted replay finds zero replacement events. Dry-runs preview that same removal scope through `removedBackfillEventCount`. For non-empty replacements, the delete and first insert chunk share one D1 `batch()` call (up to the D1 100-statement batch limit: delete + 99 inserts). Additional inserts are written in later chunks, so large replacements are bounded and restartable but not a single all-rows transaction.

Replay now drops recomputed episodes that reviewed data or an existing live row already covers, inside `executeBackfillForCoin` (`worker/scripts/backfills/backfill-depegs/execution.ts`; overlap predicate `backfillEpisodeCoveredByLiveEvent` in `worker/scripts/backfills/backfill-depegs-window.ts`):

- **Reviewed suppression.** An episode whose inclusive `[startedAt, endedAt]` interval overlaps a matching registry entry for the same coin and direction is skipped.
- **Live overlap.** An episode that overlaps an existing `source='live'` row of the same coin and direction (`episodeStart <= liveEnd && liveStart <= episodeEnd`, inclusive; an open row collapses to its start second) is skipped. Live detection polls at minute cadence while replay consumes hourly samples, so same-side overlapping windows are one market episode counted twice; intervals one second apart are disjoint.

Both rules run before the dry-run/apply split, so the preview, `expectedEventCount`/`expectedFingerprint`, and the inserted rows stay mutually consistent. Each skip logs `backfill-depegs-episode-skipped` with `skipReason: reviewed-suppression` or `live-overlap`. Neither rule deletes anything by itself: the replayed window's delete still removes stale `source='backfill'` rows, live rows are never removed by replay, and the skip only prevents the twin from being re-inserted.

Mutating backfills now persist replay-run status and event provenance. Backfilled rows receive replay version, provider roster, quote mode, peg-reference source, supply source, confirmation policy, confidence tier, and compact public provenance. Existing rows without provenance are still accepted by API mappers and PegScore.

Historical supply admission prefers DefiLlama `totalCirculatingUSD`. Native-only `totalCirculating` / `circulating` snapshots are converted through the timestamp's historical FX or commodity peg reference (including per-token `commodityOunces`) before applying the `$1M` event floor or large-cap confirmation threshold; native units are never compared directly to USD thresholds. Absent, empty, invalid, or unconvertible records do not become zero snapshots; explicit finite zero remains observed zero.

When DefiLlama returns no historical rows, replay applies the live `$1M` event floor using the current stablecoins-cache supply for that asset. If neither historical nor current supply is available, the backfill preserves existing rows instead of silently replaying market prices without a supply floor. A non-empty historical response with no usable supply snapshots is treated as degraded and preserves existing rows even when current supply exists. The same current fallback supply controls large-cap confirmation behavior for genuinely absent-history assets.

Supported non-USD fiat backfills now prefer direct CoinGecko native-fiat history first and compare that series against the native `1.0` peg. In that native-fiat mode, replay uses daily points plus a two-point confirmation window across 36 hours before opening a normal event, while still preserving extreme single-point crashes of `>= 5000 bps`. Only when that native history is unavailable does the replay fall back to USD-denominated CoinGecko/DefiLlama history plus the historical FX reference.

`npx tsx worker/scripts/one-shot-backfill.ts backfill-depegs --query 'dry-run=true'` also accepts `startDay` / `endDay` for bounded replay audits, plus optional `contextDays` to widen the replay pad around that UTC window. The job compares only overlapping stored `source='backfill'` rows; live replacement additionally requires `--execute --allow-atomic-import` and a coordinated maintenance window acknowledging temporary D1 unavailability. Transport and interruption handling are owned by `docs/runbooks/one-shot-backfills.md#transport-safety`.
For commodity-pegged assets, the peer-median reference fetch is bounded to the same replay pad and only fetches the needed gold or silver source family instead of rebuilding full hourly history for every tracked commodity token.
Commodity lookup series and their current-rate fallback stay in per-ounce units until a single final `commodityOunces` conversion. Missing historical spot data therefore uses the current per-ounce rate times the token weight once, never an already per-token fallback weighted again. If neither a historical series anchor nor a current commodity reference is available, replay skips the coin as `missing-fx-reference` and preserves its existing events.

When a coin has an authoritative historical provider (for example, protocol redemption quotes replayed at historical blocks), backfill uses that provider first. If the provider cannot return enough historical coverage, the handler preserves existing `source='backfill'` rows instead of rebuilding from a weaker market-data source.

Instead, `extractDepegEvents()` now validates each price point in `historical_backfill` mode against the **direct peg reference for that timestamp**:

- USD and other fixed pegs can preserve catastrophic downside moves when the historical peg reference itself is valid
- low-nominal FX pegs such as JPY are judged against the actual historical FX reference, not a generic live-only fallback
- commodity tokens use `commodityOunces` when converting the historical gold/silver peg reference into per-token units

This keeps confirmed historical crashes visible without weakening the stricter live-source filters used to protect sync and DEX ingestion.

### Reviewed replay suppression registry

`shared/data/depegs/backfill-replay-suppressions.ts` records operator verdicts that a recomputed backfill episode is a price-feed artifact rather than a market depeg. It is what keeps a reviewed artifact deletion durable: without it, the next admin replay would delete and recompute the same window and re-persist the artifact.

| Field | Type | Meaning |
| ----- | ---- | ------- |
| `coinId` | `string` | Tracked stablecoin id (validated against `shared/data/stablecoins/canonical-order.json`) |
| `direction` | `"above" \| "below"` | Depeg side the verdict applies to (shared `DepegDirectionSchema` vocabulary) |
| `windowStart` / `windowEnd` | `number` | Inclusive UTC window bounds in Unix seconds; `windowStart < windowEnd` |
| `reason` | `string` | The reviewed verdict, stated as the artifact conclusion |
| `evidenceUrls` | `string[]` | Primary forensics (on-chain transaction links, price-feed pages); `https` only |
| `reviewedAt` | `string` | Review date, `YYYY-MM-DD` |

Matching is inclusive interval overlap between the recomputed episode `[startedAt, endedAt ?? startedAt]` and the entry window, scoped to `(coinId, direction)`.

An episode is an artifact only when no executed trade on any observed venue printed at the stored deviation. Historical backfill admits a single sample for sub-$1B assets, so a thin venue that genuinely traded at the deviation is a real print and must not be suppressed; a deep-pool state quote at par does not by itself refute a thin-venue trade.

The module validates the corpus at import time and fails closed. `shared/data/depegs/__tests__/backfill-replay-suppressions.test.ts` additionally guards tracked coin ids, the shared direction vocabulary, ordered integer windows, `https` evidence URLs, `YYYY-MM-DD` review dates, non-overlapping same-coin/same-direction windows, and the behavioral contract of the seeded USN windows.

Registry edits and primary-evidence review belong to `docs/runbooks/depeg-artifact-removal.md#recording-the-verdict`; the seeded reviewed windows live in the registry, not a second list here.

### Operator runbook

Reviewed artifact removal deploys suppression and live-overlap protection **before** deleting rows, then rebuilds PSI and preserves published URL redirects. Sealed DDR predictions require append-only repair instead of direct deletion; deletes and backfill replays refuse unsealed DDR incident members, whose append-only links would otherwise dangle and fail the public depeg list closed. The command sequence, complete-id comparison and interruption handling are owned by `docs/runbooks/depeg-artifact-removal.md`.

## Types

### DepegRow to DepegEvent

`rowToDepegEvent()` converts D1 snake_case rows to frontend camelCase. It validates:

- `direction` must be `"above"` or `"below"` (an invalid value throws)
- `source` must be `"live"` or `"backfill"` (an invalid value throws)
- `closeReason` is `null` for open/legacy rows or one of the validated terminal reason strings above

`DepegEventSchema` and inferred `DepegEvent` in `shared/types/market.ts` own the
public shape, including nullable coverage and compact provenance. Legacy rows
without provenance remain valid; absence is not a positive audit verdict.

## Frontend

The [Depeg & Recovery board](https://pharos.watch/depeg/) opens with a 4-stage pipeline
jump strip (`Early Stress (DEWS) -> Live Incidents -> Recovery Forecast (DDR) -> Peg History`)
and a live "Now" hero pairing active incidents and signed worst deviation with the DEWS radar.
DDR recovery outlook and DDRR track-record summaries live in the resolver module header with
inline fired kill signals on terminal cards; detailed ML calibration tables stay collapsed
behind a one-row `Track Record` grading disclosure by default. The peg control board uses
`DataTableShell` with sticky clickable sort headers, a `Status` filter (`All`, `Recent / Pending`, `Long-running (>30d)`,
`DEWS Alert+`, `At peg`, plus `Active / Pending` only when the legacy `active_pending` filter is selected), concise `at peg` occupancy sublines, and CSV/NDJSON/Markdown export.
The [permanent archive](https://pharos.watch/depeg/archive/) remains server-rendered for full
link crawlability with client-side coin, direction, and severity filters; individual
`/depeg/<event>/` pages include a visible breadcrumb back-link, a `Start -> Peak -> Recovery`
price-path bar, and human-readable close and quality labels. Sub-threshold detections remain in
the API and per-coin history. A closed curated event takes its heading and link labels from the
ledger outcome and shows the earlier annotation as dated context. Route/crawl contracts, including the
ledger, static-dossier and indexable event sets (search eligibility needs an absolute 200 bps
peak, a linked case study or recorded search demand), live in
`docs/depeg-page.md#event-history-and-crawlability`; detail-history presentation lives in
`docs/stablecoin-detail-page.md`.
