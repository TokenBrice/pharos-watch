#!/usr/bin/env node
import { statSync } from "node:fs";
import { resolve } from "node:path";

import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { createMarkdownReader, isExternalTarget, iterInlineCodeSpans, outsideRepository, resolveDocTarget } from "../lib/doc-files.mts";
import { reportViolations, writeJsonReport, type GuardViolation } from "../lib/report-violations.mts";
import { collectSourceFilesUnderRoots } from "../lib/source-files.mts";

const USAGE = "Usage: node --import tsx scripts/ci/check-agent-guides.ts [--json]";
const ROOT_GUIDES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"];

// Code citations use repository paths, except explicit ./ and ../ references.
function codePath(token: string): string | undefined {
  const target = token.replace(/^@(?=[\w.-]+\.md$)/, "").replace(/:\d+:\d+$|:\d+$/, "");
  const [path] = target.split("#");
  if (!/^[\w./[\]-]+$/.test(path)) return;
  if (path.includes("/") || /^\.\w/.test(path) || /\.(?:mdx?|[cm]?[jt]sx?|json|ya?ml|toml|css|sql|sh|txt)$/i.test(path)) {
    return target;
  }
}

export function checkAgentGuides(cwd = process.cwd()) {
  const nested = collectSourceFilesUnderRoots(["."], cwd, {
    extensions: [".md"],
    excludedDirs: [".git", "node_modules", ".next", ".worktrees", "coverage", "out", "agents"],
  }).filter((file) => file.endsWith("/AGENTS.md"));
  const files = [...ROOT_GUIDES, ...nested];
  const violations: GuardViolation[] = [];
  const warnings: GuardViolation[] = [];
  const read = createMarkdownReader();

  for (const file of files) {
    const source = resolve(cwd, file);
    if (!statSync(source, { throwIfNoEntry: false })?.isFile()) {
      violations.push({ file, rule: "missing-guide", message: "Required guide missing" });
      continue;
    }
    const document = read(source);
    if (file === "AGENTS.md" || file.endsWith("/AGENTS.md")) {
      const limit = file === "AGENTS.md" ? 6144 : 2560;
      const bytes = Buffer.byteLength(document.content);
      if (bytes > limit) warnings.push({ file, rule: "size", message: `${bytes} bytes exceeds ${limit}` });
      for (const [index, text] of document.lines.entries()) {
        if (/\b20\d{2}-\d{2}-\d{2}\b/.test(text)) {
          warnings.push({ file, line: index + 1, rule: "date", message: "Move dated directives to a tracked issue" });
        }
        if (text.includes("<!-- BEGIN:nextjs-agent-rules -->")) {
          violations.push({ file, line: index + 1, rule: "nextjs", message: "Remove generated Next.js rules" });
        }
      }
    }

    function checkTarget(target: string, line?: number) {
      if (isExternalTarget(target)) return;
      const fail = (message: string) => {
        violations.push({ file, line, rule: "reference", message: `${target}: ${message}` });
      };
      const resolved = resolveDocTarget(source, target, cwd, line !== undefined);
      if (!resolved) return fail("invalid URL encoding");
      const { filePath, fragment, directory } = resolved;
      if (outsideRepository(cwd, filePath)) return fail("outside repository");
      const stat = statSync(filePath, { throwIfNoEntry: false });
      if (!stat || (directory && !stat.isDirectory())) return fail("missing path");
      if (!fragment) return;
      if (!stat.isFile()) return fail("expected a file with headings");
      if (!read(filePath).refs.anchors.has(fragment)) fail("missing heading");
    }

    for (const link of document.refs.links) checkTarget(link);
    for (const { value, line } of iterInlineCodeSpans(document)) {
      for (const token of value.split(/\s+/)) {
        const target = codePath(token);
        if (target) checkTarget(target, line);
      }
    }
  }
  return { violations, warnings, scannedFiles: files.length };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const { violations, warnings, scannedFiles } = checkAgentGuides();
  if (values.json === true) {
    writeJsonReport({ guard: "agent-guides", violations, warnings, summary: `Checked ${scannedFiles} guides` });
    process.exitCode = violations.length ? 1 : 0;
    return;
  }
  for (const { file, line, rule, message } of warnings) {
    process.stdout.write(`[agent-guides] warning: ${[file, line].filter(Boolean).join(":")} [${rule}] ${message}\n`);
  }
  process.exitCode = reportViolations({
    guard: "agent-guides", violations, summary: `Checked ${scannedFiles} guides`,
  });
}, { usage: USAGE });
