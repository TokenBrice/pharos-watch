// Keep this inventory import-light. Planning a lane must not load the TypeScript
// compiler, run a checker, or read the repository before its inputs are known.
export type PrStaticCheckGroup = "compile" | "guards" | "typed-lint";
type Tier = "pr" | "nightly";
type Input = string | RegExp;
type Selection =
  | "always" | "git" | "changed-lint" | "changed-typed-lint" | "root-program" | "test-program"
  | "worker" | "pages" | "artifacts" | "homepage" | "sensitive-copy" | "owned-docs";

export interface StaticGuard {
  readonly id: string;
  readonly scriptName: string;
  readonly entry: string;
  readonly group: PrStaticCheckGroup;
  readonly tiers: readonly Tier[];
  readonly phase: "direct" | "coverage" | "baseline" | "structural" | "docs";
  /** Repository-relative prefixes, and exact paths or patterns for non-tree inputs. */
  readonly roots: readonly string[];
  readonly extraInputs: readonly Input[];
  readonly productionOnly?: boolean;
  readonly fixtures?: readonly string[];
  readonly when?: Selection;
  readonly watchEntry?: boolean;
  /** Dynamic imports intentionally kept non-literal (e.g. to isolate root
   * typecheck from Worker types). Each entry pairs the exact resolver
   * diagnostic with the runtime target so its transitive import closure is
   * still traced and fails closed on deleted or broken dependencies. */
  readonly dynamicImportTargets?: readonly { readonly diagnostic: string; readonly target: string }[];
  /** Non-Worker PR triggers run before coverage, in this order. The shared
   * focused baseline still selects these guards only for Worker changes. */
  readonly prOnlyInputs?: { order: number; sourceRoots?: readonly string[]; includeBaselines?: boolean };
  readonly args?: readonly string[];
  readonly sequential?: boolean;
  /** Estimated hosted seconds for longest-first scheduling. Ties retain plan order. */
  readonly weight: number;
}

type Options = Partial<Omit<StaticGuard, "id" | "scriptName" | "entry">>;
const BOTH = ["pr", "nightly"] as const;
const DEPENDENCIES = ["package.json", "package-lock.json"];
const COMPILER = [...DEPENDENCIES, "tsconfig.base.json"];
const BASELINES = [".ci/static-guard-baselines.json", "scripts/lib/static-guard-baseline.mjs"];
const INFRA = ["scripts/lib/source-files.mts", "scripts/lib/report-violations.mts", "scripts/lib/cli-args.mjs"];
const AST = "scripts/lib/ts-ast.mts";
const RUNTIME = ["worker/src/", "functions/", "shared/lib/"];
const APP = ["worker/src/", "functions/", "src/", "shared/"];
const STABLECOIN_CATALOG_PREFIXES = ["shared/lib/stablecoins/", "shared/data/stablecoins/"];
export const PR_D1_WRITE_FENCING_RULES = "discarded-cas,unproven-disposition,raw-multi-write-batch";

function guard(scriptName: string, entry: string, options: Options = {}): StaticGuard {
  return {
    watchEntry: scriptName.startsWith("check:") || scriptName === "audit:coverage",
    id: scriptName.replace(/^check:/, ""), scriptName, entry,
    group: "guards", phase: "direct", tiers: ["pr"], weight: 1, roots: [], extraInputs: [],
    ...options,
  };
}

// Explicitly opts these npm scripts into the offline, read-only catalog group.
function offlineStructural(id: string, options: Options, entry = `scripts/ci/check-${id}.ts`): StaticGuard {
  return guard(`check:${id}`, entry, { phase: "structural", tiers: BOTH, productionOnly: true, ...options });
}

export const STATIC_GUARD_MANIFEST: readonly StaticGuard[] = [
  // Cached ESLint runs sequentially alongside the compiler pool. Typed lint
  // owns a separate matrix job and validates its scope even on a full run.
  guard("lint", "eslint.config.mjs", {
    group: "compile", tiers: BOTH, sequential: true,
    roots: ["scripts/lib/eslint-rules/"], extraInputs: ["eslint.config.mjs", ...BASELINES],
  }),
  guard("lint:changed", "scripts/ci/run-changed-eslint.ts", {
    group: "compile", sequential: true, when: "changed-lint",
  }),
  guard("lint:typed", "eslint.typed.config.mjs", {
    group: "typed-lint", tiers: BOTH, weight: 99,
    extraInputs: [
      "eslint.typed.config.mjs", "scripts/lib/typed-lint-scope.mjs", ...COMPILER,
      "shared/contracts/package.json", "tsconfig.json", "tsconfig.typecheck.json", "worker/tsconfig.json",
    ],
  }),
  guard("lint:typed:changed", "scripts/ci/run-changed-eslint.ts", {
    group: "typed-lint", weight: 35, when: "changed-typed-lint",
  }),
  guard("typecheck", "tsconfig.typecheck.json", { group: "compile", tiers: BOTH, weight: 20, when: "root-program" }),
  guard("typecheck:tests:root", "tsconfig.test-typecheck.json", {
    group: "compile", tiers: BOTH, weight: 18, when: "test-program",
  }),
  guard("typecheck:tests:worker", "worker/tsconfig.tests.json", {
    group: "compile", tiers: BOTH, weight: 16, when: "worker", roots: ["shared/test-utils/"],
    extraInputs: [...COMPILER, "worker/tsconfig.json", "worker/tsconfig.tests.json"],
  }),
  guard("typecheck:guards", "tsconfig.guards.json", {
    group: "compile", extraInputs: [...COMPILER, "tsconfig.guards.json", /^scripts\/.*\.mjs$/],
  }),
  guard("typecheck:contracts", "shared/contracts/tsconfig.json", {
    group: "compile", roots: ["shared/contracts/"], extraInputs: COMPILER,
  }),
  guard("git:diff-check", "scripts/maintenance/run-pr-static-checks.ts", { when: "git" }),
  guard("git:ignored-tracked", "scripts/lib/pr-lanes.mts", { when: "git" }),
  guard("check:env-contract", "scripts/ci/check-env-contract.ts", { weight: 25, when: "always" }),
  // Only completeness here. The test workspace owns fresh head-bound LCOV.
  guard("check:critical-coverage-completeness", "scripts/ci/check-critical-coverage.ts", { weight: 15, when: "always" }),
  // Production high/critical audit and reviewed production+dev delta are independent.
  guard("audit:deps", "package.json", { weight: 3, extraInputs: DEPENDENCIES }),
  guard("check:dependency-audit", "scripts/ci/verify-dependency-audit.ts", {
    weight: 63, extraInputs: [...DEPENDENCIES, ".npmrc", "scripts/ci/dependency-audit-exceptions.json"],
  }),
  guard("check:html-fixture-metadata", "scripts/ci/check-html-fixture-age.ts", {
    extraInputs: [
      /^worker\/src\/cron\/reserve-adapters\/__tests__\/fixtures\/.*\.(html|json|txt)(\.gz)?$/,
      "scripts/maintenance/refresh-reserve-html-fixtures.ts",
    ],
  }),
  guard("check:sensitive-page-copy", "scripts/ci/check-sensitive-page-copy.ts", { tiers: BOTH, when: "sensitive-copy" }),
  guard("check:homepage-health-copy", "scripts/ci/check-homepage-health-copy.ts", { when: "homepage" }),
  guard("audit:coverage", "scripts/maintenance/run-coverage-audit.ts", {
    phase: "coverage", productionOnly: true, roots: [...STABLECOIN_CATALOG_PREFIXES, "shared/types/stablecoin-meta"],
    extraInputs: ["shared/lib/stablecoins.ts", "scripts/lib/stablecoin-catalog-sources.ts"],
  }),

  // PR_DOC_COMMANDS also owns check:agent-guides and the exact Vitest argv.
  guard("check:verified-doc-links", "scripts/ci/check-verified-doc-links.ts", { phase: "docs", weight: 12 }),
  guard("check:doc-sync", "scripts/ci/check-doc-sync.ts", { phase: "docs", weight: 2, when: "owned-docs" }),
  guard("doc-ownership-invariants", "scripts/lib/pr-lanes.mts", { phase: "docs", weight: 40 }),

  // Baseline checks are shared with focused authoring. Worker-only baseline
  // checks can also have PR-specific script triggers.
  guard("check:site-csp-sync", "scripts/ci/check-site-csp-sync.ts", { phase: "baseline", watchEntry: false, when: "pages" }),
  guard("check:stablecoin-data", "scripts/ci/check-stablecoin-data.ts", {
    phase: "baseline", watchEntry: false, weight: 5, when: "pages",
    extraInputs: ["worker/scripts/lib/mint-burn-bridge-coverage.ts", AST,
      /^worker\/src\/lib\/mint-burn-(?:contracts|canonical-chain|bridge-classifier)[\w-]*\.ts$/],
  }),
  guard("check:generated-artifacts", "scripts/maintenance/run-generated-artifacts.ts", {
    phase: "baseline", weight: 38, when: "artifacts",
  }),
  guard("typecheck:worker", "worker/tsconfig.json", {
    phase: "baseline", group: "compile", tiers: BOTH, weight: 8, when: "worker",
  }),
  guard("check:cron-connections", "scripts/ci/check-cron-connection-budget.ts", {
    phase: "baseline", tiers: BOTH, when: "worker", prOnlyInputs: { order: 2 }, extraInputs: ["scripts/ci/check-cron-schedule-sync.ts", AST],
  }),
  guard("check:migrations", "scripts/ci/check-worker-migrations.ts", { phase: "baseline", watchEntry: false, weight: 3, when: "worker" }),
  guard("check:sql-safety", "scripts/ci/check-sql-interpolation-safety.ts", {
    phase: "baseline", tiers: BOTH, weight: 2, when: "worker", prOnlyInputs: {
      order: 1, sourceRoots: ["scripts/", "worker/scripts/", "functions/"], includeBaselines: true,
    },
    extraInputs: [...BASELINES, "scripts/lib/static-guard-baseline.d.mts"],
  }),
  guard("check:worker-config", "scripts/ci/check-worker-wrangler-config.ts", {
    phase: "baseline", tiers: BOTH, when: "worker",
    extraInputs: [
      ".github/workflows/deploy-cloudflare.yml", ".github/workflows/production-canaries.yml",
      "shared/lib/runtime-origins.json", "shared/lib/runtime-origins.ts", "scripts/lib/wrangler-toml.mjs",
    ],
  }),
  guard("check:worker-package", "scripts/ci/check-worker-package.ts", { phase: "baseline", watchEntry: false, weight: 13, when: "worker" }),
  guard("check:frozen-invariants", "scripts/ci/check-frozen-invariants.ts", {
    phase: "baseline", weight: 3, productionOnly: true, roots: STABLECOIN_CATALOG_PREFIXES,
    extraInputs: [
      "shared/data/dead-stablecoins.json", "shared/lib/dead-stablecoins.ts", "shared/lib/blacklist-contract-specs.ts",
      "worker/src/lib/mint-burn-contracts-data.ts", "worker/src/lib/blacklist-contracts.ts",
      "src/lib/compare-pages.ts", "src/lib/compare-pairs.ts",
    ],
  }),
  guard("check:failure-scenarios", "scripts/ci/check-failure-scenarios.ts", {
    phase: "baseline", extraInputs: ["data/failure-scenarios.json", "shared/lib/failure-scenarios.ts", "shared/types/failure-scenarios.ts"],
  }),

  // Structural declaration order is also nightly execution/reporting order.
  offlineStructural("provider-resilience", {
    weight: 10, roots: RUNTIME, extraInputs: [...INFRA, AST, "scripts/lib/provider-resilience-registry.mjs"],
  }),
  offlineStructural("fetch-body-timeouts", { weight: 10, roots: RUNTIME, extraInputs: [...INFRA, AST] }),
  offlineStructural("runtime-reachability", {
    weight: 8, roots: [...APP, "worker/wrangler"],
    extraInputs: [...INFRA, AST, "package.json", "scripts/lib/runtime-reachability-policies.mts",
      "scripts/lib/package-imports.mts", "scripts/lib/wrangler-toml.mjs", "scripts/lib/missing-artifact-preflight.mts"],
  }),
  offlineStructural("architecture-boundaries", {
    weight: 8, roots: [...APP, "worker/scripts/"], extraInputs: [...INFRA, AST, "package.json", "scripts/lib/package-imports.mts",
      "scripts/lib/homepage-copy-policy.mjs", "scripts/lib/automation-registry.mjs",
      "scripts/lib/typed-lint-scope.mjs", "scripts/lib/missing-artifact-preflight.mts"],
  }),
  offlineStructural("script-entrypoints", {
    weight: 4, roots: ["scripts/", "worker/scripts/", ".github/", "docs/", ".agents/skills/", ".codex/skills/"],
    extraInputs: ["package.json", "worker/package.json"],
  }),
  offlineStructural("dependency-review-gaps", {
    weight: 8, roots: [
      "shared/data/stablecoins/", "shared/data/coverage-dispositions/", "shared/lib/stablecoins", "shared/lib/dependency",
      "shared/lib/live-reserve", "shared/lib/redemption", "shared/lib/reserve-symbol-matchers", "shared/lib/chains/l2beat-audit",
      "shared/lib/methodology-versions/safety-score.ts", "shared/lib/methodology-versions/current-version.json",
      "shared/types/dependency", "shared/types/reserves", "shared/types/stablecoin-meta",
      "worker/src/cron/reserve-adapters/", "worker/src/lib/live-reserves/",
    ], extraInputs: ["scripts/lib/dependency-coverage-audit.ts"],
  }),
  offlineStructural("editorial-content", {
    weight: 6, roots: [
      "data/", "shared/data/", "src/data/", "src/content/", "public/datasets/", "src/components/selector/",
      "src/app/dependency-map/content.json", "src/app/screener/picker/", "src/app/methodology/sections/",
      "scripts/lib/editorial-content", "scripts/ci/check-editorial-content.ts", AST, "scripts/lib/missing-artifact-preflight.mts",
    ],
    extraInputs: [...INFRA,
      /^src\/lib\/(?:compare|selector|case-studies|mechanism-explainers|methodology-content|dependency-exposure-content\.json|public-route-inventory)/,
      /^shared\/lib\/(?:selector|editorial-style|methodology-versions|stablecoins\/(?:registry|by-mechanism)|classification\/resolve-mechanism-archetype)/,
      /^shared\/types\/(?:editorial-content|stablecoin-taxonomy|date-primitives)/,
    ],
    fixtures: ["scripts/fixtures/selector-editorial-examples.md"],
  }),
  offlineStructural("agent-skills", {
    weight: 2, roots: [".agents/", ".claude/", ".codex/"],
    extraInputs: ["scripts/ci/check-verified-doc-links.ts", "scripts/lib/cli-args.mjs", "package.json"],
  }, "scripts/maintenance/sync-agent-skills.mjs"),
  offlineStructural("agent-guides", {
    extraInputs: [...INFRA, /(?:^|\/)AGENTS\.md$/, "CLAUDE.md", "CONTRIBUTING.md", "scripts/lib/doc-files.mts", "scripts/lib/doc-markdown.mts"],
  }),
  offlineStructural("safety-score-v9-data", {
    weight: 2, roots: ["shared/data/safety-score-v9", "shared/data/stablecoins", "shared/lib/safety-score-v9",
      "shared/lib/stablecoin-id", "shared/lib/type-guards", "shared/types/safety-score-v9", "shared/types/date-primitives"],
    extraInputs: [...INFRA, "scripts/build-data/build-safety-score-v9-sharded-registries.ts",
      /^scripts\/lib\/(?:safety-score-v9-[^/]+|cdp-collateralization-drift|generated-artifacts)\.ts$/],
  }),
  offlineStructural("entity-registry", {
    weight: 2, roots: ["shared/data/entities", "shared/data/loan-collateral-exposure", "shared/data/stablecoins",
      "shared/data/safety-score-v9/lender-collateral-classes-v1.json", "shared/lib/entity", "shared/lib/entities",
      "shared/lib/stablecoins/status", "shared/types/entity", "shared/types/entities", "shared/types/loan-collateral-exposure",
      "shared/types/safety-score-v9-lender-book"],
    extraInputs: [...INFRA, "scripts/build-data/build-entity-registry.ts", "scripts/build-data/build-loan-collateral-exposure.ts"],
  }),
  offlineStructural("review-registry-wiring", {
    roots: ["shared/", "worker/src/"], extraInputs: ["scripts/maintenance/weekly-curation-digest.mjs", "scripts/lib/cli-args.mjs"],
    dynamicImportTargets: [{
      diagnostic: "scripts/ci/check-review-registry-wiring.ts contains dynamic import()",
      target: "scripts/maintenance/weekly-curation-digest.mjs",
    }],
  }),
  offlineStructural("d1-write-fencing", {
    weight: 6, roots: [...RUNTIME, "scripts/lib/static-guard-baseline.", "scripts/ci/check-d1-write-fencing.ts"],
    extraInputs: [...INFRA, ".ci/static-guard-baselines.json"], args: [`--rule=${PR_D1_WRITE_FENCING_RULES}`],
  }),
  guard("check:structural", "scripts/maintenance/run-pr-static-checks.ts", { tiers: ["nightly"], weight: 75 }),
  guard("check:unused-code", "scripts/ci/check-unused-code.ts", { tiers: ["nightly"] }),
];

export const STRUCTURAL_GUARDS = STATIC_GUARD_MANIFEST.filter((guard) => guard.phase === "structural");
