#!/usr/bin/env node
import { reportViolations } from "../lib/report-violations.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { DEFAULT_SQL_SAFETY_ROOTS, type SqlSafetyReport } from "../lib/sql-safety/source.ts";
import { scanSqlInterpolationSafety } from "../lib/sql-safety/scan.ts";

export {
  DEFAULT_SQL_SAFETY_ROOTS, SQL_SAFETY_EXTENSIONS, type SqlSafetyRule, type SqlSafetyViolation,
} from "../lib/sql-safety/source.ts";
export { HEAVY_D1_TABLES } from "../lib/sql-safety/d1-query-cost.ts";
export { findInsertArityMismatches, sqlArityMismatches } from "../lib/sql-safety/insert-arity.ts";
export { SQL_INTERPOLATION_PATTERN, SQL_SAFETY_PATTERN } from "../lib/sql-safety/sql-interpolation.ts";
export { scanSqlInterpolationSafety, scanSqlSafetySource } from "../lib/sql-safety/scan.ts";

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
