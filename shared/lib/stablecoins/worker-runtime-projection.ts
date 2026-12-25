// One authority for the Worker runtime projection slices that are narrower than
// "copy the field": the registry generator writes them and Worker readers rely
// on them, so neither side may keep its own copy of these lists.

/** Assets whose reviewed V9 route inventories are built from registry routes. */
export const WORKER_RUNTIME_ROUTE_ASSET_IDS: ReadonlySet<string> = new Set(["jtrsy-anemoy", "wm-m0", "xaut-tether"]);

/** Route fields those inventories, their validators, and their digests read. */
export const WORKER_RUNTIME_ROUTE_FIELDS = [
  "id", "destinationChain", "contractAddress", "controllerAddress", "canonicalChain", "routeClass",
  "issuanceModel", "semantics", "riskTier", "representationId", "reviewDisposition", "failureDomainKeys",
] as const;

/** Link labels Worker readers select; the first authored link is always kept as their fallback. */
export const WORKER_RUNTIME_LINK_LABELS: ReadonlySet<string> = new Set([
  "App", "Dashboard", "Docs", "Earn", "Mint", "Portal", "Proof of Reserve", "Stake", "Transparency", "Website",
]);

/** Compact `reserveReview` slice projected for readable curated-only coins without a live-reserve feed. */
export const WORKER_RUNTIME_CURATED_RESERVE_REVIEW_FIELDS = [
  "reviewedAt",
  "compositionAsOf",
  "scope",
  "nonLinkDispositions",
] as const;
