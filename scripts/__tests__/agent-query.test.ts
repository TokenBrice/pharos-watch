import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  });

  it("queries methodology metadata and single lane changelog shard", () => {
    const result = queryMethodologyLane("safety-score");
    expect(result.lane.key).toBe("safety-score");
    expect(result.lane.methodologyAnchor).toBe("safety-scores-methodology");
    expect(result.currentVersion).toMatch(/^\d+\.\d+$/);
    expect(result.entries.length).toBeGreaterThan(0);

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
