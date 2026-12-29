import ts from "typescript";
import {
  type ArrayExports, isQuestionMarkPlaceholderBuilder, isSafeInPlaceholderExpression, isStaticLiteralConst,
} from "./placeholders.ts";
import type { SqlSafetyViolation, SqlSource } from "./source.ts";

export const SQL_INTERPOLATION_PATTERN = /`\s*(?:UPDATE\s+\$\{|(?:SELECT|DELETE|UPDATE|INSERT|REPLACE)[^`]*(?:FROM|INTO|UPDATE|JOIN)\s+\$\{|(?:SELECT|DELETE|UPDATE|INSERT|REPLACE)[^`]*(?:(?:WHERE|AND|OR|SET)\s+[\w.]+\s*(?:!=|<>|[<>]=?|=|\bLIKE\b|\bBETWEEN\b|\bIN\s*\()|\bVALUES\s*\(|\bORDER\s+BY\b|\bLIMIT\b)\s*['"]?\$\{)/i;
export const SQL_SAFETY_PATTERN = /^\/\/\s*SAFETY:\s*(\S.*)/;

const MIN_ESCAPE_REASON_LEN = 8;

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

export function checkInterpolations(
  source: SqlSource,
  templates: ReadonlyMap<number, ts.TemplateExpression>,
  arrays: ArrayExports,
  violations: SqlSafetyViolation[],
): void {
  const { sourceFile, relativePath, root, lines } = source;
  // Inspect each template independently. Nested JS backticks must not
  // terminate the outer SQL, and SQL comments may separate its tokens.
  const helperCtx = { relativePath, arrays };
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
}
