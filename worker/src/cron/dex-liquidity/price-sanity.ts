// Re-export shim: the module lives in worker/src/lib so dex-api-pool-shaping imports
// it without a lib -> cron value edge.
export {
  classifyDexObservationPrice,
  forDexPriceCandidateCollection,
  isPlausibleDexObservationPrice,
} from "../../lib/dex-liquidity-price-sanity";
