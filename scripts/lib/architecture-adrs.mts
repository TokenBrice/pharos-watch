import { splitLines } from "./doc-files.mts";

// Single parser for `#### ADR-N` records in docs/architecture.md, shared by the
// verified-doc-links charter linter and the doc-ownership routing tests (R5).
// Metadata grammar: docs/process/agent-artifacts.md#architectural-decisions.

export const ADR_METADATA_KEYS = ["Status", "Relations", "Enforcement", "Evidence"] as const;
export const ADR_TOMBSTONE_STATUS_PREFIXES = ["Superseded", "Consolidated into ", "Demoted to "] as const;
export const ADR_ACTIVE_STATUS_PREFIXES = ["Partially superseded", "Parity gate active"] as const;

const OPEN_FENCE_RE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const QUICK_NAV_PREFIX = "Read an individual decision rather than the entire record collection:";

export interface AdrLine {
  text: string;
  /** 1-based source line. */
  line: number;
  fenced?: boolean;
}

export interface ArchitectureAdr {
  id: number;
  /** 1-based heading line. */
  line: number;
  /** First non-blank line after the heading when it opens with `**`; otherwise null. */
  metadata: string | null;
  segments: Array<{ key: string; value: string }>;
  /** Lines after the metadata line up to the next real heading. */
  body: AdrLine[];
  status: string | undefined;
  tombstone: boolean;
}

export interface ParsedArchitectureAdrs {
  adrs: ArchitectureAdr[];
  malformedHeadings: AdrLine[];
  quickNavLines: AdrLine[];
}

export function matchesAdrStatusPrefix(status: string, prefix: string): boolean {
  if (prefix.endsWith(" ")) return status.startsWith(prefix);
  return status === prefix || (status.startsWith(prefix) && /^[\s.,;:(]/.test(status[prefix.length] ?? ""));
}

/** Parses real ADR sections, malformed ADR headings and quick-nav lines while respecting CommonMark fences. */
export function parseArchitectureAdrDocument(content: string): ParsedArchitectureAdrs {
  const sections: Array<{ id: number; line: number; lines: AdrLine[] }> = [];
  const malformedHeadings: AdrLine[] = [];
  const quickNavLines: AdrLine[] = [];
  let current: (typeof sections)[number] | null = null;
  let fence: string | null = null;
  for (const [index, text] of splitLines(content).entries()) {
    const line = index + 1;
    if (fence !== null) {
      const close = CLOSE_FENCE_RE.exec(text)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      current?.lines.push({ text, line, fenced: true });
      continue;
    }
    const open = OPEN_FENCE_RE.exec(text);
    if (open) {
      fence = (open[1] ?? open[2])!;
      current?.lines.push({ text, line, fenced: true });
      continue;
    }
    if (text.startsWith(QUICK_NAV_PREFIX)) quickNavLines.push({ text, line });
    if (/^ {0,3}#{1,6}\s/.test(text)) {
      const heading = /^#### ADR-(\d+)\s*$/.exec(text);
      if (heading) {
        current = { id: Number(heading[1]), line, lines: [] };
        sections.push(current);
      } else {
        if (/^ {0,3}#{1,6}\s+ADR-(\d+)\b/.test(text)) malformedHeadings.push({ text, line });
        current = null;
      }
      continue;
    }
    current?.lines.push({ text, line, fenced: false });
  }
  const adrs = sections.map(({ id, line, lines }) => {
    const first = lines.findIndex((entry) => entry.text.trim() !== "");
    const metadata = first >= 0 && !lines[first].fenced && lines[first].text.startsWith("**")
      ? lines[first].text.trim()
      : null;
    const segments = metadata === null ? [] : metadata.split(/\s+·\s+(?=\*\*[A-Za-z]+:\*\*)/).map((segment) => {
      const match = /^\*\*([A-Za-z]+):\*\*\s*(.*)$/s.exec(segment);
      return { key: match?.[1] ?? "", value: (match?.[2] ?? segment).trim() };
    });
    const status = segments.find((segment) => segment.key === "Status")?.value;
    return {
      id,
      line,
      metadata,
      segments,
      body: metadata === null ? lines : lines.slice(first + 1),
      status,
      tombstone: status !== undefined && ADR_TOMBSTONE_STATUS_PREFIXES.some((prefix) => matchesAdrStatusPrefix(status, prefix)),
    };
  });
  return { adrs, malformedHeadings, quickNavLines };
}

/** Parses real ADR sections, ignoring headings inside fenced code blocks. */
export function parseArchitectureAdrs(content: string): ArchitectureAdr[] {
  return parseArchitectureAdrDocument(content).adrs;
}
