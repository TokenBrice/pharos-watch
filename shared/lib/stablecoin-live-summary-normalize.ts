import { canCarryPriceChecks } from "../types/price";
import type { StablecoinLiveSummary } from "../types/stablecoin-live-summary";
import { isObservedPrice } from "./pricing-source-policy";

/** Nominal references never become observed display prices, regardless of transport. */
export function normalizeStablecoinLiveSummary(summary: StablecoinLiveSummary): StablecoinLiveSummary {
  const observed = isObservedPrice(summary);
  if (observed && (!summary.priceChecks || canCarryPriceChecks(summary))) return summary;
  const { priceChecks: _checks, ...withoutChecks } = summary;
  if (observed) return withoutChecks;
  const { priceDerivation: _derivation, pricePublicationReason: _publicationReason, ...rest } = withoutChecks;
  return {
    ...rest,
    price: null,
    priceConfidence: null,
    priceUpdatedAt: null,
    priceObservedAt: null,
    ...(summary.priceSyncedAt !== undefined ? { priceSyncedAt: null } : {}),
    ...(summary.consensusSources !== undefined ? { consensusSources: [] } : {}),
    ...(summary.agreeSources !== undefined ? { agreeSources: [] } : {}),
  };
}
