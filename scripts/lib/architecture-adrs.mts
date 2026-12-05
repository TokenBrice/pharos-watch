import { splitLines } from "./doc-files.mts";

// Single parser for `#### ADR-N` records in docs/architecture.md, shared by the
// verified-doc-links charter linter and the doc-ownership routing tests (R5).
// Metadata grammar: docs/process/agent-artifacts.md#architectural-decisions.

export const ADR_METADATA_KEYS = ["Status", "Relations", "Enforcement", "Evidence"] as const;
export const ADR_TOMBSTONE_STATUS_PREFIXES = ["Superseded", "Consolidated into ", "Demoted to "] as const;
export const ADR_ACTIVE_STATUS_PREFIXES = ["Partially superseded", "Parity gate active"] as const;

export interface AdrLine {
  text: string;
  /** 1-based source line. */
  line: number;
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

/** Parses real ADR sections, ignoring headings inside fenced code blocks. */
export function parseArchitectureAdrs(content: string): ArchitectureAdr[] {
  const sections: Array<{ id: number; line: number; lines: AdrLine[] }> = [];
  let current: (typeof sections)[number] | null = null;
  let fence: string | null = null;
  for (const [index, text] of splitLines(content).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1];
    if (fence !== null) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = null;
    } else if (marker) {
      fence = marker;
    } else if (/^#{1,6}\s/.test(text)) {
      const heading = /^#### ADR-(\d+)\s*$/.exec(text);
      current = heading ? { id: Number(heading[1]), line: index + 1, lines: [] } : null;
      if (current) sections.push(current);
      continue;
    }
    current?.lines.push({ text, line: index + 1 });
  }
  return sections.map(({ id, line, lines }) => {
    const first = lines.findIndex((entry) => entry.text.trim() !== "");
    const metadata = first >= 0 && lines[first].text.startsWith("**") ? lines[first].text.trim() : null;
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
      tombstone: status !== undefined && ADR_TOMBSTONE_STATUS_PREFIXES.some((prefix) => status.startsWith(prefix)),
    };
  });
}
