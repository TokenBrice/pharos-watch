import saturn from "../../data/stablecoins/domains/reserves/usdat-saturn.json";
import { describe, expect, it } from "vitest";
import { buildDependencyGraphEdges, diagnoseDependencyGraph, filterDependencyGraphEdgesToLive, orderDependencyGraphNodes } from "../dependency-graph";
import { deriveEffectiveDependencies, deriveEffectiveDependencySet } from "../dependency-derivation";
import type { DependencyWeight } from "../../types/stablecoin-meta-primitives";
import type { StablecoinMeta } from "../../types/stablecoin-meta-schemas";
import { ReserveSliceSchema, type ReserveSlice } from "../../types/reserves";
import { StablecoinReservesResponseSchema } from "../../types/live-reserves";
import { stronglyConnectedComponents } from "../strongly-connected-components";

type DepType = "wrapper" | "mechanism" | "collateral";
const makeMeta = (input: {
  id: string;
  variantOf?: string;
  variantKind?: "savings-passthrough" | "strategy-vault" | "risk-absorption";
  reserves?: StablecoinMeta["reserves"];
  dependencies?: Array<{ id: string; weight: number; type?: DepType }>;
}): StablecoinMeta => input as unknown as StablecoinMeta;

const slice = (name: string, pct: number, over: Partial<ReserveSlice> = {}): ReserveSlice =>
  ({ name, pct, risk: "low", ...over });
const edge = (from: string, to: string, weight: number, type: DepType = "collateral") => ({ from, to, weight, type });
const dep = (id: string, weight: number, type: DepType = "collateral") => ({ id, weight, type });

describe("dependency-graph", () => {
  it("derives only observed USDat collateral with MoonPay as the intermediary", () => {
    const meta = { ...saturn, reserves: saturn.reserves.map(row => ReserveSliceSchema.parse(row)) };
    const [base, usdc] = meta.reserves;
    expect(deriveEffectiveDependencies(meta)).toEqual([]);
    const live = (pct: number) => deriveEffectiveDependencies(meta, { liveReserveSlices: [
      { ...base, pct: 100 - pct }, ...(pct ? [{ ...usdc, pct }] : []),
    ] });
    const pyusd = { ...dep("pyusd-paypal", 1), intermediary: base.intermediary };
    expect(live(0)).toEqual([pyusd]);
    expect(live(2.531427971443842)).toEqual([
      { ...pyusd, weight: expect.closeTo(0.97468572028556, 12) },
      dep("usdc-circle", expect.closeTo(0.02531427971444, 12)),
    ]);
  });

  it("withholds only untyped live identities and names and counts them", () => {
    const snapshot = StablecoinReservesResponseSchema.parse({
      stablecoinId: "dependent", mode: "live", estimated: false,
      reserves: [slice("Untyped", 70, { coinId: "missing" }), slice("Typed", 30, { coinId: "mapped", depType: "collateral" })],
    });
    const result = deriveEffectiveDependencySet(
      makeMeta({ id: "dependent", reserves: [slice("Curated", 100, { coinId: "other", depType: "collateral" })] }),
      { liveReserveSlices: snapshot.reserves, rejectionReasons: [] },
    );
    expect(result).toMatchObject({ mappedLiveReserveWeight: 0.3, coinIdWithoutDepTypeCount: 1 });
    expect(result.dependencies).toEqual([dep("mapped", 0.3)]);
    expect(result.rejectionReasons).toEqual([{ sliceIndex: 0, reason: "coinId-without-depType", upstreamAssetId: "missing" }]);
    expect(deriveEffectiveDependencySet(makeMeta({ id: "dependent" }), { liveReserveSlices: [slice("Untyped", 100, { coinId: "missing" })] }))
      .toMatchObject({ baseSource: "live-unmapped", dependencies: [], coinIdWithoutDepTypeCount: 1 });
  });

  it("inherits a unique reviewed type by native identity without changing live weight", () => {
    const result = deriveEffectiveDependencySet(
      makeMeta({ id: "dependent", reserves: [slice("Reviewed USDC", 100, { sourceKey: "reviewed:old", coinId: "upstream", depType: "collateral" })] }),
      { liveReserveSlices: [slice("Native USDC", 30, { sourceKey: "live:new", coinId: "upstream" })] },
    );
    expect(result).toMatchObject({ rejectionReasons: [], coinIdWithoutDepTypeCount: 0 });
    expect(result.dependencies).toEqual([dep("upstream", 0.3)]);
  });

  it("inherits adapter-declared kinds but never chooses between conflicting reviewed kinds", () => {
    const config: NonNullable<StablecoinMeta["liveReservesConfig"]> = {
      adapter: "single-asset", version: 2, semantics: "single-asset",
      inputs: { primary: { kind: "http-json", url: "https://example.com/reserves" } },
      params: { slices: [{ sourceKey: "fixture:upstream", coinId: "upstream", depType: "mechanism" }] },
    };
    const liveReserveSlices = [slice("Native", 100, { sourceKey: "fixture:upstream", coinId: "upstream" })];
    const ok = deriveEffectiveDependencySet({ ...makeMeta({ id: "dependent" }), liveReservesConfig: config }, { liveReserveSlices });
    expect(ok.dependencies).toEqual([dep("upstream", 1, "mechanism")]);
    expect(ok.coinIdWithoutDepTypeCount).toBe(0);
    const conflict = deriveEffectiveDependencySet({
      ...makeMeta({ id: "dependent", reserves: [slice("Reviewed", 100, { coinId: "upstream", depType: "collateral" })] }),
      liveReservesConfig: config,
    }, { liveReserveSlices });
    expect(conflict).toMatchObject({ dependencies: [], coinIdWithoutDepTypeCount: 1 });
    expect(conflict.rejectionReasons).toEqual([{ sliceIndex: 0, reason: "coinId-without-depType", upstreamAssetId: "upstream" }]);
  });

  const metas = [
    makeMeta({ id: "upstream" }),
    makeMeta({ id: "dependent-a", reserves: [slice("Upstream reserve", 60, { coinId: "upstream", depType: "collateral" }), slice("Other reserve", 40)] }),
    makeMeta({ id: "dependent-b", dependencies: [dep("upstream", 0.5, "wrapper")] }),
  ];

  it("builds canonical dependency edges from reserves and fallback dependencies", () => {
    expect(buildDependencyGraphEdges(metas)).toEqual([edge("upstream", "dependent-a", 0.6), edge("upstream", "dependent-b", 0.5, "wrapper")]);
  });

  it("filters dependency edges to the live set", () => {
    expect(filterDependencyGraphEdgesToLive(buildDependencyGraphEdges(metas), new Set(["upstream", "dependent-a"])))
      .toEqual([edge("upstream", "dependent-a", 0.6)]);
  });

  it("emits a single synthetic wrapper edge for tracked variants", () => {
    expect(buildDependencyGraphEdges([
      makeMeta({ id: "parent" }),
      makeMeta({ id: "child", variantOf: "parent", variantKind: "savings-passthrough", reserves: [slice("Parent reserve", 100, { coinId: "parent", depType: "collateral" })] }),
    ])).toEqual([edge("parent", "child", 1, "wrapper")]);
  });

  it("emits the synthetic wrapper edge even when a strategy-vault child has no parent reserve slice", () => {
    expect(buildDependencyGraphEdges([
      makeMeta({ id: "parent" }),
      makeMeta({ id: "child", variantOf: "parent", variantKind: "strategy-vault", reserves: [slice("Strategy book", 100, { risk: "high" })] }),
    ])).toEqual([edge("parent", "child", 1, "wrapper")]);
  });

  it("prefers linked live reserve slices over curated linked slices", () => {
    const meta = makeMeta({ id: "dependent", reserves: [slice("Curated upstream", 100, { coinId: "curated-upstream", depType: "collateral" })] });
    expect(deriveEffectiveDependencies(meta, {
      liveReserveSlices: [slice("Live upstream", 65, { coinId: "live-upstream", depType: "mechanism" }), slice("T-bills", 35, { risk: "very-low" })],
    })).toEqual([dep("live-upstream", 0.65, "mechanism")]);
  });

  it("keeps unmapped live reserve share as implicit self-backed remainder", () => {
    expect(deriveEffectiveDependencies(
      makeMeta({ id: "dependent", reserves: [slice("Curated upstream", 100, { coinId: "curated-upstream", depType: "collateral" })] }),
      { liveReserveSlices: [slice("Live upstream", 40, { coinId: "live-upstream", depType: "collateral" }), slice("Cash and bills", 60, { risk: "very-low" })] },
    )).toEqual([dep("live-upstream", 0.4)]);
  });

  it("canonicalizes machine-precision drift for an exact full-weight live reserve basket", () => {
    const liveReserveSlices = ([
      ["sfrxUSD", 37.976681, "medium", "sfrxusd-frax"], ["sUSDe", 37.173171, "medium", "susde-ethena"],
      ["ygamiUSDC", 12.235688, "high", "usdc-circle"], ["sUSDS", 11.924473, "low", "susds-sky"],
      ["USDe", 0.657631, "medium", "usde-ethena"], ["USDC", 0.024855, "low", "usdc-circle"],
      ["frxUSD", 0.006503, "low", "frxusd-frax"], ["USDS", 0.000998, "low", "usds-sky"],
    ] as const).map(([name, pct, risk, coinId]) => slice(name, pct, { risk, coinId, depType: "collateral" }));
    const result = deriveEffectiveDependencySet(makeMeta({ id: "dependent" }), { liveReserveSlices });
    expect(result.dependencies.reduce((s, d) => s + d.weight, 0)).toBeGreaterThan(1);
    expect(result.mappedLiveReserveWeight).toBe(1);
  });

  it("preserves material live reserve overweights for fail-closed validation", () => {
    const result = deriveEffectiveDependencySet(makeMeta({ id: "dependent" }), {
      liveReserveSlices: [slice("Upstream A", 60, { coinId: "upstream-a", depType: "collateral" }), slice("Upstream B", 40.001, { coinId: "upstream-b", depType: "collateral" })],
    });
    expect(result.mappedLiveReserveWeight).toBeCloseTo(1.00001, 12);
  });

  it("preserves tiny positive linked shares through aggregation and mapped totals", () => {
    const reserves = [slice("Small holding A", 0.000148, { coinId: "upstream", depType: "collateral" }), slice("Small holding B", 0.000148, { coinId: "upstream", depType: "collateral" })];
    const meta = makeMeta({ id: "dependent", reserves });
    const curated = deriveEffectiveDependencySet(meta);
    expect(curated.dependencies[0].weight).toBeCloseTo(0.00000296, 14);
    expect(curated.rejectionReasons).toEqual([]);
    const live = deriveEffectiveDependencySet(meta, { liveReserveSlices: reserves });
    expect(live.dependencies[0].weight).toBeCloseTo(0.00000296, 14);
    expect(live.mappedLiveReserveWeight).toBeCloseTo(0.00000296, 14);
    expect(deriveEffectiveDependencySet(meta, { liveReserveSlices: [{ ...reserves[0], pct: 0.0000000000148 }] }).mappedLiveReserveWeight).toBeGreaterThan(0);
  });

  it("rejects manual collateral absent from linked reserve identities", () => {
    const meta = makeMeta({
      id: "dependent",
      reserves: [slice("Backing", 40, { coinId: "backing", depType: "collateral" })],
      dependencies: [dep("backing", 0.8), dep("missing", 0.2), dep("operator", 1, "mechanism")],
    });
    const rejection = { sliceIndex: -1, reason: "manual-collateral-not-in-reserves", manualDependencyIndex: 1, upstreamAssetId: "missing", share: 0.2 };
    expect(deriveEffectiveDependencySet(meta)).toMatchObject({ dependencies: [dep("backing", 0.4), dep("operator", 1, "mechanism")], rejectionReasons: [rejection] });
    expect(deriveEffectiveDependencySet(meta, { liveReserveSlices: meta.reserves })).toMatchObject({ rejectionReasons: [rejection] });
  });

  it("retains intermediary provenance on reserve-derived basket and wrapper claims", () => {
    const intermediary = { kind: "bridge" as const, label: "USDC.e", chain: "Polygon", verified: true };
    for (const depType of ["collateral", "wrapper"] as const) {
      const reserve = ReserveSliceSchema.parse(slice("USDC.e", 80, { coinId: "usdc-circle", depType, intermediary }));
      expect(deriveEffectiveDependencySet(makeMeta({ id: "dependent", reserves: [reserve] })).dependencies[0])
        .toMatchObject({ id: "usdc-circle", weight: depType === "wrapper" ? 1 : 0.8, intermediary });
      expect(deriveEffectiveDependencySet(makeMeta({ id: "variant", variantOf: "usdc-circle", reserves: [reserve] })).dependencies[0].intermediary)
        .toEqual(depType === "wrapper" ? intermediary : undefined);
    }
    expect(ReserveSliceSchema.safeParse({ name: "Unlinked representation", pct: 100, risk: "low", intermediary }).success).toBe(false);
  });

  it("does not attribute a partial intermediary to an aggregate or synthetic parent claim", () => {
    const intermediary = { kind: "bridge" as const, label: "USDC.e", verified: true };
    const reserves = [
      slice("Legacy", 27.46, { coinId: "usdc-circle", depType: "wrapper", intermediary }),
      slice("Native", 72.54, { coinId: "usdc-circle", depType: "wrapper" }),
    ];
    for (const slices of [reserves, [...reserves].reverse()]) {
      expect(deriveEffectiveDependencySet(makeMeta({ id: "dependent", reserves: slices })).dependencies).toEqual([dep("usdc-circle", 1, "wrapper")]);
    }
    expect(deriveEffectiveDependencySet(makeMeta({ id: "dependent", variantOf: "usdc-circle", reserves })).dependencies).toEqual([dep("usdc-circle", 1, "wrapper")]);
  });

  it("accepts keyed zero-percent reviewed rows without admitting dependency edges", () => {
    for (const depType of ["collateral", "wrapper", "mechanism"] as const) {
      const reserve = ReserveSliceSchema.parse(slice("Reviewed absent holding", 0, { sourceKey: "fixture:zero", coinId: "upstream", depType }));
      const meta = makeMeta({ id: "dependent", reserves: [reserve] });
      expect(deriveEffectiveDependencySet(meta)).toMatchObject({ dependencies: [], rejectionReasons: [] });
      expect(deriveEffectiveDependencySet(meta, { liveReserveSlices: [reserve] }).dependencies).toEqual([]);
    }
    expect(ReserveSliceSchema.safeParse({ name: "Unkeyed zero holding", pct: 0, risk: "low" }).success).toBe(false);
  });

  it("never restores curated weights for wholly unmapped live reserves", () => {
    expect(deriveEffectiveDependencies(
      makeMeta({ id: "dependent", reserves: [slice("Curated upstream", 100, { coinId: "curated-upstream", depType: "collateral" })] }),
      { liveReserveSlices: [slice("Cash and bills", 80, { risk: "very-low" }), slice("Tokenized treasuries", 20)] },
    )).toEqual([]);
  });

  it("never restores manual weights for wholly unmapped live reserves", () => {
    expect(deriveEffectiveDependencySet(
      makeMeta({ id: "dependent", dependencies: [dep("manual-upstream", 1)] }),
      { liveReserveSlices: [slice("Cash and bills", 80, { risk: "very-low" }), slice("Tokenized treasuries", 20)] },
    )).toMatchObject({
      dependencies: [], source: "live-unmapped", baseSource: "live-unmapped", dependencyFromLive: true,
      mappedLiveReserveWeight: 0, fallbackReason: null, rejectionReasons: [{ sliceIndex: 0, reason: "no-match" }, { sliceIndex: 1, reason: "no-match" }],
    });
  });

  it("retains a strategy variant's parent when its live reserve link is a reviewed non-link", () => {
    expect(deriveEffectiveDependencySet(
      makeMeta({ id: "yousd-yield-optimizer", variantOf: "usdc-circle", variantKind: "strategy-vault", reserves: [slice("USDC strategies", 100, { risk: "medium", coinId: "usdc-circle", depType: "collateral" })] }),
      { liveReserveSlices: [slice("USDC strategies", 100, { risk: "medium" })], rejectionReasons: [{ sliceIndex: 0, reason: "non-link" }] },
    )).toMatchObject({
      dependencies: [dep("usdc-circle", 1, "wrapper")], source: "variant", baseSource: "live-unmapped",
      mappedLiveReserveWeight: 0, fallbackReason: null, rejectionReasons: [{ sliceIndex: 0, reason: "non-link" }],
    });
  });

  it("retains manual structural dependencies without reviving their collateral weights", () => {
    const meta = makeMeta({ id: "dependent", dependencies: [dep("parent", 1, "wrapper"), dep("operator", 1, "mechanism"), dep("old-backing", 0.8)] });
    expect(deriveEffectiveDependencies(meta, { liveReserveSlices: [slice("Unmapped book", 100)] }))
      .toEqual([dep("parent", 1, "wrapper"), dep("operator", 1, "mechanism")]);
    expect(deriveEffectiveDependencies(meta, { liveReserveSlices: [slice("Live backing", 40, { coinId: "new-backing", depType: "collateral" })] }))
      .toEqual([dep("new-backing", 0.4), dep("parent", 1, "wrapper"), dep("operator", 1, "mechanism")]);
  });

  it("derives an explicit wrapped-asset claim independently of curated reserve percentages", () => {
    expect(deriveEffectiveDependencies(
      makeMeta({ id: "usdk-kast", reserves: [slice("M0 extension vault", 80, { coinId: "m-m0", depType: "wrapper" })] }),
      { liveReserveSlices: [slice("Eligible collateral", 100)] },
    )).toEqual([dep("m-m0", 1, "wrapper")]);
  });

  it("uses live reserve slices when building graph edges", () => {
    const edges = buildDependencyGraphEdges([
      makeMeta({ id: "curated-upstream" }), makeMeta({ id: "live-upstream" }),
      makeMeta({ id: "dependent", reserves: [slice("Curated upstream", 100, { coinId: "curated-upstream", depType: "collateral" })] }),
    ], {
      liveReserveSlicesById: new Map([["dependent", [slice("Live upstream", 25, { coinId: "live-upstream", depType: "collateral" }), slice("Other live reserve", 75, { risk: "very-low" })]]]),
    });
    expect(edges).toEqual([edge("live-upstream", "dependent", 0.25)]);
  });

  it("keeps the variant parent wrapper edge dominant over duplicate live parent reserve links", () => {
    const edges = buildDependencyGraphEdges([
      makeMeta({ id: "parent" }),
      makeMeta({ id: "child", variantOf: "parent", variantKind: "strategy-vault", reserves: [slice("Strategy book", 100, { risk: "high" })] }),
    ], { liveReserveSlicesById: new Map([["child", [slice("Parent live reserve", 100, { coinId: "parent", depType: "collateral" })]]]) });
    expect(edges).toEqual([edge("parent", "child", 1, "wrapper")]);
  });

  it("does not double-count a variant parent's reserve book as parallel exposure", () => {
    expect(deriveEffectiveDependencySet(makeMeta({
      id: "child", variantOf: "parent", variantKind: "strategy-vault",
      reserves: [slice("Parent reserve sleeve", 82.35, { coinId: "upstream", depType: "collateral" })],
    })).dependencies).toEqual([dep("parent", 1, "wrapper")]);
  });

  it("suppresses self-links in derivation and graph emission", () => {
    const meta = makeMeta({
      id: "subject",
      reserves: [slice("Treasury-held subject", 25, { coinId: "subject", depType: "collateral" }), slice("External upstream", 75, { coinId: "upstream", depType: "collateral" })],
    });
    expect(deriveEffectiveDependencies(meta)).toEqual([dep("upstream", 0.75)]);
    expect(buildDependencyGraphEdges([meta])).toEqual([edge("upstream", "subject", 0.75)]);
  });

  it("diagnoses self-links, duplicate keys, and multi-node SCCs deterministically", () => {
    const edges = [edge("b", "a", 0.4), edge("a", "b", 0.3, "mechanism"), edge("a", "b", 0.2, "mechanism"), edge("self", "self", 1, "wrapper")];
    const diagnostics = diagnoseDependencyGraph(edges);
    expect(diagnostics).toEqual({
      selfEdges: [edge("self", "self", 1, "wrapper")],
      duplicateEdges: [{ key: "a->b:mechanism", count: 2, edges: [edge("a", "b", 0.2, "mechanism"), edge("a", "b", 0.3, "mechanism")] }],
      stronglyConnectedComponents: [["a", "b"]],
    });
    expect(diagnoseDependencyGraph([...edges].reverse())).toEqual(diagnostics);
  });

  it("sorts separate SCC diagnostics and preserves self-edge policy across permutations", () => {
    const edges = [["z", "y"], ["y", "z"], ["a", "b"], ["b", "a"], ["self", "self"]].map(([f, t]) => edge(f, t, 1, "wrapper"));
    for (const perm of [edges, [...edges].reverse(), [...edges.slice(2), ...edges.slice(0, 2)]]) {
      expect(diagnoseDependencyGraph(perm)).toEqual({ selfEdges: [edges[4]], duplicateEdges: [], stronglyConnectedComponents: [["a", "b"], ["y", "z"]] });
    }
  });

  it("collapses overlapping self-loops once while preserving every node", () => {
    const edges = [
      edge("a", "b", 1, "wrapper"), edge("b", "a", 1, "wrapper"), edge("b", "b", 1, "wrapper"),
      edge("b", "child", 1, "wrapper"), edge("self", "self", 1, "wrapper"), edge("self", "self", 0.5),
    ];
    const result = orderDependencyGraphNodes(["child", "free", "b", "a", "self"], edges);
    expect(result).toEqual({ order: ["a", "b", "child", "free", "self"], cyclicComponents: [["a", "b"], ["self"]] });
    expect(orderDependencyGraphNodes(["self", "a", "b", "free", "child"], [...edges].reverse())).toEqual(result);
  });
});

const makeReserveTemplateMeta = (over: Partial<StablecoinMeta> = {}): StablecoinMeta => ({
  id: "test", name: "Test", symbol: "TST",
  flags: { governance: "centralized", backing: "rwa-backed", pegCurrency: "USD", yieldBearing: false, rwa: true, navToken: false },
  ...over,
}) as StablecoinMeta;

describe("reserve dependency templates", () => {
  it("returns empty array when no reserves and no dependencies", () => {
    expect(deriveEffectiveDependencySet(makeReserveTemplateMeta())).toMatchObject({ dependencies: [], rejectionReasons: [] });
  });

  it("falls back to manual dependencies when reserves is empty", () => {
    const deps: DependencyWeight[] = [{ id: "usdc-circle", weight: 0.5 }];
    expect(deriveEffectiveDependencies(makeReserveTemplateMeta({ dependencies: deps, reserves: [] }))).toEqual(deps);
  });

  it("falls back to manual dependencies when no reserve has coinId", () => {
    const deps: DependencyWeight[] = [{ id: "usdt-tether", weight: 0.3 }];
    expect(deriveEffectiveDependencies(makeReserveTemplateMeta({
      dependencies: deps, reserves: [slice("U.S. Treasuries", 80, { risk: "very-low" }), slice("Cash", 20, { risk: "very-low" })],
    }))).toEqual(deps);
  });

  it("derives dependencies from reserve coinId, ignoring manual dependencies", () => {
    const result = deriveEffectiveDependencySet(makeReserveTemplateMeta({
      dependencies: [{ id: "usdc-circle", weight: 0.1 }],
      reserves: [slice("USDtb", 90, { coinId: "usdtb-ethena", depType: "collateral" }), slice("USDC buffer", 10, { coinId: "usdc-circle", depType: "collateral" })],
    }));
    expect(result.rejectionReasons).toEqual([]);
    expect(result.dependencies).toEqual([dep("usdtb-ethena", 0.9), dep("usdc-circle", 0.1)]);
  });

  it("only includes slices with coinId, skips non-linked slices", () => {
    expect(deriveEffectiveDependencies(makeReserveTemplateMeta({
      reserves: [
        slice("ETH / stETH", 45), slice("BTC", 25, { risk: "very-low" }), slice("SOL", 10, { risk: "high" }),
        slice("USDC", 15, { coinId: "usdc-circle", depType: "collateral" }), slice("USDT", 5, { coinId: "usdt-tether", depType: "collateral" }),
      ],
    }))).toEqual([dep("usdc-circle", 0.15), dep("usdt-tether", 0.05)]);
  });

  it("preserves depType when set (wrapper)", () => {
    expect(deriveEffectiveDependencies(makeReserveTemplateMeta({ reserves: [slice("USDe", 100, { coinId: "usde-ethena", depType: "wrapper" })] })))
      .toEqual([dep("usde-ethena", 1.0, "wrapper")]);
  });
});

function components(ids: readonly string[], links: readonly (readonly [string, string])[]) {
  const out = new Map<string, string[]>();
  for (const [from, to] of links) {
    const targets = out.get(from);
    if (targets) targets.push(to); else out.set(from, [to]);
  }
  return [...stronglyConnectedComponents(ids, (id) => out.get(id) ?? [])];
}

describe("stronglyConnectedComponents", () => {
  it("retains singleton self-loops and emits multiple SCCs in DFS completion order", () => {
    expect(components(["a", "self", "free", "x"], [["a", "b"], ["b", "a"], ["b", "child"], ["self", "self"], ["x", "y"], ["y", "x"]]))
      .toEqual([["child"], ["b", "a"], ["self"], ["free"], ["y", "x"]]);
  });

  it("follows targets beyond the starts but never visits disconnected sources", () => {
    expect(components(["a", "a"], [["a", "b"], ["b", "a"], ["hidden", "hidden"]])).toEqual([["b", "a"]]);
    expect(components([], [["hidden", "hidden"]])).toEqual([]);
  });

  it("lets a first-cycle consumer stop before traversing later disconnected starts", () => {
    const visited: string[] = [];
    for (const members of stronglyConnectedComponents(["a", "b", "later"], (id) => {
      visited.push(id);
      return id === "a" ? ["b"] : id === "b" ? ["a"] : [];
    })) {
      expect(members).toEqual(["b", "a"]);
      break;
    }
    expect(visited).toEqual(["a", "b"]);
  });

  it("is stack-safe on a long chain ending in a cycle", () => {
    const ids = Array.from({ length: 20_000 }, (_, i) => String(i));
    const out = new Map(ids.slice(0, -1).map((id, i) => [id, [ids[i + 1]]]));
    out.set(ids[ids.length - 1], [ids[ids.length - 2]]);
    const result = [...stronglyConnectedComponents(ids, (id) => out.get(id) ?? [])];
    expect(result.length).toBe(ids.length - 1);
    expect(result[0]).toEqual([ids[ids.length - 1], ids[ids.length - 2]]);
    expect(result[result.length - 1]).toEqual(["0"]);
  });

  it("matches independent mutual-reachability partitions across every three-node graph and reversed edges", () => {
    const ids = ["a", "b", "c"];
    const pairs = ids.flatMap((from) => ids.map((to) => [from, to] as const));
    for (let mask = 0; mask < 1 << pairs.length; mask++) {
      const links = pairs.filter((_, bit) => (mask & (1 << bit)) !== 0);
      const reach = ids.map((from, i) => ids.map((to, j) => i === j || links.some((l) => l[0] === from && l[1] === to)));
      for (let k = 0; k < ids.length; k++) {
        for (let i = 0; i < ids.length; i++) {
          for (let j = 0; j < ids.length; j++) reach[i][j] ||= reach[i][k] && reach[k][j];
        }
      }
      const remaining = new Set(ids), expected: string[][] = [];
      for (let i = 0; i < ids.length; i++) {
        if (!remaining.has(ids[i])) continue;
        const members = ids.filter((_, j) => reach[i][j] && reach[j][i]);
        for (const m of members) remaining.delete(m);
        expected.push(members);
      }
      for (const [starts, orderedLinks] of [[ids, links], [[...ids].reverse(), [...links].reverse()]] as const) {
        expect(components(starts, orderedLinks).map((m) => m.sort()).sort((a, b) => a[0].localeCompare(b[0])), `graph ${mask}`).toEqual(expected);
      }
    }
  });
});
