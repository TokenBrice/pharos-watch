import { afterEach, describe, it, expect, vi } from "vitest";
import {
  ALL_NODE_LIMIT,
  buildGraphData,
  buildSupernodeState,
  contagionEdgeWeight,
  runSimulationInChunks,
  WIDTH,
  HEIGHT,
  MAX_COLLISION_PASS_NODES,
  PAD,
  MIN_RADIUS,
  type ContagionGraphCard,
  type GraphNode,
  type GraphLink,
} from "@/lib/contagion-layout";
import { TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { ReportCardsV9DependencyEdge } from "@shared/types/report-cards-v9";
import type { V9Grade } from "@shared/types/safety-score-v9";
import { DEFAULT_NODE_LIMIT } from "@/lib/contagion-graph-constants";
import { buildSharedFailureDomainsModel, type SharedFailureDomainGroups } from "@/lib/shared-failure-domains-model";
import type { SupplyOf } from "@shared/lib/dependency-exposure";

function mockCard(id: string, symbol: string, grade: V9Grade = "B", isDefunct = false): ContagionGraphCard {
  return { id, symbol, grade, isDefunct };
}

function basketEdge(
  from: string,
  to: string,
  weight: number | null,
  materiality: ReportCardsV9DependencyEdge["materiality"] = weight === null
    ? "basket-bounded-unknown"
    : "basket-weighted",
): ReportCardsV9DependencyEdge {
  return {
    from,
    to,
    kind: "basket",
    materiality,
    weight,
    upstreamScore: null,
  };
}

function serialEdge(from: string, to: string, blocked = false): ReportCardsV9DependencyEdge {
  return {
    from,
    to,
    kind: "serial",
    materiality: blocked ? "serial-blocked" : "serial",
    weight: null,
    upstreamScore: null,
  };
}

it("preserves unavailable market cap without inflating node size", () => {
  const { nodes } = buildGraphData(
    [mockCard("known", "KNOWN"), mockCard("unknown", "UNKNOWN")],
    new Map<string, number | null>([["known", 100], ["unknown", null]]),
    [basketEdge("unknown", "known", 0.1)],
  );
  expect(nodes.find((node) => node.id === "unknown")).toMatchObject({ mcap: null, r: MIN_RADIUS });
  expect(nodes.find((node) => node.id === "known")!.r).toBeGreaterThan(MIN_RADIUS);
});

describe("contagionEdgeWeight", () => {
  it.each([false, true])("treats serial dependency blocked=%s as full pass-through", (blocked) => {
    expect(contagionEdgeWeight(serialEdge("a", "b", blocked))).toBe(1);
  });
});

describe("buildGraphData", () => {
  const realIds = TRACKED_STABLECOINS.slice(0, 10).map((s) => s.id);

  function makeCardsAndMcap(ids: string[]) {
    const cards = ids.map((id) => {
      const meta = TRACKED_STABLECOINS.find((s) => s.id === id);
      return mockCard(id, meta?.symbol ?? id.toUpperCase());
    });
    const mcapMap = new Map(ids.map((id, i) => [id, (ids.length - i) * 1_000_000_000]));
    return { cards, mcapMap };
  }

  function chainEdges(ids: string[]): ReportCardsV9DependencyEdge[] {
    return ids.slice(1).map((id, index) => basketEdge(ids[index], id, 0.5));
  }

  it.each<{
    name: string;
    cards: ContagionGraphCard[];
    mcapMap: Map<string, number>;
    edges: ReportCardsV9DependencyEdge[];
    expectedLinks?: unknown[];
    expectedTypes?: string[];
  }>([
    {
      name: "collapses V9 materiality onto the drawn relationship",
      cards: [mockCard("usds-sky", "USDS"), mockCard("susds-sky", "SUSDS")],
      mcapMap: new Map([["usds-sky", 5_000_000_000], ["susds-sky", 2_000_000_000]]),
      edges: [serialEdge("usds-sky", "susds-sky")],
      expectedLinks: [expect.objectContaining({ source: "susds-sky", target: "usds-sky", weight: 1, type: "wrapper" })],
    },
    {
      name: "draws an unresolvable upstream as its plain relationship",
      cards: [mockCard("a", "A"), mockCard("b", "B"), mockCard("c", "C")],
      mcapMap: new Map([["a", 3], ["b", 2], ["c", 1]]),
      edges: [serialEdge("a", "b", true), basketEdge("a", "c", null)],
      expectedTypes: ["collateral", "wrapper"],
    },
    {
      name: "keeps an unrateable upstream's known exposure in the simulation and marks the link score-unknown",
      cards: [mockCard("a", "A"), mockCard("b", "B"), mockCard("c", "C")],
      mcapMap: new Map([["a", 3], ["b", 2], ["c", 1]]),
      edges: [
        basketEdge("a", "b", 0.4, "basket-bounded-unknown"),
        basketEdge("a", "c", null),
        serialEdge("b", "c"),
      ],
      // Known 0.4 exposure still exerts force; absent weight stays 0.
      expectedLinks: [
        expect.objectContaining({ source: "b", target: "a", weight: 0.4, scoreKnown: false, type: "collateral" }),
        expect.objectContaining({ source: "c", target: "a", weight: 0, scoreKnown: false, type: "collateral" }),
        expect.objectContaining({ source: "c", target: "b", weight: 1, scoreKnown: true, type: "wrapper" }),
      ],
    },
  ])("$name", ({ cards, mcapMap, edges, expectedLinks, expectedTypes }) => {
    const result = buildGraphData(cards, mcapMap, edges);
    if (expectedLinks) expect(result.links).toEqual(expectedLinks);
    if (expectedTypes) expect(result.links.map((link) => link.type).sort()).toEqual(expectedTypes);
  });

  it("does not include defunct stablecoins", () => {
    const { cards, mcapMap } = makeCardsAndMcap(realIds);
    cards[0] = { ...cards[0], isDefunct: true };
    const result = buildGraphData(cards, mcapMap, chainEdges(realIds));
    const nodeIds = result.nodes.map((n) => n.id);
    expect(nodeIds).not.toContain(realIds[0]);
  });

  it("prunes isolates (nodes with no links in the displayed subset)", () => {
    const { cards, mcapMap } = makeCardsAndMcap(realIds);
    const result = buildGraphData(cards, mcapMap, chainEdges(realIds));
    expect(result.nodes.length).toBeGreaterThan(0);
    const connectedIds = new Set<string>();
    for (const link of result.links) {
      const srcId = typeof link.source === "string" ? link.source : (link.source as GraphNode).id;
      const tgtId = typeof link.target === "string" ? link.target : (link.target as GraphNode).id;
      connectedIds.add(srcId);
      connectedIds.add(tgtId);
    }
    for (const node of result.nodes) {
      expect(connectedIds.has(node.id)).toBe(true);
    }
  });

  it("defaults to the largest bounded node limit", () => {
    const ids = Array.from({ length: 230 }, (_, index) => `coin-${index}`);
    const { cards, mcapMap } = makeCardsAndMcap(ids);
    const result = buildGraphData(cards, mcapMap, chainEdges(ids));
    if (typeof DEFAULT_NODE_LIMIT !== "number") {
      throw new TypeError("The default graph limit must remain a bounded numeric option");
    }
    expect(result.nodes).toHaveLength(DEFAULT_NODE_LIMIT);
  });

  it("fills disconnected ranking windows with connected pairs instead of returning empty", () => {
    const ids = ["a", "b", "c", "d"];
    const cards = ids.map(id => mockCard(id, id));
    const mcapMap = new Map(ids.map((id, index) => [id, 4 - index]));
    const result = buildGraphData(cards, mcapMap, [basketEdge("a", "d", 1), basketEdge("b", "c", 1)], 2);
    expect(result.nodes.map(node => node.id)).toEqual(["a", "d"]);
    expect(result.links).toEqual([expect.objectContaining({ source: "d", target: "a" })]);
  });

  it("includes the full connected ranked graph for the all node limit", () => {
    const ids = ["coin-a", "coin-b", "coin-c", "coin-d"];
    const { cards, mcapMap } = makeCardsAndMcap(ids);
    const dependencyEdges = [
      basketEdge("coin-a", "coin-b", 1),
      basketEdge("coin-a", "coin-c", 1),
      basketEdge("coin-a", "coin-d", 1),
    ];

    expect(buildGraphData(cards, mcapMap, dependencyEdges, 2).nodes).toHaveLength(2);
    expect(buildGraphData(cards, mcapMap, dependencyEdges, ALL_NODE_LIMIT).nodes.map((node) => node.id).sort()).toEqual(
      ids,
    );
  });

  it("drops edges whose endpoints are not both live cards", () => {
    const cards = [mockCard("upstream", "UP"), mockCard("downstream", "DOWN")];
    const mcapMap = new Map<string, number>([
      ["upstream", 5_000_000_000],
      ["downstream", 3_000_000_000],
    ]);

    const result = buildGraphData(cards, mcapMap, [
      basketEdge("upstream", "downstream", 0.6),
      basketEdge("upstream", "untracked-coin", 0.6),
    ]);

    expect(result.nodes.map((node) => node.id).sort()).toEqual(["downstream", "upstream"]);
    expect(result.links).toHaveLength(1);
  });
});

// runSimulationInChunks — O(n²) collision-pass bound

describe("runSimulationInChunks", () => {
  function runChunkedSimulation(
    nodes: GraphNode[],
    links: GraphLink[],
    state: ReturnType<typeof buildSupernodeState>,
  ): Promise<Map<string, { x: number; y: number }>> {
    return new Promise((resolve) => {
      runSimulationInChunks(nodes, links, state, resolve);
    });
  }

  function makeRing(count: number): { nodes: GraphNode[]; links: GraphLink[] } {
    const nodes: GraphNode[] = Array.from({ length: count }, (_, i) => ({
      id: `n${i}`,
      symbol: `N${i}`,
      grade: "B",
      mcap: (count - i) * 1_000_000,
      r: 12,
    }));
    // Connect each node to the next so none are isolated.
    const links: GraphLink[] = Array.from({ length: count - 1 }, (_, i) => ({
      source: `n${i}`,
      target: `n${i + 1}`,
      weight: 1,
      type: "collateral",
    }));
    return { nodes, links };
  }

  it("returns a position for every node even past the collision-pass cap", async () => {
    const count = MAX_COLLISION_PASS_NODES + 25;
    const { nodes, links } = makeRing(count);
    const state = buildSupernodeState(nodes, links);
    const positions = await runChunkedSimulation(nodes, links, state);
    expect(positions.size).toBe(count);
    for (const [, pos] of positions) {
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
    }
  });

  it("keeps every node inside the padded canvas bounds", async () => {
    const { nodes, links } = makeRing(MAX_COLLISION_PASS_NODES + 25);
    const state = buildSupernodeState(nodes, links);
    const positions = await runChunkedSimulation(nodes, links, state);
    for (const node of nodes) {
      const pos = positions.get(node.id)!;
      expect(pos.x).toBeGreaterThanOrEqual(PAD - node.r);
      expect(pos.x).toBeLessThanOrEqual(WIDTH - PAD + node.r);
      expect(pos.y).toBeGreaterThanOrEqual(PAD - node.r);
      expect(pos.y).toBeLessThanOrEqual(HEIGHT - PAD + node.r);
    }
  });
});

describe("chunked layout", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("does not publish a superseded layout even if an idle callback is already queued", () => {
    const cards: ContagionGraphCard[] = [
      { id: "a", symbol: "A", grade: "A" },
      { id: "b", symbol: "B", grade: "B" },
    ];
    const graph = buildGraphData(cards, new Map([["a", 1e9], ["b", 1e8]]), [
      { from: "b", to: "a", kind: "serial", materiality: "serial", weight: null, upstreamScore: null },
    ], "all");
    const state = buildSupernodeState(graph.nodes, graph.links);

    let pending: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => { pending = callback; return 1; });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    const complete = vi.fn();
    const cancel = runSimulationInChunks(graph.nodes, graph.links, state, complete);
    cancel();
    pending?.();
    expect(complete).not.toHaveBeenCalled();
  });
});

const group = (key: string, memberAssetIds: string[]): SharedFailureDomainGroups[number] => ({ id: `mint-control:${key}`, kind: "mint-control", key, memberAssetIds });
const supplyById: Record<string, ReturnType<SupplyOf>> = {
  a: { usd: 100, asOf: 10, basis: "publication-circulating" },
  b: { usd: 50, asOf: 20, basis: "market-cap-proxy" },
  c: { usd: 500, asOf: null, basis: "publication-circulating" },
  zero: { usd: 0, asOf: 10, basis: "publication-circulating" },
};
const supplies: SupplyOf = id => supplyById[id] ?? null;
const build = (groups: SharedFailureDomainGroups | null) => buildSharedFailureDomainsModel({ groups, cards: [], supplyOf: supplies });

describe("buildSharedFailureDomainsModel", () => {
  it("ranks known member supply with deterministic ties, preserves partial totals, and excludes single-coin groups", () => {
    const model = build([group("small", ["a", "b"]), group("big", ["a", "c"]), group("tie-b", ["b", "a"]), group("tie-a", ["a", "b"]), group("partial", ["c", "missing"]), group("single", ["a", "a"])]);
    expect(model.rows.map(row => row.key)).toEqual(["big", "partial", "small", "tie-a", "tie-b"]);
    expect(model.rows[0]).toMatchObject({ knownUsd: 600, publicationMemberCount: 2, marketCapMemberCount: 0, supplyDateIncomplete: true });
    expect(model.rows[1]).toMatchObject({ knownUsd: 500, unavailableMemberCount: 1 });
    expect(model.rows[2]).toMatchObject({ knownUsd: 150, publicationMemberCount: 1, marketCapMemberCount: 1, oldestAsOfSec: 10 });
  });
  it("distinguishes absent publication, empty census, unavailable supply and known zero", () => {
    expect(build(null)).toEqual({ status: "not-published", rows: [] });
    expect(build([])).toEqual({ status: "published", rows: [] });
    const rows = build([group("unknown", ["missing", "absent"]), group("zero", ["zero", "missing"])]).rows;
    expect(rows.map(row => [row.key, row.knownUsd])).toEqual([["zero", 0], ["unknown", null]]);
  });
  it("resolves exact indexed caps and deployment adjustments rather than binding or first cap", () => {
    const cap = { kind: "control", limit: 42 };
    const adjustment = { scoreBefore: 80, scoreAfter: 75, adjustmentPoints: 5 };
    const groups = [{ ...group("operator", ["a", "b"]), pricedEffects: [{ assetId: "a", capIndices: [1], deploymentAdjustmentIndices: [0] }] }];
    const model = buildSharedFailureDomainsModel({ groups, cards: [{ id: "a", symbol: "AAA", caps: [{ kind: "other", limit: 90 }, cap], scoreTrace: { deploymentRisk: { adjustments: [adjustment] } } }], supplyOf: supplies });
    expect(model.rows[0].effects).toEqual([{ assetId: "a", label: "AAA", caps: [cap], adjustments: [adjustment], referencesUnresolved: false }]);
  });
  it("prefers publication-resolved effects and retains unresolved references and incomplete disclosure", () => {
    const cap = { kind: "mint", limit: 60 };
    const groups = [{ ...group("operator", ["a", "b"]), pricedEffectsIncomplete: true as const, pricedEffects: [{ assetId: "a", capIndices: [2], deploymentAdjustmentIndices: [0], resolvedCaps: [cap], resolvedAdjustments: [], referencesUnresolved: true }] }];
    const model = buildSharedFailureDomainsModel({ groups, cards: [{ id: "a", caps: [{ kind: "different-generation", limit: 10 }] }], supplyOf: supplies });
    expect(model.rows[0].pricedEffectsIncomplete).toBe(true);
    expect(model.rows[0].effects[0]).toMatchObject({ caps: [cap], adjustments: [], referencesUnresolved: true });
  });
  it("never interprets missing effect references as a priced zero", () => {
    const groups = [{ ...group("operator", ["a", "b"]), pricedEffects: [{ assetId: "a", capIndices: [7], deploymentAdjustmentIndices: [3] }] }];
    expect(build(groups).rows[0].effects[0]).toMatchObject({ caps: [], adjustments: [], referencesUnresolved: true });
    expect(build([group("none", ["a", "b"])]).rows[0].effects).toEqual([]);
  });
});
