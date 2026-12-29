import type { RedemptionBackstopConfig } from "../shared";
import {
  documentedBoundSupplyFull,
  documentedVariableFee,
  undisclosedReviewedFee,
  fixedFee,
  issuerBase,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "../shared";
import {
  reviewedDirectRedemptionSupplyFull,
  reviewedIssuerApiExpansionSupplyFull,
} from "./shared";

/** Current VNX Global institutional route; VCHF adds its published CHF fee
 *  components independently below. */
const vnxGitbookBase: RedemptionBackstopConfig = {
  ...issuerBase,
  ...reviewedDirectRedemptionSupplyFull,
  reviewedAt: "2026-10-17",
  holderEligibility: "whitelisted-primary",
  settlementModel: "days",
  costModel: undisclosedReviewedFee(
    "At-par redemption through VNX Global Ltd. for verified institutional customers; the reviewed product pages do not establish an all-in redemption cost for VGBP",
  ),
  docs: [
    sourceRef(
      "VNX Global institutional minting and redemption (reviewed 2026-10-17)",
      "https://vnx.gitbook.io/vnx-global/institutional/products/minting-and-redemption",
      ["route", "capacity", "access", "settlement"],
    ),
    sourceRef(
      "VNX Global stablecoins and conditional at-par redemption",
      "https://vnx.gitbook.io/vnx-global/institutional/products/stablecoins",
      ["route", "capacity", "access", "settlement"],
    ),
    sourceRef("VNX Global website", "https://vnx.io/", ["route"]),
  ],
  v9RouteReviewTerms: {
    settlementModel: "days",
    scoringDisposition: "bounded-terms-gap",
    missingScoringFields: ["capacity", "settlement", "cost"],
    rationale:
      "The institutional product pages establish verified-customer access and a CHF/GBP 100,000 minimum transaction threshold, but no executable same-notional capacity floor or complete all-in cost. Fiat to the customer bank averages approximately one business day; eligibility, AML/ATF checks, operational controls and liquidity conditions still apply. An average is not a binding completion maximum or an unconditional settlement SLA.",
    reviewedAt: "2026-10-17",
    docs: [
      sourceRef(
        "VNX Global institutional minting and redemption",
        "https://vnx.gitbook.io/vnx-global/institutional/products/minting-and-redemption",
        ["route", "capacity", "access", "settlement"],
      ),
      sourceRef(
        "VNX Global stablecoins: governing terms and liquidity conditions",
        "https://vnx.gitbook.io/vnx-global/institutional/products/stablecoins",
        ["route", "capacity", "access", "settlement"],
      ),
    ],
  },
};

/** Historical AllUnity issuer-redemption shape; CHFAU has a separately reviewed fee policy below. */
const allunityBase: RedemptionBackstopConfig = {
  ...issuerBase,
  settlementModel: "days",
  ...reviewedDirectRedemptionSupplyFull,
  costModel: undisclosedReviewedFee("Direct 1:1 redemption through AllUnity; public fee schedule not disclosed"),
  docs: [
    sourceRefRouteCapacity("AllUnity whitepaper", "https://allunity.com/whitepaper/"),
    sourceRef("AllUnity trust center", "https://allunity.com/trust-center/", ["capacity"]),
  ],
};

export const NON_USD_AND_TOKENIZED_OFFCHAIN_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "itry-brix": {
    ...issuerBase,
    capacityModel: { kind: "unquantified" },
    reviewedAt: "2026-11-15",
    holderEligibility: "whitelisted-primary",
    settlementModel: "days",
    executionModel: "opaque",
    outputAssetType: "mixed-collateral",
    unresolvedOutputDisposition: "issuer-undisclosed",
    costModel: undisclosedReviewedFee("iTRY Token Terms section 15 permits request-specific fees and changes; no complete numeric all-in redemption fee schedule is published."),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale: "Eligible whitelisted customers may redeem for one TRY notional in issuer-selected supported digital assets. No exact funded same-notional capacity, complete payout identity set, unconditional completed-receipt maximum or all-in fee bound is established. Operational delays and issuer suspension remain possible.",
      reviewedAt: "2026-11-15",
      docs: [
        sourceRef("iTRY Token Terms sections 5, 7 and 15", "https://docs.brix.money/resources/terms-and-policies/itry-token-terms.md", ["route", "access", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("iTRY Token Terms sections 5, 7 and 15", "https://docs.brix.money/resources/terms-and-policies/itry-token-terms.md", ["route", "access", "fees", "settlement"]),
      sourceRef("Brix primary-market eligibility", "https://docs.brix.money/itry/eligibility.md", ["route", "access"]),
      sourceRef("Brix mint and redemption interface", "https://docs.brix.money/itry/mint-and-redemption.md", ["route", "access", "settlement"]),
    ],
  },
  "fusd-freedom-dollar": {
    ...issuerBase,
    capacityModel: { kind: "unquantified" },
    reviewedAt: "2026-12-22",
    holderEligibility: "any-holder",
    settlementModel: "queued",
    executionModel: "opaque",
    outputAssets: ["dai-makerdao"],
    costModel: documentedVariableFee(
      "Freedom Swap charges about 20 bps plus payout gas on stablecoin payouts (operator buy rate 1.002 read 2026-12-22). ZANO payouts carry a 2% spread, a 0.2% exchange fee and 0.01 ZANO. The operator can change these settings.",
      "documented-variable",
    ),
    docs: [
      sourceRef("Freedom Swap API", "https://freedomswap.com/docs/freedom-swap-api.md", ["route", "access", "fees", "settlement"]),
      sourceRef("Freedom Dollar FAQ", "https://www.freedomdollar.com/en/faq", ["route", "access"]),
    ],
  },
  "copm-minteo": {
    ...issuerBase,
    capacityModel: { kind: "supply-full", confidence: "documented-bound", basis: "issuer-term-redemption" },
    reviewedAt: "2026-12-18",
    accessModel: "issuer-api",
    holderEligibility: "verified-customer",
    settlementModel: "days",
    routeStatus: "unknown",
    routeExitCorrelation: "independent-issuer-rail",
    unresolvedOutputAssetKeys: ["fiat:COP"],
    unresolvedOutputDisposition: "reviewed-external",
    costModel: documentedVariableFee(
      "Minteo discloses customer-specific local tax withholding before each redemption. Customers pay outgoing wallet gas and their own outgoing bank fees; no complete issuer, bank, tax or network cost ceiling is published.",
      "documented-variable",
    ),
    v9RouteReviewTerms: {
      settlementModel: "days",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "Minteo's public documentation establishes manually approved business AML/KYC access, gross 1:1 COPM redemption, and API orders from the customer's own wallet to the customer's own bank account. The COP 10,000 minimum is a native-currency threshold, not a USD amount. No current executable capacity, unconditional completed bank-credit deadline or complete all-in redemption cost is established. The days category is conservative diagnostic metadata rather than a settlement SLA; fiat:COP requires admitted captured FX for valuation.",
      reviewedAt: "2026-11-15",
      docs: [
        sourceRef("Minteo tokenization and redemption, reviewed November 15 2026", "https://transparency.minteo.com/tokenizationAndRedemtion", ["route", "access", "fees"]),
        sourceRef("Minteo Create an Order API: customer wallet to own bank account, COPM minimum", "https://docs.minteo.com/orders/create-order", ["route", "access", "settlement"]),
      ],
    },
    docs: [
      sourceRef("Minteo 1:1 COPM redemption for approved customers", "https://transparency.minteo.com/tokenizationAndRedemtion", ["route", "capacity", "access", "fees"]),
      sourceRef("Minteo Create an Order API: customer wallet to own bank account, COPM minimum", "https://docs.minteo.com/orders/create-order", ["route", "access", "settlement"]),
    ],
  },
  "cadc-cad-coin": {
    ...issuerBase,
    holderEligibility: "whitelisted-primary",
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: fixedFee(
      0,
      "Loon's support centre states no fees from Loon and that standard on-chain gas applies per transaction. This is the issuer fee only; partner-ramp, bank, and network charges are not promised to be zero",
    ),
    docs: [
      sourceRefRouteCapacity("CADC FAQ", "https://faq.paytrie.com/col/cadc-faqs"),
      sourceRef("Loon website", "https://loon.finance/", ["route"]),
      sourceRef("Loon support centre (reviewed 2026-10-03)", "https://loon.finance/support-centre/", ["fees"]),
      sourceRef("Loon Terms of Service section 17(j) on order timing", "https://loon.finance/terms-of-service", ["settlement"]),
      sourceRef(
        "OSC decision on CADC Reserve Trust and Loon Payments (October 22, 2026)",
        "https://www.osc.ca/en/securities-law/orders-rulings-decisions/cadc-reserve-trust-and-loon-payments-inc",
        ["route", "access"],
      ),
    ],
  },
  "vgbp-vnx": {
    ...vnxGitbookBase,
    reviewedAt: "2026-10-20",
    costModel: {
      ...documentedVariableFee(
        "VNX Global Terms Annex III(C) charges GBP 30 for a GBP SWIFT withdrawal from the platform account. The separate 3% unused-funds charge depends on cumulative account funding above USD 100,000-equivalent and less than 75% usage; Annex III(A)'s 2% conversion fee applies to a separate instructed service. Account-history, payout-rail, network and third-party charges remain scenario-dependent and unbounded.",
        "formula",
      ),
      feeComponents: [{ currency: "GBP", terms: { flatAmount: 30 } }],
    },
    docs: [
      ...vnxGitbookBase.docs!,
      sourceRef(
        "VNX Global Terms Annex III(C), GBP SWIFT fee reviewed 2026-10-20",
        "https://prod-global-terms.s3.sa-east-1.amazonaws.com/VNX-Global-Terms.pdf",
        ["route", "fees", "access", "settlement"],
      ),
    ],
  },
  "vchf-vnx": {
    ...vnxGitbookBase,
    reviewedAt: "2026-10-17",
    costModel: {
      ...documentedVariableFee(
        "VNX Global Terms Annex III(C) charges CHF 30 for a CHF SWIFT withdrawal from the platform account. The separate 3% unused-funds charge depends on cumulative account funding above USD 100,000-equivalent and less than 75% usage; Annex III(A)'s 2% conversion fee applies to a separate instructed service. Account-history, payout-rail, network and third-party charges remain scenario-dependent and unbounded.",
        "formula",
      ),
      feeComponents: [{ currency: "CHF", terms: { flatAmount: 30 } }],
    },
    docs: [
      ...vnxGitbookBase.docs!,
      sourceRef(
        "VNX Global current VCHF terms and fee schedule (fee review retained 2026-10-09)",
        "https://prod-global-terms.s3.sa-east-1.amazonaws.com/VNX-Global-Terms.pdf",
        ["route", "fees", "access", "settlement"],
      ),
      sourceRef(
        "Current VCHF institutional platform",
        "https://vnx.io/swiss-franc",
        ["route", "access"],
      ),
    ],
  },
  "tryb-bilira": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: documentedVariableFee(
      "BiLira Kripto listed bank transfers in both directions as free on 2026-10-05. Crypto withdrawal fees vary by network. Gas, currency conversion, third-party commissions and taxes may add to the cost of redeeming TRYB.", "documented-variable",
    ),
    docs: [
      sourceRefRouteCapacity("BiLira TRYB page", "https://www.bilira.co/en/product/tryb-stablecoin"),
      sourceRef("BiLira Kripto deposit/withdrawal tariff (reviewed 2026-10-05)", "https://kripto.bilira.co/komisyonlar-ve-ucretler/ucretler", ["fees"]),
      sourceRef("BiLira TRYB Terms of Use section 3.2 on bank withdrawals", "https://www.bilira.co/en/legal-information/tryb-terms-of-use", ["settlement"]),
    ],
  },
  "tgbp-tokenised": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "Direct 1:1 redemption through BCP Technologies Ltd; public fee schedule not disclosed",
    ),
    docs: [
      sourceRef("Tokenised GBP website", "https://www.tokenisedgbp.com/", ["route", "capacity", "settlement"]),
      sourceRef("tGBP audit", "https://www.openzeppelin.com/news/tgbp-audit", ["route"]),
    ],
  },
  "jpyc-jpyc": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    costModel: fixedFee(
      0,
      "JPYC EX states that registered users redeem 1 JPYC for JPY 1 with no redemption fee; users still pay blockchain gas when sending JPYC",
    ),
    docs: [
      sourceRef("JPYC pre-contract disclosure revised 2026-09-24", "https://jpyc.co.jp/legal/pre-contract-disclosure.pdf", ["route", "access", "fees", "settlement"]),
      sourceRef("JPYC funds-transfer terms", "https://jpyc.co.jp/legal/terms.pdf", ["route", "access", "fees", "settlement"]),
      sourceRef("JPYC EX", "https://ex.jpyc.co.jp/", ["route", "fees", "access", "settlement"]),
      sourceRef("JPYC launch announcement", "https://corporate.jpyc.co.jp/news/posts/jpyc-ex-launch", [
        "route",
        "capacity",
        "access",
        "settlement",
      ]),
    ],
  },
  "axcnh-anchorx": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    accessModel: "issuer-api",
    holderEligibility: "whitelisted-primary",
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "Direct 1:1 AnchorX redemption for CNH; the Terms of Service reserve the right to implement fees and publish no all-in fee bound",
    ),
    reviewedAt: "2026-10-02",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "AnchorX's Terms of Service and disclosure pages were re-opened on 2026-10-02. The terms limit services to Professional Investors, reserve the right to implement fees, and permit access suspension or termination at any time for any reason; no public terms establish executable capacity at the scoring notional, bank-credit settlement timing, or all-in redemption cost.",
      reviewedAt: "2026-10-02",
      docs: [
        sourceRef("AnchorX Terms of Service (undated; reviewed 2026-10-02)", "https://www.anchorx.org/terms", ["route", "access", "fees"]),
        sourceRef("AnchorX transparency disclosure", "https://www.anchorx.org/transparency", ["route"]),
      ],
    },
    docs: [
      sourceRef("AnchorX Terms of Service (undated; reviewed 2026-10-02)", "https://www.anchorx.org/terms", ["route", "access", "fees"]),
      sourceRef("AnchorX transparency disclosure", "https://www.anchorx.org/transparency", ["route"]),
      sourceRef("AnchorX served Terms, sections 2-4: Professional Investors under SFO Schedule 1 Part 1 only, age 18 or older, account credentials (undated; access reviewed 2026-11-06)", "https://anchorx.org/assets/index-58bf9fd6.js", ["access"]),
      sourceRef("AnchorX authenticated subscription/redemption portal (undated; access reviewed 2026-11-06)", "https://onlineportal.anchorx.org/login", ["access"]),
    ],
  },
  "idrt-rupiah-token": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    routeStatus: "unknown",
    costModel: {
      ...documentedVariableFee(
        "Issuer redemption fee is 0.5% plus an IDR 6,500 bank-transfer charge when applicable",
        "formula",
      ),
      feeBpsMin: 50,
      feeComponents: [{ currency: "IDR", terms: { flatAmount: 6_500 } }],
    },
    docs: [
      sourceRefRouteCapacity("Rupiah Token website", "https://www.rupiahtoken.com/"),
      sourceRef(
        "Rupiah Token IDRT-to-IDR withdrawal fee FAQ",
        "https://rupiahtoken.com/faq/berapa-biaya-pencairan-idrt-ke-idr",
        ["fees"],
      ),
      sourceRef(
        "IDRT verified-customer withdrawal process",
        "https://rupiahtoken.com/faq/bagaimana-cara-withdraw-idrt-yang-saya-miliki-di-rupiahtoken-com",
        ["route", "access"],
      ),
      sourceRef(
        "IDRT queue-dependent bank receipt",
        "https://rupiahtoken.com/faq/berapa-waktu-yang-dibutuhkan-hingga-rupiah-masuk-ke-rekening-bank-saya",
        ["settlement"],
      ),
      sourceRef(
        "IDRT business hours and national-holiday closure",
        "https://rupiahtoken.com/faq/apakah-layanan-pencairan-idrt-aktif-24-jam",
        ["settlement"],
      ),
      sourceRef("Rupiah Token sign-in page, no account form (read 2026-12-23)", "https://rupiahtoken.com/signin", ["access"]),
    ],
  },
  "idrx-idrx": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedIssuerApiExpansionSupplyFull,
    costModel: {
      ...documentedVariableFee(
        "IDRX lists a base fee of IDR 5,000 via BI-FAST for payouts below IDR 250,000,000 and IDR 35,000 via RTGS for larger payouts, including those at the threshold. Some banks require RTGS for smaller amounts. The total depends on the bank, the amount and the number of transfers.",
        "formula",
      ),
      feeComponents: [{ currency: "IDR", terms: { flatAmount: 35_000 } }],
    },
    docs: [
      sourceRef("IDRX redeem IDR guide", "https://docs.idrx.co/services/redeem-idr", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "IDRX redeem request API",
        "https://docs.idrx.co/api/transaction-api/post-api-transaction-redeem-request",
        ["route", "access", "settlement"],
      ),
      sourceRef("IDRX fees", "https://docs.idrx.co/services/fees", ["fees", "settlement"]),
      sourceRef(
        "IDRX additional redemption fees depend on receiving bank and amount",
        "https://docs.idrx.co/api/transaction-api/get-api-transaction-get-additional-fees",
        ["fees"],
      ),
    ],
  },
  "mxnb-juno": {
    ...issuerBase,
    ...reviewedIssuerApiExpansionSupplyFull,
    reviewedAt: "2026-12-23",
    unresolvedOutputAssetKeys: ["fiat:MXN"],
    unresolvedOutputDisposition: "reviewed-external",
    holderEligibility: "verified-customer",
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "The issuer's May 2026 disclosure charges no fee for ordinary 1:1 redemption into Mexican pesos, but says bank transfer charges may apply without stating an amount",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "Juno documents 1:1 MXNB redemption for Mexican pesos with a 100 MXNB minimum and account-specific withdrawal limits, but no public terms establish the scored notional's executable limit, a bank-receipt deadline or the all-in cost with bank charges.",
      reviewedAt: "2026-12-23",
      docs: [
        sourceRef("Juno MXNB redemption guide (updated 2026-12-18)", "https://docs.bitso.com/juno/docs/redeem-your-mxnb-tokens", ["route", "access"]),
      ],
    },
    docs: [
      sourceRef("Juno MXNB redemption guide (updated 2026-12-18)", "https://docs.bitso.com/juno/docs/redeem-your-mxnb-tokens", ["route", "access"]),
      sourceRef("MXNB whitepaper: 1:1 peso redemption for onboarded businesses", "https://assets-prod.mxnb.mx/commons/whitepaper.pdf", ["route", "capacity", "access"]),
      sourceRef("Juno MXNB and USD stablecoin conversions", "https://docs.bitso.com/juno/docs/conversions-between-mxnb-and-usd-stablecoins", ["route"]),
      sourceRef("MXNB issuer disclosure (May 5, 2026): redemption terms and costs, pages 36-38", "https://buildwithjuno.com/Nvio_El%20Salvador_DIR_%2005.05.2026.pdf", ["route", "fees", "settlement", "access"]),
      sourceRef("MXNB transparency", "https://mxnb.mx/transparency", ["capacity"]),
      sourceRef("Juno production access for KYC-approved businesses", "https://docs.bitso.com/juno/docs/getting-started-stablecoin-operations", ["access"]),
    ],
  },
  "europ-schuman": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    accessModel: "manual",
    holderEligibility: "verified-customer",
    costModel: fixedFee(
      0,
      "EURØP tokens can be redeemed and exchanged for the underlying legal tender currency at any time, as described in the Right to Redemption above, without fees.",
    ),
    docs: [
      sourceRefRouteCapacity("EUROP white paper", "https://schuman.io/wp-content/uploads/2025/02/EUROP-White-Paper_1.3.pdf"),
      sourceRef("EUROP white paper v1.7", "https://schuman.io/wp-content/uploads/EUROP-White-Paper.pdf", ["fees"]),
      sourceRef("Schuman reserve audits", "https://schuman.io/reserve-attestations/", ["capacity"]),
      sourceRef(
        "Schuman current Redemption Policy and token/platform terms (retrieved 2026-10-20)",
        "https://schuman.io/legal-center/",
        ["route", "access", "settlement", "fees"],
      ),
    ],
  },
  "eurau-allunity": {
    ...allunityBase,
    costModel: fixedFee(
      0,
      "AllUnity's ecosystem page states institutions can mint and redeem AllUnity stablecoins at no cost. This is the currently advertised issuer fee only: the governing terms defer issuance and redemption fees to a separate fee schedule, and holders pay third-party blockchain gas",
    ),
    docs: [
      sourceRefRouteCapacity("AllUnity whitepaper", "https://allunity.com/whitepaper/"),
      sourceRef("AllUnity trust center", "https://allunity.com/trust-center/", ["capacity"]),
      sourceRef("AllUnity ecosystem (reviewed 2026-10-03)", "https://allunity.com/ecosystem", ["fees"]),
      sourceRef("AllUnity Mint Platform terms, annex section 2.2 on bank payment", "https://framerusercontent.com/assets/LL1R6F0Eu0cvvBOEaZSA3z0BAI.pdf", ["settlement"]),
      sourceRef("AllUnity Redemption Policy section 4.3 for other holders", "https://framerusercontent.com/assets/keEVPCLx5HJ504alVRJUCVRjBz0.pdf", ["settlement"]),
    ],
  },
  "chfau-allunity": {
    ...allunityBase,
    reviewedAt: "2026-10-02",
    costModel: fixedFee(
      0,
      "AllUnity Redemption Policy section 3.5: the issuer does not charge administrative, processing, or redemption fees; holders pay third-party blockchain gas.",
    ),
    docs: [
      sourceRefRouteCapacity("AllUnity whitepaper", "https://allunity.com/whitepaper/"),
      sourceRef("AllUnity trust center", "https://allunity.com/trust-center/", ["capacity"]),
      sourceRef(
        "AllUnity Redemption Policy, sections 3.5 and 4.3",
        "https://framerusercontent.com/assets/keEVPCLx5HJ504alVRJUCVRjBz0.pdf",
        ["fees", "settlement"],
      ),
      sourceRef("AllUnity Mint Platform terms, annex section 2.2 on bank payment", "https://framerusercontent.com/assets/LL1R6F0Eu0cvvBOEaZSA3z0BAI.pdf", ["settlement"]),
    ],
  },
  "usda-anzens": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    costModel: {
      ...documentedVariableFee(
        "Anzens Terms section 15(e) publishes a $30 domestic-wire fee and $70 international-wire fee. Burning also incurs variable Cardano gas; additional banking, custody, ACH and partner fees may apply. These are published components, not an all-in cost ceiling",
        "formula",
      ),
    },
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["cost", "settlement"],
      rationale:
        "The published wire schedule does not bound gas and additional applicable fees. Section 12 targets USDA account credit within two business days and withdrawal processing within three business days, but expressly allows delay and excludes the receiving bank's time. Neither target is a binding end-to-end settlement SLA or a justified five-business-day guarantee.",
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef("Anzens Terms revised April 14, 2025, sections 12 and 15", "https://www.anzens.com/landing/terms-and-conditions", ["route", "access", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("Anzens website", "https://www.anzens.com/", ["route", "capacity", "settlement"]),
      sourceRef("Anzens Terms revised April 14, 2025, sections 12 and 15", "https://www.anzens.com/landing/terms-and-conditions", ["route", "access", "fees", "settlement"]),
    ],
  },
  "usdrf-realfi": {
    ...issuerBase,
    reviewedAt: "2026-11-15",
    accessModel: "manual",
    holderEligibility: "whitelisted-primary",
    settlementModel: "queued",
    capacityModel: { kind: "unquantified" },
    costModel: undisclosedReviewedFee(
      "RealFi Reserve's Institutional Minting Agreement section 7 says it currently charges no fee of its own but may charge fees disclosed when an order is initiated. Cardano network, wallet and bank charges are separate. No fee schedule or all-in cost ceiling is published.",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "The July 23, 2026 Institutional Minting Agreement limits direct redemption to whitelisted institutional Mint Users of RealFi Reserve Ltd. at one U.S. dollar, or an equivalent Eligible Asset, per USDrf less applicable fees. RealFi's redemption FAQ describes a human-approved first-in-first-out queue under daily and monthly throttle limits whose amounts are unpublished; timing depends on queue position and reserve composition and is not guaranteed within any window. Section 8 promises only commercially reasonable processing efforts and permits suspension on a reserve adequacy or liquidity breach, and section 9 lets the issuer set or change limits at its discretion. No executable same-notional capacity, completed-payout maximum or all-in cost bound is established.",
      reviewedAt: "2026-11-15",
      docs: [
        sourceRef("RealFi FAQ: How can I redeem USDrf?", "https://docs.realfi.co/frequently-asked-questions/how-can-i-redeem-usdrf", ["route", "access", "capacity", "settlement"]),
        sourceRef("USDrf Institutional Minting Agreement, July 23, 2026, sections 7-9", "https://docs.realfi.co/essential-policies/usdrf-institutional-minting-agreement", ["route", "access", "capacity", "settlement", "fees"]),
      ],
    },
    docs: [
      sourceRef("RealFi FAQ: How can I redeem USDrf?", "https://docs.realfi.co/frequently-asked-questions/how-can-i-redeem-usdrf", ["route", "access", "capacity", "settlement"]),
      sourceRef("USDrf Institutional Minting Agreement, July 23, 2026, sections 1-2 and 6-10", "https://docs.realfi.co/essential-policies/usdrf-institutional-minting-agreement", ["route", "access", "capacity", "settlement", "fees"]),
      sourceRef("USDrf Terms, July 23, 2026, sections 2 and 4: no direct redemption claim without an issuer account", "https://docs.realfi.co/essential-policies/usdrf-terms-of-use", ["access"]),
      sourceRef("RealFi peg stability: queued institutional path, market-maker PSM and circuit breakers", "https://docs.realfi.co/glass-box-approach/peg-stability", ["route", "capacity", "settlement"]),
    ],
  },
  "cash-phantom": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: {
      ...documentedVariableFee("Phantom Cash: standard ACH withdrawal to a US bank account at 1:1 is free (US except New York) and Fast ACH costs $1.00 plus 0.75%. Swaps from Cash into USDC are free; into USDT, USDG or PYUSD on Solana they cost 0.85%.", "documented-variable"),
      feeBpsMax: 85,
    },
    docs: [
      sourceRefRouteCapacity("CASH overview", "https://www.usecash.xyz/"),
      sourceRefRouteCapacityFees("Bridge issuance FAQ", "https://apidocs.bridge.xyz/platform/issuance/faq"),
      sourceRef("Phantom Cash fees", "https://help.phantom.com/hc/en-us/articles/44800531617939-Cash-fees", ["fees"]),
      sourceRef("Bridge Stablecoin Terms section 3 on redemption processing", "https://bridge.xyz/legal/bridge-stablecoin-terms/bridge-building-inc", ["settlement"]),
    ],
  },
  "sbc-brale": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    accessModel: "issuer-api",
    holderEligibility: "verified-customer",
    settlementModel: "days",
    costModel: documentedVariableFee(
      "Brale publishes bank-payout usage fees of $0.50 per standard ACH, $1 per same-day ACH, $2 per FedNow, $20 per wire and $25 per international wire. Onchain transfers cost actual gas plus 20%. The Business User Agreement retains account-specific fees and discretionary pricing changes; no uniform all-in basis-point fee or maximum is established",
      "formula",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "Brale's Business User Agreement (updated 2026-05-27), sections 3.2 and 3.5, permits discretionary redemption delays and account transaction limits. Current public pricing discloses ACH/FedNow/wire fees and actual gas plus 20%, but the reviewed materials do not establish scored-notional capacity, an end-to-end settlement SLA or a complete payout cost ceiling.",
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef("Brale business user agreement (updated 2026-05-27)", "https://brale.xyz/legal/business-user-agreement", ["route", "capacity", "access", "settlement", "fees"]),
        sourceRef("Brale pricing", "https://brale.xyz/pricing", ["fees"]),
      ],
    },
    docs: [
      sourceRefRouteCapacity("SBC stablecoin page", "https://brale.xyz/stablecoins/SBC"),
      sourceRef("Brale pricing", "https://brale.xyz/pricing", ["fees"]),
      sourceRef("Brale Business User Agreement, May 27, 2026, sections 2.1-2.5 and 3.2: accepted and verified incorporated US businesses where authorized; individuals and sole proprietors excluded (access reviewed 2026-11-06)", "https://brale.xyz/legal/business-user-agreement", ["access"]),
      sourceRef("Brale API Services Schedule, May 27, 2026: opted-in Program Partners use authenticated API or Portal (access reviewed 2026-11-06)", "https://brale.xyz/legal/api-services-schedule", ["access"]),
    ],
  },
  "m-m0": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: documentedVariableFee(
      "MXON's public service terms require separate written counterparty agreements, and M0's primary-market liquidity guide requires issuer onboarding; neither retrieved disclosure publishes a binding direct M institutional redemption fee or all-in cost maximum. SwapFacility no-trading-fee extension conversions and onchain minter-debt burns are different routes", "documented-variable",
    ),
    docs: [
      sourceRefRouteCapacityAccess("M0 FAQ", "https://www.m0.org/faq"),
      sourceRef("M0 Dashboard", "https://dashboard.m0.org/", ["capacity"]),
      sourceRef("MXON website terms: separate counterparty service agreements (observed 2026-10-10T23:34:49Z; L31M)", "https://www.mxon.co/terms-of-use", ["fees", "access", "settlement"]),
      sourceRef("M0 primary-market issuer onboarding and distinct SwapFacility conversions (observed 2026-10-10T23:34:49Z; L31M)", "https://docs.m0.org/build/accessing-liquidity", ["fees", "access"]),
    ],
  },
  "fusd-finchain": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-05-24"),
    outputAssets: ["usdt-tether"],
    settlementModel: "days",
    v9RouteReviewTerms: {
      businessDayTerms: {
        businessDays: 3, calendarId: "hong-kong-banking",
        cutoff: { time: "08:00", timezone: "Asia/Hong_Kong" },
        assurance: "target", conditional: true,
        conditions: ["Universal FUSD-to-USDT redemption is described as typically completed within one business day but may take up to three business days (UTC+8); this is an operational timing statement, not a binding unconditional payment guarantee"],
        accessPrerequisites: ["Completed KYC/KYB and all account settings, including upgrading the wallet to FinPass ID if needed", "Redemption order created and FUSD payment completed"],
        startEvent: "FUSD-paid universal redemption order included in Hong Kong business-day processing; requests after 08:00 Hong Kong time roll to the next business day",
      },
      reviewedAt: "2026-10-11",
      docs: [
        sourceRef("FinChain universal FUSD-to-USDT redemption: KYC/KYB, funded order and operational one-to-three-business-day timing; reviewed by Sol curation campaign 2026-10-11 (P7MidasFusdSettlement)", "https://finchain.gitbook.io/finchain-docs/en/fusd/fusd-token/redeem.md", ["settlement", "access"]),
        sourceRef("FinChain Hong Kong business-day processing, 08:00 cutoff and next-business-day rollover; reviewed by Sol curation campaign 2026-10-11 (P7MidasFusdSettlement)", "https://finchain.gitbook.io/finchain-docs/en/fusd/fusd-token/cut-off-time.md", ["settlement"]),
      ],
    },
    costModel: fixedFee(
      50,
      "FinChain's FUSD fees page states a 50 bps (0.5%) redemption fee is charged on each transaction and deducted from the FUSD redeemed. It does not cover bank or network charges and does not resolve the documented USDT payout identity",
    ),
    docs: [
      sourceRefRouteCapacityAccess("FUSD introduction", "https://finchain.gitbook.io/finchain-docs/en/fusd/introduction"),
      sourceRef("FUSD reserves", "https://finchain.gitbook.io/finchain-docs/en/fusd/introduction/fusd-reserves", [
        "capacity",
        "settlement",
      ]),
      sourceRef("FUSD token", "https://finchain.gitbook.io/finchain-docs/en/fusd/fusd-token", ["route"]),
      sourceRef(
        "FUSD fees (reviewed 2026-10-03)",
        "https://finchain.gitbook.io/finchain-docs/en/fusd/fusd-token/fees",
        ["fees"],
      ),
      sourceRef("FUSD website", "https://fusd.finchain.global/", ["fees", "access"]),
    ],
  },
  "musd-metamask": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: undisclosedReviewedFee(
      "MetaMask USD is issued 1:1 by Bridge on top of M0 reserve infrastructure; public redemption fees are not disclosed",
    ),
    docs: [
      sourceRefRouteCapacity("MetaMask USD announcement", "https://metamask.io/news/introducing-metamask-usd-your-dollar-your-wallet"),
      sourceRefRouteCapacityFees("Bridge issuance FAQ", "https://apidocs.bridge.xyz/platform/issuance/faq"),
      sourceRef("Bridge Stablecoin Terms section 3 on redemption processing", "https://bridge.xyz/legal/bridge-stablecoin-terms/bridge-building-inc", ["settlement"]),
      sourceRef("M0 FAQ", "https://www.m0.org/faq", ["capacity", "access"]),
    ],
  },
  "thbill-theo": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    costModel: documentedVariableFee(
      "KYC/KYB-gated redemption pays USDC or USDT; current thBILL documents do not establish an all-in numeric redemption fee", "documented-variable",
    ),
    docs: [
      sourceRef("Theo thBILL payout documentation (reviewed 2026-09-30)", "https://docs.theo.xyz/products/thbill/mint-and-redeem.md", ["route", "access"]),
      sourceRef("Theo thBILL product documentation: instant minting and T+1 redemption", "https://docs.theo.xyz/products/thbill.md", ["route", "access", "settlement"]),
      sourceRef("Theo thBILL product page: advertised T+0 settlement", "https://theo.xyz/thbill", ["route", "access", "settlement"]),
    ],
  },
  "eurcv-societe-generale-forge": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "Redeemable 1:1 in EUR directly with SG-FORGE; public fee schedule not disclosed",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The September 30, 2026 white paper I.07 grants EEA-resident holders redemption at par. Five Business Days bounds acknowledgement only. After successful KYC/AML, sanctions and other controls and applicable token delivery, the issuer will transfer Euro to the holder's cash account no later than the last Business Day of the month following the month controls completed. Controls have no published completion maximum. This conditional month-end payment commitment cannot be represented by a fixed businessDays or elapsed-second value; no scalar or unconditional request-to-completion guarantee is inferred.",
      reviewedAt: "2026-11-06",
      docs: [sourceRef("EURCV white paper v2.2, September 30, 2026, I.07: conditional month-end cash-account payment", "https://www.sgforge.com/wp-content/uploads/2026/12/EURCV-whitepaper-30092026.pdf", ["route", "access", "settlement"])],
    },
    docs: [
      sourceRefRouteCapacity("SG-FORGE CoinVertible", "https://www.sgforge.com/product/coinvertible/"),
      sourceRef(
        "EURCV white paper (notification date 2024-05-30; reviewed 2026-10-07)",
        "https://www.sgforge.com/wp-content/uploads/2025/10/EURCV-White-Paper_iXBRL_202510.html",
        ["route", "capacity", "access", "settlement"],
      ),
    ],
  },
  "eure-monerium": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    costModel: fixedFee(
      0,
      "Monerium's October 15, 2026 EURe SEPA disclosure states zero Monerium fees, but explicitly leaves third-party and onchain transaction costs outside that issuer fee",
    ),
    docs: [
      sourceRefRouteCapacity("EURe MiCA white paper", "https://monerium.com/whitepapers/eure-whitepaper.xhtml"),
      sourceRef(
        "Monerium EURe SEPA fees and third-party-cost disclosure, October 15, 2026",
        "https://monerium.com/blog/2026/supply-and-borrow-regulated-euros-on-arbitrum-with-eure/",
        ["route", "fees", "settlement"],
      ),
      sourceRef(
        "Monerium Business Terms, sections 4 and 14",
        "https://monerium.com/policies/business-terms-of-service/",
        ["route", "access", "fees", "settlement"],
      ),
    ],
  },
  "emxn-telcoin": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-08-13"),
    settlementModel: "days",
    executionModel: "opaque",
    outputAssetType: "stable-single",
    unresolvedOutputAssetKeys: ["fiat:MXN"],
    unresolvedOutputDisposition: "reviewed-external",
    capacityModel: { kind: "supply-full", confidence: "documented-bound", basis: "issuer-term-redemption" },
    costModel: fixedFee(
      15,
      "Telcoin eXYZ Terms of Use section 24 (dated 2026-06-30; reviewed 2026-10-03): Telcoin LLC redeems eXYZs for their equivalent value minus a 0.15% redemption fee. This is the issuer fee only; wire, international-transfer, expedited-processing, and other partner charges are passed through and unquantified",
    ),
    holderEligibility: "verified-customer",
    routeExitCorrelation: "independent-issuer-rail",
    docs: [
      sourceRef("Telcoin Digital Cash", "https://www.telco.in/en/digital-cash", ["route", "access", "capacity"]),
      sourceRefFull("Telcoin eXYZ Terms of Use", "https://www.telco.in/en/terms-of-use"),
      sourceRef("Telcoin eXYZ Terms, redemption policy", "https://www.telco.in/index.html/terms-of-use", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef("eMXN Polygon contract page", "https://polygonscan.com/token/0x68727e573d21a49c767c3c86a92d9f24bd933c99", [
        "route",
        "access",
      ]),
      sourceRef("Telcoin wallet", "https://wallet.telco.in/", ["route", "access", "settlement"]),
    ],
  },
};
