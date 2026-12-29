import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkIncidentReviewKeys,
  INCIDENT_REVIEWS_DIR,
  runIncidentReviewKeyCheck,
} from "../ci/check-incident-review-keys";

import { compileRegistry, emptyShard, loadShards } from "../build-data/build-safety-score-v9-sharded-registries";
import { planEvidenceUpsert } from "../maintenance/v9-evidence-upsert";
import { createTempRepoTracker } from "./helpers/test-state";

const ASSET = "alpha-fixture";
const ROUTE = "ethereum:0x1111111111111111111111111111111111111111";
const MINT_KEY = `mint-meta:${ASSET}:0123456789abcdef0123`;

interface FixtureOptions {
  reviews?: unknown[];
  coin?: unknown;
  risk?: unknown;
  mint?: unknown;
}

const tempRepo = createTempRepoTracker("incident-review-keys");
const writeJson = tempRepo.writeJson;

afterEach(() => {
  tempRepo.cleanup();
  vi.restoreAllMocks();
});

const makeReview = (reviewId: string, scope: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  reviewId, assetId: ASSET, scope, reviewedAt: "2026-10-22", windowEndSec: 1000, ...extra,
});
const laneReview = (id = "review-lane", windowEndSec = 1000) => makeReview(id, { kind: "control", routeId: ROUTE, controlId: "*" }, { windowEndSec });
const aggregateReview = (id = "review-aggregate") => makeReview(id, { kind: "control", routeId: ROUTE, controlIds: ["alpha-guard", "alpha-owner"] }, { windowEndSec: 2000 });
const singleReview = (id = "review-single") => makeReview(id, { kind: "control", routeId: ROUTE, controlId: "alpha-owner" }, { windowEndSec: 3000 });
const mintReview = (id = "review-mint") => makeReview(id, { kind: "control", controlId: "Alpha mint owner" }, { windowEndSec: 4000 });
const deploymentReview = (id = "review-deploy") => makeReview(id, { kind: "deployment", deploymentKey: ROUTE, controlKinds: ["bridge"] }, { windowEndSec: 5000 });
const deploymentMintReview = (id = "review-mint-deploy") => makeReview(id, { kind: "control", routeId: ROUTE, controlId: "Alpha route owner" }, { windowEndSec: 1100 });
const retiredReview = (id = "review-retired") => makeReview(id, { kind: "control", controlKey: `bridge-meta:${ASSET}:deadbeefdeadbeefdead` }, {
  reviewedAt: "2026-10-11", windowEndSec: 6000,
  retired: { reviewedAt: "2026-10-29", reviewer: "fixture reviewer", reason: "orphan digest adjudicated as retired" },
});
const issuerReview = (scopeExtra: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  makeReview("review-issuer", { kind: "issuer-surface", coveredRoutes: [ROUTE], ...scopeExtra }, { windowEndSec: 8000, ...extra });

function fixtureRoot(options: FixtureOptions = {}): string {
  const dir = tempRepo.makeRoot();
  const reviews = options.reviews ?? [laneReview(), aggregateReview(), singleReview(), deploymentMintReview(), mintReview(), deploymentReview(), retiredReview()];
  writeJson(dir, "shared/data/stablecoins/coins/alpha-fixture.json", options.coin ?? { id: ASSET, contracts: [{ chain: "ethereum", address: "0x1111111111111111111111111111111111111111" }] });
  writeJson(dir, "shared/data/stablecoins/domains/risk-review/alpha-fixture.json", options.risk ?? { id: ASSET, bridgeRouteRisk: { routes: [{ id: ROUTE }], controls: [{ id: "alpha-guard", routeRefs: [ROUTE] }, { id: "alpha-owner", routeRefs: [ROUTE] }] } });
  writeJson(dir, "shared/data/stablecoins/domains/mint-authority/alpha-fixture.json", options.mint ?? { id: ASSET, mintAuthority: { controls: [{ label: "Alpha mint owner" }, { label: "Alpha route owner", deploymentRefs: [ROUTE] }] } });
  writeJson(dir, `${INCIDENT_REVIEWS_DIR}/global.json`, { incidents: [], negativeReviews: reviews, sourceObservations: [], searchedSurfaceObservations: [] });
  return dir;
}

const codes = (dir: string): string[] => checkIncidentReviewKeys(dir).findings.map((f) => f.code);

describe("incident review keys pass on authored rows", () => {
  it("accepts lane, aggregate, single-control, mint, deployment and retired identities", () => {
    const report = checkIncidentReviewKeys(fixtureRoot());
    expect(report.findings).toEqual([]);
    expect(report).toMatchObject({ reviews: 7, live: 6, retired: 1, liveDigests: 0 });
  });

  it("accepts provider and issuer-surface rows and validates covered lanes", () => {
    const dir = fixtureRoot({
      reviews: [
        { reviewId: "review-provider", scope: { kind: "provider", providerKey: "layerzero", surface: "dvn-set", coveredRoutes: [{ assetId: ASSET, routeId: ROUTE }] }, reviewedAt: "2026-10-22", windowStartSec: 1000, windowEndSec: 7000, providerIncidents: [] },
        issuerReview(),
      ],
    });
    expect(checkIncidentReviewKeys(dir).findings).toEqual([]);
  });

  it("pins bridge control-key compilation to authored review dates instead of wall-clock or expiry dates", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2028-12-27T00:00:00Z"));
    try {
      expect(checkIncidentReviewKeys(process.cwd()).findings).toEqual([]);
      const { compileBridgeControlKeys } = await import("../../worker/scripts/lib/bridge-control-keys.mjs");
      const meta = JSON.parse(readFileSync("shared/data/stablecoins/domains/risk-review/wsrusd-reservoir.json", "utf8"));
      expect(compileBridgeControlKeys(meta, [], Math.floor(Date.now() / 1000)).size).toBeGreaterThan(0);
    } finally {
      now.mockRestore();
    }
  });
});

describe("incident review keys reject invalid identities, retirements, and stable ids", () => {
  it("rejects unmatched incident digests", () => {
    const root = fixtureRoot();
    const { incidents } = compileRegistry("incident-reviews", loadShards("incident-reviews"));
    writeJson(root, `${INCIDENT_REVIEWS_DIR}/global.json`, { incidents, negativeReviews: [], sourceObservations: [], searchedSurfaceObservations: [] });
    expect(codes(root)).toContain("orphan-key");
  });
  const BAD_ROUTE = "base:0x2222222222222222222222222222222222222222";
  it.each<[string, FixtureOptions, string[] | ReturnType<typeof expect.arrayContaining>]>([
    ["uncompiled lane route", { reviews: [makeReview("review-lane", { kind: "control", routeId: BAD_ROUTE, controlId: "*" })] }, ["orphan-key"]],
    ["aggregate naming non-contributor control", { reviews: [makeReview("review-aggregate", { kind: "control", routeId: ROUTE, controlIds: ["alpha-owner", "ghost-control"] })] }, ["orphan-key"]],
    ["exact control not compiled on route", { reviews: [makeReview("review-single", { kind: "control", routeId: ROUTE, controlId: "ghost-control" })] }, ["orphan-key"]],
    ["mixed identities", { reviews: [makeReview("mixed", { kind: "control", routeId: ROUTE, controlId: "alpha-owner", controlIds: ["alpha-owner"] })] }, ["orphan-key"]],
    ["live bridge digest", { reviews: [makeReview("review-lane", { kind: "control", controlKey: `bridge-meta:${ASSET}:aaaaaaaaaaaaaaaaaaaa` })] }, ["digest-key"]],
    ["live mint digest", { reviews: [makeReview("review-mint", { kind: "control", controlKey: MINT_KEY })] }, ["digest-key"]],
    ["review asset with no compiled metadata", { reviews: [makeReview("review-lane", { kind: "control", routeId: ROUTE, controlId: "*" }, { assetId: "beta-fixture" })] }, ["unknown-asset", "orphan-key"]],
    ["deployment-split mint control unbound to route", { reviews: [deploymentMintReview()], mint: { id: ASSET, mintAuthority: { controls: [{ label: "Alpha route owner", deploymentRefs: [BAD_ROUTE] }] } } }, ["orphan-key"]],
    ["retirement missing machine reason", { reviews: [{ ...retiredReview(), retired: { reviewedAt: "2026-10-29", reviewer: "fixture reviewer" } }] }, ["review-schema"]],
    ["duplicate stable ids across reviewIds", { reviews: [laneReview("one"), laneReview("two")] }, ["stable-id-duplicate"]],
    ["duplicate aggregate", { reviews: [aggregateReview(), retiredReview(`bridge:${ASSET}:${ROUTE}:lane:2000`)] }, ["stable-id-duplicate"]],
    ["duplicate deployment mint", { reviews: [deploymentMintReview(), makeReview("mint", { kind: "control", controlId: "Alpha route owner" }, { windowEndSec: 1100 })] }, ["stable-id-duplicate"]],
    ["duplicate reviewIds", { reviews: [laneReview(), laneReview()] }, ["review-id-duplicate", "stable-id-duplicate"]],
  ])("rejects %s", (_label, options, expected) => {
    expect(codes(fixtureRoot(options))).toEqual(expected);
  });
});

describe("incident review authored coverage shapes", () => {
  const disclosure = (incidentKey: string, extra: Record<string, unknown> = {}): unknown => ({
    incidentKey, class: "verifier-compromise", surface: "dvn-set", occurredAt: "2026-04-18",
    exposureStartSec: 1000, exposureEndSec: 2000, affectedRoutes: [], sourceUrls: ["https://example.com/status"], exemptions: [], ...extra,
  });
  const provider = (overrides: Record<string, unknown> = {}): unknown => ({
    reviewId: "review-provider",
    scope: { kind: "provider", providerKey: "hyperlane", surface: "ism-validator-set", coveredRoutes: [{ assetId: ASSET, routeId: ROUTE }] },
    reviewedAt: "2026-10-22", windowStartSec: 1000, windowEndSec: 9000, providerIncidents: [], ...overrides,
  });

  it("rejects invalid deployment exemptions and review windows shifted past creation", () => {
    for (const [exposureEndSec, creationTimestampSec, windowStartSec] of [[2000, 1500, 1000], [null, 2500, 1000], [2000, 2500, 3000]] as const) {
      const incident = disclosure("kelpdao-dvn", {
        exposureEndSec,
        exemptions: [{ assetId: ASSET, routeId: ROUTE, kind: "deployed-after-exposure", creationTxHash: `0x${"a".repeat(64)}`, creationBlock: 100, creationTimestampSec }],
      });
      expect(checkIncidentReviewKeys(fixtureRoot({ reviews: [provider({ windowStartSec, providerIncidents: [incident] })] })).findings.length).toBeGreaterThan(0);
    }
  });

  it.each<[string, unknown[], string[] | ReturnType<typeof expect.arrayContaining>]>([
    ["missing providerIncidents", [provider({ providerIncidents: undefined })], ["provider-incidents-missing"]],
    ["provider window hiding exposure covered by issuer witness", [provider({ windowStartSec: 3000, providerIncidents: [disclosure("kelpdao-dvn")] }), issuerReview({}, { windowStartSec: 1000, windowEndSec: 9000 })], expect.arrayContaining(["provider-exposure-unexempted"])],
    ["narrowed coveredControls on issuer row", [issuerReview({ coveredControls: ["alpha-owner"] })], expect.arrayContaining(["coverage-field-removed", "review-schema"])],
  ])("rejects %s", (_label, reviews, expected) => {
    expect(codes(fixtureRoot({ reviews }))).toEqual(expected);
  });

  it("rejects the removed lane screening reference shape", () => {
    const report = checkIncidentReviewKeys(fixtureRoot({ reviews: [provider({ laneScreeningRefs: [{ assetId: ASSET, routeId: ROUTE, certificateId: "lane-cert" }] })] }));
    expect(report.findings.map((f) => f.code)).toEqual(["coverage-field-removed"]);
    expect(report.findings[0]!.detail).toContain("laneScreeningRefs");
  });

  it("fails a renewal that drops an incident another review of the provider discloses", () => {
    const report = checkIncidentReviewKeys(fixtureRoot({
      reviews: [provider({ reviewId: "review-provider-old", providerIncidents: [disclosure("kelpdao-dvn")] }), provider({ reviewId: "review-provider-new", providerIncidents: [] })],
    }));
    expect(report.findings.map((f) => f.code)).toEqual(["provider-exposure-unexempted", "provider-incident-omitted"]);
    expect(report.findings[1]).toMatchObject({ reviewId: "review-provider-new" });
  });
});

describe("incident review key CLI", () => {
  it("passes on a clean fixture and prints the census line", () => {
    const stdout = { write: vi.fn(() => true) };
    const stderr = { write: vi.fn(() => true) };
    expect(runIncidentReviewKeyCheck([], fixtureRoot(), stdout, stderr)).toBe(0);
    expect(stdout.write).toHaveBeenCalledWith("incident-review keys: 7 reviews (6 live, 1 retired, 0 live digests) — 0 finding(s)\n");
    expect(stderr.write).not.toHaveBeenCalled();
  });

  it("fails with findings and rejects unknown arguments", () => {
    const dir = fixtureRoot({ reviews: [makeReview("review-lane", { kind: "control", routeId: ROUTE, controlId: "*" }, { assetId: "beta-fixture" })] });
    const stdout = { write: vi.fn<(line: string) => unknown>() };
    const stderr = { write: vi.fn<(line: string) => unknown>() };
    expect(runIncidentReviewKeyCheck([], dir, stdout, stderr)).toBe(1);
    expect(stdout.write.mock.calls.map(([line]) => String(line)).join("")).toContain("[unknown-asset]");
    expect(runIncidentReviewKeyCheck(["--strict"], dir, stdout, stderr)).toBe(2);
    expect(stderr.write).toHaveBeenCalledWith("Unknown argument: --strict\n");
  });

  it("reports a broken registry as a check failure instead of a traceback", () => {
    const dir = fixtureRoot();
    writeJson(dir, `${INCIDENT_REVIEWS_DIR}/global.json`, { schemaVersion: 1 });
    const stdout = { write: vi.fn(() => true) };
    const stderr = { write: vi.fn(() => true) };
    expect(runIncidentReviewKeyCheck([], dir, stdout, stderr)).toBe(1);
    expect(stderr.write).toHaveBeenCalledWith(expect.stringContaining("has no negativeReviews array"));
  });
});

it("plans an idempotent scoped replacement and rejects duplicate keys or stale evidence", () => {
  const root = fixtureRoot();
  const name = "evidence-gap-classifications";
  writeJson(root, name + "/global.json", emptyShard(name));
  const reviewedAt = "2026-01-01T00:00:00Z";
  const scope = { pillar: "exit", componentKey: "fee", factorKey: null, exposureId: null,
    requiredDatum: "fee", routeKey: "dex:dex-liquidity-100:route" };
  const source = { url: "https://example.org/", observedAt: reviewedAt, datumAsOf: null,
    location: "Terms", excerpt: "Fee", assertion: "Published" };
  const entry = { assetId: ASSET, scope, reviewedAt, reviewer: "reviewer", cause: "B",
    assertion: "required-data-public", sources: [source] };
  const [file] = planEvidenceUpsert("entries", entry, root).writes;
  expect(existsSync(file!.path)).toBe(false);
  writeFileSync(file!.path, file!.contents);
  expect(planEvidenceUpsert("entries", entry, root).writes).toEqual([]);
  const renewal = { ...entry, scope: { ...scope, routeKey: "dex:dex-liquidity-200:route" },
    sources: [{ ...source, excerpt: "Updated fee" }] };
  const plan = planEvidenceUpsert("entries", renewal, root);
  expect(plan.action).toBe("replace");
  const shard = JSON.parse(plan.writes[0]!.contents);
  expect(shard.entries).toHaveLength(1);
  expect(shard.sourceObservations).toHaveLength(1);
  expect(shard.sourceObservations[0].id).not.toEqual(JSON.parse(file!.contents).sourceObservations[0].id);
  const shards = loadShards(name, root);
  shards.set(ASSET, shard);
  shard.entries.push({ ...shard.entries[0], id: "gap:duplicate-scope" });
  expect(() => compileRegistry(name, shards)).toThrow(/Duplicate or contradictory classification scope/);
  shard.entries.pop();
  shard.entries.push({ ...shard.entries[0] });
  expect(() => compileRegistry(name, shards)).toThrow(/Duplicate evidence-gap-classifications\.entries id/);
  shard.entries.pop();
  shard.entries[0] = { ...shard.entries[0], _order: 0 };
  expect(() => compileRegistry(name, shards)).toThrow(/Synthetic _order is retired/);
  delete shard.entries[0]._order;
  shard.sourceObservations[0] = { ...shard.sourceObservations[0], value: { ...source, location: "Different" } };
  expect(() => compileRegistry(name, shards)).toThrow(/Stale observation/);
});
