// Re-export shim: Sui identity lives in worker/src/lib beside pool identity.
export {
  SUI_CLMM_DEPLOYMENTS,
  suiClmmFamily,
  suiClmmPoolId,
  suiCoinType,
  suiObjectId,
  type SuiClmmFamily,
} from "../../../lib/dex-liquidity-pool-identity/sui-identity";
