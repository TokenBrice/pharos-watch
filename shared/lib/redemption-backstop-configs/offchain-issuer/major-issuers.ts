import {
  documentedBoundSupplyFull,
  documentedVariableFee,
  expandIds,
  undisclosedReviewedFee,
  fixedFee,
  type RedemptionBackstopConfig,
  issuerBase,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "../shared";
import { reviewedDirectRedemptionSupplyFull } from "./shared";
import { REVIEWED_EXIT_CREDIT_AT, REVIEWED_WRAPPER_WAVE_AT } from "../review-dates";

/** usdq-quantoz and eurq-quantoz are byte-identical (same base, cost, docs). */
const quantozBase: RedemptionBackstopConfig = {
  ...issuerBase,
  settlementModel: "days",
  ...reviewedDirectRedemptionSupplyFull,
  costModel: fixedFee(0, "Issuer docs describe redemption as free of charge; bank fees may still apply"),
  docs: [
    sourceRefRouteCapacity("Quantoz transparency", "https://www.quantoz.com/transparency"),
    sourceRef("Quantoz direct redemption", "https://www.quantoz.com/token-redemption/", ["fees", "settlement"]),
    sourceRef("Quantoz electronic money token terms, section 27", "https://www.quantoz.com/documents/terms-of-service-q-s-30-4-2026.pdf", ["settlement"]),
  ],
  notes: ["Quantoz section 27 sets processing windows of 1, 3, 5 or 20 business days by amount, with advance notice for larger requests and separate bank processing."],
};

export const MAJOR_ISSUER_OFFCHAIN_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "pyusd-paypal": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    capacityModel: { kind: "supply-ratio", ratio: 0.25, confidence: "documented-bound", basis: "hot-buffer" },
    reviewedAt: "2026-06-10",
    costModel: fixedFee(
      0,
      "Paxos states it does not charge a PYUSD redemption fee; bank or network fees may still apply",
    ),
    docs: [
      sourceRefRouteCapacityFees("Paxos mint and redeem", "https://www.paxos.com/mint-and-redeem/"),
      sourceRef(
        "Paxos USD stablecoin terms",
        "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions",
        ["route", "access", "settlement", "fees"],
      ),
      sourceRef("Paxos PYUSD transparency", "https://www.paxos.com/transparency/pyusd", ["capacity"]),
    ],
    notes: [
      "Paxos commits to commercially reasonable efforts and schedules redemption after compliance checks without guaranteeing same-day USD credit.",
      "Paxos terms document free 1:1 redemption for fully verified customers with always-available on-platform USD conversion, and monthly attested reserves are held entirely in cash deposits, short-dated US Treasury bills, overnight reverse repos, and government money market funds; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor",
    ],
  },
  "fdusd-first-digital": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: undisclosedReviewedFee(
      "The publisher-branded FDUSD Webflow page advertises zero mint/redemption fees only when the client mints more than they redeem; it does not define the measurement period. The mirrored FD121 Account User Agreement allows changing or separately agreed fees and assigns bank/wallet charges to the client. No universally applicable numeric issuer-fee schedule or all-in cost ceiling was recovered.",
    ),
    docs: [
      sourceRefRouteCapacityAccess("First Digital Labs FDUSD", "https://www.firstdigitallabs.com/fdusd"),
      sourceRef(
        "FDUSD publisher-branded mirror: conditional fee statement (reviewed 2026-10-09)",
        "https://firstdigitallabs.webflow.io/fdusd",
        ["fees"],
      ),
      sourceRef(
        "FD121 Account User Agreement publisher-branded mirror: fees sections 9.1-9.2 (version 2025-08-01)",
        "https://firstdigitallabs.webflow.io/legal/fd121-account-user-agreement",
        ["fees"],
      ),
      sourceRef("FD121 Account User Agreement on variable processing times and bank delays", "https://www.firstdigitallabs.com/legal/fd121-account-user-agreement", ["settlement"]),
    ],
    notes: [
      "Fee-source recovery used publisher-branded Webflow bodies because canonical First Digital Labs pages returned HTTP 403. Current canonical-body equivalence has not been established; no zero-fee qualification is assumed for the modeled holder/request, and aggregate fee cost remains unresolved.",
    ],
  },
  "rlusd-ripple": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: "2026-10-07",
    costModel: fixedFee(0, "Ripple Mint charges no mint or redeem fees; applicable Customer Agreement conditions and standard bank/payment costs remain separate"),
    docs: [
      sourceRefRouteCapacity("Ripple USD stablecoin", "https://ripple.com/solutions/stablecoin/"),
      sourceRef("Ripple Mint Features FAQ (reviewed 2026-10-07)", "https://ripple.com/products/stablecoin/features/", ["fees"]),
      sourceRef("Ripple stablecoin terms: Customer Agreement conditions", "https://ripple.com/legal/stablecoin/", ["route", "access", "fees", "settlement"]),
      sourceRef("Ripple Mint on real-time processing and bank-dependent fiat settlement", "https://docs.ripple.com/products/stablecoin/user-interface/tutorials/redeem-rlusd", ["settlement"]),
    ],
    notes: ["Zero is the disclosed Ripple Mint issuer fee only, not a zero all-in bank/payment-cost guarantee; governing Customer Agreement conditions remain applicable. No access, capacity or completion SLA is inferred from the FAQ."],
  },
  "usdsui-sui": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-04-20"),
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "Bridge Open Issuance docs describe mint/burn rails and reserve redemption; public materials reviewed do not publish a USDsui-specific fixed redemption fee schedule",
    ),
    docs: [
      sourceRef("Sui Dollar launch", "https://blog.sui.io/sui-dollar-launch-bridge/", ["route"]),
      sourceRefRouteCapacity("Bridge issuance overview", "https://apidocs.bridge.xyz/platform/issuance/overview"),
      sourceRef("Bridge reserve management", "https://apidocs.bridge.xyz/platform/issuance/reserve-management", [
        "capacity",
      ]),
    ],
    notes: [
      "Bridge reserve docs describe API-gated issuer redemption and reserve management; Pharos models current support as documented eventual primary-market redeemability, not an independently measured instant buffer",
    ],
  },
  "ousd-open-standard": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-10-01"),
    holderEligibility: "verified-customer",
    settlementModel: "days",
    routeStatus: "open",
    costModel: fixedFee(
      0,
      "Bridge states it will not charge fees for OUSD minting or redemption; bank, partner-service, and network charges may still apply",
    ),
    docs: [
      sourceRef("Open Standard introduces Open USD", "https://joinopenstandard.com/blog/introducing-open-usd", ["route", "capacity", "fees"]),
      sourceRef("Open Standard OUSD is live (reviewed 2026-10-01)", "https://joinopenstandard.com/blog/ousd-is-live", ["route", "capacity", "fees"]),
      sourceRef("Bridge OUSD issuer fee commitment (reviewed 2026-10-01)", "https://www.bridge.xyz/blog/ousd-is-live-issued-by-bridge", ["route", "access", "fees"]),
      sourceRef("Tempo OUSD partner redemption (reviewed 2026-10-01)", "https://tempo.xyz/developers/docs/guide/ousd", ["route", "capacity", "access", "fees"]),
      sourceRef("Bridge stablecoin terms", "https://www.bridge.xyz/legal/bridge-stablecoin-terms/bridge-building-inc", ["route", "capacity", "access", "settlement"]),
      sourceRef("Bridge US user terms", "https://www.bridge.xyz/legal/us-terms/bridge-building-inc", ["access", "settlement", "fees"]),
      sourceRef("Bridge minting and burning", "https://apidocs.bridge.xyz/platform/issuance/minting-and-burning", ["route"]),
      sourceRef("Bridge stablecoins FAQ", "https://apidocs.bridge.xyz/platform/issuance/faq", ["route", "capacity"]),
      sourceRef("Bridge OUSD reserves", "https://reserves.bridge.xyz/ousd", ["capacity"]),
      sourceRef("Bridge redemption portal", "https://redeem.bridge.xyz/", ["access", "settlement"]),
    ],
    notes: [
      "Reviewed 2026-10-01: businesses redeem through Bridge-integrated partners subject to account onboarding, identity verification, jurisdiction restrictions, and compliance approval. Bridge terms extend redemption rights to subsequent holders only if they become eligible Users; permissionless retail access is not established.",
      "The modeled terminal output is USD under Bridge stablecoin terms. Generic Bridge docs also allow applicable stablecoin payouts, but no complete OUSD-specific crypto output set was verified, so USDC or USDT is not assumed.",
      "Bridge burns received tokens and releases equivalent fiat value through its API. Its OUSD reserve page lists Tempo, Ethereum, Base, and Solana deployments; a chain-specific redemption intake/burn rail list was not verified. The public redemption portal lists USDH, DKUSD, and EURR, not OUSD.",
      "Capacity remains documented full-supply eventual redeemability. Bridge's live cash and Treasury balances are self-reported backing, not measured executable capacity. Open Standard promises monthly attestations, but no independent OUSD reserve report was published at review; the 25% major-issuer hot-buffer precedent requires independently attested highly liquid reserves.",
      "Open Standard states no artificial volume limits; Bridge user terms still permit risk-based amount and frequency limits. No numeric OUSD minimum or daily cap was verified.",
      "Settlement remains days with no reviewed completion SLA. Bridge stablecoin terms Section 3 commits only to processing an Order within two business days after Bridge determines it compliant, unless delayed by factors outside its reasonable control; it does not bound when the USD payout completes, and the compliance-determination start is itself unbounded. Unlike Noon's terms, which define processing as transferring the redemption value, this is not a settlement-completion bound, so V9 keeps the `days` default horizon. Open status records the documented partner route, not public-portal support or live telemetry.",
      "Bridge's OUSD-specific launch statement says it will not charge minting or redemption fees, and Open Standard says all integration paths support 1:1 mint and burn at no cost. The fixed zero issuer fee follows the Paxos/Gemini precedent; Bridge User Terms Section 7.1 still requires review of partner-account fees, and third-party bank, partner-service, and network charges are not promised to be zero.",
      "Tempo DEX exchange liquidity is secondary-market liquidity, outside this direct-redemption registry; no OUSD/pathUSD protocol redemption or PSM is modeled.",
    ],
  },
  "brlv-crown": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-04-20"),
    settlementModel: "days",
    v9RouteReviewTerms: {
      businessDayTerms: {
        businessDays: 3, calendarId: "brazil-b3-national",
        cutoff: { time: null, timezone: "America/Sao_Paulo" },
        assurance: "target", conditional: true,
        conditions: ["Approved user's verified bank account", "Banking constraints", "Reserve-asset liquidation; T+1 before noon, T+2 before local market close, T+3 after close are targets"],
        startEvent: "Approved standard redemption request; local market-close cutoff has no reviewed numeric time",
      },
      reviewedAt: "2026-10-05",
      docs: [sourceRef("Crown binding terms, section III.A (2026-09-18)", "https://dfg4lo8c2lfcn.cloudfront.net/Crown_Termos_Plataforma_ENG_aa655faffc.pdf", ["settlement"])],
    },
    routeStatus: "open",
    costModel: documentedVariableFee(
      "Crown terms describe standard and instant BRL redemption routes, but public materials reviewed do not expose a machine-readable fixed fee schedule", "documented-variable",
    ),
    docs: [
      sourceRef("Crown BRLV website", "https://www.crown-brlv.com/en/", ["route"]),
      sourceRef("Crown BRLV transparency", "https://crown-brlv.com/en/transparency/", ["capacity"]),
      sourceRefRouteCapacity("Crown BRLV whitepaper", "https://crown-2b36dce9.mintlify.app/whitepaper"),
    ],
    notes: [
      "Crown's binding terms updated September 18, 2026 describe standard BRL redemption for approved users with cutoff-dependent T+1, T+2, or T+3 business-day targets and final settlement up to three business days, subject to banking and reserve-liquidation constraints. Pharos retains the conservative 14-day modeled route horizon; these terms do not establish atomic liquidity or measured same-notional execution capacity.",
    ],
  },
  "usdglo-glo": {
    ...issuerBase,
    settlementModel: "days",
    ...documentedBoundSupplyFull("2026-04-20"),
    routeStatus: "open",
    costModel: fixedFee(
      0,
      "Glo Dollar's offramp guide lists Brale Business Account 1:1 USDGLO redemption by US wire or ACH as free, which is the issuer fee for eligible US Brale Business Account holders only. Brale's per-transfer rail charges (published at $0.50 per standard ACH, $1 per same-day ACH, $2 per FedNow payment and $20 per wire), network gas, and third-party costs are not included",
    ),
    docs: [
      sourceRefRouteCapacity("Glo Dollar contracts and reserves", "https://www.glodollar.org/articles/smart-contract-addresses"),
      sourceRef("Brale USDGLO", "https://brale.xyz/stablecoins/USDGLO", ["capacity"]),
      sourceRef("Brale Business User Agreement on redemption delays", "https://brale.xyz/legal/business-user-agreement", ["settlement"]),
      sourceRef("Brale pricing (reviewed 2026-12-24)", "https://brale.xyz/pricing", ["fees"]),
      sourceRef("Glo Dollar offramp guide (reviewed 2026-12-24)", "https://www.glodollar.org/articles/offramping-glo-dollars", [
        "route",
        "fees",
        "access",
      ]),
    ],
    notes: [
      "Brale may delay or halt redemptions and gives no deadline for wire or ACH credit.",
      "USDGLO uses Brale issuer rails; Pharos treats this as documented full-supply eventual redeemability rather than measured immediate redemption capacity",
    ],
  },
  "audm-macropod": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-04-20"),
    settlementModel: "days",
    routeStatus: "open",
    costModel: fixedFee(
      0,
      "Macropod states it charges no fee to purchase or redeem AUDM; non-NPP bank/payment fees and gas may still apply",
    ),
    docs: [
      sourceRefRouteCapacity("AUDM product", "https://www.macropod.com/product/audm"),
      sourceRef("AUDM reserves", "https://www.macropod.com/transparency/reserves", ["capacity"]),
      sourceRef("AUDM legal", "https://www.macropod.com/transparency/legal", ["route", "fees", "access"]),
      sourceRef("AUDM redemption guide", "https://www.macropod.com/knowledge-base/how-to-redeem-audm/", ["route", "access", "settlement"]),
    ],
    notes: [
      "Macropod legal materials describe AUD bank-account redemption for approved clients; manual processing can use best efforts for next-business-day ADI instruction when instant rails are unavailable",
      "Macropod's redemption guide sets a minimum of AUD 50 per redemption. Requests received by 4:30 PM AEST/AEDT on a business day are processed that day, and later requests on the next business day",
    ],
  },
  "audf-forte": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_WRAPPER_WAVE_AT),
    settlementModel: "days",
    routeStatus: "open",
    costModel: fixedFee(
      0,
      "Forte's product disclosure statement of June 30, 2026 says no mark-up or conversion fee is charged on AUDF issue or redemption at 1 AUDF = 1 AUD. Bank, payment and network fees are borne by the holder, and Forte may introduce fees by notice on its website",
    ),
    docs: [
      sourceRef("Forte home", "https://www.forteaud.com/", ["route"]),
      sourceRef("Forte reserve reports", "https://www.forteaud.com/new-page", ["capacity"]),
      sourceRefRouteCapacityFees("Forte PDS of June 30, 2026 (reviewed 2026-12-24)", "https://www.forteaud.com/api/documents/view/product-disclosure-statement"),
      sourceRef("Forte terms (reviewed 2026-12-24)", "https://www.forteaud.com/api/documents/view/terms-of-use", [
        "route",
        "access",
        "fees",
      ]),
    ],
    notes: [
      "Forte documents 1:1 minting and redemption into Australian dollars for approved account holders, with payouts directed to verified bank accounts rather than through an instant onchain rail",
      "Reserve reports are published as static monthly PDFs, so Pharos treats AUDF as documented-bound eventual issuer redeemability rather than a live measured buffer",
    ],
  },
  "eurc-circle": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    costModel: documentedVariableFee("EEA burn fee is 0 bps; other Circle redemption fees may vary", "documented-variable"),
    v9RouteCostTerms: { feeBpsMax: 5 },
    docs: [
      sourceRef("Circle Mint", "https://www.circle.com/circle-mint", ["route", "capacity", "access", "settlement"]),
      sourceRefRouteCapacity("Circle EURC", "https://www.circle.com/eurc"),
      sourceRef("Circle redemption structure (effective October 19, 2026; reviewed 2026-12-04)", "https://help.circle.com/support/en/usdc-eurc-redemption-structure?id=kb_article_view&sysparm_article=KB0010644", ["fees"]),
      sourceRef("Circle published KB0010644 direct Knowledge API (reviewed 2026-10-07)", "https://help.circle.com/api/sn_km_api/knowledge/articles/KB0010644?fields=number%2Cshort_description%2Ctext%2Cworkflow_state%2Csys_updated_on", ["fees"]),
      sourceRef("Circle product fee schedule", "https://help.circle.com/support/en/circle-product-fee-schedule?id=kb_article_view&sysparm_article=KB0010626", ["fees"]),
    ],
    notes: [
      "Catalog correction 2026-12-04: Circle's USDC/EURC redemption structure effective on or after October 19, 2026 charges no Circle fee on Standard (formerly Basic) redemptions and 5 bps on gross Express (formerly Institutional) redemptions, retires the prior Standard tier and removes the Net Redemption Overage from all tiers. The V9-only 5 bps issuer-fee ceiling covers the Express maximum without assuming Net Mint Redemption Credits or that the zero-burn-fee EEA cohort pays it. The March 15, 2026 schedule's 5 bps base plus 5 bps overage no longer applies.",
      "Circle and its banking partners charge no outgoing redemption-wire fee; any receiving-bank fee is a third-party cost outside the issuer-fee ceiling, not asserted zero. No capacity, holder cohort or settlement promise changes. Fresh producer evidence is required to replace captured undisclosed fee evidence.",
      "Circle quotes Standard processing as two business days before bank settlement; Express processes near-instantly, also before bank settlement, and its fee is on gross redemption. Net Mint Redemption Credits are conditional on net minting and are not a universal exemption. Near-instant processing does not establish final bank-receipt timing.",
    ],
  },
  "usdc-circle": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    reviewedAt: "2026-05-17",
    costModel: documentedVariableFee("1:1 via Circle Mint; EEA burn fee is 0 bps, other Circle fees may vary", "documented-variable"),
    v9RouteCostTerms: { feeBpsMax: 5 },
    docs: [
      sourceRef("Circle USD withdrawal FAQ", "https://help.circle.com/s/article/USD-withdrawals-FAQs?category=Transactions&language=en_US", ["settlement"]),
      sourceRef("Circle USDC terms", "https://www.circle.com/legal/usdc-terms", [
        "route",
        "capacity",
        "access",
        "fees",
      ]),
      sourceRef("Circle redemption structure (effective October 19, 2026; reviewed 2026-11-29)", "https://help.circle.com/support/en/usdc-eurc-redemption-structure?id=kb_article_view&sysparm_article=KB0010644", ["fees"]),
      sourceRef("Circle published KB0010644 direct Knowledge API (reviewed 2026-10-07)", "https://help.circle.com/api/sn_km_api/knowledge/articles/KB0010644?fields=number%2Cshort_description%2Ctext%2Cworkflow_state%2Csys_updated_on", ["fees"]),
      sourceRef("Circle product fee schedule", "https://help.circle.com/support/en/circle-product-fee-schedule?id=kb_article_view&sysparm_article=KB0010626", ["fees"]),
    ],
    notes: [
      "Reserve cash is backing evidence, not a funded and available payout rail. Ordinary bank withdrawals follow Federal Reserve business days and wire credit can take another one to three business days.",
      "Catalog correction 2026-11-29: Circle's redemption structure effective on or after October 19, 2026 charges no Circle fee on Standard (formerly Basic) redemptions and 5 bps on gross Express (formerly Institutional) redemptions, retires the prior Standard tier and removes the Net Redemption Overage from all tiers. The V9-only 5 bps issuer-fee ceiling covers the Express maximum without assuming Net Mint Redemption Credits. The March 15, 2026 schedule's 5 bps base plus 5 bps overage no longer applies.",
      "Circle and its banking partners do not charge an outgoing redemption-wire fee. Receiving-bank charges are third-party costs outside this issuer-fee ceiling, not asserted zero. No captured capacity or settlement term is increased by this cost review.",
      "Circle quotes Standard processing as two business days before bank settlement; Express processes near-instantly, also before bank settlement, and its fee is on gross redemption. Net Mint Redemption Credits are conditional on net minting and are not a universal exemption. Near-instant processing does not establish final bank-receipt timing.",
    ],
  },
  "usdp-paxos": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    capacityModel: { kind: "supply-ratio", ratio: 0.25, confidence: "documented-bound", basis: "hot-buffer" },
    reviewedAt: "2026-06-10",
    costModel: fixedFee(0, "Paxos states it does not charge a USDP redemption fee"),
    docs: [
      sourceRefRouteCapacityFees("Paxos mint and redeem", "https://www.paxos.com/mint-and-redeem/"),
      sourceRef(
        "Paxos USD stablecoin terms",
        "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions",
        ["route", "access", "settlement", "fees"],
      ),
      sourceRef("Paxos USDP transparency", "https://www.paxos.com/transparency/usdp", ["capacity"]),
    ],
    notes: [
      "Paxos commits to commercially reasonable efforts and schedules redemption after compliance checks without guaranteeing same-day USD credit.",
      "Paxos terms document free 1:1 redemption for fully verified customers with always-available on-platform USD conversion, and monthly attested NYDFS-eligible reserves are held entirely in cash deposits, short-dated US Treasury bills, overnight reverse repos, and government money market funds; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor",
    ],
  },
  "gusd-gemini": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    capacityModel: { kind: "supply-ratio", ratio: 0.25, confidence: "documented-bound", basis: "hot-buffer" },
    reviewedAt: "2026-06-10",
    costModel: fixedFee(0, "Gemini describes GUSD conversion and redemption as fee-free"),
    docs: [
      sourceRef("Gemini Dollar overview", "https://www.gemini.com/dollar", ["route", "capacity", "access", "settlement"]),
      sourceRef(
        "Gemini GUSD buy and sell guide",
        "https://support.gemini.com/hc/en-us/articles/360001352466-How-do-I-buy-or-sell-my-Gemini-dollar-GUSD",
        ["route", "fees"],
      ),
      sourceRef("Gemini GUSD attestation reports", "https://www.gemini.com/legal/gusd-attestations", ["capacity"]),
    ],
    notes: [
      "Gemini documents that customers can always redeem 1 GUSD for $1 on Gemini at any time via fee-free in-app conversion, and monthly BPM attestations cover reserves held entirely in FDIC-insured bank deposits, Treasury-only money market funds, and US Treasury obligations; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor",
    ],
  },
  "usdg-paxos": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    capacityModel: { kind: "supply-ratio", ratio: 0.25, confidence: "documented-bound", basis: "hot-buffer" },
    reviewedAt: "2026-06-10",
    costModel: fixedFee(0, "Paxos states it does not charge a USDG redemption fee"),
    docs: [
      sourceRefRouteCapacityFees("Paxos mint and redeem", "https://www.paxos.com/mint-and-redeem/"),
      sourceRefRouteCapacity("Paxos USDG overview", "https://docs.paxos.com/stablecoin/usdg"),
      sourceRef(
        "Paxos USD stablecoin terms",
        "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions",
        ["route", "access", "settlement", "fees"],
      ),
      sourceRef("Paxos USDG transparency", "https://www.paxos.com/transparency/usdg", ["capacity"]),
    ],
    notes: [
      "Paxos commits to commercially reasonable efforts and schedules redemption after compliance checks without guaranteeing same-day USD credit.",
      "Paxos terms document free 1:1 redemption for fully verified customers with always-available on-platform USD conversion, and Paxos states USDG reserves are held 100% in US dollar deposits, US treasuries, and cash equivalents with monthly attestations; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor",
    ],
  },
  "usdx-hex-trust": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: undisclosedReviewedFee("Redeemable through approved parties; public fee schedule not disclosed"),
    docs: [
      sourceRefRouteCapacity("HT Digital Assets USDX", "https://www.htdigitalassets.com/"),
      sourceRef("HT Digital Assets disclaimer", "https://www.htdigitalassets.com/disclaimer", ["route", "access", "settlement"]),
    ],
    notes: ["HT Digital Assets requires onboarding and a separate redemption agreement without publishing a payout deadline."],
  },
  "xusd-straitsx": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    v9RouteReviewTerms: {
      settlementModel: "days",
      reviewedAt: "2026-07-18",
      docs: [
        sourceRef(
          "StraitsX purchasing and redemption terms",
          "https://www.straitsx.com/legal/purchasing-and-redemption",
          ["route"],
        ),
      ],
    },
    costModel: documentedVariableFee(
      "StraitsX charges a flat USD 40 on each USD bank withdrawal; its terms also list an S$1 administrative fee, and bank or network fees may apply", "documented-variable",
    ),
    docs: [
      sourceRefRouteCapacityFees(
        "StraitsX XUSD overview",
        "https://support.straitsx.com/support/solutions/articles/157000366324-what-is-xusd-",
      ),
      sourceRef("StraitsX purchasing and redemption terms", "https://www.straitsx.com/legal/purchasing-and-redemption", ["settlement"]),
      sourceRef("StraitsX USD withdrawal service fee", "https://support.straitsx.com/support/solutions/articles/157000366277-usd-deposit-withdrawal-service-fee", ["fees"]),
    ],
    notes: ["StraitsX allows five business days for the USD bank transfer after processing the redemption request."],
  },
  "xsgd-straitsx": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: documentedVariableFee("No platform conversion fee; StraitsX terms list an S$1 administrative fee on redemptions, and bank or network fees may apply", "documented-variable"),
    docs: [
      sourceRefRouteCapacityFees(
        "StraitsX XSGD overview",
        "https://support.straitsx.com/support/solutions/articles/157000363433-what-is-xsgd-",
      ),
      sourceRef("StraitsX terms allow five business days for bank transfers", "https://www.straitsx.com/legal/purchasing-and-redemption", ["route", "access", "settlement", "fees"]),
    ],
  },
  "euri-banking-circle": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    holderEligibility: "verified-customer",
    costModel: fixedFee(0, "Issuer docs describe EURI redemption as fee-free at par"),
    v9RouteReviewTerms: {
      businessDayTerms: {
        businessDays: 5, calendarId: "luxembourg-banking-target",
        cutoff: { time: null, timezone: "Europe/Luxembourg", basis: "receipt-day" },
        assurance: "binding-guarantee", conditional: false,
        conditions: [],
        accessPrerequisites: ["Completed Tokenholder KYC to Banking Circle's satisfaction", "Receipt of EURI in the Banking Circle Burn Wallet; unresolved KYC is ineligible and may suspend redemption"],
        startEvent: "Received Redemption Request with completed KYC and burn-wallet delivery; condition 13.1 deems notice received on that day",
      },
      reviewedAt: "2026-10-10",
      docs: [sourceRef("EURI governing terms, conditions 1.2, 7.1 and 13.1; reviewed by Sol curation campaign 2026-10-11 (K4ExitTermsModel)", "https://www.eurite.com/wp-content/uploads/2024/07/EUR-TCs-Final-clean.pdf", ["settlement", "access"])],
    },
    docs: [
      sourceRefRouteCapacityFees("EURI white paper", "https://www.eurite.com/wp-content/uploads/2024/08/EURI-white-paper.html"),
    ],
    notes: [
      "Five Luxembourg Business Days after receipt applies only to a completed-KYC holder whose EURI reached the burn wallet. Condition 13.1 specifies receipt-day notice, not an undisclosed intraday cutoff. Calendar admission takes the maximum end-of-day completion over the full reviewed 365-day horizon, including weekends, holidays and DST; no bound is claimed for initial requests with unresolved prerequisites.",
    ],
  },
  ...expandIds(["usdq-quantoz", "eurq-quantoz"], quantozBase),
  "usd1-world-liberty-financial": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "BitGo's terms last updated 2026-03-25 describe two-business-day processing only as a target, with no liability for delay from bank, payment-rail, network, outage, or legal reasons. BitGo's Additional Terms last updated 2026-12-18 set a standard 30 bps USD1 redemption fee from 2026-12-21, but fees may change, the fee shown in the client platform controls, and network charges are separate. No binding end-to-end settlement SLA, executable capacity, or complete fee ceiling is available.",
      reviewedAt: "2026-12-23",
      docs: [
        sourceRef(
          "BitGo coin minting and redemption services terms (last updated 2026-03-25)",
          "https://www.bitgo.com/legal/bitgo-coin-minting-services-terms/",
          ["route", "capacity", "fees", "settlement"],
        ),
        sourceRef("BitGo Additional Terms (USD1 redemption fee, last updated 2026-12-18)", "https://www.bitgo.com/legal/bitgo-additional-terms/", ["fees"]),
      ],
    },
    costModel: fixedFee(
      30,
      "BitGo charges a standard 30 bps USD1 redemption fee since December 21, 2026. Fees may change, and network charges are separate.",
    ),
    docs: [
      sourceRefRouteCapacity("World Liberty Financial USD1", "https://worldlibertyfinancial.com/usd1"),
      sourceRef("BitGo Additional Terms (USD1 redemption fee, last updated 2026-12-18)", "https://www.bitgo.com/legal/bitgo-additional-terms/", ["fees"]),
    ],
  },
  "ausd-agora": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: fixedFee(
      0,
      "Agora's Stablecoin API page states no fees on AUSD to and from USD. This is the issuer fee only: the terms reserve a platform fee schedule, and bank, network, and third-party charges are not promised to be zero",
    ),
    docs: [
      sourceRef("Agora Bermuda terms of use", "https://static.agora.finance/termsofuse.pdf", [
        "route",
        "capacity",
        "access",
        "settlement",
      ]),
      sourceRef("Agora Stablecoin API (reviewed 2026-10-03)", "https://www.agora.finance/product/stablecoin-api", ["fees"]),
    ],
    notes: ["Agora targets redemption within 48 business hours normally or 96 under stress and may delay redemption. Neither target guarantees bank receipt."],
  },
  "usdo-openeden": {
    ...issuerBase,
    settlementModel: "queued",
    ...reviewedDirectRedemptionSupplyFull,
    outputAssets: ["usdc-circle"],
    reviewedAt: "2026-08-14",
    costModel: fixedFee(10, "OpenEden docs list a 10 bps redemption fee"),
    docs: [
      sourceRefRouteCapacityFees("OpenEden Transparency", "https://openeden.com/usdo/transparency"),
      sourceRef("OpenEden USDO redemption workflow", "https://docs.openeden.com/usdo/usdo-token/redemption-workflow", ["settlement"]),
      sourceRef("USDO redemption guide (reviewed 2026-09-30)", "https://docs.openeden.com/usdo/guides/usdo-redemption-via-etherscan", ["route"]),
    ],
    notes: [
      "OpenEden limits instant redemption to available liquidity and settles manual USDC redemptions in a daily FIFO queue that can take up to two business days.",
      "Payout identity reviewed 2026-09-30: OpenEden's redemption guide specifies USDC for both instant and manual redemptions; Treasury backing is not the holder payout.",
      "Live reserve-sync capacity telemetry remains suspended: a 2026-08-13 re-enable probe confirmed prod-gw.openeden.com serves ordinary clients but returns HTTP 500 to all Cloudflare Worker fetch strategies (first production cron, 2026-08-14). Falls back to documented 1:1 USDC redemption until the issuer unblocks Worker egress",
    ],
  },
  "usdm-moneta": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: "2026-10-11",
    accessModel: "manual",
    holderEligibility: "verified-customer",
    settlementModel: "days",
    capacityModel: { kind: "unquantified" },
    costModel: {
      ...documentedVariableFee(
        "Moneta's issuer burning fee is 0.1%, with a USD 50 minimum and USD 5,000 maximum, including Cardano network fees. Independent bank charges remain unbounded.",
        "formula",
      ),
      feeComponents: [{ currency: "USD", terms: { feeBps: 10, minAmount: 50, maxAmount: 5_000 } }],
    },
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale: "The current FAQ opens the direct wire rail to KYC-verified individuals in eligible US states and to KYB-approved businesses, and states a default $10,000 daily mint/burn account limit, with higher limits requiring contact. An account limit is not guaranteed funded capacity, a whole-token redemption partition, or a final USD settlement SLA. The issuer fee is represented exactly by a capped/minimum USD component, but independent bank charges remain unbounded, so no all-in cost ceiling is asserted. Moneta's terms do not establish redemption of NBX-attributable issuance from Moneta's reserve book.",
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef("Moneta FAQ: direct access, daily limit and capped burning fee", "https://moneta.global/resources/faq/", ["route", "access", "capacity", "fees"]),
      ],
    },
    docs: [
      sourceRefRouteCapacity("USDM litepaper", "https://moneta.global/resources/litepaper/"),
      sourceRef("USDM retail launch", "https://moneta.global/retail-launch/", ["route", "settlement"]),
      sourceRef("Moneta FAQ: direct access, daily limit and capped burning fee", "https://moneta.global/resources/faq/", ["route", "access", "capacity", "fees"]),
    ],
    notes: [
      "FAQ review 2026-12-22: Moneta mints and redeems directly by bank wire for KYC-verified individuals in eligible US states and for KYB-approved businesses.",
      "The default daily mint/burn account limit does not prove a global rail cap or guaranteed throughput. Contact-based higher limits are not funded capacity.",
      "The historical 1-3 business day processing description does not establish a binding completed-payout SLA.",
      "Re-reviewed 2026-10-09: the capped/minimum USD component represents only the issuer burning fee, not independent bank charges. The omitted feeBpsMax keeps all-in cost unresolved. Do not substitute fixedFee(10), add 10 bps again, omit the cap or treat bank charges as zero.",
      "Moneta and NBX issue the same Cardano token against separate reserve books; source terms for one issuer do not prove a complete whole-token route or interchangeable issuer access.",
      "Access reviewed 2026-12-22: the Moneta rail does not establish eligibility for NBX issuance, funded same-notional capacity, a completed-payout SLA or a complete cost bound.",
    ],
  },
  "fidd-fidelity": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: fixedFee(
      0,
      "FIDD terms: FDA does not charge fees for purchasing FIDD from FDA or for redeeming FIDD with FDA. This is the issuer fee only; Crypto Account Agreement fees, bank or third-party funds-transfer fees, and network gas are not promised to be zero",
    ),
    docs: [
      sourceRefRouteCapacity("Fidelity Digital Dollar overview", "https://www.fidelitydigitalassets.com/stablecoin"),
      sourceRef("FIDD terms and conditions (dated 2026-04-13; reviewed 2026-10-03)", "https://www.fidelitydigitalassets.com/fidd-terms", [
        "route",
        "capacity",
        "fees",
        "access",
        "settlement",
      ]),
    ],
    notes: ["Fidelity generally credits cash almost instantly but allows two business days for redemption and warns that some requests take longer."],
  },
  "usdcv-societe-generale-forge": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "Redeemable 1:1 in USD directly with SG-FORGE; public fee schedule not disclosed",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The September 30, 2026 white paper I.07 grants EEA-resident holders redemption at par. Five Business Days bounds acknowledgement only. After successful KYC/AML, sanctions and other controls and applicable token delivery, the issuer will transfer USD to the holder's cash account no later than the last Business Day of the month following the month controls completed. Controls have no published completion maximum. This conditional month-end payment commitment cannot be represented by a fixed businessDays or elapsed-second value; no scalar or unconditional request-to-completion guarantee is inferred.",
      reviewedAt: "2026-11-06",
      docs: [sourceRef("USDCV white paper v2.2, September 30, 2026, I.07: conditional month-end cash-account payment", "https://www.sgforge.com/wp-content/uploads/2026/09/USDCV-WP-Ethereum_Solana_Canton_2026-09-30.pdf", ["route", "access", "settlement"])],
    },
    docs: [
      sourceRefRouteCapacity("SG-FORGE CoinVertible", "https://www.sgforge.com/product/coinvertible/"),
      sourceRefRouteCapacity(
        "USDCV white paper",
        "https://www.sgforge.com/wp-content/uploads/2025/06/USDCV-White-Paper_iXBRL-1.html",
      ),
    ],
    notes: ["White paper describes issuer-side redemption subject to KYC/AML and permitted-transferee checks"],
  },
  "buidl-blackrock": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "Redeemable at NAV through Securitize; public docs do not publish a separate redemption fee (50 bps annual management fee is charged separately)",
    ),
    docs: [
      sourceRefRouteCapacityAccess(
        "BlackRock BUIDL press release",
        "https://www.blackrock.com/corporate/newsroom/press-releases/article/corporate-one/press-releases/blackrock-introduces-buidl-the-blackrock-usd-institutional-digital-liquidity-fund",
      ),
      sourceRefRouteCapacityAccess("Securitize BUIDL", "https://securitize.io/blackrock/buidl"),
    ],
    notes: [
      "Restricted to qualified purchasers under SEC Reg D; redemptions processed through Securitize platform",
      "Modeled as days because the cited sources do not establish a completed same-day payout SLA across the full supply; separate conditional liquidity facilities do not guarantee full-supply T+0 settlement.",
    ],
  },
  "tusd-trueusd": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: "2026-10-07",
    settlementModel: "days",
    costModel: fixedFee(0, "TrueUSD charges no issuer mint/redemption fee; bank, wire and blockchain charges may be deducted and are not bounded here"),
    v9RouteCostTerms: { feeBpsMax: 0 },
    v9RouteReviewTerms: {
      settlementModel: "days",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["cost", "settlement"],
      rationale: "TrueUSD's zero issuer charge does not bound bank/wire deductions or blockchain costs and the terms expressly do not guarantee redemption rights. The FAQ's general one-business-day processing target is not a completed-payout guarantee.",
      reviewedAt: "2026-10-07",
      docs: [sourceRef("TrueUSD governing Terms of Use (modified 2024-01-11; reviewed 2026-10-07)", "https://app.tusd.io/terms-of-use", ["route", "fees", "settlement"])],
    },
    docs: [
      sourceRefFull("TrueUSD mint and redeem", "https://www.tusd.io/"),
      sourceRef(
        "TrueUSD Terms of Use, Fees (modified 2024-01-11; reviewed 2026-10-07)",
        "https://app.tusd.io/terms-of-use",
        ["route", "fees", "settlement"],
      ),
    ],
    notes: [
      "The Terms of Use Fees section states that the Company does not charge fees for minting or redeeming TrueUSD. The V9 ceiling covers issuer-charged redemption fees only; third-party bank/wire fees may be deducted before transfer and blockchain transaction costs remain holder-borne. The terms expressly do not guarantee redemption rights; a general one-business-day processing target is not a final-payment SLA.",
      "Minimum redemption is 1,000 TUSD, stated in the TrueUSD FAQ and enforced on Ethereum by burnMin().",
    ],
  },
  "u-united-stables": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: "2026-08-27",
    holderEligibility: "whitelisted-primary",
    settlementModel: "days",
    outputAssetType: "stable-basket",
    unresolvedOutputDisposition: "issuer-undisclosed",
    costModel: documentedVariableFee(
      "United Stables terms state that redemption fees are disclosed before the transaction and may change; the terms publish no fixed fee schedule", "undisclosed-reviewed",
    ),
    docs: [
      sourceRef("United Stables", "https://www.u.tech/", ["capacity"]),
      sourceRef("United Stables terms (last updated 2026-11-16)", "https://u.tech/resources/legal-policy/terms/", ["route", "fees", "access"]),
    ],
    notes: [
      "Output re-reviewed 2026-08-27: the terms define Eligible Assets as issuer-approved assets that may include USD, certain stablecoins, and other assets designated over time. They permit United Stables to satisfy a redemption with any eligible reserve asset, including cash, at its sole discretion. The terms do not name a complete guaranteed output set, so outputAssets is intentionally unset.",
      "Settlement re-reviewed 2026-12-22: redemption is a request the issuer processes, not a same-transaction contract payout. Where the terms publish no timeframe they promise only a reasonable period, so no payout maximum is claimed. The token contract has no redemption function for holders.",
    ],
  },
  "eurs-stasis": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: fixedFee(
      0,
      "STASIS Terms of Business section 8.8: no fees apply to redemption transactions and each EURS is redeemed at its EUR 1 par value. This is the issuer fee only; network transaction fees are separate",
    ),
    docs: [
      sourceRefRouteCapacity("STASIS transparency", "https://stasis.net/transparency"),
      sourceRef("STASIS website", "https://stasis.net/", ["route"]),
      sourceRef("STASIS Terms of Business, sections 8.8 and 8.12", "https://stasis.net/terms", ["route", "fees", "settlement"]),
    ],
    notes: ["STASIS initiates the euro bank transfer after receiving EURS in its treasury wallet and gives no deadline for bank credit."],
  },
  "brz-transfero": {
    ...issuerBase,
    capacityModel: { kind: "unquantified" },
    settlementModel: "days",
    reviewedAt: "2026-10-14",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "The BRZ Holder Terms v1.0, effective December 15, 2026, give onboarded Eligible Holders redemption through an Authorized Distributor, or directly with the issuer where permitted, with no issuer fee. They set no payout deadline and no funded capacity. Other Authorized Distributors may charge their own fees and network costs are separate, so the zero issuer fee is not an all-in cost ceiling. Days is a diagnostic category only, not a completed-payout guarantee.",
      reviewedAt: "2026-12-23",
      docs: [
        sourceRef("Transfero BRZ stablecoin (reviewed 2026-10-13)", "https://transfero.com/brz-stablecoin", ["route", "access"]),
        sourceRef(
          "BRZ Holder Terms v1.0 (effective December 15, 2026)",
          "https://framerusercontent.com/assets/liBuAfH3bbfKKLQtqzlgsZJQ8.pdf",
          ["route", "fees", "access"],
        ),
      ],
    },
    costModel: fixedFee(
      0,
      "BRZ Holder Terms v1.0 (effective December 15, 2026) section 5.4: the issuer charges no redemption fee and Transfero SPSAV Ltda. charges none at that date. Other Authorized Distributors may charge their own disclosed fees, and network costs are separate",
    ),
    docs: [
      sourceRefRouteCapacityAccess(
        "Transfero BRZ stablecoin",
        "https://transferopayments.zendesk.com/hc/en-001/articles/42892203357587-BRZ-The-Brazilian-Real-BRL-Stablecoin",
      ),
      sourceRef(
        "Transfero BRZ page (reviewed 2026-10-13)",
        "https://transfero.com/brz-stablecoin",
        ["route", "access"],
      ),
      sourceRef(
        "BRZ Holder Terms v1.0 (effective December 15, 2026)",
        "https://framerusercontent.com/assets/liBuAfH3bbfKKLQtqzlgsZJQ8.pdf",
        ["route", "fees", "access"],
      ),
    ],
    notes: [
      "The BRZ Holder Terms v1.0, effective December 15, 2026, set no issuer redemption fee and require onboarding with an Authorized Distributor or, where permitted, the issuer. They give no payout deadline or funded capacity, so Pharos publishes neither.",
    ],
  },
  "ylds-figure": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    v9RouteReviewTerms: {
      settlementModel: "days",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The August 6, 2026 prospectus supplement permits surrender processing to exceed 24 hours for congestion or technological reasons. Wire/ACH may take up to five days and stablecoin conversion/transfer may take up to ten days; these staged conditional statements do not establish an unconditional initial-request-to-completed-payout maximum.",
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef("Figure Certificate Company August 6, 2026 surrender supplement (reviewed 2026-10-09)", "https://cdn.figure.com/docs/markets/fcc-prospectus.pdf", ["route", "settlement"]),
      ],
    },
    costModel: fixedFee(
      0,
      "FCC imposes no surrender charge. Actual ACH pass-through fees are deducted from proceeds and unquantified; FCC or its affiliates pay blockchain charges for approved wallets, while invalid non-approved-wallet transfers remain holder-borne.",
    ),
    docs: [
      sourceRef("Figure YLDS overview", "https://www.figuremarkets.com/c/learn/ylds", [
        "route",
        "capacity",
        "access",
        "settlement",
      ]),
      sourceRefFull("Figure Certificate Company disclosures", "https://www.figuremarkets.com/disclosures/"),
      sourceRef(
        "Figure issuer-hosted prospectus and August 6, 2026 supplement (reviewed 2026-10-07)",
        "https://cdn.figure.com/docs/markets/fcc-prospectus.pdf",
        ["fees", "settlement"],
      ),
    ],
    notes: [
      "Zero describes the FCC surrender-charge component, not ACH net proceeds. FCC pays approved-wallet blockchain transaction charges; invalid transfers involving non-approved wallets are a separate cost scope.",
      "End-to-end payout remains coarse days. The 24-hour processing wording has technological exceptions; wire/ACH may take five days and stablecoin conversion/transfer may take ten days. These staged conditional statements are not unconditional completion scalars.",
    ],
  },
  "usdtb-ethena": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-12-18"),
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "Anchorage Covered Stablecoin Service Fee Schedule (2026-08-25): no Covered Stablecoin Service Fees are charged in connection with USDtb. This is the issuer fee only; holders remain responsible for gas or network fees",
    ),
    docs: [
      sourceRef(
        "Anchorage Covered Stablecoin Terms, section 6",
        "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-terms",
        ["route", "access", "capacity", "settlement"],
      ),
      sourceRef("USDtb mint and redeem", "https://docs.usdtb.money/mint-and-redeem", ["route", "access"]),
      sourceRef(
        "Anchorage Covered Stablecoin Service Fee Schedule (dated 2026-08-25; reviewed 2026-12-18)",
        "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule",
        ["fees"],
      ),
      sourceRef("USDtb October 2026 examination, Schedule II", "https://learn.anchorage.com/10.31.26_USDtb-Stablecoin-Attestation-Report.pdf", ["capacity"]),
      sourceRef("USDtb backing and supply", "https://usdtb.money/api/transparency/backing-and-supply/current", ["capacity"]),
      sourceRef("Securitize BUIDL redemption terms", "https://securitize.io/blackrock/buidl", ["capacity"]),
      sourceRef(
        "Circle BUIDL off-ramp for fund investors",
        "https://www.circle.com/pressroom/circle-announces-usdc-smart-contract-for-transfers-by-blackrocks-buidl-fund-investors",
        ["capacity"],
      ),
      sourceRef(
        "Securitize and Ethena BUIDL liquidity facility, including availability limits",
        "https://investors.securitize.io/news/news-details/2026/Securitize-and-Ethena-Launch-100-Million-Liquidity-Facility-for-BlackRocks-BUIDL/default.aspx",
        ["capacity"],
      ),
    ],
    notes: [
      "Anchorage redeems at par for clients only, subject to the fee schedule (no issuer fee; gas/network fees remain holder-borne). It may limit, delay or suspend requests and publishes no routine T+0/T+1 settlement window or immediate redemption floor.",
      "The 2026-10-31 examination reported 99.035% BUIDL and 0.965% demand deposits, with no USDC allocation. At 2026-12-18 14:28:47 UTC the issuer feed showed $331.48M BUIDL, $20.73M in assets in motion and 0.000458 USDC. These balances do not support the former 10% USDC buffer.",
      "BUIDL offers daily NAV redemption. Circle's off-ramp and the Securitize/Ethena facility serve eligible fund investors. The facility launched with $25M USDC and has a conditional $100M maximum. Neither commits liquidity to USDtb holders.",
    ],
  },
  "pusd-plume": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    outputAssets: ["usdc-circle"],
    costModel: fixedFee(0, "Zero-fee mint/redeem at 1:1 for USDC per Plume documentation"),
    docs: [
      sourceRef("Plume pUSD docs", "https://docs.plume.org/plume/tokens/plume-usd", ["route", "capacity", "fees", "settlement"]),
      sourceRef("Plume pUSD page", "https://plume.org/pusd", ["route"]),
    ],
    notes: [
      "Payout identity reviewed 2026-09-30: Plume's pUSD docs specify native USDC redemption and no fiat conversion within Plume.",
      "Plume's pUSD documentation states redemptions to USDC can take up to 12 hours and may appear as pending (supporting same-day settlement; not an execution SLA).",
      "The documented 1:1 issuer route pays USDC. Vault composition and nominal supply reconciliation do not measure live redeemable capacity.",
    ],
  },
  "usdpt-western-union": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_EXIT_CREDIT_AT),
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "Anchorage Covered Stablecoin Service Fee Schedule (2026-08-25): no Covered Stablecoin Service Fees are charged in connection with USDPT. This is the issuer fee only; network, Western Union cash-out, and other third-party charges are separate",
    ),
    docs: [
      sourceRefFull(
        "Anchorage Digital Bank covered stablecoin terms",
        "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-terms",
      ),
      sourceRef("Anchorage stablecoin issuance", "https://www.anchorage.com/platform/stablecoin-issuance", ["route"]),
      sourceRef(
        "Anchorage USDPT reserve attestations",
        "https://www.anchorage.com/platform/usdpt-reserve-attestations-anchorage-digital",
        ["capacity"],
      ),
      sourceRef(
        "Anchorage and Western Union launch USDPT",
        "https://www.anchorage.com/insights/anchorage-digital-western-union-partner-launch-usdpt-federally-regulated-stablecoin-solana",
        ["route"],
      ),
      sourceRef(
        "Anchorage Covered Stablecoin Service Fee Schedule (dated 2026-08-25; reviewed 2026-10-03)",
        "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule",
        ["fees"],
      ),
    ],
    notes: [
      "Configured 2026-08-12: Anchorage Digital Bank N.A. is the federally regulated issuer that mints and redeems USDPT, and its Covered Stablecoin Terms state that presented tokens are redeemed at Par Value, so the issuer rail is the modeled holder exit rather than Solana secondary liquidity.",
      "Access is client-gated, not open: the terms state ADB 'redeems Covered Stablecoins exclusively from Clients' and 'does not redeem Covered Stablecoins from Non-Clients', so an ordinary Solana holder must first onboard to Anchorage.",
      "Settlement is modeled as days rather than the same-day issuer default because the terms commit only to 'commercially reasonable efforts to process redemption requests promptly' and publish no timeframe; the terms also let ADB 'refuse, suspend, or limit any redemption request in its discretion', including for liquidity management.",
      "Capacity stays documented-bound on full supply: the monthly Deloitte reserve attestations evidence backing but not immediately executable settlement liquidity, and no public API or on-chain view exposes a per-token redemption buffer.",
    ],
  },
};
