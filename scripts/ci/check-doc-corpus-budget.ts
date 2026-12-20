#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { z } from "zod";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested, writeFileResolved } from "../lib/cli-args.mjs";
import { collectMarkdownFiles, splitLines } from "../lib/doc-files.mts";
import { parseMarkdownSections } from "../lib/doc-markdown.mts";
import { reportViolations, type GuardViolation } from "../lib/report-violations.mts";

const PATH = ".ci/doc-corpus-budget.json";
const USAGE = `Usage: npm run check:doc-corpus-budget -- [--base <ref>] [--update-baseline] [--json]
Check docs/**/*.md against the checked-in budget and the frozen base (PR_BASE_SHA or HEAD).
--update-baseline writes measured reductions only. --json emits machine-readable diagnostics.`;
const FILE_LIMIT = 50 * 1024;
const SECTION_LIMIT = 20 * 1024;
const count = z.int().nonnegative();
const Budget = z.strictObject({
  totalBytes: count,
  largeFiles: z.record(z.string(), count),
  largeSections: z.record(z.string(), count),
  longLines: z.record(z.string(), count),
});
type Budget = z.infer<typeof Budget>;

// Both documentation guards must reject a PR that buys headroom by editing its own lock.
// Only a base predating the lock can seed one. Missing refs and failed blob reads are errors.
export function readBudgetAtBase(path: string, base: string): unknown {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  const tree = git("rev-parse", "--verify", "--end-of-options", `${base}^{tree}`).trim();
  if (!git("ls-tree", "--name-only", tree, "--", path)) return undefined;
  return JSON.parse(git("show", `${tree}:${path}`));
}

export function measureCorpus(root: string): Budget {
  const budget: Budget = { totalBytes: 0, largeFiles: {}, largeSections: {}, longLines: {} };
  const files = collectMarkdownFiles(resolve(root, "docs")).sort();
  if (!files.length) throw new Error("No Markdown files found in docs/");
  for (const path of files) {
    const file = relative(root, path).replaceAll("\\", "/");
    const content = readFileSync(path, "utf8");
    const bytes = Buffer.byteLength(content);
    budget.totalBytes += bytes;
    if (bytes >= FILE_LIMIT) budget.largeFiles[file] = bytes;
    const long = splitLines(content).filter((line) => line.length > 1200 && [...line].length > 1200).length;
    if (long) budget.longLines[file] = long;
    if (bytes <= SECTION_LIMIT) continue;
    // Renderer slugs distinguish duplicate headings and exclude code examples.
    const { sections, lines } = parseMarkdownSections(content);
    for (const [slug, { start, end, startLine }] of sections) {
      const hashes = /^ {0,3}(#{1,6})(?:\s|$)/.exec(lines[startLine])?.[1];
      if (hashes ? hashes !== "##" : !/^ {0,3}-+\s*$/.test(lines[startLine + 1] ?? "")) continue;
      const size = Buffer.byteLength(content.slice(start, end));
      if (size > SECTION_LIMIT) budget.largeSections[`${file}#${slug}`] = size;
    }
  }
  return budget;
}

export function corpusViolations(current: Budget, limit: Budget): GuardViolation[] {
  const violations: GuardViolation[] = [];
  if (current.totalBytes > limit.totalBytes) {
    violations.push({ rule: "totalBytes", file: "docs", message: `${current.totalBytes} bytes > ${limit.totalBytes}` });
  }
  for (const rule of ["largeFiles", "largeSections", "longLines"] as const) {
    for (const [key, value] of Object.entries(current[rule])) {
      const max = limit[rule][key] ?? (rule === "largeFiles" ? FILE_LIMIT - 1 : rule === "largeSections" ? SECTION_LIMIT : 0);
      const unit = rule === "longLines" ? "lines over 1,200 characters" : "bytes";
      if (value > max) violations.push({ rule, file: key.split("#")[0], message: `${key}: ${value} ${unit} > ${max}` });
    }
  }
  return violations;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { base: { type: "string" }, "update-baseline": { type: "boolean" }, json: { type: "boolean" } },
  });
  if (writeCliHelpIfRequested({ help: values.help === true }, USAGE)) return;
  const base = typeof values.base === "string" ? values.base : process.env.PR_BASE_SHA || process.env.GITHUB_BASE_SHA || "HEAD";
  const frozen = readBudgetAtBase(PATH, base);
  const update = values["update-baseline"] === true;
  const current = measureCorpus(process.cwd());
  const locked = update && !existsSync(PATH) ? current : Budget.parse(JSON.parse(readFileSync(PATH, "utf8")));
  const violations = corpusViolations(current, locked);
  if (frozen !== undefined) violations.push(...corpusViolations(locked, Budget.parse(frozen)));
  if (update && !violations.length) writeFileResolved(PATH, JSON.stringify(current, null, 2) + "\n");
  process.exitCode = reportViolations({
    guard: "doc-corpus-budget", violations, json: values.json === true,
    summary: `Documentation corpus: ${current.totalBytes} bytes, ${Object.keys(current.largeFiles).length} large files, ${Object.keys(current.largeSections).length} large sections`,
  });
}, { label: "doc-corpus-budget", usage: USAGE });
