/**
 * Allowlists for scripts/ci/check-unused-code.ts (`SCANNER_BLIND_SPOTS` for consumers
 * invisible to static import graphs; `DEBT` for intentionally retained unreferenced code, target empty).
 * Export keys are "<repo-relative path>::<exported symbol>"; module keys are repo-relative paths.
 */

export interface ScannerBlindSpotModuleEntry {
  reason: string;
  consumer?: string;
}

export type DebtModuleEntry =
  | { reason: string; reviewBy: string }
  | { reason: string; permanentDecision: string };

/** Modules whose only importers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_MODULES: Record<string, ScannerBlindSpotModuleEntry> = {
  "shared/lib/pharosville-api-contract.ts": {
    reason: "External contract consumed by standalone PharosVille (docs/frontend-runtime-and-seo.md#standalone-pharosville).",
  },
  "shared/types/pharosville.ts": {
    reason: "Payload schema for shared/lib/pharosville-api-contract.ts (standalone PharosVille consumer).",
    consumer: "shared/lib/pharosville-api-contract.ts",
  },
  "worker/src/lib/og-harfbuzz.ts": {
    reason: "Wrangler [alias] target for `harfbuzzjs` consumed by satori inside node_modules.",
    consumer: "worker/wrangler.toml",
  },
  "worker/scripts/lib/v9-resource-offline.mjs": {
    reason: "Preloaded dynamically by scripts/maintenance/qualify-worker-memory.mjs and V9 resource budget tests.",
    consumer: "scripts/maintenance/qualify-worker-memory.mjs",
  },
  "worker/scripts/lib/v9-resource-heavy-warm-probe.ts": {
    reason: "Spawned by path from worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts.",
    consumer: "worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts",
  },
  "scripts/lib/critical-coverage-filter.mts": {
    reason: "Vitest coverage-filter helper imported by scripts/__tests__/critical-ownership.test.ts.",
    consumer: "scripts/__tests__/critical-ownership.test.ts",
  },
};

/** Exports whose only consumers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_EXPORTS: Record<string, string> = {};
export const DEBT_MODULES: Record<string, DebtModuleEntry> = {};

/** Unreferenced exports kept on purpose; deletion is a separate pass. */
export const DEBT_EXPORTS: Record<string, string> = {};
