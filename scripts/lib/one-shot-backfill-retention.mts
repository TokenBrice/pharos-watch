/**
 * Pure Node-safe retention metadata for `worker/scripts/one-shot-backfill.ts` jobs.
 *
 * Kept outside `worker/src/` so `scripts/maintenance/weekly-curation-digest.mjs`
 * can surface upcoming `retireBy` deadlines without importing Worker runtime code.
 */

export type OneShotBackfillRetention =
  | "reusable"
  | { readonly retireBy: string; readonly issue: number };

export interface OneShotBackfillRetentionEntry {
  readonly retention: OneShotBackfillRetention;
  readonly rationale: string;
}

export const ONE_SHOT_BACKFILL_RETENTION = {
  "backfill-depegs": {
    retention: "reusable",
    rationale: "Reusable historical depeg replay from stored price series.",
  },
  "backfill-supply-history": {
    retention: "reusable",
    rationale: "Reusable historical supply snapshot backfill for newly tracked or repaired coins.",
  },
  "backfill-stability-index": {
    retention: "reusable",
    rationale: "Reusable historical PSI rebuild after methodology or input corrections.",
  },
  "audit-depeg-history": {
    retention: "reusable",
    rationale: "Reusable depeg provenance and PSI consistency audit/repair job.",
  },
  "backfill-cg-prices": {
    retention: "reusable",
    rationale: "Reusable CoinGecko historical price gap backfill.",
  },
  "backfill-mint-burn-prices": {
    retention: "reusable",
    rationale: "Reusable mint/burn historical USD price repair.",
  },
  "backfill-mint-burn": {
    retention: "reusable",
    rationale: "Reusable historical mint/burn event ingestion for newly onboarded configs.",
  },
  "backfill-tape": {
    retention: "reusable",
    rationale: "Reusable TAPE historical projection repair.",
  },
  "reclassify-atomic-roundtrips": {
    retention: "reusable",
    rationale: "Reusable mint/burn atomic roundtrip reclassification after rule updates.",
  },
  "backfill-blacklist-historical-usd": {
    retention: "reusable",
    rationale: "Reusable historical blacklist event USD valuation backfill.",
  },
  "backfill-blacklist-current-balances": {
    retention: "reusable",
    rationale: "Reusable blacklist current-balance snapshot rebuild for new configs.",
  },
  "repair-depeg-onset": {
    retention: { retireBy: "2027-01-31", issue: 2669 },
    rationale: "Single reviewed hyUSD onset repair (DEC-20261230-10); retire once production readback is recorded.",
  },
} as const satisfies Record<string, OneShotBackfillRetentionEntry>;

export type OneShotBackfillJobName = keyof typeof ONE_SHOT_BACKFILL_RETENTION;
