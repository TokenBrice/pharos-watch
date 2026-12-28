/**
 * Allowlists for scripts/ci/check-unused-code.ts (`SCANNER_BLIND_SPOTS` for consumers
 * invisible to static import graphs; `DEBT` for intentionally retained unreferenced code, target empty).
 * Export keys are "<repo-relative path>::<exported symbol>"; module keys are repo-relative paths.
 */

/** Modules whose only importers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_MODULES: Record<string, string> = {
  "shared/lib/pharosville-api-contract.ts":
    "External contract consumed by standalone PharosVille (docs/frontend-runtime-and-seo.md#standalone-pharosville).",
  "shared/types/pharosville.ts":
    "Payload schema for shared/lib/pharosville-api-contract.ts (standalone PharosVille consumer).",
  "worker/src/lib/og-harfbuzz.ts":
    "Wrangler [alias] target for `harfbuzzjs` consumed by satori inside node_modules.",
  "worker/scripts/lib/v9-resource-offline.mjs":
    "Preloaded dynamically by scripts/maintenance/qualify-worker-memory.mjs and V9 resource budget tests.",
  "worker/scripts/lib/v9-resource-heavy-warm-probe.ts":
    "Spawned by path from worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts.",
  "scripts/lib/first-execution-imports.mjs":
    "Node `--import` loader hook spawned by scripts/__tests__/first-execution-acceptance.test.ts.",
  "scripts/lib/critical-coverage-filter.mts":
    "Vitest coverage-filter helper imported by scripts/__tests__/critical-ownership.test.ts.",
  "scripts/lib/isolate-local-state-registry-check.ts":
    "Static registry contract helper imported by scripts/__tests__/isolate-local-state-registry.test.ts.",
  "scripts/lib/markdown-fixture-release.ts":
    "Shared fixture release constant imported by scripts/__tests__/generate-markdown-exports.test.ts.",
  "scripts/lib/mechanism-measurement/measure.ts":
    "Operator-retained frozen non-shock CDP replay engine (DEC-20261221-1 OP-23); exercised by measure-cdp-mechanism-metrics.test.ts.",
  "scripts/lib/mechanism-measurement/evidence-envelope.ts":
    "Frozen non-shock CDP replay dependency (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/fx-protocol.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/gho.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/liquity-v1.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/liquity-v2-enumerated.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/mento-conversion.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/resupply.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/wrapper.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
  "scripts/lib/mechanism-measurement/families/yamato.ts":
    "Frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by measure.ts.",
};

/** Exports whose only consumers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_EXPORTS: Record<string, string> = {};
export const DEBT_MODULES: Record<string, string> = {};

/** Unreferenced exports kept on purpose; deletion is a separate pass. */
export const DEBT_EXPORTS: Record<string, string> = {};

/** Upper-bound baseline for production exports imported only by tests/fixtures (includes 9 pre-existing api-endpoints test-only exports unmasked when removing dead dynamic import in doc-ownership-registry.mts). */
export const TEST_ONLY_EXPORT_BASELINE = 1103;
