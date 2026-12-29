/**
 * Shared TypeScript AST helpers for CI scanner scripts.
 *
 * All scripts that parse .ts/.tsx/.js/.mjs source with the TypeScript
 * compiler API should import getScriptKind and parseSourceFile from here
 * rather than re-implementing them locally.
 */

import { readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import ts from "typescript";

/**
 * Map a file extension to the TypeScript ScriptKind enum value.
 *
 * .tsx → TSX  |  .jsx → JSX  |  .ts / .mts / .cts → TS
 * .js / .mjs / .cjs → JS  |  anything else → TS (safe default for unknown types)
 *
 * Note: a retired client-import scanner previously mapped .jsx → TSX.
 * The canonical mapping uses JSX, which is the correct ScriptKind for
 * .jsx files (TSX is for TypeScript JSX; JSX is for JavaScript JSX).
 *
 * Getting this wrong is not cosmetic: parsing a .tsx file without ScriptKind.TSX
 * makes every JSX element a parse error, so scanners silently see an empty or
 * truncated AST instead of failing.
 */
export function getScriptKind(file: string): ts.ScriptKind {
  const ext = extname(file);
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ts.ScriptKind.TS;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

interface SourceEntry {
  mtimeMs: number;
  size: number;
  source: string;
  sourceFile?: ts.SourceFile;
}

// Scanners can walk thousands of files. Keep a bounded working set, replacing
// an old generation at the same path instead of retaining every parsed tree.
const sources = new Map<string, SourceEntry>();
const MAX_ENTRIES = 128;

function loadSource(path: string): SourceEntry {
  const { mtimeMs, size } = statSync(path);
  const cached = sources.get(path);
  if (cached?.mtimeMs === mtimeMs && cached.size === size) return cached;
  const entry = { mtimeMs, size, source: readFileSync(path, "utf8") };
  sources.set(path, entry);
  if (sources.size > MAX_ENTRIES) sources.delete(sources.keys().next().value!);
  return entry;
}

/** Text-only inputs (Wrangler TOML, Pages headers) never need a TypeScript AST. */
export function readSourceText(file: string): string {
  return loadSource(resolve(file)).source;
}

/** Shared nodes are read-only. Never bind or transform these trees in place. */
export function parseSourceFile(file: string): { source: string; sourceFile: ts.SourceFile } {
  const path = resolve(file);
  const entry = loadSource(path);
  entry.sourceFile ??= ts.createSourceFile(path, entry.source, ts.ScriptTarget.Latest, true, getScriptKind(path));
  return { source: entry.source, sourceFile: entry.sourceFile };
}

export function walkAst(node: ts.Node, visit: (node: ts.Node) => void, tokens?: ts.SourceFile): void {
  visit(node);
  if (tokens) {
    for (const child of node.getChildren(tokens)) walkAst(child, visit, tokens);
  } else {
    ts.forEachChild(node, (child) => walkAst(child, visit));
  }
}

export function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

export function unwrapTransparentExpression(expr: ts.Expression): ts.Expression {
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

/** Bind the supplied source files in one program so the scan pays one checker
 * build instead of one per file. Script files stay out of the shared bind
 * (their top-level declarations are global) and get their own checker. */
export function createSourceChecker(
  sourceFiles: readonly ts.SourceFile[],
  { allowJs = false }: { allowJs?: boolean } = {},
): ts.TypeChecker {
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs, types: [] };
  const host = ts.createCompilerHost(options);
  const sourcesByName = new Map(sourceFiles.map((sourceFile) => [sourceFile.fileName, sourceFile]));
  host.getSourceFile = (name) => sourcesByName.get(name);
  host.directoryExists = () => false;
  host.getDirectories = () => [];
  host.fileExists = (name) => sourcesByName.has(name);
  return ts.createProgram(sourceFiles.map((sourceFile) => sourceFile.fileName), options, host).getTypeChecker();
}
