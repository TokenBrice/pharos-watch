// Dependency-free on purpose: the deploy `plan` job imports this through
// scripts/ci/classify-deploy-changes.ts with plain `node` and no node_modules.
// Keep it free of package imports (the zod schemas live in v9-resource-policy.ts).
// PR validation runs the nine-scenario contagion matrix only when the diff can
// change it: the probe's full esbuild import closure, including input
// preparation inside the 256 MiB child (report-cards fixed input, V9 candidate/
// extension/publication modules, native input, test helpers, the stablecoin
// registry and catalog), the resource harness itself and toolchain files. Both
// closures are asserted against the probe's real esbuild metafile in
// worker/scripts/__tests__/measure-v9-resource.test.ts and
// worker/src/lib/__tests__/safety-score-v9-resource-budget.test.ts; a missing
// prefix fails those cases rather than silently skipping contagion. Any other
// PR skips contagion; no PR base (nightly/manual/local) or an unreadable diff
// runs it.
// Every entry must match an input of the probe's esbuild metafile (reverse-closure test).
export const V9_CONTAGION_BUNDLED_PREFIXES: readonly string[] = [
  "shared/lib/safety-score-",
  "shared/lib/fluid-swap-status.ts",
  "shared/types/dex-liquidity.ts",
  "shared/types/dex-execution",
  "shared/lib/base64.ts",
  "shared/lib/business-calendars.ts",
  "shared/lib/chain-rpc-registry.ts",
  "shared/lib/chains/index.ts",
  "shared/lib/classification/",
  "shared/lib/compare.ts",
  "shared/lib/content-addressed-journal.ts",
  "shared/lib/control-identities.ts",
  "shared/lib/cron-cadences.ts",
  "shared/lib/cron-jobs.ts",
  "shared/lib/curve-composite-",
  "shared/lib/depeg-",
  "shared/lib/dependency-derivation.ts",
  "shared/lib/dependency-graph.ts",
  "shared/lib/deployment-amounts.ts",
  "shared/lib/dex-deployment-coverage.ts",
  "shared/lib/dex-soroban-identity.ts",
  "shared/lib/error-utils.ts",
  "shared/lib/evm-address.ts",
  "shared/lib/exit-route-",
  "shared/lib/fnv1a.ts",
  "shared/lib/live-reserve-",
  "shared/lib/math.ts",
  "shared/lib/measured-execution-deployment-policies.ts",
  "shared/lib/methodology-versions/safety-score.ts",
  "shared/lib/methodology-versions/current-version.json",
  "shared/lib/p4-exit-route-",
  "shared/lib/peg-reference-trust.ts",
  "shared/lib/peg-score.ts",
  "shared/lib/peg-taxonomy.ts",
  "shared/lib/peg-utils.ts",
  "shared/lib/physical-",
  "shared/lib/pricing-source",
  "shared/lib/redemption-",
  "shared/lib/reference-admission.ts",
  "shared/lib/reference-market-hours.ts",
  "shared/lib/report-card",
  "shared/lib/sha256.ts",
  "shared/lib/solidly-v2-",
  "shared/lib/stable-json.ts",
  "shared/lib/stablecoins/",
  "shared/lib/stats.ts",
  "shared/lib/strongly-connected-components.ts",
  "shared/lib/supply.ts",
  "shared/lib/time-buckets.ts",
  "shared/lib/time-constants.ts",
  "shared/lib/type-guards.ts",
  "shared/data/stablecoins/",
  "shared/data/safety-score-v9/",
  "shared/data/business-calendars/",
  "shared/test-utils/",
  "shared/types/safety-score-",
  "shared/types/report-card",
  "shared/types/exit-",
  "shared/types/live-reserve",
  "shared/types/stablecoin-meta-",
  "shared/types/bluechip.ts",
  "shared/types/bridge-risk.ts",
  "shared/types/business-calendars.ts",
  "shared/types/chain-identity.ts",
  "shared/types/coin-projection.ts",
  "shared/types/contagion.ts",
  "shared/types/core.ts",
  "shared/types/current-peg.ts",
  "shared/types/custody.ts",
  "shared/types/date-primitives.ts",
  "shared/types/depeg-audit.ts",
  "shared/types/depeg-event-projection.ts",
  "shared/types/dependency-graph.ts",
  "shared/types/dependency-types.ts",
  "shared/types/deployment-amounts.ts",
  "shared/types/deployment-id.ts",
  "shared/types/fx-reference.ts",
  "shared/types/measured-execution.ts",
  "shared/types/methodology-envelope.ts",
  "shared/types/mint-authority-vocabulary.ts",
  "shared/types/oracle-risk.ts",
  "shared/types/peg.ts",
  "shared/types/price.ts",
  "shared/types/pricing-source-health.ts",
  "shared/types/redemption.ts",
  "shared/types/reference-admission.ts",
  "shared/types/reserve-assurance.ts",
  "shared/types/reserve-bounded-facts.ts",
  "shared/types/reserve-input.ts",
  "shared/types/reserve-nav-supply.ts",
  "shared/types/reserves.ts",
  "shared/types/safety-schema-primitives.ts",
  "shared/types/stablecoin-lifecycle.ts",
  "shared/types/stablecoin-taxonomy.ts",
  "shared/types/status/",
  "shared/types/validators.ts",
  "shared/types/yield-vocabulary.ts",
  "worker/src/lib/safety-score-v9/",
  "worker/src/lib/report-cards-fixed-input",
  "worker/src/lib/__tests__/redemption-backstops-store.test-support.ts",
  "worker/src/lib/abort.ts",
  "worker/src/lib/canonical-generation-codec.ts",
  "worker/src/lib/canonical-json-gzip.ts",
  "worker/src/lib/cron-resource-pressure.ts",
  "worker/src/lib/hash.ts",
  "worker/src/lib/json-parse.ts",
  "worker/src/lib/live-reserve-policy.ts",
  "worker/src/lib/redemption-exit-route-observations.ts",
  "worker/src/lib/safe-error-message.ts",
  "worker/src/lib/sensitive-metadata.ts",
  "worker/src/lib/structured-log.ts",
  "worker/src/lib/__tests__/fixtures/safety-score-v9-",
  "worker/src/test-helpers/",
];
// Non-bundled harness, selector and workflow plumbing. Exact paths: the
// diagnostic-only heavy-warm probe must not select PR contagion.
export const V9_CONTAGION_HARNESS_PREFIXES: readonly string[] = [
  "worker/src/lib/__tests__/safety-score-v9-resource-",
  "worker/scripts/lib/v9-resource-policy.ts",
  "worker/scripts/lib/v9-resource-offline.mjs",
  "worker/scripts/lib/v9-contagion-inputs.ts",
  "worker/scripts/measure-v9-resource.ts",
  "worker/scripts/calibrate-v9-resource.ts",
  "scripts/maintenance/run-v9-resource-lane.ts",
  "scripts/ci/classify-deploy-changes.ts",
  "scripts/lib/changed-files.mts",
  "scripts/lib/deploy-impact.mts",
  "scripts/lib/lane-input-closure.mts",
  ".github/workflows/pull-request-checks.yml",
  ".github/actions/setup-workspace/action.yml",
  "scripts/lib/pr-lanes.mts",
  "scripts/maintenance/generate-pr-workflow-matrix.ts",
];
export const V9_CONTAGION_INPUT_PREFIXES: readonly string[] = [...V9_CONTAGION_BUNDLED_PREFIXES, ...V9_CONTAGION_HARNESS_PREFIXES];
// Package metadata, tsconfig/vitest/wrangler config and Node version files can
// change the probe build or its runtime; mirror the deploy classifier's rule.
const V9_CONTAGION_TOOLCHAIN_PATTERN = /(^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|vitest[^/]*|wrangler[^/]*|\.nvmrc|\.npmrc|\.node-version|\.tool-versions|mise\.toml|\.mise\.toml)$/;
export function hasV9ContagionInput(files: readonly string[]): boolean {
  return files.some((raw) => {
    const file = raw.replaceAll("\\", "/");
    return V9_CONTAGION_INPUT_PREFIXES.some((prefix) => file.startsWith(prefix)) || V9_CONTAGION_TOOLCHAIN_PATTERN.test(file);
  });
}
