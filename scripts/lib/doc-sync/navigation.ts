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
const slugCache = new Map<string, string[]>();

interface Section {
  readonly level: number;
  readonly bytes: number;
}

/**
 * Renderer slugs depend only on heading text and order, so the renderer parses
 * a heading-only skeleton (cached across body edits) and byte ranges come
 * from the source lines.
 */
function documentSections(content: string): Map<string, Section> {
  const lines = content.split("\n");
  const headings: { line: number; level: number }[] = [];
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    } else if (marker) fence = marker;
    else {
      const heading = /^ {0,3}(#{1,6})(?:\s|$)/.exec(line);
      if (heading) headings.push({ line: index, level: heading[1].length });
    }
  });
  const skeleton = headings.map(({ line }) => lines[line]).join("\n\n");
  let ids = slugCache.get(skeleton);
  if (!ids) {
    ids = [...parseMarkdownSections(skeleton).sections.keys()];
    slugCache.set(skeleton, ids);
  }
  if (ids.length !== headings.length) throw new Error("navigation: heading skeleton did not round-trip");
  const lineBytes = lines.map((line, index) => Buffer.byteLength(line, "utf8") + (index < lines.length - 1 ? 1 : 0));
  const sections = new Map<string, Section>();
  headings.forEach(({ line, level }, index) => {
    const end = headings.slice(index + 1).find((next) => next.level <= level)?.line ?? lines.length;
    let bytes = 0;
    for (let cursor = line; cursor < end; cursor++) bytes += lineBytes[cursor];
    sections.set(ids[index], { level, bytes });
  });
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
