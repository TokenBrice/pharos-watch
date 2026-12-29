#!/usr/bin/env node

import { reportViolations, sourceViolation } from "../lib/report-violations.mts";
import { existsSync, globSync, realpathSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, extname, matchesGlob, relative, resolve } from "node:path";
import ts from "typescript";
import { collectSourceFiles } from "../lib/source-files.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { createSourceChecker, getScriptKind, parseSourceFile } from "../lib/ts-ast.mts";
import { resolveLocalPackageImport } from "../lib/package-imports.mts";
import { HOMEPAGE_COPY_GLOBS, HOMEPAGE_COPY_IGNORES } from "../lib/homepage-copy-policy.mjs";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { findMissingBootstrapArtifacts, formatMissingArtifactsError } from "../lib/missing-artifact-preflight.mts";
import { DECLARATION_FILE_PATTERN, pairedRuntimeAssetForDeclaration } from "../lib/typed-lint-scope.mjs";

const HISTORY_DERIVED_JSON_OUTPUTS: ReadonlySet<string> = new Set(
  (GENERATED_ARTIFACT_REGISTRY as ReadonlyArray<{ requiresGitHistory?: boolean; outputPaths: readonly string[] }>)
    .filter((artifact) => artifact.requiresGitHistory === true)
    .flatMap((artifact) => artifact.outputPaths)
    .filter((path) => path.endsWith(".json")),
);

const ROOT = resolve(import.meta.dirname, "../..");
const ADAPTERS = "worker/src/cron/reserve-adapters/";
const SCRUBBER = "src/lib/api-key-verification-url.ts";
const LIGHT = "src/lib/api-query-domains/stability-light.ts";
/** Definition copy ships in client chunks on most routes: numbers only, no scoring schemas or policy data. */
const DEFINITION_ENTRIES = [
  "src/lib/definitions.ts", "src/lib/glossary.ts", "src/lib/methodology-context.ts",
  "src/components/methodology-hint.tsx", "src/components/term.tsx",
];
const NETWORK_PACKAGES = /^(?:node:)?(?:https?|http2|net|tls|dgram)$|^(?:undici|node-fetch|cross-fetch|axios|openai|@anthropic-ai\/sdk)(?:\/|$)/;
const NETWORK_GLOBALS: Record<string, true> = { fetch: true, XMLHttpRequest: true, WebSocket: true, EventSource: true };
const GLOBAL_OBJECTS: Record<string, true> = { globalThis: true, window: true, self: true, global: true };
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const TELEGRAM_IMPLEMENTATION = /^worker\/src\/(?:telegram\/|cron\/telegram\/)/;
/** The materialization reader must stay on the cheap projection path; the full
 * publication parser is reserved for the publication writer. */
const MATERIALIZATION_READER = "worker/src/lib/report-cards-v9-materialization.ts";
const FULL_PUBLICATION_PARSER = "parseSafetyScoreV9Publication";
/** Warning/notice components the homepage must not render. */
const HOMEPAGE_BANNED_COMPONENTS =
  /^src\/components\/(?:stale-data-banner|query-freshness-notices|query-error-notice|data-health-banner|yield\/yield-data-health|safety-score-v9-status-notice|ops-status-chip|section-error-boundary)\.tsx$/;
/** Reviewed importers reachable from the homepage: importer -> banned targets it may import. */
const HOMEPAGE_REVIEWED_IMPORTS: Readonly<Record<string, ReadonlySet<string>>> = {
  // The homepage wrapper that supplies the neutral crash fallback.
  "src/components/homepage/home-section-error-boundary.tsx": new Set(["src/components/section-error-boundary.tsx"]),
};
const HOMEPAGE_MIN_REACHABLE_MODULES = 100;
/** Keep the registry out of coin checks. Only Sky coins share a second local module. */
const SCENARIO_CHECKS_DIR = "scripts/lib/failure-scenario-checks";
const SKY_CHECKS = new Set(["dai-makerdao.ts", "usds-sky.ts", "susds-sky.ts"].map((name) => `${SCENARIO_CHECKS_DIR}/${name}`));
const SCENARIO_CONTEXT_IMPORTS = ["viem", "@shared/types/failure-scenarios"];
const SCENARIO_REGISTRY_EXPORTS = ["FAILURE_SCENARIO_CHECKS"];

// Exact public entries and importer pairs, derived from production referrers.
// The gate is bidirectional: once an entry module exists, every listed importer
// must still import it directly, so a grant cannot outlive its edge.
const TELEGRAM_PUBLIC_ENTRIES: readonly (readonly [string, readonly string[]])[] = [
  ["worker/src/telegram/admin/admin-telegram-broadcast.ts", [
    "worker/src/routes/admin-routes.ts",
  ]],
  ["worker/src/telegram/mini-app/telegram-mini-app.ts", [
    "worker/src/routes/messaging-routes.ts",
  ]],
  ["worker/src/telegram/ops/telegram-pulse.ts", [
    "worker/src/handlers/scheduled/five-minute-telegram.ts", "worker/src/routes/public-routes.ts",
  ]],
  ["worker/src/telegram/webhook/telegram-webhook.ts", [
    "worker/src/routes/messaging-routes.ts",
  ]],
  ["worker/src/telegram/webhook/telegram-ingress-abuse.ts", [
    "worker/src/handlers/http/request-dispatch.ts",
  ]],
  ["worker/src/telegram/delivery/telegram.ts", [
    "worker/src/cron/cron-sentinel-rules.ts",
    "worker/src/cron/cron-staleness-watchdog.ts", "worker/src/cron/daily-digest.ts",
    "worker/src/cron/dex-exit-route-turnover-watchdog.ts",
    "worker/src/cron/digest-publication-watchdog.ts", "worker/src/cron/digest/publish.ts",
    "worker/src/cron/digest/telegram-transport.ts",
    "worker/src/cron/weekly-recap.ts", "worker/src/lib/runtime-credentials.ts",
  ]],
  ["worker/src/telegram/delivery/delivery-sli.ts", [
    "worker/src/lib/status/telegram-bot-stats.ts",
  ]],
  ["worker/src/telegram/digest/digest-message.ts", [
    "worker/src/cron/digest/publish.ts", "worker/src/cron/digest/wrapper-style-gate.ts",
  ]],
  ["worker/src/telegram/digest/digest-appendices.ts", [
    "worker/src/cron/digest/publish.ts",
    "worker/src/cron/sync-stablecoins/telegram-tracked-additions.ts",
  ]],
  ["worker/src/telegram/digest/digest-outbox.ts", [
    "worker/src/cron/digest/publish.ts", "worker/src/handlers/scheduled/digest-trigger-poll.ts",
  ]],
  ["worker/src/telegram/common/log.ts", [
    "worker/src/handlers/scheduled/five-minute-telegram.ts",
  ]],
  ["worker/src/telegram/delivery/pending-capacity.ts", [
    "worker/src/lib/status/supplements.ts", "worker/src/lib/status/telegram-bot-stats.ts",
  ]],
  ["worker/src/telegram/store/usage-analytics.ts", [
    "worker/src/lib/status/telegram-bot-stats.ts",
  ]],
  ["worker/src/telegram/ops/webhook-registration.ts", [
    "worker/src/handlers/scheduled/five-minute-telegram.ts",
  ]],
  ["worker/src/cron/telegram/dispatch/dispatch-telegram-alerts.ts", [
    "worker/src/handlers/scheduled/five-minute-telegram.ts",
  ]],
  ["worker/src/cron/telegram/maintenance/telegram-degradation-watchdog.ts", [
    "worker/src/handlers/scheduled/five-minute-telegram.ts",
  ]],
  ["worker/src/cron/telegram/maintenance/telegram-inactive-cleanup.ts", [
    "worker/src/handlers/scheduled/daily-0300.ts",
  ]],
  ["worker/src/cron/telegram/maintenance/telegram-retention-cleanup.ts", [
    "worker/src/handlers/scheduled/daily-0300.ts",
  ]],
  ["worker/src/cron/telegram/sources/telegram-alert-snapshots.ts", [
    "worker/src/cron/reserve-post-sync-watchdog.ts",
  ]],
];
const TELEGRAM_PUBLIC_PAIRS: Record<string, true> = {};
for (const [entry, importers] of TELEGRAM_PUBLIC_ENTRIES) {
  for (const importer of importers) {
    TELEGRAM_PUBLIC_PAIRS[`${importer} -> ${entry}`] = true;
  }
}

// Direct authored imports, including types. Same-layer edges must also be acyclic.
// The digest outbox key uses a slash so no `worker/src/telegram/<dir>/` folder can
// collide with it via single-segment directory matching.
const TELEGRAM_LAYERS: Readonly<Record<string, readonly string[]>> = {
  common: [],
  store: ["common"],
  presentation: ["common", "store"],
  delivery: ["common", "store"],
  digest: ["common"],
  "digest/digest-outbox": ["common", "digest", "delivery"],
  ops: ["common", "store", "delivery"],
  "mini-app": ["common", "store"],
  admin: ["common", "store", "delivery"],
  settings: ["common", "store", "presentation", "delivery"],
  commands: ["common", "store", "presentation", "delivery", "settings", "ops"],
  callbacks: ["common", "store", "presentation", "delivery", "settings", "ops"],
  webhook: ["common", "store", "presentation", "delivery", "settings", "ops", "commands", "callbacks"],
  "cron/telegram": ["common", "store", "delivery"],
};
const DIGEST_LAYERS: Readonly<Record<string, readonly string[]>> = {
  editorial: [],
  digest: ["editorial"],
  "daily-digest": ["digest", "editorial"],
  "weekly-recap": ["digest", "editorial"],
};

function telegramLayer(file: string): string | undefined {
  // Only the outbox sends messages. Formatting must not pull in the Bot API.
  if (file === "worker/src/telegram/digest/digest-outbox.ts") return "digest/digest-outbox";
  if (file.startsWith("worker/src/cron/telegram/")) return "cron/telegram";
  return /^worker\/src\/telegram\/([^/]+)\//.exec(file)?.[1]
    ?? (file.startsWith("worker/src/telegram/") ? "(root)" : undefined);
}

function digestLayer(file: string): string | undefined {
  if (file.startsWith("worker/src/cron/digest/editorial/")) return "editorial";
  return /^worker\/src\/cron\/(digest|daily-digest|weekly-recap)(?:\/|\.[cm]?[jt]sx?$)/.exec(file)?.[1];
}

const ARCHITECTURE_RULES = [
  "reserve-network", "frontend-routes", "verification-url", "stability-light", "definitions-light", "telegram-public-surface",
  "materialization-no-full-parser", "homepage-warning-free", "failure-scenario-checks",
  "worker-lib-no-cron", "worker-scripts-no-cron", "telegram-layers", "digest-layers",
] as const;
type Rule = (typeof ARCHITECTURE_RULES)[number];

interface Module {
  dependencies: string[];
  networkSource?: ts.SourceFile;
  errors: string[];
}

function repoPath(root: string, file: string): string {
  return relative(root, file).replaceAll("\\", "/");
}

/** Reject acquiring a network capability, not just calls spelled `fetch(...)`.
 * This covers aliases, destructuring, bracket access and .bind/.call wrappers.
 */
function usesNetwork(source: ts.SourceFile, checker: ts.TypeChecker): boolean {
  let found = false;
  const symbol = (node: ts.Node) => checker.getSymbolAtLocation(node);
  const isGlobalObject = (node: ts.Expression, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isParenthesizedExpression(node)) return isGlobalObject(node.expression, seen);
    if (!ts.isIdentifier(node)) return false;
    const binding = symbol(node);
    if (!binding?.declarations?.length) return GLOBAL_OBJECTS[node.text] === true;
    const declaration = binding.valueDeclaration;
    return !!declaration && ts.isVariableDeclaration(declaration) && !!declaration.initializer
      && isGlobalObject(declaration.initializer, seen);
  };
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && NETWORK_GLOBALS[node.text] === true && !symbol(node)) {
      const parent = node.parent;
      if (!(ts.isPropertyAssignment(parent) && parent.name === node)
        && !(ts.isPropertyAccessExpression(parent) && parent.name === node)
        && !(ts.isPropertyDeclaration(parent) && parent.name === node)
        && !(ts.isMethodDeclaration(parent) && parent.name === node)) found = true;
    }
    if (ts.isPropertyAccessExpression(node) && NETWORK_GLOBALS[node.name.text] === true
      && isGlobalObject(node.expression)) found = true;
    if (ts.isElementAccessExpression(node) && isGlobalObject(node.expression)
      && (!ts.isStringLiteralLike(node.argumentExpression)
        || NETWORK_GLOBALS[node.argumentExpression.text] === true)) found = true;
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)
      && node.initializer && isGlobalObject(node.initializer)) {
      for (const element of node.name.elements) {
        const key = element.propertyName ?? element.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && NETWORK_GLOBALS[key.text] === true) found = true;
        if (element.dotDotDotToken || ts.isComputedPropertyName(key)) found = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

class DependencyGraph {
  private modules = new Map<string, Module>();
  private options: ts.CompilerOptions;
  private cache: ts.ModuleResolutionCache;

  constructor(private root: string) {
    const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
    this.options = ts.parseJsonConfigFileContent(config.config, ts.sys, root).options;
    this.cache = ts.createModuleResolutionCache(root, (file) => file, this.options);
  }

  module(file: string, mode: "authored" | "network" | "runtime" = "runtime"): Module {
    const key = `${mode}:${file}`;
    const authored = mode === "authored";
    const cached = this.modules.get(key);
    if (cached) return cached;
    const result: Module = { dependencies: [], errors: [] };
    this.modules.set(key, result);
    if (file.startsWith("package:")) return result;
    const absolute = resolve(this.root, file);
    if (!existsSync(absolute)) {
      // Git-history-derived JSON projections (`sitemap-dates`, `docs-metadata`,
      // `case-study-content-dates`) are zero-dependency leaf JSON files omitted
      // when Worker/scripts-only PRs skip `bootstrap:generated:history`.
      if (HISTORY_DERIVED_JSON_OUTPUTS.has(file)) return result;
      result.errors.push("missing module");
      return result;
    }
    if (!SOURCE_EXTENSIONS.has(extname(file))) return result;
    if (authored ? pairedRuntimeAssetForDeclaration(file) !== null : DECLARATION_FILE_PATTERN.test(file)) return result;
    // Reachability policies erase types; direct boundary policies inspect
    // authored syntax so type imports cannot bypass the feature's API.
    const original = parseSourceFile(absolute);
    const emitted = authored ? undefined : ts.transpileModule(original.source, {
      fileName: absolute,
      compilerOptions: { ...this.options, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
      reportDiagnostics: true,
    });
    // The parser records syntax errors even when this rule needs no JS emit.
    const parsed = original.sourceFile as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] };
    for (const diagnostic of emitted?.diagnostics ?? parsed.parseDiagnostics) {
      if (diagnostic.category === ts.DiagnosticCategory.Error) {
        result.errors.push(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      }
    }
    const source = emitted
      ? ts.createSourceFile(absolute, emitted.outputText, ts.ScriptTarget.Latest, true, getScriptKind(absolute))
      : original.sourceFile;
    if (mode === "network") result.networkSource = source;
    const add = (specifier: string) => {
      try {
        const local = resolveLocalPackageImport(specifier, this.root);
        if (local) {
          result.dependencies.push(repoPath(this.root, realpathSync(local)));
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`unresolved dependency ${specifier}: ${message}`);
        return;
      }
      const resolved = ts.resolveModuleName(specifier, absolute, this.options, ts.sys, this.cache).resolvedModule;
      if (resolved && !resolved.isExternalLibraryImport && !resolved.resolvedFileName.includes("/node_modules/")) {
        const resolvedRepoPath = repoPath(this.root, realpathSync(resolved.resolvedFileName));
        const pairedRuntimePath = pairedRuntimeAssetForDeclaration(resolvedRepoPath);
        if (pairedRuntimePath) {
          // Value imports of arbitrary-extension assets (e.g. `.json`) must
          // resolve to an existing runtime asset unless explicitly exempted as
          // a git-history-derived leaf; a sibling `.d.<ext>.ts` alone is not enough.
          if (!existsSync(resolve(this.root, pairedRuntimePath)) && !HISTORY_DERIVED_JSON_OUTPUTS.has(pairedRuntimePath)) {
            result.errors.push(`missing runtime asset ${pairedRuntimePath} for ${specifier}`);
          }
          result.dependencies.push(pairedRuntimePath);
          return;
        }
        result.dependencies.push(resolvedRepoPath);
        return;
      }
      // Package imports are resolved, not silently dropped. Their public module
      // identity is the boundary (as in check-runtime-reachability's externals).
      if (resolved || builtinModules.includes(specifier) || builtinModules.includes(specifier.replace(/^node:/, ""))) {
        const packagePath = resolved?.resolvedFileName.split("/node_modules/").at(-1) ?? "";
        const canonical = resolved?.packageId?.name
          ?? (resolved?.resolvedFileName.includes("/node_modules/") ? packagePath.split("/").slice(0, packagePath.startsWith("@") ? 2 : 1).join("/") : undefined);
        result.dependencies.push(`package:${canonical ?? specifier}`);
        return;
      }
      try {
        const resolvedFile = createRequire(absolute).resolve(specifier);
        result.dependencies.push(resolvedFile.includes("/node_modules/")
          ? `package:${specifier}` : repoPath(this.root, realpathSync(resolvedFile)));
      } catch {
        const asset = resolve(dirname(absolute), specifier);
        const historyLeaf = specifier.startsWith("@/")
          ? `src/${specifier.slice(2)}`
          : specifier.startsWith("@shared/")
            ? `shared/${specifier.slice("@shared/".length)}`
            : specifier.startsWith(".")
              ? repoPath(this.root, asset)
              : null;
        if (historyLeaf && HISTORY_DERIVED_JSON_OUTPUTS.has(historyLeaf)) {
          result.dependencies.push(historyLeaf);
        } else if (specifier.startsWith(".") && existsSync(asset) && !SOURCE_EXTENSIONS.has(extname(asset))) {
          result.dependencies.push(repoPath(this.root, realpathSync(asset)));
        } else if (specifier === "server-only") {
          // Provided by the Next.js compiler (next/dist/compiled/server-only); not an installed package.
          result.dependencies.push("package:server-only");
        } else result.errors.push(`unresolved dependency ${specifier}`);
      }
    };
    // ESNext emit can lower import-equals to a generated require alias; retain
    // its resolved edge from the original syntax rather than guessing that name.
    for (const statement of original.sourceFile.statements) {
      if (ts.isImportEqualsDeclaration(statement) && (authored || !statement.isTypeOnly)
        && ts.isExternalModuleReference(statement.moduleReference)
        && statement.moduleReference.expression && ts.isStringLiteralLike(statement.moduleReference.expression)) {
        add(statement.moduleReference.expression.text);
      }
    }
    const isModulePackage = (specifier: string) => specifier === "module" || specifier === "node:module";
    const createRequireNames = new Set<string>();
    const moduleNamespaceNames = new Set<string>();
    const requireLoaderNames = new Set<string>();
    const unwrapExpr = (node: ts.Expression): ts.Expression => {
      let cur = node;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isDirectRequireCall = (node: ts.Node): node is ts.CallExpression => {
      if (!ts.isCallExpression(node)) return false;
      const callee = unwrapExpr(node.expression);
      return ts.isIdentifier(callee) && callee.text === "require";
    };
    const isModuleRequireCall = (node: ts.Node): boolean => {
      const target = ts.isExpression(node) ? unwrapExpr(node) : node;
      return isDirectRequireCall(target) && target.arguments.length > 0
        && ts.isStringLiteralLike(target.arguments[0]) && isModulePackage(target.arguments[0].text);
    };
    const isCreateRequireExpression = (node: ts.Expression): boolean => {
      const cur = unwrapExpr(node);
      if (ts.isIdentifier(cur)) return createRequireNames.has(cur.text);
      if (ts.isPropertyAccessExpression(cur) && cur.name.text === "createRequire") {
        const recv = unwrapExpr(cur.expression);
        return (ts.isIdentifier(recv) && moduleNamespaceNames.has(recv.text))
          || isModuleRequireCall(recv);
      }
      if (ts.isElementAccessExpression(cur) && ts.isStringLiteralLike(cur.argumentExpression)
        && cur.argumentExpression.text === "createRequire") {
        const recv = unwrapExpr(cur.expression);
        return (ts.isIdentifier(recv) && moduleNamespaceNames.has(recv.text))
          || isModuleRequireCall(recv);
      }
      return false;
    };
    const isCreateRequireCall = (node: ts.Node): node is ts.CallExpression => {
      const target = ts.isExpression(node) ? unwrapExpr(node) : node;
      return ts.isCallExpression(target) && isCreateRequireExpression(target.expression);
    };
    const isNonValueName = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (!parent) return false;
      if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent)
        || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent)
        || ts.isSetAccessorDeclaration(parent) || ts.isEnumMember(parent)) && parent.name === node) return true;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
      if (ts.isImportSpecifier(parent) && (parent.propertyName === node || parent.name === node)) return true;
      if (ts.isExportSpecifier(parent)) {
        const isReexport = ts.isNamedExports(parent.parent)
          && ts.isExportDeclaration(parent.parent.parent)
          && parent.parent.parent.moduleSpecifier !== undefined;
        if (isReexport) return true;
        return parent.propertyName !== undefined && parent.name === node;
      }
      if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
      if ((ts.isImportClause(parent) || ts.isNamespaceImport(parent)) && parent.name === node) return true;
      if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isQualifiedName(parent)) return true;
      return false;
    };
    const SAFE_MODULE_PROPERTIES = new Set([
      "builtinModules", "isBuiltin", "syncBuiltinESMExports", "findSourceMap", "SourceMap",
      "enableCompileCache", "flushCompileCache", "getCompileCacheDir",
      "stripTypeScriptTypes", "findPackageJSON", "constants",
    ]);
    const bindingPropertyName = (element: ts.BindingElement): string | undefined => {
      if (element.propertyName) {
        if (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName)) {
          return element.propertyName.text;
        }
        if (ts.isComputedPropertyName(element.propertyName) && ts.isStringLiteralLike(element.propertyName.expression)) {
          return element.propertyName.expression.text;
        }
        return undefined;
      }
      return ts.isIdentifier(element.name) ? element.name.text : undefined;
    };
    const unwrapParensUp = (node: ts.Node): { outer: ts.Node; parent: ts.Node | undefined } => {
      let outer = node;
      while (outer.parent && ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
      return { outer, parent: outer.parent };
    };
    const isExportedVarDecl = (decl: ts.VariableDeclaration): boolean => {
      const stmt = decl.parent?.parent;
      return ts.isVariableStatement(stmt)
        && Boolean(stmt.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
    };
    const isTrackedModuleDestructure = (decl: ts.VariableDeclaration): boolean => {
      if (!ts.isObjectBindingPattern(decl.name)) return false;
      const exported = isExportedVarDecl(decl);
      return decl.name.elements.every((element) => {
        if (element.dotDotDotToken) return false;
        const prop = bindingPropertyName(element);
        if (!prop || !ts.isIdentifier(element.name)) return false;
        if (SAFE_MODULE_PROPERTIES.has(prop)) return true;
        return !exported && (prop === "createRequire" || prop === "Module");
      });
    };
    const isSafeCreateRequireParent = (node: ts.Node): boolean => {
      const { outer, parent } = unwrapParensUp(node);
      if (!parent) return false;
      if (ts.isCallExpression(parent) && parent.expression === outer) return true;
      return ts.isVariableDeclaration(parent) && parent.initializer === outer
        && ts.isIdentifier(parent.name) && !isExportedVarDecl(parent);
    };
    const accessedPropertyName = (node: ts.Node): string | null => {
      const { outer, parent } = unwrapParensUp(node);
      if (!parent) return null;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) return parent.name.text;
      if (ts.isElementAccessExpression(parent) && parent.expression === outer
        && ts.isStringLiteralLike(parent.argumentExpression)) return parent.argumentExpression.text;
      return null;
    };
    const isSafeModuleNamespaceParent = (node: ts.Node): boolean => {
      const prop = accessedPropertyName(node);
      if (prop === "createRequire" || (prop !== null && SAFE_MODULE_PROPERTIES.has(prop))) return true;
      const { outer, parent } = unwrapParensUp(node);
      if (!parent || !ts.isVariableDeclaration(parent) || parent.initializer !== outer) return false;
      if (ts.isIdentifier(parent.name)) return !isExportedVarDecl(parent);
      return isTrackedModuleDestructure(parent);
    };
    const collectRequireLoaders = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)
        && isModulePackage(node.moduleSpecifier.text) && node.importClause) {
        if (node.importClause.name) moduleNamespaceNames.add(node.importClause.name.text);
        const bindings = node.importClause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) moduleNamespaceNames.add(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const exported = element.propertyName?.text ?? element.name.text;
            if (exported === "createRequire") createRequireNames.add(element.name.text);
            if (exported === "Module") moduleNamespaceNames.add(element.name.text);
          }
        }
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapExpr(node.initializer);
        const isModuleSource = isModuleRequireCall(init)
          || (ts.isIdentifier(init) && moduleNamespaceNames.has(init.text));
        if (isModuleSource) {
          if (ts.isIdentifier(node.name)) moduleNamespaceNames.add(node.name.text);
          if (ts.isObjectBindingPattern(node.name)) {
            for (const element of node.name.elements) {
              if (element.dotDotDotToken) continue;
              const prop = bindingPropertyName(element);
              if (prop === "createRequire" && ts.isIdentifier(element.name)) createRequireNames.add(element.name.text);
              if (prop === "Module" && ts.isIdentifier(element.name)) moduleNamespaceNames.add(element.name.text);
            }
          }
        } else if (isCreateRequireExpression(init) && ts.isIdentifier(node.name)) {
          createRequireNames.add(node.name.text);
        } else if (isCreateRequireCall(init) && ts.isIdentifier(node.name)) {
          requireLoaderNames.add(node.name.text);
        }
      }
      ts.forEachChild(node, collectRequireLoaders);
    };
    let prevSize = -1;
    while (createRequireNames.size + moduleNamespaceNames.size + requireLoaderNames.size !== prevSize) {
      prevSize = createRequireNames.size + moduleNamespaceNames.size + requireLoaderNames.size;
      collectRequireLoaders(source);
    }

    const recordDynamicArgument = (argument: ts.Expression | undefined) => {
      if (argument && ts.isStringLiteralLike(argument)) add(argument.text);
      else if (argument && ts.isTemplateExpression(argument) && argument.head.text.startsWith(".")
        && argument.head.text.includes("/")) {
        // Bundlers expand relative template imports to every matching file.
        // Do the same; an unconstrained import(expr) remains a closed failure.
        const prefix = argument.head.text;
        const directory = resolve(dirname(absolute), prefix.slice(0, prefix.lastIndexOf("/") + 1));
        const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(`^${escape(prefix)}${argument.templateSpans.map((span) => `.*${escape(span.literal.text)}`).join("")}$`);
        const matches = existsSync(directory) ? collectSourceFiles(directory).filter((file) => {
          const specifier = repoPath(dirname(absolute), file);
          return pattern.test(specifier.startsWith(".") ? specifier : `./${specifier}`);
        }) : [];
        if (!matches.length) result.errors.push("unresolved template dependency");
        for (const match of matches) result.dependencies.push(repoPath(this.root, realpathSync(match)));
      } else result.errors.push("non-literal executable dependency");
    };

    const visit = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
        && ts.isStringLiteralLike(node.moduleSpecifier)) add(node.moduleSpecifier.text);
      if (authored && ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
        && ts.isStringLiteralLike(node.argument.literal)) add(node.argument.literal.text);
      if (ts.isIdentifier(node) && !isNonValueName(node)) {
        const { outer, parent } = unwrapParensUp(node);
        const isCallCallee = Boolean(parent && ts.isCallExpression(parent) && parent.expression === outer);
        const isDeclName = (ts.isVariableDeclaration(node.parent) || ts.isBindingElement(node.parent)) && node.parent.name === node;
        if (node.text === "require" && !isCallCallee && !isDeclName) {
          result.errors.push("non-literal executable dependency (escaped require)");
        } else if (requireLoaderNames.has(node.text) && !isCallCallee && !isDeclName) {
          result.errors.push("non-literal executable dependency (escaped require)");
        } else if (createRequireNames.has(node.text) && !isDeclName && !isSafeCreateRequireParent(node)) {
          result.errors.push("non-literal executable dependency (escaped createRequire)");
        } else if (moduleNamespaceNames.has(node.text) && !isDeclName && !isSafeModuleNamespaceParent(node)) {
          result.errors.push("non-literal executable dependency (escaped createRequire)");
        }
      }
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        && isCreateRequireExpression(node) && !isSafeCreateRequireParent(node)) {
        result.errors.push("non-literal executable dependency (escaped createRequire)");
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);
        if (callee.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(callee) && (callee.text === "require" || requireLoaderNames.has(callee.text)))
          || isCreateRequireCall(callee)) {
          recordDynamicArgument(node.arguments[0]);
          if (isModuleRequireCall(node) && !isSafeModuleNamespaceParent(node)) {
            result.errors.push("non-literal executable dependency (escaped createRequire)");
          }
        } else if (isCreateRequireExpression(callee)
          && !(ts.isVariableDeclaration(unwrapParensUp(node).parent!) && (unwrapParensUp(node).parent as ts.VariableDeclaration).initializer === unwrapParensUp(node).outer
            && ts.isIdentifier((unwrapParensUp(node).parent as ts.VariableDeclaration).name)
            && !isExportedVarDecl(unwrapParensUp(node).parent as ts.VariableDeclaration))
          && !(ts.isCallExpression(unwrapParensUp(node).parent!) && (unwrapParensUp(node).parent as ts.CallExpression).expression === unwrapParensUp(node).outer)) {
          result.errors.push("non-literal executable dependency (escaped createRequire)");
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return result;
  }
}

/** One gate with independently selectable policies for synthetic graph tests. */
export function checkArchitectureBoundaries(root = ROOT, rules: readonly Rule[] = ARCHITECTURE_RULES): string[] {
  // Entries and resolved dependencies use real paths; the root must share
  // their identity (for example macOS /var is a symlink to /private/var).
  root = realpathSync(resolve(root));
  const graph = new DependencyGraph(root);
  const violations = new Set<string>();
  const sources = (directory: string, includeDeclarations = false) => existsSync(resolve(root, directory))
    ? collectSourceFiles(resolve(root, directory), { extensions: SOURCE_EXTENSIONS })
      .filter((file) => !/\.(?:test|spec|test-support)\.[cm]?[jt]sx?$/.test(file)
        && (includeDeclarations ? pairedRuntimeAssetForDeclaration(file) === null : !DECLARATION_FILE_PATTERN.test(file)))
      .map((file) => repoPath(root, realpathSync(file)))
    : [];
  const walk = (rule: Rule, entries: string[], forbidden: (file: string) => boolean,
    gateways = new Set<string>()) => {
    const network = rule === "reserve-network";
    if (entries.length === 0) violations.add(`${rule}: no entrypoints`);
    const visited = new Set<string>();
    const candidates = new Map<ts.SourceFile, string[]>();
    const visit = (file: string, chain: string[]) => {
      const path = [...chain, file];
      if (forbidden(file)) violations.add(`${rule}: ${path.join(" -> ")}: forbidden dependency`);
      if (gateways.has(file) || visited.has(file)) return;
      visited.add(file);
      const resolved = graph.module(file, network ? "network" : "runtime");
      for (const error of resolved.errors) violations.add(`${rule}: ${path.join(" -> ")}: ${error}`);
      if (resolved.networkSource) candidates.set(resolved.networkSource, path);
      if (network && NETWORK_PACKAGES.test(file.replace(/^package:/, ""))) {
        violations.add(`${rule}: ${path.join(" -> ")}: network capability`);
      }
      for (const dependency of resolved.dependencies) visit(dependency, path);
    };
    for (const entry of entries) visit(entry, []);
    // Only reserve-network needs symbols. Keep script globals isolated while
    // binding external modules together after discovering the complete closure.
    const modules = [...candidates.keys()].filter(ts.isExternalModule);
    const checker = modules.length ? createSourceChecker(modules, { allowJs: true }) : undefined;
    for (const [source, path] of candidates) {
      const binding = ts.isExternalModule(source) ? checker! : createSourceChecker([source], { allowJs: true });
      if (usesNetwork(source, binding)) violations.add(`${rule}: ${path.join(" -> ")}: network capability`);
    }
    return visited;
  };
  const authoredDependencies = (rule: Rule, file: string) => {
    const resolved = graph.module(file, "authored");
    for (const error of resolved.errors) violations.add(`${rule}: ${file}: ${error}`);
    return resolved.dependencies;
  };

  for (const rule of rules) {
    if (rule === "worker-lib-no-cron" || rule === "worker-scripts-no-cron") {
      const directory = rule === "worker-lib-no-cron" ? "worker/src/lib" : "worker/scripts";
      const entries = sources(directory, true);
      if (entries.length === 0) violations.add(`${rule}: no entrypoints`);
      for (const file of entries) {
        for (const dependency of authoredDependencies(rule, file)) {
          if (dependency.startsWith("worker/src/cron/")) {
            violations.add(`${rule}: ${file} -> ${dependency}: forbidden dependency`);
          }
        }
      }
    } else if (rule === "telegram-layers" || rule === "digest-layers") {
      const telegram = rule === "telegram-layers";
      const entries = telegram
        ? [...sources("worker/src/telegram", true), ...sources("worker/src/cron/telegram", true)]
        : sources("worker/src/cron", true).filter((file) => digestLayer(file) !== undefined);
      if (entries.length === 0) violations.add(`${rule}: no entrypoints`);
      const layers = telegram ? TELEGRAM_LAYERS : DIGEST_LAYERS;
      const layerOf = telegram ? telegramLayer : digestLayer;

      // 1. Collect the full reachable local authored graph once for both
      //    order-independent SCC cycle detection and helper-aware layer checks.
      const adj = new Map<string, string[]>();
      const reverseAdj = new Map<string, string[]>();
      const queue: string[] = [];
      for (const file of entries) {
        const ownLayer = layerOf(file);
        if (ownLayer && !Object.hasOwn(layers, ownLayer)) {
          violations.add(`${rule}: ${file}: unknown layer`);
          continue;
        }
        if (!adj.has(file)) {
          adj.set(file, []);
          queue.push(file);
        }
      }
      for (let cursor = 0; cursor < queue.length; cursor++) {
        const file = queue[cursor]!;
        const deps = authoredDependencies(rule, file).filter((dep) => !dep.startsWith("package:"));
        adj.set(file, deps);
        for (const dep of deps) {
          const incoming = reverseAdj.get(dep);
          if (incoming) incoming.push(file);
          else reverseAdj.set(dep, [file]);
          if (!adj.has(dep)) {
            adj.set(dep, []);
            queue.push(dep);
          }
        }
      }

      // 2. Order-independent Tarjan SCC cycle detection: any SCC with a cycle
      //    that includes at least one layered file is reported regardless of
      //    traversal order or intervening unclassified helpers.
      const indexByNode = new Map<string, number>();
      const lowLinkByNode = new Map<string, number>();
      const onStack = new Set<string>();
      const tarjanStack: string[] = [];
      let nextIndex = 0;
      const strongConnect = (node: string): void => {
        indexByNode.set(node, nextIndex);
        lowLinkByNode.set(node, nextIndex);
        nextIndex++;
        tarjanStack.push(node);
        onStack.add(node);
        for (const dep of adj.get(node) ?? []) {
          if (!indexByNode.has(dep)) {
            strongConnect(dep);
            lowLinkByNode.set(node, Math.min(lowLinkByNode.get(node)!, lowLinkByNode.get(dep)!));
          } else if (onStack.has(dep)) {
            lowLinkByNode.set(node, Math.min(lowLinkByNode.get(node)!, indexByNode.get(dep)!));
          }
        }
        if (lowLinkByNode.get(node) === indexByNode.get(node)) {
          const component: string[] = [];
          while (true) {
            const member = tarjanStack.pop()!;
            onStack.delete(member);
            component.push(member);
            if (member === node) break;
          }
          const hasCycle = component.length > 1 || (adj.get(component[0]!)?.includes(component[0]!) ?? false);
          if (hasCycle && component.some((member) => layerOf(member) !== undefined)) {
            const members = new Set(component);
            const start = component.filter((member) => layerOf(member) !== undefined).sort()[0]!;
            // Reconstruct one deterministic directed cycle path inside the SCC.
            const parent = new Map<string, string>();
            const bfs: string[] = [start];
            let end: string | null = null;
            for (let i = 0; i < bfs.length && !end; i++) {
              const cur = bfs[i]!;
              for (const dep of adj.get(cur) ?? []) {
                if (!members.has(dep)) continue;
                if (dep === start) {
                  end = cur;
                  break;
                }
                if (!parent.has(dep)) {
                  parent.set(dep, cur);
                  bfs.push(dep);
                }
              }
            }
            const cyclePath: string[] = [start];
            if (end) {
              const rev: string[] = [start];
              for (let cur: string | undefined = end; cur && cur !== start; cur = parent.get(cur)) rev.push(cur);
              rev.push(start);
              cyclePath.splice(0, cyclePath.length, ...rev.reverse());
            }
            violations.add(`${rule}: ${cyclePath.join(" -> ")}: dependency cycle`);
          }
        }
      };
      for (const node of [...adj.keys()].sort()) {
        if (!indexByNode.has(node)) strongConnect(node);
      }

      // 3. Reverse-BFS from all worker/src nodes so layer reachability skips
      //    pure shared/** leaf subgraphs in O(1) while still catching any
      //    violation that routes through a non-worker helper back into worker/.
      const reachesWorkerSrc = new Set<string>();
      const workerSeed: string[] = [];
      for (const node of adj.keys()) {
        if (node.startsWith("worker/src/")) {
          reachesWorkerSrc.add(node);
          workerSeed.push(node);
        }
      }
      for (let i = 0; i < workerSeed.length; i++) {
        for (const prev of reverseAdj.get(workerSeed[i]!) ?? []) {
          if (!reachesWorkerSrc.has(prev)) {
            reachesWorkerSrc.add(prev);
            workerSeed.push(prev);
          }
        }
      }

      // 4. Carry origin layer through every unclassified helper (keyed per
      //    originLayer) starting from every reachable classified node (including
      //    excluded helpers/tests reached from production) so indirect upward
      //    imports and helper bypasses cannot hide behind previously visited layers.
      const helperVisited = new Set<string>();
      for (const entry of adj.keys()) {
        const originLayer = layerOf(entry);
        if (!originLayer || !Object.hasOwn(layers, originLayer)) continue;
        const walkQueue: Array<{ node: string; path: string[] }> = [{ node: entry, path: [entry] }];
        for (let i = 0; i < walkQueue.length; i++) {
          const { node, path } = walkQueue[i]!;
          for (const dep of adj.get(node) ?? []) {
            if (telegram && originLayer !== "cron/telegram" && dep.startsWith("worker/src/cron/")) {
              violations.add(`${rule}: ${[...path, dep].join(" -> ")}: forbidden dependency`);
              continue;
            }
            if (!telegram && originLayer === "editorial" && dep.startsWith("worker/src/cron/")
              && digestLayer(dep) !== "editorial") {
              violations.add(`${rule}: ${[...path, dep].join(" -> ")}: forbidden dependency`);
              continue;
            }
            const depLayer = layerOf(dep);
            if (depLayer) {
              if (!Object.hasOwn(layers, depLayer)) {
                violations.add(`${rule}: ${dep}: unknown layer`);
              } else if (depLayer !== originLayer && !layers[originLayer].includes(depLayer)) {
                violations.add(`${rule}: ${[...path, dep].join(" -> ")}: forbidden dependency`);
              }
              continue;
            }
            if (!reachesWorkerSrc.has(dep)) continue;
            const visitKey = `${dep}\0${originLayer}`;
            if (helperVisited.has(visitKey) || path.includes(dep)) continue;
            helperVisited.add(visitKey);
            walkQueue.push({ node: dep, path: [...path, dep] });
          }
        }
      }
    } else if (rule === "reserve-network") {
      // Existing adapters may use the vetted EVM RPC transport as well as the
      // two adapter request helpers. No new wrapper becomes a trusted gateway.
      const gateways = new Set([`${ADAPTERS}request.ts`, `${ADAPTERS}defillama.ts`, "worker/src/lib/evm-rpc.ts"]);
      walk(rule, sources(ADAPTERS).filter((file) => !gateways.has(file)),
        (file) => /^worker\/src\/lib\/fetch-retry\.[cm]?tsx?$/.test(file), gateways);
    } else if (rule === "frontend-routes") {
      walk(rule, ["src/components", "src/hooks", "src/lib"].flatMap((directory) => sources(directory)),
        (file) => file.startsWith("src/app/"));
      for (const directory of ["src/app/learn/case-studies/content", "src/app/learn/mechanisms/content"]) {
        for (const file of sources(directory)) {
          if (file !== `${directory}/index.ts`) violations.add(`${rule}: ${file}: route-owned content registry`);
        }
      }
    } else if (rule === "verification-url") {
      walk(rule, [SCRUBBER], (file) => /^package:zod(?:\/|$)/.test(file)
        || file.startsWith("shared/types/") || file.startsWith("shared/contracts/"));
      const reachable = walk(rule, ["src/components/google-analytics.tsx"], () => false);
      if (!reachable.has(SCRUBBER)) violations.add(`${rule}: google-analytics must reach ${SCRUBBER}`);
    } else if (rule === "stability-light") {
      walk(rule, [LIGHT], (file) => /^package:zod(?:\/|$)/.test(file)
        || /^shared\/types\/stability\.[cm]?tsx?$/.test(file) || file.startsWith("shared/types/stability/"));
    } else if (rule === "definitions-light") {
      walk(rule, DEFINITION_ENTRIES, (file) => /^package:zod(?:\/|$)/.test(file)
        || file.startsWith("shared/data/safety-score-v9/") || /^shared\/types\/(?:safety-score-v9|report-cards-v9)/.test(file));
    } else if (rule === "telegram-public-surface") {
      const entries = sources("worker/src", true).filter((file) => !file.startsWith("worker/src/test-helpers/"));
      if (entries.length === 0) violations.add(`${rule}: no entrypoints`);
      const observed = new Set<string>();
      for (const file of entries) {
        if (TELEGRAM_IMPLEMENTATION.test(file)) continue;
        // This is a direct authored-edge rule, not a transitive ban: legitimate
        // entries may reach implementation details inside either Telegram owner.
        for (const dependency of authoredDependencies(rule, file)) {
          if (!TELEGRAM_IMPLEMENTATION.test(dependency)) continue;
          observed.add(`${file} -> ${dependency}`);
          if (!TELEGRAM_PUBLIC_PAIRS[`${file} -> ${dependency}`]) {
            violations.add(`${rule}: ${file} -> ${dependency}: forbidden dependency`);
          }
        }
      }
      const present = new Set(entries);
      for (const [entry, importers] of TELEGRAM_PUBLIC_ENTRIES) {
        if (!present.has(entry)) continue;
        for (const importer of importers) {
          if (!observed.has(`${importer} -> ${entry}`)) {
            violations.add(`${rule}: ${importer} -> ${entry}: stale public grant`);
          }
        }
      }
    } else if (rule === "materialization-no-full-parser") {
      const absolute = resolve(root, MATERIALIZATION_READER);
      if (!existsSync(absolute)) {
        violations.add(`${rule}: ${MATERIALIZATION_READER}: missing module`);
        continue;
      }
      const { sourceFile } = parseSourceFile(absolute);
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node) && node.text === FULL_PUBLICATION_PARSER) {
          violations.add(`${rule}: ${MATERIALIZATION_READER}: references the full publication parser`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    } else if (rule === "homepage-warning-free") {
      const visited = new Set<string>();
      const visit = (file: string, chain: string[]): void => {
        if (visited.has(file)) return;
        visited.add(file);
        const path = [...chain, file];
        const resolved = graph.module(file);
        for (const error of resolved.errors) violations.add(`${rule}: ${path.join(" -> ")}: ${error}`);
        for (const dependency of resolved.dependencies) {
          const reviewed = HOMEPAGE_REVIEWED_IMPORTS[file];
          if (HOMEPAGE_BANNED_COMPONENTS.test(dependency) && !reviewed?.has(dependency)) {
            violations.add(`${rule}: ${path.join(" -> ")} -> ${dependency}: forbidden dependency`);
          }
          visit(dependency, path);
        }
      };
      // Homepage surfaces mounted outside the page tree (the layout's tape)
      // share the homepage copy policy's file set, so they are entries too.
      const entries = globSync(HOMEPAGE_COPY_GLOBS, { cwd: root })
        .filter((file) => !HOMEPAGE_COPY_IGNORES.some((glob) => matchesGlob(file, glob))).sort();
      for (const entry of new Set(["src/app/page.tsx", ...entries])) visit(entry, []);
      if (visited.size <= HOMEPAGE_MIN_REACHABLE_MODULES) {
        violations.add(
          `${rule}: homepage closure has ${visited.size} modules, expected more than ${HOMEPAGE_MIN_REACHABLE_MODULES}`,
        );
      }
    } else if (rule === "failure-scenario-checks") {
      const files = sources(SCENARIO_CHECKS_DIR);
      const context = `${SCENARIO_CHECKS_DIR}/context.ts`;
      const index = `${SCENARIO_CHECKS_DIR}/index.ts`;
      if (!files.includes(context) || !files.includes(index)) {
        violations.add(`${rule}: ${SCENARIO_CHECKS_DIR}: missing context or registry module`);
      }
      const authored = (file: string) => parseSourceFile(resolve(root, file)).sourceFile;
      const imports = (file: string) => {
        const edges: { specifier: string; typeOnly: boolean }[] = [];
        const visit = (node: ts.Node) => {
          if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
              edges.push({
                specifier: node.moduleSpecifier.text,
                typeOnly: ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly === true : node.isTypeOnly,
              });
            }
          } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
            const arg = node.arguments[0];
            edges.push({ specifier: arg && ts.isStringLiteralLike(arg) ? arg.text : "./<dynamic>", typeOnly: false });
          }
          ts.forEachChild(node, visit);
        };
        visit(authored(file));
        return edges;
      };
      const contextImports = files.includes(context) ? imports(context) : [];
      const contextSpecifiers = contextImports.map((entry) => entry.specifier);
      if (contextSpecifiers.join("\0") !== SCENARIO_CONTEXT_IMPORTS.join("\0")) {
        violations.add(
          `${rule}: ${context}: imports ${contextSpecifiers.join(", ") || "(none)"}, expected ${SCENARIO_CONTEXT_IMPORTS.join(", ")}`,
        );
      }
      if (!contextImports.every((entry) => entry.typeOnly)) {
        violations.add(`${rule}: ${context}: imports must be type-only`);
      }
      for (const file of files) {
        if (file === context || file === index) continue;
        const local = imports(file).map((entry) => entry.specifier)
          .filter((specifier) => specifier.startsWith(".") || specifier.startsWith("@shared/lib/"));
        const allowed = SKY_CHECKS.has(file) ? ["./context", "./sky-helpers"] : ["./context"];
        if (!local.includes("./context") || local.some((specifier) => !allowed.includes(specifier))) {
          violations.add(`${rule}: ${file}: imports ${local.join(", ") || "(no local import)"}; expected only ${allowed.join(", ")}`);
        }
      }
      if (files.includes(index)) {
        const exported = authored(index).statements.flatMap((statement) => {
          if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
            return statement.isTypeOnly ? [] : statement.exportClause.elements.map((element) => element.name.text);
          }
          const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : [];
          if (!modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
          if (ts.isVariableStatement(statement)) {
            return statement.declarationList.declarations.flatMap((declaration) =>
              ts.isIdentifier(declaration.name) ? [declaration.name.text] : []);
          }
          if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
            || ts.isEnumDeclaration(statement)) && statement.name) {
            return [statement.name.text];
          }
          return [];
        });
        if (exported.join("\0") !== SCENARIO_REGISTRY_EXPORTS.join("\0")) {
          violations.add(
            `${rule}: ${index}: exports ${exported.join(", ") || "(none)"}, expected ${SCENARIO_REGISTRY_EXPORTS.join(", ")}`,
          );
        }
      }
    }
  }
  return [...violations].sort();
}

const USAGE = "Usage: npm run check:architecture-boundaries -- [--json]";
runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const preflight = findMissingBootstrapArtifacts();
  if (!preflight.ok) {
    process.exitCode = reportViolations({
      guard: "architecture-boundaries",
      json: values.json === true,
      violations: [{
        rule: "missing-bootstrap-artifacts",
        file: "scripts/ci/check-architecture-boundaries.ts",
        message: formatMissingArtifactsError("check:architecture-boundaries", preflight),
        fix: `Run \`${preflight.remediation}\``,
      }],
    });
    return;
  }
  const violations = checkArchitectureBoundaries().map((issue) => {
    const [rule, ...parts] = issue.split(": ");
    return sourceViolation(rule, parts.join(": "), "scripts/ci/check-architecture-boundaries.ts");
  });
  process.exitCode = reportViolations({
    guard: "architecture-boundaries", violations, json: values.json === true,
    summary: violations.length ? undefined : `Architecture boundaries: OK (${ARCHITECTURE_RULES.length} policies)`,
  });
}, { label: "check:architecture-boundaries", usage: USAGE });
