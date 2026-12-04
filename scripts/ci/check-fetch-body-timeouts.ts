#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { collectSourceFilesUnderRoots } from "../lib/source-files.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import {
  STATIC_GUARD_BASELINE_PATH,
  applyGuardBaselineToViolations,
  loadStaticGuardBaselines,
  verifyStaticGuardBaselineRatchet,
} from "../lib/static-guard-baseline.mjs";

const USAGE = "Usage: npm run check:fetch-body-timeouts [-- --write-baseline]\nReject raw body reads after fetchWithRetry and new concrete fetchJson*<T> generics; --write-baseline rewrites the G4 static guard baseline from the current scan.";
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);
const DEFAULT_ROOTS = ["worker/src/api", "worker/src/cron", "worker/src/lib"];
const EXCLUDED_DIRS = new Set(["__tests__", "__mocks__", "test-helpers"]);
// A finding needs the `fetchWithRetry` identifier (or a unicode escape that
// can spell it). Files without either token cannot read a tracked body.
const FETCH_WITH_RETRY_TOKEN = "fetchWithRetry";
const UNICODE_ESCAPE = /\\u(?:[0-9a-f]{4}|\{[0-9a-f]{1,6}\})/i;

// G4: unvalidated upstream JSON. Every `fetchJson*` helper except the
// schema-validating `fetchJsonWithSchema` returns the parsed body unchecked,
// so an explicit concrete type argument is an unverified cast. Legacy sites
// burn down through the shrink-only G4 entries of the static guard baseline.
const UNVALIDATED_JSON_GUARD = "g4-unvalidated-json-generics";
const UNVALIDATED_JSON_RULE = "concrete-json-generic";
const UNVALIDATED_JSON_ROOTS = ["worker/src"];
const UNVALIDATED_JSON_CALLEE = /^fetchJson(?!WithSchema$)\w*$/;

interface UnvalidatedJsonGenericSite {
  file: string;
  line: number;
  rule: typeof UNVALIDATED_JSON_RULE;
  text: string;
}

interface FetchBodyTimeoutViolation {
  file: string;
  fetchLine: number;
  bodyLine: number;
  variable: string;
  method: string;
}

interface TrackedFetchAssignment {
  name: string;
  line: number;
}

function mayContainFetchWithRetry(source: string): boolean {
  return source.includes(FETCH_WITH_RETRY_TOKEN) || UNICODE_ESCAPE.test(source);
}

/** Bind the supplied source files in one program so the scan pays one checker
 * build instead of one per file. Script files keep their own checker because
 * their top-level declarations live in the global scope. */
function createSourceChecker(sourceFiles: readonly ts.SourceFile[]): ts.TypeChecker {
  const options: ts.CompilerOptions = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(options);
  const sourcesByName = new Map(sourceFiles.map((sourceFile) => [sourceFile.fileName, sourceFile]));
  host.getSourceFile = (name) => sourcesByName.get(name);
  host.fileExists = (name) => sourcesByName.has(name);
  return ts.createProgram(sourceFiles.map((sourceFile) => sourceFile.fileName), options, host).getTypeChecker();
}

function collectFetchBodyTimeoutViolations(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  file: string,
): FetchBodyTimeoutViolation[] {
  const tracked = new Map<ts.Symbol, TrackedFetchAssignment>();
  const aliases = new Set<ts.Symbol>();
  const violations: FetchBodyTimeoutViolation[] = [];

  function isFetchCallee(node: ts.Expression): boolean {
    if (ts.isPropertyAccessExpression(node)) return node.name.text === "fetchWithRetry";
    if (!ts.isIdentifier(node)) return false;
    const symbol = checker.getSymbolAtLocation(node);
    return node.text === "fetchWithRetry" || (symbol !== undefined && aliases.has(symbol));
  }

  function assign(name: ts.Identifier, value: ts.Expression | undefined, declaration: ts.Node): void {
    const symbol = checker.getSymbolAtLocation(name);
    if (!symbol) return;
    const expression = value && (ts.isAwaitExpression(value) ? value.expression : value);
    const sourceSymbol = expression && ts.isIdentifier(expression) ? checker.getSymbolAtLocation(expression) : undefined;
    const response = sourceSymbol && tracked.get(sourceSymbol);
    const fetchAlias = value && isFetchCallee(value);
    tracked.delete(symbol);
    aliases.delete(symbol);
    if (fetchAlias) aliases.add(symbol);
    if (response) {
      tracked.set(symbol, { ...response, name: name.text });
      return;
    }
    if (!expression || !ts.isCallExpression(expression) || !isFetchCallee(expression.expression)) return;
    const line = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile)).line + 1;
    tracked.set(symbol, { name: name.text, line });
  }

  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer);
      if (ts.isIdentifier(node.name)) {
        assign(node.name, node.initializer, node);
      } else if (ts.isArrayBindingPattern(node.name) && node.initializer) {
        const expression = ts.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
        if (ts.isCallExpression(expression)
          && ts.isPropertyAccessExpression(expression.expression)
          && expression.expression.expression.getText(sourceFile) === "Promise"
          && expression.expression.name.text === "all"
          && expression.arguments[0] && ts.isArrayLiteralExpression(expression.arguments[0])) {
          const items = expression.arguments[0].elements;
          node.name.elements.forEach((binding, index) => {
            if (ts.isBindingElement(binding) && ts.isIdentifier(binding.name) && !binding.dotDotDotToken) {
              assign(binding.name, items[index], node);
            }
          });
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const binding of node.name.elements) {
          if (binding.propertyName?.getText(sourceFile) === "fetchWithRetry" && ts.isIdentifier(binding.name)) {
            const symbol = checker.getSymbolAtLocation(binding.name);
            if (symbol) aliases.add(symbol);
          }
        }
      }
      return;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(node.left)) {
      visit(node.right);
      assign(node.left, node.right, node);
      return;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && (node.expression.name.text === "json" || node.expression.name.text === "text")) {
      const symbol = checker.getSymbolAtLocation(node.expression.expression);
      const candidate = symbol && tracked.get(symbol);
      const bodyLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      if (candidate) {
        violations.push({
          file,
          fetchLine: candidate.line,
          bodyLine,
          variable: candidate.name,
          method: node.expression.name.text,
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

export function findFetchBodyTimeoutViolations(
  source: string,
  file = "<source>",
): FetchBodyTimeoutViolation[] {
  const sourceFile = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true);
  return collectFetchBodyTimeoutViolations(sourceFile, createSourceChecker([sourceFile]), file);
}

export function scanFetchBodyTimeouts({
  cwd = process.cwd(),
  roots = DEFAULT_ROOTS,
}: {
  cwd?: string;
  roots?: readonly string[];
} = {}): FetchBodyTimeoutViolation[] {
  const violations: FetchBodyTimeoutViolation[] = [];
  const candidates: Array<{ file: string; sourceFile: ts.SourceFile }> = [];
  for (const file of collectSourceFilesUnderRoots(roots, cwd, {
    extensions: SOURCE_EXTENSIONS,
    excludedDirs: EXCLUDED_DIRS,
  })) {
    const source = readFileSync(resolve(cwd, file), "utf8");
    if (!mayContainFetchWithRetry(source)) continue;
    candidates.push({ file, sourceFile: ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true) });
  }
  const moduleCandidates = candidates.filter((candidate) => ts.isExternalModule(candidate.sourceFile));
  const moduleChecker = moduleCandidates.length > 0
    ? createSourceChecker(moduleCandidates.map((candidate) => candidate.sourceFile))
    : undefined;
  const violationsByFile = new Map<string, FetchBodyTimeoutViolation[]>();
  for (const candidate of moduleCandidates) {
    violationsByFile.set(
      candidate.file,
      collectFetchBodyTimeoutViolations(candidate.sourceFile, moduleChecker!, candidate.file),
    );
  }
  for (const candidate of candidates.filter((entry) => !ts.isExternalModule(entry.sourceFile))) {
    violationsByFile.set(
      candidate.file,
      collectFetchBodyTimeoutViolations(
        candidate.sourceFile,
        createSourceChecker([candidate.sourceFile]),
        candidate.file,
      ),
    );
  }
  for (const candidate of candidates) {
    violations.push(...(violationsByFile.get(candidate.file) ?? []));
  }

  return violations;
}

/** A type argument naming an enclosing declaration's type parameter only
 * forwards the caller's choice; `unknown` asserts nothing. */
function isPassThroughTypeArgument(node: ts.TypeNode): boolean {
  if (node.kind === ts.SyntaxKind.UnknownKeyword) return true;
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName) || node.typeArguments) return false;
  const name = node.typeName.text;
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    const parameters = (scope as { typeParameters?: ts.NodeArray<ts.TypeParameterDeclaration> }).typeParameters;
    if (parameters?.some((parameter) => parameter.name.text === name)) return true;
  }
  return false;
}

function collectUnvalidatedJsonGenericSites(sourceFile: ts.SourceFile, file: string): UnvalidatedJsonGenericSite[] {
  const sites: UnvalidatedJsonGenericSite[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.typeArguments?.length) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      if (ts.isIdentifier(callee) && UNVALIDATED_JSON_CALLEE.test(callee.text)
        && !isPassThroughTypeArgument(node.typeArguments[0])) {
        const typeText = node.typeArguments[0].getText(sourceFile).replace(/\s+/g, " ");
        sites.push({
          file,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
          rule: UNVALIDATED_JSON_RULE,
          text: `${callee.text}<${typeText.length > 60 ? `${typeText.slice(0, 57)}...` : typeText}>`,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return sites;
}

function scanUnvalidatedJsonGenerics(cwd = process.cwd()): UnvalidatedJsonGenericSite[] {
  const sites: UnvalidatedJsonGenericSite[] = [];
  for (const file of collectSourceFilesUnderRoots(UNVALIDATED_JSON_ROOTS, cwd, {
    extensions: SOURCE_EXTENSIONS,
    excludedDirs: EXCLUDED_DIRS,
  })) {
    if (/\.test\.tsx?$/.test(file)) continue;
    const source = readFileSync(resolve(cwd, file), "utf8");
    if (!source.includes("fetchJson") && !UNICODE_ESCAPE.test(source)) continue;
    sites.push(...collectUnvalidatedJsonGenericSites(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true), file));
  }
  return sites;
}

/** Rewrites only the G4 section from the current scan; the PR_BASE_SHA ratchet
 * rejects any count above the base, so a rewrite can only shrink it in CI. */
function writeUnvalidatedJsonBaseline(sites: readonly UnvalidatedJsonGenericSite[], cwd: string): void {
  const doc = loadStaticGuardBaselines(cwd);
  const counts: Record<string, Record<string, number>> = {};
  for (const site of [...sites].sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0))) {
    const rules = (counts[site.file] ??= {});
    rules[site.rule] = (rules[site.rule] ?? 0) + 1;
  }
  doc.guards[UNVALIDATED_JSON_GUARD] = counts;
  writeFileSync(resolve(cwd, STATIC_GUARD_BASELINE_PATH), `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`Wrote ${sites.length} ${UNVALIDATED_JSON_GUARD} site(s) across ${Object.keys(counts).length} file(s) to ${STATIC_GUARD_BASELINE_PATH}.`);
}

function checkUnvalidatedJsonGenerics(cwd: string, writeBaseline: boolean): number {
  const sites = scanUnvalidatedJsonGenerics(cwd);
  if (writeBaseline) {
    writeUnvalidatedJsonBaseline(sites, cwd);
    return 0;
  }
  const hasBaselineFile = existsSync(resolve(cwd, STATIC_GUARD_BASELINE_PATH));
  const { violations, stale } = applyGuardBaselineToViolations(UNVALIDATED_JSON_GUARD, sites, {
    cwd,
    checkStale: hasBaselineFile,
    required: hasBaselineFile,
  });
  const ratchet = hasBaselineFile
    ? verifyStaticGuardBaselineRatchet({ cwd }).filter((error) => error.includes(`[${UNVALIDATED_JSON_GUARD}]`))
    : [];
  if (violations.length === 0 && stale.length === 0 && ratchet.length === 0) {
    console.log(`Unvalidated JSON generic check passed (${sites.length} baselined ${UNVALIDATED_JSON_GUARD} site(s)).`);
    return 0;
  }
  console.error(
    "Concrete fetchJson*<T> type arguments cast upstream JSON without validation. Use fetchJsonWithSchema or "
      + `fetch as unknown and parse; shrink ${STATIC_GUARD_BASELINE_PATH} with --write-baseline when fixing baselined sites:`,
  );
  for (const site of [...violations, ...stale]) console.error(`  - ${site.file}:${site.line} ${site.text}`);
  for (const error of ratchet) console.error(`  - ${error}`);
  return 1;
}

export function main({ writeBaseline = false, cwd = process.cwd() }: { writeBaseline?: boolean; cwd?: string } = {}): number {
  const jsonStatus = checkUnvalidatedJsonGenerics(cwd, writeBaseline);
  const violations = scanFetchBodyTimeouts({ cwd });
  if (violations.length === 0) {
    console.log("Fetch body timeout check passed (no raw body reads after fetchWithRetry).");
    return jsonStatus;
  }

  console.error("fetchWithRetry raw body reads found. Use fetchJsonWithRetry/fetchTextWithRetry:");
  for (const violation of violations) {
    console.error(
      `  - ${violation.file}:${violation.bodyLine} ${violation.variable}.${violation.method}() after fetchWithRetry at line ${violation.fetchLine}`,
    );
  }
  return 1;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { "write-baseline": { type: "boolean" } },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  process.exitCode = main({ writeBaseline: values["write-baseline"] === true });
}, { label: "check:fetch-body-timeouts", usage: USAGE });
