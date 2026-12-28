# Pricing Pipeline

> **Agent navigation** — Current invariants and interfaces are below: [Overview](#overview) · [Primary Consensus](#primary-consensus) · [Consensus Rules](#consensus-rules) · [Publication Pool Challenge](#publication-pool-challenge) · [Confidence Model](#confidence-model) · [Update Rules](#update-rules).

Canonical reference for Pharos live-price selection, fallback enrichment, and source-specific normalization.

Pharos counts only reviewed supply observations and excludes duplicate claims. Recovering a price cannot fill a missing supply figure.

Where the measured chain shares reconcile within tolerance, Pharos can split a CoinGecko total across chains while preserving its source, time and history. USTB and gtUSDCp cannot use or retain that split. Reviewed on-chain totals can replace incomplete market caps. Legacy Spark sUSDC requires all five vaults. Movement USDCx requires backing checks on both Ethereum and Arc. Lorenzo sUSD1+ sums its BNB Chain, Ethereum and Plume supply. NAV valuation requires an accepted price.


---

## Overview

Pharos publishes prices every 15 minutes. Recovery and market comparisons run separately.

1. **Price selection.** Primary consensus considers DefiLlama, CoinGecko, exchanges, Curve, oracles, reserve NAV and promoted DEX observations. Pool challenge and registered authoritative overrides follow. The shared completion path reads staged observations even if all assets have prices.
2. **Recovery.** After the hourly `:09` status check, `enrichMissingPrices()` and the enabled exact-address provider probe active tracked rows with missing, fallback or low-confidence prices. Missing includes reviewed gaps and nominal-only rows. The collector requires a valid published cache, restores reviewed identifiers, contract overrides and NAV hints, and prioritizes original missing rows. It leaves previous staging untouched on input failure. Only observations that can reach the next publication within their own lifetime enter `price:corroboration-observations:v1`. Five-minute exact-pool and Mento quotes cannot cross that gap.
3. **Short-lived refresh.** At `:09/:24/:39/:54`, exact-address, DefiLlama contract and Jupiter recovery also revisit missing rows and rows they price. A listed contributor to a low-confidence or fallback price stays eligible, preventing alternating gaps. Only reviews that defer recovery require current ownership for this refresh. Missing rows precede corroborators under the address cap. Contract and Jupiter each have 25 seconds. Original observation limits are three hours for a contract, 30 minutes for a Jupiter block and 15 minutes for a local address or DexScreener quote. These fallbacks cannot confirm depegs or supply trusted parent prices.
4. **Pre-consensus AMM probes & 1-/2-source checks.** Wave B of `collectPrimaryProviderQuotes()` (within the `<=4/6` connection cap after Wave A drains) runs Multicall3 EVM AMM probes across active, shadow, bounded 24h `price:slipstream-targets:v1:{active,shadow}`, `dex-measured-pricing-only-catalog:v1`, and the generation-fenced Aero catalog `dex-measured-aero-pricing-catalog:v1` (Uniswap V3, hook-free V4, PancakeSwap V3, Aerodrome Slipstream and Aero V3 `aero-slipstream-metaquoter`), decoupled from Exit scoring. Quotes require pinned code hashes, registered tokens and decimals, a matching closing block within five minutes, `$1K/$10K` sell rates within 200 bps (plus atomic `slot0()` spot checks and a 35 bps small-sell dynamic-fee guard on Aero V3), and fresh Bitstamp, Kraken depth or Coinbase USDC/USDT conversion (`OP-01`). At `$100K` retained TVL these quotes can corroborate CoinGecko under existing co-leg budgets; at `$50K`, one- and two-source coins qualify for non-voting `priceChecks` after validation and replay staging (excluding NAV, frozen, inherited, nominal and replayed rows and reviews that defer recovery).

Every 15 minutes Jupiter V3 checks eligible single-mint Solana non-NAV coins in batches of 50. It requires $50K liquidity before RPC reads. Batched `getBlockTime` calls date each quote. Fresh checks join one- and two-source prices at the next publication.

Both paths report `priceObservationEffectiveness` in progress and final metadata, even when compacted. It includes staging status, clock, age, counts, disjoint discard reasons, outcomes and minimum remaining source life. Loaded equals eligible plus discarded, or null on read failure. Eligible outcomes are `alreadyPriced`, `assetAbsent`, `policyRejected`, `selected` and `notNeededAfterSelection`. Verify publication against the final generation. The latest bounded `price-corroboration` event logs slot, Worker version, provider outcomes and errors without credentials, URLs or bodies. It distinguishes empty DexScreener results from failures. Newer critical events take priority in admin status.

AMM probes share 10s with inventory reads (≤32 parts and 384 KiB per page). If every route times out before publication, `protocol-dex` reports `deadline`. It logs elapsed time, completed inventory time, requests and quote count.

The main run reports `singleSourceChecks` separately. The list carries price, source, confidence, observation clock and mode, sync clock and optional confidence profile and `priceChecks`. Count distinct sources across candidates and same-update checks. Only `agreeSources` reports selection agreement. CoinGecko may include the same market, so separate observations can share a source.

When an asset still has no usable current price after validation and fallback recovery, Pharos keeps `price = null`, `priceConfidence = null`, and serializes `priceSource = "missing"` so the cache payload stays structurally valid while still making the missing-price state explicit.

XO needs an independent price after its Solana mint authority changed. The historical M conversion no longer supplies a quote. Since its December 16 vault drain, Initia iUSD has no price until its own market quote is admitted. A retained on-chain supply keeps its original observation time even when the price or publication time changes.

The public methodology's compact overview and current source-admission exceptions share typed content with its Markdown export. HBD, SOFID, ticker-only evidence, quarantine and original-clock caveats remain in the technical disclosure; source tables, formulas and bounded supply gap-fill rules retain their existing sections. Dated release and acceptance evidence belongs to canonical Pricing history, not a second overview diary.

USDFC is included in the reviewed CoinGecko low-volume fallback cohort. Its exact Filecoin token identity is verified against issuer deployments and CoinGecko metadata; sparse trading can leave an observed quote older than primary consensus permits. Recovery retains the original upstream clock and fallback confidence under the existing seven-day budget, without changing DefiLlama supply or treating the FIL collateral oracle as a USDFC market price.


## Versioning

- **Current methodology version:** <!-- GENERATED-START: methodology-version-pricing-pipeline -->`v7.81`<!-- GENERATED-END: methodology-version-pricing-pipeline -->
- **Canonical version source:** Pharos methodology version registry
- **Public changelog route:** `/methodology/pricing-pipeline-changelog/`
- **Longform methodology section:** `/methodology/#pricing-pipeline-methodology`

The [public Pricing changelog](https://pharos.watch/methodology/pricing-pipeline-changelog/) owns release chronology, activation dates and retained historical behavior. Price recovery leaves supply admission, historical bucket totals and supply repair clocks unchanged.

CoinGecko gap fills share one two-publication carry allowance across omissions and provider outages. Each carry needs an eligible reviewed pair. Native dropout repairs for non-USD pegs require an admitted FX rate.

### Release obligations

For a methodology change, update the version, structured history, this page, public explanation and parity fixtures. Regenerate version blocks and confirm the activation time at release. The registry supplies changelog metadata and Markdown.

Before release, compare prices, supply, valuations and coverage at a fixed clock. Verify fresh observations and production resource use separately.


---

## Native Hive HBD market

Pricing v6.53 is effective **2026-10-19 00:00 UTC** (`1792368000`). This release-date boundary does not claim completed production acceptance or backfill historical observations.

`hive-native-cg` submits `HIVE/USD ÷ midpoint(HBD/HIVE)` to ordinary primary consensus. Its exact CoinGecko `hive` parent rides the existing batch, never supply or a second HBD vote. The parent requires an upstream timestamp within five minutes, allowing at most 60 seconds future skew. A fresh publication cannot refresh either leg.

The Hive market-price observer policy owns admission: fresh non-regressing heads, bounded same-node sampling, narrow spread, at least 500 HBD per side within 2% of midpoint, and at least 1,000 HBD proven non-self daily turnover with recent book-consistent activity. Posted inventory is not pool TVL; capped or indistinguishable duplicate fills prove only a lower bound.

The derived source uses soft-aggregator tier/weight 2 and the CoinGecko family, describing dependency-capped trust rather than the native venue type. Equal tier/weight lets a valid cross-rate survive family collapse against an out-of-bounds direct HBD mark before peg validation. Alone, or with only direct CG, confidence remains single-source and depeg trust `confirm_required`. No protocol override, replay safety or validation/pool-challenge exemption is granted.

When the Hive internal market yields a valid narrow-spread uncrossed book midpoint with positive depth on both sides and a fresh HIVE/USD parent, the implied midpoint can veto a CoinGecko quote. Rejected Hive quotes retain this veto only for insufficient or unproven depth or volume, or missing or stale trades. Trade/book divergence above 2% disables the veto. The CoinGecko divergence threshold is 5% (`HIVE_MARKET_POLICY.cgDivergenceVetoMaxBps`, 500 bps): if direct CoinGecko (or a CoinGecko-family intake, staged low-volume, or cached replay quote for `hbd-hive`) diverges by more than 5% from the Hive midpoint, the CoinGecko quote is withheld with `hive_market_divergence_veto`, while the below-floor Hive midpoint never publishes by itself. When CoinGecko and the Hive midpoint agree within 5%, CoinGecko publishes normally; when the Hive read is unavailable (transport/circuit failure, stale head, wide spread, or unavailable/stale HIVE parent), existing behavior is preserved and `vetoStatus: "unavailable"` with its reason is recorded in diagnostics.

The effective observation clock is the earlier of book retrieval and parent upstream time, conservatively `local_fetch` because the book has no native observation clock. Both clocks, policy, veto verdict and generation remain in bounded operator metadata. Failed gates omit only the native candidate. Existing HBD supply and historical observations remain unchanged.

## Primary Consensus

Aero V3 charges dynamic fees. Wave B compares both executable sells with the same block’s starting pool rate. Neither may exceed spot, and the $1,000 sell may trail it by at most 35 bps, even when both sizes agree. The price uses the smaller sell’s actual proceeds after fees. Prior marks only size trades. Pending depeg confirmation matches the receipt’s source to the selected adapter, keeping `aero-dex` separate from `aerodrome-dex`.

See also [Nominal-reference recovery boundary](#nominal-reference-recovery-boundary), [Consensus Rules](#consensus-rules), [Publication Pool Challenge](#publication-pool-challenge), [Timestamp Semantics](#timestamp-semantics), [Downstream Trust Semantics](#downstream-trust-semantics).

Observed native pairs carry venue lineage. A fiat translation carries FX provider and clock and dates the USD price at its older admitted input. A held or daily fixing gives an indicative translation. Offshore CNH requires offshore evidence. Premiums at or above the 19% fiat band require independently dated same-unit corroboration. Reviewed venue mirrors count once. Primary votes compare the reported price-forming pools and conversion venues across legs. A shared input or explicitly unverified Curve pool cannot supply another vote. A DEX group with an incomplete conversion receipt remains display-only. The DEX writer withholds legacy aggregate clocks for overlaps with configured Curve pools, direct USD venues and other counted protocols. Fresh protocol quotes with complete receipts survive configured overlaps in `lineageSources`, where consensus checks them against the upstreams of the quotes it actually received. Rollback readers see only the legacy projection. Older DEX rows that omit lineage retain their legacy admission. Curve and Coinbase USDC markets require a dated USDC/USD conversion. Coinbase book time and Jupiter block time date the market observation. Clockless CoinGecko observations remain diagnostic for primary voting. A modern replay entry preserves its unknown market clock. Rows written before the sync clock existed can use the legacy update timestamp.

`fetchPrimaryPrices()` combines DefiLlama intake, CoinGecko, curated exchange tickers, Curve, reserve NAV and promoted DEX observations in the critical 15-minute depeg path, then applies pool challenge. Registered protocol/NAV overrides may replace that result afterward. Fresh verified legacy FX rates retain their numeric reference and clear the outage timer for their currency. With an explicit empty FX evidence map, a selected direct rate lacks the observation needed for admission. A selected peer median uses its contributor clocks. Missing-price fallback/exact-address requests remain outside this invocation: broad corroboration is hourly; short-lived contract, Jupiter, exact-address and exact-DEX quotes refresh quarter-hourly.

CoinMarketCap fallback is outside primary consensus, using exact-slug/category matching, targeted chain/address identity, and verified-cache admission.

Fallback quotes carry provider confidence and observation provenance. Hourly address observations retain chain and target. A CoinGecko quote vetoed by the volume or Hive check cannot corroborate another fallback. Both intake paths reuse their initial authoritative overrides and replay snapshot for shared completion, retaining the later local-only dependency repair and nominal-reference settlement. Only the main path updates the DefiLlama circuit. If D1 cannot verify vault rejection records, unresolved vaults cannot replay a cached price.

The DefiLlama-list consensus input accepts only intake prices with an absent source or an explicit `defillama` / `defillama-list` origin, and still excludes `coingecko-fallback` supply rows. Supplemental contract quotes and other named price sources retain their own provenance and cannot be relabeled `defillama-list`, including when their supply comes from an on-chain read. Uncorroborated DefiLlama quotes at exactly the peg reference, repeated across five or more list assets, repeated verbatim for two distinct active coins pegged to the same non-USD fiat currency (excluding NAV shares), or repeated verbatim across two or more unrelated assets in DefiLlama contract quotes (`contract_fill_default_requires_corroboration`, after collapsing variants, wrappers, and identical underlying tokens) are unavailable. A directly fetched primary quote keeps its own admission even when its value and source match a list fill's claimed upstream attribution; that attribution describes only the intake quote.

Under v7.62 the quarter-hourly refresh checks registered deployments after existing targets, retaining exclusions, review deferrals and request limits. Only the newest contract quote can replace an undated `defillama` or `defillama-list` price. Both `defillama-contract` and its `coingecko-mirror` label need an upstream clock within 1,800 seconds, agreement within 50 bps and the usual fallback checks. Reject list fills, repeated placeholders and exact reference values. Fiat and commodity pegs require a fresh reference. The replacement retains its label, clock and `fallback` confidence without corroboration from the list or other label. Failure leaves the list price undated. Missing prices keep their three-hour contract window.

Tracked NAV classification is authoritative in both intake normalization and price-validation context: an omitted curated NAV flag means false, and a provider's `navToken: true` cannot bypass fixed-peg validation. Untracked rows retain their source classification.
Hourly corroboration and quarter-hourly price refresh restore the registered gold or silver weight before validating cached rows. This keeps fallback price bounds in dollars per token even when the cache omits `commodityOunces`.
Outcome bookkeeping and shared DEX read-clock handling keep required admission fail-closed.


### Source Weights

| Source | Weight | Origin | Cadence and role |
| --- | ---: | --- | --- |
| CoinGecko `/simple/price` | 2 | CoinGecko Simple Price API | One live primary fetch surface per 15-minute publication; requests `include_24hr_vol=true` and `last_updated_at`, rejects stale rows, and quarantines fixed-peg quotes (`coingecko_micro_volume_outlier`) when observed 24h volume is below `COINGECKO_MICRO_VOLUME_MIN_USD` ($1,000) and deviation exceeds `COINGECKO_MICRO_VOLUME_OUTLIER_MAX_DEVIATION_BPS` (500 bps) from the peg/FX reference (excluding NAV and variable pegs; absent volume is recorded as unavailable under R1 without rejection). |
| Hive market × CG HIVE/USD | 2 | Native Hive order book + CoinGecko HIVE/USD | Depth-gated, CG-dependent primary cross-rate (not independent CG corroboration); valid narrow-spread midpoints also serve as a 500-bps veto-only check against divergent CoinGecko HBD quotes without publishing below the depth floor. |
| DefiLlama stablecoins list | 1 | Typed quote from the intake response | Local primary input on every 15-minute publication; no second request. |
| Binance spot | 2 | Binance spot market API | Batch venue input retained in 15-minute consensus. |
| Kraken spot | 2 | Kraken spot market API | Explicit-pair venue input with alias-safe symbol mapping. |
| Bitstamp spot | 1 | Bitstamp spot market API | Lower-weight all-tickers corroboration venue. |
| Coinbase spot | 2 | Coinbase spot market API | Per-symbol venue input. |
| Uniswap V4 on-chain | 3 | Ethereum USDT/USDS pool and Bitstamp USDT/USD | The pool has no hooks. Pharos converts its midpoint only if the Bitstamp book passes all checks. Pool and venue identities prevent a quote from confirming itself or voting twice. |
| Curve on-chain and crvUSD oracle | 3 | Direct Curve on-chain pool & oracle reads | Configured pool routes plus the crvUSD PriceAggregator oracle. |
| Chainlink/Superstate/JPMorgan reserve NAV telemetry | 3 | `reserve_composition` | Matched fresh reserve snapshots, with fresh/static FX conversion for non-USD NAVs. |
| Promoted DEX protocol lanes | 2–3 | Promoted DEX liquidity observations | Per-protocol observations from `dex_prices`; each lane must agree with a hard source or an independent promoted DEX lane, and <!-- GENERATED-START: pricing-aggregate-dex-suppression -->the aggregate is withheld once an overlapping protocol candidate passes registry, freshness, price and TVL checks, even when every lane then fails corroboration.<!-- GENERATED-END: pricing-aggregate-dex-suppression --> |
| Authoritative protocol/NAV overrides | authoritative replacement | Authoritative protocol/NAV route registry | Bounded route registry evaluated after primary consensus for assets with a registered known source, including guarded missing-only exact-pool fallbacks (`curve-thin-onchain`, `hydration-stableswap`, `orca-exact`, `uniswap-v2-exact`, `uniswap-v3-exact`, `uniswap-v4-exact`). |
| CoinGecko Onchain exact-address | provenance weight 1 | CoinGecko Onchain address-price API | Hourly corroboration plus slot-level refresh for missing/address-priced rows; outside the main publication invocation. |

Extended Chainlink NAV cache replay applies to USD-denominated NAVs. A cached foreign NAV converted to USD retains the six-hour replay ceiling. Reserve NAV/supply share configuration-bound successful evidence, independent fetch/source-age checks and trusted FX, never nominal $1. JPMorgan requires current issuer-class/latest-attempt linkage; Chainlink/Superstate may retain current success after a failed attempt.

Curve, Coinbase, Bitvavo and OKX EURC-USDC use the ordered USDC/USD anchor (`Bitstamp → Kraken clockedDepth → Polygon Chainlink`), carrying the winning anchor's single upstream venue key and withholding conversion on `> 100 bps` cross-venue disagreement without charging the Curve circuit breaker. Polygon conversions expire after 300s even on 600s books. All non-metapool Curve routes run via two-pass Multicall3 batching and enforce mandatory exit-depth, sell-input inventory and 5% sell-impact guards (`sellGuard`), with drained pools pruned and verified `>= $100K` Ethereum, Arbitrum, Polygon, Gnosis and Celo pools anchored via USDC, USDT, EURC or PAXG. When both `curve-onchain` spot and `curve-oracle` EMA arrive in the `protocol:curve` family, live spot wins while the dropped EMA stays in `diagnosticPrices`. Shared inputs go in `lineageConflictSources`, separate from `disagreeSources`.

Only Sky USDS checks this breaker. A failed admission read skips this pool alone. Five serial RPC stages share 12s to check one canonical block, three code hashes, balances, decimals, USDT pause and manager blacklist. Require 1M units per side, $1M TVL, spread and 100k sell impact ≤1%, both clocks ≤300s. Missing or vetoed books skip the read. A later USDT veto removes the vote. Outside the 180s DEX latency margin, keep the pool diagnostic if independent sources give a fresh, agreeing high-confidence price. Otherwise retain the agreement and oldest clock. Downstream age limits still apply.

Curve routes ending in USDT use Bitstamp, Coinbase or Kraken. USAT and USDx use the USDT/USDC 3pool parent, both pool keys and the USDC/USD anchor. DUSD uses frxUSD → crvUSD. scrvUSD and sDOLA use reUSD → fxUSD. MUSD and USD1 use `get_dy_underlying` against USDC in 2pool and crv2pool with `basePoolAddress` lineage. For DOLA, unwrap sUSDe onto USDe/USDC at the pool block. Check asset, decimals, positive vault assets and shares, and 0.5–5 USDe per share. Require a fresh sUSDe market check within 1% of vault value. It supplies no vote. sUSDai uses Arbitrum USDC, sUSDat the Ethereum Twocrypto USDC midpoint.

Missing or stale inputs withhold the quote. The exit-depth-weighted median by USD quote value combines passing routes into one `curve-onchain` observation in `protocol:curve`, with the oldest clock and union of pool keys. Guards check `minSellDepthQuoteTokens`, `minSellInputBalanceTokens` and `smallQuoteTokens` versus `impactQuoteTokens` within 5%. Provider diagnostics distinguish `insufficient-sell-depth`, `input-balance`, `impact`, `rpc`, `wrapper-nav`, `wrapper-mark-unavailable` and `wrapper-nav-divergence`.

Promoted DEX corroboration is candidate-scoped. A hard-source match admits only the agreeing protocol lane, while DEX-only corroboration requires an independent protocol lane within the existing divergence threshold. Divergent siblings are excluded with `lacked_corroboration` telemetry rather than inheriting another lane's evidence.

Consensus uses the oldest agreeing clock and weakest mode. An undated leg leaves the clock unknown. Only dated OKX, Bitget, Gate and KuCoin snapshots can defer to the oldest upstream clock, when all other legs use upstream time and span two independent families beyond a list-only pair. When a fixed-peg `high` result includes a DEX or Curve leg, its agreeing non-DEX market quotes are re-run alone. If they span two source families with one hard market, `independentMarketMark` keeps their price, clock and mode; a price reset or pool challenge clears it. Alongside base legs, `dex-promoted` and protocol lanes must fit `getDexCoLegBudgetSec` (30 minutes or the strictest co-leg window minus 180 seconds, whichever is shorter). Only eligible lanes corroborate each other. Held protocol lanes record `outside_co_leg_budget`, `coLegBudgetSec` and `ageSec`, remain available in `consensusSources` for depth targeting and count as neither votes nor disagreement. If fresh legs lack independent agreement after the list-pair downgrade, a lane within 30 minutes may rejoin only in an agreeing hard leg's group, retaining its original clock. DEX-only legs keep their own windows.

The primary CEX, oracle, promoted-DEX, reserve-telemetry and pool-challenge lanes protect depeg detection within publication. Exact-address transport remains detached; CoinGecko Onchain is the sole retained adapter and requires explicit allowlisting. Retired source registry keys, including `cg-ticker`, `pyth`, `redstone` and `coingecko-native-implied`, remain renderable for historical provenance but cannot contribute live observations.

DefiLlama and DexScreener resolve bare addresses against registered deployments first, then reported chains. Both skip unscoped hex addresses. DexScreener checks the symbol on the matched token side.

The current exact-address lane also requires a configured CoinGecko key and canonical deployment identity. It targets missing prices or below-target source depth under its existing freshness, liquidity and request-budget gates; hourly corroboration and slot-level refresh neither bypass admission nor renew an old observation. DexScreener can publish an exact-pool fallback for 15 minutes after collecting positive five-minute volume on a qualified pool. Both v1 cache projections write the activity receipt’s collection time in the legacy `local_fetch` fields. The new reader checks that time against the receipt and restores an unknown market time. The qualified quote is display-only until its 15-minute collection window expires.

Both exact-address callers share one enabled predicate, a flat target list and a scalar circuit outcome. The comma-separated allowlist remains explicit opt-in; no candidates recover successfully, blocked or unattempted work stays neutral, and an answered 404 is an unindexed deployment rather than a provider outage.

Provider config scopes exact books by `stablecoinId` for colliding symbols such as OUSD and USDS. Coinbase AUDD/XSGD/EURC/TGBP-USDC uses the older eligible input, prefers `/book?level=1`, rotates every 15 minutes and falls back to v3 `product_book` on 429. Bitstamp requires bid/ask, positive volume and at most 5s future skew for USDT/USD, USDC/USD, PAXG/USD and EURCV/EUR. SoFiUSD uses ordinary validation. Kraken `clockedDepth` markets including USDT and USDC use the older side of `/0/public/Depth?count=1` within 600s and 5s future skew. Rejected books never inherit fetch time. Batched `/0/public/Ticker` isolates unknown pairs by binary split. Crossed books and spreads above 100 bps fail. Incomplete ticker books may use last trade, diagnostic when undated beside dated evidence and display-only alone. Solo Kraken requires confirmation.

USYC and reUSD use `detailProvider: "coingecko"` so their supplemental lane admits a fresh CoinGecko price and market cap without a live DefiLlama row after DefiLlama's 2026-10-14 delisting; an admitted row's primary supply still wins. (USDY, USP, USD3, and ISC previously used the same supplemental path prior to their listing policy 2.0 delisting.)

## Nominal-reference recovery boundary

`protocol-par` is a nominal reference, never an observed market quote. The current nominal routes are Bima USBD, Quill USDQ (`usdq-quill`, not Quantoz USDQ), Mento XOFm, Mento ZARm and the M0 extension KAST USDK (`usdk-kast`) on M0's reviewed 1:1 USDC redemption route. `isObservedPrice()` rejects both the nominal observation mode and any composite source containing `protocol-par`; a fresh sync timestamp does not make parity observed.

Primary collection already includes assets with retained DEX rows or protocol-source observations, independent of their incumbent price. Each registered promoted protocol lane must pass its existing freshness policy, the $50,000 per-lane TVL floor and candidate-scoped 50-bps corroboration from a hard source or a different DEX source family. One protocol on two chains is not independent corroboration. Admission to primary consensus is distinct from nominal-reference precedence: even an independently corroborated DEX-only consensus remains `confirm_required`, because promoted DEX lanes are not depeg-authoritative. Optimism Velodrome Slipstream's direct-API reader was retired in v6.82; the `velodrome-dex` lane and `dex:velodrome-slipstream` family remain, supplied only by surviving CoinGecko Onchain and GeckoTerminal rows and by any direct row still inside its inventory horizon.

`isTrustedMarketQuote()` and final `settleNominalPriceReferences()` retain nominal publication unless the incumbent passes the existing authoritative depeg-trust gate. XOFm and ZARm additionally admit verified `mento-broker` executable sells through the existing guarded Mento route. Broker precedes `protocol-par` in the first-match live registry; the nominal reference is built independently so circuit/budget skips, failed reads and publication rejection still fall back safely. The quote retains fallback confidence, an upstream original clock strictly younger than the registry five-minute budget, and independently fresh native FX. Nominal, soft or missing incumbents cannot suppress that attempt; authoritative market incumbents retain precedence. Post-validation settlement preserves only an admitted fresh Broker quote. The critical FX loader preserves the hash-bound source mode, cadence, source dates and its configured age budget through to Broker admission. Override application and final settlement assess freshness at their current wall clocks; sync start remains publication metadata, so post-start observations are eligible and quotes that expire during completion fall back. This exception changes publication precedence, never depeg source authority or historical replay; all other nominal routes retain DEC-02. Outside that reviewed Mento exception, adding an exact-address refresh probe, an exchange symbol without verified token identity, a coverage review, provider registration, price-gap acknowledgement or soft-source corroboration cannot by itself recover these assets' observed peg inputs: recovery needs an identity-safe observed path that already satisfies that gate, and changing the gate is a separate pricing-methodology decision. Non-USD recovery also requires its independently fresh native FX reference: PHT is PHP-pegged, XOFm is XOF-pegged, and ZARm is ZAR-pegged, never $1-pegged.

The reviewed XOFm/ZARm routes were checked at Celo block **82423387** (2026-11-10 15:22:25 UTC), hash `0xca8699a5a87b77d4fbf8225defefd49ffd7de8e955bb8ab69a085e64620dd079`, with a matching closing header. The [Mento deployments](https://docs.mento.org/mento-v3/build/deployments/addresses) identify the proxies; [MGP-18](https://forum.mento.org/t/mgp-18-mento-v2-deprecation/137) documents existing-holder Broker exits and global limits. Both input implementations, shared Broker/manager/USDm identities, reserve membership and permissions matched the existing guard. XOFm's 200-bps spread equals the existing ceiling; ZARm's was 30 bps. Oracle reports were respectively 76 and 143 seconds old, live and unexpired. Native route identities and probes live in `mento-broker.ts`; every live read must re-establish these predicates, so this pin never substitutes for current evidence.

| Route | Exchange ID | Native sell depth | Observed output (USDm) |
| --- | --- | ---: | ---: |
| XOFm | `0xc9664df358594c5eaf2f410ab371e2deb8b532ca26162d2bc36d99b8d174567b` | 1,000,000 | 1,671.68741492305084 |
| ZARm | `0x4206e101b13bf29e40b2bfed4cf167271c41677720f2ee786ac1bf5efac101cb` | 1,000 | 60.44805018 |

Successful Broker publication leaves `active_price_coverage_nominal_reference` automatically because coverage grades the observed published quote, even while its nominal fallback is retained separately. Nominal fallback publication stays in that cause. Broker prices remain `confirm_required` for depeg detection, never standalone authority; XOF/ZAR peg references come from their existing independent FX lanes, and unavailable FX clears a carried Broker quote even when no nominal fallback is expressible.

Broker sell quotes include spread. With a flat underlying FX rate and USDm at $1, the reviewed XOFm 200-bps spread alone can produce a −200-bps published divergence. DEWS v6.46 retains that raw quote and divergence but does not let a lone Broker leg establish escalation evidence: without independent confirmation or other qualifying stress, the existing WATCH cap applies. The source-wide [DEWS evidence rule](dews.md#score-formula) also covers AUDm/CADm/COPm and ZARm; Pricing admission and depeg authority are unchanged.

The DL coins API (`coins.llama.fi/prices/current/coingecko:{id}`) is excluded from primary consensus because it re-exports CoinGecko and cannot establish independent agreement. Exact contract-address queries remain eligible only for fallback enrichment.

The DefiLlama contract quote exclusion list (`DL_CONTRACT_QUOTE_EXCLUSIONS`) blocks exact-contract lookups when DefiLlama maps a deployment to the wrong instrument, quotes a token that cannot trade (Initia iUSD) or counts yield owed to the issuer (RISE USDR). Missing-price enrichment and short-lived refresh skip excluded addresses and reject returned quotes. Historical mint/burn price repair skips the exact-contract chart but can still use CoinGecko and DefiLlama `coingecko:` charts. `reviewBy` is a recheck date. Entries stay active until removed. Remove one once the quote matches the instrument.

## Consensus Rules

Before clustering, duplicate source keys collapse to their median, maximum configured weight and conservative observation time. Keys sharing a `depegSourceFamily` then reduce to its strongest representative: correlated provider deployments or CoinGecko list/ticker lanes cannot add votes or median weight.

`computePriceConsensus()` then behaves as follows:

1. 0 sources -> no result
2. 1 source -> `single-source`
3. 2+ sources -> build fully pairwise agreement clusters within a peg-aware threshold
4. best cluster with 2+ members -> initially `high` confidence, publish the cluster median, and keep the best trusted member as internal provenance. Even clusters average the middle sorted pair: 1.0000/1.0001 yields 1.00005, not four-decimal display rounding.
5. no 2+ cluster:
   - fixed pegs -> stay in fixed-peg mode even if the reference price is temporarily unavailable; choose the best trusted fallback source by trust tier first, then reference proximity, and mark `low`
   - NAV tokens -> use a wider 500 bps cluster threshold first, otherwise choose the best trusted fallback source and mark `low`

When multiple clusters have the same size, the winner is chosen deterministically by:

1. larger total cluster weight
2. stronger trust tier (any hard-tier member > mixed > all soft)
3. tighter internal spread
4. proximity to peg reference (when available)
5. stable alphabetical source label as the final tie-break

Source labels list agreeing sources alphabetically, joined with `+` without truncation (one source uses its name directly). Internal provenance ranks the cluster's best member by configured weight, trust tier, reference proximity, then alphabetical source key.

Wave B batches 30 Chainlink market feeds by chain via Multicall3. Missing RPCs remain counted. Blocks must be within 300s and at most 30s ahead of collection. Rounds cannot postdate the block. Base and Arbitrum require initialized sequencers up for over 3,600s. `chainlink-market` votes at weight 2 within 30 minutes, heartbeat + 300s and the voting co-leg budget. This non-solo hard oracle ranks behind traded markets in disagreements. Eligible nonvoters within heartbeat + 300s can corroborate qualifying prices within `max(50, deviationBps)`. The card displays that tolerance. Provider metadata separates `chainlink-heartbeat` checks and `chainlink-suspect-frozen` exclusions from DEX counts.

OKX, Bitget, Bitvavo, Gate and KuCoin run serially with six-hour 403/451 backoff. Exact two-sided books require spread ≤100 bps and ≥$1,000 equivalent daily volume. USDT book conversions and AMM probes stop above 100 bps divergence across eligible Bitstamp, Coinbase, Kraken, OKX and Bitget USD marks. A dated result publishes upstream keys only when every selected leg has a receipt. Converted books require their actual anchor keys. Snapshot legs retain `local_fetch` and cannot prove fiat premiums. AMM targeting includes admitted venues and feeds. CoinGecko mirrors count once through confirmation (AUDX, QCAD, BRL1, USDGO, XAUM).

Only Bitvavo EURC, EUROP and EURCV trades against EUR with per-pair `closeTimestamp` (600s age, 5s future skew) seed both depeg stages. Volume uses the verified USDC-EUR cross or EUR/USD reference. OKX BRL1 lacks that clock. Stage 2 distinguishes missing or stale books from `unsupported-derivation` for other eligible fiat requests. A primary switch cannot turn the onset venue into independent native confirmation.

The internal `sync-stablecoins` metadata samples the first ten unique `(stablecoinId, reason)` `rejectedSevereQuotes` per run from primary CoinGecko micro-volume rejections and uncorroborated severe downside at primary selection or intake prevalidation. Each row records the asset ID, price, reference price, absolute deviation in rounded basis points, rejection reason, observation time and 24-hour USD volume. Unknown clocks and volumes stay null. This sample never supplies a price, corroboration or a pending depeg. The terminal metadata size guard can omit it. Authoritative ERC-4626 NAV pricing for `syrupUSDC` remains intentionally deferred pending pricing methodology review.

Severe fixed-peg downside candidate evidence survives prevalidation and post-enrichment validation while price, source and confidence match the selected primary result. If fallback replaces it, post-enrichment validation combines the current fallback quote with same-run primary candidates, so corroborated low-confidence depegs survive without admitting unrelated, correlated list-only or stale prices.

Downside corroboration counts independent families: CoinGecko-derived lanes share one, DefiLlama list/detail/contract share one, CEX/oracle providers each retain theirs, and promoted DEX lanes count by protocol. CoinGecko plus DefiLlama-list alone is correlated list-aggregator evidence; severe downside needs another corroborating hard or non-list family.

The publication gate also compares the upstream identities carried for each primary candidate. Two severe candidates that share a venue or conversion pool cannot corroborate each other. Independent candidates can corroborate the same severe direction outside the normal price agreement band. When upstream identities are absent, the source-family rule applies.

When a fixed-peg asset already has an open, confirmed row in `depeg_events` (`ended_at IS NULL`, excluding reviewed disputes and never `depeg_pending`), and at least two live independent source families (`depegSourceFamily` plus disjoint `upstreamKeys` where carried, excluding `cached_replay` and `nominal_reference`) confirm that same direction beyond the peg threshold and agree within `OPEN_DEPEG_CONTINUITY_MAX_SPREAD_BPS` (500 bps), publication waives severe-downside all-list-aggregator withholding, the 5%–50% `fallback_search` dead zone, and non-recovery temporal-jump withholding. Staged fallback validation merges same-run primary candidates into its candidate pool under the same independence rule. Any quote admitted only by this path publishes at `priceConfidence: "low"` with `pricePublicationReason: "open-confirmed-depeg-continuity"` (projected on `/api/stablecoins`, `/api/stablecoin/:id`, `/api/stablecoin-summary/:id`, `/api/stablecoin-live-summary/:id`, and `/api/peg-summary`, and cleared whenever replaced, nominal, or unavailable). Outside that condition — including no open confirmed event, `depeg_pending` only, a single source family, shared upstream identity, spread > 500 bps, opposite or recovery-direction moves, cached replays, hard numeric/exact-par/fill-default failures, or an unavailable open-depeg read (`open-depeg-read-failed`, `open-depeg-limit-reached`, `open-depeg-row-invalid`) — standard publication rules stay unchanged, and `sync-stablecoins` metadata records `openDepegContinuity` (plus `quality.openDepegContinuityUnavailableReason` on read unavailability without degrading publication).

## Publication Pool Challenge

`sync-stablecoins` invokes the pool challenge after primary consensus on every 15-minute publication. It remains a critical depeg safeguard: current published challenger pools can downgrade a weak soft-source result or replace it under the independent-protocol rules below; the hourly fallback/address corroboration phase does not replace this check.

After consensus, weak soft-source results where the selected/agreeing source cluster is **pool-challenge eligible** are challenged against current individual priced pools from the accepted immutable challenger publication that meet the live $100K price-evidence TVL minimum and `DEX_FRESHNESS_SEC` freshness. Eligible source families include CoinGecko, DefiLlama-list, `dex-promoted`, and promoted protocol-level DEX sources (`fluid-dex`, `balancer-dex`, `curve-dex`, `uniswap-v3-dex`, `uniswap-v4-dex`, `raydium-dex`, `orca-dex`, `meteora-dex`, `pancakeswap-dex`, `aerodrome-dex`, `velodrome-dex`, `aero-dex`) as long as the selected cluster does not include an exempt hard source. Non-selected hard candidates do not by themselves exempt the selected soft result, but they can corroborate the narrow high-TVL replacement exception below. NAV tokens are never pool-challenged: their fair value is their published NAV, which the peg-aware divergence threshold cannot test against DEX liquidity, so diverging pools cannot downgrade or replace it. The standard divergence threshold is **peg-type-aware**: 500 bps for USD pegs, `min(2× depeg threshold, 500)` for non-USD pegs. High-TVL replacement paths use the peg depeg threshold as their result-vs-pool trigger when the soft result is still inside that same threshold. If ANY qualifying protocol median diverges from the weak result beyond the applicable threshold:

Challengers preserve protocol diversity before 95% coverage and the 50-row cap. Admission and weights use `min(retained TVL, priceEvidenceTvlUsd ?? retained TVL)` and `priceSource ?? source`. The reader expires dated votes after `DEX_PROTOCOL_SOURCE_FRESHNESS_SEC` (35 minutes) from the original observation, even if the publication is still fresh. Only the accepted publication supplies challengers. An empty publication or expired vote cannot be replaced by display pools or protocol prices.

For challenger cohorts with upstream lineage, the pricing reader selects complete, mutually disjoint observations before computing protocol medians. It prefers newer observations, then higher eligible TVL. A cohort with no lineage uses the legacy protocol votes.

1. Confidence downgrades to `low` only while the divergence is unresolved: the downgrade is skipped when **≥2 independent protocol medians corroborate** the selected price and strictly outnumber the diverging protocols (using the same voting authority as DEX replacement precedence). A tie, a diverging majority, or a single corroborating protocol still downgrades, and any replacement that happens still downgrades because DEX evidence displaced the consensus.
2. The price is **replaced** when diverging protocol-level challenger prices span **≥2 independent protocols**: one protocol's pools may share data-quality issues, and one rogue pool inside an otherwise agreeing protocol does not make that protocol count as disagreement. Replacement first collapses each protocol to a TVL-weighted median, then evaluates divergence and the final replacement on those medians. A high-TVL multi-protocol path also replaces a near-peg soft result when at least two independent protocol medians each carry at least `$5M` TVL, are depeg-sized in the same direction, diverge from the soft result by at least the peg depeg threshold, and agree with each other inside the pool-challenge bps band; an additional same-direction high-TVL median that breaks pairwise coherence cannot veto, as Pharos selects the largest coherent same-direction high-TVL subset. A narrow single-protocol exception applies when that protocol median carries at least `$5M` TVL, is itself depeg-sized versus the peg reference, materially diverges from the published soft result, and a hard market/oracle/protocol primary candidate agrees with it within the normal consensus threshold. With only one lower-TVL or uncorroborated diverging protocol, or no coherent high-TVL same-direction subset, the price is preserved at `low` confidence. Diverging protocols must also not be outnumbered by challenger protocols corroborating the current price: replacement weight is provider-reported TVL, and a dormant pool keeps its last traded price behind a large nominal reserve (on 2026-09-24 a Celo Uniswap v3 `VCHF/USD₮` pool last traded 2026-03-15 behind a reported $4.7M reserve replaced `vchf-vnx` against four protocols on the ECB franc rate). These exceptions can still replace against a corroborating majority; any replacement downgrades (item 1).

Before any pool-challenge divergence or replacement decision, protocol-level challenger medians must pass the peg-aware `dex_observation` price validator. This stops inverse or malformed commodity marks from downgrading or replacing a healthy primary price, while valid depeg-sized DEX medians remain eligible for the normal replacement paths.

Replacement retains diagnostic candidates but discards their pre-replacement prices; only `pool-tvl-weighted` contributes, with the oldest contributing clock and `local_fetch` provenance.

If the selected primary price is a severe fixed-peg downside and at least two live candidate sources independently corroborate that downside by source family, including at least one depeg-authoritative source such as Curve on-chain, pool challenge can still downgrade confidence but cannot replace the selected price with a DEX pool median. The same candidate corroboration also satisfies the temporal-jump guard when the previous trusted price was near peg, so near-peg or stale DEX liquidity cannot erase a corroborated severe depeg while weak, uncorroborated soft sources keep the normal challenge behavior.

Promotion consumes protocol aggregates; pool challenges consume dedicated challenger snapshots, not display-oriented top-pool summaries. These views cannot substitute for one another.

Pricing v7.1 requires fresh evidence that a Fluid pool accepts swaps before its prices can enter the aggregate DEX median or the pool challenge. The physical-pool check also applies to observations arriving through other providers.

Dead or explicitly blocked DEX ids, including Bunni and its chain-scoped variants, are filtered upstream and cannot contribute challenger pools, promoted DEX bridge sources, or pool-challenge replacement marks.

This catches weak-source agreement derived from small pools while larger pools show a depeg. Exemption is registry-owned: a selected cluster containing a hard market/oracle/protocol source is not pool-challenged.

---

## Timestamp Semantics

FX reference observation, nominal publication and retrieval are distinct. Open Exchange Rates provides hourly observations during the open FX session. Frankfurter uses TARGET fixing dates. The observation is stamped at ECB concertation (14:10 Europe/Berlin), with a separate nominal publication time. Date-only secondary feeds use a conservative UTC day-start observation. Carries preserve source and observation age. Intraday peg comparisons require clocks within two hours of one another and post-reopen repricing evidence. Peg medians exclude NAV-derived evidence from the traded closure quorum. [Admission and calibration](./depeg-detection.md#reference-admission-and-calibration)

Each winning scheduled stablecoins publication records internal FX admission coverage for its observed token quotes, including when public FX evidence is disabled. For legacy FX publications and verified carried legacy pegs in mixed publications, the watch checks the selected direct rate against that peg’s source timestamp and cadence. The public projection keeps the verified legacy comparison for that peg, including the legacy bullion median when the metal cohort meets quorum. A peg with its own clocked reference follows evidence admission. A selected peer median uses the same contributor, quote-clock and session checks as an evidence-enabled publication. A fresh rate for another currency cannot clear its outage. Two hours of consecutive missing admission in the same open session activate the currency outage watch. A lost generation or missing quote interrupts the measurement. Each accepted canonical write has a unique generation. An equal-clock retry atomically invalidates the old response-ready body, and only the winning generation can write its replacement.

- `priceObservedAt`: effective observation time attached to the selected source price
- `priceObservedAtMode`: freshness provenance for `priceObservedAt`
- `priceObservedAtMode = "upstream"`: from source-native freshness metadata
- `priceObservedAtMode = "local_fetch"`: no trustworthy upstream timestamp, so Pharos uses local fetch time
- `priceObservedAtMode = "unknown"`: legacy or carried-forward metadata did not preserve freshness provenance
- `priceSyncedAt`: when Pharos selected and wrote the price during the current sync
- `priceUpdatedAt`: compatibility alias for the effective observation timestamp, so existing consumers do not read sync-write time as source freshness
- high-confidence cluster labels can name multiple agreeing sources even when the published price is the cluster median rather than any constituent price

Inherited protocol/NAV prices retain the parent's admitted source observation clock. A recent `priceSyncedAt` never rescues stale composite provenance. Pre-intake supply NAV valuation may use an admitted same-run direct CoinGecko parent, including BOLD for the reviewed sBOLD/yBOLD vaults and USN for sUSN. The syzUSD intake route can also use the admitted exact Plasma `defillama-contract` quote for yzUSD when the direct quote fails admission. Without an admissible parent the child's NAV valuation remains unavailable. A published parent-derived quote carries optional `priceDerivation` (parent ID, source, confidence, clock, replay safety, plus `navMethod` for a successful live vault read or `cachedVaultRate` with its original `rateObservedAt`); it is attribution only, travels with that quote through list, detail, live-summary and integration-summary projections, and is cleared whenever the quote is replaced, nominal or unavailable. The Price Transparency card does not render it. Date-only FX observations must name a real ISO calendar day no later than the run's UTC day. Today's daily payload remains valid before its nominal publication hour; a future day cannot gain freshness by clamping its synthetic timestamp to the run clock. Injected frozen-coin rows keep the captured row's own provenance: freshness uses `priceObservedAt`, then `priceUpdatedAt`, falling back to `capturedAt` with mode `unknown` only when both are absent, and a captured price outside its source's freshness budget is cleared instead of being republished as a this-run DefiLlama quote.

Lorenzo sUSD1+ is priced at `getCurrentUnitNav()` on its BNB Chain vault times an accepted USD1 price. The vault is not ERC-4626. Lorenzo alone posts this NAV and last did so on November 6, 2026. The contract gives no date with the value, so the price's observation time is that of the USD1 quote, not of the NAV. The usual vault limits (0.5 to 10), USD1 trust checks and 24-hour cached-rate rescue apply. The same product values the on-chain supply. A market quote never does, because the coin's pools have almost no volume.

Zephyr Scanner distinguishes genuinely absent clocks from present-but-invalid, stale or excessively future-skewed clocks: a rejected scanner clock withholds its price rather than becoming an undated or local-fetch quote, and ZYS's dependent NAV supply valuation is withheld too. ZSD keeps its separate official-circulation supply policy, and an independently admitted preferred market quote keeps its own observation clock. Absent scanner clocks retain the existing undated-price behavior.

The hourly DEX writer selects deduplicated plausible contributors whose valid, positive, non-future original clocks are strictly younger than `DEX_FRESHNESS_SEC` (75 minutes), then applies the existing primary-relative outlier filter within that subset. The median, `source_pool_count`, `source_total_tvl` and displayed protocol sources describe the actual selected median inputs; their oldest clock is `aggregateObservedAt`. An exchange ticker's upstream clock cannot be renewed by refreshing a pool. If no contributor is in budget, the existing full-blend calculation, depth, source provenance and oldest clock survive for conservative vetoes; affirmative readers still refuse out-of-budget evidence. Per-asset `contributorAdmissionByStablecoin` diagnostics record `inBudgetContributorCount`, `totalContributorCount` (plausible, deduplicated inputs before outlier filtering) and `fallbackReason: "no-in-budget-contributors"` when needed.

The hourly DEX writer separately retains original quote clocks in `dex_prices.price_sources_json`: per-family `observedAt` and aggregate-contributor `aggregateObservedAt`, independent of the row's publication `updated_at`. Original registry price clocks survive pool shaping, deduplication and scoring-stage serialization; an old quote wrapped in a new generation remains old evidence. Aggregate affirmative admission validates original clock evidence before protocol filtering: nonempty legacy arrays use the oldest repeated `aggregateObservedAt`; the writer preserves a valid aggregate with no display lane as `{aggregateObservedAt,sources:[]}`, projected publicly as an empty source list. Missing, invalid, nonpositive, nonfinite or future evidence withholds admission. It cannot inherit publication time or the clocks of surviving protocol lanes; a valid aggregate remains available even when none survive. The existing strict aggregate age boundaries apply to that original clock: below 75 minutes with at least $1M source TVL for depeg uses, or below two hourly intervals plus the stage lead with at least $250K for UI comparison and the reviewed VUSD primary tier. Primary consensus and its co-leg budget use the same original clock. Protocol admission retains its separate inclusive 35-minute family and 75-minute aggregate gates; admitted sources expose original `observedAt` as the internal `updatedAt` consumed by promoted lanes. Raw aggregates remain available under separate conservative veto policies. Strict reader activation follows an accepted clocked-writer publication, not the writer deployment alone.

## Downstream Trust Semantics

Public FX evidence ships off by default. The scheduled stablecoins writer omits the observations field on both normal and fallback publications. Readers keep the existing peg comparison on those generations. A publication with the field, including an empty map, activates reference admission.

A Mento Broker sell quote describes executable USDm-valued proceeds. Solayer sUSD's fixed payout per raw token is a valuation. Current peg counts need comparable parity evidence. Reserve NAV admission uses the reviewed asset-specific freshness budget and retains its oracle round time. XAGm reserve coverage records the measured entitlement. The list keeps XAGm's USD quote and uses an incomparable peg label on the wire so a rollback Worker withholds its static-ounce comparison. The current Worker uses the quote-matched entitlement for silver peg comparisons. Historical comparisons also require dated entitlement.

Solayer sUSD needs a dated market quote with `parityQuoteUnit: "accrued-token"` for primary $1 parity admission. Legacy quotes with an omitted unit and protocol valuations can still publish a USD price. They leave the current deviation and current-peg DEX comparison unavailable.

- Source labels are normalized through the pricing-source registry before replay safety, pool-challenge eligibility, fallback-only classification, severe-downside corroboration, and depeg-authority checks run. Composite labels such as `coingecko+geckoterminal` are expanded into their component sources instead of being treated as unknown standalone sources.
- Every registered source declares a `depegSourceFamily`: CoinGecko-derived sources collapse to `coingecko`, DefiLlama list/detail/contract sources to `defillama`, hard market/oracle/protocol sources keep provider-specific families, and promoted DEX lanes keep protocol-specific `dex:*` families. This one family map defines independence for ordinary consensus clustering, severe-downside corroboration and downstream depeg confirmation.
- Fallback/search lanes remain non-authoritative even when their source labels appear inside composite strings. `coinmarketcap`, `defillama-contract`, and CoinGecko mirror/low-volume-style sources are treated as list aggregators for independence checks; Jupiter, DexScreener exact/search/address, DexPaprika, CoinGecko Onchain address augmentation, Alchemy Prices, Moralis, Birdeye, and cached replay cannot satisfy single-source depeg authority.
- Soft single-source prices are never depeg-authoritative
- Soft-only multi-source agreement can still publish, but it remains `confirm_required` downstream unless a hard authoritative source is present
- Hard single-source prices require `upstream` freshness, except legacy unset modes on upstream-capable sources; explicit `local_fetch` remains `confirm_required`
- The `coingecko-native-implied` live pricing lane is retired and emits no live marks; legacy rows remain non-replay-safe and non-authoritative, while downstream depeg detection retains its own traded-pair native-peg checks separately
- Weak fixed-peg price jumps versus the previous trusted price are withheld until corroboration arrives
- Open confirmed depeg continuity quotes publish at `priceConfidence: "low"` (`pricePublicationReason: "open-confirmed-depeg-continuity"`), remain `confirm_required` in `classifyPrimaryDepegTrust()`, are excluded from `price_cache`, `previousTrustedPrices`, nominal-par displacement, parent inheritance, and exit-output price lookups, and cannot open, close, deepen, flip, extend trusted coverage on, or confirm depeg events by themselves

---

`/api/stablecoins` publishes optional `currentPeg` beside each active quote after row admission, using the shared reference, deviation, and comparison calculations across both publication and peg-summary; the row's price/source/original observation clock/mode and source-agreement lists provide the identity and provenance. Publication makes one optional bulk DEX read; overload/read failure leaves its DEX comparison null without withholding the price. The block carries `dexPriceCheckExpiresAt`, the earlier publication/aggregate observation clock plus the existing selector UI freshness budget; readers withhold only the DEX check at that exclusive expiry or when the clock is absent on an older block.

Directory and Chains recheck a clocked current peg comparison against the quote and reference budgets and session at read time. Directory gives a newer peg-summary refusal precedence when its asset, price and observation clock match the list quote. Directory can also use peg-summary when a legacy list lacks clocked peg evidence. These checks apply the published admission policy to current views.

## Confidence Model

The final cached price can carry one of four confidence states:

| Value | Meaning |
| --- | --- |
| `high` | >=2 independent sources agree, or validated authoritative override succeeded |
| `single-source` | 1 live source, or >=2 agreeing sources all list-style aggregators |
| `low` | multiple sources without a strong cluster, or open confirmed depeg continuity (`pricePublicationReason: "open-confirmed-depeg-continuity"`) |
| `fallback` | enrichment quote rather than primary consensus |

`applyListAggregatorDowngrade()` expands composites and downgrades clusters made solely of list-style aggregators (CoinGecko, DefiLlama-list, DefiLlama-contract, CoinMarketCap) from `high` to `single-source`.

`sync-stablecoins` metadata records circulating-value confidence weights and valid reviewed missing-price counts for status display, plus the depeg observation census as `quality.depegObservation`. Unavailable census inputs add the `depeg-observation-incomplete` quality reason without changing execution status. If detection stops before a census exists, the field is null and `quality.depegObservationUnavailableReason` says why. These diagnostics do not alter price selection, publication or confidence assignment.

---

## Update Rules

When changing live pricing behavior, update all relevant surfaces in the same change:

1. Primary and fallback price-enrichment runtime implementation and provider modules
2. the ADR-3 four targets: runtime version source and registry, structured Pricing history entry, this document, and the public Pricing section
3. supply-pipeline documentation, [Depeg Detection](https://pharos.watch/docs/depeg-detection/#stage-2----confirmation), [Pharos Stability Index](https://pharos.watch/docs/stability-index/#cron--storage), or [Blacklist Tracker](https://pharos.watch/docs/blacklist-tracker/#blacklist-sync-state-semantics) when the corresponding pipeline semantics changed
4. [About Pharos](https://pharos.watch/about/) when externally visible data sources change

## Treasury Benchmark Rates

Benchmark feed/retry/fallback semantics are owned by [Yield Intelligence](https://pharos.watch/docs/yield-intelligence/#benchmark-registry), not live-price methodology.

## Stale Data Monitoring (Frontend)

Frontend banners distinguish stale/degraded backend generations from a recent browser fetch; route-monitored queries and freshness presets are independent of price admission. See [public status](https://pharos.watch/status/) for data health.
