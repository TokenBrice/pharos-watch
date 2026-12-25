const layoutScriptRestrictedSyntax = [
  {
    selector:
      "JSXOpeningElement[name.name='Script'] > JSXAttribute[name.name='strategy'][value.value='beforeInteractive']",
    message:
      "beforeInteractive Script in a layout file matches a phishing-kit signature on every static page. Move the logic into a route-scoped client component instead.",
  },
  {
    // Inline executable <script>. JSON-LD (`type="application/ld+json"`)
    // is data, not code — explicitly allowed.
    selector:
      "JSXOpeningElement[name.name='script']:not(:has(JSXAttribute[name.name='type'][value.value='application/ld+json']))",
    message:
      "Inline executable <script> in a layout file matches phishing-kit signatures on every static page. Use next/script in a route-scoped client component, or render an external script src.",
  },
];

const apiPathRestrictedSyntax = [
  {
    selector: "CallExpression[callee.type!='MemberExpression'] > Literal[value=/^\\/api\\//]",
    message: "Use API_PATHS or FRONTEND_API_QUERY_DESCRIPTORS instead of a /api/ string literal.",
  },
  {
    selector: "CallExpression[callee.type!='MemberExpression'] > TemplateLiteral > TemplateElement[value.cooked=/^\\/api\\//]",
    message: "Use API_PATHS or FRONTEND_API_QUERY_DESCRIPTORS instead of a /api/ template literal.",
  },
];

// Everything outside `worker/` that ESLint lints. Kept as one list so the
// ADR-2 frontend→worker ban and any block that overrides `no-restricted-imports`
// for a subset of these paths stay in sync (flat config *replaces* a rule's
// options when two config objects match the same file, it does not merge them).
export const NON_WORKER_SOURCE_GLOBS = [
  "src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "shared/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "scripts/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "functions/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
];

// ADR-2, frontend→worker half: nothing under src/, shared/, scripts/ or
// functions/ may reach into worker/src/.
const frontendToWorkerRestrictedImportPatterns = [
  {
    group: ["worker/src", "worker/src/**", "**/worker/src", "**/worker/src/**"],
    message:
      "ADR-2: src/, shared/, scripts/ and functions/ must not import worker/src/**. Promote runtime-neutral logic into shared/ instead, or add a reviewed entry in scripts/lib/eslint-rules/restrictions.mjs (docs/process/boundary-waivers.md).",
  },
];

// Reviewed waivers documented in docs/process/boundary-waivers.md.
const FRONTEND_TO_WORKER_WAIVED_FILES = [
  "scripts/ci/check-frozen-invariants.ts",
  "scripts/lib/reserve-index-probe.mjs", // Runs production reserve adapters read-only for the assurance report watch.
  "scripts/maintenance/freeze-validation-archive.ts", // Uses single-authority V9 capture archive contract for offline R2 roll verification.
  "scripts/maintenance/replay-reference-closures.ts", // Runs the Worker lifecycle against captured evidence.
  "scripts/maintenance/weekly-curation-digest.mjs", // Reads Worker-resident dated review registries for the offline expiry lookahead.
];

const retiredTelegramDeliveryExportNames = [
  "TELEGRAM_TARGET_PLAN_HORIZON_PAGE_SIZE",
  "TELEGRAM_TARGET_PLAN_ENQUEUE_PAGE_SIZE",
  "TELEGRAM_TARGET_PLAN_MAX_STEPS_PER_RUN",
  "TELEGRAM_PRESET_RESOLUTION_PAGE_SIZE",
  "TELEGRAM_PRESET_RESOLUTION_MAX_PAGES_PER_RUN",
  "TELEGRAM_PRESET_RESOLUTION_MAX_MS_PER_RUN",
  "estimateTelegramTargetPlanCoordinatorBound",
];

const workerRestrictedImportPaths = [
  // Bare "viem" re-exports clients/transports; force the codec-only entry point.
  {
    name: "viem",
    message: "Worker code may only import pure ABI codecs from viem/utils, not bare viem (clients/transports).",
  },
];

const workerRestrictedImportPatterns = [
  {
    // Worker only needs viem's pure ABI codecs from viem/utils. Any other viem
    // subpath (clients/transports/actions) would pull the websocket transport
    // surface (and its `ws` advisory) into the bundle. Keep viem/utils allowed,
    // plus viem/siwe: the donor key claim needs the EIP-4361 parser/validator,
    // which are pure string helpers (viem is `sideEffects: false`).
    group: ["viem/*", "!viem/utils", "!viem/siwe"],
    message: "Worker code may only import pure ABI codecs from viem/utils, not viem clients/transports.",
  },
];

const scoringFiles = [
  "shared/lib/safety-score-v9/score.ts",
  "shared/lib/safety-score-v9/formula.ts",
  "shared/lib/safety-score-v9/evaluate-set.ts",
  "shared/lib/safety-score-v9/dependencies.ts",
  "shared/lib/safety-score-v9/control.ts",
  "shared/lib/safety-score-v9/evaluate-asset.ts",
  "shared/lib/safety-score-v9/backing.ts",
  "shared/lib/safety-score-v9/exit.ts",
  "shared/lib/safety-score-v9/control-mint-grade.ts",
];
const sharedLibrary = "shared/lib/**/*.{ts,tsx,mts,cts}";
const layouts = "src/app/**/layout.{ts,tsx}";
const adapters = "worker/src/cron/reserve-adapters/**/*.{ts,tsx,mts,cts}";
const workerTests = "worker/src/**/__tests__/**/*.{ts,tsx,mts,cts}";
const sharedPatterns = [
  ...frontendToWorkerRestrictedImportPatterns,
  { group: ["@shared/*"], message: "Within shared/lib/, use relative imports (./file) instead of @shared/* aliases." },
];

// Keep same-key selectors disjoint. Specialized scopes extend the common options.
export const restrictions = [
  {
    files: ["shared/lib/**/__tests__/**/*.{ts,tsx,mts,cts}"],
    rules: { "no-restricted-imports": ["error", { patterns: frontendToWorkerRestrictedImportPatterns }] },
  },
  {
    files: ["worker/src/**/*.{ts,tsx,mts,cts}"],
    ignores: [workerTests],
    rules: {
      "no-restricted-imports": [
        "error",
        { paths: workerRestrictedImportPaths, patterns: workerRestrictedImportPatterns },
      ],
    },
  },
  {
    // Worker tests additionally sign fixtures with throwaway private keys.
    // viem/accounts is pure signing and never reaches the deployed bundle.
    files: [workerTests],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: workerRestrictedImportPaths,
          patterns: workerRestrictedImportPatterns.map((pattern) =>
            pattern.group.includes("viem/*")
              ? { ...pattern, group: [...pattern.group, "!viem/accounts"] }
              : pattern,
          ),
        },
      ],
    },
  },
  {
    files: NON_WORKER_SOURCE_GLOBS,
    ignores: [...FRONTEND_TO_WORKER_WAIVED_FILES, sharedLibrary],
    rules: {
      "no-restricted-imports": ["error", { patterns: frontendToWorkerRestrictedImportPatterns }],
    },
  },

  {
    files: [sharedLibrary],
    ignores: [...scoringFiles, "**/__tests__/**"],
    rules: { "no-restricted-imports": ["error", { patterns: sharedPatterns }] },
  },
  {
    files: NON_WORKER_SOURCE_GLOBS,
    ignores: FRONTEND_TO_WORKER_WAIVED_FILES,
    rules: { "pharos/frontend-dynamic-import-boundaries": "error" },
  },
  {
    files: [sharedLibrary],
    ignores: ["**/__tests__/**"],
    rules: { "pharos/no-dynamic-shared-alias": "error" },
  },
  {
    // Delivery v2 fan-out/drain inputs are the only live authority. The retired
    // target-plan/pre-set-resolution budgets must not become importable again,
    // and an in-test export denylist would vanish with the test file.
    files: ["shared/lib/telegram-delivery-policy.ts"],
    rules: {
      "no-restricted-exports": [
        "error",
        {
          restrictedNamedExports: retiredTelegramDeliveryExportNames,
        },
      ],
    },
  },
  {
    // Force callers to route /api/ paths through the shared registry so the
    // surface stays grep-able and typed. The selector only catches literals
    // passed as function-call arguments — object/JSX-attribute literals (doc
    // pages, config tables) are intentionally allowed.
    files: ["src/**/*.{ts,tsx,mts,cts}", "shared/**/*.{ts,tsx,mts,cts}", "worker/**/*.{ts,tsx,mts,cts}", "functions/**/*.{ts,tsx,mts,cts}"],
    ignores: [
      "shared/lib/api-endpoints/**",
      layouts, adapters, ...scoringFiles,
      "**/__tests__/**",
      "**/*.test.{ts,tsx}",
      "**/*.spec.{ts,tsx}",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...apiPathRestrictedSyntax],
    },
  },
  {
    files: [layouts],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...layoutScriptRestrictedSyntax,
        ...apiPathRestrictedSyntax,
      ],
    },
  },
  {
    // Reserve adapters must bound dynamic fan-outs with mapWithConcurrency so
    // one adapter cannot hold more than the six-connection trigger budget
    // (docs/worker-and-api-limits.md#connection-budget-operating-assumption).
    // Fixed 2-4 element tuples stay allowed. Flat config replaces duplicate
    // rule keys, so the /api/ literal selectors are re-applied here.
    files: [adapters],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...apiPathRestrictedSyntax,
        ...[
          "CallExpression[callee.object.name='Promise'][callee.property.name=/^all(Settled)?$/] > CallExpression.arguments[callee.property.name='map']",
          "CallExpression[callee.object.name='Promise'][callee.property.name=/^all(Settled)?$/] > ArrayExpression > SpreadElement > CallExpression[callee.property.name='map']",
        ].map((selector) => ({
          selector,
          message: "Bound reserve-adapter fan-outs with mapWithConcurrency(items, 4, fn) from worker/src/lib/concurrency.ts.",
        })),
      ],
    },
  },
  {
    // Generated registry artifacts publish through the atomic writer so a
    // crashed/parallel build cannot expose a half-written projection. The
    // lifecycle registry records the helper in the artifact's sourcePaths
    // (run-generated-artifacts.test.ts); this owns the call site.
    files: ["scripts/build-data/build-client-registry.mjs"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportSpecifier[imported.name='writeFileSync']",
          message:
            "Generated registry artifacts must write through atomicWriteFileSync (scripts/lib/atomic-artifact-write.mts).",
        },
        {
          selector: "CallExpression[callee.name='writeFileSync']",
          message:
            "Generated registry artifacts must write through atomicWriteFileSync (scripts/lib/atomic-artifact-write.mts).",
        },
        {
          selector: "CallExpression[callee.property.name='writeFileSync']",
          message:
            "Generated registry artifacts must write through atomicWriteFileSync (scripts/lib/atomic-artifact-write.mts).",
        },
      ],
    },
  },
  {
    // Decision B / OP-R0 S-3: the documentation class is derived-only. These
    // scoring modules must never read it, so the class can annotate evidence
    // without changing its price.
    files: scoringFiles,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...sharedPatterns,
            {
              group: ["**/documentation", "./documentation", "**/documentation.js", "./documentation.js"],
              message:
                "Scoring modules must not import the documentation class (Decision B / OP-R0 S-3): it annotates evidence without pricing it.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        ...apiPathRestrictedSyntax,
        {
          selector:
            "Identifier[name=/^(?:V9Documentation|classifyV9DocumentationGap$|documentationGapIds$|isV9DocumentationDatum$|documentationOnlyLimitedPillars$|resolveV9DocumentationControl$)/]",
          message:
            "Scoring modules must not reference the documentation class (Decision B / OP-R0 S-3).",
        },
        {
          // Any `.documentation` read, not just `evidence.documentation`: an
          // alias (`const ev = semantic.evidence; ev.documentation`) or a
          // destructure would otherwise slip past a selector keyed on `evidence`.
          // These modules only read `.evidence.rank`, so the broader property ban
          // cannot mask a legitimate access.
          selector: "MemberExpression[property.name='documentation']",
          message:
            "Scoring modules must not read the documentation policy block (Decision B / OP-R0 S-3).",
        },
        {
          selector: "MemberExpression[computed=true][property.value='documentation']",
          message:
            "Scoring modules must not read the documentation policy block (Decision B / OP-R0 S-3).",
        },
        {
          selector: "ObjectPattern > Property[key.name='documentation']",
          message:
            "Scoring modules must not destructure the documentation policy block (Decision B / OP-R0 S-3).",
        },
        {
          selector: "ImportExpression[source.value=/documentation/]",
          message:
            "Scoring modules must not import the documentation class (Decision B / OP-R0 S-3).",
        },
      ],
    },
  },
];
