import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseMarkdownSections, requiresDocNavigation } from "../doc-markdown.mts";
import { type Failure, read } from "./shared";

const ROOT = resolve(import.meta.dirname, "../../..");
const NAVIGATION_SCAN_LINES = 20;
/** Primary-section advisory budget from docs/process/agent-start-here.md#reading-budgets. */
export const NAVIGATION_SECTION_BUDGET_BYTES = 25 * 1024;
const SIZE_HINT = /\]\(#([^)\s]+)\)\s*\(?~([0-9][0-9.]*) KB\)?/g;
const ANCHOR_LINK = /\]\(#([^)\s]+)\)/g;

function listDocs(directory = "docs"): string[] {
  return readdirSync(resolve(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return listDocs(path);
    return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
  }).sort();
}

let docs: string[] | undefined;

interface Section {
  readonly level: number;
  readonly bytes: number;
}

function headingLevelAt(lines: readonly string[], startLine: number, endLine: number): number {
  const first = lines[startLine]?.replace(/\r$/, "") ?? "";
  const atx = /^ {0,3}(#{1,6})(?=[ \t]|$)/.exec(first);
  if (atx) return atx[1].length;
  for (let cursor = startLine + 1; cursor < endLine; cursor++) {
    const underline = lines[cursor]?.replace(/\r$/, "") ?? "";
    if (/^ {0,3}(=+|-+)[ \t]*$/.test(underline)) return underline.includes("=") ? 1 : 2;
  }
  return 2;
}

/** Derive headings, slugs, and section byte ranges from the canonical Markdown parser. */
function documentSections(content: string): Map<string, Section> {
  const parsed = parseMarkdownSections(content);
  const sections = new Map<string, Section>();
  for (const [id, range] of parsed.sections) {
    sections.set(id, {
      level: headingLevelAt(parsed.lines, range.startLine, range.endLine),
      bytes: Buffer.byteLength(content.slice(range.start, range.end), "utf8"),
    });
  }
  return sections;
}

export function navigationBlock(content: string): string | null {
  const lines = content.split("\n").slice(0, NAVIGATION_SCAN_LINES);
  const start = lines.findIndex((line) => line.startsWith("> **Agent navigation**"));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && !line.startsWith(">"));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

/**
 * Agent navigation blocks must point at live headings. Size hints (`~N KB`)
 * stay within tolerance, and a sized block names every oversized H2 section.
 */
export function collectNavigationFailures(file: string, content: string): Failure[] {
  const block = navigationBlock(content);
  if (block === null || !requiresDocNavigation(content)) return [];
  const failures: Failure[] = [];
  const add = (label: string, expected: string, found: string | null) => failures.push({ file, label, expected, found });
  const sections = documentSections(content);
  for (const [, anchor] of block.matchAll(ANCHOR_LINK)) {
    if (!sections.has(anchor)) add(`navigation anchor #${anchor}`, "an existing heading", null);
  }
  const hinted = new Set<string>();
  for (const [, anchor, hint] of block.matchAll(SIZE_HINT)) {
    hinted.add(anchor);
    const bytes = sections.get(anchor)?.bytes;
    if (bytes === undefined) continue;
    const actualKb = bytes / 1024;
    const hintedKb = Number(hint);
    if (!Number.isFinite(hintedKb) || Math.abs(actualKb - hintedKb) > Math.max(3, actualKb * 0.3)) {
      add(`navigation size #${anchor}`, `~${Math.round(actualKb)} KB`, `~${hint} KB`);
    }
  }
  if (hinted.size === 0) return failures;
  for (const [anchor, { level, bytes }] of sections) {
    if (level === 2 && bytes >= NAVIGATION_SECTION_BUDGET_BYTES && !hinted.has(anchor)) {
      add(`navigation omits oversized section #${anchor}`, `[...](#${anchor}) ~${Math.round(bytes / 1024)} KB`, null);
    }
  }
  return failures;
}

export function checkDocNavigation(failures: Failure[], readDocument: typeof read): void {
  docs ??= listDocs();
  for (const file of docs) failures.push(...collectNavigationFailures(file, readDocument(file)));
}
