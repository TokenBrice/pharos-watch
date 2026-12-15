import type { Root, RootContent } from "mdast";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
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

function nodeText(node: RootContent): string {
  if (node.type === "delete") return "";
  if ("children" in node) return node.children.map(nodeText).join("");
  return node.type === "text" || node.type === "inlineCode" ? node.value : "";
}

function hasCitationLink(node: RootContent): boolean {
  if (node.type === "delete" || node.type === "inlineCode" || node.type === "code") return false;
  if (node.type === "link") return node.url === TON_URL && nodeText(node).trim() !== "";
  return "children" in node && node.children.some(hasCitationLink);
}

function parseEvidenceLog(source: string) {
  const rows: string[][] = [];
  let sections = 0;
  let cited = false;
  function inspect(root: Root): void {
    let inSection = false;
    let inTableSection = false;
    let inSusde = false;
    for (const node of root.children) {
      if (node.type === "heading" && node.depth <= 2) {
        inSection = node.depth === 2 && nodeText(node) === SECTION;
        inTableSection = inSection;
        if (inSection) sections++;
        inSusde = false;
      } else if (inSection && node.type === "heading" && node.depth === 3) {
        inTableSection = false;
        inSusde = /^sUSDe\b/.test(nodeText(node));
      } else if (inTableSection && node.type === "table") {
        const header = node.children[0]?.children.map((cell) => nodeText(cell).trim()) ?? [];
        if (header.length === TABLE_HEADER.length && header.every((cell, index) => cell === TABLE_HEADER[index])) {
          for (const row of node.children.slice(1)) rows.push(row.children.map(nodeText));
        }
      } else if (inSusde) {
        cited ||= hasCitationLink(node);
      }
    }
  }
  Markdown({ children: source, remarkPlugins: [remarkGfm, () => inspect] });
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
