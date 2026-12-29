import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyShard, loadShards, type Registry } from "../build-data/build-safety-score-v9-sharded-registries";
import { MANUAL_OPERATOR_SCRIPTS } from "../ci/check-script-entrypoints";
import { ONE_SHOT_BACKFILL_RETENTION } from "../lib/one-shot-backfill-retention.mts";
import { scriptCatalogManifest } from "../lib/script-catalog-manifest.mjs";
import { DOMAIN_SCRIPTS } from "../maintenance/run-coverage-audit";
import { planEvidenceBatch, planEvidenceUpsert } from "../maintenance/v9-evidence-upsert";
import { runSidecar, validateSidecar } from "../maintenance/validate-sidecar-candidate";
import { createTempRepoTracker } from "./helpers/test-state";

const temp = createTempRepoTracker("curation-writers");
afterEach(temp.cleanup);

function fixture(name: Registry) {
  const root = temp.makeRoot();
  temp.writeJson(root, name + "/global.json", emptyShard(name));
  return root;
}

const assetId = "alpha-fixture";
const reviewedAt = "2026-01-01T00:00:00Z";
const source = { url: "https://example.org/", observedAt: reviewedAt, datumAsOf: null,
  location: "Terms", excerpt: "Fee", assertion: "Published" };
const entry = { assetId, reviewedAt, reviewer: "reviewer", cause: "B", assertion: "required-data-public", sources: [source],
  scope: { pillar: "exit", componentKey: "fee", factorKey: null, exposureId: null,
    requiredDatum: "fee", routeKey: "dex:dex-liquidity-100:route" } };

describe("ordered evidence writes", () => {
  const name = "evidence-gap-classifications";
  it("matches sequential replacements byte for byte, preserving shared observations and input objects", () => {
    const root = fixture(name), sequential = fixture(name);
    const rows = [entry, { ...entry, assetId: "beta-fixture" }, { ...entry, sources: [{ ...source, excerpt: "New fee" }] }];
    const original = structuredClone(rows);
    const plan = planEvidenceBatch("entries", rows, root);
    expect(plan.changes.map(({ action }) => action)).toEqual(["insert", "insert", "replace"]);
    expect(loadShards(name, root).size).toBe(1);
    plan.apply();
    for (const row of rows) {
      for (const file of planEvidenceUpsert("entries", row, sequential).writes) writeFileSync(file.path, file.contents);
    }
    for (const id of loadShards(name, sequential).keys()) {
      expect(readFileSync(join(root, name, id + ".json"))).toEqual(readFileSync(join(sequential, name, id + ".json")));
    }
    expect(rows).toEqual(original);
    expect(loadShards(name, root).get("global")?.sourceObservations).toHaveLength(1);
  });

  it("rejects invalid intermediate rows and stale snapshots before publishing any file", () => {
    const root = fixture(name);
    expect(() => planEvidenceBatch("entries", [{ ...entry, sources: [] }, entry], root)).toThrow();
    const plan = planEvidenceBatch("entries", [entry], root);
    const global = join(root, name, "global.json");
    writeFileSync(global, readFileSync(global, "utf8") + "\n");
    expect(plan.apply).toThrow(/Stale plan/);
    expect(existsSync(join(root, name, assetId + ".json"))).toBe(false);
    planEvidenceBatch("entries", [entry], root).apply();
  });

  it("retires a review once without losing evidence or provenance", () => {
    const root = fixture("incident-reviews");
    const reviewId = "alpha-review";
    const review = { assetId, reviewId, reviewedAt, reviewer: "author", scope: { kind: "control", controlId: "owner" },
      conclusion: "no-known-incident", windowStartSec: 1, windowEndSec: 2,
      sources: [{ label: "Report", url: source.url, observedAt: reviewedAt, location: "page 1", excerpt: "Findings" }],
      searchedSurfaces: ["issuer-status", "explorer-events", "incident-tracker"]
        .map((kind) => ({ kind, url: source.url, finding: "No incidents" })) };
    planEvidenceBatch("negativeReviews", [review], root).apply();
    const shard = () => loadShards("incident-reviews", root).get(assetId)!;
    const original = shard();
    const retired = { reviewer: "reviewer", reviewedAt: "2026-01-02", reason: "Control removed" };
    const retire = () => planEvidenceBatch("negativeReviews", [retired], root, reviewId);
    retire().apply();
    expect(shard()).toMatchObject(original);
    expect(shard().negativeReviews).toMatchObject([{ retired }]);
    expect(retire).toThrow(/Already retired/);
  });
});

describe("sidecar candidates", () => {
  it("checks merged risk reviews and distinguishes unreadable base files from missing optional peers", () => {
    const file = "shared/data/stablecoins/domains/risk-review/usdc-circle.json";
    const risk = JSON.parse(readFileSync(file, "utf8"));
    expect(validateSidecar("risk-review", risk, true).valid).toBe(true);
    expect(() => validateSidecar("risk-review", risk, true, temp.makeRoot())).toThrow(/Read failed/);
    delete risk.bridgeRouteRisk;
    expect(validateSidecar("risk-review", risk).valid).toBe(true);
    expect(validateSidecar("risk-review", risk, true).valid).toBe(false);
  });

  it("rejects generated aggregate paths before parsing their contents", () => {
    expect(() => runSidecar(["--domain", "risk-review", "--file", "mechanism-review-overlays-v1.json"]))
      .toThrow(/Generated aggregate/);
  });
});

describe("script discovery", () => {
  const scripts = (...args: string[]) => execFileSync(process.execPath,
    ["--import", "tsx", "scripts/maintenance/agent-scripts.ts", ...args], { encoding: "utf8" });
  it("bounds output, finds actions and credentials, and exposes the complete live registries", () => {
    expect(Buffer.byteLength(scripts())).toBeLessThanOrEqual(2000);
    expect(scripts("--filter", "retire overlay")).toContain("v9:evidence");
    expect(scripts("--manual", "--credential", "DWELLIR")).toContain("audit-mint-burn");
    expect(scripts("--domain", "dependency-coverage")).toContain("--domain=dependency-coverage");
    const rows: { name: string; kind: string; domain: string; action: string }[] = JSON.parse(scripts("--all", "--json"));
    const names = (kind: string) => rows.filter((row) => row.kind === kind).map((row) => row.name).sort();
    expect(names("manual")).toEqual(Object.keys(MANUAL_OPERATOR_SCRIPTS).sort());
    expect(names("backfill")).toEqual(Object.keys(ONE_SHOT_BACKFILL_RETENTION).sort());
    expect(names("npm")).toEqual(Object.keys(JSON.parse(readFileSync("package.json", "utf8")).scripts).sort());
    expect(names("coverage")).toHaveLength(Object.keys(DOMAIN_SCRIPTS).length);
    expect(rows.every(({ action, domain }) => action && domain)).toBe(true);
  });

  it("accepts every advertised digest flag in the real parser with effect-free help", () => {
    const { supports } = scriptCatalogManifest()["digest:curation"];
    expect(supports).toEqual(expect.arrayContaining(["--json", "--execute", "--write"]));
    expect(supports).not.toContain("--dry-run");
    for (const flag of supports) {
      expect(execFileSync(process.execPath, ["--import", "tsx", "scripts/maintenance/weekly-curation-digest.mjs", flag, "--help"],
        { encoding: "utf8" })).toContain("Usage:");
    }
  });
});
