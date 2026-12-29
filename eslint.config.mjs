import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import security from "eslint-plugin-security";
import { getStaticGuardBaselineDigest } from "./scripts/lib/static-guard-baseline.mjs";
import { pharos } from "./scripts/lib/eslint-rules/index.mjs";
import { repoRoot } from "./scripts/lib/eslint-rules/architecture.mjs";
import { NON_WORKER_SOURCE_GLOBS, restrictions } from "./scripts/lib/eslint-rules/restrictions.mjs";

const DESIGN_TEST_IGNORES = ["**/__tests__/**", "**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"];
const NON_FRONTEND_IGNORES = ["worker/**", "scripts/**"];
const FRONTEND_RULE_PREFIX = /^(?:react|react-hooks|jsx-a11y|@next\/next)\//;
const ESCAPE_REASON_IGNORES = [
  "**/__tests__/**", "**/*.{test,spec,test-support,fixture,generated,d}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "**/*.d.*.ts",
  "**/test-helpers/**", "**/test-utils/**", "**/fixtures/**", "**/__fixtures__/**", "**/__mocks__/**",
  "scripts/test/**", "src/test/**", "**/generated/**", "**/__generated__/**",
];

function scopeNextVitalsConfig(config) {
  if (config.name === "next/core-web-vitals") {
    return [{ ...config, ignores: [...(config.ignores ?? []), ...NON_FRONTEND_IGNORES] }];
  }
  if (config.name !== "next") return [config];
  const baseRules = {};
  const frontendRules = {};
  for (const [ruleName, ruleConfig] of Object.entries(config.rules ?? {})) {
    if (FRONTEND_RULE_PREFIX.test(ruleName)) frontendRules[ruleName] = ruleConfig;
    else baseRules[ruleName] = ruleConfig;
  }
  const files = [...config.files, "**/*.cjs"];
  return [
    { ...config, files, rules: baseRules },
    { name: "next/frontend-rules", files, ignores: NON_FRONTEND_IGNORES, rules: frontendRules },
  ];
}

const eslintConfig = defineConfig([
  ...nextVitals.flatMap(scopeNextVitalsConfig),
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
    // Arbitrary-extension TypeScript declaration stubs for large JSON assets
    "**/*.d.*.ts",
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
      // (docs/testing-guards-and-lint.md#eslint-configuration).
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
    ignores: NON_FRONTEND_IGNORES,
    rules: {
      "react-hooks/preserve-manual-memoization": "error",
      "react-hooks/set-state-in-effect": "error",
      "react-hooks/purity": "error",
      "react-hooks/incompatible-library": "error",
      "@next/next/no-img-element": "off",
    },
  },
  {
    rules: {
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
      // Pinned Safety Score evaluator input: editing it rotates the
      // evaluation-build identity and needs the equivalence replay, so its
      // local copies wait for the next evaluator release.
      "worker/src/lib/live-reserves/store-row-decoding.ts",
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
    // Fix-cause static guard G2 (#2305): ban ad-hoc Math.max(0, now - ts)
    // age clamping outside canonical freshness authorities, tighter advisory
    // API budgets used as non-API admission, and hardcoded X-Data-Freshness: stale.
    files: [
      "worker/src/**/*.{ts,tsx,mjs,mts}",
      "shared/lib/**/*.{ts,tsx,mjs,mts}",
      "scripts/maintenance/**/*.{ts,tsx,mjs,mts}",
      "src/**/*.{ts,tsx,mjs,mts}",
    ],
    ignores: [
      "**/__tests__/**", "**/*.{test,spec}.{ts,tsx,mjs,mts}",
      "**/test-helpers/**", "**/test-utils/**", "**/fixtures/**", "**/__mocks__/**",
      "**/*test-support.*",
    ],
    rules: { "pharos/freshness-clock-hygiene": "error" },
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
    // Require a justification (>= 8 chars) on eslint-disable, // pharos-allow-*,
    // and // SAFETY: comments in production code. The processor runs post-filtering
    // so blanket or self-targeted eslint-disable directives cannot suppress the rule.
    files: ["{src,worker/src,worker/scripts,shared,functions,scripts}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    ignores: ESCAPE_REASON_IGNORES,
    processor: pharos.processors["escape-comments"],
    rules: { "pharos/require-escape-reason": "error" },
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
    // Functional Tailwind safety stays blocking; aesthetic UI checks live in eslint.advisory.config.mjs (`npm run lint:advisory`).
    files: ["src/**/*.{ts,tsx,mts,cts}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: { "pharos/no-dynamic-tailwind-classes": "error" },
  },
  {
    files: ["src/components/**/*.{ts,tsx}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: { "pharos/no-raw-table": "error", "pharos/no-math-random": "error" },
  },
  {
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}"],
    ignores: [...DESIGN_TEST_IGNORES, "**/*test-support.*"],
    rules: { "pharos/no-bare-details": "error" },
  },
  {
    files: [
      "src/hooks/**/*.{ts,tsx,mts,cts}",
      "src/app/**/use-*.{ts,tsx,mts,cts}",
      "src/components/**/use-*.{ts,tsx,mts,cts}",
    ],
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
