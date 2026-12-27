import type { ArchetypeContent } from "./types";

export const content: ArchetypeContent = {
  archetype: "shared-reserve",
  lastChecked: "2026-12-26",
  sources: [
    {
      label: "Mento Reserve assets and liabilities",
      href: "https://reserve.mento.org/",
    },
    {
      label: "Mento governance proposal MGP-18 on retiring V2",
      href: "https://forum.celo.org/t/mgp-18-mento-v2-deprecation/13740",
    },
  ],
  headline: "Several liabilities, one shared reserve",
  subtitle:
    "Protocol exchange access is an operational claim, not proof that each token owns an exclusive slice of the pool.",
  lead: [
    "A shared-reserve architecture issues multiple distinct currency liabilities against a single common pool of reserve assets. Instead of segregating one dedicated bank account or smart-contract vault per token, every currency in the family draws backing from the same reserve ledger. Because each liability holds a claim against the same pool, evaluating solvency requires summing the complete set of outstanding liabilities across all currencies, including smaller regional tokens or legacy deployments that may not sit inside a single analytics dashboard. Counting the full reserve separately against each token would double-count collateral and conceal a pool-wide shortfall.",
    "Mento's reserve-backed currency suite is the canonical live example in Pharos's registry, spanning ten active currencies from USDm and EURm to BRLm, KESm, COPm, CADm, AUDm, GHSm, ZARm, and XOFm. Even inside one shared-reserve family, live exchange rails differ across protocol generations: Mento V3 routes USDm and EURm through Fixed-Price Market Maker (FPMM) pools, while legacy FX currencies still exit through Mento V2 Broker and BiPoolManager pools placed in wind-down under proposal MGP-18. Mento's CDP-backed currencies such as GBPm follow a different borrower-debt model and stay classified as CDPs; reserve membership requires explicit protocol configuration, never an issuer-name fallback.",
  ],
  howItWorks: [
    {
      id: "protocol-exchange",
      title: "Exchange through the live protocol",
      body: "Holders enter or exit a shared-reserve currency through a deployed smart-contract exchange module rather than a bank wire. In Mento V3, FPMM pools quote an external oracle price (such as Chainlink FX feeds during market hours) and fill swaps from pool inventory while the Mento Reserve rebalances backing behind the pools. In Mento V2 FX routes, the Broker burns incoming USDm and mints the target regional currency, or burns the regional currency to mint USDm. Working swap quotes confirm an operational on-chain exit path, but they do not establish legal creditor priority or unlimited execution capacity at stress sizes.",
    },
    {
      id: "common-reserve",
      title: "Assets in a common reserve",
      body: "Reserve assets sit in protocol-controlled on-chain addresses and custody venues supporting the entire currency family simultaneously. Mento's shared reserve basket combines third-party stablecoins and crypto assets including USDC, USDT, AUSD, sfrxUSD, EURC, EURØP, CELO, ETH, stETH, and bridged assets such as axlUSDC and axlEUROC. Because multiple liabilities depend on that single asset pool, governance allocations, rebalancing mandates, encumbrances, and any competing protocol obligations determine how much unencumbered value actually backs each unit in circulation.",
    },
    {
      id: "currency-liabilities",
      title: "Several currency tokens",
      body: "Each token in the family tracks its own reference currency (dollar, euro, real, shilling, peso, cedi, rand, or franc) while sharing the solvency fate of the parent pool. A valid conservation check must value every circulating liability across all chains and all reserve-backed currencies at reproducible reference prices and compare that aggregate obligation against reconciled reserve assets. Observing a clean spot price or a healthy single-pool balance on one currency never closes the whole-pool balance sheet.",
    },
  ],
  riskProfile: [
    {
      headline: "Unreconciled shared liabilities and cross-currency contagion",
      body: "When one pool backs ten or more currency tokens, an accounting error, mint exploit, or adverse FX move in one currency drains the collateral backing every other currency in the set. A reserve dashboard headline figure without a complete, dated list of every active and legacy liability cannot prove full coverage. Where liability conservation or off-dashboard tokens remain unverified, the bounded unknown applies to every token sharing that reserve.",
    },
    {
      headline: "Allocation priority and encumbrance ambiguity",
      body: "Stating that a reserve backs a currency family does not establish exclusive ring-fencing for any individual token, absence of competing creditors, or a funded first-loss tranche. If reserve assets are deployed into yield strategies, liquidity pools, or cross-chain bridges, encumbrances and upstream issuer risks (such as freezeable centralized stablecoins inside the reserve basket) propagate across every dependent currency simultaneously.",
    },
    {
      headline: "Oracle dependency, FX market hours, and trading-limit halts",
      body: "Oracle-priced exchange pools depend on timely, manipulation-resistant FX feeds and active circuit breakers. When an oracle stalls, prints an off-market rate, or triggers a trading-limit breaker, minting and burning halt until governance or relayers restore quotes. During weekends or FX market closures, thin secondary pools can trade far from reference parity while protocol-level swaps remain paused or capped, as seen during EURm's multi-day dislocations in July and August 2026.",
    },
    {
      headline: "Custody governance and stressed default recovery",
      body: "Publishing an on-chain reserve multisig or Safe address confirms where assets sit today, not signer independence, legal bankruptcy remoteness, or a binding stressed recovery waterfall. Happy-path Broker or FPMM swap execution during normal liquidity tells holders nothing about how remaining pool assets would be partitioned across USD, EUR, and emerging-market currency holders if the reserve became undercollateralized.",
    },
  ],
  representativeCoins: [
    {
      coinId: "audm-mento",
      note: "Reserve-backed Mento V2 FX currency on Celo using the USDm/AUDm Broker pool. MGP-18 (August 2026) placed V2 Broker pools in wind-down with trading limits capped at 110% of outstanding supply while keeping direct redemption into USDm open.",
    },
    {
      coinId: "cadm-mento",
      note: "Uses the same shared-reserve mechanism rule and Mento V2 Broker route into USDm, with exact token deployment, oracle feed, and custody evidence evaluated independently.",
    },
    {
      coinId: "cusd-celo",
      note: "Mento Dollar (USDm, formerly cUSD) is the primary reserve-backed dollar liability across Celo, Monad, and Polygon, using current Mento V3 FPMM pools against USDC and USDT rather than deprecated V2 pools.",
    },
    {
      coinId: "ceur-celo",
      note: "Mento Euro (EURm, formerly cEUR) shares the same Mento Reserve backing and transitioned from retired V2 Broker pools to V3 FPMM pools quoting Chainlink EUR rates against USDm and EURC.",
    },
  ],
  variations: [
    {
      id: "v2-fx-pools",
      title: "V2 FX exchange pools",
      body: "Mento's legacy FX liabilities (including AUDm, BRLm, CADm, COPm, GHSm, KESm, XOFm, and ZARm) mint and burn against USDm through V2 Broker and BiPoolManager contracts. Under governance proposal MGP-18, V2 Broker pools operate in wind-down with supply-growth caps while preserving direct exit into USDm; exact live pool bindings and deprecation status matter directly for exit capacity.",
    },
    {
      id: "v3-fpmm-pools",
      title: "V3 FPMM paths",
      body: "USDm and EURm run on Mento V3 Fixed-Price Market Maker pools that quote oracle prices out of dedicated pool inventory and rely on reserve rebalancing. Evidence from a V2 Broker quote cannot verify V3 deployment bindings, rebalance liquidity, or execution depth under stress.",
    },
    {
      id: "mixed-backing-issuer-families",
      title: "Mixed-model issuer families",
      body: "A single protocol brand can operate both shared-reserve currencies and borrower-collateralized CDPs side by side. Mento's explicit analytics configuration separates reserve-backed currencies from CDP-backed tokens such as GBPm. Each token's backing model must be verified from exact deployed contracts and current protocol configuration rather than assumed from shared branding.",
    },
  ],
  whatToWatch: [
    "Complete pool membership and total circulating liabilities across every currency sharing the reserve, including externally listed or legacy bridged balances.",
    "Reserve composition shifts: share of volatile native tokens (such as CELO or ETH) versus third-party stablecoins (USDC, USDT, EURC) and yield-bearing wrappers inside the common pool.",
    "Exact live route generation (V3 FPMM versus wind-down V2 Broker pools) and active governance limits such as MGP-18's 110% trading cap.",
    "Oracle relayer diversity and circuit-breaker behavior during FX market closures or volatile sessions; a single authorized relayer with a cached emergency fallback is not an independent second feed.",
    "Upstream freeze exposure inherited from centralized stablecoins held inside the shared reserve basket.",
    "Issuer nondisclosure on encumbrance, creditor priority, or default waterfalls stays charged in Backing rather than treated as not applicable.",
  ],
  crossLinks: [
    {
      href: "/methodology/#safety-scores-methodology",
      label: "Safety Scores: shared backing and unresolved evidence",
    },
    {
      href: "/learn/mechanisms/cdp/",
      label: "Compare borrower-backed CDPs",
    },
    {
      href: "/learn/mechanisms/fiat-cash/",
      label: "Compare custodial cash claims",
    },
    {
      href: "/dependency-map/",
      label: "Inspect shared-reserve upstream dependencies",
    },
  ],
};
