// Reviewed full catalog and active publication cardinalities (R5). Never
// truncate a catalog or card inventory to satisfy these admission limits.
// Release 3 (Owner Decision D2): queued evaluation admits 640 catalog / 450
// active; monolithic "off" rollback keeps its own Decision A6 cap in
// worker/src/lib/safety-score-v9/resource-budget.ts.
export const SAFETY_SCORE_V9_CATALOG_MAX_ASSETS = 640;
export const SAFETY_SCORE_V9_ACTIVE_MAX_ASSETS = 450;
