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
  "scripts/lib/first-execution-imports.mjs": {
    reason: "Node `--import` loader hook spawned by scripts/__tests__/first-execution-acceptance.test.ts.",
    consumer: "scripts/__tests__/first-execution-acceptance.test.ts",
  },
  "scripts/lib/critical-coverage-filter.mts": {
    reason: "Vitest coverage-filter helper imported by scripts/__tests__/critical-ownership.test.ts.",
    consumer: "scripts/__tests__/critical-ownership.test.ts",
  },
  "scripts/lib/isolate-local-state-registry-check.ts": {
    reason: "Static registry contract helper imported by scripts/__tests__/isolate-local-state-registry.test.ts.",
    consumer: "scripts/__tests__/isolate-local-state-registry.test.ts",
  },
  "scripts/lib/markdown-fixture-release.ts": {
    reason: "Shared fixture release constant imported by scripts/__tests__/generate-markdown-exports.test.ts.",
    consumer: "scripts/__tests__/generate-markdown-exports.test.ts",
  },
  "scripts/lib/mechanism-measurement/measure.ts": {
    reason: "Operator-retained frozen non-shock CDP replay engine (DEC-20261221-1 OP-23); exercised by measure-cdp-mechanism-metrics.test.ts.",
    consumer: "scripts/__tests__/measure-cdp-mechanism-metrics.test.ts",
  },
  "scripts/lib/mechanism-measurement/evidence-envelope.ts": {
    reason: "Frozen non-shock CDP replay dependency (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/fx-protocol.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/gho.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/liquity-v1.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/liquity-v2-enumerated.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/mento-conversion.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/resupply.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/wrapper.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
  "scripts/lib/mechanism-measurement/families/yamato.ts": {
    reason: "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
    consumer: "scripts/lib/mechanism-measurement/measure.ts",
  },
};

/** Exports whose only consumers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_EXPORTS: Record<string, string> = {};
export const DEBT_MODULES: Record<string, DebtModuleEntry> = {};

/** Unreferenced exports kept on purpose; deletion is a separate pass. */
export const DEBT_EXPORTS: Record<string, string> = {};
