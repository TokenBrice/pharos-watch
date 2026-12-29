import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clampUtf8Output,
  DEFAULT_MAX_OUTPUT_BYTES,
  runAgentQuery,
} from "../maintenance/agent-query.ts";
import {
  diffCoinSemantic,
  queryCoinDossier,
  queryDepegEvents,
  queryDocSection,
  queryMethodologyLane,
  queryReserveAdapter,
} from "../lib/stablecoin-evidence-query.ts";

function createWriter() {
  const chunks: string[] = [];
  return {
    output: () => chunks.join(""),
    write: (chunk: string) => {
      chunks.push(chunk);
    },
  };
}

describe("agent:query architectural invariants", () => {
  it("never eagerly imports coins.generated.json, TRACKED_SOURCE_COINS, or methodology-versions/registry.generated.ts", () => {
    const cliSrc = readFileSync(resolve(process.cwd(), "scripts/maintenance/agent-query.ts"), "utf8");
    const libSrc = readFileSync(resolve(process.cwd(), "scripts/lib/stablecoin-evidence-query.ts"), "utf8");
    const combined = `${cliSrc}\n${libSrc}`;
    expect(combined).not.toContain("coins.generated.json");
    expect(combined).not.toContain("TRACKED_SOURCE_COINS");
    expect(combined).not.toContain("methodology-versions/registry");
    expect(combined).not.toContain("stablecoins/registry");
    expect(combined).not.toContain("stablecoins/full-catalog");
  });

  it("clamps oversized text output cleanly to UTF-8 byte budget", () => {
    const huge = "line of content\n".repeat(2000);
    const clamped = clampUtf8Output(huge, 1024);
    expect(Buffer.byteLength(clamped, "utf8")).toBeLessThanOrEqual(1024);
    expect(clamped).toContain("truncated to 1 KB");
  });
});

describe("agent:query coin", () => {
  it("summarizes DAI-scale proofs compactly within 2–6 KB default budget and prints exact editable paths", async () => {
    const stdout = createWriter();
    const status = await runAgentQuery(["coin", "dai-makerdao"], { stdout });
    expect(status).toBe(0);
    const out = stdout.output();
    const bytes = Buffer.byteLength(out, "utf8");
    expect(bytes).toBeGreaterThan(1000);
    expect(bytes).toBeLessThanOrEqual(DEFAULT_MAX_OUTPUT_BYTES);
    expect(out).toContain("shared/data/stablecoins/coins/dai-makerdao.json");
    expect(out).toContain("shared/data/stablecoins/domains/mint-authority/dai-makerdao.json");
    expect(out).toContain("shared/data/stablecoins/domains/mint-authority-proofs/dai-makerdao.json");
    expect(out).toContain("transfer-review-overlays/dai-makerdao.json");
    expect(out).toContain("reserve-bound-facts/dai-makerdao.json");
    expect(out).toContain("controls=");
    expect(out).toContain("executionCertificates=");
    expect(out).toContain("authorityGraph=");
    expect(out).toContain("Live adapter: sky-makercore");
  });

  it("supports --section and --expand-proofs with JSON output", async () => {
    const stdout = createWriter();
    const status = await runAgentQuery(["coin", "dai-makerdao", "--section", "mint", "--expand-proofs", "--json"], { stdout });
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout.output()) as {
      id: string;
      section: string;
      data: { summary: { controlsCount: number }; expandedProofs: { controlsSample: unknown[] } };
    };
    expect(parsed.id).toBe("dai-makerdao");
    expect(parsed.section).toBe("mint");
    expect(parsed.data.summary.controlsCount).toBeGreaterThan(10);
    expect(parsed.data.expandedProofs.controlsSample.length).toBeGreaterThan(0);
  });

  it("preserves ADR-28 distinction between missing files and read failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-agent-query-adr28-"));
    try {
      mkdirSync(join(dir, "shared/data/stablecoins/coins"), { recursive: true });
      mkdirSync(join(dir, "shared/data/stablecoins/domains/compliance"), { recursive: true });
      writeFileSync(
        join(dir, "shared/data/stablecoins/coins/demo-usd.json"),
        JSON.stringify({ id: "demo-usd", name: "Demo USD", symbol: "DUSD" }),
      );
      writeFileSync(
        join(dir, "shared/data/stablecoins/domains/compliance/demo-usd.json"),
        "{ broken json",
      );

      const dossier = await queryCoinDossier("demo-usd", { rootDir: dir });
      expect(dossier.base.status).toBe("ok");
      expect(dossier.reserves.status).toBe("missing");
      expect(dossier.reserves.message).toContain("no record in shared/data/stablecoins/domains/reserves/demo-usd.json");
      expect(dossier.compliance.status).toBe("error");
      expect(dossier.compliance.message).toContain("read failed (shared/data/stablecoins/domains/compliance/demo-usd.json)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces grouped semantic diffs collapsing DAI-scale certificate and graph changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-agent-query-diff-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    try {
      git("init");
      git("config", "user.email", "test@pharos.watch");
      git("config", "user.name", "Pharos Test");

      mkdirSync(join(dir, "shared/data/stablecoins/coins"), { recursive: true });
      mkdirSync(join(dir, "shared/data/stablecoins/domains/mint-authority"), { recursive: true });
      writeFileSync(
        join(dir, "shared/data/stablecoins/coins/demo-usd.json"),
        JSON.stringify({ id: "demo-usd", symbol: "DUSD", name: "Demo USD" }),
      );
      writeFileSync(
        join(dir, "shared/data/stablecoins/domains/mint-authority/demo-usd.json"),
        JSON.stringify({
          id: "demo-usd",
          mintAuthority: {
            authorityPosture: "bounded",
            controls: [{ id: "ctrl-1", kind: "multisig" }],
            executionCertificates: { "cert-1": { lines: [1, 2, 3] }, "cert-2": { lines: [4, 5] } },
            authorityGraph: { nodes: [{ id: "n1" }], edges: [] },
          },
        }),
      );
      git("add", ".");
      git("commit", "-m", "base");

      writeFileSync(
        join(dir, "shared/data/stablecoins/domains/mint-authority/demo-usd.json"),
        JSON.stringify({
          id: "demo-usd",
          mintAuthority: {
            authorityPosture: "unbounded-adverse",
            controls: [{ id: "ctrl-1", kind: "multisig" }, { id: "ctrl-2", kind: "timelock" }],
            executionCertificates: {
              "cert-1": { lines: [1, 2, 3, 999] },
              "cert-2": { lines: [4, 5] },
              "cert-3": { lines: [6, 7] },
            },
            authorityGraph: { nodes: [{ id: "n1" }, { id: "n2" }], edges: [{ from: "n1", to: "n2" }] },
          },
        }),
      );
      git("add", ".");
      git("commit", "-m", "head");

      const diff = diffCoinSemantic("demo-usd", "HEAD~1..HEAD", dir);
      expect(diff.readErrors).toEqual([]);
      const summaries = diff.findings.map((f) => f.summary);
      expect(summaries).toContain("authorityPosture: bounded -> unbounded-adverse");
      expect(summaries.some((s) => s.startsWith("controls: +1 added"))).toBe(true);
      expect(summaries.some((s) => s.startsWith("executionCertificates: +1 added, ~1 modified"))).toBe(true);
      expect(summaries).toContain("authorityGraph updated (nodes: 1 -> 2, edges: 0 -> 1)");

      // Rejects leading-dash, repeated range separators, and unknown coin IDs cleanly without writing files
      const badDash = diffCoinSemantic("demo-usd", "--output=escaped.txt", dir);
      expect(badDash.readErrors.length).toBeGreaterThan(0);
      expect(existsSync(join(dir, "escaped.txt"))).toBe(false);
      const repeatedSep = diffCoinSemantic("demo-usd", "HEAD..HEAD..missing", dir);
      expect(repeatedSep.readErrors.length).toBeGreaterThan(0);
      const unknownCoin = diffCoinSemantic("usdc-circl", "HEAD~1..HEAD", dir);
      expect(unknownCoin.readErrors.some((e) => e.includes("no record for usdc-circl"))).toBe(true);
      expect(() => diffCoinSemantic("global", "HEAD..HEAD", dir)).toThrow(/Invalid stablecoin ID/);

      // Detects same-address controls across chains, global.json provider coverage changes, and generic unindexed updates
      writeFileSync(
        join(dir, "shared/data/stablecoins/domains/mint-authority/demo-usd.json"),
        JSON.stringify({
          id: "demo-usd",
          mintAuthority: {
            controls: [
              { chain: "ethereum", address: "0xabc", role: "minter", observedBlock: 100 },
              { chain: "bsc", address: "0xabc", role: "minter", observedBlock: 200 },
            ],
          },
        }),
      );
      mkdirSync(join(dir, "shared/data/safety-score-v9/incident-reviews"), { recursive: true });
      writeFileSync(
        join(dir, "shared/data/safety-score-v9/incident-reviews/global.json"),
        JSON.stringify({
          negativeReviews: [
            { reviewId: "prov-1", scope: { kind: "provider", coveredRoutes: [{ assetId: "demo-usd" }] } },
          ],
        }),
      );
      git("add", ".");
      git("commit", "-m", "multi-chain-and-global");

      writeFileSync(
        join(dir, "shared/data/stablecoins/domains/mint-authority/demo-usd.json"),
        JSON.stringify({
          id: "demo-usd",
          mintAuthority: {
            controls: [
              { chain: "ethereum", address: "0xabc", role: "minter", observedBlock: 101 },
              { chain: "bsc", address: "0xabc", role: "minter", observedBlock: 200 },
            ],
          },
        }),
      );
      writeFileSync(
        join(dir, "shared/data/safety-score-v9/incident-reviews/global.json"),
        JSON.stringify({ negativeReviews: [] }),
      );
      git("add", ".");
      git("commit", "-m", "edit-eth-and-drop-global");

      const multiDiff = diffCoinSemantic("demo-usd", "HEAD~1..HEAD", dir);
      expect(multiDiff.readErrors).toEqual([]);
      expect(multiDiff.findings.some((f) => f.summary.includes("controls:") && f.summary.includes("ethereum|0xabc"))).toBe(true);
      expect(multiDiff.findings.some((f) => f.path.endsWith("incident-reviews/global.json") && f.summary.includes("global provider coverage"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads real listingClassById, exact ledger token boundaries, and surfaces corrupt entity/global errors", async () => {
    const usdt = await queryCoinDossier("usdt-tether", { section: "entity" });
    expect(usdt.entity.listingDecision.status).toBe("ok");
    expect(usdt.entity.listingDecision.entry).toMatchObject({ id: "usdt-tether", listingClass: "core-stablecoin" });

    const dir = mkdtempSync(join(tmpdir(), "pharos-coin-errors-"));
    try {
      mkdirSync(join(dir, "shared/data/entities"), { recursive: true });
      mkdirSync(join(dir, "shared/data/safety-score-v9/incident-reviews"), { recursive: true });
      mkdirSync(join(dir, ".github/artifacts/safety-score-missing-data-reviewed-ledger"), { recursive: true });
      writeFileSync(join(dir, "shared/data/entities/entities.json"), "{broken");
      writeFileSync(join(dir, "shared/data/safety-score-v9/incident-reviews/global.json"), "{broken");
      writeFileSync(
        join(dir, "shared/data/safety-score-v9/incident-reviews/demo-usd.json"),
        JSON.stringify({ negativeReviews: [{ reviewId: "r-old", retired: { reason: "retired" } }, { reviewId: "r-new" }] }),
      );
      writeFileSync(
        join(dir, ".github/artifacts/safety-score-missing-data-reviewed-ledger/0000.json"),
        JSON.stringify({
          decisions: [
            { claimGroupId: "gap:demo-usd-v2:route", decision: "defer" },
            { claimGroupId: "gap:other-usd+demo-usd:shared", decision: "promote" },
          ],
        }),
      );
      const dossier = await queryCoinDossier("demo-usd", { rootDir: dir });
      expect(dossier.entity.entitiesStatus).toBe("error");
      expect(dossier.ledger.totalMatches).toBe(1);
      expect(dossier.ledger.entries[0]?.claimGroupId).toBe("gap:other-usd+demo-usd:shared");
      const inc = dossier.v9.shards.find((s) => s.family === "incident-reviews")!;
      expect(inc.negativeReviewsCount).toBe(1);
      expect(inc.retiredNegativeReviewsCount).toBe(1);
      expect(inc.globalStatus).toBe("error");
      expect(inc.globalMessage).toContain("read failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports malformed V9 transfer and reserve-bound shard payloads as errors instead of zero rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-v9-malformed-"));
    try {
      mkdirSync(join(dir, "shared/data/safety-score-v9/transfer-review-overlays"), { recursive: true });
      mkdirSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts"), { recursive: true });
      writeFileSync(join(dir, "shared/data/safety-score-v9/transfer-review-overlays/demo-usd.json"), JSON.stringify({ reviews: 42 }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts/demo-usd.json"), JSON.stringify({ assetId: "demo-usd", facts: null }));

      const dossier = await queryCoinDossier("demo-usd", { rootDir: dir });
      const transfers = dossier.v9.shards.find((s) => s.family === "transfer-review-overlays")!;
      const bounds = dossier.v9.shards.find((s) => s.family === "reserve-bound-facts")!;
      expect(transfers.shardStatus).toBe("error");
      expect(transfers.shardMessage).toContain("expected reviews array");
      expect(bounds.shardStatus).toBe("error");
      expect(bounds.shardMessage).toContain("expected facts array");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces zero false findings across the mint-proof and V9 shard split, then reports proof-only edits", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-cross-split-diff-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    try {
      git("init");
      git("config", "user.email", "test@pharos.watch");
      git("config", "user.name", "Pharos Test");

      mkdirSync(join(dir, "shared/data/stablecoins/coins"), { recursive: true });
      mkdirSync(join(dir, "shared/data/stablecoins/domains/mint-authority"), { recursive: true });
      mkdirSync(join(dir, "shared/data/safety-score-v9"), { recursive: true });

      const transferRow = { assetId: "demo-usd", reviewedAt: "2026-01-01", reviewer: "alice", deployments: [] };
      const boundFact = { factKey: "f1", publisher: "issuer" };
      const presentation = { aggregate: "f1", positions: ["f2", "f3"] };

      writeFileSync(join(dir, "shared/data/stablecoins/coins/demo-usd.json"), JSON.stringify({ id: "demo-usd", symbol: "DUSD", name: "Demo USD" }));
      writeFileSync(join(dir, "shared/data/stablecoins/domains/mint-authority/demo-usd.json"), JSON.stringify({
        id: "demo-usd",
        mintAuthority: {
          authorityPosture: "bounded",
          authorityGraph: { nodes: [{ id: "n1" }], edges: [{ from: "n1", to: "n2" }] },
          executionCertificates: [{ id: "c1" }],
        },
      }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/transfer-review-overlays-v1.json"), JSON.stringify({
        schemaVersion: 1,
        note: "legacy",
        reviews: [transferRow],
      }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts-v1.json"), JSON.stringify({
        schemaVersion: 1,
        maturityPresentations: { "demo-usd": presentation },
        assets: { "demo-usd": [boundFact] },
      }));
      git("add", ".");
      git("commit", "-m", "pre-split");

      rmSync(join(dir, "shared/data/safety-score-v9/transfer-review-overlays-v1.json"));
      rmSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts-v1.json"));
      mkdirSync(join(dir, "shared/data/stablecoins/domains/mint-authority-proofs"), { recursive: true });
      mkdirSync(join(dir, "shared/data/safety-score-v9/transfer-review-overlays"), { recursive: true });
      mkdirSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts"), { recursive: true });
      writeFileSync(join(dir, "shared/data/stablecoins/domains/mint-authority/demo-usd.json"), JSON.stringify({
        id: "demo-usd",
        mintAuthority: { authorityPosture: "bounded" },
        mintAuthorityProofs: "mint-authority-proofs/demo-usd.json",
      }));
      writeFileSync(join(dir, "shared/data/stablecoins/domains/mint-authority-proofs/demo-usd.json"), JSON.stringify({
        id: "demo-usd",
        mintAuthority: {
          authorityGraph: { nodes: [{ id: "n1" }], edges: [{ from: "n1", to: "n2" }] },
          executionCertificates: [{ id: "c1" }],
        },
      }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/transfer-review-overlays/global.json"), JSON.stringify({ note: "legacy", legacyAssetOrder: ["demo-usd"] }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/transfer-review-overlays/demo-usd.json"), JSON.stringify({ reviews: [transferRow] }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts/global.json"), JSON.stringify({ legacyAssetOrder: ["demo-usd"] }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts/demo-usd.json"), JSON.stringify({
        assetId: "demo-usd",
        maturityPresentation: presentation,
        facts: [boundFact],
      }));
      git("add", "-A");
      git("commit", "-m", "post-split");

      const splitDiff = diffCoinSemantic("demo-usd", "HEAD~1..HEAD", dir);
      expect(splitDiff.readErrors).toEqual([]);
      expect(splitDiff.findings).toEqual([]);

      writeFileSync(join(dir, "shared/data/stablecoins/domains/mint-authority-proofs/demo-usd.json"), JSON.stringify({
        id: "demo-usd",
        mintAuthority: {
          authorityGraph: { nodes: [{ id: "n1" }, { id: "n2" }], edges: [{ from: "n1", to: "n2" }] },
          executionCertificates: [{ id: "c1" }],
        },
      }));
      git("add", "-A");
      git("commit", "-m", "proof-edit");

      const proofEditDiff = diffCoinSemantic("demo-usd", "HEAD~1..HEAD", dir);
      expect(proofEditDiff.readErrors).toEqual([]);
      expect(proofEditDiff.findings).toEqual([
        expect.objectContaining({
          group: "Mint authority",
          summary: "authorityGraph updated (nodes: 1 -> 2, edges: 1 -> 1)",
        }),
      ]);

      // Companion id mismatch, duplicate mintAuthority keys, and malformed V9 shards surface as readErrors
      writeFileSync(join(dir, "shared/data/stablecoins/domains/mint-authority-proofs/demo-usd.json"), JSON.stringify({
        id: "other-usd",
        mintAuthority: { authorityGraph: { nodes: [], edges: [] } },
      }));
      const badIdDiff = diffCoinSemantic("demo-usd", "HEAD", dir);
      expect(badIdDiff.readErrors.some((e) => e.includes("mint authority proof id mismatch"))).toBe(true);

      writeFileSync(join(dir, "shared/data/stablecoins/domains/mint-authority-proofs/demo-usd.json"), JSON.stringify({
        id: "demo-usd",
        mintAuthority: { authorityPosture: "bounded" },
      }));
      const dupKeyDiff = diffCoinSemantic("demo-usd", "HEAD", dir);
      expect(dupKeyDiff.readErrors.some((e) => e.includes("duplicate mintAuthority.authorityPosture"))).toBe(true);

      writeFileSync(join(dir, "shared/data/stablecoins/domains/mint-authority-proofs/demo-usd.json"), JSON.stringify({
        id: "demo-usd",
        mintAuthority: {
          authorityGraph: { nodes: [{ id: "n1" }, { id: "n2" }], edges: [{ from: "n1", to: "n2" }] },
          executionCertificates: [{ id: "c1" }],
        },
      }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts/demo-usd.json"), JSON.stringify({
        assetId: "demo-usd",
        facts: null,
      }));
      const malformedShardDiff = diffCoinSemantic("demo-usd", "HEAD", dir);
      expect(malformedShardDiff.readErrors.some((e) => e.includes("malformed reserve-bound-facts shard"))).toBe(true);
      expect(malformedShardDiff.findings.some((f) => f.group === "V9 reserve bounds")).toBe(false);

      // Missing and mismatched reserve-bound-facts assetId both surface as readErrors
      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts/demo-usd.json"), JSON.stringify({ facts: [] }));
      const missingAssetIdDiff = diffCoinSemantic("demo-usd", "HEAD", dir);
      expect(missingAssetIdDiff.readErrors.some((e) => e.includes("reserve-bound-facts assetId mismatch"))).toBe(true);
      expect(missingAssetIdDiff.findings.some((f) => f.group === "V9 reserve bounds")).toBe(false);

      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts/demo-usd.json"), JSON.stringify({ assetId: "other-usd", facts: [] }));
      const wrongAssetIdDiff = diffCoinSemantic("demo-usd", "HEAD", dir);
      expect(wrongAssetIdDiff.readErrors.some((e) => e.includes("reserve-bound-facts assetId mismatch"))).toBe(true);
      expect(wrongAssetIdDiff.findings.some((f) => f.group === "V9 reserve bounds")).toBe(false);

      // Malformed incident shard does not emit a spurious global referenced observations removal
      writeFileSync(join(dir, "shared/data/safety-score-v9/reserve-bound-facts/demo-usd.json"), JSON.stringify({
        assetId: "demo-usd",
        maturityPresentation: presentation,
        facts: [boundFact],
      }));
      mkdirSync(join(dir, "shared/data/safety-score-v9/incident-reviews"), { recursive: true });
      writeFileSync(join(dir, "shared/data/safety-score-v9/incident-reviews/global.json"), JSON.stringify({
        sourceObservations: [{ id: "source:shared-1", value: { excerpt: "unchanged" } }],
      }));
      writeFileSync(join(dir, "shared/data/safety-score-v9/incident-reviews/demo-usd.json"), JSON.stringify({
        incidents: [{ incidentId: "inc-1", sourceObservationIds: ["source:shared-1"] }],
        negativeReviews: [],
      }));
      git("add", "-A");
      git("commit", "-m", "add-incident-obs");

      writeFileSync(join(dir, "shared/data/safety-score-v9/incident-reviews/demo-usd.json"), JSON.stringify({
        incidents: [{ incidentId: "inc-1", sourceObservationIds: ["source:shared-1"] }],
        negativeReviews: null,
      }));
      const malformedIncidentDiff = diffCoinSemantic("demo-usd", "HEAD", dir);
      expect(malformedIncidentDiff.readErrors.some((e) => e.includes("malformed incident-reviews shard"))).toBe(true);
      expect(malformedIncidentDiff.findings.some((f) => f.summary.includes("global referenced observations"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent:query doc, methodology, depeg, adapter", () => {
  it("lists doc TOC with parent breadcrumbs and byte sizes and extracts sections", () => {
    const toc = queryDocSection("docs/testing.md", { tocOnly: true });
    expect(toc.toc.length).toBeGreaterThan(5);
    const subSection = toc.toc.find((entry) => entry.anchor === "smallest-adequate-check-per-area");
    expect(subSection).toBeDefined();
    expect(subSection!.breadcrumbs.length).toBeGreaterThanOrEqual(2);
    expect(subSection!.bytes).toBeGreaterThan(0);

    const extracted = queryDocSection("docs/testing.md#smallest-adequate-check-per-area");
    expect(extracted.section?.anchor).toBe("smallest-adequate-check-per-area");
    expect(extracted.section?.content).toContain("Smallest adequate check per area");

    expect(() => queryDocSection("../outside.md")).toThrow("outside repository");
    expect(() => queryDocSection(".env.local#api-keys")).toThrow("Only Markdown");
  });

  it("queries methodology metadata with ADR-3 decimal version ordering and explicit misses", () => {
    const result = queryMethodologyLane("safety-score");
    expect(result.lane.key).toBe("safety-score");
    expect(result.lane.methodologyAnchor).toBe("safety-scores-methodology");
    expect(result.currentVersion).toMatch(/^\d+\.\d+$/);
    // v10.json must sort after v9-activation.json (currentVersion >= 10)
    expect(Number.parseFloat(result.currentVersion!)).toBeGreaterThanOrEqual(10);
    expect(result.selectedShard).toMatch(/v10\.json$/);
    expect(result.entries.length).toBeGreaterThan(0);

    const yieldLane = queryMethodologyLane("yield");
    expect(Number.parseFloat(yieldLane.currentVersion!)).toBeGreaterThanOrEqual(8.76);
    const yieldV82 = queryMethodologyLane("yield", { version: "8.2" });
    expect(yieldV82.currentVersion).toBe(yieldLane.currentVersion);
    expect(yieldV82.versionNotFound).toBeUndefined();
    expect(yieldV82.entries.some((entry) => entry.version === "8.20")).toBe(true);
    const miss = queryMethodologyLane("yield", { version: "99.99" });
    expect(miss.versionNotFound).toBe(true);
    expect(miss.entries).toEqual([]);

    // Corrupt requested or latest shard reports readError without falsely claiming versionNotFound,
    // while still returning matching entries from a readable historical shard
    const badDir = mkdtempSync(join(tmpdir(), "pharos-meth-bad-"));
    try {
      mkdirSync(join(badDir, yieldLane.lane.changelogDirectory), { recursive: true });
      writeFileSync(join(badDir, yieldLane.lane.changelogDirectory, "v7.json"), JSON.stringify([{ version: "7.48", title: "Historical" }]));
      writeFileSync(join(badDir, yieldLane.lane.changelogDirectory, "v8.json"), "{broken");
      const corrupt = queryMethodologyLane("yield", { rootDir: badDir, version: "8.2" });
      expect(corrupt.readError).toContain("read failed");
      expect(corrupt.versionNotFound).toBeUndefined();
      const corruptMiss = queryMethodologyLane("yield", { rootDir: badDir, version: "99.99" });
      expect(corruptMiss.readError).toContain("read failed");
      expect(corruptMiss.versionNotFound).toBeUndefined();
      const readableHist = queryMethodologyLane("yield", { rootDir: badDir, version: "7.48" });
      expect(readableHist.readError).toContain("read failed");
      expect(readableHist.versionNotFound).toBeUndefined();
      expect(readableHist.entries.map((e) => e.version)).toEqual(["7.48"]);
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }

    const byAlias = queryMethodologyLane("psi");
    expect(byAlias.lane.key).toBe("stability-index");
    expect(() => queryMethodologyLane("nonexistent-lane")).toThrow("Unknown methodology lane");
  });

  it("reads bounded depeg events while verifying shard SHA-256 capture integrity", () => {
    const res = queryDepegEvents({ coin: "usdc-circle", limit: 5 });
    expect(res.capture.captureId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(res.rows.length).toBe(5);
    expect(res.rows.every((row) => row.stablecoinId === "usdc-circle")).toBe(true);

    // Tampered shard fails closed via readDepegLedgerCapture()
    const dir = mkdtempSync(join(tmpdir(), "pharos-depeg-tamper-"));
    try {
      mkdirSync(join(dir, "data/depeg-events/metadata"), { recursive: true });
      writeFileSync(
        join(dir, "data/depeg-events/metadata/capture.json"),
        readFileSync(resolve(process.cwd(), "data/depeg-events/metadata/capture.json"), "utf8"),
      );
      writeFileSync(join(dir, "data/depeg-events/2026.json"), "[]\n");
      expect(() => queryDepegEvents({ rootDir: dir })).toThrow("capture identity");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("joins reserve adapter declaration, Worker fetcher, bound coins, tests, and assurance profile", async () => {
    const res = await queryReserveAdapter("audd-independent-assurance");
    expect(res.fetcherPath).toBe("worker/src/cron/reserve-adapters/independent-assurance.ts");
    expect(res.fetcherExport).toBe("fetchIndependentAssuranceAdapter");
    expect(res.boundCoins.some((c) => c.id === "audd-novatti")).toBe(true);
    expect(res.testFiles).toContain("worker/src/cron/reserve-adapters/__tests__/adapter-corpus.test.ts");
    expect(res.assuranceProfiles.some((p) => p.path.endsWith("/audd.json"))).toBe(true);
  });
});
