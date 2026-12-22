// @vitest-environment jsdom
import { expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DependencyWatershed, downstreamHeadline } from "@/components/dependency-watershed/dependency-watershed";
import { DependencyMapBasinList } from "@/components/dependency-watershed/dependency-map-basin-list";
import { buildDependencyHubsModel } from "@shared/lib/dependency-hubs-model";
import type { DependencyGraphResponse } from "@shared/types/dependency-graph";
import type { ReportCardsV9DependencyEdge } from "@shared/types/report-cards-v9";
import { trackEvent } from "@/lib/analytics";

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));

function node(id: string, usd: number | null): DependencyGraphResponse["nodes"][number] {
  return { id, grade: "A", ratingStatus: "rated", partialEvidence: null, score: 80, circulatingUsdAtEvaluation: usd, supplyAsOfSec: 1_791_782_221, sharedBookId: null, roles: [], dependencyCoverageCount: null } as DependencyGraphResponse["nodes"][number];
}
function publication(edges: ReportCardsV9DependencyEdge[], nodes = [node("aaa", 1_000), node("bbb", 600), node("ccc", 200), node("ddd", null), node("eee", 50)]): DependencyGraphResponse {
  return {
    model: "v9", schemaVersion: 2, methodologyVersion: "10.17", publicationGenerationId: "report-cards:v9:v1:abcdef1234", asOfSec: 1_791_782_221, updatedAt: 1_791_782_221,
    publicationStatus: "current", publicationHealth: { status: "current", acceptedPublicationGenerationId: "report-cards:v9:v1:abcdef1234" }, nodes, edges,
  } as unknown as DependencyGraphResponse;
}
const edges: ReportCardsV9DependencyEdge[] = [
  { from: "aaa", to: "bbb", kind: "basket", materiality: "basket-weighted", weight: 0.5, upstreamScore: 80 },
  { from: "aaa", to: "ddd", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80 },
  { from: "bbb", to: "ccc", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80, wrapperForm: "strategy-vault" },
  { from: "bbb", to: "eee", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80 },
];
const labelOf = (id: string) => id.toUpperCase();


describe("DependencyWatershed", () => {
  it("renders an interactive group with named hub buttons and hidden decoration", () => {
    const { container } = render(<DependencyWatershed publication={publication(edges)} overlay={null} result={null} labelOf={labelOf} onAddRoot={vi.fn()} fallback={<p>network</p>} />);
    const group = screen.getByRole("group", { name: "Dependency watershed, 2 hubs in 2 layers" });
    const hubs = within(group).getAllByRole("button");
    expect(hubs.map(hub => hub.getAttribute("aria-label"))).toEqual([
      "AAA: $300.00 (known only) direct mapped dependent supply across 2 direct dependents",
      "BBB: $250.00 direct mapped dependent supply across 2 direct dependents",
    ]);
    expect(hubs.map(hub => hub.getAttribute("tabindex"))).toEqual(["0", "-1"]);
    expect(container.querySelector("svg > g[aria-hidden='true']")).toBeTruthy();
    expectNoText("network");
  });

  it("moves focus with arrows, pins a hub in place, and traces exposure only on request", () => {
    const onAddRoot = vi.fn();
    render(<DependencyWatershed publication={publication(edges)} overlay={null} result={null} labelOf={labelOf} onAddRoot={onAddRoot} fallback={null} />);
    const [aaa, bbb] = within(screen.getByRole("group", { name: /Dependency watershed/ })).getAllByRole("button");
    aaa!.focus();
    fireEvent.keyDown(aaa!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(bbb);
    expectText(/Downstream of BBB: \$250\.00 of mapped dependent supply across 2 coins/);
    fireEvent.keyDown(bbb!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(aaa);
    fireEvent.keyDown(aaa!, { key: "Enter" });
    expect(onAddRoot).not.toHaveBeenCalled();
    expect(aaa!.getAttribute("aria-pressed")).toBe("true");
    fireEvent.blur(aaa!);
    expectText(/^Downstream of AAA: /);
    const profileLink = screen.getByRole("link", { name: "Open profile →" });
    expect(profileLink.getAttribute("href")).toBe("/stablecoin/aaa");
    fireEvent.click(screen.getByRole("button", { name: "Trace exposure →" }));
    expect(onAddRoot).toHaveBeenCalledWith("aaa");
    fireEvent.keyDown(aaa!, { key: "Escape" });
    expect(aaa!.getAttribute("aria-pressed")).toBe("false");
  });

  it("labels the folded stub as folded leaves and leads the hub tooltip with direct exposure", () => {
    const { container } = render(<DependencyWatershed publication={publication(edges)} overlay={null} result={null} labelOf={labelOf} onAddRoot={vi.fn()} fallback={null} />);
    expect([...container.querySelectorAll("text")].some(text => /^\d+ folded lea(f|ves) ·/.test(text.textContent ?? ""))).toBe(true);
    const [, bbb] = within(screen.getByRole("group", { name: /Dependency watershed/ })).getAllByRole("button");
    fireEvent.focus(bbb!);
    expectText("Direct $250.00 · 2 dependents");
  });

  it("keeps folded-dependent chips informational and names mixed supply clocks", () => {
    const pub = publication(edges);
    (pub.nodes[0] as { supplyAsOfSec: number | null }).supplyAsOfSec = 1_791_700_000;
    const onAddRoot = vi.fn();
    const { container } = render(<DependencyWatershed publication={pub} overlay={null} result={null} labelOf={labelOf} onAddRoot={onAddRoot} fallback={null} />);
    const chip = [...container.querySelectorAll("text")].find(text => /folded lea(f|ves) ·/.test(text.textContent ?? ""))!;
    expect(chip.closest("[aria-hidden='true']")).toBeTruthy();
    fireEvent.click(chip);
    expect(onAddRoot).not.toHaveBeenCalled();
    expectText(/mixed supply clocks/);
  });

  it("falls back to the network view with a named cycle notice", () => {
    const cyclic: ReportCardsV9DependencyEdge[] = [...edges, { from: "ccc", to: "aaa", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80 }];
    render(<DependencyWatershed publication={publication(cyclic)} overlay={null} result={null} labelOf={labelOf} onAddRoot={vi.fn()} fallback={<p>network</p>} />);
    expect(screen.getByRole("status").textContent).toMatch(/Layered view unavailable: the published graph contains a dependency cycle \(AAA → BBB → CCC → AAA\)/);
    expectText("network");
  });

  it("exposes the same hub and link facts in the table, with unknown never shown as zero", () => {
    const labeledEdges: ReportCardsV9DependencyEdge[] = [
      ...edges,
      { from: "aaa", to: "ccc", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80, wrapperForm: "senior-tranche" },
      { from: "aaa", to: "eee", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80, wrapperForm: "bond-maturity" },
    ];
    render(<DependencyWatershed publication={publication(labeledEdges)} overlay={null} result={null} labelOf={labelOf} onAddRoot={vi.fn()} fallback={null} />);
    const links = screen.getByRole("table", { name: "Published dependency links with mapped USD" });
    const rows = within(links).getAllByRole("row").slice(1).map(row => row.textContent);
    expect(rows).toContain("AAABBBCollateral—50.00%$300.00");
    expect(rows).toContain("AAADDDWrapper—Full claimUnknown");
    expect(rows).toContain("BBBCCCWrapperStrategy vaultFull claim$200.00");
    expect(rows).toContain("AAACCCWrapperSenior trancheFull claim$200.00");
    expect(rows).toContain("AAAEEEWrapperMaturity bondFull claim$50.00");
    expectRole("table", { name: /Upstream hubs/ });
    expectText(/Unknown USD \(1 link\)/);
  });

  it("states the beam as a relationship, not an outcome", () => {
    const pub = publication(edges);
    const result = { rows: [{ id: "bbb", minHop: 1, share: 0.5, band: "material" as const, exposureUsd: 300, supplyUnknown: false, scoreUnknown: false, paths: [] }],
      direct: { knownUsd: 300, excludedSupplyUnknownIds: [], unknownShareEdgeCount: 0, complete: true, hasKnownUsd: true, overlapUsd: 0, overlapUpperBoundUsd: 0, integrityFlag: false },
      indirect: { knownUsd: 0, excludedSupplyUnknownIds: [], unknownShareEdgeCount: 0, complete: true, hasKnownUsd: true, overlapUsd: 0, overlapUpperBoundUsd: 0, integrityFlag: false },
      reached: 1, bandCounts: { material: 1, minor: 0, trace: 0, unknown: 0 } };
    render(<DependencyWatershed publication={pub} overlay={{ roots: ["aaa"], rows: new Map([["bbb", { minHop: 1 }]]) }} result={result} labelOf={labelOf} onAddRoot={vi.fn()} fallback={null} />);
    expectText("Downstream of AAA: $300.00 of mapped dependent supply across 1 coin");
    const detail = screen.getByText(/^direct \$300\.00/);
    expect(detail.textContent).toContain("indirect $0.00");
    expect(detail.textContent).toContain("Layer overlap upper bound $0.00");
    for (const [reason, label] of [
      ["shared-book-claims-unmatched", "unmatched shared-book claims"],
      ["serial-parent-attribution-ambiguous", "ambiguous serial parent attribution"],
    ] as const) {
      expect(downstreamHeadline("AAA", {
        ...result, indirect: { ...result.indirect, overlapUpperBoundUsd: null, overlapUnavailableReason: reason },
      }).detail).toContain(`Overlap bound unavailable (${label})`);
    }
    expectText("Linked coins; not a loss forecast");
    expect(within(screen.getByRole("group", { name: /Dependency watershed/ })).getAllByRole("button")[0]!.getAttribute("aria-pressed")).toBe("true");
  });

  it("labels an incomplete indirect total and counts its unknown supply in the table", () => {
    const pub = publication(
      [
        { from: "aaa", to: "bbb", kind: "basket", materiality: "basket-weighted", weight: 0.5, upstreamScore: 80 },
        { from: "bbb", to: "ccc", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80 },
        { from: "bbb", to: "fff", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80 },
      ],
      [node("aaa", 1_000), node("bbb", 600), node("ccc", 200), node("fff", null)],
    );
    render(<DependencyWatershed publication={pub} overlay={null} result={null} labelOf={labelOf} onAddRoot={vi.fn()} fallback={null} />);
    const details = screen.getByText(/^Table view ·/).closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle", { bubbles: false }));
    const table = screen.getByRole("table", { name: /Upstream hubs/ });
    const row = within(table).getAllByRole("row").find(candidate => candidate.textContent?.startsWith("AAA"))!;
    const cells = within(row).getAllByRole("cell").map(cell => cell.textContent);
    expect(cells[2]).toBe("$300.00");
    expect(cells[3]).toBe("$100.00 (known only)");
    expect(cells[5]).toBe("1");
  });
});

describe("DependencyMapBasinList", () => {
  it("lists hubs below md, drills down by hop, re-roots, and shows n/a for unknown supply", () => {
    const pub = publication(edges);
    const cards = pub.nodes.map(entry => ({ id: entry.id, name: labelOf(entry.id), symbol: labelOf(entry.id) }));
    const model = buildDependencyHubsModel({ cards, edges, mcapMap: new Map(pub.nodes.map(entry => [entry.id, entry.circulatingUsdAtEvaluation])) });
    const onExposure = vi.fn();
    const { container } = render(<DependencyMapBasinList model={model} publication={pub} labelOf={labelOf} onExposure={onExposure} />);
    expect(container.firstElementChild?.className).toContain("md:hidden");
    fireEvent.click(screen.getByRole("button", { name: /^AAA/ }));
    expectText(/^Hop 1/);
    expectText(/^Hop 2/);
    expect(screen.getAllByText("n/a").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Show what depends on BBB" }));
    expectRole("navigation", { name: "Basin trail" });
    fireEvent.click(screen.getByRole("button", { name: "Use BBB as exposure root" }));
    expect(onExposure).toHaveBeenCalledWith("bbb");
  });

  it("keeps null hub supply as n/a and opens a coin with its own analytics event", () => {
    const pub = publication([{ from: "aaa", to: "ddd", kind: "serial", materiality: "serial", weight: null, upstreamScore: 80 }]);
    const cards = pub.nodes.map(entry => ({ id: entry.id, name: labelOf(entry.id), symbol: labelOf(entry.id) }));
    const model = buildDependencyHubsModel({ cards, edges: pub.edges, mcapMap: new Map([["ddd", null]]) });
    render(<DependencyMapBasinList model={model} publication={pub} labelOf={labelOf} />);
    const row = screen.getByRole("button", { name: /^AAA/ });
    expect(row.textContent).toContain("n/a");
    fireEvent.click(row);
    expectText(/1 supplies unavailable/);
    const link = screen.getByRole("link", { name: "Open coin AAA" });
    expect(link.getAttribute("href")).toBe("/stablecoin/aaa");
    fireEvent.click(link);
    expect(trackEvent).toHaveBeenCalledWith("dependency_map_action", { action: "hub_open_coin", value: "aaa" });
  });
});
