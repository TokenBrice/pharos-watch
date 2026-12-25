Yield-bearing stablecoins now account for 107 of the 345 active stablecoins tracked by Pharos (excluding 18 separately classified tokenized funds). Yet two tokens both quoting a 5% annual percentage yield can behave in completely different ways when you hold them in a wallet, post them as collateral, or try to exit during a market shock. The difference starts with how return is delivered on chain and ends with who absorbs losses when an underlying borrower, funding trade, or off-chain fund misses a mark.

## Three ways yield-bearing tokens deliver return

Across Pharos's active registry, 94 of the 107 yield-bearing stablecoins are NAV-accruing tokens (`navToken: true`), while 13 deliver yield through rebasing balances or par-denominated distributions. Each accounting design carries distinct integration and risk trade-offs:

| Design | Active Pharos count | How balance and price behave | Tracked examples |
| --- | --- | --- | --- |
| NAV-accruing share / wrapper | 94 | Token quantity stays fixed; price per share climbs as yield accrues | sUSDe, sUSDS, scrvUSD, spUSDC, spUSDT, steakUSDC, gtUSDCp, yvUSDC-1 |
| Rebasing or par-distributed | 13 | Target price stays near par; wallet balance expands or dividends distribute | OUSD, USDO, cgUSD, STBT, YLDS, A7A5, HBD |

- **Rebasing tokens** hold a nominal $1.00 unit price and periodically increase token balances across eligible addresses. That keeps accounting intuitive for wallets, but many DEX pools and lending markets cannot ingest rebasing tokens without a non-rebasing wrapper, because automatic supply expansion breaks invariant assumptions in AMM contracts.
- **NAV-accruing savings tokens** keep wallet balances constant while the contract's internal share-to-asset exchange rate rises over time. One `sUSDS`, `sUSDe`, or `scrvUSD` trades above $1.00 by design whenever cumulative net yield is positive, and holders realize return by redeeming shares for a larger amount of the parent stablecoin.
- **ERC-4626 curated lending vault receipts** (such as `steakUSDC` on Morpho Vault V2 or `gtUSDCp` by Gauntlet) follow the same rising-NAV accounting, but represent a residual proportional claim on curated lending markets rather than a fixed-rate promise from a single issuer. Interest accrues into share price, and borrower defaults flow straight back out of share price. As detailed in Pharos's [protocol-position explainer](/learn/mechanisms/protocol-position/), separate chain deployments under the same curator brand (such as Gauntlet USDC Prime on Ethereum, Base, and Arbitrum) are non-fungible tokens with independent exchange rates and local liquidity.

## Why NAV tokens are not par-pegged

Treating a NAV-accruing token like a $1.00 payment stablecoin produces false alarms on the upside and blind spots on the downside. If `sUSDe` or `USYC` trades at $1.14 because it has accrued 14% cumulative yield since inception, a naive par-peg monitor would flag a +1,400 bps upside depeg when the token is actually trading exactly at fair value. Conversely, if the same token falls from $1.14 to $1.05 during a liquidity crunch, a $1.00 monitor still sees a price above one dollar even though holders just lost nearly 8% of their position value, or about 64% of the accrued yield.

For that reason, Pharos separates NAV tokens from par-pegged coins across its analytics stack:

- **Depeg detection and DEWS:** Par-peg depeg tracking and the Depeg Early Warning System (DEWS) exclude NAV wrappers rather than scoring their rising share price against $1.00.
- **Price-to-NAV dislocation:** True stress on a NAV token appears as a discount between secondary-market price and the contract's `convertToAssets()` or published administrator NAV, or as a sudden drop in the exchange rate itself. Pharos's [USYC NAV pricing case study](/learn/case-studies/usyc-nav-pricing-2025/) and [USD0++ redemption floor case study](/learn/case-studies/usd0pp-usual-2025/) document how DeFi collateral markets misprice NAV tokens when oracle feeds conflate par value with realizable exit value.

## How Pharos resolves APY across four evidence tiers

Headline APYs posted on protocol dashboards often blend temporary token incentives, unverified epoch projections, or stale pool snapshots. Pharos's [Yield Intelligence](/yield/) pipeline resolves APY in a strict four-tier priority order, retaining deterministic observations ahead of modeled proxies:

1. **Tier 1 (Deterministic on-chain reads):** Direct `eth_call` reads against deployed vault contracts on pinned block headers. Generic ERC-4626 readers query `convertToAssets()` for one whole share and compute annualized return across actual elapsed 7-day and 30-day intervals against durable historical anchors, rejecting implausible readings above `300%` APY. Protocol-specific estimators handle designs where trailing share deltas lag real rates, such as Curve `scrvUSD`'s `profitUnlockingRate()` and Liquity V2 Stability Pool borrower interest (`bold-liquity`).
2. **Tier 2 (Curated DeFiLlama pools and protocol APIs):** Verified single-exposure pool pins and protocol-native yield feeds, subject to address corroboration and collision blocklists so two tokens sharing a ticker cannot borrow each other's yield history.
3. **Tier 3 (Price-derived fallbacks):** Annualized return between distinct NAV quotes for USD-denominated NAV tokens when deterministic reads are unavailable. Pharos never applies USD price drift to EUR-native, gold-native, or rebasing yield, because currency or metal spot moves are not holder income.
4. **Tier 4 (Rate-derived benchmark proxies):** Explicitly reviewed spread formulas (`max(0, benchmarkRate - spreadBps / 100)`) anchored to live benchmark series including 3-month U.S. Treasuries (`DGS3MO`), New York Fed `USD_EFFR`, ECB 3-month compounded €STR, and SIX 3-month compounded SARON. Rate-derived rows are labeled as modeled proxies, never observed holder returns.

## How Pharos Yield Score (PYS) decomposes yield risk

Pharos Yield Score (PYS) scores yield opportunities on a 0 to 100 scale to answer one question: how much return a venue delivers per unit of measured risk. PYS is a risk-adjusted efficiency metric, not a safety verdict and not an investment recommendation. A lower-rated coin offering a steep spread can still rank above a higher-rated coin if the spread compensates for the penalty curve.

In `computePYS()`, Pharos decomposes every eligible row through five explicit steps:

1. **Benchmark spread and USD hurdle rebase:** `benchmarkSpread = apy30d - benchmarkRate`. Non-USD rows with a healthy USD benchmark rebase local policy-rate differences onto a common USD footing (`effectiveYield = max(0, apy30d + 0.25 * benchmarkSpread + (usdBenchmarkRate - benchmarkRate))`), preventing high-inflation currency benchmarks from inflating raw scores.
2. **Source-risk multiplier (`sourceRiskPenalty`):** A multiplier clamped between `1.0` and `2.5` derived from reward-token share (`rewardShare > 0.5` flags reward-heavy rows), venue depth relative to coin supply (`deep >= 1%`, `moderate 0.1% to < 1%`, `thin < 0.1%`), observation count, source switches, and a five-factor venue-risk score weighted across audits (20%), centralization (30%), funds management (30%), liquidity (15%), and operational risk (5%).
3. **Steeper safety penalty:** `riskPenalty = max(0.5, (101 - safetyScore) / 20)`, raised to the `1.75` power (`yieldEfficiency = (effectiveYield / sourceRiskPenalty) / (riskPenalty ^ 1.75)`). Unrated coins use a conservative default of `40` only when the common safety snapshot is healthy; if the safety snapshot is unavailable, PYS is withheld.
4. **Consistency multiplier:** `sustainabilityMult = max(0.3, 1.0 - apyVarianceScore)`, rewarding steady 30-day APY over volatile incentive spikes. Missing variance withholds PYS rather than assuming zero variance.
5. **Fail-closed null reasons:** Stale sources, expired benchmarks, missing opportunity evidence, or non-positive effective yield withhold PYS with a machine-readable `pysNullReason` instead of printing zero.

## Redemption queues, liquidity traps, and wrapper ceilings

High on-chain APY almost always comes from taking one of three structural constraints that matter only when you try to exit:

- **Lending utilization lockups:** In ERC-4626 lending vaults, 90% to 98% of deposited USDC or USDT can be lent to borrowers at any moment. Exiting requires idle vault cash or liquidity-adapter capacity; if borrowers do not repay, holders wait or sell at a discount on thin DEX pools.
- **Unstaking cooldowns and fund gates:** Delta-neutral staking wrappers enforce multi-day cooldown periods before underlying assets unlock, while tokenized credit and UCITS TRS funds impose monthly or quarterly redemption windows and sub-fund-level gates (for instance, a 25% sub-fund redemption cap in UCITS overnight swap structures).
- **Inherited parent limits:** A wrapper cannot outscore the asset it wraps. Under Pharos's Safety Score rules, parent backing, freeze, and mint-authority weaknesses travel straight down the dependency graph to every savings token and lending vault built on top of it.

Before allocating into any yield-bearing stablecoin, compare its `yieldType`, source-risk breakdown, and underlying Safety Score on [Yield Intelligence](/yield/) and trace its upstream dependencies on the [Dependency Map](/dependency-map/).
