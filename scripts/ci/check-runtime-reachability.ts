#!/usr/bin/env node

import { reportViolations, type GuardViolation } from "../lib/report-violations.mts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { argv as processArgv } from "node:process";
import { build, type Metafile, type Plugin } from "esbuild";
import ts from "typescript";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { findMissingBootstrapArtifacts, formatMissingArtifactsError } from "../lib/missing-artifact-preflight.mts";
import {
  getRuntimeReachabilityPolicy,
  RUNTIME_REACHABILITY_POLICIES,
  type EntrypointSelector,
  type ForbiddenSelector,
  type RuntimeReachabilityPolicy,
} from "../lib/runtime-reachability-policies.mts";
import { collectSourceFilesUnderRoots } from "../lib/source-files.mts";
import { parseSourceFile } from "../lib/ts-ast.mts";
import { resolveLocalPackageImport } from "../lib/package-imports.mts";
import { parseAssignments, unquote } from "../lib/wrangler-toml.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const EXCLUDED_DIRS = new Set(["node_modules", ".next", "out", "coverage", "__tests__"]);
const DOM_ONLY_GLOBALS = new Set([
  "document",
  "window",
  "navigator",
  "localStorage",
  "sessionStorage",
  "HTMLElement",
  "DOMParser",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "matchMedia",
  "getComputedStyle",
  "customElements",
  "history",
  "screen",
  "alert",
  "confirm",
  "prompt",
]);

export interface ReachabilityViolation {
  entrypoint: string;
  forbidden: string;
  kind: "reachable" | "direct-import";
}

export interface RuntimeReachabilityResult {
  configurationErrors: string[];
  entrypointCount: number;
  policyId: string;
  violations: ReachabilityViolation[];
}

function toRepoPath(root: string, path: string): string {
  const absolute = resolve(root, path);
  return relative(root, absolute).replaceAll("\\", "/");
}

function isProductionSourceFile(path: string): boolean {
  return !path.endsWith(".test.ts") && !path.endsWith(".test.tsx");
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}


function hasUseClientDirective(path: string): boolean {
  const { sourceFile } = parseSourceFile(path);
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === "use client") return true;
  }
  return false;
}

function resolveRelativeModule(root: string, fromFile: string, specifier: string): string | null {
  const base = resolve(root, dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return toRepoPath(root, candidate);
  }
  for (const extension of [".ts", ".tsx", ".js", ".jsx"]) {
    const candidate = resolve(base, `index${extension}`);
    if (existsSync(candidate) && statSync(candidate).isFile()) return toRepoPath(root, candidate);
  }
  return null;
}

function scheduledLoaderEntrypoints(root: string, sourcePath: string, errors: string[]): string[] {
  const absolutePath = resolve(root, sourcePath);
  const { sourceFile } = parseSourceFile(absolutePath);
  const entrypoints = new Set<string>();
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      const specifier = argument && ts.isStringLiteralLike(argument) ? argument.text : null;
      const resolved = specifier && resolveRelativeModule(root, sourcePath, specifier);
      if (resolved) entrypoints.add(resolved);
      else errors.push(`Unresolved scheduled loader in ${sourcePath}: ${specifier ?? node.getText(sourceFile)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return [...entrypoints].sort();
}


function resolveEntrypoints(
  root: string,
  selector: EntrypointSelector,
): { configurationErrors: string[]; entrypoints: string[] } {
  if (selector.kind === "paths") {
    const entrypoints = selector.paths.map((path) => toRepoPath(root, path));
    const configurationErrors = entrypoints
      .filter((path) => !isFile(resolve(root, path)))
      .map((path) => `Configured entrypoint source is missing: ${path}`);
    if (entrypoints.length === 0) configurationErrors.push("Configured entrypoint list is empty");
    return { configurationErrors, entrypoints: entrypoints.filter((path) => isFile(resolve(root, path))) };
  }
  if (selector.kind === "scheduled-loaders") {
    const source = toRepoPath(root, selector.source);
    const sources = [source, ...selector.loaderSources.map((path) => toRepoPath(root, path))];
    const configurationErrors = sources.filter((path) => !isFile(resolve(root, path)))
      .map((path) => `Configured scheduled loader source is missing: ${path}`);
    const entrypoints = sources.filter((path) => isFile(resolve(root, path)));
    for (const loaderSource of selector.loaderSources) {
      const normalized = toRepoPath(root, loaderSource);
      if (!isFile(resolve(root, normalized))) continue;
      const loaders = scheduledLoaderEntrypoints(root, normalized, configurationErrors);
      if (loaders.length === 0) {
        configurationErrors.push(`Configured scheduled loader source has no dynamic-import entrypoints: ${normalized}`);
      }
      entrypoints.push(...loaders);
    }
    return { configurationErrors, entrypoints: [...new Set(entrypoints)] };
  }
  const rootPath = resolve(root, selector.root);
  if (!existsSync(rootPath) || !statSync(rootPath).isDirectory()) {
    return {
      configurationErrors: [`Configured entrypoint root is missing: ${toRepoPath(root, selector.root)}`],
      entrypoints: [],
    };
  }
  const files = collectSourceFilesUnderRoots([selector.root], root, {
    extensions: SOURCE_EXTENSIONS,
    excludedDirs: EXCLUDED_DIRS,
  }).filter(isProductionSourceFile);
  const entrypoints = selector.kind === "source-files"
    ? files
    : files.filter((path) => hasUseClientDirective(resolve(root, path)));
  return {
    configurationErrors: entrypoints.length === 0
      ? [`Configured entrypoint root resolved no entrypoints: ${toRepoPath(root, selector.root)}`]
      : [],
    entrypoints,
  };
}

function importsReactOrUsesDomGlobal(path: string): boolean {
  const { sourceFile } = parseSourceFile(path);
  const declaredNames = new Set<string>();
  function recordBindingName(name: ts.BindingName): void {
    if (ts.isIdentifier(name)) {
      declaredNames.add(name.text);
      return;
    }
    for (const element of name.elements) {
      if (!ts.isOmittedExpression(element)) recordBindingName(element.name);
    }
  }
  function collectDeclarations(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) recordBindingName(node.name);
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) declaredNames.add(node.name.text);
    if (ts.isImportClause(node) && node.name) declaredNames.add(node.name.text);
    if (ts.isImportSpecifier(node)) declaredNames.add(node.name.text);
    if (ts.isNamespaceImport(node)) declaredNames.add(node.name.text);
    ts.forEachChild(node, collectDeclarations);
  }
  collectDeclarations(sourceFile);

  let forbidden = false;
  function visit(node: ts.Node): void {
    if (forbidden) return;
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text === "react" ||
        node.moduleSpecifier.text.startsWith("react/") ||
        node.moduleSpecifier.text === "react-dom" ||
        node.moduleSpecifier.text.startsWith("react-dom/"))
    ) {
      forbidden = true;
      return;
    }
    if (
      ts.isIdentifier(node) &&
      (DOM_ONLY_GLOBALS.has(node.text) || /^HTML[A-Za-z]*Element$/.test(node.text)) &&
      !declaredNames.has(node.text)
    ) {
      const parent = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)) &&
          parent.name === node);
      const isDeclaration =
        (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)) &&
        parent.name === node;
      if (!isPropertyName && !isDeclaration) forbidden = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return forbidden;
}

interface ResolvedForbidden {
  allowedImporters: readonly { prefix: string; importers: Set<string> }[];
  paths: Set<string>;
  prefixes: string[];
}

function resolveForbidden(root: string, selector: ForbiddenSelector): ResolvedForbidden {
  if (selector.kind === "prefixes") return { allowedImporters: [], paths: new Set(), prefixes: [...selector.prefixes] };
  if (selector.kind === "paths") {
    return {
      allowedImporters: (selector.allowedImporters ?? []).map((rule) => ({
        prefix: rule.prefix,
        importers: new Set(rule.importers.map((path) => toRepoPath(root, path))),
      })),
      paths: new Set(selector.paths.map((path) => toRepoPath(root, path))),
      prefixes: [...(selector.prefixes ?? [])],
    };
  }
  const paths = collectSourceFilesUnderRoots([selector.root], root, {
    extensions: SOURCE_EXTENSIONS,
    excludedDirs: EXCLUDED_DIRS,
  })
    .filter(isProductionSourceFile)
    .filter((path) => importsReactOrUsesDomGlobal(resolve(root, path)));
  return { allowedImporters: [], paths: new Set(paths), prefixes: [] };
}

/** `#` keys of the Worker Wrangler `[alias]` tables, which replace package.json imports in Worker bundles. */
function loadWorkerPrivateAliases(root: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const config of ["worker/wrangler.toml", "worker/wrangler.heavy.toml"]) {
    const configPath = resolve(root, config);
    if (!existsSync(configPath)) continue;
    for (const assignment of parseAssignments(readFileSync(configPath, "utf8"))) {
      if (assignment.section !== "alias" || !assignment.key.startsWith("#")) continue;
      const value = unquote(assignment.value);
      if (!value?.startsWith("./")) throw new Error(`Unable to resolve local Wrangler alias ${assignment.key}`);
      const target = resolve(dirname(configPath), value);
      if (aliases.has(assignment.key) && aliases.get(assignment.key) !== target) {
        throw new Error(`Worker Wrangler configs disagree on alias ${assignment.key}`);
      }
      aliases.set(assignment.key, target);
    }
  }
  return aliases;
}

function externalPackagesPlugin(root: string, policy: RuntimeReachabilityPolicy): Plugin {
  const workerAliases = policy.runtime === "worker" ? loadWorkerPrivateAliases(root) : new Map<string, string>();
  return {
    name: "external-packages",
    setup(buildContext) {
      buildContext.onResolve({ filter: /.*/ }, (args) => {
        if (policy.staticImportsOnly && args.kind === "dynamic-import") {
          return { path: args.path, external: true };
        }
        // Package-private `#` aliases resolve to the module the checked runtime
        // bundles (the Wrangler alias for Worker roles, package.json imports
        // otherwise) and fail closed; declared workspace exports traverse source.
        // CSS `url(#fragment)` tokens are not module specifiers.
        if (args.path.startsWith("#") && args.kind !== "url-token") {
          const target = workerAliases.get(args.path) ?? resolveLocalPackageImport(args.path, root);
          if (!target) throw new Error(`Unresolved package-private import ${args.path}`);
          return { path: target };
        }
        const localPackage = args.path.startsWith("#") ? null : resolveLocalPackageImport(args.path, root);
        if (localPackage) return { path: localPackage };
        if (
          args.path.startsWith(".") ||
          args.path.startsWith("/") ||
          args.path.startsWith("@shared/") ||
          args.path.startsWith("@/")
        ) {
          return undefined;
        }
        return { path: args.path, external: true };
      });
    },
  };
}

interface ReachabilityGraph {
  importersByInput: Map<string, Set<string>>;
  inputsByEntrypoint: Map<string, Set<string>>;
}

function buildReachabilityGraph(root: string, metafile: Metafile): ReachabilityGraph {
  const inputsByEntrypoint = new Map<string, Set<string>>();
  for (const output of Object.values(metafile.outputs)) {
    if (!output.entryPoint) continue;
    const entrypoint = toRepoPath(root, output.entryPoint);
    const inputs = inputsByEntrypoint.get(entrypoint) ?? new Set<string>();
    for (const input of Object.keys(output.inputs)) inputs.add(toRepoPath(root, input));
    inputsByEntrypoint.set(entrypoint, inputs);
  }

  const importersByInput = new Map<string, Set<string>>();
  for (const [importer, input] of Object.entries(metafile.inputs)) {
    for (const imported of input.imports) {
      if (imported.external) continue;
      const importedPath = toRepoPath(root, imported.path);
      const importers = importersByInput.get(importedPath) ?? new Set<string>();
      importers.add(toRepoPath(root, importer));
      importersByInput.set(importedPath, importers);
    }
  }
  return { importersByInput, inputsByEntrypoint };
}


async function buildReachability(root: string, entrypoints: string[], policy: RuntimeReachabilityPolicy): Promise<ReachabilityGraph> {
  if (entrypoints.length === 0) return { importersByInput: new Map(), inputsByEntrypoint: new Map() };
  const tsconfig = existsSync(resolve(root, "tsconfig.json")) ? "tsconfig.json" : undefined;
  const alias: Record<string, string> = { "@": resolve(root, "src"), "@shared": resolve(root, "shared") };
  const result = await build({
    absWorkingDir: root,
    alias,
    bundle: true,
    entryPoints: entrypoints,
    format: "esm",
    loader: { ".ttf": "file", ".wasm": "file" },
    logLevel: "silent",
    metafile: true,
    outdir: "runtime-reachability-out",
    platform: "neutral",
    plugins: [externalPackagesPlugin(root, policy)],
    tsconfig,
    write: false,
  });
  return buildReachabilityGraph(root, result.metafile);
}

function isForbidden(
  path: string,
  forbidden: ResolvedForbidden,
  importersByInput: Map<string, Set<string>>,
  reachableInputs: Set<string>,
): boolean {
  if (!forbidden.paths.has(path) && !forbidden.prefixes.some((prefix) => path.startsWith(prefix))) return false;
  const allowance = forbidden.allowedImporters.find((rule) => path.startsWith(rule.prefix));
  if (!allowance) return true;
  const importers = importersByInput.get(path);
  if (importers && importers.size > 0) {
    return [...importers].some((importer) => !allowance.importers.has(importer) && reachableInputs.has(importer));
  }
  return ![...allowance.importers].some((importer) => reachableInputs.has(importer));
}

export async function checkRuntimeReachabilityPolicy(
  policy: RuntimeReachabilityPolicy,
  root = REPO_ROOT,
): Promise<RuntimeReachabilityResult> {
  const resolved = resolveEntrypoints(root, policy.entrypoints);
  const { configurationErrors, entrypoints } = resolved;
  const forbidden = resolveForbidden(root, policy.forbidden);
  const graph = await buildReachability(root, entrypoints, policy);
  const violations: ReachabilityViolation[] = [];

  for (const entrypoint of entrypoints) {
    const reachableInputs = graph.inputsByEntrypoint.get(entrypoint) ?? new Set<string>();
    for (const input of reachableInputs) {
      if (isForbidden(input, forbidden, graph.importersByInput, reachableInputs)) {
        violations.push({
          entrypoint, forbidden: input, kind: "reachable",
        });
      }
    }
  }


  for (const entrypoint of policy.directImports?.entrypoints ?? []) {
    const absolutePath = resolve(root, entrypoint);
    if (!isFile(absolutePath)) {
      configurationErrors.push(`Configured direct-import source is missing: ${toRepoPath(root, entrypoint)}`);
      continue;
    }
    const { sourceFile } = parseSourceFile(absolutePath);
    const imports = new Set(sourceFile.statements.flatMap((statement) =>
      ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
        ? [statement.moduleSpecifier.text] : [],
    ));
    for (const specifier of policy.directImports?.forbiddenSpecifiers ?? []) {
      if (imports.has(specifier)) {
        violations.push({ entrypoint, forbidden: specifier, kind: "direct-import" });
      }
    }
  }

  violations.sort((left, right) =>
    `${left.entrypoint}\0${left.forbidden}`.localeCompare(`${right.entrypoint}\0${right.forbidden}`),
  );
  return { configurationErrors, entrypointCount: entrypoints.length, policyId: policy.id, violations };
}

export async function runRuntimeReachabilityCli(argv = processArgv.slice(2)): Promise<number> {
  const { values } = parseStrictCliArgs(argv, { options: { json: { type: "boolean" }, policy: { type: "string" } } });
  if (writeCliHelpIfRequested(values, "Usage: tsx scripts/ci/check-runtime-reachability.ts [--policy <id>] [--json]")) return 0;
  const requestedPolicy = typeof values.policy === "string" ? values.policy : null;
  const policies: readonly RuntimeReachabilityPolicy[] = requestedPolicy
    ? [getRuntimeReachabilityPolicy(requestedPolicy)].filter((policy): policy is RuntimeReachabilityPolicy => policy != null)
    : [...RUNTIME_REACHABILITY_POLICIES];
  if (requestedPolicy && policies.length === 0) throw new CliUsageError(`Unknown runtime reachability policy: ${requestedPolicy}`);

  const preflight = findMissingBootstrapArtifacts({ cwd: REPO_ROOT });
  if (!preflight.ok) {
    return reportViolations({
      guard: "runtime-reachability",
      json: values.json === true,
      violations: [{
        rule: "missing-bootstrap-artifacts",
        file: "scripts/ci/check-runtime-reachability.ts",
        message: formatMissingArtifactsError("check:runtime-reachability", preflight),
        fix: `Run \`${preflight.remediation}\``,
      }],
    });
  }

  const violations: GuardViolation[] = [];
  const summaries: string[] = [];
  for (const policy of policies) {
    const result = await checkRuntimeReachabilityPolicy(policy);
    for (const message of result.configurationErrors) {
      violations.push({ rule: policy.id, file: "scripts/ci/check-runtime-reachability.ts", message, fix: policy.remediation });
    }
    for (const { entrypoint, forbidden, kind } of result.violations) {
      const relation = kind === "direct-import" ? "directly imports" : "reaches";
      violations.push({
        rule: policy.id, file: entrypoint, message: `${policy.failureHeading}: ${entrypoint} ${relation} ${forbidden}`,
        fix: policy.remediation,
      });
    }
    const count = policy.directImports?.entrypoints.length;
    const suffix = count == null ? "" : `, ${count} membership modules`;
    summaries.push(`${policy.successLabel}: OK (${result.entrypointCount} entrypoints${suffix})`);
  }
  return reportViolations({
    guard: "runtime-reachability", violations, json: values.json === true,
    summary: violations.length ? undefined : summaries.join("\n"),
  });
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runRuntimeReachabilityCli();
});
