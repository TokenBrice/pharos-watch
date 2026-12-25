# Depeg Detection Pipeline

Two-stage depeg detection pipeline for stablecoins. Stage 1 runs every 15 minutes within `sync-stablecoins` and writes admitted, unsuppressed onsets to `depeg_pending`. Stage 2 runs immediately after; promotion requires at least 15 minutes beyond the full trigger threshold and the applicable source-trust rule.

> **Agent navigation** — [Methodology Versioning](#methodology-versioning) · [Thresholds & Constants](#thresholds--constants) ~13 KB · [Reference admission](#reference-admission-and-calibration) · [Stage 1 -- Detection](#stage-1----detection) ~10 KB · [Long-running re-escalation](#long-running-re-escalation) ~10 KB · [Stage 2 -- Confirmation](#stage-2----confirmation) ~12 KB · [Event Lifecycle](#event-lifecycle) · [API](#api) ~9 KB · [Peg Score](#peg-score-peg-scorets) · [Edge Cases & Guardrails](#edge-cases--guardrails).

## Methodology Versioning

- **Current methodology version:** <!-- GENERATED-START: methodology-version-depeg-detection -->`v6.63`<!-- GENERATED-END: methodology-version-depeg-detection -->
- **Runtime/version source:** `shared/lib/methodology-versions/registry.ts`
- **Public changelog route:** `/methodology/depeg-changelog/`
- **Structured changelog:** `shared/data/methodology-changelogs/depeg-dews/`

DEWS v6.45 admits independently proven isolated canonical-leg outflows only when they raise stress; v6.46 caps a lone Mento Broker observation at WATCH unless independent qualifying evidence releases the cap. See [DEWS](./dews.md) for both evidence rules. Shared Depeg/DEWS v6.55 registered `NZD` (`peggedNZD`) in `REFERENCE_CLOSURE_HOLD_BANDS_BPS` and `CALIBRATED_FIXING_BANDS`. Shared Depeg/DEWS v6.56 adds the 30-day long-running open-incident horizon split (`DEPEG_LONG_RUNNING_AGE_DAYS = 30`), a Day-30-seeded upward-ratcheting two-sample re-escalation rule (`0323_depeg_event_peak_escalation.sql`, `DEPEG_REESCALATION_*`), and two-tier materiality ranking (`shared/lib/active-depegs.ts`) without changing PegScore, Safety Score V10, PSI, DEWS, or DDR/DDRR core scoring. Shared Depeg/DEWS v6.57 stops a retained duplicate's superseded coverage gap from reopening its keeper during duplicate repair, while newer duplicate at-par or blind evidence keeps the gap open, and treats a replayed pre-Day-30 quote as a re-escalation no-op; the Long-Running Re-Escalation section below records the replay rule. Shared Depeg/DEWS v6.59 merges duplicate admitted-coverage ledgers independently of price coverage and stops the duplicate-repair coverage write from clearing the keeper's reference hold. DEWS v6.60 records the daily-history generation clock (`observed_at`, migration 0325) and makes the backtest harness causal; see [DEWS](./dews.md).

Pending release obligations are tracked by [DEWS](./dews.md#methodology-versioning).

DEWS supply/liquidity composites renormalize their existing internal weights over readable legs and persist explicit component coverage; missing component deltas remain null. This changes prospective DEWS scores and potentially bands, not detector onset, confirmation, recovery or PegScore thresholds. The [DEWS component contracts](./dews.md#sub-signal-details) govern full, partial, unavailable and legacy-unknown coverage; retained historical rows keep their original bytes and methodology identity.

## Downstream: Depeg Duration Resolver

Confirmed events feed DDR's canonical incidents and immutable public forecasts or no-calls; DDR does not detect depegs independently or issue retroactive forecasts after a pre-lock resolution. See the [live forecast and grading board](https://pharos.watch/depeg/). The forecast-lock contract is owned by `docs/depeg-resolver.md`, not this detector.

## Thresholds & Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `DEPEG_THRESHOLD_BPS` | <!-- GENERATED-START: depeg-threshold-usd -->100 (1%)<!-- GENERATED-END: depeg-threshold-usd --> | USD peg deviation threshold |
| `DEPEG_THRESHOLD_BPS_NON_USD` | <!-- GENERATED-START: depeg-threshold-non-usd -->150 (1.5%)<!-- GENERATED-END: depeg-threshold-non-usd --> | Non-USD peg threshold (accounts for FX noise + thin liquidity) |
| `DEPEG_CONFIRMATION_SUPPLY_THRESHOLD` | <!-- GENERATED-START: depeg-confirmation-supply -->$1,000,000,000<!-- GENERATED-END: depeg-confirmation-supply --> | Adds the large-cap source-confirmation reason flag |
| `DEPEG_CONFIRMATION_SOFT_SUPPLY_THRESHOLD` | $750,000,000 | Adds the large-cap flag when source depth is below 2 or severity is at least 2x the peg threshold |
| `DEPEG_CONFIRMATION_WEAK_SEVERE_SUPPLY_THRESHOLD` | $500,000,000 | Adds the large-cap flag when both source depth is below 2 and severity is at least 2x the peg threshold |
| `DEPEG_PENDING_MIN_AGE_SEC` | <!-- GENERATED-START: depeg-pending-min-age -->900 (15 min)<!-- GENERATED-END: depeg-pending-min-age --> | Minimum continuous onset or recovery confirmation window |
| `DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC` | 1200 (20 min) | Largest gap between consecutive qualifying onset/recovery observations or trusted off-peg duration endpoints. Wider than ordinary 900-second producer jitter, below two intervals; a missed run starts a new observation interval |
| `DEPEG_PENDING_EXPIRY_SEC` | <!-- GENERATED-START: depeg-pending-expiry -->2700 (45 min)<!-- GENERATED-END: depeg-pending-expiry --> | Base time before a pending record can expire |
| `DEPEG_PENDING_EXTENDED_EXPIRY_SEC` | 8100 (135 min) | Extended limit when primary evidence still points same-direction or confirmation sources are unavailable/circuit-open |
| `DEPEG_PENDING_SEVERE_EXPIRY_SEC` | 10800 (180 min) | Severe/extreme-move limit; expiry records `unconfirmed-severe` |
| `DEPEG_SECONDARY_THRESHOLD_RATIO` | <!-- GENERATED-START: depeg-secondary-threshold-ratio -->1.0<!-- GENERATED-END: depeg-secondary-threshold-ratio --> | Secondary source agreement uses the full trigger threshold |
| `DEPEG_RECOVERY_THRESHOLD_RATIO` | 0.5 | Recovery must reach half the trigger threshold before its confirmation window starts |
| `DEPEG_PRIMARY_PRICE_MAX_AGE_SEC` | <!-- GENERATED-START: depeg-primary-price-max-age -->1800 (30 min)<!-- GENERATED-END: depeg-primary-price-max-age --> | Primary prices older than this are marked `confirm_required` |
| `DEPEG_EXTREME_MOVE_BPS` | <!-- GENERATED-START: depeg-extreme-move -->5000 (50%)<!-- GENERATED-END: depeg-extreme-move --> | Adds the severe/extreme pending reason and extended expiry policy |
| `DEX_FRESHNESS_SEC` | <!-- GENERATED-START: depeg-dex-freshness -->4500 (75 min)<!-- GENERATED-END: depeg-dex-freshness --> | Hourly DEX prices older than this are ignored |
| `DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD` | <!-- GENERATED-START: depeg-dex-min-tvl -->1,000,000<!-- GENERATED-END: depeg-dex-min-tvl --> | Minimum aggregate DEX source TVL required before depeg logic trusts a DEX row |
| `DEPEG_DEX_PROTOCOL_CORROBORATION_MIN` | 2 protocol groups | Aggregate DEX corroboration minimum; per-source evidence uses `DEX_PROTOCOL_SOURCE_FRESHNESS_SEC` (35 min), distinct from the aggregate row's 75 min |
| `POOL_CHALLENGE_CONFIRM_MIN` | 2 protocol/source-family groups | Challenger group minimum; pools require `POOL_CHALLENGE_MIN_TVL` ($100k). Confirming/diverging groups must match or outnumber opposing/recovery groups, except the recovery high-TVL veto below |
| `POOL_CHALLENGE_HIGH_TVL_USD` | $5,000,000 | Pending confirmation: replaces the second-group minimum but not the opposing vote. Live recovery: a single qualifying pool vetoes directly |
| `DEPEG_SUSTAINED_PRIMARY_RECOVERY_SEC` | 86,400 (24 h) | Continuous in-band single-source primary window required to retire an uncorroborated open USD-domain event |
| `DEPEG_SUSTAINED_SINGLE_SOURCE_ONSET_SEC` | 86,400 (24 h) | Continuous off-peg single-source primary window required to promote an uncorroborated $1M–$500M onset |
| `DEPEG_SUSTAINED_SINGLE_SOURCE_THRESHOLD_BPS` / `_NON_USD` | 200 / 300 bps | Minimum deviation (2% USD / 3% non-USD) required across the 24-hour sustained single-source onset window |
| `DEPEG_SUSTAINED_SINGLE_SOURCE_MAX_SUPPLY_USD` | $500,000,000 | Supply ceiling for 24-hour sustained single-source onset promotion (larger coins require multi-source confirmation) |
| `DEPEG_SUSTAINED_SINGLE_SOURCE_AT_PAR_POOL_MIN_TVL_USD` | $50,000 | Minimum TVL for a fresh on-chain DEX pool trading inside threshold or opposite direction to veto sustained single-source onset |
| `DEPEG_LONG_RUNNING_AGE_DAYS` | 30 days | Canonical onset age past which an open confirmed incident classifies as long-running unless re-escalated |
| `DEPEG_REESCALATION_MIN_STEP_BPS` / `MAX_STEP_BPS` / `STEP_RATIO` | 250 / 1,500 bps / 25% | Upward-ratcheting step above the Day-30-seeded anchor required to re-escalate a `>30d` open incident |
| `DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC` | 900 (15 min) | Minimum separation between two consecutive trusted primary/native qualifying observations to confirm re-escalation |
| `DEPEG_REESCALATION_WINDOW_DAYS` | 7 days | Window during which a confirmed re-escalated `>30d` incident remains promoted in the Recent bucket (`Escalating`) |

`getDepegThresholdBps(pegType)` returns 100 for `peggedUSD`, 150 for all other peg types.

`MIN_PEER_MEDIAN_CONTRIBUTORS` in `shared/lib/peg-reference-trust.ts` is the single quorum authority for peer-median references: non-USD fiat medians and commodity medians both require at least 3 live contributors, while a direct spot/FX reference does not need peers.

Runtime-neutral deviation and directional-signal primitives live in `shared/lib/depeg-signals.ts`. The shared calculation normalizes floating-point error at integer-bps boundaries before threshold comparisons and retains distinct fractional-bps moves.

### Reference admission and calibration

FX and bullion detection pairs the token quote with a source-clocked, same-unit reference. Admission checks the session, the first eligible observation after reopening, quote/reference pairing and repricing. The inclusive severe boundary allows one floating-point unit at par, expressed in basis points. A closed or unrefreshed reference can leave the published market price visible in USD while its current peg comparison is unavailable. The reader labels are **Reference market closed** and **Reference not yet updated**.

Clocked current comparisons require a token quote no more than six hours old. A quote beyond that budget supplies no current peg deviation, even when it pairs with a fresh reference.

During a closure, a fresh traded median needs at least three provenance-distinct traded contributors observed inside that closure. The lower-confidence peer-relative path excludes the subject, needs three independent same-peg peers and corroborates the break in a traded native pair or independent 24/7 pool. The detector and confirmer withhold peer-relative pending rows, events and peak updates while the supported rollback Worker interprets them as benchmark moves. A raw move of at least 2,500 bps in either direction can open or sustain a candidate against a direct reference that was within budget at the close. The token quote must fall inside the closure and within its freshness budget. A shifted independent cohort blocks that benchmark comparison. For gold and silver, a fresh same-metal median can also establish a severe move when at least three distinct assets have upstream quotes inside the closure. At a lower calibrated band, the closing benchmark requires a fresh, independent same-direction native trade and a near-benchmark cohort. A dated silver entitlement is required to compare XAGm on its actual ounces per token. The entitlement must match the timestamp of the token quote used in the comparison.

The Tape projector repairs a rollback opening in place using its recorded onset. A peer onset gets a peer label, and a benchmark onset keeps its own magnitude when the peak used a peer median. Scheduled reconciliation covers the trailing 90 days. Older openings require a Tape backfill for the `depeg.opened` class over the affected dates.

The pending-confirmation canary accepts a closure hold only when the receipt matches both the candidate revision and the exact decision timestamp. Clearing the hold also clears its receipt.

A severe candidate still observed just before the close can confirm during the closure. If the independent evidence is missing, expiry resumes at reopening. A missing current comparison leaves the candidate visible to the coverage canary.

During a Worker version transition, provider-status-only FX metadata and a missing FX state use the legacy numeric reference path. A carried rate retains its legacy provenance across mixed publications. Incumbent selection and cached-rate carry use the fixing cutoff for that peg even when a sibling peg refreshes. Legacy detection uses the fixed UTC weekend closure from Friday 21:00 to Sunday 23:00. Legacy ECB fixings use the 16:00 UTC freshness cutoff. Clocked ECB fixings use the Berlin release clock. The first OXR snapshot replacing a legacy rate, and rereads of that snapshot, can use the legacy path when repricing is the only missing check. The next distinct observation uses the new admission rules. An explicitly empty observations map withholds the comparison, as does rejected evidence for the peg. Detection allows up to three hours between an OXR reference and a quote, covering its accepted snapshot age and one hourly poll.

With source-clocked evidence, at least three eligible same-metal assets can supply the gold or silver median. During a closure, only upstream market quotes from within the closure and freshness budget enter that median. When the FX producer has a qualifying median, at least three distinct local assets must have quotes strictly newer than its oldest constituent to replace it. Only those newer quotes supply the replacement value and receipts. Otherwise the producer supplies both. Below quorum, the detector evaluates an available direct closing observation under the same severity and independent-cohort rules.

Detection keeps the legacy bullion median when that metal's carried rate has a verified legacy marker and lacks its own source observation. For fiat medians in a source-clocked generation, detection and current peg display use the same eligible set for the median, contributor count, and oldest clock. Each contributor is a distinct asset with an upstream quote within the session and freshness budget.

If a newer FX fixing or bullion median fails the closure checks, detection can use an eligible direct sample retained in the verified FX state. An omitted peg can also use its retained close when the current verified FX generation carries that peg's eligibility. A rejected replacement does not grant eligibility. The comparison uses the retained sample's USD value and original source clock.

If a legacy pending loses its primary quote in the same open legacy session, an independent secondary quote can confirm it against a matching usable legacy reference or the stored benchmark when the refresh supplies no reference evidence. Modern refusal still withholds confirmation. The D1 promotion guard aborts an incompatible legacy write of a clocked closure pending and preserves the pending for a compatible writer.

With only a dated daily FX fixing, current peg display remains stale. Detection may use the fixing in an open session when both clocks meet the admission and repricing gates and the absolute move exceeds the applicable fixing-age band. Smaller moves remain `stale-reference`. Frankfurter age counts TARGET business days, and the dated secondary feed counts weekdays. The third age column applies from three days onward.

The release calibration uses the nearest-rank 99.5th percentile of absolute USD-per-unit changes over one, two and three business-day intervals in the ten years before April 1, 2024. With fewer than 2,000 moves at a horizon, use 500 bps. Closure calibration uses the maximum absolute close-to-reopen log move plus 25%, estimated from the last fixing before and first after the closure. This includes trading on either side of the closure. The ordinary and extended samples have two and three to four intervening calendar days respectively, including Saturday and Sunday. Fewer than 300 closures in a class yields 2,500 bps. Both calibrations round up to 25 bps. The closure series starts in January 1999 and ends before April 1, 2024. Bullion calibration removes weekend carries and comparisons across the 2015 source break. Secondary FX history starts on March 2, 2024, so those currencies use the fallback. [Frankfurter](https://frankfurter.dev/v1/) · [Gold and silver history](https://www.goldprice.com/gold-price-history) · [Secondary FX history](https://registry.npmjs.org/@fawazahmed0%2Fcurrency-api)

The closure columns apply to corroborated benchmark moves with an independent cohort. Sub-day closures and missing cohorts use 2,500 bps. The daily table is active for supported FX currencies. The bullion daily values are calibration context.

| Calibration unit | 1 day (bps) | 2 days | 3+ days | Weekend | Extended |
| --- | ---: | ---: | ---: | ---: | ---: |
| EUR | 200 | 275 | 300 | 300 | 2,500 |
| GBP | 250 | 325 | 450 | 500 | 2,500 |
| CHF | 200 | 275 | 350 | 425 | 2,500 |
| BRL | 375 | 500 | 600 | 1850 | 2,500 |
| JPY | 250 | 325 | 375 | 550 | 2,500 |
| KRW | 225 | 275 | 300 | 750 | 2,500 |
| IDR | 200 | 300 | 375 | 1100 | 2,500 |
| INR | 125 | 175 | 200 | 400 | 2,500 |
| MYR | 200 | 275 | 300 | 325 | 2,500 |
| SGD | 125 | 175 | 200 | 275 | 2,500 |
| HKD | 25 | 50 | 50 | 200 | 2,500 |
| TRY | 550 | 825 | 1150 | 1650 | 2,500 |
| AUD | 250 | 325 | 375 | 525 | 2,500 |
| ZAR | 350 | 500 | 550 | 675 | 2,500 |
| CAD | 175 | 250 | 275 | 425 | 2,500 |
| CNY | 125 | 175 | 175 | 225 | 2,500 |
| PHP | 125 | 150 | 200 | 800 | 2,500 |
| MXN | 325 | 450 | 500 | 975 | 2,500 |
| CZK | 225 | 325 | 350 | 400 | 2,500 |
| PLN | 225 | 350 | 425 | 600 | 2,500 |
| Gold | 325 | 475 | 550 | 1200 | 2,500 |
| Silver | 700 | 1025 | 1225 | 2450 | 2,500 |
| Other supported FX units | 500 | 500 | 500 | 2500 | 2,500 |

## Stage 1 -- Detection

### Per-Asset Processing

Validation gates (skip if any fail):

- Must be in `PSI_ELIGIBLE_STABLECOINS`
- Not a NAV token (`meta.flags.navToken`)
- Price valid: observed, finite and > 0
- Supply >= $1M (via `getCirculatingRawOrNull()`) for live event recording. Observed sub-floor supply, including zero, closes existing rows as `coverage-lost-supply` with `recovery_price = NULL`; unavailable supply keeps the lifecycle open and records blind coverage
- Peg reference valid: finite and > 0
- Non-USD fiat peg references use the live FX rate whenever it is available; a fiat peer median is only a fallback and needs at least 3 live contributors. Capital-controlled fiat pegs (`ARS`, `NGN`) remain benchmarked against official central-bank FX rates rather than parallel or crypto-dollar rates; parallel-market spread disclosures live in `OFFICIAL_FX_PARALLEL_MARKET_DISCLOSURES` (`shared/lib/peg-taxonomy.ts`; public UI surfacing of those disclosures and ADR-3 Target 4 copy in `src/app/methodology/` await Operator copy approval / the post-firewall UI pass). Commodity references may use a peer median only once at least 3 live same-metal contributors are admitted, otherwise they use a direct spot rate when available and fail closed without one. A 1- or 2-coin gold/silver median never anchors deviation
- FX and bullion lifecycle decisions follow [reference admission and calibration](#reference-admission-and-calibration). A held quote supplies no onset, peak, direction or recovery update. Candidate and open-event canaries can exempt a matching scheduled hold during its evidence budget. A candidate already stalled, or an event already blind at closure onset, remains actionable.
- Floating `VAR`/`OTHER` pegs have no authoritative reference — their peer median is another coin's level, not a peg — so signal derivation fails closed and they cannot open or mutate live depeg state
- Supported non-USD fiat pegs with reliable CoinGecko native pairs also consult a fresh native-currency quote before mutating live state; a native quote inside the recovery band or pointing the other way vetoes the derived USD/FX onset for that cycle, while a threshold-crossing native quote can initiate a pending candidate when the primary USD-vs-reference path is still inside threshold
- Every live native-currency quote passes one plausibility bound against its own par (`classifyNativeQuoteImplausibility()` in `worker/src/lib/native-quote-plausibility.ts`, built on the primary price-validation reference band and `DEPEG_EXTREME_MOVE_BPS`). A quote outside that bound is withheld unless an independent source family (trusted DEX protocol groups in Stage 1, the normalized canonical family at confirmation) shows its own implausible move in the same direction. A withheld sample is unavailable evidence with a machine-readable reason: it cannot open a pending candidate, suppress the primary path, deepen a peak, or recover an event

Every completed run records a `depegObservation` census over the non-NAV PSI-eligible universe (eligible, observed, unavailable and below-floor counts with per-reason counts). The `depeg-observation-coverage` canary compares the latest census with the previous generation and degrades when unacknowledged unavailable assets increase (naming their reason deltas), so a peg-reference source losing authority, which skips each affected asset as `non-authoritative-reference`, reaches a machine-readable status cause instead of only a log line. A held stage (`depegObservation: null` plus `depegObservationUnavailableReason`) is named; a missing census is a failed read, not healthy coverage.

The two operator observation-completeness canaries grade unacknowledged gaps and retain the raw census counts. The census `unavailableAssets` list names every gap class (`invalid-reference`, `native-quote-unavailable`, `primary-unusable`, `asset-absent` and the rest), `primary-unusable` first, capped at 64 IDs with `unavailableIdsTruncated`. Only `primary-unusable` IDs can be acknowledged, through reviewed nominal-reference evidence, a valid source calendar at the census clock (including its post-closure wait), or a valid price-gap review at the canary clock; every other listed ID is reported in `actionableUnavailableIds`. Every ID must be distinct, no reason may list more IDs than the census counted for it, and the `primary-unusable` IDs must match that reason's count; a truncated list stays complete only when it reaches past the `primary-unusable` block. Missing, malformed, size-guard-dropped or truncated-inside-the-block IDs leave the full `primary-unusable` cohort actionable (legacy censuses that listed only `primary-unusable` read unchanged). `reference-market-closed` gaps are acknowledged by count only when the census clock is inside a metal-market closure, and are then never listed as actionable. The Telegram Mini App peg badge reads only the `primary-unusable` identities.

Both canaries validate totals before grading gaps. Observed, unavailable and below-floor counts must sum to the eligible count, and known reason counts may not exceed the raw unavailable count. An invalid current census fails the measurement with `depeg-observation-census-invalid` in the pricing canary or `depeg-census-invalid` in the detection canary. An invalid previous census leaves the baseline unavailable. For consecutive losses, the detection canary selects the newest completed run with a strictly earlier start timestamp and requires its census to be valid.

A dated `no-parity-quote-by-design` review acknowledges Solayer sUSD's `primary-unusable` gap only when that census records a positive, upstream-clocked `protocol-redeem` valuation that fails `isParityPrice`. Legacy censuses and gaps without this source fact remain actionable. The acknowledgement grades operator completeness only. The valuation remains published, and peg detection, events, and DEWS continue to use their existing admission rules.

Primary-price trust gates:

- `authoritative`: fresh observed `single-source` with exactly one policy-admitted authoritative source, or `high` with at least two authoritative sources or one upstream-capable authoritative source (`classifyPrimaryDepegTrust()` in `worker/src/lib/depeg-trust-policy.ts`)
- `confirm_required`: cached, fallback, low-confidence (including display quotes published via `pricePublicationReason: "open-confirmed-depeg-continuity"`), stale, or otherwise source-policy-ineligible primary prices. Continuity display quotes require an already open confirmed `depeg_events` row (`depeg_pending` does not qualify) and cannot open, close, deepen peaks, flip direction, extend trusted coverage, or confirm pending rows
- `unusable`: invalid/missing/non-finite price, or a non-observed price (`priceObservedAtMode: "nominal_reference"`, an unsupported mode, or any `protocol-par` source component). Since pricing v6.38 the nominal par routes publish par this way whenever no trusted market quote is admitted, so par can neither open, confirm nor recover an event; an open row stays open (tracked coins are never orphan-closed) until observed price evidence decides it, while a trusted market discount on those assets is evaluated like any other primary price

Stage 1 treats a last trade with an explicitly unknown market clock as unavailable primary evidence. Successive polls of a standalone Kraken display price supply zero qualifying observations for pending persistence.

When a promoted DEX protocol or aggregate contributes to the primary price, the oldest agreeing observation dates the price even under `local_fetch`. A later poll, FX update or change of venue cannot use the same or an older clock to advance recovery, change the peak or extend trusted coverage. Cached primary replays and explicitly missing, invalid, future or stale DEX clocks supply no new primary evidence. Legacy prices with both observation fields absent retain run ordering. A local clock confers no upstream trust for reference admission, sustained single-source recovery or escalation.

A fresh independent contradiction can still clear recovery during primary replay. Pending confirmation uses the retained quote clock to compare the sample with the latest pending observation. Stage 2 can evaluate the sample Stage 1 just stored. An older consensus cannot promote the incident, deepen its peak or cancel it.

Before those gates are applied, `priceSource` and `agreeSources` are normalized through the pricing-source registry. Composite labels are expanded into their component source keys, unknown sources do not become pool-challenge eligible by accident, and each known key resolves to its registered `depegSourceFamily`. CoinGecko variants, DefiLlama list/detail/contract variants, and CoinMarketCap-style list aggregators are therefore not counted as independent hard corroboration just because their labels differ; promoted DEX protocol lanes and hard market/oracle/protocol sources keep provider- or protocol-specific families.

Deviation calculation:

```
rawBps = ((price / pegRef) - 1) * 10000
bps = Math.round(rawBps) // persisted and displayed value
direction = rawBps >= 0 ? "above" : "below"
```

Threshold decisions use `abs(rawBps)` so a value that merely rounds to the boundary cannot open or confirm an event.

### Three State Paths

**Path A -- Deviation beyond the trigger threshold AND event already open**

- If a fresh native-currency quote is inside the recovery band, route the row through the recovery confirmation path rather than closing immediately
- If threshold-crossing USD-primary and native quotes conflict: suppress mutation and keep the lifecycle open
- An admitted native-domain quote can drive that row's direction replacement. For USD-domain rows, replacement requires authoritative primary input or trusted aggregate DEX corroboration from at least 2 protocol groups; close the old row and queue the replacement
- Otherwise, <!-- GENERATED-START: depeg-confirm-required-direction -->`confirm_required` direction changes keep the old-direction lifecycle open<!-- GENERATED-END: depeg-confirm-required-direction --> and log a warning
- Same direction: mark as legitimately open (add to `seen` set); update peak only when the primary input is authoritative or a corroborated trusted DEX row corroborates the move
- For a live event opened in the native quote domain (`peg_reference = 1` on a non-USD peg), update the peak only from a same-direction native quote; never write the USD primary price into that row
- Same-direction DEX disagreement is now advisory only: detection logs the mismatch but does **not** auto-close the event from that contradiction alone

## Long-Running Re-Escalation

Open incidents older than 30 days (`DEPEG_LONG_RUNNING_AGE_SEC`) classify into the `long_running` display bucket unless a confirmed re-escalation promotes them back into `Recent` (`Escalating`) for 7 days (`DEPEG_REESCALATION_WINDOW_SEC`). Re-escalation state lives on `depeg_events` (`peak_escalated_at`, `peak_escalation_anchor_bps`, `peak_escalation_candidate_at`, `peak_escalation_candidate_seen_at`, migration `0323_depeg_event_peak_escalation.sql`) and is evaluated through a dedicated `update-escalation` command in `worker/src/cron/depeg-detection/escalation.ts`, completely decoupled from `update-peak` and duplicate repair (`repair.ts`):

- **Day-30 gate & fresh-incident reset:** Re-escalation never arms or fires while canonical incident age is `<= 30d`, and seeding/advancing requires the admitted observation clock itself to be strictly past `incidentStartedAt + 30d`. A fresh pre-Day-30 clock clears an armed candidate; a replayed one (at or before the recorded trusted clock) is a no-op like any other replay (v6.57). If DDR later assigns a reopened row to a fresh `<= 30d` incident, hydration detects the fresh onset and resets all four columns to `NULL`. When enriched metadata hydration falls back to the base open-event query, detection preserves stored anchor and confirmed escalation, clears transient candidate clocks on newer observations, and defers seeding, arming, confirmation, and unverified duplicate repair until metadata hydration succeeds.
- **Trusted same-direction observation & deadband seeding:** USD-domain events require an authoritative primary quote with an admitted `quoteObservedAt` timestamp (never a `now` fallback, DEX-only, `confirm_required`, peer-relative, or closed-session reading, and never contradicted by an at-par native quote). Native-domain events require a fresh admitted same-direction native quote. On the first qualifying post-Day-30 observation (including same-direction deadband readings between the recovery band and opening threshold), `peak_escalation_anchor_bps` seeds at `max(|bps|, pegThreshold)` and keeps both candidate clocks `NULL`. Stored or carried anchors below `pegThreshold` are rejected and reseeded rather than lowering the target.
- **Two-sample confirmation & continuity:** Once seeded, target magnitude is `anchor + clamp(250, 1500, round(anchor * 25%))` (capping the step at `1500 bps` keeps downside anchors under `8500 bps` reachable below `10000 bps`). The first qualifying observation at or above target arms `peak_escalation_candidate_at = observedAt` and `peak_escalation_candidate_seen_at = observedAt`. Each consecutive distinct qualifying observation within the 20-minute continuity budget (`DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC`, requiring gap-free `trusted-off-peg` prior coverage, no active reference hold, and exact `priorLastTrusted === peak_escalation_candidate_seen_at`) either advances `peak_escalation_candidate_seen_at = observedAt` while keeping `peak_escalation_candidate_at` anchored when `observedAt < candidate_at + 15m`, or confirms `peak_escalated_at = observedAt` once `observedAt >= candidate_at + 15m` (`DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC`), ratcheting `peak_escalation_anchor_bps` upward only (`max(anchor, |bps|)`) and clearing both candidate clocks. Re-evaluating an unchanged observation clock is a no-op. Any intervening escalation-ineligible tick (non-authoritative, missing clock, closed session, peer move, native veto, deadband/recovery, or below-target reversion) clears both candidate clocks immediately, and any gap exceeding 20 minutes or unaccounted coverage advance (`priorLastTrusted !== peak_escalation_candidate_seen_at`, e.g. from a rolled-back writer) restarts the candidate window rather than confirming across it.
- **Reopen & family carry-forward:** Open-event hydration, pending promotion (`confirm-pending-depegs.ts` fail-open wrapper), analytics sidecar derivation (`worker/src/lib/peg-analytics.ts`), and OG briefing (`worker/src/api/og-depeg.ts`) share indexed lookup helpers (`worker/src/lib/depeg-escalation-metadata.ts`) that resolve canonical onset and the maximum clean `peak_escalation_anchor_bps` / `peak_escalated_at` across linked active DDR incident families (including superseded aliases) and eligible non-disputed `<= 6h` same-direction predecessors. Inheritance is withheld whenever a sealed DDR prediction triggers a regime-escalation split (`>= 1000 bps` and `>= 4x` lock-time peak) or has indeterminate/unreadable frozen peak evidence.

**Path B -- Deviation beyond the trigger threshold AND no event open**

- If the peg reference is a thin non-USD fiat peer median without live FX: skip live-state mutation for this cycle
- If a supported native-currency quote is inside the recovery band or shows the opposite side of the peg: suppress the new event for this cycle
- If the primary USD-vs-reference deviation is inside threshold but a fresh supported native-currency quote crosses threshold, store that quote against a `1.0` peg reference in `depeg_pending`
- Every remaining onset is inserted or refreshed in `depeg_pending` with `reason = "confirmation-window"`. Large-cap, low-confidence, extreme-move, and native-origin flags are appended when applicable; none bypass the 15-minute window.
- Corroborated trusted DEX recovery can still suppress a new candidate before the pending write.

Whenever a row is written to `depeg_pending`, the worker now upserts directional state instead of treating the table as write-once:

- same direction with no more than 1200 seconds since the prior qualifying observation: preserve `first_seen_*`, refresh `last_seen_*`, and update `peak_seen_*` when the move worsens
- same direction after a gap greater than 1200 seconds: reset first/last/peak fields to the new observation; the blind interval cannot count toward confirmation
- opposite direction: reset the row as a new incident instead of preserving stale first-seen direction metadata

The 1200-second continuity tolerance allows ordinary producer jitter beyond the 900-second schedule but remains below two intervals. A missed run must reset onset: a blind interval cannot prove persistence.

Detection persistence commits all mutations for one stablecoin as one ordered atomic transition, then proceeds to the next asset.

**Path C -- Deviation inside the trigger threshold AND event open**

- If a supported CoinGecko native-currency quote still shows the same-direction depeg: keep the event open and ignore the derived recovery
- If a fresh trusted aggregate DEX row still crosses the depeg threshold in the existing event direction, with at least 2 protocol-level DEX groups corroborating that direction: keep the event open and ignore the primary recovery print
- Qualifying pool challengers veto primary recovery when either one same-direction pool has at least $5M TVL, or at least 2 independent protocol/source-family groups match or outnumber groups corroborating recovery. The single-high-TVL recovery veto is independent of that group vote; only the ordinary group-based path rejects a diverging minority.
- V2 challenger payloads retain original pool-price observation clocks separately from source/publication clocks and immutable membership. Their TVL evidence and source family follow the price observation, bounded by retained pool TVL; unrelated inventory cannot trigger a high-TVL veto. Legacy snapshots retain their historical clock limitations. Only diverging/corroborating group counts and the high-TVL veto are derived; no positive recovery price is computed. Ambiguous primary recovery still requires the fresh trusted aggregate DEX lane; retaining quote provenance does not activate a new recovery policy.
- A qualifying recovery must be at or inside 50% of the trigger threshold: 50 bps for USD pegs and 75 bps for non-USD pegs. The first qualifying observation sets both recovery timestamps; each consecutive qualifying observation refreshes `recovery_last_seen_at`. The row closes only after total recovery age reaches 15 minutes and the gap from the prior qualified observation is no more than 1200 seconds.
- A later qualifying recovery after a gap greater than 1200 seconds resets both recovery timestamps to the new observation. Missing data leaves the event open, but the missing interval never proves recovery.
- A reading between the recovery and trigger thresholds is a deadband: keep the event open and clear any partial recovery timer.
- Native-domain rows recover only with a qualifying native quote, persisted with `close_reason = 'recovered-native'`. Missing native evidence keeps the lifecycle open even if USD primary or DEX prices suggest recovery.
- USD-domain rows can recover from qualifying native evidence alone, but close as `recovered-native` with `recovery_price = NULL`: a native quote is not a USD recovery price. `recovered-primary` always requires the primary signal itself to be inside the recovery band as well as meeting its trust gate; native-only recovery does not override the existing USD-domain DEX or pool vetoes.
- Authoritative or fresh multi-source primary recovery can advance the timer. Ambiguous primary recovery requires a trusted aggregate DEX row, at least 2 corroborating DEX protocol groups, and no qualifying pool veto.
- Any renewed same-direction depeg or contradictory trusted evidence clears the partial recovery timer.
- Sustained single-source recovery: a USD-domain row whose primary is fresh, upstream-dated and `confirm_required` (a non-cached `single-source` or `high` quote that cannot be depeg-authoritative, for example CoinGecko alone) advances the same recovery timer when it sits inside the recovery band and nothing contradicts it: no fresh trusted DEX price outside the recovery band, no liquid DEX row (at the depeg TVL floor) that is stale or not affirmative, no DEX recovery challenge, no pool veto, and no admitted native quote outside the band. The row closes as `recovered-primary` only after 24 continuous hours (`DEPEG_SUSTAINED_PRIMARY_RECOVERY_SEC`), instead of 15 minutes for trusted evidence. Events opened on pool or temporal confirmation therefore no longer stay open forever once their own price source shows sustained recovery; a reference-market hold pauses and resets the timer. The timer is shared, so trusted recovery evidence arriving once it has run 15 minutes closes the row at once. `ended_at` is the close time, so a sustained close's duration includes up to 24 hours already back inside the band.

## Stage 2 -- Confirmation

Pending confirmation rechecks the original evidence basis and current admission. A directly traded native quote can initiate a candidate during a hold. Promotion then needs independent corroboration in the relevant unit. The pending dead band lies between the event and recovery thresholds. Pool voting uses the pool's original observation clock, with mirrors and overlapping venues excluded. Recoveries can use continuous eligible primary observations or independently timed DEX evidence. Store an observation's own reference at a measured peak or recovery.

Processes all rows in `depeg_pending`. Every live onset, including small-cap, multi-source, native-origin, and extreme candidates, enters this stage.

### Per-Record Processing

Guards (delete pending + skip):

1. Invalid `peg_reference` (<= 0)
2. Open event already exists for this coin (another path created it)

Recovery checks run before the age gate. A fresh native quote strictly inside the full trigger threshold clears pending as `recovered`; authoritative primary recovery does likewise unless native evidence still confirms the pending direction. Ambiguous primary prices alone cannot clear a row. Native recovery evidence does not let a native-origin quote confirm its own promotion.

Native-origin candidates keep their native quote as the event-price domain, but that quote cannot confirm itself. At confirmation time, Pharos normalizes the fresh canonical USD price through the authoritative FX reference and admits only source families outside CoinGecko. One such independent canonical family must agree with the native-domain direction and full threshold before promotion; an at-peg or opposite-direction normalized canonical reading rejects the candidate after the temporal window. Missing, stale, fallback, cached, or CoinGecko-only canonical evidence leaves the row pending rather than promoting it.

A native quote, or a stored native-origin sample, that fails the same plausibility bound is recorded as unavailable evidence (`native:<currency>:<reason>`). It cannot confirm, oppose, promote, deepen or recover a candidate, and it suppresses this row's native confirmation read instead of opening a replacement fetch. An implausible stored sample cannot be closed as recovered from canonical pricing; an independent family must show its own implausible move in the same direction before an extreme native sample can stand.

Confirmation uses the detector’s monitoring registry, including historical UST and IRON. An unsupported or mismatched pending row can expire after the unavailable-reference window. For USD recovery, a legacy authoritative primary uses its quote update time when both observation clock fields are absent. An explicit clock verdict governs ordering when supplied.

The 15-minute wait and dynamic expiry start at the detection run that first saw the continuous episode. For upstream-dated prices and promoted DEX consensus, the original quote time also governs ordering and persistence. A repeated quote cannot advance the episode. Pending first, latest and peak deviations are stored in whole basis points. Original price/reference pairs resolve peaks that round to the same value.

If the primary disappears in an open session, confirmation can pair an eligible independent USD secondary quote with the selected reference at the secondary quote's own observation time. The pending episode must still meet the temporal requirement.

Age checks:

- If age < 15 minutes: skip (wait for next cycle)
- If age is past the 45-minute base expiry, delete only when the dynamic final limit is also exceeded. The limit extends to 135 minutes when the current authoritative primary still points in the pending direction or confirmation sources are unavailable/circuit-open, and to 180 minutes for extreme-move pending rows.

### Secondary Source Checks

**Off-chain check:**

- Preferred path for supported non-USD fiat pegs: use a fresh CoinGecko native-currency quote (for example `BRZ/BRL` or `EURC/EUR`) and compare that quote to the native `1.0` peg
- A candidate initiated by that native quote additionally requires a fresh canonical USD price from at least one non-CoinGecko source family, normalized through the authoritative FX reference, to cross the full native-domain threshold in the same direction. Repeated CoinGecko native observations provide temporal persistence only, not independent source confirmation.
- Default path: CoinGecko can confirm a primary that does not already contain the CoinGecko source family. A CoinGecko-family primary gets no off-chain confirmer because DefiLlama's `coingecko:{id}` price is a CoinGecko mirror, not an independent observation.
- CoinGecko confirmation uses `/simple/price` with `precision=full` and `include_last_updated_at=true`. Missing, stale, or future-dated observations are ignored, and non-OK response bodies are canceled before later confirmation fetches.
- Recompute the peg reference through the Stage 1 authority gate. In the same open session, a legacy pending can reuse its stored reference when replacement evidence is wholly absent. A median consisting solely of the pending asset supplies no replacement. An explicit modern rejection withholds the reference.
- XAGm secondary measurements require an entitlement matched to their own quote clock in both legacy and clocked FX modes.
- Counts as confirmation only when deviation reaches the full trigger threshold and points in the same direction as the pending incident
- Non-fatal: if fetch fails, the off-chain agreement remains `null`
- Canonical persisted keys are `temporal:15m`, `coingecko-confirm`, or `native:<peg>`.

**CEX ticker check:**

- Fetches the active configured Binance market batch (currently `USDTUSD` and `USDCUSD`) as an additional secondary confirmation source, then looks up the pending coin by symbol
- Only attempted for symbols present in the configured Binance market set
- Binance and CoinGecko confirmation exclude source families used by the current primary or retained in the pending episode. A receipt can still identify the onset venue after a legacy writer refreshes the latest quote. Binance needs source keys that match the onset to confirm or deepen the peak. Pending episodes without those keys need other qualifying evidence for promotion.
- If an admitted observation ties the stored peak at the exact same price and in the same quote domain, its paired reference can complete a legacy peak. A different price cannot backfill that pair.
- Counts as confirmation only when deviation reaches the full trigger threshold and points in the same direction as the pending incident
- Non-fatal: if the Binance fetch fails, the CEX agreement remains `null`

**DEX check:**

- Read from `dex_prices` table (same data as Stage 1)
- Both original aggregate and publication ages must be strictly below the 75-minute hourly-producer window, with aggregate source TVL >= $1M
- Aggregate DEX confirmation now also requires at least `DEPEG_DEX_PROTOCOL_CORROBORATION_MIN` independent protocol groups from fresh per-source `price_sources_json`; one protocol cannot promote, recover, or decisively contradict a pending row by itself
- Aggregate, protocol and individual pool votes exclude known pool or venue identities shared with the current primary or retained pending observations.
- Counts as confirmation only when deviation reaches the full trigger threshold and points in the same direction as the pending incident
- Persisted confirmation keys use `dex:<protocol>`.

**Pool challenger check:**

- Loads qualifying individual DEX pool challengers from the published challenger snapshot tables via `loadDexPoolChallengers(...)`
- Uses the same freshness / minimum-TVL guardrail family as the depeg helper layer
- Shared pool or conversion identities link challengers into one group. The newest eligible quote represents the group, with bounded TVL breaking clock ties. Confirmation, price hardening and the rollback-readable projections all use this rule. A disjoint group contributes independently.
- Counts as confirmation only when **at least two distinct protocol/source-family groups** reach the full trigger threshold in the same direction, **or** a single qualifying pool with `>= $5M` TVL does so, and the confirming groups are at least as numerous as the groups contradicting the pending direction (opposite-direction or back inside the bar). Multiple same-protocol pools from the same source family count as one group.
- The single-high-TVL exception replaces only the two-group minimum, never the opposing-group vote: one confirming group can be unopposed or tied with one opposing group, but cannot confirm against two opposing groups.
- Missing challenger tables or incomplete snapshots can fall back to the TVL-bounded challenger projection, top pools, or protocol sources. The writer excludes duplicate votes, quotes with explicitly incomplete ancestry and quotes that share inputs with a configured primary route from these voting fields. Display readers still surface the pool and protocol prices.
- Persisted confirmation keys use `pool:<protocol>:<sourceFamily>`.

### Decision Matrix

| Temporal persistence | Source confirmation | Contradiction | Action |
|----------------------|---------------------|---------------|--------|
| Less than 15 minutes | any | no terminal guard or recovery | Keep pending |
| Full 15 minutes beyond the trigger threshold | fresh primary cluster spanning at least 2 independent families | none decisive | PROMOTE |
| Full 15 minutes beyond the trigger threshold | independent CoinGecko, CEX, corroborated aggregate DEX, or qualifying pool evidence | none decisive | PROMOTE |
| Full 15 minutes beyond the trigger threshold | native-origin candidate plus a fresh non-CoinGecko canonical USD family normalized through authoritative FX, both beyond threshold in the same direction | none decisive | PROMOTE |
| Full 15 minutes beyond the trigger threshold | native-origin candidate only | normalized independent canonical price is at peg or points in the opposite direction | REJECT |
| Full 15 minutes | only soft off-chain evidence on a `low-confidence` row | none | Keep pending; require CEX, aggregate DEX, or pool confirmation |
| Full 24 hours continuously at `>=200 bps` USD / `>=300 bps` non-USD | fresh upstream-dated `single-source` primary on a `$1M–$500M` USD-domain coin | none (vetoed by any fresh, clocked, non-dust `$50K+` on-chain DEX pool inside threshold or opposite direction; blocked fail-closed per ADR-28 if any known `>=$50K` DEX pool/row/challenger snapshot is stale, clockless, incomplete, or malformed, or on any opposing secondary source) | PROMOTE (`temporal:24h+sustained-single-source`, low severity weight, blind coverage) |
| At least 15 minutes | any | decisive opposing evidence with no same-direction rescue | REJECT under the safeguards below |
| any | none | none | Keep pending until dynamic expiry, then expire or record `unconfirmed-severe` |

**Primary-still-depegged safeguard:** the REJECT rows above assume the refreshed authoritative primary price no longer shows the pending direction. When it still does (`primarySameDirectionDepegged`), a single opposing secondary source cannot reject the row -- rejection then requires at least two independent hard-opposing sources (reason `two-hard-opposing-sources:...`); otherwise one opposing source suffices (reason `secondary-evidence-opposes`).

The event can start at the episode’s first quote clock when that clock follows the previous live episode’s end and falls inside the session that admitted the pending. Live recoveries also establish this boundary for events originally opened by backfill. The onset receipt selects the calendar used at admission. A legacy reopening with a quote from the closure starts the event at discovery. Quote clocks still determine temporal ordering. Promotion records the active direction, the paired onset price and reference, confirmation sources beginning with `temporal:15m`, and the worst trusted same-direction price and reference pair. The event, outcome and pending deletion commit atomically.

Native-currency confirmers on USD-origin candidates normalize their price by multiplying the native quote (reference 1) by the candidate's admitted USD peg reference before peak selection; native-origin candidates retain native prices and reference 1. Pool peak candidates are exposed and consumed only when the pool confirmation policy accepts them, so rejected minority pools cannot deepen a primary-led promotion or supply uncredited event peaks.

Pending rows that pass the 45-minute base expiry but still have same-direction primary evidence, unavailable sources, or open confirmation circuits remain pending until their final dynamic limit. Eligible sustained single-source onset candidates (`$1M–$500M`, fresh upstream-dated `single-source` primary, continuous `>=200 bps` USD / `>=300 bps` non-USD tracked via the `sustainedSingleSource` continuity receipt in `peer_basis_json`—resetting on any run below `200`/`300 bps`—with no opposing source, no fresh clocked `$50K+` at-par DEX pool veto, and no unreadable known `>=$50K` DEX evidence) retain their pending row through the 24-hour window (`DEPEG_SUSTAINED_SINGLE_SOURCE_ONSET_SEC + DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC`). The `depeg-pending` canary (`STATUS_DEPEG_DETECTION_THRESHOLDS.pendingSustainedSingleSourceMaxAgeSec`) applies this 24-hour ceiling strictly to rows carrying a fresh, continuous `sustainedSingleSource` receipt without relaxing the `135 min + interval` cap for normal rows. Rows that exceed their final limit are deleted with a recorded pending outcome; extreme-move expiries use `unconfirmed-severe` instead of the generic `expired` label.

## Event Lifecycle

```
Price crosses threshold
        |
        +-- Corroborated trusted DEX recovery --> suppress candidate
        |
        +-- Otherwise --> INSERT/UPDATE depeg_pending
                              |
                   remain beyond full threshold
                      for at least 15 minutes?
                              |
                   yes -------+------- no
                    |                  |
            source rule passes?      keep pending
                    |
             yes ---+--- no
              |          |
       PROMOTE to       keep pending, recover,
       depeg_events     reject, or expire

Low-confidence pending rows are stricter: off-chain agreement alone does not promote them; they need CEX, aggregate DEX, or pool-challenger confirmation.

While event is open:
  - Peak deviation updated if worse price seen
  - Direction change with authoritative, DEX-confirmed, or admitted native-domain input: close old, queue new pending candidate
  - USD-domain direction change with only `confirm_required` input: keep old-direction lifecycle open until authoritative or DEX-confirmed input arrives
  - Trusted DEX disagreement on the same side is logged, but does not by itself close the event
  - Price reaches the 50% recovery band: start or continue a 15-minute timer with admitted native recovery, authoritative primary recovery, or corroborated trusted aggregate DEX recovery without a qualifying pool veto. A fresh, upstream-dated `confirm_required` single-source primary with no contradicting DEX, pool or native evidence (a fresh trusted DEX price must also sit inside the band) instead runs a 24-hour timer and closes as `recovered-primary`.
  - Price returns to the deadband or depeg range: clear the recovery timer and keep the event open

Orphan cleanup:
  - At `MAX_OPEN_DEPEG_EVENTS = 200`, hold new admissions and continue existing lifecycle work
  - Open event for a coin no longer tracked by Pharos: close with `close_reason='orphan-tracking-removed'` and `recovery_price=NULL`
  - Open event for a tracked coin not observed in the current run: keep open to avoid false recoveries during upstream gaps
```

## API

### GET /api/depeg-events

The [public API guide](https://pharos.watch/api/) and `docs/api-reference.md#get-apidepeg-events`
own query parameters, pagination, response schemas and defaults. This endpoint
projects canonical public incidents; optional pending rows remain unconfirmed.

Malformed booleans, pagination values, and cursors return `400` before projection reads. Valid requests return `503` for unreadable (`incident-projection-read-failed`), malformed (`incident-projection-invalid`), or dangling-reference (`incident-projection-dangling-reference`) canonical projections; raw history is never substituted. A stored event whose direction, source or close reason cannot be classified returns `503` naming `invalid-direction`, `invalid-source`, or `invalid-close-reason` plus the offending `eventId` (`unreadable-row` for another refused row); no partial ledger is served. Admission checks every active incident's first/current source events and membership links, including single-event incidents, and every linked constituent event. A successful join that drops missing references is not an empty cohort. A genuinely empty cohort remains available.

Responses carry events, pagination/count precision and methodology provenance,
plus pending candidates only when requested. Unknown coverage remains explicit.

`total` counts all pageable public incident rows under the same stablecoin and active filters, including `disputed` and `false_positive` verdicts, not necessarily individual threshold crossings. Reviewed disputes stay listed with their archive badge; separate event statistics exclude `DISPUTED_AUDIT_VERDICTS`. The endpoint does not emit derived `counts`; clients sum `constituentEventCount` across the fully loaded incident history for threshold-crossing totals, excluding reviewed disputes.

Exact totals reuse one D1 summary (`cache['depeg-events:counts:v1']`) grouped by stablecoin and active/closed membership, rather than recounting the full provenance view for every page/filter. Its publication generation is the committed public membership: migration `0271` invalidates it atomically on event insertion/deletion, identity/stablecoin changes, active/closed transitions, and DDR incident/link changes that affect supersession. Peak observations and closed-to-closed timestamp corrections do not change counts. This covers live detection, pending confirmation, historical backfills/replays, audit deletion and DDR repairs without relying on the later `sync-stablecoins` completion clock. The summary stores every public membership row, including reviewed disputes. Verdict changes do not affect page membership or exact totals and need no count invalidation. The first exact read after invalidation rebuilds the grouped summary; cache population, filtered total and the page share one transactional D1 batch. Concurrent mutations cannot mix an older cached total with a newer page. `includeTotal=false` neither populates nor reads the summary and preserves observed lower-bound/cursor behavior. The summary is derived count data, never a freshness authority.

Each `pending` row's `expiresAt` is `firstSeenAt` plus the shared `getPendingExpiryLimitSec` limit for the published confirmation-family availability: base expiry when every category is available, extended expiry when any category is unavailable, and the severe limit for `extreme-move` candidates (see the timing table). This projection does not read the live primary quote; a same-direction primary may separately extend the confirmation cron's decision. The shared contract requires only `lastSeenAt >= firstSeenAt` and `expiresAt > firstSeenAt`; `lastSeenAt` may legitimately exceed the projected expiry.

When DDR links multiple rows into one incident, the public row uses the effective current fragment, selected by latest `current_started_at` then highest `current_event_id` across the canonical incident and its superseded aliases. It reports the canonical onset and total linked `constituentEventCount`. The first row supplies `startPrice`, `pegReference` and `onsetBasis` when its opening quote domain is known and matches the effective fragment's opening domain. Otherwise the three fields come from the effective fragment. Unprojected rows use `constituentEventCount = 1`.

For both fragments, a peer-relative opening uses USD. Otherwise the projection checks the provenance column, public JSON and legacy inference in that order. Inferring the first fragment's quote domain from a live opening with a unit reference requires a recognized peg type. The projected `onsetQuoteDomain` gives the display unit for the opening price and reference. The effective fragment retains its stored quote provenance. An unrecognized audit verdict in either provenance field or duplicate `auditVerdict` keys in public JSON disqualify a constituent from peak ranking and its severity from legacy onset admission.

A grouped incident reports the deepest discount or largest premium among its same-direction constituents with numeric stored deviations in the JavaScript safe integer range. It retains that peak when the effective fragment closes. The effective fragment supplies its own peak fields when it ties or is itself under a reviewed dispute. Otherwise the strongest constituent supplies the peak, its confidence tier and any validated reference or peer-relative evidence; a constituent that is itself under a reviewed dispute is never that strongest constituent (v6.54), so a family with one disputed fragment keeps its worst clean peak while its other reviewed-dispute treatment (PegScore ineligibility, empty admitted coverage, withheld analytic recovery, digest and social-briefing exclusion) is unchanged. Public provenance JSON takes precedence over the confidence column, as it does for individual events. Invalid constituent timestamps withhold that constituent’s peak receipt and admitted coverage evidence. A borrowed price requires a positive stored price and a validated peak quote domain or legacy quote provenance. For legacy peaks, the quote mode column and public provenance JSON take precedence over inference from the opening reference and a recognized peg type. An unreadable peg type leaves independently validated peak evidence available. The API publishes the deviation with a null price when the quote is malformed or its unit is uncertain. PegScore reads the event rows and resolver projection in one D1 batch. Legacy closure admission uses the onset fragment’s own peak to admit the opening and the effective fragment’s peak to admit its observations. The API carries both when they differ from their fallbacks, so the detail page applies the same rules to occupancy. Unreadable onset severity or a stored onset deviation outside the safe integer range withholds legacy onset admission and leaves admitted observations available. Severity and spread use the grouped peak and its confidence after admission.

Incident page synopses and search descriptions use `onsetBasis` for the opening comparison and `peakBasis` for the historical extreme. When `onsetQuoteFromLaterFragment` is present, they date the detector start and describe the peak separately. The page's record and summary label the price and its reference as later observations.

Public incident pages sort by effective `startedAt` descending, then numeric event `id` descending; offset selection, cursor comparisons/tokens, and the page's latest-event methodology `asOf` use that same projected onset rather than the current fragment's raw clock. Cursors use version 2; pre-cutover version-1 raw-onset tokens return `400` and callers must restart pagination. Canonical projection admission and event selection share one transactional D1 batch, together with count-summary population/read when requested. This also applies with `includeTotal=false`, so a pointer advance cannot mix an older projection with newer page membership or silently publish an unprojected fragment.

Rows may include a nullable `provenance` object with public replay/audit metadata (`sourceKind`, `replayRunId`, `replayVersion`, `sourcePriceProviders`, `quoteMode`, `pegReferenceSource`, `supplySource`, `confirmationPolicy`, `confirmationPointCount`, `confidenceTier`, `auditVerdict`, `pegScoreEligible`, `updatedAt`). Legacy rows return `provenance: null`.

A row whose coin is absent from the tracked catalog carries `retired: true`; such rows stay public history and are never filtered out. The tracked registry is the only authority, so the marker follows catalog membership rather than a stored list. Archive shards written before the marker existed gain it from the same check when read, without rewriting the captured shard bytes.

Cache: producer-backed profile (`s-maxage=300`, `max-age=60`, `stale-while-revalidate=300`). Freshness headers use the confirmed `sync-stablecoins` output timestamp with a 900s budget. Missing, unreadable, or invalid producer history returns `no-store` and unavailable freshness; event onset times are never a freshness fallback.

## Peg Stability Metrics (`peg-stability.ts`)

`computePegStability()` in `src/lib/peg-stability.ts` supports detail-history
streak/current-event metrics over full available history. It does not use
PegScore's four-year clamp; do not present its full-history occupancy/span as
the scored window.

The latest chronological terminal boundary, excluding reviewed-dispute verdicts
through the same `isPegScoreExcludedAuditVerdict` authority as Peg Score, is
classified with `classifyDepegClosure` before deriving recovery age.
`currentStreakDays` is available only for recovered
or legacy-recovered closures, including a genuine zero-day recovery; coverage loss,
superseded direction, removed tracking and unknown closure withhold it rather than
falling back to an older recovery. `latestClosure` preserves that distinction in
the view model. An open event remains a separate current-event state.

Detail history labels this duration **since last recorded recovery**, not an
uninterrupted at-peg streak. Both board `pegPct` and detail `recent90d.pegPct` are
visibly and accessibly qualified as record-derived occupancy estimates. The
recent window's `observedDays` is the calculation basis, not proof of continuous
observations; tracking closure can leave unobserved post-closure time. Specific
latest-closure disclosures require complete detail history. Compare's **Time at peg ·
up to 90d** row shows the same estimate with its floored basis (`Based on Nd`, `<1d`
for a positive sub-day basis), **Partial 90-day coverage** when `coverageLimited`, and
the caveat as its accessible description. These are presentation
qualifications only: the shared scorer, recent-stat calculations and numeric
producer contracts are unchanged.

## Peg Score (`peg-score.ts`)

PegScore uses recorded admitted intervals for incident duration and excludes scheduled blind time from the observed denominator. Legacy fallback can accept a confirmed in-session onset with unknown duration. Recent statistics require evidence in their own window. A point at the scoring boundary can establish an incident with zero elapsed duration. A valid declared hold matches the effective fragment’s last trusted observation and peak. The active penalty continues to use the incident’s grouped peak. The recorded detector onset remains visible alongside the first admissible observation.

The [public PegScore methodology](https://pharos.watch/methodology/#pegscore-dews-methodology)
owns the formula and components; `shared/lib/peg-score.ts` owns execution.
`derivePegAnalyticsSnapshot()` resolves tracking coverage through `coinTrackingStart()`
and passes its explicit scoring clock to `computePegScore()`. NAV admission stays
at that caller: NAV rows are omitted by default or included with a null PegScore.
Missing history without an anchor remains insufficient data, not a perfect score.
Detection contributes eligible episodes, observed price intervals and audit provenance:

- `false_positive` and `disputed` events are excluded. `no_data` remains eligible
  here but is excluded by DDR's separate policy. Unknown non-null verdicts fail
  closed; null legacy verdicts remain eligible. Low-confidence events retain
  occupancy impact with half-weight severity; the spread uses confidence-weighted
  mean and variance of below-peg peak deviations divided by the weight sum, so a
  half-weighted row keeps its observed peak instead of shrinking into artificial
  dispersion while premiums never dilute downside spread. Quality counters expose
  this. Safety Score’s exact replay retains the peak confidence and counts
  low-confidence scored peaks within each effective-fragment provenance class.
- `coinTrackingStart()` honors reviewed replay/continuous-live coverage first,
  otherwise launch date, then the earliest supply or durable valid-price anchor.
  Without these, the earliest event is the fallback; no anchor or events means NR.
  An assumed age anchor does not prove earlier incident-free coverage.
- Scoring uses the four-year clamp and requires seven known days after unknown
  event spans are removed. Fully blind occupancy is null, never 100% at peg.
- The 90-day companion starts at the later of its window boundary or tracking
  anchor and reports observed days, incidents, threshold crossings, peg percentage
  and coverage limitation under the same audit exclusions.
- The current-depeg penalty needs, beside an open event, either a trusted off-peg
  observation (no explicit gap and age ≤1200 s), a valid closed-market reference hold,
  or — when an open event is corroborated by a fresh, observed, non-cached, clocked
  live primary quote (`resolveAdmittedLiveBlindOpenDeviationBps()`, age ≤
  `DEPEG_PRIMARY_PRICE_MAX_AGE_SEC`, and not excluded by empty `admittedCoverage` or
  a fresh trusted at-par observation) remaining past the trigger threshold in the
  same direction as the event's direction and peak sign. Under that live-off-peg
  corroboration (which stays active even once a trusted off-peg print lands so
  trusted confirmation can never score above blind, `trusted <= blind`), the event's
  unrecovered open-session blind span (excluding confirmed `atParIntervals` and
  scheduled closures unless severe) counts as observed depeg duration instead of
  being excised into `unknownCoverageSeconds`, and its active penalty applies. During
  scheduled FX/metal closures (`held-closed-session` / `reference-market-closed`),
  pre-closure open events hold their blind-open corroboration and active penalty
  against the held closing reference so scores do not swing across weekends or
  holidays. When the live primary quote is stale, cached, clockless, back inside
  threshold, opposite direction, or unavailable, the blind open event stays
  fail-closed without penalty. Observed peaks count for severity/spread without
  current coverage; events promoted via `temporal:24h+sustained-single-source` receive
  low-confidence (`0.5x`) severity weight unless overridden by explicit provenance.
  Safety alone keeps the last penalty when unpriced (scoring the unpriced `lastPriced`
  window with the last admitted deviation so losing a price cannot raise the V9 input,
  `keptScore <= lastPricedScore`) until a trusted price returns; one in the deadband
  past par is blind and does not end it. A fresh legacy observation during a
  reference-market closure qualifies at the ±2,500 bps severe band. Recorded legacy
  severe off-peg intervals count as off-peg and observed time through the closure;
  blind spans do not. An admitted-coverage ledger, even empty, takes precedence.
- Since v6.49 `/api/peg-summary` publishes `pegScore`, `pegPct` and `recent90d`
  as null on a row with `currentPriceUnavailable: true` (no price row, a rejected
  price, or a nominal-only reference such as `protocol-par`), which names the reason,
  once the coin's daily price history (`supply_history.price`, observations only)
  holds no observed price on the current or previous UTC day: detection needs an
  observed price, so an event-free window without one is unobserved, not time at
  peg. A shorter miss keeps the score; a failed history read withholds it. Events,
  worst deviation, the active flag and tracking coverage stay published. The
  analytics producer keeps its event-derived values for Safety Score capture, which
  applies its own current-price admission.

## Edge Cases & Guardrails

| Scenario | Handling |
|----------|----------|
| Duplicate events | Unique index (`stablecoin_id`, `started_at`, `source`) + run-start repair; same-direction rows merge into the earliest verified-clean keeper (unverified rows deferred, disputed rows contribute nothing, superseded duplicate gaps not re-imported, compatible admitted ledgers merged without clearing the keeper hold), opposite-direction rows close older directions without absorbing opposite-sign peaks |
| NAV tokens | Skipped (expected to appreciate, depeg detection N/A) |
| Supply < $1M | Skipped for live event recording (prevents micro-cap noise); detail UI may still show current price deviation with an explicit coverage-limited note; existing USD rows close with `close_reason = 'coverage-lost-supply'` when the primary price is usable and observed supply is below the floor |
| Supply unavailable (absent/empty/invalid buckets) | No new event; an existing lifecycle stays open without peak/recovery progress, records blind price coverage, and emits a per-asset warning |
| Missing/invalid prices | Multiple null/NaN/<= 0 checks |
| Peg reference validation | Must be finite and > 0 |
| DEX freshness | Affirmative aggregate evidence requires original and publication ages < 75 min; conservative vetoes retain their separate publication-age gates |
| Orphaned events | Closed with `close_reason = 'orphan-tracking-removed'` and `recovery_price = NULL` when coin drops off tracking |
| Non-USD threshold | 150bps accounts for FX noise and thin liquidity |
| Implausible native-currency quote | Withheld as unavailable evidence (`native-quote-above-peg-reference-band`, `native-quote-extreme-move`, or `native-quote-invalid`); an independent family must show its own implausible move in the same direction to admit it. It never opens, confirms, deepens or recovers an event |

### Trusted-price coverage and unresolved legacy spans (6.31)

Migration `0255_depeg_trusted_price_coverage.sql` adds nullable columns only; it records no historical observations. Detection persists trusted off-peg `intervals`, known `atParIntervals`, the latest trusted price clock, and `lastObservationKind` (`trusted-off-peg`, `trusted-at-par`, or `blind`). A trusted at-par observation advances the trusted clock but breaks off-peg continuity; `gapStartedAt` therefore marks a break in off-peg continuity, not necessarily blind time. Missing/unusable prices, unavailable supply/reference context, omitted assets, and gaps over 1200 seconds break observation continuity. State transitions and resumption start zero-length endpoints; only subsequent continuous observations in the same trusted state extend their intervals. Pending promotion starts evidence at confirmation, not inside unrecorded pending history. Malformed stored coverage warns with the row ID and becomes unknown; producer writes remain strictly validated. Unchanged omitted-asset blind coverage does not trigger another UPDATE.

For pre-migration **open** events, the entire uninstrumented span is explicitly unknown. The first post-migration trusted observation does not backfill the preceding span. Closed legacy and historical replay rows retain their recorded episode durations; their internal price-gap boundaries remain unreconstructable. Instrumented rows retain coverage intervals when closed. Recovery time bounded by consecutive trusted at-par endpoints is known at-par time; unrecorded transition/recovery spans remain unknown rather than automatically off peg.

The single `mergeDepegSeconds` authority counts recorded off-peg intervals only. The complement of both off-peg and at-par intervals inside each scored event is `unknownCoverageSeconds`; overlapping unknown spans merge and trusted intervals from another row take precedence. Unknown time is excluded from both off-peg time and the occupancy denominator, including recent 90-day statistics, and from duration severity. It is neither zero deviation nor verified at-peg time. `pegPct` is nullable when the known denominator is empty; `pegScore` is NR when fewer than seven known days remain. Public event `priceCoverage` and summary `unknownCoverageSeconds` expose this distinction, and exact Safety Score peg provenance retains it.
