import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildImpact, declarations, diffCoin, renderMarkdown } from "../../../scripts/maintenance/curation-impact";
import { reconcileReplayArtifacts, runMoverCli } from "../diff-safety-score-v9-movers";

const replay = (...cards: unknown[]) => ({ pipeline: { candidate: { cards } } });
const rated = (id: string, score = 70, grade = "B") => ({ id, score, grade });
const declaration = (id: string, from: string | null, to: string | null) =>
  ({ id, from, to, reason: "New custody evidence", workstream: "Backing" });

describe("strict mover reconciliation", () => {
  it("separates undeclared, wrong and absent transitions, including score changes without a flip", () => {
    const before = replay(rated("up"), rated("down"), rated("same"), rated("small"));
    const after = replay(rated("up", 90, "A"), rated("down", 55, "C"), rated("same", 68), rated("small", 71.999));
    const result = reconcileReplayArtifacts(before, after, {
      movers: [declaration("down", "C", "B"), declaration("same", "B", "A")],
    });
    expect(result.reconciled).toBe(false);
    expect(result.undeclaredFlips.map((row) => row.id)).toEqual(["up"]);
    expect(result.wrongDirections).toMatchObject([{ id: "down", gradeBefore: "B", gradeAfter: "C" }]);
    expect(result.absentDeclarations).toMatchObject([{ id: "same" }]);
    expect(result.sameGradeMaterialChanges).toMatchObject([{ id: "same", scoreDelta: -2 }]);
    expect(reconcileReplayArtifacts(before, after, {
      movers: [declaration("up", "B", "A"), declaration("down", "B", "C")],
    }).reconciled).toBe(true);
    expect(reconcileReplayArtifacts(before, before, { movers: [declaration("missing", "B", "A")] }).reconciled).toBe(false);
  });

  it("writes each capture before enforcing strict mode and leaves ordinary reporting non-blocking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mover-report-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const before = join(dir, "before.json"), after = join(dir, "after.json"), out = join(dir, "report.json");
      writeFileSync(before, JSON.stringify(replay(rated("coin"))));
      writeFileSync(after, JSON.stringify(replay(rated("coin", 72), rated("added"))));
      const args = ["--before", before, "--after", after, "--json", out];
      await runMoverCli(args);
      const { attributionSemantics, ...first } = JSON.parse(readFileSync(out, "utf8"));
      expect(first).toMatchObject({
        absentDeclarations: [], wrongDirections: [], censusChanges: [{ id: "added", explained: false }],
        sameGradeMaterialChanges: [{ id: "coin", scoreDelta: 2 }], reconciled: false,
      });
      await expect(runMoverCli(["--before", before, "--after", before, ...args, "--strict-reconcile"]))
        .rejects.toThrow("capture 2 reconciliation failed");
      expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
        attributionSemantics, captures: [{ reconciled: true }, first],
      });
      writeFileSync(before, JSON.stringify(replay()));
      await expect(runMoverCli([...args, "--strict-reconcile"])).rejects.toThrow("0 admitted cards in before");
      expect(reconcileReplayArtifacts(replay(), replay(), null).reconciled).toBe(false);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires exact census declarations and distinguishes absence, NR and a pipeline gap", () => {
    const before = replay(rated("gone"), rated("held"), { id: "back", score: null, grade: "NR" });
    const after = replay(rated("new"), { id: "held", score: null, grade: "NR" }, rated("back"));
    const movers = [declaration("gone", "B", "absent"), declaration("new", "absent", "B"),
      declaration("held", "B", "NR"), declaration("back", "NR", "B")];
    const result = reconcileReplayArtifacts(before, after, { movers });
    expect(result.censusChanges.map((row) => [row.id, row.kind, row.explained])).toEqual([
      ["back", "nr-transition", true], ["gone", "removed", true], ["held", "nr-transition", true], ["new", "added", true],
    ]);
    expect(result.reconciled).toBe(true);
    expect(reconcileReplayArtifacts(before, after, { movers: movers.slice(1) }).reconciled).toBe(false);
    expect(reconcileReplayArtifacts(before, after, { movers: [declaration("gone", "B", null), ...movers.slice(1)] })
      .wrongDirections).toMatchObject([{ id: "gone" }]);
  });
});

describe("curation impact", () => {
  const coin = { id: "cash", symbol: "USD" };
  const base = "shared/data/stablecoins/coins/cash.json";
  const bills = { name: "US T-Bills", pct: 80, risk: "low" } as const;
  const bank = { name: "Bank", pct: 20, risk: "medium" } as const;

  it("attributes shards, shared observations and rating availability changes", () => {
    const root = "shared/data/safety-score-v9/";
    const data = new Map<string, unknown>([
      [root + "incident-reviews/global.json", { sourceObservations: [1] }],
      [root + "evidence-gap-classifications/back.json", { searchedSurfaceObservations: [1] }],
      [root + "mechanism-review-overlays/gone.json", { overlays: [{}] }],
    ]);
    const gap = (id: string) => ({ id, score: null, grade: null });
    const result = reconcileReplayArtifacts(replay(gap("back"), rated("gone")), replay(rated("back"), gap("gone")), null);
    const impact = buildImpact(new Map(), data, new Set(data.keys()), result);
    expect(impact.assets.map((a) => [a.id, a.scoreNeutral])).toEqual([["back", false], ["gone", false]]);
    const md = renderMarkdown(impact);
    for (const title of ["incident reviews (shared observations)", "evidence gap classifications (shared observations)", "mechanism review overlays added"]) expect(md).toContain(title);
    expect(md).not.toContain("No comparable scores");
  });

  it("matches reserve slices independent of order, preserves zero, and reports risk and composition changes", () => {
    const before = { ...coin, reserves: [bills, bank] };
    expect(diffCoin(before, { ...coin, reserves: [bank, bills] })).toEqual([]);
    const changes = diffCoin(before, { ...coin, reserves: [
      { ...bank, name: "Cash", pct: 28 }, { ...bills, pct: 72, risk: "medium" }, { ...bank, name: "Gold", pct: 0 },
    ] });
    expect(changes.map((c) => c.summary)).toEqual([
      "Bank: removed (20%, medium risk)", "Cash: added (28%, medium risk)", "Gold: added (0%, medium risk)",
      "US T-Bills: 80% → 72% (-8pp)", "US T-Bills · risk tier: low → medium",
    ]);
  });

  it("composes all domains and shows cap and custody changes even with no score movement", () => {
    const sources = (updated: boolean) => new Map<string, unknown>([
      [base, { ...coin, custodyModel: updated ? "institutional-regulated" : "mixed", collateralQuality: updated ? "rwa" : "exotic",
        proofOfReserves: { attestorTier: updated ? "big4" : "self" }, liveReservesConfig: { version: updated ? 2 : 1 } }],
      ["shared/data/stablecoins/coins/child.json", { id: "child", symbol: "sUSD", variantOf: "cash" }],
      ...Object.entries({
        reserves: { custodyProfile: { reviewedAt: updated ? "2026-12-20" : "2026-09-01" } },
        "mint-authority": { mintAuthority: { tier: updated ? "limited" : "unknown" } },
        compliance: { genius: { applicability: updated ? "yes" : "no" }, mica: { status: updated ? "authorized" : "pending" } },
        "risk-review": { blacklistabilityReview: { reviewedStatus: updated }, oracleRisk: { tier: updated ? "low" : "high" },
          bridgeRouteRisk: { tier: updated ? "native" : "unknown" } },
      }).map(([domain, fields]): [string, unknown] => [`shared/data/stablecoins/domains/${domain}/cash.json`, { id: "cash", ...fields }]),
    ]);
    const before = sources(false), after = sources(true);
    const card = (limit: number) => replay({ ...rated("cash"), bindingCap: { kind: "peg", limit } });
    const comparison = reconcileReplayArtifacts(card(74), card(72), null);
    const impact = buildImpact(before, after, new Set(after.keys()), comparison, "http://localhost:3000");
    expect(impact.assets).toMatchObject([{ scoreNeutral: true, dependents: [{ id: "child" }] }]);
    const md = renderMarkdown(impact);
    for (const phrase of ["Score-neutral changes", "Score cap: Peg Stability (74) → Peg Stability (72)",
      "Custody model: Mixed custody → Regulated institution", "Collateral quality: Exotic → RWA", "Attestor tier", "Live reserves",
      "review date", "GENIUS", "MiCA", "Mint authority", "Blacklistability", "Oracle risk", "Bridge risk",
      "http://localhost:3000/stablecoin/child/"]) expect(md).toContain(phrase);
    expect(buildImpact(before, after, new Set([base]), reconcileReplayArtifacts(card(74), card(74), null))
      .assets[0].scoreNeutral).toBe(true);
    expect(buildImpact(before, after, new Set([base]), null).assets[0].scoreNeutral).toBeNull();
  });

  it("uses only fresh declarations, translates pillars and joins Safety Score evidence with movers", () => {
    const path = "shared/data/methodology-changelogs/safety-score/v10.json";
    const history = (version: string, assetId: string) => ({
      version, title: "Review", date: "2026-12-20", effectiveAt: 0, summary: "Summary", impact: [], commits: [], reconstructed: false,
      movers: [{ assetId, fromGrade: "B", toGrade: "A", reason: "Improved backing" }],
    });
    const prior = history("10.68", "old");
    const registry = "shared/data/safety-score-v9/transfer-review-overlays-v1.json";
    const before = new Map<string, unknown>([[base, coin], [path, [prior]]]);
    const after = new Map<string, unknown>([[base, { ...coin, custodyModel: "onchain" }], [path, [history("10.69", "cash"), prior]],
      [registry, { reviews: [{ assetId: "cash" }] }]]);
    const card = (score: number, grade: string) => replay({ ...rated("cash", score, grade), cause: score === 70 ? "U" : "C",
      pillars: Object.fromEntries(["backing", "peg", "liquidity", "control", "resilience"].map((key) => [key, { score }])) });
    const result = reconcileReplayArtifacts(card(70, "B"), card(90, "A"), { movers: declarations(before, after) });
    expect(result.reconciled).toBe(true);
    const md = renderMarkdown(buildImpact(before, after, new Set([registry, path, base]), result));
    for (const phrase of ["B (70) → A (90)", "Improved backing", "Reserve Backing", "Peg Stability", "Exit & Liquidity",
      "Governance & Mint Control", "Protocol & Dependency Resilience", "transfer review overlays added", "On-chain", "unresolved → undisclosed by issuer"]) expect(md).toContain(phrase);
  });
});
