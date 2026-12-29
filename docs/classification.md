# Classification System, Peg Handling & Gold Stablecoins

> **Agent navigation** — Start at [Classification entry](#classification-entry); use the focused taxonomy headings instead of reading the complete classification chapter.

## Classification entry

For catalog flags, read [Type](#type-governance-field-internally), [Backing](#backing), [Peg Currency](#peg-currency), and [Listing Class And Lifecycle](#listing-class-and-lifecycle). Catalog authors follow Pharos's stablecoin registry editing rules rather than maintaining a second field glossary here.

Reviewed controls: [FreezeWatch](https://github.com/TokenBrice/pharos-watch/blob/main/docs/blacklist-tracker.md#freezewatch-decision-procedure), [Mint Authority](#mint-authority-taxonomy), [age](#implementation-age-policy), [infrastructure](#infrastructure-tagging). Prices: [non-USD](#non-usd-peg-handling), [commodities](#commodity--non-defillama-stablecoins).

Display taxonomies share a single canonical classification registry: PYS/peg-score text and gauges share one ladder each, freeze wording is centrally governed, badges and runway bars share labels, mint/redemption descriptors keep compact and coverage variants, PSI chart colors, text classes, and animation timings share one descriptor, and methodology tables reuse the same text styles.

Depeg closure display shares the same depeg label vocabulary used on the [Depeg Tracker](https://pharos.watch/depeg/).

Proof-of-reserves labels resolve, not store: `getProofOfReservesStyle()` (`classification/badges.ts`) names a reviewed `latestReport.assuranceMethod` only for `examination` or `audit`, else `Independent Report`. Without a verified attestor it returns `null` and `getProofOfReservesLabel()` states the absence. Raw `independent-audit` never renders as an audit; stored fields and scoring eligibility stay unchanged.

Pre-launch phase, milestone, date-drift, Horizon, and tracker labels, reserve-risk labels, tile fills, accent hues, infrastructure names, derived verdict names, and Tape severity presentation are all governed centrally from shared classification vocabularies (with wire severity vocabulary and rank kept aligned). Standalone severity labels and inclusive severity floors are distinct; only non-maximum floors carry trailing `+`.

DEX concentration bands admit finite HHI in `[0, 1]`; nullish, non-finite and out-of-range values are unscored (`Crowding not scored` / unknown), never the favorable broad-diversity band. Boundaries stay Medium at `0.18` and High at `0.35`, inclusive.

## Stablecoin Classification System

Each tracked stablecoin is defined as a structured per-coin catalog record validated against the Pharos stablecoin schema. Each entry carries these flags:

### Type (governance field internally)

Three-tier system reflecting actual dependency on centralized infrastructure:

| Tier                    | Label    | Meaning                                                                                                               | Examples                                 |
| ----------------------- | -------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `centralized`           | CeFi     | Fully centralized issuer, custody, and redemption                                                                     | USDT, USDC, PYUSD, FDUSD                 |
| `centralized-dependent` | CeFi-Dep | Decentralized governance/mechanics but depends on centralized custody, off-chain collateral, or centralized exchanges | DAI, USDS, USDe, GHO, FRAX, crvUSD, sUSD |
| `decentralized`         | DeFi     | Fully on-chain collateral, no centralized custody dependency                                                          | LUSD, BOLD                               |

The key distinction for `centralized-dependent`: these protocols may have on-chain governance and smart contract mechanics, but ultimately rely on off-chain assets, centralized exchange positions, custodial collateral or centralized stablecoins. Current crvUSD collateral and PegKeeper counter-assets, as well as sUSD's Synthetix V3 collateral, are maintained in their respective per-asset catalog records.

### Backing

| Value           | Meaning                                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rwa-backed`    | Backed by real-world assets (fiat reserves, treasuries, gold)                                                                                                       |
| `crypto-backed` | Backed by on-chain crypto collateral                                                                                                                                |
| `algorithmic`   | Historical off-catalog metadata only — valid in `BACKING_TYPE_VALUES` for PSI historical assets, never assigned to tracked catalog coins |

Active Pharos taxonomy no longer exposes `algorithmic` as a standalone backing bucket. Programmatic peg controls are classified by actual collateral. UST/IRON retain historical `algorithmic` backing metadata for PSI continuity; do not coerce those facts into a modern backing category. This historical backing label is distinct from DDR's `mechanismArchetype: "algorithmic"` and does not change that mechanism rule.

### Peg Currency

Use a variable reference and neutral Variable labeling for VAR. Active non-NAV OTHER promotions require a supported independent peg unit. A lone asset supplies no reference for itself.

`PEG_CURRENCY_VALUES` is the runtime authority. It covers the tracked fiat pegs (including COP, CLP, GHS, KES, PEN, CZK, PLN, AED, and NZD), `GOLD`, `SILVER`, `VAR` (variable/CPI-linked), and `OTHER`; do not maintain a second literal enum here. Czech koruna, Polish zloty, UAE dirham, and New Zealand dollar assets use `CZK`, `PLN`, `AED`, and `NZD` rather than `OTHER`.

### Boolean Flags

- `yieldBearing` — token itself accrues yield (e.g., sUSDe, YLDS, BUIDL)
- `rwa` — backed by real-world assets like treasuries/bonds (distinct from `rwa-backed` which also includes plain fiat reserves)
- `navToken` — price appreciates over time as yield accrues (e.g., USYC, USTB, sUSDe). Excluded from peg deviation metrics; table shows "NAV" instead of bps, while the price column still shows the observed price in the peg currency (converted with a same-currency peer's published peg reference; USD when none exists). Also used for CPI-indexed tokens (such as archived FPI, now frozen) — table shows "CPI" for VAR-pegged navTokens

### Listing Class And Lifecycle

The Pharos listing-decisions ledger assigns exactly one listing class to every catalog ID and stores only that class mapping. Listing class is separate from lifecycle, which stays on the per-coin catalog row. Aggregate helpers include active `core-stablecoin` rows only, exclude `stablecoin-variant` rows from parent-inclusive totals (tracked variants carry `variantOf`, `pegReferenceId`, and `variantKind` in `pure-wrapper`, `savings-passthrough`, `senior-tranche`, `strategy-vault`, `bond-maturity`, or `risk-absorption`, with `wrapperOperator` reserved for `risk-absorption`), and keep `tokenized-fund` and `review-hold` rows outside core monetary aggregates.

[Stablecoin Listing Policy](https://pharos.watch/docs/listing-policy/) owns class tests, precedence, lifecycle, eligibility and review rules.

An unresolved mechanism review cannot validate a `core-stablecoin` assignment by identity. CI preserves delisted and variant precedence first; a remaining unresolved mechanism with `mechanismArchetype: null` stays `review-hold` until resolved rather than entering core aggregates, and other non-variant rows take an authored `core-stablecoin` or `tokenized-fund` decision.

### Additional Metadata

Classification describes what a token represents, how its peg is maintained, and which controls and dependencies act on the exact claim. A reviewed unresolved mechanism remains unresolved rather than receiving a guessed archetype. Native-family admission requires an exact-token resolved review after its UTC evidence day and before expiry. Variant departures require sourced, non-redundant overrides.

Browser variant archetypes use the shared `resolveMechanismArchetype` resolver: an explicit override uses the child's archetype; otherwise an existing parent supplies its archetype, including an unresolved result. Only a missing parent falls back to the child's own value. Unresolved results are omitted from compact JSON, not replaced with a guessed child classification. The compact list stores this resolved value and drops `archetypeOverride`, so its readers (Screener, Guided Picker, related coins) read `mechanismArchetype` directly (`listMechanismArchetype`) instead of re-resolving, which would re-inherit the parent's archetype.

See the public [mechanism guides](https://pharos.watch/learn/mechanisms/) for the conceptual families. Field shape, provenance, and validation follow Pharos's stablecoin metadata schemas; labels, compact variants, confidence vocabulary, and display styles are governed centrally so unknown values always retain each domain's explicit unavailable fallback.

Cross-domain reviewed incidents are not a `StablecoinMeta` classification field; they live in the dedicated reviewed-incident registry rather than duplicating domain-native evidence such as `mintAuthority.mintIncidents`.

### Native mechanism families

- `ucits-trs-fund` is a proportional interest in an exact UCITS fund/share class with physical
  securities and total-return swaps, not Treasury-only or custodial cash backing. Signed
  derivatives, unswapped sleeves, collateral and recovery require their own mechanism evidence.
- `shared-reserve` describes several protocol liabilities backed by a common pool. Operational
  exchange rights do not establish exclusive allocation or enforceable insolvency priority.
  All identified reserve-backed Mento members use this rule, including USDm/EURm with their
  current V3 FPMM claim; Mento CDP currencies remain `cdp`.
- `protocol-position` describes bridge, vault or module-issued operational liabilities, not
  direct fiat ownership or necessarily borrower debt. Not all members are bridged. Parent
  reserve quality does not erase local conservation, position custody, allocation and recovery.

Family admission and component grading follow Pharos's mechanism-overlay evidence standard.
Missing claim identity remains NR; unknown or undisclosed protections after admission remain
priced bounded facts. This code capability does not author catalog members, change reserve
percentages, grant new oracle tiers or add supply overrides.

### Implementation Age Policy

`launchDate` remains the product or project launch. Author `implementationLaunchDate` only when a later deployed mechanism, relaunch, or critical implementation boundary makes the product date misleading. The field requires a sourced `mechanismArchetypeReview`, cannot unambiguously predate `launchDate`, and cannot begin after its mechanism review date.

For `YYYY`, `YYYY-MM`, `YYYY-Qn`, and `YYYY-Hn`, track-record age uses the inclusive end of that period. When the period end is later than the fixed scoring `asOf` date, the `asOf` date is used, yielding zero claimed age for the unresolved part of the period. Tracked variants resolve effective implementation age from the newest required layer across the child and parent chain, with cycle detection; they do not blindly inherit either endpoint.

The effective implementation launch-date resolver applies this rule consistently, and Safety Score compilation uses the same fixed-clock result for track-record facts.

### Mint Authority Taxonomy

Mint Authority is a reviewed native-issuance taxonomy. It covers canonical deployment(s) and controls that can create durable native liabilities or expand, relax, or replace their issuance constraints: direct minters, minter admins, proxy/cap admins, facilitators, off-chain signer systems, governance, and wrapper-local or inherited issuance. Bridge Risk owns representations and cross-chain machinery, including bridge mint/burn, adapters, lockboxes, messaging, limits, upgrades, and administrators. The same controller may appear in both modules when it exercises distinct powers, but a bridge capability is never compiled as global Mint Authority risk. Since safety `9.1` the taxonomy has no score of its own: Safety Score V9 compiles the reviewed native controls into the Economic Control pillar's mint component, and that component is the mint score every surface shows. Missing data produces explicit V9 evidence gaps and an `NR` mint state; it never implies safety.

Bridge vocabulary is not valid in active Mint Authority data, and an asset with no local native issuance carries the reviewed `mintAuthority.review.noLocalIssuance` exception instead of an invented native route. Deployment identity and active-value boundaries separate mint authority from bridge-route risk.

The Coverage Matrix, homepage directory and CSV export, Compare, and Screener all read `mintAuthorityStatus` from the client list. The catalog resolves this label from the full reviewed controls, so Compare shows the same label before and after loading detail. Only per-coin detail carries `mintAuthoritySummary` with controls. When the list status is absent, the same resolver can classify that summary. The mint score and band come separately from the published V9 mint component.

An `unknown` native mint path stays `Unknown` regardless of review confidence or competing controls. A missing profile leaves the status out of the list and displays as `Unknown`. On issuer and permissioned mint paths, an active Safe or multisig mint control takes precedence over the `Issuer` label. Outside `issuer-direct-mint` and `offchain-attested-minter`, direct mint ability held by a protocol contract, DAO governor, or timelock projects as `Governed` when no higher-priority control applies. Direct minters such as EOAs, issuer backends, custodians, and validator quorums qualify for `Issuer`.

Mint paths distinguish permissionless collateralized issuance from issuer-operated, permissioned, off-chain-attested, facilitator, hybrid and inherited issuance. A route's reviewed controls, not its display label, determine mint risk. Literal path and posture labels are governed centrally; posture bands are descriptive, not report-card grades.

Reconciled or prudentially supervised unbounded minting requires independently established process evidence; reconciliation and supervision are distinct facts. Known adverse authority is unbounded power without a qualifying process, not proof of measured non-reconciliation or an active incident. Governance delays, minority vetoes and operational governance do not make issuance economically bounded or remove severe-surge eligibility. Pharos's mint-posture quality ladder governs process admission, bands, caps, precedence, and seasoning. Unknown reconciliation grants no new R1 anchor.

`none-resolved` and `none-resolved-mint` are two scopes of one finding:

- `none-resolved` is whole-of-chain: no control anywhere on the mint path holds privileged ability of any kind — including upgrade or parameter authority — and a wrapper may only use it when its reviewed parent is also `none-resolved`.
- `none-resolved-mint` is mint-scoped: no control can mint or authorize minting on this asset, while other control domains may exist. Upgrade and parameter authority do not disqualify it, and it makes no claim about a wrapper's parent.

Safety Score V9 derives its mint posture mint-scoped, so a share wrapper over a governed parent derives `none-resolved` from facts the whole-of-chain curated value can never assert. `none-resolved-mint` is the annotation that states the same fact at the same scope. It is a benign posture: the depeg resolver treats it as neither fragile nor risky and awards only the weak R1 published attribution, never the strong whole-of-chain rung. Only strong anchors affect the tier, so this weak rung does not move the verdict.

Mint controls derive a stable controller identity from `chain + address`; EVM addresses are case-normalized while case-sensitive non-EVM addresses are preserved. `failureDomainKeys` instead name reviewed failure-domain identities that a control's plain `chain + address` may not capture — typically typed keys such as `safe:<chain>:<address>` or `eoa:evm:<address>`, or off-chain issuer and signer keys — so controls sharing one real failure domain group across assets. `controllerAssetId` may identify the tracked native asset whose issuance system owns a reused controller. The V9 dependency evaluator uses that directionality to avoid making the controller's native asset depend on downstream products while keeping foreign products exposed to the shared controller. These fields affect V9 attribution, evidence, dependency, and Economic Control evaluation as applicable; there is no current standalone Mint Authority Score. `upgradeability` records proxy model, implementation/admin addresses, mint-logic mutability, delay, observation point, sources, and the exact existing control label that owns an upgradeable path. `mintIncidents.status` is required; `resolvedAt` is optional for historical remediation and forbidden on an active incident.

### Infrastructure Tagging

Pharos supports a small structured infrastructure layer for shared technical foundations that users may want to recognize across multiple issuers or forks.

Current support:

- `infrastructures: ["liquity-v1"]` &mdash; classic LUSD-style Liquity v1 forks
- `infrastructures: ["liquity-v2"]` &mdash; BOLD-style Liquity v2 forks
- `infrastructures: ["m0"]` &mdash; coins built on the M0 issuance platform

This is intentionally narrower than the general classification system:

- use `infrastructures` for concrete shared-foundation cohorts that deserve dedicated badges, filters, and discovery pages
- discovery filter tags derive from structured classification and variant metadata, not free-form editorial labels

**Liquity v1** is the classic LUSD-style pattern:

- 110% liquidation threshold / minimum collateral ratio
- Stability Pool liquidation path
- no ongoing borrower interest
- forks share source code with the upstream Liquity codebase but operate independently with their own reserves

**Liquity v2** is the BOLD-style pattern:

- user-set borrower rates
- Stability Pools
- Liquity-style redemptions across branch-like collateral markets
- forks share source code with the upstream Liquity v2 codebase but operate independently

**M0** is an issuance-platform lineage rather than a code lineage:

- coins are built on M0's smart-contract rails (minter governance, the SwapFacility, the `MExtension.sol` contract pattern)
- M0 provides the issuance machinery; reserve composition is set by the issuer and **may or may not include the underlying $M token**
- some M0-built coins are simple $M wrappers; others manage diversified collateral via M0's infrastructure
- a governance issue at the M0 protocol level potentially affects every M0-built coin, even though their day-to-day operations and reserves are independent
- a wrapper or downstream derivative does not inherit `m0` merely because its base asset is M0-built; `m-m0` itself carries `m0` as the base infrastructure asset

The `infrastructures` field is an array because a coin could in principle belong to multiple infrastructures (e.g., a hypothetical Liquity v2 fork that also wraps M0); in practice every currently-tagged coin has exactly one entry.

## Non-USD Peg Handling

Peg deviation for non-USD stablecoins requires the peg currency's USD value. Peg-rate derivation prefers usable `fxFallbackRates` from `sync-fx-rates` for fiat pegs regardless of peer count; without FX it uses the same-`pegType` median. Peers must have an observed, positive finite price and at least $1M circulating USD. Commodity prices use `commodityOunces` for normalization by default. XAGm requires a Matrixdock `ozPerToken` entitlement observed on the same UTC day at or before the quote and bound to its timestamp. Without it, XAGm contributes no median price and has no peg reference. `COMMODITY_MEDIAN_EXCLUDES` removes reviewed outliers. Gold and silver prefer the qualifying median at three or more contributors. Clocked fiat and bullion medians require three distinct eligible contributors. Thinner groups use an available fallback or remain unavailable. Legacy unclocked groups can retain a thinner median without a fallback. `PegRatesResult` contains `rates`, per-currency `sources`, and qualifying-contributor `counts`. Deviation is `((price / pegRef) - 1) * 10000` basis points.

Those `fxFallbackRates` are produced by `sync-fx-rates`. Provider cadence, primary/secondary fiat source sets, and fallback behavior are documented in the [pricing pipeline](https://pharos.watch/docs/pricing-pipeline/).

CZK, PLN, and NZD use the primary ECB/Frankfurter business-daily source; AED uses the secondary calendar-daily currency API because ECB does not publish AED. The shared taxonomy owns the canonical DefiLlama peg types, display symbols, and FX/price-validation bounds for all four currencies. RAKBank's pre-launch dirham asset (`aed-rakbank`) uses `AED`. ILS and GEL assets remain unchanged; adding these currencies does not establish ILS or GEL support.

## Commodity & Non-DefiLlama Stablecoins

Gold, silver, and some fiat stablecoins are not in DefiLlama's stablecoin API. These use the same canonical `ticker-issuer` ID format as all other stablecoins (e.g., `xaut-tether`, `kag-kinesis`, `jpyc-jpyc`) and are distinguished by their `detailProvider` field (`"commodity"` or `"coingecko"`) and `geckoId`/`protocolSlug` fields in `StablecoinMeta`.

The Worker's `sync-stablecoins` cron derives the supplemental set from `ACTIVE_STABLECOINS`: all gold/silver pegs plus entries with `detailProvider === "coingecko"`. It splits commodity tokens from fiat CoinGecko-only tokens, fetches CoinGecko/DefiLlama data, shapes DefiLlama-compatible rows and merges them into cached `peggedAssets`. Plain-par fiat assets without market price/cap can use on-chain supply valued at a fresh/static FX peg reference; configured protocol-inventory cases subtract observed non-circulating balances. NAV/yield-bearing assets never substitute `$1` or an FX peg for a missing token price, but may value on-chain supply with a trusted reserve or vault NAV from `loadReserveNavSupplyPrice` or `resolveVaultNavSupplyPrice`; without either market price or trusted NAV, that fallback fails closed. Tracked CoinGecko-provider assets retain last-known-good supplemental preservation even without a `geckoId`.

Gold and silver price sanity checks scale spot by `commodityOunces`. Peg normalization uses the same weight except for [XAGm's quote-specific entitlement](#non-usd-peg-handling). XAUT bypasses DefiLlama and CoinGecko market caps. Its live supply requires Ethereum total supply minus the treasury balance, reconciled against Tether's disclosure and valued at an admitted price. Otherwise the Worker withholds supply. For other gold tokens, a successful curated on-chain aggregate takes precedence over provider caps. PAXG can use the `paxos-gold` protocol market cap before CoinGecko. Kinesis wrappers cannot use provider caps after their supply cutover. `circulatingPrevDay/Week/Month` are left `null` by the supplemental lane and are filled afterwards from the D1 `supply_history` table under a ±30% reasonableness gate, or restored from last-known-good cache. Silver tokens currently use the CoinGecko market/supply fallback; when historical data is unavailable, these fields are `null` and the frontend shows "N/A" rather than a misleading 0%.
