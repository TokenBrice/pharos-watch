import { existsSync } from "node:fs";
import { posix, resolve } from "node:path";
import ts from "typescript";
import { normalizeBaselineFilePath } from "../static-guard-baseline.mjs";
import {
  findLocalConstInitializer, isBindingReassigned, isIdentifierBoundLocally, isObjectPropertyMutated, resolveLexicalBinding,
} from "./lexical-bindings.ts";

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

interface HelperResolutionContext {
  relativePath: string;
  arrays: ArrayExports;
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

function resolveExistingRepoTsFile(cwd: string, stem: string): string | null {
  for (const ext of [".ts", ".tsx", ".mts", "/index.ts"]) {
    const rel = `${stem}${ext}`;
    if (existsSync(resolve(cwd, rel))) return rel;
  }
  return null;
}

// A file may be visited before or after a placeholder that imports one of its
// arrays. Keep only a proof or a reference to the next export after scanning it.
type ArrayProof = boolean | { stem: string; exportedName: string };

export class ArrayExports {
  private readonly proofs = new Map<string, Map<string, ArrayProof>>();
  private readonly cwd: string;
  private readonly load: (file: string) => ts.SourceFile;

  constructor(cwd: string, load: (file: string) => ts.SourceFile) {
    this.cwd = cwd;
    this.load = load;
  }

  record(relativePath: string, ast: ts.SourceFile): void {
    if (this.proofs.has(relativePath)) return;
    const exports = new Map<string, ArrayProof>();
    this.proofs.set(relativePath, exports);
    for (const stmt of ast.statements) {
      if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const)
        || !stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          exports.set(decl.name.text, arrayProof(decl.initializer, { relativePath, arrays: this }));
        }
      }
    }
  }

  resolve(proof: ArrayProof): boolean {
    const visited = new Set<ArrayProof>();
    while (typeof proof !== "boolean") {
      if (visited.has(proof)) return false;
      visited.add(proof);
      const target = resolveExistingRepoTsFile(this.cwd, proof.stem);
      if (!target) return false;
      if (!this.proofs.has(target)) this.record(target, this.load(target));
      proof = this.proofs.get(target)?.get(proof.exportedName) ?? false;
    }
    return proof;
  }
}

const ARRAY_PRESERVING_METHODS = new Set([
  "filter", "slice", "map", "concat", "flat", "flatMap", "sort", "reverse", "toSorted", "toReversed",
]);

function arrayProof(
  expr: ts.Expression,
  ctx: HelperResolutionContext,
  visited = new Set<ts.Node>(),
): ArrayProof {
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
        return arrayProof(current.arguments[0]!, ctx, visited);
      }
      if (ARRAY_PRESERVING_METHODS.has(method)) {
        return arrayProof(recv, ctx, visited);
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
      return !!binding.decl.initializer && arrayProof(binding.decl.initializer, ctx, visited);
    }
    if (binding.kind === "import") {
      const exportedName = binding.decl.propertyName?.text ?? binding.decl.name.text;
      const specifier = binding.importDecl.moduleSpecifier;
      if (!ts.isStringLiteral(specifier)) return false;
      const stem = resolveRepoModuleStem(ctx.relativePath, specifier.text);
      return stem ? { stem, exportedName } : false;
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

export function isQuestionMarkPlaceholderBuilder(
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
      && ctx.arrays.resolve(arrayProof(receiver.expression.expression, ctx));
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

export function isStaticLiteralConst(expr: ts.Expression, template: ts.TemplateExpression): boolean {
  return isPureStaticLiteralValue(expr, template);
}

export function isSafeInPlaceholderExpression(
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
