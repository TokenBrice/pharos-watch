#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname, posix, resolve } from "node:path";
import ts from "typescript";
import { compareCodeUnits } from "@shared/lib/compare";
import { CLI_ARGV_EXEMPTION_CATEGORIES, CLI_ARGV_POLICY } from "../lib/cli-argv-policy.mjs";
import { reportViolations } from "../lib/report-violations.mts";
import { scriptCatalogErrors } from "../lib/script-catalog-manifest.mjs";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { getScriptKind } from "../lib/ts-ast.mts";

// Lower this ceiling whenever exemptions graduate to strict parsing.
export const MAX_CLI_ARGV_EXEMPTIONS = 56;

const SOURCE_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);

interface CliPolicyPathEntry {
  path?: unknown;
  parserPath?: unknown;
  category?: unknown;
  reason?: unknown;
}

interface CliArgsPolicy {
  parserOverrides?: readonly CliPolicyPathEntry[];
  exemptions?: readonly CliPolicyPathEntry[];
}

type SourceReader = (path: string) => string;

function normalizeRepoPath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function sourceUsesProcessArgv(source: string, path = "source.ts"): boolean {
  // Parse escaped spellings as well as the global and imported process forms.
  if (!source.includes("process") && !source.includes("parseArgs") && !/\\u(?:[0-9a-f]{4}|\{[0-9a-f]{1,6}\})/i.test(source)) return false;
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, getScriptKind(path));
  const parsers = new Set(["parseArgs"]);
  const processNames = new Set(["process"]);
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (["node:util", "util"].includes(statement.moduleSpecifier.text) && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const binding of clause.namedBindings.elements) {
        if (!binding.isTypeOnly && binding.propertyName?.text === "parseArgs") parsers.add(binding.name.text);
      }
    }
    if (!["node:process", "process"].includes(statement.moduleSpecifier.text)) continue;
    if (clause.name) processNames.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      processNames.add(bindings.name.text);
      continue;
    }
    for (const binding of bindings.elements) {
      if (binding.isTypeOnly) continue;
      const imported = (binding.propertyName ?? binding.name).text;
      if (imported === "argv") return true;
      if (imported === "default") processNames.add(binding.name.text);
    }
  }

  function isProcess(node: ts.Expression): boolean {
    if (ts.isIdentifier(node)) return processNames.has(node.text);
    if (ts.isCallExpression(node)) {
      const [module] = node.arguments;
      return ts.isIdentifier(node.expression) && node.expression.text === "require" && !!module
        && ts.isStringLiteralLike(module) && ["process", "node:process"].includes(module.text);
    }
    return (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && ts.isIdentifier(node.expression) && node.expression.text === "globalThis"
      && (ts.isPropertyAccessExpression(node) ? node.name.text === "process"
        : ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "process");
  }

  let found = false;
  function visit(node: ts.Node): void {
    if (found) return;
    // Node's parseArgs defaults to process.argv unless args is supplied.
    if (ts.isCallExpression(node) && (ts.isIdentifier(node.expression) ? parsers.has(node.expression.text)
      : ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "parseArgs")) {
      const options = node.arguments[0];
      if (!options || (ts.isObjectLiteralExpression(options) && !options.properties.some(({ name }) =>
        name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "args"))) found = true;
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && isProcess(node.expression)) {
      found = ts.isPropertyAccessExpression(node)
        ? node.name.text === "argv"
        : ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "argv";
    }
    if (ts.isVariableDeclaration(node) && node.initializer && isProcess(node.initializer) && ts.isIdentifier(node.name)) {
      processNames.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && isProcess(node.initializer) && ts.isObjectBindingPattern(node.name)) {
      found = node.name.elements.some(({ propertyName, name }) => {
        const key = propertyName ?? name;
        return (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "argv";
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return found;
}

function isCanonicalRepoPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path === normalizeRepoPath(path) &&
    !path.startsWith("/") &&
    posix.normalize(path) === path &&
    !path.startsWith("../")
  );
}

// Recognize both direct and forwarded help flags. A bare read or a help
// printer that falls through to the action is not a guard.
function guardsHelp(node: ts.IfStatement): boolean {
  let test = node.expression;
  if (ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    && test.right.kind === ts.SyntaxKind.TrueKeyword) test = test.left;
  const helper = ts.isCallExpression(test) && ts.isIdentifier(test.expression)
    && test.expression.text === "writeCliHelpIfRequested";
  if (!helper && !(ts.isPropertyAccessExpression(test) && test.name.text === "help")) return false;

  const last = ts.isBlock(node.thenStatement) ? node.thenStatement.statements.at(-1) : node.thenStatement;
  if (!last) return false;
  if (ts.isReturnStatement(last)) {
    const value = last.expression;
    // Some parsers return a help result to the caller for rendering.
    if (!value || value.kind === ts.SyntaxKind.NullKeyword || ts.isObjectLiteralExpression(value)) return true;
    if (ts.isNumericLiteral(value)) return value.text === "0";
  } else if (!ts.isExpressionStatement(last)) return false;
  const call = last.expression;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false;
  const { expression: receiver, name } = call.expression;
  if (!ts.isIdentifier(receiver)) return false;
  if (receiver.text === "console" && name.text === "log") return ts.isReturnStatement(last) || !!node.elseStatement;
  return receiver.text === "process" && name.text === "exit" && call.arguments.length === 1
    && ts.isNumericLiteral(call.arguments[0]) && call.arguments[0].text === "0";
}

function inspectParserSource(source: string, path: string) {
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, getScriptKind(path));
  const imports = new Set<string>();
  let importsWrapper = false;
  let callsParser = false;
  let handlesHelp = false;
  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(node) && !node.isTypeOnly)
    ) {
      const specifier = node.moduleSpecifier;
      if (specifier && ts.isStringLiteralLike(specifier)) {
        if (specifier.text.startsWith(".")) imports.add(specifier.text);
        if (ts.isImportDeclaration(node) && importCandidates(path, specifier.text).includes("scripts/lib/cli-args.mjs")) {
          importsWrapper = true;
        }
      }
    }
    if (ts.isIfStatement(node) && guardsHelp(node)) handlesHelp = true;
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        const specifier = node.arguments[0].text;
        if (specifier.startsWith(".")) imports.add(specifier);
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "parseStrictCliArgs") callsParser = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return { imports, importsWrapper, callsParser, handlesHelp };
}

function importCandidates(fromPath: string, specifier: string): string[] {
  const base = posix.normalize(posix.join(dirname(fromPath), specifier));
  const extension = extname(base);
  const candidates = [base];

  if (!extension) {
    for (const suffix of [".mjs", ".js", ".ts", ".tsx", ".mts", ".cts"]) {
      candidates.push(`${base}${suffix}`);
    }
    for (const suffix of ["index.mjs", "index.js", "index.ts", "index.tsx"]) {
      candidates.push(`${base}/${suffix}`);
    }
  } else if (extension === ".js") {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
  } else if (extension === ".mjs") {
    candidates.push(`${base.slice(0, -4)}.mts`);
  }

  return candidates;
}

function createSourceReader(readSource: SourceReader): (path: string) => string | null {
  const cache = new Map<string, string | null>();
  return (path: string): string | null => {
    if (cache.has(path)) return cache.get(path) ?? null;
    try {
      const source = readSource(path);
      const normalized = typeof source === "string" ? source : null;
      cache.set(path, normalized);
      return normalized;
    } catch {
      cache.set(path, null);
      return null;
    }
  };
}

function entrypointReachesParser(entrypointPath: string, parserPath: string, readSource: (path: string) => string | null): boolean {
  if (entrypointPath === parserPath) return true;

  const pending = [entrypointPath];
  const visited = new Set();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || visited.has(current)) continue;
    visited.add(current);

    const source = readSource(current);
    if (source === null) continue;
    for (const specifier of inspectParserSource(source, current).imports) {
      const importedPath = importCandidates(current, specifier).find((candidate) => readSource(candidate) !== null);
      if (!importedPath) continue;
      if (importedPath === parserPath) return true;
      pending.push(importedPath);
    }
  }

  return false;
}

function findDuplicatePaths(records: readonly CliPolicyPathEntry[]): string[] {
  const seen = new Set<unknown>();
  const duplicates = new Set<string>();
  for (const record of records) {
    if (typeof record.path === "string" && seen.has(record.path)) duplicates.add(record.path);
    seen.add(record.path);
  }
  return [...duplicates].sort(compareCodeUnits);
}

export function evaluateCliArgsPolicy({
  discoveredPaths,
  policy = CLI_ARGV_POLICY,
  readSource,
}: {
  discoveredPaths: readonly string[];
  policy?: CliArgsPolicy;
  readSource: SourceReader;
}): {
  errors: string[];
  counts: { discovered: number; strict: number; exempt: number };
} {
  const errors: string[] = [];
  const overrides: readonly CliPolicyPathEntry[] = Array.isArray(policy?.parserOverrides) ? policy.parserOverrides : [];
  const exemptions: readonly CliPolicyPathEntry[] = Array.isArray(policy?.exemptions) ? policy.exemptions : [];
  const discovered = [...new Set(discoveredPaths)].sort(compareCodeUnits);
  const discoveredSet = new Set(discovered);
  const readCachedSource = createSourceReader(readSource);

  if (!Array.isArray(policy?.parserOverrides)) errors.push("Policy field `parserOverrides` must be an array.");
  if (!Array.isArray(policy?.exemptions)) errors.push("Policy field `exemptions` must be an array.");

  if (exemptions.length > MAX_CLI_ARGV_EXEMPTIONS) {
    errors.push(`CLI exemptions exceed the ceiling of ${MAX_CLI_ARGV_EXEMPTIONS}. Use strict parsing.`);
  }
  const exemptPaths = new Set(exemptions.map((entry) => entry?.path));
  const parserByPath = new Map<string, string>();
  for (const duplicate of findDuplicatePaths(overrides)) {
    errors.push(`Duplicate CLI parser override: ${duplicate}`);
  }
  for (const duplicate of findDuplicatePaths(exemptions)) {
    errors.push(`Duplicate CLI exemption: ${duplicate}`);
  }

  for (const entry of overrides) {
    if (!isCanonicalRepoPath(entry?.path)) {
      errors.push(`Invalid CLI parser override path: ${String(entry?.path)}`);
      continue;
    }
    if (parserByPath.has(entry.path)) continue; // Already reported as a duplicate.
    if (exemptPaths.has(entry.path)) {
      errors.push(`CLI path cannot be both strict and exempt: ${entry.path}`);
    }
    if (!discoveredSet.has(entry.path)) {
      errors.push(`Stale CLI policy entry no longer uses process.argv: ${entry.path}`);
    }
    if (!isCanonicalRepoPath(entry.parserPath) || entry.parserPath === entry.path) {
      errors.push(`Invalid strict parser path for ${entry.path}: ${String(entry?.parserPath)}`);
      continue;
    }
    parserByPath.set(entry.path, entry.parserPath);
  }

  const strictPaths = discovered.filter((path) => !exemptPaths.has(path));
  for (const path of strictPaths) {
    const parserPath = parserByPath.get(path) ?? path;
    const parserSource = readCachedSource(parserPath);
    if (parserSource === null) {
      errors.push(`Strict parser source is missing: ${parserPath}`);
      continue;
    }
    const parser = inspectParserSource(parserSource, parserPath);
    if (!parser.importsWrapper || !parser.callsParser) {
      errors.push(
        `Strict parser ${parserPath} must import scripts/lib/cli-args.mjs and call parseStrictCliArgs().`,
      );
    } else if (!parser.handlesHelp) {
      errors.push(`Strict parser ${parserPath} must handle --help before running the action and exit successfully.`);
    }
    if (!entrypointReachesParser(path, parserPath, readCachedSource)) {
      errors.push(`Strict CLI entrypoint ${path} does not import its declared parser ${parserPath}.`);
    }
  }

  for (const entry of exemptions) {
    if (!isCanonicalRepoPath(entry?.path)) {
      errors.push(`Invalid CLI exemption path: ${String(entry?.path)}`);
      continue;
    }
    if (typeof entry?.category !== "string" || !Object.hasOwn(CLI_ARGV_EXEMPTION_CATEGORIES, entry.category)) {
      errors.push(`Invalid CLI exemption category for ${entry.path}: ${String(entry?.category)}`);
    }
    if (typeof entry?.reason !== "string" || entry.reason.trim().length < 20) {
      errors.push(`CLI exemption ${entry.path} must have a specific audit reason.`);
    }
    if (!discoveredSet.has(entry.path)) {
      errors.push(`Stale CLI policy entry no longer uses process.argv: ${entry.path}`);
    }
  }

  return {
    errors,
    counts: {
      discovered: discovered.length,
      strict: strictPaths.length,
      exempt: exemptions.length,
    },
  };
}

export function collectRepositoryProcessArgvFiles(cwd = process.cwd()): string[] {
  const output = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  return output
    .split("\0")
    .filter(Boolean)
    .map(normalizeRepoPath)
    .filter((path) => SOURCE_EXTENSIONS.has(extname(path)))
    .filter((path) => {
      try {
        return sourceUsesProcessArgv(readFileSync(resolve(cwd, path), "utf8"), path);
      } catch {
        return false;
      }
    })
    .sort(compareCodeUnits);
}

export function checkCliArgsPolicy({
  cwd = process.cwd(),
  policy = CLI_ARGV_POLICY,
  json = false,
  stdout = process.stdout,
  stderr = process.stderr,
}: {
  cwd?: string;
  policy?: CliArgsPolicy;
  json?: boolean;
  stdout?: { write: (chunk: string) => unknown };
  stderr?: { write: (chunk: string) => unknown };
} = {}): number {
  let discoveredPaths: string[];
  try {
    discoveredPaths = collectRepositoryProcessArgvFiles(cwd);
  } catch (error) {
    stderr.write(
      `[cli-args-policy] Unable to list repository files: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  const result = evaluateCliArgsPolicy({
    discoveredPaths,
    policy,
    readSource: (path) => readFileSync(resolve(cwd, path), "utf8"),
  });

  const { scripts } = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8"));
  result.errors.push(...scriptCatalogErrors(scripts));
  if (json) {
    stdout.write(JSON.stringify(result) + "\n");
    return result.errors.length ? 1 : 0;
  }
  const status = reportViolations({
    label: "CLI argument policy",
    heading: "CLI argument policy check failed",
    violations: result.errors,
    stdout,
    stderr,
  });
  if (status !== 0) return status;

  stdout.write(
    `CLI argument policy: OK (${result.counts.discovered} entrypoints; ${result.counts.strict} strict, ${result.counts.exempt} exempt)\n`,
  );
  return 0;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: npm run check:cli-args-policy -- [--json]")) return;
  process.exitCode = checkCliArgsPolicy({ json: values.json === true });
});
