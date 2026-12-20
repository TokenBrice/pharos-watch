import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import {
  findDocContractDrift,
  getDocContractRegions,
  replaceDocContractRegions,
} from "../lib/doc-sync/contract-blocks";
import {
  METHODOLOGY_LEDGER_FILE,
  parseMethodologyLedger,
  recordMethodologyLedger,
  serializeMethodologyLedger,
} from "../lib/doc-sync/methodology-ledger";

const ROOT = resolve(import.meta.dirname, "../..");
const USAGE = `Usage: node --import tsx scripts/maintenance/generate-doc-contracts.ts [--check]
       node --import tsx scripts/maintenance/generate-doc-contracts.ts --record-methodology-ledger [--accept-methodology-digest=<lane> ...]

Options:
  --check                         Fail on stale generated blocks without writing
  --record-methodology-ledger     Record bumped ADR-3 versions in ${METHODOLOGY_LEDGER_FILE}
  --accept-methodology-digest     Rebaseline one lane's digest under its unchanged version (reviewed non-semantic change)
  -h, --help                      Show this help`;

function recordLedger(repoRoot: string, acceptedLanes: readonly string[]): void {
  const path = resolve(repoRoot, METHODOLOGY_LEDGER_FILE);
  const recorded = existsSync(path) ? parseMethodologyLedger(readFileSync(path, "utf8")) : null;
  const next = serializeMethodologyLedger(recordMethodologyLedger(recorded, acceptedLanes));
  if (existsSync(path) && readFileSync(path, "utf8") === next) {
    console.log(`${METHODOLOGY_LEDGER_FILE} is current`);
    return;
  }
  writeFileSync(path, next, "utf8");
  console.log(`${METHODOLOGY_LEDGER_FILE} recorded`);
}

export function runDocContractsCli(argv: readonly string[], repoRoot = ROOT): void {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      check: { type: "boolean" },
      "record-methodology-ledger": { type: "boolean" },
      "accept-methodology-digest": { type: "string", multiple: true },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const acceptedValue = values["accept-methodology-digest"];
  const accepted = Array.isArray(acceptedValue) ? acceptedValue.map(String) : [];
  if (values["record-methodology-ledger"] === true) {
    if (values.check === true) throw new Error("--record-methodology-ledger cannot be combined with --check");
    recordLedger(repoRoot, accepted);
    return;
  }
  if (accepted.length > 0) throw new Error("--accept-methodology-digest requires --record-methodology-ledger");
  const read = (file: string) => readFileSync(resolve(repoRoot, file), "utf8");
  const regions = getDocContractRegions(read);
  const drift = findDocContractDrift(read, regions);
  if (values.check === true) {
    if (drift.length > 0) throw new Error(`${drift.map(({ file, id }) => `${file}: ${id}`).join("\n")}\nRun node --import tsx scripts/maintenance/generate-doc-contracts.ts`);
    console.log("Documentation contract blocks are current");
    return;
  }
  // Validate every marker before writing any document.
  const updates = [...new Set(drift.map(({ file }) => file))].map((file) => ({
    file,
    contents: replaceDocContractRegions(read(file), regions.filter((region) => region.file === file)),
  }));
  for (const { file, contents } of updates) writeFileSync(resolve(repoRoot, file), contents, "utf8");
  console.log(`Documentation contract blocks refreshed (${drift.length} blocks)`);
}

runDirectCli(import.meta.url, () => runDocContractsCli(process.argv.slice(2)), { label: "doc-contracts", usage: USAGE });
