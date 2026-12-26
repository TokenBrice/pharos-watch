import type { ArchetypeContent } from "./types";

export const content: ArchetypeContent = {
  archetype: "protocol-position",
  lastChecked: "2026-12-26",
  sources: [
    {
      label: "ERC-4626 tokenized vault standard",
      href: "https://eips.ethereum.org/EIPS/eip-4626",
    },
    {
      label: "Morpho Vaults V2 design and withdrawals",
      href: "https://docs.morpho.org/learn/concepts/vault-v2/",
    },
  ],
  headline: "A protocol claim on positions, not direct cash ownership",
  subtitle:
    "Bridge, vault and module liabilities retain local accounting, custody and recovery risk even when the underlying asset is a stablecoin.",
  lead: [
    "Protocol-position tokens represent a smart-contract claim on assets held inside curated lending vaults, bridge yield managers, or protocol issuance modules. Unlike custodial fiat stablecoins, holders have no direct legal claim on a bank account or Treasury custodian; unlike borrower CDPs, supply is not created by individual overcollateralized debt vaults; and unlike regulated fund shares, redemption rights are governed by deployed smart-contract code rather than a fund prospectus. The cohort is diverse and makes up one of the largest active groups on Pharos, spanning ERC-4626 curated lending vault receipts (such as Steakhouse, Gauntlet, Spark, and Yearn vaults over USDC or USDT), bridge-issued native dollars (such as Blast's archived USDB), and mixed-module protocol dollars (such as USDU).",
    "Wrapping a high-quality parent stablecoin does not make the wrapper equivalent to its parent. The parent stablecoin's reserve quality and freeze exposure sit upstream, while the local protocol adds its own layer of smart-contract execution, strategy allocation, curator governance, withdrawal liquidity, and solvency accounting. A high-grade parent asset can set an upper ceiling, but it never erases local failure modes, and a vault receipt and its underlying tokens must never both be counted as independent backing.",
  ],
  howItWorks: [
    {
      id: "deposit-or-module",
      title: "Deposit or module issuance",
      body: "A user deposits an underlying stablecoin into an ERC-4626 vault, bridges collateral through an L2 canonical yield manager, or interacts with a DAO-approved issuance adapter. The contract mints proportional receipt shares or par-denominated liabilities bound to that exact deployed address. On multi-chain curator deployments such as Gauntlet USDC Prime (gtUSDCp), the Ethereum Morpho Vault V2, Base MetaMorpho vault, and Arbitrum MetaMorphoV1_1 vault are completely separate, non-fungible tokens with independent exchange rates rather than one unified cross-chain liability.",
    },
    {
      id: "managed-positions",
      title: "Assets through protocol positions",
      body: "Vault curators, bridge managers, or protocol adapters deploy underlying assets into lending markets (such as Morpho or Euler), savings modules (such as MakerDAO/Sky DSR), liquidity pools, or multi-strategy routers. A complete balance-sheet review must separate verifiable external assets from vault receipts, own-token lending, self-paired LP positions, and residual modules so circular claims are never mistaken for external dollar backing.",
    },
    {
      id: "operational-withdrawal",
      title: "Withdraw through the protocol",
      body: "Holders exit by calling the vault's redeem function, invoking a swap adapter, or proving a canonical bridge withdrawal back to L1. Execution depends on idle liquidity in the vault or available liquidity across underlying lending markets, not on the nominal ERC-4626 `convertToAssets()` quote. High borrowing utilization, adapter caps, pending withdrawal queues, or chain shutdowns can delay or impair exits even when nominal accounting still shows solvent share value.",
    },
  ],
  riskProfile: [
    {
      headline: "Curator allocation and lending-market illiquidity",
      body: "In curated ERC-4626 lending vaults, borrowers draw down underlying USDC or USDT against crypto or RWA collateral. If utilization spikes near 100% or a collateral market incurs bad debt, depositors cannot exit synchronously at nominal share value; losses flow directly into the vault's NAV, and withdrawals wait on borrower repayments or liquidations. Curator timelocks, market caps, and liquidity adapters determine how quickly risk parameters can change without depositor exit.",
    },
    {
      headline: "Circular, self-referential, or residual module exposure",
      body: "Protocol-position dollars backed by mixed issuance modules can accumulate endogenous positions where the protocol mints its own token into LP pools or lending vaults paired with sibling protocol tokens. USDU illustrates this hazard: on-chain inspection in December 2026 showed roughly 85% of supply minted into Curve pools paired with the protocol's own EURU and CHFU, with nearly all remaining supply sitting unlent in its own Morpho vault and only about two dollars of USDC/USDT vault shares in its swap modules. Small external swap modules never validate an entire circular book.",
    },
    {
      headline: "Bridge continuity and host-chain wind-down",
      body: "Bridge-issued protocol positions depend on both the L1 yield manager and the continued operation of the host network. Blast's USDB held DAI inside Ethereum's USDYieldManager via MakerDAO DSR, yet existed solely on Blast L2. When Blast announced its L2 wind-down on October 2, 2026 and closed its normal withdrawal interface on October 26 with about $40.4M still in the canonical bridge, Blast pools went idle and USDB ended as a live product even though L1 contracts retained contract-level exit paths.",
    },
    {
      headline: "Wrapper admin keys, upgradeability, and LP drain",
      body: "An immutable ERC-4626 implementation removes contract-upgrade risk, but many vaults and wrappers retain privileged admin roles, strategy routers, or unrestricted mint/withdraw keys. In December 2026, StoneYield's stUSD wrapper collapsed after the owner exited liquidity pools and drained strategy backing down to roughly 10.15 USDC against 2.895 million stUSD outstanding. Identifying the manager address never proves signer independence, governance delay, or insolvency priority.",
    },
    {
      headline: "Withdrawal and recovery mismatch",
      body: "An open ERC-4626 interface, bridge proof flow, or nominal-parity swap module proves code accessibility at small size, not executable exit depth at institutional notional or funded default recovery. Pending withdrawal queues, force-deallocation griefing (as disclosed on KPK's Morpho VaultV2 vaults in June 2026), and non-fungible chain-local vaults all constrain real exit capacity.",
    },
  ],
  representativeCoins: [
    {
      coinId: "steakusdc-steakhouse",
      note: "Steakhouse Prime USDC (steakUSDC), an immutable Ethereum Morpho Vault V2 receipt over USDC with abdicated local transfer gates; withdrawals rely on idle USDC and the configured liquidity adapter, while borrower losses reduce share NAV.",
    },
    {
      coinId: "gtusdcp-gauntlet",
      note: "Gauntlet USDC Prime (gtUSDCp), an Ethereum ERC-4626 Morpho Vault V2 receipt whose Base and Arbitrum Prime siblings are separate, non-fungible tokens with chain-local exchange rates and liquidity.",
    },
    {
      coinId: "usdu-usdu-finance",
      note: "USDU uses mixed issuance modules combining tiny USDC/USDT SwapBridgeMorphoV1 balances with self-paired Curve LP (USDU/EURU, USDU/CHFU) and own-token Morpho vault positions, illustrating circular module risk.",
    },
    {
      coinId: "usdb-blast",
      note: "Archived Blast L2 native dollar backed by Ethereum DAI through USDYieldManager/DSR; frozen on Pharos in November 2026 after Blast wound down its L2 and closed the normal withdrawal interface.",
    },
  ],
  variations: [
    {
      id: "curated-lending-vault-receipts",
      title: "Curated lending vault receipts",
      body: "The largest active sub-category consists of ERC-4626 vault shares (including Morpho Vault V2, MetaMorpho, and Yearn V3 deployments) that deploy a single parent stablecoin across curated lending markets. Shares accrue net lending interest as a rising NAV exchange rate rather than rebasing at $1.00, and every chain deployment is a separate local claim.",
    },
    {
      id: "bridge-position-liabilities",
      title: "Bridge-position liabilities",
      body: "A bridged yield-bearing token issues liabilities on a destination chain while investing locked collateral on L1 (as Blast did with USDB and MakerDAO DSR). The bridge contracts, L1 yield manager, host chain liveness, and pending withdrawal ledger each introduce separate failure domains.",
    },
    {
      id: "mixed-module-liabilities",
      title: "Mixed issuance modules",
      body: "DAO-governed adapters can combine external stablecoin swap modules with endogenous lending and LP modules under one ticker. Tokenized external swap reserves at negligible size do not certify parity, solvency, or external liquidation value for the full circulating supply.",
    },
  ],
  whatToWatch: [
    "Exact deployed vault, bridge manager, adapter, and chain binding: never assume two vaults sharing a curator brand name are fungible across chains.",
    "Measured idle and liquidity-adapter unwind capacity versus total vault supply, rather than trusting nominal ERC-4626 share conversion rates.",
    "Curator governance controls: guardian veto rights, allocation timelocks, fee/accountant roles, and whether strategy routers or mint keys are mutable.",
    "Underlying reserve inheritance: a wrapper cannot outscore its parent stablecoin, and parent freeze controls remain inherited upstream.",
    "Circular backing flags: verify that external collateral, not own-token LP or self-lent vault shares, accounts for circulating liabilities.",
    "Host-chain and bridge continuity for L2-only tokens, where shutting down a sequencer or withdrawal UI can strand liquidity even when L1 collateral remains intact.",
  ],
  crossLinks: [
    {
      href: "/methodology/#safety-scores-methodology",
      label: "Safety Scores: underlying backing and local mechanism risk",
    },
    {
      href: "/learn/case-studies/usdb-blast-2026/",
      label: "Case study: USDB and the Blast L2 wind-down",
    },
    {
      href: "/learn/mechanisms/cdp/",
      label: "Compare borrower-backed CDPs",
    },
    {
      href: "/learn/mechanisms/shared-reserve/",
      label: "Compare shared reserve liabilities",
    },
    {
      href: "/dependency-map/",
      label: "Explore wrapper and parent dependencies",
    },
  ],
};
