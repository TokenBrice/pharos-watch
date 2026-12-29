import type { RedemptionBackstopConfig } from "../shared";
import {
  documentedBoundSupplyFull,
  documentedVariableFee,
  undisclosedReviewedFee,
  fixedFee,
  issuerBase,
  sourceRef,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "../shared";
import { reviewedDirectRedemptionSupplyFull, REVIEWED_FOLLOWUP_REMEDIATION_AT } from "./shared";

export const FIAT_ISSUER_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "wusd-worldwide": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-08-19"),
    settlementModel: "days",
    costModel: documentedVariableFee(
      "Redemption is limited to WSPN corporate accounts, which qualified businesses must apply and be verified for; there is no retail redemption path. Approved accounts convert WUSD to USD at a 1:1 rate and WSPN docs say the platform conversion has no handling fee, while bank or network fees may still apply", "documented-variable",
    ),
    docs: [
      sourceRefRouteCapacity("About WUSD", "https://developer.wspn.io/5768563m0"),
      sourceRef("WSPN getting started", "https://developer.wspn.io/5778215m0", ["route", "fees"]),
      sourceRef("WSPN withdrawals to bank accounts", "https://developer.wspn.io/6223538m0", ["settlement"]),
    ],
  },
  "usdgo-osl": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: fixedFee(
      0,
      "Anchorage Covered Stablecoin Service Fee Schedule (updated 2026-08-25): no Covered Stablecoin Service Fees are charged in connection with USDGO. This is the issuer service fee only; client, bank and network costs remain separate.",
    ),
    docs: [
      sourceRef("Anchorage Covered Stablecoin Terms section 6 on commercially reasonable efforts and possible delays", "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-terms", ["access", "settlement"]),
      sourceRef(
        "Anchorage Covered Stablecoin Service Fee Schedule (updated 2026-08-25; reviewed 2026-10-07)",
        "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule",
        ["fees"],
      ),
      sourceRefRouteCapacity(
        "OSL USDGO launch",
        "https://www.osl.com/hk-en/press-release/osl-group-officially-launches-regulated-enterprise-stablecoin-usdgo",
      ),
    ],
  },
  "audd-novatti": {
    ...issuerBase,
    settlementModel: "days",
    ...reviewedDirectRedemptionSupplyFull,
    costModel: documentedVariableFee(
      "AUDC charges no platform fee to mint or redeem. Section 3.1(b) of the 10 February 2026 product disclosure statement lists external bank payout fees of 0.10%-1.00% through AUDD Digital or directly through AUDC. Distributor fees vary. Fees may be waived or changed with notice. Gas and third-party charges are extra.", "documented-variable",
    ),
    docs: [
      sourceRefRouteCapacity("AUDD home", "https://www.audd.digital/"),
      sourceRef(
        "AUDD product disclosure statement on banking hours and compliance delays",
        "https://www.audd.digital/wp-content/uploads/2026/02/202602_AUDD-PDS.pdf",
        ["route", "capacity", "fees", "settlement"],
      ),
    ],
  },
};

export const PLATFORM_ISSUER_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "dusd-standx": {
    ...issuerBase,
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    capacityModel: { kind: "unquantified" },
    settlementModel: "days",
    costModel: fixedFee(
      10,
      "StandX User Terms: the redemption pricing quote includes a 10 bps reimbursement charge covering hedge execution and blockchain gas; the product FAQ agrees that redeeming DUSD incurs a 0.1% fee",
    ),
    reviewedAt: "2026-10-20",
    docs: [
      sourceRef("StandX payout FAQ (reviewed 2026-09-30; fee re-read 2026-10-03)", "https://docs.standx.com/docs/dusd-overview/product-faq", ["route", "fees"]),
      sourceRef("StandX user terms and conditions (reviewed 2026-10-03)", "https://docs.standx.com/docs/resources/user-terms-conditions", ["fees"]),
      sourceRef("StandX seven-day redemption procedure", "https://docs.standx.com/docs/dusd-solutions/redeeming-dusd", ["route", "access", "settlement"]),
      sourceRef("StandX October 15, 2026 wind-down announcement", "https://x.com/StandX_Official/status/2110613283967230232", ["route", "settlement"]),
      sourceRef("StandX website", "https://www.standx.com/", ["route"]),
    ],
    v9RouteReviewTerms: {
      minRedeemUsd: 10,
      reviewedAt: "2026-10-20",
      docs: [
        sourceRef("StandX exact redemption procedure and seven-day lock", "https://docs.standx.com/docs/dusd-solutions/redeeming-dusd", ["route", "access", "settlement"]),
        sourceRef("StandX User Terms: dynamic limits and reimbursement charge", "https://docs.standx.com/docs/resources/user-terms-conditions", ["route", "access", "fees"]),
        sourceRef("StandX October 15, 2026 wind-down announcement", "https://x.com/StandX_Official/status/2110613283967230232", ["route", "settlement"]),
      ],
    },
  },
  "brla-brla-digital": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-04-16"),
    accessModel: "issuer-api",
    holderEligibility: "verified-customer",
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "Avenia (formerly BRLA Digital) documents 1:1 BRLA mint and redemption against BRL after KYC; public docs reviewed do not publish a fixed numeric redemption fee",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "Avenia establishes a KYC-gated BRLA redemption mechanism, but its quote/ticket documentation re-opened on 2026-09-04 provides illustrative fee fields rather than a dated binding BRLA-to-BRL limit, bank settlement SLA, or all-in route cost.",
      reviewedAt: "2026-09-04",
      docs: [
        sourceRef("Avenia documentation", "https://docs.avenia.io/", ["route", "access"]),
        sourceRefRouteCapacityFees(
          "Avenia quotes and tickets",
          "https://integration-guide.avenia.io/docs/Operations/quotesAndTickets/",
        ),
      ],
    },
    docs: [
      sourceRefRouteCapacity("BRLA Digital", "https://brla.digital/"),
      sourceRef("Avenia documentation", "https://docs.avenia.io/", ["route", "access"]),
      sourceRef("Avenia platform terms, sections 2.1 and 5.3-5.6", "https://app.avenia.io/Avenia-TC.pdf", ["route", "access", "settlement"]),
      sourceRef("Avenia PIX payout outcomes and account-specific quotes", "https://integration-guide.avenia.io/docs/Operations/quotesAndTickets/", ["route", "access", "settlement"]),
      sourceRef("Avenia terms v4.0, October 30, 2026, sections 1.1, 2.1-2.9 and 5.3-5.4: approved KYC/KYB individuals or entities outside restricted jurisdictions, adult individuals, matching PIX beneficiary (access reviewed 2026-11-06)", "https://app.avenia.io/Avenia-TC.pdf", ["access"]),
      sourceRef("Avenia authenticated quote/ticket API (undated; access reviewed 2026-11-06)", "https://integration-guide.avenia.io/docs/Operations/quotesAndTickets/", ["access"]),
    ],
  },
  "ctusd-citrea": {
    ...issuerBase,
    settlementModel: "days",
    capacityModel: { kind: "unquantified" },
    costModel: fixedFee(
      0,
      "MoonPay Stablecoin Terms section 4.1: MoonPay does not currently charge fees for redeeming Stablecoins. This is the issuer fee only; bank, processor, network, and ecosystem charges may still apply",
    ),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRefRouteCapacity("Citrea", "https://citrea.xyz/"),
      sourceRef("Citrea documentation", "https://docs.citrea.xyz/", ["route"]),
      sourceRef("MoonPay Stablecoin Terms sections 3.3 and 4.1 (reviewed 2026-12-18)", "https://www.moonpay.com/legal/stablecoin_terms", ["fees", "settlement"]),
    ],
  },
  "xo-exodus": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-04-16"),
    accessModel: "issuer-api",
    holderEligibility: "verified-customer",
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "MoonPay currently charges no fee for stablecoin redemption; bank, wallet, processing, network, ecosystem, or pass-through banking fees may still apply",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale:
        "MoonPay Stablecoin Terms (last modified January 25, 2026) retain the documented 0 bps redemption charge but refer to an unpublished redemption schedule; no dated end-to-end settlement SLA was found, so settlement remains withheld.",
      reviewedAt: "2026-09-04",
      docs: [
        sourceRef("MoonPay Stablecoin Terms", "https://www.moonpay.com/legal/stablecoin_terms", [
          "route",
          "fees",
          "settlement",
        ]),
      ],
    },
    docs: [
      sourceRefRouteCapacity("Exodus Pay", "https://www.exodus.com/exodus-pay"),
      sourceRef("MoonPay Stablecoin Terms", "https://www.moonpay.com/legal/stablecoin_terms", ["route", "fees"]),
      sourceRef("MoonPay Stablecoin Terms, January 25, 2026, sections 1.1 and 3.1-3.2: onboarded Customers through MoonPay Platform; Canada, New York, Colorado and EEA excluded (access reviewed 2026-11-06)", "https://www.moonpay.com/legal/stablecoin_terms", ["access"]),
      sourceRef("Exodus Pay guide, October 26, 2026: XO Cash issued with MoonPay (identity reviewed 2026-11-06)", "https://www.exodus.com/support/en/articles/12626651-getting-started-with-exodus-pay", ["access"]),
    ],
  },
  "usdk-kast": {
    ...issuerBase,
    ...documentedBoundSupplyFull("2026-04-16"),
    settlementModel: "days",
    outputAssets: ["m-m0"],
    costModel: documentedVariableFee(
      "KAST documents 1:1 mint by wrapping M (M0), and redemption by unwrapping; the fiat on/off-ramp is mediated by licensed partners (Tazapay, BitGo, Fireblocks) whose fees apply separately", "documented-variable",
    ),
    docs: [
      sourceRef("KAST terms and conditions of service", "https://www.kast.xyz/en/legal/terms-and-conditions-of-service", ["route", "settlement"]),
      sourceRef("M0 on KAST's USDK payment token", "https://www.m0.org/blog/how-kast-builds-stablecoin-products-with-m0", ["route", "settlement"]),
      sourceRef("M0 Dashboard", "https://dashboard.m0.org/", ["capacity"]),
    ],
  },
  "usdm-mega": {
    ...issuerBase,
    settlementModel: "days",
    capacityModel: { kind: "unquantified" },
    holderEligibility: "whitelisted-primary",
    outputAssets: ["usdc-circle"],
    reviewedAt: "2026-10-20",
    costModel: undisclosedReviewedFee(
      "MegaUSD (BVI) Ltd's April 2026 Mint User Agreement discloses fees only before transaction confirmation; gas, financial-institution fees and other transaction costs are additional. No complete fee schedule or all-in cost ceiling is published.",
    ),
    docs: [
      sourceRef("MegaUSD Mint User Agreement (April 2026; retrieved 2026-10-20)", "https://app.megausd.money/mint-agreement", ["route", "capacity", "access", "settlement", "fees"]),
      sourceRef("MegaUSD Terms of Service (April 2026; retrieved 2026-10-20)", "https://app.megausd.money/terms", ["route", "access", "settlement", "fees"]),
    ],
  },
  "usat-tether": {
    ...issuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    settlementModel: "days",
    v9RouteReviewTerms: {
      settlementModel: "days",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "Anchorage's USAT client policy promises only commercially reasonable processing and settlement efforts, permits delay/restriction/refusal and publishes no completed-payout duration. The USAT Fee Schedule (effective October 9, 2026) sets a 10 bps redemption fee and no issuance fee.",
      reviewedAt: "2026-12-23",
      docs: [
        sourceRef("Anchorage USAT client policy (updated 2026-08-21; reviewed 2026-10-07)", "https://www.anchorage.com/usat-policies-disclosures", ["route", "fees", "settlement"]),
        sourceRef("Anchorage USAT Fee Schedule (effective 2026-10-09)", "https://www.anchorage.com/usat-fee-schedule-anchorage-digital", ["fees"]),
      ],
    },
    costModel: fixedFee(
      10,
      "Anchorage's USAT Fee Schedule (effective October 9, 2026) charges no issuance fee and 10 bps of the USAT amount redeemed.",
    ),
    docs: [
      sourceRefRouteCapacity("USA₮ homepage", "https://usat.io/"),
      sourceRefRouteCapacityAccess(
        "USA₮ first reserve report",
        "https://usat.io/news/usat-establishes-transparency-benchmark-with-first-reserve-report/",
      ),
      sourceRef("USA₮ website terms", "https://usat.io/terms/", ["access"]),
      sourceRef("Anchorage USAT client policy (updated 2026-08-21; reviewed 2026-10-07)", "https://www.anchorage.com/usat-policies-disclosures", ["route", "fees", "settlement"]),
      sourceRef("Anchorage USAT Fee Schedule (effective 2026-10-09)", "https://www.anchorage.com/usat-fee-schedule-anchorage-digital", ["fees"]),
    ],
  },
  "moveusd-cfx": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_FOLLOWUP_REMEDIATION_AT),
    settlementModel: "days",
    costModel: documentedVariableFee(
      "CFX offers customer-authenticated binding withdrawal quotes with route-specific amounts and fees. Public documentation does not establish a complete numeric MOVEUSD-to-USD deduction ceiling.", "documented-variable",
    ),
    docs: [
      sourceRefRouteCapacityAccess("CFX tokenized-deposit mint and redemption overview", "https://cfx.to/on-chain"),
      sourceRef("CFX Platform Overview", "https://docs.cfx.to/docs/key-features", ["route", "access", "settlement"]),
      sourceRef("CFX Create Withdrawal Quote", "https://docs.cfx.to/reference/post_v1-withdrawal-quote", ["route", "access", "fees"]),
    ],
  },
};
