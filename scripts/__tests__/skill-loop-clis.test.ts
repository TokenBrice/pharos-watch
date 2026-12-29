import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compileRegistry, emptyShard, loadShards, type Registry } from "../build-data/build-safety-score-v9-sharded-registries";
import { MANUAL_OPERATOR_SCRIPTS } from "../ci/check-script-entrypoints";
import { ONE_SHOT_BACKFILL_RETENTION } from "../lib/one-shot-backfill-retention.mts";
import { scriptCatalogManifest } from "../lib/script-catalog-manifest.mjs";
import { DOMAIN_SCRIPTS } from "../maintenance/run-coverage-audit";
import { planEvidenceBatch, planEvidenceUpsert, recoverInterruptedEvidenceBatch } from "../maintenance/v9-evidence-upsert";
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
  it("preserves the transfer prefix and sorts additions without changing global.json", () => {
    const root = temp.makeRoot();
    const registry = "transfer-review-overlays";
    const review = {
      assetId, reviewedAt: "2026-01-01", reviewer: "fixture",
      deployments: [{ chainId: "ethereum", contractOrTokenId: "token", scope: "canonical", posture: "permissionless",
        evidence: "Deployment", sources: [{ label: "source", url: source.url }] }],
    };
    temp.writeJson(root, registry + "/global.json", { legacyAssetOrder: [assetId], note: "Fixture" });
    temp.writeJson(root, registry + "/" + assetId + ".json", { reviews: [review] });
    const added = ["zeta-fixture", "aaa-fixture"].map(id => ({ ...review, assetId: id }));
    const plan = planEvidenceBatch("reviews", added, root);
    expect(plan.writes).toHaveLength(2);
    plan.apply();
    const shards = loadShards(registry, root);
    expect(compileRegistry(registry, shards).reviews).toEqual([review, added[1], added[0]]);
    shards.set("wrong-asset", { reviews: [review] });
    expect(() => compileRegistry(registry, shards)).toThrow(/matching transfer review/);
    shards.delete(assetId);
    expect(() => compileRegistry(registry, shards)).toThrow(/Missing legacy shard/);
  });

  it("replaces only the targeted reserve fact without sorting or normalizing the rest", () => {
    const root = temp.makeRoot();
    const registry = "reserve-bound-facts";
    const shard = JSON.parse(readFileSync("shared/data/safety-score-v9/reserve-bound-facts/usdg-paxos.json", "utf8"));
    temp.writeJson(root, registry + "/global.json", { legacyAssetOrder: [shard.assetId] });
    temp.writeJson(root, registry + "/" + shard.assetId + ".json", shard);
    const fact = { ...shard.facts[1], publisher: "Replacement fixture" };
    planEvidenceBatch("facts", [{ assetId: shard.assetId, fact }], root).apply();
    const shards = loadShards(registry, root);
    const facts = shard.facts.with(1, fact);
    expect(compileRegistry(registry, shards)).toEqual({
      schemaVersion: 1, assets: { [shard.assetId]: facts },
      maturityPresentations: { [shard.assetId]: shard.maturityPresentation },
    });
    shards.set(shard.assetId, { ...shard, facts: [fact, fact] });
    expect(() => compileRegistry(registry, shards)).toThrow(/Duplicate factKey/);
    shards.set(shard.assetId, {
      ...shard,
      maturityPresentation: { ...shard.maturityPresentation, positions: [...shard.maturityPresentation.positions, "missing-fact-key"] },
    });
    expect(() => compileRegistry(registry, shards)).toThrow(/Invalid reserve maturity presentation/);
    shards.set(shard.assetId, {
      ...shard,
      maturityPresentation: { ...shard.maturityPresentation, positions: [shard.maturityPresentation.aggregate, shard.maturityPresentation.positions[0]] },
    });
    expect(() => compileRegistry(registry, shards)).toThrow(/duplicate fact key/);
    shards.set(shard.assetId, {
      ...shard,
      maturityPresentation: { ...shard.maturityPresentation, previousAggregate: "missing-prior-key" },
    });
    expect(() => compileRegistry(registry, shards)).toThrow(/Invalid prior aggregate maturity evidence/);
  });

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

  it("preserves prior disclosed incidents across retired provider reviews and recovers interrupted batch journals", () => {
    const root = fixture("incident-reviews");
    const baseProvider = {
      reviewId: "wormhole-v1",
      reviewedAt,
      reviewer: "author",
      scope: {
        kind: "provider",
        providerKey: "wormhole",
        surface: "guardian-set",
        coveredRoutes: [{ assetId, routeId: "ethereum:0x1111111111111111111111111111111111111111" }],
      },
      conclusion: "no-known-incident",
      windowStartSec: 1,
      windowEndSec: 2,
      providerIncidents: [{
        incidentKey: "wormhole-2022",
        class: "route-local-exploit",
        surface: "guardian-set",
        occurredAt: "2022-02-02",
        exposureStartSec: 1643760000,
        exposureEndSec: 1643846399,
        affectedRoutes: [{ assetId, routeId: "solana:wormhole-route" }],
        sourceUrls: [source.url],
        exemptions: [],
      }],
      sources: [{ label: "Report", url: source.url, observedAt: reviewedAt, location: "page 1", excerpt: "Findings" }],
      searchedSurfaces: ["issuer-status", "explorer-events", "incident-tracker"]
        .map((kind) => ({ kind, url: source.url, finding: "Disclosed 1 incident" })),
    };
    planEvidenceBatch("negativeReviews", [baseProvider], root).apply();
    planEvidenceBatch("negativeReviews", [{ reviewer: "reviewer", reviewedAt: "2026-01-02", reason: "Superseded" }], root, "wormhole-v1").apply();

    const renewalDroppingIncident = {
      ...baseProvider,
      reviewId: "wormhole-v2",
      conclusion: "no-known-incident",
      providerIncidents: [],
    };
    expect(() => planEvidenceBatch("negativeReviews", [renewalDroppingIncident], root))
      .toThrow(/drop a disclosed incident/);

    // Simulate a crashed batch leaving a dead-PID lock, journal, and partial shard write
    const globalPath = join(root, "incident-reviews/global.json");
    const originalBytes = readFileSync(globalPath, "utf8");
    const proposedBytes = '{"partialBatchWrite":true}\n';
    const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
    const staging = join(root, ".incident-reviews.staging");
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(root, ".incident-reviews.lock"), JSON.stringify({ pid: 999999999, startedAt: "2026-01-01T00:00:00.000Z" }));
    writeFileSync(
      join(root, ".incident-reviews.journal.json"),
      JSON.stringify({
        pid: 999999999,
        startedAt: "2026-01-01T00:00:00.000Z",
        entries: [{
          path: globalPath,
          existed: true,
          original: originalBytes,
          originalSha256: sha256(originalBytes),
          proposedSha256: sha256(proposedBytes),
        }],
      }),
    );

    // Dry-run planning stays strictly read-only and refuses to overwrite disk
    writeFileSync(globalPath, '{"handEdited":true}\n');
    expect(() => planEvidenceBatch("negativeReviews", [baseProvider], root)).toThrow(/Interrupted evidence batch/);
    expect(readFileSync(globalPath, "utf8")).toBe('{"handEdited":true}\n');

    // Recovery refuses rollback when bytes match neither original nor proposed hash
    expect(() => recoverInterruptedEvidenceBatch("negativeReviews", root)).toThrow(/Refusing rollback/);
    expect(readFileSync(globalPath, "utf8")).toBe('{"handEdited":true}\n');

    // Indeterminate lock metadata and out-of-range PIDs fail closed
    writeFileSync(globalPath, proposedBytes);
    writeFileSync(join(root, ".incident-reviews.lock"), "{truncated");
    expect(() => recoverInterruptedEvidenceBatch("negativeReviews", root)).toThrow(/unreadable ownership/);
    writeFileSync(join(root, ".incident-reviews.lock"), JSON.stringify({ pid: 2147483648, startedAt: "2026-01-01T00:00:00.000Z" }));
    expect(() => recoverInterruptedEvidenceBatch("negativeReviews", root)).toThrow(/indeterminate PID/);
    expect(readFileSync(globalPath, "utf8")).toBe(proposedBytes);

    // With a dead-PID lock and matching proposed bytes, recovery restores original cleanly
    writeFileSync(join(root, ".incident-reviews.lock"), JSON.stringify({ pid: 999999999, startedAt: "2026-01-01T00:00:00.000Z" }));
    expect(recoverInterruptedEvidenceBatch("negativeReviews", root)).toBe(true);
    expect(readFileSync(globalPath, "utf8")).toBe(originalBytes);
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
    expect(() => runSidecar(["--domain", "risk-review", "--file", "/nonexistent-pharos-sidecar.json"])).toThrow(/Read failed/);
  });

  it("rejects generated aggregate paths before parsing their contents", () => {
    expect(() => runSidecar(["--domain", "risk-review", "--file", "mechanism-review-overlays-v1.json"]))
      .toThrow(/Generated aggregate/);
  });

  it("rejects inline mint-authority proofs with a companion hint, passes split proofs, and returns structured pointer errors", () => {
    const daiMint = JSON.parse(readFileSync("shared/data/stablecoins/domains/mint-authority/dai-makerdao.json", "utf8"));
    const daiProof = JSON.parse(readFileSync("shared/data/stablecoins/domains/mint-authority-proofs/dai-makerdao.json", "utf8"));

    expect(validateSidecar("mint-authority", daiMint, true).valid).toBe(true);

    const inlineCandidate = {
      id: daiMint.id,
      mintAuthority: { ...daiMint.mintAuthority, ...daiProof.mintAuthority },
    };
    const inlineResult = validateSidecar("mint-authority", inlineCandidate, true);
    expect(inlineResult.valid).toBe(false);
    expect(inlineResult.errors.some((e) => e.reason.includes("mint-authority-proofs/dai-makerdao.json") && e.reason.includes("mintAuthorityProofs"))).toBe(true);

    const badPointer = validateSidecar("mint-authority", { ...daiMint, mintAuthorityProofs: "../escape.json" });
    expect(badPointer.valid).toBe(false);
    expect(badPointer.errors.length).toBeGreaterThan(0);

    const missingCompanion = validateSidecar("mint-authority", daiMint, false, temp.makeRoot());
    expect(missingCompanion.valid).toBe(false);
    expect(missingCompanion.errors).toEqual([
      expect.objectContaining({ field: "mintAuthorityProofs", reason: expect.stringContaining("ENOENT") }),
    ]);

    // Sibling mint-authority proof failure during --merged validation of another domain returns structured errors
    const siblingRoot = temp.makeRoot();
    temp.writeJson(siblingRoot, "shared/data/stablecoins/coins/dai-makerdao.json",
      JSON.parse(readFileSync("shared/data/stablecoins/coins/dai-makerdao.json", "utf8")));
    temp.writeJson(siblingRoot, "shared/data/stablecoins/domains/mint-authority/dai-makerdao.json", daiMint);
    const daiReserves = JSON.parse(readFileSync("shared/data/stablecoins/domains/reserves/dai-makerdao.json", "utf8"));
    const siblingMissing = validateSidecar("reserves", daiReserves, true, siblingRoot);
    expect(siblingMissing.valid).toBe(false);
    expect(siblingMissing.errors).toEqual([
      expect.objectContaining({ field: "sibling:mint-authority.mintAuthorityProofs", reason: expect.stringContaining("ENOENT") }),
    ]);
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
