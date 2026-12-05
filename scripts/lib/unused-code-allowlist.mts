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
};

/** Exports whose only consumers are invisible to the static scan. */
export const SCANNER_BLIND_SPOT_EXPORTS: Record<string, string> = {};
export const DEBT_MODULES: Record<string, string> = {};

/** Unreferenced exports kept on purpose; deletion is a separate pass. */
export const DEBT_EXPORTS: Record<string, string> = {
  "shared/lib/selector/engine.ts::scoreIgnoringExclusion":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/selector/types.ts::TreasuryRecommendation":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/selector/types.ts::TradingRecommendation":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/selector/types.ts::SelectorCoverageWarnings":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/selector/types.ts::SelectorSnapshotVerification":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/selector/what-to-watch-templates.ts::TEMPLATES":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/selector/what-to-watch-templates.ts::labelForSelectorReason":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/telegram-delivery-policy.ts::TELEGRAM_LOAD_GUARD_ASSUMPTIONS":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/lib/yield-scoring.ts::PYS_VENUE_PENALTY_SLOPE":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "shared/types/mint-burn-signals.ts::CoinFlowCompositeState":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "worker/src/cron/measured-execution/evidence-reader.ts::getDexMeasuredHistoryFreshnessSec":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "worker/src/cron/reserve-adapters/request.ts::NEUTRAL_ADAPTER_HEADERS":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "worker/src/cron/reserve-adapters/request.ts::fetchBinaryWithRetry":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "worker/src/cron/reserve-adapters/slice-math.ts::ratioFromTokenAmounts":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
  "worker/src/cron/telegram/dispatch/dispatch-telegram-state.ts::parseSnapshotIds":
    "Unimported; masked by opaque-barrel propagation until the scanner narrowed it to exposed names. Delete in the Phase 3.2 dead-code pass.",
};

/**
 * Shrink-only ceiling for exports of production modules that only tests or
 * test fixtures import. The count is report-only: the scan fails only when it
 * grows past this number; lower it when deletions shrink the count.
 */
export const TEST_ONLY_EXPORT_BASELINE = 1256;
