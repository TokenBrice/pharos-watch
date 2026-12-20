import {
  Failure,
  findLineValue,
  read,
} from "./shared";
import { REDEMPTION_BACKSTOP_CONFIGS } from "@shared/lib/redemption-backstops";
import {
  ISOLATE_LOCAL_STATE_DOC_END,
  ISOLATE_LOCAL_STATE_DOC_START,
  renderIsolateLocalStateDocumentation,
} from "@shared/lib/isolate-local-state-registry";
import { docContractStartMarker, findDocContractDrift } from "./contract-blocks";
import { checkReportCardsEvidenceLog } from "./report-cards-evidence-log";
import { findMethodologyLedgerDrift, METHODOLOGY_LEDGER_FILE, parseMethodologyLedger } from "./methodology-ledger";
import { checkDocNavigation } from "./navigation";
import { END_MARKER, renderLaneFreshnessMatrix, START_MARKER } from "../../maintenance/generate-lane-freshness-matrix";

function checkGeneratedDocContractBlocks(failures: Failure[], readDocument: typeof read): void {
  for (const drift of findDocContractDrift(readDocument)) {
    failures.push({
      file: drift.file,
      label: `generated doc contract ${drift.id}`,
      expected: drift.expected,
      found: drift.found,
    });
  }
}

function checkWorkerInfrastructureIsolateStateDoc(failures: Failure[], readDocument: typeof read): void {
  for (const drift of findDocContractDrift(readDocument, [{
    file: "docs/process/worker-infrastructure-appendix.md",
    id: "isolate-local state registry",
    startMarker: ISOLATE_LOCAL_STATE_DOC_START,
    endMarker: ISOLATE_LOCAL_STATE_DOC_END,
    expected: renderIsolateLocalStateDocumentation(),
  }])) {
    failures.push({ file: drift.file, label: drift.id, expected: drift.expected, found: drift.found });
  }
}

function checkRedemptionBackstopsDoc(failures: Failure[], readDocument: typeof read): void {
  const file = "docs/redemption-backstops.md";
  const doc = readDocument(file);

  const sourceOwnedLine = findLineValue(doc, /- \*\*Configured coins and family counts:\*\* ([^\n]+)/) ?? "";
  if (!sourceOwnedLine.includes("`REDEMPTION_BACKSTOP_CONFIGS`")) {
    failures.push({
      file,
      label: "configured inventory owner",
      expected: "REDEMPTION_BACKSTOP_CONFIGS",
      found: sourceOwnedLine || null,
    });
  }
  const familyLine = findLineValue(doc, /- \*\*Route families:\*\* ([^\n]+)/) ?? "";
  const familyNames = new Set(Object.values(REDEMPTION_BACKSTOP_CONFIGS).map((config) => config.routeFamily));
  const seenInDoc = new Set(Array.from(familyLine.matchAll(/`([a-z-]+)`/g), (match) => match[1]));
  for (const family of familyNames) {
    if (!seenInDoc.has(family)) {
      failures.push({
        file,
        label: `${family} family listed in doc`,
        expected: "present",
        found: "missing",
      });
    }
  }
  if (/\d+\s+`[a-z-]+`/.test(familyLine)) {
    failures.push({
      file,
      label: "volatile redemption family counts",
      expected: "source-owned; no copied numeric counts",
      found: familyLine,
    });
  }
}

const LANE_FRESHNESS_FILE = "docs/process/lane-freshness-matrix.md";

/** Owner-review boundaries remain authored outside the generated matrix. */
function checkLaneFreshnessSignOff(failures: Failure[], readDocument: typeof read): void {
  const matrix = readDocument(LANE_FRESHNESS_FILE);
  const add = (label: string, expected: string, found: string | null) =>
    failures.push({ file: LANE_FRESHNESS_FILE, label, expected, found });
  const introduction = matrix.split(/^## /m, 1)[0];
  if (!/^\*\*Draft\b[^*]*\bowner sign-off\b[^*]*\*\*/im.test(introduction)) {
    add("draft sign-off boundary", "Draft / owner sign-off", null);
  }
  if (!/^## Sign-off boundary\s*$/m.test(matrix)) add("sign-off boundary heading", "## Sign-off boundary", null);

  for (const drift of findDocContractDrift(readDocument, [{
    file: LANE_FRESHNESS_FILE,
    id: "lane-freshness-matrix",
    startMarker: START_MARKER,
    endMarker: END_MARKER,
    expected: renderLaneFreshnessMatrix(),
  }])) {
    failures.push({ file: drift.file, label: drift.id, expected: drift.expected, found: drift.found });
  }

  const start = matrix.indexOf(START_MARKER);
  const end = matrix.indexOf(END_MARKER);
  const outside = start < 0 || end < start ? matrix : matrix.slice(0, start) + matrix.slice(end);
  const strayRow = outside.split("\n").find((line) => line.startsWith("| `"));
  if (strayRow) add("hand-authored matrix row outside the generated block", "rows only inside the generated block", strayRow);
}

function checkMintBurnFreshnessOwners(failures: Failure[], readDocument: typeof read): void {
  const file = "docs/status-dashboard.md";
  const doc = readDocument(file);
  // Generated values can be current even when the two markers have traded places.
  const paragraphs = doc.split(/\n\s*\n/);
  for (const [id, owner] of [
    ["status-mint-burn-public-freshness", "/api/mint-burn-flows"],
    ["status-mint-burn-sync-window", "computeMintBurnSyncFreshnessStatus"],
  ]) {
    const paragraph = paragraphs.find((text) => text.includes(docContractStartMarker(id)));
    if (paragraph && !paragraph.includes(`\`${owner}\``)) {
      failures.push({ file, label: `${id} owner`, expected: owner, found: null });
    }
  }
  const reuse = doc.match(/\bsame\s+floor\b[^.\n]*\bAvailability status\b/i);
  if (reuse) {
    failures.push({ file, label: "mint/burn floor reuse", expected: "independent sync window", found: reuse[0] });
  }
}

const LEDGER_GUIDANCE: Record<string, string> = {
  missing: "record the lane with --record-methodology-ledger",
  "unrecorded-version": "record the bumped version with --record-methodology-ledger",
  "unbumped-policy-change": "bump the methodology version (ADR-3) or accept a reviewed non-semantic change",
  "unknown-lane": "remove the retired lane",
};

/** ADR-3: score-bearing constants cannot change under an unchanged methodology version. */
function checkMethodologyLedger(failures: Failure[], readDocument: typeof read): void {
  for (const drift of findMethodologyLedgerDrift(parseMethodologyLedger(readDocument(METHODOLOGY_LEDGER_FILE)))) {
    failures.push({
      file: METHODOLOGY_LEDGER_FILE,
      label: `${drift.lane} ${drift.reason}: ${LEDGER_GUIDANCE[drift.reason]}`,
      expected: drift.expected,
      found: drift.found,
    });
  }
}

export function runDocSyncChecks(readDocument: typeof read = read): Failure[] {
  const failures: Failure[] = [];

  checkGeneratedDocContractBlocks(failures, readDocument);
  checkWorkerInfrastructureIsolateStateDoc(failures, readDocument);
  checkLaneFreshnessSignOff(failures, readDocument);
  checkRedemptionBackstopsDoc(failures, readDocument);
  checkReportCardsEvidenceLog(failures, readDocument);
  checkMintBurnFreshnessOwners(failures, readDocument);
  checkMethodologyLedger(failures, readDocument);
  checkDocNavigation(failures, readDocument);

  return failures;
}
