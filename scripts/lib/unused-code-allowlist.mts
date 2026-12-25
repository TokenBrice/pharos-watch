/**
 * Allowlists for scripts/ci/check-unused-code.ts.
 *
 * Two sections, deliberately separate:
 *
 * - SCANNER_BLIND_SPOTS — the consumer exists, but the static import graph cannot
 *   see it (string-keyed consumers, generated-artifact text, and the like). These
 *   entries are permanent until the scanner learns the pattern.
 * - DEBT — the finding is real: nothing imports the module or export, and it is
 *   kept on purpose or until a deletion pass reaches it. Target: empty. Removing
 *   an entry from here is a real cleanup; adding one needs a checkable reason.
 *
 * DEBT previously held 106 entries whose claims had rotted: most symbols were
 * only ever used inside their own module and simply needed the `export` keyword
 * dropped, several had acquired genuine importers, and a batch named modules
 * that no longer declared the symbol at all because it had moved behind a
 * barrel re-export. The audit could not see any of that, so the list grew and
 * stopped meaning anything. The checker now rejects an entry whose finding has
 * gone away, whose keyed module only re-exports the symbol, or which duplicates
 * the vendored `src/components/ui/**` path policy.
 *
 * Every entry carries a one-line reason. The allowlist audit fails on a missing
 * reason, a missing file, or a symbol the file no longer exports, so entries
 * cannot rot silently.
 *
 * Export keys are "<repo-relative path>::<exported symbol>"; module keys are the
 * repo-relative path.
 */

/** Modules whose only importers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_MODULES: Record<string, string> = {
  "shared/lib/pharosville-api-contract.ts":
    "External consumer contract: the standalone PharosVille app (docs/frontend-runtime-and-seo.md#standalone-pharosville) validates against these schemas, so no local production importer is expected; local references are tests and deploy path-filter metadata.",
  "shared/types/pharosville.ts":
    "Payload schema and version of the external PharosVille API contract. Its only local importer is shared/lib/pharosville-api-contract.ts, which the standalone app consumes (entry above), so no production import edge exists.",
  "worker/src/lib/og-harfbuzz.ts":
    "Wrangler's [alias] table maps the external `harfbuzzjs` specifier to this module; its only importer is satori inside node_modules, so no local static import edge exists.",
  "worker/scripts/lib/v9-resource-offline.mjs":
    "Preloaded dynamically via `pathToFileURL(resolve(root, ...))` by scripts/maintenance/qualify-worker-memory.mjs and V9 resource budget tests.",
  "worker/scripts/lib/v9-resource-heavy-warm-probe.ts":
    "Diagnostic heavy-warm probe entrypoint spawned by path from worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts.",
  "scripts/lib/first-execution-imports.mjs":
    "Node `--import` loader hook exercised via child-process spawn in scripts/__tests__/first-execution-acceptance.test.ts.",
  "scripts/lib/critical-coverage-filter.mts":
    "Vitest coverage-filter helper imported by scripts/__tests__/critical-ownership.test.ts.",
  "scripts/lib/isolate-local-state-registry-check.ts":
    "Static registry contract helper imported by scripts/__tests__/isolate-local-state-registry.test.ts.",
  "scripts/lib/markdown-fixture-release.ts":
    "Shared fixture release constant imported by scripts/__tests__/generate-markdown-exports.test.ts.",
  "scripts/lib/mechanism-measurement/measure.ts":
    "Operator-retained frozen non-shock CDP replay engine (DEC-20261221-1 OP-23); exercised by scripts/__tests__/measure-cdp-mechanism-metrics.test.ts.",
  "scripts/lib/mechanism-measurement/evidence-envelope.ts":
    "Operator-retained frozen non-shock CDP replay dependency (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/fx-protocol.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/gho.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/liquity-v1.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/liquity-v2-enumerated.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/mento-conversion.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/resupply.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/wrapper.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
  "scripts/lib/mechanism-measurement/families/yamato.ts":
    "Operator-retained frozen non-shock CDP replay family (DEC-20261221-1 OP-23), imported by scripts/lib/mechanism-measurement/measure.ts.",
};

/** Exports whose only consumers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_EXPORTS: Record<string, string> = {};
export const DEBT_MODULES: Record<string, string> = {};

/** Unreferenced exports kept on purpose; deletion is a separate pass. */
export const DEBT_EXPORTS: Record<string, string> = {};

/**
 * Shrink-only ceiling for exports of production modules that only tests or
 * test fixtures import. The count is report-only: the scan fails only when it
 * grows past this number; lower it when deletions shrink the count.
 */
export const TEST_ONLY_EXPORT_BASELINE = 1118;
