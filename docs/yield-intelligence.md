# Yield Intelligence

Risk-adjusted yield tracking and ranking for yield-bearing stablecoins and curated lending opportunities. Computes APY from deterministic on-chain reads, curated DeFiLlama pools, protocol-native yield APIs, price history, and benchmark-derived fallbacks; scores via the Pharos Yield Score (PYS); and serves `/yield` plus a stablecoin-detail yield section for any asset with a published ranking row (even when not statically marked `yieldBearing`, e.g. USDC/USDT lending or XAUT's Yo Protocol venue).

> **Agent navigation** — [Methodology Versioning](#methodology-versioning) · [Tracked Coins](#tracked-coins) · [Source-Aware APY Resolution](#source-aware-apy-resolution) (tiers 1–4 and lending discovery follow as sibling sections; [Tier 2.5](#tier-25-protocol-native-yield-apis) ~13 KB) · [Pharos Yield Score (PYS)](#pharos-yield-score-pys) ~10 KB · [Source-risk policy](#source-risk-rank-attribution-and-neutral-policy) ~14 KB · [Benchmark Registry](#benchmark-registry) ~15 KB · [Warning Signals](#warning-signals) ~10 KB · [Engineering Contract](#engineering-contract) ~13 KB.

---

## Methodology Versioning

- **Current methodology version:** <!-- GENERATED-START: methodology-version-yield-methodology -->`v8.76`<!-- GENERATED-END: methodology-version-yield-methodology -->
- **Public changelog page:** `/methodology/yield-changelog/`

Yield versions are bumped when APY source resolution, source arbitration, history semantics, PYS scoring logic, or score-affecting publication rules change.

Reviewed asset and source holds exclude affected opportunities from current rankings. Yield history returns `current: null` when the latest observation is held and retains that observation in the dated series. The sBOLD incident hold withholds the Kong/Yearn vault rate and the price-derived fallback until the vault has reopened, backing is reconciled and a current exact-vault holder rate is verified.

**Open release gates:** Activation dates, version deltas, and provisional-date re-dating live in the [structured public changelog](https://pharos.watch/methodology/yield-changelog/). v8.49 requires fresh admitted observations and a valid comparison anchor; v8.48 requires fixed-clock input/output comparison and owner review of changed outcomes, separate from fresh producer observations and production resource evidence. Replay cannot reconstruct pruned mint evidence or unknown legacy Midas clocks. These are obligations, not claims of completed replay, deploy, or production health. See [PYS rules](#pharos-yield-score-pys), [benchmark registry](#benchmark-registry), and [external opportunity admission](#external-opportunity-admission).

---

## Tracked Coins

Every stablecoin with `flags.yieldBearing: true` and `active` or `pre-launch` lifecycle (`YIELD_BEARING_STABLECOINS`) enters the yield manifest; frozen, quarantined, and delisted assets leave it. Live cron runs on the active subset (`status` absent or `active`), while pre-launch or intentionally uncovered assets stay explicit in the manifest. Assets in `pre-launch` lifecycle status skip explicit lending overrides until active. The sync also supports deterministic custom sources for select non-yield-bearing coins, exact-pool curated overrides for select non-stablecoins, and automatic lending discovery for tracked non-gold/silver stablecoins rated C- or above (safety score >= 50), including `yieldBearing` coins. `yieldConfig` provides canonical source/type labels; `defillama-auto` rows synthesize protocol-derived labels. Tracked savings wrappers own their runtime readers and history; when live, the publisher may also expose that source on the active parent with key `linked-variant:<variantId>:<sourceKey>` for context without marking the parent `yieldBearing` or projecting external opportunities (`lending-opportunity`, `fixed-yield`, `structured-tranche`).

Open USD (`ousd-open-standard`) is not a holder-yield asset: its [reserve page](https://reserves.bridge.xyz/ousd) describes earnings shared with platforms, not on-chain holder return (no intentional gap needed). Origin Dollar's `OUSD` native pool belongs to `ousd-origin-protocol`; address or chain-scoped symbol evidence cannot transfer it to Open USD. Revisit if a holder-return instrument or identity-bound lending market appears.

| Field | Type | Description |
| --- | --- | --- |
| `yieldSource` | `string` | Human-readable source name (e.g. "Ethena staking"). Optional for auto-discovered lending rows |
| `yieldType` | `YieldType` | Mechanism classification (see below). Optional for auto-discovered lending rows |

### Yield Types

| Type                  | Description                                                              |
| --------------------- | ------------------------------------------------------------------------ |
| `lending-vault`       | Deposited into lending protocols or vault strategies                     |
| `rebase`              | Token supply rebases to distribute yield                                 |
| `fee-sharing`         | Protocol fees passed to holders                                          |
| `lp-receipt`          | LP position wrapped as stablecoin                                        |
| `nav-appreciation`    | Token price appreciates as backing grows                                 |
| `governance-set`      | Yield rate set by governance vote                                        |
| `lending-opportunity` | Auto-discovered best lending market from the curated allowlist           |
| `fixed-yield`         | Fixed-maturity principal-token opportunity over an underlying stablecoin |
| `structured-tranche`  | Senior/junior tranche opportunity over an underlying yield market        |

Labels and styles are centralized in the shared classification registry (`YIELD_TYPE_LABELS`, `YIELD_TYPE_STYLES`), keeping every yield type consistently named across the app.

---

## Source-Aware APY Resolution

USYC follows the issuer's next business-day reporting deadline and deduplicates repeated NAV observations. Price-derived returns annualize between distinct quotes; supplemental vault projections carry the verified provider clock when available. The rollback family cache keeps the longest safe lifetime supported by its quotes (up to the family deadline) and withholds earlier-expiring quotes; for undated input, rollback uses fetch time while current reads keep age unknown. Legacy USYC rows with a published age derive the issuer calendar from publication time minus that age. Retrieval time measures delivery; only supported upstream clocks establish observation age.

The sync cron resolves APY in priority order. Deterministic and curated rows can coexist; confidence-weighted arbitration picks the primary row and retains alternatives.

## Tier 1: On-Chain Reads

Tier 1 EVM rate readers share one block header per chain per run. RPC and explorer calls use its block number, and the rate carries the block timestamp. If neither RPC nor the configured explorer supplies a valid header within the stage budget, the reader skips the rate and records the failure.

Reads protocol state directly via `eth_call` RPC. The main path reads vault exchange rates and computes APY from the 7-day rate delta; special-case estimators can also derive APR from raw protocol state.

Tier 1 rate sources measure venue TVL from the vault's own assets: every ERC-4626 config except thBILL, whose `totalAssets()` reverts, reads `totalAssets` in the rate batches and values it at the underlying asset's observed USD price. The on-chain figure wins over the pinned DeFiLlama pool, which can describe another product or part of this one; the pool's TVL is the fallback when the read, its asset binding or the price is unavailable. A fallback is not stored in history or compared. Zero counts. Unavailable measurements remain null and fail closed for external-opportunity eligibility.

**Coins that earn their own yield:** on holder rows of a `yieldBearing` coin, `sourceTvlUsd` is the coin's published supply on all chains and `sourceTvlBasis` is `coin-supply`. A missing supply publishes null. External opportunities (including a vault's projected parent row), stability pools and price-derived proxies keep their own figure and carry no basis. So do yBOLD and HBD, whose rate is paid only on a separate deposit.

Exact contracts, chains, selectors and optional TVL reads are owned by the `ON_CHAIN_RATE_CONFIGS` registry and `OnChainRateConfig` schema. ERC-4626 entries
use `convertToAssets(uint256)` with one whole share in the vault's share decimals, then decode the result in underlying-asset
decimals. Non-ERC-4626 custom Tier 1 selectors cover Axis sUSDx and Unitas XGLD (`exchangeRate()`), f(x) Protocol fxSAVE (`nav()` in USD per share rather than fxSP base-pool shares), Astherus asUSDF (`exchangePrice()` on its Earn contract), and Lorenzo sUSD1+ (`getCurrentUnitNav()`). For sUSD1+, as with XGLD, the read reflects manager-updated epoch/settlement NAV rather than independently verified strategy profit.
XGLD's rate is denominated in XAUt per token, so its growth measures the administered gold-unit return rather than changes in gold's USD price. It is an issuer-published NAV figure, not independently reconciled strategy profit: the privileged rate updater can increase it by up to 5 bps per update with no minimum update interval. The existing seven-day anchor, bootstrap rules and generic 300% APY sanity bound still apply; they do not independently verify realized income.
Protocol-specific assets use the dedicated paths described below. `totalAssets`
counts the underlying asset, so EURCV and ZCHF vaults are valued at the observed USD price of that asset. Gold-denominated XGLD has no TVL read.

**Epoch-settled share prices:** AA FalconX has no Tier 1 or price-derived source. Its share price moves only when a monthly epoch settles, so a rolling window reads about zero or annualizes a month's income over a week. Its pinned DeFiLlama pool, which measures whole epochs, is the only return source; without it FalconX has no current APY.

`scrvusd-curve` is permanently excluded from the generic Tier 1 reader: its trailing 7-day `convertToAssets(1e18)` delta understates Curve's current profit-unlock APY. The dedicated scrvUSD current-rate estimator and independent DeFiLlama alternative remain active. `ustb-superstate` is also permanently excluded because USTB does not implement ERC-4626; its issuer-fund DeFiLlama pin remains available. A future dedicated Superstate NAV reader requires separate identity, freshness, units, and historical-anchor evidence.

**APY formula:**

```
lookbackDays = (publication_time - anchor_time) / 86_400
apy = ((rate_now / rate_anchor) ^ (365.25 / lookbackDays) - 1) * 100
```

The anchor is the newest published positive exchange rate at least seven days old; annualization uses its actual elapsed interval, not a fixed seven days. The row's `apy30d` applies the same formula to the oldest rate in the 30-day window: see [30-day APY of on-chain rate sources](#30-day-apy-of-on-chain-rate-sources).

The generic exchange-rate reader rejects computed APY above `DETERMINISTIC_APY_SANITY_MAX = 300`. Rejected observations are not published as `onchain` rows and the suspicious current exchange rate is not written as a new anchor; the resolver continues through lower tiers so curated DeFiLlama, protocol-API, or rate-derived coverage can win. The post-V9 sync records the rejected Tier 1 count at `sourceCoverage.onChainEnvelopeRejectionCount` and bounded examples at `sourceCoverage.onChainEnvelopeRejections` with a truncation flag. Those examples are diagnostic sync metadata only; fallback resolution is unchanged. Negative APY remains allowed because it is bounded by the ratio formula and can be useful stress evidence.

Invalid inputs or overflowed annualization return an explicit unavailable result with a named rejection reason; they do not become a 0% observation or a new history anchor. A genuine unchanged exchange rate still measures 0%.

Even when Tier 1 succeeds, the cron still falls through to Tier 2 to collect additional wrapper/native DeFiLlama rows. Without an admissible prior rate, the generic reader resolves an **anchor-only** observation, not measured zero yield. The next admitted publication persists its existing seed shape (`apy: 0`, `apy_base: null`, positive `exchange_rate`) in `yield_history` with `is_best: 0`, under the same atomic generation fence. Seeds do not enter current yield rows, arbitration, rankings or alternatives, measured-coverage counts, or current rolling-statistics samples. Historical seed filtering is unchanged. A later admissible observation uses the durable anchor to compute return; genuine flat-rate zero and negative returns remain measured yield. Existing empty/absolute-coverage guards still hold the generation when independent measured coverage is insufficient; seeds do not bypass them.

### Special-case Tier 1 estimator: Curve scrvUSD

scrvUSD uses a protocol-specific on-chain current-rate reader instead of the generic 7-day exchange-rate reader. The vault is a Yearn V3 vault that distributes newly reported crvUSD rewards through a profit-unlock stream, so the current APY shown by Curve and DeFiLlama is the daily-compounded value of the active unlock rate rather than the trailing 7-day `pricePerShare` delta.

**Reads:**

- `scrvUSD.totalAssets()`
- `scrvUSD.totalSupply()`
- `scrvUSD.profitUnlockingRate()`
- `scrvUSD.fullProfitUnlockDate()`

**Formula:**

```
sharesPerSecond = profitUnlockingRate / 1e12 / 1e18
apr             = sharesPerSecond * 31_536_000 / totalSupply
apy             = ((1 + apr / 365) ^ 365 - 1) * 100
```

When `fullProfitUnlockDate` is no longer in the future, the current unlock rate is treated as 0. The row publishes under source key `onchain:scrvusd-curve:scrvusd-current-rate`, leaving the old parent-owned `crvUSD` history unmixed. The curated DeFiLlama pool `5fd328af-4203-471b-bd16-1705c726d926` remains an alternative/fallback source.

### Special-case Tier 1 estimator: LUSD / B.Protocol Stability Pool

LUSD also has a deterministic on-chain estimator for the Liquity v1 Stability Pool via B.Protocol, labeled `B.Protocol Stability Pool (LQTY only)`. TVL and APR require an admitted USD price. Unpriced rows are omitted.

**Reads:**

- `stabilityPool.getTotalLUSDDeposits()` on Ethereum
- `communityIssuance.totalLQTYIssued()` on Ethereum
- CoinGecko `liquity` USD price

**Formula:**

```
remainingLqtyRewards = max(0, 32_000_000 - totalLQTYIssued)
dailyIssuanceFactor  = 1 - 0.5^(1 / 365)
apr                  = remainingLqtyRewards * dailyIssuanceFactor * lqtyPriceUsd / totalLUSDDeposits * 365 * 100
```

**Caveat:** This source captures only the projected LQTY incentive stream. It deliberately excludes ETH liquidation gains, so it is a lower-bound estimate of the full Stability Pool return.

### Special-case Tier 1 estimator: Liquity V2 Stability Pools

Liquity V2 uses a deterministic branch reader (`fetchLiquityV2StabilityPoolSource`), parameterized by chain, CollateralRegistry, and branch table:

| Coin           | Chain    | Branches         | Source key             | Label                                        |
| -------------- | -------- | ---------------- | ---------------------- | -------------------------------------------- |
| `bold-liquity` | Ethereum | wstETH, WETH, rETH | `onchain:bold-liquity` | `Liquity V2 Stability Pools (interest-only) - APR` |

This row publishes `yieldType: lending-vault`, and `sourceTvlUsd` is USD-valued Stability Pool deposits (null if unpriced, v8.68). BOLD is not yield-bearing itself — the Stability Pool is the deposit venue, as with LUSD — so it is a standalone source-registry entry rather than a yield-bearing manifest asset. (`bd-basedollar` previously shared this reader; its live entry was retired on 2026-11-24 upon delisting while `onchain:bd-basedollar` remains in `YIELD_SOURCE_KEY_ROUTES` for historical row attribution.)

This row is what keeps BOLD off its own wrapper's numbers. `bold-liquity` has no curated DeFiLlama pool and no variant-map entry: the tracked Yearn `yBOLD` wrapper owns the Yearn venue, and its linked-variant projection reaches BOLD only as a lower-evidence `lending-opportunity` alternative.

**Reads:**

- One batched `eth_call` read per refresh: the CollateralRegistry branch count plus each branch's Stability Pool deposits, `aggWeightedDebtSum`, and shutdown state

**Formula:**

```
aggregateBorrowerInterest = Σ activeBranch(aggWeightedDebtSum)
apr = 0.75 * aggregateBorrowerInterest / totalStabilityPoolDeposits * 100
```

Shutdown branches contribute zero interest but keep their deposits in the denominator, so the published number is the deposit-weighted aggregate across every branch rather than any single branch's rate. The reader fails closed if any read fails or if the CollateralRegistry reports a branch count different from the configured branch table (e.g. after a governor registers Base Dollar's announced AERO/LP branch), so a row is published only with complete branch coverage.

**Caveat:** This is a deliberately conservative interest-only undercount. It excludes upfront borrowing fees and liquidation collateral gains, so it does not represent the full Stability Pool return.

## Tier 2: DeFiLlama Yields API (Multi-Source)

Collects **all** matching DL pools per coin via `matchAllDlPools` (three layers). Each unique pool found becomes a separate row in `yield_data`. The `is_best = 1` row per coin is the winner of the confidence-weighted arbitration described above — evidence class and confidence tier rank ahead of raw APY — and every other row is `is_best = 0`.

Before matching, the worker now preserves any single-exposure pool that is either:

- a normal DeFiLlama stablecoin pool (`stablecoin === true`), or
- explicitly relevant via `YIELD_POOL_MAP`, or
- explicitly relevant via a configured wrapper symbol in `YIELD_VARIANT_MAP`, or
- explicitly relevant via `EXPLICIT_YIELD_SOURCE_POOL_MAP`

This keeps configured wrapper pools like `fxSAVE` eligible even when DeFiLlama marks them `stablecoin: false`, and it also preserves exact curated non-stablecoin venues such as XAUT's isolated Yo Protocol market.

**Layer 1 — Static map:** `YIELD_POOL_MAP` maps Pharos ID to a DL pool UUID. Filters for `exposure === "single"` and identifies the native/primary yield source. A missing pinned UUID fails closed for that native mapping; it cannot borrow a generic venue's APY under the native label. Dead-pin diagnostics retain `missing-pool`. A pinned row that was read but rejected by the APY envelope is unavailable evidence, not a missing pin. Independent configured source tiers may still resolve.

**Layer 2 — Variant map:** `YIELD_VARIANT_MAP` maps to a wrapper/savings pool symbol and can also pin the wrapper chain, address, and preferred DeFiLlama project. Every generic candidate must have the wrapper's exact normalized symbol; an address proves the deposit asset, not receipt ownership. Pendle/Spectra PT and LP markets (`pendle-v2`, `spectra-v2`) are excluded from this layer and remain external opportunities. Resolution prefers configured address identity, and only falls back to symbol when address evidence is absent and the chain-scoped match is unambiguous. Supplied contradictory or multi-asset address evidence fails closed rather than reverting to the ticker. Filters require `exposure === "single"` (stablecoin flag intentionally relaxed, since savings wrappers like fxSAVE are not flagged `stablecoin = true` in DeFiLlama). Differently shaped holder sources require an exact curated pin.

Same-chain, same-symbol receipt ambiguity requires a curated UUID rather than maximum TVL. The native pool registry owns exact identities: a receipt, issuer fund, collateral market and bridged venue are not interchangeable. Supplied underlying-address evidence that contradicts the tracked contract also blocks Layer 3 ticker fallback.

**Layer 3 — Base-symbol fallback:** Used only when both static maps miss, the coin has no intentional-gap reason, and it has no Tier-1 on-chain rate config (a configured on-chain rate already measures the coin's intrinsic yield, so a symbol guess could only add a third-party venue; the skip holds even when that run's read fails). Address-corroborated candidates must also have the tracked instrument's exact normalized symbol and no same-chain same-symbol ambiguity. An underlying-address match alone establishes a deposit asset, never receipt ownership: differently named tranches stay in the supplemental opportunity lane, so Royco's senior tranche cannot become apyUSD native holder yield. When corroborating address evidence is unavailable, only an unambiguous exact-symbol candidate is eligible; supplied contradictory addresses fail closed. Symbols shorter than 4 characters are excluded from fallback matching. Filters require `exposure === "single"` and `stablecoin === true`, and exclude yield-tokenization markets (`pendle-v2`, `spectra-v2`): their PT implied APY and market TVL are not the wrapper's native return. Pendle markets publish separately as `fixed-yield` protocol-API rows. Ambiguous fallback candidates are dropped instead of guessed. A Layer 3 match whose DeFiLlama project is an authored lending venue (`LAYER3_EXCLUDED_VENUE_PROJECTS`: `LENDING_PROTOCOL_ALLOWLIST` plus reviewed non-discovery venues such as Project 0) is a deposit market that holds the coin, not its own yield, so the match is skipped rather than published. Layer 3 never adopts a lending-venue pool: venue opportunities come only from [lending discovery](#automatic-lending-pool-discovery) under its own admission rules, and a skipped row is not a resolved source, so the coin's price-derived native fallback still runs. An issuer's own pool inside such a project must be pinned in the native pool registry (OpenEden's USDO), and a reviewed vault share whose own venue is the pool project (`YIELD_VARIANT_CHILD_VENUE_PROTOCOLS`) is not skipped.

Ethereum Frankencoin Savings is an exact external `lending-opportunity` for ZCHF without `flags.yieldBearing`; plain ZCHF holdings do not earn it. A non-rejected curated explicit pool takes precedence over auto-discovered same-asset/same-type candidates, including an incumbent; Gnosis remains an alternative. K3 sBOLD's gross Stability Pool pin is permanently excluded because gross venue rates do not establish net holder returns (HedgeCore sUSD's gross Venus pin and intentional gap were retired upon its listing policy 2.0 delisting).

**Exact-pool overrides:** `EXPLICIT_YIELD_SOURCE_POOL_MAP` publishes a named venue only when UUID, project, chain and symbol match and APY/TVL gates pass. This separate lane can admit commodity opportunities such as XAUT's Yo Protocol venue without treating mixed-RWA baskets as single-asset commodity yield.

**Variant ownership:** The yield variant registry owns wrapper identities, labels and types. `YIELD_VARIANT_MAP` applies only when the yield-bearing wrapper is not tracked separately; tracked wrappers own their native sources and history. AZND is frozen with no runtime loAZND variant. Falcon sUSDf and Gnosis sDAI own their sources separately from USDf and Ethereum sDAI. Saturn sUSDat owns its ERC-4626 source, not the USDat parent; its NAV includes credit valuation and income rather than a guaranteed cash savings rate.

APY, base/reward split, pool TVL, and pool UUID are all taken directly from the DL response.

**Restricted rewards:** DL's `apy` is `apyBase + apyReward`, including campaigns a general depositor cannot claim. A pool listed in `YIELD_POOL_RESTRICTED_REWARD_IDS` (same file as `YIELD_POOL_MAP`, each entry citing its campaign) is converted at DL intake (`filterValidDlPools`) to a base-only payload, `apy: apyBase` with `apyReward: null`, so every lane that reads the pool publishes the base. The intake APY envelope bounds that base, not the gated total. A listed pool without a finite `apyBase` is rejected at intake, like an envelope breach, instead of publishing the gated total. The first entry is steakUSDG on Robinhood Chain, whose reward leg is a Merkl whitelist campaign for Robinhood users. On 2026-11-18 the stored steakUSDG and USDG rows in both history tiers were backfilled to the same base-only payload, so the 30-day mean reflects the base immediately; publish-time PYS evidence (`pys_at_publish`, `pys_inputs_at_publish`) keeps its recorded values.

## Tier 2.5: Protocol-Native Yield APIs

For coins whose native savings path is published by the protocol itself but is not exposed as a usable DeFiLlama pool, the sync can ingest a curated protocol-owned earn endpoint directly.

Protocol-specific lending-market readers that query protocol state directly also live in this tier. Even when the transport is an on-chain call, these rows are treated as curated protocol-native venues rather than Tier 1 deterministic native-wrapper sources, so arbitration still prefers a stronger native wrapper or savings source when one exists.

This tier can carry wrapper-over-wrapper native sources when the upstream venue measures the managed wrapper's own return. Yearn `yBOLD` has a first-party holder path. Base BOLD publishes its own deterministic Liquity V2 Stability Pool aggregate, with eligible wrapper projections retained as external opportunities. The reviewed sBOLD incident hold suppresses the K3-tagged Yearn/Kong row and its known vault-rate alternatives before linked projection. Any new mapping requires independent holder-ownership proof.

The Royco Dawn adapter skips fetches and required-cache checks while its project-wide hold is active. When enabled, the Dawn explorer API emits `structured-tranche` senior and junior rows above the local TVL floor (`royco-dawn:<chainId>:<marketId>:{senior,junior}`), without adding tranche tokens to the stablecoin registry. Deposit tokens map to tracked stablecoins by chain/address first, attaching unindexed wrappers such as Neutrl `sNUSD` to their parent. Their `discovered` tier keeps them from displacing the coin's own vault.

Pendle supplemental PT markets also live in this tier. The Pendle REST reader emits active stable-category principal-token markets as `fixed-yield` protocol-API rows using implied APY, the PT market address as `sourcePool`, and source keys shaped as `protocol-api:pendle:<chain>:<marketAddress>`. Identity resolution keeps the PT market's underlying asset symbol/address for stablecoin matching. These rows are external opportunity alternatives: they can attach to the matched underlying stablecoin for comparison, but they do not replace native holder-yield rows or project through variant inheritance.

Supplied token addresses are authoritative in protocol-native identity resolution: an unresolved address never falls back to a unique ticker. In particular, Axis USDx Pendle markets cannot attach to Hex Trust USDX.

Source links resolve instrument keys before protocol labels or issuer fallbacks, and send readers to the yield source rather than a data aggregator. A valid DeFiLlama UUID resolves, in order, to a configured pool-specific deep link, the owner's configured link for its pinned native pool, then the venue's app named by the published `venueProtocol` (the pool's DeFiLlama project) before the row label; only an unmapped venue falls back to the DeFiLlama pool page, and an unrelated deposit venue never inherits an issuer link. Validated linked variants use child ownership. Pendle keys resolve to the market's PT swap page with chain context. Ethereum Frankencoin Savings links to `https://app.frankencoin.com/savings?chain=ethereum`. Non-pool sources retain protocol/issuer fallbacks.

### External opportunity admission

Before selection, every external lending, fixed-yield or structured-tranche opportunity needs positive tracked supply and finite measured venue TVL. TVL must meet both the venue chain’s absolute floor and 0.1% of tracked supply in USD. Supply or assets under management cannot substitute for venue TVL. The rule applies across all readers, including explicit pins and supplemental sources. Non-publishable `anchor-only` history seeds and native holder yields fall outside this test. Lending suggestions also exclude venues linked to Resolv, `USR`, `stUSR` or `wstUSR`.

All supplemental candidates pass the shared `PYS_APY_SANITY_MAX = 300` envelope before cache publication and again when the cache is read. Over-envelope rows are rejected and counted separately from malformed rows.

The tracked optional-source registry owns adapter membership. Eligible families include protocol savings APIs, issuer NAV oracles and protocol-specific on-chain estimators; scrvUSD's profit-unlock rate and Hashnote/Re Protocol NAV feeds are examples. Source-specific estimator semantics follow below rather than duplicating an endpoint roster.

The BIMA sUSBD matcher and USBD-to-sUSBD variant are retired. Base USBD remains non-yield-bearing. Historical `protocol-api:bima-susbd` rows remain readable.

The Royco Dawn adapter maps APY ratios to percent APY, measured tranche-vault TVL to `sourceTvlUsd`, and market coverage/utilization/status/drawdown plus share-token addresses into nested `sourceRisk` fields. Royco rows carry `venueRiskTier: "unknown"` until a reviewed venue-risk audit assigns a sourced tier. They also carry investability flags for withdrawal constraints, verified listing status, and whether the row is senior protected or junior first-loss. KYC/access booleans are nullable; the current Dawn market payload does not expose explicit KYC or jurisdiction restriction fields, so those penalties apply only if future source evidence populates them. The universal measured-TVL gate augments Royco's bespoke market/vault floors.

The Etherfuse CETES issuance reader remains retired; missed observations are not synthesized. `cetes-etherfuse` publishes via `RATE_DERIVED_CONFIGS` using Banxico's independent 28-day MXN CETES benchmark (`benchmarkCurrency: "MXN"`, `benchmarkOverrideKey: "MXN"`).

The Chainlink NAV reader is dormant: `CHAINLINK_NAV_YIELD_ENABLED_IDS` is empty, so it makes no request. An enabled fund reads the oracle in its `chainlink-nav` reserve config, one multicall per chain. Business-day feeds use the seven-day anchor; monthly feeds compare their last two settled rounds. Enabling a fund needs an Operator decision and slow-NAV freshness for its `onchain:<id>` key.

The Yearn yBOLD adapter makes one request to Yearn's Kong API for two vaults. The yBOLD vault (`0x9f43…a3d8`) is read for identity and status. The staked vault `ysyBOLD` (`0x2334…91cd`) supplies `sourceTvlUsd`; `apy.weeklyNet`, its share price's return over the last 7 days (`currentApy` and `apy7d`), `apy.monthlyNet`, the 30-day return (`apy30d`), and `apy.blockTime` as `sourceObservedAt`. Unstaked yBOLD has a flat price-per-share and earns 0%. The adapter publishes `protocol-api:yearn:ybold` as a `lending-vault` row. It throws on a failed or incomplete response, a changed vault or asset address, a retired vault, a return outside `[0, 100]%`, an invalid observation time or a TVL below the 100k publication floor, so the run records `Yearn yBOLD source` under `optionalSourceFailures`. The DeFiLlama pool `4c29f645-…` quotes the staked vault's 30-day return, and the yBOLD price does not measure the staked return, so `YIELD_OPPORTUNITY_EXCLUSIONS` holds both. While Yearn's API is unavailable, yBOLD has no current APY.

Since v8.61 (migrated off the v8.59 GraphQL reader), gtUSDC (Gauntlet USDC Prime V1) and bbqUSDC (Smokehouse USDC V1) read Morpho REST v0 serially for the exact Ethereum vault: `/v0/vaults-v1/1:{address}` verifies chain, vault address, USDC underlying/decimals and positive `fee_wad`; `/state` reads raw `total_assets`; `/apy/history?lookback=six_hours` supplies the latest hourly UTC timestamp and six-hour realized post-fee native APY (excluding external Merkl incentives); and `/v0/tokens/1:0xa0b8…/price` supplies the independently clocked USDC price used to value `sourceTvlUsd`. Pharos publishes the realized post-fee native rate as both `currentApy` and `apyBase` with `apyReward: null` (resolving `rewardShare` to `0`). Yield Intelligence keeps the exact DeFiLlama pins as comparison rows for the vault shares. Selector v2.15 excludes those quotes from recommendations. If Morpho's reading is unavailable, Selector can recommend an eligible on-chain exchange-rate or price-derived fallback on the vault's configured chain, directly or as a USDC deposit opportunity. The tracked steakUSDT, steakUSDC, and steakUSDG pins resolve to fee-free V2 vaults. The 5%-fee steakUSDT V1 sibling has a separate pool. [Morpho REST v0 APY history](https://docs.morpho.org/api/vaults-v1/get-v1-vault-apy-history/), [DeFiLlama pool identities](https://yields.llama.fi/url).

The core sync reads each configured vault once, serially (four sequential GETs, peak one connection), with an eight-second per-request limit and no retries. The latest `/apy/history?lookback=six_hours` point's UTC Unix timestamp is `sourceObservedAt`, and missing, future, or older-than-six-hour APY or USDC-price clocks fail closed independent of retrieval time. Pharos selects each vault's quote once per generation. Its USDC opportunity uses that same selected source, current and trailing APY, and observation and comparison clocks. If the vault has no eligible selection, its USDC opportunity is absent. A projection requires measured venue TVL at or above the USDC opportunity floor. USDC can select another eligible opportunity.

Trailing Morpho APY averages one sample per `source_observed_at` under the vault's exact source key. Pharos records on-chain share prices under the vault's on-chain key while Morpho is selected. An on-chain winner uses this history for the v8.57 trailing share-price calculation and its USDC projection carries the vault's prior exchange rate. The DeFiLlama comparison supplies corroboration and measured TVL. An on-chain return with a comparison anchor older than 14 days leaves the price-derived fallback available; the expired anchor is treated as absent, so that run persists its fresh share price as an anchor-only seed and the next seven-day comparison derives its return from the seeded rate. The fallback can publish alongside the DeFiLlama comparison even when the APYs diverge. A lone comparison receives no selected source for the vault.

The Midas mMEV NAV oracle adapter was retired with mMEV's delisting; historical rows keep nullable `source_observed_at`, venue attribution and source-family metadata.

The Re Protocol adapter reads the official daily price feed's `reUSD` series and publishes the NAV's compounded 7-day return as `protocol-api:re-protocol-reusd`; the feed's own `apy` column is ignored. The anchor is the newest quote seven to ten days before the latest. Both need a positive NAV, the return must fit the accepted envelope, and the latest UTC date must be no older than three days. The source belongs directly to `reusd-re-protocol`; the separate junior `reUSDe` Insurance Alpha product is not treated as a yield variant of reUSD. Historical rows written under the misattributed `protocol-api:re-protocol-reusde` key are suppressed and purged through the yield-history ownership-handoff safeguards.

Zephyr publishes its one-day effective APY only for `zys-zephyr-protocol`, not base ZSD. Cron and backfill share the upstream hourly observation bucket as history identity; retries cannot add samples. Observation clocks beyond five-minute future skew are rejected before bucketing. Publication generation fencing remains independent. Hashnote excludes non-finite/nonpositive timestamps and reports beyond five-minute future skew before choosing either NAV endpoint.

Retired vaults.fyi rows keep curated-observation classification, venue/chain attribution and historical source links.

Supplemental discovery isolates ordinary per-target failures while preserving bounded family publication. Morpho supplemental discovery reads listed V1 vaults from Morpho REST v0 (`/v0/vaults-v1`, cursor-paginated up to 10 pages with cycle checks), matches tracked stablecoin deployments by exact `(chain, asset_address)` with fixed registry decimals, values `/state` balances with deduplicated `/v0/tokens/{id}/price` quotes to pre-filter vaults at or above $100k, and reads `/v0/vaults-v1/{sel}/apy/history?lookback=six_hours` for timestamped six-hour realized post-fee native APY (excluding external Merkl incentives; `apyBase = currentApy`, `apyReward = null`) at peak concurrency three within the 25-second family budget. Missing token prices, HTTP errors past one bounded retry on transient 5xx/timeouts, malformed payloads, or identity mismatches degrade the family and retain the previous snapshot; HTTP 429 short-circuits immediately without retry and persists its `Retry-After` backoff in D1. Aave refreshes the verified Ethereum USDC, Arbitrum USDT, and Base USDC reserves plus three rotating tracked-contract targets, under the supplemental family and Worker connection budgets. Successful generations replace the family snapshot rather than accumulating old windows or refreshing their timestamps. Successful targets publish when a strict majority resolves; budget exhaustion, systemic zero-resolution, or at least 50% misses retains the previous family snapshot. Long-tail probes do not imply a listed reserve or continuous coverage.

Royco Dawn uses the official `/api/v1/ecosystem/explore` directory with one-based pagination, admits only verified `marketv2` entries, and fetches `/api/v1/market/info/{chainId}/{marketId}` for each market's USD TVL and full tranche-risk evidence in batches of at most three. The directory's native-NAV amounts and Day markets are not admitted through the Dawn adapter. Missing, future, or stale APY evidence skips only the affected tranche; a failed detail read or exhausted family budget is reported explicitly without discarding healthy candidates already collected.

## Opportunity-Level Safety Resolution

One shared engine (`resolveYieldRowSafety(...)`) resolves every row's published `safetyScore`, `safetyGrade`, `provenance.safetyProvenance`, and `safetyReason` from the underlying stablecoin's Report Card plus opportunity-level risk. Both the two-hourly sync write path and the API live-safety hydration read path call it, so the read path re-bins the published judgment rather than re-deriving it. The two paths differ in exactly one input — the provenance label a rated resolution carries (`cached-publish` on write, `live-report-card` on hydration).

The ladder's guards:

- **NR-substitution guard.** Generic and Royco opportunity scores replace only an observed, rated Report Card. Missing (`default-safety`) or `NR` cards retain their unrating and reason; diagnostic opportunity/tranche scores remain available but cannot move the grade.
- **Reviewed-venue fallback.** Venue risk resolves once, in `resolveVenueRisk(...)`: the row's explicit `venueRiskWeighted` wins, and the reviewed registry keyed by `venueProtocol` (or the DeFiLlama project slug on auto-discovered rows) is the fallback. Unreviewed venues stay `unknown` and produce a `venue-review` evidence gap, never a guessed penalty.
- **Entry gate.** Every `lending-opportunity`, `fixed-yield`, and `structured-tranche` row is assessed, whether or not it already carries a published opportunity contract; holder yield types carry no opportunity contract at all. A row that publishes no source risk gains only its unrated opportunity contract, never fabricated market evidence.
- **Evidence predicates.** `safetyObserved`, `hasVenueRisk`, and `opportunityEvidenceComplete` come from the ladder's own resolution on both paths; `hasHistory` is the published `observationCount30d` (more than one distinct observation day) on both.
- **Degraded snapshot.** When the exact published safety snapshot cannot be read, every safety-derived field (`underlyingSafetyScore`, `trancheSafetyScore`, `trancheSafetyPenalty`, `opportunityRisk`) is stripped and the row publishes `safety-snapshot-unavailable`.

Both penalty engines — the generic external-opportunity engine and the Royco Dawn tranche engine — draw their access, withdrawal, utilization, TVL, and venue terms from one shared penalty-term kit with per-engine magnitude profiles. Venue risk has a single derivation for both: the weighted `1..5` score is canonical and the coarse tier is derived from it, so an engine can never price a venue from a stored tier that disagrees with the weighted score. The generic engine prices the weighted score continuously above the blue-chip threshold; the tranche engine bins it. Royco-only terms (first-loss, coverage, market status, drawdown) stay bespoke.

## Opportunity-Level Tranche Safety

Royco Dawn rows use a row-level tranche Safety Score for PYS instead of blindly reusing the underlying stablecoin's Report Card Safety Score. The raw underlying score remains the ceiling for senior rows unless a future methodology explicitly allows first-loss protection to create an uplift. The current implementation does not uplift senior rows; it only subtracts tranche-specific penalties. Junior rows start with a large first-loss penalty, then add utilization, coverage, market-status, drawdown, TVL, withdrawal, access, and venue-posture penalties. At high utilization, junior rows should usually score materially below the underlying stablecoin.

Before the bespoke model can publish a tranche judgment, the common opportunity evidence gate requires reviewed venue risk, measured market size, and an observed market status. Missing status is not `normal`. Any missing critical fact leaves the observed APY available but publishes null opportunity/tranche scores, `scoreQualification: "NR"`, and null PYS with `opportunity-evidence-missing`; `missingCriticalEvidence` names the missing facts. The ladder does not fall back to generic tranche scoring. Complete evidence retains the bespoke penalty magnitudes.

Published Royco source-risk metadata includes `trancheSide`, `underlyingSafetyScore`, `trancheSafetyScore`, `trancheSafetyPenalty`, `marketCoverageRatio`, `marketMinCoverageRatio`, `marketUtilizationRatio`, `marketUtilizationLimitRatio`, `marketDrawdownRatio`, `marketStatus`, `marketTvlUsd`, `trancheTvlUsd`, `withdrawalDelaySeconds`, `kycRequired`, and `accessRestricted` when available. API hydration recomputes those scores from the live underlying Report Card snapshot before ranking, so a stale cached Royco score is not allowed to overwrite current stablecoin safety data.

## Tier 3: Price-Derived APY

For `navToken` coins or explicit `PRICE_DERIVED_FALLBACK_IDS` only when the catalog explicitly identifies `nav-appreciation` or `lending-vault`, the return reference is USD, and no intentional holder-return gap applies. Eligibility follows the catalog's referenced asset when present, not whether a comparison benchmark exists. No active `VAR` asset currently carries a USD-return exception (`FPI` froze and `ISC` was delisted under listing policy 2.0); an unreviewed `VAR` asset is not implicitly USD-return eligible. Derives APY from USD price appreciation in `supply_history` using the oldest clocked anchor between 7 and 45 days. Both endpoints use the market quote and its original observation clock, including quotes stored separately when native supply is unavailable. The UTC day label is a bucket, and both endpoints require a clocked quote. Manifest price-derived strategies describe this eligible estimate, not every NAV flag or historical fallback ID.

```
apy = ((price_now / price_anchor) ^ (365.25 / lookbackDays) - 1) * 100
```

Reuses cached price data. Falls through when the coin has fewer than 7 days of priced history.

The same 300% deterministic APY sanity envelope applies to price-derived rows. A transient price spike, token migration, or one-off NAV correction above that envelope returns no price-derived source instead of publishing a headline APY or displacing a sane curated source.

**Tier 3 as additional source:** For eligible coins, Tier 3 also runs when the only measured sources are DeFiLlama rows at 0% APY. An on-chain or first-party 0% does not ask the price. The price-derived source is added alongside the DL source, and `is_best` is decided by confidence-weighted arbitration — never by raw APY alone or by promoting a rejected candidate as a least-bad fallback.

**Known limitation:** USD price drift cannot measure EUR-native or gold-native return, distributed rewards, or rebasing yield. xGLD's XAUt-reference return therefore has no USD-price-derived fallback when its deterministic reader fails; gold's USD movement alone is not holder yield. A fallback would require separately reviewed same-clock XAUt-normalized history. stkGHO and USDB likewise have no price-derived holder-return coverage (bC3M was delisted under listing policy 2.0); intentional gaps stay unavailable until a reviewed return source exists. Dividend-distributing products use an explicit native pool or a reviewed rate-derived proxy instead; VBILL is pinned to its native fund pool.

## Tier 4: Rate-Derived APY

Dividend-distributing tokens, rebase proxies and T-bill-backed funds can use explicitly reviewed benchmark-derived estimates. `RATE_DERIVED_CONFIGS` owns product membership, spreads and benchmark overrides.

```
apy = max(0, benchmarkRate - spreadBps / 100)
```

Uses the structured benchmark cache refreshed daily by `fetch-tbill-rate`. USD defaults to the 3-month Treasury yield (`DGS3MO`), but the resolver can switch to a peg-native or product-specific benchmark when one exists. EUR rows use the ECB's official 3-month compounded €STR series. CHF rows use delayed public `SAR3MC` (3-month compounded SARON) from SIX. RUB rows use the Central Bank of Russia key rate from the DailyInfo `KeyRateXML` SOAP feed. TRY rows use CBRT EVDS BIST TLREF (`TP.BISTTLREF.ORAN`). `USD_EFFR` is sourced first from the New York Fed EFFR endpoint and then FRED DFF; a config can select it as the product benchmark through `benchmarkCurrency`, though no tracked product does so today. Rate-derived configs can also set `benchmarkOverrideKey`: APY is still computed from the configured product benchmark, but PYS/excess-yield benchmark selection and provenance use the override. USD tokenized T-bill/MMF-style proxies use this to compare against `USD_EFFR`; EUR treasury proxies carry explicit same-currency override keys; A7A5 uses `RUB` for both APY derivation and PYS/excess-yield provenance. If a benchmark fetch fails, the cron retains the last known market benchmark when available and marks provenance as degraded instead of immediately snapping back to the hardcoded default. Because the public SIX compound-rate file is delayed, CHF benchmark `recordDate` can trail the fetch date by one business day even on a healthy run.

Linked opportunities use the child product’s benchmark and fixing window. The versioned rankings retain the fixing clock, while the rollback projection uses the original product fetch clock. Product-input freshness is independent of the comparison hurdle: fresh EFFR cannot refresh a stale USD T-bill input. Structured cache entries preserve absent/invalid fetch and last-market clocks as null; only legacy scalars infer cache time. Missing clocks cannot score. Retained evidence stays degraded; hardcoded fallback without a market rate cannot produce product APY. Invalid registry readability names `yield-benchmarks:registry-invalid`.

The configured dependency resolver is shared by source resolution, evaluation, and both live-safety and preserved-safety API reads. A config whose product and hurdle are both `USD_EFFR` depends on EFFR alone, so a USD T-bill outage would not stale its source or withhold its score. Non-USD products independently require the USD normalization reference: a stale USD reference with a healthy EUR product yields `benchmark-stale`, not `source-stale`. A stale product yields `source-stale`; an independently stale comparison hurdle yields `benchmark-stale`. Retained product or normalization evidence carries `reference-benchmark-degraded`; healthy arithmetic is unchanged.

These are modeled proxies, not observed holder returns. For example, BUIDL applies its configured 20 bps spread. Product-specific and peg-native benchmark choices remain explicit; a stable NAV alone never authorizes a proxy.

VBILL is not rate-derived: its verified BSC DeFiLlama native fund pool reports distributed holder yield. Its NAV metadata is not permission to annualize USD price drift as that return.

Rate-derived runs after Tier 3 in the resolution loop and participates in the `is_best` selection like any other source, under the same confidence-weighted arbitration (deterministic rows rank ahead of fallback-derived rows; a rejected candidate is skipped, so the coin can publish no `is_best` row for that generation rather than a least-bad one).

## Automatic Lending Pool Discovery

For tracked non-gold/silver stablecoins rated C- or above (safety score >= 50), the sync cron can append the best lending pool from a curated protocol allowlist. This runs after the base four-tier resolution, so yield-bearing coins can also receive an additional `defillama-auto` source row when a distinct lending market passes filters. LUSD uses this to retain Aave as an alternative source alongside the deterministic B.Protocol estimate.
The non-gold/silver condition limits this generic discovery lane only; it does not create a supply-gate bypass for GOLD/SILVER candidates admitted through explicit or other paths.

`LENDING_PROTOCOL_ALLOWLIST` and `LENDING_PROTOCOL_LABELS` own current membership and names. The curated set spans money markets such as Aave/Compound and reviewed lending-vault venues; membership is not a safety endorsement and does not bypass runtime quality gates.

**Discovery logic:** Require single exposure, DeFiLlama's stablecoin flag, allowlisted project and no reserved-pool conflict. Prefer per-chain underlying-address identity; symbol-only matches must stay unambiguous per chain, and explicit pins verify `underlyingTokens`. Special cases include safety-gated Hermetica `sUSDh`, venue-aware SomniaLend `USDso` with PYS withheld, Avalanche `USAT` Aave v4 Core discovery, JLTXX multi-day distribution normalization, Enosys Flare RPC, Metal X Hyperion failover, and `anchor-only` TVL bypass for history seeds. APY must be at least `0.1%`; discovery applies chain absolute and supply-relative floors. Survivors still face [final admission](#external-opportunity-admission).
**Source-management audit inputs:** the DEX-liquidity job caches a compact DeFiLlama `/protocols` slug/category snapshot under `defillama-protocols`. The monthly coverage audit uses it for protocol recommendations: `high-confidence` requires the TVL/pool-count shape and a category of Lending, CDP, RWA Lending, or Uncollateralized Lending; missing/non-lending categories stay `review-needed`. Runtime safety, APY, TVL, and source-shape gates still decide publication. Lifecycle reviews continue through `YIELD_ADAPTER_LIFECYCLE`, and retained-evidence guardrails govern restoration after outages.

**Queue-guided allowlist rounds:** Future lending allowlist expansions start from the monthly coverage audit's `operatorQueue.recommendationCandidates` entries with kind `lending-allowlist`. Those candidates are derived from unmatched high-TVL single-exposure stablecoin pools outside the current allowlist, must pass the protocol-category gate for `high-confidence` status, and include DeFiLlama source links, pool examples, promotion metadata, and a suggested `LENDING_PROTOCOLS` snippet anchored near `YIELD_ALLOWLIST_AUDIT_QUEUE_ANCHOR`. Operators can still review or reject candidates, but broad manual protocol hunting is no longer the default expansion path.

Discovery evaluates the candidate venue's chain, not the stablecoin's first deployment. Discovery cannot bypass [final admission](#external-opportunity-admission). If the bulk supply cache is unreadable, malformed or missing, discovery degrades without admitting new opportunities. An absolute-only discovery fallback for an individual missing coin in an otherwise valid map still cannot bypass final admission.

**Explicit venue exclusion:** Even when a pool clears the generic quality gates above, published lending-opportunity suggestions exclude venues whose DeFiLlama `poolMeta` or supplemental source label identifies them as Resolv / `USR`, `stUSR`, or `wstUSR` linked.

Owner-reviewed operational holds in `YIELD_OPPORTUNITY_EXCLUSIONS` exclude exact venues, pools or asset/source pairs across discovery, curated pins and supplemental candidates. An overdue temporary review keeps the hold closed and adds an operator advisory. Terminal holds stay closed until evidence triggers a new review.

**Yield type:** `lending-opportunity` — distinguishes these from native yield coins on the frontend. The direct Aave v3 on-chain supply-rate path uses the same classification so rankings/cache schema validation stays aligned across deterministic and auto-discovered lending rows.

**Data source:** `defillama-auto` — distinguishes from static-mapped `defillama` pools.

**Eligibility evaluated dynamically:** If a coin's safety score drops below 50, it stops receiving auto-discovered yield data. If it rises back to 50 or above, it starts automatically.

**Explicit deterministic edge cases:** `AUTO_LENDING_POOL_MAP` can also pin a small number of exact-symbol, single-asset lending markets for coins that would otherwise be blocked by ambiguous matching or by the generic safety gate. These rows still pass the same pool-shape and source-quality checks; the bypass is coin-specific and documented rather than global.

The pool and override registry owns current exact pins. Missing or invalid pins are removed or reviewed, not rescued by bypassing pool-shape, APY or measured-size gates.

**Same-symbol collision blocks:** `AUTO_LENDING_COLLISION_BLOCKLIST` blocks valid pools belonging to a different asset. Pool-specific multi-asset-vault guards use pool-id prefix matching and cannot leak to other pools in the protocol. Blocks apply before exact overrides and dynamic matching.

**Exact curated venues outside auto-discovery:** `EXPLICIT_YIELD_SOURCE_POOL_MAP` is a separate lane for named venues outside generic discovery, including the commodity pins for `xaut-tether` and `paxg-paxos`, Ethereum Frankencoin Savings for `zchf-frankencoin`, and Ethereum Flying Tulip staking (`sftUSD`) for non-yield-bearing `ftusd-flying-tulip`. Unlike `AUTO_LENDING_POOL_MAP`, these rows publish only the exact named pool after matching expected venue metadata. K3 sBOLD's raw Stability Pool mapping is permanently excluded, not a supported wrapper-return source.

The monthly coverage audit checks exact overrides and native/variant pins against current publication gates. A variant pin is live only when the runtime variant layer resolves exactly one candidate after address corroboration, tokenization and symbol-ambiguity gates; an unrated card in an otherwise ok safety snapshot reports `safety-score-unavailable`, not `below-safety-score`. Missing pins produce `stale-auto-lending-override`, `missing-pool` and either `coverage-outage` or `dead-config`; unsupported families remain review candidates routed to the monthly coverage audit queue.

---

## Pharos Yield Score (PYS)

Risk-adjusted ranking (0–100) that balances yield magnitude against source risk, stablecoin safety, and consistency. PYS answers one question — *is this APY paying enough for the risk taken?* — so it is yield per unit of risk, not a recommendation and not a safety verdict. A D-grade coin can still rank above an A+ coin when it pays a lot for a lot of risk. Every surface that names PYS carries that framing, and each row also shows the joint safety × yield **zone** described under Presentation Boundaries.

Ranking rows publish `calculationMode`, `evidenceClass`, seven-field `evidenceCompleteness`, and `scoreQualification`: complete observed evidence is `rated`, incomplete noncritical evidence is `partial`, modeled/fallback evidence is `estimated`, and unusable critical evidence is `NR`. Benchmark/reference freshness qualifies scoring independently of that completeness denominator. `scoreQualified` means `scoreQualification !== "NR"`, not that a numeric PYS exists; consult `pharosYieldScore` and `pysNullReason`.

DeFiLlama `/pools`, Pendle and Beefy supply no observation timestamp. An eligible quote scores through its source stale budget from delivery: the batch time for DeFiLlama (six hours), each row's `provenance.sourceFetchedAt` for Pendle (48 hours) and Beefy (six hours). `sourceObservedAt` and `sourceAgeSeconds` stay null and observation freshness receives no completeness credit. Scored rows show “Delivery only” and carry `data-freshness-unknown`. Stale or unknown delivery withholds PYS: live rankings queries and the embedded yield section apply the deadline even while a refresh is pending or has failed. Full cohorts then use the served comparator to update positions and suppress cached rank movement until a new assessment arrives.

The conservative `40 / NR` fallback can retain estimated PYS with `safety-unrated`; an unavailable common safety snapshot withholds it. Missing critical opportunity evidence yields NR (`opportunity-evidence-missing`) without dropping the row. Source roles separate receipt ownership from deposit exposure: wrapper projections to a parent are opportunities capped at `min(parent, variant)` safety with risk-aware discovered-opportunity arbitration, and deposit-only pools (`HBD` 3d withdrawal delay, `BOLD`, `LUSD`) carry opportunity risk. Opportunity `sourceRisk.opportunityRisk` and `provenance.safetyProvenance: "opportunity-safety"` never alter the Report Card and are labeled opportunity-derived, not Safety Score V9.
Hero and scatter labels retain that opportunity provenance and the same row-level safety value used by PYS; they never replace it with the underlying holder score. The chart's mixed safety axis is labeled Venue-adjusted Safety Score.

Since v8.43, non-USD rows with a healthy USD reference score effective yield on a USD footing: `apy30d + 0.25 · spread + (usdBenchmarkRate − benchmarkRate)`, or `usdBenchmarkRate + 1.25 · spread`, before flooring at zero. This replaces local policy-rate compensation with the USD reference; it assumes a frictionless hedge and ignores FX basis and hedging cost. USD-currency rows, including `USD_EFFR`, take no rebase and retain `apy30d + 0.25 · spread`.

**Formula (`computePYS()`):**

<!-- GENERATED-START: yield-pys-formula -->
```
benchmarkSpread     = apy30d - benchmarkRate
hurdleRebase        = usdBenchmarkRate - benchmarkRate          (0 for USD-currency rows or either missing rate)
effectiveYield      = max(0, apy30d + benchmarkSpread * 0.25 + hurdleRebase)
sourceRiskPenalty   = clamp(sourceRisk.sourceRiskPenalty ?? 1, 1, 2.5)
rowUtility          = effectiveYield / sourceRiskPenalty
riskPenalty         = max(0.5, (101 - safetyScore) / 20)
yieldEfficiency     = rowUtility / (riskPenalty ^ 1.75)
sustainabilityMult  = max(0.3, 1.0 - apyVarianceScore)           (unavailable when variance is unmeasured)
PYS                 = clamp(round(yieldEfficiency * sustainabilityMult * scalingFactor), 0, 100)
```
<!-- GENERATED-END: yield-pys-formula -->

Coordinator evaluation computes ordering components before selection, then recomputes components for the final published penalty shape; the final score and null explanation share that result. A nominal `apy30d` above <!-- GENERATED-START: yield-pys-apy-sanity-max -->`PYS_APY_SANITY_MAX` (300)<!-- GENERATED-END: yield-pys-apy-sanity-max -->, a non-finite APY or effective yield, or missing/non-finite variance withholds PYS with `missing-inputs`, rather than manufacturing 0 or best-case consistency. `apyVarianceScore` is derived from the published two-decimal `yieldStability`, so served and published scores agree. A measured zero variance retains full consistency credit.

**Components:**

| Component                      | Range                    | Meaning                                                                                                                                                             |
| ------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `benchmarkRate`                | depends on row           | Row-level benchmark selected from the benchmark registry                                                                                                            |
| `benchmarkSpread`              | unbounded                | `apy30d - benchmarkRate`; positive means the row clears its local benchmark                                                                                         |
| `usdBenchmarkRate`             | registry `USD` rate      | Healthy USD reference (`riskFreeRate` on the payload). Missing/degraded evidence disables rebase and qualifies affected rows; a stale required reference withholds PYS |
| `hurdleRebase`                 | unbounded                | `usdBenchmarkRate - benchmarkRate`; exactly 0 for USD-currency rows (both the `USD` T-bill and `USD_EFFR` benchmarks), negative for high-rate pegs (TRY, RUB), positive for CHF/EUR hurdles below the USD rate |
| `effectiveYield`               | `>= 0`                   | Raw APY plus 25% of local benchmark spread plus rebase, floored at zero. Equal local excess gives equal effective yield for non-USD rows with the same healthy USD reference |
| `sourceRisk.sourceRiskPenalty` | `1–2.5` after resolution | Nested source-risk multiplier derived from measured source evidence. Missing/invalid values are neutral (`1`); values below 1 clamp to 1 and above 2.5 clamp to 2.5 |
| `rowUtility`                   | `>= 0`                   | `effectiveYield / sourceRiskPenalty`, used before the safety curve                                                                                                  |
| `safetyScore`                  | 0–100                    | Report card overall score. <!-- GENERATED-START: yield-pys-default-safety -->`PYS_DEFAULT_SAFETY_SCORE` (40)<!-- GENERATED-END: yield-pys-default-safety --> for unrated coins                                                                                        |
| `riskPenalty`                  | 0.5–5.05                 | Raw safety penalty before the power curve is applied                                                                                                                |
| `riskPenalty^1.75`             | ~0.30–17.01              | Effective divisor used by PYS after the steeper safety curve is applied                                                                                             |
| `apyVarianceScore`             | 0–1 or null              | `1 - yieldStability`, using the published two-decimal stability derived from trailing coefficient of variation. Null for fewer than two samples, near-zero mean, or non-finite CV; unavailable variance withholds PYS |
| `scalingFactor`                | 8                        | Global constant (`PYS_SCALING_FACTOR`) tuned after the steeper safety curve                                                                       |

Published PYS is null whenever `pysNullReason` exists. Normal evaluation uses the precedence below; safety-degraded API reads preserve an existing non-safety null reason rather than replacing it with `safety-unrated`. An otherwise eligible NR source can remain published and selected. Numeric 0 is reserved for a valid score that rounds to zero, with a null reason.

| Precedence | `pysNullReason` | Condition |
| --- | --- | --- |
| 1 | `safety-unrated` | Common safety snapshot unavailable |
| 2 | `source-stale` | Source or comparison-anchor evidence expired |
| 3 | `source-freshness-unknown` | Observation freshness is unknown and no eligible delivery clock supports scoring |
| 4 | `benchmark-stale` | Row benchmark or required USD reference expired |
| 5 | `opportunity-evidence-missing` | Critical venue review, market-size, or tranche-status evidence is incomplete |
| 6 | `missing-inputs` | Non-finite APY/effective yield or 30-day APY above 300% |
| 7 | `apy-non-positive` | 30-day APY is non-positive |
| 8 | `scaling-invalid` | Scaling is non-finite or non-positive |
| 9 | `effective-yield-non-positive` | Benchmark-adjusted effective yield is non-positive |
| 10 | `missing-inputs` | Trailing variance is unavailable |

The shared scorer exposes the intermediate values (`benchmarkSpread`, `benchmarkAdjustment`, `hurdleRebase`, `effectiveYield`, `sourceRiskPenalty`, `rowUtility`, `riskPenalty`, `adjustedRiskPenalty`, `yieldEfficiency`, `sustainabilityMultiplier`). Frontend breakdown components should pass the nested `sourceRisk.sourceRiskPenalty` and the payload `riskFreeRate` when they surface v8 source-risk details or per-factor attribution; the final PYS value is always served by the API.

## Source-Risk, Rank Attribution, and Neutral Policy

Yield v8 exposes optional `sourceRisk` and `rankChangeAttribution` shapes in shared API schemas. PYS and source arbitration consume the nested source-risk penalty; source-board, source-sheet, detail-page, and DEWS consumers can read populated evidence. Publication attribution compares the previous generation under the served comparator, so tie-group reorders alone are not movement. Cross-methodology comparisons omit attribution rather than assigning a `methodology` driver; live hydration also suppresses attribution when the payload methodology differs from the deployed version. Live hydration that withholds a published rating (pipeline-gap or explicit NR) is a safety change for that row, so its movement is attributed to `stablecoin-safety`; a row already published as NR did not change. Missing evidence remains neutral:

- `sourceRisk` may be omitted, `null`, or partially populated on ranking, history, and alt-source rows.
- Public API source-risk fields are nested under `sourceRisk.*` (`sourceRisk.sourceRiskPenalty`, `sourceRisk.rewardShare`, and so on). Do not document or consume flattened public fields such as top-level `sourceRiskPenalty`; calibration scripts that ingest saved payloads must normalize from the nested API contract before analysis.
- `sourceRisk.sourceRiskPenalty` is the active v8 source-risk multiplier. It is derived from reliable `rewardShare`, `sourceDepthRatio`, `sourceAgeSeconds`, `sourceSwitchCount30d`, `observationCount30d`, sourced venue inputs (the `venueRiskWeighted` 1–5 score and its derived `venueRiskTier`), and reviewer-set `dependencyConcentration` where available. Missing, `null`, or invalid evidence is equivalent to a neutral multiplier of `1`; values below 1 clamp to 1 and values above `PYS_MAX_SOURCE_RISK_PENALTY` (`2.5`) clamp to 2.5.
- Frontend materiality has one shared authority: a finite penalty above `1.05`, or, only when the penalty is unavailable, a finite source-risk score of at least `10`. Row emphasis, compact summaries and warning indicators share that rule and formatted summary. Those summaries render an unavailable observed penalty as `n/a`, never `0x` or a fabricated neutral `1x`; the scorer's explicit neutral multiplier remains separate.
- `sourceRisk.observationCount30d` counts distinct UTC observation days, including the current publication day; limited-history treatment lasts until seven distinct days are represented.
- Frontend source-risk driver labels use the same scoring thresholds: `reward-heavy` when `rewardShare > 0.5`, `thin source depth` when `sourceDepthRatio < 0.001`, `limited history` when `0 < observationCount30d < 7`, and `source changed` when the selected source changed versus the prior published snapshot or `sourceSwitchCount30d > 0`. The scoring `stale source` driver is the exception: it fires on the row's source-family-aware freshness classification (`sourceFreshness === "stale"`), not on the flat `sourceAgeSeconds > 6h` rule that the PYS source-risk penalty uses. Posture membership, counts and filters keep that verdict; displays project it through the public source-age gate (see [Presentation Boundaries](#presentation-boundaries)).
- The `/yield` depth lens is explanatory context, not guaranteed executable capacity. Rows are classified only when both `sourceRisk.sourceDepthRatio` and `sourceTvlUsd` are present: `deep` is `>= 1%` of tracked stablecoin supply, `moderate` is `0.1%` to `< 1%`, and `thin` is `< 0.1%`. External-opportunity rows without measured venue TVL are ineligible; native rows without a TVL render `Native · depth n/a` and a muted `Native` marker in the TVL cell, not `Unknown depth` or a dash. That native-unmeasured state is not evidence debt for source posture, while an external row's unknown depth still is. Coin supply never substitutes for a deposit venue's TVL in display, depth gating or penalties.
- The depth band thresholds have one shared home: `YIELD_SOURCE_DEPTH_BANDS`. The `/yield` depth lens classifies rows from it, and the Picker's rail-depth comparator ranks candidate rails on the same three bands (`deep` highest, `thin` lowest) rather than on the raw supply fraction. A rail with no depth evidence at all ranks below every measured band — an unsized venue is not a shallow one.
- Delivery time determines score eligibility for clockless DeFiLlama, Pendle and Beefy rows. The source-age penalty uses observation evidence, so a delivery clock does not incur an observation-age penalty.
- `sourceRisk.venueRiskTier: "unknown"`, `null`, or omitted means the venue tier has not been sourced. Unknown tier is neutral, not a hidden high-risk default. The PYS source-risk penalty and DEWS venue branches stay neutral on unknown; external opportunities, including Royco Dawn tranches, withhold their opportunity judgment and PYS until venue review is available.
- The Picker consumes the same contract without re-defaulting it: `RecommendedSource.sourceRiskTier` is `"low" | "mid" | "high" | null`, an unsourced tier publishes `null` and renders "tier not sourced", and the rail comparator scores an unknown tier at the neutral 55. An unresolved `venueChain` likewise degrades only that rail — chain-less rails are filtered before ranking, so a coin keeps its yield coverage whenever any rail resolves (`selector-v2.5`).
- The same rule governs supply: the Picker's universal exclusions distinguish `supply-unavailable` (no usable current-supply reading this run — the coin is missing from `/api/stablecoins`, or carries no finite circulating bucket) from `below-supply-floor` (an observed supply under `$5M`). An unread supply is never summed, ranked, or published as `$0` (`selector-v2.6`).
- The typed `YIELD_RISK_CONFIG` venue-risk registry owns reviewed venue scores and concise reviewer rationales alongside paired primary-source citation arrays keyed identically with 1:1 coverage validation. Each runtime entry carries five Yearn-style sub-scores — `audits` (20%), `centralization` (30%), `fundsManagement` (30%), `liquidity` (15%), `operational` (5%), each `1..5` with higher = riskier — weighted into a `1..5` venue-risk score. The coarse `venueRiskTier` is DERIVED from that weighted score (`< 2.5` → `low`, `< 3.5` → `medium`, otherwise `high`) and is never stored independently.
- The monthly yield coverage audit applies a quarterly review cadence to both reviewed venue scores and dependency-concentration entries. Evidence older than 90 days is queued for re-verification; staleness does not change a venue tier or source-risk penalty.
- The venue penalty moved from flat buckets to a continuous, calibration-preserving curve `max(0, venueRiskWeighted - 2.0) * 0.15`: weighted `≤ 2.0` → `0` (the legacy `low` no-op is preserved exactly for the blue-chip set), `3.0` → `+0.15` (the legacy `medium`), `4.0` → `+0.30`, `5.0` → `+0.45`. The curve applies only when a venue carries category scores; unscored venues stay neutral, and the legacy tier branch (`high` +0.35 / `medium` +0.15) remains the fallback. The penalty knee (`2.0`) sits intentionally below the low/medium tier cutoff (`2.5`): the tier is a coarse display/DEWS bucket while the penalty is continuous, so a `low`-tier venue scoring `2.0`–`2.5` (e.g. Gearbox and Exactly) is low-but-not-pristine and carries a small proportional penalty (≤ +0.075), while only true blue-chips (≤ `2.0`) are an exact no-op.
- `sourceRisk.dependencyConcentration` is a reviewer-set, stablecoin-id-keyed cross-venue signal. It adds `+0.10` (`medium`) or `+0.20` (`high`) to the source-risk penalty; `low` is informational with zero penalty. The registry is authoritative; unseeded coins stay neutral. The offline venue calibration names concentration as a cause only when the canonical penalty changes with it, excluding zero and fully capped contributions.
- The `yvusdc-yearn` dependency review uses Yearn's [yvUSDC-1 risk report](https://curation.yearn.fi/report/yearn-yvusdc/) and [vault allocation API](https://ydaemon.yearn.fi/1/vaults/0xbe53a109b494e5c9f97b9cd39fe969be68bf6204). The registry owns the dated allocation evidence and concentration verdict. Re-review when funded ecosystem allocations or underlying venue controls change materially; these sources are review evidence, not runtime feeds.
- The `yvusd-yearn` dependency review uses Yearn's [yvUSD risk report](https://curation.yearn.fi/report/yearn-yvusd/), [Kong GraphQL vault metadata](https://kong.yearn.fi/api/gql), and pinned Ethereum strategy-debt reads (`67.57%` Sky `yvUSDS-1` concentration via LitePSM at block `26679224`, classified `medium`). The registry owns the dated allocation evidence and concentration verdict; re-review when funded strategy allocations or underlying venue controls change materially.
- DEWS Yield Anomaly reads the derived `venueRiskTier` directly, so its `structured-medium-risk-venue` (+10) and `structured-high-risk-venue` (+25) branches fire across the reviewed registry as of DEWS v6.09; no DEWS threshold changed.
- `sourceRisk.sourceRiskScore` is the 0–100 display normalization of the resolved source-risk penalty. As of v8.13, when no upstream score is provided, the publisher fills it via `computeSourceRiskScoreFromPenalty` (`penalty = 1.0` → `0`; `penalty = PYS_MAX_SOURCE_RISK_PENALTY` (`2.5`) → `100`). The score is informational and does not change PYS — PYS continues to consume the `sourceRiskPenalty` directly. Rollback compatibility: legacy v7.48 payloads still resolve to a neutral penalty when source-risk is absent, and an explicit upstream `sourceRiskScore` value still wins over derivation.
- `sourceRisk.sourceDepthRatio`, `sourceRisk.rewardShare`, `sourceRisk.sourceAgeSeconds`, `sourceRisk.observationCount30d`, `sourceRisk.sourceSwitchCount30d`, `sourceRisk.deploymentPlace`, `sourceRisk.venueProtocol`, `sourceRisk.venueChain`, and `sourceRisk.investabilityFlags` are populated only when supported by existing rows, provenance, publication-generation evidence, or sourced yield-risk config. Missing precision stays missing instead of being guessed from labels.
- `sourceRisk.venueProtocol` resolves through one resolver: explicit value → DeFiLlama `project` → source-key route → tracked wrapper child-id fallback. Unknown venues and derivation-method tokens (`price-derived`/`rate-derived`) publish null. `YIELD_VARIANT_CHILD_VENUE_PROTOCOLS` and reviewed venue aliases own child-to-venue mappings; child identity never overrides a known structured venue.
- Reviewed vault children resolve to the actual lending venue, not curator brand names. `YIELD_VARIANT_CHILD_VENUE_PROTOCOLS`, reviewed aliases and dependency target dispositions own identity and evidence; unreviewed venues remain unknown.
- `sourceRisk.rewardShare` resolves once per publication from the same payload the penalty uses: the raw `apyReward / currentApy` ratio may exceed 1 and is null when unavailable or non-finite. A base-only row (`apyReward` null with `apyBase` at `currentApy`) proves `rewardShare: 0`. The reward-heavy penalty caps internally at +0.5; persisted and public evidence is not display-capped.
- `sourceRisk.sourceSwitchCount30d` uses durable published winner history when supplied by the coordinator, including transitions where the prior winner is absent from the current candidate set; runs shorter than two publications collapse out. Only the no-history fallback requires a live, non-rejected prior candidate and records `previous-source-transiently-missing` instead of a switch when it is absent.
- The churn term (`min(0.3, count × 0.1)`) is published on the best row only: alternate rows publish no switch count and their stored penalty excludes the term, so an alternate's `riskAdjustedUtility` can exceed the selected row's. Arbitration itself charges every candidate whose selection would be a real switch a flat 0.1 margin on the pre-run count (so the +1 ratchet cannot be won by the churn it creates), with a deterministic source-key tie-break; the chosen row still publishes its true 30-day count.
- Source-risk coverage ratios are measured over per-field eligible rows: depth and tier exclude rows whose venue is the asset itself — the derivation methods `price-derived`/`rate-derived`, and the issuer rails `native-wrapper`/`issuer-savings` (a staked or savings wrapper the issuer operates, or the issuer's own savings module). An issuer rail has no independent third-party venue to review, and the coin's Safety Score already prices that risk, so counting it would double-count it; this is a coverage-measurement denominator only, and an unknown tier stays PYS-neutral. Rows whose venue is a genuine third party (`strategy-vault`, `lending-market`) stay in the denominator and are queued as `venue-risk-config-missing` rather than backfilled with guessed tiers. `rewardShare` counts only lanes that can publish a split. The `venueProtocol`/`venueChain` denominators intentionally stay whole-corpus so the resolver change reads as a real drop, and best-row and alt-row ratios are reported separately.
- External opportunity rows (`lending-opportunity`, `fixed-yield`, and `structured-tranche`) and native yield source-risk do not modify any V9 Backing, Exit, or Economic Control pillar, cap, score, or grade. They may inform opportunity-level yield risk labels or DEWS yield-anomaly inputs only through explicitly versioned consumer methodology.
- Any future Safety Score impact from yield evidence requires a V9 Safety methodology update and matching structured Safety Score changelog entry before runtime scoring can consume those fields.
- [DEWS methodology](./dews.md) consumes a bounded subset of populated structured yield evidence inside the existing Yield Anomaly sub-signal: reward-heavy rows, thin or stale sources, source switches, high source-risk penalties, reviewed medium/high-risk venue tiers, and rank-attribution drivers for source-risk or source-switch moves. Missing, malformed, or neutral source-risk fields and legacy warning-only rows remain explicit no-ops.

Rollback compatibility is part of the contract. Production-shaped `v7.48` payloads without `publication`, `publishedRank`, `liveRank`, `sourceRisk`, or `rankChangeAttribution` remain valid. With no nested source-risk penalty, v8 resolves the same neutral penalty (`1`) and keeps the benchmark-aware v7 scoring path equivalent.

## Supporting Metrics

| Metric           | Formula                                                                        | Description                                                                                  |
| ---------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `yieldStability` | `1 - CV(30d samples)`, rounded to two decimals | 0–1, higher = more consistent. Null for fewer than two samples, `abs(mean) < 1e-10`, or non-finite CV |
| `yieldToRisk`    | `apy30d / (101 - safetyScore)`                                                 | Raw yield per unit of risk                                                                   |
| `excessYield`    | `apy30d - benchmarkRate`                                                       | 30-day APY above the row's selected benchmark                                                |
| `effectiveYield` | `max(0, apy30d + 0.25 * excessYield + hurdleRebase)` | Benchmark-aware yield before risk and consistency penalties; rebase is zero for USD-currency rows or missing rates |
| `rowUtility`     | `effectiveYield / sourceRisk.sourceRiskPenalty` after neutral/clamp resolution | Source-risk-adjusted utility term used before the safety penalty                             |
| `apy7d`          | Timestamp-filtered 7d average; the 7-day return itself for on-chain rate sources, staked yBOLD, and reUSD | 7-day trailing APY (samples use `recorded_at >= now - 7d`, not proportional slicing) |
| `apy30d`         | Simple average of 30d samples; the 30-day return itself for on-chain rate sources and staked yBOLD | 30-day trailing APY; see [30-day APY of on-chain rate sources](#30-day-apy-of-on-chain-rate-sources) |
| `apyVariance30d` | Standard deviation of 30d APY samples around their own mean | Published APY volatility measure (despite the field name, not variance) |
| `medianApy` | Global TVL-weighted median over selected rows with finite positive APY and TVL | Stored and published as null without eligible observations or published supply; divergence warnings and chart reference lines are omitted |

### 30-day APY of on-chain rate sources

Every sample of a Tier 1 rate source is already a trailing seven-day annualized change of its exchange rate, so the average of a month of samples is an average of overlapping seven-day figures. It lags the share price and reaches about 37 days back. Such a row's `apy30d` is measured from the share price itself (`resolveSharePriceApy30d`):

```
apy30d = ((rate_now / rate_oldest) ^ (365.25 / elapsedDays) - 1) * 100
```

- `rate_oldest` is the oldest positive exchange rate this exact source key published as an `onchain` row inside the 30-day window. It must be at least seven days old, the same age the per-sample anchor requires. A bootstrap seed is a valid anchor. A source with less than 30 days of history annualizes over the span it has.
- The figure is signed: a share price that fell over the window publishes a negative `apy30d`.
- The rule applies only when the current observation is `dataSource: "onchain"` with a positive exchange rate and no reward leg, and the history is not the legacy fallback. Linked-variant projections of such a source carry the child's rate under their own key and qualify the same way. Special-case Tier 1 estimators publish no exchange rate and do not qualify.
- Otherwise, or when the result is non-finite or above `DETERMINISTIC_APY_SANITY_MAX`, `apy30d` stays the simple average of the samples. DeFiLlama, protocol-API, price-derived, rate-derived and report-clock rows are unchanged. Staked yBOLD publishes the 30-day return Yearn measures (`providerApy30d`).
- `provenance.apy30dAnchorObservedAt` names the anchor of a share-price figure and is null otherwise.
- `apy7d` on such a row equals `currentApy`, which already is the share price's annualized return since the newest published rate at least seven days old. Staked yBOLD and Re Protocol's NAV-compounded reUSD follow the same rule (`isTrailingSevenDayReturn`). No score reads `apy7d`. Every other source keeps the 7-day sample average.
- `yieldStability`, `apyVariance30d`, `apyMin30d` and `apyMax30d` keep using the samples. So do the `yield-spike`, `negative-trend` and `zero-yield` comparisons, the `yield-divergence` cohort median and the zero-yield source check, which read the sample average as their 30-day baseline. The published `medianApy` uses the published `apy30d`.
- Limit: the figure assumes one rate definition per source key across the window. Changing a source's contract, selector or decimals needs a new source key or a history handoff; the upper sanity bound catches an upward rescale, not a downward one.

---

## Benchmark Registry

Treasury quotes retain the published convention and a comparable effective annual APY. Product models use the benchmark for their own instrument, including weekly CETES placement timing. A large move needs a later effective fixing for confirmation. Gold-return APY remains visible in its own unit with USD excess and PYS unavailable. DEWS reads the selected source's cadence-aware freshness and compares yield evidence within the same return unit.

Yield Intelligence now uses a small benchmark registry instead of a single global T-bill field.

**Benchmarks currently supported:**

| Key        | Label                            | Primary source                                                                                                           | Notes                                                                                                                                                                                                                                                                                               |
| ---------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `USD`      | USD 3M T-Bill                    | FRED `DGS3MO`, then Treasury.gov yield curve XML                                                                         | Default benchmark and backward-compatible top-level `riskFreeRate`; Treasury.gov is used when FRED is unavailable, or when FRED's record is within one day of its bound and Treasury.gov has a newer one |
| `USD_EFFR` | USD effective federal funds rate | New York Fed latest EFFR endpoint, then FRED `DFF`                                                                       | Optional product-specific benchmark and the PYS comparison override for USD T-bill/MMF proxies; not the default USD hurdle                                                                                                                                                                          |
| `EUR`      | EUR 3M compounded €STR           | ECB Data API (`EST/B.EU000A2QQF32.CR`)                                                                                   | Native benchmark for EUR pegs; retained-last-market fallback covers feed outages                                                                                                                                                                                                                    |
| `CHF`      | CHF 3M compounded SARON          | SIX delayed `SAR3MC` download                                                                                            | Public feed is delayed by one business day; not labeled as a proxy                                                                                                                                                                                                                                  |
| `GBP`      | GBP 3M compounded SONIA          | FRED graph CSV for SONIA Compounded Index `IUDZOS2`, then ALFRED graph CSV, then Bank of England IADB `IUDZOS2` fallback | Annualized from the trailing 90-day index change; metadata source `fred-sonia-compounded-index` or `alfred-sonia-compounded-index` before the BoE fallback (`boe-sonia-compounded-index`), fallback mode `gbp-sonia-compounded-index-failed`                                                        |
| `JPY`      | JPY overnight call (TONA proxy)  | Bank of Japan Time-Series Data Search `STRDCLUCON`                                                                       | Used as a TONA-equivalent proxy                                                                                                                                                                                                                                                                     |
| `MXN`      | MXN CETES 28d                    | Banxico SIE API (series `SF43936`)                                                                                       | `BANXICO_TOKEN` enables the official Banxico feed; when missing/failing, MXN retains the last market source when available or remains unavailable so rows fall back to USD. Issuer-controlled product pages are not shared MXN benchmark fallbacks. |
| `BRL`      | BRL SELIC over                   | BCB SGS `11`, then `1178`, then the GitHub Actions relay of the same series | Same effective overnight instrument: `11` daily percent compounds over 252 business days; `1178` annual percent is used directly. Zero placeholders, invalid bodies/dates and out-of-bounds rates are rejected. |
| `AUD`      | AUD cash-rate target; interbank overnight proxy on fallback | Reserve Bank of Australia F1 money-market CSV | Prefers the cash-rate target (`rba-cash-rate-target`). Missing/invalid target uses valid interbank overnight evidence (`rba-interbank-overnight`), labeled `AUD interbank overnight (cash-rate proxy)` with `isProxy: true`, `isFallback: true` and `fallbackMode: "aud-interbank-overnight-proxy"` in cache and public metadata. Both invalid retains the existing unavailable/last-market behavior; no new benchmark key. |
| `CAD`      | CAD Bank Rate (policy)           | Bank of Canada Valet API (series `V39078`)                                                                               | The administered Bank Rate, published each business day, not CORRA; the failure id `boc-corra-failed` keeps its older name. Currently fetched but unused by published rows, so it is listed under `unusedBenchmarkKeys` rather than gating the registry rollup. |
| `RUB`      | RUB CBR key rate                 | Central Bank of Russia DailyInfo `KeyRateXML` SOAP feed                                                                  | Native benchmark for RUB pegs; validation accepts up to 100% so high key-rate regimes are not rejected by the standard 20% ceiling                                                                                                                                                                  |
| `TRY`      | TRY BIST TLREF overnight         | CBRT EVDS (`TP.BISTTLREF.ORAN`)                                                                                          | Native benchmark for TRY pegs; validation accepts up to 100% so Turkish reference-rate regimes are not rejected by the standard 20% ceiling                                                                                                                                                         |
| `SGD`      | SGD SORA (unavailable)           | —                                                                                                                        | Reserved for a future MAS SORA feed; SGD pegs fall back to USD until a stable public source is wired                                                                                                                                                                                                |

**Observation-age bounds:** `YIELD_BENCHMARK_RECORD_MAX_AGE_SEC` owns each key's `recordDate` age bound, independently enforced alongside the 48-hour fetch TTL. Every provider must pass these bounds before the resolver records success or replaces market evidence. A stale fixing falls through to the next provider or the existing fallback policy. `assessYieldBenchmarkRate()` additionally rejects (`.accepted === false`) a freshly parsed market rate that moves beyond its key's relative band or lands in a unit-scale ratio against the previous market observation (for example 4.3 -> 0.43); the key retains its previous value with `<key>-rate-out-of-band-retained` and the run degrades. For same-sign nonzero rates, a ratio of 0.2 or less or 5 or more signals a unit change only when at least one rate has an absolute value of 0.25% or more. This guard applies even within 50 bp. Other moves within 50 bp, including moves between two rates below 0.25% in absolute value, zero and sign crossings, remain eligible. A relative-band rejection is not permanent: observing the same out-of-band level (within 5%) on the next successful fetch accepts it as a level shift, names it in `benchmarkRateConfirmations`, and adds the `benchmark-rate-level-shift-confirmed` quality reason; a one-off spike stays rejected, and a unit-scale ratio is never confirmation-eligible. The five-day window covers `USD`, `BRL` and `SGD`. `MXN` follows the placement calendar. Calendar-matched bounds are `EUR` 5 days (6 only for the Thursday fixing before Easter, through Tuesday), `USD_EFFR` 6 days (next-business-day publication across Christmas and New Year weekends), `CHF` 7 days (delayed SAR3MC plus holiday clusters), `GBP` and `AUD` 7 days (Christmas, Boxing Day and New Year closures), `JPY` 7 days (the Bank of Japan closes from December 31 to January 3; a two-business-day publication delay or a January 4 on a weekend can still exceed the bound), `CAD` 8 days (Christmas and Boxing Day, with each print a business day late), `TRY` 10 days (TCMB holidays), and `RUB` 12 days (January closures).
Future fetch or observation timestamps outside the five-minute clock-skew allowance are never converted to age zero. When a key has an observation-age bound, a missing or unparseable `recordDate` is non-healthy; an invalid required USD member makes the registry invalid without discarding readable non-USD evidence.
Detailed and summary benchmark metadata expose canonical `maxFetchAgeSec` and per-key `maxRecordAgeSec`; currency-selection policy (`fallback-usd`) alone never degrades feed health.
NY Fed EFFR observations must pass the shared `USD_EFFR` record-age/future-skew bounds before primary success; stale/future records proceed to FRED `DFF`, then retained evidence without renewing the original market clock.
BRL attempts are sequential under one `TREASURY_RATES:BRL` circuit: direct SGS11, then direct SGS1178 (both with browser headers), then the official GitHub Actions relay (`bcb-selic-relay` / `bcb-selic-1178-relay`, preserving relay fetch time). All lanes share the five-day publisher-date/five-minute skew gate (plus 48h relay fetch TTL); failure retains original market provenance with `bcb-selic-failed-retained`. CDI, Copom targets, expectations and Tesouro yields are never substitutes.

**Stored as:** `cache` table, key `"risk_free_rates"`, with the legacy USD-only key `"risk_free_rate"` still written for compatibility.

**Fallback:** `RISK_FREE_RATE_FALLBACK = 3.75%` applies to USD only. Other benchmarks prefer a retained last-known source-backed value when available; otherwise they remain unavailable and rows fall back to USD when selection requires it. MXN does not use issuer-controlled product pages as benchmark fallbacks.

**Tokenized-treasury benchmark overrides:** Some rate-derived treasury-like products tokenize the same instrument as their local benchmark, which can compress excess-yield and PYS context toward zero. `benchmarkOverrideKey` lets a rate-derived row compute APY from its configured product benchmark while comparing PYS/excess-yield against an explicit benchmark hurdle. USD T-bill/MMF-style proxies use `USD_EFFR` as the comparison hurdle; EUTBL carries an explicit same-currency override key (UKTBL was delisted under listing policy 2.0), and re-admitted CETES (`cetes-etherfuse`, Yield v8.63) uses `benchmarkOverrideKey: "MXN"` on its Banxico 28-day CETES rate-derived row while keeping the retired Etherfuse issuance reader disabled.

**Currencies still falling back to USD:** AED, IDR, ZAR, SGD (and any other peg currency not listed above). These remain as `benchmarkSelectionMode: "fallback-usd"` until a stable public feed is wired for each.

**Selection rules:**

- USD is the default benchmark for the stack and remains the top-level `riskFreeRate` / `provenance.benchmark`
- Yield rows switch to a peg-native benchmark when the stablecoin's benchmark currency is supported
- Rate-derived configs can explicitly override the benchmark key when the asset's benchmark should differ from the peg currency
- When a native benchmark is unavailable, the row falls back to USD and records `benchmarkSelectionMode: "fallback-usd"`

Client display resolution keeps each finite rate with its actual benchmark identity: published row first, then its keyed registry entry, then the USD registry or top-level USD `riskFreeRate`. Incomplete legacy foreign evidence can therefore show a USD-labelled `display fallback` frame, never a USD number labelled CHF/EUR. This display-only context does not rewrite the row's published `benchmarkSelectionMode`, feed-fallback evidence or scoring hurdle; unavailable evidence remains unavailable. PYS explanations use the published hurdle, not a reconstructed display fallback.

Two-hourly benchmark catch-up refreshes when the newest registry market fetch or the USD market fetch is missing/older than 24 hours, or once a USD, USD_EFFR, EUR, or GBP observation is within one day of its record-age bound or past it, even with a younger fetch, to catch the next print before expiry. This holds even when the supplemental catch-up ran in the same slot. Other keys' observation ages do not trigger catch-up.

A retained or unavailable supported descriptor is also eligible once the last registry attempt is at least one hour old, through its existing credential/circuit policies, preserving healthy siblings (including successful proxies) and their observation clocks. After a supplemental catch-up this retry waits for the next slot unless one of those benchmarks is missing, or its own market fetch (48-hour TTL) or observation is expired or within one day of expiring. Unavailable descriptors remain eligible after the last retained sibling recovers, so a recovered sibling cannot clear their unresolved failures or present carried failures as this run's observations. Untouched USD/GBP monitor counters and evidence clocks are carried into the new generation without advancing. The benchmark refresh policy (`resolveBenchmarkRefreshNeed`) governs these catch-up and retry windows; freshness TTLs are unchanged.

**Usage:** The two-hourly core yield sync resolves `excessYield` from 30-day average APY and rate-derived APY against each row's selected benchmark. Detail cards, hero chips, and history charts render that row-level label. The `/yield` scatter plot always keeps a benchmark frame visible: homogeneous scopes use the shared visible benchmark, while mixed scopes use the default USD benchmark as an orientation frame and rely on row-level tags for the exact hurdle. The plot renders the full filter-visible ranking universe; APY outlier capping changes only vertical placement and never removes opportunities.

Each benchmark descriptor has an independent `TREASURY_RATES:<descriptor>` circuit key: an open circuit applies only that currency's retained/hardcoded fallback policy while other descriptors continue. SGD is a null registry slot, not a fetched feed. Retry admission uses retained market-fetch and observation age, not registry cache-write time.

---

## Warning Signals

`yield-helpers.ts::detectWarningSignals()` runs in sync and writes `yield_data.warning_signals`; rankings add read-time freshness. Below, `apy30d` is the 30-day sample mean except on [on-chain rate sources](#30-day-apy-of-on-chain-rate-sources) and staked yBOLD (`negative-trend` uses published `apy30d`, stability capped under Option A2b). Slow-NAV clocks (`6d` business-day, `45d` monthly-epoch) cover reviewed RWA NAV feeds. Warning keys:

| Signal             | Condition                                                                                                                                                                                                                                                                                                          | Meaning                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `yield-spike`      | `currentApy > 2% AND currentApy / apy30d > 2.0`                                                                                                                                                                                                                                                                    | Sudden 2× jump vs. 30d average (absolute floor: 2% APY)                             |
| `yield-divergence` | Finite positive `medianApy` exists and `currentApy > medianApy * 3` | 3× the global TVL-weighted selected-row median; unavailable median produces no warning |
| `negative-trend`   | `apy30d > 1% AND currentApy < apy30d * 0.7`                                                                                                                                                                                                                                                                        | 30% decline from average (absolute floor: 1% baseline)                              |
| `reward-heavy`     | `apyReward / apy > 0.8`                                                                                                                                                                                                                                                                                            | 80%+ from incentives, not base yield                                                |
| `tvl-outflow` | TVL dropped > 20% from prev week. `coin-supply` rows use the supply pipeline's week-ago figure; without one there is no warning | Capital leaving the protocol |
| `zero-yield`       | `currentApy === 0 AND apy30d > 0.5%`                                                                                                                                                                                                                                                                               | Yield dropped to zero but had recent activity                                       |
| `data-stale`       | Core source families are older than 3 `sync-yield-data` intervals (currently 360 min); supplemental Aave/Compound + protocol-API rows are older than 6 hours, except Morpho supplemental vaults (`protocol-api:morpho-vault:`) accepted through 8 hours (`2×` four-hourly cadence), Pendle rows (daily lane) accepted through 48 hours, and Hashnote USYC and Re Protocol reUSD observations accepted through 72 hours, and JPMorgan JLTXX (`protocol-api:jltxx`) accepted through 144 hours (6d `BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC`); `price-derived` rows are older than 30 hours; `rate-derived` rows are older than 36 hours; ordinary comparison anchors are older than 14 days; price-derived and slow NAV anchors are older than 45 days | Yield data or its APY comparison anchor is older than the source's expected cadence/window |
| `aging`            | Observation age past the midpoint of its class's cadence-to-stale window (4h core, 5h supplemental, 6h Morpho supplemental vaults, 27h price-derived, 30h rate-derived, 36h Pendle daily lane, 48h slow NAV, 72h JLTXX) | Read-time-only: the row missed its refresh slot; a refresh is expected before the stale bound |
| `data-freshness-unknown` | The row's source reported no observation timestamp | A scored row relies on eligible source delivery for freshness |
| `reference-benchmark-degraded` | Configured product input or independently required USD normalization reference is degraded or stale | Degraded evidence qualifies the score; stale product evidence yields `source-stale` NR and a stale normalization reference yields `benchmark-stale` NR |
| `benchmark-degraded` | Row comparison hurdle is degraded | Retained/fallback evidence qualifies the score rather than claiming exact evidence |
| `benchmark-stale` | Row comparison hurdle is stale | PYS is unavailable; the same null reason also covers a stale required USD normalization reference |
| `safety-unrated` | Safety is unobserved/unrated | Conservative fallback is visibly qualified; an unavailable common snapshot withholds PYS |
| `opportunity-evidence-missing` | Critical external-opportunity evidence is incomplete | Row remains visible but PYS is NR |

All frontend surfaces (leaderboard, detail section, history chart) format warning signals via the shared `formatYieldWarningSignal()` formatter, which maps known signal keys to human-readable labels and falls back to hyphen-to-space conversion for unknown signals.

Reader warning lists, counts, the warnings filter, watchlist attention and history-chart markers/tooltips show investment warnings only. On `/yield/` the warnings filter, watchlist attention and hero warning counts also count a row's blocking exceptional state ([Presentation Boundaries](#presentation-boundaries)). `selectInvestmentWarningSignals()` excludes exactly `aging`, `data-stale`, `data-freshness-unknown`, `reference-benchmark-degraded`, `benchmark-degraded` and `benchmark-stale` (operational advisories) and keeps every other key, including unknown ones, `safety-unrated`, `opportunity-evidence-missing` and `low-source-tvl`. It is applied before grouping, ranking and slicing; raw rankings, history, exports, NR, source arbitration and Selector/DEWS admission are unchanged, and an empty filtered list is never presented as a clean or safe claim.

Evaluation, rankings cache construction, and API reads all assess `data-stale` from source observation and comparison-anchor ages using one shared source-freshness helper. Evaluation warnings are persisted to `yield_data` and `yield_history`; additional read-time warnings are not written back. `aging` is read-time-only. The table above summarizes the shared source-class budgets and source-key exceptions.

The sync records comparison-anchor freshness under `sourceCoverage.comparisonAnchorFreshness`: anchored row count, stale count, oldest overall anchor age/source, bounded stale examples with each source's `maxAgeSeconds`, and truncation. Status retains source budgets and run provenance; oldest does not mean oldest stale. Ranking count deltas remain in source-coverage metadata, with top-level guard metadata used when publication is blocked. These are permanent read-only diagnostics, not arbitration or publication authority.

The sync also performs a confidence-aware cross-source arbitration pass before `is_best` is chosen:

- accepted candidates outrank rejected candidates, and positive APY outranks non-positive APY
- non-fixed candidates outrank `fixed-yield` candidates before evidence and confidence comparisons
- direct first-party/on-chain evidence outranks curated observations, then discovered observations, modeled proxies, and fallback evidence; confidence breaks ties within an evidence class
- within the same evidence/confidence tier, source-risk-adjusted utility (`effectiveYield / sourceRiskPenalty`) is compared when either candidate has a finite resolved penalty, including an evidence-derived penalty; otherwise comparison falls through to current APY, TVL, then source key
- materially divergent discovered or fallback rows can be rejected when an eligible higher-confidence canonical source disagrees by more than 35%; rejected canonical candidates cannot veto another source
- arbitration compares candidates on the pre-run switch count plus a flat 0.1 would-switch margin, with a deterministic source-key tie-break so both input orders agree
- a non-rejected curated explicit pool takes precedence over auto-discovered same-asset, same-yield-type candidates even when discovery is the incumbent; those candidates remain alternatives rather than being rejected by this precedence rule
- the arbitration winner must itself be publishable: a rejected winner (for example NR on source-freshness-unknown) is skipped, so the coin publishes no `is_best` row that generation instead of a least-bad substitute
- a `canonical-zero-vs-positive` anomaly is flagged when a high-confidence source reads 0% but a lower-confidence source reports > 1% APY
- a sudden 0% against a 30-day baseline (`source-zero-vs-history`) always warns, but an on-chain or first-party 0% stays eligible, stores its anchor row and rejects positive price-derived fallbacks for the coin

This selection behavior is surfaced in row-level `provenance` metadata on `/api/yield-rankings`.

---

## Engineering Contract

Schema migrations precede publication. Pharos validates rankings before publishing them atomically. If validation or publication fails, readers keep the previous generation.

Rankings, coin detail and history can load independently. Each view uses its own projection of the published data.

During a Worker rollback, Pages applies the same benchmark-unit guard to the full, summary and per-coin rankings. A native-unit source such as `onchain:xgld-unitas` retains its APY and withholds incompatible USD excess yield and Pharos Yield Score.

### Public Wire Contract

- Full and summary rankings and history publish `_meta` with `updatedAt`, `ageSeconds`, `status`, `assessedAt`, `freshBudgetSec`, `degradedBudgetSec`, and nullable `reason`. Assessment fields are required whenever `_meta` is present.
- Full, summary and coin rankings bound browser and edge reuse by the earliest evidence transition across the cohort, including source, benchmark and Safety clocks. This includes the first second a future source, comparison anchor or benchmark fetch enters the allowed clock skew. Conditional responses retain the original deadline.
- Site-only coin rankings expose `cohortValidUntil` (Unix seconds). The browser withdraws live rank and movement at this full-cohort evidence deadline, even if the coin's PYS remains eligible.
- Pages sends `?projection=summary&sourceClock=1` for `provenance.sourceFetchedAt`; omitting `sourceClock` drops that key for strict older Pages clients, while older Workers ignore it. Gate future summary keys identically.
- Summary rows retain `benchmarkSelectionMode`, `benchmarkIsFallback`, benchmark age bounds, `provenance.sourceMaxAgeSeconds`, selected anomalies, and up to eight alternate lanes (`yieldType`, `yieldSource`, `apy30d`); `alternateSourceCount` stays complete and source boards disclose omissions/missing anomalies.
- Cached delivery-only scores expire at the first second past budget (DeFiLlama: pool batch clock; Pendle/Beefy: own fetch clocks, including Portfolio/Screener); missing delivery evidence withholds the score.
- Detailed provenance retains nullable `sourceObservedAt` and `sourceAgeSeconds` without discarding other evidence. `apy30dAnchorObservedAt` is the anchor of a share-price `apy30d` and null otherwise. Unavailable `medianApy` remains null. Rankings, alternatives, and history preserve raw nonnegative `sourceRisk.rewardShare`, including ratios above 1. Public serialization does not replace unavailable values with zero or cap persisted evidence.
- Source selection ranks start with the published winner. When a vault's Morpho net quote wins among multiple sources, the full decision ledger adds optional `selectedReasonDetail: "morpho-net-preferred"`. Both projections use the existing reason codes so older Workers can read the cache.
- Safety provenance preserves the accepted safety generation and its original `publishedAt`, with `maxAgeSeconds: 86400`; publishing a new yield generation never renews the safety clock. `safety-snapshot-coverage` is emitted only for measured coverage below the shared 0.75 floor; unavailable coverage names `safety-snapshot-unavailable`, while `safety-snapshot-held` is a quality advisory.
- Publish-time and live-hydration Safety coverage preserve nullable `trackedCount`/`coverageRatio`: null is unavailable, never `0%`/complete. The canonical score-map producer returns an empty map with `coveredCount: 0`, null denominator/ratio, the upstream reason and null publication identity/time when its source is unavailable; that empty result is not measured coverage. The reference strip shows “Safety coverage unavailable” plus source reason; measured zero shows `0%`, and held accepted coverage keeps its measured percentage; the held reason stays in the API and `/status`. Current/held admission and source-age budgets remain separate and unchanged.
- Rankings and history share unified three-clock freshness admission (v8.68); malformed payloads or inconsistent clocks return HTTP `503` (history retains its confirmed-cron fallback).
- `useYieldDetailSectionModel` resolves registry lifecycle before `useYieldRankingsCoin`: frozen IDs pass `enabled: false`; a retained ranking still renders, else the frozen archive note (no loading or retry). The 30-day history read stays independent.

### Presentation Boundaries

- Rows expose yield type, confidence, freshness, source risk and explicit PYS null reasons. Source-age labels age each source's own clock (`sourceObservedAt`, else `assessedAt` − `sourceAgeSeconds`) against its source-class cadence via `isPublicWarning`: `Observed <age> ago` below 12×, then `Stale`; missing, invalid or future clocks are unavailable. Scoring-only stale drivers stay hidden below that gate (posture resting only on them reads `Speculative (scoring window)`). Deposit opportunities are not passive holder yield. Unavailable values sort last in either direction and remain distinct from observed zero; retained alternate TVL follows the same rule without changing APY order or show-more counts. Unknown warning evidence is not clean evidence.
- Access facts display positive withdrawal delays below one minute as `<1 min`, distinct from an observed zero (`0 min`) and unavailable evidence (`Unknown`). Hour/day formatting is unchanged.
- Reference-rate currency glyphs use the shared `PEG_CURRENCY_SYMBOLS` taxonomy, with deliberate strip-specific CHF (`Fr`) and MXN (`Mex$`) overrides.
- A row's safety `>= 60` and APY30d above its resolved display benchmark determine `Sweet Spot`, `Danger Zone`, `High grade, modest APY` or `Why Bother?`. Legacy missing native evidence can use the explicitly USD-labelled display fallback described in [Benchmark Registry](#benchmark-registry), without implying that published PYS used that hurdle. Missing score or all benchmark evidence means no zone chip. Scatter zones use one chart-wide reference, so a non-USD row chip can differ; the scatter subtitle and legend note local-benchmark grading and the hero co-headlines PYS alongside APY and the row's local benchmark spread. High PYS means well-paid risk, not endorsement.
- The scatter uses a linear APY domain that includes scored negative observations with negative ticks. Rare extreme outliers at either end (at least 12 rows, at most 8% of rows per side, and an extreme beyond 1.35× the candidate rail) pin to a disclosed `>N` upper or `<N` lower rail instead of compressing every other row; each rail's count stays beside the chart and tooltips keep the original APY. A broadly occupied losing tail stays linear. Plotted totals include railed rows; unscored rows are separately counted, including in an entirely unscored view. Crowded points keep their plotted coordinates. A numbered logo opens a keyboard-accessible list of nearby sources with their original 30-day APY and safety scores. Selecting a source or a standalone point scrolls to and briefly highlights its leaderboard row.
- Rows read the coin exceptional-state ladder through `useCoinStates`. A row's states are its coin's plus the lifecycle (frozen, delisted, quarantined), critical, depeg, paused and deadline states of the tracked variant its selected `linked-variant:<venueId>:…` source deposits into, each naming `Venue <symbol>` in its chip detail (`resolveYieldRowCoinStates`). The top state leads the leaderboard Coin cell and every hero row. Every state except a DEWS band blocks: the row counts as a warning, and "Best-paid risk in view", the podium and the homepage card pass over it to the next eligible row. Hero warning counts are investment signals plus blocking states; an opportunity grade carries the `†` marker with opportunity-safety provenance explaining the base coin it starts from. Live inputs not yet loaded claim no state, so until the peg summary and the visitor's day clock are known both best-paid picks stand but read `live state pending`, or `live peg state unavailable` after a failed peg read (`describeYieldPickLiveState`); stress signals are not awaited, since a DEWS band never blocks.
- `/yield/` and the homepage Yield Overview consolidate tracked `variantOf` child rows under their parent coin when the parent row already represents the same yield source — via a direct `linked-variant:<childId>:…` selection, a sibling `savings-passthrough` sharing the same issuer venue and rate, or a non-linked same-venue match (such as ZCHF's Frankencoin Savings + svZCHF, USDO + cUSDO, or an unambiguous 1:1 vault match like EURCV + steakEURCV) (`consolidateYieldVariantRows`). Distinct variant opportunities (different venue or rate, such as sUSDS alongside stUSDS-backed USDS, or third-party USDC vaults other than USDC's selected source) remain separate rows. Searching a consolidated variant's symbol or name still matches its parent row, and blocking coin states on consolidated variants propagate onto the parent row alongside linked venues. `/api/yield-rankings`, per-coin detail pages, and `/yield/coin/` retain each tracked variant's own ranking row.
- `/yield/` lands on Opportunistic (safety `>= 50`, warnings hidden, so blocking-state rows appear only where warnings show, such as the All band, with their chip) and excludes Policy 2.0 `tokenized-fund` rows by default unless `includeFunds=true` is toggled on (`YieldCoinIndex` likewise lists yield-bearing stablecoins only). When `includeFunds=true` is enabled, ungraded tokenized funds are exempt from `minSafety` floors and the `safety-unrated` warning filter (rendering `"Not graded"` without an invented score), and empty-state recovery suggests including hidden tokenized funds when they match the view. Every risk band shows its matching row count. Only an empty active band shows recovery guidance, including the nearest broader band with matches when available. Explicit URL risk axes override band defaults; selecting a band replaces risk axes but retains research filters. Clearing one axis selects neutral `risk=any` while keeping the other axes explicit. Comparisons use the unbanded, fund-inclusive universe so low-grade selections and detail-fallback funds remain visible.
- Comparison share feedback belongs to its initiating attempt and selection/open context; a selection change, close/reopen, unmount or newer share prevents late results from updating feedback. Web Share cancellation, clipboard fallback, encoded comparison URLs and outcome analytics retain their existing behavior.
- APY and benchmark levels use `%`; spreads, benchmark adjustments and hurdle re-bases use `pp`, including the collapsed instrument board and scatter tooltip. Differences that round to zero display `+0.00 pp`, never negative zero. Breakdowns use the published benchmark/reference evidence and preserve actual null reasons. Missing evidence never implies an estimated score or default safety. Neutralize-and-rescore factor deltas are explanatory and need not sum to final PYS. The `/yield` PYS cell names stability and source-risk deltas of at least 5 points (e.g. `−37 stability · −15 source risk`) in place of the cohort chip; safety is omitted because it has its own column and neutralizing it saturates the score.
- Stablecoin detail is an at-a-glance summary. Workbench links use `/yield/coin/?id=<id>` for coins with expected yield coverage and `sources` to preselect reviewed sources. Yield Tape events publish that URL directly. The workbench sets the browser title once it resolves the coin and shows decision-critical alert summaries while the full detail loads or if that read fails. It remains `noindex`. `/yield/` and stablecoin detail pages are indexable.
- Selected-source history stitches published selections, while headline APY30d uses the current source only. Missing observations and NR points remain gaps; alternate-only timestamps are not interpolated. Unavailable median/previous-source evidence stays unavailable. The history chart's yield-spike marker averages the same source's trailing observations, including an observed zero or negative APY, and a source switch starts a new baseline.
- The source sheet keeps a valid inspected source across refreshes. If it disappears, risk facts, highlighting, history and deep-dive navigation fall back together to the current chosen source; its history remains source-specific rather than mixed-best. Reopening resets inspection to the chosen source.
- Workbench warning groups retain signal/source identity and every occurrence, with an inclusive maximum 24-hour span anchored to each group's newest observation. Adjacent repeats cannot extend that span; grouping changes neither producer warnings nor source arbitration.
- Daily APY attribution compares the last observed close of adjacent UTC day buckets only. Missing days are not interpolated or treated as one daily move; without a valid pair the result is insufficient data, while independently dated publication-ledger source-switch evidence remains eligible.
- Rank attribution compares the previous publication. Explicit null means measured unchanged. Absence means current movement is unavailable, including after the cohort deadline. Contributions are heuristic, not additive causal decomposition. History notices pass `isPublicWarning`: advisories, degraded clocks and failed refreshes over retained data are operator signal; explicit stale metadata, an unavailable cutoff or a missing initial read show the shared notice with retry. Workbench warning and source-switch timelines keep retained (including valid empty) history through failed refreshes; one failed comparison series hides no successful one.
- Counts describe yield-source rows, not coins. Safety provenance remains explicit, including opportunity-derived, default or unknown safety in exports. Benchmark selection policy is distinct from feed quality, and a new cache timestamp cannot renew benchmark or source evidence.
