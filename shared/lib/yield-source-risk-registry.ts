import type { YieldDependencyConcentration, YieldVenueRiskTier } from "../types/yield";
import { computeVenueRiskWeighted, deriveVenueRiskTier } from "./yield-scoring";
import type { YieldVenueRiskScores } from "./yield-scoring";

// Shared scores for both Yearn venue slugs (yearn, yearn-finance).
// Edit this constant to update both entries simultaneously.
const YEARN_VENUE_SCORES: YieldVenueRiskScores = {
  audits: 2,
  centralization: 2,
  fundsManagement: 2,
  liquidity: 2,
  operational: 1,
};

// Shared scores for all Morpho venue slugs (morpho, morpho-v1, morpho-blue).
// Edit this constant to update all three entries simultaneously.
const MORPHO_VENUE_SCORES: YieldVenueRiskScores = {
  audits: 2,
  centralization: 4,
  fundsManagement: 3,
  liquidity: 2,
  operational: 2,
};

export interface YieldRiskConfigEntry {
  /**
   * Yearn-style 5-category venue-risk sub-scores (each 1..5, higher = riskier).
   * The coarse {@link YieldVenueRiskTier} and the PYS venue penalty are DERIVED
   * from these via the shared yield-scoring helpers (yield v8.292).
   */
  scores: YieldVenueRiskScores;
  reviewedAt: string;
  confidence?: "verified" | "partial" | "low";
  /** Reviewer verdict; full supporting citations live in the evidence sidecar. */
  rationale?: string;
}

/** Weighted 1..5 venue-risk score for a reviewed config entry. */
export function venueRiskWeightedOf(entry: YieldRiskConfigEntry): number {
  return computeVenueRiskWeighted(entry.scores);
}

/** Coarse tier derived from a reviewed config entry's weighted score. */
export function venueRiskTierOf(entry: YieldRiskConfigEntry): YieldVenueRiskTier {
  return deriveVenueRiskTier(venueRiskWeightedOf(entry));
}

export const YIELD_RISK_CONFIG = {
  // Battle-tested money market since Aave V1 (2020) / V3 (2022); multi-billion-USD TVL
  // across 10+ chains; multiple independent audits and formal verification; mature
  // governance with Umbrella insolvency backstop. Low venue risk.
  "aave-v3": {
    scores: { audits: 1, centralization: 2, fundsManagement: 1, liquidity: 1, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Aave V3 is a mature, multi-billion-USD lending venue with repeated independent audits, formal verification, and active DAO governance with an Umbrella insolvency backstop. 2026-12-06 re-review: aave-v3-origin/audits lists 49 reports through V3.7 (March 2026); Aave security docs retain 1-day Level 1 and 7-day Level 2 AIP timelocks, a 5-of-9 Governance Guardian, a 4-of-7 Protocol Guardian, and a $146M Umbrella backstop. DeFiLlama reports $12.53B TVL across 21 funded chains; October 29 Binance-linked precautionary freezes lifted by October 31 with withdrawals and repayments preserved (stablecoin LTV=0 restoration pending as of December 4), and December 4 to 5 liquidations repaid $399.1M with under $1 realized deficit; sub-scores unchanged.",
  },
  // Established Compound product line; isolated-asset V3 design has matured since 2022
  // with multiple audits and active COMP governance. Low venue risk.
  "compound-v3": {
    scores: { audits: 1, centralization: 2, fundsManagement: 1, liquidity: 2, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Compound III (Comet) is an isolated-asset lending market with a multi-year audit history, narrowed codebase surface relative to V2, and active COMP governance. 2026-12-06 re-review: official docs retain OpenZeppelin and ChainSecurity audits plus Governor Bravo over the shared 2-day Timelock (172800s verified onchain), while the Community Multi-sig expanded on December 2 to 5-of-11 (verified onchain) for Pause and Proposal Guardian roles without upgrade authority. DeFiLlama reports $931.5M TVL across 10 funded chains, 93.4% on Ethereum, with deprecated L2 markets under reserve withdrawal ahead of Service Patch #2 (v1.2.2) overflow hardening; sub-$1B scale and chain concentration raise liquidity from 1 to 2.",
  },
  // SparkLend is an Aave V3 fork deployed by Sky / former MakerDAO; benefits from
  // upstream audit inheritance, has a billion-plus TVL, and is operated through Sky
  // governance. Low venue risk.
  sparklend: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "SparkLend is an Aave V3 fork operated by the Sky (formerly MakerDAO) ecosystem; it inherits the upstream Aave V3 audit surface, runs multi-billion-USD TVL, and is governed through the Sky framework. 2026-12-07 re-review: core repository retains eight upstream Aave V3 reports plus ChainSecurity's Spark-specific review, and governance continues via facilitator review, SPK voting and Sky spell execution after August's Risk Council removal. DeFiLlama reports $2.62B TVL ($1.52B borrowed), almost entirely on Ethereum with $0.1M residual balances on the withdraw-only Gnosis deployment, down from $5.03B on November 7; no new incident established, sub-scores unchanged.",
  },
  "spark-savings": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 1, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Spark Savings wrappers inherit Sky governance, issuer-level rate setting, and Spark operational controls; the family includes distinct savings, lending and liquidity-layer mechanisms. 2026-12-07 re-review: Cantina and ChainSecurity reports cover Vaults V2 and sUSDS, and pinned Ethereum reads at block 26575251 confirm sUSDS totalAssets of $2.70B and stUSDS totalAssets of $141.6M. DeFiLlama reports $1.06B Spark Savings TVL across eight funded chains (led by Ethereum $602.0M, Arbitrum $325.6M and X Layer $118.5M); V1 sUSDC remains deprecated and stUSDS remains distinct risk capital; sub-scores unchanged.",
  },
  maple: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Maple is an institutional credit venue whose lender pools depend on delegate underwriting, borrower performance, and loan recovery mechanics. 2026-12-07 re-review: Maple's November shared-strategy release (backed by September Sherlock and October Cantina audits) is live, retaining delegate-controlled redemptions, discretionary impairment and Security Admin emergency bypasses alongside Governor timelocks. Pinned Ethereum reads at block 26575251 confirm syrupUSDC totalAssets of $598.7M and syrupUSDT totalAssets of $210.6M; DeFiLlama reports $1.52B TVL across Ethereum, Bitcoin and XRPL separately from $930.0M borrowed (down from $2.36B TVL on November 7); sub-scores unchanged.",
  },
  yearn: {
    scores: YEARN_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Yearn is a mature strategy-vault venue with long production history and repeated audits; vault strategy risk remains, but the reviewed stablecoin vault surface is operationally established. 2026-12-07 re-review: the security repository retains June 2026 V3.1 vault and TokenizedStrategy reports plus 6-of-9 ySafe and seven-day strategy-addition timelock documentation. Pinned Ethereum reads at block 26575256 confirm yvUSDC-1 holds $17.52M fully deployed across Sky, Cap Pawn Broker and infiniFi Flex strategies; DeFiLlama reports $128.9M TVL across seven chains (88.6% Ethereum); shared sub-scores unchanged.",
  },
  "yearn-finance": {
    scores: YEARN_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Yearn Finance maps to the same mature strategy-vault family as Yearn. 2026-12-07 re-review: the security repository retains June 2026 V3.1 vault and TokenizedStrategy reports and documented 6-of-9 ySafe / seven-day strategy-addition controls. DeFiLlama reports $128.9M TVL across seven chains (Ethereum $114.2M, Katana $11.0M, Base $2.0M); both venue aliases retain the shared sub-scores.",
  },
  morpho: {
    scores: MORPHO_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Morpho sources are reviewed as medium to align with Morpho Blue where vault and market parameters shift risk to market creators and allocators despite the audited immutable lending primitive. 2026-12-06 family re-review (see `morpho-blue`): Morpho Blue, MetaMorpho and Vault V2 audit catalogs, the 6-of-10 DAO Safe, and $8.18B parent TVL ($7.98B Morpho Blue) across 35 funded chains support unchanged shared sub-scores.",
  },
  "morpho-v1": {
    scores: MORPHO_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Morpho v1 belongs to the reviewed Morpho lending venue family and inherits curator, allocator, market-parameter, and integration risk broader than canonical DAO-governed money markets. 2026-12-06 family re-review (see `morpho-blue`): DeFiLlama reports $7.98B Morpho Blue TVL across 35 funded chains, and immutable core contracts plus per-vault curator controls retain the shared sub-scores.",
  },
  // Morpho Blue is the modern immutable lending primitive (January 2024) with a
  // multi-auditor trail and a TVL cohort that has since closed on Aave/Compound
  // scale. Medium venue risk reflects the immutable design limiting remediation
  // paths and the market-creator/allocator risk transfer.
  "morpho-blue": {
    scores: MORPHO_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Morpho Blue is an immutable singleton lending primitive launched in January 2024 with repeated audits; immutability narrows protocol governance but limits remediation, and vault/market risk shifts to curators and allocators. 2026-12-06 re-review: public repositories list 10 Morpho Blue, 7 MetaMorpho, and 18 Vault V2 reports through October 2026 adapters, and onchain reads confirm a 6-of-10 DAO Safe after MIP 133; per-vault roles and timelocks remain curator-configured. DeFiLlama reports $7.98B TVL across 46 listed chains (35 funded), with $8.18B parent TVL; shared sub-scores unchanged.",
  },
  pendle: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Pendle is a mature yield-tokenization venue with isolated markets and a long audit trail; reviewed stablecoin principal/yield markets are low venue risk when market and maturity data remain observable. 2026-12-07 re-review: the public V2 audit repository retains PT-looping, Market V7 and sPENDLE reviews alongside core V2 reports, with PPP voting via sPENDLE; DeFiLlama reports $713.8M TVL across 13 funded chains (Ethereum $535.1M, Monad $105.7M, Arbitrum $36.5M), down from $1.00B on November 7. No new incident established; sub-scores unchanged.",
  },
  beefy: {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 2, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Beefy is a multi-chain strategy-vault aggregator; reviewed yield rows inherit additional strategy, chain, bridge, and integration risk beyond canonical lending venues. 2026-12-07 re-review: the beefy-audits repository retains 12 product-specific wrapper, Zap, CLM and beS reports, and docs retain the 3-of-6 developer multisig with six-hour strategy timelock. DeFiLlama reports $66.29M TVL across 21 funded chains (Ethereum $30.23M, Base $10.51M, BNB $5.23M, Arbitrum $4.45M), down 31.7% from $97.07M on November 7 in line with broad market drawdown; no new protocol exploit established, sub-scores unchanged.",
  },
  // ── Phase 2 long-tail venues (yield v8.292, reviewed 2026-06-15) ──────────────
  // Uncollateralized / RWA credit (high tier — where `unknown`=0 was most wrong)
  clearpool: {
    scores: { audits: 3, centralization: 5, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Clearpool is uncollateralized institutional credit; upgradeable admin controls and direct lender default exposure place it in the high venue-risk tier. 2026-12-07 re-review: product-specific audit scopes and Dynamic utilization-dependent exit mechanics remain unchanged; planned XRPL institutional lending integrations were delayed in early December after validator amendment halts, with no direct Clearpool smart-contract exploit. DeFiLlama reports $14.14M TVL ($10.30M borrowed) across six funded chains led by Flare ($13.79M), down 21.4% from $17.98M on November 7; sub-scores and partial confidence unchanged.",
  },
  goldfinch: {
    scores: { audits: 2, centralization: 4, fundsManagement: 5, liquidity: 5, operational: 4 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Goldfinch is uncollateralized RWA credit in formal wind-down and maintenance mode with realized multi-million-dollar loan losses; strong historical audits do not offset offchain borrower-default exposure or multi-year legal recovery timelines. 2026-12-07 re-review: GIP-87 (passed June 23, 2026) halted new protocol development, wound down Goldfinch Prime, and transferred legacy loan-recovery claims to a U.S. restructuring trust; pinned Ethereum reads at block 26575383 confirm Council Safe 0xBEb2...81f is 6-of-12, and DeFiLlama reports $1.90M residual Ethereum TVL (-8.1%). Formal wind-down and multi-year legal recovery raise liquidity from 4 to 5 and operational from 3 to 4.",
  },
  "3jane-lending": {
    scores: { audits: 4, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "3Jane makes unsecured credit decisions against offchain financial evidence with legal recovery; anonymous multisig control and offchain underwriting retain substantial venue risk despite dedicated audits. 2026-12-07 re-review: official audits retain the May USD3/sUSD3 review and August/October Guardian LCC reports, with documented seven-day upgrade and 24-hour configuration timelocks. DeFiLlama protocol TVL is $106.6M on Ethereum while yields lists $105.8M USD3 (6.37% APY) and $7.5M sUSD3 (14.52% APY); no new protocol exploit established, sub-scores unchanged.",
  },
  centrifuge: {
    scores: { audits: 1, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Centrifuge's RWA tokenization exposes lenders to offchain asset performance and redemption/epoch gating. 2026-12-07 re-review: V3.3 retains July-September BurraSec and Sherlock reviews plus core formal verification, 48-hour Root escalation timelock and separate protocol/operations Safes. DeFiLlama protocol API still returns no standard TVL series, while DeFiLlama Yields lists 29 centrifuge-protocol pools summing to $715.1M (including the newly pinned $14.3M JTRSY deRWA pool on Ethereum); no new incident established, sub-scores unchanged.",
  },
  "flux-finance": {
    scores: { audits: 2, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Flux Finance is a Compound V2 fork lending against tokenized Treasuries; overcollateralized but admin-upgradeable with permissioned liquidations. 2026-12-07 re-review: pinned Ethereum reads at block 26575383 confirm Unitroller 0x95Af...3A51 is administered by Timelock 0x2c58...8d9c with an 86,400s (24-hour) delay under ONDO Governor 0x3365...465a, while OUSG liquidations remain permissioned. DeFiLlama reports steady $43.19M TVL ($34.91M borrowed) on Ethereum (-1.0% from $43.64M on November 7); no new incident established, sub-scores unchanged.",
  },
  cap: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Cap routes stablecoin reserves into restaking-backed institutional credit; reserve accounting includes operator principal rather than entirely liquid assets. 2026-12-07 re-review: public audits retain September's Octane upgrade review alongside Sherlock and Certora reports, and one-day timelocked multisig control coexists with direct risk powers and a 3-of-6 cancellation Safe. Pinned Ethereum reads at block 26575251 confirm stcUSD totalAssets of $49.88M; DeFiLlama reports $118.0M Ethereum TVL (including restaker collateral) and $36.7M borrowed, down from $183.1M TVL on November 7; no new incident established, sub-scores unchanged.",
  },
  avantis: {
    scores: { audits: 3, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Avantis, rebranded Veranta, is a Base perp-DEX LP vault where depositors backstop leveraged traders' PnL; upgradeable contracts and trusted keepers add control risk. 2026-12-07 re-review: Guardian's October 2026 Veranta V2 audit (four criticals resolved, four highs acknowledged) remains the latest published review, and DeFiLlama reports $11.28M TVL on Base (+6.0% from $10.64M on November 7). No new exploit or governance change established; sub-scores unchanged.",
  },
  // EVM money markets / CDPs
  "euler-v2": {
    scores: { audits: 1, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Euler v2 is a hardened modular relaunch with an extensive post-2023 security program and full V1 exploit recovery; low venue tier, though governance-agnostic vaults and contracted, Monad-concentrated TVL lift control and liquidity risk above pristine blue-chips. 2026-12-06 re-review: Euler retains 60+ engagements, Certora formal verification of V2 core and EulerEarn, Hypernative monitoring, and a $1.5M Cantina bounty. Current docs confirm governance-agnostic EVK vaults (allowing EOA or multisig governors without a protocol-enforced timelock), FactoryGovernor pause/upgrade powers on upgradeable factories, and April's sunset of DAO-managed markets; DeFiLlama reports $182.1M TVL across 14 funded chains, 75.4% ($137.4M) on Monad and $29.9M on Ethereum. Centralization and liquidity rise from 2 to 3.",
  },
  gearbox: {
    scores: { audits: 2, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Gearbox is a well-audited leverage/credit-account protocol; the leverage and curator-credit model lifts funds and liquidity risk above plain money markets. 2026-12-07 re-review: the security repository retains 30 audit files through 2025 V3.1, permissionless and account-migration ChainSecurity reviews, and curator docs retain at least a 24-hour timelock. DeFiLlama reports $14.28M TVL ($8.22M borrowed) across eight funded chains (87.6% Ethereum at $12.50M, Etherlink $1.40M), down 35.6% from $22.15M on November 7; no new exploit established, sub-scores unchanged.",
  },
  "curve-llamalend": {
    scores: { audits: 3, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Curve LlamaLend combines V1 and V2 lending markets with LLAMMA soft liquidations; complex accounting, collateral-specific oracle risk and impaired legacy markets constrain its venue scores. 2026-12-07 re-review: Curve's live LlamaLend V2 overview still warns that V2 audits remain in progress and unpublished, keeping audits at 3; DeFiLlama reports $83.5M TVL ($31.1M borrowed) across four chains, 99.2% on Ethereum ($82.8M), down from $96.1M on November 7. Legacy CRV-long withdrawal impairment persists; no new incident established, sub-scores unchanged.",
  },
  "fluid-lending": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Fluid's shared liquidity layer combines cross-module, collateral-oracle and withdrawal-limit risk. 2026-12-07 re-review: pinned Ethereum reads at block 26575254-26575256 confirm Timelock delay() of 86400s (one day) and Avocado Guardian at 6-of-12; audits retain EVM and Sui coverage while bounded Liquidity Layer exits and collateral-issuer dependencies remain. DeFiLlama reports $508.6M lending TVL ($452.1M borrowed) across six chains (Ethereum $330.4M, Arbitrum $125.6M, Plasma $20.7M), down from $618.5M on November 7; no new incident established, sub-scores unchanged.",
  },
  dolomite: {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Dolomite's audited lending core uses evolving modules; concentrated admin authority, emergency bypasses and correlated endogenous-collateral exposure place venue risk in the high tier. 2026-12-07 re-review: following late-November's >50% WLFI sell-off and brief USD1 dip to ~$0.94, Bitquery's on-chain investigation recorded ~$105M of lenders' USD1 stuck in Dolomite's pool on November 29 (over 99% owed by three borrowers including World Liberty Financial and AI Financial, with 87% of deposits in two Gate-attributed wallets) and $78M still stuck as of December 4 after $27.5M in World Liberty repayments were swept within a minute. DeFiLlama TVL fell 85% from $142.2M (November 7) to $20.7M ($90.0M borrowed) across five funded chains; realized concentrated-collateral stress and blocked exits lift fundsManagement and liquidity from 3 to 4 (tier medium to high).",
  },
  exactly: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Exactly is a multiply-audited fixed+variable-rate lender with timelocked governance; smaller scale and maturity-pool fragmentation keep it at low. 2026-12-07 re-review: the GitHub audit repository retains 34 reports across protocol, plugin and adapter scopes, and access-control docs retain the 24-hour timelock and 3-of-6 executor. DeFiLlama reports $9.53M TVL ($2.52M borrowed, 55 pools) across Base ($7.38M) and Optimism ($2.15M), down 21.9% from $12.20M on November 7; no new exploit established, sub-scores unchanged.",
  },
  "fraxlend-v2": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Fraxlend v2 uses isolated lending pairs; collateral and oracle selection plus pair utilization constrain liquidations and lender exits. 2026-12-07 re-review: the Frax audit index retains the 2022-2023 Trail of Bits Fraxlend reports without new lending-core exploits, and DeFiLlama (`fraxlend`) reports $14.49M TVL ($5.10M borrowed) across Ethereum ($14.02M), Fraxtal ($376.0K) and Arbitrum ($91.6K), down 29.9% from $20.68M on November 7; sub-scores unchanged.",
  },
  "aave-v4": {
    scores: { audits: 1, centralization: 3, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Aave v4 combines hub-and-spoke lending with DAO upgrades, delegated stewards and guardian emergency controls; its younger architecture retains operational risk. 2026-12-07 re-review: extensive formal verification, Trail of Bits/ChainSecurity reviews and Sherlock contest coverage remain published alongside active DAO risk-steward governance. DeFiLlama reports $851.1M TVL ($493.5M borrowed) across four chains (Ethereum $660.1M, Arc $136.1M, Avalanche $32.7M), up from $809.7M on November 7; no new V4 exploit established, sub-scores unchanged.",
  },
  "compound-v2": {
    scores: { audits: 1, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Compound v2 is a mature lending venue with two-day-timelock governance; its live legacy Ethereum deployment and older codebase retain operational risk. 2026-12-07 re-review: pinned Ethereum reads at block 26575383 confirm Comptroller 0x3d98...9Cd3B remains governed by Timelock 0x6d90...3925 with a 172,800s (48-hour) delay, and Trail of Bits/OpenZeppelin audits plus Certora verification remain intact. DeFiLlama reports $64.24M TVL ($8.88M borrowed) on Ethereum, down 32.6% from $95.28M on November 7 with high idle cash coverage; no new exploit established, sub-scores unchanged.",
  },
  "felix-cdp": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Felix is an audited Liquity-v2 fork on Hyperliquid; youth, single-chain concentration, contracted scale and HYPE/LST collateral with USDC oracle dependency place it at medium. 2026-12-07 re-review: issuer docs and Dedaub retain upgradeable contracts, a three-day upgrade timelock and admin-controlled temporary shutdown, with no exploit established. DeFiLlama CDP TVL contracted further to $13.3M on Hyperliquid L1 (versus $20.9M November 7 and $41.9M June 15), lifting liquidity from 3 to 4 while retaining the medium venue tier.",
  },
  frankencoin: {
    scores: { audits: 2, centralization: 1, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Frankencoin's immutable, oracle-free core and modular veto governance support its low venue tier; multi-day auctions retain volatile-collateral liquidation risk. 2026-12-07 re-review: ChainSecurity reviews (including July's FCS/FPS2 review), the unified >1% veto quorum, seven-day rate-change delays and CCIP bridge dependencies remain documented; DeFiLlama reports $51.6M Ethereum TVL versus $59.4M on November 7. No new incident established; sub-scores unchanged.",
  },
  // App-chain / non-EVM lenders
  "kamino-lend": {
    scores: { audits: 1, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Kamino is an audited Solana lender with formal verification; market-level oracle, curator and supplier concentrations remain material. 2026-12-07 re-review: lending audit coverage through v1.16/v1.17 and Certora formal verification plus documented 5-of-10 (24h delay) upgrade, 4-of-10 (12h) market-admin and 2-of-7 immediate emergency multisigs remain in place. DeFiLlama reports $1.01B TVL ($677.8M borrowed) on Solana versus $1.19B on November 7; no new incident established, sub-scores unchanged.",
  },
  justlend: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "JustLend is a mature Tron lender with a timelocked DAO; concentrated voting power and Tron/USDD ecosystem exposure temper but do not lift it above low. 2026-12-07 re-review: official docs retain the Supply/Borrow audit and 48-hour Governor Bravo timelock separately from V2. DeFiLlama reports $5.05B TVL ($142.7M borrowed) on Tron versus $6.58B on November 7; Elliptic and TRM Labs noted illicit Binance-exploit USDT routed through Tron DeFi including JustLend, an external AML/counterparty risk rather than a protocol contract exploit; sub-scores unchanged.",
  },
  "benqi-lending": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "BENQI is an established overcollateralized Avalanche lender; multisig upgrades and emergency controls remain residual risks within its low venue tier. 2026-12-07 re-review: Halborn lending coverage remains distinct from newer staking/sAVAX queue audits (including BailSec's November 2026 sAVAX work), and multisig upgrades and emergency pause powers remain documented. DeFiLlama reports $68.96M lending TVL ($27.11M borrowed) on Avalanche, down 31.0% from $99.91M on November 7 alongside broad market drawdown; no new lending exploit established, sub-scores unchanged.",
  },
  "aries-markets": {
    scores: { audits: 3, centralization: 5, fundsManagement: 3, liquidity: 5, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Aries Markets is an Aptos lending and margin venue; limited current admin disclosure and a tiny residual operating footprint keep venue risk high. 2026-12-07 re-review: issuer docs still link only the November 2022 OtterSec audit without current signer/timelock disclosures. DeFiLlama reports $51.5K TVL on Aptos (0 active yields pools), down 27.4% from $71.0K on November 7; no new protocol exploit established, existing high sub-scores and partial confidence unchanged.",
  },
  "scallop-lend": {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Scallop is an audited Sui money market with a bug bounty; limited admin disclosure, smaller single-chain liquidity and legacy-contract incident history constrain its venue scores. 2026-12-07 re-review: lending-core audits (Zellic, OtterSec, MoveBit, Asymptotic) remain intact and no new exploit occurred after the reimbursed April 2026 deprecated sSUI rewards-contract incident. DeFiLlama reports $6.32M TVL ($1.13M borrowed, 21 pools) on Sui, down 29.8% from $9.00M on November 7; sub-scores and partial confidence unchanged.",
  },
  "echelon-market": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Echelon is an overcollateralized Move lending venue with isolated markets and asset-specific oracle dependencies; listings and admin terms remain partly team-dependent or incompletely verified. 2026-12-07 re-review: nine scoped audit reports remain published and no new exploit followed the October 31 DNS compromise. DeFiLlama reports $3.07M TVL ($5.46M borrowed) across Aptos ($2.58M), Echelon Chain ($471.1K) and Move ($14.2K), down 43.4% from $5.42M on November 7; existing liquidity 4 and operational 4 scores already reflect the thin depth and DNS incident, so sub-scores and partial confidence are unchanged.",
  },
  "blend-pools-v2": {
    scores: { audits: 3, centralization: 2, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Blend V2 has immutable isolated Stellar lending pools, but its shared Comet backstop dependency was impaired; incumbent V2 and separately deployed V2.1 recovery pools require distinct operational treatment. 2026-12-07 re-review: live check of DeFiLlama's blend-pools-v2 yield adapter (last committed June 17, 2026) confirms it still reads incumbent V2 contracts (CAQQR5SW/CAJJZSG) rather than V2.1 recovery addresses (CCS4AZ5O/CBAKAZUE). DeFiLlama reports $105.14M Stellar TVL ($15.32M borrowed), down 12.0% from $119.46M on November 7; impaired incumbent mapping keeps existing medium sub-scores and partial confidence unchanged.",
  },
  "jupiter-lend": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Jupiter Lend is an overcollateralized Solana lender with a shared Earn, Borrow and Multiply liquidity layer, timelocked market-admin parameters and withdrawals constrained by utilization and dynamic ceilings. 2026-12-07 re-review: Certora/Code4rena core Lend and OtterSec/Neodyme Lend AMM audit coverage remain published; DeFiLlama reports $889.7M TVL and $804.6M borrowed on Solana versus $928.2M TVL on November 7. No new exploit or post-October 30 withdrawal crunch established; sub-scores unchanged.",
  },
  "hyperlend-pooled": {
    scores: { audits: 3, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "HyperLend is an overcollateralized HyperEVM lender with Aave-derived pooled markets, documented audit and monitoring programs, and concentrated single-chain exposure; live governance quorum and effective timelock delays remain incompletely verified. 2026-12-07 re-review: Pashov, Cantina, Ackee, Nethermind and CD Security audits plus Hypernative monitoring remain documented, with no new exploit in November-December 2026. DeFiLlama reports $233.55M TVL ($128.83M borrowed, 11 pools) on Hyperliquid L1, down 23.8% from $306.52M on November 7; sub-scores and partial confidence unchanged.",
  },
  curvance: {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Curvance is a Monad lender with isolated market accounting, independently reviewed lending contracts and scoped governance/emergency controls; collateral-issuer failures, single-chain liquidity and operational incident history remain material. 2026-12-07 re-review: six named audit reports and isolated market controls remain intact following the May 2026 Echo eBTC collateral incident, and DeFiLlama reports steady $128.61M TVL ($86.53M borrowed, 40 pools) on Monad (-5.0% from $135.39M on November 7). No new incident established; sub-scores and partial confidence unchanged.",
  },
  "sovryn-dex": {
    scores: { audits: 5, centralization: 3, fundsManagement: 4, liquidity: 5, operational: 5 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Sovryn combines Rootstock lending and AMM exposure with repeated exploit history, active emergency pauses and limited exit depth. 2026-12-07 re-review: following the October 31 lending/margin ($914K) and November 1 XUSD/WRBTC AMM ($539K) exploits, Bitocracy executed SIP-0097 on November 7 to gate AMM routers via AMMEmergencyHalt and pause 16 Zero proxies; no unpause SIP was established through December 7. DeFiLlama reports $3.51M TVL on Rootstock, down 38.9% from $5.74M on November 7; severe high sub-scores and partial confidence remain unchanged.",
  },
  // ── FU3 Wave 2 venues (yield v8.292, reviewed 2026-06-15) ──────────────────
  truefi: {
    scores: { audits: 3, centralization: 3, fundsManagement: 5, liquidity: 5, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "TrueFi's legacy uncollateralized credit pools retain borrower-default and repayment-dependent exit exposure during the transition to Brila. 2026-12-07 re-review: TFIP-42 (Timelock migration to 4-of-7 Safe) has had no new forum activity since May 12, 2026 and execution remains unconfirmed, while docs continue redirecting to Brila. DeFiLlama reports unchanged $21.7K Ethereum TVL against $7.67M legacy borrowed balances; existing high sub-scores and partial confidence remain unchanged.",
  },
  "radiant-v2": {
    scores: { audits: 5, centralization: 5, fundsManagement: 4, liquidity: 5, operational: 5 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Radiant Capital retains unresolved losses from its October 2024 exploit and formally ended active development in June 2026 in favor of minimal maintenance and recovery. 2026-12-07 re-review: borrowing and emissions remain sunsetted with maintenance-only position management; DeFiLlama reports $380.2K residual TVL ($183.7K borrowed, 0 active yields pools) across Arbitrum ($143.5K), Ethereum ($130.2K), Base ($65.7K) and BNB ($40.8K), down 24.3% from $502.0K on November 7. Existing severe high sub-scores remain unchanged.",
  },
  "wildcat-protocol": {
    scores: { audits: 3, centralization: 4, fundsManagement: 5, liquidity: 5, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Wildcat is undercollateralized credit with borrower-defined terms; borrower default and withdrawal restrictions dominate funds and liquidity risk. 2026-12-07 re-review: V2 Code4rena/alpeh_v audits and SphereX team-controlled transaction-filtering freeze paths remain unchanged, with no new borrower default or exploit established in November-December 2026. DeFiLlama reports $8.46M idle TVL (up from $2.65M) against $123.81M actively borrowed ($122.42M Ethereum, $1.39M Plasma — ~93.6% utilized); severe funds/liquidity risk keeps high sub-scores and partial confidence unchanged.",
  },
  "gains-network": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Gains Network gToken vaults backstop leveraged-trader PnL and use timelocked upgrades and epoch-based withdrawal queues. 2026-12-07 re-review: v10 docs retain the 10-hour emergency code/role timelock and Pashov trading-module reviews, with no new exploit in November-December 2026. DeFiLlama reports $5.58M TVL across five chains led by Arbitrum ($4.15M), Base ($774.9K) and Polygon ($591.8K), down 17.8% from $6.79M on November 7; sub-scores unchanged.",
  },
  "venus-core-pool": {
    scores: { audits: 3, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Venus Core Pool is a governed Compound-derived money market with realized bad debt from collateral-accounting and price-manipulation failures. 2026-12-07 re-review: March's THE donation/cap-bypass ~$2.15M bad debt remains historical context alongside 48h normal/6h fast governance routes and scoped September/October feature audits, with no new exploit established. DeFiLlama reports $757.8M TVL ($211.2M borrowed) across eight chains, 99.6% concentrated on BNB Chain ($755.0M) and below $1B (down from $1.08B on November 7), raising liquidity from 2 to 3 within the medium tier.",
  },
  "moonwell-lending": {
    scores: { audits: 4, centralization: 3, fundsManagement: 4, liquidity: 5, operational: 4 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Moonwell's Compound-derived core markets have repeated oracle/accounting failures and unresolved Base withdrawal impairment. 2026-12-07 re-review: following the August 27 MAMO donation/oracle exploit ($8.7M-$9.13M bad debt), Base core borrow caps remain halted and impaired markets (notably cbBTC and core Base reserves) still lack full repayment timelines. DeFiLlama reports $4.17M TVL across Base ($3.48M), Ethereum ($403.9K) and Optimism ($279.8K), down 50.9% from $8.48M on November 7, while $9.20M remains borrowed ($8.12M on Base, exceeding TVL by 2.3x); severe high sub-scores remain unchanged.",
  },
  "silo-v2": {
    scores: { audits: 3, centralization: 2, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Silo v2 is a legacy overcollateralized isolated-pair lending deployment superseded by Silo v3 (March 2026); permissionless market creation, immutable oracle exposure and shrinking residual liquidity constrain venue safety. 2026-12-07 re-review: DeFiLlama Hacks records the April 3, 2026 Arbitrum Silo V2 exploit ($359K) where an immutable stale wstUSR oracle and external-deposit share accounting drained the soUSDC market, and V2 TVL contracted 55.8% in 30 days to $2.42M across Sonic ($1.36M), Avalanche ($900.7K), Arbitrum ($129.5K vs $1.35M borrowed) and Ethereum ($30.7K vs $402.8K borrowed). The realized V2 oracle/accounting exploit and >50% TVL contraction raise audits from 2 to 3 and liquidity from 3 to 4.",
  },
  "sturdy-v2": {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Sturdy v2 combines isolated lending pairs with managed aggregation; external lender, allocation and privileged-control dependencies accompany tiny residual liquidity. 2026-12-07 re-review: V2 security index retains only 2023 Zellic, ChainSecurity and Spearbit reviews (with ChainSecurity excluding VaultV3/silo implementations), and no new exploit occurred. DeFiLlama reports $141.4K TVL ($36.0K borrowed, 0 active yields pools) across five chains led by Mode ($121.4K) and Ethereum ($13.4K), down 35.3% from $218.4K on November 7; existing liquidity 4 and partial confidence remain unchanged.",
  },
  vesper: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 2, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Vesper aggregates external yield strategies; pool governance, keepers and underlying protocol or vault exit constraints remain material dependencies. 2026-12-07 re-review: the v6 audit directory retains the September 2026 Quantstamp Concrete-strategy and October 2026 collaborative strategy reports, with no new Vesper exploit established. DeFiLlama reports $58.60M parent aggregate TVL across four chains (Ethereum $52.51M, Base $4.22M, Optimism $1.84M), down 35.0% from $90.15M on November 7 alongside broad market drawdown; sub-scores and partial confidence unchanged.",
  },
  "convex-finance": {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Convex stakes Curve/Frax LP positions and concentrates governance through its multisig; underlying pool and integration risk remains separate from contract immutability. 2026-12-07 re-review: pinned Ethereum reads at block 26575383 confirm the Convex Safe 0xa3C5...e2FB remains at 3-of-5 with fee, pool-manager and deposit-pause authority. DeFiLlama reports $322.17M TVL across four chains (98.3% Ethereum at $316.61M, Fraxtal $4.66M), down 36.3% from $505.89M on November 7 alongside broad Curve/ETH drawdown; no new Convex exploit established, sub-scores unchanged.",
  },
  liqwid: {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Liqwid's Cardano markets depend on thin onchain liquidity, oracle controls and team-operated transaction batching. 2026-12-07 re-review: V1/Agora audit scope and team batching/guardian dependencies remain unchanged, with no new exploit in November-December 2026. DeFiLlama reports $4.92M TVL ($8.33M borrowed, 17 pools) on Cardano, down 44.0% from $8.78M on November 7; existing liquidity 4 and medium sub-scores with partial confidence remain appropriate.",
  },
  "lista-lending": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Lista's Moolah lending markets use collateral-specific and curator-set controls, with separately documented credit-broker contracts. 2026-12-07 re-review: HashDit and Bailsec audits through October and November 2026 cover V3 markets, factories and OEV liquidators; vault timelocks remain curator-specific and no unsecured lending exposure is established in published lending sources. DeFiLlama reports $655.4M TVL ($258.5M borrowed) across BNB Chain ($640.3M), Ethereum ($11.4M) and Robinhood Chain ($3.6M), down from $914M on November 7; no new incident established, sub-scores unchanged.",
  },
  loopscale: {
    scores: { audits: 4, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 5 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Loopscale's Solana credit and vault infrastructure retains team-controlled upgrades and repeat collateral-pricing and vault-accounting risk after both the April 2025 ($5.8M) and November 5, 2026 attacks. 2026-12-07 re-review: on November 7 Loopscale lifted its 48-hour emergency pause and fully reopened deposits, withdrawals and loan management across all vaults (including USDC and SOL Genesis), reporting affected vaults made whole without depositor losses; no new incident occurred through December 7. DeFiLlama reports $54.12M Solana TVL ($28.28M borrowed), down 39.1% from $88.86M on November 7; restored withdrawal access lowers liquidity from 5 to 4 while repeat accounting failures keep audits/fundsManagement at 4 and operational at 5.",
  },
  "navi-lending": {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "NAVI is an overcollateralized Sui lender with independent Move audits and capability-controlled pause, reserve and risk parameters. 2026-12-07 re-review: MoveBit and Veridise audit coverage and OwnerCap controls remain intact with no protocol exploit recorded through December 2026. DeFiLlama reports $69.18M TVL ($43.96M borrowed, 28 pools) solely on Sui, down 45.1% from $126.07M on November 7; sub-$100M single-chain depth and elevated 63.5% borrow/TVL ratio raise liquidity from 2 to 3 while keeping NAVI in the low venue tier.",
  },
  "zest-v2": {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Zest V2 is a Stacks overcollateralized lending market with multisig control, single-chain liquidity and a prior V1 exploit. 2026-12-07 re-review: V2 Clarity Alliance/Greybeard audits, active Immunefi bounty, one-day proposal delay with urgent bypass and seven-day implementation timelock remain documented with no new exploit in November-December 2026. DeFiLlama reports $32.70M TVL ($15.08M borrowed, 7 pools) on Stacks, down 25.5% from $43.89M on November 7; sub-scores and partial confidence unchanged.",
  },
  resupply: {
    scores: { audits: 4, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Resupply's June 2025 oracle exploit and its use of other lending protocols' collateral receipts retain contract and composability risk after recovery. 2026-12-07 re-review: the official repository retains eight ChainSecurity, Electisec and yAudit reports covering core, inflation fixes, sreUSD and CurveLend operators, with no new exploit established in November-December 2026. DeFiLlama reports $33.48M TVL (14 pools) on Ethereum, down 30.4% from $48.08M on November 7 alongside broad market drawdown; sub-scores unchanged.",
  },
  termmax: {
    scores: { audits: 2, centralization: 2, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "TermMax uses fixed-term isolated markets, curator-managed vaults and documented 4-of-6 administrative control. 2026-12-07 re-review: ABDK and Cantina audit coverage and the one-day default vault timelock remain unchanged with no exploit established. DeFiLlama protocol TVL contracted 60.5% in 30 days to $270.9K across six chains (Berachain $96.2K, Ethereum $94.1K, BNB $60.0K) with $312.1K protocol borrowed, while DeFiLlama Yields shows $21.27M concentrated in a single 0%-APY Ethereum XAUT market alongside only $260K USDC (0% APY). Sustained sub-$300K protocol TVL and thin stablecoin lending depth raise liquidity from 3 to 4 with partial confidence retained.",
  },
  upshift: {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Upshift combines curator-directed DeFi and institutional-credit strategies with operator-reported NAV and queued redemptions. 2026-12-07 re-review: 11 audit reports through April 2026, 4-of-6 ProxyAdmin control, untimelocked upgrades and unrestricted owner emergencyWithdraw powers remain documented, with no new exploit established. DeFiLlama reports $517.96M TVL across 11 funded chains (Ethereum $332.48M, Stellar $87.24M, Flare $25.85M, Monad $25.70M), up 12.4% from $460.95M on November 7; control and counterparty risks keep high sub-scores unchanged.",
  },
  tectonic: {
    scores: { audits: 4, centralization: 3, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Tectonic is a Compound-derived Cronos lender whose August 30, 2026 TONIC collateral manipulation drained markets and prompted a network halt and state rollback. 2026-12-07 re-review: DeFiLlama Hacks records the August 30 donation attack ($124.47M gross pre-rollback outflows, with ~$8-9M bridged out before rollback), and no new incident occurred in November-December 2026. DeFiLlama reports $10.07M TVL on Cronos with minimal $59.8K active borrowing, down 44.7% from $18.22M on November 7; high post-incident sub-scores and partial confidence remain unchanged.",
  },
  "openeden-usdo": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "OpenEden USDO is a centrally issued Treasury-backed yield venue with offchain reserve dependency, issuer blocklisting and eligibility-gated primary redemptions. 2026-12-07 re-review: ChainSecurity USDO (September 2024) and Express (March 2025) audits, liquidity-bounded instant exits and up-to-two-business-day manual exits remain unchanged. Pinned Ethereum reads at block 26575251 confirm cUSDO totalAssets of $10.23M; DeFiLlama Yields lists $12.8M across three USDO pools ($12.6M Ethereum, 3.45% APY) while the protocol TVL API remains empty; no new incident established, sub-scores unchanged.",
  },
  // Venue reviews from the November 2026 coverage-audit queue.
  "sky-lending": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Sky Lending combines audited sDAI/sUSDS savings modules with stUSDS risk capital for SKY-backed borrowing; delayed SKY governance and repeated module reviews mitigate contract risk, while upgrades, appointed rate setters, governance slashing, endogenous-collateral bad debt and utilization-dependent exits keep the family medium. 2026-12-07 re-review: pinned Ethereum reads at block 26575251 confirm sUSDS totalAssets of $2.70B and stUSDS totalAssets of $141.6M; DeFiLlama reports $3.81B protocol TVL on Ethereum and $5.13B summed across 20 sky-lending yield pools. Live governance delay duration and role membership remain unverified onchain; sub-scores and partial confidence unchanged.",
  },
  "ethena": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Ethena USDe/sUSDe has repeated minting and staking audits and a $3M Immunefi bounty, while centralized hedge execution, OES/exchange counterparties, mixed DeFi/institutional/RWA backing and whitelisted direct redemptions keep ethena and ethena-usde in the medium tier. 2026-12-07 re-review: pinned Ethereum reads at block 26575251-26575256 confirm sUSDe totalAssets of $981.9M, cooldownDuration() currently 0s (still raisable by admin up to 90 days), and owner 0xe8dc0fab... as an 86400s (one-day) TimelockController rather than the undated docs' seven-day claim. DeFiLlama reports $4.62B ethena-usde TVL on Ethereum; offchain hedge/custody roles remain centralized and partially verified; sub-scores unchanged.",
  },
  "ondo-yield-assets": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Ondo combines audited RWA contracts with issuer-controlled minting, pricing, freezes and eligibility. 2026-12-07 re-review: issuer audit coverage and active Immunefi bounty remain intact with no exploit established, while OUSG offchain fund custody, USDY dual-entity issuance, capped instant exits and issuer controls remain unchanged. DeFiLlama Yields reports $2.41B across 11 USDY/OUSG pools (Ethereum USDY $1.27B, Stellar USDY $540.3M, Sei USDY $260.9M, XRPL OUSG $188.3M, Ethereum OUSG $122.1M); sub-scores and partial confidence unchanged.",
  },
  "ethena-usde": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Ethena USDe/sUSDe has repeated minting and staking audits and a $3M Immunefi bounty, while centralized hedge execution, OES/exchange counterparties, mixed DeFi/institutional/RWA backing and whitelisted direct redemptions keep ethena and ethena-usde in the medium tier. 2026-12-07 re-review: pinned Ethereum reads at block 26575251-26575256 confirm sUSDe totalAssets of $981.9M, cooldownDuration() currently 0s (still raisable by admin up to 90 days), and owner 0xe8dc0fab... as an 86400s TimelockController. DeFiLlama reports $4.62B ethena-usde TVL on Ethereum; sub-scores and partial confidence unchanged.",
  },
  "justlend-v1": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "JustLend V1 is the established Compound-V2-style jToken lending market governed through a documented 48-hour timelock; CertiK reviewed the lending code while pooled collateral, oracle dependencies and cash-dependent withdrawals remain. 2026-12-07 re-review: DeFiLlama reports $5.05B parent JustLend TVL ($142.7M borrowed) on Tron; Elliptic and TRM Labs noted illicit Binance-exploit USDT routed through Tron DeFi including JustLend, an external AML/counterparty risk rather than a protocol contract exploit. Live governance parameters were not re-read onchain; sub-scores and partial confidence unchanged.",
  },
  "usual-usd0": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Usual's active bUSD0 source locks RWA-backed USD0 until June 2028, with early par exit requiring a separate redemption-right token; repeated audits and 8-of-15 admin Safes support contract/control scoring while RWA custody, adjustable exit terms and the January 2025 redemption episode keep venue risk medium. 2026-12-07 re-review: DeFiLlama protocol TVL is $45.5M on Ethereum (down from $81.3M November 7) while the active Ethereum BUSD0 yield pool holds $472.5M at 5.30% APY; no new exploit established, live Safe signers not re-read onchain, sub-scores and partial confidence unchanged.",
  },
  "usd-ai": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "The active sUSDai vault earns from GPU-backed credit and idle USDai reserves; core audit coverage and the canonical 3-of-3 Safe with a 48-hour upgrade timelock mitigate contract/control risk while offchain escrow, physical collateral and cash-limited 30-day redemption cycles remain material. 2026-12-07 re-review: DeFiLlama reports $125.6M protocol TVL separately from $300.1M borrowed on Arbitrum, and the Arbitrum SUSDAI yield pool holds $399.3M at 7.11% APY; no new incident established, offchain GPU collateral and live Safe state not re-verified onchain, sub-scores and partial confidence unchanged.",
  },
  "invesco-ustb": {
    scores: { audits: 2, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "USTB is Invesco's short-duration Treasury fund on Superstate's upgradeable, permissioned token infrastructure; public ChainSecurity and Macro audits support technical assurance while centralized admin, offchain custody/NAV, liquidity-dependent USDC exits and 2026 manager/infrastructure changes retain medium venue risk. 2026-12-07 re-review: BNY custody, PwC financial audit relationship and Invesco management remain unchanged; DeFiLlama Yields lists $593.9M across Ethereum ($589.3M), Plume ($3.9M) and Solana ($0.7M) at 3.44% APY (up from $442.5M November 7), while protocol API TVL stays empty. No new incident established; sub-scores and partial confidence unchanged.",
  },
  "pareto-credit": {
    scores: { audits: 2, centralization: 3, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Pareto Credit lends directly to individual institutional borrowers through manager-operated credit vaults; repeated scoped audits and published governance roles mitigate contract/admin risk while borrower default exposure and epoch-based repayment govern principal recovery and exits. 2026-12-07 re-review: Immunefi bug bounty updated in November 2026 alongside prior Sherlock/scoped audits, with no credit default or exploit reported. DeFiLlama reports $0.60M idle TVL separately from $217.2M borrowed, and yields lists six pools totaling $179.4M led by Ethereum FalconX ($139.0M, 8.07% APY); live signer thresholds and borrower recovery terms remain unverified, sub-scores unchanged.",
  },
  "avant": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Avant is the local attribution key for the same avUSD/savUSD senior savings venue reviewed under avant-avusd; team-controlled minting, MPC custody, leveraged/private-credit strategies and separate unstaking/redemption waiting periods keep venue risk medium. 2026-12-07 re-review: DeFiLlama reports $105.5M parent avant-protocol TVL (Avalanche $83.8M, Ethereum $21.7M) and $80.7M avant-avusd TVL with a $60.1M Avalanche SAVUSD yield pool at 8.63% APY; no new incident established, live admin thresholds and buffer sufficiency remain unverified, sub-scores unchanged.",
  },
  "reservoir-protocol": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Reservoir allocates stablecoin reserves across governed external asset adapters and exposes savings holders to strategy, counterparty and available-PSM-liquidity risk. 2026-12-07 re-review: pinned Ethereum reads at block 26575251 confirm wsrUSD totalAssets of $93.05M; DeFiLlama reports $93.0M TVL across seven chains (Monad $72.9M, Pharos $20.1M) and yields lists $93.1M Ethereum WSRUSD and $0.6M SRUSD at 6.00% APY. No new incident established; live role holders, reserve composition and cross-chain audit coverage remain unverified, sub-scores and partial confidence unchanged.",
  },
  "avant-avusd": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Avant USD is an actively managed strategy venue with team-controlled minting and MPC custody; contract reviews and a junior buffer mitigate some exposure while leveraged arbitrage, external protocols, private liquidity deals and separate waiting periods keep venue risk medium. 2026-12-07 re-review: DeFiLlama reports $80.7M avant-avusd TVL on Avalanche (down from $109.0M November 7) and a $60.1M SAVUSD pool at 8.63% APY; no new incident established, live admin thresholds and buffer sufficiency remain unverified, sub-scores unchanged.",
  },
  "noon-capital": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Noon combines governed DeFi and off-chain reserve strategies, including private credit and leveraged yield; repeated audits and documented timelocks mitigate contract/control risk while seven-day unstaking, verified-user direct redemption and confidential private-credit liquidity leave material exit dependence. 2026-12-07 re-review: pinned Ethereum reads at block 26575251 confirm sUSN totalAssets of $35.33M; DeFiLlama reports $37.9M TVL across six chains (Ethereum $26.7M, Base $7.0M, Sui $2.1M); no new incident established, live controls and redemption capacity remain unverified, sub-scores unchanged.",
  },
  "zerobase-cedefi": {
    scores: { audits: 3, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "ZEROBASE uses custodial hedge-fund strategies with privileged vault fund movement and liquidity-dependent exits. 2026-12-07 re-review: published 2024 PeckShield/Salus vault audits remain unrenewed for current deployments, and DeFiLlama Hacks documents the December 12, 2025 BSC frontend compromise (~$250K drained via malicious token approvals across 270+ users, core contracts unaffected). DeFiLlama reports steady $59.26M TVL across seven chains led by BNB ($17.13M), Ethereum ($14.51M) and Base ($10.52M) (-1.9% from $60.44M on November 7); the documented frontend compromise and incomplete public incident chronology raise operational from 3 to 4 with partial confidence retained.",
  },
  "falcon-finance": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Falcon combines exchange and off-exchange trading with team-run custody and a KYC-gated seven-day redemption process; Pashov/Zellic audits are documented while token-holder governance remains pending and strategy/custody execution stays centralized. 2026-12-07 re-review: pinned Ethereum reads at block 26575251 confirm sUSDf totalAssets of $38.07M; DeFiLlama reports $1.30B protocol TVL on Ethereum (down from $1.66B November 7) and a $37.9M SUSDF yield pool at 3.16% APY. No new incident established; signer thresholds and custody segregation remain unverified, sub-scores unchanged.",
  },
  "yuzu-money": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Yuzu Alpha deploys stablecoin backing into leveraged curated strategies under team-managed Fordefi MPC controls; senior wrapper unstaking is liquid while underlying redemption is screened and delayed, and published Dedaub/Pashov reviews do not validate portfolio choices. 2026-12-07 re-review: DeFiLlama reports $41.7M protocol TVL across Plasma ($26.8M), Ethereum ($11.7M) and Monad ($3.1M), down from $63.1M on November 7, with a $17.0M Plasma SYZUSD pool at 8.33% APY. No new incident established; live MPC controls and V3 deployment parity remain unverified, sub-scores unchanged.",
  },
  "inverse-finance-firm": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "FiRM and sDOLA have independent audit coverage and segregated collateral custody; sDOLA principal is not lent out and unwraps permissionlessly to DOLA, while Governor Mills/working-group controls, zero-delay oracle switching and predecessor 2022 losses keep venue risk medium. 2026-12-07 re-review: DeFiLlama protocol TVL contracted by more than half from $31.7M (November 7) to $15.4M on Ethereum, with the sDOLA yield pool at $16.5M (5.70% APY) versus $20.1M previously; no new incident established, but thinner single-chain depth lifts liquidity from 2 to 3 within the medium tier.",
  },
  "bitwise-uscc": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Bitwise USCC combines Superstate's audited but centrally administered share-token infrastructure with Bitwise-managed crypto basis trades, staking and futures-venue exposure. 2026-12-07 re-review: Macro A-2/A-3 token and NAV-oracle audits, offchain custody/margin dependencies and T+1/T+2 redemptions remain unchanged. DeFiLlama Yields reports $41.69M across three on-chain pools (Plume Mainnet $23.83M, Ethereum $12.77M, Solana $5.09M, all 2.26% APY), down 42.8% from $72.88M on November 7 (excluding book-entry holdings); no new incident established, sub-scores and partial confidence unchanged.",
  },
  "liquity-v2": {
    scores: { audits: 2, centralization: 1, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Liquity V2 has immutable core contracts, multiple independent audits and formal verification; Stability Pool deposits absorb liquidated debt in exchange for ETH/LST collateral without contractual lock, retaining collateral-loss exposure after May 2025's patched redeployment. 2026-12-07 re-review: the November 18 ~$3.43M exploit affected K3 Capital's third-party sBOLD wrapper vault (unchecked swap approval), leaving immutable Liquity V2 core contracts unaffected; DeFiLlama reports $44.2M Ethereum TVL versus $87.2M on November 7. Existing liquidity and operational scores already reflect these risks; sub-scores unchanged.",
  },
  "crvusd": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "The published scrvUSD source uses a ChainSecurity-audited Yearn V3 vault holding idle crvUSD without lending deposited assets; borrower fees fund rewards and native Ethereum redemptions have no lock, while Curve governance controls fee distribution and crvUSD retains collateral/LLAMMA risk. 2026-12-07 re-review: DeFiLlama reports $38.0M crvUSD protocol TVL on Ethereum and $22.4M in the Ethereum SCRVUSD yield pool at 6.53% APY; no new incident established, current vault-role holders not re-read onchain, sub-scores and partial confidence unchanged.",
  },
  "yo-protocol": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "YO's EVM vaults have multiple independent audit scopes and V2 immutable adapters, allowlisted routes, timelocked approval limits and a 4-of-6 multisig with a 48-hour upgrade delay, while team-selected integrations, conditional unwind liquidity and the reimbursed January 2026 harvesting error ($3.7M) keep venue risk medium. 2026-12-07 re-review: audit catalog and V2 framework controls remain unchanged with no new exploit since January 2026; DeFiLlama reports $20.20M TVL across Ethereum ($12.27M), Base ($7.40M), Arbitrum ($509.3K) and Solana ($16.3K), down 38.9% from $33.08M on November 7. Sub-scores unchanged.",
  },
  "liquity-v1": {
    scores: { audits: 1, centralization: 1, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Liquity V1 has immutable contracts without admin keys, two Trail of Bits reviews and a Coinspect audit; Stability Pool depositors exchange LUSD for liquidated ETH with no lock unless liquidatable troves remain. 2026-12-07 re-review: V1 remains live alongside V2 with no sunset declared and no exploit established; DeFiLlama reports $98.7M Ethereum TVL versus $156.5M on November 7; sub-scores unchanged.",
  },
  "origin-dollar": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "OUSD routes USDC through Morpho on Ethereum, Base and Hyperliquid plus a Curve liquidity strategy under Yearn allocation and Origin limits; governance upgrades have a two-day timelock while two-signature guardians can rebalance and pause without delay, and redemptions take ten minutes to 24 hours. 2026-12-07 re-review: Sigma Prime (February 2026) and OpenZeppelin audits follow the November 2020 $7M exploit; DeFiLlama reports $5.34M Ethereum TVL versus $5.70M on November 7. No new incident established; cross-chain audit parity remains partial, sub-scores unchanged.",
  },
  // ── Wave 3B Packet Y4a: venues from the 2026-12-01 coverage-audit queue (reviewed 2026-12-06) ──
  tydro: {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Tydro is an Aave v3.7 fork deployed October 2025 as Ink's native lending market on Kraken's OP Stack L2. 2026-12-06 review: issuer docs list Zellic's August 2026 Multiply and Payload/Economic reviews and LlamaRisk's kBTC parameter review above the inherited Aave V3 audit set, while stating that a deployment's own configuration is not covered by base audits. Onchain reads at Ink block 63101293 confirm a PermissionedPayloadsController with a 172800s Level-1 execution delay (minimum bound 0), payloads manager and guardian held by the same 4-of-8 Safe, a 4-of-9 pause-only Guardian Safe and a 2-of-2 Risk Council; Chainlink is the single price-feed source. DeFiLlama reports $508.5M TVL, all on Ink, with $343.7M borrowed; withdrawals stay utilization-dependent and the fixed-rate launch market depends on one institutional collateral issuer.",
  },
  "hyperliquid-earn": {
    scores: { audits: 5, centralization: 5, fundsManagement: 3, liquidity: 2, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "Hyperliquid Earn is HyperCore-native USDC/USDT lending against HYPE (65% LTV) and BTC (50% LTV) collateral, live since September 18, 2026. 2026-12-06 review: the public audit page covers only the legacy bridge (Zellic) and Circle's contracts; the closed-source HyperCore lending and consensus code have no public audit. The live validator API lists 27 active validators with the five Hyper Foundation validators holding about 47.7% of stake, no automatic slashing is implemented, and the March 2025 JELLY incident shows the validator set force-settling positions and delisting a market within minutes. Supplied USDC earns borrower interest less a 10% protocol liquidation buffer and withdrawals are capped by available liquidity. DeFiLlama reports $1.42B Earn TVL with a $265.1M USDC pool at 2.54% APY; the May 2026 USDC aligned-quote migration adds issuer dependence.",
  },
  accountable: {
    scores: { audits: 2, centralization: 4, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "Accountable's YieldApp hosts ERC-7540 asynchronous borrower vaults: only Accountable-whitelisted vault managers deploy fixed-term, open-term, looping and yield-strategy loans to named borrowers, and the optional collateral SafetyModule is still under development. 2026-12-06 review: issuer docs list ABA (April 2025), two Cyfrin reviews with formal verification, Quantstamp (October 2025), a Cyfrin re-audit and NAV and deposit-gateway reviews; open-term redemptions are batched and processed by the borrower, and borrower default falls on lenders. Onchain reads at Ethereum block 26574475 confirm the Ethereum USDC loans 0x4c37… (Drakewell Fixed Rate, AccountableOpenTerm) and 0xCBbb… (Morini FXArbUSDTRY, AccountableYield) as upgradeable proxies over USDC vaults. DeFiLlama reports $284.1M borrowed, 79% on Monad, with $30.4M of Ethereum USDC pools at 8-14% APY; reserve proofs were not independently reproduced.",
  },
  "apyx-protocol": {
    scores: { audits: 2, centralization: 5, fundsManagement: 5, liquidity: 5, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "apyUSD is an upgradeable ERC-4626 vault over apxUSD whose exchange rate adds issuer-vested preferred-share dividends to the vault balance; apxUSD itself is backed mostly by Strategy (STRC) preferred equity held offchain and has no strict $1 peg. 2026-12-06 review: issuer docs list Halborn (June 2026), two Quantstamp, Certora and Zellic reports, but the vesting schedule and upgrades sit behind an issuer AccessManager. Onchain reads at Ethereum block 26574475 show 127.06M apxUSD assets over 86.41M apyUSD shares (1.4707 rate) and a 12.24% RateView APY; redemptions are asynchronous (about a 20-day cooldown, or 3 days with a 3.5% to 0.1% fee). The issuer reserve API returned HTTP 403 and the Accountable cache returned `res: \"err\"` at review time, so the retained 2026-07-18 collateral ratio of 0.8816 and the 2026-10-27 83.8% STRC concentration could not be renewed and current coverage is unverified.",
  },
  spiko: {
    scores: { audits: 2, centralization: 4, fundsManagement: 2, liquidity: 4, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "Spiko issues AMF-regulated tokenized money-market and overnight-swap funds (USTBL, EUTBL, SAFO families) whose shares transfer only between allowlisted wallets and whose NAV is published daily by the fund administrator. 2026-12-06 review: issuer docs list Trail of Bits (October 2023, EVM), Nethermind (Starknet, MultiATM), Pessimistic (ATMv2), Halborn (Stellar), Zenith (November 2025, EVM minter) and Adevar (June 2026, Solana minter) reviews. Onchain reads at Ethereum block 26574475 show USTBL totalSupply 79.35M and a Chainlink NAV of $1.105178 (round updated 22:18 UTC), a role-mask PermissionManager with a single ADMIN member, and externally owned allowlist and mint operators. Redemptions are ERC-1363 requests that Spiko executes and pays offchain, cancelable after 14 days pending. DeFiLlama reports $87.7M Ethereum USTBL at 3.47% APY.",
  },
  infinifi: {
    scores: { audits: 2, centralization: 3, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "infiniFi runs a fractional-reserve structure: iUSD deposits fund liquid Aave-style farms and illiquid private-credit or Pendle positions, locked-iUSD takes first loss, and residual losses reach iUSD and siUSD holders. 2026-12-06 review: issuer docs list Spearbit (April 2025) with five addenda through December 2025, a Cantina crowd audit, Certora formal verification and ongoing Three Sigma work, plus Hypernative monitoring and a Cantina bounty. Onchain reads at Ethereum block 26574475 confirm a 4-of-7 team Safe, 10800s short and 604800s long timelocks (the docs describe the short delay as one day), a GOVERNOR role split between a protocol claimer contract and the long timelock, an eight-member PAUSE role, and siUSD holding 47.10M iUSD over 42.64M shares. siUSD unstakes instantly to iUSD, but iUSD exits depend on the redemption queue, maturing illiquid assets or depegged AMM sales; offchain NAV inputs were not independently verified.",
  },
  "fluid-lite": {
    scores: { audits: 3, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "Fluid Lite USD is Instadapp's upgradeable ERC-4626 USDC vault whose share price is an internally accrued exchange rate (the greater of a 6.00% fixed rate and $3M per year over supply) that the owner can raise by up to 200 bps per reconciliation and cannot lower, rather than a mark-to-market strategy valuation. 2026-12-06 review: the Fluid audit index lists PeckShield, StateMind, MixBytes and Cantina reports for the core protocol and Immunefi lists Fluid Lite in scope, but no Lite-specific report is published and the strategy handler sits behind an upgradeable proxy. Onchain reads at Ethereum block 26574475 confirm a one-day FluidTimelockController owner, an Avocado secondary owner, a 5 bps withdrawal fee, unpaused withdrawals, a 1.0633 exchange rate, $29.49M total assets and only 642 USDC idle. DeFiLlama reports a $29.5M Ethereum USDC pool at 10.17% APY; the deployed strategy was not independently reviewed.",
  },
  lagoon: {
    scores: { audits: 2, centralization: 5, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "Lagoon is ERC-7540 asynchronous vault infrastructure where each curator-run vault has its own admin, curator, valuation provider and withdrawal processing, so the venue inherits every vault's operator controls. 2026-12-06 review: issuer docs list seven Nethermind reviews (v0.1.0 through v0.5.2), two Trail of Bits reviews (v0.5.0, v0.6.0) and a January 2026 low-level bug disclosure. Onchain reads at Ethereum block 26574475 show the four largest USDC vaults (Syntropia, Gami, Tulipa, Gami High Yield; $36.7M combined) all reporting `isTotalAssetsValid() == false`, i.e. expired valuations gating settlement, with Gami USDC administered by a 1-of-3 Safe and the other three admins being externally owned accounts; fee, pause and lifecycle powers sit with those admins. DeFiLlama lists 48 Lagoon pools across 17 chains; curator strategies and valuation methods were not reviewed per vault.",
  },
  frax: {
    scores: { audits: 2, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
    rationale:
      "The Frax venue covers sFRAX and sfrxUSD, whose Benchmark Yield Strategy rotates staked frxUSD across Ethena carry, Aave/Curve/Convex/Euler/Fraxlend AMOs and tokenized T-bill venues under DAO-approved allocations. 2026-12-06 review: the audit index lists repeated Trail of Bits, Certora, ChainSecurity (July 2025 sfrxUSD update) and Zellic (July 2025 frxUSD, October 2026 ecosystem) reports plus a 10%-of-exploit bounty. Onchain reads at Ethereum block 26574475 show sfrxUSD holding 31.32M frxUSD over 25.59M shares (1.224 rate), asset frxUSD, and a `timelockAddress()` that resolves to a 3-of-6 Gnosis Safe rather than a timelock; frxUSD issuance and collateral management are delegated to Frax Inc under FIP-432 with enshrined custodians. sfrxUSD redeems without lock or fees, but frxUSD redemption depends on custodian asset availability. DeFiLlama yields lists a $65.3M sFRAX pool and a $31.3M sfrxUSD pool at 4.9% APY, while the project TVL series reports $20.2M on Ethereum; allocator roles and custodian reserves were not re-verified.",
  },
  "aegis-yusd": {
    scores: { audits: 2, centralization: 5, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
    rationale:
      "Aegis YUSD is a KYC-gated stablecoin minted against USDC/USDT/DAI that is converted to Bitcoin and hedged with short coin-margined BTC perpetuals; sYUSD is the upgradeable ERC-4626 staking receipt. 2026-12-06 review: the issuer security page (updated December 2, 2026) lists Hacken (December 2024), Hashlock (June and July 2025), FailSafe (December 2025) and Sherlock (March 2026) audits, Copper and Fireblocks custody with ClearLoop, and a 3-of-5 admin Safe that owns the non-upgradeable token and minting contracts and can pause, re-fee, re-minter or upgrade sYUSD immediately while setting an operator-written YUSD price; only the admin handover waits three days. Onchain reads at Ethereum block 26574475 confirm the 3-of-5 Safe and sYUSD holding 11.57M YUSD over 10.86M shares with a 604800s cooldown. Redemptions are issuer-approved requests paid at the lowest of signed, Chainlink and Aegis oracle values. DeFiLlama reports $33.3M YUSD at 6.2% APY.",
  },
  // ── Wave 3B Packet Y4b: remaining coverage-audit venues (reviewed 2026-12-07) ──
  "circle-usyc": {
    scores: { audits: 4, centralization: 4, fundsManagement: 2, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "USYC is the onchain share of the Hashnote International Short Duration Yield Fund (Cayman, CIMA), issued by Circle International Bermuda under a BMA DABA license and backed by short-term Treasuries and reverse repo at the Marex prime broker. 2026-12-07 review: issuer docs state the ERC-20 is externally audited but publish no report, and none was located at the major firms. Onchain reads at Ethereum block 26574625 confirm UUPS proxies for the token and the USDC Teller whose owner-only upgradeToAndCall, the RolesAuthority and the NAV aggregator are all keypair wallets holding no code (Fireblocks MPC per docs) with no Safe or timelock; totalSupply is 27.89M and the oracle answered $1.145931 at round 567 (2026-12-04T13:35:23Z, business-day reporting), while the second oracle linked from the token-price page answers zero. Redemptions run 24/7 into USDC through the Teller subject to issuer liquidity limits, and fees are 10% of yield plus 4 bps subscription and 3 bps redemption. DeFiLlama lists a $31.96M Ethereum USYC pool at 3.30%.",
  },
  "fx-protocol": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "f(x) Protocol V2 mints fxUSD as a WBTC/wstETH CDP stablecoin and defends its peg through the FxUSDBasePool stability pool, which swaps fxUSD against USDC on Chainlink prices; fxSAVE is Concentrator's ERC-4626 receipt that auto-compounds wstETH/WBTC rewards from xPOSITION fees, reserve yield and Aave into more fxUSD and USDC. 2026-12-07 review: the audit index lists Secbit reviews from June 2023 through January 2026 (including fxSAVE and the StabilityPoolUSDCStrategy in March 2025), Trail of Bits (April and July 2024) and OpenZeppelin (August 2025 V2). Onchain reads at Ethereum block 26574625 confirm a 6-of-9 operational Safe, a 259200s timelock that owns the FxProxyAdmin behind the fxUSD, base pool, PoolManager, PegKeeper, fxSAVE and market proxies, and a 3-of-4 pause-only emergency Safe; docs exempt oracle-source updates from the timelock. fxSAVE holds 21.15M base-pool shares over 18.86M shares, exits are two-step with the instant route charging a fee, and the underlying yield depends on xPOSITION fees, reserve and Aave yield, FXN emissions and Curve peg defense. DeFiLlama lists the $22.06M stability pool under fx-protocol at 7.03%, while the $21.4M fxSAVE vault is listed separately under Concentrator (ee0b7069…).",
  },
  "vaneck-treasury-fund": {
    scores: { audits: 2, centralization: 4, fundsManagement: 2, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "VBILL is VanEck's BVI Professional Fund token (short-duration Treasuries and repo, State Street custodian, Securitize transfer agent) advised by Van Eck Absolute Return Advisers, distributed as a Securitize DSToken whose yield is paid as daily token distributions at a $1.00 NAV. 2026-12-07 review: the DSToken repository lists Halborn (October 2025) and Cyfrin (October 2025) v4 reviews plus 2026 Cyfrin reviews of investor locks, compliance, the global denylist and scaled UI amounts. Onchain reads at Ethereum block 26574625 confirm the UUPS DSToken is owned by an issuer wallet holding no code (immediate upgrade authority), totalSupply is 31.67M and the NAVLink oracle (owned by a 4-of-N Safe) answered $1.00 at 2026-12-06T14:19:59Z. Securitize terms lock transfers and redemptions for 72 hours after issuance, offer USDC smart-contract purchases only on the Ethereum share class, and settle fund redemptions daily subject to market or blockchain delays; RedStone is the designated NAV oracle and Aave Horizon accepts VBILL as collateral. DeFiLlama lists VBILL pools on Ethereum ($31.67M), BSC ($21.74M), Solana ($4.28M) and Avalanche ($0.71M) at 3.87%.",
  },
  current: {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Current Finance is a Sui lending protocol of isolated overcollateralized markets with flash-loan Multiply and Margin products, positioned as a capital market for tokenized yield. 2026-12-07 review: the audit index lists a Sherlock contest, Asymptotic lending, leverage and governance audits with formal verification and a continuous retainer, Movebit governance and FLP reviews and a Scalebit penetration test, and Zellic is listed as a full auditor. Docs describe per-second token-bucket and 24-hour sliding-window outflow limiters, supply and borrow caps, a single Pyth source with EMA-spot, staleness and confidence checks, and asymmetric authority: a Watcher (held by an off-chain monitoring bot) pauses immediately, a Param-Modifier waits a 24-hour timelock with a 12-hour window, and capabilities sit with an off-chain multisig. A checkpoint-pinned read (353176240) shows the MainMarket with 19 reserves and 54,584 obligations; the package upgrade authority and reserve cash were not readable with the public helper. DeFiLlama reports $37.06M TVL with $47.64M borrowed, and Sui USDC ($8.66M) and USDSUI ($4.48M) pools at 7.88% and 6.66%, mostly reward points.",
  },
  "openeden-tbill": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "TBILL is the token of OpenEden's BVI Registered Professional Fund holding short-dated US Treasuries managed and custodied by BNY, issued through an EIP-4626-derived vault to KYC-whitelisted investors. 2026-12-07 review: the docs list Verichains (March 2023) and Hacken (October 2023), and Hacken's November 2024 vault v2 review covers Ethereum, Arbitrum and Base with seven findings (two Medium) resolved, mitigated or accepted. Onchain reads at Ethereum block 26574625 confirm a UUPS token owned by an 86400s TimelockController whose proposers are 3-of-N and 4-of-N Safes, whose executor is the 4-of-N Safe and whose admin is renounced, a KYC Manager owned by a 3-of-N Safe, and a non-upgradeable price oracle that answered $1.16583059 at round 1245 (2026-12-04T00:09:11Z); totalSupply is 16.94M. Subscriptions are instant in USDC while redemptions depend on off-chain USD liquidity held at custodians, and NAV is published daily and monthly by the administrator with an EY controls review. DeFiLlama lists $19.75M on Ethereum and $11.44M on XRPL at 3.33%.",
  },
  "mystic-finance-lending": {
    scores: { audits: 2, centralization: 5, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Mystic deploys Morpho-based lending on Flare, Citrea and Plume; the Flare Core USDT0 vault is a Morpho VaultV2 that deposits USDT0 into one Morpho market through a MorphoMarketV1AdapterV2, so lenders carry Morpho market liquidity plus the vault owner's allocation control. 2026-12-07 review: the audit index inherits Morpho's core audits and lists Hacken for the sunsetted Plume permissioning and custodian integration and Kann Audits and Octane for the myPLUME liquid staking token; the Morpho REST API requires a key and the addresses page lists only Plume. Pinned Flare reads at block 76257640 show totalAssets of 10.18M USDT0 over 9.84M shares, a 10% performance fee, one adapter, and an owner and curator that are externally owned accounts holding no code; the curator is an allocator, no sentinel is set and timelock(bytes4) reverted for every tested selector. DeFiLlama reports $17.57M TVL ($12.24M on Flare) and a $10.17M COREUSDT0 pool at 6.94%, while a second `mystic-finance` adapter lists the same three Flare vaults as double-counted.",
  },
  gaib: {
    scores: { audits: 4, centralization: 5, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "sAID is GAIB's ERC-4626 share of an AI-infrastructure financing portfolio funded by AID, a stablecoin minted against USDC/USDT/DAI; its NAV is issuer-reported monthly and unstaking uses a loss-adjusted NAV, a 30-day cooldown and a FIFO queue paid from operator-managed liquidity. 2026-12-07 review: the only published audit of the AID and sAID contracts is Octane Security's 26 October 2025 automated analysis with team feedback (two Medium findings on the unenforced per-block mint cap and deny-list self-renounce plus one Informational, all resolved or acknowledged). Onchain reads at Ethereum block 26574625 show UUPS proxies with no admin slot whose DEFAULT_ADMIN_ROLE is held jointly by an externally owned deployer wallet and a 3-of-5 Safe, so a single key can upgrade both tokens; sAID holds 13.82M AID over 12.50M shares with a 2592000s cooldown and instant withdrawals disabled while it is positive. The repo's 2026-09-30 reserve review could not verify the Treasury/stablecoin split, and GAIB retains a 20% protocol fee on rewards. DeFiLlama lists a $13.76M SAID pool at 11.2%.",
  },
  autofinance: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "autoUSD is Tokemak/Auto Finance's ERC-4626 Autopool over USDC, deployed across Curve stablecoin LP destinations and revalued at least every 24 hours through safe (Chainlink/Redstone/Tellor) and spot (trial-swap) prices, with deposits valued at the higher and withdrawals at the lower bound. 2026-12-07 review: the audit index lists Hexens autoUSD (March 2025, findings including an unprotected initialize all fixed), Hexens Autopilot (May and July 2024), Certora's LMPStrategy formal verification, Halborn's 2023 Autopilot and pricing reviews and Sherlock and Hats contests. Onchain reads at Ethereum block 26574625 confirm a transparent proxy behind a ProxyAdmin owned by a 6-of-11 Safe and a SystemRegistry owned by a second 6-of-11 Safe, with permissions routed through an immutable AccessController and a SystemSecurity global pause; totalAssets are 2.53M USDC over 2.27M shares. Withdrawals carry no lockup but depend on destination unwinds and the asymmetric valuations. DeFiLlama reports $21.40M TVL ($18.19M Ethereum) and USDC pools of $2.53M on Ethereum, $2.68M on Base and $0.35M on Arbitrum at about 7-8%.",
  },
  save: {
    scores: { audits: 2, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Save (formerly Solend) is Solana's longest-running lending market, a fork of spl-token-lending with a main pool, isolated pools for riskier assets and permissionless pools; the audited queue row is its Solana DAI reserve. 2026-12-07 review: the audit page lists Kudelski (the published solend-audit-v1.0 report) with Neodyme and OSEC named in the risk docs, and a slot-pinned read (478383540) shows the program's upgrade authority revoked (last deploy slot 350,614,570), so those reports cover the live code and the docs' statement that the team holds the upgrade keypair is stale. Lending-market owners can still change reserve limits and parameters, and a Recovery Mode council may re-parameterize markets and force liquidations without penalty during turmoil; bad debt in the main pool has been covered from the insurance fund. Documented incidents are the June 2022 $108M whale loan crisis, the November 2022 $1.26M USDH oracle exploit and the FTX-collapse liquidations. DeFiLlama reports $51.37M TVL with $25.29M borrowed and a $7.98M DAI pool at 0% APY.",
  },
  "mellow-core": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Mellow Core Vaults are modular curator-run vault infrastructure (deposit/redeem queues, privileged oracle reports, verifiers, subvaults); Lido's earnUSD MetaVault allocates USDC/USDT across earnUSDc and earnUSDe subvaults running lending, structured, liquidity and leveraged strategies including CEX venues via Copper and Ceffu. 2026-12-07 review: Lido's audit page lists the Sherlock contest (July 2025), Nethermind core (September 2025) and deployment verification of 37 Ethereum contracts, incremental Nethermind reviews through April 2026 and MixBytes SyncRedeemQueue and migrator reviews through July 2026, with a Sherlock bug bounty. Lido's deployment page lists 5-of-8 Proxy Admin and Lazy Vault Admin, 3-of-8 Active Vault Admin and Oracle Updater, 3-of-6 and 3-of-7 curator, 3-of-5 Lido Pauser and 1-of-8 Mellow Pauser Safes; onchain reads at Ethereum block 26574625 confirm the Timelock Controller (getMinDelay == 0), the 5-of-8 proposer Safe, executor Safes at thresholds 3 and 1-of-8, and the threshold-5 Proxy Admin Safe acting directly on the earnUSD share, vault and oracle proxies (the other role Safes were not read onchain). Ordinary exits use a non-cancellable queue of about three days plus a rate-limited instant rail; earnUSD has 52.98M shares and DeFiLlama lists $55.37M at 5.45%.",
  },
  // ── Wave 4-YR Batch 1: newly surfaced PR #2598 venues (reviewed 2026-12-07) ──
  concentrator: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
    rationale:
      "Concentrator is AladdinDAO's auto-compounding yield-aggregator suite over Curve, Convex, StakeDAO and f(x) Protocol positions, including the fxSAVE ERC-4626 vault over FxUSDBasePool. 2026-12-07 review: the aladdin-v3-contracts repository lists 51 audit reports (PeckShield, SECBIT, Supremacy, Trail of Bits) covering Concentrator V1/V3, Harvester, aCRV/aFXS/aCVX/asdCRV/asdPENDLE, fxSAVE and StabilityPoolUSDCStrategy (March 2025) and StakeDAO migration (June 2026), alongside an active security bounty. Pinned Ethereum reads at block 26575236 confirm Concentrator ProxyAdmin 0x12b13264... (EIP-1967 admin of AladdinCRV) is owned directly by 6-of-9 Safe 0xa0fb1b11... without a timelock, whereas fxSAVE sits behind FxProxyAdmin (owned by the 3-day Timelock and 6-of-9 f(x) operational Safe). DeFiLlama reports $24.56M Ethereum TVL across five pools, 87% concentrated in the $21.40M FXSAVE pool (7.35% APY), where exits use a two-step cooldown or fee-bearing instant route.",
  },
  "flying-tulip-ftusd": {
    scores: { audits: 3, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Flying Tulip ftUSD is a staged delta-neutral and lending-wrapper stablecoin whose optional staking receipt sftUSD (EpochRewardsVault) pays open-market-purchased FT rewards. 2026-12-07 review: Flying Tulip's hidden audits doc still lists audit firms as TBA, while Sherlock ran a launch contest and operates an up-to-$1M bug bounty (Program #248) covering ftUSD and sftUSD without public implementation PDFs linked in official docs. Pinned Ethereum reads at block 26575239 confirm FtUSD (3.07M supply), FtUSDCore, MintAndRedeem and EpochRewardsVault (1.41M ftUSD totalAssets) are UUPS proxies owned directly by 3-of-5 team Governance Safe 0x1118e1c0..., bypassing the 259200s Timelock 0x3518DB98...; Configurator and Strategy Manager are also 3-of-5 team Safes. CircuitBreakerV2 queues large outflows for ~6 hours; DeFiLlama reports $3.96M ftUSD TVL across Ethereum, Sonic and BSC, with Ethereum ($1.41M, 8.76% reward APY) and Sonic ($0.76M, 10.06%) sftUSD pools; audit-to-deployment parity stays partial.",
  },
  "midas-rwa": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "Midas RWA tokenizes institutional fixed-income, Treasury and private-credit strategies (including Fasanara-managed mF-ONE, mGLOBAL and mGLO) into yield-bearing ERC-20 mTokens priced by administrator-fed NAV oracles. 2026-12-07 review: public security records list Certora (August-September 2026), Sherlock contests (2024-2025), Halborn Solana (May 2025), Hacken (2024) and module reviews through July 2026 plus an up-to-$500K Sherlock/Cantina bounty, though docs.midas.app itself returned a Cloudflare challenge at review time. Pinned reads at Ethereum block 26575236 (mF-ONE 58.35M, mGLOBAL 49.13M) and Base block 67093951 (mGLO 102.04M) confirm TransparentUpgradeableProxies behind ProxyAdmin 0xbf25b58c... owned by 172800s (48-hour) TimelockControllers, while centralized RBAC roles retain mint/burn, pause, greenlist and custom NAV feed powers. DeFiLlama protocol TVL is empty, while Yields lists 30 pools led by Base mGLO ($103.8M), Robinhood Chain mGLO ($88.0M), Ethereum mF-ONE ($66.6M) and mGLOBAL ($50.8M); offchain credit underwriting and NAV signers keep confidence partial.",
  },
  onre: {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
    rationale:
      "OnRe issues ONyc, a tokenized collateralized P&C reinsurance share backed by Bermuda/Cayman regulated reinsurance trusts whose yield and principal reflect offchain underwriting, claims and monthly unaudited Apex AUP NAV reports. 2026-12-07 review: official audit docs list seven smart-contract reviews across Quantstamp (April 2025 through September 2026 EVM), Ackee (November 2025) and OtterSec (August 2026), HT Digital FY25/FY26 statutory financial audits and a $100K Immunefi bounty. Pinned Solana reads at slot 478411538 confirm ONyc mint 5Y8NV33V... (237.48M supply) has PDA mint authority, freeze authority 45Ynzauh... (documented 3-of-6 Squads vault controlling offers, NAV/APY, fees and redemption vault withdrawals), and program upgrade authority Fvmhydbp... (documented 4-of-8 Squads vault with a 6-hour timelock), plus a 1-of-2 kill switch; Ethereum block 26575236 confirms 3-of-5 Boss Safe 0xbD590530.... Primary onchain USDG redemptions require AML onboarding, apply dynamic NAV fee/slippage adjustments and depend on redemption-vault liquidity; DeFiLlama lists a $249.9M Solana ONyc pool at 11.02% APY, while Squads thresholds and offchain collateral trusts remain unverified onchain.",
  },
} satisfies Record<string, YieldRiskConfigEntry>;

export type YieldRiskConfigProtocol = keyof typeof YIELD_RISK_CONFIG;

export const YIELD_RISK_CONFIG_PROTOCOLS = Object.keys(
  YIELD_RISK_CONFIG,
) as readonly YieldRiskConfigProtocol[];

const YIELD_RISK_CONFIG_PROTOCOL_ALIASES: Record<string, YieldRiskConfigProtocol> = {
  aave: "aave-v3",
  compound: "compound-v3",
  spark: "sparklend",
  "spark-lend": "sparklend",
  // Phase 2 venue slug variants → canonical reviewed key
  "clearpool-lending": "clearpool",
  sovryn: "sovryn-dex",
  fraxlend: "fraxlend-v2",
  // A8: DeFiLlama project slugs that name an already-reviewed venue, so the
  // auto-discovery `pool.project` slot resolves a tier instead of staying unknown.
  "pendle-v2": "pendle",
  sdai: "spark-savings",
  "centrifuge-protocol": "centrifuge",
};

/**
 * Venue protocol of every tracked variant child, keyed by the child's stablecoin
 * id (A8). Wrapper children publish their own `onchain:<childId>` /
 * `linked-variant:<childId>:...` rows, whose source keys carry no venue, so the
 * child id is the only stable identifier for the vault that generates the yield.
 *
 * Values are venue protocol slugs, not necessarily reviewed keys: a reviewed
 * slug resolves a venue-risk tier, an unreviewed one keeps the tier `unknown`
 * and is surfaced by the coverage-audit venue queue (A10) for review — never
 * backfill a guessed tier here.
 */
export const YIELD_VARIANT_CHILD_VENUE_PROTOCOLS: Readonly<Record<string, string>> = {
  // October 2026 addition wave: exact vault identities and lender adapters
  // reviewed in shared/data/coverage-dispositions/dependency-target-dispositions.ts.
  // The curator/brand is not the lending venue (including Pendle and Sky vaults).
  "senpyusdmain-sentora": "morpho-blue",
  "senpyusdprimev2-sentora": "morpho-blue",
  "senrlusdv2-sentora": "morpho-blue",
  "senpathusd-sentora": "morpho-blue",
  "senpyusdpst-sentora": "morpho-blue",
  "senpyusdmwin-sentora": "morpho-blue",
  "sxsrlusd-sentora": "morpho-blue",
  "krusdc-keyrock": "morpho-blue",
  "arcusdc-galaxy": "morpho-blue",
  "armusdcs-wintermute": "morpho-blue",
  "pendleusdc-pendle": "morpho-blue",
  "skymoneyusdsflagship-sky": "morpho-blue",
  "skymoneyusdtsavings-sky": "morpho-blue",
  "sirloinusdc-steakhouse": "morpho-blue",
  "steakusdg-steakhouse": "morpho-blue",
  "steakeurcv-steakhouse": "morpho-blue",
  "kpkusdcyield-kpk": "morpho-blue",
  "kpkusdcprime-kpk": "morpho-blue",
  "gusdcq-galaxy": "morpho-blue",
  "gusdtq-galaxy": "morpho-blue",
  "gtusdtp-gauntlet": "morpho-blue",
  "steakcusdc-steakhouse": "morpho-blue",
  "bbqusdc-steakhouse-v2": "morpho-blue",
  "cscbusdc-clearstar": "morpho-blue",
  "ethenausdc-steakhouse": "morpho-blue",
  "steakusdc-steakhouse-base": "morpho-blue",
  "gpyusdse-galaxy": "morpho-blue",
  "hyperusdca-hyperithm": "morpho-blue",
  "sparkusdc-spark": "morpho-blue",
  "sparkusdtbc-spark": "morpho-blue",
  "syrupusdg-maple": "maple",
  "bbqusdc-steakhouse": "morpho-blue",
  "gtusdc-gauntlet": "morpho-blue",
  "gtusdcp-gauntlet": "morpho-blue",
  "sdai-sky": "spark-savings",
  "sgho-aave": "aave-v3",
  "steakusdc-steakhouse": "morpho-blue",
  "steakusdt-steakhouse": "morpho-blue",
  "stkgho-umbrella-aave": "aave-v3",
  "susdc-spark": "spark-savings",
  "susdt-spark": "spark-savings",
  "syrupusdc-maple": "maple",
  "syrupusdt-maple": "maple",
  "ybold-yearn": "yearn",
  "yvusdc-yearn": "yearn",
  // Children whose wrapper venue is reviewed but was unpublished (A8): the Sky
  // savings-rate stack (sUSDS/stUSDS carry the reviewed Sky/Spark savings-rate
  // surface, same as the sDAI/Spark entries above), Cap's staked cUSD, and
  // Curve's crvUSD savings wrapper (crvUSD borrower interest = LlamaLend).
  "stusds-sky": "spark-savings",
  "susds-sky": "spark-savings",
  "stcusd-cap": "cap",
  "scrvusd-curve": "curve-llamalend",
  // Issuer-wrapper identities resolve against the independent venue reviews
  // above; protocols without a review retain an unknown tier.
  "savusd-avant": "avant",
  "sfrxusd-frax": "frax",
  "sfrax-frax": "frax",
  "susn-noon": "noon-capital",
  "susde-ethena": "ethena",
  "wsrusd-reservoir": "reservoir-protocol",
  // Wave 3B Tier-1 onchain readers whose venues have independent reviews above.
  "aa-falconx-mev-capital": "pareto-credit",
  "syusd-aegis": "aegis-yusd",
  "autousd-auto-finance": "autofinance",
  "cusdo-openeden": "openeden-usdo",
  "fxsave-f-x-protocol": "fx-protocol",
  "siusd-infinifi": "infinifi",
  "fliteusd-fluid": "fluid-lite",
};

function isYieldRiskConfigProtocol(value: string): value is YieldRiskConfigProtocol {
  return Object.prototype.hasOwnProperty.call(YIELD_RISK_CONFIG, value);
}

function normalizeYieldRiskConfigProtocol(venueProtocol: string | null | undefined): YieldRiskConfigProtocol | null {
  if (typeof venueProtocol !== "string") return null;
  const normalized = venueProtocol.trim().toLowerCase();
  if (!normalized) return null;
  if (isYieldRiskConfigProtocol(normalized)) return normalized;
  return YIELD_RISK_CONFIG_PROTOCOL_ALIASES[normalized] ?? null;
}

export function resolveReviewedYieldRiskConfig(venueProtocol: string | null | undefined): YieldRiskConfigEntry | null {
  const protocol = normalizeYieldRiskConfigProtocol(venueProtocol);
  return protocol == null ? null : YIELD_RISK_CONFIG[protocol];
}

/**
 * Reviewer-set cross-venue dependency concentration, keyed by stablecoin id
 * (yield v8.292). Captures the risk that per-venue tiering structurally misses —
 * e.g. a vault whose strategy legs all sit behind one governance ecosystem, the
 * single risk Yearn's own yvUSDC report flags as dominant. Not auto-derived:
 * only set where the concentration is documented, so missing entries stay
 * neutral. See the source-risk section of `docs/yield-intelligence.md`.
 */
export const YIELD_DEPENDENCY_CONCENTRATION: Record<string, YieldDependencyConcentration> = {
  // The former near-total Sky allocation has diversified; retain its identity
  // as the largest ecosystem without a concentration penalty.
  "yvusdc-yearn": {
    ecosystem: "Sky",
    severity: "low",
    note: "Sky remains the largest funded ecosystem without regaining the former near-total dominance. 2026-12-07 re-review: pinned Ethereum reads at block 26575256-26575260 and Yearn Kong GraphQL confirm $17.52M fully deployed (totalIdle 0) split 53.9% Sky (USDC to yvUSDS-1 Depositor, $9.44M, in default queue), 34.7% Cap (stcUSD/USDC Pawn Broker Market, $6.09M, outside default queue) and 11.4% infiniFi (Flex siUSD/USDC Lender, $1.99M, outside default queue); severity remains low.",
    reviewedAt: "2026-12-07",
  },
  // Informational (severity low = no added penalty): single-curator MetaMorpho
  // vaults whose apparent market-level diversification is bounded by one curator +
  // the Morpho protocol. Morpho protocol risk is already priced by the medium
  // venue tier, so this surfaces the curator coupling without double-counting.
  "gtusdc-gauntlet": {
    ecosystem: "Morpho (Gauntlet)",
    severity: "low",
    note: "All exposure is Morpho Blue lending markets allocated by a single curator (Gauntlet); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Gauntlet curation (curator AUM $816.5M), Ethereum MetaMorpho V1 deposits of $15.12M (100% withdrawable at block 26572434) with a 7-day timelock, split 55.0% WBTC, 17.8% cbBTC, 16.3% wstETH, and 10.9% WETH across seven USDC markets.",
    reviewedAt: "2026-12-06",
  },
  "gtusdcp-gauntlet": {
    ecosystem: "Morpho (Gauntlet)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by a single curator (Gauntlet); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Gauntlet curation (curator AUM $816.5M) on the tracked Ethereum Vault V2 ($73.61M deposits, $32.07M liquidity, 7-day adapter/gate timelock), allocated 100% via MorphoMarketV1 across seven USDC markets (52.8% WBTC, 25.3% wstETH, 12.6% cbBTC, 9.3% WETH); separate non-fungible Base deployments are heavier in cbBTC.",
    reviewedAt: "2026-12-06",
  },
  "steakusdc-steakhouse": {
    ecosystem: "Morpho (Steakhouse)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by a single curator (Steakhouse); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Steakhouse Financial curation (curator AUM $1.99B) on Ethereum Vault V2 ($88.57M deposits, $43.71M liquidity, 7-day adapter/gate timelock), allocated 100% via MorphoMarketV1 across nine USDC markets (54.3% cbBTC, 28.8% WBTC, 8.3% wstETH, 5.8% weETH, 2.8% WETH).",
    reviewedAt: "2026-12-06",
  },
  "bbqusdc-steakhouse": {
    ecosystem: "Morpho (Steakhouse Smokehouse)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by Steakhouse's Smokehouse curator line; apparent market diversification is bounded by one curator. The higher-risk collateral mix is carried in stablecoin reserve metadata while Morpho protocol risk is already priced by the venue tier. 2026-12-06 re-review: Morpho API confirms Steakhouse curation on Ethereum MetaMorpho V1 ($9.79M deposits, $8.08M withdrawable at block 26572434, 3-day timelock), allocated across three credit/RWA collateral families without single-issuer dominance: 35.0% Re Protocol (PT-reUSD and reUSD), 33.0% mF-ONE, and 32.0% FalconX-linked markets (wFalconX and AA_FalconXUSDC).",
    reviewedAt: "2026-12-06",
  },
  "steakusdt-steakhouse": {
    ecosystem: "Morpho (Steakhouse)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by a single curator (Steakhouse); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Steakhouse Financial curation (curator AUM $1.99B) on Ethereum Vault V2 ($58.83M deposits, $12.78M liquidity, 7-day adapter/gate timelock), allocated 100% via MorphoMarketV1 across eight USDT markets (45.8% wstETH, 24.2% weETH, 14.6% WBTC, 14.4% cbBTC, 1.0% XAUt).",
    reviewedAt: "2026-12-06",
  },
  // Maple-managed delegate/strategy concentration is already priced by the venue
  // score; keep it informational rather than charging the same exposure twice.
  "syrupusdc-maple": {
    ecosystem: "Maple (Pool Delegate)",
    severity: "low",
    note: "syrupUSDC depends on Maple-managed delegates for underwriting, allocations and redemption processing; the medium maple venue tier already prices that control. 2026-12-07 re-review: pinned Ethereum read at block 26575251 confirms syrupUSDC totalAssets of $598.7M under Maple's shared-strategy framework (Pool Delegates, Strategy Delegates and Operational Admin retaining discretionary impairment and redemption processing). Concentration remains informational without an added penalty.",
    reviewedAt: "2026-12-07",
  },
  "syrupusdt-maple": {
    ecosystem: "Maple (Pool Delegate)",
    severity: "low",
    note: "syrupUSDT shares Maple-managed delegate, underwriting and redemption infrastructure with syrupUSDC; the medium maple venue tier already prices that control. 2026-12-07 re-review: pinned Ethereum read at block 26575251 confirms syrupUSDT totalAssets of $210.6M under Maple's shared-strategy delegate and redemption architecture. Separate loan books do not diversify Maple's operational control; concentration remains informational without an added penalty.",
    reviewedAt: "2026-12-07",
  },
};

export function resolveDependencyConcentration(
  stablecoinId: string | null | undefined,
): YieldDependencyConcentration | null {
  if (typeof stablecoinId !== "string") return null;
  return YIELD_DEPENDENCY_CONCENTRATION[stablecoinId] ?? null;
}

/** Quarterly review bound for venue-risk and dependency-concentration evidence (yield v8.292). */
export const VENUE_RISK_SCORE_MAX_AGE_DAYS = 90;

export interface StaleVenueRiskScore<K extends string = string> {
  protocol: K;
  reviewedAt: string;
  ageDays: number;
  confidence: YieldRiskConfigEntry["confidence"];
}

/** Minimal reviewed-entry shape the staleness calculation reads. */
export interface ReviewedVenueRiskEntry {
  reviewedAt: string;
  confidence?: YieldRiskConfigEntry["confidence"];
}

/**
 * Pure staleness calculation over explicitly supplied entries: ages each
 * `reviewedAt` (a `YYYY-MM-DD` date parsed as UTC midnight) against `nowMs` and
 * returns the entries strictly older than `maxAgeDays`, most-stale first.
 * Unparseable dates are skipped.
 */
export function findStaleVenueRiskScoresByEntries<K extends string>(
  entries: Readonly<Record<K, ReviewedVenueRiskEntry>>,
  nowMs: number,
  maxAgeDays: number = VENUE_RISK_SCORE_MAX_AGE_DAYS,
): StaleVenueRiskScore<K>[] {
  const stale: StaleVenueRiskScore<K>[] = [];
  for (const protocol of Object.keys(entries) as K[]) {
    const entry = entries[protocol];
    const reviewedMs = Date.parse(`${entry.reviewedAt}T00:00:00Z`);
    if (!Number.isFinite(reviewedMs)) continue;
    const ageDays = Math.floor((nowMs - reviewedMs) / 86_400_000);
    if (ageDays > maxAgeDays) {
      stale.push({ protocol, reviewedAt: entry.reviewedAt, ageDays, confidence: entry.confidence });
    }
  }
  return stale.sort((a, b) => b.ageDays - a.ageDays);
}

/**
 * Venue-risk and dependency-concentration scores encode point-in-time facts
 * (audit counts, governance events, TVL) and rot. Returns entries whose
 * `reviewedAt` is older than `maxAgeDays` so the monthly yield-coverage audit
 * can queue them for quarterly re-verification.
 */
export function findStaleVenueRiskScores(
  nowMs: number,
  maxAgeDays: number = VENUE_RISK_SCORE_MAX_AGE_DAYS,
): StaleVenueRiskScore[] {
  return [
    ...findStaleVenueRiskScoresByEntries(YIELD_RISK_CONFIG, nowMs, maxAgeDays),
    ...findStaleVenueRiskScoresByEntries(YIELD_DEPENDENCY_CONCENTRATION, nowMs, maxAgeDays),
  ].sort((a, b) => b.ageDays - a.ageDays);
}
