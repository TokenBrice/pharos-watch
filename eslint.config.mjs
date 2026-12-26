import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import security from "eslint-plugin-security";
import { getStaticGuardBaselineDigest } from "./scripts/lib/static-guard-baseline.mjs";
import { pharos } from "./scripts/lib/eslint-rules/index.mjs";
import { repoRoot } from "./scripts/lib/eslint-rules/architecture.mjs";
import { NON_WORKER_SOURCE_GLOBS, restrictions } from "./scripts/lib/eslint-rules/restrictions.mjs";

const DESIGN_TEST_IGNORES = ["**/__tests__/**", "**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"];
const EDITORIAL_DESIGN_MODES = [
  { both: ["src/app/cemetery/**", "src/components/cemetery/**"] },
  {
    both: ["src/app/digest/**"],
    textRadius: ["src/components/digest/digest-*.tsx", "src/components/digest/daily-digest.tsx"],
    palette: ["src/components/digest/digest-*", "src/components/digest/daily-digest*"],
  },
  { both: ["src/components/home-alt-mini-cards/daily-digest-card.tsx"] },
  {
    textRadius: ["src/components/digest/editorial-masthead.tsx", "src/components/digest/editorial-colophon.tsx"],
    palette: ["src/components/digest/editorial-*"],
  },
  {
    both: ["src/app/timeline/**", "src/components/tape/**/!(tape-for-coin-teaser.tsx)"],
    textRadius: ["src/components/homepage/homepage-tape.tsx", "src/components/tape/tape-for-coin-teaser.tsx"],
    palette: ["src/components/homepage/homepage-tape*", "src/lib/tape-class-style.ts"],
  },
  {
    textRadius: ["src/app/depeg/[[]event[]]/**"],
    palette: ["src/app/depeg/[[]event]/**"],
  },
  { both: ["src/app/blog/**"] },
  { textRadius: ["src/components/ai-summary/ai-summary*.tsx"], palette: ["src/components/ai-summary/ai-summary*"] },
  { both: ["src/components/page-error-editorial.tsx", "src/app/not-found.tsx"] },
  // Own palettes: the Telegram mini-app sets its own color-scheme and the
  // tape wire stream is editorial art.
  { palette: ["src/app/pharoswatchbot/**", "src/app/**/error.tsx"] },
];
const editorialDesignIgnores = (capability) => [
  ...DESIGN_TEST_IGNORES,
  ...EDITORIAL_DESIGN_MODES.flatMap((mode) => [...(mode.both ?? []), ...(mode[capability] ?? [])]),
];

const eslintConfig = defineConfig([
  ...nextVitals.map((config) => config.name === "next"
    ? { ...config, files: [...config.files, "**/*.cjs"] }
    : config),
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "coverage/**",
    // Gate/tooling caches (e.g. the local Worker bundle proof) are
    // gitignored build outputs, never lintable source.
    ".cache/**",
    ".tmp/**",
    ".claude/**",
    ".worktrees/**",
    "worktrees/**",
    ".codex-autorunner/**",
    "next-env.d.ts",
    // Wrangler auto-generated build artifacts
    "worker/.wrangler/**",
    // Frozen compatibility readers are compiled historical bytes, not source.
    "worker/src/api/__tests__/fixtures/pr-b-mint-burn-readers.cjs",
    // Local-only agent scratch + planning artifacts (gitignored per repo convention)
    "agents/**",
  ]),
  {
    plugins: { security },
    rules: {
      ...security.configs.recommended.rules,
      // detect-object-injection flags every obj[variable] access — overwhelmingly
      // false positives in application code (548 hits, none genuine).
      "security/detect-object-injection": "off",
      // detect-non-literal-fs-filename flags every dynamic fs path; repo
      // scripts and tests intentionally walk dynamic paths under the
      // workspace, so after owner review the rule is off globally
      // (docs/testing.md#eslint-configuration).
      "security/detect-non-literal-fs-filename": "off",
    },
  },
  {
    files: ["scripts/**"],
    rules: {
      "security/detect-non-literal-regexp": "off",
      "security/detect-possible-timing-attacks": "off",
    },
  },
  {
    // React Compiler rules flag patterns that are merely suboptimal for the
    // compiler, but `lint` runs with --max-warnings=0, so a "warn" tier fails
    // the gate exactly like "error" would. Keep these as errors so the
    // configured severity matches actual enforcement; use a scoped
    // eslint-disable with justification for the rare legitimate exception.
    // Suppress no-img-element — static export with unoptimized images makes
    // next/image functionally identical to <img>.
    rules: {
      "react-hooks/preserve-manual-memoization": "error",
      "react-hooks/set-state-in-effect": "error",
      "react-hooks/purity": "error",
      "react-hooks/incompatible-library": "error",
      "@next/next/no-img-element": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "all",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
  { plugins: { pharos } },
  ...restrictions,
  {
    files: ["worker/src/**/*.{ts,tsx,mts,cts}"],
    rules: { "pharos/worker-import-boundaries": "error" },
  },
  {
    files: ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    rules: {
      "pharos/no-nullable-supply-zero-fallback": "error",
      "pharos/no-zero-coercing-supply-helpers": "error",
    },
  },
  {
    files: [...NON_WORKER_SOURCE_GLOBS, "worker/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    ignores: [
      "**/__tests__/**", "**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
      "**/test-helpers/**", "**/test-utils/**", "**/fixtures/**", "**/__mocks__/**",
      "**/*test-support.*", "scripts/test/**", "src/test/**",
      "**/generated/**", "**/*.generated.*", "src/generated/**", "shared/data/**",
      // Pinned Safety Score evaluator inputs: editing them rotates the
      // evaluation-build identity and needs the equivalence replay, so their
      // local copies wait for the next evaluator release.
      "shared/lib/safety-score-v9/policy.ts", "worker/src/lib/live-reserves/store-row-decoding.ts",
    ],
    rules: { "pharos/no-local-helper-copies": "error" },
  },
  {
    // Fix-cause static guard G1 (#2305, ADR-28/29): reject new fail-open reads,
    // silent JSON defaults, formatter zero-coercion, semantic placeholders, and
    // Workers-unsupported redirect:"error". Pre-existing HEAD sites live in the
    // shrink-only baseline ratchet (.ci/static-guard-baselines.json).
    files: ["worker/src/**/*.{ts,tsx}", "shared/lib/**/*.{ts,tsx}", "functions/**/*.{ts,tsx}"],
    ignores: [
      "**/__tests__/**", "**/*.{test,spec}.{ts,tsx}",
      "**/test-helpers/**", "**/test-utils/**", "**/fixtures/**", "**/__mocks__/**",
      "**/*test-support.*",
    ],
    settings: { pharosStaticGuardBaselineDigest: getStaticGuardBaselineDigest(repoRoot) },
    rules: { "pharos/no-fail-open-reads": ["error", { scope: "worker-shared" }] },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      ...DESIGN_TEST_IGNORES,
      "**/test-helpers/**", "**/test-utils/**", "**/fixtures/**", "**/__mocks__/**",
      "**/*test-support.*", "src/generated/**", "src/test/**",
    ],
    settings: { pharosStaticGuardBaselineDigest: getStaticGuardBaselineDigest(repoRoot) },
    rules: { "pharos/no-fail-open-reads": ["error", { scope: "frontend" }] },
  },
  {
    files: ["{functions,shared,src,scripts}/**/*.{ts,tsx,mts,cts}", "worker/src/**/*.{ts,tsx,mts,cts}"],
    rules: { "pharos/shared-types-imports": "error" },
  },
  {
    files: [...NON_WORKER_SOURCE_GLOBS, "worker/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    rules: { "pharos/contracts-imports": "error" },
  },
  {
    // Caller spelling is a separate boundary from the Worker/frontend bans.
    // shared/ internals retain relative imports, and local shared dirs are not
    // the root runtime-neutral boundary.
    files: [
      "src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
      "worker/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
      "functions/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
    ],
    rules: {
      "pharos/require-shared-alias": "error",
    },
  },
  {
    // Type-scale guardrail (docs/design-tokens.md#type-scale): no grandfathered
    // call sites; src/lib class-string constants are covered too.
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}", "src/lib/**/*.{ts,tsx}"],
    // Editorial carve-outs keep their bespoke type registers (docs/design-tokens.md#type-scale).
    ignores: editorialDesignIgnores("textRadius"),
    rules: {
      "pharos/no-arbitrary-text-px": "error",
      // Radius guardrail (docs/design-tokens.md, radius rule): same scope.
      "pharos/no-arbitrary-radius": "error",
    },
  },
  {
    // shadcn primitives keep their upstream radii.
    files: ["src/components/ui/**/*.{ts,tsx}"],
    rules: { "pharos/no-arbitrary-radius": "off" },
  },
  {
    // Stacking guardrail (docs/design-tokens.md): page-level layers
    // are named; only local z-0..z-10 stays numeric.
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}"],
    ignores: ["**/__tests__/**", "**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"],
    rules: {
      "pharos/no-arbitrary-z-index": "error",
    },
  },
  {
    // UI-state colour guardrail (docs/design-tokens.md#ui-state-utilities).
    // Editorial carve-outs keep their bespoke palettes; nothing else is
    // grandfathered.
    // Classification scales live in shared/lib/classification (not linted
    // here); src/lib class-string constants are covered too.
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}", "src/lib/**/*.{ts,tsx}"],
    ignores: editorialDesignIgnores("palette"),
    rules: {
      "pharos/no-raw-palette-colour": "error",
    },
  },
  {
    // WCAG foreground contrast guardrail: bare text-frost-blue fails AA on
    // light surfaces (1.96:1). Use text-brand-accent-text or qualify with dark:.
    files: ["src/**/*.{ts,tsx}", "shared/**/*.{ts,tsx}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: {
      "pharos/no-bare-frost-blue-text": "error",
    },
  },
  {
    files: ["src/**/*.{ts,tsx,mts,cts}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: { "pharos/no-dynamic-tailwind-classes": "error", "pharos/no-mono-uppercase-label": "error" },
  },
  {
    files: ["src/components/**/*.{ts,tsx}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: { "pharos/no-raw-table": "error", "pharos/no-raw-svg": "error", "pharos/no-math-random": "error" },
  },
  {
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}"],
    ignores: [...DESIGN_TEST_IGNORES, "**/*test-support.*"],
    rules: { "pharos/no-bare-details": "error" },
  },
  {
    files: ["src/hooks/**/*.{ts,tsx,mts,cts}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: { "pharos/require-polling-window": "error" },
  },
  {
    files: ["worker/src/**/*.{ts,tsx,mts,cts}"],
    ignores: [...DESIGN_TEST_IGNORES, "**/test-helpers/**"],
    rules: { "pharos/no-worker-module-env": "error", "pharos/no-unbounded-worker-fanout": "error" },
  },
  {
    files: ["worker/src/cron/**/*.{ts,tsx,mts,cts}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: { "pharos/require-cron-result-helper": "error" },
  },
  {
    // Intentional parser-time synchronous first-party data-bootstrap loader
    // (docs/security-governance.md#csp-posture).
    files: ["src/components/data-bootstrap-script.tsx"],
    rules: { "@next/next/no-sync-scripts": "off" },
  },
]);

export default eslintConfig;
