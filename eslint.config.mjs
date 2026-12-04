import { defineConfig, globalIgnores } from "eslint/config";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import security from "eslint-plugin-security";
import { getFileBaselineRules, getStaticGuardBaselineDigest } from "./scripts/lib/static-guard-baseline.mjs";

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
const NON_WORKER_SOURCE_GLOBS = [
  "src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "shared/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "scripts/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "functions/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
];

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

// ADR-2, frontend→worker half: nothing under src/, shared/, scripts/ or
// functions/ may reach into worker/src/.
const frontendToWorkerRestrictedImportPatterns = [
  {
    group: ["worker/src", "worker/src/**", "**/worker/src", "**/worker/src/**"],
    message:
      "ADR-2: src/, shared/, scripts/ and functions/ must not import worker/src/**. Promote runtime-neutral logic into shared/ instead, or add a reviewed entry in eslint.config.mjs (docs/process/boundary-waivers.md).",
  },
];

// Reviewed waivers documented in docs/process/boundary-waivers.md.
const FRONTEND_TO_WORKER_WAIVED_FILES = [
  "scripts/ci/check-frozen-invariants.ts",
  "scripts/maintenance/freeze-validation-archive.ts", // Uses single-authority V9 capture archive contract for offline R2 roll verification.
  "scripts/maintenance/replay-reference-closures.ts", // Runs the Worker lifecycle against captured evidence.
  "scripts/maintenance/weekly-curation-digest.mjs", // Reads Worker-resident dated review registries for the offline expiry lookahead.
];

// ADR-2 lib -> cron inversion (PR 5.2a): reviewed shrink-only baseline of
// remaining worker/src/lib -> worker/src/cron value-import declarations per
// file (32 total). New edges fail; lower or delete an entry when a site moves
// into worker/src/lib or shared/ (stale allowances fail too). Type-only imports
// are exempt. Documented in docs/process/boundary-waivers.md.
const WORKER_LIB_TO_CRON_VALUE_IMPORT_BASELINE = {
  "worker/src/lib/authoritative-price-sources/moveusd-orca.ts": 1,
  "worker/src/lib/blacklist-summary-service.ts": 2,
  "worker/src/lib/canary-checks.ts": 2,
  "worker/src/lib/coingecko-onchain.ts": 1,
  "worker/src/lib/depeg-helpers.ts": 3,
  "worker/src/lib/depeg-ledger-clock.ts": 1,
  "worker/src/lib/depeg-trust-policy.ts": 1,
  "worker/src/lib/dex-api-pool-shaping.ts": 2,
  "worker/src/lib/dex-api-token-pricing.ts": 1,
  "worker/src/lib/dex-liquidity-response.ts": 1,
  "worker/src/lib/mint-burn-flows-service.ts": 1,
  "worker/src/lib/primary-price-collector.ts": 1,
  "worker/src/lib/producer-history.ts": 1,
  "worker/src/lib/redemption-backstop-capacity/executable-observer.ts": 2,
  "worker/src/lib/redemption-backstop/sources.ts": 2,
  "worker/src/lib/report-cards-snapshot-inputs.ts": 2,
  "worker/src/lib/reserve-continuation-fence.ts": 2,
  "worker/src/lib/reserve-continuation-send.ts": 1,
  "worker/src/lib/reserve-producer-priority.ts": 1,
  "worker/src/lib/status/yield-health.ts": 3,
  "worker/src/lib/yield-config/yield-benchmark-dependencies.ts": 1,
};

function isWithinPath(parentDir, candidatePath) {
  const relativePath = relative(parentDir, candidatePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

const repoRoot = dirname(fileURLToPath(import.meta.url));
const contractsRoot = realpathSync(resolve(repoRoot, "shared/contracts"));
const contractsManifest = JSON.parse(readFileSync(resolve(contractsRoot, "package.json"), "utf8"));
const contractsPublicImports = new Set(
  Object.keys(contractsManifest.exports).map((subpath) => `${contractsManifest.name}/${subpath.slice(2)}`),
);

function canonicalImportTarget(target) {
  try {
    return realpathSync(target);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    // Extensionless and not-yet-created modules still inherit their directory's symlinks.
    const parent = dirname(target);
    return parent === target ? target : resolve(canonicalImportTarget(parent), relative(parent, target));
  }
}

function physicalImportTarget(filename, specifier) {
  let target;
  if (specifier.startsWith(".")) target = resolve(dirname(filename), specifier);
  else if (isAbsolute(specifier)) target = resolve(specifier);
  else if (specifier.startsWith("@shared/")) target = resolve(repoRoot, "shared", specifier.slice("@shared/".length));
  else if (specifier.startsWith("@/")) target = resolve(repoRoot, "src", specifier.slice(2));
  else if (specifier.startsWith("shared/")) target = resolve(repoRoot, specifier);
  else if (specifier.startsWith("file:")) target = fileURLToPath(specifier);
  else return null;
  return canonicalImportTarget(target);
}

function staticImportSpecifier(node) {
  if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
    return typeof node.source?.value === "string" ? node.source.value : null;
  }
  if (node.type === "TSImportType") {
    return typeof node.source?.value === "string" ? node.source.value : null;
  }
  if (node.type === "TSExternalModuleReference") {
    return typeof node.expression?.value === "string" ? node.expression.value : null;
  }
  if (node.type === "ImportExpression") {
    if (node.source.type === "TemplateLiteral" && node.source.expressions.length === 0) {
      return node.source.quasis[0].value.cooked;
    }
    return node.source.type === "Literal" && typeof node.source.value === "string" ? node.source.value : null;
  }
  if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require") {
    const argument = node.arguments[0];
    if (argument?.type === "TemplateLiteral" && argument.expressions.length === 0) {
      return argument.quasis[0].value.cooked;
    }
    return argument?.type === "Literal" && typeof argument.value === "string" ? argument.value : null;
  }
  return null;
}

const retiredSupplyHelperNames = {
  "getCirculatingRaw": true,
  "getPrevDayRaw": true,
  "getPrevWeekRaw": true,
  "sumPegBuckets": true,
};

const retiredTelegramDeliveryExportNames = [
  "TELEGRAM_TARGET_PLAN_HORIZON_PAGE_SIZE",
  "TELEGRAM_TARGET_PLAN_ENQUEUE_PAGE_SIZE",
  "TELEGRAM_TARGET_PLAN_MAX_STEPS_PER_RUN",
  "TELEGRAM_PRESET_RESOLUTION_PAGE_SIZE",
  "TELEGRAM_PRESET_RESOLUTION_MAX_PAGES_PER_RUN",
  "TELEGRAM_PRESET_RESOLUTION_MAX_MS_PER_RUN",
  "estimateTelegramTargetPlanCoordinatorBound",
];

// Names that shadow or restate the canonical helpers. A local helper with
// different semantics takes a name that says so (e.g. asRecordOrArray).
const localRecordGuardNames = new Set([
  "asRecord", "isRecord", "readRecord", "isPlainObject", "isPlainRecord",
  "isObjectRecord", "isUnknownRecord", "asObject", "toRecord",
]);
const localJsonParseNames = new Set([
  "parseJson", "tryParseJson", "parseJsonObject", "parseJsonStringArray", "parseJsonObjectWithSchema",
]);

function isRecordGuardCopy(fn) {
  if (fn.params.length !== 1 || fn.params[0].type !== "Identifier") return false;
  const isParam = (node) => node?.type === "Identifier" && node.name === fn.params[0].name;
  let expr = fn.body;
  if (expr?.type === "BlockStatement") {
    if (expr.body.length !== 1 || expr.body[0].type !== "ReturnStatement") return false;
    expr = expr.body[0].argument;
  }
  if (expr?.type === "ConditionalExpression") {
    let value = expr.consequent;
    while (["TSAsExpression", "TSTypeAssertion", "TSNonNullExpression"].includes(value.type)) value = value.expression;
    if (!isParam(value) || expr.alternate.type !== "Literal" || expr.alternate.value !== null) return false;
    expr = expr.test;
  }
  function conjuncts(node) {
    return node?.type === "LogicalExpression" && node.operator === "&&"
      ? [...conjuncts(node.left), ...conjuncts(node.right)] : [node];
  }
  const parts = conjuncts(expr);
  if (parts.length !== 3) return false;
  const kinds = parts.map((node) => {
    if (isParam(node) || (node?.type === "UnaryExpression" && node.operator === "!"
      && node.argument.type === "UnaryExpression" && node.argument.operator === "!" && isParam(node.argument.argument))) return "non-null";
    if (node?.type === "BinaryExpression") {
      const pairs = [[node.left, node.right], [node.right, node.left]];
      if (["===", "=="].includes(node.operator) && pairs.some(([a, b]) =>
        a.type === "UnaryExpression" && a.operator === "typeof" && isParam(a.argument)
        && b.type === "Literal" && b.value === "object")) return "object";
      if (["!==", "!="].includes(node.operator) && pairs.some(([a, b]) =>
        isParam(a) && b.type === "Literal" && b.value === null)) return "non-null";
    }
    if (node?.type === "UnaryExpression" && node.operator === "!") {
      const call = node.argument;
      const member = call.callee;
      if (call.type === "CallExpression" && !call.optional && call.arguments.length === 1 && isParam(call.arguments[0])
        && member.type === "MemberExpression" && !member.computed && !member.optional
        && member.object.type === "Identifier" && member.object.name === "Array"
        && member.property.type === "Identifier" && member.property.name === "isArray") return "array";
    }
    return null;
  });
  return kinds.includes("object") && kinds.includes("non-null") && kinds.includes("array");
}

const pharosBoundaryPlugin = {
  rules: {
    "shared-types-imports": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          broad: "Import from @shared/types/<module>; the @shared/types barrel was removed and must not come back.",
          dependency: "shared/types and shared/contracts modules must not import shared/lib modules.",
        },
      },
      create(context) {
        const filename = context.filename;
        const inSharedTypes = (isWithinPath(resolve(process.cwd(), "shared/types"), filename)
          || isWithinPath(contractsRoot, filename))
          && !filename.replaceAll("\\", "/").includes("/__tests__/")
          && !/\.test\.tsx?$/.test(filename);
        function check(node) {
          const specifier = staticImportSpecifier(node);
          if (!specifier) return;
          if (specifier === "@shared/types") context.report({ node, messageId: "broad" });
          if (inSharedTypes && (
            specifier === "@shared/lib" || specifier.startsWith("@shared/lib/")
            || (specifier.startsWith(".") && isWithinPath(resolve(process.cwd(), "shared/lib"), resolve(dirname(filename), specifier)))
          )) {
            context.report({ node, messageId: "dependency" });
          }
        }
        return { ImportDeclaration: check, ExportNamedDeclaration: check, ExportAllDeclaration: check };
      },
    },
    "contracts-imports": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          public: "Import contracts only through exact @pharos/contracts exported subpaths; package-root, private, alias and physical imports bypass the public API.",
          dependency: "Contract sources may import only zod and relative modules within shared/contracts.",
          dynamic: "Contract sources require literal module specifiers so their dependency boundary can be checked.",
        },
      },
      create(context) {
        const filename = context.filename;
        // Package tests are consumers of the public exports, not package implementation.
        const inContracts = isWithinPath(contractsRoot, canonicalImportTarget(filename))
          && !filename.replaceAll("\\", "/").includes("/__tests__/")
          && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filename);
        function check(node) {
          if (node.type === "CallExpression" && (node.callee.type !== "Identifier" || node.callee.name !== "require")) return;
          const specifier = staticImportSpecifier(node);
          if (!specifier) {
            if (inContracts && (node.type === "ImportExpression" || node.type === "CallExpression")) {
              context.report({ node, messageId: "dynamic" });
            }
            return;
          }
          const target = physicalImportTarget(filename, specifier);
          const throughWorkspaceLink = /(?:^|[/\\])node_modules[/\\]@pharos[/\\]contracts(?:[/\\]|$)/.test(specifier);
          if (inContracts) {
            if (specifier !== "zod" && !(specifier.startsWith(".") && !throughWorkspaceLink
              && target && isWithinPath(contractsRoot, target))) {
              context.report({ node, messageId: "dependency" });
            }
          } else if (
            ((specifier === contractsManifest.name || specifier.startsWith(`${contractsManifest.name}/`))
              && !contractsPublicImports.has(specifier))
            || specifier === "@shared/contracts" || specifier.startsWith("@shared/contracts/")
            || throughWorkspaceLink
            || (target && isWithinPath(contractsRoot, target))
          ) {
            context.report({ node, messageId: "public" });
          }
        }
        return {
          ImportDeclaration: check,
          ExportNamedDeclaration: check,
          ExportAllDeclaration: check,
          ImportExpression: check,
          CallExpression: check,
          TSImportType: check,
          TSExternalModuleReference: check,
        };
      },
    },
    "no-zero-coercing-supply-helpers": {
      meta: {
        type: "problem",
        schema: [],
        messages: { unavailable: "Deleted zero-coercing supply helper: use the OrNull variant and explicitly preserve unavailable supply." },
      },
      create(context) {
        return {
          Identifier(node) {
            if (Object.hasOwn(retiredSupplyHelperNames, node.name)) context.report({ node, messageId: "unavailable" });
          },
          "MemberExpression[computed=true] > Literal.property"(node) {
            if (Object.hasOwn(retiredSupplyHelperNames, node.value)) context.report({ node, messageId: "unavailable" });
          },
        };
      },
    },
    "no-local-helper-copies": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          record: "Use isRecord/readRecord from shared/lib/type-guards.ts instead of declaring a local record guard.",
          json: "Use the canonical parsers from worker/src/lib/json-parse.ts instead of declaring a local JSON parser.",
        },
      },
      create(context) {
        const filename = relative(repoRoot, context.filename).replaceAll("\\", "/");
        function check(node, name, fn = node) {
          // shared/types and shared/contracts may not import shared/lib, so they keep local guards.
          if ((localRecordGuardNames.has(name) || isRecordGuardCopy(fn)) && filename !== "shared/lib/type-guards.ts"
            && !filename.startsWith("shared/types/") && !filename.startsWith("shared/contracts/")) {
            context.report({ node, messageId: "record" });
          }
          if (localJsonParseNames.has(name) && filename.startsWith("worker/")
            && filename !== "worker/src/lib/json-parse.ts") {
            context.report({ node, messageId: "json" });
          }
        }
        return {
          FunctionDeclaration: (node) => check(node, node.id?.name),
          VariableDeclarator(node) {
            if (node.init?.type === "ArrowFunctionExpression" || node.init?.type === "FunctionExpression") {
              check(node, node.id.name, node.init);
            }
          },
        };
      },
    },
    "no-arbitrary-text-px": {
      meta: {
        type: "suggestion",
        schema: [],
        messages: {
          px: "Arbitrary font size {{value}}: use the type scale (text-3xs 10px, text-2xs 11px, text-xs … text-5xl) or a shared utility (docs/design-tokens.md#type-scale).",
        },
      },
      create(context) {
        // Class tokens such as `text-[11px]`, `sm:text-[10.5px]` or the
        // important forms `md:!text-[11px]` / `text-[11px]!` inside any string
        // or template chunk; text-[clamp(...)]/rem display sizes stay legal.
        const pattern = /(?:^|[\s:"'`])(!?text-\[[\d.]+px\]!?)/g;
        function check(node, text) {
          if (typeof text !== "string") return;
          for (const match of text.matchAll(pattern)) context.report({ node, messageId: "px", data: { value: match[1] } });
        }
        return {
          Literal: (node) => check(node, node.value),
          TemplateElement: (node) => check(node, node.value.cooked),
        };
      },
    },
    "no-arbitrary-radius": {
      meta: {
        type: "suggestion",
        schema: [],
        messages: {
          radius: "Arbitrary or bare radius {{value}}: use the radius scale (rounded-xs 2px, rounded-sm 4px, rounded-md, rounded-lg, rounded-xl, rounded-2xl, rounded-full) per the radius rule in docs/design-tokens.md.",
        },
      },
      create(context) {
        // `rounded-[3px]`, `rounded-t-[3px]` and the bare `rounded` / `rounded-t`
        // (an unnamed 4px) inside any string or template chunk, with variants
        // and important forms. Prose ("rounded display scores") has capitals or
        // sentence punctuation that class lists never carry, so bare words there
        // are not classes. String checks, not a regex, keep it linear.
        const sides = new Set(["t", "r", "b", "l", "s", "e", "x", "y", "tl", "tr", "bl", "br", "ss", "se", "es", "ee"]);
        const isSide = (part) => part === "" || (part.startsWith("-") && sides.has(part.slice(1)));
        function classify(token) {
          const core = token.slice(token.lastIndexOf(":") + 1).replace(/^!/, "").replace(/!$/, "");
          if (!core.startsWith("rounded")) return null;
          const rest = core.slice("rounded".length);
          // `rounded-[3px]` and the v4 variable shorthand `rounded-(--r)`.
          if (rest.endsWith("]") || rest.endsWith(")")) {
            const bracket = rest.indexOf(rest.endsWith("]") ? "-[" : "-(");
            return bracket >= 0 && isSide(rest.slice(0, bracket)) ? "arbitrary" : null;
          }
          return isSide(rest) ? "bare" : null;
        }
        function check(node, text) {
          if (typeof text !== "string") return;
          // Arbitrary values (`data-[state=Open]`, `bg-[#FFF]`) are not prose.
          const prose = /[A-Z]|[.!?](?:\s|$)/.test(text.replace(/\[[^\]]*\]|\([^)]*\)/g, ""));
          for (const token of text.split(/\s|["'`]/)) {
            const kind = token && classify(token);
            if (kind === "arbitrary" || (kind === "bare" && !prose)) {
              context.report({ node, messageId: "radius", data: { value: token } });
            }
          }
        }
        return {
          Literal: (node) => check(node, node.value),
          TemplateElement: (node) => check(node, node.value.cooked),
        };
      },
    },
    "no-arbitrary-z-index": {
      meta: {
        type: "suggestion",
        schema: [],
        messages: {
          z: "Arbitrary or page-level z-index {{value}}: use a named layer (z-chrome, z-chrome-dock, z-chrome-header, z-progress, z-regime, z-modal, z-toast, z-skip) or a local z-0..z-10 (docs/design-tokens.md).",
        },
      },
      create(context) {
        // `z-[…]` and numeric `z-N` above 10, with variants and important forms.
        const pattern = /(?:^|[\s:"'`])(!?-?z-(?:\[[^\]\s]*\]|\d+)!?)(?![\w-])/g;
        function check(node, text) {
          if (typeof text !== "string") return;
          for (const match of text.matchAll(pattern)) {
            const digits = /^!?-?z-(\d+)!?$/.exec(match[1]);
            if (digits && Number(digits[1]) <= 10) continue;
            context.report({ node, messageId: "z", data: { value: match[1] } });
          }
        }
        return {
          Literal: (node) => check(node, node.value),
          TemplateElement: (node) => check(node, node.value.cooked),
        };
      },
    },
    "no-raw-palette-colour": {
      meta: {
        type: "suggestion",
        schema: [],
        messages: {
          raw: "Raw palette colour {{value}}: use a UI-state utility (text-state-warn, bg-state-danger-subtle, border-state-info, bg-state-positive-solid/15 …) or, for a classification scale, the palette in shared/lib/classification.ts (docs/design-tokens.md#ui-state-utilities).",
        },
      },
      create(context) {
        // Colour utilities on a Tailwind palette hue step (`text-amber-700`,
        // `dark:bg-red-500/10`, `border-l-sky-500/70`, `!fill-rose-400`) inside
        // any string or template chunk; arbitrary `[color:var(--x)]` stays legal.
        // Per-token test (variants stripped) keeps the pattern linear.
        const pattern =
          /^!?(?:text|bg|border(?:-[trblxy])?|ring|ring-offset|fill|stroke|from|to|via|outline|decoration|divide|shadow|accent|caret|placeholder)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-(?:50|[1-9]00|950)(?:\/|!|$)/;
        function check(node, text) {
          if (typeof text !== "string") return;
          for (const token of text.split(/\s|["'`]/)) {
            if (token && pattern.test(token.slice(token.lastIndexOf(":") + 1))) {
              context.report({ node, messageId: "raw", data: { value: token } });
            }
          }
        }
        return {
          Literal: (node) => check(node, node.value),
          TemplateElement: (node) => check(node, node.value.cooked),
        };
      },
    },
    "no-bare-frost-blue-text": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          bare: "Bare frost-blue foreground {{value}} fails WCAG AA on light surfaces (1.96:1): use text-brand-accent-text (5.93:1 light / 8.84:1 dark) or qualify with dark: on dark-only surfaces.",
        },
      },
      create(context) {
        // Foreground text utilities on frost-blue / brand-accent (`text-frost-blue`,
        // `text-brand-accent`, `text-[var(--brand-accent)]`, `hover:text-frost-blue`,
        // `text-frost-blue/80`, `!text-frost-blue`) fail WCAG AA contrast on light
        // surfaces. Explicit `dark:`-prefixed variants stay legal.
        const corePattern = /^!?text-(?:frost-blue|brand-accent|\[var\(--(?:frost-blue|brand-accent)\)\])(?:\/|!|$)/;
        function check(node, text) {
          if (typeof text !== "string") return;
          for (const token of text.split(/\s|["'`]/)) {
            if (!token) continue;
            const lastColon = token.lastIndexOf(":");
            const core = token.slice(lastColon + 1);
            if (!corePattern.test(core)) continue;
            const variants = lastColon >= 0 ? token.slice(0, lastColon).split(":") : [];
            if (variants.includes("dark")) continue;
            context.report({ node, messageId: "bare", data: { value: token } });
          }
        }
        return {
          Literal: (node) => check(node, node.value),
          TemplateElement: (node) => check(node, node.value.cooked),
        };
      },
    },
    "require-shared-alias": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          alias: "ADR-2: imports into root shared/ from src/, worker/ or functions/ must use @shared/*, not relative paths.",
        },
      },
      create(context) {
        const sharedRoot = resolve(process.cwd(), "shared");

        function check(node) {
          const specifier = staticImportSpecifier(node);
          if (!specifier || (!specifier.startsWith("./") && !specifier.startsWith("../"))) return;
          const target = resolve(dirname(context.filename), specifier);
          if (isWithinPath(sharedRoot, target)) context.report({ node, messageId: "alias" });
        }

        return {
          ImportDeclaration: check,
          ExportNamedDeclaration: check,
          ExportAllDeclaration: check,
          ImportExpression: check,
        };
      },
    },
    "frontend-dynamic-import-boundaries": {
      meta: { type: "problem", schema: [], messages: { worker: "ADR-2: non-Worker code must not import worker/src/**." } },
      create(context) {
        return {
          ImportExpression(node) {
            const specifier = staticImportSpecifier(node);
            if (!specifier) return;
            const target = specifier.startsWith(".")
              ? resolve(dirname(context.filename), specifier)
              : resolve(process.cwd(), specifier);
            if (isWithinPath(resolve(process.cwd(), "worker/src"), target)) {
              context.report({ node, messageId: "worker" });
            }
          },
        };
      },
    },
    "worker-import-boundaries": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              libCronValueImportBaseline: { type: "object", additionalProperties: { type: "integer", minimum: 1 } },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          workerFrontend: "ADR-2: worker code must not import frontend src/** modules; promote runtime-neutral logic into shared/**.",
          apiCron: "Worker API and cron modules must not import each other; move shared logic into worker/src/lib or shared/**.",
          libCron: "ADR-2: worker/src/lib must not value-import worker/src/cron; move the helper into worker/src/lib or shared/** (type-only imports are allowed).",
          staleLibCron: "Shrink-only lib -> cron baseline allows {{allowed}} value import(s) here, but only {{actual}} remain; lower or remove the entry in eslint.config.mjs.",
        },
      },
      create(context) {
        const filename = context.filename;
        const normalizedFilename = filename.replaceAll("\\\\", "/");
        const workerRoot = resolve(process.cwd(), "worker/src");
        const apiRoot = resolve(workerRoot, "api");
        const cronRoot = resolve(workerRoot, "cron");
        const inTests = normalizedFilename.includes("/__tests__/");
        const inLib = !inTests && isWithinPath(resolve(workerRoot, "lib"), filename);
        const relPath = relative(process.cwd(), filename).replaceAll("\\", "/");
        const allowedLibCron = context.options[0]?.libCronValueImportBaseline?.[relPath] ?? 0;
        const libCronNodes = [];

        function isTypeOnly(node) {
          if (node.importKind === "type" || node.exportKind === "type") return true;
          const specifiers = node.specifiers ?? [];
          return specifiers.length > 0
            && specifiers.every((specifier) => specifier.importKind === "type" || specifier.exportKind === "type");
        }

        function check(node) {
          const specifier = staticImportSpecifier(node);
          if (!specifier) return;
          if (specifier.includes("@/") || specifier.includes("src/")) {
            context.report({ node, messageId: "workerFrontend" });
          }
          if (inTests || !specifier.startsWith(".")) return;
          const target = resolve(dirname(filename), specifier);
          const apiToCron = isWithinPath(apiRoot, filename) && isWithinPath(cronRoot, target);
          const cronToApi = isWithinPath(cronRoot, filename) && isWithinPath(apiRoot, target);
          if (apiToCron || cronToApi) context.report({ node, messageId: "apiCron" });
          if (inLib && isWithinPath(cronRoot, target) && !isTypeOnly(node)) libCronNodes.push(node);
        }

        return {
          ImportDeclaration: check,
          ExportNamedDeclaration: check,
          ExportAllDeclaration: check,
          ImportExpression: check,
          "Program:exit"(programNode) {
            for (const node of libCronNodes.slice(allowedLibCron)) context.report({ node, messageId: "libCron" });
            if (libCronNodes.length < allowedLibCron) {
              context.report({
                node: programNode,
                loc: { line: 1, column: 0 },
                messageId: "staleLibCron",
                data: { allowed: String(allowedLibCron), actual: String(libCronNodes.length) },
              });
            }
          },
        };
      },
    },
    "no-fail-open-reads": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              scope: { enum: ["worker-shared", "frontend"] },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          jsonEmptyFallback: "ADR-28/29: do not coerce {{callee}}() failure to an empty collection; preserve unavailable state or annotate with // pharos-allow-fail-open: <reason>.",
          jsonStringArrayFallback: "ADR-28/29: parseJsonStringArray() silently defaults corrupt/absent JSON to []; decode via parseJson/parseJsonObjectWithSchema or annotate with // pharos-allow-fail-open: <reason>.",
          catchFailOpenReturn: "ADR-28/29: catch handler returns fail-open literal {{literal}}; propagate failure or return an explicit unavailable state, or annotate with // pharos-allow-fail-open: <reason>.",
          formatterZeroFallback: "ADR-28: do not coalesce unavailable value to 0 inside {{callee}}(); render an unavailable state instead, or annotate with // pharos-allow-fail-open: <reason>.",
          placeholderFallback: "ADR-28/29: do not coalesce unavailable value to semantic placeholder {{literal}}; preserve explicit unavailable state or annotate with // pharos-allow-fail-open: <reason>.",
          workerRedirectError: "Cloudflare Workers throws TypeError on redirect: \"error\" before issuing the request; use redirect: \"manual\" with bounded non-2xx rejection.",
          missingEscapeReason: "pharos-allow-fail-open annotation requires an explicit reason of at least 8 characters.",
          staleBaseline: "Shrink-only baseline in .ci/static-guard-baselines.json allows {{allowed}} {{rule}} site(s) here, but only {{actual}} remain; lower or remove the entry.",
        },
      },
      create(context) {
        const scope = context.options[0]?.scope ?? "worker-shared";
        const isWorkerShared = scope === "worker-shared";
        const relPath = relative(repoRoot, context.filename).replaceAll("\\", "/");
        const isWorkerSrc = relPath.startsWith("worker/src/");
        const isProseSurface =
          relPath.startsWith("worker/src/cron/daily-digest/")
          || relPath.startsWith("worker/src/cron/telegram/")
          || relPath.startsWith("worker/src/telegram/");
        const sourceCode = context.sourceCode;

        const JSON_PARSE_CALLEES = new Set(["tryParseJson", "parseJsonObject", "parseJsonObjectWithSchema"]);
        const FAIL_OPEN_STRING_LITERALS = new Set(["ok", "healthy", "fresh"]);
        const PLACEHOLDER_LITERALS = new Set(["None", "NR", "All clear"]);
        const FORMATTER_NAME_PATTERN = /^format[A-Z]/;
        const NEGATIVE_PREDICATE_NAME_PATTERN = /^(?:hasUnreviewed|hasInvalid|hasError|hasFailed|isInvalid|isBroken|isCorrupt|isStale|isUnsafe|isFailed|shouldReject|shouldSkip)/i;
        const ESCAPE_COMMENT_PATTERN = /^\s*pharos-allow-fail-open:(.*)$/;
        const MIN_ESCAPE_REASON_LEN = 8;

        const findingsByRule = new Map();

        function unwrap(node) {
          let cur = node;
          while (cur && (
            cur.type === "TSAsExpression"
            || cur.type === "TSSatisfiesExpression"
            || cur.type === "TSNonNullExpression"
            || cur.type === "TSTypeAssertion"
          )) {
            cur = cur.expression;
          }
          return cur;
        }

        function describeFailOpenLiteral(raw) {
          const node = unwrap(raw);
          if (!node) return null;
          if (node.type === "Literal") {
            if (node.value === 0) return "0";
            if (node.value === true) return "true";
            if (typeof node.value === "string" && FAIL_OPEN_STRING_LITERALS.has(node.value)) {
              return JSON.stringify(node.value);
            }
          }
          if (node.type === "ArrayExpression" && node.elements.length === 0) return "[]";
          if (node.type === "ObjectExpression" && node.properties.length === 0) return "{}";
          return null;
        }

        function isFunctionNode(node) {
          return node?.type === "FunctionDeclaration"
            || node?.type === "FunctionExpression"
            || node?.type === "ArrowFunctionExpression";
        }

        function isStatementNode(node) {
          return Boolean(node && (
            node.type.endsWith("Statement")
            || node.type === "VariableDeclaration"
            || node.type === "CatchClause"
          ));
        }

        function checkEscapeComment(target) {
          let cur = target;
          while (cur && cur.type !== "BlockStatement" && cur.type !== "Program") {
            const comments = sourceCode.getCommentsBefore(cur);
            for (const comment of comments) {
              if (comment.type !== "Line") continue;
              const match = ESCAPE_COMMENT_PATTERN.exec(comment.value);
              if (!match) continue;
              if (match[1].trim().length >= MIN_ESCAPE_REASON_LEN) return "allowed";
              return { invalidComment: comment };
            }
            if (cur.type === "ExportNamedDeclaration" || cur.type === "ExportDefaultDeclaration") break;
            if (cur.type === "CatchClause" || cur.type === "Property" || isStatementNode(cur)) {
              if (cur.parent?.type === "ExportNamedDeclaration" || cur.parent?.type === "ExportDefaultDeclaration") {
                cur = cur.parent;
                continue;
              }
              break;
            }
            if (cur.type === "CallExpression" && cur.callee?.type === "MemberExpression"
              && !cur.callee.computed && cur.callee.property?.name === "catch") break;
            if (isFunctionNode(cur)) break;
            cur = cur.parent;
          }
          return "none";
        }

        function recordFinding(messageId, node, data, fallbackCommentNode = null) {
          let escape = checkEscapeComment(node);
          if (escape === "none" && fallbackCommentNode) {
            escape = checkEscapeComment(fallbackCommentNode);
          }
          if (escape === "allowed") return;
          if (typeof escape === "object" && escape.invalidComment) {
            context.report({ loc: escape.invalidComment.loc, messageId: "missingEscapeReason" });
            return;
          }
          let list = findingsByRule.get(messageId);
          if (!list) {
            list = [];
            findingsByRule.set(messageId, list);
          }
          list.push({ node, data });
        }

        function isFailClosedTrueContext(catchOrFnNode) {
          let cur = catchOrFnNode;
          while (cur && !isFunctionNode(cur)) {
            cur = cur.parent;
          }
          if (!cur) return false;
          // Inside array.some(...) checking for mismatches/defects, returning true fails closed.
          if (cur.parent?.type === "CallExpression"
            && cur.parent.arguments[0] === cur
            && cur.parent.callee?.type === "MemberExpression"
            && !cur.parent.callee.computed
            && cur.parent.callee.property?.name === "some") {
            return true;
          }
          const fnName = cur.id?.name
            ?? (cur.parent?.type === "VariableDeclarator" && cur.parent.id?.type === "Identifier" ? cur.parent.id.name : null)
            ?? (cur.parent?.type === "MethodDefinition" && cur.parent.key?.type === "Identifier" ? cur.parent.key.name : null);
          return Boolean(fnName && NEGATIVE_PREDICATE_NAME_PATTERN.test(fnName));
        }

        function walkBlockForFailOpenReturns(rootNode, contextNode) {
          const stack = [rootNode];
          while (stack.length > 0) {
            const cur = stack.pop();
            if (!cur || typeof cur !== "object") continue;
            if (cur !== rootNode && isFunctionNode(cur)) continue;
            if (cur.type === "ReturnStatement" && cur.argument) {
              const literal = describeFailOpenLiteral(cur.argument);
              if (literal !== null) {
                if (literal === "true" && isFailClosedTrueContext(contextNode)) continue;
                recordFinding("catchFailOpenReturn", cur, { literal }, contextNode);
              }
              continue;
            }
            const keys = sourceCode.visitorKeys[cur.type] ?? [];
            for (const key of keys) {
              const value = cur[key];
              if (Array.isArray(value)) {
                for (let i = value.length - 1; i >= 0; i--) {
                  if (value[i] && typeof value[i].type === "string") stack.push(value[i]);
                }
              } else if (value && typeof value.type === "string") {
                stack.push(value);
              }
            }
          }
        }

        return {
          LogicalExpression(node) {
            if (node.operator !== "??" && node.operator !== "||") return;
            const right = unwrap(node.right);
            if (!right) return;

            // G1-a: JSON parse empty collection fallback
            if (isWorkerShared) {
              const left = unwrap(node.left);
              if (left?.type === "CallExpression" && left.callee?.type === "Identifier"
                && JSON_PARSE_CALLEES.has(left.callee.name)) {
                const isEmptyCollection =
                  (right.type === "ObjectExpression" && right.properties.length === 0)
                  || (right.type === "ArrayExpression" && right.elements.length === 0);
                if (isEmptyCollection) {
                  recordFinding("jsonEmptyFallback", node, { callee: left.callee.name });
                }
              }
            }

            // G1-d(2): Semantic placeholder fallback (O2(a): exempt digest/Telegram prose for "None"/"NR")
            if (right.type === "Literal" && typeof right.value === "string" && PLACEHOLDER_LITERALS.has(right.value)) {
              if (isProseSurface && (right.value === "None" || right.value === "NR")) return;
              recordFinding("placeholderFallback", node, { literal: JSON.stringify(right.value) });
            }
          },
          CallExpression(node) {
            // G1-b: silent parseJsonStringArray default
            if (isWorkerShared && relPath !== "worker/src/lib/json-parse.ts"
              && node.callee?.type === "Identifier" && node.callee.name === "parseJsonStringArray") {
              recordFinding("jsonStringArrayFallback", node);
            }

            // G1-c(2): .catch(() => failOpenLiteral)
            if (node.callee?.type === "MemberExpression" && !node.callee.computed
              && node.callee.property?.type === "Identifier" && node.callee.property.name === "catch"
              && node.arguments.length >= 1) {
              const handler = node.arguments[0];
              if (handler?.type === "ArrowFunctionExpression" || handler?.type === "FunctionExpression") {
                if (handler.body.type === "BlockStatement") {
                  walkBlockForFailOpenReturns(handler.body, handler);
                } else {
                  const literal = describeFailOpenLiteral(handler.body);
                  if (literal !== null && !(literal === "true" && isFailClosedTrueContext(handler))) {
                    recordFinding("catchFailOpenReturn", node, { literal });
                  }
                }
              }
            }

            // G1-d(1): formatter zero coercion
            const calleeName = node.callee?.type === "Identifier"
              ? node.callee.name
              : node.callee?.type === "MemberExpression" && !node.callee.computed && node.callee.property?.type === "Identifier"
                ? node.callee.property.name
                : null;
            if (calleeName && FORMATTER_NAME_PATTERN.test(calleeName)) {
              for (const arg of node.arguments) {
                const unwrappedArg = unwrap(arg);
                if (unwrappedArg?.type === "LogicalExpression"
                  && (unwrappedArg.operator === "??" || unwrappedArg.operator === "||")) {
                  const right = unwrap(unwrappedArg.right);
                  if (right?.type === "Literal" && right.value === 0) {
                    recordFinding("formatterZeroFallback", unwrappedArg, { callee: calleeName });
                  }
                }
              }
            }
          },
          CatchClause(node) {
            // G1-c(1): try/catch fail-open return
            if (node.body) {
              walkBlockForFailOpenReturns(node.body, node);
            }
          },
          Property(node) {
            // G1-e: Cloudflare Workers unsupported redirect: "error"
            if (!isWorkerShared || !isWorkerSrc) return;
            const isRedirectKey =
              (!node.computed && node.key?.type === "Identifier" && node.key.name === "redirect")
              || (node.key?.type === "Literal" && node.key.value === "redirect");
            if (!isRedirectKey) return;
            const value = unwrap(node.value);
            if (value?.type === "Literal" && value.value === "error") {
              recordFinding("workerRedirectError", node);
            }
          },
          "Program:exit"(programNode) {
            const baselineRules = getFileBaselineRules("g1-fail-open-reads", relPath, repoRoot);
            for (const [messageId, list] of findingsByRule) {
              const allowed = baselineRules[messageId] ?? 0;
              if (list.length > allowed) {
                for (const finding of list.slice(allowed)) {
                  context.report({ node: finding.node, messageId, data: finding.data });
                }
              }
            }
            for (const [ruleId, allowed] of Object.entries(baselineRules)) {
              const actual = findingsByRule.get(ruleId)?.length ?? 0;
              if (actual < allowed) {
                context.report({
                  node: programNode,
                  loc: { line: 1, column: 0 },
                  messageId: "staleBaseline",
                  data: { rule: ruleId, allowed: String(allowed), actual: String(actual) },
                });
              }
            }
          },
        };
      },
    },
  },
};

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
  {
    // Root layouts ship to every static page, so inline scripts here are seen
    // by classifiers on URLs that have no legitimate need for the pattern.
    // `beforeInteractive` inline scripts in particular match credential-
    // harvesting phishing-kit signatures (read hash → parse token → store in
    // window global → replaceState). Keep token / URL-fragment handling
    // route-scoped via a client component on the page that actually needs it.
    files: ["src/app/**/layout.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": ["error", ...layoutScriptRestrictedSyntax],
    },
  },
  {
    files: ["worker/src/**/*.{ts,tsx}"],
    plugins: { pharos: pharosBoundaryPlugin },
    rules: {
      "pharos/worker-import-boundaries": [
        "error",
        { libCronValueImportBaseline: WORKER_LIB_TO_CRON_VALUE_IMPORT_BASELINE },
      ],
      "no-restricted-imports": [
        "error",
        { paths: workerRestrictedImportPaths, patterns: workerRestrictedImportPatterns },
      ],
    },
  },
  {
    files: ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    plugins: { pharos: pharosBoundaryPlugin },
    rules: {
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
    plugins: { pharos: pharosBoundaryPlugin },
    rules: { "pharos/no-local-helper-copies": "error" },
  },
  {
    // Fix-cause static guard G1 (#2305, ADR-28/29): reject new fail-open reads,
    // silent JSON defaults, formatter zero-coercion, semantic placeholders, and
    // Workers-unsupported redirect:"error". Pre-existing HEAD sites live in the
    // shrink-only baseline ratchet (.ci/static-guard-baselines.json).
    files: ["worker/src/**/*.{ts,tsx}", "shared/lib/**/*.{ts,tsx}"],
    ignores: [
      "**/__tests__/**", "**/*.{test,spec}.{ts,tsx}",
      "**/test-helpers/**", "**/test-utils/**", "**/fixtures/**", "**/__mocks__/**",
      "**/*test-support.*",
    ],
    plugins: { pharos: pharosBoundaryPlugin },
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
    plugins: { pharos: pharosBoundaryPlugin },
    settings: { pharosStaticGuardBaselineDigest: getStaticGuardBaselineDigest(repoRoot) },
    rules: { "pharos/no-fail-open-reads": ["error", { scope: "frontend" }] },
  },
  {
    // Worker tests additionally sign fixtures with throwaway private keys.
    // viem/accounts is pure signing and never reaches the deployed bundle.
    files: ["worker/src/**/__tests__/**/*.{ts,tsx}"],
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
    files: ["{functions,shared,src,scripts}/**/*.{ts,tsx}", "worker/src/**/*.{ts,tsx}"],
    plugins: { pharos: pharosBoundaryPlugin },
    rules: { "pharos/shared-types-imports": "error" },
  },
  {
    files: [...NON_WORKER_SOURCE_GLOBS, "worker/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    plugins: { pharos: pharosBoundaryPlugin },
    rules: { "pharos/contracts-imports": "error" },
  },
  {
    files: NON_WORKER_SOURCE_GLOBS,
    ignores: FRONTEND_TO_WORKER_WAIVED_FILES,
    plugins: { pharos: pharosBoundaryPlugin },
    rules: {
      "pharos/frontend-dynamic-import-boundaries": "error",
      "no-restricted-imports": ["error", { patterns: frontendToWorkerRestrictedImportPatterns }],
    },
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
    plugins: { pharos: pharosBoundaryPlugin },
    rules: {
      "pharos/require-shared-alias": "error",
    },
  },
  {
    // Type-scale guardrail (docs/design-tokens.md#type-scale): no grandfathered
    // call sites; src/lib class-string constants are covered too.
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}", "src/lib/**/*.{ts,tsx}"],
    // Editorial carve-outs keep their bespoke type registers (SWEEP.md §4).
    ignores: editorialDesignIgnores("textRadius"),
    plugins: { pharos: pharosBoundaryPlugin },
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
    plugins: { pharos: pharosBoundaryPlugin },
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
    plugins: { pharos: pharosBoundaryPlugin },
    rules: {
      "pharos/no-raw-palette-colour": "error",
    },
  },
  {
    // WCAG foreground contrast guardrail: bare text-frost-blue fails AA on
    // light surfaces (1.96:1). Use text-brand-accent-text or qualify with dark:.
    files: ["src/**/*.{ts,tsx}", "shared/**/*.{ts,tsx}"],
    ignores: DESIGN_TEST_IGNORES,
    plugins: { pharos: pharosBoundaryPlugin },
    rules: {
      "pharos/no-bare-frost-blue-text": "error",
    },
  },
  {
    files: ["shared/lib/**/*.ts"],
    ignores: ["shared/lib/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@shared/*"],
              message: "Within shared/lib/, use relative imports (./file) instead of @shared/* aliases.",
            },
            ...frontendToWorkerRestrictedImportPatterns,
          ],
        },
      ],
    },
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
    files: ["src/**/*.{ts,tsx}", "shared/**/*.{ts,tsx}", "worker/**/*.{ts,tsx}", "functions/**/*.{ts,tsx}"],
    ignores: [
      "shared/lib/api-endpoints/**",
      "scripts/**",
      "**/__tests__/**",
      "**/*.test.{ts,tsx}",
      "**/*.spec.{ts,tsx}",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...apiPathRestrictedSyntax],
    },
  },
  {
    // ESLint flat config replaces duplicate rule keys for overlapping files.
    // Re-apply both selector sets for layouts so the broad /api/ literal guard
    // does not disable the site-wide layout script security guard above.
    files: ["src/app/**/layout.{ts,tsx}"],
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
    files: ["worker/src/cron/reserve-adapters/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...apiPathRestrictedSyntax,
        ...[
          "CallExpression[callee.object.name='Promise'][callee.property.name='all'] > CallExpression.arguments[callee.property.name='map']",
          "CallExpression[callee.object.name='Promise'][callee.property.name='all'] > ArrayExpression > SpreadElement > CallExpression[callee.property.name='map']",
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
    // without re-pricing it. Kept last because flat config replaces the
    // no-restricted-imports/no-restricted-syntax options of every earlier block
    // that matches the same files, so this must re-apply the shared/lib import
    // ban and the /api/ literal selectors it would otherwise drop.
    files: [
      "shared/lib/safety-score-v9/score.ts",
      "shared/lib/safety-score-v9/formula.ts",
      "shared/lib/safety-score-v9/evaluate-set.ts",
      "shared/lib/safety-score-v9/dependencies.ts",
      "shared/lib/safety-score-v9/control.ts",
      "shared/lib/safety-score-v9/evaluate-asset.ts",
      "shared/lib/safety-score-v9/backing.ts",
      "shared/lib/safety-score-v9/exit.ts",
      "shared/lib/safety-score-v9/control-mint-grade.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@shared/*"],
              message: "Within shared/lib/, use relative imports (./file) instead of @shared/* aliases.",
            },
            ...frontendToWorkerRestrictedImportPatterns,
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
]);

export default eslintConfig;
