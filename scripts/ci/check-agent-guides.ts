#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { iterInlineCodeSpans } from "../lib/doc-files.mts";
import { collectMarkdownReferences } from "../lib/doc-markdown.mts";
import { reportViolations, type GuardViolation } from "../lib/report-violations.mts";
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
  const anchors = new Map<string, Set<string>>();

  for (const file of files) {
    const source = resolve(cwd, file);
    if (!statSync(source, { throwIfNoEntry: false })?.isFile()) {
      violations.push({ file, rule: "missing-guide", message: "Required guide missing" });
      continue;
    }
    const content = readFileSync(source, "utf8");
    if (file === "AGENTS.md" || file.endsWith("/AGENTS.md")) {
      const limit = file === "AGENTS.md" ? 6144 : 2560;
      const bytes = Buffer.byteLength(content);
      if (bytes > limit) violations.push({ file, rule: "size", message: `${bytes} bytes exceeds ${limit}` });
      for (const [index, text] of content.split("\n").entries()) {
        if (/\b20\d{2}-\d{2}-\d{2}\b/.test(text)) {
          violations.push({ file, line: index + 1, rule: "date", message: "Move dated directives to a tracked issue" });
        }
        if (text.includes("<!-- BEGIN:nextjs-agent-rules -->")) {
          violations.push({ file, line: index + 1, rule: "nextjs", message: "Remove generated Next.js rules" });
        }
      }
    }

    function checkTarget(target: string, line?: number) {
      if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)) return;
      const fail = (message: string) => {
        violations.push({ file, line, rule: "reference", message: `${target}: ${message}` });
      };
      const [raw, fragment = ""] = target.split("#", 2);
      let path, anchor;
      try {
        path = decodeURIComponent(raw.split("?")[0]);
        anchor = decodeURIComponent(fragment);
      } catch {
        return fail("invalid URL encoding");
      }
      const fromRoot = path.startsWith("/") || (line !== undefined && !/^\.{1,2}\//.test(path));
      const dest = path ? resolve(fromRoot ? cwd : dirname(source), path.replace(/^\//, "")) : source;
      const rel = relative(cwd, dest);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return fail("outside repository");
      const stat = statSync(dest, { throwIfNoEntry: false });
      if (!stat || (path.endsWith("/") && !stat.isDirectory())) return fail("missing path");
      if (!anchor) return;
      if (!stat.isFile()) return fail("expected a file with headings");
      if (!anchors.has(dest)) anchors.set(dest, collectMarkdownReferences(readFileSync(dest, "utf8")).anchors);
      if (!anchors.get(dest)?.has(anchor)) fail("missing heading");
    }

    const refs = collectMarkdownReferences(content);
    anchors.set(source, refs.anchors);
    for (const link of refs.links) checkTarget(link);
    for (const { value, line } of iterInlineCodeSpans(content)) {
      for (const token of value.split(/\s+/)) {
        const target = codePath(token);
        if (target) checkTarget(target, line);
      }
    }
  }
  return { violations, scannedFiles: files.length };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const { violations, scannedFiles } = checkAgentGuides();
  process.exitCode = reportViolations({
    guard: "agent-guides", violations, json: values.json === true, summary: `Checked ${scannedFiles} guides`,
  });
}, { usage: USAGE });
