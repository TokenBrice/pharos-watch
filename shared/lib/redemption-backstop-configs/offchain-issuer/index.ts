import { defineRecordEntries, finalizeBackstopRegistry } from "../factory";
import { DOCUMENTED_ENTITLEMENT_ENTRIES } from "./documented-entitlements";
import { COMMODITY_OFFCHAIN_CONFIGS } from "./commodity";
import { PAYMENT_TOKEN_CONFIGS, BANK_AND_PAYMENT_CONFIGS } from "./payment-tokens";
import { FUND_ISSUER_CONFIGS } from "./funds";
import { BOUNDED_TERMS_ISSUER_CONFIGS } from "./bounded-terms";
import { MAJOR_ISSUER_OFFCHAIN_CONFIGS } from "./major-issuers";
import { NON_USD_AND_TOKENIZED_OFFCHAIN_CONFIGS } from "./non-usd-and-tokenized";
import { BULLION_CONFIGS, PGOLD_CONFIGS } from "./precious-metals";
import { FIAT_ISSUER_CONFIGS, PLATFORM_ISSUER_CONFIGS } from "./fiat-redemptions";
import { REVIEWED_NON_USD_BATCH_AT, REVIEWED_REMEDIATION_AT } from "./shared";

const OFFCHAIN_ISSUER_REGISTRY_ENTRIES = [
  ...DOCUMENTED_ENTITLEMENT_ENTRIES,
  ...defineRecordEntries(PAYMENT_TOKEN_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/payment-tokens.ts",
  }),
  ...defineRecordEntries(FUND_ISSUER_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/funds.ts",
  }),
  ...defineRecordEntries(BANK_AND_PAYMENT_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/payment-tokens.ts",
  }),
  ...defineRecordEntries(MAJOR_ISSUER_OFFCHAIN_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/major-issuers.ts",
  }),
  ...defineRecordEntries(NON_USD_AND_TOKENIZED_OFFCHAIN_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/non-usd-and-tokenized.ts",
  }),
  ...defineRecordEntries(COMMODITY_OFFCHAIN_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/commodity.ts",
  }),
  ...defineRecordEntries(BULLION_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/precious-metals.ts",
  }),
  ...defineRecordEntries(FIAT_ISSUER_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/fiat-redemptions.ts",
  }),
  ...defineRecordEntries(PGOLD_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/precious-metals.ts",
  }),
  ...defineRecordEntries(PLATFORM_ISSUER_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/fiat-redemptions.ts",
  }),
  ...defineRecordEntries(BOUNDED_TERMS_ISSUER_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/offchain-issuer/bounded-terms.ts",
  }),
];

const FINALIZED_OFFCHAIN_ISSUER_BACKSTOP_REGISTRY = finalizeBackstopRegistry(
  OFFCHAIN_ISSUER_REGISTRY_ENTRIES,
  [
    {
      stablecoinIds: [
        "usdt-tether", "usdc-circle", "pyusd-paypal", "fdusd-first-digital", "rlusd-ripple",
        "eurc-circle", "usdg-paxos", "usd1-world-liberty-financial", "ausd-agora", "tusd-trueusd",
        "brz-transfero", "a7a5-old-vector", "ylds-figure", "usdtb-ethena",
        "usyc-hashnote", "buidl-blackrock", "paxg-paxos", "xaut-tether",
        "kau-kinesis", "kag-kinesis",
      ],
    },
    {
      stablecoinIds: ["zarp-zarp", "cetes-etherfuse", "cgo-comtech", "dgld-gold-token-sa"],
      reviewedAt: REVIEWED_REMEDIATION_AT,
    },
    {
      stablecoinIds: [
        "audx-aussie-dollar-token", "brl1-brl1", "cngn-compliant-naira", "kgst-kyrgyz-som",
        "reur-royal-euro", "wars-argentine-peso", "eusd-telcoin", "rusd-royal-dollar",
      ],
      reviewedAt: REVIEWED_NON_USD_BATCH_AT,
    },
  ],
);

export const OFFCHAIN_ISSUER_BACKSTOP_ENTRIES = FINALIZED_OFFCHAIN_ISSUER_BACKSTOP_REGISTRY.entries;
