import type { RedemptionBackstopConfig, RedemptionV9RouteReviewTerms } from "../shared";
import { defineConfigFamily } from "../factory";
import {
  documentedBoundSupplyFull,
  documentedVariableFee,
  fixedFee,
  undisclosedReviewedFee,
  issuerBase,
  sourceRef,
  sourceRefFull,
} from "../shared";
import { REVIEWED_STABLECOIN_AUDIT_AT } from "./shared";

function assertKnownTableKeys(
  label: string,
  ids: readonly string[],
  table: Readonly<Record<string, unknown>>,
): void {
  const knownIds = new Set(ids);
  const unexpected = Object.keys(table).filter((id) => !knownIds.has(id));
  if (unexpected.length > 0) {
    throw new Error(`${label} contains unknown stablecoin ids: ${unexpected.join(", ")}`);
  }
}

function assertExactTableKeys(
  label: string,
  ids: readonly string[],
  table: Readonly<Record<string, unknown>>,
): void {
  assertKnownTableKeys(label, ids, table);
  const missing = ids.filter((id) => !Object.prototype.hasOwnProperty.call(table, id));
  if (missing.length > 0) {
    throw new Error(`${label} is missing stablecoin ids: ${missing.join(", ")}`);
  }
}


/** Midas liquid-yield-token (LYT) vaults share an identical issuer-API NAV-redemption
 *  shape, settlement, and the standard `liquid-yield-token` doc; they differ only in the
 *  fee token name and the per-product page URL. */
const midasLytBase: RedemptionBackstopConfig = {
  ...issuerBase,
  ...documentedBoundSupplyFull("2026-05-14"),
  settlementModel: "days",
  outputAssetType: "nav",
  costModel: undisclosedReviewedFee(),
  docs: [
    sourceRef("Midas token docs", "https://docs.midas.app/liquid-yield-token", ["route", "access", "settlement"]),
  ],
};

const MIDAS_LYT_VAULTS: readonly {
  id: string;
  ticker: string;
  productUrl: string;
  feeDisclosure?: { statement: string; feeBpsMax: number; label: string; url: string };
}[] = [
  {
    id: "mglobal-midas-fasanara", ticker: "mGLOBAL", productUrl: "https://midas.app/mglobal",
    feeDisclosure: {
      statement:
        "Standard redemptions settle monthly at the official net asset value (NAV) with no fee. On December 23, 2026, the instant option for approved holders paid 93% of NAV before a 50 bps fee, leaving holders about 7.5% below NAV.",
      feeBpsMax: 0,
      label: "Midas mGLOBAL Aave Horizon launch (2026-06-23; reviewed 2026-10-03)",
      url: "https://blog.midas.app/mglobal-is-now-live-on-the-aave-horizon-rwa-market/",
    },
  },
];

const MIDAS_LYT_CONFIGS = defineConfigFamily(
  MIDAS_LYT_VAULTS,
  ({ ticker, productUrl, feeDisclosure }) => {
    const docs = [
      sourceRefFull(`Midas ${ticker}`, productUrl),
      ...(feeDisclosure ? [sourceRef(feeDisclosure.label, feeDisclosure.url, ["fees"])] : []),
      ...midasLytBase.docs!,
    ];
    return {
      ...midasLytBase,
      costModel: feeDisclosure
        ? feeDisclosure.feeBpsMax === 0
          ? fixedFee(0, feeDisclosure.statement)
          : {
              ...documentedVariableFee(feeDisclosure.statement, "documented-variable"),
              feeBpsMax: feeDisclosure.feeBpsMax,
            }
        : undisclosedReviewedFee(
            `Midas token docs describe primary-market redemption through Midas rails; public materials reviewed do not publish one fixed ${ticker} redemption fee`,
          ),
      docs,
    };
  },
);

/** Spiko fund redemptions share the current withdrawal recipe and SICAV prospectus.
 *  Only EUTBL has documented instant-withdrawal eligibility; this is
 *  investor/bank/day scope, not coin-wide liquidity or a currency-based capability. */
const spikoDepositsRef = () =>
  sourceRef(
    "Spiko deposits and withdrawals",
    "https://docs.spiko.io/documentation/account_management/deposits_withdrawals",
    ["route", "fees", "access", "settlement"],
  );
const spikoBaseDocs = () => [
  spikoDepositsRef(),
  sourceRef(
    "Spiko withdrawal recipe",
    "https://docs.spiko.io/direct/recipes/withdrawal",
    ["route", "access", "settlement"],
  ),
];
const spikoInstantBaseDocs = () => [
  ...spikoBaseDocs(),
  sourceRef(
    "Spiko instant withdrawal eligibility (investor, bank and day scoped)",
    "https://docs.spiko.io/developers/distributor_api/reference/withdrawal-orders-get-instant-withdrawal-eligibility",
    ["route", "access"],
  ),
];
const spikoProspectus = () =>
  sourceRef("Spiko SICAV prospectus", "https://cdn.spiko.finance/legal_docs/EN/Prospectus_Spiko_SICAV_EN.pdf", [
    "capacity",
    "fees",
    "access",
    "settlement",
  ]);
const spikoProspectusSettlementReview = (): RedemptionV9RouteReviewTerms => ({
  settlementModel: "days",
  scoringDisposition: "bounded-terms-gap",
  missingScoringFields: ["settlement"],
  rationale: "Order centralization and ordinary D+1 business-day fund settlement are conditional on market opening, gates and suspensions; they do not establish an unconditional elapsed-second maximum to final bank receipt.",
  reviewedAt: "2026-10-07",
  docs: [
    sourceRef(
      "Spiko SICAV prospectus",
      "https://cdn.spiko.finance/legal_docs/EN/Prospectus_Spiko_SICAV_EN.pdf",
      ["route", "settlement"],
    ),
  ],
});

const SPIKO_FEE_DISCLOSURES: Record<string, { statement: string; url: string }> = {
  "eutbl-spiko": {
    statement: "There are no exit costs for this Product. EUR 0",
    url: "https://cdn.spiko.finance/legal_docs/EN/KID_EUTBL_EN.pdf",
  },
  "ustbl-spiko": {
    statement: "There are no exit costs for this Product. USD 0",
    url: "https://cdn.spiko.finance/legal_docs/EN/KID_USTBL_EN.pdf",
  },
};

/** Two Spiko funds retain documented eventual-only NAV redemption and zero fund
 *  exit fees. Instant eligibility is explicitly class-scoped, never inferred from
 *  EUR denomination. Each fund keeps its product references and independent review. */
const SPIKO_FUNDS: readonly {
  id: string;
  ticker: string;
  shareClassId: string;
  settlementReview: () => RedemptionV9RouteReviewTerms;
}[] = [
  {
    id: "ustbl-spiko",
    ticker: "USTBL",
    shareClassId: "USTBL",
    settlementReview: () => ({
      ...spikoProspectusSettlementReview(),
      rationale: "The September 1, 2026 SICAV prospectus p21 settles USTBL redemptions on D for registered-share orders cleared before 11:30 Paris time; later orders roll to the next business day. France/US holidays and Paris/New York exchange closures defer clearing/NAV. Electronic-money-token transfer may not start on centralization day and may be refused in favor of bank transfer. The discretionary 10% net-assets gate and suspensions can defer requests; unexecuted orders carry forward without priority. Ordinary D settlement is conditional, and no matching reviewed calendar or unconditional final-receipt scalar is established.",
      reviewedAt: "2026-11-06",
      docs: [sourceRef("Spiko SICAV prospectus, September 1, 2026, pp21-23: USTBL settlement and gates", "https://cdn.spiko.finance/legal_docs/EN/Prospectus_Spiko_SICAV_EN.pdf", ["route", "settlement"])],
    }),
  },
  {
    id: "eutbl-spiko",
    ticker: "EUTBL",
    shareClassId: "EUTBL",
    settlementReview: spikoProspectusSettlementReview,
  },
];
assertExactTableKeys(
  "SPIKO_FEE_DISCLOSURES",
  SPIKO_FUNDS.map(({ id }) => id),
  SPIKO_FEE_DISCLOSURES,
);


const SPIKO_FUND_CONFIGS = defineConfigFamily(
  SPIKO_FUNDS,
  ({ id, ticker, shareClassId, settlementReview }) => {
    const baseDocs = shareClassId === "EUTBL" ? spikoInstantBaseDocs() : spikoBaseDocs();
    const feeDisclosure = SPIKO_FEE_DISCLOSURES[id];
    return {
      ...issuerBase,
      ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
      settlementModel: "days",
      outputAssetType: "nav",
      costModel: fixedFee(0, feeDisclosure.statement),
      v9RouteReviewTerms: settlementReview(),
      docs: [
        ...baseDocs,
        sourceRef(`Spiko ${ticker} KID`, feeDisclosure.url, ["fees"]),
        spikoProspectus(),
      ],
    };
  },
);

export const FUND_ISSUER_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  ...MIDAS_LYT_CONFIGS,
  "mglo-midas-fasanara": {
    ...issuerBase,
    reviewedAt: "2026-11-27",
    capacityModel: { kind: "unquantified" },
    settlementModel: "days",
    outputAssetType: "nav",
    unresolvedOutputAssetKeys: ["usdc-circle", "usdg-paxos"],
    costModel: undisclosedReviewedFee(
      "Approved holders can request USDC, or USDG on Robinhood Chain. Standard requests have no token fee. A vault administrator sets the final rate at approval. On 2026-12-22, the Midas redemption price was 2% below net asset value (NAV). Instant redemption added a 50 bps fee, bringing the total discount to about 2.5%, subject to available funds. Fiat redemption is paused and carries a stated fee of 10 bps plus 30 mGLO. Total costs and settlement deadlines remain uncertain.",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "Live pinned reads on Base (block 62994714), Ethereum (block 26507108), and Robinhood Chain (block 124312872) confirm fnPaused(redeemFiatRequest(uint256)) = true on the issuer-registered mGLO redemption vaults (with fiatAdditionalFee = 10 bps and fiatFlatFee = 30 mGLO), while standard token requests remain unpaused with 0 bps configured token fee (paying USDC on Base/Ethereum and USDG on Robinhood Chain) and 50 bps instant fee. Because Midas web product and legal documentation returned HTTP 403 and no offering prospectus establishing binding settlement deadlines, capacity limits, or complete fees was recovered, capacity, settlement, cost, and unified payout identity remain withheld.",
      reviewedAt: "2026-11-27",
      docs: [
        sourceRef("Midas contracts deployment registry", "https://github.com/midas-apps/contracts/blob/main/config/constants/addresses.ts", ["route", "access"]),
        sourceRef("Midas PoR v2 canonical token registry", "https://raw.githubusercontent.com/midas-apps/midas-por-v2/main/tokens.json", ["route", "capacity"]),
        sourceRef("Midas mGLO November 25, 2026 SAVE attestation", "https://gateway.pinata.cloud/ipfs/QmeNwyuVyhM5HvEFfKZH9j7zCCvGrLwCBf1hYeWsTocMt1", ["capacity", "settlement"]),
        sourceRef("Base mGLO RedemptionVaultSwapper", "https://base.blockscout.com/address/0xa80f9bffff91cbc13314fefd05560032af018f18", ["route", "fees", "access"]),
        sourceRef("Ethereum mGLO RedemptionVaultSwapper", "https://eth.blockscout.com/address/0x55f3ab43e49ffb6b1fff5e2b310c21278bdaf0f5", ["route", "fees", "access"]),
      ],
    },
    docs: [
      sourceRef("Midas contracts deployment registry", "https://github.com/midas-apps/contracts/blob/main/config/constants/addresses.ts", ["route", "access"]),
      sourceRef("Midas PoR v2 canonical token registry", "https://raw.githubusercontent.com/midas-apps/midas-por-v2/main/tokens.json", ["route", "capacity"]),
      sourceRef("Midas mGLO November 25, 2026 SAVE attestation", "https://gateway.pinata.cloud/ipfs/QmeNwyuVyhM5HvEFfKZH9j7zCCvGrLwCBf1hYeWsTocMt1", ["capacity", "settlement"]),
      sourceRef("Base mGLO RedemptionVaultSwapper", "https://base.blockscout.com/address/0xa80f9bffff91cbc13314fefd05560032af018f18", ["route", "fees", "access"]),
      sourceRef("Ethereum mGLO RedemptionVaultSwapper", "https://eth.blockscout.com/address/0x55f3ab43e49ffb6b1fff5e2b310c21278bdaf0f5", ["route", "fees", "access"]),
    ],
  },
  "wtgxx-wisdomtree": {
    ...issuerBase,
    settlementModel: "days",
    ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
    routeStatus: "open",
    costModel: undisclosedReviewedFee(
      "WisdomTree Connect supports subscriptions and redemptions through USD wires or stablecoin conversion; public materials reviewed do not publish one fixed redemption fee",
    ),
    docs: [
      sourceRefFull("WisdomTree Connect", "https://www.wisdomtreeconnect.com/"),
      sourceRef("WTGXX fund page", "https://www.wisdomtree.com/investments/digital-funds/money-market/wtgxx", [
        "capacity",
        "fees",
      ]),
    ],
  },
  "vbill-vaneck": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
    outputAssetType: "nav",
    holderEligibility: "whitelisted-primary",
    settlementModel: "days",
    costModel: undisclosedReviewedFee(
      "The current VBILL page publishes a 0.2% total unitary fund fee, not an all-in redemption tariff. Securitize's 2026 broker schedule separately lists conversion, outgoing-wire and variable gas charges without establishing the complete exact fund-redemption deductions.",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "The fully rendered issuer product page was re-reviewed on 2026-10-20: direct fund redemptions are daily, third-party instant swaps are only potentially available, market or blockchain delays are explicit, and tokens cannot be transferred or redeemed for 72 hours after issuance. Neither that eligibility hold nor the 2pm ET liquidity cutoff is a maximum final-payout SLA. The public 0.2% unitary fee is a fund expense, not a complete holder redemption cost. The separate 2026 broker schedule has variable gas and route-dependent conversion/wire costs. No guaranteed same-notional executable amount, complete all-in cost bound or unconditional completed-settlement maximum is established; preserve all three gaps.",
      reviewedAt: "2026-10-20",
      docs: [
        sourceRef("Securitize VBILL", "https://securitize.io/primary-market/vaneck-vbill", [
          "route",
          "access",
          "settlement",
        ]),
        sourceRef(
          "VanEck VBILL launch (published 2025-05-13)",
          "https://www.prnewswire.com/news-releases/vaneck-launches-first-tokenized-fund-vbill-on-securitize-302453863.html",
          ["route", "access", "settlement"],
        ),
        sourceRef("Securitize broker-dealer fee schedule 2026 (not a complete VBILL redemption tariff)", "https://securitize.io/fee-schedule-table", ["fees"]),
      ],
    },
    docs: [
      sourceRef("Securitize VBILL", "https://securitize.io/primary-market/vaneck-vbill", ["route", "access", "settlement"]),
      sourceRef(
        "VanEck VBILL launch (published 2025-05-13)",
        "https://www.prnewswire.com/news-releases/vaneck-launches-first-tokenized-fund-vbill-on-securitize-302453863.html",
        ["route", "access", "settlement"],
      ),
      sourceRef("Securitize broker-dealer fee schedule 2026", "https://securitize.io/fee-schedule-table", ["fees"]),
    ],
  },
  "jtrsy-anemoy": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
    settlementModel: "days",
    outputAssetType: "nav",
    costModel: fixedFee(
      0,
      "Standard redemptions are free, for instant redemptions, please see the section about the Anemoy Liquidity Network (ALN).",
    ),
    docs: [
      sourceRefFull("Centrifuge JTRSY pool", "https://centrifuge.io/pools/jtrsy"),
      sourceRef("Centrifuge investor docs", "https://docs.centrifuge.io/user/investor/", [
        "route",
        "access",
        "settlement",
      ]),
      sourceRef(
        "Centrifuge JTRSY STEP II application",
        "https://forum.arbitrum.foundation/t/centrifuge-janus-henderson-anemoy-treasury-fund-jtrsy-step-ii-application/23496",
        ["fees", "settlement"],
      ),
    ],
  },
  "jaaa-janus-henderson-anemoy": {
    ...issuerBase,
    ...documentedBoundSupplyFull(REVIEWED_STABLECOIN_AUDIT_AT),
    outputAssetType: "nav",
    holderEligibility: "whitelisted-primary",
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "Anemoy's JAAA pool disclosure states no entry or exit fees. Redemptions paid in USDT can carry a variable USDT/USDC conversion fee, passed through to the investor",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement"],
      rationale:
        "Anemoy's JAAA pool disclosure, referenced onchain by the Centrifuge hub registry, states no entry or exit fees and settlement on the same day for requests by 10:00 ET or the next day for requests by 15:00 ET. It is undated, states no committed capacity, and sets no maximum settlement time or suspension terms.",
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef("Anemoy JAAA pool disclosure (reviewed 2026-12-22)", "https://ipfs.centrifuge.io/ipfs/bafkreiauaazfd67dsxvihul4vrckaymurmxpetfaz2o77l2nnsbgv7tkry", ["fees", "access", "settlement"]),
        sourceRef("Anemoy JAAA fund", "https://www.anemoy.io/funds/jaaa", ["route", "access", "settlement"]),
        sourceRef(
          "Anemoy JAAA launch (published 2025-06-05)",
          "https://www.anemoy.io/news/janus-henderson-anemoy-aaa-clo-onchain",
          ["route", "access"],
        ),
      ],
    },
    docs: [
      sourceRef("Anemoy JAAA fund", "https://www.anemoy.io/funds/jaaa", ["route", "access", "settlement"]),
      sourceRef("Centrifuge investor docs", "https://docs.centrifuge.io/user/investor/", [
        "route",
        "access",
        "settlement",
      ]),
    ],
  },
  ...SPIKO_FUND_CONFIGS,
};
