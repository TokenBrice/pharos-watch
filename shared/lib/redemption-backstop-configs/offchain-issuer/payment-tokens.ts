import type { RedemptionBackstopConfig, ReviewedRedemptionTerms } from "../shared";
import {
  documentedBoundSupplyFull,
  documentedVariableFee,
  fixedFee,
  undisclosedReviewedFee,
  issuerBase,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
} from "../shared";
import {
  reviewedDirectRedemptionSupplyFull,
  REVIEWED_COVERAGE_EXPANSION_AT,
  REVIEWED_MAJOR_ISSUER_REDEMPTION_AT,
  REVIEWED_STABLECOIN_AUDIT_AT,
} from "./shared";

// Keep the percentage distinct from its fee minimum, and that minimum
// distinct from the $100,000 redemption minimum.
export const USDT_REVIEWED_REDEMPTION_TERMS: ReviewedRedemptionTerms = {
  compactFeeBasis: {
    feeBasis: "0.10%, with a minimum fee of $1,000",
    termsClock: "config",
  },
  config: {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: REVIEWED_MAJOR_ISSUER_REDEMPTION_AT,
    settlementModel: "days",
    costModel: {
      ...documentedVariableFee("0.10% with a $1,000 minimum", "documented-variable"),
      // T1: the issuer fee page states the redemption fee outright — 0.10%
      // (greater of that or $1,000) — a citable documented ceiling.
      feeBpsMax: 10,
    },
    v9RouteCostTerms: { minFeeUsd: 1_000 },
    v9RouteReviewTerms: {
      minRedeemUsd: 100_000,
      settlementModel: "days",
    },
    docs: [
      sourceRef("Tether Transparency", "https://tether.to/en/transparency", ["capacity"]),
      sourceRef("Tether legal terms", "https://tether.to/en/legal/", ["route", "capacity", "access", "settlement"]),
      sourceRef("Tether fees", "https://tether.to/en/fees/", ["fees", "access"]),
    ],
  },
};

export const PAYMENT_TOKEN_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "usdt-tether": USDT_REVIEWED_REDEMPTION_TERMS.config,
  "pathusd-bridge": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_COVERAGE_EXPANSION_AT),
    outputAssets: ["usdc-circle"],
    settlementModel: "days",
    routeStatus: "open",
    costModel: undisclosedReviewedFee(
      "Bridge-supported pathUSD exchange/redemption uses Bridge rails; public materials reviewed do not publish one fixed pathUSD redemption fee",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale: "Eligible Bridge users have a documented USDC redemption route, but no funded same-notional amount or complete cost ceiling is established. Bridge's two-business-day processing term starts after compliance determination and does not guarantee completed USDC receipt. Neither same-day settlement nor a two-business-day completed-payout SLA is inferred.",
      reviewedAt: "2026-10-14",
      docs: [
        sourceRef("Bridge stablecoin terms, redemption processing after compliance (reviewed 2026-10-14; undated primary page)", "https://www.bridge.xyz/legal/bridge-stablecoin-terms/bridge-building-inc", ["route", "access", "settlement"]),
        sourceRef("Tempo pathUSD USDC redemption endpoint", "https://tempo.xyz/developers/docs/protocol/exchange/quote-tokens", ["route"]),
      ],
    },
    docs: [
      sourceRef("Tempo mainnet pathUSD payout (reviewed 2026-09-30)", "https://tempo.xyz/developers/docs/protocol/exchange/quote-tokens", ["route"]),
      sourceRef("Tempo pathUSD docs", "https://docs.tempo.xyz/protocol/exchange/pathUSD", ["route", "access", "fees"]),
      sourceRef("Bridge issuance FAQ", "https://apidocs.bridge.xyz/platform/issuance/faq", [
        "capacity",
        "settlement",
        "fees",
      ]),
    ],
  },
  "gbpe-monerium": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_COVERAGE_EXPANSION_AT),
    holderEligibility: "issuer-discretionary",
    settlementModel: "queued",
    v9RouteReviewTerms: { settlementModel: "queued" },
    costModel: undisclosedReviewedFee(
      "GBPe redemption requires an additional non-EUR contract; public business terms permit fees but publish no complete applicable GBP fee ceiling",
    ),
    docs: [
      sourceRef(
        "Monerium business terms",
        "https://monerium.com/policies/business-terms-of-service/",
        ["route", "access", "settlement", "fees"],
      ),
      sourceRefFull("Monerium financial information", "https://monerium.com/financial-information/"),
      sourceRef("Monerium GBPe knowledge base: GBP IBANs not currently offered", "https://help.monerium.com/article/12-gbpe-ibans", ["route", "access"]),
    ],
  },
  "qcad-stablecorp": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_COVERAGE_EXPANSION_AT),
    accessModel: "manual",
    holderEligibility: "verified-customer",
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "QCAD Token Terms and Conditions, Article 7, Section 7.1: QCDT and the Servicer do not currently charge any fees to an Authorized Participant on Purchase or to a Redeemer in connection with a Redemption. The OSC decision dated 2025-11-20 (representation 11) states the same. This is the issuer-side fee only; Section 7.2 leaves the redeemer's own banking fees and any Authorized Participant brokerage commission separate, and Section 7.3 requires 30 days notice before any fee is introduced",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement"],
      rationale:
        "The regulator-filed QCAD Token Terms and Conditions (SEDAR+) and the OSC decision dated 2025-11-20 establish a zero issuer redemption fee and no minimum redemption size, so cost is no longer withheld. They still publish no executable redemption limit and no accepted-request-to-bank-credit SLA: redemption is conditioned on circumstances rendering a sale through a CTP impractical or impossible, and the terms name no payment deadline.",
      reviewedAt: "2026-10-07",
      docs: [
        sourceRef("Stablecorp", "https://stablecorp.ca/", ["route", "access"]),
        sourceRef("Stablecorp transparency (published 2026-08-21)", "https://stablecorp.ca/transparency", ["route"]),
        sourceRef(
          "QCAD Token Terms and Conditions, Article 7 (SEDAR+ filing)",
          "https://www.sedarplus.ca/csa-party/records/document.html?id=194b25dd3a2d2a8d59e108b3cf223b2fc41d68e33507899cbb350a659a9fea0a",
          ["fees", "access"],
        ),
        sourceRef(
          "OSC decision In the Matter of QCAD Digital Trust (November 20, 2025)",
          "https://www.osc.ca/en/securities-law/orders-rulings-decisions/qcad-digital-trust",
          ["route", "fees", "access"],
        ),
      ],
    },
    docs: [
      sourceRef(
        "QCAD filed Terms (undated), Sections 2.4-2.7 and 4.1-4.5: own-account institutional agreement or retail account, portal KYC application, Servicer approval and CAD account in Canada; manual redemption request (access reviewed 2026-11-06)",
        "https://www.sedarplus.ca/csa-party/records/document.html?id=194b25dd3a2d2a8d59e108b3cf223b2fc41d68e33507899cbb350a659a9fea0a",
        ["access"],
      ),
      sourceRef(
        "OSC QCAD decision (2025-11-20), definitions and representations 24-25: institutional and retail Qualified Holders only; direct redemption remains conditional on CTP sale being impractical or impossible (access reviewed 2026-11-06)",
        "https://www.osc.ca/en/securities-law/orders-rulings-decisions/qcad-digital-trust",
        ["access"],
      ),
      sourceRefFull("Stablecorp transparency", "https://stablecorp.ca/transparency"),
      sourceRef("Stablecorp balances API", "https://api.sdc.stablecorp.ca/reports/balances?type=unformatted_json", [
        "capacity",
      ]),
      sourceRef(
        "QCAD Token Terms and Conditions, Article 7 (SEDAR+ filing)",
        "https://www.sedarplus.ca/csa-party/records/document.html?id=194b25dd3a2d2a8d59e108b3cf223b2fc41d68e33507899cbb350a659a9fea0a",
        ["fees", "access"],
      ),
    ],
  },
};

export const BANK_AND_PAYMENT_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "cadd-cad-digital": {
    ...issuerBase,
    settlementModel: "days",
    ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
    routeStatus: "open",
    costModel: {
      ...documentedVariableFee("Greater of C$50 or 0.25% of gross redemption proceeds, plus applicable taxes", "documented-variable"),
      feeBpsMax: 25,
    },
    docs: [
      sourceRef("CADD terms and conditions", "https://tetradg.com/legal/cadd-terms-and-conditions", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRefFull("CADD trust indenture", "https://tetradg.com/tetra-trust-indenture/"),
      sourceRef("CADD reserve attestations", "https://tetradg.com/cadd-reserve-attestations/", ["capacity", "fees"]),
      sourceRef("CADD stablecoin page", "https://tetradg.com/cadd-stablecoin/", ["route", "access"]),
    ],
  },
  "myrc-blox": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
    settlementModel: "days",
    routeStatus: "open",
    costModel: fixedFee(
      0,
      "BLOX transaction fee structure (effective 2025-07-14) clause 2.2: all Service Fees are absorbed by the Company and no charges are imposed on Users for Platform transactions. This is the issuer service fee only; separately incurred bank, network, and third-party costs are not promised to be zero, and the Company may revise fees",
    ),
    docs: [
      sourceRefFull("Blox MYRC", "https://www.blox.my/myrc"),
      sourceRefRouteCapacity("Blox MYRC transparency", "https://www.blox.my/myrc/transparency"),
      sourceRef("Blox product term sheet", "https://www.blox.my/policies/product-term-sheet", [
        "route",
        "fees",
        "access",
      ]),
      sourceRef(
        "BLOX transaction fee structure (effective 2025-07-14; reviewed 2026-10-03)",
        "https://www.blox.my/policies/transaction-fee-structure",
        ["fees"],
      ),
    ],
  },
  "sofid-sofi": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
    routeStatus: "open",
    settlementModel: "days",
    v9RouteReviewTerms: {
      settlementModel: "days",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["cost", "settlement"],
      rationale: "The reviewed SoFiUSD terms effective May 27, 2026 authorize fees but establish neither a numeric issuer fee maximum nor an unconditional completed-payout deadline. Fee authority is not a zero-fee schedule or proof of access or funded capacity.",
      reviewedAt: "2026-10-07",
      docs: [
        sourceRef("SOFID Terms of Use (effective 2026-05-27; reviewed 2026-10-07)", "https://d32ijn7u0aqfv4.cloudfront.net/wp/wp-content/uploads/raw/SOFID-Terms-of-Use-1.pdf", ["fees", "settlement"]),
      ],
    },
    costModel: undisclosedReviewedFee(
      "BitGo Mint supports native SoFiUSD minting and redemption for institutions; public materials reviewed do not publish one fixed redemption fee",
    ),
    docs: [
      sourceRefFull("SoFiUSD", "https://www.sofi.com/crypto/sofiusd/"),
      sourceRef(
        "BitGo Mint launch",
        "https://investors.bitgo.com/news/news-details/2026/BitGo-Launches-BitGo-Mint-Native-Stablecoin-Minting-and-Redemption-for-Institutions/default.aspx",
        ["route", "access", "settlement"],
      ),
      sourceRefRouteCapacityAccess(
        "BitGo SoFiUSD infrastructure",
        "https://www.bitgo.com/resources/blog/bitgo-selected-by-sofi-to-provide-stablecoin-infrastructure/",
      ),
      sourceRef("SOFID Terms of Use: fee authority only (reviewed 2026-10-07)", "https://d32ijn7u0aqfv4.cloudfront.net/wp/wp-content/uploads/raw/SOFID-Terms-of-Use-1.pdf", ["fees"]),
    ],
  },
};
