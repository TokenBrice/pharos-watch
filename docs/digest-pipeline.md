# Digest Pipeline

> **Agent navigation** — Grep the heading you need instead of reading wholesale: Overview · Generation · Data collection · DEX liquidity admission gate · Mint/burn pressure admission gate · LLM call (model/budget/retries) · Editorial style gate (operator policy links) · Failure handling · Storage · API Endpoints · Distribution · Telegram (immutable outbox/appendices) · Distribution status logging · Weekly Recap · Frontend · Static Generation Pipeline · Internal sentinel rows · Environment Variables. Largest sections: [Generation](#generation) ~31 KB.

Daily AI-generated stablecoin market recap, distributed to the web, Twitter/X, and Telegram.

---

## Overview

The digest pipeline has four layers:

1. **Generation** — a Cloudflare Worker cron collects market data and calls Claude to produce a short editorial recap
2. **Storage** — the result is persisted to D1 (`daily_digest` table)
3. **Distribution** — immutable Telegram editions are persisted before Bot API delivery, then sent immediately or retried from the stored payload
4. **Frontend** — served via public API endpoints, displayed on the homepage and a dedicated archive

Daily and weekly jobs share requests/parsing in `worker/src/cron/digest/llm-request.ts`, row insertion and circuit-aware delivery in `worker/src/cron/digest/platform.ts`, and publication orchestration in `worker/src/cron/digest/publish.ts`. Each job owns input-building and prompts.

Each daily digest has four fields produced by the LLM:

| Field | Description | Constraint |
|-------|-------------|------------|
| `title` | 2–6 word punchy headline | — |
| `text` | Tweet-sized distillation of the day's key take | ≤270 chars combined with title |
| `extended` | 3–4 short paragraphs of editorial analysis | 120–180 words target (≤15 cited figures; routine caveats moved to deterministic `dataNotes`) |
| `meta` | Editorial choice metadata for variety enforcement and audit | `{ leadSignalId, lead, tone, coins, usedCandidateIds, suppressedCandidateIds }` |

---

## Generation

**File:** `worker/src/cron/daily-digest.ts`
**Schedule:** daily at **08:29 UTC** (`"29 8 * * *"`, durable slot key `daily0805Utc`)
**Dependency:** runs 29 minutes after `snapshot-psi` writes the daily PSI row at 08:00 UTC
**Dedup guard:** skips if the latest non-weekly, non-internal, non-blocked digest is <1 hour old, unless its text starts with a code fence or `force=true`

See [Failure handling](#failure-handling) for corrective retries, publication holds, and degraded-source behavior.

### Data collection

`DigestInputData` combines these collectors before the LLM call:

Total market cap and supply change/velocity use `core-stablecoins-v2` under listing policy v2 (dated cutover `CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE`; tokenized fund shares leave the core aggregate without restating pre-cutover `core-stablecoins-v1` history). PSI contribution uses `CORE_PSI_ELIGIBLE_IDS`, which also includes reviewed historical PSI assets. Tracked variants, tokenized funds, and review-hold listings remain monitored in depeg, DEWS, safety, yield and liquidity signals. Mint/burn aggregates use the active tracked-pair universe described below. New daily snapshots persist `aggregateUniverse: "core-stablecoins-v2"`; SQL precedent/ATH queries and weekly rollups fence to the current universe to avoid mixing legacy, v1, and v2 totals.

See [Aggregate supply coverage and comparability](#aggregate-supply-coverage-and-comparability) for observed-member accounting, carried-supply exclusions and historical comparison rules.

Depeg statistics are independent of editorial display lists. `activeDepegCount` counts every tracked, non-frozen open event whose audit verdict is neither `disputed` nor `false_positive`. Disputed open rows remain in active evidence and active signal keys. `resolvedDepegCount` counts tracked, non-frozen recoveries by their admitted recovery time in the last 24h, before supply, peak-size and top-five filters. The same incident and review filters as the depeg briefing exclude reviewed disputes and superseded fragments from recovery counts, resolved signal keys and editorial evidence. Failed reads persist null counts with `active-depegs-query` / `resolved-depegs-query`, which the prompt and captured frontend never turn into zero. `depegSignalKeys` persists the full active/resolved incident identities (`stablecoinId:startedAt:kind`) before display filtering for weekly deduplication. Legacy editions lacking those identities cannot establish a complete unique-signal statistic and publish unavailable, not a count reconstructed from capped rows.

The risk tape uses the full `activeDepegCount` as its absence authority: only an observed zero with no failed read supports “None active.” A positive count without admitted sized details retains that count and marks severity/supply unavailable; an unknown count stays unavailable, and neither state can certify a CALM regime merely because detail rows were withheld.

DEWS persists full admitted ALERT+ `alertPlusMcapUsd` and `alertPlusSupplyCoverage` before supply-size or top-five presentation filters. Missing supply remains unavailable; observed zero is a measured member. `bandChangeCount` counts all rank-changing comparisons before slicing and is null without a prior generation. Regime, breadth candidates and risk tape use these aggregates, never display-list sums or lengths; partial known supply can establish a stress threshold but cannot certify CALM. Legacy captures without full aggregates stay unavailable, not reconstructed from displayed coins.

See [Organic grade-transition accounting](#organic-grade-transition-accounting) for complete capture windows and identity reconciliation before presentation limits.

| Category | Source | Key signals |
|----------|--------|-------------|
| Market metrics | stablecoins cache + listing governance registry | Core-universe total mcap, 7d delta, biggest supply mover (>$1M), cache age |
| Editorial candidates | derived from all collected signals | Pre-ranked lead candidates with impact, novelty, confidence, artifact risk, and suppression reasons |
| Depeg events | `depeg_events` + event provenance/native quote cache; fresh `stablecoins` prices for USD-reference events | Open-event inclusion and counts follow the canonical detector. Severity, suppression and ranking use `currentBps` in the event's `quoteMode`, with `priceObservedAt` from the selected observation: native-quote events measure against the event-native reference, USD-quote events against the current authoritative peg reference (the same authority as `/api/peg-summary`, rederived from the stablecoins snapshot), never the reference latched when the event opened. An unavailable current reference leaves USD-quote severity on `peak-fallback`, and the row omits `pegReference`, `currentPriceUsd` and `priceObservedAt` (a live quote without a current deviation is not a current observation). Current-reference USD rows carry `pegReferenceBasis: "current"` and compare across editions despite reference drift; a legacy row without that basis compares only at an identical reference, so a pre-fix latched row is not their baseline while a USD peg's unchanged reference of 1 still compares. Native events use the canonical native evidence policy: contemporaneous start/recovery or persisted event-specific quote within its six-hour budget, never an unclocked peak or USD/FX substitution; that six-hour budget also governs their downstream trigger and forward-look evaluation. Native prices stay in `currentPriceNative`/`peakPriceNative`, never USD-named fields. USD-reference events retain the public stablecoins freshness budget. A legacy fixed-USD quote can use its stored price update time when both observed-clock fields were omitted and its named source requires upstream timestamps. Without admitted evidence, stored `peakBps` is explicitly `severityBasis: "peak-fallback"`, and candidate titles/change-summary labels carry the stored-peak qualifier. Top 8 rank by critical severity then impact (\|bps\| × mcap), with age/chronic suppression and critical overrides on that selected basis A live deviation read while the peg's FX or metal reference market is closed (`isReferenceDeviationHeld`) is unknown: the row falls back to its labelled stored peak (`severityBasis: "peak-fallback"`, no `currentBps`), records quality reason `active-depeg-reference-market-closed`, and that reason, like an unavailable current reference, keeps the run from replacing the lifecycle review queue. |
| Stability Index | `stability_index_samples` + `stability_index` | Admitted sample (≤2h) or completed daily fallback (window end ≤24h); future clocks rejected; day keys remain historical |
| Blacklist activity | Public `blacklist_events` (`suppression_reason IS NULL`, rolling last 24h) | Complete observed freeze/destroy counts and USD amounts split by event type (`freezeCount`/`destroyCount`, `freezeAmountUsd`/`destroyAmountUsd`), top issuer/chain buckets (`byIssuerChain`), 30-day rolling daily medians (`median30dAmountUsd`/`median30dEventCount`), known USD subtotal and unpriced count are always retained (including observed zero). Only editorial promotion uses ≥2 events OR >$10M single; unknown amounts remain promotion-eligible. Unsuppressed zero-value bursts are artifact-risk candidates; suppressed mirror-zero rows cannot create candidates |
| Chain supply rotation | stablecoins cache (`chainCirculating`) | Top chains by 7-day USD supply rotation (`chainSupplyRotation[]`) with percent change and top coin movers per chain |
| Redemption backstops | admitted `redemption_backstop` snapshot + V9 Exit pillar | Exit context (`effectiveExitScore`, `immediateCapacityUsd`, `immediateCapacityRatio`, `queueEnabled`, `feeBps`, `routeFamily`) attached for active depegs and DEWS ALERT+ coins (`redemptionBackstops[]`) |
| Supply velocity | top 10 coins by mcap | Compares 1d and 7d changes for reversal, acceleration or deceleration at material daily and weekly thresholds. When both supply observation times are recorded, each baseline must precede the current observation for both native and USD calculations. An inverted or overlapping daily pair withholds velocity and leaves a valid weekly mover eligible. |
| Safety scores | canonical V9 publication | Native V9 grades, three pillars, reviewed reasons, caps, and publication health |
| Safety Map census | dated map manifest + validated `mapSummary` | Graded supply (every graded coin, including tracked variants, so it exceeds the core market cap; tokenized funds are not Safety-graded), per-tier coin counts and supply shares, tier leaders, not-rated count, and explicit poster freshness/date |
| Resolved depegs | `depeg_events` (last 24h) | The admitted recovery clock determines 24h membership, including signal keys, and ends the reported duration. Legacy recovery closures can use their recorded end time. Editorial filters require a peak >100 bps and observed mcap >$20M, with the top 5 by impact score. |
| Mint-burn flows | published `GET /api/mint-burn-flows` aggregate payload (versioned cache key owned by `mint-burn-flow-cache-keys.ts`, 24 closed UTC hours) | Bank Run Gauge (mcap-weighted, **re-binned, never recomputed**), Flight-to-Quality (canonical V9 classification), exact top gauge point contributors (`topContributors[]` = `intensity × gaugeWeightShare`, materiality- and valuation-gated), `usdtOutsideGauge` flag, materiality-gated top pressure coins (\|FIS\| > 20 and `|net24hUsd| ≥ max($10M, 0.25% mcap)` or ≥1% gauge weight, with `baselineMultiple` vs 30d daily pace and `gaugeContributionPts`), top 3 chains by absolute 24h net; incomplete scan-window nets remain unavailable, never inactive/zero |
| Total mcap ATH | derived from core-marked `daily_digest` rows (`json_extract` on stored `totalMcapUsd`) | Anchors current core total mcap against its post-cutover Digest-window ATH value and date |
| DEWS stress | Accepted `stress_signals` generation + `stress_signal_history` | Full band distribution, ALERT+ known-supply subtotal/coverage and band-change count; an accepted generation older than two `compute-dews` intervals is unavailable, not today's distribution. Up to 5 band moves sorted by severity jump then market cap (with top delta driver) and 5 elevated coins (mcap >$10M) for presentation only |
| Historical context | `daily_digest` + `stability_index` + `supply_history` | Prior core-universe digest PSI precedent and the matching core-universe tracking window; canonical `getPsiBandStreak` counts the current observation plus consecutive completed UTC days (gaps/band changes stop it), anchored to the admitted PSI source time; supply mover ATH and largest non-overlapping historical weekly change (`s1.snapshot_date <= todayTs - 7d`) |
| Grade transitions | `safety_score_history_v2` | Organic report-card grade changes from the active model/policy/build (last 48h); activation, rollback, restoration, and methodology/build baselines are excluded |
| PSI contributors | `stability_index_samples` (input_snapshot) | Top 3 coins driving PSI severity by absolute market impact (\|bps\| x mcap x factor). Finite signed deviations, including above-peg values over 10,000 bps, retain their sign; finite positive cap, finite nonnegative factor and the existing sample freshness gate still apply |
| Yield anomalies | `yield_data` selected rows scoped to the served rankings generation | Active `warning_signals`, APY vs 7d/30d averages, venue (`yieldSource`), pool TVL (`sourceTvlUsd`), base/reward APY split (`apyBase`, `apyReward`), and `excessYield`; mcap ≥$10M and APY <500%; top 5. `collectYieldAnomalies()` in `worker/src/cron/daily-digest/collectors-risk.ts` owns admission. The served generation must pass the rankings endpoint's publication contract (published status, schema version, payload/row clock identity); a staged, failed, incomplete or clock-mismatched envelope is unreadable, withholds yield evidence and degrades as `yield-published-generation`. |
| DEX liquidity shifts | `dex_liquidity_history` | Day-over-day score changes >=8 points; TVL comparison; filtered to mcap ≥$10M. Every pair must clear the [liquidity admission gate](#dex-liquidity-admission-gate) before it becomes editorial evidence |
| Cross-day trends | `daily_digest` (archived input_data) | Up to 7 non-weekly rows from the last 7 days for PSI, total mcap, and Bank Run Gauge trajectories; requires >=3 rows, not distinct UTC dates |
| Data quality | collector status + window metadata | Degraded collectors, cache age, PSI source time, mint/burn and blacklist windows |
| Recent digests | last 7 non-weekly rows from `daily_digest` | Passed to LLM to enforce daily variety |
| Cause context | `shared/data/annotations/coins/*.json` via `shared/data/annotations/curated-annotations.ts` | Primary-sourced annotations for depeg-set coins, timestamped from 90d before event start through collection time, rendered as `CAUSE CONTEXT`; the model must not invent causes beyond the curated list |
| Standing conditions | derived from `topDepegs` | Chronic ledger: ongoing depegs ≥48h old (`standingConditions[]`) with day counts and live deviation — served through `/api/daily-digest`/snapshot, rendered as a compact "Standing:" strip on digest pages that keeps the signed deviation (above-peg positive), and appended as one deterministic line to the Telegram edition |
| Digest intelligence | current `DigestInputData` + latest archived `input_data` | Deterministic risk tape, what changed since yesterday, prior next-trigger outcomes, next triggers, calm-day frame, and editorial audit |

Cause-context dates are admitted by the shared strict calendar/UTC parser before annotation loading completes. Impossible days and invalid clocks fail with the coin ID and entry index rather than shifting an event into a different digest window; valid date-only values mean UTC midnight, and full UTC timestamps retain fractional seconds at millisecond precision.

`DigestInputData` is defined in `shared/types/digest.ts` and imported by the digest cron, digest snapshot API, and frontend snapshot hook. Its optional `aggregateUniverse` marker preserves compatibility with archived pre-cutover rows.

A peer-relative incident peak carries `peakBasis: "peer-relative"` in active depeg evidence whether it comes from the effective fragment or an earlier constituent. The prompt, editorial candidates and dated digest snapshot name the peer median for historical peak figures, including when the peak is the fallback for an unavailable current deviation.

Partial mint/burn valuation is admitted only when the full-cohort score interval preserves the gauge band, all numeric gauge regime decisions (strict cutoffs at -50, -20, and -10) and risk-tape tone; otherwise the section is withheld with regime-critical quality notice `mint-burn-gauge-valuation-partial` (without degrading completed execution), because missing valuation cannot imply CALM or produce an exact gauge tape value. Small robust partial cohorts retain their numeric scored-cohort value and named quality reason; withheld flow claims remain unavailable. A published null gauge omits the flow section with quality reason `mint-burn-gauge-unavailable` and, like missing, malformed, expired or failed gauge reads, is regime-critical: classification may retain observed stress from other inputs but cannot publish CALM (the existing unavailable-input floor is WATCHFUL).

Optional source fields are populated only when their evidence exists; absent evidence is not a measured empty result.

`safetyMap` is another optional, archive-compatible field. It stores the exact dated image URL, manifest capture (including the validated summary), and `current` or `carried-forward` freshness with whole-day age. It is persisted only when the summary is complete and capture-matched and the edition's canonical `safetyContext` is available; older rows and degraded editions omit it.
`shared/types/digest-safety-map-contract.ts` owns the shared map field shapes and three distinct profiles: strict canonical Zod trims text and rejects unknown keys; canonical readers preserve text and project admitted fields; archive readers additionally admit relative dated URLs, legacy summary locations and missing age (projected null). Archive projection does not import the full digest/Safety schema graph. Reader coverage reconciliation and invalid optional-summary omission remain separate from strict structural validation.

See [Deterministic intelligence evidence policy](#deterministic-intelligence-evidence-policy) for full-evidence matching, recovery admission and comparable observations.

The digest intelligence pass runs after editorial candidates are built and before the LLM prompt is assembled. It adds:

- `riskTape`: compact reader-facing state for PSI, active depegs, Bank Run Gauge, DEWS, and the largest supply mover.
- `storyClusters`: multi-signal coin clusters (combining depegs, DEWS, liquidity, flows, supply, yield, and redemption backstop exit context) plus a `market-macro` cluster so the writer synthesizes connected stories instead of listing isolated telemetry.
- `dataNotes`: deterministic footer notes for routine coverage caveats (band-stable partial gauge valuation, partial 7d baseline coverage, standing depegs) kept out of narrative prose.
- `changeSummary`: deterministic "what changed since yesterday" buckets (`newSignals`, `worsenedSignals`, `improvedSignals`, `resolvedSignals`, `repeatedSignals`) derived from the previous archived input.
- `forwardLookOutcomes`: evaluation of yesterday's `nextTriggers` against today's input (`hit`, `missed`, `pending`, `expired`, `unavailable`); unavailable evidence is retained for audit but never counted as a hit or miss.
- `nextTriggers`: optional band-anchored Watch Levels for depeg bps, supply velocity, DEWS, gauge, PSI, yield cooling and DEX follow-through, phrased in market/holder stakes rather than newsroom lead mechanics. Yield-cooling triggers arm only when current APY meaningfully exceeds the cooling target (no pre-satisfied triggers). Supply triggers carry the measured asset's `stablecoinId`; symbol fallback applies only to archived rows without one. The complete armed condition is sticky: metric, comparator, threshold, target, label and rationale stay together even when a new daily candidate reverses direction or evidence is unavailable. Only lifecycle repetition advances, and the condition sentence is rendered from that retained tuple. A hit or daily-evaluated miss re-arms from the new candidate; the existing three-edition TTL releases an unhit trigger's slot (pending outcomes become `expired`, while unavailable evidence remains `unavailable`). Depeg thresholds use live deviation. A new incident start time for the same asset, including the first known start after an undated observation, arms a fresh threshold and restarts the three-edition lifetime. The prior trigger outcome stays unavailable across incidents or when identity is unknown. This policy applies prospectively without changing trigger IDs or archived editions.
- `calmNarrativeFrame`: a fallback editorial frame emitted only when `classifyRegime` resolves to `CALM`, so quiet days explain what changed, what did not happen, and what would shift the market.
- `editorialAudit`: added after the LLM response is parsed; stores top/usable/suppressed/momentum candidate ids, required lead ids, declared `leadSignalId`, used candidate ids, and quality issue codes.

Digest pillar reads use the accepted cohort; identity/FTQ use the score index. Both bind publication and health. Missing or mismatched cohorts are unavailable with a machine-readable reason. Held/unavailable states stay explicit; public bytes stay unchanged.

The digest's Flight-to-Quality collector uses `buildFlightToQualityClassificationFromV9Snapshot()` from `worker/src/lib/flight-to-quality-classification.ts` via `worker/src/cron/daily-digest/mint-burn-ftq.ts`, matching `/api/mint-burn-flows`. An unproved 24h scan window degrades it; unresolved or unknown flow classification withholds FTQ with its classification reason. Valuation-only gaps use the bounded detector.

See [Bank Run Gauge producer contract](#bank-run-gauge-producer-contract) for publication consumption and freshness handling.

Flow captures retain original closed-hour windows and independent publication/body clocks; unavailable legacy provenance stays null. [Flow provenance details](#flow-provenance-details) never infer generation identity from a timestamp.

DEX claims pass collector comparability, independent editorial corroboration and publication suppression gates; producer visibility alone is insufficient. Appendix gates hold exact rules: [DEX liquidity](#dex-liquidity-admission-gate); [mint/burn pressure](#mintburn-pressure-admission-gate).

### LLM call

Both jobs wrap the shared 12-minute LLM deadline in a 14-minute cron budget: two minutes remain for persistence, distribution and logging, plus one before the platform's 15-minute ceiling. D1 lease TTL adds 60 seconds to the effective wrapper budget. Both digest jobs use `heartbeatSec = 30` / `maxRenewFailures = 3`, defined as the shared `LONG_RUNNING_LEASE_OPTIONS` in `shared/lib/scheduled-runner-registry.ts` and attached to the digest task policy; jobs without `leaseOptions` retain the TTL-derived defaults.

- **Model:** daily typed configuration defaults to `claude-opus-5-5` (Claude Opus 5.5) at `https://api.anthropic.com/v1/messages`, with adaptive thinking (`thinking.type = "adaptive"`) and `output_config.effort = "high"`. Editions retain requested/served model and effort to audit voice drift across server-side refusal fallback.
- **Reasoning:** no `budget_tokens` or sampling parameters are sent.
- **Timeout:** one edition-wide 12-minute `ANTHROPIC_TIMEOUT_MS` covers original/corrective legs, HTTP retries, backoff and stream reading; corrective work never restarts it. The 11-minute per-attempt fetch timeout bounds headers only (`fetchWithRetry` clears it when headers arrive).
- **Streaming:** Requests set `Accept: text/event-stream` and `stream: true`. This is part of the Worker runtime contract: Opus adaptive thinking can take minutes before emitting text, and streaming keeps the subrequest active with early headers/ping events during long thinking phases.
- **Max tokens:** `DIGEST_MAX_TOKENS` = 16000 for both jobs (thinking + visible output). `DIGEST_MAX_EDITION_OUTPUT_TOKENS` = 32000 is enforced by reserving a full request ceiling before each HTTP attempt. Known output usage is charged across `usage.iterations`; a fetch-level failure or successful stream without final usage is charged the full request ceiling, while an HTTP rejection is charged no output. A corrective request fits after one completed first pass within its ceiling, but prior billed retries or fallback iterations can consume that headroom. See `worker/src/cron/digest/llm-request.ts` for reservation and model-price accounting. This is a per-invocation output budget, not a dollar or calendar-day cap; manual force-runs and weekly resumes have independent budgets, and server-side fallback may bill several iterations in one request. `stop_reason=max_tokens` remains a hard failure. Under the heavy profile the edition budget is `DIGEST_HEAVY_MAX_EDITION_OUTPUT_TOKENS` = 64000 (see below).
- **Generation profile:** `digest:llm-profile:daily` / `digest:llm-profile:weekly` in D1 cache select `standard` or `heavy`, once per edition through `resolveDigestLlmProfile()` in `worker/src/lib/digest-llm-profile.ts`. A missing, invalid or unreadable value selects standard. Heavy runs the standard draft (including its hard-issue corrective), then an independent evidence audit (`worker/src/cron/digest/heavy-review.ts`) against the same evidence packet, and runs one writer revision only when the audit found unsupported/contradicted/misleading claims or validators found hard issues (passing findings, validator notes and the last seven bodies). Audit verdicts are supported/unsupported/contradicted/misleading. Deterministic validators remain publication authority: more hard issues, unparseable revision, heavy-stage failure/refusal or time/token skip keeps the draft. Audit must start before half the 12-minute deadline, revision before 75%; both share a deadline 30 seconds inside it and never record circuit-breaker outcomes. `digest_meta.llm.profile`, `copyServedModel` and `digest_meta.heavy` retain profile, published-copy model, outcome, bounded findings/verdict counts and replaced draft.
- **Overload retries and dropped streams:** Anthropic `529 Overloaded` responses retry at most 2 times (3 attempts total), bounded by the 12-minute edition deadline. A stream that ends before `message_stop` is a dropped connection: its fragment is never parsed, and it is retried the same way while the edition budget still covers a full request.
- **Refusals:** requests enable Claude-API server-side fallback with `fallbacks: "default"` and beta header `server-side-fallback-2026-07-01`. This preserves streaming and one outer timeout; a client-side second-model call could overrun the 12-minute Anthropic, 14-minute cron or 15-minute scheduled-trigger bounds. After a mid-output handoff `message_start` still names the requested model, so the served model is read from the `fallback` content block and the `fallback_message` entry in `usage.iterations`. A final streamed refusal discards partial text, records nullable `stop_details.category`, publishes no edition, and does not affect the infrastructure circuit breaker.
- **Attempt telemetry:** [per-attempt audit fields](#llm-attempt-telemetry) survive in run metadata and successful editions; soft quality issues never fail a run.

Prompt assembly is owned by `worker/src/cron/daily-digest/prompt/`, factual supply rules by `worker/src/cron/daily-digest/prompt/policy.ts`, editorial registers by `shared/lib/editorial-style.ts`, and validation/vocabulary by `worker/src/cron/daily-digest/response.ts`. These sources own clause wording, density, structural and variety checks. The pipeline retains these evidence/publication boundaries:

- Supply, TVL and vault NAV are different quantities: a supply contraction or mint/burn event alone proves no withdrawal, capital flight, lost backing or bank run, so preserve measured signals and require independent evidence for causal attribution. Protocol-internal deployment may burn base tokens without reducing protocol assets, and the prompt cannot substitute TVL or double-count base tokens held by a wrapper.
- Editorial candidates use a total order: unsuppressed before suppressed; artifact risk `none` → `low` → `medium` → `high`; descending impact within each risk tier; then ascending stable candidate ID. Risk wins at every impact gap, for every kind; the pair-dependent 25-point window is not used. Lead selection respects that order among eligible candidates, not raw evidence, while suppression, corroboration and narrative eligibility remain intact. `shared/lib/digest-lead-policy.ts` separately owns critical depeg quotas: ≥2,500 bps on ≥$50M or ≥5,000 bps on ≥$10M bypass chronic suppression; ≤48h-old eligible criticals may hard-lead within two-consecutive/three-in-seven quotas. Fresh same-basis worsening ≥500 bps requalifies regardless of quota. Older unchanged/exhausted events require soft mention, not another headline; unresolved hard lead requirements block external delivery after retry. Severity uses fresh live deviation or explicitly flagged peak fallback, and a hard requirement pins the critical coin's own candidate id.
- `nextTriggers` are conditions, never prior observations. A model may paraphrase an armed condition but cannot turn an unchanged threshold into measured narrowing. `changeSummary` and `forwardLookOutcomes` retain measured change and hit/miss/pending/unavailable distinctions.
- Map census prose requires complete capture-matched summary and canonical safety context. Quote only injected tier statistics and the depicted UTC date, including carry-forward; census is stock, while `gradeTransitions` alone establishes per-coin movement. Missing/partial/mismatched maps add no map language.
- Regime uses PSI, impact-weighted active depegs, gauge, FTQ and ALERT+ cap, not raw coin count. Every canonical `PsiConditionBand` has an exhaustive editorial regime and tape-tone mapping; MELTDOWN is CRISIS/critical, while the other established mappings are unchanged. Depegs older than seven days contribute only after worsening since the previous edition. Missing regime-critical evidence cannot certify CALM. Suppressed/chronic/weak signals cannot be dramatized into fresh crises. The regime is an internal writing register: the model sees only `DIGEST_WRITING_REGISTER` (urgent, focused, observant, quiet), never the regime labels. Copy naming TENSION or WATCHFUL raises the hard `internal-register-word` issue; calling the market a regime at CRISIS or CALM (also PSI and DEWS band names) raises the soft `regime-band-phrase` issue, because market state is PSI's published band. Model-visible candidate, trigger and calm-frame copy names the PSI band, never a regime frame.
- Validators bind required fields, structural/word budgets, lead requirements, evidence and safety copy before persistence. Soft forward-look/variety issues are telemetry-only, never grounds for retry/rejection; universal prose rules belong to the style gate.

**Factual numeric quality gate.** Bind price/deviation claims to one coin and the same current quote domain before severity. Compare each magnitude with the observed price and signed current deviation, not merely with the other claimed number: a self-consistent invented pair still hard-fails. Quote precision supplies rounding tolerance; no universal $1 peg is inferred, and dollar claims never bind native-unit evidence. Historical pairs and ambiguous amount roles/coins (supply, cap, flow or multi-coin sentences) remain advisory. One bounded corrective retry applies; unresolved hard copy is blocked with no delivery.

- **Output:** raw JSON `{ "title": "...", "extended": "...", "text": "...", "meta": { "lead": "...", "tone": "...", "coins": [...] } }` — no markdown fences

### Editorial style gate

The daily and weekly prompts derive their voice and register rules from [Pharos Editorial Style](./editorial-style.md) through `buildEditorialPrompt(register)` in `shared/lib/editorial-style.ts`. The prompt and scanner use the same policy records.

Pass 1 scans the model-owned `title`, `text`, and `extended` fields before any compatibility mutation or persistence. Each finding records its rule id, severity, field, excerpt, and position. Hard findings count as `would-block` events. Advisory findings feed telemetry and review and never block.

The gate mode comes from two validated D1 runtime values: `digest:style-gate-mode:daily` and `digest:style-gate-mode:weekly`. Each kind reads only its own key, and a missing or invalid value fails safe to `shadow` independently. The Access-authenticated `POST /api/trigger-digest` action accepts one explicitly scoped update, such as `{"styleGateMode":{"daily":"enforce"}}`; an unscoped string, unknown kind, invalid mode or two-kind update is rejected, and the response returns the full effective `{daily, weekly}` state. No deploy is needed after these controls exist. For the selected kind, shadow keeps `stripForbiddenDashes` active after the trustworthy raw scan and does not block an edition on a style finding. Enforce disables the repair and lets unresolved hard findings block after the corrective retry. The repair covers the same U+2012 through U+2015 range as `no-clause-dash`.

Mode updates are mode-only: they write only the selected kind's key and never queue `digest:force-run-request`. Force-running a daily edition requires a separate trigger with an empty body, `{}`, or `{"kind":"daily"}`; it is not a weekly readiness sample. The next scheduled edition is the first enforced observation. A D1 read failure propagates rather than falling back to shadow. If the mode write commits but the subsequent read/response fails, reconcile both exact keys and the original idempotency record before a new mutation; an HTTP error is not proof of rollback.

The [shadow telemetry](./runbooks/blocked-digest-edition.md#read-shadow-telemetry) and [promotion/rollback](./runbooks/blocked-digest-edition.md#promote-or-roll-back-enforcement) contracts own bounded `digest_meta.editorialStyleGate`, complete first-pass booleans, readiness windows, continuity resets, approvals and kind-local changes. Missing/truncated detail is not clean evidence; never pool daily/weekly observations.

The corrective retry identifies the failed rule, field and excerpt, preserving unaffected fields. It skips after half the Anthropic timeout or without a full request's token headroom. Enforce telemetry retains skip reasons; shadow-only style findings never trigger correction.

Wrapper-owned findings are scanned under `delivery-wrapper` against the fully rendered X or Telegram payload immediately before send/enqueue. Model-owned spans are masked from this second enforcement decision because they have already passed their own mode-aware gate. A hard wrapper finding returns `skipped: editorial-style-wrapper` only for that channel, records bounded `wrapperEditorialAlerts` in cron metadata, and never calls the model. Telegram scans the cemetery appendix separately with the named `literal-cemetery` exemption; the remainder of the rendered payload receives no cemetery exemption. The Worker stores `editorialStyleVersion` and `editorialStyleHash` on each current edition, and the archive API returns those fields as copy provenance. Legacy editions without stored fields are surfaced as `pre-policy` at the API and UI read boundary. Archives remain historical record, byte-identical, and are never edited or retroactively tagged. See [`runbooks/blocked-digest-edition.md`](./runbooks/blocked-digest-edition.md) for operator triage.

## Failure handling

Whole-source failure keeps the prior lifecycle queue. A successful partial collection preserves only matching unobserved incident flags. Queue assembly time and each flag's original evaluation clock remain separate, with an unknown price clock for legacy flags that omit it.

Daily and weekly generation return the same reasoned terminal outcomes: an open Anthropic circuit is `degraded` with `metadata.reason = "anthropic-circuit-open"` and `itemCount = 0`; missing Anthropic credentials intentionally skip paid generation as `skipped_neutral` with reason `missing-api-key`. A recent daily edition (`recent-digest`), insufficient current-week coverage (`insufficient-current-week-digests`), or unavailable assembled weekly input (`weekly-input-unavailable`) also returns a named neutral skip. These no-generation paths never advance `outputPublishedAt`. Missing required delivery-channel credentials retain their degraded delivery policy, and completed publication with only advisory quality findings remains successful with `metadata.quality`.

If parsing or content validation produces hard issues, the worker sends one corrective retry to the configured model containing the hard checks plus the failed response itself, so the model fixes the flagged problems instead of regenerating blind. Style hard findings use the same retry when enforcement is active; in shadow they remain telemetry-only. Soft-only content issues never trigger a retry. A `stop_reason=max_tokens` stream is treated as a hard failure before parsing. A `stop_reason=refusal` is a distinct policy outcome: pre-output and mid-stream refusals both discard text, skip publication, retain the classifier category for operators, and never count as Anthropic circuit failures.

When a blocking hard issue remains after the applicable retry, the digest row is stored with `digest_meta.qualityGate = "blocked"` for operator inspection: blocked rows are excluded from every public read endpoint, from edition numbering, from recent-copy variety context, and from lead-streak history because they never reached readers, and external delivery is skipped as `quality-gate`. Style-only findings in shadow do not set `qualityGate = "blocked"`. Advisory findings remain visible in run metadata without changing cron health. `meta.coins` labels are cross-checked against the copy (`meta-coins-mismatch`).

`suppressed-lead` is a hard issue: a declared `meta.leadSignalId` that resolves to a suppressed editorial candidate fails validation instead of publishing. See [DEX liquidity admission gate](#dex-liquidity-admission-gate).

The active-depeg collector also computes **lifecycle review flags** over the full open-event set (`worker/src/lib/depeg-lifecycle.ts`): `stalled-collapse` (open ≥21d at ≥2,500 bps live deviation) and `chronic-shallow` (open ≥30d under 300 bps). USD-quote events measure against the current authoritative peg reference; native-quote events measure against the event-native reference. Flags are persisted to the `depeg:lifecycle-flags` cache entry and appended to cron metadata as `lifecycle-review: SYMBOL:kind|…` for owner review — see [`runbooks/depeg-lifecycle-review.md`](./runbooks/depeg-lifecycle-review.md). A failed active-depeg read, a stale stablecoins price cache, an open event without readable supply, or an open USD event without a usable current reference (`active-depeg-reference-unavailable`) leaves the prior cache entry in place instead of writing a fresh empty queue. Flagging never freezes or closes anything automatically.

Digest generation now fails closed on stablecoins-cache availability: if the cached stablecoin payload is missing, malformed, or otherwise non-`ok`, the cron returns `status: "degraded"` and skips regeneration instead of synthesizing a false zero-mcap digest.

Safety-score enrichment also uses explicit degraded semantics. When the expected active publication is unavailable, mismatched, held or past the 7200 s consumer budget (`v9-snapshot-stale`), the digest still renders from the remaining inputs, but the safety section and grade movers are omitted and `safetyContext` records the expected model and reason. Healthy output carries the full model, schema, methodology/policy, evaluation-build, base-input, and publication-generation identity. The shared hard validator rejects Safety Score, report-card, grade/rating, V9-pillar, or binding-cap claims when an identified publication is unavailable, so the standard corrective retry can remove that topic; the final post-generation gate repeats the check as defense in depth. A degraded edition is deliverable only when its copy is safety-free. At delivery, an exact-identity match whose accepted publication has left that budget is retried as unavailable, never sent.

All collectors now distinguish "no signal" from "collector failed". If the active-depeg, blacklist-activity, supply-velocity, resolved-depeg, mint-burn, liquidity-shift, PSI-contributor, total-mcap-ATH, historical-context, cross-day-trend, DEWS-stress, grade-transition, or yield-anomaly queries error, `generateDailyDigest()` still stores the digest but:

- returns cron `status: "degraded"`
- appends the collector key to the cron metadata string
- stores the collector keys in `input_data.degradedSources`

Regime-critical degraded sources (active depegs, PSI, supply, Safety) also raise the digest-publication watchdog's `daily-inputs`/`weekly-inputs` condition, and the weekly recap escalates only those regime-critical members of `degradedSourcesThisWeek` into its degraded reasons rather than reporting a clean run; chronic partial-cohort supply metadata (for example `supply-current-unavailable`) stays recorded on the persisted input for the prompt and watchdog, never a standing cron condition.

The watchdog distinguishes missing edition rows from readable inputs and unreadable evidence. Missing rows remain owned by row-presence conditions; valid objects may omit empty degraded-source arrays. Malformed input JSON, non-object inputs or daily `dataQuality`, and present degraded-source fields other than string arrays keep the input condition stale with `digest-input-data-unreadable`, so they cannot report recovery.

Staleness degrades without implying currency. PSI samples older than 2h record `psi-sample-stale`; fallback admits a completed daily observation window ending ≤24h ago, not a midnight key treated as publication time. Future clocks are rejected. Without either source, `stabilityIndex` is null and regime-critical `psi-unavailable` prevents CALM. PSI contributors older than 2h are dropped; stablecoins generations outside the 1,800-second consumer budget (`STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC`) record `stablecoins-cache-stale` and withhold live severity (individual USD quotes likewise enforce the 1,800-second `DEPEG_PRIMARY_PRICE_MAX_AGE_SEC` ceiling, while native-peg quotes keep the six-hour `PSI_NATIVE_EVIDENCE_MAX_AGE_SEC` policy); yield rows older than 24h are filtered.

A failed read is never published as an optimistic observation. `classifyRegime()` floors the regime at WATCHFUL whenever `degradedSources` names the active-depeg, DEWS-stress, or Bank Run Gauge collector, whenever the FTQ classification is unavailable, or whenever a counted active depeg is missing from the capped/sized detail list, so a collector that could not read (or a withheld detail row) cannot publish CALM; an accepted DEWS generation older than two `compute-dews` intervals is withheld as `dews-published-generation`. The risk tape prints "Unavailable" rather than "No active peg breaks" when the active-depeg query failed; and an absent prior DEWS generation publishes `yesterdayBandCounts: null`, which the prompt renders as "vs yesterday: unavailable" instead of an all-zero band distribution. On the weekly side, `rollupDigestInputs()` publishes `null` for every cross-day total that does not have all seven daily editions behind it, and the weekly prompt prints `N/A (n of 7 daily editions)` rather than a partial sum presented as a week. A coin without a `circulatingPrevWeek` bucket leaves both sides of the 7d supply aggregate instead of having its absent baseline published as full-size growth.

Weekly cross-day totals also require observed coverage **per metric**, not just seven edition rows. Active-depeg query failures withhold active observations; either active or resolved query failure withholds reconstructed unique signals; blacklist and grade-query failures withhold their respective totals. The input carries `metricUnavailableReasons` and the prompt names these reasons rather than publishing zero. Legacy missing blacklist accounting is unavailable because older editions omitted sub-threshold freezes. Healthy zero-event days now retain explicit accounting, while any unpriced events qualify the weekly dollar sum as an **at-least known subtotal**, never an exact affected total.

The daily digest uses the [projected incident peak](./depeg-detection.md#get-apidepeg-events) for open grouped rows. A reviewed dispute anywhere in the incident family limits the digest to the open row's own historical peak. Active severity uses the historical peak only when the current deviation is unavailable. The peak price fields identify the peak's own quote domain, which can differ from the current observation's domain. A borrowed peak with an unavailable or nonpositive price keeps its deviation and leaves the price field absent. Resolved rows use their stored peaks.

The resolved-depeg collector's window and its published label agree: candidates are bounded to `nowSec - ONE_DAY` and tracked ids are constrained in SQL without a row cap. Closure classification and observed market-cap/peak thresholds then run before the top-five presentation slice, so ineligible large-peak rows cannot crowd out a qualifying tracked recovery. Blacklist events whose amount could not be read publish as unknown rather than `$0`, and are not suppressed as zero-dollar activity.

Change detection and trigger matching key depegs by `stablecoinId` (falling back to symbol only for archived rows without ids), so two tracked coins sharing a symbol can no longer produce fabricated cross-coin movement in `changeSummary` or forward-look outcomes. Depeg candidate `novelty` is computed from the day-over-day live-deviation delta (`new` ≤24h, `worsening`/`improving` at ±100 bps, `chronic` when old and unchanged) instead of labeling every unsuppressed depeg "worsening".

---

## Storage

**Table:** `daily_digest` — DDL and indexes are owned by `worker/migrations/0000_baseline.sql` and later additive migrations; object names are inventoried in `worker/migrations/EXPECTED_SCHEMA.txt`. The paragraphs below own `input_data` and `digest_meta` semantics; `generated_at` is Unix seconds, `digest_text` the tweet-sized published text, `digest_title` the headline and `digest_extended` the longer editorial.

The full `input_data` JSON is stored verbatim so detail pages can reconstruct the contextual snapshot for any historical date without re-fetching live data. It includes the deterministic intelligence fields listed above and the authored `safetyContext` when generated by the current pipeline. When one of the early collectors fails, `input_data.degradedSources` records the failed collector keys (`active-depegs-query`, `blacklist-activity-query`, `supply-velocity-query`, etc.).

The `digest_meta` column stores structured metadata about editorial choices (lead signal, tone, featured coins) for variety enforcement across consecutive digests. It also stores `editorialStyleVersion` and `editorialStyleHash` for current editions. Older rows without style provenance remain absent and are surfaced as `pre-policy` at the API and UI read boundary; they are never edited or retroactively tagged. Older rows with `NULL` `digest_meta` fall back to raw text comparison.

Retention policy: `daily_digest` is a product archive kept forever. The public archive/detail pages, static digest sync, recent-copy context, cross-day trends, and the total-mcap ATH collector all read historical rows. Do not add age-based pruning unless ATH and archive dependencies are materialized first or an explicit public-output change is accepted.

`telegram_digest_outbox` is the delivery ledger, not the editorial archive. Successfully sent rows are retained for 90 days and pruned in bounded batches by the five-minute drain. `execution_unknown` and `failed_permanent` rows remain until operator reconciliation so uncertainty is not erased by retention cleanup.

---

## API Endpoints

Public read endpoints do not all share the same cache profile: `GET /api/daily-digest` and `GET /api/digest-archive` use the standard 5-minute edge profile, while `GET /api/digest-snapshot` is treated as archive data for an elapsed UTC day (`s-maxage=86400, max-age=3600`); a day still in progress omits `blacklistSummary` and uses the standard profile because its cohort is not complete. An archive page with no served public edition (empty table or only internal sentinels) publishes the documented unavailable clock (`X-Data-Age: unavailable`) and `no-store`, never the request time. The bounded homepage promo is site-only and uses the standard profile. The manual trigger endpoint is admin-only. See [API Reference](./api-reference.md) for public response shapes and [Worker Infrastructure](./process/worker-infrastructure-appendix.md#digest-promo-transport) for the internal promo transport.

| Endpoint | Description |
|----------|-------------|
| `GET /api/daily-digest` | Latest digest only, with compact `riskSignal`, `riskTape`, change/outcome summaries, and structured next triggers when stored input data has them |
| `GET /api/digest-archive` | Bounded interactive archive (latest 365 rows); `?history=all` opts into complete-history cursor pages, including compact PSI/mcap/risk summaries plus stored `riskTape`, `nextTriggers`, and forward-look outcomes parsed from input data |
| `GET /api/digest-promo` *(site-only)* | Latest public daily title, edition number, generation/UTC slug and rendered excerpt, plus at most two preceding daily title/number/generation/slug records; no full archive bodies or intelligence |
| `GET /api/digest-snapshot?date=YYYY-MM-DD` | Input data + provenance-filtered depeg (`depeg_events_with_provenance`, excluding `disputed`/`false_positive`) and blacklist context (batched via `db.batch()`) for a daily digest date — used by SSG detail pages; cached as archive data (`s-maxage=86400, max-age=3600`) |
| `GET /api/digest-snapshot?date=YYYY-MM-DD-weekly` | Selects the weekly row, returns its last daily input as `inputData`, first daily input as `prevInputData`, and true 7-day rollup metrics in `weeklySummary` (`psiRange`, `mcapRange`, `gaugeRange`, `uniqueDepegSignals`, `blacklistSummary`, `forwardLookScoreboard`, `topRiskSignals`, `degradedSources`) |
| `POST /api/trigger-digest` *(admin)* | Mode/profile-only controls persist independently without queueing generation. A separate empty-body/`{}` request defaults to daily; `{"kind":"weekly"}` queues weekly only on Monday UTC. Both generation requests return `202` after persisting a bounded latest-intent-wins D1 intent, not after running Anthropic or delivery. The five-minute scheduled poll executes under the selected job's lease and scheduled-event budget; the ordinary HTTP request must not carry long-running work. See [Distribution status logging](#distribution-status-logging) for claims, retry, dead-letter and outcome semantics, and [API Reference](./api-reference.md) for exact bodies/authentication. Automatic weekly recovery starts at 08:48 Monday UTC, capped at three generations including the 08:33 slot; an explicit weekly request has its own three-attempt cap. A weekly intent expires at the end of its requested Monday UTC (including delayed Monday-slot delivery), retaining `weekly-edition-expired` dead-letter/poll evidence without another generation or last-trigger-result update. Expected enqueue-to-poll latency is ≤5 minutes. |

On dated article pages, `DigestSnapshot` mounts its immutable date-keyed query only when its reserved `LazySection` reaches the viewport. The article itself remains static/crawlable; captured evidence and unavailable states are unchanged once the snapshot is admitted.

Snapshot responses add optional nullable `comparison` with the actual captured `fromDate` and `toDate` plus `supplyComparable`. Daily comparisons use the previous available daily capture, even across missed dates; weekly comparisons retain the stored first-to-last daily endpoints. Missing or invalid endpoint dates withhold the interval. Market-cap deltas require complete, nonempty coverage at both endpoints, the same aggregate universe and observed count, and matching nonempty membership fingerprints; two numeric amounts or equal counts alone never establish comparability. Legacy counts-only captures therefore retain qualified amounts but no total-change claim. Visible deltas name both endpoint dates, never assume “yesterday.”

The snapshot's seven-day amount and percentage use the producer's matched cohort (`mcap7dDeltaCoverage`), not the whole-market total. Its prior cap is `coveredMcapUsd - mcap7dDelta`; missing coverage or an empty cohort withholds the change, and a nonpositive prior cap withholds the percentage. The producer's underlying delta is unchanged, except that when no core coin carries both a current and a prior-week supply bucket (or the stablecoins cache is unavailable) the daily producer stores `mcap7dDelta: null` instead of a zero, and the daily prompt reports `7-day market cap change: unavailable (no-7d-comparison-pairs)`. Measured-flat and observed-zero-baseline changes keep their dollar amount (the latter without a percentage), partial cohorts keep their counts, and the snapshot API projects a legacy stored zero over an explicitly empty cohort as `null` in daily and weekly current/previous input without rewriting stored rows. The snapshot schema accepts `mcap7dDelta` as a number, `null` or absent in current and previous daily and weekly inputs, and a `null` renders as `7d matched-cohort change: —`. The weekly prompt does not print the field.

`DigestSnapshotResponse.blacklistSummary` (`shared/types/digest.ts`) is an optional full UTC-day aggregate over the canonical public blacklist cohort (unsuppressed, one row per canonical log identity), independent of the latest 50-row `blacklistEvents` display sample. It publishes `totalEvents`, `valuedEvents`, `unavailableAmountEvents`, and nullable `knownAmountUsd`. With partially valued events, the USD value is only the known subtotal; when a nonempty day has no valued events it is `null`, not `$0`. A successfully observed empty day retains zero counts and `$0`. An in-progress UTC day's summary is omitted until the day closes: the observed-so-far cohort is not the day's total. Legacy snapshots may omit the summary: totals and valuation are then unavailable, never reconstructed from the capped event sample. The current handler returns 503 if the aggregate row is absent.

Force-run enqueue is latest-intent-wins, not a queue: a new request replaces the single pending intent. Poll claims, terminal updates, malformed dead-letter writes and cleanup compare-and-swap the exact value read/claimed. Replaced runs record their own outcome without mutating the newer request.

Archive edition numbers are assigned independently for daily and weekly digests over the full non-blocked history before the response limit or cursor boundary is applied, with generation time and unique row id breaking ties. Internal sentinel rows retain their place in that history, while blocked rows never receive an edition number; therefore an older row leaving the response window cannot renumber an edition already published to X, Telegram, or a digest detail page.

Archive readers treat malformed optional weekly coverage dates as absent and keep the edition.

The archive projects only its consumed `input_data` fields in D1 before returning rows to the Worker: PSI, market cap, supply coverage, risk inputs, and the three exposed intelligence arrays. Weekly `dailyDigests` retain only each entry's date and nested active-depeg count/top-depeg list; risk selection still evaluates all candidates in their stored order. Missing fields remain omitted, explicit nulls and JSON types are preserved, and missing/malformed/invalid-root captures retain the existing decoder outcomes and diagnostics without transferring full raw captures. Snapshot/detail readers still load their own full evidence.

Complete-history mode returns at most 365 scanned rows per page and adds `pagination` (`horizon`, `total`, cumulative `scanned`, and nullable `nextCursor`). The first page captures an insertion-id upper horizon; continuation requests use `history=all&cursor=<nextCursor>` unchanged. Later inserts, including backdated publications, are excluded from that traversal and admitted on the next refresh. Edition numbering uses the full history within the same horizon on every page, and response freshness anchors to the archive's overall newest timestamp (`archive_latest_ts` window projection) rather than the current cursor page's oldest slice, so Page 2+ remains fresh and cacheable. Sentinels are hidden from `digests` but remain in scan progress, so even an empty public page can require continuation. Malformed cursors return 400; a changed row census or missing continuation page returns 409 and requires a fresh traversal. This is insertion-stable traversal, not a snapshot of in-place editorial mutations. Query-aware cache identity keeps default and cursor responses separate; authentication and the standard cache profile remain unchanged.

Archive traversal errors (400 invalid mode/cursor and 409 changed history) explicitly return `Cache-Control: no-store`, so a rejected traversal cannot be reused as an archive page.

The promo applies its three-row bound only after numbering the full non-blocked daily history via the same `ROW_NUMBER()` ordering used by `/api/daily-digest` and `/api/digest-archive` (generation time with unique row id breaking ties) and hiding internal rows. Weekly and blocked editions never appear. A successful empty read returns `latest: null` with `Cache-Control: no-store` and no invented producer clock; a failed or invalid read returns uncached `503` with `reason: "digest-promo-unavailable"`, never a successful empty archive. The current excerpt uses compact short copy, or only the first nonempty extended paragraph when short copy is blank.

An idle `digestTriggerPoll` with no pending force-run intent or due Monday recovery is a neutral conditional poll, not an omitted daily or weekly execution. Stale-slot reconciliation therefore creates no synthetic digest failure when neither child has durable progress. If a digest did start and left durable progress before losing ownership, the sweeper still records the real abandoned attempt using its original progress timestamps.

---

The digest archive and build-time snapshot expose `llm.servedModel`. The archive prefers `llm.copyServedModel`, then the last attempt’s `servedModel`. It uses the legacy `llm.servedModel` fallback only when there is no attempts array. Requested model configuration never fills missing provenance; historical editions without a recorded model keep the “Model not recorded” credit.

## Distribution

The daily digest never blocks on Safety Score map publication. A current manifest or one carried forward by up to two whole UTC days enables the dated map attachment; otherwise the digest still generates and delivers without map attachment or map prose. Attached and persisted URLs always use `manifest.date`, never `latest.png`, and carried-forward captions and prompts identify the date the poster depicts. A complete capture is resolved before generation so the same immutable `safetyMap` object feeds the prompt, stored web snapshot, and channel copy. Carry-forward is the fallback, not the plan: between 06:20 and 08:00 UTC the budget-only `safety-map-producer-kick` on the five-minute trigger poll dispatches the map workflow whenever the manifest is not today's, so the 08:29 edition normally carries today's map ([Safety Score Map](./safety-score-map.md#pre-digest-producer-kick)).

After the digest is stored in D1, it is posted to configured Twitter/X and Telegram channels. Delivery never removes the D1 digest record. The manifest's optional `mapSummary` enables deterministic channel prose only when its complete typed shape is valid and the digest has an available canonical Safety Score context. An absent, partial, malformed, or capture-mismatched summary still permits the image attachment but emits no map prose. Twitter/X persists a same-day delivery ledger (see below).

Existing-edition recovery reads durable X marker/ledger and Telegram outbox state, never weekly `digest_meta` delivery shadows. An open X circuit or pre-send Safety identity hold records a queued attempt without overwriting existing evidence. Missing X evidence refuses automatic resend; legacy X markers still mean already sent, while an unreadable ledger row is unknown, not already sent. Existing Telegram editions belong exclusively to the drain: resume does not reread appendices or rebuild payloads when the map changes. Daily generation and missing-outbox daily resume share one envelope builder for appendices, map/standing sections and credential diagnostics; unlike weekly recovery, the reviewed daily resume path may enqueue when no outbox exists.

### Web archive and sitemap policy

`/digest/` is the indexable archive hub and lists the featured daily lead beside the latest weekly recap above the filterable archive. Weekly recaps are the sitemap-listed unit. The latest 30 dailies have standalone HTML and Markdown with `noindex, follow`. Older dailies — and newly published daily or weekly editions during the recent publish window before the next static Pages rebuild — open via `functions/digest/[[path]].ts`, which calls `next()` first (zero per-request asset fetches on built pages) and issues a `302` redirect to `/digest/#date={slug}` for slugs inside the 48-hour publish window (`UTC today - 2d .. UTC today + 1d`) or listed in `retired-dates.json` (preserving genuine HTTP `404`s for nonexistent older slugs), where readers get the exact edition, any editorial correction, and its captured evidence or an unavailable state. `src/lib/digest-registry.ts` owns the standalone route set. Only standalone editions get social cards. Published weekly recap continuity remains a release gate.

The interactive archive defaults month filtering to `"All months"` so search works across the full loaded history, and narrows the visible wire table with URL-addressable `view` (`all`, `daily`, or `weekly`), `month`, and `q` (title/body search) parameters. These controls do not alter the server-rendered crawlable link index or the sitemap's digest membership. The RSS feed (`/feed/digest.xml`) emits paragraph-structured HTML (`<p>`/`<strong>`), prefixes weekly titles with `Weekly:`, includes corrections, and uses non-empty title fallbacks.

### Twitter

**File:** `worker/src/lib/twitter.ts`

- Auth: **OAuth 1.0a** signed with `crypto.subtle.HMAC-SHA1` (no third-party library)
- Format: `{title}\n\n{text}` — edition-number suffixes `(#N)` are omitted; exactly one `$` cashtag is injected in registry brand casing only for declared digest subjects (`leadSignalId`/`coins`, skipping ambiguous single-letter and prose-word symbols unless explicitly named and uppercase-matched); truncated to 270 chars if needed. Current-day attached maps omit redundant pointer copy; carried-forward maps reserve a compact `Map: DD Mon` suffix inside the 270-char budget. After durable main-post acceptance, a best-effort 1-line self-reply (`postDigestLinkReply`) attaches `Full breakdown & interactive data: https://pharos.watch/digest/{slug}/`.
- Endpoints: `POST https://upload.twitter.com/1.1/media/upload.json` for the PNG, then `POST https://api.twitter.com/2/tweets` with its media id (and optional self-reply).
- Mapped editions are all-or-nothing: a media upload failure is retried once, then aborts the tweet as a `definitive_failure` (no tweet was attempted, so the ledger's bounded retry path stays open) instead of degrading to a text-only post. The 5-minute `digestTriggerPoll` automatically drains retryable `queued`/`failed` X ledger entries within the 24-hour delivery budget without regenerating copy.

**Required secrets:**

| Variable | Description |
|----------|-------------|
| `TWITTER_API_KEY` | OAuth consumer key |
| `TWITTER_API_SECRET` | OAuth consumer secret |
| `TWITTER_ACCESS_TOKEN` | OAuth access token |
| `TWITTER_ACCESS_TOKEN_SECRET` | OAuth access token secret |

If any of the four are absent or blank, Twitter posting returns `skipped: no-creds`; the missing variable names are surfaced in structured run metadata, and the digest run is non-green rather than silently skipped. Twitter/X delivery is replay-safe per UTC date: `daily-digest.ts` atomically advances `daily-digest:twitter-sent:YYYY-MM-DD` through `queued` → `sending` → `sent`, `execution_unknown`, or `failed`. Success records the tweet id. A clear Twitter 4xx rejection enters `failed` and may retry up to three total attempts; timeout, network, ambiguous 5xx, lost sending ownership, or accepted-post persistence ambiguity enters or is treated as `execution_unknown`, retains the ledger marker, disables automatic retry, and emits a structured error with the manual reconciliation step. Legacy markers and terminal `sent` rows remain duplicate-safe; an unreadable ledger row is unknown, not already sent. If the ledger claim fails, Twitter/X delivery is not attempted, avoiding duplicate force-run posts during cache/D1 contention. When no acceptable map is available, the tweet remains text-only; when a map is selected, a media upload failure aborts the mapped tweet before creation and remains eligible for the ledger's bounded retry path.

### Telegram

**Files:** `worker/src/telegram/delivery/telegram.ts`, `worker/src/telegram/outbox/digest-outbox.ts`

- Auth: bot token embedded in the request URL (no OAuth)
- Parse mode: **HTML** — title is wrapped in `<b>`, link uses `<a href>`
- Delivery order: **headline-first** — text chunks send first via `sendMessage` so push notifications carry today's headline, followed (for mapped editions) by a silent (`disable_notification: true`) `sendPhoto` carrying the dated Safety Score map PNG and compact census caption:
  ```
  Pharos Daily Digest #N
  <b>{title}</b>
  <i>PSI {score} [{band}] · Gauge {score} [{band}] · DEWS {alert+} ALERT+</i>

  {extended}

  <blockquote expandable><b>Standing</b> · ...</blockquote>
  <a href="https://pharos.watch/digest/YYYY-MM-DD/">Read on Pharos →</a>

  [Silent follow-up photo caption]
  <b>Safety Score map · YYYY-MM-DD</b>
  ${total} graded across {gradedCount} coins · A: {count} ({share}%) · C/D/F: {count} ({share}%)
  ```
- Endpoints: `POST https://api.telegram.org/bot{token}/sendMessage` for text chunks (with link previews disabled when a map photo follows), followed by `POST https://api.telegram.org/bot{token}/sendPhoto` (`multipart/form-data` binary PNG upload fetched from the canonical dated map URL inside the Worker, `disable_notification: true`) for mapped editions

`extended` replaces `text`. Text chunks include the one-line telemetry strip (`PSI · Gauge · DEWS`) when available, grouped expandable blockquotes (`Standing` with signed deviation bps, `Tracking`, `Cemetery`, `Frozen`), and the article link. Map URL/date/caption/media state remain durable: text chunk acceptance persists before moving to the next chunk or follow-up photo, the Worker downloads the dated PNG (validating HTTP 200, `image/png`, and a 5 MiB cap) and uploads the bytes directly to `sendPhoto`, pre-connect map fetch failures return to `pending` as retryable without entering `execution_unknown`, and photo retries never resend accepted text chunks. Mapless editions remain text-only. Safe structural splitting stays below 4096 characters and persists every chunk before external requests.

Before the Telegram channel post is sent, `worker/src/cron/daily-digest.ts` also asks `worker/src/telegram/digest/digest-appendices.ts` for any pending deploy-diff notices. When present, those notices are appended beneath the digest body as expandable blockquotes, except the frozen list, which renders as plain lines:

- `New Cemetery Entries` for newly added cemetery rows
- `Tracking Changes` for newly tracked coins, split into live tracked vs pre-launch
- `Launched` for pre-launch coins promoted to active since the last post. A promoted coin is announced here once and removed from the tracked-additions queue, so it does not also appear as newly tracked. This is how launches reach users now that per-user launch alerts are retired.
- `Newly Frozen Stablecoins` for coins newly moved to the frozen set, each with its registry obituary (`frozenDetected`/`frozenSymbols` in appendix metadata).

Every free-form appendix field (symbol, name, header, footer) is dash-normalised before escaping, so curated data containing U+2012-U+2015 cannot trip the hard delivery-wrapper `no-clause-dash` rule and re-block later editions.

Active tracked additions are queued earlier by `worker/src/cron/sync-stablecoins.ts`, which diffs the just-built stablecoins payload against the previous `stablecoins` cache before the cache row is overwritten. That queue is then consumed by the next successful Telegram digest post, so tracked additions are not lost when the digest appendix snapshot key is missing or has to be reseeded. A previous publication backed mostly by CoinGecko fallback rows or restored rows (`supplyRestored`) is not a tracked-set baseline: a DefiLlama-outage publication restores the tracked coins CoinGecko cannot serve from the publication before it, but still omits those the restore cannot vouch for, so it cannot make those coins "newly tracked".

Appendix preparation returns deferred `successActions` for storage with the immutable edition; it applies only safe baseline seeds immediately, never delivery-success writes. The outbox alone commits those actions atomically with `sent` after accepted media and every text chunk. Each cache write repeats the terminal transition's exact edition/state/owner/generation/media/cursor predicate. Losing that fence changes neither appendix nor edition state; SQL failure rolls back the full batch. Failed, partial or ambiguous delivery therefore does not consume pending additions.

Tracked and launch notices use the `telegram:tracked-stablecoins-consumed` action key with evaluated IDs, keeping the stored `{key, value}` shape. Finalization subtracts only those IDs from the current pending set, preserving notices queued after preparation. Non-announceable tracked IDs retire silently without an empty heading; the snapshot diff announces a later return to active status. An older Worker stores the action harmlessly, allowing a repeat. The new finalizer ignores legacy pending-list replacement actions because their evaluated-ID baseline is unknown. Malformed pending data retains its value and timestamp and logs `invalid_tracked_pending`; the other success actions and `sent` still commit.

`digest-appendices.ts` uses cache keys `telegram:cemetery-snapshot`, `telegram:cemetery-footer-index`, `telegram:tracked-stablecoins-snapshot`, `telegram:tracked-stablecoins-pending` (sync-stablecoins queues newly active tracked IDs), `telegram:prelaunch-stablecoins-snapshot` (pre-launch IDs at the last post; an ID that is now active is a launch), and `frozen_ids_snapshot` (frozen IDs at the last post; an ID now in the frozen set is an addition; the literal key has no `telegram:` prefix). Seed/reseed identity snapshots without consuming queued tracked additions; append those on next successful post. Snapshot advancement is edition-bound and commits only after all exact chunks are accepted; retry reuses chunks and ambiguity preserves notices for reconciliation. Cemetery identity is stable dead-coin `id`; legacy `llama:*` and `symbol|deathDate|name` entries compare equivalent but new snapshots rewrite stable IDs only. Tracked identity is canonical Pharos ID.

Immutable edition storage, safety-identity admission (including the safety-free degraded exception), delivery states and terminal reconciliation belong to the [Telegram outbox contract](./runbooks/telegram-digest-outbox.md#contract). The five-minute digest-trigger slot drains due pending editions without rerunning Anthropic or re-rendering copy.

A same-day forced regeneration can render different copy after that immutable Telegram edition is already `sent`. The enqueue result reports the payload mismatch for auditability, but the digest cron treats the already-sent state as an idempotent skip instead of a delivery warning because no pending payload can be replaced and no resend is allowed. A mismatch while the edition is still pending remains degraded and operator-visible.

**Required secrets:**

| Variable | Description |
|----------|-------------|
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | Channel username (e.g. `@pharoswatch`) or numeric channel ID |

If either is absent or blank, Telegram delivery returns `no-creds`, surfaces the missing variable names in run metadata, and degrades the digest run.

**Channel setup (one-time):**

1. Create a bot via @BotFather → `/newbot` → copy token
2. Create the public channel
3. Add the bot as Admin with "Post Messages" permission only
4. Add secrets from the worker directory: `cd worker && npx --no-install wrangler secret put TELEGRAM_BOT_TOKEN` and `cd worker && npx --no-install wrangler secret put TELEGRAM_CHAT_ID`

`telegram.ts` also exports `sendToChat()` for the Telegram webhook command handler; digest media and text use the same bot/channel credentials through the durable outbox.

### Distribution status logging

Daily and weekly channel outcomes are returned in scheduled-run cron metadata. `POST /api/trigger-digest` does not run delivery inline. A scoped `styleGateMode` update changes only that kind's runtime mode and returns `202` with `{ ok, accepted, styleGateMode: { daily, weekly }, message }`, without a force-run `requestId` or queued generation. An explicit separate empty-body/`{}` trigger defaults to daily; `{"kind":"weekly"}` selects the current Monday's weekly edition. Either enqueues a retryable force-run intent and returns `202` with `{ ok, accepted, kind, requestId, styleGateMode: { daily, weekly }, message }`; the 5-minute digest-trigger poll then writes each eventual result, including kind, to cron history and the `digest:last-trigger-result` cache entry. Transient failures remain pending with bounded backoff for up to three attempts; permanent or exhausted failures remain as a retained `dead_letter` intent, while a successful run clears the intent.

The poll consumes an attempt durably under the selected `daily-digest` or `weekly-recap` lease before generation or delivery resume, using an exact cached-intent compare-and-swap. Legacy intents without kind remain daily. Claim persistence failure starts no paid work; lease contention consumes no attempt. A terminated isolate leaves a counted `running` intent reclaimable after 15 minutes; at three consumed attempts the poll dead-letters it without another start. Settled failures retain that count rather than incrementing twice, and terminal writes/cleanup are fenced to the same claimed request.

```json
{
  "summary": "243 chars, tweet: ok, telegram: ok",
  "channels": {
    "twitter": { "status": "ok", "disposition": "delivered", "missingCredentialNames": [] },
    "telegram": { "status": "ok", "disposition": "delivered", "missingCredentialNames": [] }
  }
}
```

Possible channel values include `"skipped: no-creds"` (Twitter), `"no-creds"` (Telegram), `"ok"`, `"failed: <truncated error>"`, `"queued: <state>"`, `"skipped: circuit-open"`, `"skipped: quality-gate"`, `"skipped: already-sent"`, and successful appendixed delivery strings such as `ok+appendix(...)`. Outbox retry and terminal backlog counts are separately exposed under the budget-only `telegram-digest-outbox-drain` status surface.

---

## Weekly Recap

Observation and cutoff clocks govern weekly inclusion. Use a half-open interval between Monday cutoffs, dated extrema for the window, and label a lifetime peak separately. A manually cleared flag before cutoff stays excluded. Incomplete blacklist coverage exposes observed subtotals, and unpriced events withhold an exact affected USD amount.

**File:** `worker/src/cron/weekly-recap.ts`
**Schedule:** Mondays only in the `daily0810Utc` slot (`"33 8 * * *"`, 08:33 UTC; the slot key keeps its historical name), with missed-edition recovery from the five-minute digest poll starting at 08:48 Monday UTC, after the primary slot's full 15-minute invocation budget. Recovery eligibility uses the scheduled slot timestamp even when delivery is delayed, and remains capped at three weekly generations per edition day including the 08:33 run.
**Dedup guard:** derives Monday and the edition date from the scheduled slot timestamp, returns `skipped_neutral` outside Monday UTC or when that scheduled day already has a non-blocked weekly row with no retryable channel, and retries only duplicate-safe channel states. Quality-gate, `execution_unknown`, and `failed_permanent` outcomes require review rather than blind channel replay.
**Period semantics:** most metrics summarize trailing daily editions available at the scheduled invocation, including later editions on recovery. `digest_meta.periodType` remains `"trailing-daily-editions"`. Depeg event periods run from Monday 08:33 UTC inclusive to the next Monday 08:33 UTC exclusive, even on recovery. Blacklist events and organic grade transitions both use Monday midnight UTC boundaries: current `[todayTs - 7d, todayTs)`, prior `[todayTs - 14d, todayTs - 7d)`, where `todayTs` is scheduled Monday 00:00 UTC. `gradeTransitionPeriods` persists those bounds; delayed execution or missing editions never moves them. An explicit Monday weekly trigger requested before the 08:33 UTC cutoff defers until the cutoff instead of generating prematurely.

### Data collection

Reads the latest non-blocked, non-weekly edition per UTC date in two seven-day windows: current `[todayTs - 6d, scheduledAt]`, prior `[todayTs - 13d, todayTs - 6d)`, at most 14 rows. Future editions are excluded. Both windows share aggregation. Safety fields (including the dated Safety Map census) and authored copy enter the prompt only when comparable with the active weekly model/schema/methodology/policy/build. When a current-window edition reports `degradedSources`, the prompt names them and does not describe an empty risk leaderboard as an absence of risk signals; prior-window degradation is persisted as provenance without labelling the current week.

| Metric | Derivation |
|--------|-----------|
| PSI range | Min/max observed scores; start/end only when the window's first/last readable editions observed PSI, otherwise unavailable; dominant band is the most frequent observed band (null below three PSI observations). The prompt names observation-day coverage |
| Market cap range | Start, end, net change, percentage change only from at least two explicitly complete core-universe supply observations; otherwise unavailable with a named reason |
| Active depeg observations | Sum of `activeDepegCount` across all days; explicitly not described as unique events |
| Unique depeg signals | Deduplicated full `depegSignalKeys` active/resolved identities collected before display filtering; unavailable if any edition lacks authoritative identities or a source read failed |
| Top depeg signals | Active and resolved signals sorted by absolute market impact; when a daily display slice persisted fewer magnitudes than its uncapped census, the weekly signal header names the weakest edition's shown/total bound |
| Weekly risk leaderboard | Unified per-$1B ranking across depegs, DEWS, mint/burn pressure, blacklist, grade, yield, liquidity, and supply contraction, ordered by artifact-risk tier before severity score (requiring independent corroboration for yield and liquidity leads, matching daily). Active depegs use a valid deviation observed within the event period when available, otherwise the stored lifetime peak. Active events that began before the event period’s Monday 08:33 UTC start are `carriedOver`, receive half severity, and render under **STANDING CONDITIONS** (one line each, never the headline). Only unsuppressed critical depegs **new this week** hard-pin the lead and outrank other signals |
| Spike metrics | Worst PSI/gauge day and independent maximum absolute depeg bps/impact across valid active depeg quotes observed within the event period, before leaderboard deduplication; a maximum over a daily display slice that persisted fewer events than its uncapped census carries the shown/total active-event bound |
| Supply signals | Biggest weekly movers and daily velocity reversals/acceleration/deceleration |
| DEWS signals | Top band changes for presentation; max full ALERT+ mcap only when every daily edition has a complete supply census, otherwise unavailable. Sum full daily band-change counts as observations (not unique assets), unavailable if any edition lacks a count |
| Blacklist total | Public `blacklist` and `destroy` events queried directly from `blacklist_events` for the event period. Counts require verified coverage of the full period. Exact USD also requires every event to be priced. Observed counts and known USD subtotals remain separate from totals |
| Grade transitions | Distinct identities from complete V2 organic accounting comparable with the active model/policy/build, filtered by `recordedAt` into the scheduled half-open event period before deduplication across overlapping daily 48h captures. Totals require all seven editions and capture-window coverage of the full period. Legacy/malformed/incomplete accounting or unavailable canonical Safety withholds counts with a named reason, never reconstructs totals from top-five details; observed complete quiet weeks retain zero. Top transitions use the same event bounds, so an adjacent-period boundary event cannot appear in both weeks |
| Gauge range | Min/max `mintBurnFlows.gaugeScore` (null if <3 data points) |
| Other anomalies | Top mint/burn pressure, yield anomalies, and liquidity shifts |
| Forward-look scoreboard | Sum of daily `forwardLookOutcomes` statuses, retaining `unavailable` for audit; statuses are `{hit, missed, pending, expired, unavailable}`, with `unavailable` excluded from hit/miss denominators and never treated as a miss. Weekly prose omits the internal scoreboard paragraph; the deduplicated Trigger Record stays on `/digest/` |
| Week-over-week deltas | Seven prior UTC edition dates; unavailable below five rows. PSI midpoint/band stay null without observations; delta requires both measurements and carries PSI-day coverage. Market-cap and other comparisons remain independent |

Before these aggregates are built, archived daily signals are checked against the shared quarantine registry using the signal ingestion timestamp. A quarantined liquidity row and its canonical editorial candidate, trigger context, and archived authored headline/summary are withheld from weekly input. The weekly input records `liquidity-shift-quarantined-signal:<stablecoinId>:<date>` in `degradedSources`, distinguishing an explicit retraction from a quiet week. As a second fail-closed layer, weekly validation raises the hard `quarantined-signal-claim` issue if generated copy repeats a registered collapse/drain claim; the normal single corrective retry applies, then unresolved copy is stored with `qualityGate = "blocked"` and is not distributed.

Requires >=5 current-week daily digests to proceed. Prior-week coverage below 5 is tolerated; `weekOverWeekDeltas` is then `null` and the prompt notes the gap instead.

### LLM call

- **Model:** weekly typed configuration defaults to `claude-opus-5-5` with adaptive thinking + `high` effort; validated runtime overrides resolve at the shared scheduled invocation seam and invalid values fall back to checked-in weekly defaults.
- **Timeout:** the same single 12-minute LLM deadline per edition as daily; the scheduled weekly wrapper has a 14-minute cron lease, preserving about two minutes for persistence and two-channel delivery
- **Generation profile:** `digest:llm-profile:weekly` selects `standard` or `heavy` independently of daily, with the same audit, revision, and fallback contract as the daily **Generation profile** entry.
- **max_tokens:** 16000 with the same 32000-token edition budget (64000 under the heavy profile), hard truncation, dropped-stream handling, refusal fallback, provenance, and per-attempt telemetry contract as daily generation
- **Editorial style:** Weekly prose uses the same authority through `buildEditorialPrompt("weekly")`; its register and policy findings follow the staged style gate above.
- **Structure:** 4-6 paragraphs, 250-400 words: top unsuppressed Weekly Risk Leaderboard item as the week's headline, dominant story, counter-narrative, supply/capital flows, optional structural observation
- **Artifact policy:** Same suppression principle as daily. Weekly recaps separate repeated active observations from unique signals so chronic conditions are not counted as fresh events.
- **Critical lead validation:** the first unsuppressed critical depeg that is not `carriedOver` supplies the hard `leadSignalId` requirement; a carried-over critical never hard-pins the headline.
- **Variety:** Recent weekly recap metadata is supplied to avoid repeating the same weekly frame. Meta is normalized on the same contract as daily (allowed leads + tones); `repeated-lead-family` applies to weekly output too.

### Storage

Stored in the same `daily_digest` table. The `digest_meta` column includes `"type": "weekly"`, `"periodType": "trailing-daily-editions"`, `weekStart` and `weekEnd` date strings, the authored safety context and copy metadata, but no new delivery booleans or timestamps. Historical delivery fields remain inert bytes. The `input_data` column stores the `WeeklyInputData` aggregation (not raw `DigestInputData`) with the exact active safety identity or an explicit unavailable state.

### Distribution

Posted to both Twitter/X and Telegram. Twitter/X uses the distinct replay-safe ledger key `weekly-recap:twitter-sent:YYYY-MM-DD`; both channels attach the current or bounded carried-forward dated Safety Score map when available and otherwise publish without map prose or media. Telegram's title is prefixed with "Weekly Recap:" and the link uses the weekly route slug `/digest/YYYY-MM-DD-weekly/`. After the poll drains Telegram, an explicit trigger for a published week enters recovery only if X credentials and ledger evidence permit it. Existing weekly recovery reads only that X ledger and the immutable Telegram outbox; missing durable evidence is unknown and refuses resend. Confirmed retryable Telegram failures are drained every five minutes without another LLM call or enqueue; ambiguous or permanent outcomes stop for operator reconciliation.

---

## Frontend

### Archive lead preview

`/digest/` renders dated `LATEST_DAILY_DIGEST` immediately without query-seeding. Live archive/daily reads enrich the same slug with API-ranked `riskSignal`, `riskTape` and `nextTriggers`, or replace it with a newer edition/date. Failed initial reads keep the seed without risk content. Risk follows the complete first extended paragraph (`text` fallback) to preserve LCP. CTA/archive exclusion use the displayed slug; full editions use dated routes. The masthead reads the same picked edition as the lead, so its issue number and date never disagree; the build-time edition holds the first render, and a null or zero issue number is omitted.

Search-title trimming is word-boundary/70-character bounded including date and suffix; published headline, article heading and structured-data headline remain intact. `text` stays the short metadata/distribution summary.

### Archive page

Use the observed UTC coverage dates when both are present and ordered. Older entries show the labeled publication date.

`/digest/` separates the checked-in crawlable index from API views. URL filters (`view`, `month`, `q`) never remove server links or change sitemap membership. All checked-in editions remain reachable without JavaScript/API through monthly native disclosures (no prefetch), with matching CollectionPage/ItemList JSON-LD. Dated details remain canonical Articles.

A failed refetch keeps the admitted archive envelope (rows and links); the error notice appears only when nothing was retained. The shared health banner sits above both the empty and nonempty branches and uses envelope availability, not row count, so an empty generation ages against its own producer clock and warns only past its public stale band (ADR-42); receipt time never renews it.

Trigger history keeps hit, missed, expired, pending and unavailable separate and deduplicates repeated daily rows for the same sticky trigger incident (`buildDigestTriggerRecord`). Displayed hit share is `hit / (hit + missed + expired)`; pending/unavailable are excluded. Group by archived metric or an explicit unclassified bucket. A single-edition result is not site-wide accuracy evidence.

### Detail pages

`src/app/digest/[date]/page.tsx` statically generates the standalone editions selected from `data/digests.json`; `src/components/digest/digest-snapshot.tsx` reads the matching snapshot. Daily and `YYYY-MM-DD-weekly` slugs select independent row types, so same-day editions cannot shadow one another.

Digest articles render in upright Newsreader serif (with clickable first-mention links to `/stablecoin/[id]/` across standalone daily/weekly pages, snapshot-backed `#date=` fallback articles, and Snapshot/Standing cards) without repeating the tweet-length summary above the extended body. A compact `DigestAtAGlanceStrip` (`riskTape`, `standingConditions`, `forwardLookOutcomes`, `nextTriggers`) sits above the article, with supporting evidence and deterministic `dataNotes` tucked into a collapsible drawer below. Weekly detail pages additionally render `WeeklySummaryPanel` from `weeklySummary` (PSI/market-cap/gauge ranges, unique depeg signals, weekly blacklist coverage, per-edition watch tally, and top risk signals).

Older and newer links follow the adjacent edition to its standalone page or archive fragment. On a weekly page they point to the previous and next weekly, taken from `INDEXABLE_DIGEST_ENTRIES`, so the indexable editions link to each other and not to the noindex dailies.

Render every published editorial paragraph and only captured, admitted intelligence/context. The stored map uses immutable `imageUrl`/`manifest.date`, never latest, with a validated deterministic tally; missing/failed posters or unusable snapshot context show unavailable states, not invented figures or silent disappearance.

Corrected editions show the dated notice alongside the original text. The correction excerpt supplies the SEO and article JSON-LD descriptions, the archive collection item's JSON-LD description, social preview descriptions and the preview image deck.

The dated snapshot is immutable archived evidence: a failed refetch never withdraws retained `inputData`, only a settled read with no `inputData` is unavailable, and the capture is never aged as current data.

Active depeg counts/top rows are edition evidence; day-overlap API rows remain separately labelled historical context and cannot replace publication counts. Captured `currentBps` requires stored `severityBasis: "current"`; fallback/legacy captures label historical peak/current unavailable. Blacklist counts/valuation cover the unsuppressed full day independently of the latest 50 displayed events, with latest-N-of-M and known-subtotal qualifiers; legacy missing summaries remain unknown.

Worker OG cards follow the same evidence boundaries: open incidents rank by fresh observed prices against their current authoritative reference (native-domain rows against their native reference); a deviation held by a closed FX or metal market prints "Reference market closed" and leaves the at-peg cohort, with historical peaks labelled separately and stale/missing quotes marked current unavailable. Recoveries admit only `recovered`/`legacy_recovered` closure classifications. The “observed at peg” numerator and denominator share the fresh canonical live peg-observation cohort (active, non-frozen, supply-observed, non-NAV assets), independent of DEWS rows and retained event counts; an empty/unavailable cohort displays N/A rather than a clamped subtraction.

OG source labels carry the actual market/quote, PSI, DEWS and safety generation clocks and their canonical freshness budgets. Stale or absent PSI is unavailable, not a zero score or healthy band. A stablecoin “24h” price delta requires a fresh latest daily snapshot and an exactly one-day-earlier priced snapshot; stale, undated or nonadjacent pairs are omitted even when the safety publication is fresh. Render time never renews a source observation.

---

## Static Generation Pipeline

**Script:** `scripts/maintenance/sync-digests.ts`
**Command:** `npm run sync:digests`

Fetches every page of `GET /api/digest-archive?history=all` from an explicit API source, validates a consistent horizon, total, monotonic scan progress and terminal cursor, then transforms the complete traversal to the `data/digests.json` format (`date`, `digestType`, `editionNumber`, `title`, `text`, `extended`, `generatedAt`, `editorialStyleVersion`, `editorialStyleHash`). The stored snapshot schema and published-slug shrink guard run before a same-directory temporary file is atomically renamed over the artifact. Missing pagination (including an old API's bounded response), interrupted or inconsistent traversal never replaces the snapshot; `--allow-archive-shrink` cannot bypass traversal completeness and is only for explicitly reviewed slug removals after a complete read. `--dry-run` performs all reads and validation without writing. Each style field is copied only when upstream carries a real value. If upstream returns `pre-policy` for display or omits a field, sync leaves that field absent; it never writes the sentinel into `data/digests.json` or back-fills archived rows. Weekly entries use a `YYYY-MM-DD-weekly` date slug so they cannot shadow daily entries for the same UTC day. The script accepts `--api-url`, an optional `--output`, and forwards `DIGEST_API_KEY` when set; it resolves its source from `--api-url` first, then `DIGEST_API_URL`, `SMOKE_API_BASE`, and `API_BASE_URL`, and fails with an explicit error when none of them is set rather than defaulting to any URL.

Each incoming page is admitted through the shared archive response schema with explicit legacy defaults for omitted nullable copy/metric fields. The final normalized projection must pass `DigestStoredSnapshotSchema` before the archive-preservation check or any write. Invalid JSON, malformed edition fields, invalid stored projections and pagination corruption raise `SnapshotIntegrityError`: `--allow-existing-on-fetch-failure` does not turn these deterministic failures into successful refreshes, and the existing artifact remains unchanged.

For local/manual use, point it at the intended environment explicitly:

```bash
npx tsx scripts/maintenance/sync-digests.ts --api-url https://ops-api.example.com
```

The scheduled/manual Pages refresh runs digest sync inside `.github/workflows/pages-release.yml`:

1. Every `pages-release` job traverses `GET /api/digest-archive?history=all` to completion and atomically writes normalized `data/digests.json` before `next build`. Code releases via `deploy-cloudflare.yml` use the same unconditional refresh, so a merge does not regress the rolling digest export, the sitemap, or the RSS feed to the committed snapshot's age until the next scheduled rebuild. Deploy the URL-aware, query-keyed Worker API first, then refresh the generated digest snapshot and deploy Pages; never use the bounded interactive response or a shrink override as the static source.
2. Digest sync failure or archive shrink blocks release to protect RSS and dated routes. Depeg sync failure retains committed index/yearly shards; public-dataset failure rolls back only `public/datasets`. Failed public-dataset rollback also stops the release (`shouldFailReleaseRefresh`); otherwise the build continues with warnings and still enforces the scores-latest mirror's two-day age limit.
3. The refresh calls `https://stablecoin-dashboard.pages.dev/_site-data`, whose Pages Function authenticates upstream requests to `site-api.pharos.watch`; it does not depend on the custom-domain edge path used by public traffic. With `SITE_SESSION_SIGNING_KEY`, script reads carry a cached 15-minute automation token in the session header and cookie while retaining the allowed `Origin`. Without the key, reads remain unchanged in observe mode; enforcement requires it.
4. The scheduled `Rebuild Pages` workflow runs once at 08:50 UTC, after the 08:29 UTC daily digest slot and the worst-case end (08:47) of the Monday 08:33 weekly recap's 14-minute budget, and provides another refresh opportunity after a release used a scoped fallback.

Ordinary offline builds use the committed snapshot. Refresh it roughly monthly (`npx tsx scripts/maintenance/sync-digests.ts --api-url https://api.pharos.watch --output data/digests.json` with `DIGEST_API_KEY` set, then commit).

### Internal sentinel rows

`daily_digest` rows flagged with `digest_meta.internal = true` (operational sentinel artifacts such as the `__bluechip_replay_guard__` weekly replay-guard row) are hidden from `GET /api/daily-digest`, `GET /api/digest-archive`, and `GET /api/digest-snapshot`. The archive endpoint still counts hidden rows when assigning per-type edition numbers, so edition numbers already published on socials and detail pages do not shift. Flag a row with:

```sql
UPDATE daily_digest
SET digest_meta = json_set(COALESCE(digest_meta, '{}'), '$.internal', json('true'))
WHERE id = <row id>;
```

### Unparseable digest_meta

`digest_meta` is arbitrary TEXT with no JSON constraint. Reads treat an invalid document as absent metadata (`json_valid` guard): the row keeps the default daily edition type and `pre-policy` style fields, the row decoder logs `json-parse-failed`, and readable editions are still served. One bad row never aborts an archive or snapshot read.

---

## Environment Variables

| Variable | Type | Required | Description |
|----------|------|----------|-------------|
| `ANTHROPIC_API_KEY` | Secret | Yes | Claude API key for digest generation |
| `TWITTER_API_KEY` | Secret | No | Twitter OAuth consumer key |
| `TWITTER_API_SECRET` | Secret | No | Twitter OAuth consumer secret |
| `TWITTER_ACCESS_TOKEN` | Secret | No | Twitter OAuth access token |
| `TWITTER_ACCESS_TOKEN_SECRET` | Secret | No | Twitter OAuth access token secret |
| `TELEGRAM_BOT_TOKEN` | Secret | No | Telegram bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | Secret | No | Telegram channel username or numeric ID |

Without `ANTHROPIC_API_KEY`, generation is skipped entirely. Telegram delivery is optional — the digest is always stored regardless.

## Generation Implementation Appendix

### Aggregate supply coverage and comparability

Weekly supply movers use paired native checkpoints at today’s observed valuation. The valuation uses the stock checkpoint’s pre-midnight tolerance. Historical checkpoints can have any admitted observation time in their UTC snapshot day, including an observation recorded after the digest’s usual run hour. Today’s checkpoint must be available by the current run time. Each historical checkpoint must precede today's observation. If the daily pair overlaps or is out of order, the collector withholds velocity and retains any valid weekly mover. A missing native count, supply clock or valuation field on a legacy observation selects the published current-minus-prior-week USD delta. Velocity compares the three UTC USD snapshots when native evidence is absent. A rejected recorded observation, including a checkpoint marked `nativeQuantityUnavailable`, withholds every supply comparison that uses it. Only native comparisons carry `quantityEvidence`. When a nonempty cohort yields no comparison, the collector reports `supply-movers-unavailable`.

With FX evidence publication off, active non-USD depegs use the published peg reference and the legacy market-calendar hold. When present, the admission verdict governs their current comparison. A fixed-USD high-confidence composite can use its conservative observation clock when the composite includes local-fetch timing and meets the stablecoins freshness budget. A legacy digest quote can use its original `priceUpdatedAt` only when the observation fields are omitted and every selected feed supplies an upstream timestamp. If a feed also permits local fetch times, the recovered source timestamp must precede the sync time. An explicit missing clock keeps the incident on its labeled historical peak.

Current aggregate supply carries `supplyCoverage` (complete, observed, unavailable and optional carried counts/IDs) against the full active universe defined in [Data collection](#data-collection): unavailable buckets stay out of the known subtotal, observed zero remains a measured member, and prompts present incomplete current sums as known subtotals, never full ecosystem totals. A core row restored by the DefiLlama-outage fallback (`supplyRestoreMode: "outage-fallback"`) is a carry from an earlier publication, not this run's observation: it is excluded from the observed count, `totalMcapUsd`, the seven-day delta and the biggest-mover candidates, and named through `carriedCount` / `carriedIds`, so coverage stays incomplete. Routine main-path carries (`supplyRestored` without that mode) keep their existing treatment. The DEWS ALERT+ supply census applies the same outage-only exclusion and reports `carriedCount` / `carriedIds` in `alertPlusSupplyCoverage`. ATH comparison and historical market-cap trajectories require proven complete coverage. Safety-map summaries separately persist known-mapped-supply coverage, including per-id reasons for unavailable values, through archive parsing.

New daily captures also include optional `supplyCoverage.memberFingerprint`: SHA-256 of JSON `[aggregateUniverse, sorted full-universe member IDs]`. This identifies membership, not supply values or observation freshness. Snapshot and archive response schemas admit coverage additively; legacy rows without it remain readable but unproven. The web archive and market snapshot label partial or legacy amounts as known subtotals with observed-member counts or “coverage unproven”; no observed members means unavailable rather than a total of zero.

After the coverage cutover, legacy rows cannot populate market-cap history: ATH is absent until a complete core-universe digest is stored; the seven-day trajectory then rebuilds from complete rows. PSI and gauge history are unaffected.

Total and per-coin ATH context uses absolute percentage distance with above/below wording; equality is at the high, not above it. These comparisons keep the complete-coverage and historical-context admission rules. The latest supply-perimeter adoption boundary flagged `marketWide` also limits total ATH and weekly total comparisons (GHO is flagged; an asset-scoped entry such as the Quantoz pair is not); per-asset ATH/largest weekly-move context uses only the current perimeter, rejecting weekly pairs that cross adoption or touch its ambiguous daily label.

Weekly market-cap ranges and endpoint comparisons also require explicit complete supply coverage: legacy rows without coverage proof and partial known subtotals publish `N/A (supply-coverage-incomplete)` instead of ecosystem totals, while unrelated observed weekly metrics remain available. Monetary-threshold depeg/recovery/liquidity candidates with unavailable supply are withheld with named quality findings; the active incident count still retains the observed open event.

### Organic grade-transition accounting

Organic grade accounting is separate from the top-five `gradeTransitions` presentation list. `gradeTransitionAccounting` persists the half-open 48-hour capture window, comparable Safety identity, eligible distinct count and every slim `{historyId, recordedAt}` pair. The collector applies tracked graded-coin supply >$10M, active model/schema/methodology/policy/build and the existing bump exclusions before counting or limiting details. It drains fixed 500-row keyset pages on the existing recorded-at/history-id index and reconciles them with `COUNT(DISTINCT history_id)` before marking `complete: true`; a failed drain or mismatch persists explicit incomplete accounting without a partial identity list, so the prompt renders grade movers unavailable with that reason, not "none recorded". A transition with a null from/to score (NR) has no measured delta, direction or impact size. Canonical Safety transition classification is unchanged.

### Deterministic intelligence evidence policy

**Deterministic intelligence evidence contract.** The prompt is intentionally presentation-capped: top-N rows (active depegs, yield anomalies, DEWS elevations) are model context only. `changeSummary` and `forwardLookOutcomes` evaluate each prior target against the full current canonical evidence set by stable event or asset id, with legacy symbol fallback only for archived rows lacking an id; absence from a top-N or admission slice is never evidence that a target cleared.

A depeg recovery claim requires a positively observed closure classified by `classifyDepegClosure` as `recovered` or `legacy_recovered`. Omission, top-N demotion, failed read, coverage loss, supersession, orphaning or unknown closure is unavailable, not recovery. Excluded or failed evidence yields an `unavailable` outcome and is excluded from both the daily hit-share and weekly hit/miss denominators.

Depeg movement and threshold claims require two fresh current observations on the same event, asset and peg/reference basis: the prior observation that armed the comparison and the current observation that evaluates it. Current-to-peak, peak-to-current or peak-to-peak comparisons cannot establish depeg movement or threshold outcomes; stored peaks remain historical context.

These deterministic evidence and publication contracts are not a scoring-formula or methodology-version change; they apply prospectively and never rewrite published history.

### Bank Run Gauge producer contract

**Bank Run Gauge — one producer, one universe** ([owner](./mint-burn-flows.md#bank-run-gauge-composite)). The digest reads that publication through `worker/src/lib/mint-burn-published-gauge.ts` and re-bins it; it never recomputes from `mint_burn_hourly`. Malformed, future-dated or >24h-old publications are dropped and degrade the run (`mint-burn-gauge-malformed` / `mint-burn-gauge-future-timestamp` / `mint-burn-gauge-expired`); >2h-old publications (≈4 missed 30-minute producer runs) remain usable but mark `mint-burn-gauge-stale`. Missing rows omit the section and record quality finding `mint-burn-gauge-missing` in `dataQuality.degradedSources` without independently degrading cron health, and the missing-input regime floor still applies.

The versioned flow cache separates classification-aware publications from older payloads. The published-gauge reader retains classification verdicts for digest FTQ and rejects a numeric pressure input whose baseline valuation is unknown. Classification uncertainty withholds pressure and chain nets; its withheld weight uses the same disclosed cohort-weight interval as missing valuation.

### DEX liquidity admission gate

Aggregate producer abort guards cannot establish per-coin completeness. A partial pool inventory may pass global TVL, top-ten and row-coverage checks, so digest evidence requires its own admission layers.

DEX liquidity is a **single-source signal**: score, TVL, pool count, and the DEWS liquidity input descend from the same ingestion. Partial ingestion can therefore look like a coherent story. The four layers below provide producer visibility, collector comparability, editorial suppression, and publication validation; producer visibility alone does not withhold a claim.

**1. Producer visibility.** `computeDexLiquidityDriftSummary()` (`worker/src/cron/dex-liquidity/orchestrator-drift.ts`) confirms `major-tvl-cliff:<id>` at `qualityDriftSeverity: "high"` after two runs below 60% of a pre-event TVL baseline ≥$5M. Baselines cover published coins beyond the previous top ten and retain pending cliffs after a coin drops out. The run still publishes — the primary dataset must record real crises — while confirmed cliffs reach cron metadata, the status drift line, and the `/api/dex-liquidity` `199` warning on runs 2–6.

**2. Collector admission — comparability only.** `admitLiquidityShift()` (`shared/lib/digest-liquidity-admission.ts`) decides whether a history pair is a comparable measurement of the same thing on two adjacent days. Every rule is decidable from the pair itself:

| Rejection | Rule |
|---|---|
| `non-adjacent-snapshots` | The rows are not exactly 86,400s apart |
| `methodology-basis-change` | `methodology_version` differs: a recompute is not a market move |
| `non-trendworthy-coverage` | Either row fails `isTrendworthyLiquiditySnapshot()` (fallback class or confidence <0.75), or carries a non-finite measurement |

A rejected pair produces **no signal at all**, recorded as `liquidity-shift-<rejection>` in `degradedSources` so a withheld story is distinguishable from a quiet day. Admitted shifts carry `coverageClass`, `coverageConfidence`, `tvlChangePct`, and `expectedScoreDeltaFromTvl`.

Magnitude is deliberately **not** an admission rule. A large drop is either a partial snapshot or a genuine crisis, and nothing in the pair distinguishes them; the collector has no access to prices, flows, or supply. Rejecting on magnitude here would discard real drains unread — exactly the events Pharos exists to report.

**3. Editorial corroboration.** A liquidity candidate is suppressed unless an **independent pipeline** agrees on the same coin: an active depeg (prices), mint/burn pressure (transfer flows), or supply evidence (a supply-velocity signal, or being the week's largest supply mover). DEWS is deliberately excluded — its liquidity signal reads the same `dex_liquidity` rows, so a band move can be the artifact agreeing with itself. Market cap sizes a story and never corroborates one; the system prompt said otherwise until this change.

Magnitude is judged here because corroborating evidence is available. An uncorroborated drop past `UNCORROBORATED_TVL_DROP_RATIO` (40%) is suppressed as an `unverified single-source DEX TVL collapse` at `artifactRisk: "high"`; its raw evidence is marked UNVERIFIED and may not be stated as fact in lead or body. An independently corroborated collapse is not suppressed.

Liquidity impact, DEWS band moves and ALERT+ breadth use a per-$1B market-cap basis consistent with depeg impact. Artifact-risk tiers outrank impact at any gap for every candidate kind, including liquidity/yield; their independent corroboration requirement is unchanged.

**4. Publication gate.** `validateDigestModelOutput()` raises hard `suppressed-lead` when `meta.leadSignalId` names a suppressed candidate: one corrective retry, then unresolved copy is blocked with no X or Telegram delivery.

**Retraction propagation.** New-edition admission cannot retroactively validate archived evidence. `shared/lib/digest-signal-quarantine.ts` owns confirmed contaminated signals keyed by stablecoin, family and inclusive ingestion window; weekly collection and validation apply that registry without rewriting published daily history. Scope is the contaminated ingestion, not an entire date or coincidentally matching number.

Coverage does not rescore liquidity. Composite score movement need not be proportional to TVL; prompt `tvl-implies` carries the expected contribution rather than implying a mismatch proves misconduct. Do not hold per-coin primary publication or impose a magnitude cap that rejects independently corroborated crises: these gates prevent an unverified editorial claim, never observation of a real crisis.

### Mint/burn pressure admission gate

Before top-three pressure selection, a coin needs an observed published `gaugeWeightUsd` (tracked-chain circulating supply). A 24h absolute net at or above 25% of that weight requires independent `supply_history` confirmation: adjacent UTC-day rows ending on the flow window's end date, each no more than 12 hours behind its corresponding closed-hour boundary, with circulating USD supply moving in the same direction by at least 50% of the net. A row whose `supply_provenance` records a partial-chain remainder is not a complete daily total and cannot confirm a flow. Asset identity is checked against the shared perimeter authority: a confirmation pair crossing adoption or touching the ambiguous change-day daily label is `supply-unavailable`. The quarter-supply trigger catches implausible inventory-sized flows; the half-net confirmation allows daily timing and chain-coverage differences. This is approximate daily-resolution evidence, not exact event-time reconciliation. Missing/invalid supply, absent/future windows, mismatched dates or contradictory changes fail closed: no pressure candidate or raw per-coin prompt signal. Withheld signals record `mint-burn-pressure-supply-{weight-unavailable,unavailable,window-mismatch,unconfirmed}` quality reasons. A failed confirmation query records degradation `mint-burn-pressure-supply-query` while preserving the published gauge and unaffected small flows.

Per-coin captures retain `gaugeWeightShare` against the publication's full `scoredMcapUsd`, never a top-pressure subtotal. Only shares of at least 1% may carry the gauge score as a headline fact or arm a gauge next-trigger; smaller shares are explicitly negligible, and unavailable shares permit no attribution. The 1% floor excludes coins incapable of materially explaining aggregate moves. Prompt rules forbid even implied causation from negligible coins and require independent contribution evidence for any causal claim. These admission rules do not recompute the gauge or rewrite archived editions.

### Flow provenance details

New captures retain mint/burn `provenance`: the producer's exact `window` (`start`, `end`, `semantics: "closed-utc-hours"`), cache publication timestamp `publishedAt`, and independent body clock `updatedAt`. The producer has no unique flow-generation ID; equal-timestamp republications may replace a cache row, so its publication clock is not such an identity and no synthetic ID is inferred. The data-quality window is labelled **24 closed UTC hours** and uses the same source boundaries even for admitted stale publications or collection across an hour boundary. Absent or unreadable legacy window/clock provenance stays null and the prompt names the window unavailable; collection time never reconstructs it. Existing archived editions are not rewritten.

### LLM attempt telemetry

- **Attempt telemetry:** every original, corrective, and HTTP attempt records requested/served model, effort, ceiling, input/cache/output tokens, fallback handoffs, per-model `usage.iterations`, attempt identities, stop reason, refusal category, latency, HTTP status, and computed cost (summed across iterations at each model's rates) in cron progress/run metadata. Successful editions also store the full attempt list under `digest_meta.llm`. Soft quality codes, such as `missing-forward-look`, never fail a run; they are recorded per run in `cron_runs.metadata.quality.issues`.
