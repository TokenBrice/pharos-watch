import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { collectMarkdownReferences, markdownProseLines } from "./doc-markdown.mts";
import { collectSourceFiles } from "./source-files.mts";

// Documentation trees have no test/mock directories to skip, so the walker runs
// with an empty exclusion set rather than the source-scanner default.
const NO_EXCLUDED_DIRS = new Set<string>();
export interface InlineCodeSpan {
  line: number;
  value: string;
}

export function collectMarkdownFiles(rootDir: string): string[] {
  return collectSourceFiles(rootDir, { extensions: [".md"], excludedDirs: NO_EXCLUDED_DIRS });
}

export function getVerifiedDocFiles(repoRoot = process.cwd()): string[] {
  const docsRoot = resolve(repoRoot, "docs");
  return [
    resolve(repoRoot, "README.md"),
    ...collectMarkdownFiles(docsRoot),
  ];
}

export function splitLines(text: string): string[] {
  return text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

export class MarkdownSnapshot {
  private rawLines?: string[];
  private proseLines?: string[];
  private references?: ReturnType<typeof collectMarkdownReferences>;

  constructor(readonly content: string) {}

  get lines() { return this.rawLines ??= splitLines(this.content); }
  get prose() { return this.proseLines ??= markdownProseLines(this.lines); }
  get refs() { return this.references ??= collectMarkdownReferences(this.content, this.prose); }
}

/** One snapshot per path per invocation. A fresh reader sees subsequent edits on disk. */
export function createMarkdownReader() {
  const snapshots = new Map<string, MarkdownSnapshot>();
  return (file: string) => {
    const path = resolve(file);
    let snapshot = snapshots.get(path);
    if (!snapshot) {
      snapshot = new MarkdownSnapshot(readFileSync(path, "utf8"));
      snapshots.set(path, snapshot);
    }
    return snapshot;
  };
}

export function isExternalTarget(target: string): boolean {
  return /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target);
}

export function outsideRepository(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export function resolveDocTarget(source: string, target: string, root: string, code = false) {
  const [raw, fragment = ""] = target.split("#", 2);
  try {
    const path = decodeURIComponent(raw.split("?")[0]);
    const fromRoot = path.startsWith("/") || (code && !/^\.{1,2}\//.test(path));
    const filePath = path ? resolve(fromRoot ? root : dirname(source), path.replace(/^\//, "")) : source;
    return { filePath, fragment: decodeURIComponent(fragment.trim()), directory: path.endsWith("/") };
  } catch {
    return null;
  }
}

export function* iterInlineCodeSpans(content: string | MarkdownSnapshot): Generator<InlineCodeSpan> {
  const snapshot = typeof content === "string" ? new MarkdownSnapshot(content) : content;
  for (const [lineIndex, line] of snapshot.prose.entries()) {
    const regex = /`([^`\n]+)`/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(line)) !== null) {
      yield {
        line: lineIndex + 1,
        value: match[1] ?? "",
      };
    }
  }
}
