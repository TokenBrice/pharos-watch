/**
 * Shared family-disposition authority for Safety Score v9 JSON review
 * registries, consumed by both `scripts/maintenance/weekly-curation-digest.mjs`
 * (dated-review lookahead) and `worker/scripts/list-curation-expiry-queue.ts`
 * (active vs inactive/history census).
 *
 * A registry marked `"inactive"` stays wired for `check:review-registry-wiring`
 * and is accounted for in the expiry-queue inactive census, but produces zero
 * renewal alerts in the weekly curation digest.
 */

export type V9ReviewRegistryDisposition = "active" | "inactive";

export interface V9InactiveSectionDisposition {
  readonly key: "reviews" | "localReviews";
  readonly pointer: string;
  readonly disposition: "inactive";
  readonly note: string;
}

export interface V9ReviewRegistryDispositionEntry {
  readonly source: string;
  readonly registryLabel: string;
  readonly ownerSkill: string;
  readonly disposition: V9ReviewRegistryDisposition;
  readonly inactiveSections?: readonly V9InactiveSectionDisposition[];
}

export const V9_REVIEW_REGISTRY_DISPOSITIONS: readonly V9ReviewRegistryDispositionEntry[] = [
  {
    source: "shared/data/safety-score-v9/exit-execution-model-reviews-v1.json",
    registryLabel: "Exit execution model reviews",
    ownerSkill: "safety-score-curation",
    disposition: "active",
  },
  {
    source: "shared/data/safety-score-v9/transfer-review-overlays-v1.json",
    registryLabel: "Transfer scope reviews",
    ownerSkill: "safety-score-curation",
    disposition: "active",
  },
  {
    source: "shared/data/safety-score-v9/wrapper-allocation-reviews-v1.json",
    registryLabel: "Wrapper allocation reviews",
    ownerSkill: "safety-score-curation",
    disposition: "inactive",
    inactiveSections: [
      {
        key: "reviews",
        pointer: "wrapper-allocation-reviews-v1.json#/reviews",
        disposition: "inactive",
        note: "dates carried/validated only; no active compiler consumer — not a renewal",
      },
      {
        key: "localReviews",
        pointer: "wrapper-allocation-reviews-v1.json#/localReviews",
        disposition: "inactive",
        note: "dates carried/validated only; no active compiler consumer — not a renewal",
      },
    ],
  },
];
