#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { walkAst } from "./walk-ast.ts";
import ts from "typescript";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { reportViolations, writeJsonReport } from "../lib/report-violations.mts";
import { collectSourceFilesUnderRoots } from "../lib/source-files.mts";
import {
  applyGuardBaselineToViolations,
  loadStaticGuardBaselines,
  verifyStaticGuardBaselineRatchet,
} from "../lib/static-guard-baseline.mjs";

const USAGE = "Usage: npm run check:inline-escape-comments [-- --json]";
const GUARD = "inline-escape-comments";
const MIN_REASON_LENGTH = 8;
const ROOTS = ["src", "worker/src", "worker/scripts", "shared", "functions", "scripts"];
const EXCLUDED = [
  "__tests__", "__mocks__", "__fixtures__", "test", "tests", "test-helpers", "test-utils",
  "fixtures", "generated", "__generated__", "node_modules",
];

interface EscapeSite {
  file: string;
  line: number;
  rule: string;
  text: string;
  snippet: string;
  reason: string;
}

export function scanInlineEscapeComments(cwd = process.cwd()) {
  const sites: EscapeSite[] = [];
  const files = collectSourceFilesUnderRoots(ROOTS, cwd, {
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    excludedDirs: EXCLUDED,
  }).filter((file) => !/\.(?:test|spec|test-support|fixture|generated|d)\.[cm]?[jt]sx?$/.test(file));

  for (const file of files) {
    const source = readFileSync(resolve(cwd, file), "utf8");
    if (!/pharos-allow-|SAFETY:|eslint(?:-disable|\s)/.test(source)) continue;
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const seen = new Set<number>();
    // Only visit comment trivia at token boundaries. Strings, template text
    // and regex literals can contain examples of these exact directives.
    function collect(range: ts.CommentRange) {
      if (seen.has(range.pos)) return;
      seen.add(range.pos);
      const text = source.slice(range.pos, range.end);
      const safety = /^\/\/\s*SAFETY:(.*)$/.exec(text);
      const allow = /^\/\/\s*(pharos-allow-[a-z0-9-]+)\s*:(.*)$/.exec(text);
      const body = text.slice(2, text.startsWith("/*") ? -2 : undefined).trim();
      const eslint = /^eslint-disable(?:-next-line|-line)?(?=\s|$)/.exec(body);
      const config = text.startsWith("/*") && /^eslint\s/.test(body)
        && /(?:\bpharos\/|:\s*\[?\s*["']?(?:off|0)\b)/i.test(body.split(/\s--\s/, 1)[0]);
      if (!allow && !safety && !eslint && !config) return;
      const reason = (allow?.[2] ?? safety?.[1] ?? /\s--\s+([\s\S]*)/.exec(body)?.[1] ?? "").trim();
      const line = ast.getLineAndCharacterOfPosition(range.pos).line;
      // Bind the review to the code it suppresses, including same-line disables.
      const target = eslint?.[0] === "eslint-disable-line"
        ? source.slice(ast.getLineStarts()[line], range.pos)
        : source.slice(range.end).trimStart().split("\n", 1)[0];
      sites.push({ file, line: line + 1, rule: allow?.[1] ?? (safety ? "safety" : "eslint-disable"), text, reason, snippet: allow ? text : `${text}\n${target}` });
    }
    walkAst(ast, (node) => {
      ts.getLeadingCommentRanges(source, node.pos)?.forEach(collect);
      ts.getTrailingCommentRanges(source, node.end)?.forEach(collect);
    }, ast);
  }
  return { scannedFiles: files.length, sites };
}

export function checkInlineEscapeComments(cwd = process.cwd(), options: { checkRatchet?: boolean } = {}) {
  const { scannedFiles, sites } = scanInlineEscapeComments(cwd);
  const { violations, stale } = applyGuardBaselineToViolations(GUARD, sites, {
    cwd, baseline: loadStaticGuardBaselines(cwd, { required: true, rich: true }).guards[GUARD],
  });
  const failures = new Set(violations);
  for (const site of sites) {
    if (site.rule === "safety" && site.reason.length < MIN_REASON_LENGTH) failures.add(site);
  }
  const errors = [...failures].map(({ file, line, rule, reason, text }) => {
    const message = reason.length >= MIN_REASON_LENGTH ? "unapproved escape"
      : rule === "safety" ? "SAFETY requires at least 8 characters" : "expected -- <reason> of at least 8 characters";
    return `${file}:${line} ${message}: ${text}`;
  });
  for (const item of stale) errors.push(`${item.file}: ${item.text}`);
  if (options.checkRatchet !== false) errors.push(...verifyStaticGuardBaselineRatchet({ cwd }));
  return { scannedFiles, sites: sites.length, violations: errors };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const report = checkInlineEscapeComments();
  if (values.json) {
    writeJsonReport(report);
    process.exitCode = report.violations.length ? 1 : 0;
  } else {
    process.exitCode = reportViolations({
      label: "Inline escape comments",
      violations: report.violations,
      scannedCount: report.scannedFiles,
      hint: "Fix new sites without adding a suppression. Remove obsolete baseline entries when deleting escapes.",
    });
  }
}, { usage: USAGE });
