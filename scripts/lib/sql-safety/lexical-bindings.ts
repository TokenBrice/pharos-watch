import ts from "typescript";
import { unwrapTransparentExpression as unwrapTransparentExpr } from "../ts-ast.mts";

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

export function resolveLexicalBinding(refNode: ts.Node, name: string): LexicalBinding | null {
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

export function findLocalConstInitializer(node: ts.Node, name: string): { decl: ts.VariableDeclaration; scope: ts.Node } | null {
  const binding = resolveLexicalBinding(node, name);
  if (binding?.kind !== "const") return null;
  return { decl: binding.decl, scope: binding.scope };
}

export function isIdentifierBoundLocally(node: ts.Node, name: string, stopBefore?: ts.Node): boolean {
  let scope: ts.Node | undefined = node.parent;
  while (scope && scope !== stopBefore) {
    if (inspectScopeLexicalBinding(scope, name, node)) return true;
    if ((ts.isFunctionLike(scope) || ts.isSourceFile(scope)) && findHoistedVarInScope(scope, name)) return true;
    scope = scope.parent;
  }
  return false;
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

export function isBindingReassigned(scope: ts.Node, decl: ts.Node, name: string): boolean {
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

export function isObjectPropertyMutated(scope: ts.Node, decl: ts.Node, varName: string, propName: string): boolean {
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
