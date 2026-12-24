# Pulse Editorial And Data Rules

## Audience And Shape

The reader is a partner team that wants the month's pulse in two minutes and the proof on page 2. Each page-1 line answers *what moved, why, and so what*. Prefer one specific mechanism with a number ("Aave's Plasma USDe market filled its $550M cap") over three adjectives. The `Weekly synthesis` register in `docs/editorial-style.md` governs, applied to a month: plain, factual, no hype, no hedging stacks.

Page 1 order: KPI strip → TL;DR (the four-sentence month) → movers table (the causes) → launches and announcements → depegs and incidents → market-wide → what to watch (forward-looking tests with a named metric). Page 2: one annex block per page-1 story that needs evidence, each with 1–3 links, plus a short methodology note.

## Data Authority

- **Headline market cap** — Use the daily `totalMcapUsd` series in `<dir>/data/market.json` for the current value, 30-day and month-to-date changes, peak and drawdown. The fetcher and PDF builder share `pulseDailySupply` in `scripts/maintenance/pulse-report/fetch-pulse-data.mjs`. It selects the latest daily edition per UTC day before admitting positive totals. Inspect `withheldDays` for excluded dates. The builder stops on any such date in the chart period. Before quoting or charting a day, match its `generatedAt` to the latest daily entry for that UTC date in `<dir>/data/digest-archive.json`. Require `supplyCoverage.complete === true` and a positive `observedCount`. A partial amount is a subtotal and absent coverage proves nothing. Withhold comparisons with an unverified endpoint. If the covered population changed, describe the level as “below its <month> high” without quantifying the drawdown. If a chart point fails, stop before rendering and report the affected date.
- **Per-coin and per-chain changes:** `circulating` versus `circulatingPrevMonth` (30 days), from `movers-30d.csv` and `chain-attribution.json`. Peg buckets are already USD for every peg type: never multiply by price. Divide by price only to derive units (ounces, euros).
- **Supply admission and aggregate coverage:** use the canonical `shared/lib/supply.ts` helpers: empty, negative, non-finite or overflowing bucket records are unavailable; explicit zero remains observed. `market.json` mechanism/peg totals carry admitted current, baseline and paired member counts plus `none`/`partial`/`complete` coverage. No observed members means `null`, never zero; quote partial sums only with their coverage. Deltas use the paired population, not the difference between independently covered current and baseline totals.
- **Perimeter changes:** the headline series and `/api/non-usd-share` follow the core stablecoin aggregate, whose membership steps at each market perimeter marker and each market-wide supply perimeter change in `shared/lib/supply-perimeter-changes.ts` (the [listing policy](../../../../docs/listing-policy.md) cutover removed tokenized fund shares from totals). `market.json` withholds `change30d`, `monthToDate`, and `nonUsdShare` 30-day changes that cross one (`withheld`) and takes the peak from the current perimeter only. Never compute a withheld headline or non-USD share change by hand; quote the current-perimeter ending share and `byPegType.peggedUSD` comparable cohort (with its coverage) where relevant, describe the step, and mark its date with a `chartAnnotations` entry when the period spans it.
- **Tokenized funds and excluded assets are not stablecoins:** rows whose listing class in `shared/data/stablecoins/listing-decisions.json` is `tokenized-fund` or `excluded` are left out of ranked movers and appear in `movers-excluded.csv` with that reason. Mechanism/peg aggregates count the core class only, like the headline. A `stablecoin-variant` or `review-hold` row stays a rankable mover (tagged `[listingClass]` in `brief.md` and recorded in `movers-30d.csv`) but is outside the total: never add a variant to its parent or to an aggregate. Mention a tokenized fund or excluded asset only as labelled context ("tokenized fund, outside the stablecoin total"), never as a stablecoin mover.
- **Excluded rows:** numeric ids (outside the curated registry) and absent or zero baselines are listed in `movers-excluded.csv`; never rank them as movers. Chains with no 30-day baseline are "new" or "no baseline", never +100%.
- **Stability index:** quote PSI from `psi.json` daily history (window start → end, band). Digest prose may quote intraday readings; do not mix the two.
- **Pegs:** current price and deviation from `stablecoins.json` / `peg-summary.json`; historical peaks from `depegs.json`. A digest's "widened to N bps" can be a stored peak with no live quote: check whether a live price exists before calling it a new move.
- Pharos is the supply authority. Other trackers (DefiLlama, rwa.xyz, Artemis, issuer dashboards) are corroboration only; never replace a Pharos number with theirs.

## Data Traps

Check every candidate story against these before researching it:

1. **Issuer inventory mints and round-trips.** A flagged gross mint is not causal attribution (see `large-mints.json` and the caveats in `brief.md`). Confirm the counterparty label on the explorer and whether the mint entered the tracked circulating supply before reporting an ex-mint change; a treasury destination alone does not establish demand. Same-transaction `atomic_roundtrip` events (mint+burn, net zero supply effect) are excluded from single-event flags, and non-standard flow types (`bridge_transfer`, `protocol_internal`) are tagged in `brief.md`.
2. **Price versus units.** Gold, silver, and non-USD fiat tokens move with their reference price. Use successful splits in `unit-moves.json`; unavailable prices or baselines remain unavailable. The split uses daily historical supply, not the live mover delta, and only covers selected candidates. A falling metal can hide rising ounces and vice versa.
3. **Fund AUM scope.** When a tokenized fund is mentioned as context, its issuer AUM can include book-entry (non-token) shares. Use Pharos-published circulating supply and its provenance, not an assumed on-chain-only source; do not reconcile unlike scopes by averaging.
4. **Same ticker, different issuer.** Resolve by Pharos id before searching (examples seen: MSUSD Main Street vs msUSD Metronome, USDA from several issuers, reUSD Re vs Resupply, USX dForce vs Solstice, EURR StablR vs Revolut). Research agents routinely conflate them.
5. **Net hides gross.** A small net change can conceal large two-way churn or a chain rotation. Look at the chain split and daily swings before writing "flat".
6. **Sign and baseline.** Percent moves from tiny bases are not headlines; set a floor (for example, current supply of at least $50M) for percentage-ranked mentions.

## Evidence Ladder For Causal Wording

| Evidence | Wording |
| --- | --- |
| Issuer/protocol primary source or on-chain record names the mechanism and size | "driven by", "because", state the number |
| Credible dated source shows a concurrent mechanism without sizing it | "came with", "alongside", "tracks" |
| Plausible mechanism, indirect evidence | "likely", "consistent with" |
| Nothing found | "no source names the buyer/redeemer" |

Analyst posts and aggregators are attributed ("analysts tracked…") and never outrank primary sources. Old announcements are context, never this month's catalyst. A macro coincidence (rate decision, price move) is context unless a source links it to the flow.

## Fact-Check Checklist

Every KPI, row, item, and annex sentence: number matches `data/` or a cited source; date and entity are right (identity collisions resolved); causal verb matches the ladder; page 1 agrees with the annex; each source link supports the sentence it sits under and resolves; within each annex block's 1–3 link budget, every external (non-Pharos) claim is backed by one of those links (move or drop an extra story rather than leaving it unlinked); no ranked mover is an excluded row; units and price effects are separated where they matter.
