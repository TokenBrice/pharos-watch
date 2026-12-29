import type { RedemptionBackstopConfig } from "../shared";
import {
  documentedBoundSupplyFull,
  documentedVariableFee,
  commodityIssuerBase,
  sourceRef,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityFees,
} from "../shared";
import { reviewedDirectRedemptionSupplyFull, REVIEWED_REMEDIATION_AT } from "./shared";

export const BULLION_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "kau-kinesis": {
    ...commodityIssuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: "2026-09-21",
    outputAssetType: "physical-commodity-delivery",
    physicalCommodityDelivery: {
      commodity: "XAU",
      deliverableOuncesPerToken: 1 / 31.1034768,
      minimumDeliveryTokens: 100,
      deliveryTermsUnbounded: true,
      feeModel: { bps: 45, flatUsd: 100, deliveryUsd: 0 }, sameNotionalEligible: false,
    },
    physicalToUsd: {
      metal: "XAU", fineTroyOuncesPerToken: 0.03215074656862798,
      lot: { minimumTokens: 100, incrementTokens: 100, bars: [] },
      vaultLocations: ["london", "zurich", "singapore", "hong-kong", "other"], barClass: "small-bar-or-coin",
      saleLocation: "delivered", deliveryScope: "cross-border", fineness: 0.9999,
      eligibility: "verified-customer",
      fees: { issuerFeeBps: 45, issuerFixedUsd: 100, deliveryUsdPerLot: null, insuranceBps: null, assayUsdPerLot: null, taxBps: null, conversionBps: null },
      settlementLegs: [
        { leg: "kms-erc20-to-native-kinesis-token", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
        { leg: "issuer-request-contact-only", maximumBusinessDays: 2, typicalBusinessDays: null },
        { leg: "issuer-acceptance-and-bullion-release", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
        { leg: "bullion-delivery", maximumBusinessDays: null, typicalBusinessDays: null },
      ],
      bestEffortIssuerCashOut: {
        operatingProcess: "Holders first request discretionary 1:1 redemption of the tracked KMS Labs Ethereum KAU ERC-20 to native Kinesis KAU; availability and completion time are not guaranteed. Verified customers may then sell native KAU on the Kinesis platform for C1USD, convert C1USD to USD cash, then withdraw to their linked bank. This is platform trading, not guaranteed bullion repurchase.",
        lot: { minimumTokens: null, incrementTokens: null, bars: [] },
        fees: { issuerFeeBps: 22, issuerFixedUsd: 25, deliveryUsdPerLot: 0, insuranceBps: 0, assayUsdPerLot: 0, taxBps: null, conversionBps: null },
        settlementLegs: [
          { leg: "kms-erc20-to-native-kinesis-token", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
          { leg: "platform-sale-order-execution", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
          { leg: "c1usd-to-usd-conversion", maximumBusinessDays: null, typicalBusinessDays: null },
          { leg: "usd-bank-withdrawal", maximumBusinessDays: null, typicalBusinessDays: null },
        ],
      },
      reviewedAt: "2026-12-18", reviewExpiresAt: "2027-03-18",
      evidence: [
        { url: "https://kinesis.money/gold/", quote: "1 gold (KAU) = 1 gram of gold" },
        { url: "https://kinesis.money/about-us/fees/", quote: "KAU | 0.45% + $100 + delivery fee* | 100g gold. Coins or bars with a fine weight of 100g of .9999 gold. Buy or sell gold (KAU) and silver (KAG) bullion at the quoted market price, via the Kinesis dashboard or the Kinesis Exchange: | 0.22% fee. US | $25 | $100" },
        { url: "https://support.kinesis.money/hc/en-gb/articles/12439302237085-Redeem-physical-gold-and-silver", quote: "Redemptions are made in increments of 100 KAU or 200 KAG. Costs comprise 0.45% of the total order value, a $100 administration fee, and postage and packaging, which varies by destination." },
        { url: "https://support.kinesis.money/hc/en-gb/articles/12357113977117-How-are-my-gold-and-silver-held-and-audited", quote: "The physical precious metal backing the Kinesis gold (KAU) and silver (KAG) currencies, is stored within fully insured, world-class vaulting facilities across the globe, across Dubai, Hong Kong, Istanbul, Vaduz, London, New York, Singapore, Sydney, Toronto, Zurich, Panama City, Batam and Brisbane." },
        { url: "https://kinesis.money/about-us/documents/terms-of-use/", quote: "If Kinesis agrees to accept a requested Redemption of Kinesis Currency, it shall be on the basis that you will be required to comply with the terms and undertakings of this Clause 8. You acknowledge and agree that when placing an order, it may be executed in part. If part of an order is not executed, it will remain open until such time as it is executed or you cancel it in Kinesis Exchange." },
        { url: "https://support.kinesis.money/hc/en-gb/articles/35218102923293-Convert-between-C1-Stablecoins-and-cash", quote: "Convert between cash and supported Currency One stablecoins with a 0% conversion fee (spreads or minimums may apply). Use the convert function to move Currency One stablecoins back into their corresponding fiat currencies. Navigate to your fiat currency tile under Assets. Select Withdraw and follow the prompts to send funds to your linked bank account." },
        { url: "https://support.kinesis.money/hc/en-gb/articles/12398056853661-Sending-and-receiving-assets", quote: "Users must fully KYC-verify their accounts to buy and sell through on the Kinesis platform." },
        { url: "https://kmslabs.money/kms-labs-tcs/", quote: "Contract Address: KAU ERC20 0x14DAB79fD7B7B3f748d434812Fd6a9Aac460EA52. Redemption will only be 1:1 for each of the Tokens to the respective Kinesis Tokens. KMS Labs makes no representation or warranty that there will be direct redemption mechanisms available at all times or that any redemption will be processed within any particular timeframe. A holder must first redeem the Tokens to Kinesis Tokens and then follow Kinesis Cayman's redemption process then in force." },
      ],
    },
    costModel: {
      ...documentedVariableFee("KAU: 0.45% + $100 + delivery fee; KAG: 0.45% + $100 + delivery fee", "documented-variable"),
      feeBpsMax: 45,
      // Published as an additive per-redemption charge, not a minimum.
      feeComponents: [{ currency: "USD", terms: { flatAmount: 100 } }],
    },
    docs: [
      sourceRefRouteCapacityFees("Kinesis fees (re-read 2026-10-30)", "https://kinesis.money/about-us/fees/"),
      sourceRef(
        "Kinesis physical redemption guide",
        "https://support.kinesis.money/hc/en-gb/articles/12439302237085-Redeem-physical-gold-and-silver",
        ["route", "capacity", "access", "settlement"],
      ),
    ],
  },
  "kag-kinesis": {
    ...commodityIssuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: "2026-09-21",
    outputAssetType: "physical-commodity-delivery",
    physicalCommodityDelivery: {
      commodity: "XAG",
      deliverableOuncesPerToken: 1,
      minimumDeliveryTokens: 200,
      deliveryTermsUnbounded: true,
      feeModel: { bps: 45, flatUsd: 100, deliveryUsd: 0 }, sameNotionalEligible: false,
    },
    physicalToUsd: {
      metal: "XAG", fineTroyOuncesPerToken: 1,
      lot: { minimumTokens: 200, incrementTokens: 200, bars: [] },
      vaultLocations: ["london", "zurich", "singapore", "hong-kong", "other"], barClass: "small-bar-or-coin",
      saleLocation: "delivered", deliveryScope: "cross-border", fineness: 0.999,
      eligibility: "verified-customer",
      fees: { issuerFeeBps: 45, issuerFixedUsd: 100, deliveryUsdPerLot: null, insuranceBps: null, assayUsdPerLot: null, taxBps: null, conversionBps: null },
      settlementLegs: [
        { leg: "kms-erc20-to-native-kinesis-token", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
        { leg: "issuer-request-contact-only", maximumBusinessDays: 2, typicalBusinessDays: null },
        { leg: "issuer-acceptance-and-bullion-release", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
        { leg: "bullion-delivery", maximumBusinessDays: null, typicalBusinessDays: null },
      ],
      bestEffortIssuerCashOut: {
        operatingProcess: "Holders first request discretionary 1:1 redemption of the tracked KMS Labs Ethereum KAG ERC-20 to native Kinesis KAG; availability and completion time are not guaranteed. Verified customers may then sell native KAG on the Kinesis platform for C1USD, convert C1USD to USD cash, then withdraw to their linked bank. This is platform trading, not guaranteed bullion repurchase.",
        lot: { minimumTokens: null, incrementTokens: null, bars: [] },
        fees: { issuerFeeBps: 22, issuerFixedUsd: 25, deliveryUsdPerLot: 0, insuranceBps: 0, assayUsdPerLot: 0, taxBps: null, conversionBps: null },
        settlementLegs: [
          { leg: "kms-erc20-to-native-kinesis-token", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
          { leg: "platform-sale-order-execution", maximumBusinessDays: "unbounded", typicalBusinessDays: null },
          { leg: "c1usd-to-usd-conversion", maximumBusinessDays: null, typicalBusinessDays: null },
          { leg: "usd-bank-withdrawal", maximumBusinessDays: null, typicalBusinessDays: null },
        ],
      },
      reviewedAt: "2026-12-18", reviewExpiresAt: "2027-03-18",
      evidence: [
        { url: "https://kinesis.money/silver/", quote: "1 silver (KAG) = 1 ounce of silver" },
        { url: "https://kinesis.money/about-us/fees/", quote: "KAG | 0.45% + $100 + delivery fee* | 200oz silver. Coins or bars with a fine weight of 200oz of .999 silver. Buy or sell gold (KAU) and silver (KAG) bullion at the quoted market price, via the Kinesis dashboard or the Kinesis Exchange: | 0.22% fee. US | $25 | $100" },
        { url: "https://support.kinesis.money/hc/en-gb/articles/12439302237085-Redeem-physical-gold-and-silver", quote: "Redemptions are made in increments of 100 KAU or 200 KAG. Costs comprise 0.45% of the total order value, a $100 administration fee, and postage and packaging, which varies by destination." },
        { url: "https://support.kinesis.money/hc/en-gb/articles/12357113977117-How-are-my-gold-and-silver-held-and-audited", quote: "The physical precious metal backing the Kinesis gold (KAU) and silver (KAG) currencies, is stored within fully insured, world-class vaulting facilities across the globe, across Dubai, Hong Kong, Istanbul, Vaduz, London, New York, Singapore, Sydney, Toronto, Zurich, Panama City, Batam and Brisbane." },
        { url: "https://kinesis.money/about-us/documents/terms-of-use/", quote: "If Kinesis agrees to accept a requested Redemption of Kinesis Currency, it shall be on the basis that you will be required to comply with the terms and undertakings of this Clause 8. You acknowledge and agree that when placing an order, it may be executed in part. If part of an order is not executed, it will remain open until such time as it is executed or you cancel it in Kinesis Exchange." },
        { url: "https://support.kinesis.money/hc/en-gb/articles/35218102923293-Convert-between-C1-Stablecoins-and-cash", quote: "Convert between cash and supported Currency One stablecoins with a 0% conversion fee (spreads or minimums may apply). Use the convert function to move Currency One stablecoins back into their corresponding fiat currencies. Navigate to your fiat currency tile under Assets. Select Withdraw and follow the prompts to send funds to your linked bank account." },
        { url: "https://support.kinesis.money/hc/en-gb/articles/12398056853661-Sending-and-receiving-assets", quote: "Users must fully KYC-verify their accounts to buy and sell through on the Kinesis platform." },
        { url: "https://kmslabs.money/kms-labs-tcs/", quote: "Contract Address: KAG ERC20 0x56Ba8B58B7d1f6d384A1C4dD553F39ebc8741B8e. Redemption will only be 1:1 for each of the Tokens to the respective Kinesis Tokens. KMS Labs makes no representation or warranty that there will be direct redemption mechanisms available at all times or that any redemption will be processed within any particular timeframe. A holder must first redeem the Tokens to Kinesis Tokens and then follow Kinesis Cayman's redemption process then in force." },
      ],
    },
    costModel: {
      ...documentedVariableFee("KAU: 0.45% + $100 + delivery fee; KAG: 0.45% + $100 + delivery fee", "documented-variable"),
      feeBpsMax: 45,
      // Published as an additive per-redemption charge, not a minimum.
      feeComponents: [{ currency: "USD", terms: { flatAmount: 100 } }],
    },
    docs: [
      sourceRefRouteCapacityFees("Kinesis fees (re-read 2026-10-30)", "https://kinesis.money/about-us/fees/"),
      sourceRef(
        "Kinesis physical redemption guide",
        "https://support.kinesis.money/hc/en-gb/articles/12439302237085-Redeem-physical-gold-and-silver",
        ["route", "capacity", "access", "settlement"],
      ),
    ],
  },
  "cgo-comtech": {
    ...commodityIssuerBase,
    ...documentedBoundSupplyFull(REVIEWED_REMEDIATION_AT),
    reviewedAt: "2026-09-21",
    outputAssetType: "physical-commodity-delivery",
    physicalCommodityDelivery: {
      commodity: "XAU", deliverableOuncesPerToken: 1 / 31.1034768, minimumDeliveryTokens: 1000,
      deliveryTermsUnbounded: true,
      feeModel: { bps: 50, flatUsd: 0, deliveryUsd: 0 }, sameNotionalEligible: false,
    },
    physicalToUsd: {
      metal: "XAU", fineTroyOuncesPerToken: 0.03211859582205935,
      lot: { minimumTokens: 1000, incrementTokens: 1000, bars: [{ barId: "contractual-one-kilogram-999-minimum-purity", fineTroyOunces: 32.118595822059355 }] },
      vaultLocations: ["other"], barClass: "kilobar",
      saleLocation: "in-vault", deliveryScope: "same-jurisdiction", fineness: 0.999,
      eligibility: "verified-customer",
      fees: { issuerFeeBps: 100, issuerFixedUsd: null, deliveryUsdPerLot: null, insuranceBps: 0, assayUsdPerLot: null, taxBps: null, conversionBps: null },
      settlementLegs: [{ leg: "issuer-release-and-vault-collection", maximumBusinessDays: null, typicalBusinessDays: null }],
      bestEffortIssuerCashOut: {
        operatingProcess: "ComTech app publishes a sell quote during international market hours; holder places a sell order and receives funds into the trading-platform account. Bank withdrawal and spendable USD endpoint are undocumented.",
        lot: { minimumTokens: null, incrementTokens: null, bars: [] },
        fees: { issuerFeeBps: null, issuerFixedUsd: null, deliveryUsdPerLot: 0, insuranceBps: 0, assayUsdPerLot: 0, taxBps: null, conversionBps: null },
        settlementLegs: [
          { leg: "app-sell-order-execution", maximumBusinessDays: null, typicalBusinessDays: null },
          { leg: "platform-funds-to-spendable-usd", maximumBusinessDays: null, typicalBusinessDays: null },
        ],
      },
      reviewedAt: "2026-12-18", reviewExpiresAt: "2027-03-18",
      evidence: [
        { url: "https://cgold.ae/assets/pdf/Terms_and_Conditions.pdf", quote: "Each Digital Gold unit represents undivided ownership and specific interest in one (1) gram of at least 999 purity gold in the Gold Reserves. The physical Gold Reserves will be of standardised 1 kg bars of 999 purity from internationally accepted refineries. You may instruct the Digitization Entity to convert Digital Gold to physical gold from the Gold Reserves of a minimum quantity of one kilogram and in further denominations of one kilogram each" },
        { url: "https://cgold.ae/assets/pdf/Terms_and_Conditions.pdf", quote: "The Digitization Entity shall procure the release of the underlying Gold Reserves of the Redeemed Digital Gold Units (\"Redeemed Gold Bars\"), less applicable fees, and to procure Your collection of the Redeemed Gold Bars in person in the Vault or request delivery of the Commodity to You at Your own cost and expense (certain limitations apply) on the terms and conditions set out herein. The Digitization Entity shall store the Gold Reserves with custodians of international repute in the UAE or elsewhere operating specialized high-security storage facilities" },
        { url: "https://cgold.ae/Digitalgold", quote: "Transaction Fees: Nil. Custody Fees: Nil. Insurance Fees: Nil. Transfer Fees: 0.50%. Physical Gold Redemption Fees: 0.50%" },
        { url: "https://cgold.ae/assets/pdf/ComTech_Gold_FAQ_Final.pdf", quote: "ComTech Gold provides a sell price quote on their ComTech Gold app during international market hours You can choose to sell any amount to a maximum of the amount of gold that you own. Retail Customers are required to provide us with the requisite KYC documents and enter the basic personal information" },
      ],
    },
    costModel: documentedVariableFee("The issuer's fee table lists a 0.50% physical redemption fee and a 0.50% transfer fee. The contract terms set a 1,000 CGO minimum, while the FAQ lists 10 CGO. Making, delivery and any storage charges are extra.", "documented-variable"),
    docs: [
      sourceRef("CGO FAQ: 10 CGO minimum", "https://cgold.ae/assets/pdf/ComTech_Gold_FAQ_Final.pdf", ["route", "access", "fees"]),
      sourceRef("CGO contractual terms: 1,000 CGO minimum", "https://cgold.ae/assets/pdf/Terms_and_Conditions.pdf", ["route", "capacity", "access", "fees"]),
      sourceRefRouteCapacityFees("ComTech Gold digital gold (reviewed 2026-12-24)", "https://cgold.ae/Digitalgold"),
    ],
  },
  "dgld-gold-token-sa": {
    ...commodityIssuerBase,
    ...documentedBoundSupplyFull(REVIEWED_REMEDIATION_AT),
    reviewedAt: "2026-09-21",
    outputAssetType: "physical-commodity-delivery",
    physicalCommodityDelivery: {
      commodity: "XAU", deliverableOuncesPerToken: 1, minimumDeliveryTokens: 1 / 31.1034768,
      deliveryTermsUnbounded: true,
      feeModel: { bps: 0, flatUsd: 0, deliveryUsd: 0 }, sameNotionalEligible: false,
    },
    physicalToUsd: {
      metal: "XAU", fineTroyOuncesPerToken: 1,
      lot: { minimumTokens: 0.03215074656862798, incrementTokens: null, bars: [{ barId: "gold-avenue-pamp-lady-fortuna-one-gram", fineTroyOunces: 0.03214753149397112 }] },
      vaultLocations: ["other"], barClass: "small-bar-or-coin",
      saleLocation: "delivered", deliveryScope: "cross-border", fineness: 0.9999,
      eligibility: "verified-customer",
      fees: { issuerFeeBps: 0, issuerFixedUsd: null, deliveryUsdPerLot: null, insuranceBps: null, assayUsdPerLot: null, taxBps: null, conversionBps: null },
      settlementLegs: [
        { leg: "gold-avenue-quote-and-compliance", maximumBusinessDays: null, typicalBusinessDays: null },
        { leg: "europe-shipping-after-order-acceptance", maximumBusinessDays: null, typicalBusinessDays: 7 },
      ],
      reviewedAt: "2026-12-18", reviewExpiresAt: "2027-03-18",
      evidence: [
        { url: "https://dgld.ch/docs/terms", quote: "Each fungible DGLD token represents co-ownership rights corresponding to one fine troy ounce of LBMA Certified Gold. The Gold is held in segregated, secure and insured vault in Switzerland, under the custody of MKS PAMP, as part of the Services performed by GTSA (see Section 5.2 and 5.3). Any persons involved must comply with KYC, AML/CFT and sanctions-related requirements when requested by GTSA." },
        { url: "https://dgld.ch/docs/terms", quote: "No Burning Fee shall apply where Delivery is effected pursuant to Section 8.2.2 unless expressly provided otherwise. The Tokenholder shall bear all premiums, fees, charges and expenses imposed by the approved third-party provider in connection with the Delivery, including any fabrication premium, logistics, handling, transportation, insurance, customs duties, taxes and any other applicable costs." },
        { url: "https://dgld.ch/news/dgld-complete-step-by-step-guide-november-2025", quote: "Decide how many grams you want (minimum 1 g). Bars: sealed PAMP Lady Fortuna, 999.9 fine. Europe: 3–7 business days, insured post" },
      ],
    },
    costModel: documentedVariableFee(
      "DGLD terms section 10.3 lists an initial 0.25% token burning fee for direct issuer delivery, plus delivery expenses. Approved third-party delivery under section 8.2.2 avoids the burning fee. Provider premiums, handling, shipping, insurance, customs and taxes vary. Neither option sets a total cost for selling the gold for US dollars.", "documented-variable",
    ),
    docs: [
      sourceRefRouteCapacity("DGLD homepage", "https://dgld.ch/"),
      sourceRef("DGLD Swiss redemptions", "https://dgld.ch/news/dgld-european-swiss-redemptions", [
        "route",
        "capacity",
        "access",
        "settlement",
      ]),
      sourceRef("DGLD December 11, 2026 general terms: physical delivery and costs", "https://dgld.ch/docs/terms", ["route", "fees", "settlement"]),
      sourceRef("DGLD physical delivery FAQ", "https://dgld.ch/about-faq", ["route", "fees"]),
    ],
  },
  // Re-reviewed 2026-08-19 (issue #865). The issuer route itself is unchanged
  // and still documented, but the prior 2026-03-23 stamp predated the events
  // that made it the *only* route: WUSD lost every CEX venue between 07-25 and
  // 08-04 and circulating fell ~94% (9.99M to 0.61M). A holder who cannot open
  // a WSPN corporate account now has no exit at par, so the eligibility gate is
  // named explicitly rather than left to the access model alone.
};

export const PGOLD_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "pgold-pleasing": {
    ...commodityIssuerBase,
    ...reviewedDirectRedemptionSupplyFull,
    reviewedAt: "2026-09-21",
    outputAssetType: "physical-commodity-delivery",
    physicalCommodityDelivery: {
      commodity: "XAU", deliverableOuncesPerToken: 1, minimumDeliveryTokens: 32.15,
      deliveryTermsUnbounded: true,
      feeModel: { bps: 50, flatUsd: 0, deliveryUsd: 0 }, sameNotionalEligible: false,
    },
    physicalToUsd: {
      metal: "XAU", fineTroyOuncesPerToken: 0.9999,
      lot: { minimumTokens: 32.15, incrementTokens: null, bars: [] },
      vaultLocations: ["hong-kong"], barClass: "small-bar-or-coin",
      saleLocation: "delivered", deliveryScope: "same-jurisdiction", fineness: 0.9999,
      eligibility: "verified-customer",
      fees: { issuerFeeBps: null, issuerFixedUsd: null, deliveryUsdPerLot: null, insuranceBps: null, assayUsdPerLot: null, taxBps: null, conversionBps: null },
      settlementLegs: [{ leg: "issuer-redemption-and-offline-pickup", maximumBusinessDays: "unbounded", typicalBusinessDays: null }],
      reviewedAt: "2026-12-18", reviewExpiresAt: "2027-03-18",
      evidence: [
        { url: "https://pleasing.gitbook.io/docs/user-guide/redeem-physical-gold", quote: "Enter the PGOLD amount on the left (minimum 32.15 PGOLD per redemption). The right side shows the quantity of physical gold you will receive. The swap is always at 1 PGOLD = 1 ounce of 99.99% pure gold. Wait for customer support to contact you for the subsequent offline pickup." },
        { url: "https://pleasing.gitbook.io/docs/legal/terms-of-sale-and-service", quote: "Eligible KYC/KYB-verified holders may request redemption. Initial physical delivery/collection supported in Hong Kong (expanded APAC coverage may follow). Bar sizes, minimum redemption thresholds, lead times, and logistics constraints apply. Redemption, handling, insurance, and delivery fees per the Fee Schedule. We use commercially reasonable efforts; delays may occur due to market/liquidity, logistics, regulatory, or force-majeure events. We may refuse, suspend, or terminate Token Services at any time to comply with law, risk, or operational requirements." },
      ],
    },
    executionModel: "opaque",
    costModel: documentedVariableFee(
      "Physical gold redemption requires KYC and compliance checks, with additional fees, minimums, and logistics that vary by jurisdiction and program terms", "documented-variable",
    ),
    docs: [
      sourceRef("PGOLD physical redemption minimum and fee", "https://pleasing.gitbook.io/docs/user-guide/redeem-physical-gold", ["route", "fees", "access"]),
      sourceRef("PGOLD additional handling, insurance and delivery terms", "https://pleasing.gitbook.io/docs/legal/terms-of-sale-and-service", ["route", "fees"]),
      sourceRef("PGOLD token features", "https://pleasing.gitbook.io/docs/tokenized-gold-pgold/token-features", [
        "route",
        "capacity",
        "access",
        "fees",
      ]),
      sourceRef("Pleasing AML/CFT policy", "https://pleasing.gitbook.io/docs/legal/aml-cft-and-sanctions-policy", [
        "access",
      ]),
    ],
  },
};
