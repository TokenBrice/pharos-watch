// Re-export shim: the module lives in worker/src/lib so lib readers (depeg-helpers,
// primary-price-collector) import it without a lib -> cron value edge.
export {
  admitsRollbackDexVote,
  configuredPrimaryUpstreamKeys,
  directUsdVenueKeys,
  getDexGroupLineage,
  getDexObservationLineage,
  readDexPriceLineage,
  selectIndependentChallengerPools,
  type DexPriceLineage,
} from "../../lib/dex-liquidity-price-lineage";
