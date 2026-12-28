# Runbook: Review Renewal

Triggered by `StatusCause.code`:
- `depeg_blind_event_reviews_expiring`
- `price_gap_reviews_expiring`
- `price_gap_reviews_expired`
- `price_gap_reviews_invalid`
- `price_market_hours_calendars_invalid`
- `price_market_hours_calendars_expired`
- `reserve_feed_reviews_expiring`
- `reserve_feed_reviews_expired`
- `reserve_feed_reviews_invalid`
- `supply_carry_reviews_expiring`
- `supply_carry_reviews_expired`

## Symptom

An operational review that acknowledges a missing live price, matched stale/erroring reserve feed, carried supply value or blind open-event coverage is approaching expiry, has expired, or is invalid. The `*_expiring` causes are admin-only informational watches: they fire only while a review is currently acknowledging a gap, feed or carry, with `0 < expiresAt - nowSec <= STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC` (48 hours, inclusive, in `shared/lib/status-thresholds.ts`). The message lists stablecoin IDs by soonest expiry, the UTC ISO expiry, and whole hours left; its metric records the exact remaining seconds for the soonest review.

These notices do not change health status, create a status transition, or enter public incident history. An acknowledgement is not a price, fresh reserve evidence, a successful sync, or a scoring exception. Existing missing-price, reserve-health and supply-carry gates remain independent.

## First checks

1. Open Admin triage → **Informational watch**, identify the lane and stablecoin IDs, and follow the review's expiry and evidence. If an overall cause list is crowded, inspect `causes.dataQuality` on admin `GET /api/status?refresh=live`; it retains the lane-specific cause.
2. **Price gap:** inspect `/api/health.activePriceCoverage.missingActiveAssets[].acknowledgedGap` for owner, reason, HTTPS sources, review date, and expiry. The gap remains in `missingActiveIds`; `expiredGapReviewIds` and `invalidGapReviewIds` name reviews that acknowledge nothing. Active-price coverage is not exposed on `/api/status`.
3. **Reserve feed:** inspect `/api/status.reserveComposition.acknowledgedFeeds` for matched reviews, plus `expiredFeedReviewIds` and `invalidFeedReviewIds`. Check the asset's raw reserve evidence and latest attempt category, warning codes, and error text before deciding whether the existing review still describes the failure. An unmatched new failure must not inherit the old acknowledgement.
4. **Supply carry:** inspect the cause IDs/expiries, `REVIEWED_SUPPLY_CARRIES` in `worker/src/lib/supply-integrity.ts`, and `/api/stablecoins` for `supplyRestored`, the available value, original observation clock and guard reason. Recovered or unavailable assets use no carry acknowledgement or reminder.
5. Re-read the official evidence. Decide whether the source has recovered, whether a fresh dated review is justified, or whether the missing-price listing needs a freeze/delist decision. Do not advance an expiry merely to keep the dashboard green.

The dated-review lookahead in `npm run digest:curation` lists quarterly chain-maturity deadlines only for reviews that pass all five admission gates, including overdue renewals.

## Renewal procedure

Reserve-feed and blind-event reviews default to 14 days, including explicit `durability: "standard"`. Use `durability: "structural"` for up to 60 days only with primary-source HTTPS evidence of a documented upstream halt, wind-down, or structural unavailability. The review classifies only the matching operator alert. Recovery or a different failure class ends the match, and snapshot admission, freshness gates, and scoring continue to use the observed evidence.

### Price-gap reviews

Edit `STABLECOIN_PRICE_GAP_REVIEWS` in `worker/src/lib/stablecoin-publication-reviews.ts`:

- Keep the exact active stablecoin identity and a nonblank accountable owner and reason.
- Record fresh, relevant public evidence using HTTPS sources and a nonfuture `reviewedAt` (Unix seconds). The resolver enforces this: a review dated after the evaluation clock is reported in `invalidGapReviewIds` and acknowledges nothing.
- Set `expiresAt > reviewedAt` and keep the acknowledgement within the documented roughly 30-day review policy. The resolver validates date shape, ordering and the nonfuture review date, not that duration cap; enforce the policy during review. Renewal is a new review decision, not automatic date extension.
- Never substitute an invented quote, lower a price-validation floor, or change source freshness to close the gap. If the source recovers, the normal price pipeline clears the gap without a new acknowledgement.
- After verifying recovery through an admitted source with its real observation clock, remove an obsolete expired review instead of renewing an acknowledgement the asset no longer needs. Preserve source-specific freshness and admission guards; a merely numeric upstream response is not recovery.
- For unresolved venue divergence, record the rejected quote and the alternative venue's identity/depth limits, keep the gap missing, and use only a short explicit source-review deadline. An acknowledgement does not establish that the divergence is harmless or admit either venue.
- If current official evidence announces termination, name the lifecycle owner's archive/freeze decision and deadline explicitly. A temporary review changes no lifecycle fields, proves no redemption, and must not become a substitute for that decision.
- Keep source-review acknowledgement expiry separate from an existing lifecycle/holder-exit decision deadline. A fresh source review may acknowledge the still-missing price for a short explicit interval, but must retain the original lifecycle deadline and accountable owner in its reason; it neither satisfies that decision nor authorizes extending it. Report any outstanding lifecycle decision explicitly at hand-off.
- Recheck inherited-price dependencies as well as the asset's own exact contracts. A stale parent quote, fallback-confidence parent, below-floor pool or unreviewed native cross-rate is not recovery. Record actual observation clocks and depth; an empty market response is different from a failed request.

### PSI historical price-gap reviews

`PSI_HISTORICAL_PRICE_GAP_REVIEWS` in `worker/src/lib/stablecoin-publication-reviews.ts` uses the same provenance, date validation and roughly 30-day editorial renewal policy as active price-gap reviews above; lifetime is bounded by the authored `expiresAt`, with no runtime maximum duration. Keep identities in the off-catalog PSI historical cohort. A valid entry acknowledges that asset's `primary-unusable` census gap as a cohort until expiry, including a recurrence after recovery; it is not tied to one gap episode. Raw census counts remain unchanged, and active-price coverage, detection, events, DEWS and alerts are unaffected.

Unlike the active registry, historical reviews have no invalid/expired ID diagnostics surfaced from the canary, no 48-hour renewal reminder and no authored-registry validation sweep. Invalid entries acknowledge nothing when evaluated rather than failing at module load. Inspect `acknowledgedUnavailableIds.reviewedPriceGap` and `actionableUnavailableIds` in the canary metadata and schedule editorial renewal explicitly. Expiry re-arms the gap on the next evaluation; persisted canary metadata is not revalidated by status reads.

### Depeg census reviews for unavailable parity quotes

For Solayer sUSD, re-read [the stablecoin publication](https://api.pharos.watch/api/stablecoins) and inspect the latest completed depeg census. Renew `DEPEG_NO_PARITY_QUOTE_REVIEWS` in `worker/src/lib/canary-checks-depeg.ts` only while the selected `protocol-redeem` mark is an upstream-clocked USD valuation per raw token (the fixed sunset payout) and the census records `observedNonParityProtocolRedeem: true` for the exact `susd-solayer` ID. Record the owner, reason, HTTPS evidence, nonfuture review time, and an expiry at most seven days later.

Inspect `acknowledgedUnavailableIds.noParityQuoteByDesign` and the raw and actionable counts in the two depeg completeness canaries. Schedule the review explicitly before expiry. If a comparable market quote is admitted, retire the review. If the valuation or census evidence is missing, the gap stays actionable. At expiry, any continuing gap becomes actionable on the next evaluation.

### Market-hours calendars

For an exempt Mento gap, verify the recorded first-missing clock against the matching half-open closure. Pre-close and unknown-onset gaps retain ordinary alert eligibility through reopening. For compact metadata, inspect the optional evaluation clock and gap onset. An exempt gap leaves the public breadth count; an expired calendar or price-gap review returns its gaps to it.

Mento's standing source calendar is separate from `STABLECOIN_PRICE_GAP_REVIEWS`; do not recreate monthly weekend acknowledgements. Inspect `/api/health.activePriceCoverage.scheduledClosureGapIds` and `missingActiveAssets[].scheduledClosure` for `market-closed`, lane, owner, sources, review date and `reviewDeadline`. Calendar scope, closure windows, the reopening gate, tile counts and invalid/expired calendar behaviour are owned by `shared/lib/reference-market-hours.ts` and [Status Dashboard](../status-dashboard.md); this section owns only the annual revalidation.

At the annual source-review deadline, re-read the pinned `MarketHoursBreaker` and `OracleAdapter` sources plus `BreakerBox`/`BiPoolManager` for broker lanes and `FPMM` for FPMM lanes, verify the current deployed route and exact asset/lane mapping, and update all five HTTPS source URLs to the newly verified mento-core commit together with `reviewedAt`/`reviewDeadline` only after review. The registry owns the dates; it does not use `price_gap_reviews_expiring`/`expired` notices. Track its annual deadline in operator review planning. Inspect `invalidMarketHoursCalendarIds` / `expiredMarketHoursCalendarIds` and their `price_market_hours_calendars_invalid` / `price_market_hours_calendars_expired` info causes. Verify Friday 20:59/21:00 and Sunday 22:59/23:00 UTC, December 24/31 21:59/22:00, December 25 and January 1; retain no DST adjustment or substitute holiday, and verify the post-reopen gate at 0, one and two producer intervals. If rules or routes drift, remove the unsupported scope and let missing prices alert normally. Acceptance requires the first production closure and reopening with unchanged raw missing counts and restored off-calendar alert eligibility.

### Reserve-feed reviews

Edit `RESERVE_FEED_REVIEWS` in `worker/src/lib/reserve-feed-reviews.ts`:

- Keep the exact configured stablecoin and adapter identity; independent or static-validated feeds are eligible for operational review, and weak probes qualify only for pinned stalled-clock reviews.
- Record an accountable owner, specific reason, HTTPS evidence URLs, and valid `evidenceDate` values no later than `reviewedAt`. The review date must not be future-dated.
- Set `expiresAt > reviewedAt` within the applicable review cap in `shared/lib/status-thresholds.ts`.
- Match the category and exact warning-code set. Ordinary failure reviews require full error text (legacy `errorPrefix`, null matches only null). An `upstream-http` review may instead use an exact status-code class such as `errorClass: "http-403"` with `errorPrefix: null` at the configured primary endpoint, so changing request timestamps do not break the reviewed class match. Timeout/network, storage and budget categories remain ineligible; uncertain writes, unreadable circuit history and future portfolio clocks remain unacknowledged.
- A snapshot-writing `degraded` finding may use `failureCategory: null` only with its exact nonempty warning-code set and null error. To review a stalled clock, pin its positive `sourceTimestamp`; the current `ok` or `degraded` attempt must still report that same verified source clock strictly beyond its configured age budget. Empty warning sets are permitted only with a matched error/class or this pinned stalled clock. Added warnings, a changed category/class or an advanced clock require a new review.
- Leave stale/erroring evidence quarantined. Do not rewrite source timestamps, admit an unreviewed report, raise source-age ceilings, or turn the review into scoring-grade evidence.

Matched acknowledgements remove current sentinel alert reasons, including for previously raised conditions, while retained findings and alert state remain inspectable. The [live-reserve status contract](../status-dashboard.md#live-reserve-sync-health) owns execution treatment; expiry still re-arms the unchanged alert predicates and the 48-hour reminder remains unchanged.

Run the owning registry and status suites for any renewal, review the changed evidence, and deploy the approved registry before expiry through the normal release process. Never mutate production review state or reset leases/checkpoints as a renewal shortcut.

### Blind-event reviews

Edit `DEPEG_BLIND_EVENT_REVIEWS` in `worker/src/lib/canary-checks-depeg.ts` only after checking that the event remains open and blind and that its primary still needs corroboration without an authoritative alternative or an admitted $1M/two-family DEX aggregate. Name one positive-integer `eventId` and its exact `stablecoinId`; another blind event for the same coin re-alerts and needs its own review. Record the actual source family, priced-contributor TVL, family count and displayed deviation with HTTPS evidence, `owner: "ops"`, a nonfuture `reviewedAt`, and an `expiresAt` after that time within the applicable review cap. Malformed, duplicate, future or expired reviews acknowledge nothing. Never infer trusted coverage or recovery from the displayed quote. A blind event with fresh admitted dead-band evidence needs no dated acknowledgement: its event-specific detector receipt automatically grades it as an unresolved operator notice while preserving raw blindness, trusted clocks and the open event. Inspect the retained per-family values and clocks for venue divergence; the aggregate alone does not prove agreement. Missing, stale, future, truncated or unreadable receipt evidence restores ordinary actionable blindness on the next evaluation, and independent failures remain actionable.

Inspect `canaries.checks["depeg-open-coverage"].metadata`: `blindMaxAgeSec` uses the 75-minute `DEX_FRESHNESS_SEC` allowance; canary blind counts apply only beyond that window, while public coverage and trusted durations retain their existing rules. `acknowledgedBlindEventCount`, `unresolvedBlindEventCount` and `actionableBlindEventCount` distinguish the three classes. `unresolvedBlindEvents` retains the complete sampled receipts; `deadBandNoticesShownCount`/`deadBandNoticesOmittedCount` disclose the producer bound, omitted receipts remain actionable, and notices are removed before coverage detail can be compacted; status emits the info cause `depeg_blind_event_dead_band`. Entry also sends an event-specific informational operator notice through the existing freshness-watchdog transition and delivery receipts with independent informational entry memory and a separate delivery clock using the existing 30-minute duration; sustained membership and class exit send no repeat or recovery message. Informational sends never consume or extend the error cooldown. Same-run error delivery takes priority; `operator-notice-deferred` records pending notices until a quiet run can deliver the complete aggregate, band, trigger and contributor values. An oversized receipt restores actionable blindness with `depeg-open-coverage-receipt-over-budget`. `acknowledgedBlindReviewIds` lists event IDs and is complete even when event details are truncated; notices and reminders name `coin(event)`. The status standing notice and 48-hour reminder require fresh completed canary evidence and a review valid at read time; recovered events use neither. Expiry re-arms the next canary finding without changing events, DDR, DEWS, closure or alerts. Renew only from fresh coverage evidence.

### Pricing provider known-outage reviews

Edit `PRICING_PROVIDER_KNOWN_OUTAGES` in `worker/src/lib/canary-checks-pricing.ts` only with Operator approval for a documented environment block on a core pricing provider. Record `provider`, the approved integer 4xx `blockedStatuses` (non-empty, strictly ascending), `owner`, `reason`, public HTTPS `sources` naming the queried endpoints, a nonfuture `reviewedAt`, and an `expiresAt` within the 31-day cap. Matching requires a blocked provider with zero resolved quotes, a known status for every queried host, and every observed status in the approved set. For example, `[403, 451]` covers hosts that return `403`, `451` or a mix of both. An unknown status set, any status outside the approved set (such as `403`/`503`), non-blocked zero/partial yield, and expired, invalid or duplicate entries stay degraded and alert normally. Widening the set needs a new Operator decision.

### Supply-carry reviews

Edit `REVIEWED_SUPPLY_CARRIES` in `worker/src/lib/supply-integrity.ts` only after rechecking the exact active asset, machine-readable reason and evidence. Set a nonfuture `reviewedAt < expiresAt`, with at most the existing 14-day review window; a dependent price-gap review must support the whole interval. A review applies only while `supplyRestored === true` and a value is available. For an isolated CoinGecko outage pin `supplyObservedAt` to the original cap clock. It changes alert classification only: preserve published supply, original clocks, quarantine and carry ceilings. Renew from fresh evidence or let the ordinary carry gate re-arm; never extend a carry itself.

### Supply value re-baselines

For `supply_value_drift`, edit `REVIEWED_SUPPLY_VALUE_REBASELINES` in `worker/src/lib/supply-integrity.ts` only after verifying a real redemption or corrected circulating perimeter against fresh public evidence. Record the exact active asset, evidenced `baselineUsd`, HTTPS `evidenceUrls`, a concrete reason and nonfuture `reviewedAt < expiresAt`, within at most 14 days. While active, the review accepts values within the ordinary 0.5–2x per-asset band around that reviewed level and clears the old drift comparison, including its held baseline; out-of-band values and times after expiry retain ordinary drift checks. This changes no published supply, history, source clock or ordinary threshold. Re-read the evidence before renewing; never accept a provider perimeter regression merely to silence a warning. See [supply invariants](../supply-snapshot.md#coverage-decisions) and the [cache first checks](./stablecoins-cache.md#first-checks).

### Chart bucket re-baselines

For `bucket-value-drift` from `sync-stablecoin-charts`, edit `REVIEWED_CHART_BUCKET_REBASELINES` in `worker/src/lib/stablecoin-charts-continuity.ts` after verifying a genuine non-USD bucket change within the current chart perimeter. Record the exact bucket, previous and new USD totals, HTTPS evidence, a specific reason, and a nonfuture review time with an expiry up to 14 days later. Both observed totals must be within 2% of their reviewed values, including the endpoints. The incoming latest date must be at least as recent as the cached latest date, and every previously positive bucket must still have a finite non-negative value.

Until a matching review is active, unreviewed non-USD drift is quarantined (`chart_bucket_drift_quarantined`): the chart publishes with only that bucket withheld after its last accepted value, which stays the comparison baseline. Other continuity findings still block publication. On success, `acceptedRebaselineFindings` records the matched drift, the withheld points are released, and the published chart becomes the next baseline. The ordinary drift check applies at expiry. Verify fresh evidence before renewing. [Cache first checks](./stablecoins-cache.md#first-checks).

### DEX chain-TVL dispositions

The daily `signals` job in [Production Canaries](../../.github/workflows/production-canaries.yml) keeps one issue, `DEX liquidity drops without a review`, listing each confirmed `chain-tvl-drop` or `source-family-drop` flag of the latest measured run that no current disposition covers. It closes the issue once each has recovered or been reviewed. A new retained-TVL epoch discards the baselines, so a listed drop then stays as `no longer compared, not reviewed`: check its pools against an independent source and close the issue by hand. A failed, stale or malformed read fails the run and leaves the issue unchanged.

For an evaluated source-family loss compare the affected pools against an independent source. After approval, pin the reviewed counts and original TVL evidence in `REVIEWED_SOURCE_FAMILY_REBASELINES` with the decision, evidence links and an expiry. Check the [matching rules](../dex-liquidity.md#data-quality-filters) against the next measured run. Check outstanding chain drops separately.

For a documented chain wind-down, a disposition in `REVIEWED_CHAIN_TVL_DISPOSITIONS` can set both `retiredStablecoinId` and `acceptsLevel: true`. Check independent pool coverage and confirm that the asset is still frozen. The next productive run within the 14-day review window must match the exact pre-event baseline and observe chain TVL at or below 102% of the reviewed level. It clears the matched candidate and records the level in `qualityDriftRebaselined`. Future runs compare against the new baseline and apply ordinary drift checks to further losses. [DEX liquidity drift](../dex-liquidity.md#data-quality-filters) documents the matching rules.

A productive run can omit the chain when the disposition explicitly accepts a reviewed TVL level of zero and the other matching rules pass.

## At expiry

At `nowSec >= expiresAt`, the registry ignores the acknowledgement automatically. Price gaps remain missing and their normal alert eligibility and duration gates re-arm; matched reserve exclusions stop applying and the unchanged reserve-health gates re-arm. A still-carried supply value immediately rejoins the ordinary carry count/age gate and emits `supply_carry_reviews_expired`. `*_reviews_expired` remains an informational diagnostic, while the underlying unacknowledged gap or feed can independently warn or degrade health. Invalid reviews acknowledge nothing and emit `*_reviews_invalid`. The `*_expiring` reminder disappears at expiry, including if an old payload still carries a past expiry.

## Prevention

- Use the 48-hour informational watch to schedule a fresh evidence review and deploy before the deadline. There is no automatic renewal or separate webhook delivery.
- Reminders cover in-use acknowledgements only. Priced assets, recovered/unmatched feeds and assets no longer carrying a value do not trigger a reminder merely because a registry entry is near expiry.
- Renew only when current evidence supports the same narrowly scoped acknowledgement. Otherwise let alerts re-arm and address the source or catalog decision.
