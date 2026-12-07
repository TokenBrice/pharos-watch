// Re-export shim: the module lives in worker/src/lib so dex-api-token-pricing
// imports it without a lib -> cron value edge.
export {
  buildChainAddressKey,
  getChainScopedSymbolIds,
  normalizeTokenAddress,
  resolveTrackedStablecoinId,
} from "../../lib/dex-liquidity-token-resolution";
