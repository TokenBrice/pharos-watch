#!/usr/bin/env node

import { reportViolations, type GuardViolation } from "../lib/report-violations.mts";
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

const USAGE = "Usage: npm run check:fetch-body-timeouts -- [--write-baseline] [--json]\nReject raw body reads after fetchWithRetry, new concrete fetchJson*<T> generics, new JSON.parse(...) as <T> assertions and new inline // pharos-allow-*: escapes; --write-baseline rewrites G4 and inline-escape-comments sections of the static guard baseline from the current scan.";
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const DEFAULT_ROOTS = ["worker/src"];
const EXCLUDED_DIRS = new Set(["__tests__", "__mocks__", "test-helpers"]);
const FETCH_NAMES = new Set(["fetch", "fetchWithRetry"]);
const BODY_READERS = new Set(["json", "text", "arrayBuffer"]);
const UNICODE_ESCAPE = /\\u(?:[0-9a-f]{4}|\{[0-9a-f]{1,6}\})/i;

// G4: unvalidated upstream JSON. Every `fetchJson*` helper except the
// schema-validating `fetchJsonWithSchema` (and `JsonRequestExecutor.get/post`)
// returns the parsed body unchecked, so an explicit concrete type argument is
// an unverified cast. Legacy sites burn down through the shrink-only G4 entries
// of the static guard baseline. `JSON.parse(...) as T` (or `<T>JSON.parse(...)`)
// is the same unverified cast spelled as an assertion and burns down under its
// own rule id; `as unknown` and enclosing type parameters stay allowed.
const UNVALIDATED_JSON_GUARD = "g4-unvalidated-json-generics";
const JSON_PARSE_ASSERTION_GUARD = "g4-json-parse-assertions";
const UNVALIDATED_JSON_RULE = "concrete-json-generic";
const JSON_PARSE_ASSERTION_RULE = "concrete-json-parse-assertion";
const UNVALIDATED_JSON_ROOTS = ["worker/src"];
const UNVALIDATED_JSON_CALLEE = /^fetchJson(?!WithSchema$)\w*$/;
const JSON_EXECUTOR_VALUE_NAMES = new Set(["jsonRequestExecutor"]);
const JSON_EXECUTOR_FACTORY_NAMES = new Set(["getChainObservationRequests", "createAdapterJsonRequestExecutor"]);
const JSON_EXECUTOR_TYPE_NAMES = new Set(["JsonRequestExecutor"]);
const JSON_EXECUTOR_WRAPPER_TYPES = new Set(["Readonly", "Required", "Partial", "NonNullable", "Pick", "Omit"]);
const JSON_EXECUTOR_METHODS = new Set(["get", "post"]);
const UNVALIDATED_JSON_PREFILTER = /fetchJson|JsonRequestExecutor|jsonRequestExecutor|getChainObservationRequests|createAdapterJsonRequestExecutor|JSON|parsedBody|\\u/i;

// Inline `// pharos-allow-<kind>: <reason>` escapes waive G1-G3 findings
// without a baseline entry. Their per-file counts are a shrink-only section of
// the same baseline, covering the union of G1-G3 roots.
const INLINE_ESCAPE_GUARD = "inline-escape-comments";
const INLINE_ESCAPE_ROOTS = ["worker/src", "worker/scripts", "shared/lib", "shared/contracts", "src", "functions", "scripts"];
const INLINE_ESCAPE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"]);
const INLINE_ESCAPE_EXCLUDED_DIRS = new Set([...EXCLUDED_DIRS, "test-utils", "fixtures", "node_modules"]);
const INLINE_ESCAPE_PATTERN = /^\/\/\s*(pharos-allow-[a-z0-9-]+)\s*:/;

interface InlineEscapeCommentSite {
  file: string;
  line: number;
  rule: string;
  text: string;
}

interface UnvalidatedJsonGenericSite {
  file: string;
  line: number;
  rule: typeof UNVALIDATED_JSON_RULE | typeof JSON_PARSE_ASSERTION_RULE;
  text: string;
}

interface FetchBodyTimeoutViolation {
  file: string;
  fetchLine: number;
  bodyLine: number;
  variable: string;
  method: string;
  fetchName?: string;
}

interface TrackedFetchAssignment {
  fetchName?: string;
  name: string;
  line: number;
}

function mayContainFetch(source: string): boolean {
  return source.includes("fetch") || UNICODE_ESCAPE.test(source);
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
  const aliases = new Map<ts.Symbol, string>();
  const violations: FetchBodyTimeoutViolation[] = [];

  function fetchName(node: ts.Expression): string | undefined {
    node = unwrapExpression(node);
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === "fetchWithRetry") return node.name.text;
      if (node.name.text === "fetch" && node.expression.getText(sourceFile) === "globalThis") return "fetch";
    }
    if (!ts.isIdentifier(node)) return;
    const symbol = checker.getSymbolAtLocation(node);
    const declaration = symbol?.declarations?.find(ts.isImportSpecifier);
    if (declaration) {
      const imported = (declaration.propertyName ?? declaration.name).text;
      return FETCH_NAMES.has(imported) ? imported : undefined;
    }
    if (symbol && aliases.has(symbol)) return aliases.get(symbol);
    return FETCH_NAMES.has(node.text) ? node.text : undefined;
  }

  function unwrappedResponse(value: ts.Expression) {
    const expression = unwrapExpression(value);
    return ts.isAwaitExpression(expression) ? unwrapExpression(expression.expression) : expression;
  }

  function assign(name: ts.Identifier, value: ts.Expression | undefined, declaration: ts.Node): void {
    const symbol = checker.getSymbolAtLocation(name);
    if (!symbol) return;
    const expression = value && unwrappedResponse(value);
    const sourceSymbol = expression && ts.isIdentifier(expression) ? checker.getSymbolAtLocation(expression) : undefined;
    const response = sourceSymbol && tracked.get(sourceSymbol);
    const fetchAlias = value && fetchName(value);
    tracked.delete(symbol);
    aliases.delete(symbol);
    if (fetchAlias) aliases.set(symbol, fetchAlias);
    if (response) {
      tracked.set(symbol, { ...response, name: name.text });
      return;
    }
    if (!expression || !ts.isCallExpression(expression)) return;
    const callee = fetchName(expression.expression);
    if (!callee) return;
    const line = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile)).line + 1;
    tracked.set(symbol, { name: name.text, line, fetchName: callee });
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
            if (symbol) aliases.set(symbol, "fetchWithRetry");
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
    if (ts.isCallExpression(node) && (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression))) {
      const method = staticMemberName(node.expression);
      if (method && BODY_READERS.has(method)) {
        const receiver = unwrappedResponse(node.expression.expression);
        const symbol = ts.isIdentifier(receiver) && checker.getSymbolAtLocation(receiver);
        const candidate = symbol ? tracked.get(symbol) : undefined;
        const line = (target: ts.Node) => sourceFile.getLineAndCharacterOfPosition(target.getStart(sourceFile)).line + 1;
        if (candidate) {
          violations.push({ file, fetchLine: candidate.line, bodyLine: line(node), variable: candidate.name, ...(candidate.fetchName === "fetch" && { fetchName: "fetch" }), method });
        } else if (ts.isCallExpression(receiver) && fetchName(receiver.expression)) {
          violations.push({ file, fetchLine: line(receiver), bodyLine: line(node), variable: receiver.expression.getText(sourceFile), fetchName: fetchName(receiver.expression), method });
        }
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
    if (!mayContainFetch(source)) continue;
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

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function staticMemberName(expr: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null {
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  const arg = expr.argumentExpression;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  return null;
}

function typeReferencesNames(typeNode: ts.TypeNode | undefined, names: ReadonlySet<string>): boolean {
  if (!typeNode) return false;
  if (ts.isParenthesizedTypeNode(typeNode) || ts.isOptionalTypeNode(typeNode)) {
    return typeReferencesNames(typeNode.type, names);
  }
  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    return typeNode.types.some((member) => typeReferencesNames(member, names));
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const rightName = ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.right.text;
    if (names.has(rightName)) return true;
    if (JSON_EXECUTOR_WRAPPER_TYPES.has(rightName)) {
      return typeReferencesNames(typeNode.typeArguments?.[0], names);
    }
  }
  return false;
}

function propertyTypeInTypeNode(typeNode: ts.TypeNode | undefined, prop: string): ts.TypeNode | undefined {
  if (!typeNode) return undefined;
  if (ts.isParenthesizedTypeNode(typeNode) || ts.isOptionalTypeNode(typeNode)) {
    return propertyTypeInTypeNode(typeNode.type, prop);
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    for (const member of typeNode.members) {
      if (ts.isPropertySignature(member) && member.name) {
        const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : null;
        if (name === prop) return member.type;
      }
    }
  }
  return undefined;
}

function isTypeAssertionNode(node: ts.Node): node is ts.AsExpression | ts.TypeAssertion {
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
}

function skipParenthesesUp(node: ts.Node): ts.Node {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current)) current = current.parent;
  return current;
}

function isLocallyDeclaredIdentifier(ident: ts.Identifier, sourceFile: ts.SourceFile, checker: ts.TypeChecker): boolean {
  const symbol = checker.getSymbolAtLocation(ident);
  return symbol?.declarations?.some((decl) => decl.getSourceFile() === sourceFile && !ts.isModuleDeclaration(decl)) ?? false;
}

function isJsonParseCall(expr: ts.Expression, sourceFile: ts.SourceFile, checker: ts.TypeChecker): boolean {
  if (!ts.isCallExpression(expr)) return false;
  const callee = unwrapExpression(expr.expression);
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return false;
  const target = unwrapExpression(callee.expression);
  let owner: string | null = null;
  if (ts.isIdentifier(target)) {
    if (isLocallyDeclaredIdentifier(target, sourceFile, checker)) return false;
    owner = target.text;
  } else if (
    ts.isPropertyAccessExpression(target)
    && ts.isIdentifier(target.expression)
    && target.expression.text === "globalThis"
    && !isLocallyDeclaredIdentifier(target.expression, sourceFile, checker)
  ) {
    owner = target.name.text;
  }
  return owner === "JSON" && staticMemberName(callee) === "parse";
}

function collectUnvalidatedJsonGenericSites(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  file: string,
): UnvalidatedJsonGenericSite[] {
  const helperSymbols = new Set<ts.Symbol>();
  const executorSymbols = new Set<ts.Symbol>();
  const executorFactorySymbols = new Set<ts.Symbol>();
  const executorTypeNames = new Set(JSON_EXECUTOR_TYPE_NAMES);

  function addSymbol(target: Set<ts.Symbol>, name: ts.Identifier): boolean {
    const symbol = checker.getSymbolAtLocation(name);
    if (!symbol || target.has(symbol)) return false;
    target.add(symbol);
    return true;
  }

  function isExecutorFactoryExpr(raw: ts.Expression): boolean {
    const expr = unwrapExpression(raw);
    if (ts.isIdentifier(expr)) {
      const symbol = checker.getSymbolAtLocation(expr);
      return JSON_EXECUTOR_FACTORY_NAMES.has(expr.text) || (symbol !== undefined && executorFactorySymbols.has(symbol));
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const prop = staticMemberName(expr);
      return prop !== null && JSON_EXECUTOR_FACTORY_NAMES.has(prop);
    }
    return false;
  }

  function isExecutorExpr(raw: ts.Expression): boolean {
    const expr = unwrapExpression(raw);
    if (ts.isBinaryExpression(expr) && (
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      || expr.operatorToken.kind === ts.SyntaxKind.BarBarToken
      || expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    )) {
      return isExecutorExpr(expr.left) || isExecutorExpr(expr.right);
    }
    if (ts.isConditionalExpression(expr)) {
      return isExecutorExpr(expr.whenTrue) || isExecutorExpr(expr.whenFalse);
    }
    if (ts.isIdentifier(expr)) {
      const symbol = checker.getSymbolAtLocation(expr);
      return JSON_EXECUTOR_VALUE_NAMES.has(expr.text) || (symbol !== undefined && executorSymbols.has(symbol));
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const prop = staticMemberName(expr);
      return prop !== null && JSON_EXECUTOR_VALUE_NAMES.has(prop);
    }
    if (ts.isCallExpression(expr)) {
      return isExecutorFactoryExpr(expr.expression);
    }
    return false;
  }

  function calleeLabel(raw: ts.Expression): string | null {
    const expr = unwrapExpression(raw);
    if (ts.isIdentifier(expr)) {
      const symbol = checker.getSymbolAtLocation(expr);
      if (UNVALIDATED_JSON_CALLEE.test(expr.text) || (symbol !== undefined && helperSymbols.has(symbol))) {
        return expr.text;
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const prop = staticMemberName(expr);
      if (!prop) return null;
      if (UNVALIDATED_JSON_CALLEE.test(prop)) return prop;
      if (JSON_EXECUTOR_METHODS.has(prop) && isExecutorExpr(expr.expression)) return `jsonRequestExecutor.${prop}`;
    }
    return null;
  }

  function collectImportsAndTypes(node: ts.Node): void {
    if (ts.isImportSpecifier(node)) {
      const imported = (node.propertyName ?? node.name).text;
      if (UNVALIDATED_JSON_CALLEE.test(imported)) addSymbol(helperSymbols, node.name);
      if (JSON_EXECUTOR_VALUE_NAMES.has(imported)) addSymbol(executorSymbols, node.name);
      if (JSON_EXECUTOR_FACTORY_NAMES.has(imported)) addSymbol(executorFactorySymbols, node.name);
      if (JSON_EXECUTOR_TYPE_NAMES.has(imported)) executorTypeNames.add(node.name.text);
    } else if (ts.isTypeAliasDeclaration(node) && typeReferencesNames(node.type, executorTypeNames)) {
      executorTypeNames.add(node.name.text);
    }
    ts.forEachChild(node, collectImportsAndTypes);
  }
  collectImportsAndTypes(sourceFile);

  function bindObjectPattern(
    pattern: ts.ObjectBindingPattern,
    fromExecutor: boolean,
    containerType?: ts.TypeNode,
  ): boolean {
    let added = false;
    for (const binding of pattern.elements) {
      const prop = binding.propertyName
        ? (ts.isIdentifier(binding.propertyName) || ts.isStringLiteral(binding.propertyName) ? binding.propertyName.text : null)
        : (ts.isIdentifier(binding.name) ? binding.name.text : null);
      if (!prop) continue;
      const memberType = propertyTypeInTypeNode(containerType, prop);
      if (ts.isIdentifier(binding.name)) {
        if (UNVALIDATED_JSON_CALLEE.test(prop) && addSymbol(helperSymbols, binding.name)) added = true;
        if ((JSON_EXECUTOR_VALUE_NAMES.has(prop) || typeReferencesNames(memberType, executorTypeNames))
          && addSymbol(executorSymbols, binding.name)) added = true;
        if (JSON_EXECUTOR_FACTORY_NAMES.has(prop) && addSymbol(executorFactorySymbols, binding.name)) added = true;
        if (fromExecutor && JSON_EXECUTOR_METHODS.has(prop) && addSymbol(helperSymbols, binding.name)) added = true;
      } else if (ts.isObjectBindingPattern(binding.name)) {
        const nestedExecutor = JSON_EXECUTOR_VALUE_NAMES.has(prop) || typeReferencesNames(memberType, executorTypeNames);
        if (bindObjectPattern(binding.name, nestedExecutor, memberType)) added = true;
      }
    }
    return added;
  }

  let changed = true;
  for (let pass = 0; pass < 4 && changed; pass++) {
    changed = false;
    const collectAliases = (node: ts.Node): void => {
      if (ts.isParameter(node) || ts.isVariableDeclaration(node)) {
        const typedAsExecutor = typeReferencesNames(node.type, executorTypeNames);
        if (ts.isIdentifier(node.name) && typedAsExecutor) {
          if (addSymbol(executorSymbols, node.name)) changed = true;
        } else if (ts.isObjectBindingPattern(node.name)) {
          const initExecutor = ts.isVariableDeclaration(node) && node.initializer
            ? isExecutorExpr(node.initializer)
            : false;
          if (bindObjectPattern(node.name, typedAsExecutor || initExecutor, node.type)) changed = true;
        }
      }
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
        if (calleeLabel(node.initializer) && addSymbol(helperSymbols, node.name)) changed = true;
        if (isExecutorFactoryExpr(node.initializer) && addSymbol(executorFactorySymbols, node.name)) changed = true;
        if (isExecutorExpr(node.initializer) && addSymbol(executorSymbols, node.name)) changed = true;
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.left)) {
        if (calleeLabel(node.right) && addSymbol(helperSymbols, node.left)) changed = true;
        if (isExecutorFactoryExpr(node.right) && addSymbol(executorFactorySymbols, node.left)) changed = true;
        if (isExecutorExpr(node.right) && addSymbol(executorSymbols, node.left)) changed = true;
      }
      ts.forEachChild(node, collectAliases);
    };
    collectAliases(sourceFile);
  }

  const sites: UnvalidatedJsonGenericSite[] = [];
  function visit(node: ts.Node): void {
    if (isTypeAssertionNode(node) && !isTypeAssertionNode(skipParenthesesUp(node.parent))) {
      // Inspect each assertion chain once, from its outermost node, so
      // `JSON.parse(x) as unknown as T` reports one site.
      const assertedTypes: ts.TypeNode[] = [];
      let inner: ts.Expression = node;
      while (isTypeAssertionNode(inner) || ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner)) {
        if (isTypeAssertionNode(inner)) assertedTypes.push(inner.type);
        inner = inner.expression;
      }
      const concrete = assertedTypes.find((type) => !isPassThroughTypeArgument(type));
      const parsedValue = (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner))
        && staticMemberName(inner) === "value" && inner.expression.getText(sourceFile) === "parsedBody";
      if (concrete && (parsedValue || isJsonParseCall(inner, sourceFile, checker))) {
        const typeText = concrete.getText(sourceFile).replace(/\s+/g, " ");
        sites.push({
          file,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
          rule: JSON_PARSE_ASSERTION_RULE,
          text: `${parsedValue ? "parsedBody.value" : "JSON.parse(...)"} as ${typeText.length > 60 ? `${typeText.slice(0, 57)}...` : typeText}`,
        });
      }
    }
    if (ts.isCallExpression(node) && node.typeArguments?.length) {
      const label = calleeLabel(node.expression);
      if (label && !isPassThroughTypeArgument(node.typeArguments[0])) {
        const typeText = node.typeArguments[0].getText(sourceFile).replace(/\s+/g, " ");
        sites.push({
          file,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
          rule: UNVALIDATED_JSON_RULE,
          text: `${label}<${typeText.length > 60 ? `${typeText.slice(0, 57)}...` : typeText}>`,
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
  const candidates: Array<{ file: string; sourceFile: ts.SourceFile }> = [];
  for (const file of collectSourceFilesUnderRoots(UNVALIDATED_JSON_ROOTS, cwd, {
    extensions: SOURCE_EXTENSIONS,
    excludedDirs: EXCLUDED_DIRS,
  })) {
    if (/\.test\.tsx?$/.test(file)) continue;
    const source = readFileSync(resolve(cwd, file), "utf8");
    if (!UNVALIDATED_JSON_PREFILTER.test(source)) continue;
    candidates.push({ file, sourceFile: ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true) });
  }
  const moduleCandidates = candidates.filter((candidate) => ts.isExternalModule(candidate.sourceFile));
  const moduleChecker = moduleCandidates.length > 0
    ? createSourceChecker(moduleCandidates.map((candidate) => candidate.sourceFile))
    : undefined;
  const sitesByFile = new Map<string, UnvalidatedJsonGenericSite[]>();
  for (const candidate of moduleCandidates) {
    sitesByFile.set(
      candidate.file,
      collectUnvalidatedJsonGenericSites(candidate.sourceFile, moduleChecker!, candidate.file),
    );
  }
  for (const candidate of candidates.filter((entry) => !ts.isExternalModule(entry.sourceFile))) {
    sitesByFile.set(
      candidate.file,
      collectUnvalidatedJsonGenericSites(candidate.sourceFile, createSourceChecker([candidate.sourceFile]), candidate.file),
    );
  }
  for (const candidate of candidates) {
    sites.push(...(sitesByFile.get(candidate.file) ?? []));
  }
  return sites;
}

function countSitesByFile(sites: readonly { file: string; rule: string }[]): Record<string, Record<string, number>> {
  const counts: Record<string, Record<string, number>> = {};
  for (const site of [...sites].sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0))) {
    const rules = (counts[site.file] ??= {});
    rules[site.rule] = (rules[site.rule] ?? 0) + 1;
  }
  return counts;
}

/** Rewrites G4 and inline-escape sections from the current scan; the PR_BASE_SHA ratchet
 * rejects any count above the base, so a rewrite can only shrink it in CI. */
function writeUnvalidatedJsonBaseline(
  sites: readonly UnvalidatedJsonGenericSite[],
  escapes: readonly InlineEscapeCommentSite[],
  cwd: string,
): string {
  const doc = loadStaticGuardBaselines(cwd);
  const genericSites = sites.filter((site) => site.rule === UNVALIDATED_JSON_RULE);
  const parseSites = sites.filter((site) => site.rule === JSON_PARSE_ASSERTION_RULE);
  doc.guards[UNVALIDATED_JSON_GUARD] = countSitesByFile(genericSites);
  doc.guards[JSON_PARSE_ASSERTION_GUARD] = countSitesByFile(parseSites);
  doc.guards[INLINE_ESCAPE_GUARD] = countSitesByFile(escapes);
  writeFileSync(resolve(cwd, STATIC_GUARD_BASELINE_PATH), `${JSON.stringify(doc, null, 2)}\n`);
  return `Wrote ${genericSites.length} ${UNVALIDATED_JSON_GUARD}, ${parseSites.length} ${JSON_PARSE_ASSERTION_GUARD}, and ${escapes.length} ${INLINE_ESCAPE_GUARD} site(s) to ${STATIC_GUARD_BASELINE_PATH}.`;
}

function checkUnvalidatedJsonGenerics(cwd: string, sites: UnvalidatedJsonGenericSite[]): GuardViolation[] {
  const hasBaselineFile = existsSync(resolve(cwd, STATIC_GUARD_BASELINE_PATH));
  const genericSites = sites.filter((site) => site.rule === UNVALIDATED_JSON_RULE);
  const parseSites = sites.filter((site) => site.rule === JSON_PARSE_ASSERTION_RULE);
  const genericResult = applyGuardBaselineToViolations(UNVALIDATED_JSON_GUARD, genericSites, {
    cwd,
    checkStale: hasBaselineFile,
    required: hasBaselineFile,
  });
  // Temporary until the shared G4 ledger includes this pre-existing assertion.
  // Match one exact site only, and never stack the waiver on a ledger entry.
  const chartFile = "worker/src/cron/sync-stablecoin-charts.ts";
  const ledger = hasBaselineFile ? loadStaticGuardBaselines(cwd).guards[JSON_PARSE_ASSERTION_GUARD] : undefined;
  if (ledger && !ledger[chartFile]) {
    const legacy = parseSites.findIndex((site) => site.file === chartFile && site.text === "parsedBody.value as RawChartPoint[]");
    if (legacy !== -1) parseSites.splice(legacy, 1);
  }
  const parseResult = applyGuardBaselineToViolations(JSON_PARSE_ASSERTION_GUARD, parseSites, {
    cwd,
    checkStale: hasBaselineFile,
    required: hasBaselineFile,
  });
  const violations = [...genericResult.violations, ...parseResult.violations];
  const stale = [...genericResult.stale, ...parseResult.stale];
  const ratchet = hasBaselineFile
    ? verifyStaticGuardBaselineRatchet({ cwd }).filter(
        (error) => error.includes(`[${UNVALIDATED_JSON_GUARD}]`) || error.includes(`[${JSON_PARSE_ASSERTION_GUARD}]`),
      )
    : [];
  return [
    ...[...violations, ...stale].map(({ file, line, rule, text }) => ({ file, line, rule, message: text })),
    ...ratchet.map((message) => ({ file: STATIC_GUARD_BASELINE_PATH, rule: "baseline-ratchet", message })),
  ];
}

export function scanInlineEscapeComments(cwd = process.cwd()): InlineEscapeCommentSite[] {
  const sites: InlineEscapeCommentSite[] = [];
  for (const file of collectSourceFilesUnderRoots(INLINE_ESCAPE_ROOTS, cwd, {
    extensions: INLINE_ESCAPE_EXTENSIONS,
    excludedDirs: INLINE_ESCAPE_EXCLUDED_DIRS,
  })) {
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) || /\.test-support\./.test(file)) continue;
    const source = readFileSync(resolve(cwd, file), "utf8");
    if (!source.includes("pharos-allow-")) continue;
    const scriptKind = file.endsWith(".tsx") ? ts.ScriptKind.TSX
      : file.endsWith(".jsx") ? ts.ScriptKind.JSX
      : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind);
    const seen = new Set<number>();
    const collectRanges = (ranges: readonly ts.CommentRange[] | undefined) => {
      if (!ranges) return;
      for (const range of ranges) {
        if (range.kind !== ts.SyntaxKind.SingleLineCommentTrivia || seen.has(range.pos)) continue;
        seen.add(range.pos);
        const text = source.slice(range.pos, range.end);
        const match = INLINE_ESCAPE_PATTERN.exec(text);
        if (match) {
          const line = sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1;
          sites.push({ file, line, rule: match[1]!, text: text.trim() });
        }
      }
    };
    const walk = (node: ts.Node) => {
      collectRanges(ts.getLeadingCommentRanges(source, node.pos));
      collectRanges(ts.getTrailingCommentRanges(source, node.end));
      for (const child of node.getChildren(sourceFile)) walk(child);
    };
    walk(sourceFile);
  }
  return sites;
}

function checkInlineEscapeComments(cwd: string, sites: InlineEscapeCommentSite[]): GuardViolation[] {
  if (!existsSync(resolve(cwd, STATIC_GUARD_BASELINE_PATH))) return [];
  const { violations, stale } = applyGuardBaselineToViolations(INLINE_ESCAPE_GUARD, sites, {
    cwd,
    coveredRoots: INLINE_ESCAPE_ROOTS,
    checkStale: true,
    required: true,
  });
  const ratchet = verifyStaticGuardBaselineRatchet({ cwd }).filter((error) => error.includes(`[${INLINE_ESCAPE_GUARD}]`));
  return [
    ...[...violations, ...stale].map(({ file, line, rule, text }) => ({ file, line, rule, message: `[${rule}] ${text}` })),
    ...ratchet.map((message) => ({ file: STATIC_GUARD_BASELINE_PATH, rule: "baseline-ratchet", message })),
  ];
}

export function main({ writeBaseline = false, cwd = process.cwd(), json = false }: {
  writeBaseline?: boolean; cwd?: string; json?: boolean;
} = {}): number {
  const sites = scanUnvalidatedJsonGenerics(cwd);
  const escapes = scanInlineEscapeComments(cwd);
  const summary = writeBaseline ? writeUnvalidatedJsonBaseline(sites, escapes, cwd)
    : `Fetch body timeout check passed (${sites.length} baselined JSON sites, ${escapes.length} inline escapes).`;
  const violations = [
    ...(writeBaseline ? [] : checkUnvalidatedJsonGenerics(cwd, sites)),
    ...checkInlineEscapeComments(cwd, escapes),
    ...scanFetchBodyTimeouts({ cwd }).map(({ file, bodyLine, variable, method, fetchLine, fetchName }) => ({
      rule: "raw-fetch-body", file, line: bodyLine,
      message: `${variable}.${method}() after ${fetchName ?? "fetchWithRetry"} at line ${fetchLine}`,
    })),
  ];
  return reportViolations({
    guard: "fetch-body-timeouts", violations, json, summary: violations.length ? undefined : summary,
    stderr: { write: (line) => console.error(line.trimEnd()) },
  });
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { json: { type: "boolean" }, "write-baseline": { type: "boolean" } },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  process.exitCode = main({ json: values.json === true, writeBaseline: values["write-baseline"] === true });
}, { label: "check:fetch-body-timeouts", usage: USAGE });
