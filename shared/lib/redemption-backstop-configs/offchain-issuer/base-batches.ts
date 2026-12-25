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

const SOURCE_FILE_PATH = "shared/lib/redemption-backstop-configs/offchain-issuer/base-batches.ts";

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

export const BASE_OFFCHAIN_ISSUER_ENTRIES: RedemptionBackstopRegistryEntry[] = [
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
      notes: [
        "Brale may delay or halt redemptions at its discretion and sets no deadline for USDC delivery.",
        "MXNe is MXN-denominated. The issuer's 1:1 conversion language is not a claim that one MXNe pays one USDC; the route requires a current exact FX/amount observation.",
        "The Brale launch also names USDP; this configuration deliberately models only the USDC payout choice, without claiming exclusivity or direct fiat-MXN delivery.",
      ],
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
  ...defineBatch(
    ["wbrl-ripio", "wclp-ripio", "wcop-ripio", "wpen-ripio", "wmxn-ripio"],
    {
      ...issuerBase,
      capacityModel: { kind: "unquantified" },
      holderEligibility: "unknown",
      routeStatus: "unknown",
      settlementModel: "days",
      reviewedAt: "2026-10-07",
      v9RouteReviewTerms: {
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity", "settlement", "cost"],
        rationale:
          "The five Ripio product pages and local wallet terms establish platform conversion leads, not token-specific holder redemption obligations, funded capacity, bank-credit deadlines or all-in cost. Generic wFIAT burn-to-bank marketing and reserve attestations do not establish these route bounds; ordinary-holder eligibility remains unknown.",
        reviewedAt: "2026-10-07",
        docs: [
          sourceRef("Ripio wFIAT (undated; reviewed 2026-10-07)", "https://www.ripio.com/en/wfiat", ["route", "access"]),
          ...[
            ["wBRL", "wbrl", "br"],
            ["wCLP", "wclp", "cl"],
            ["wCOP", "wcop", "co"],
            ["wMXN", "wmxn", "mx"],
          ].flatMap(([ticker, slug, country]) => [
            sourceRef(`Ripio ${ticker} product (reviewed 2026-10-07)`, `https://www.ripio.com/en/cryptocurrencies/${slug}`, ["route", "access"]),
            sourceRef(`Ripio ${country} wallet terms (reviewed 2026-10-07)`, `https://terms.ripio.com/${country}/wallet`, ["route", "access", "fees", "settlement"]),
          ]),
          sourceRef("Ripio wPEN product (reviewed 2026-10-07)", "https://www.ripio.com/en/cryptocurrencies/wpen", ["route", "access"]),
          sourceRef("Ripio terms index (no Peru terms found; reviewed 2026-10-07)", "https://terms.ripio.com/", ["route", "access"]),
        ],
      },
      docs: [
        sourceRef("Ripio local stablecoins (reviewed 2026-10-07)", "https://www.ripio.com/en/cryptos/local-stablecoins", ["route", "access"]),
      ],
      notes: [
        "Current materials describe 1:1 local-currency backing and selected attestations, but establish neither token-specific full-supply redemption rights nor executable capacity for these five Ripio wFIAT entries. Days is diagnostic only, not a same-day or maximum settlement promise.",
      ],
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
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
      notes: [
        "Current primary issuer materials do not establish an ordinary-holder redemption route or a full-supply redemption obligation. Eligibility and route status remain unknown; capacity is unquantified rather than inferred from KGS backing.",
      ],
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
        notes: ["Section 6 allows compliance delays and sets no deadline for rand credit to the partner's bank account."],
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
        notes: [
          "Etherfuse offers instant CETES redemption within its liquidity float and T+1 beyond it during market hours; modeled as days because the supply-full route can exceed the instant float.",
        ],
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
        notes: [
          "Section 6 of the Terms of Token Sale allows several business days to complete AUDX redemption.",
          "Direct redemption needs a verified account and at least 100,000 AUDX (AUD 100,000), per section 6 of the Terms of Token Sale and White Paper v1.8 (read 2026-12-23).",
        ],
      },
      "brl1-brl1": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["brl1-brl1"],
        notes: ["BRL1 describes PIX interoperability but sets no deadline for credit to the partner's bank account after a burn."],
      },
      "cngn-compliant-naira": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["cngn-compliant-naira"],
        notes: ["Section 2 requires WrappedCBDC to initiate a naira transfer after the burn but sets no deadline for bank credit."],
      },
      "reur-royal-euro": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["reur-royal-euro"],
        notes: ["Royal Coins requires onboarding and compliance checks for REUR redemption and publishes no payout deadline."],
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
        notes: ["Sections 19.2 and 19.3 defer processing after 4 PM Central to the next business day and require USD transfer for completion."],
        costModel: fixedFee(
          0,
          "Telcoin Digital Asset Bank terms (dated 2026-06-15; reviewed 2026-10-03): no TDAB fee per eUSD redemption to third-party institutions. This is the issuer fee only; the receiving institutions may impose their own unquantified fees",
        ),
      },
      "rusd-royal-dollar": {
        ...nonUsdDocumentedBoundBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["rusd-royal-dollar"],
        notes: ["Royal Coins requires onboarding and compliance checks for RUSD redemption and publishes no payout deadline."],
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
        notes: [
          "Circle offers near-instant USDC redemption up to the instant-redemption cap, with T+0 or T+1 settlement above it.",
          "Payout identity reviewed 2026-09-30: https://usyc.docs.hashnote.com/overview/subscription-and-redemption specifies that the modeled USYC Teller burns USYC and returns USDC; Private Liquidity Teller terms are separate.",
          "The documented supply-full bound is eventual issuer redemption only. Public Teller totalAssets(address(0)) and default-account redemption limits are diagnostics, not capacity for any actual holder: authority, receiver eligibility, account quota and the treasury's payout-plus-fee budget must all be proved by an exact holder-scoped Teller observer before a measured branch is admitted.",
        ],
        costModel: {
          ...documentedVariableFee("Redemption fee 0.03%", "documented-variable"),
          feeBpsMax: 3,
        },
      },
      "a7a5-old-vector": {
        ...reviewedDirectRedemptionBase,
        settlementModel: "days",
        docs: DOCUMENTED_BOUND_SOURCE_REFS["a7a5-old-vector"],
        notes: ["Sections 3.6 and 5.2 allow bank operating hours to limit execution and require operator confirmation before the payment agent transfers proceeds."],
      },
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
];
