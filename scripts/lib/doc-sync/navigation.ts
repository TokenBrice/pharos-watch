import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseMarkdownSections, requiresDocNavigation } from "../doc-markdown.mts";
import { type Failure, read } from "./shared";

const ROOT = resolve(import.meta.dirname, "../../..");
const NAVIGATION_SCAN_LINES = 20;
const ANCHOR_LINK = /\]\(#([^)\s]+)\)/g;

function listDocs(directory = "docs"): string[] {
  return readdirSync(resolve(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return listDocs(path);
    return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
  }).sort();
}

let docs: string[] | undefined;

export function navigationBlock(content: string): string | null {
  const lines = content.split("\n").slice(0, NAVIGATION_SCAN_LINES);
  const start = lines.findIndex((line) => line.startsWith("> **Agent navigation**"));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && !line.startsWith(">"));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

/** Agent navigation blocks must point at live headings. */
export function collectNavigationFailures(file: string, content: string): Failure[] {
  const block = navigationBlock(content);
  if (block === null || !requiresDocNavigation(content)) return [];
  const failures: Failure[] = [];
  const sections = parseMarkdownSections(content).sections;
  for (const [, anchor] of block.matchAll(ANCHOR_LINK)) {
    if (!sections.has(anchor)) {
      failures.push({ file, label: `navigation anchor #${anchor}`, expected: "an existing heading", found: null });
    }
  }
  return failures;
}

export function checkDocNavigation(failures: Failure[], readDocument: typeof read): void {
  docs ??= listDocs();
  for (const file of docs) failures.push(...collectNavigationFailures(file, readDocument(file)));
}
