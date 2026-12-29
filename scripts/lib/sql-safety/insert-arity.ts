import ts from "typescript";
import { parseSqlSource, structuralSql } from "./source.ts";

const INSERT_PATTERN =
  /INSERT\s+(?:OR\s+(?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK)\s+|)INTO\s+[\w.]+\s*\(([^()]*)\)\s*VALUES\s*\(/gi;

interface SqlInsertArityMismatch {
  line: number;
  columns: number;
  values: number;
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
  const ast = parseSqlSource(file, source);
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
