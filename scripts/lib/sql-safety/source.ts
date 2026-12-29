import ts from "typescript";
import { getScriptKind } from "../ts-ast.mts";

export const DEFAULT_SQL_SAFETY_ROOTS = ["worker/src", "worker/scripts", "scripts", "functions", "shared/lib"];
export const SQL_SAFETY_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);

export type SqlSafetyRule =
  | "interpolation"
  | "insert-arity"
  | "d1-overload-unguarded"
  | "sql-unparenthesized-or"
  | "sql-compound-select-limit"
  | "d1-heavy-table-scan"
  | "d1-unbatched-loop-write"
  | "baseline-ratchet";

export interface SqlSafetyViolation {
  file: string;
  line: number;
  text: string;
  root: string;
  rule: SqlSafetyRule;
  snippet?: string;
}

export interface SqlSafetyReport {
  scannedFiles: string[];
  violations: SqlSafetyViolation[];
}

export interface SqlSource {
  readonly sourceFile: ts.SourceFile;
  readonly relativePath: string;
  readonly root: string;
  readonly lines: readonly string[];
}

// Syntax only. No program, type checker or transformations may bind these trees.
export function parseSqlSource(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, getScriptKind(file));
}

/** Preserve offsets but hide SQL strings, quoted identifiers and comments from structure counting. */
export function structuralSql(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/g,
    (token) => (token.startsWith("--") || token.startsWith("/*") ? " " : "x").repeat(token.length));
}

export function extractSqlFromExpression(node: ts.Expression): string | null {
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

export function hasTopLevelSqlOr(sql: string): boolean {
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
