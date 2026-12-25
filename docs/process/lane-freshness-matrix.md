# Lane freshness and tolerated incompleteness

**Draft for owner sign-off.** Nothing in the "proposed" column below is in force yet. Today's freshness limits and status rules stay exactly as the source files define them. If this page and the source files disagree, the source files win.

This page answers three questions for each background data job: which part of the website goes stale when the job stops, when visitors can see that, and whether there is a decision for the owner to make.

## What visitors see when a job stops

The website never blanks data or shows a missing value as zero when a job stops. Pages keep serving the last good data with its original time, and the public [status page](https://pharos.watch/status/) names the affected area as it moves from **delayed** to **degraded** to **outage**. Most areas tolerate several missed runs first: cached data turns delayed past 8 times its freshness budget, degraded past 12 times and an outage past 24 times; Safety Scores, yield and mint/burn use 3, 6 and 12 times their publishing interval. Separately, a failed run of a critical job (stablecoin sync, FX rates, reserve recovery, blacklist, mint/burn or yield) can mark overall availability degraded at once. The [public status projection](../status-dashboard.md#public-status-projection) owns these rules.

| Website area (status page name) | Jobs that keep it current | When visitors can see it is stale | Owner choice |
| --- | --- | --- | --- |
| Stablecoin listings and prices: market caps, rankings, non-USD conversions, USDS status | Stablecoin sync (every 15 minutes), FX rates (every 30 minutes), USDS status (daily) | Market snapshot (10-minute budget): delayed after 80 minutes, degraded after 2 hours, outage after 4. FX conversions (30-minute budget): delayed after 4 hours. USDS status (daily budget): delayed after 8 days. This is a core area: an outage here makes the site headline a major outage. | Whether a sync may publish the admitted coins with an explicit coverage note instead of holding everything (proposed below, not in force). |
| Historical charts | Chart sync (hourly) | Delayed after 8 hours, degraded after 12, outage after 24. | None. |
| Risk signals (depeg early warning) | DEWS compute (every 30 minutes), PSI compute | DEWS signals (one-hour budget): delayed after 8 hours, degraded after 12, outage after 24. | None. |
| Safety Scores | Safety Score publication (hourly), its input preparation and supply attribution | Delayed after 3 hours without a new accepted publication, degraded after 6, outage after 12. A held publication keeps the previous scores on screen with a notice. | Whether a held publication should count as its own status component (a separate decision, not a reason to lengthen the limits). |
| DEX liquidity | DEX liquidity publication (hourly) and its discovery and staging jobs | API responses carry a 4-hour freshness warning. The status page uses a 12-hour budget: delayed after 4 days, degraded after 6, outage after 12. | Whether source-to-consumer identity rules for DEX data can be relaxed (a separate decision). |
| Yield | Yield publication (every 2 hours) and the supplemental yield sync | Delayed after 6 hours, degraded after 12, outage after 24. | Whether a partial ranking with explicit coverage may publish (proposed below). |
| Mint and burn flows | Mint/burn sync (every 30 minutes) and the extended hourly pass | Delayed after 1½ hours, degraded after 3, outage after 6. | Whether the extended pass is judged on a full-coverage cycle rather than a fixed clock (proposed below). |
| Freeze and blacklist events | Blacklist sync (every 2 hours across 3 shards; 6-hour full cycle) | Gaps in freeze coverage are named on the status page; the job's ordinary freshness limit is 12 hours. | None. |
| Scheduled data refresh | The scheduler itself | Flagged when any five-minute background lane has not started within 10 minutes, and escalated after 20. | None. |
| Reserve and redemption details on stablecoin pages (no separate status area) | Live reserves and redemption backstops (every 4 hours), reserve recovery (every 5 minutes) | Each reserve figure keeps its own observation time, so an old figure shows as old. Reserve recovery is a critical job: a failed run can degrade overall availability. | Whether a full reserve sweep must finish within 30 minutes (p95), with an alert beyond that (proposed below). |
| Nothing public | Telegram delivery, digests and recaps, clean-up jobs, internal canaries and provider research | Visitors see no status change; a late daily digest or weekly recap simply has not appeared yet. Operators see these on the admin status view. | None. |

## For maintainers: how to read the job table

- [`CRON_JOB_DEFINITIONS`](../../shared/lib/cron-jobs.ts) supplies logical jobs, effective intervals, `statusImpact` and `freshnessSurface`; [`cron-cadences.ts`](../../shared/lib/cron-cadences.ts) supplies inherited intervals. Physical triggers, conditional recovery paths and budget-only side work are not additional logical jobs.
- The ordinary cron freshness budget is **2 × effective interval**. A lock-skip with verified live-holder evidence may inherit its latest required success through the shared producer grace's first band (3× cadence); it renews no clock. Consumer jobs require confirmed output, not merely an `ok` attempt; `freshnessSurface: none` jobs require a completed observation. A fresh heartbeat proves liveness, never publication. See [cron health model](../status-dashboard.md#cron-health-model) and [`cron-health.ts`](../../worker/src/lib/status/cron-health.ts).
- In the table, **C** means the job must produce output that readers use, and **O** means a completed background check is enough. The watchdog separately uses 2× warning / 3× escalation; endpoint/cache/evidence budgets in [`status-thresholds.ts`](../../shared/lib/status-thresholds.ts) and dataset descriptors remain independent. The table is not a replacement for those policies.
- `critical` jobs affect site availability: one fresh failure degrades it, and repeated required failures or several unhealthy critical jobs can make it stale. `watch` jobs only inform operators about cron availability; their downstream data, data quality or public area may still affect status on its own. See [error escalation](../status-dashboard.md#cron-error-escalation).
- Every proposed tolerance is conditional on retained usable output, explicit incomplete cohorts/reasons and unchanged trust gates. Unavailable is not zero. Synthetic unstarted required children stay errors and are grouped by invocation; generic neutral/locked skips never establish publication. Proven-satisfied period readbacks keep their existing narrow semantics.

## Logical-job matrix

The last column is the proposal awaiting sign-off; the other columns describe what runs today. Regenerate with `node --import tsx scripts/maintenance/generate-lane-freshness-matrix.ts`; add `--check` for read-only freshness, or select `lane-freshness-matrix` through `check:generated-artifacts`.

<!-- GENERATED-START: lane-freshness-matrix -->
<!-- Generated by scripts/maintenance/generate-lane-freshness-matrix.ts. Do not edit by hand. -->

The registry supplies all 45 logical jobs; owner-review prose lives in `scripts/lib/lane-freshness-review.ts`.

| Logical job | Effective interval | Current freshness budget / evidence | Current status impact | Proposed tolerated incompleteness (owner review) |
| --- | --- | --- | --- | --- |
| `sync-stablecoins` | 15m | 30m C | critical | Quarantine invalid assets; publish admitted cohort with explicit coverage; no missing required publication beyond budget. |
| `sync-stablecoin-charts` | 1h | 2h C | watch | Partial source coverage only when retained rows remain named and aged; no invented chart points. |
| `sync-fx-rates` | 30m | 1h C | critical | Retain only provenance-qualified source rates; missing currencies remain unavailable, not assumed USD. |
| `stability-index` | 30m | 1h C | watch | No incomplete constituent aggregate without explicit cohort coverage; retained PSI keeps original clock. |
| `compute-dews` | 30m | 1h C | watch | Quarantine invalid inputs per asset; retain explicit held outputs, never renew held clocks. |
| `project-tape` | 30m | 1h C | watch | Idempotent backlog catch-up within budget; no duplicated/missing event claims. Geography canary yardstick unchanged. |
| `reserve-recovery` | 5m | 10m O | critical | Verified live lock contention inherits success through 15m; protected verified producer-live poll allowed; no claim that a poll completed a reserve cohort. |
| `status-self-check` | 15m | 30m C | watch | Scheduled deep-probe rotation allowed; skipped or failed probe evidence remains explicit, never healthy by omission. |
| `data-invariant-canary` | 15m | 30m C | watch | No missing active checks hidden by clean measured checks; findings are separate from observer execution. |
| `cron-sentinel` | 15m | 30m O | watch | No unavailable telemetry reclassified as zero incidents; bounded evidence collection can be partial with reasons. |
| `dispatch-telegram-alerts` | 5m | 10m O | watch | Durable pending queue and bounded retries allowed; enqueue is not delivered evidence. |
| `telegram-degradation-watchdog` | 5m | 10m O | watch | Durable broker retry allowed; unavailable broker state remains unknown. |
| `telegram-pulse-snapshot` | 5m | 10m C | watch | Quiet/empty measured pulse allowed; failed source read cannot become an empty pulse. |
| `sync-blacklist` | 6h | 12h C | critical | Confirmed quiet scan allowed; gaps retain configuration/safe-head identity and never relax coverage admission. |
| `sync-mint-burn` | 30m | 1h C | critical | Quiet confirmed scan allowed; incomplete critical scan remains explicit and cannot renew full-pass evidence. |
| `sync-mint-burn-extended` | 1h | 2h C | watch | Draft replacement yardstick: completed full pass within expected `coverageCycleSec`, not a fixed 75m clock; never mask critical lane. |
| `sync-dex-discovery` | 6h | 12h C | watch | Cron-native checkpoint continuation allowed with remaining cohort/backlog; no claim of completed discovery before completion. |
| `sync-cl-exit-depth` | 30m | 1h C | watch | Partial chain/venue observations allowed only with named coverage and original per-observation clocks. |
| `sync-dex-liquidity-stage` | 1h | 2h C | watch | Named partial source findings allowed; exact-slot source generation must be complete enough for consumer admission. |
| `sync-dex-liquidity` | 1h | 2h C | watch | Partial source quality can accompany real publication; no mixed-generation publish. V9's independent DEX evidence window stays 4h. |
| `sync-yield-data` | 2h | 4h C | critical | Publish admitted ranking cohort with explicit coverage; held safety inputs retain their clock and cannot justify destructive cleanup. |
| `sync-yield-supplemental` | 4h | 8h C | watch | Per-family partial refresh allowed with family age/coverage; no relabeling fallback as fresh acquisition. |
| `snapshot-supply` | 1d | 2d C | watch | Same-day proven artifact readback allowed; no zero supply for missing inputs or duplicate day. |
| `snapshot-chain-supply` | 1d | 2d C | watch | Same-day proven readback allowed; absent chain evidence remains absent rather than zero. |
| `sync-v9-supply-attribution` | 30m | 1h C | watch | Scheduling-expired economic references defer at asset start with `supply-attribution-input-stale-for-reference`; retain exact-source evidence/clocks while wM/XAUT capture. Already-stale-at-build references and unreadable retained journals remain blocking; journal failures isolate per asset. Fully scheduling-deferred runs skip neutrally and inherit required-run health; no output renewal. Exact unexpired requests alone permit attribution-pending; future packets reject. After the publication write the same invocation hosts the serialized shadow lane-screening phase (`laneScreening` metadata); it adds no logical job, trigger or connection entry, runs only with ≥60 s of inherited slot budget, and a skipped or failed phase leaves attribution health and every scoring input unchanged. |
| `compute-safety-score-v9` | 1h | 2h C | watch | Safety publishes hourly at :22; :46 preparation is conditional recovery. Keep :22/:52 publication lead. Held publication keeps prior clock and is publicly visible, not a fresh successful generation. |
| `prepare-safety-score-v9-input` | 1h | 2h C | watch | Exact-input pending/deferred state allowed; no incomplete/future compiler input treated as ready. |
| `compute-depeg-resolver` | 15m | 30m C | watch | Bounded repair backlog allowed with event identities; corpus rollup must preserve verdict equivalence. |
| `snapshot-safety-grade-history` | 1d | 2d C | watch | One artifact per day; proven readback allowed, held source never fabricates a new grade observation. |
| `fetch-tbill-rate` | 1d | 2d C | watch | Per-key benchmark partial refresh visible; no stale market observation relabeled as refreshed. |
| `snapshot-psi` | 1d | 2d C | watch | One valid snapshot/day or proven readback; missing PSI never becomes zero. |
| `snapshot-public-dataset` | 1d | 2d C | watch | Atomic admitted snapshot required; partial capture cannot claim a complete public dataset. |
| `sync-usds-status` | 1d | 2d C | watch | Retain last observed state with original clock; failed chain read is unknown, not unchanged. |
| `sync-live-reserves` | 4h | 8h C | watch | Continuation is normal; **full cohort ≤30m p95**, alert beyond. Per-asset retained fallback remains aged and explicit. |
| `sync-redemption-backstops` | 4h | 8h C | watch | Named unavailable/impaired routes allowed; unresolved capacity/read failures retain reasons and coverage. |
| `sync-kinesis-supply` | 4h | 8h C | watch | Partial metal feed remains explicit; unavailable KAU/KAG observation never becomes zero supply. |
| `daily-digest` | 1d | 2d C | watch | Publication phases may retry durably; idle conditional poll is no obligation, started/required failure stays visible. |
| `weekly-recap` | 7d | 14d C | watch | Existing-period proven readback allowed; no duplicate recap, delivery retains its own evidence. |
| `yield-coverage-audit` | 30d nominal | 60d C | watch | Calendar-month schedule; incomplete audit names unmeasured cohort, never counts unknown as covered. |
| `observe-rpc-provider-parity` | 2h | 4h O | watch | Partial provider samples allowed only as partial research evidence; never affect public availability directly. |
| `prune-status-probe-runs` | 1d | 2d O | watch | Bounded prune continuation allowed with remaining backlog; no hot retention extension for incident archives. |
| `prune-cron-history` | 1d | 2d O | watch | Bounded prune continuation allowed; 21-day evidence belongs in GitHub artifacts, not this table. |
| `prune-detail-cache` | 1d | 2d O | watch | Bounded orphan/stale cleanup allowed; never delete current admitted generation. |
| `telegram-inactive-cleanup` | 7d | 14d O | watch | Bounded inactive-user cleanup allowed; partial execution does not claim all eligible users processed. |
| `telegram-retention-cleanup` | 1d | 2d O | watch | Bounded retention/reconciliation allowed with residual backlog; no lost pending deliveries. |

<!-- GENERATED-END: lane-freshness-matrix -->

## Lane-witness freshness

Safety Score lane-witness admission is not a cron lane. [Mechanism overlay evidence: Incident reviews and lane closure](mechanism-overlay-evidence-standard.md#incident-reviews-and-lane-closure-v1038) owns the review-admission, witness-currency and OQ-1 rules; [Report Cards Appendix](report-cards-appendix.md#campaign-admission-rules) owns the incident join. The 30-day `laneIncidentCertificateMaxAgeSec` budget is measured from pinned `windowEndSec`; gapped, expired, future, malformed or failed reads leave the lane unknown and emit `lane-incident-certificate-<state>:<lane>` (read failure `lane-incident-certificates-unavailable:<reason>`). Producer lookback is at least 50,000 recent blocks, preferably 30 days, not an evaluation threshold.

The release was owner-approved on 2026-11-05 and activated as v10.43; fresh mover measurement follows the first accepted production cycle; the reviewed lane catalog (nine lanes since v10.45) is screening coverage, not closure authority.

## Sign-off boundary

No proposed tolerance takes effect until the owner approves it; until then the current limits above apply. Owner review must approve any proposed tolerance before it becomes an executable acceptance threshold. In particular, the reserve cohort completion SLO, extended mint/burn cycle verdict, DEX source-to-consumer identity and V9 held-publication component are separate contracts, not reasons to extend current cron age budgets. Runtime changes must update their source authority and this draft together. Incident assessment uses [literal terminal/output evidence](../scripts.md#worker-incident-evidence-and-status-profile), not a count of every non-`ok` row labeled “degraded”.
