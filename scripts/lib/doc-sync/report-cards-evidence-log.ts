import { type Failure, read } from "./shared";

/**
 * Issue #1683 (escrow/unmatched-supply slice): the four compact-grades rows
 * transcribed from public/datasets/scores-latest/2026-11-07.json (git blob
 * 43ad3e6ba05463ba63c3cc3de37d0c6857f835c0 — the public generator prunes
 * snapshots after 90 days, so checks never read the prunable file). Shared by
 * worker/src/lib/__tests__/safety-score-v9-extension-supply.test.ts and the
 * doc-sync check below: the log's historical reason-code claim is compared
 * against this fixture, so neither side can drift alone.
 */
export const ISSUE_1683_COMPACT_GRADES_ROWS = [
  { stablecoinId: "reusd-re-protocol", logName: "reUSD", ratingStatus: "rated", partialEvidence: null, reasonCodes: ["material-reserve-slice-unstructured", "nonmaterial-bridge-supply-unmatched", "runtime-bridge-materiality-unavailable", "unresolved-control-identity"] },
  { stablecoinId: "susn-noon", logName: "sUSN", ratingStatus: "rated", partialEvidence: null, reasonCodes: ["material-reserve-slice-unstructured", "nonmaterial-bridge-supply-unmatched", "selected-bridge-route-unresolved", "unresolved-control-identity"] },
  { stablecoinId: "nopal-nest", logName: "nOPAL", ratingStatus: "rated", partialEvidence: null, reasonCodes: ["bounded-mechanism-review", "material-reserve-slice-unstructured", "missing-runtime-route-evidence", "missing-same-notional-route", "nonmaterial-bridge-supply-unmatched", "selected-bridge-route-unresolved", "unresolved-control-identity"] },
  { stablecoinId: "susde-ethena", logName: "sUSDe", ratingStatus: "rated", partialEvidence: null, reasonCodes: ["unresolved-control-identity"] },
];

const FILE = "docs/process/report-cards-evidence-log.md";
const SECTION = "Escrow and Unmatched-Supply Rows — 2026-11-20";
const TON_URL = "https://ethena.ston.fi/";

// The review table binds a decision to its asset and evidence. Explanations,
// row order, Markdown emphasis and citation labels are free to change.
const DISPOSITIONS: ReadonlyArray<readonly [label: string, asset: string, evidence: string, decision: string]> = [
  ["susde-aptos-escrow-binding", "sUSDe", "Aptos escrow binding", "unproven"],
  ["susde-aptos-attribution-blocked", "sUSDe", "Aptos attribution", "blocked"],
  ["susde-tempo-peer-one-way", "sUSDe", "Tempo peer", "one-way"],
  ["susn-extension-escrow-proof", "sUSN", "Escrow proof per added leg", "required"],
  ["susn-extension-timing-reconcile", "sUSN", "Pending messages and cross-read timing", "required"],
  ["nopal-accepted-partition-blocker", "nOPAL", "Accepted generation and supply partition", "required"],
  ["nopal-partition-reconciliation", "nOPAL", "Positive shares after provider exclusions", "reconcile all"],
  ["nopal-diagnostics-subordinate", "nOPAL", "Join diagnostics", "explanatory only"],
  ["nopal-subthreshold-residual-both-lists", "nOPAL", "Subthreshold residual in unmatchedRowIdentities and unprovenRouteJoins", "absent from both"],
];

const TABLE_HEADER = ["Asset", "Evidence", "Disposition"];

// A deliberately small GFM subset: ATX headings, fenced code, pipe tables and
// inline links. Code spans and strikethrough never carry decisions or citations.
const CODE_SPAN = /(`+)([\s\S]*?[^`])\1(?!`)/g;
const STRIKETHROUGH = /~~?(?=\S)[\s\S]*?\S~~?/g;
// The optional link title is validated by `isLinkTitle` to keep the pattern linear.
const INLINE_LINK = /(!?)\[((?:\\.|[^\\\]])*)\]\(\s*<?([^\s)>]*)>?([^)]*)\)/g;

function isLinkTitle(tail: string): boolean {
  const title = tail.trim();
  if (title === "") return true;
  return /^\s/.test(tail) && title.length >= 2 && title.startsWith("\"") && title.endsWith("\"") && !title.slice(1, -1).includes("\"");
}

function withoutCode(text: string): string {
  return text.replace(CODE_SPAN, "");
}

function stripHtmlTags(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] === "<") {
      const close = text.indexOf(">", index + 1);
      if (close !== -1) {
        index = close + 1;
        continue;
      }
    }
    out += text[index];
    index++;
  }
  return out;
}

/** Visible inline text, matching the rendered table cell or heading. */
function inlineText(markdown: string): string {
  const spans: string[] = [];
  const protectedText = markdown.replace(CODE_SPAN, (_, _ticks: string, code: string) => {
    spans.push(code.replace(/^ (.*) $/s, "$1"));
    return `\u0000${spans.length - 1}\u0000`;
  });
  return stripHtmlTags(
    protectedText
      .replace(STRIKETHROUGH, "")
      .replace(INLINE_LINK, (link: string, image: string, label: string, _url: string, tail: string) => {
        if (!isLinkTitle(tail)) return link;
        return image ? "" : label;
      }),
  )
    .replace(/\*+|(^|\W)_+|_+(?=\W|$)/g, "$1")
    .replace(/\\(.)/g, "$1")
    .replace(/\u0000(\d+)\u0000/g, (_, index: string) => spans[Number(index)]);
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < line.length; index++) {
    if (line[index] === "\\" && line[index + 1] === "|") {
      current += "|";
      index++;
    } else if (line[index] === "|") {
      cells.push(current);
      current = "";
    } else current += line[index];
  }
  cells.push(current);
  if (cells[0].trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((cell) => inlineText(cell.trim()));
}

function isDelimiterRow(line: string, expectedWidth: number): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  const cells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.length === expectedWidth && cells.every((cell) => /^\s*:?-+:?\s*$/.test(cell));
}

function stripLineHtmlComments(line: string, inComment: boolean): { text: string; inComment: boolean } {
  let text = "";
  let cursor = 0;
  let active = inComment;
  while (cursor < line.length) {
    if (active) {
      const close = line.indexOf("-->", cursor);
      if (close === -1) return { text, inComment: true };
      cursor = close + 3;
      active = false;
    } else {
      const open = line.indexOf("<!--", cursor);
      if (open === -1) {
        text += line.slice(cursor);
        return { text, inComment: false };
      }
      text += line.slice(cursor, open);
      cursor = open + 4;
      active = true;
    }
  }
  return { text, inComment: active };
}

function hasCitationLink(markdown: string): boolean {
  let cited = false;
  const rest = withoutCode(markdown).replace(STRIKETHROUGH, "").replace(INLINE_LINK, (link: string, image: string, label: string, url: string, tail: string) => {
    if (!isLinkTitle(tail)) return link;
    cited ||= !image && url === TON_URL && inlineText(label).trim() !== "";
    return " ";
  });
  // GFM autolinks label the URL itself.
  return cited || rest.split(/[\s<>()]+/).some((token) => token === TON_URL);
}

function parseEvidenceLog(source: string) {
  const rows: string[][] = [];
  let sections = 0;
  let cited = false;
  let inSection = false;
  let inTableSection = false;
  let inSusde = false;
  let fence: string | null = null;
  let inComment = false;
  const rawLines = source.split("\n");
  const lines = rawLines.map((rawLine) => {
    const fenceMarker = /^ {0,3}(`{3,}|~{3,})/.exec(rawLine)?.[1];
    if (fence) {
      if (fenceMarker && fenceMarker[0] === fence[0] && fenceMarker.length >= fence.length) fence = null;
      return rawLine;
    }
    if (!inComment && fenceMarker) {
      fence = fenceMarker;
      return rawLine;
    }
    const stripped = stripLineHtmlComments(rawLine, inComment);
    inComment = stripped.inComment;
    return stripped.text;
  });
  fence = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fenceMarker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (fenceMarker && fenceMarker[0] === fence[0] && fenceMarker.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMarker) {
      fence = fenceMarker;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t](.*)$/.exec(line);
    if (heading) heading[2] = heading[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (heading && heading[1].length <= 2) {
      inSection = heading[1].length === 2 && inlineText(heading[2]).trim() === SECTION;
      inTableSection = inSection;
      if (inSection) sections++;
      inSusde = false;
      continue;
    }
    if (inSection && heading?.[1].length === 3) {
      inTableSection = false;
      inSusde = /^sUSDe\b/.test(inlineText(heading[2]).trim());
      continue;
    }
    if (inTableSection && line.trimStart().startsWith("|")) {
      const header = splitRow(line);
      const width = header.length;
      if (width > 0 && isDelimiterRow(lines[index + 1] ?? "", width)) {
        const matchesHeader = width === TABLE_HEADER.length && header.every((cell, cellIndex) => cell === TABLE_HEADER[cellIndex]);
        for (index += 2; index < lines.length && lines[index].trimStart().startsWith("|"); index++) {
          // GFM pads short rows and drops cells past the header width.
          const cells = splitRow(lines[index]).slice(0, width);
          if (matchesHeader) rows.push([...cells, ...Array<string>(width - cells.length).fill("")]);
        }
        index--;
        continue;
      }
    }
    if (inSusde) cited ||= hasCitationLink(line);
  }
  return { source, rows, sections, cited };
}

// Drift checks exercise many document variants against the same unchanged log.
let lastLog: ReturnType<typeof parseEvidenceLog> | undefined;

export function checkReportCardsEvidenceLog(failures: Failure[], readDocument: typeof read): void {
  const source = readDocument(FILE);
  if (lastLog?.source !== source) lastLog = parseEvidenceLog(source);
  const { rows, sections, cited } = lastLog;

  const fail = (label: string, expected: string, found: string | null = null) =>
    failures.push({ file: FILE, label: `issue-1683 ${label}`, expected, found });
  if (sections !== 1) {
    fail("evidence section", `one ## ${SECTION}`, String(sections));
    return;
  }
  if (!cited) fail("susde-ton-citation-link", TON_URL);
  const checkRow = (label: string, asset: string, evidence: string, decision: string) => {
    const matches = rows.filter(([name, field]) => name === asset && field === evidence);
    if (matches.length !== 1 || matches[0].length !== 3 || matches[0][2] !== decision) {
      fail(label, [asset, evidence, decision].join(" | "), matches.map((row) => row.join(" | ")).join("; ") || null);
    }
  };
  for (const row of DISPOSITIONS) checkRow(...row);
  for (const { logName, reasonCodes } of ISSUE_1683_COMPACT_GRADES_ROWS) {
    const reason = reasonCodes.filter((code) => code.includes("bridge-supply")).join(", ") || "none";
    checkRow("historical reason-code claim", logName, "Compact bridge-supply reason", reason);
  }
}
