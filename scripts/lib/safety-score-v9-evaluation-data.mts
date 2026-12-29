/**
 * Reviewed ledgers and runtime-imported data, plus the Worker full-catalog bytes.
 * Transfer/shock registries imported during fact compilation are pinned too;
 * latest mechanism capture hash/R2 refs retain their separate manifest binding.
 * Catalog generator correctness is guarded by decoded-versus-source equality.
 * `.json` members hash their stable parsed value (formatting-neutral, every
 * value kept); `.ts` members, including the data-directory modules carrying
 * logic, stay byte-hashed. Capture refs and packed catalog values are unchanged.
 */
export const V9_SCORE_INPUT_DATA_PATHS = [
  "shared/data/business-calendars/physical.ts",
  "shared/data/business-calendars/reviewed.ts",
  "shared/data/safety-score-v9/access-lookthrough-reviews-v1.json",
  "shared/data/safety-score-v9/chain-maturity-reviews-v1.ts",
  "shared/data/safety-score-v9/custody-entities.generated.json",
  "shared/data/safety-score-v9/evidence-gap-classifications-runtime.generated.json",
  "shared/data/safety-score-v9/evidence-gap-classifications-v1.json",
  "shared/data/safety-score-v9/exit-execution-model-reviews-v1.json",
  "shared/data/safety-score-v9/incident-runtime-v1.generated.json",
  "shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.json",
  "shared/data/safety-score-v9/lane-screening-emitter-inventory-v1.json",
  "shared/data/safety-score-v9/lender-collateral-classes-v1.json",
  "shared/data/safety-score-v9/mechanism-review-overlays-runtime.generated.json",
  "shared/data/safety-score-v9/mechanism-review-overlays-v1.json",
  "shared/data/safety-score-v9/methodology-policy-candidate-v1.json",
  "shared/data/safety-score-v9/reserve-bound-facts-v1.json",
  "shared/data/safety-score-v9/shock-coverage-runtime.generated.json",
  "shared/data/safety-score-v9/supply-attribution-reviews-v1.json",
  "shared/data/safety-score-v9/transfer-review-overlays-v1.json",
  "shared/data/safety-score-v9/wrapper-allocation-reviews-v1.json",
  "shared/data/stablecoins/canonical-order.json",
  "shared/data/stablecoins/coins.generated.json",
  "shared/data/stablecoins/coins.worker-full.generated.json",
  "shared/data/stablecoins/coins.worker-runtime.generated.json",
  "shared/data/stablecoins/listing-decisions.json"
] as const;

export const V9_CATALOG_DECODER_PATHS = [
  "shared/types/worker-catalog.ts",
  "worker/src/lib/full-stablecoin-catalog.ts",
] as const;
