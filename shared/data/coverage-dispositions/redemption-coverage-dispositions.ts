import type { RedemptionRouteFamily } from "@shared/types/redemption";

export const REDEMPTION_COVERAGE_DISPOSITIONS = ["add", "defer", "hard-reject", "needs-research"] as const;
export type RedemptionCoverageDisposition = (typeof REDEMPTION_COVERAGE_DISPOSITIONS)[number];

export const REDEMPTION_COVERAGE_REASON_CODES = [
  "borrower-repay-only",
  "capacity-unpublished",
  "documentation-insufficient",
  "holder-route-confirmed",
  "issuer-terms-missing",
  "no-holder-route",
  "pegkeeper-only",
  "route-status-unverified",
  "secondary-market-only",
] as const;
export type RedemptionCoverageReasonCode = (typeof REDEMPTION_COVERAGE_REASON_CODES)[number];

export interface ReviewedRedemptionCoverageDisposition {
  id: string;
  disposition: RedemptionCoverageDisposition;
  reasonCode: RedemptionCoverageReasonCode;
  blocker: string;
  rationale: string;
  evidenceNeeded: string;
  evidenceUrls: readonly string[];
  reviewer: string;
  reviewedDate: string;
  allowedRouteFamilyIfProven: RedemptionRouteFamily | null;
}

const REVIEWER = "Pharos Safety research";
const REVIEWED_DATE = "2026-10-01";

function reviewed(
  row: Omit<ReviewedRedemptionCoverageDisposition, "reviewer" | "reviewedDate">,
): ReviewedRedemptionCoverageDisposition {
  return { ...row, reviewer: REVIEWER, reviewedDate: REVIEWED_DATE };
}

/**
 * Rows reviewed after the {@link REVIEWED_DATE} sweep carry their own evidence
 * pin. `reviewedDate` is the date the evidence was read, never the date the
 * file was edited.
 */
function reviewedOn(
  reviewedDate: string,
  row: Omit<ReviewedRedemptionCoverageDisposition, "reviewer" | "reviewedDate">,
): ReviewedRedemptionCoverageDisposition {
  return { ...row, reviewer: REVIEWER, reviewedDate };
}

/**
 * Source-reviewed decisions for every active stablecoin without a redemption
 * config. The coverage audit rejects missing, duplicate, unknown, configured,
 * or no-longer-active rows so this list cannot silently become stale. The
 * October 2026 review includes dated source-recovery outcomes; a failed fetch
 * retains the earlier adverse assessment, never proves that a route is absent.
 */
export const REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS: readonly ReviewedRedemptionCoverageDisposition[] = [
  {
    id: "usdplus-streamflow",
    disposition: "defer",
    reasonCode: "issuer-terms-missing",
    blocker:
      "The published USD+ Terms (last updated 23 January 2026) grant no issuer redemption right: clause 4.7 defers any USD+ redemption to independent third parties such as approved M0 Minters under their own terms, and the website states that USD+ swaps execute only through on-chain liquidity pools or third-party on-ramp providers. No USD+-specific holder redemption eligibility, deterministic unwrap contract, named output asset, fee schedule, settlement deadline or capacity commitment exists.",
    rationale:
      "Re-read 2026-12-07. USD+ wraps $M one-to-one as an M0 protocol extension (clauses 4.2 and 4.4); the Company holds no fiat reserves and performs no redemption, and the website disclaimer says it is not a crypto asset service provider for USD+ transactions. The streamflow-finance repository is a Jupiter AMM router implementation that swaps USD+ against wM through the M Swap program using scaled-UI index conversion with no unwrap authority, issuer terms, fee schedule or capacity model; its output is wM, not USDC or fiat, and downstream M redemption belongs to the M0 Minters. The pinned transaction still shows only an M deposit, USD+ mint and Meteora sale. Pool and third-party swaps are secondary-market exit, not a deterministic holder redemption, so no config is authored.",
    evidenceNeeded:
      "Reopen only when USD+ publishes token-specific holder redemption terms naming eligibility, a deterministic on-chain redeem or unwrap contract, the exact output asset, fee schedule, settlement deadline and committed capacity, or when a reviewed audited deterministic USD+-to-M (or fiat) holder unwrap with bounded executable capacity is deployed.",
    evidenceUrls: [
      "https://usd-plus.com/learn-more",
      "https://www.notion.so/streamflow/Terms-and-Conditions-USD-2d310001711f80809fa7e0c8c4c04ff9",
      "https://github.com/streamflow-finance/usd-plus-amm-implementation/blob/5f19f3e62352a92ccbb578f31c6d85907dd20174/jupiter-core/src/amms/usd_plus_amm.rs",
      "https://solscan.io/tx/61x8ppChg6iZzrTYALh4kWvwhYom6p6yBUpwCfvAXYEXAGAm2jLDcmuR1DvxfxiMdF4qbuPKctqNuB4t44bBF2xX",
    ],
    reviewer: "Pharos Streamflow USD+ addition review",
    reviewedDate: "2026-12-07",
    allowedRouteFamilyIfProven: null,
  },
  reviewedOn("2026-10-07", {
    id: "usdx-axis",
    disposition: "defer",
    reasonCode: "capacity-unpublished",
    blocker: "No current executable USDC/USDT RFQ capacity or exact-route capacity adapter is available.",
    rationale: "Current USDxMarket 0x5ae365ac83638418c4c30555d32f9a91ccaef58c and MarketConfig 0xce2cf8b00fcb5946f495ebd15ff9f0001e024d46 expose checkSettlement for a current signed order, not a pre-quote holder entitlement. KYC/KYB RFQs remain discretionary before operator submission; indicative 2%-of-book/day and seven-day bands are not committed throughput or completion SLAs.",
    evidenceNeeded: "Current accepted-quote executable capacity, binding settlement and fee terms, and an exact-route capacity reader.",
    evidenceUrls: [
      "https://docs.axis.to/usdx-the-synthetic-dollar/mint-and-redeem.md",
      "https://docs.axis.to/resources-and-legal/eligibility-and-onboarding.md",
      "https://docs.axis.to/reference/core-contracts.md",
      "https://www.axis.to/terms-of-service",
    ],
    allowedRouteFamilyIfProven: "offchain-issuer",
  }),
  {
    id: "usdv-solomon-v2",
    disposition: "defer",
    reasonCode: "issuer-terms-missing",
    blocker: "Approved replacement-USDv counterparties have a documented burn-and-payout design, but no complete approved output registry, source-corresponding current execution, capacity, all-in fee or completion bound.",
    rationale: "G02KGST's October 11 review identifies the replacement six-decimal Token-2022 mint and published Chancery permission, rate and fee design. Repository source alone does not prove deployed deterministic execution or the selected payout and current permission state. Reserve mints and selected-account backing do not identify approved holder payouts. An offchain-issuer classification would falsely infer USD fiat; an opaque stablecoin-redeem entry violates the existing family contract.",
    evidenceNeeded: "Current Chancery redemption instruction and approved payout registry, counterparty access and guards, live limits and payout liquidity, numeric all-in fees and completed-settlement terms for the replacement mint.",
    evidenceUrls: [
      "https://docs.solomonlabs.org/usdv/acquiring-and-redeeming/",
      "https://raw.githubusercontent.com/SolomonLabs/chancery/main/spec/04_Settlement_Pathways_and_Permissions.md",
      "https://raw.githubusercontent.com/SolomonLabs/chancery/main/config/networks/mainnet.ts",
    ],
    reviewer: "Sol curation campaign 2026-10-11 (G02KGST)",
    reviewedDate: "2026-10-11",
    allowedRouteFamilyIfProven: "stablecoin-redeem",
  },
  {
    id: "zarsc-supercoin",
    disposition: "defer",
    reasonCode: "route-status-unverified",
    blocker:
      "Supercoin terms section 7.1 describes direct issuer redemption through the Supercoin App only once launched; current Supported Exchange off-ramps have no guaranteed price, availability or settlement outcome.",
    rationale:
      "The future app's two-business-day bank-payment term is not a launched holder route. Supported-exchange sales and the August reserve attestation do not establish issuer par redemption, app availability or funded executable payout capacity.",
    evidenceNeeded:
      "Primary evidence that the Supercoin App redemption channel is live, with current onboarding, payout, minimum, fee, liquidity and settlement terms.",
    evidenceUrls: ["https://www.supercoin.co.za/terms-of-service"],
    reviewer: REVIEWER,
    reviewedDate: "2026-10-07",
    allowedRouteFamilyIfProven: "offchain-issuer",
  },
  reviewed({
    id: "btcusd-btcfi",
    disposition: "hard-reject",
    reasonCode: "borrower-repay-only",
    blocker:
      "BTCFi materials document BtcUSD repayment against the user's own loan and Everdex liquidity, not holder redemption for collateral.",
    rationale: "A CDP close path is available to borrowers only and cannot be credited as an exit for acquired BtcUSD.",
    evidenceNeeded:
      "Official holder redemption documentation and live contract or app evidence including fees and capacity.",
    evidenceUrls: [
      "https://docs.bifrostnetwork.com/eng.btcfi.one",
      "https://docs.bifrostnetwork.com/eng.btcfi.one/dashboard/4.-repay-btcusd",
    ],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "crvusd-curve",
    disposition: "hard-reject",
    reasonCode: "pegkeeper-only",
    blocker:
      "The earlier review identified borrower repayment and PegKeeper operations, not holder collateral redemption. Both cited resources URLs returned HTTP 404 on 2026-10-01; that source-recovery failure does not establish any new route or re-verify their historical contents.",
    rationale:
      "Borrower debt repayment and protocol-operated pool rebalancing do not give an unrelated holder a redemption claim.",
    evidenceNeeded:
      "A new audited permissionless holder redemption function and evidence of its current capacity and fees.",
    evidenceUrls: [
      "https://resources.curve.finance/crvusd/loan-concepts/",
      "https://resources.curve.finance/crvusd/pegkeepers/overview/",
    ],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "eurot-token-teknoloji",
    disposition: "hard-reject",
    reasonCode: "secondary-market-only",
    blocker:
      "Token Teknoloji describes reserve backing and sale through Bitlo, but no direct euro redemption rail for token holders.",
    rationale:
      "Conversion through an exchange to Turkish lira is secondary-market liquidity, not issuer redemption into the peg asset.",
    evidenceNeeded:
      "Issuer terms proving direct EUROT redemption for euros, including eligibility, minimums, fees, and settlement.",
    evidenceUrls: [
      "https://www.token.com.tr/rezerv-tokenlar/euro-token-eurot/",
      "https://www.token.com.tr/rezerv-kanitlari/",
    ],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "frax-frax",
    disposition: "hard-reject",
    reasonCode: "no-holder-route",
    blocker:
      "The maintained Frax documentation index describes frxUSD and other current products but does not establish a holder redemption facility for the separately tracked legacy FRAX token. The earlier AMO-only assessment is retained, not transferred to the frxUSD identity.",
    rationale: "Protocol treasury operations and secondary liquidity cannot be treated as a deterministic holder exit.",
    evidenceNeeded: "New official holder-facing redemption terms with callable mechanics, output, fees, and capacity.",
    evidenceUrls: ["https://docs.frax.finance/"],
    allowedRouteFamilyIfProven: null,
  }),
  reviewedOn("2026-10-07", {
    id: "lvusd-leverup",
    disposition: "defer",
    reasonCode: "route-status-unverified",
    blocker:
      "Current LeverUp docs retain a protocol-loss redemption path below 0.99 and a secondary-market TWAP below 0.90 enabling daily quota exits. The exact reserve reader does not establish current gateway activation, quota, exchange rate, fees or output limits.",
    rationale:
      "Reserve USDC is not an enabled continuously open par claim. The conditional loss/quota paths may be below par and remain unconfigured until exact current state and complete holder execution terms are verified.",
    evidenceNeeded:
      "Exact deployed LVUSD/USDC gateway, live activation condition, daily quota, exchange-rate calculation, fee, and current executable USDC inventory.",
    evidenceUrls: ["https://leverup.gitbook.io/docs/liquidity-layer/lvusd-stablecoin"],
    allowedRouteFamilyIfProven: "stablecoin-redeem",
  }),
  reviewedOn("2026-10-07", {
    id: "mai-qidao",
    disposition: "defer",
    reasonCode: "capacity-unpublished",
    blocker:
      "QiDao's PSM documentation is reachable at /docs/peg-stability-module and explicitly describes permissionless MAI redemption after a three-day public withdrawal queue. It names USDC and DAI strategies but gives no numeric redemption fee or live executable PSM capacity.",
    rationale:
      "Recovered three-day PSM queue docs name USDC/DAI strategies but do not close the active deployment census, withdrawal fee, withdrawable liquidity or pending liabilities. The legacy 15-chain list and current two-chain text also need reconciliation; deposited assets or CDP repayment fees cannot substitute for current payout capacity.",
    evidenceNeeded:
      "Exact active PSM deployments and complete payout identities, current queue and fee parameters, pause state, and same-run executable withdrawal capacity.",
    evidenceUrls: [
      "https://docs.mai.finance/docs/peg-stability-module",
      "https://docs.mai.finance/docs/fees",
    ],
    allowedRouteFamilyIfProven: "queue-redeem",
  }),
  reviewed({
    id: "money-defi-money",
    disposition: "defer",
    reasonCode: "borrower-repay-only",
    blocker:
      "defi.money documents CDP repayment and PegKeeper operations, not permissionless MONEY redemption for protocol collateral.",
    rationale: "The Curve-style borrowing architecture gives borrowers a repay path while holders depend on markets.",
    evidenceNeeded: "Official holder redemption contract evidence with output, capacity, fees, and current status.",
    evidenceUrls: [
      "https://docs.defi.money/welcome/money/money-a-stablecoin",
      "https://docs.defi.money/welcome/how-does-it-work/borrow-rate",
    ],
    allowedRouteFamilyIfProven: "collateral-redeem",
  }),
  reviewed({
    id: "msusd-metronome",
    disposition: "hard-reject",
    reasonCode: "secondary-market-only",
    blocker:
      "Metronome documents synth-to-synth marketplace trades and external DEX liquidity, not msUSD redemption into posted collateral.",
    rationale: "Internal swaps and protocol-owned liquidity are market exits rather than a holder redemption claim.",
    evidenceNeeded: "Official ordinary-holder redemption mechanics with output, capacity, fees, and settlement.",
    evidenceUrls: [
      "https://docs.metronome.io/metronome-synth/metronome-synth-protocol/synth-marketplace",
      "https://docs.metronome.io/metronome-synth/protocol-owned-liquidity/external-liquidity",
    ],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "nusd-nexus",
    disposition: "hard-reject",
    reasonCode: "route-status-unverified",
    blocker:
      "The Synapse documentation endpoint could not be fetched on 2026-10-01. The current website documents bridging but no maintained NUSD holder redemption terms; the earlier unverified-route assessment remains, without treating a failed fetch as proof of nonexistence.",
    rationale: "Legacy token history and secondary bridge liquidity are insufficient to model a current backstop.",
    evidenceNeeded: "New maintained issuer or protocol documentation plus live callable route evidence.",
    evidenceUrls: ["https://docs.synapseprotocol.com/", "https://synapseprotocol.com/"],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "nxusd-nereus",
    disposition: "defer",
    reasonCode: "borrower-repay-only",
    blocker:
      "Nereus's current site describes perpetual trading and cross-chain deposits and withdrawals, but does not identify an NXUSD redemption gateway. The historical borrower-repayment path is not a verified current holder route.",
    rationale: "The lending position close path is not available to arbitrary token holders.",
    evidenceNeeded: "Official redemption docs or audited callable route for ordinary holders.",
    evidenceUrls: ["https://nereus.finance/"],
    allowedRouteFamilyIfProven: "collateral-redeem",
  }),
  reviewedOn("2026-12-07", {
    id: "stusd-stoneyield",
    disposition: "defer",
    reasonCode: "route-status-unverified",
    blocker:
      "No public STUSD burn-to-USDC redeem function is deployed on BSC: at block 137855068 the tracked stUSD token, its wrapper and the upgradeable sUSDC core expose no holder-callable redeem, unwrap or payout function, and every USDC exit is restricted to the owner or operator.",
    rationale:
      "Re-read 2026-12-07 against the contract-design and token-lifecycle pages, the repository source at commit ef8dcb7 and pinned BSC reads. Tracked stUSD 0x806dd21af6de051fb811760a5768d04a99160eb9 is an AccessControl ERC-20 whose only mint/burn path is issueFromWrapper(address,uint256) gated by MINTER_ROLE; wrapper 0xb4d3c1bb59be7b419af4e10e9b240f425782b22a exposes no unwrap; and the sUSDC proxy 0xad66385c6db496258771b5fd8ac376e3dd0d1536 routes USDC payouts only through owner/operator functions (adminUnlock, maintenanceUnlock, processWithdraw, burnFromAccount, sweepUSDC). The documented owner-only earlyRedeem() is absent from both the released source and the deployed implementation's selector table. Holder unlock() lifts transfer restrictions without paying out, so the only holder exit is a market sale. The proxy-admin upgrade path keeps a future public redeem possible but unverified; the homepage audit claim still names no auditor or report.",
    evidenceNeeded:
      "Reopen only when a verified, independently audited public burn-to-USDC redeem contract for the tracked stUSD is deployed on BSC with its exact USDC output, holder eligibility, lock or queue terms, fees, pause state and live executable capacity readable on-chain.",
    evidenceUrls: [
      "https://docs.stoneyield.io/",
      "https://docs.stoneyield.io/docs/protocol/contract-design",
      "https://docs.stoneyield.io/docs/whitepaper/token-lifecycle",
      "https://docs.stoneyield.io/docs/protocol/stusd-wrapper",
      "https://github.com/stoneyield-org/stoneyield-contracts/blob/ef8dcb7065053df103634e1aa5a0e20e7cfa9b3d/contracts/SUSDC.sol",
      "https://github.com/stoneyield-org/stoneyield-contracts/blob/ef8dcb7065053df103634e1aa5a0e20e7cfa9b3d/contracts/STUSDWrapper.sol",
      "https://bscscan.com/block/137855068",
    ],
    allowedRouteFamilyIfProven: "queue-redeem",
  }),
  reviewed({
    id: "usda-alpha-partner",
    disposition: "hard-reject",
    reasonCode: "documentation-insufficient",
    blocker:
      "Alpha Partner publishes no verifiable reserves, mint/redeem process, holder eligibility, fees, capacity, or settlement terms.",
    rationale:
      "Issuer marketing claims and owner-controlled mint/burn permissions do not create a holder redemption right.",
    evidenceNeeded: "Audited reserve evidence and binding official redemption terms backed by a live route.",
    evidenceUrls: ["https://alphapartner.vip/", "https://ap-organization-1.gitbook.io/alpha-partners"],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "usdu-usdu-finance",
    disposition: "hard-reject",
    reasonCode: "secondary-market-only",
    blocker:
      "USDU materials describe DAO adapter issuance and Curve conversion, not a contractual holder redemption into USDC.",
    rationale: "A Curve trade is already part of market liquidity and is not a separate redemption backstop.",
    evidenceNeeded: "New protocol redemption mechanics with deterministic output, capacity, fees, and route status.",
    evidenceUrls: ["https://usdu.gitbook.io/docs/", "https://usdu.finance/"],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "usdx-kava",
    disposition: "defer",
    reasonCode: "borrower-repay-only",
    blocker: "Kava Mint documents USDX repayment to close an owner's CDP, not broad holder redemption for collateral.",
    rationale: "The position-specific repay flow does not serve a holder who acquired USDX elsewhere.",
    evidenceNeeded: "Official holder redemption documentation and a current callable route.",
    evidenceUrls: ["https://help.app.kava.io/article/15-what-is-kava-mint"],
    allowedRouteFamilyIfProven: "collateral-redeem",
  }),
  reviewed({
    id: "usg-tangent",
    disposition: "hard-reject",
    reasonCode: "pegkeeper-only",
    blocker:
      "Tangent explicitly relies on Peg Keepers, incentives, and borrower repayment rather than collateral redemption for holders.",
    rationale: "The documented system has no holder collateral claim to score as a redemption route.",
    evidenceNeeded: "A future audited permissionless holder redemption function and current capacity evidence.",
    evidenceUrls: ["https://docs.tangent.finance/docs/usg/overview_usg"],
    allowedRouteFamilyIfProven: null,
  }),
  reviewed({
    id: "uusd-anything-labs",
    disposition: "hard-reject",
    reasonCode: "documentation-insufficient",
    blocker:
      "Anything Labs publishes no reserve composition, attestation, holder redemption mechanics, capacity, fees, or settlement terms.",
    rationale: "Owner-controlled mint and burn functions do not grant holders a claim on an identified output asset.",
    evidenceNeeded: "Binding issuer redemption terms, audited reserves, and a live operational exit.",
    evidenceUrls: ["https://uusd.ai/", "https://github.com/uusdai/uusd"],
    allowedRouteFamilyIfProven: null,
  }),
];
