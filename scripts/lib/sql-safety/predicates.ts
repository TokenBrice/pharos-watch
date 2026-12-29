import { existsSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { collectSourceFilesUnderRoots } from "../source-files.mts";
import { walkAst } from "../ts-ast.mts";
import {
  DEFAULT_SQL_SAFETY_ROOTS, SQL_SAFETY_EXTENSIONS, extractSqlFromExpression, hasTopLevelSqlOr,
  type SqlSafetyViolation, type SqlSource,
} from "./source.ts";

const OR_CONSTANT_NAME_PATTERN = /SQL|FILTER|WHERE|PREDICATE|CLAUSE/i;

export function collectOrPredicateConstant(node: ts.Node, out: Set<string>): void {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && OR_CONSTANT_NAME_PATTERN.test(node.name.text)) {
    const sql = extractSqlFromExpression(node.initializer);
    if (sql && hasTopLevelSqlOr(sql)) out.add(node.name.text);
  }
}

const defaultOrPredicateCache = new Map<string, ReadonlySet<string>>();

export function getDefaultOrPredicateConstants(cwd: string, parse: (file: string, content: string) => ts.SourceFile): ReadonlySet<string> {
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
    const ast = parse(relPath, content);
    walkAst(ast, (node) => collectOrPredicateConstant(node, names));
  }
  defaultOrPredicateCache.set(cwd, names);
  return names;
}

// Keep only candidate findings and names, never source trees, until later
// declarations (including those in other files) can resolve predicate uses.
export class OrPredicates {
  readonly names: Set<string>;
  readonly uses = new Map<SqlSafetyViolation, string>();

  constructor(names?: ReadonlySet<string>) {
    this.names = new Set(names);
  }

  resolve(findings: SqlSafetyViolation[]): SqlSafetyViolation[] {
    return findings.filter((finding) => {
      const name = this.uses.get(finding);
      return name === undefined || this.names.has(name);
    });
  }

  check(node: ts.TemplateExpression, sql: string, source: SqlSource, violations: SqlSafetyViolation[]): void {
    const { sourceFile, relativePath, root, lines } = source;
    // G3-b: unparenthesized interpolated OR predicate adjacent to AND
    if (/\b(?:SELECT|DELETE|UPDATE|INSERT|WHERE|AND)\b/i.test(sql)) {
      for (let i = 0; i < node.templateSpans.length; i++) {
        const span = node.templateSpans[i]!;
        if (!ts.isIdentifier(span.expression)) continue;
        const prevText = i === 0 ? node.head.text : node.templateSpans[i - 1]!.literal.text;
        const nextText = span.literal.text;
        const isParenthesized = /\(\s*$/.test(prevText) && /^\s*\)/.test(nextText);
        const adjacentToAnd = /\bAND\s*$/i.test(prevText) || /^\s*AND\b/i.test(nextText);
        if (!isParenthesized && adjacentToAnd) {
          const line = sourceFile.getLineAndCharacterOfPosition(span.expression.getStart(sourceFile)).line + 1;
          const finding: SqlSafetyViolation = {
            file: relativePath,
            line,
            text: `${lines[line - 1]?.trim() ?? ""} (unparenthesized OR predicate \${${span.expression.text}} beside AND)`,
            root,
            rule: "sql-unparenthesized-or",
          };
          this.uses.set(finding, span.expression.text);
          violations.push(finding);
        }
      }
    }
  }
}
