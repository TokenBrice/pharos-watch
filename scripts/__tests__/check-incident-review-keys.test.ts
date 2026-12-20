import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkIncidentReviewKeys,
  INCIDENT_REVIEWS_PATH,
  runIncidentReviewKeyCheck,
} from "../ci/check-incident-review-keys";

import { compileRegistry, emptyShard, loadShards } from "../build-data/build-safety-score-v9-sharded-registries";
import { planEvidenceUpsert } from "../maintenance/v9-evidence-upsert";

const ASSET = "alpha-fixture";
const ROUTE = "ethereum:0x1111111111111111111111111111111111111111";
const MINT_KEY = `mint-meta:${ASSET}:0123456789abcdef0123`;

interface FixtureOptions {
  reviews?: unknown[];
  rows?: unknown[];
  coin?: unknown;
  risk?: unknown;
  mint?: unknown;
}

const cleanups: string[] = [];

afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function writeJson(dir: string, path: string, value: unknown): void {
  const absolute = join(dir, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(value, null, 2)}\n`);
}

const makeReview = (reviewId: string, scope: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  reviewId, assetId: ASSET, scope, reviewedAt: "2026-10-22", windowEndSec: 1000, ...extra,
});
const laneReview = (id = "review-lane", windowEndSec = 1000) => makeReview(id, { kind: "control", routeId: ROUTE, controlId: "*" }, { windowEndSec });
const aggregateReview = (id = "review-aggregate") => makeReview(id, { kind: "control", routeId: ROUTE, controlIds: ["alpha-guard", "alpha-owner"] }, { windowEndSec: 2000 });
const singleReview = (id = "review-single") => makeReview(id, { kind: "control", routeId: ROUTE, controlId: "alpha-owner" }, { windowEndSec: 3000 });
const mintReview = (id = "review-mint") => makeReview(id, { kind: "control", controlKey: MINT_KEY }, { windowEndSec: 4000 });
const deploymentReview = (id = "review-deploy") => makeReview(id, { kind: "deployment", deploymentKey: ROUTE, controlKinds: ["bridge"] }, { windowEndSec: 5000 });
const deploymentMintReview = (id = "review-mint-deploy") => makeReview(id, { kind: "control", routeId: ROUTE, controlId: "Alpha route owner" }, { windowEndSec: 1100 });
const retiredReview = (id = "review-retired") => makeReview(id, { kind: "control", controlKey: `bridge-meta:${ASSET}:deadbeefdeadbeefdead` }, {
  reviewedAt: "2026-10-11", windowEndSec: 6000,
  retired: { reviewedAt: "2026-10-29", reviewer: "fixture reviewer", reason: "orphan digest adjudicated as retired" },
});
const issuerReview = (scopeExtra: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  makeReview("review-issuer", { kind: "issuer-surface", coveredRoutes: [ROUTE], ...scopeExtra }, { windowEndSec: 8000, ...extra });

function migrationRow(reviewId: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    reviewId, assetId: ASSET, legacyControlKey: null, resolution: "lane",
    authored: { assetId: ASSET, routeId: ROUTE, controlId: "*" },
    applied: "authored", digestMatch: true, stableReviewId: `bridge:${ASSET}:${ROUTE}:lane:1000`,
    ...overrides,
  };
}

function fixtureRoot(options: FixtureOptions = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "incident-review-keys-"));
  cleanups.push(dir);
  const reviews = options.reviews ?? [laneReview(), aggregateReview(), singleReview(), deploymentMintReview(), mintReview(), deploymentReview(), retiredReview()];
  const rows = options.rows ?? [
    migrationRow("review-lane"),
    migrationRow("review-aggregate", { authored: { assetId: ASSET, routeId: ROUTE, controlIds: ["alpha-guard", "alpha-owner"] }, stableReviewId: `bridge:${ASSET}:${ROUTE}:lane:2000` }),
    migrationRow("review-single", { resolution: "control", authored: { assetId: ASSET, routeId: ROUTE, controlId: "alpha-owner" }, stableReviewId: `bridge:${ASSET}:${ROUTE}:alpha-owner:3000` }),
    migrationRow("review-mint-deploy", { legacyControlKey: `mint-meta:${ASSET}:fedcba9876543210fedc`, resolution: "mint-control", authored: { assetId: ASSET, routeId: ROUTE, controlId: "Alpha route owner" }, stableReviewId: `mint:${ASSET}:alpha-route-owner:1100` }),
    migrationRow("review-mint", { legacyControlKey: MINT_KEY, resolution: "mint-control", authored: { assetId: ASSET, controlId: "Alpha mint owner" }, applied: "legacy-blocked", stableReviewId: `mint:${ASSET}:alpha-mint-owner:4000` }),
    migrationRow("review-deploy", { resolution: "deployment", authored: { assetId: ASSET }, applied: "unchanged", stableReviewId: "review-deploy" }),
    migrationRow("review-retired", { legacyControlKey: `bridge-meta:${ASSET}:deadbeefdeadbeefdead`, resolution: "retired", authored: null, applied: "retired", digestMatch: false, stableReviewId: "review-retired", reason: "orphan digest adjudicated as retired" }),
  ];
  writeJson(dir, "shared/data/stablecoins/coins/alpha-fixture.json", options.coin ?? { id: ASSET, contracts: [{ chain: "ethereum", address: "0x1111111111111111111111111111111111111111" }] });
  writeJson(dir, "shared/data/stablecoins/domains/risk-review/alpha-fixture.json", options.risk ?? { id: ASSET, bridgeRouteRisk: { routes: [{ id: ROUTE }], controls: [{ id: "alpha-guard", routeRefs: [ROUTE] }, { id: "alpha-owner", routeRefs: [ROUTE] }] } });
  writeJson(dir, "shared/data/stablecoins/domains/mint-authority/alpha-fixture.json", options.mint ?? { id: ASSET, mintAuthority: { controls: [{ label: "Alpha mint owner" }, { label: "Alpha route owner", deploymentRefs: [ROUTE] }] } });
  writeJson(dir, INCIDENT_REVIEWS_PATH, { schemaVersion: 1, incidents: [], negativeReviews: reviews, sourceObservations: [], searchedSurfaceObservations: [] });
  writeJson(dir, "shared/data/safety-score-v9/incident-review-key-migration-v1.generated.json", { schemaVersion: 2, generatedFrom: {}, counts: {}, rows });
  return dir;
}

const codes = (dir: string): string[] => checkIncidentReviewKeys(dir).findings.map((f) => f.code);

describe("incident review keys pass on migrated rows", () => {
  it("accepts lane, aggregate, single-control, legacy mint, deployment and retired identities", () => {
    const report = checkIncidentReviewKeys(fixtureRoot());
    expect(report.findings).toEqual([]);
    expect(report).toMatchObject({ reviews: 7, live: 6, retired: 1, legacyDigestHeld: 1 });
  });

  it("accepts provider and issuer-surface rows without migration rows and validates covered lanes", () => {
    const dir = fixtureRoot({
      reviews: [
        { reviewId: "review-provider", scope: { kind: "provider", providerKey: "layerzero", surface: "dvn-set", coveredRoutes: [{ assetId: ASSET, routeId: ROUTE }] }, reviewedAt: "2026-10-22", windowStartSec: 1000, windowEndSec: 7000, providerIncidents: [] },
        issuerReview(),
      ],
      rows: [],
    });
    expect(checkIncidentReviewKeys(dir).findings).toEqual([]);
  });
});

describe("incident review keys reject invalid identities, retirements, and stable ids", () => {
  const BAD_ROUTE = "base:0x2222222222222222222222222222222222222222";
  const mintRow = (extra: Record<string, unknown>) => migrationRow("review-mint", { legacyControlKey: MINT_KEY, resolution: "mint-control", authored: { assetId: ASSET, controlId: "Alpha mint owner" }, stableReviewId: `mint:${ASSET}:alpha-mint-owner:4000`, ...extra });

  it.each<[string, FixtureOptions, string[] | ReturnType<typeof expect.arrayContaining>]>([
    ["uncompiled lane route", { reviews: [makeReview("review-lane", { kind: "control", routeId: BAD_ROUTE, controlId: "*" })], rows: [migrationRow("review-lane", { authored: { assetId: ASSET, routeId: BAD_ROUTE, controlId: "*" } })] }, ["orphan-key"]],
    ["aggregate naming non-contributor control", { reviews: [makeReview("review-aggregate", { kind: "control", routeId: ROUTE, controlIds: ["alpha-owner", "ghost-control"] }, { windowEndSec: 2000 })], rows: [migrationRow("review-aggregate", { authored: { assetId: ASSET, routeId: ROUTE, controlIds: ["alpha-owner", "ghost-control"] }, stableReviewId: `bridge:${ASSET}:${ROUTE}:lane:2000` })] }, ["orphan-key"]],
    ["exact control not compiled on route", { reviews: [makeReview("review-single", { kind: "control", routeId: ROUTE, controlId: "ghost-control" }, { windowEndSec: 3000 })], rows: [migrationRow("review-single", { resolution: "control", authored: { assetId: ASSET, routeId: ROUTE, controlId: "ghost-control" }, stableReviewId: `bridge:${ASSET}:${ROUTE}:ghost-control:3000` })] }, ["orphan-key"]],
    ["live bridge digest migration should have authored", { reviews: [makeReview("review-lane", { kind: "control", controlKey: `bridge-meta:${ASSET}:aaaaaaaaaaaaaaaaaaaa` })], rows: [migrationRow("review-lane", { legacyControlKey: `bridge-meta:${ASSET}:aaaaaaaaaaaaaaaaaaaa` })] }, ["migration-state", "digest-key"]],
    ["legacy digest absent from migration artefact", { reviews: [mintReview()], rows: [] }, ["digest-key"]],
    ["held mint digest without compiled mint control", { reviews: [mintReview()], rows: [mintRow({ applied: "legacy-blocked", digestMatch: false })] }, ["digest-key-orphan"]],
    ["review asset with no compiled metadata", { reviews: [makeReview("review-lane", { kind: "control", routeId: ROUTE, controlId: "*" }, { assetId: "beta-fixture" })], rows: [migrationRow("review-lane", { assetId: "beta-fixture", authored: { assetId: "beta-fixture", routeId: ROUTE, controlId: "*" } })] }, expect.arrayContaining(["unknown-asset", "orphan-key"])],
    ["deployment-split mint control unbound to route", { reviews: [deploymentMintReview()], rows: [migrationRow("review-mint-deploy", { resolution: "mint-control", authored: { assetId: ASSET, routeId: ROUTE, controlId: "Alpha route owner" }, stableReviewId: `mint:${ASSET}:alpha-route-owner:1100` })], mint: { id: ASSET, mintAuthority: { controls: [{ label: "Alpha route owner", deploymentRefs: ["base:0x4444444444444444444444444444444444444444"] }] } } }, ["orphan-key"]],
    ["deployment-split mint stable id with bridge prefix", { reviews: [deploymentMintReview()], rows: [migrationRow("review-mint-deploy", { resolution: "mint-control", authored: { assetId: ASSET, routeId: ROUTE, controlId: "Alpha route owner" }, stableReviewId: `bridge:${ASSET}:${ROUTE}:alpha-route-owner:1100` })] }, ["stable-id"]],
    ["retired review whose migration row is not retired", { reviews: [retiredReview()], rows: [migrationRow("review-retired", { applied: "authored", resolution: "lane" })] }, expect.arrayContaining(["migration-state", "stable-id"])],
    ["retirement whose migration row carries blank reason", { reviews: [retiredReview()], rows: [migrationRow("review-retired", { legacyControlKey: `bridge-meta:${ASSET}:deadbeefdeadbeefdead`, resolution: "retired", authored: null, applied: "retired", digestMatch: false, stableReviewId: "review-retired", reason: "  " })] }, ["retired-reason"]],
    ["retirement missing machine reason at schema boundary", { reviews: [{ ...(retiredReview() as Record<string, unknown>), retired: { reviewedAt: "2026-10-29", reviewer: "fixture reviewer" } }], rows: [] }, ["review-schema"]],
    ["live digest row artefact records as authored", { reviews: [mintReview()], rows: [mintRow({ applied: "authored" })] }, ["migration-state"]],
    ["stored authored identity differing from migration artefact", { reviews: [singleReview()], rows: [migrationRow("review-single", { resolution: "control", authored: { assetId: ASSET, routeId: ROUTE, controlId: "alpha-guard" }, stableReviewId: `bridge:${ASSET}:${ROUTE}:alpha-guard:3000` })] }, ["migration-identity"]],
    ["extra migration row for nonexistent review", { reviews: [laneReview()], rows: [migrationRow("review-lane"), migrationRow("review-ghost")] }, ["migration-row-extra"]],
    ["stable id without bridge prefix", { reviews: [laneReview()], rows: [migrationRow("review-lane", { stableReviewId: `lane:${ASSET}:${ROUTE}:lane:1000` })] }, ["stable-id"]],
    ["stable id not ending at review window", { reviews: [laneReview()], rows: [migrationRow("review-lane", { stableReviewId: `bridge:${ASSET}:${ROUTE}:lane:999` })] }, ["stable-id"]],
    ["duplicate stable ids across reviewIds", { reviews: [laneReview("review-lane-one"), laneReview("review-lane-two")], rows: [migrationRow("review-lane-one"), migrationRow("review-lane-two")] }, ["stable-id-duplicate"]],
    ["duplicate reviewIds", { reviews: [laneReview(), laneReview()], rows: [migrationRow("review-lane")] }, ["review-id-duplicate", "stable-id-duplicate"]],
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
      expect(checkIncidentReviewKeys(fixtureRoot({ reviews: [provider({ windowStartSec, providerIncidents: [incident] })], rows: [] })).findings.length).toBeGreaterThan(0);
    }
  });

  it.each<[string, unknown[], string[] | ReturnType<typeof expect.arrayContaining>]>([
    ["missing providerIncidents", [provider({ providerIncidents: undefined })], ["provider-incidents-missing"]],
    ["provider window hiding exposure covered by issuer witness", [provider({ windowStartSec: 3000, providerIncidents: [disclosure("kelpdao-dvn")] }), issuerReview({}, { windowStartSec: 1000, windowEndSec: 9000 })], expect.arrayContaining(["provider-exposure-unexempted"])],
    ["narrowed coveredControls on issuer row", [issuerReview({ coveredControls: ["alpha-owner"] })], expect.arrayContaining(["coverage-field-removed", "review-schema"])],
  ])("rejects %s", (_label, reviews, expected) => {
    expect(codes(fixtureRoot({ reviews, rows: [] }))).toEqual(expected);
  });

  it("rejects the removed lane screening reference shape", () => {
    const report = checkIncidentReviewKeys(fixtureRoot({ reviews: [provider({ laneScreeningRefs: [{ assetId: ASSET, routeId: ROUTE, certificateId: "lane-cert" }] })], rows: [] }));
    expect(report.findings.map((f) => f.code)).toEqual(["coverage-field-removed"]);
    expect(report.findings[0]!.detail).toContain("laneScreeningRefs");
  });

  it("fails a renewal that drops an incident another review of the provider discloses", () => {
    const report = checkIncidentReviewKeys(fixtureRoot({
      reviews: [provider({ reviewId: "review-provider-old", providerIncidents: [disclosure("kelpdao-dvn")] }), provider({ reviewId: "review-provider-new", providerIncidents: [] })],
      rows: [],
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
    expect(stdout.write).toHaveBeenCalledWith("incident-review keys: 7 reviews (6 live, 1 retired, 1 legacy digest held) — 0 finding(s)\n");
    expect(stderr.write).not.toHaveBeenCalled();
  });

  it("fails with findings and rejects unknown arguments", () => {
    const dir = fixtureRoot({ reviews: [makeReview("review-lane", { kind: "control", routeId: ROUTE, controlId: "*" }, { assetId: "beta-fixture" })], rows: [] });
    const stdout = { write: vi.fn<(line: string) => unknown>() };
    const stderr = { write: vi.fn<(line: string) => unknown>() };
    expect(runIncidentReviewKeyCheck([], dir, stdout, stderr)).toBe(1);
    expect(stdout.write.mock.calls.map(([line]) => String(line)).join("")).toContain("[unknown-asset]");
    expect(runIncidentReviewKeyCheck(["--strict"], dir, stdout, stderr)).toBe(2);
    expect(stderr.write).toHaveBeenCalledWith("Unknown argument: --strict\n");
  });

  it("reports a broken registry as a check failure instead of a traceback", () => {
    const dir = fixtureRoot();
    writeJson(dir, INCIDENT_REVIEWS_PATH, { schemaVersion: 1 });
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
  shard.entries.push({ ...shard.entries[0], _order: 2 });
  expect(() => compileRegistry(name, shards)).toThrow(/Duplicate classification/);
  shard.entries.pop();
  shard.sourceObservations[0].value = { ...source, location: "Different" };
  expect(() => compileRegistry(name, shards)).toThrow(/Stale observation/);
});
