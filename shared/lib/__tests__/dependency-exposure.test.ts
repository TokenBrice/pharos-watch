import { describe, expect, it } from "vitest";
import { buildDirectHubExposures, edgeShare, exposureFootprint, lookThroughShares, mappedDependentSupply, v9DependencyEdgeScoreKnown, type ExposureOptions, type SupplyOf } from "../dependency-exposure";
import type { ReportCardsV9DependencyEdge } from "../../types/report-cards-v9";
import { readGzipJsonFixture } from "./gzip-fixture.test-support";

const snapshot = readGzipJsonFixture<{
  asOfSec: number;
  edges: ReportCardsV9DependencyEdge[];
  supplyUsdById: Record<string, number | null>;
}>(new URL("../../test-utils/fixtures/dependency-graph-2026-09-29.json.gz", import.meta.url));

const opts: ExposureOptions = {
  sharedBooks: { bookIdOf: () => null, measuredHoldingUsd: () => null },
  familyOf: id => id === "wrapper" ? "parent" : id,
  wrapperFormOf: id => id === "vault" ? "vault-claim" : "pass-through",
};
const edge = (from: string, to: string, kind: "serial" | "basket", weight: number | null): ReportCardsV9DependencyEdge => ({ from, to, kind, weight, materiality: kind === "serial" ? "serial" : "basket-weighted", upstreamScore: 80 });
const supply: SupplyOf = id => id === "missing" ? null : { usd: 100, asOf: null, basis: "market-cap-proxy" };

describe("direct dependency exposure", () => {
  it("ranks the captured full graph by USD rather than clone-family counts", () => {
    const edges = snapshot.edges;
    const mcaps = new Map<string, number | null>(Object.entries(snapshot.supplyUsdById));
    const supplyOf: SupplyOf = id => { const usd = mcaps.get(id); return usd == null ? null : { usd, asOf: snapshot.asOfSec, basis: "market-cap-proxy" }; };
    const hubs = buildDirectHubExposures(edges, supplyOf, opts);
    expect(hubs[0].hubId).toBe("usds-sky");
    expect(hubs[0].direct.knownUsd).toBeCloseTo(4_795_333_141.296759, 2);
    expect(hubs[1].hubId).toBe("usdc-circle");
    expect(hubs[1].direct.knownUsd).toBeCloseTo(2_601_092_165.060186, 2);
    expect(hubs[0].topDependent?.shareOfHubExposure).toBeCloseTo(0.95916, 4);
    expect(hubs.slice(0, 6).map(hub => hub.hubId)).not.toContain("eurc-circle");
    expect(hubs.slice(0, 6).map(hub => hub.hubId)).not.toContain("europ-schuman");
    const gross = mappedDependentSupply(edges, supplyOf, opts);
    expect(gross.knownUsd).toBeCloseTo(13_978_503_982.307657, 2);
    expect(gross.overlapUsd).toBeCloseTo(1_087_888_787.0975633, 2);
  });

  it("counts multiple serial parents once and separates own-family wrapper and vault claims", () => {
    const edges = [edge("parent", "wrapper", "serial", null), edge("other", "wrapper", "serial", null), edge("parent", "vault", "serial", null)];
    const total = mappedDependentSupply(edges, supply, opts);
    expect(total.knownUsd).toBe(200);
    expect(total.passThroughUsd).toBe(100);
    expect(total.vaultClaimUsd).toBe(100);
    const parent = buildDirectHubExposures(edges, supply, opts).find(hub => hub.hubId === "parent")!;
    expect(parent.ownFamilyUsd).toBe(100);
    expect(parent.vaultClaimUsd).toBe(100);
    expect(parent.dependentCount).toBe(2);
  });

  it("excludes unknown supply and unknown shares without losing dependents", () => {
    const edges = [edge("parent", "missing", "serial", null), edge("parent", "unknown-share", "basket", null), edge("parent", "zero", "basket", 0)];
    const hub = buildDirectHubExposures(edges, supply, opts)[0];
    expect(hub.dependentCount).toBe(3);
    expect(hub.direct.excludedSupplyUnknownIds).toEqual(["missing"]);
    expect(hub.direct.unknownShareEdgeCount).toBe(1);
    expect(hub.direct.knownUsd).toBe(0);
    expect(hub.direct.complete).toBe(false);
    expect(mappedDependentSupply(edges, supply, opts).excludedSupplyUnknownIds).toEqual(["missing"]);
  });

  it("treats an observed zero supply as available rather than excluded", () => {
    const total = mappedDependentSupply([edge("parent", "child", "serial", null)], () => ({ usd: 0, asOf: null, basis: "market-cap-proxy" }), opts);
    expect(total.knownUsd).toBe(0);
    expect(total.excludedSupplyUnknownIds).toEqual([]);
    expect(total.complete).toBe(true);
  });

  it("flags excess basket shares without publishing a silently clamped statistic", () => {
    const edges = [edge("a", "dependent", "basket", 0.8), edge("b", "dependent", "basket", 0.4)];
    const total = mappedDependentSupply(edges, supply, opts);
    expect(total.integrityFlag).toBe(true);
    expect(total.complete).toBe(false);
    expect(total.knownUsd).toBeCloseTo(120);
    expect(buildDirectHubExposures(edges, supply, opts).every(hub => hub.direct.integrityFlag)).toBe(true);
    expect(mappedDependentSupply([edge("a", "dependent", "basket", 1.0000005)], supply, opts).integrityFlag).toBe(false);
  });

  it("retains a known basket share when the upstream is unrateable", () => {
    const blocked = { ...edge("parent", "dependent", "basket", 0.4), materiality: "basket-bounded-unknown" as const, upstreamScore: null };
    expect(edgeShare(blocked)).toBe(0.4);
    expect(v9DependencyEdgeScoreKnown(blocked)).toBe(false);
    expect(buildDirectHubExposures([blocked], supply, opts)[0].direct.knownUsd).toBe(40);
  });

  it("counts only the upstream mapped fraction as repeated-layer exposure", () => {
    const edges = [edge("root", "parent", "basket", 0.1), edge("parent", "wrapper", "serial", null)];
    expect(mappedDependentSupply(edges, supply, opts).knownUsd).toBe(110);
    expect(mappedDependentSupply(edges, supply, opts).overlapUsd).toBe(10);
  });

  it("counts each measured shared-book holding once per upstream in both totals", () => {
    const edges = [
      edge("usdc", "dai", "basket", 0.4), edge("usdc", "usds", "basket", 0.4),
      edge("other", "dai", "basket", 0.2), edge("other", "usds", "basket", 0.2),
    ];
    const sharedOpts: ExposureOptions = { ...opts, sharedBooks: {
      bookIdOf: id => id === "dai" || id === "usds" ? "sky" : null,
      measuredHoldingUsd: (_book, upstream) => upstream === "usdc" ? 50 : 20,
    } };
    const total = mappedDependentSupply(edges, supply, sharedOpts);
    expect(total.knownUsd).toBe(70);
    expect(total.complete).toBe(true);
    const hubs = buildDirectHubExposures(edges, supply, sharedOpts);
    expect(hubs.find(hub => hub.hubId === "usdc")?.direct.knownUsd).toBe(50);
    expect(hubs.find(hub => hub.hubId === "other")?.direct.knownUsd).toBe(20);
    expect(hubs[0].dependentCount).toBe(2);
  });

  it("falls back to weight times member supply when a book holding is not published", () => {
    const edges = [edge("usdc", "dai", "basket", 0.4), edge("usdc", "usds", "basket", 0.4)];
    const sharedOpts: ExposureOptions = { ...opts, sharedBooks: {
      bookIdOf: () => "sky", measuredHoldingUsd: () => null,
    } };
    const supplyOf: SupplyOf = id => ({ usd: id === "dai" ? 100 : 200, asOf: null, basis: "market-cap-proxy" });
    expect(mappedDependentSupply(edges, supplyOf, sharedOpts).knownUsd).toBe(120);
    expect(buildDirectHubExposures(edges, supplyOf, sharedOpts)[0].direct.knownUsd).toBe(120);
  });
});

describe("look-through dependency exposure", () => {
  it("distinguishes an observed zero from an incomplete footprint with no known supply", () => {
    const edges = [edge("root", "missing", "serial", null), edge("root", "observed", "serial", null)];
    const unavailable = exposureFootprint(["root"], edges, () => null, opts);
    expect(unavailable.direct).toMatchObject({ complete: false, hasKnownUsd: false });
    expect(unavailable.indirect).toMatchObject({ complete: true, hasKnownUsd: false, overlapUpperBoundUsd: null });

    const withZero = exposureFootprint(["root"], edges, id => id === "observed"
      ? { usd: 0, asOf: null, basis: "market-cap-proxy" }
      : null, opts);
    expect(withZero.direct).toMatchObject({ complete: false, hasKnownUsd: true, knownUsd: 0 });
    expect(withZero.indirect).toMatchObject({ complete: true, hasKnownUsd: true, overlapUpperBoundUsd: 0 });
  });

  it("retains an observed indirect zero when the direct supply is unavailable", () => {
    const edges = [edge("root", "bridge", "serial", null), edge("bridge", "observed", "serial", null)];
    const result = exposureFootprint(["root"], edges, id => id === "observed"
      ? { usd: 0, asOf: null, basis: "publication-circulating" }
      : null, opts);
    expect(result.direct).toMatchObject({ complete: false, hasKnownUsd: false });
    expect(result.indirect).toMatchObject({ complete: true, hasKnownUsd: true, knownUsd: 0, overlapUpperBoundUsd: 0 });
  });

  const capturedEdges = snapshot.edges;
  const capturedSupply: SupplyOf = id => {
    const usd = snapshot.supplyUsdById[id];
    return usd == null ? null : { usd, asOf: snapshot.asOfSec, basis: "market-cap-proxy" };
  };

  it("looks through the captured Yuzu basket and passes Spark's worst serial parent once", () => {
    expect(lookThroughShares(["usde-ethena"], capturedEdges).get("syzusd-yuzu")?.share).toBeCloseTo(0.52906, 5);
    const spark = [edge("usdc-circle", "susdc-spark", "serial", null), edge("usds-sky", "susdc-spark", "serial", null)];
    for (const roots of [["usdc-circle"], ["usds-sky"], ["usdc-circle", "usds-sky"]]) {
      expect(lookThroughShares(roots, spark).get("susdc-spark")).toEqual({ share: 1, minHop: 1, integrityFlag: false });
      expect(exposureFootprint(roots, spark, supply, opts).direct.knownUsd).toBe(100);
    }
  });

  it("keeps excess shares visible and marks the totals incomplete", () => {
    const edges = [edge("root", "coin", "basket", 0.7), edge("other", "coin", "basket", 0.6)];
    const share = lookThroughShares(["root", "other"], edges).get("coin")!;
    expect(share.share).toBeCloseTo(1.3);
    expect(share.minHop).toBe(1);
    expect(share.integrityFlag).toBe(true);
    const result = exposureFootprint(["root", "other"], edges, supply, opts);
    expect(result.direct.knownUsd).toBeCloseTo(130);
    expect(result.direct.integrityFlag).toBe(true);
    expect(result.direct.complete).toBe(false);
  });

  it("counts a diamond once and bounds paths without changing full-graph totals", () => {
    const edges = [edge("root", "a", "serial", null), edge("root", "b", "serial", null),
      edge("a", "coin", "basket", 0.4), edge("b", "coin", "basket", 0.2)];
    const result = exposureFootprint(["root"], edges, supply, opts);
    expect(result.reached).toBe(3);
    expect(result.direct.knownUsd).toBe(200);
    expect(result.indirect.knownUsd).toBeCloseTo(60);
    expect(result.indirect.overlapUsd).toBeCloseTo(60);
    expect(result.rows.find(row => row.id === "coin")?.paths).toEqual([["root", "a", "coin"], ["root", "b", "coin"]]);
    const bounded = exposureFootprint(["root"], edges, supply, { ...opts, topPaths: 1 });
    expect(bounded.direct).toEqual(result.direct);
    expect(bounded.indirect).toEqual(result.indirect);
    expect(bounded.rows.find(row => row.id === "coin")?.paths).toEqual([["root", "a", "coin"]]);
  });

  it("lists unknown supply without treating it as zero and preserves materiality unknowns", () => {
    const blocked = { ...edge("root", "missing", "basket", 0.2), materiality: "basket-bounded-unknown" as const };
    const result = exposureFootprint(["root"], [blocked], supply, opts);
    expect(result.rows).toEqual([{ id: "missing", minHop: 1, share: 0.2, band: "material", exposureUsd: null, scoreUnknown: true, paths: [["root", "missing"]] }]);
    expect(result.direct.excludedSupplyUnknownIds).toEqual(["missing"]);
    expect(result.direct.knownUsd).toBe(0);
    expect(result.direct.complete).toBe(false);
  });

  it("excludes null basket weights from the known sum and flags the dependent", () => {
    const edges = [edge("root", "coin", "basket", null), edge("root", "coin", "basket", 0.02)];
    expect(lookThroughShares(["root"], edges).get("coin")).toEqual({ share: null, minHop: 1, integrityFlag: true });
    const result = exposureFootprint(["root"], edges, supply, opts);
    expect(result.direct.knownUsd).toBe(0);
    expect(result.direct.unknownShareEdgeCount).toBe(1);
    expect(result.rows[0].band).toBe("unknown");
    expect(result.rows[0].exposureUsd).toBeNull();
    const descendant = exposureFootprint(["root"], [...edges, edge("coin", "child", "serial", null)], supply, opts);
    expect(descendant.rows.find(row => row.id === "child")?.share).toBeNull();
    expect(descendant.indirect.complete).toBe(false);
  });

  it.each([
    ["basket", 1, 40, true], ["serial", null, 0, false],
  ] as const)("admits direct basket dollars only when an unknown indirect %s leaves them independent", (indirectKind, bridgeWeight, directUsd, complete) => {
    const edges = [edge("root", "bridge", "basket", bridgeWeight), edge("root", "coin", "basket", 0.4),
      edge("bridge", "coin", indirectKind, null)];
    const supplyOf: SupplyOf = id => id === "bridge" ? { usd: 0, asOf: null, basis: "publication-circulating" } : supply(id);
    const result = exposureFootprint(["root"], edges, supplyOf, opts);
    expect(result.rows.find(row => row.id === "coin")).toMatchObject({ share: null, exposureUsd: null });
    expect(result.direct).toMatchObject({ knownUsd: directUsd, complete });
    expect(result.indirect).toMatchObject({ knownUsd: 0, complete: false });
  });

  it("retains parent integrity on an independent basket subtotal", () => {
    const result = exposureFootprint(["root", "other"], [
      edge("root", "bridge", "basket", 0.7), edge("other", "bridge", "basket", 0.6),
      edge("root", "coin", "basket", null), edge("bridge", "coin", "basket", 0.4),
    ], supply, opts);
    expect(result.rows.find(row => row.id === "coin")).toMatchObject({ share: null, exposureUsd: null });
    expect(result.indirect.knownUsd).toBeCloseTo(52);
    expect(result.indirect).toMatchObject({ hasKnownUsd: true, integrityFlag: true, complete: false });
  });

  it.each([[10, 10], [0, 0], [null, 0]])("bounds fan-out overlap by the upstream's admitted USD (%s)", (parentUsd, overlapUsd) => {
    const edges = [edge("root", "parent", "serial", null), edge("parent", "child", "serial", null),
      edge("parent", "sibling", "serial", null)];
    const supplyOf: SupplyOf = id => id === "parent"
      ? parentUsd === null ? null : { usd: parentUsd, asOf: null, basis: "publication-circulating" }
      : supply(id);
    const result = exposureFootprint(["root"], edges, supplyOf, opts);
    expect(result.direct.hasKnownUsd).toBe(parentUsd !== null);
    expect(result.indirect).toMatchObject({ knownUsd: 200, overlapUsd });
  });

  it.each(["a", "z"])("withholds overlap for tied serial parents when %s has the smaller supply", (small) => {
    const edges = [edge("root", "a", "serial", null), edge("root", "z", "serial", null),
      edge("a", "child", "serial", null), edge("z", "child", "serial", null)];
    const supplyOf: SupplyOf = id => id === small ? { usd: 1, asOf: null, basis: "market-cap-proxy" } : supply(id);
    const result = exposureFootprint(["root"], edges, supplyOf, opts);
    expect(result.direct.knownUsd).toBe(101);
    expect(result.indirect).toMatchObject({
      knownUsd: 100, overlapUsd: 0, overlapUpperBoundUsd: null,
      overlapUnavailableReason: "serial-parent-attribution-ambiguous",
    });
  });

  it("terminates cycles, marks only their shares unknown, and propagates uncertainty", () => {
    const edges = [edge("root", "a", "serial", null), edge("a", "b", "serial", null),
      edge("b", "a", "serial", null), edge("b", "descendant", "serial", null)];
    const shares = lookThroughShares(["root"], edges);
    expect(shares.get("a")).toEqual({ share: null, minHop: 1, integrityFlag: true });
    expect(shares.get("b")).toEqual({ share: null, minHop: 2, integrityFlag: true });
    expect(shares.get("descendant")?.share).toBeNull();
    const result = exposureFootprint(["root"], edges, supply, opts);
    expect(result.bandCounts.unknown).toBe(3);
    expect(result.rows.every(row => row.exposureUsd === null)).toBe(true);
    expect(result.direct.complete).toBe(false);
    expect(result.indirect.complete).toBe(false);
  });

  it("keeps reachable self-loop uncertainty, zero-share branches, and disconnected cycles distinct", () => {
    const edges = [edge("root", "loop", "serial", null), edge("loop", "loop", "serial", null),
      edge("loop", "child", "serial", null), edge("loop", "zero", "basket", 0),
      edge("root", "known", "serial", null), edge("hidden", "hidden", "serial", null)];
    for (const permutation of [edges, [...edges].reverse()]) {
      expect(Object.fromEntries(lookThroughShares(["root"], permutation))).toEqual({
        loop: { share: null, minHop: 1, integrityFlag: true },
        child: { share: null, minHop: 2, integrityFlag: true },
        zero: { share: 0, minHop: 2, integrityFlag: true },
        known: { share: 1, minHop: 1, integrityFlag: false },
      });
    }
    expect(lookThroughShares(["loop"], edges).get("child")?.share).toBeNull();
  });

  it("forms a joint root union without counting sUSDe as a dependent again", () => {
    const single = exposureFootprint(["usde-ethena"], capturedEdges, capturedSupply, opts);
    const joint = exposureFootprint(["usde-ethena", "susde-ethena"], capturedEdges, capturedSupply, opts);
    expect(joint.rows.some(row => row.id === "usde-ethena" || row.id === "susde-ethena")).toBe(false);
    expect(new Set(joint.rows.map(row => row.id)).size).toBe(joint.reached);
    expect(joint.reached).toBe(single.reached - 1);
  });

  it("reconciles the Sky shared holding once, including across hop buckets", () => {
    const edges = [edge("root", "bridge", "serial", null), edge("root", "dai", "basket", 0.4), edge("bridge", "usds", "basket", 0.4)];
    const sharedOpts: ExposureOptions = { ...opts, sharedBooks: {
      bookIdOf: id => id === "dai" || id === "usds" ? "sky" : null,
      measuredHoldingUsd: (_book, upstream) => upstream === "root" || upstream === "bridge" ? 30 : null,
    } };
    const result = exposureFootprint(["root"], edges, supply, sharedOpts);
    expect(result.direct.knownUsd).toBe(130);
    expect(result.indirect.knownUsd).toBe(30);
    expect(result.indirect.overlapUsd).toBe(30);
    const sameUpstream = [edge("root", "dai", "basket", 0.4), edge("root", "usds", "basket", 0.4)];
    expect(exposureFootprint(["root"], sameUpstream, supply, sharedOpts).direct.knownUsd).toBe(30);
    const nested = exposureFootprint(["root"], [...sameUpstream, edge("dai", "wrapper", "serial", null)], supply, sharedOpts);
    expect(nested.indirect).toMatchObject({ knownUsd: 40, overlapUsd: 30, overlapUpperBoundUsd: 30 });
    const siblings = exposureFootprint(["root"], [
      ...sameUpstream, edge("dai", "wrapper-a", "serial", null), edge("usds", "wrapper-b", "serial", null),
    ], supply, sharedOpts);
    expect(siblings.indirect).toMatchObject({ knownUsd: 80, overlapUpperBoundUsd: 30 });
    const unmatched = exposureFootprint(["root"], [...sameUpstream, edge("dai", "wrapper", "basket", null)], supply, sharedOpts);
    expect(unmatched.indirect).toMatchObject({
      overlapUpperBoundUsd: null, overlapUnavailableReason: "shared-book-claims-unmatched",
    });
  });

  it.each([
    [null, "usds", null, "shared-book-claims-unmatched"],
    [0, "usds", 0, undefined],
    [null, "dai", 30, undefined],
  ] as const)("bounds shared-book overlap with USDS supply %s and wrapper parent %s", (memberUsd, parent, overlapUpperBoundUsd, reason) => {
    const sharedOpts: ExposureOptions = { ...opts, sharedBooks: {
      bookIdOf: id => id === "dai" || id === "usds" ? "sky" : null,
      measuredHoldingUsd: (_book, upstream) => upstream === "root" ? 30 : null,
    } };
    const supplyOf: SupplyOf = id => id === "usds"
      ? memberUsd === null ? null : { usd: memberUsd, asOf: null, basis: "market-cap-proxy" }
      : supply(id);
    const result = exposureFootprint(["root"], [
      edge("root", "dai", "basket", 0.4), edge("root", "usds", "basket", 0.4),
      edge(parent, "wrapper", "serial", null),
    ], supplyOf, sharedOpts);
    expect(result.direct.knownUsd).toBe(30);
    expect(result.indirect).toMatchObject({ knownUsd: 40, overlapUpperBoundUsd });
    expect(result.indirect.overlapUnavailableReason).toBe(reason);
  });
});

describe("exposure band boundaries", () => {
  it("uses material, minor, trace and unknown bands without using upstream scores as availability", () => {
    const edges = [edge("root", "material", "basket", 0.1), edge("root", "minor", "basket", 0.01),
      edge("root", "trace", "basket", 0.009), edge("root", "unknown", "basket", null)];
    const result = exposureFootprint(["root"], edges, supply, opts);
    expect(Object.fromEntries(result.rows.map(row => [row.id, row.band]))).toEqual({ material: "material", minor: "minor", trace: "trace", unknown: "unknown" });
    expect(result.bandCounts).toEqual({ material: 1, minor: 1, trace: 1, unknown: 1 });
    expect(result.rows.every(row => !row.scoreUnknown)).toBe(true);
  });
});

describe("exposure uncertainty and reach", () => {
  it("excludes known-zero rows and their zero-share descendants from reach and bands", () => {
    const result = exposureFootprint(["root"], [
      edge("root", "zero", "basket", 0), edge("zero", "child", "serial", null),
      edge("root", "positive", "basket", 0.2),
    ], supply, opts);
    expect(result.rows.map(row => row.id)).toEqual(["positive"]);
    expect(result.reached).toBe(1);
    expect(result.bandCounts).toEqual({ material: 1, minor: 0, trace: 0, unknown: 0 });
    expect(result.direct.knownUsd).toBe(20);
    expect(result.indirect.knownUsd).toBe(0);
  });

  it("does not fabricate zero-weight paths through unknown basket edges", () => {
    const result = exposureFootprint(["root"], [
      edge("root", "unknown", "basket", null), edge("unknown", "child", "serial", null),
    ], supply, opts);
    expect(result.rows.map(row => [row.id, row.share, row.paths])).toEqual([
      ["unknown", null, []], ["child", null, []],
    ]);
  });

  it("derives scoreUnknown from all incoming edge materialities, not reaching shares", () => {
    const result = exposureFootprint(["root"], [
      edge("root", "coin", "basket", 0.2),
      { ...edge("unreached", "coin", "basket", 0.1), materiality: "basket-bounded-unknown" },
    ], supply, opts);
    expect(result.rows[0].share).toBe(0.2);
    expect(result.rows[0].scoreUnknown).toBe(true);
  });

  it("keeps a reached dependent's known share when an outside parent has a null basket weight", () => {
    // "other" is not downstream of the root: its unknown-weight row is
    // quarantined on its own and cannot nullify the root's measured 0.4.
    const edges = [edge("root", "known", "basket", 0.4), edge("other", "known", "basket", null)];

    const rows = lookThroughShares(["root"], edges);
    expect(rows.get("known")).toEqual({ share: 0.4, minHop: 1, integrityFlag: false });

    const result = exposureFootprint(["root"], edges, supply, opts);
    expect(result.rows.find(row => row.id === "known")).toMatchObject({ share: 0.4, band: "material", exposureUsd: 40 });
    expect(result.direct.knownUsd).toBe(40);
    expect(result.direct.unknownShareEdgeCount).toBe(0);
    expect(result.direct.integrityFlag).toBe(false);
    expect(result.direct.complete).toBe(true);
  });

  it("publishes the greater basket term for a serial and excessive-basket dependent", () => {
    // Serial-role dominance is per upstream; basket weights are allowed to sum
    // above 1 and stay visible as an unclamped integrity finding (ADR-34).
    const edges = [
      edge("serial-parent", "dependent", "serial", null),
      edge("basket-parent-a", "dependent", "basket", 0.7),
      edge("basket-parent-b", "dependent", "basket", 0.6),
    ];

    const footprint = exposureFootprint(["serial-parent", "basket-parent-a", "basket-parent-b"], edges, supply, opts);
    expect(footprint.direct.knownUsd).toBeCloseTo(130);
    const total = mappedDependentSupply(edges, supply, opts);
    expect(total.knownUsd).toBeCloseTo(130);
    expect(total.integrityFlag).toBe(true);
    expect(total.complete).toBe(false);

    // Each hub row still publishes its own claim; only the per-dependent total combines them.
    const hubs = buildDirectHubExposures(edges, supply, opts);
    expect(hubs.find(hub => hub.hubId === "serial-parent")!.direct.knownUsd).toBe(100);
    expect(hubs.find(hub => hub.hubId === "basket-parent-a")!.direct.knownUsd).toBe(70);
    expect(hubs.find(hub => hub.hubId === "basket-parent-b")!.direct.knownUsd).toBe(60);
  });
});
