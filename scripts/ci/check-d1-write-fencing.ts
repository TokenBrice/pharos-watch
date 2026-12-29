#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";
import { writeJsonReport } from "../lib/report-violations.mts";
import { collectSourceFilesUnderRoots, normalizeRelPath } from "../lib/source-files.mts";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { createFingerprintMatcher, siteFingerprint } from "../lib/static-guard-baseline.mjs";

/**
 * G5 (ADR-50): D1 writes whose lost race leaves no trace.
 *
 * - `discarded-cas`: a fenced UPDATE or DELETE whose result nobody reads.
 * - `raw-multi-write-batch`: `db.batch` with two or more writes and an unread
 *   result, unless each write is provably fenced. `changes()` counts only as a
 *   WHERE comparison that a lost race fails, and only behind a fenced write.
 * - `unproven-disposition`: `runFencedBestEffort` around SQL without a fence.
 *
 * Raw inventory remains visible in report mode. Enforcement permits only
 * the reviewed multiset of legacy raw batches.
 */
export const D1_WRITE_FENCING_GUARD = "g5-d1-write-fencing";
export const D1_WRITE_FENCING_RULES = ["discarded-cas", "raw-multi-write-batch", "unproven-disposition"] as const;
export type D1WriteFencingRule = (typeof D1_WRITE_FENCING_RULES)[number];

export interface D1WriteFencingSite {
  file: string;
  line: number;
  rule: D1WriteFencingRule;
  fingerprint: string;
  message: string;
}

export interface D1WriteFencingReport {
  sites: D1WriteFencingSite[];
  /** Reviewed best-effort writes, by the reason their lost race is acceptable. */
  dispositions: { file: string; line: number; disposition: string }[];
  /** Discarded writes whose SQL lives outside the file, so no rule can judge them. */
  unresolvedRuns: number;
}

const USAGE = "Usage: npm run check:d1-write-fencing -- [--rule=<rule[,rule...]>] [--json]";
const ROOTS = ["worker/src", "functions", "shared/lib"];
const EXCLUDED_DIRS = new Set(["__tests__", "__mocks__", "test-helpers"]);
/** The admitted helpers own the raw calls. */
const HELPER_FILES = new Set(["worker/src/lib/db.ts", "worker/src/lib/d1-primitives.ts"]);
const RETRY_WRAPPERS = /^(?:runWithOverloadRetry|withRetry)$/;

const VALUE = String.raw`(?:\?\d*|'[^']*'|\$\{|excluded\.|\w+\.\w+|\(\s*SELECT\b)`;
/** A bare `value` is the whole cached row, compared before it is replaced or deleted. */
const FENCE_COLUMN = String.raw`(?:[\w.$\{\}]*(?:owner|generation|state|token|attempt|claimed_?at)[\w.]*|\bvalue\b)(?:'\s*\)|\})?`;
const FENCE_PATTERN = new RegExp(String.raw`${FENCE_COLUMN}\s*(?:=|\bIS\b(?!\s+(?:NOT\s+)?NULL)|\bIN\s*\()\s*(?:'|${VALUE})`, "i");
const CHANGES_FENCE_PATTERN = /\bchanges\(\)\s*(?:=\s*[1-9]|>\s*0|<>\s*0|!=\s*0|>=\s*[1-9])/i;

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim();
}

/** The first of these keywords outside strings, subqueries and CTE bodies. */
function topLevelKeyword(sql: string, keywords: string): { keyword: string; rest: string } | null {
  let depth = 0;
  for (const match of sql.matchAll(new RegExp(String.raw`'(?:[^']|'')*'|[()]|\b(?:${keywords})\b`, "gi"))) {
    if (match[0] === "(") depth += 1;
    else if (match[0] === ")") depth -= 1;
    else if (depth === 0 && !match[0].startsWith("'")) return { keyword: match[0].toUpperCase(), rest: sql.slice(match.index + match[0].length) };
  }
  return null;
}

const topLevelWhere = (sql: string): string => topLevelKeyword(sql, "WHERE")?.rest ?? "";
/** UPDATE, DELETE, INSERT, REPLACE, or SELECT for a read; null for anything else. */
const statementVerb = (sql: string): string | null => topLevelKeyword(sql, "INSERT|REPLACE|UPDATE|DELETE|SELECT")?.keyword ?? null;
const isWrite = (sql: string): boolean => /^(?:INSERT|REPLACE|UPDATE|DELETE)$/.test(statementVerb(sql) ?? "");

/** A named ownership column, or a written column compared with its old value. */
function hasFence(sql: string): boolean {
  const where = topLevelWhere(sql);
  if (FENCE_PATTERN.test(where)) return true;
  const written = /\bSET\b([\s\S]*?)\bWHERE\b/i.exec(sql)?.[1] ?? "";
  return [...written.matchAll(/(?:^|,)\s*(\w+)\s*=/g)]
    .some(([, column]) => new RegExp(String.raw`(?:^|[\s(.])${column}(?:\s*,\s*'[^']*'\s*\))?\s*(?:=|\bIS\b)\s*${VALUE}`, "i").test(where));
}

/** Retention: rows picked by age alone have no racing owner. */
function isTimePrune(sql: string): boolean {
  const where = topLevelWhere(sql);
  return /_at\s*<=?\s*\?/i.test(where) && !/(?:=|\bIS\b)\s*\?/i.test(where.replace(/<=/g, "<"));
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

/** Follow a same-file `const` to its initializer; parameters and `let` stay unknown. */
function resolveConst(node: ts.Expression): ts.Expression {
  const expression = unwrap(node);
  if (!ts.isIdentifier(expression)) return expression;
  for (let scope: ts.Node | undefined = expression.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((parameter) => parameter.name.getText() === expression.text)) break;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isCaseOrDefaultClause(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find((entry) => entry.name.getText() === expression.text);
      if (!declaration) continue;
      const constant = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      return constant && declaration.initializer && declaration.initializer !== expression
        ? resolveConst(declaration.initializer) : expression;
    }
  }
  return expression;
}

function staticText(node: ts.Expression): string | null {
  const expression = resolveConst(node);
  if (ts.isStringLiteralLike(expression)) return expression.text;
  if (ts.isTemplateExpression(expression)) {
    return expression.head.text + expression.templateSpans
      .map((span) => (staticText(span.expression) ?? `\${${span.expression.getText()}}`) + span.literal.text).join("");
  }
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticText(expression.left), right = staticText(expression.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

/** SQL behind `db.prepare(sql).bind(...)`, through same-file aliases. */
function statementSql(node: ts.Expression): string | null {
  const call = resolveConst(node);
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null;
  if (call.expression.name.text === "bind") return statementSql(call.expression.expression);
  if (call.expression.name.text !== "prepare" || !call.arguments[0]) return null;
  const sql = staticText(call.arguments[0]);
  return sql === null ? null : stripSqlComments(sql);
}

function isUnread(name: ts.Identifier): boolean {
  let scope: ts.Node = name.parent;
  while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  let reads = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text) reads += 1;
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return reads === 0;
}

/** Whether nobody can read the call's result, through awaits, retry wrappers and `Promise.all`. */
function isDiscarded(call: ts.Node): boolean {
  let node = call;
  for (;;) {
    const parent = node.parent;
    if (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isVoidExpression(parent)
      || ts.isAsExpression(parent) || ts.isArrayLiteralExpression(parent)) node = parent;
    else if (ts.isArrowFunction(parent) && ts.isCallExpression(parent.parent)
      && RETRY_WRAPPERS.test(parent.parent.expression.getText())) node = parent.parent;
    else if (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent)
      && ["catch", "finally"].includes(parent.name.text)) node = parent.parent;
    else if (ts.isCallExpression(parent) && /^Promise\.all(?:Settled)?$/.test(parent.expression.getText())) node = parent;
    else if (ts.isVariableDeclaration(parent)) return ts.isIdentifier(parent.name) && isUnread(parent.name);
    else return ts.isExpressionStatement(parent);
  }
}

/** Positions of writes a lost race would still apply. `changes()` passes on the fence of the write before it. */
function unfencedWrites(statements: readonly string[]): number[] {
  let carriesFence = false;
  return statements.flatMap((sql, index) => {
    if (!isWrite(sql)) return [];
    carriesFence = hasFence(sql) || (carriesFence && CHANGES_FENCE_PATTERN.test(topLevelWhere(sql)));
    return carriesFence ? [] : [index + 1];
  });
}

export function scanD1WriteFencingSource(source: string, file: string): D1WriteFencingReport {
  const report: D1WriteFencingReport = { sites: [], dispositions: [], unresolvedRuns: 0 };
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const add = (node: ts.Node, rule: D1WriteFencingRule, message: string): void => {
    report.sites.push({ file, line: lineOf(node), rule, fingerprint: siteFingerprint(rule, node.getText(sourceFile)), message });
  };

  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isCallExpression(node)) return;
    if (node.expression.getText(sourceFile) === "runFencedBestEffort") {
      const [statement, disposition] = node.arguments;
      report.dispositions.push({ file, line: lineOf(node), disposition: (disposition && staticText(disposition)) ?? "unknown" });
      const sql = statement ? statementSql(statement) : null;
      if (sql === null || !hasFence(sql)) add(node, "unproven-disposition", sql === null ? "SQL is not statically resolvable" : "SQL carries no fence");
      return;
    }
    if (!ts.isPropertyAccessExpression(node.expression) || HELPER_FILES.has(file)) return;
    const method = node.expression.name.text;
    if (method === "run" && node.arguments.length === 0 && isDiscarded(node)) {
      const sql = statementSql(node.expression.expression);
      if (sql === null) report.unresolvedRuns += 1;
      else if (/^(?:UPDATE|DELETE)$/.test(statementVerb(sql) ?? "") && hasFence(sql) && !isTimePrune(sql)) add(node, "discarded-cas", sql.slice(0, 160));
    } else if (method === "batch" && node.arguments.length === 1 && isDiscarded(node)) {
      const batch = resolveConst(node.arguments[0]!);
      const statements = ts.isArrayLiteralExpression(batch)
        ? batch.elements.map((element) => ts.isSpreadElement(element) ? null : statementSql(element)) : [null];
      const known = statements.filter((sql) => sql !== null);
      if (known.length < statements.length) {
        add(node, "raw-multi-write-batch", "statements are not statically resolvable");
      } else if (known.filter(isWrite).length > 1) {
        const unfenced = unfencedWrites(known);
        if (unfenced.length) add(node, "raw-multi-write-batch", `no provable fence on statement ${unfenced.join(", ")} of ${known.length}`);
      }
    }
  };
  visit(sourceFile);
  return report;
}

export function scanD1WriteFencing(cwd = process.cwd(), roots: readonly string[] = ROOTS): D1WriteFencingReport & { files: number } {
  const files = collectSourceFilesUnderRoots(roots, cwd, { extensions: [".ts", ".tsx"], excludedDirs: EXCLUDED_DIRS });
  if (files.length === 0) throw new Error(`${D1_WRITE_FENCING_GUARD}: no source files under ${roots.join(", ")}`);
  const reports = files.map((path) => ({ path: resolve(cwd, path), source: readFileSync(resolve(cwd, path), "utf8") }))
    .filter(({ source }) => /\.(?:run|batch)\(|runFencedBestEffort/.test(source))
    .map(({ path, source }) => scanD1WriteFencingSource(source, normalizeRelPath(relative(cwd, path))));
  return {
    files: files.length,
    sites: reports.flatMap((report) => report.sites),
    dispositions: reports.flatMap((report) => report.dispositions),
    unresolvedRuns: reports.reduce((sum, report) => sum + report.unresolvedRuns, 0),
  };
}

export function parseD1WriteFencingRules(raw: string | undefined): Set<D1WriteFencingRule> | null {
  if (raw === undefined) return null;
  const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new CliUsageError(`--rule requires one or more of: ${D1_WRITE_FENCING_RULES.join(", ")}`);
  }
  const selected = new Set<D1WriteFencingRule>();
  for (const part of parts) {
    if (!(D1_WRITE_FENCING_RULES as readonly string[]).includes(part)) {
      throw new CliUsageError(`Unknown --rule value "${part}". Expected one of: ${D1_WRITE_FENCING_RULES.join(", ")}`);
    }
    selected.add(part as D1WriteFencingRule);
  }
  return selected;
}

export function runD1WriteFencingCli(
  argv: readonly string[] = process.argv.slice(2),
  { cwd = process.cwd(), roots = ROOTS, stdout = process.stdout }: {
    cwd?: string;
    roots?: readonly string[];
    stdout?: { write(chunk: string): unknown };
  } = {},
): number {
  const { values } = parseStrictCliArgs(argv, { options: { json: { type: "boolean" }, rule: { type: "string" } } });
  if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;
  const selectedRules = parseD1WriteFencingRules(typeof values.rule === "string" ? values.rule : undefined);
  const fullReport = scanD1WriteFencing(cwd, roots);
  const allowed = createFingerprintMatcher(D1_WRITE_FENCING_GUARD, cwd);
  const sites = selectedRules
    ? fullReport.sites.filter(site => selectedRules.has(site.rule)
      && !(site.rule === "raw-multi-write-batch" && allowed(site.file, site.rule, site.fingerprint)))
    : fullReport.sites;
  const mode = selectedRules ? "enforce" : "report-only";
  const report = { ...fullReport, sites };
  if (values.json === true) {
    writeJsonReport({
      guard: D1_WRITE_FENCING_GUARD,
      mode,
      ...(selectedRules ? { rules: [...selectedRules] } : {}),
      ...report,
    }, stdout);
    return selectedRules && sites.length > 0 ? 1 : 0;
  }
  for (const { file, line, rule, fingerprint, message } of sites) {
    stdout.write(`${file}:${line} [${rule}] ${fingerprint} ${message}\n`);
  }
  const count = (rule: D1WriteFencingRule) => sites.filter((site) => site.rule === rule).length;
  stdout.write(`${D1_WRITE_FENCING_GUARD} (${mode}): ${report.files} files, ${count("discarded-cas")} discarded CAS, `
    + `${count("raw-multi-write-batch")} raw batches, ${count("unproven-disposition")} unproven of ${report.dispositions.length} dispositions, `
    + `${report.unresolvedRuns} unresolved writes.\n`);
  return selectedRules && sites.length > 0 ? 1 : 0;
}

runDirectCli(import.meta.url, () => {
  process.exitCode = runD1WriteFencingCli();
}, { label: "check:d1-write-fencing", usage: USAGE });
