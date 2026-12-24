#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getWorkerMigrationFiles } from "../lib/worker-migration-files.mts";
import { posix, resolve } from "node:path";
import { retentionPolicyRegistry, RETENTION_NON_APPEND_TABLES } from "@shared/lib/retention-policy";
import { reportViolations } from "../lib/report-violations.mts";
import { scanSourceGate } from "../lib/source-gate.mts";
import { collectSourceFilesUnderRoots } from "../lib/source-files.mts";
import {
  applyGuardBaselineToViolations,
  normalizeBaselineFilePath,
  STATIC_GUARD_BASELINE_PATH,
  verifyStaticGuardBaselineRatchet,
} from "../lib/static-guard-baseline.mjs";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import ts from "typescript";

export const DEFAULT_SQL_SAFETY_ROOTS = ["worker/src", "worker/scripts", "scripts", "functions", "shared/lib"];
export const SQL_INTERPOLATION_PATTERN = /`\s*(?:UPDATE\s+\$\{|(?:SELECT|DELETE|UPDATE|INSERT|REPLACE)[^`]*(?:FROM|INTO|UPDATE|JOIN)\s+\$\{|(?:SELECT|DELETE|UPDATE|INSERT|REPLACE)[^`]*(?:(?:WHERE|AND|OR|SET)\s+[\w.]+\s*(?:!=|<>|[<>]=?|=|\bLIKE\b|\bBETWEEN\b|\bIN\s*\()|\bVALUES\s*\(|\bORDER\s+BY\b|\bLIMIT\b)\s*['"]?\$\{)/i;
export const SQL_SAFETY_PATTERN = /^\/\/\s*SAFETY:\s*(\S.*)/;
export const SQL_SAFETY_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);

const MIN_ESCAPE_REASON_LEN = 8;

const INSERT_PATTERN =
  /INSERT\s+(?:OR\s+(?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK)\s+|)INTO\s+[\w.]+\s*\(([^()]*)\)\s*VALUES\s*\(/gi;

// R5 single authority: derive heavy tables from shared/lib/retention-policy.ts,
// supplemented only by high-row non-append tables tracked in RETENTION_NON_APPEND_TABLES.
const HEAVY_NON_APPEND_SUPPLEMENT = [
  "stress_signals",
  "stress_signal_history",
  "telegram_deliveries",
] as const;

export const HEAVY_D1_TABLES: ReadonlySet<string> = (() => {
  const tables = new Set<string>(
    retentionPolicyRegistry(
      { batchLimit: 1, runLimit: 1, smallBatchLimit: 1, smallRunLimit: 1 },
      { safetyScoreJournalSec: 1 },
    ).map((policy) => policy.table.toLowerCase()),
  );
  for (const table of HEAVY_NON_APPEND_SUPPLEMENT) {
    if (!Object.hasOwn(RETENTION_NON_APPEND_TABLES, table)) {
      throw new Error(`Heavy-table supplement "${table}" missing from RETENTION_NON_APPEND_TABLES`);
    }
    tables.add(table);
  }
  return tables;
})();

const INDEXED_CLOCK_COLUMNS = new Set([
  "started_at",
  "slot_started_at",
  "timestamp",
  "snapshot_date",
  "recorded_at",
  "attempted_at",
  "fetched_at",
  "updated_at",
  "hour_ts",
  "observed_at",
  "created_at",
  "bucket_start",
]);

const OVERLOAD_WRAPPER_NAMES = new Set([
  "runWithOverloadRetry",
  "batchExecute",
  "executeAtomicBatch",
  "runBoundedPrune",
  "runBoundedPruneGroup",
  "deleteCapped",
  "runRetentionPolicies",
  "readOutlastingResourceWindow",
]);

const OR_CONSTANT_NAME_PATTERN = /SQL|FILTER|WHERE|PREDICATE|CLAUSE/i;
const DB_RECEIVER_NAME_PATTERN = /(?:^db$|^d1$|^database$|Db$|DB$)/;

export type SqlSafetyRule =
  | "interpolation"
  | "insert-arity"
  | "d1-overload-unguarded"
  | "sql-unparenthesized-or"
  | "sql-compound-select-limit"
  | "d1-heavy-table-scan"
  | "d1-unbatched-loop-write"
  | "stale-baseline"
  | "baseline-ratchet";

export interface SqlSafetyViolation {
  file: string;
  line: number;
  text: string;
  root: string;
  rule: SqlSafetyRule;
  snippet?: string;
}

interface SqlInsertArityMismatch {
  line: number;
  columns: number;
  values: number;
}

interface SqlSafetyReport {
  scannedFiles: string[];
  violations: SqlSafetyViolation[];
}

function isTestHelperFile(relPath: string): boolean {
  const normalized = normalizeBaselineFilePath(relPath);
  return /(?:^|\/)(?:test-helpers|test-utils|__mocks__)\//.test(normalized)
    || /(?:^|\/)[^/]*\.test-support\.[cm]?[jt]sx?$/.test(normalized);
}

function isFocusedD1OverloadFile(relPath: string): boolean {
  const normalized = normalizeBaselineFilePath(relPath);
  if (isTestHelperFile(normalized)) return false;
  return (
    normalized.startsWith("worker/src/cron/mint-burn/")
    || normalized.startsWith("worker/src/cron/blacklist/")
    || normalized === "worker/src/cron/sync-blacklist.ts"
    || normalized.startsWith("worker/src/cron/yield-sync/")
    || normalized === "worker/src/lib/alchemy-logs.ts"
    || normalized === "worker/src/lib/mint-burn-pipeline/sync-state.ts"
    || normalized === "worker/src/lib/mint-burn-pipeline/persistence.ts"
  );
}

function isLoopWriteScopedFile(relPath: string): boolean {
  const normalized = normalizeBaselineFilePath(relPath);
  if (isTestHelperFile(normalized)) return false;
  return normalized.startsWith("worker/src/cron/") || normalized.startsWith("worker/src/lib/");
}

/** Preserve offsets but hide SQL strings, quoted identifiers and comments from structure counting. */
function structuralSql(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/g,
    (token) => (token.startsWith("--") || token.startsWith("/*") ? " " : "x").repeat(token.length));
}

function splitTopLevel(text: string): string[] {
  const structure = structuralSql(text);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < structure.length; index++) {
    const char = structure[index];
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.filter((part) => structuralSql(part).trim().length > 0);
}

function readTuple(source: string, openIndex: number): string | null {
  const structure = structuralSql(source);
  let depth = 0;
  for (let index = openIndex; index < structure.length; index++) {
    if (structure[index] === "(") depth++;
    if (structure[index] === ")" && --depth === 0) return source.slice(openIndex + 1, index);
  }
  return null;
}

/** Count named columns versus bound values for every static INSERT tuple. */
export function sqlArityMismatches(sql: string): Array<{ columns: number; values: number }> {
  const mismatches: Array<{ columns: number; values: number }> = [];
  const structure = structuralSql(sql);
  for (const match of structure.matchAll(INSERT_PATTERN)) {
    const columns = splitTopLevel(match[1]!).length;
    let open = match.index + match[0].length - 1;
    while (structure[open] === "(") {
      const tuple = readTuple(sql, open);
      if (tuple === null) break;
      const values = splitTopLevel(tuple).length;
      if (columns !== values) mismatches.push({ columns, values });
      const next = /^\s*,\s*(\()/.exec(structure.slice(open + tuple.length + 2));
      if (!next) break;
      open += tuple.length + 2 + next[0].length - 1;
    }
  }
  return mismatches;
}

/** Only standalone TS string/no-substitution template literals are supported.
 * Dynamic templates, concatenated SQL and INSERT ... SELECT require runtime
 * SQLite coverage. */
export function findInsertArityMismatches(source: string, file = "source.ts"): SqlInsertArityMismatch[] {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  const mismatches: SqlInsertArityMismatch[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
      for (const mismatch of sqlArityMismatches(node.text)) mismatches.push({ line, ...mismatch });
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return mismatches;
}

function bindingPatternContains(pattern: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(pattern)) return pattern.text === name;
  if (ts.isObjectBindingPattern(pattern)) {
    return pattern.elements.some((el) => bindingPatternContains(el.name, name));
  }
  if (ts.isArrayBindingPattern(pattern)) {
    return pattern.elements.some((el) => !ts.isOmittedExpression(el) && bindingPatternContains(el.name, name));
  }
  return false;
}

type LexicalBinding =
  | { kind: "const"; decl: ts.VariableDeclaration; scope: ts.Node }
  | { kind: "var-or-let"; decl: ts.VariableDeclaration; scope: ts.Node }
  | { kind: "param"; decl: ts.ParameterDeclaration; scope: ts.Node }
  | { kind: "import"; decl: ts.ImportSpecifier; importDecl: ts.ImportDeclaration; scope: ts.SourceFile }
  | { kind: "other"; decl: ts.Node; scope: ts.Node };

const TRUSTED_HELPER_MODULES: Record<"buildInClause" | "runChunkedInFilter" | "chunkArray", ReadonlySet<string>> = {
  buildInClause: new Set(["worker/src/lib/d1-primitives", "worker/src/lib/db"]),
  runChunkedInFilter: new Set(["worker/src/lib/db"]),
  chunkArray: new Set(["worker/src/lib/d1-primitives", "worker/src/lib/db"]),
};

function stripModuleExtension(path: string): string {
  return path.replace(/\.(?:[cm]?[jt]sx?)$/, "").replace(/\/index$/, "");
}

function resolveRepoModuleStem(fromRelativePath: string, specifier: string): string | null {
  if (specifier.startsWith("@shared/")) {
    return stripModuleExtension(`shared/${specifier.slice("@shared/".length)}`);
  }
  if (specifier.startsWith(".")) {
    const dir = posix.dirname(normalizeBaselineFilePath(fromRelativePath));
    const joined = posix.normalize(posix.join(dir, specifier));
    if (joined.startsWith("..")) return null;
    return stripModuleExtension(joined);
  }
  return null;
}

function findHoistedVarInScope(fnScope: ts.Node, name: string): ts.VariableDeclaration | null {
  let found: ts.VariableDeclaration | null = null;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (n !== fnScope && ts.isFunctionLike(n)) return;
    if (ts.isVariableDeclarationList(n) && (n.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0) {
      for (const d of n.declarations) {
        if (bindingPatternContains(d.name, name)) {
          found = d;
          return;
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(fnScope);
  return found;
}

function inspectScopeLexicalBinding(scope: ts.Node, name: string, refNode: ts.Node): LexicalBinding | null {
  if (ts.isFunctionLike(scope)) {
    for (const param of scope.parameters) {
      if (bindingPatternContains(param.name, name)) {
        return { kind: "param", decl: param, scope };
      }
    }
    if ((ts.isFunctionExpression(scope) || ts.isFunctionDeclaration(scope)) && scope.name?.text === name) {
      return { kind: "other", decl: scope, scope };
    }
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration && bindingPatternContains(scope.variableDeclaration.name, name)) {
    return { kind: "other", decl: scope.variableDeclaration, scope };
  }
  if (
    (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope))
    && scope.initializer
    && ts.isVariableDeclarationList(scope.initializer)
  ) {
    const isConst = (scope.initializer.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of scope.initializer.declarations) {
      if (!bindingPatternContains(decl.name, name)) continue;
      if (refNode.pos >= decl.pos && refNode.end <= decl.end) continue;
      if (ts.isForOfStatement(scope) && isConst) {
        return { kind: "const", decl, scope };
      }
      return { kind: "var-or-let", decl, scope };
    }
  }
  const statements = ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)
    ? scope.statements
    : null;
  if (!statements) return null;

  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of stmt.declarationList.declarations) {
        if (!bindingPatternContains(decl.name, name)) continue;
        if (refNode.pos >= decl.pos && refNode.end <= decl.end) {
          // Reference inside its own initializer is in TDZ / shadowed, never an outer binding.
          return { kind: "other", decl, scope };
        }
        if (isConst && decl.end <= refNode.pos) {
          return { kind: "const", decl, scope };
        }
        return isConst ? { kind: "other", decl, scope } : { kind: "var-or-let", decl, scope };
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) {
      return { kind: "other", decl: stmt, scope };
    } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === name) {
      return { kind: "other", decl: stmt, scope };
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause && ts.isSourceFile(scope)) {
      const clause = stmt.importClause;
      if (clause.name?.text === name) return { kind: "other", decl: clause, scope };
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb) && nb.name.text === name) return { kind: "other", decl: nb, scope };
      if (nb && ts.isNamedImports(nb)) {
        const match = nb.elements.find((el) => el.name.text === name);
        if (match) return { kind: "import", decl: match, importDecl: stmt, scope };
      }
    }
  }
  return null;
}

function resolveLexicalBinding(refNode: ts.Node, name: string): LexicalBinding | null {
  let scope: ts.Node | undefined = refNode.parent;
  while (scope) {
    const found = inspectScopeLexicalBinding(scope, name, refNode);
    if (found) return found;
    if (ts.isFunctionLike(scope) || ts.isSourceFile(scope)) {
      const hoisted = findHoistedVarInScope(scope, name);
      if (hoisted) return { kind: "var-or-let", decl: hoisted, scope };
    }
    scope = scope.parent;
  }
  return null;
}

function findLocalConstInitializer(node: ts.Node, name: string): { decl: ts.VariableDeclaration; scope: ts.Node } | null {
  const binding = resolveLexicalBinding(node, name);
  if (binding?.kind !== "const") return null;
  return { decl: binding.decl, scope: binding.scope };
}

function isIdentifierBoundLocally(node: ts.Node, name: string, stopBefore?: ts.Node): boolean {
  let scope: ts.Node | undefined = node.parent;
  while (scope && scope !== stopBefore) {
    if (inspectScopeLexicalBinding(scope, name, node)) return true;
    if ((ts.isFunctionLike(scope) || ts.isSourceFile(scope)) && findHoistedVarInScope(scope, name)) return true;
    scope = scope.parent;
  }
  return false;
}

function unwrapTransparentExpr(expr: ts.Expression): ts.Expression {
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

function collectAssignmentTargets(target: ts.Expression, out: ts.Expression[]): void {
  const current = unwrapTransparentExpr(target);
  if (ts.isArrayLiteralExpression(current)) {
    for (const el of current.elements) {
      if (ts.isSpreadElement(el)) collectAssignmentTargets(el.expression, out);
      else if (!ts.isOmittedExpression(el)) collectAssignmentTargets(el, out);
    }
  } else if (ts.isObjectLiteralExpression(current)) {
    for (const prop of current.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) out.push(prop.name);
      else if (ts.isPropertyAssignment(prop)) collectAssignmentTargets(prop.initializer, out);
      else if (ts.isSpreadAssignment(prop)) collectAssignmentTargets(prop.expression, out);
    }
  } else if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    collectAssignmentTargets(current.left, out);
  } else {
    out.push(current);
  }
}

function isBindingReassigned(scope: ts.Node, decl: ts.Node, name: string): boolean {
  let mutated = false;
  const checkTarget = (expr: ts.Expression): void => {
    const targets: ts.Expression[] = [];
    collectAssignmentTargets(expr, targets);
    for (const target of targets) {
      if (ts.isIdentifier(target) && target.text === name && resolveLexicalBinding(target, name)?.decl === decl) {
        mutated = true;
        return;
      }
    }
  };
  const walk = (n: ts.Node): void => {
    if (mutated) return;
    if (
      ts.isBinaryExpression(n)
      && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      checkTarget(n.left);
    } else if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
      && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      checkTarget(n.operand);
    } else if (
      (ts.isForInStatement(n) || ts.isForOfStatement(n))
      && !ts.isVariableDeclarationList(n.initializer)
    ) {
      checkTarget(n.initializer);
    }
    ts.forEachChild(n, walk);
  };
  walk(scope);
  return mutated;
}

function isMutatingPropertyTarget(expr: ts.Expression, decl: ts.Node, varName: string, propName: string): boolean {
  const current = unwrapTransparentExpr(expr);
  if (ts.isPropertyAccessExpression(current)) {
    const recv = unwrapTransparentExpr(current.expression);
    return (
      current.name.text === propName
      && ts.isIdentifier(recv)
      && recv.text === varName
      && resolveLexicalBinding(recv, varName)?.decl === decl
    );
  }
  if (ts.isElementAccessExpression(current)) {
    const recv = unwrapTransparentExpr(current.expression);
    if (
      !ts.isIdentifier(recv)
      || recv.text !== varName
      || resolveLexicalBinding(recv, varName)?.decl !== decl
    ) {
      return false;
    }
    const arg = unwrapTransparentExpr(current.argumentExpression);
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      return arg.text === propName;
    }
    // Any dynamic key write (e.g. `c[k] = ...`) may mutate `propName`.
    return true;
  }
  return false;
}

function isObjectPropertyMutated(scope: ts.Node, decl: ts.Node, varName: string, propName: string): boolean {
  let mutated = false;
  const checkTargets = (expr: ts.Expression): void => {
    const targets: ts.Expression[] = [];
    collectAssignmentTargets(expr, targets);
    for (const target of targets) {
      if (isMutatingPropertyTarget(target, decl, varName, propName)) {
        mutated = true;
        return;
      }
    }
  };
  const walk = (n: ts.Node): void => {
    if (mutated) return;
    if (
      ts.isBinaryExpression(n)
      && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      checkTargets(n.left);
      if (mutated) return;
    }
    if (
      (ts.isForInStatement(n) || ts.isForOfStatement(n))
      && !ts.isVariableDeclarationList(n.initializer)
    ) {
      checkTargets(n.initializer);
      if (mutated) return;
    }
    if (ts.isDeleteExpression(n) && isMutatingPropertyTarget(n.expression, decl, varName, propName)) {
      mutated = true;
      return;
    }
    if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
      && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
      && isMutatingPropertyTarget(n.operand, decl, varName, propName)
    ) {
      mutated = true;
      return;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)) {
      const obj = n.expression.expression.text;
      const method = n.expression.name.text;
      const mutatesFirstArg =
        (obj === "Object" && (method === "assign" || method === "defineProperty" || method === "defineProperties"))
        || (obj === "Reflect" && (method === "set" || method === "defineProperty" || method === "deleteProperty"));
      const firstArg = n.arguments[0] ? unwrapTransparentExpr(n.arguments[0]) : undefined;
      if (
        mutatesFirstArg
        && firstArg
        && ts.isIdentifier(firstArg)
        && firstArg.text === varName
        && resolveLexicalBinding(firstArg, varName)?.decl === decl
      ) {
        mutated = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(scope);
  return mutated;
}

interface HelperResolutionContext {
  relativePath: string;
  cwd: string;
}

function isTrustedHelperReference(
  refNode: ts.Identifier,
  canonicalName: keyof typeof TRUSTED_HELPER_MODULES,
  ctx: HelperResolutionContext,
): boolean {
  const allowedModules = TRUSTED_HELPER_MODULES[canonicalName];
  const binding = resolveLexicalBinding(refNode, refNode.text);
  if (!binding) return false;
  if (binding.kind === "import") {
    const exportedName = binding.decl.propertyName?.text ?? binding.decl.name.text;
    if (exportedName !== canonicalName) return false;
    if (!ts.isStringLiteral(binding.importDecl.moduleSpecifier)) return false;
    const resolvedStem = resolveRepoModuleStem(ctx.relativePath, binding.importDecl.moduleSpecifier.text);
    return resolvedStem !== null && allowedModules.has(resolvedStem);
  }
  if (
    binding.kind === "other"
    && ts.isSourceFile(binding.scope)
    && ts.isFunctionDeclaration(binding.decl)
    && binding.decl.name?.text === canonicalName
    && binding.decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  ) {
    return allowedModules.has(stripModuleExtension(normalizeBaselineFilePath(ctx.relativePath)));
  }
  return false;
}

function isArrayTypeAnnotation(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  if (ts.isArrayTypeNode(typeNode) || ts.isTupleTypeNode(typeNode)) return true;
  if (ts.isParenthesizedTypeNode(typeNode)) return isArrayTypeAnnotation(typeNode.type);
  if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword) {
    return isArrayTypeAnnotation(typeNode.type);
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    return typeNode.typeName.text === "Array" || typeNode.typeName.text === "ReadonlyArray";
  }
  return false;
}

function unwrapConstOrParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (true) {
    if (ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
      continue;
    }
    if (
      ts.isAsExpression(current)
      && ts.isTypeReferenceNode(current.type)
      && ts.isIdentifier(current.type.typeName)
      && current.type.typeName.text === "const"
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

const exportedArrayConstCache = new Map<string, boolean>();

function resolveExistingRepoTsFile(cwd: string, stem: string): string | null {
  for (const ext of [".ts", ".tsx", ".mts", "/index.ts"]) {
    const rel = `${stem}${ext}`;
    if (existsSync(resolve(cwd, rel))) return rel;
  }
  return null;
}

function isExportedProvenArrayConst(
  ctx: HelperResolutionContext,
  importDecl: ts.ImportDeclaration,
  exportedName: string,
): boolean {
  if (!ts.isStringLiteral(importDecl.moduleSpecifier)) return false;
  const stem = resolveRepoModuleStem(ctx.relativePath, importDecl.moduleSpecifier.text);
  if (!stem) return false;
  const cacheKey = `${ctx.cwd}::${stem}::${exportedName}`;
  const cached = exportedArrayConstCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const targetRel = resolveExistingRepoTsFile(ctx.cwd, stem);
  if (!targetRel) {
    exportedArrayConstCache.set(cacheKey, false);
    return false;
  }
  exportedArrayConstCache.set(cacheKey, false);
  const content = readFileSync(resolve(ctx.cwd, targetRel), "utf8");
  const targetAst = ts.createSourceFile(targetRel, content, ts.ScriptTarget.Latest, true);
  let result = false;
  for (const stmt of targetAst.statements) {
    if (
      ts.isVariableStatement(stmt)
      && (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      && stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === exportedName && decl.initializer) {
          result = isProvenArrayExpression(decl.initializer, { relativePath: targetRel, cwd: ctx.cwd });
        }
      }
    }
  }
  exportedArrayConstCache.set(cacheKey, result);
  return result;
}

const ARRAY_PRESERVING_METHODS = new Set([
  "filter", "slice", "map", "concat", "flat", "flatMap", "sort", "reverse", "toSorted", "toReversed",
]);

function isProvenArrayExpression(
  expr: ts.Expression,
  ctx: HelperResolutionContext,
  visited = new Set<ts.Node>(),
): boolean {
  const current = unwrapConstOrParens(expr);
  if (ts.isArrayLiteralExpression(current)) return true;
  if (
    (ts.isNewExpression(current) || ts.isCallExpression(current))
    && ts.isIdentifier(current.expression)
    && current.expression.text === "Array"
    && !isIdentifierBoundLocally(current, "Array")
  ) {
    return true;
  }
  if (ts.isCallExpression(current)) {
    if (ts.isIdentifier(current.expression) && isTrustedHelperReference(current.expression, "chunkArray", ctx)) {
      return true;
    }
    if (ts.isPropertyAccessExpression(current.expression)) {
      const recv = current.expression.expression;
      const method = current.expression.name.text;
      if (
        ts.isIdentifier(recv)
        && recv.text === "Array"
        && (method === "from" || method === "of")
        && !isIdentifierBoundLocally(recv, "Array")
      ) {
        return true;
      }
      if (
        ts.isIdentifier(recv)
        && recv.text === "Object"
        && (method === "keys" || method === "values" || method === "entries")
        && !isIdentifierBoundLocally(recv, "Object")
      ) {
        return true;
      }
      if (
        ts.isIdentifier(recv)
        && recv.text === "Object"
        && method === "freeze"
        && !isIdentifierBoundLocally(recv, "Object")
        && current.arguments.length >= 1
      ) {
        return isProvenArrayExpression(current.arguments[0]!, ctx, visited);
      }
      if (ARRAY_PRESERVING_METHODS.has(method)) {
        return isProvenArrayExpression(recv, ctx, visited);
      }
    }
  }
  if (ts.isIdentifier(current)) {
    const binding = resolveLexicalBinding(current, current.text);
    if (!binding || visited.has(binding.decl)) return false;
    visited.add(binding.decl);
    if (binding.kind === "param") {
      if (!ts.isIdentifier(binding.decl.name)) return false;
      if (isBindingReassigned(binding.scope, binding.decl, current.text)) return false;
      if (isObjectPropertyMutated(binding.scope, binding.decl, current.text, "map")) return false;
      if (isArrayTypeAnnotation(binding.decl.type)) return true;
      // First simple-identifier callback param of `chunkArray(...).map((chunk) => ...)` / `.flatMap` / `.forEach`.
      const fn = binding.scope;
      if (
        (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
        && fn.parameters[0] === binding.decl
        && ts.isCallExpression(fn.parent)
        && fn.parent.arguments[0] === fn
        && ts.isPropertyAccessExpression(fn.parent.expression)
        && (fn.parent.expression.name.text === "map"
          || fn.parent.expression.name.text === "flatMap"
          || fn.parent.expression.name.text === "forEach")
      ) {
        const chunkCall = unwrapConstOrParens(fn.parent.expression.expression);
        return (
          ts.isCallExpression(chunkCall)
          && ts.isIdentifier(chunkCall.expression)
          && isTrustedHelperReference(chunkCall.expression, "chunkArray", ctx)
        );
      }
      return false;
    }
    if (binding.kind === "const") {
      if (!ts.isIdentifier(binding.decl.name)) return false;
      if (isObjectPropertyMutated(binding.scope, binding.decl, current.text, "map")) return false;
      if (ts.isForOfStatement(binding.scope)) {
        const iter = unwrapConstOrParens(binding.scope.expression);
        return (
          ts.isCallExpression(iter)
          && ts.isIdentifier(iter.expression)
          && isTrustedHelperReference(iter.expression, "chunkArray", ctx)
        );
      }
      return !!binding.decl.initializer && isProvenArrayExpression(binding.decl.initializer, ctx, visited);
    }
    if (binding.kind === "import") {
      const exportedName = binding.decl.propertyName?.text ?? binding.decl.name.text;
      return isExportedProvenArrayConst(ctx, binding.importDecl, exportedName);
    }
  }
  return false;
}

function returnsQuestionMarkLiteral(fn: ts.Expression): boolean {
  if (ts.isArrowFunction(fn)) {
    if (ts.isStringLiteral(fn.body)) return fn.body.text.trim() === "?";
    if (ts.isBlock(fn.body) && fn.body.statements.length === 1) {
      const only = fn.body.statements[0]!;
      return ts.isReturnStatement(only) && !!only.expression && ts.isStringLiteral(only.expression)
        && only.expression.text.trim() === "?";
    }
  }
  return false;
}

function isArrayConstructorReceiver(expr: ts.Expression, refNode: ts.Node): boolean {
  const current = unwrapConstOrParens(expr);
  return (
    (ts.isNewExpression(current) || ts.isCallExpression(current))
    && ts.isIdentifier(current.expression)
    && current.expression.text === "Array"
    && !isIdentifierBoundLocally(refNode, "Array")
  );
}

function isQuestionMarkPlaceholderBuilder(
  expr: ts.Expression,
  refNode: ts.Node,
  ctx: HelperResolutionContext,
): boolean {
  const current = unwrapConstOrParens(expr);
  if (!ts.isCallExpression(current) || !ts.isPropertyAccessExpression(current.expression)) return false;
  if (current.expression.name.text !== "join") return false;
  if (current.arguments.length !== 1) return false;
  const sepArg = current.arguments[0]!;
  if (!ts.isStringLiteral(sepArg) || !/^\s*,\s*$/.test(sepArg.text)) return false;

  const receiver = current.expression.expression;
  if (!ts.isCallExpression(receiver) || !ts.isPropertyAccessExpression(receiver.expression)) return false;
  const method = receiver.expression.name.text;
  if (method === "fill" && receiver.arguments.length === 1) {
    const fillArg = receiver.arguments[0]!;
    return ts.isStringLiteral(fillArg) && fillArg.text.trim() === "?"
      && isArrayConstructorReceiver(receiver.expression.expression, refNode);
  }
  if (method === "map" && receiver.arguments.length >= 1) {
    return returnsQuestionMarkLiteral(receiver.arguments[0]!)
      && isProvenArrayExpression(receiver.expression.expression, ctx);
  }
  if (
    method === "from"
    && ts.isIdentifier(receiver.expression.expression)
    && receiver.expression.expression.text === "Array"
    && !isIdentifierBoundLocally(refNode, "Array")
    && receiver.arguments.length >= 2
  ) {
    return returnsQuestionMarkLiteral(receiver.arguments[1]!);
  }
  return false;
}

function isBuildInClauseExpr(expr: ts.Expression, ctx: HelperResolutionContext): boolean {
  const current = unwrapConstOrParens(expr);
  if (ts.isConditionalExpression(current)) {
    return isBuildInClauseExpr(current.whenTrue, ctx) && isBuildInClauseExpr(current.whenFalse, ctx);
  }
  if (ts.isObjectLiteralExpression(current)) {
    const sqlProp = current.properties.find(
      (p): p is ts.PropertyAssignment =>
        ts.isPropertyAssignment(p)
        && ((ts.isIdentifier(p.name) && p.name.text === "sql") || (ts.isStringLiteral(p.name) && p.name.text === "sql")),
    );
    if (!sqlProp || !ts.isStringLiteral(sqlProp.initializer)) return false;
    const trimmed = sqlProp.initializer.text.trim();
    return /^NULL$/i.test(trimmed) || trimmed.split(",").every((part) => part.trim() === "?");
  }
  if (!ts.isCallExpression(current) || !ts.isIdentifier(current.expression)) {
    return false;
  }
  return isTrustedHelperReference(current.expression, "buildInClause", ctx);
}

function isRunChunkedInFilterParam(
  expr: ts.Expression,
  template: ts.TemplateExpression,
  ctx: HelperResolutionContext,
): boolean {
  if (!ts.isIdentifier(expr)) return false;
  let current: ts.Node | undefined = template.parent;
  while (current) {
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && current.parameters.length >= 1) {
      const firstParam = current.parameters[0]!;
      if (
        ts.isIdentifier(firstParam.name)
        && firstParam.name.text === expr.text
        && ts.isCallExpression(current.parent)
        && current.parent.arguments[1] === current
        && ts.isIdentifier(current.parent.expression)
      ) {
        if (resolveLexicalBinding(expr, expr.text)?.decl !== firstParam) return false;
        if (isBindingReassigned(current, firstParam, expr.text)) return false;
        return isTrustedHelperReference(current.parent.expression, "runChunkedInFilter", ctx);
      }
    }
    current = current.parent;
  }
  return false;
}

function isPureStaticLiteralValue(expr: ts.Expression, refNode: ts.Node, visited = new Set<ts.Node>()): boolean {
  const current = unwrapConstOrParens(expr);
  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current) || ts.isNumericLiteral(current)) {
    return true;
  }
  if (ts.isConditionalExpression(current)) {
    return isPureStaticLiteralValue(current.whenTrue, refNode, visited)
      && isPureStaticLiteralValue(current.whenFalse, refNode, visited);
  }
  if (
    ts.isPropertyAccessExpression(current)
    && ts.isIdentifier(current.expression)
    && current.expression.text === "Number"
    && (current.name.text === "MAX_SAFE_INTEGER" || current.name.text === "MIN_SAFE_INTEGER")
    && !isIdentifierBoundLocally(refNode, "Number")
  ) {
    return true;
  }
  if (ts.isIdentifier(current)) {
    const found = findLocalConstInitializer(refNode, current.text);
    if (!found || !ts.isIdentifier(found.decl.name) || !found.decl.initializer || visited.has(found.decl)) {
      return false;
    }
    visited.add(found.decl);
    return isPureStaticLiteralValue(found.decl.initializer, found.decl, visited);
  }
  return false;
}

function isStaticLiteralConst(expr: ts.Expression, template: ts.TemplateExpression): boolean {
  return isPureStaticLiteralValue(expr, template);
}

function isSafeInPlaceholderExpression(
  expr: ts.Expression,
  template: ts.TemplateExpression,
  ctx: HelperResolutionContext,
): boolean {
  const current = unwrapConstOrParens(expr);
  if (isQuestionMarkPlaceholderBuilder(current, template, ctx) || isRunChunkedInFilterParam(current, template, ctx)) return true;
  if (ts.isPropertyAccessExpression(current) && current.name.text === "sql") {
    if (isBuildInClauseExpr(current.expression, ctx)) return true;
    if (ts.isIdentifier(current.expression)) {
      const found = findLocalConstInitializer(template, current.expression.text);
      if (
        found
        && ts.isIdentifier(found.decl.name)
        && found.decl.initializer
        && !isObjectPropertyMutated(found.scope, found.decl, current.expression.text, "sql")
        && isBuildInClauseExpr(found.decl.initializer, ctx)
      ) {
        return true;
      }
    }
  }
  if (ts.isIdentifier(current)) {
    const found = findLocalConstInitializer(template, current.text);
    if (!found?.decl.initializer) return false;
    if (ts.isIdentifier(found.decl.name)) {
      if (isQuestionMarkPlaceholderBuilder(found.decl.initializer, found.decl, ctx)) return true;
      if (
        ts.isPropertyAccessExpression(found.decl.initializer)
        && found.decl.initializer.name.text === "sql"
        && isBuildInClauseExpr(found.decl.initializer.expression, ctx)
      ) {
        return true;
      }
    } else if (ts.isObjectBindingPattern(found.decl.name) && isBuildInClauseExpr(found.decl.initializer, ctx)) {
      const element = found.decl.name.elements.find((el) => ts.isIdentifier(el.name) && el.name.text === current.text);
      const propName = element?.propertyName
        ? (ts.isIdentifier(element.propertyName) ? element.propertyName.text : null)
        : current.text;
      if (propName === "sql") return true;
    }
  }
  return false;
}

/** Strip SQL comments while keeping quoted literals intact so `'/*'` or `'--'` inside quotes never hides later SQL. */
function stripSqlCommentsOutsideQuotes(sql: string): string {
  return sql.replace(
    /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => (token.startsWith("--") || token.startsWith("/*") ? " " : token),
  );
}

function structuralSqlPreservingSpans(sql: string): string {
  return sql.replace(
    /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => {
      if (token.startsWith("--") || token.startsWith("/*")) return " ".repeat(token.length);
      if (!token.includes("${}")) return "x".repeat(token.length);
      return ` ${"${}"}${" ".repeat(Math.max(0, token.length - 4))}`;
    },
  );
}

/** Extract the SQL tokens in the same paren/statement scope preceding `before`, masking closed nested `(...)`. */
function sameScopePrefix(before: string): string {
  let depth = 0;
  let scopeStart = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) {
        scopeStart = i + 1;
        break;
      }
      depth--;
    } else if (ch === ";" && depth === 0) {
      scopeStart = i + 1;
      break;
    }
  }
  const slice = before.slice(scopeStart);
  let out = "";
  let d = 0;
  for (const ch of slice) {
    if (ch === "(") {
      d++;
      out += " ";
    } else if (ch === ")") {
      d = Math.max(0, d - 1);
      out += " ";
    } else {
      out += d === 0 ? ch : " ";
    }
  }
  return out;
}

function hasUnsafeClauseContextAtPosition(cleaned: string, checkPos: number): boolean {
  const scope = sameScopePrefix(cleaned.slice(0, checkPos));

  // Inside BETWEEN lower or upper bound (`BETWEEN <lower> AND <upper>`).
  const lastBetween = scope.search(/\bBETWEEN\b(?![\s\S]*\bBETWEEN\b)/i);
  if (lastBetween >= 0) {
    const betweenTail = scope.slice(lastBetween + "BETWEEN".length);
    const hasTerminator =
      /[,;]/.test(betweenTail)
      || /\b(?:OR|ORDER|GROUP|HAVING|LIMIT|OFFSET|UNION|INTERSECT|EXCEPT|WHERE|SET|WHEN|THEN|ELSE|END)\b/i.test(betweenTail);
    if (!hasTerminator) {
      const andCount = [...betweenTail.matchAll(/\bAND\b/gi)].length;
      if (andCount <= 1) return true;
    }
  }

  // Inside ORDER BY clause (any column, expression, or direction on any column).
  const lastOrderBy = scope.search(/\bORDER\s+BY\b(?![\s\S]*\bORDER\s+BY\b)/i);
  if (lastOrderBy >= 0) {
    const orderTail = scope.slice(lastOrderBy);
    if (!/\b(?:LIMIT|OFFSET|UNION|INTERSECT|EXCEPT|FETCH|FOR|WINDOW)\b/i.test(orderTail)) {
      return true;
    }
  }

  // Inside LIMIT or OFFSET clause.
  const lastLimitOrOffset = scope.search(/\b(?:LIMIT|OFFSET)\b(?![\s\S]*\b(?:LIMIT|OFFSET)\b)/i);
  if (lastLimitOrOffset >= 0) {
    const limitTail = scope.slice(lastLimitOrOffset);
    if (!/\b(?:UNION|INTERSECT|EXCEPT|FOR)\b/i.test(limitTail)) {
      return true;
    }
  }

  return false;
}

/**
 * Inspect each remaining dynamic `${}` span inside its enclosing SQL clause so
 * later VALUES tuple fields, later IN list members, BETWEEN operands (including
 * grouped predicates and parenthesized expressions), ORDER BY columns/directions,
 * and LIMIT/OFFSET expressions cannot slip past the regex.
 */
function hasUnsafeDynamicClauseInterpolation(sql: string): boolean {
  if (!/^\s*(?:SELECT|DELETE|UPDATE|INSERT|REPLACE)\b/i.test(sql)) return false;
  const cleaned = structuralSqlPreservingSpans(sql);
  let searchFrom = 0;
  while (searchFrom < cleaned.length) {
    const pos = cleaned.indexOf("${}", searchFrom);
    if (pos === -1) break;
    searchFrom = pos + 3;
    const before = cleaned.slice(0, pos);

    // Check clause context at the span itself first (catches grouped predicates
    // like `WHERE (x BETWEEN ? AND ${x})`), then walk outward through each
    // enclosing expression paren (stopping at `;` or `(SELECT`/`(WITH` subqueries).
    if (hasUnsafeClauseContextAtPosition(cleaned, pos)) return true;

    let depth = 0;
    for (let i = before.length - 1; i >= 0; i--) {
      const ch = before[i];
      if (ch === ")") depth++;
      else if (ch === ";" && depth === 0) break;
      else if (ch === "(") {
        if (depth === 0) {
          const beforeOpen = before.slice(0, i).trimEnd();
          const insideOpen = before.slice(i + 1).trimStart();
          if (/^(?:SELECT|WITH)\b/i.test(insideOpen)) break;
          if (/\bIN$/i.test(beforeOpen)) return true;
          if (/\bVALUES[\s,]*$/i.test(sameScopePrefix(beforeOpen))) return true;
          if (hasUnsafeClauseContextAtPosition(cleaned, i)) return true;
        } else {
          depth--;
        }
      }
    }
  }
  return false;
}

function hasGuardedInterpolation(template: ts.TemplateExpression): boolean {
  let statement: ts.Node = template;
  while (statement.parent && !ts.isBlock(statement.parent) && !ts.isSourceFile(statement.parent)) {
    if (ts.isFunctionLike(statement)) return false;
    statement = statement.parent;
  }
  const parent = statement.parent;
  if (!parent || (!ts.isBlock(parent) && !ts.isSourceFile(parent))) return false;
  const index = parent.statements.findIndex((entry) => entry === statement);
  const guard = parent.statements[index - 1];
  if (!guard || !ts.isIfStatement(guard) || guard.elseStatement) return false;
  const condition = guard.expression;
  if (!ts.isPrefixUnaryExpression(condition) || condition.operator !== ts.SyntaxKind.ExclamationToken) return false;
  const check = condition.operand;
  if (!ts.isCallExpression(check) || !ts.isPropertyAccessExpression(check.expression)
    || check.expression.name.text !== "has" || check.arguments.length !== 1) return false;
  const rejection = guard.thenStatement;
  const throws = ts.isThrowStatement(rejection)
    || (ts.isBlock(rejection) && rejection.statements.length === 1 && ts.isThrowStatement(rejection.statements[0]));
  if (!throws) return false;
  const checked = check.arguments[0];
  if (!ts.isIdentifier(checked)) return false;
  return template.templateSpans.every((span) => ts.isIdentifier(span.expression) && span.expression.text === checked.text);
}

function hasReviewedComment(
  target: ts.Node,
  sourceFile: ts.SourceFile,
  pattern: RegExp,
  minReasonLen = 0,
): boolean {
  const matchesAt = (position: number): boolean => (
    ts.getLeadingCommentRanges(sourceFile.text, position) ?? []
  ).some((comment) => {
    if (comment.kind !== ts.SyntaxKind.SingleLineCommentTrivia) return false;
    const match = pattern.exec(sourceFile.text.slice(comment.pos, comment.end));
    if (!match) return false;
    return minReasonLen === 0 || (match[1]?.trim().length ?? 0) >= minReasonLen;
  });
  let node: ts.Node = target;
  while (!ts.isBlock(node) && !ts.isSourceFile(node)) {
    if (matchesAt(node.getFullStart())) return true;
    // A review before `.prepare(...)` / `.run()` belongs to this call, not the receiver's statement.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && matchesAt(node.expression.expression.end)) return true;
    if (ts.isStatement(node) || !node.parent) break;
    node = node.parent;
  }
  return false;
}

function hasSafetyReview(template: ts.TemplateExpression, sourceFile: ts.SourceFile): boolean {
  return hasReviewedComment(template, sourceFile, SQL_SAFETY_PATTERN, MIN_ESCAPE_REASON_LEN);
}

function extractSqlFromExpression(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      text += ` __expr__ ${span.literal.text}`;
    }
    return text;
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return extractSqlFromExpression(node.expression);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractSqlFromExpression(node.left);
    const right = extractSqlFromExpression(node.right);
    if (left !== null && right !== null) return `${left}${right}`;
  }
  return null;
}

function hasTopLevelSqlOr(sql: string): boolean {
  const cleaned = structuralSql(sql).replace(
    /\bINSERT\s+OR\s+(?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK)\b/gi,
    "INSERT   ",
  );
  let depth = 0;
  let tokenStart = -1;
  for (let i = 0; i <= cleaned.length; i++) {
    const ch = cleaned[i] ?? " ";
    if (ch === "(") {
      depth++;
      tokenStart = -1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      tokenStart = -1;
      continue;
    }
    const isWord = /[A-Za-z0-9_]/.test(ch);
    if (isWord) {
      if (tokenStart < 0) tokenStart = i;
    } else if (tokenStart >= 0) {
      if (depth === 0 && cleaned.slice(tokenStart, i).toUpperCase() === "OR") {
        return true;
      }
      tokenStart = -1;
    }
  }
  return false;
}

function collectOrPredicateConstantsFromAst(sourceFile: ts.SourceFile, out: Set<string>): void {
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && OR_CONSTANT_NAME_PATTERN.test(node.name.text)) {
      const sql = extractSqlFromExpression(node.initializer);
      if (sql && hasTopLevelSqlOr(sql)) {
        out.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

const defaultOrPredicateCache = new Map<string, ReadonlySet<string>>();

function getDefaultOrPredicateConstants(cwd: string): ReadonlySet<string> {
  const cached = defaultOrPredicateCache.get(cwd);
  if (cached) return cached;
  const names = new Set<string>();
  const files = collectSourceFilesUnderRoots(DEFAULT_SQL_SAFETY_ROOTS, cwd, {
    extensions: SQL_SAFETY_EXTENSIONS,
  });
  for (const relPath of files) {
    const absPath = resolve(cwd, relPath);
    if (!existsSync(absPath)) continue;
    const content = ts.sys.readFile(absPath);
    if (!content || !/\bOR\b/i.test(content) || !OR_CONSTANT_NAME_PATTERN.test(content)) continue;
    const ast = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, false);
    collectOrPredicateConstantsFromAst(ast, names);
  }
  defaultOrPredicateCache.set(cwd, names);
  return names;
}

function findPrepareCallInChain(expr: ts.Expression): ts.CallExpression | null {
  let current: ts.Expression = expr;
  while (true) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
      || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
      continue;
    }
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      if (current.expression.name.text === "prepare") {
        return current;
      }
      current = current.expression.expression;
      continue;
    }
    return null;
  }
}

function isDbBatchReceiver(expr: ts.Expression): boolean {
  let current: ts.Expression = expr;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  if (ts.isIdentifier(current)) {
    return DB_RECEIVER_NAME_PATTERN.test(current.text);
  }
  if (ts.isPropertyAccessExpression(current)) {
    return DB_RECEIVER_NAME_PATTERN.test(current.name.text);
  }
  return false;
}

function isInsideOverloadWrapper(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      if (ts.isIdentifier(callee) && OVERLOAD_WRAPPER_NAMES.has(callee.text)) {
        return true;
      }
      if (ts.isPropertyAccessExpression(callee) && OVERLOAD_WRAPPER_NAMES.has(callee.name.text)) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

function isInsideSameFunctionLoop(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isFunctionLike(current)) return false;
    if (
      ts.isForStatement(current)
      || ts.isForOfStatement(current)
      || ts.isForInStatement(current)
      || ts.isWhileStatement(current)
      || ts.isDoStatement(current)
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function indexedDeleteColumns(): { full: Map<string, Set<string>>; notNullEq: Map<string, Set<string>> } {
  const dir = new URL("../../worker/migrations/", import.meta.url);
  const db = new DatabaseSync(":memory:");
  try {
    for (const file of getWorkerMigrationFiles(fileURLToPath(dir))) db.exec(readFileSync(new URL(file, dir), "utf8"));
    const full = new Map<string, Set<string>>();
    const notNullEq = new Map<string, Set<string>>();
    const primary = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk");
    const indexes = db.prepare("SELECT name, partial FROM pragma_index_list(?)");
    const columns = db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno");
    const indexSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?");
    for (const table of HEAVY_D1_TABLES) {
      const fullCols = new Set<string>();
      const eqCols = new Set<string>();
      const [firstPk] = primary.all(table);
      if (typeof firstPk?.name === "string") fullCols.add(firstPk.name.toLowerCase());
      for (const idx of indexes.all(table)) {
        const [firstCol] = columns.all(idx.name);
        if (typeof firstCol?.name !== "string") continue;
        const col = firstCol.name.toLowerCase();
        if (idx.partial === 0) {
          fullCols.add(col);
        } else {
          const def = indexSql.get(idx.name);
          const sql = typeof def?.sql === "string" ? def.sql : "";
          const whereMatch = /\bWHERE\s+([\s\S]+)$/i.exec(sql);
          if (whereMatch && new RegExp(`^\\(?\\s*${col}\\s+IS\\s+NOT\\s+NULL\\s*\\)?\\s*;?$`, "i").test(whereMatch[1]!.trim())) {
            eqCols.add(col);
          }
        }
      }
      full.set(table, fullCols);
      notNullEq.set(table, eqCols);
    }
    return { full, notNullEq };
  } finally {
    db.close();
  }
}

let deleteIndexes: ReturnType<typeof indexedDeleteColumns> | undefined;
const SELECT_STAR_PK_COLUMNS = new Set(["id", "event_id", "update_id", "snapshot_token", "key"]);

function extractWhereClause(sql: string): string | null {
  const whereMatch = /\bWHERE\b/i.exec(sql);
  if (!whereMatch) return null;
  const rest = sql.slice(whereMatch.index + whereMatch[0].length);
  const tailMatch = /\b(?:GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING)\b/i.exec(rest);
  return tailMatch ? rest.slice(0, tailMatch.index) : rest;
}

function checkSqlQueryRules(
  node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression,
  sql: string,
  sourceFile: ts.SourceFile,
  relativePath: string,
  root: string,
  lines: readonly string[],
  violations: SqlSafetyViolation[],
): void {
  const s = structuralSql(sql);
  if (!/\b(?:SELECT|DELETE|UPDATE|INSERT)\b/i.test(s)) return;
  const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const lineText = lines[line - 1]?.trim() ?? "";

  // G3-c: D1 5-term compound SELECT limit (SQLITE_MAX_COMPOUND_SELECT = 5 => >= 5 operators = >= 6 terms)
  if (/\bSELECT\b/i.test(s)) {
    const compoundOps = s.match(/\b(?:UNION|INTERSECT|EXCEPT)\b/gi);
    if (compoundOps && compoundOps.length >= 5) {
      violations.push({
        file: relativePath,
        line,
        text: `${lineText} (compound SELECT has ${compoundOps.length + 1} terms; Cloudflare D1 limit is 5)`,
        root,
        rule: "sql-compound-select-limit",
      });
    }
  }

  // G3-d: Heavy-table scans, unbounded deletes, unindexed clock COALESCE, and cache prefix LIKE
  if (isTestHelperFile(relativePath)) {
    return;
  }

  const emittedScanReasons = new Set<string>();
  const pushScan = (reason: string): void => {
    if (emittedScanReasons.has(reason)) return;
    emittedScanReasons.add(reason);
    violations.push({
      file: relativePath,
      line,
      text: `${lineText} (${reason})`,
      root,
      rule: "d1-heavy-table-scan",
      snippet: `${reason} ${node.getText(sourceFile)}`,
    });
  };

  // G3-d(1): Unbounded DELETE on heavy table
  for (const match of s.matchAll(/\bDELETE\s+FROM\s+([a-z_][a-z0-9_]*)\b/gi)) {
    const table = match[1]!.toLowerCase();
    if (!HEAVY_D1_TABLES.has(table)) continue;
    if (/\bLIMIT\b/i.test(s)) continue;
    const afterTable = s.slice(match.index + match[0].length);
    const deleteWhere = extractWhereClause(afterTable);
    deleteIndexes ??= indexedDeleteColumns();
    const normalizedWhere = deleteWhere?.trim().replace(/;\s*$/, "") ?? "";
    const firstPredicate = /^([a-z_]\w*)\s*(?:([=<>])\s*\?\d*|IN\s*\(SELECT value FROM json_each\(\?\)\))(?=\s+AND\b|\s*$)/i.exec(normalizedWhere);
    const predCol = firstPredicate?.[1]?.toLowerCase();
    const isEquality = firstPredicate?.[2] === "=";
    const indexed = predCol !== undefined
      && (deleteIndexes.full.get(table)?.has(predCol) || (isEquality && deleteIndexes.notNullEq.get(table)?.has(predCol)));
    if (!firstPredicate || hasTopLevelSqlOr(afterTable) || !indexed) {
      pushScan(`unbounded DELETE on heavy table ${table}`);
    }
  }

  // G3-d(2): Unbounded SELECT * on heavy table
  for (const match of s.matchAll(/\bSELECT\s+([a-z0-9_.*]+)\s+FROM\s+([a-z_][a-z0-9_]*)\b/gi)) {
    const projection = match[1]!;
    if (projection !== "*" && !projection.endsWith(".*")) continue;
    const table = match[2]!.toLowerCase();
    if (!HEAVY_D1_TABLES.has(table)) continue;
    if (/\bLIMIT\b/i.test(s)) continue;
    const selectWhere = extractWhereClause(s);
    if (selectWhere !== null) {
      const leadPred = /^\s*([a-z0-9_.]+)\s*(?:=|IN\s*\()/i.exec(selectWhere);
      if (leadPred && SELECT_STAR_PK_COLUMNS.has(leadPred[1]!.split(".").pop()!.toLowerCase())) continue;
    }
    pushScan(`unbounded SELECT * on heavy table ${table}`);
  }

  // G3-d(3): Unindexed WHERE COALESCE(clockCol, ...) range/equality on heavy table
  const heavyTablesInQuery: string[] = [];
  for (const match of s.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)\b/gi)) {
    const table = match[1]!.toLowerCase();
    if (HEAVY_D1_TABLES.has(table)) heavyTablesInQuery.push(table);
  }
  if (heavyTablesInQuery.length > 0 && /\bWHERE\b/i.test(s) && /\bCOALESCE\s*\(/i.test(s)) {
    const whereClause = extractWhereClause(s) ?? "";
    const strippedCoalesceWhere = whereClause.replace(/\bCOALESCE\s*\([^()]*\)/gi, " ");
    const rawBoundCols = new Set(
      [...strippedCoalesceWhere.matchAll(/([a-z_][a-z0-9_.]*)\s*(?:>=|>|<=|<|BETWEEN\b)/gi)]
        .map((bound) => bound[1]!.split(".").pop()!.toLowerCase()),
    );
    for (const coalesceMatch of whereClause.matchAll(/\bCOALESCE\s*\(([^()]+)\)\s*(?:>=|>|<=|<|=|BETWEEN\b)/gi)) {
      const argIdentifiers = [...coalesceMatch[1]!.matchAll(/[a-z_][a-z0-9_.]*/gi)]
        .map((arg) => arg[0].split(".").pop()!.toLowerCase())
        .filter((col) => INDEXED_CLOCK_COLUMNS.has(col));
      if (argIdentifiers.length === 0) continue;
      if (!argIdentifiers.some((col) => rawBoundCols.has(col))) {
        pushScan(`unindexed WHERE COALESCE(${argIdentifiers.join(", ")}) on heavy table ${heavyTablesInQuery[0]}`);
      }
    }
  }

  // G3-d(4): cache prefix LIKE defeats PK index seek
  if (/\bFROM\s+cache\b/i.test(s)) {
    const cacheWhere = extractWhereClause(s);
    if (cacheWhere && [...cacheWhere.matchAll(/([a-z_][a-z0-9_.]*)\s+LIKE\b/gi)]
      .some((m) => m[1]!.split(".").pop()!.toLowerCase() === "key")) {
      pushScan("cache WHERE key LIKE defeats PK index seek; use key >= ? AND key < ? or GLOB");
    }
  }
}

export function scanSqlSafetySource(
  file: string,
  source: string,
  options: { root?: string; orPredicateNames?: ReadonlySet<string>; cwd?: string } = {},
): SqlSafetyViolation[] {
  const relativePath = normalizeBaselineFilePath(file);
  const root = options.root ?? relativePath.split("/")[0] ?? "";
  const lines = source.split("\n");
  const violations: SqlSafetyViolation[] = [];

  const sourceFile = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true);
  const templates = new Map<number, ts.TemplateExpression>();

  const localOrConstants = new Set<string>(
    options.orPredicateNames ?? getDefaultOrPredicateConstants(options.cwd ?? process.cwd()),
  );
  collectOrPredicateConstantsFromAst(sourceFile, localOrConstants);

  const checkOverload = isFocusedD1OverloadFile(relativePath);
  const checkLoopWrite = isLoopWriteScopedFile(relativePath);
  const preparedVarsByScope = new WeakMap<ts.Node, Map<string, string | null>>();

  function enclosingFunctionScope(node: ts.Node): ts.Node {
    let current: ts.Node | undefined = node.parent;
    while (current) {
      if (ts.isFunctionLike(current) || ts.isSourceFile(current)) return current;
      current = current.parent;
    }
    return sourceFile;
  }

  function recordPreparedVar(scope: ts.Node, name: string, sql: string | null): void {
    let map = preparedVarsByScope.get(scope);
    if (!map) {
      map = new Map();
      preparedVarsByScope.set(scope, map);
    }
    map.set(name, sql);
  }

  function lookupPreparedVar(node: ts.Node, name: string): { found: boolean; sql: string | null } {
    let current: ts.Node | undefined = node;
    while (current) {
      if (ts.isFunctionLike(current) || ts.isSourceFile(current)) {
        const map = preparedVarsByScope.get(current);
        if (map?.has(name)) {
          return { found: true, sql: map.get(name) ?? null };
        }
      }
      current = current.parent;
    }
    return { found: false, sql: null };
  }

  const visit = (node: ts.Node): void => {
    if (ts.isTemplateExpression(node)) {
      templates.set(node.getStart(sourceFile), node);
      const sql = extractSqlFromExpression(node);
      if (sql) {
        // G3-b: unparenthesized interpolated OR predicate adjacent to AND
        if (localOrConstants.size > 0 && /\b(?:SELECT|DELETE|UPDATE|INSERT|WHERE|AND)\b/i.test(sql)) {
          for (let i = 0; i < node.templateSpans.length; i++) {
            const span = node.templateSpans[i]!;
            if (!ts.isIdentifier(span.expression) || !localOrConstants.has(span.expression.text)) continue;
            const prevText = i === 0 ? node.head.text : node.templateSpans[i - 1]!.literal.text;
            const nextText = span.literal.text;
            const isParenthesized = /\(\s*$/.test(prevText) && /^\s*\)/.test(nextText);
            const adjacentToAnd = /\bAND\s*$/i.test(prevText) || /^\s*AND\b/i.test(nextText);
            if (!isParenthesized && adjacentToAnd) {
              const line = sourceFile.getLineAndCharacterOfPosition(span.expression.getStart(sourceFile)).line + 1;
              violations.push({
                file: relativePath,
                line,
                text: `${lines[line - 1]?.trim() ?? ""} (unparenthesized OR predicate \${${span.expression.text}} beside AND)`,
                root,
                rule: "sql-unparenthesized-or",
              });
            }
          }
        }
        checkSqlQueryRules(node, sql, sourceFile, relativePath, root, lines, violations);
      }
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      for (const mismatch of sqlArityMismatches(node.text)) {
        violations.push({
          file: relativePath,
          line,
          text: `${lines[line - 1]!.trim()} (${mismatch.columns} columns, ${mismatch.values} values)`,
          root,
          rule: "insert-arity",
        });
      }
      checkSqlQueryRules(node, node.text, sourceFile, relativePath, root, lines, violations);
    }

    if ((checkOverload || checkLoopWrite) && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const prepareCall = findPrepareCallInChain(node.initializer);
      if (prepareCall) {
        const sqlArg = prepareCall.arguments[0];
        const sql = sqlArg ? extractSqlFromExpression(sqlArg) : null;
        recordPreparedVar(enclosingFunctionScope(node), node.name.text, sql);
      }
    }

    if ((checkOverload || checkLoopWrite) && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      const isStmtMethod = method === "first" || method === "all" || method === "raw" || method === "run";
      const isBatchCall = method === "batch" && isDbBatchReceiver(receiver);

      let prepareCall: ts.CallExpression | null = null;
      let preparedVarSql: string | null = null;
      let isPreparedVar = false;

      if (isStmtMethod) {
        prepareCall = findPrepareCallInChain(receiver);
        if (!prepareCall) {
          let baseExpr: ts.Expression = receiver;
          if (ts.isCallExpression(baseExpr) && ts.isPropertyAccessExpression(baseExpr.expression)
            && baseExpr.expression.name.text === "bind") {
            baseExpr = baseExpr.expression.expression;
          }
          if (ts.isIdentifier(baseExpr)) {
            const lookup = lookupPreparedVar(node, baseExpr.text);
            if (lookup.found) {
              isPreparedVar = true;
              preparedVarSql = lookup.sql;
            }
          }
        }
      }

      const isD1Exec = (isStmtMethod && (prepareCall !== null || isPreparedVar)) || isBatchCall;
      if (checkOverload && isD1Exec) {
        if (!isInsideOverloadWrapper(node)) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push({
            file: relativePath,
            line,
            text: `${lines[line - 1]?.trim() ?? ""} (unguarded D1 .${method}() in high-overload lane)`,
            root,
            rule: "d1-overload-unguarded",
          });
        }
      }

      if (checkLoopWrite && isStmtMethod && (prepareCall !== null || isPreparedVar) && isInsideSameFunctionLoop(node)) {
        const sql = prepareCall
          ? (prepareCall.arguments[0] ? extractSqlFromExpression(prepareCall.arguments[0]) : null)
          : preparedVarSql;
        const structure = sql && structuralSql(sql);
        if (structure && /\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(structure)
          && !/\bLIMIT\b/i.test(structure)) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push({
            file: relativePath,
            line,
            text: `${lines[line - 1]?.trim() ?? ""} (unbatched D1 write .${method}() inside loop)`,
            root,
            rule: "d1-unbatched-loop-write",
            snippet: node.getText(sourceFile),
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  // Inspect each template independently. Nested JS backticks must not
  // terminate the outer SQL, and SQL comments may separate its tokens.
  const helperCtx: HelperResolutionContext = { relativePath, cwd: options.cwd ?? process.cwd() };
  for (const [index, template] of templates) {
    let sql = template.head.text;
    for (let i = 0; i < template.templateSpans.length; i++) {
      const span = template.templateSpans[i]!;
      const prevLiteral = i === 0 ? template.head.text : template.templateSpans[i - 1]!.literal.text;
      const inPlaceholders = /\bIN\s*\(\s*$/i.test(prevLiteral)
        && /^\s*\)/.test(span.literal.text)
        && isSafeInPlaceholderExpression(span.expression, template, helperCtx);
      const valuesPlaceholders = /\bVALUES\s*\(\s*$/i.test(prevLiteral)
        && /^\s*\)/.test(span.literal.text)
        && isQuestionMarkPlaceholderBuilder(span.expression, template, helperCtx);
      const staticConst = isStaticLiteralConst(span.expression, template);
      sql += (inPlaceholders || valuesPlaceholders || staticConst ? "?" : "${}") + span.literal.text;
    }
    const normalized = stripSqlCommentsOutsideQuotes(sql);
    if (
      !SQL_INTERPOLATION_PATTERN.test("`" + sql)
      && !SQL_INTERPOLATION_PATTERN.test("`" + normalized)
      && !hasUnsafeDynamicClauseInterpolation(normalized)
    ) continue;
    if (hasSafetyReview(template, sourceFile) || hasGuardedInterpolation(template)) continue;
    const lineIndex = sourceFile.getLineAndCharacterOfPosition(index).line;
    violations.push({
      file: relativePath, line: lineIndex + 1, text: lines[lineIndex]!.trim(), snippet: template.getText(sourceFile), root, rule: "interpolation",
    });
  }

  return violations;
}

export function scanSqlInterpolationSafety(
  roots: readonly string[] = DEFAULT_SQL_SAFETY_ROOTS,
  cwd = process.cwd(),
  options: { applyBaseline?: boolean; checkRatchet?: boolean; baseRef?: string } = {},
): SqlSafetyReport {
  // Pass 1: collect depth-0 OR SQL constants across all scanned files
  const orPredicateNames = new Set<string>();
  const rawContents: Array<{ relativePath: string; content: string; root: string }> = [];
  const pass1 = scanSourceGate<never>({
    roots,
    cwd,
    extensions: SQL_SAFETY_EXTENSIONS,
    scanFile: ({ relativePath, content, root }) => {
      rawContents.push({ relativePath, content, root });
      if (/\bOR\b/i.test(content) && OR_CONSTANT_NAME_PATTERN.test(content)) {
        const ast = ts.createSourceFile(relativePath, content, ts.ScriptTarget.Latest, false);
        collectOrPredicateConstantsFromAst(ast, orPredicateNames);
      }
      return [];
    },
  });

  // Pass 2: scan every file with the collected OR constant table
  const rawViolations: SqlSafetyViolation[] = [];
  for (const { relativePath, content, root } of rawContents) {
    rawViolations.push(...scanSqlSafetySource(relativePath, content, { root, orPredicateNames, cwd }));
  }

  const useBaseline = options.applyBaseline ?? true;
  if (!useBaseline) {
    return { scannedFiles: pass1.scannedFiles, violations: rawViolations };
  }

  const isDefaultScan = roots.length === DEFAULT_SQL_SAFETY_ROOTS.length
    && DEFAULT_SQL_SAFETY_ROOTS.every((root, index) => roots[index] === root);
  const hasBaselineFile = existsSync(resolve(cwd, STATIC_GUARD_BASELINE_PATH));

  const { violations, stale } = applyGuardBaselineToViolations("g3-sql-d1-safety", rawViolations, {
    cwd,
    coveredRoots: roots.map((root) => normalizeBaselineFilePath(root)),
    checkStale: hasBaselineFile,
    required: isDefaultScan && hasBaselineFile,
  });

  const combined: SqlSafetyViolation[] = [
    ...violations,
    ...stale.map((item) => ({ ...item, root: item.file.split("/")[0] ?? "", rule: "stale-baseline" as const })),
  ];

  const shouldCheckRatchet = options.checkRatchet ?? (isDefaultScan && hasBaselineFile);
  if (shouldCheckRatchet) {
    const ratchetErrors = verifyStaticGuardBaselineRatchet({
      cwd,
      baseRef: options.baseRef,
      required: true,
    });
    for (const error of ratchetErrors) {
      combined.push({
        file: STATIC_GUARD_BASELINE_PATH,
        line: 1,
        text: error,
        root: ".ci",
        rule: "baseline-ratchet",
      });
    }
  }

  return { scannedFiles: pass1.scannedFiles, violations: combined };
}

export function printSqlInterpolationSafetyReport(report: SqlSafetyReport): number {
  return reportViolations({
    label: "SQL & D1 safety",
    heading: "SQL interpolation, INSERT arity, or D1 query/write-cost safety violations",
    violations: report.violations.map((violation) =>
      `${violation.file}:${violation.line}: ${violation.rule === "interpolation" ? "" : `[${violation.rule}] `}${violation.text}`),
    hint: "Fix: bind values with ? placeholders and use a static table allowlist with a directly preceding .has() guard for identifiers. Legacy // SAFETY: explanations require at least 8 characters. Wrap D1 calls in high-overload lanes with runWithOverloadRetry/batchExecute, parenthesize OR predicates beside AND, keep compound SELECT <= 5 terms, bound heavy-table scans/deletes, and batch loop writes. Shrink .ci/static-guard-baselines.json when fixing baselined sites.",
    scannedCount: report.scannedFiles.length,
  });
}

const USAGE = "Usage: npm run check:sql-safety [-- [root ...] [--help]]";

function parseSqlArgs(argv: readonly string[]) {
  const { values, positionals } = parseStrictCliArgs(argv, { allowPositionals: true });
  return { values, roots: positionals.length > 0 ? positionals : DEFAULT_SQL_SAFETY_ROOTS };
}

export function main(argv: readonly string[] = process.argv.slice(2), cwd = process.cwd()): number {
  const { values, roots } = parseSqlArgs(argv);
  if (writeCliHelpIfRequested(values, USAGE)) return 0;
  return printSqlInterpolationSafetyReport(scanSqlInterpolationSafety(roots, cwd));
}

runDirectCli(import.meta.url, () => {
  process.exitCode = main();
}, { usage: USAGE });
