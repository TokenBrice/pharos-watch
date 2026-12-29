import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";
import { collectSourceFiles, resolveSourceRoot } from "../source-files.mts";
import {
  applyGuardBaselineToViolations,
  normalizeBaselineFilePath,
  STATIC_GUARD_BASELINE_PATH,
  verifyStaticGuardBaselineRatchet,
} from "../static-guard-baseline.mjs";
import { walkAst } from "../ts-ast.mts";
import { checkSqlQueryRules, createD1ExecutionCheck } from "./d1-query-cost.ts";
import { sqlArityMismatches } from "./insert-arity.ts";
import { ArrayExports } from "./placeholders.ts";
import { collectOrPredicateConstant, getDefaultOrPredicateConstants, OrPredicates } from "./predicates.ts";
import {
  DEFAULT_SQL_SAFETY_ROOTS, SQL_SAFETY_EXTENSIONS, extractSqlFromExpression, parseSqlSource,
  type SqlSafetyReport, type SqlSafetyViolation, type SqlSource,
} from "./source.ts";
import { checkInterpolations } from "./sql-interpolation.ts";

export function scanSqlSafetySource(
  file: string,
  source: string,
  options: { root?: string; orPredicateNames?: ReadonlySet<string>; cwd?: string } = {},
): SqlSafetyViolation[] {
  const cwd = options.cwd ?? process.cwd();
  const relativePath = normalizeBaselineFilePath(file);
  const sourceFile = parseSqlSource(relativePath, source);
  const parse = (path: string, content: string) =>
    path === relativePath && content === source ? sourceFile : parseSqlSource(path, content);
  const arrays = new ArrayExports(cwd, (path) => parse(path, readFileSync(resolve(cwd, path), "utf8")));
  const predicates = new OrPredicates(options.orPredicateNames ?? getDefaultOrPredicateConstants(cwd, (path, content) => {
    const ast = parse(path, content);
    arrays.record(path, ast);
    return ast;
  }));
  const root = options.root ?? relativePath.split("/")[0] ?? "";
  return predicates.resolve(scanSqlSource({ relativePath, root, sourceFile, lines: source.split("\n") }, predicates, arrays));
}

function scanSqlSource(source: SqlSource, predicates: OrPredicates, arrays: ArrayExports): SqlSafetyViolation[] {
  const { relativePath, root, sourceFile, lines } = source;
  const violations: SqlSafetyViolation[] = [];
  const templates = new Map<number, ts.TemplateExpression>();
  const checkExecution = createD1ExecutionCheck(source, violations);

  walkAst(sourceFile, (node) => {
    collectOrPredicateConstant(node, predicates.names);
    if (ts.isTemplateExpression(node)) {
      templates.set(node.getStart(sourceFile), node);
      const sql = extractSqlFromExpression(node);
      if (sql) {
        predicates.check(node, sql, source, violations);
        checkSqlQueryRules(node, sql, source, violations);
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
      checkSqlQueryRules(node, node.text, source, violations);
    }
    checkExecution(node);
  });

  // Preserve diagnostic order: node-local rules precede interpolation findings.
  checkInterpolations(source, templates, arrays, violations);
  return violations;
}

export function scanSqlInterpolationSafety(
  roots: readonly string[] = DEFAULT_SQL_SAFETY_ROOTS,
  cwd = process.cwd(),
  options: { applyBaseline?: boolean; checkRatchet?: boolean; baseRef?: string } = {},
): SqlSafetyReport {
  const predicates = new OrPredicates();
  const scannedFiles: string[] = [];
  const findings: SqlSafetyViolation[] = [];
  // Imported proof targets can be ahead of the walker. Release each tree
  // after its last root, retaining only export summaries and predicate names.
  const inputs = roots.flatMap((root) =>
    collectSourceFiles(resolveSourceRoot(root, cwd), { extensions: SQL_SAFETY_EXTENSIONS })
      .map((file) => ({ root, file, path: normalizeBaselineFilePath(relative(cwd, file)) })));
  const lastVisit = new Map(inputs.map(({ path }, index) => [path, index]));
  const pending = new Map<string, ts.SourceFile>();
  const arrays = new ArrayExports(cwd, (path) => {
    const ast = parseSqlSource(path, readFileSync(resolve(cwd, path), "utf8"));
    if (lastVisit.has(path)) pending.set(path, ast);
    return ast;
  });
  for (const [index, { root, file, path }] of inputs.entries()) {
    scannedFiles.push(file);
    const sourceFile = pending.get(path) ?? parseSqlSource(path, readFileSync(file, "utf8"));
    if (lastVisit.get(path) === index) pending.delete(path);
    else pending.set(path, sourceFile);
    arrays.record(path, sourceFile);
    const source = { relativePath: path, root, sourceFile, lines: sourceFile.text.split("\n") };
    findings.push(...scanSqlSource(source, predicates, arrays));
  }
  const rawViolations = predicates.resolve(findings);

  const useBaseline = options.applyBaseline ?? true;
  if (!useBaseline) {
    return { scannedFiles, violations: rawViolations };
  }

  const isDefaultScan = roots.length === DEFAULT_SQL_SAFETY_ROOTS.length
    && DEFAULT_SQL_SAFETY_ROOTS.every((root, index) => roots[index] === root);
  const hasBaselineFile = existsSync(resolve(cwd, STATIC_GUARD_BASELINE_PATH));

  const { violations: combined } = applyGuardBaselineToViolations("g3-sql-d1-safety", rawViolations, {
    cwd,
    required: isDefaultScan && hasBaselineFile,
  });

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

  return { scannedFiles, violations: combined };
}
