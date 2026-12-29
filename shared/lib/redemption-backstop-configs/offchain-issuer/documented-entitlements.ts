import { defineBatch, defineRecordEntries, type RedemptionBackstopRegistryEntry } from "../factory";
import {
  documentedBoundSupplyFull,
  documentedVariableFee,
  fixedFee,
  issuerBase,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
} from "../shared";
import { reviewedDirectRedemptionSupplyFull, REVIEWED_NON_USD_BATCH_AT, REVIEWED_REMEDIATION_AT } from "./shared";

const SOURCE_FILE_PATH = "shared/lib/redemption-backstop-configs/offchain-issuer/documented-entitlements.ts";

type RedemptionDocs = NonNullable<RedemptionBackstopRegistryEntry["config"]["docs"]>;
type RedemptionV9RouteReviewTerms = NonNullable<
  RedemptionBackstopRegistryEntry["config"]["v9RouteReviewTerms"]
>;

const WARS_BOUNDED_TERMS_GAP: RedemptionV9RouteReviewTerms = {
  scoringDisposition: "bounded-terms-gap",
  missingScoringFields: ["capacity", "settlement", "cost"],
  rationale:
    "Ripio documents the 1:1 local-currency mechanism, but the current page's dated 2026-03-31 wARS attestation is reserve evidence rather than an executable capacity, bank settlement SLA, or all-in redemption-cost term; the 2026-09-04 review found no newer binding terms.",
  reviewedAt: "2026-09-04",
  docs: [
    sourceRef("Ripio local stablecoins", "https://www.ripio.com/en/cryptos/local-stablecoins", ["route", "access"]),
    sourceRef(
      "Independent public accountant certification for wARS (published 2026-03-31)",
      "https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/20260331_wARS_Certification.pdf",
    ),
  ],
};

const DOCUMENTED_BOUND_SOURCE_REFS: Partial<Record<string, RedemptionDocs>> = {
  "a7a5-old-vector": [
    sourceRef("A7A5 Official", "https://www.a7a5.io/", ["capacity"]),
    sourceRef("A7A5 FAQ", "https://docs-en.a7a5.tech/introduction-to-a7a5/faq", ["route", "access"]),
    sourceRef("A7A5 transparency", "https://docs-en.a7a5.tech/legal/transparency", ["capacity"]),
    sourceRef("A7A5 user agreement sections 3.6 and 5.2 on banking hours and payment-agent transfers", "https://www.a7a5.io/User%20agreement.pdf", ["settlement"]),
  ],
  "audx-aussie-dollar-token": [
    sourceRefFull(
      "AUDX White Paper v1.8 and Terms of Token Sale",
      "https://www.audxtoken.com/_files/ugd/539754_29d0472241a840e6a2fb2c58512c50d7.pdf",
    ),
  ],
  "brl1-brl1": [sourceRefRouteCapacityAccess("BRL1 how it works", "https://brl1.io/en/como_funciona")],
  "cetes-etherfuse": [
    sourceRef("Etherfuse PoR", "https://app.etherfuse.com/legal/proof-of-reserves", ["capacity"]),
    sourceRef("Etherfuse CETES liquidity and redemption", "https://etherfuse.com/markets/mexico", [
      "route",
      "capacity",
      "access",
      "settlement",
    ]),
    sourceRef("Etherfuse transaction fees (reviewed 2026-12-24)", "https://support.etherfuse.com/articles/3367253525-transaction-fees", ["fees"]),
    sourceRef("Etherfuse Mexico SPEI payouts", "https://docs.etherfuse.com/guides/countries/mexico", [
      "route",
      "access",
      "settlement",
    ]),
  ],
  "cngn-compliant-naira": [
    sourceRef("cNGN terms and conditions", "https://cngn.co/terms-and-condition", [
      "route",
      "capacity",
      "fees",
      "access",
      "settlement",
    ]),
    sourceRef(
      "cNGN Redeem Asset API (reviewed 2026-10-09 by Sol curation campaign, Lane24Naira)",
      "https://docs.cngn.co/api-reference/redeem-asset",
      ["route", "access"],
    ),
  ],
  "eusd-telcoin": [
    sourceRefFull("Telcoin Digital Asset Bank terms", "https://bank.telco.in/terms-of-use"),
  ],
  "reur-royal-euro": [sourceRefRouteCapacityAccess("REUR", "https://www.rcoins.digital/REUR")],
  "rusd-royal-dollar": [sourceRefRouteCapacityAccess("RUSD", "https://www.rcoins.digital/RUSD")],
  "usyc-hashnote": [
    sourceRef("Hashnote", "https://usyc.hashnote.com/", ["capacity"]),
    sourceRef(
      "USYC subscription and redemption",
      "https://usyc.docs.hashnote.com/overview/subscription-and-redemption",
      ["route", "access", "settlement"],
    ),
    sourceRef("USYC product structuring", "https://usyc.docs.hashnote.com/overview/product-structuring", [
      "route",
      "capacity",
      "access",
      "settlement",
    ]),
    sourceRef("Circle USYC", "https://www.circle.com/usyc", ["capacity", "fees", "access", "settlement"]),
  ],
  "wars-argentine-peso": [
    sourceRef("Ripio local stablecoins", "https://www.ripio.com/en/cryptos/local-stablecoins", [
      "route",
      "capacity",
      "fees",
      "access",
    ]),
  ],
  "zarp-zarp": [
    sourceRefRouteCapacity("ZARP Stablecoin", "https://www.zarpstablecoin.com/"),
    sourceRef("ZARP partners", "https://docs.zarpstablecoin.com/zarp-stablecoin/zarp-partners", ["route", "access"]),
    sourceRef("ZARP terms section 6 on bank transfers and compliance delays", "https://www.zarpstablecoin.com/terms/", ["settlement"]),
    sourceRefRouteCapacity("ZARP transparency", "https://www.zarpstablecoin.com/transparency/"),
  ],
} satisfies Partial<Record<string, RedemptionDocs>>;

const nonUsdDocumentedBoundBase = {
  ...issuerBase,
  ...documentedBoundSupplyFull(REVIEWED_NON_USD_BATCH_AT),
};

const reviewedDirectRedemptionBase = {
  ...issuerBase,
  ...reviewedDirectRedemptionSupplyFull,
};

export const DOCUMENTED_ENTITLEMENT_ENTRIES: RedemptionBackstopRegistryEntry[] = [
  ...defineBatch(
    ["mxne-real-mxn"],
    {
      ...issuerBase,
      settlementModel: "days",
      reviewedAt: "2026-10-20",
      holderEligibility: "verified-customer",
      outputAssets: ["usdc-circle"],
      capacityModel: { kind: "unquantified" },
      costModel: documentedVariableFee("Brale's MXNe-specific all-in redemption and currency-conversion fee ceiling is not publicly disclosed; service fees are specified in the customer's Services Agreement.", "documented-variable"),
      docs: [
        sourceRef("Brale MXNe exact deployment inventory (retrieved 2026-10-20)", "https://brale.xyz/stablecoins/MXNe", ["route"]),
        sourceRef("Brale MXNe launch and approved-business USDC/USDP route (retrieved 2026-10-20)", "https://brale.xyz/blog/introducing-mxne", ["route", "access"]),
        sourceRef("Brale Etherfuse partnership and cross-currency swaps (retrieved 2026-10-20)", "https://brale.xyz/case-studies/etherfuse", ["route", "access"]),
        sourceRef("Brale public terms, customer-specific service fees (retrieved 2026-10-20)", "https://brale.xyz/legal/terms", ["route", "fees", "access"]),
        sourceRef("Brale Business User Agreement on digital asset issuance and redemption", "https://brale.xyz/legal/business-user-agreement", ["settlement"]),
      ],
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
  // Ripio wFIAT family (wbrl-ripio, wclp-ripio, wcop-ripio, wmxn-ripio, wpen-ripio)
  // retired as no holder redemption right per 2026-12-25 Operator ruling (S3-D9).
  // Official Ripio wFIAT Whitepaper v1.0 (October 2025, p. 3) expressly states
  // "a token holder cannot claim any funds or any obligations from the issuer
  // (a token holder could only sell the token in the market - there is no
  // 'redemption' right)", and Chile Wallet T&Cs omit wCLP/wFIAT.
  // https://cdn.prod.website-files.com/5f17344acf2c6d3c3a1d6238/691c742cb3658e24e24f7a3f_wFIAT%20-%20Whitepaper.pdf
  // JPYC Prepaid v1 is deliberately excluded. The issuer's current notice
  // (re-read 2026-10-01) ends v1-to-v2 exchange and says cash refunds are not
  // planned; the separately tracked funds-transfer JPYC route is not this token.
  // https://corporate.jpyc.co.jp/news/posts/prepaid-important-notice
  ...defineBatch(
    ["kgst-kyrgyz-som"],
    {
      ...issuerBase,
      capacityModel: { kind: "unquantified" },
      settlementModel: "days",
      holderEligibility: "unknown",
      routeStatus: "unknown",
      reviewedAt: "2026-10-07",
      v9RouteReviewTerms: {
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity", "settlement", "cost"],
        rationale:
          "KGST's official site describes KGS reserve backing and a BEP-20 token, but publishes no ordinary-holder redemption procedure or obligation, funded fiat capacity, completion deadline or redemption tariff. Days is a diagnostic category only.",
        reviewedAt: "2026-10-07",
        docs: [sourceRef("KGST issuer website (undated; reviewed 2026-10-07)", "https://www.kgstoken.kg/", ["route", "access"])],
      },
      docs: [sourceRef("KGST issuer website (undated; reviewed 2026-10-07)", "https://www.kgstoken.kg/", ["route", "access"])],
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
  ...defineRecordEntries(
    {
      "zarp-zarp": {
        ...issuerBase,
        settlementModel: "days",
        ...documentedBoundSupplyFull(REVIEWED_REMEDIATION_AT),
        docs: DOCUMENTED_BOUND_SOURCE_REFS["zarp-zarp"],
      },
      "cetes-etherfuse": {
        ...issuerBase,
        settlementModel: "days",
        ...documentedBoundSupplyFull(REVIEWED_REMEDIATION_AT),
        docs: DOCUMENTED_BOUND_SOURCE_REFS["cetes-etherfuse"],
        costModel: {
          ...documentedVariableFee(
            "Etherfuse charges 5 bps to redeem CETES into Mexican pesos. Redeeming into dollars costs its peso exchange fee instead: 20 bps below USD 5 million of 30-day volume, falling to 5 bps above USD 100 million",
            "documented-variable",
          ),
          feeBpsMax: 20,
        },
      },
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
  ...defineRecordEntries(
    {
      "audx-aussie-dollar-token": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["audx-aussie-dollar-token"],
        costModel: fixedFee(100, "AUDX Terms of Token Sale specify a 1% redemption fee"),
        v9RouteReviewTerms: { settlementModel: "days" },
      },
      "brl1-brl1": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["brl1-brl1"],
      },
      "cngn-compliant-naira": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["cngn-compliant-naira"],
      },
      "reur-royal-euro": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["reur-royal-euro"],
      },
      "wars-argentine-peso": {
        ...nonUsdDocumentedBoundBase,
        docs: DOCUMENTED_BOUND_SOURCE_REFS["wars-argentine-peso"],
        capacityModel: { kind: "unquantified" },
        holderEligibility: "unknown",
        settlementModel: "days",
        v9RouteReviewTerms: WARS_BOUNDED_TERMS_GAP,
      },
      "eusd-telcoin": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["eusd-telcoin"],
        costModel: fixedFee(
          0,
          "Telcoin Digital Asset Bank terms (dated 2026-06-15; reviewed 2026-10-03): no TDAB fee per eUSD redemption to third-party institutions. This is the issuer fee only; the receiving institutions may impose their own unquantified fees",
        ),
      },
      "rusd-royal-dollar": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["rusd-royal-dollar"],
      },
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
  ...defineRecordEntries(
    {
      "usyc-hashnote": {
        ...reviewedDirectRedemptionBase,
        settlementModel: "days",
        docs: [
          ...DOCUMENTED_BOUND_SOURCE_REFS["usyc-hashnote"]!,
          sourceRef("Circle USYC smart contracts (reviewed 2026-10-07)", "https://developers.circle.com/tokenized/usyc/smart-contracts", ["route", "access"]),
          sourceRef("USYC Teller verified implementation (reviewed 2026-10-07)", "https://eth.blockscout.com/api/v2/smart-contracts/0xb69ecb156Dc0028198028c501340d5367845ca72", ["route", "access", "fees"]),
        ],
        outputAssets: ["usdc-circle"],
        reviewedAt: "2026-10-07",
        costModel: {
          ...documentedVariableFee("Redemption fee 0.03%", "documented-variable"),
          feeBpsMax: 3,
        },
      },
      "a7a5-old-vector": {
        ...reviewedDirectRedemptionBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["a7a5-old-vector"],
      },
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
];
