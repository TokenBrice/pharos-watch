import { defineRecordEntries, finalizeBackstopRegistry } from "../factory";
import { REVIEWED_MAY_BATCH_AT, REVIEWED_REMEDIATION_AT } from "../review-dates";
import { VAULT_AND_SWAP_CONFIGS } from "./vault-and-swap";
import { PRIMARY_REDEMPTION_CONFIGS } from "./primary-redemptions";
import { SAVINGS_WRAPPER_CONFIGS, SAVINGS_VAULT_CONFIGS } from "./savings";
import { SYNTHETIC_DOLLAR_CONFIGS } from "./synthetic-dollars";
import { PROTOCOL_LIQUIDITY_CONFIGS } from "./protocol-liquidity";
import { PROTOCOL_SWAP_CONFIGS } from "./protocol-swaps";
import { YIELD_STRATEGY_CONFIGS } from "./yield-strategies";
import { CROSS_CHAIN_CONFIGS } from "./cross-chain";

// Preserve registry iteration order for the live producer.
const STABLECOIN_REDEEM_ENTRIES = [
  ...defineRecordEntries(VAULT_AND_SWAP_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/vault-and-swap.ts",
  }),
  ...defineRecordEntries(PRIMARY_REDEMPTION_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/primary-redemptions.ts",
  }),
  ...defineRecordEntries(SAVINGS_WRAPPER_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/savings.ts",
  }),
  ...defineRecordEntries(SYNTHETIC_DOLLAR_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/synthetic-dollars.ts",
  }),
  ...defineRecordEntries(PROTOCOL_LIQUIDITY_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/protocol-liquidity.ts",
  }),
  ...defineRecordEntries(PROTOCOL_SWAP_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/protocol-swaps.ts",
  }),
  ...defineRecordEntries(SAVINGS_VAULT_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/savings.ts",
  }),
  ...defineRecordEntries(YIELD_STRATEGY_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/yield-strategies.ts",
  }),
  ...defineRecordEntries(CROSS_CHAIN_CONFIGS, {
    sourceFilePath: "shared/lib/redemption-backstop-configs/stablecoin-redeem/cross-chain.ts",
  }),
];

const FINALIZED_STABLECOIN_REDEEM_BACKSTOP_REGISTRY = finalizeBackstopRegistry(
  STABLECOIN_REDEEM_ENTRIES,
  [
    { stablecoinIds: ["usd0-usual"] },
    { stablecoinIds: ["yousd-yield-optimizer"], reviewedAt: REVIEWED_REMEDIATION_AT },
    {
      stablecoinIds: ["pusd-polymarket", "susd-solayer", "xdai-gnosis"],
      reviewedAt: REVIEWED_MAY_BATCH_AT,
    },
  ],
);

export const STABLECOIN_REDEEM_BACKSTOP_ENTRIES = FINALIZED_STABLECOIN_REDEEM_BACKSTOP_REGISTRY.entries;
