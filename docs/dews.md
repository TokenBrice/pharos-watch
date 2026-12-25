# Depeg Early Warning Score (DEWS)

> **Agent navigation** — Start with [Score Formula](#score-formula) and [Threat Bands](#threat-bands). Grep the matching heading for Sub-Signals & Weights · Sub-Signal Details · Edge Cases · Data Pipeline · API Endpoint · Frontend Integration instead of reading wholesale.

Per-coin, forward-looking stress score (0-100) for depeg stress. It is not a calibrated probability. Computed every 30 minutes from 8 sub-signals.

## Methodology Versioning

DEWS shares its methodology versioning with the Depeg Tracker pipeline. Both resolve their published version and changelog through `shared/lib/methodology-versions/registry.ts`.

- **Current methodology version:** <!-- GENERATED-START: methodology-version-depeg-dews -->`v6.63`<!-- GENERATED-END: methodology-version-depeg-dews -->
- **Public changelog page:** `/methodology/depeg-changelog/`
- **Canonical constants:** `shared/lib/methodology-versions/constants.ts`

Each API response includes the shared `methodology` envelope with `version`, `versionLabel`, `currentVersion`, `currentVersionLabel`, `changelogPath`, `asOf`, and `isCurrent` fields.

Release history is published in the [shared Depeg/DEWS changelog](https://pharos.watch/methodology/depeg-changelog/), not repeated here.

**Replay prerequisites:** a DEWS admission change ships only with an owner-approved production-history replay (fixed-clock admission and band comparison), fresh admitted producer observations and production resource evidence. A version or a passing replay does not prove production health; per-version status is in the [shared Depeg/DEWS changelog](https://pharos.watch/methodology/depeg-changelog/).

---

## Score Formula

```
base  = sum(W_i * S_i) / sum(W_i)          # available signals only
psiAmp = PSI < 75 ? 1 + ((75 - PSI) / 75) * 0.3 : 1.0
contagionAmp = same-peg first-pass bump, currently 1.15 for DANGER or 1.08 for WARNING, clamped to 1.2
preliminaryScore = round(clamp(0, 100, base * psiAmp * contagionAmp))
```

Only signals where `available = true` participate. Weights are redistributed proportionally across available signals.

**Minimum signal requirement:** At least 2 available signal sources (total weight >= 0.30). If weight is below 0.30, `computeDEWS()` returns `null` (insufficient data) instead of emitting `0/CALM`.

**Evidence-quality WATCH cap:** After the amplifier formula, `computeDEWS()` caps preliminary scores above `WATCH_MAX_SCORE = 35` back to WATCH when the evidence set has neither market-price evidence nor DEX-liquidity evidence and there is no severe issuer-control signal. Severe issuer-control evidence is a blacklist sub-signal at or above the configured severe threshold, so a real freeze/blacklist surge can exceed WATCH even without market or DEX corroboration. Capped rows carry `insufficientEvidenceReason = "data_quality_only"` when the price-confidence stress score is at least 50 and there is no other non-systemic evidence (only data quality plus systemic backdrop), or `"missing_market_or_liquidity_evidence"` when other non-market evidence exists, or the data-quality stress is below 50, while market/DEX corroboration is missing.
The gate constants live in `shared/lib/dews-config.ts`. Market-price evidence requires available divergence stress ≥ `EVIDENCE_STRESS_THRESHOLD` (10); DEX-liquidity evidence requires available pool-balance or liquidity-erosion stress ≥ 10. Severe issuer-control evidence requires available blacklist stress ≥ `SEVERE_ISSUER_CONTROL_THRESHOLD` (55). Source availability alone never bypasses the cap. Final DEWS is the preliminary score when either bypass qualifies, otherwise `min(preliminaryScore, WATCH_MAX_SCORE)`.

The market-price gate uses the divergence score after whole-bps derivation, curve interpolation and non-USD dampening. Scheduled-reference scoring tests the unsmoothed `currentDivergenceValue`. Legacy scoring tests the final divergence sub-signal after eligible previous-reading smoothing. Since v6.46, a lone `mento-broker` observation is the source-wide exception: Broker spread cannot by itself establish market-price escalation evidence. Cached primary source and agreeing-source provenance identify the leg; a registered independent observed agreeing family restores normal evidence admission. Correlated Mento observations, cached/search/nominal references and protocol overrides do not count as independent confirmation. Otherwise only an individually identified, stressed DEX protocol mark from a registered non-Mento family may establish market-price evidence. Its original clock and TVL must pass the existing protocol/source and aggregate admission gates; the opaque aggregate cannot prove independence. This mark is evaluated with the existing curve/damper/threshold without borrowing the Broker primary, cross-spread or previous mixed divergence. An at-par DEX is insufficient. The raw published price, deviation, divergence sub-signal and preliminary score remain unchanged; the same `WATCH_MAX_SCORE` mechanism applies unless other qualifying market/liquidity or severe issuer-control evidence releases it. A lone Broker without other qualifying evidence persists this evidence limit even when its preliminary score is already at or below WATCH; its score remains unchanged in that case. Telegram honors the producer's serialized `insufficientEvidenceReason` cap before exit hysteresis, for every capped source class: a capped WATCH35 cannot inherit a prior ALERT and complete a pending escalation. Uncapped rows keep ordinary hysteresis and persistence. No coin-ID list or new numeric cap is introduced.

**Systemic backdrop amplifier:** When PSI drops below 75 (below the STEADY band; 75 is STEADY's floor), individual DEWS scores are amplified by up to 30%. At PSI=40, amplification is ~14%. At PSI=0, amplification is 30%. This reflects that individual coin stress is more dangerous during systemic instability.

**Contagion Amplifier:** Every recipient band uses the largest qualifying first-pass bump from another coin sharing its peg type. DANGER contributes 1.15× and WARNING 1.08×, bounded by the 1.2× defensive cap. A coin supplies no bump to itself. `amplifiers.contagion` carries the applied multiplier.

---

## Sub-Signals & Weights

| Signal                  | Key      | Weight | Data Source             | What It Detects                                                                      |
| ----------------------- | -------- | ------ | ----------------------- | ------------------------------------------------------------------------------------ |
| Supply Velocity         | `supply` | <!-- GENERATED-START: dews-supply-weight -->0.25<!-- GENERATED-END: dews-supply-weight -->   | stablecoins cache       | Rapid redemptions (bank run)                                                         |
| Pool Balance Drift      | `pool`   | <!-- GENERATED-START: dews-pool-weight -->0.20<!-- GENERATED-END: dews-pool-weight -->   | `dex_liquidity`         | One-sided selling pressure in DEX pools                                              |
| Liquidity Erosion       | `liq`    | <!-- GENERATED-START: dews-liq-weight -->0.15<!-- GENERATED-END: dews-liq-weight -->   | `dex_liquidity_history` | LPs fleeing                                                                          |
| Price Confidence        | `price`  | <!-- GENERATED-START: dews-price-weight -->0.15<!-- GENERATED-END: dews-price-weight -->   | stablecoins cache       | Oracle/data source failures                                                          |
| Cross-Source Divergence | `diverg` | <!-- GENERATED-START: dews-diverg-weight -->0.15<!-- GENERATED-END: dews-diverg-weight -->   | `dex_prices` + cache    | Fragmented pricing, trust breakdown                                                  |
| Blacklist Activity      | `black`  | <!-- GENERATED-START: dews-black-weight -->0.10<!-- GENERATED-END: dews-black-weight -->   | `blacklist_events`      | Issuer emergency freeze surge                                                        |
| Mint/Burn Flow          | `flow`   | <!-- GENERATED-START: dews-flow-weight -->0.10<!-- GENERATED-END: dews-flow-weight -->   | `mint_burn_hourly`      | Redemption surge vs minting                                                          |
| Yield Anomaly           | `yield`  | <!-- GENERATED-START: dews-yield-weight -->0.05<!-- GENERATED-END: dews-yield-weight -->   | `yield_data` + `yield-rankings` cache | Yield warning signals plus populated source-risk and rank-attribution stress evidence |

Weights sum to 1.15 but only available signals participate, so redistribution normalizes by actual available weight. When `S_flow` and `S_yield` are both unavailable (most coins), effective weight is 1.00 across the 6 original signals.

---

## Threat Bands

| Range  | Band        | Hex       | Description                            |
| ------ | ----------- | --------- | -------------------------------------- |
| <!-- GENERATED-START: dews-calm-range -->0-15<!-- GENERATED-END: dews-calm-range -->   | <!-- GENERATED-START: dews-calm-label -->**CALM**<!-- GENERATED-END: dews-calm-label -->    | <!-- GENERATED-START: dews-calm-hex -->`#22c55e`<!-- GENERATED-END: dews-calm-hex --> | No stress signals detected             |
| <!-- GENERATED-START: dews-watch-range -->16-35<!-- GENERATED-END: dews-watch-range -->  | <!-- GENERATED-START: dews-watch-label -->**WATCH**<!-- GENERATED-END: dews-watch-label -->   | <!-- GENERATED-START: dews-watch-hex -->`#eab308`<!-- GENERATED-END: dews-watch-hex --> | Mild stress on 1-2 indicators          |
| <!-- GENERATED-START: dews-alert-range -->36-55<!-- GENERATED-END: dews-alert-range -->  | <!-- GENERATED-START: dews-alert-label -->**ALERT**<!-- GENERATED-END: dews-alert-label -->   | <!-- GENERATED-START: dews-alert-hex -->`#f59e0b`<!-- GENERATED-END: dews-alert-hex --> | Multiple indicators elevated           |
| <!-- GENERATED-START: dews-warning-range -->56-75<!-- GENERATED-END: dews-warning-range -->  | <!-- GENERATED-START: dews-warning-label -->**WARNING**<!-- GENERATED-END: dews-warning-label --> | <!-- GENERATED-START: dews-warning-hex -->`#f97316`<!-- GENERATED-END: dews-warning-hex --> | Strong stress signals, depeg plausible |
| <!-- GENERATED-START: dews-danger-range -->76-100<!-- GENERATED-END: dews-danger-range --> | <!-- GENERATED-START: dews-danger-label -->**DANGER**<!-- GENERATED-END: dews-danger-label -->  | <!-- GENERATED-START: dews-danger-hex -->`#ef4444`<!-- GENERATED-END: dews-danger-hex --> | Severe stress across available weighted signals |

---

## Sub-Signal Details

### S_supply — Supply Velocity

Velocity compares each lookback in one unit. When the current stock and its lookback both have native counts and stock clocks, it compares token counts. A lookback that predates native observations uses current and historical USD stock. A rejected native checkpoint or a change in supply perimeter withholds the affected leg. A non-USD stock without a stock clock withholds both legs: its published lookbacks are dated dollar caps, so an FX or metal move would read as a redemption. Reviewed non-USD assets promoted to `REVIEWED_ONCHAIN_SUPPLY_PLANS` with `preferMcap: true` and `requireStateClock: true` (Wave 1: EURCV, BRLA, ZCHF and EURI; D5: EURC; Wave 2, Pricing v7.2: CADD, KRWQ, XOFm, ZARm, tGBP and CADC; D3, Pricing v7.63: JPYm) emit clocked native counts directly into `supply_history`, enabling 1d/7d native supply velocity after their perimeter cutover without FX deflation or scoring-formula changes. [Coverage Decisions](supply-snapshot.md#dews-native-supply-velocity-coverage) owns the assets that stay unavailable (JPYC, A7A5, EUROP and the infeasible or below-$5M tail). A non-USD stock carried through a chain quarantine publishes its native quantity as unavailable, which withholds both legs the same way while its dated market-cap comparison stays available. The size damper uses USD capitalization. Historical reconstruction requires admitted native counts and stock clocks at both ends of each non-USD lookback. Changes in historical dollar caps can reflect FX or metal repricing.

Measures supply contraction rate. Only negative changes contribute stress.

- **1d normalization:** `[0%, 0] → [1%, 15] → [3%, 40] → [5%, 65] → [10%, 85] → [20%, 100]`
- **7d normalization:** `[0%, 0] → [3%, 15] → [7%, 40] → [15%, 70] → [30%, 100]`
- **Blend:** `(0.6 * norm1d + 0.4 * norm7d) / componentCoverage`, including only readable admitted legs; `componentCoverage` is their nominal weight sum (`0.6`, `0.4`, or `1`).
- **Size dampening:** `sizeFactor = min(1, log10(max(mcap, $1M) / $1M) / 3)` — every coin below $1B gets reduced signal ($100M ≈ 0.67x, $50M ≈ 0.57x, $10M ≈ 0.33x); the factor reaches 1.0 only at $1B+
- **Anchor availability:** if both previous-day and previous-week supply anchors are absent, the sub-signal is tagged unavailable with `componentCoverage: 0` and null deltas, and its family weight is redistributed. If only one anchor is readable, its weight is renormalized to the whole supply blend; the missing leg's delta is null, never a measured calm zero. Explicit finite zero anchors stay admitted with zero velocity stress rather than a divide-by-zero or a false contraction; their percentage delta is null (v6.60), since a change from $0 has no defined percentage.

### S_pool — Pool Balance Drift

DEX pool imbalances from `dex_liquidity`. Blends:

- 40% balance stress (`100 * (1 - weighted_balance_ratio)`)
- 35% pool stress score (avg_pool_stress)
- 25% worst single pool imbalance (from `top_pools_json`, counting only pools with at least $100k TVL and a measured `extra.balanceRatio`)

Since Liquidity v7.2 these balance inputs are read from the tracked coin's side, so only a pool holding too much of the coin registers as imbalance; a pool short of it does not.

For newly scored Fluid pools, the worst-pool input uses swap status from the same DEX generation. A confirmed pause removes the pool from consideration. An unknown status leaves its contribution unmeasured. Previous publications retain the measurements available at their original evaluation.

The signal is unavailable unless both `weighted_balance_ratio` and `avg_pool_stress` are finite. The worst-pool component carries its own availability (`worstPoolStatus`):

- `observed` — at least one eligible pool has a measured balance ratio; pools without a balance measurement are excluded from the max, never read as perfect balance
- `empty` — the list was read and has no eligible pool: an observed empty set, scored as a measured `0`
- `unavailable` (`worstPool: null`, `worstPoolUnavailableReason`) — `top_pools_json` is missing (`top-pools-missing`), unparseable (`top-pools-json-parse-failed`), not an array (`top-pools-invalid-shape`), has an entry with a missing/invalid TVL or non-numeric ratio (`top-pools-entry-malformed`), or its eligible pools carry no balance measurement (`top-pools-balance-unmeasured`)

An unavailable worst-pool component drops out of both numerator and denominator: the blend is renormalized over the readable components (`value = (0.40·balance + 0.35·stress) / 0.75`) and `componentCoverage` publishes the readable share of the nominal weight (`0.75` or `1`). Unreadable detail therefore cannot publish a lower, calmer value than the readable components support (DEC-04). Decode failures are recorded per asset as `dex_liquidity.top_pools_json` malformed-input diagnostics with `degradesRun: false`, so one asset's bad detail degrades only that asset's pool signal and never holds the generation.

Smoothed (averaged) with the previous cycle's reading only when that reading was itself available **and** had the same `componentCoverage`. The persisted previous generation keeps an unavailable signal as `{value: 0, available: false}`, so smoothing requires the recorded `available` flag, not just the stored value — otherwise one evidence-less cycle would halve the next fresh reading and decay it over the following three. A previous reading built from different components (or a pre-v6.29 row with no recorded coverage) measured a different blend and is not averaged in. The pool signal publishes the outcome as `smoothing` (`applied`, `no-previous`, `previous-unavailable`, `previous-coverage-unknown`, `coverage-changed`); an unreadable accepted-generation pointer leaves the previous reading unavailable, never `no-previous`.

### S_liq — Liquidity Erosion

7-day change in liquidity score and TVL from `dex_liquidity_history`.

Both live hydration and historical reconstruction use shared nearest-observation admission: positive TVL and `coverage_confidence >= 0.5`, within an inclusive 36-hour tolerance of the seven-day target. A closer ineligible row cannot mask an older eligible row. The historical liquidity score and its date retain that independently selected observation. The TVL anchor additionally requires the same `liquidityTvlBasisEpoch` as the stored current observation; it can select a different compatible row within the same tolerance, or remain null without discarding the score anchor. Same-epoch minor versions remain comparable. Explicit legacy identities belong to epoch 0; missing version projections or a missing current observation cannot establish TVL comparability. Durability/digest retain their stricter >=0.75 gates and separate score-identity rules.

Live history hydration receives the actually admitted per-coin current liquidity rows after their independent load; diagnostic failures are replayed in the original source order. Historical reconstruction first chooses its nearest eligible historical current anchor without an epoch comparator, then gates the weekly TVL anchor against that selected row's stored version, never today's runtime constant. A TVL-basis change alone does not make the historical score unavailable. Corrected input availability can change new DEWS scores or bands; stored scores and calibration history are not recomputed.

A missing current liquidity score withholds the erosion signal and records that cause in the detail view, even if TVL observations exist. Live admission checks the observation clock against the DEWS assessment time. A source can finish collecting balances after its hourly job starts. Using the job start as an upper bound would incorrectly discard those observations. The detail and input views disclose partial erosion coverage and the reason a weekly comparison was unavailable when the producer established it.

Live DEX history reads start at `now − 7 days − 36 hours` (8.5 days). Historical reconstruction's DEX-only read starts at `min(event UTC days) − 14 days − 36 hours` (15.5 days), covering the earliest seven-day evaluation's weekly anchor. Supply-history bounds and event/current-day buckets remain unchanged. Code, next-free Depeg/DEWS methodology version and approved replay evidence must release together; rollback restores an approved code/version pair, never retags archived scores.

- **Score erosion anchors:** `[0%, 0] → [5%, 15] → [15%, 40] → [30%, 70] → [50%, 100]`
- **TVL erosion anchors:** `[0%, 0] → [10%, 15] → [25%, 40] → [50%, 70] → [75%, 100]`
- **Blend:** the nominal 50/50 weights are renormalized over readable score and TVL erosion components. Full coverage is `1`; either leg alone has `componentCoverage: 0.5` and supplies the entire liquidity-erosion value.
- **Fail-closed:** a finite current liquidity score remains required. A delta requires finite current and historical observations and a positive historical denominator. If neither delta is computable, the sub-signal is tagged unavailable with `componentCoverage: 0`. Missing or unusable component deltas remain null, including in unavailable signals; a measured zero change remains zero and retains its weight.

Supply and liquidity `componentCoverage` and nullable deltas survive current, sparse-history, daily-history and accepted-publication JSON storage. Legacy rows with no coverage metadata remain unknown, not full coverage or unavailable coverage inferred from their score. New computations and calibration must distinguish full, renormalized partial and unavailable evidence; stored historical bytes, clocks and methodology identities are not rewritten by this policy change. Curves, supply size dampening, family weights and the unrelated optional-family admission policy are unchanged.

### S_price — Price Confidence Degradation

Maps `priceConfidence` field: high=0, single-source=25, low=60, fallback=80, null price=100. An observed primary quote supplies confidence even when its unit prevents a parity comparison. The null-price maximum is live semantics; a reconstruction that never read price evidence (default `GET /api/backfill-dews`) tags the family unavailable instead of scoring it.
A missing, blank or unrecognised `priceConfidence` is unvalidated evidence, not a high-confidence reading: it scores as the worst known tier (80) and the signal carries a `price-confidence-unmapped` warning.
+15 transition bonus when confidence degrades from previous reading, capped at 100. The `high` → `single-source` reclassification is exempt: it is treated as a labelling change from the consensus honesty fix, not a real degradation, and adds no bonus.

### S_diverg — Cross-Source Price Divergence

Max of: primary deviation from peg, DEX deviation from peg, cross-source spread (all in bps).

Without an FX evidence generation, DEWS compares both legs with the published cohort rate. During a scheduled closure it carries the previous divergence unless an observed leg reaches 2,500 bps. When an FX evidence generation is present, DEWS admits primary and DEX reference comparisons separately at their original quote clocks. A producer-verified legacy asset keeps the cohort-rate comparison when its own peg lacks an observation. A scheduled-peg cross-venue spread requires fresh independent lineage. Scheduled-reference carry preserves the original observation clock, and smoothing uses the preceding current measurement. Current admitted reference divergence or a fresh independent cross-venue spread can supply market-price escalation evidence on this path. Carried divergence alone cannot qualify. An unavailable comparison leaves its component unobserved. A fixed USD peg uses the $1 identity and independently observed venue prices.

When a commodity entitlement receipt is present, each quote must match the receipt's clock before it contributes to divergence, closure severity or an independently sourced venue spread. Without the receipt and an FX evidence generation, DEWS uses the legacy static commodity unit. Persisted `diverg.value` and `diverg.available` describe current stress when scheduled-reference carry is active. The clocked carry remains in `diverg.referenceDivergence` for evidence-aware consumers.

- DEX publisher selection and input admission follow [Stage 1 of depeg detection](./depeg-detection.md#stage-1----detection). Hydrated source ages and snapshots use the original aggregate clock, never publication time or surviving protocol lanes; clock-unavailable rows are marked stale, never fresh evidence, with `missing` or canonical `aggregate-clock-*` decoder reasons; malformed eligible JSON retains decoder telemetry.
- **Anchors:** `[0bps, 0] → [25bps, 10] → [50bps, 25] → [75bps, 50] → [100bps, 75] → [200bps, 90] → [500bps, 100]`
- **Non-USD peg dampening:** `value *= 0.7`
- Smoothing uses an eligible prior current reading.

Historical `stress_signal_history` rows do not retain the underlying DEX trust metadata (`source_total_tvl`, per-row freshness context) needed to replay this gate exactly. The Wave 5.9 repair path therefore refreshes current rows and prunes unrecomputable daily history from the Mar 9, 2026 trust-floor boundary onward instead of pretending those stored snapshots can be deterministically recomputed.

The shared Depeg/DEWS release changes new admission only and does not relabel stored scores, event history or sealed generations.

### S_black — Blacklist Activity

Only for stablecoin IDs with direct live blacklist tracker configs. Recent `blacklist_events` rows are resolved through tracker provenance (`config_key` / `contract_address`) to the owning canonical stablecoin ID before scoring, so same-symbol siblings do not inherit each other's freeze events. Legacy rows without provenance fall back only when the symbol maps to a single tracker-owned stablecoin ID. Uses 24h event count with spike detection relative to 7d daily average.
If the blacklist source read fails, tracked coins mark this signal unavailable rather than treating the missing rows as an observed zero; its weight is redistributed across the remaining available signals.

Only public events (`suppression_reason IS NULL`) enter either window. Suppressed EURC mirror-zero rows remain stored for provenance but cannot create a blacklist surge. The daily digest applies the same public-event eligibility before counting its rolling 24-hour activity or selecting candidates; unsuppressed zero-value events remain eligible. Excluding rows can change both the numerator and the 7-day baseline, so it does not imply every resulting DEWS score decreases.

### S_flow — Mint/Burn Flow

Use observed issuance-chain scope and exclude receipt-proven bridge and protocol-internal movements. USDT retains observed gross volumes and chain scope while holder pressure is unavailable. Before a scanner configuration records its first finalized writer epoch, DEWS scores its admitted flow with the legacy burn surge and burn-to-mint ratio. An empty or pre-0312 ledger uses that same path. Epoch checks begin at the first full UTC hour covered by that writer. Earlier hours in either lookback retain legacy coverage. For epoch-scored flow the activity taper spans $50,000 to $1 million. Inconsistent or missing proof after activation withholds the affected component. A valid current window with an incompatible baseline can use the burn-to-mint ratio at 40% component weight.

Hourly rows and materialization debt use enabled legs named in the published scope, intersected with DEWS's canonical-chain rule. Pending first admissions and disabled legs do not contribute. A retained publication without scope metadata uses only its published coins' pinned grandfathered configs after reapplying current admission and disable policy; new configs cannot inherit that fallback. Its original scan proof, watermark, valuation and debt gates remain required. Failed policy reads and an empty admitted scope never prove quiet zero.

Since v6.45, an established `reactivation-pending` leg must match its enabled current configuration before DEWS can consider isolated evidence. For a coin with such an isolated leg, the canonical bucket independently needs current-fingerprint durable scan proof over the full 30 days through the published watermark; this includes the 24h window and checks debt in the same batch as flow rows. The same rule covers an admitted canonical leg whose other chain is isolated, and a fully isolated coin with independently proved canonical history. Legacy assurance cannot substitute for this proof. Classification, valuation and freshness gates below still apply.

Isolated evidence is asymmetric: net inflow and quiet windows are unavailable, and a proven outflow contributes only if the other signals already meet the minimum available weight and its flow stress exceeds their weighted mean. Otherwise it stays unavailable with `mint-burn-isolated-no-outflow` or `mint-burn-isolated-no-stress-increase`, retaining weight redistribution. It cannot dilute stress or establish sufficient coverage. Admitted isolated flow contributes to the first-pass band. Only peers supply the contagion multiplier, so crossing WARNING cannot remove peer amplification or introduce self amplification. Its signal carries `flowScope: "isolated-canonical-leg"` and `isolatedNet24hUsd`; it omits `net24hUsd` to avoid a full-coin claim. Full-coin direction, pressure, gauge and FTQ remain unavailable under their existing partial-coverage gates. This path does not read the admitted-subtotal valuation `completeness` returned by `resolveCoinNetFlow`.

Requires complete 24h/30d coverage at one published common closed-hour watermark for windows/debt. Legacy assurance is not v2 proof. Age uses that end; reader/24h-DEWS limits stay. Requires >=7 baseline days, complete 24h USD and complete burn-baseline valuation. Both windows require complete flow classification; unresolved events or review-capable legacy NULL hours withhold this signal. Failed gates are unavailable; valued and classified admitted zero is calm. Measures:

- **Burn surge:** 24h burn volume / 30d daily average
- **Burn-to-mint ratio:** 24h burns / 24h mints
- 60/40 blend of surge and ratio scores

### S_yield — Yield Anomaly

Selected-row freshness follows the source's cadence verdict. Raw age remains diagnostic. Yield divergence requires a sufficiently populated cohort sharing the return denomination. The reward-share evidence contributes once.

Available for yield-bearing coins with warning signals in `yield_data` rows of the validated served yield generation (a staged, failed, incomplete or clock-mismatched rankings envelope serves no warnings) or populated structured yield stress in the published `yield-rankings` cache. Maps active warning signals to stress points:

| Warning Signal     | Points |
| ------------------ | ------ |
| `yield-spike`      | 30     |
| `yield-divergence` | 25     |
| `tvl-outflow`      | 35     |
| `negative-trend`   | 15     |
| `reward-heavy`     | 20     |
| `zero-yield`       | 0      |

`YIELD_WARNING_SIGNAL_KEYS` in `shared/types/yield.ts` is the single authority for this vocabulary: `detectWarningSignals()` is typed to it and a test pins that every key it can emit has a reviewed score here. `zero-yield` is an APY-collapse editorial flag rather than a depeg-stress driver, so it is recognised and scored zero.

Score = `min(100, sum of active signal points)`. When the active warnings sum to no scored stress — an unrecognised key, or `zero-yield` alone — the sub-signal is marked **unavailable** (`yield-warnings-unscored`) and its weight is redistributed, rather than publishing a zero that reads as a measured clean yield.

Structured Yield Intelligence source-risk and rank-attribution evidence adds these stress points inside the same Yield Anomaly sub-signal:

| Structured input | Points |
| --- | ---: |
| `sourceRisk.rewardShare > 0.5` | 20 |
| `sourceRisk.sourceDepthRatio < 0.001` | 35 |
| Selected yield source exceeds its cadence budget | 15 |
| `sourceRisk.sourceSwitchCount30d > 0` | 20 |
| `sourceRisk.sourceRiskPenalty >= 1.5` | 20 |
| `sourceRisk.venueRiskTier = "medium"` | 10 |
| `sourceRisk.venueRiskTier = "high"` | 25 |
| `rankChangeAttribution.primaryDriver = "source-switch"` | 20 |
| `rankChangeAttribution.primaryDriver = "source-risk"` | 20 |

Rank drivers add no duplicate points when their static counterpart fired: `source-switch` is paired only with `sourceSwitchCount30d > 0`; `source-risk` is paired only with `sourceRiskPenalty >= 1.5`. Other source-risk conditions do not suppress the rank-driver points.

`rankChangeAttribution` is populated generation-over-generation at publish time, when the publisher is given the previous publication; a payload without a comparable previous generation carries no rank-attribution evidence, and those rows simply contribute no structured driver points.

Structured evidence is additive with warning-string evidence and the final Yield Anomaly sub-signal still caps at 100. Medium reviewed venue risk adds the bounded `structured-medium-risk-venue` warning, while high reviewed venue risk keeps the stronger `structured-high-risk-venue` warning. Neutral structured rows do not become available zero-stress signals; missing, malformed, or neutral source-risk evidence remains a no-op so legacy warning-only behavior is preserved.

---

## Edge Cases

- **NAV tokens** (`flags.navToken`): Excluded entirely (price appreciates, not pegged)
- **Non-USD pegs:** S_diverg dampened by 0.7 factor (noisier FX pricing)
- **Coins under $1B:** S_supply dampened via the log size factor (full signal only at $1B+)
- **No DEX data for one asset:** S_pool and S_liq are unavailable and their weight is redistributed.
- **Missing cohort inputs:** An empty current liquidity publication or unavailable published mint/burn gauge records a source failure and withholds the new generation. The gauge failure retains its typed reason. An admitted window with no events can still establish zero flow.
- **Daily dataset sealing:** The current DEWS generation must match the pointer’s row count and stablecoin ID digest. Legacy pointers without proof remain readable for compatibility, but sealing fails with `dews-coverage-unverified`. Previously sealed days remain unchanged.
- **No blacklist tracking:** S_black unavailable for most coins
- **New coins / no history:** Signals gracefully degrade to unavailable; Supply Velocity is unavailable until at least one previous-day or previous-week supply anchor exists
- **Malformed core persisted inputs:** An eligible asset with unreadable previous stress-signal JSON or yield warning JSON is quarantined before scoring and contagion. Healthy peers can publish; `malformedPersistedInputs` retains the source, context, asset, decode `reason`, and `degradesRun: false`. Optional unreadable pool detail remains component-only unavailability. Only unscopable cohort-invalidating core inputs add `malformed-persisted-inputs` to global `degradedSources`.

---

## Data Pipeline

DEWS publishes complete admitted generations, not whichever rows finished most recently: an interrupted or dependency-held run leaves the prior accepted generation readable at its original age, per-asset malformed inputs are quarantined before scoring/contagion while healthy peers publish, and stale latest rows cannot reintroduce a quarantined asset into a newly accepted generation. Only an accepted generation changes daily history, and a later daily-write failure never undoes the accepted publication. Since v6.63 (DEC-20261225-5) a daily row holds the coin's newest accepted reading of the UTC day, which is the day's close after the last run; a late generation never replaces a newer one. `observed_at` (migration 0325) is that generation's clock and sets the UTC day. Earlier rows hold the day's first accepted values or those of its last coin-list change. Pre-0325 rows keep a `NULL` clock (unknown), and a trigger restores `NULL` when an older Worker changes the payload without a new clock.

Migration `0331_stress_signal_history_daily_max_close.sql` adds a daily summary beside that close: the peak envelope (`max_*`; a tied peak keeps the earlier one), the first ALERT+ reading (`first_alert_*`) and `sample_count`, the number of accepted generations that scored the coin. A coin that leaves the accepted list keeps its row with its own clock and folds on when it returns; one that joins late starts with its first generation. The `stress_signal_history_generations` ledger has one row per accepted generation, identified by clock and payload digest, so a replay counts once. A `sample_count` below the day's ledger rows marks a partly observed day. The ledger claim and the rows commit in one atomic batch. The summary stays `NULL` (unknown) on rows from before 0331 and on rows that an older Worker rewrote. After an older Worker ran, that day's peak can be too low, `first_alert_*` can be missing or late and `sample_count` can be too low. The close columns then hold the last written reading, not the day's last; `observed_at` shows its time. A day whose ledger has fewer rows than published DEWS generations is incomplete.

Foundational stablecoin inputs must pass canonical timestamp checks and the producer interval-plus-runtime freshness budget (inclusive). Stale/invalid foundational inputs stop before persistence. Stale DEX-liquidity or mint/burn inputs also withhold publication. Yield-ranking generation clocks use canonical timestamp admission with read-time future-skew allowance, so a producer finishing while hydration is in flight remains usable. A generation older than the yield interval plus runtime but within the retention budget (`DEWS_YIELD_RANKINGS_RETENTION_BUDGET_SEC`, three `sync-yield-data` intervals, derived from the cron cadence) is retained as last-good evidence: publication continues, `dependencies.yieldRankings` names the generation, age, budget and reason `retained-last-good`, and each asset with structured yield evidence records `sourceAges.yieldRankings` and `staleFlags.yieldRankings`. Generations beyond that budget, and missing, invalid or beyond-skew future clocks, hold publication under `yield-rankings-freshness`; readable structured evidence remains available for diagnostics rather than silently becoming zero stress.

PSI amplification requires a valid sample within two PSI producer intervals (inclusive). Missing, stale, future-dated or invalid retained samples leave that optional backdrop unavailable without holding publication; otherwise DEWS and PSI could deadlock after a missed slot. A failed PSI read is a source failure and does hold publication. Previous-reading smoothing uses only accepted-generation evidence within its maximum age; an unreadable or invalid pointer omits smoothing without a hold, because only a publication can rewrite the pointer.

Storage, retention, exact publication proofs and machine-readable run diagnostics are owned by the [data-flow reference](https://github.com/TokenBrice/pharos-watch/blob/main/docs/data-flow-map.md#dews-internal-publication-contract). The separate DEWS/PSI invocation prevents a DEX source-stage overrun from blocking its scheduled slot.

---

## API Endpoint

### `GET /api/stress-signals`

**All coins (no params):** Returns current accepted-generation DEWS for active tracked stablecoins, with `signals`, newest `updatedAt`, oldest `oldestComputedAt`, malformed-row diagnostics and the shared methodology envelope. `eligibleCount` is the active DEWS cohort: active-registry IDs less NAV tokens, which are never scored; other lifecycle states are excluded. Aggregate freshness headers use `updatedAt`; the oldest row is disclosed separately, not used to stale the entire surface.

**Single coin:** `?stablecoin=usdt-tether&days=30` returns `current` plus daily `history` (default 30 days, range 1–365). Since v6.63 a completed day is its close; today's row is the newest accepted run; each row's `methodologyVersion` is the one in force at its own clock. Unknown and pre-launch IDs return `404 Unknown stablecoin`. Quarantined, delisted and frozen tracked IDs retain single-coin history access.

Readers validate the accepted pointer's timestamp, row count and ID digest, by reading its exact buffered generation. Telegram and smoothing share that loader. A null scoring result writes no row: if peers publish without that asset, aggregate `missingCount` increases and single-coin `current` is null. Held/zero-result runs preserve the prior accepted generation and its original age. PSI requires complete exact-generation coverage.

Without a valid accepted publication pointer, current API data is unavailable (`current: null` for a single coin), Telegram has no current rows, and smoothing has no previous evidence, even if diagnostic latest or rolling rows are fresh. Supported legacy accepted pointers still bound their fallback reads; absence of a pointer is not legacy acceptance. The first healthy accepted publication restores these readers without synthesizing a bootstrap pointer.

Historical missing/unavailable sub-signals are gaps (`null`) without numeric tooltips, not zero stress. Current missing signals retain their machine reason; “not applicable” requires an explicit applicability reason; observed zero remains measured `0/100`. The [public OpenAPI contract](https://pharos.watch/openapi.json#/paths/~1api~1stress-signals/get) owns response shapes and authentication.

**Cache:** standard (s-maxage=300, max-age=60) for a current response; `no-store` with `Warning: 199` when it carries no current data (single-coin `current: null` or aggregate `updatedAt: 0`).

Calibration and repair are operator-only tools, not public scoring inputs. Their command, authorization and historical-reconstruction limits are documented in the [operator API reference](https://github.com/TokenBrice/pharos-watch/blob/main/docs/api-reference-admin.md#get-apibackfill-dews).

Calibration requires complete daily observation coverage for each curated anchor and negative-control window. Missing or partial windows retain `detected=null` with observed/expected days and a machine-readable reason; even a partial window containing an alert is excluded from scored recall. Fully observed calm windows remain real misses, not unavailable outcomes. Without fully observed negative-control exposure, precision and false-positive days are null, never perfect precision or measured zero. The precision ratio mixes incident anchors with control alert-days, so it is diagnostic only. Calm controls are a frozen, versioned cohort. Live scoring is unaffected.

---

## Frontend Integration

DEWS is visible in the [depeg outlook](https://pharos.watch/depeg/) and stablecoin detail pages. Missing current data is unavailable, not CALM; missing historical sub-signals remain chart gaps with no numeric tooltip. An explicit zero stays measured zero. Literal threat labels and styles are owned by `shared/lib/classification.ts`.

### Radar Layout (`DEWSRadarPanel`)

The radar is center-is-danger: higher threat bands occupy inner rings and CALM coins form the peripheral ambient field. Geometry is presentation only, never another score input; `src/lib/dews-radar-utils.ts` owns the layout constants. Panel composition, mark sizing, the confirmed-incident halo and unavailable-supply rendering are owned by the [depeg outlook page contract](https://github.com/TokenBrice/pharos-watch/blob/main/docs/depeg-page.md#hero-contract).

---

## Alerting

DEWS supports outbound Telegram subscriber alerts as well as the API and public outlook/detail surfaces. Subscriber filtering and deduplication belong to the Telegram alert subsystem; alert transport never changes the underlying DEWS methodology.
