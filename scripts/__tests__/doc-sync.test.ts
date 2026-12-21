import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runDocContractsCli } from "../maintenance/generate-doc-contracts";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { read } from "../lib/doc-sync/shared";
import { runDocSyncChecks } from "../lib/doc-sync/checks";
import { LANE_FRESHNESS_REVIEW_NOTES } from "../lib/lane-freshness-review";
import { renderLaneFreshnessMatrix, replaceLaneFreshnessMatrix } from "../maintenance/generate-lane-freshness-matrix";
import {
  DOC_CONTRACT_BLOCKS,
  docContractEndMarker,
  docContractStartMarker,
  findDocContractDrift,
  getDocContractRegions,
  renderDocContractBlock,
  replaceDocContractRegions,
} from "../lib/doc-sync/contract-blocks";
import {
  ISOLATE_LOCAL_STATE_DOC_END,
  ISOLATE_LOCAL_STATE_DOC_START,
  renderIsolateLocalStateDocumentation,
} from "@shared/lib/isolate-local-state-registry";
import { renderOperatorOriginAccessEnvBlock } from "@shared/lib/env-contract";
import {
  currentMethodologyLedger,
  findMethodologyLedgerDrift,
  METHODOLOGY_LEDGER_FILE,
  recordMethodologyLedger,
  serializeMethodologyLedger,
} from "../lib/doc-sync/methodology-ledger";
import { collectNavigationFailures } from "../lib/doc-sync/navigation";

const RUNTIME_DOC = "docs/worker-infrastructure.md";
const ISOLATE_DOC = "docs/process/worker-infrastructure-appendix.md";
const runtimeDoc = read(RUNTIME_DOC);
const publicToml = read("worker/wrangler.toml");

function checkWithOverrides(overrides: Record<string, string>) {
  return runDocSyncChecks((file) => overrides[file] ?? read(file));
}

describe("doc-sync Worker runtime documentation", () => {
  it("accepts the source-owned runtime snippet", () => {
    expect(checkWithOverrides({})).toEqual([]);
  });

  it("rejects mint/burn floor reuse and mismatched owners", () => {
    const file = "docs/status-dashboard.md";
    const doc = read(file);
    const drift = doc
      .replace("/api/mint-burn-flows", "/api/other")
      .replace("computeMintBurnSyncFreshnessStatus", "other") + "the same floor described under Availability status above";
    expect(checkWithOverrides({ [file]: drift }).map(({ file, label }) => [file, label])).toEqual([
      [file, "status-mint-burn-public-freshness owner"],
      [file, "status-mint-burn-sync-window owner"],
      [file, "mint/burn floor reuse"],
    ]);
  });

  it.each([
    ["compatibility_date", /^compatibility_date\s*=.*$/gm, '"wrong-date"'],
    ["compatibility_flags", /^compatibility_flags\s*=.*$/gm, "[]"],
    ["preview_urls", /^preview_urls\s*=.*$/gm, "true"],
    ["minify", /^minify\s*=.*$/gm, "false"],
    ["keep_names", /^keep_names\s*=.*$/gm, "false"],
    ["cpu_ms", /^cpu_ms\s*=.*$/gm, "1"],
    ["enabled", /^enabled\s*=.*$/gm, "false"],
    ["head_sampling_rate", /^head_sampling_rate\s*=.*$/gm, "1"],
    ["invocation_logs", /^invocation_logs\s*=.*$/gm, "false"],
  ])("rejects documented runtime drift in %s", (key, pattern, value) => {
    const failures = checkWithOverrides({
      [RUNTIME_DOC]: runtimeDoc.replace(pattern, `${key} = ${value}`),
    });
    expect(failures.some((failure) => failure.file === RUNTIME_DOC && failure.label === "generated doc contract worker-runtime-limits")).toBe(true);
  });

  it("checks both observability enabled assignments independently", () => {
    const failures = checkWithOverrides({
      [RUNTIME_DOC]: runtimeDoc.replace("[observability.logs]\nenabled = true", "[observability.logs]\nenabled = false"),
    });
    expect(failures).toEqual([expect.objectContaining({ file: RUNTIME_DOC, label: "generated doc contract worker-runtime-limits" })]);
  });

  it("rejects a missing runtime field in either the docs or the source", () => {
    expect(checkWithOverrides({ [RUNTIME_DOC]: runtimeDoc.replace(/^keep_names\s*=.*\n/m, "") }))
      .toEqual([expect.objectContaining({ file: RUNTIME_DOC, label: "generated doc contract worker-runtime-limits" })]);
    expect(() => checkWithOverrides({ "worker/wrangler.toml": publicToml.replace(/^keep_names\s*=.*\n/m, "") }))
      .toThrow("missing runtime configuration root.keep_names");
  });

  it.each([
    runtimeDoc.replace("```toml", "```text"),
    "## Runtime Limits and Observability\nNo snippet.\n## Another Section\n```toml\nminify = true\n```",
  ])("rejects a missing or malformed generated TOML snippet", (document) => {
    expect(checkWithOverrides({ [RUNTIME_DOC]: document }))
      .toEqual([expect.objectContaining({ file: RUNTIME_DOC, label: "generated doc contract worker-runtime-limits" })]);
  });

  it("ignores comments and insignificant assignment whitespace in the source", () => {
    expect(checkWithOverrides({
      "worker/wrangler.toml": publicToml.replace("minify = true", "minify   =   true # documented setting"),
    })).toEqual([]);
  });
});

describe("doc-sync lane freshness matrix", () => {
  const MATRIX = "docs/process/lane-freshness-matrix.md";
  const matrix = read(MATRIX);

  it("generates source-owned rows with complete review notes", () => {
    const block = renderLaneFreshnessMatrix();
    expect(matrix).toContain(block);
    for (const row of [
      "| `sync-fx-rates` | 30m | 1h C | critical |",
      "| `reserve-recovery` | 5m | 10m O | critical |",
      "| `yield-coverage-audit` | 30d nominal | 60d C | watch |",
    ]) expect(block).toContain(row);
    const missing = { ...LANE_FRESHNESS_REVIEW_NOTES };
    delete missing["sync-stablecoins"];
    for (const notes of [missing, { ...LANE_FRESHNESS_REVIEW_NOTES, unknown: "Unknown." }]) {
      expect(() => renderLaneFreshnessMatrix(notes)).toThrow("lane freshness review note");
    }
    expect(replaceLaneFreshnessMatrix(matrix, block)).toBe(matrix);
    expect(() => replaceLaneFreshnessMatrix(matrix + block, block)).toThrow("one complete");
  });

  it("rejects missing sign-off boundaries and owning prose", () => {
    expect(checkWithOverrides({ [MATRIX]: matrix.replace("Draft for owner sign-off.", "Draft awaiting owner sign-off") })).toEqual([]);
    const matrixDrift = matrix
      .replace("**Draft for owner sign-off.**", "")
      .replace("## Sign-off boundary", "## Notes");
    expect(checkWithOverrides({ [MATRIX]: matrixDrift })).toEqual([
      { file: MATRIX, label: "draft sign-off boundary", expected: "Draft / owner sign-off", found: null },
      { file: MATRIX, label: "sign-off boundary heading", expected: "## Sign-off boundary", found: null },
    ]);
    expect(checkWithOverrides({ [MATRIX]: matrix.replace(LANE_FRESHNESS_REVIEW_NOTES["compute-safety-score-v9"], "wrong recovery cadence") }))
      .toEqual([expect.objectContaining({ file: MATRIX, label: "lane-freshness-matrix" })]);

    const flowMap = "docs/data-flow-map.md";
    expect(checkWithOverrides({
      [flowMap]: read(flowMap).replace(DOC_CONTRACT_BLOCKS.find(({ id }) => id === "flow-safety-consumer-budget")!.value, ""),
    })).toEqual([
      expect.objectContaining({ file: flowMap, label: "generated doc contract flow-safety-consumer-budget" }),
    ]);
  });
});

describe("doc-sync report-cards evidence log (#1683)", () => {
  const FILE = "docs/process/report-cards-evidence-log.md";
  const log = read(FILE);

  const citation = "[STON.fi Ethena staking page](https://ethena.ston.fi/)";
  const labels = (text: string) => checkWithOverrides({ [FILE]: text }).map(({ file, label }) => {
    expect(file).toBe(FILE);
    return label;
  });

  it("accepts edited prose, link labels, list citations and Markdown emphasis", () => {
    expect(labels(log.replace("The review applied", "Reviewers applied")
      .replace(citation, `- **[Ethena on TON](https://ethena.ston.fi/)**`).replace("| blocked |", "| **blocked** |"))).toEqual([]);
  });

  it("rejects missing or weakened decisions, a swapped citation and inverted reason", () => {
    const drift = log
      .replace(/^\| sUSDe \| Aptos escrow binding.*\n/m, "")
      .replace(/\| (blocked|one-way|required|reconcile all|explanatory only|absent from both) \|/g, "| optional |")
      .replace(citation, `[STON.fi](https://example.com/) (\`${citation}\`)`)
      .replace("reason | none", "reason | `nonmaterial-bridge-supply-unmatched`");
    expect(labels(drift).sort()).toEqual([
      "susde-aptos-escrow-binding", "susde-aptos-attribution-blocked", "susde-tempo-peer-one-way",
      "susn-extension-escrow-proof", "susn-extension-timing-reconcile",
      "nopal-accepted-partition-blocker", "nopal-partition-reconciliation", "nopal-diagnostics-subordinate",
      "nopal-subthreshold-residual-both-lists", "susde-ton-citation-link", "historical reason-code claim",
    ].map((label) => `issue-1683 ${label}`).sort());
  });

  it("rejects ambiguous, misplaced or mislabeled evidence", () => {
    expect(labels("")).toEqual(["issue-1683 evidence section"]);
    expect(labels(log + log)).toEqual(["issue-1683 evidence section"]);
    expect(labels(log.replace(/^\| sUSDe \| Aptos attribution.*$/m, "$&\n$&"))).toEqual(["issue-1683 susde-aptos-attribution-blocked"]);
    for (const bad of [log.replace(citation, "") + "\n" + citation, log.replace(citation, `<!-- ${citation} -->`)]) {
      expect(labels(bad)).toEqual(["issue-1683 susde-ton-citation-link"]);
    }
    for (const [from, to] of [["| --- | --- | --- |", "| --- | --- |"], ["| Asset | Evidence | Disposition |", "| Asset | Evidence | Superseded |"]] as const) expect(labels(log.replace(from, to)).length).toBeGreaterThanOrEqual(9);
  });
});

describe("doc-sync methodology owner sentences", () => {
  it("rejects a methodology page owner doc that drops the shared rule", () => {
    const pricing = "docs/pricing-pipeline.md";
    const depeg = "docs/depeg-detection.md";
    const pricingDrift = read(pricing).replace(
      DOC_CONTRACT_BLOCKS.find(({ id }) => id === "pricing-aggregate-dex-suppression")!.value,
      "",
    );
    const depegDrift = read(depeg).replace(
      DOC_CONTRACT_BLOCKS.find(({ id }) => id === "depeg-confirm-required-direction")!.value,
      "",
    );
    expect(checkWithOverrides({ [pricing]: pricingDrift, [depeg]: depegDrift })).toEqual([
      expect.objectContaining({ file: pricing, label: "generated doc contract pricing-aggregate-dex-suppression" }),
      expect.objectContaining({ file: depeg, label: "generated doc contract depeg-confirm-required-direction" }),
    ]);
  });
});

describe("doc-sync isolate-local state documentation", () => {
  it.each([
    "",
    `${ISOLATE_LOCAL_STATE_DOC_START}stale${ISOLATE_LOCAL_STATE_DOC_END}`,
    `${renderIsolateLocalStateDocumentation()}${ISOLATE_LOCAL_STATE_DOC_START}`,
    `${renderIsolateLocalStateDocumentation()}${ISOLATE_LOCAL_STATE_DOC_END}`,
  ])("rejects missing, stale or duplicate registry regions", (document) => {
    const failures = checkWithOverrides({ [ISOLATE_DOC]: document });
    expect(failures).toEqual([
      expect.objectContaining({
        file: ISOLATE_DOC,
        label: "isolate-local state registry",
        expected: renderIsolateLocalStateDocumentation(),
      }),
    ]);
  });
});

describe("generated documentation contract blocks", () => {
  const documents: ReadonlyMap<string, string> = new Map(
    [...new Set(DOC_CONTRACT_BLOCKS.map((block) => block.file))].map((file) => [file, read(file)]),
  );

  it.each(DOC_CONTRACT_BLOCKS)("detects drift in $id", (block) => {
    const drift = findDocContractDrift((file) => {
      const document = documents.get(file) ?? read(file);
      return file === block.file
        ? document.replace(renderDocContractBlock(block), `${docContractStartMarker(block.id)}drift${docContractEndMarker(block.id)}`)
        : document;
    });

    expect(drift.map((entry) => entry.id)).toContain(block.id);
    expect(checkWithOverrides({ [block.file]: documents.get(block.file)!.replace(renderDocContractBlock(block), "broken") }))
      .toContainEqual(expect.objectContaining({ file: block.file, label: `generated doc contract ${block.id}` }));
    const expected = renderDocContractBlock(block);
    const regions = [{ ...block, startMarker: docContractStartMarker(block.id), endMarker: docContractEndMarker(block.id), expected }];
    expect(replaceDocContractRegions(`before${regions[0].startMarker}drift${regions[0].endMarker}after`, regions))
      .toBe(`before${expected}after`);
    expect(replaceDocContractRegions(documents.get(block.file)!, regions)).toBe(documents.get(block.file));
    expect(() => replaceDocContractRegions(expected + expected, regions)).toThrow("exactly one complete");
  });


  it("checks without writing, refreshes stale blocks and rejects ambiguous markers before writing", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-doc-contracts-"));
    try {
      const regions = getDocContractRegions();
      expect(GENERATED_ARTIFACT_REGISTRY.find(({ id }) => id === "doc-contracts")?.outputPaths)
        .toEqual([...new Set(regions.map(({ file }) => file))].sort());
      for (const file of new Set([...regions.map((region) => region.file), "worker/wrangler.toml"])) {
        mkdirSync(dirname(resolve(root, file)), { recursive: true });
        writeFileSync(resolve(root, file), read(file));
      }
      const [first, second] = regions;
      const path = resolve(root, first.file);
      const original = readFileSync(path, "utf8");
      const broken = original.replace(first.expected, `${first.startMarker}broken${first.endMarker}`);
      writeFileSync(path, broken);
      expect(() => runDocContractsCli(["--check"], root)).toThrow(`${first.file}: ${first.id}`);
      expect(readFileSync(path, "utf8")).toBe(broken);
      const other = resolve(root, second.file);
      const otherOriginal = readFileSync(other, "utf8");
      writeFileSync(other, otherOriginal + second.startMarker);
      expect(() => runDocContractsCli([], root)).toThrow("exactly one complete");
      expect(readFileSync(path, "utf8")).toBe(broken);
      writeFileSync(other, otherOriginal);
      runDocContractsCli([], root);
      expect(readFileSync(path, "utf8")).toBe(original);
      expect(() => runDocContractsCli(["--check"], root)).not.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects duplicate markers even when the first block is current", () => {
    const block = DOC_CONTRACT_BLOCKS[0];
    for (const extra of [renderDocContractBlock(block), docContractStartMarker(block.id), docContractEndMarker(block.id)]) {
      const drift = findDocContractDrift((file) => (documents.get(file) ?? read(file)) + (file === block.file ? extra : ""));
      expect(drift.map((entry) => entry.id)).toContain(block.id);
    }
  });

  it.each([
    {
      id: "env contract",
      file: "docs/operator-origin-access.md",
      startMarker: "<!-- ENV-CONTRACT:OPERATOR-ORIGIN-ACCESS:BEGIN -->",
      endMarker: "<!-- ENV-CONTRACT:OPERATOR-ORIGIN-ACCESS:END -->",
      content: `\n${renderOperatorOriginAccessEnvBlock()}\n`,
    },
    {
      id: "isolate-local state registry",
      file: ISOLATE_DOC,
      startMarker: ISOLATE_LOCAL_STATE_DOC_START,
      endMarker: ISOLATE_LOCAL_STATE_DOC_END,
      content: renderIsolateLocalStateDocumentation().slice(
        ISOLATE_LOCAL_STATE_DOC_START.length,
        -ISOLATE_LOCAL_STATE_DOC_END.length,
      ),
    },
  ])("compares $id with its existing explicit markers", ({ content, ...markers }) => {
    const region = { ...markers, expected: `${markers.startMarker}${content}${markers.endMarker}` };
    const compare = (document: string) => findDocContractDrift(() => document, [region]);
    expect(compare(`before\n${region.expected}\nafter`)).toEqual([]);
    expect(compare(`${markers.startMarker}stale${markers.endMarker}`)).toEqual([
      expect.objectContaining({ id: region.id, found: `${markers.startMarker}stale${markers.endMarker}` }),
    ]);
    for (const document of [
      "",
      markers.startMarker,
      markers.endMarker,
      `${markers.endMarker}${markers.startMarker}`,
      `${region.expected}${region.expected}`,
      `${region.expected}${markers.startMarker}`,
      `${region.expected}${markers.endMarker}`,
    ]) {
      expect(compare(document)).toEqual([
        { file: region.file, id: region.id, expected: region.expected, found: null },
      ]);
    }
  });
});

describe("ADR-3 methodology semantic digest ledger", () => {
  const current = currentMethodologyLedger();
  const lane = "liquidity-score";
  const changed = { ...current, lanes: { ...current.lanes, [lane]: { ...current.lanes[lane], semanticDigest: "sha256:changed" } } };

  it("matches the recorded ledger and rejects unbumped policy, unrecorded versions and retired lanes", () => {
    expect(read(METHODOLOGY_LEDGER_FILE)).toBe(serializeMethodologyLedger(current));
    expect(findMethodologyLedgerDrift(changed, current)).toEqual([expect.objectContaining({ lane, reason: "unbumped-policy-change" })]);
    const bumped = { ...current, lanes: { ...current.lanes, [lane]: { ...current.lanes[lane], version: "v0.1" }, retired: current.lanes[lane] } };
    expect(findMethodologyLedgerDrift(bumped, current).map(({ reason }) => reason)).toEqual(["unrecorded-version", "unknown-lane"]);
    expect(checkWithOverrides({ [METHODOLOGY_LEDGER_FILE]: serializeMethodologyLedger(changed) }))
      .toEqual([expect.objectContaining({ file: METHODOLOGY_LEDGER_FILE, label: expect.stringContaining(`${lane} unbumped-policy-change`) })]);
  });

  it("records only bumped versions unless a lane digest is explicitly accepted", () => {
    expect(() => recordMethodologyLedger(changed, [], current)).toThrow(`without a methodology version bump: ${lane}`);
    expect(recordMethodologyLedger(changed, [lane], current)).toEqual(current);
    expect(() => recordMethodologyLedger(changed, ["unknown"], current)).toThrow("Unknown methodology lane");
    expect(() => runDocContractsCli(["--accept-methodology-digest", lane])).toThrow("requires --record-methodology-ledger");
  });
});

describe("doc-sync agent navigation contract", () => {
  const body = `${"x".repeat(51 * 1024)}\n`;
  const doc = (nav: string) => `# Doc\n\n> **Agent navigation** — ${nav}\n\n## Big\n\n${body}## Small\n\ntext\n`;

  it("verifies anchors, size hints and oversized-section coverage", () => {
    expect(collectNavigationFailures("docs/x.md", doc("[Big](#big) ~51 KB · [Small](#small)"))).toEqual([]);
    expect(collectNavigationFailures("docs/x.md", doc("[Small](#small) · [Gone](#gone)")).map(({ label }) => label)).toEqual(["navigation anchor #gone"]);
    expect(collectNavigationFailures("docs/x.md", doc("[Big](#big) ~30 KB")).map(({ label }) => label)).toEqual(["navigation size #big"]);
    expect(collectNavigationFailures("docs/x.md", doc("[Small](#small) ~1 KB")).map(({ label }) => label)).toEqual(["navigation omits oversized section #big"]);
    expect(collectNavigationFailures("docs/x.md", `# D\n\n> **Agent navigation** — [G](#g) · [F](#f)\n\nG\n---\n\n${body}\`\`\`md\n\`\`\`ts\n## F\n\`\`\`\n`).map(({ label }) => label)).toEqual(["navigation anchor #f"]);
  });

  it("requires a documented heading for every admin route", () => {
    const admin = "docs/api-reference-admin.md";
    expect(() => getDocContractRegions((file) => file === admin ? read(admin).replace("### `GET /api/status`\n", "### Status\n") : read(file)))
      .toThrow("no ### `GET /api/status` heading");
  });
});
