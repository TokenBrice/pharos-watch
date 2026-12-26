// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DependencyHubsBoard, LiveIncidentsUpstream } from "./dependency-hubs-board";
import { buildDependencyHubsModel } from "@shared/lib/dependency-hubs-model";
import type { ReportCardsV9DependencyEdge } from "@shared/types/report-cards-v9";
import { SharedFailureDomainsBoard } from "./shared-failure-domains-board";
import type { SharedFailureDomainGroups } from "@/lib/shared-failure-domains-model";
import type { SupplyOf } from "@shared/lib/dependency-exposure";

const cards = Array.from({ length: 8 }, (_, i) => ({ id: `coin-${i}`, name: `Coin ${i}`, symbol: `C${i}` }));
const edges: ReportCardsV9DependencyEdge[] = cards.slice(0, 7).map(card => ({ from: card.id, to: "coin-7", kind: "basket", materiality: "basket-weighted", weight: 0.1, upstreamScore: 80 }));
const model = buildDependencyHubsModel({ cards, edges, mcapMap: new Map([["coin-7", 1000]]), marketCapAsOf: 1790716625 });

describe("DependencyHubsBoard", () => {
  it("renders six rows without changing the full-graph scope or amounts", () => {
    render(<DependencyHubsBoard model={model} />);
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(7);
    expect(within(table).getByText("Top 6 of 7")).toBeTruthy();
    expect(within(table).getAllByText("$100.00")).toHaveLength(6);
    expect(within(table).getAllByText("100% from C7")).toHaveLength(6);
    expect(screen.queryByText("Coin 6")).toBeNull();
  });
  it.each([
    { supply: null, weight: 0.5, expected: "Unavailable" },
    { supply: 100, weight: null, expected: "Unavailable" },
    { supply: 0, weight: 0.5, expected: "$0.00" },
    { supply: 100, weight: 0, expected: "$0.00" },
    { supply: 100, weight: 0.5, expected: "$50.00" },
  ])("preserves direct exposure availability for $supply supply and $weight share", ({ supply, weight, expected }) => {
    const publishedEdges = [{ ...edges[0], weight }];
    const model = buildDependencyHubsModel({ cards, edges: publishedEdges, mcapMap: new Map([["coin-7", supply]]) });
    render(<DependencyHubsBoard model={model} />);
    const cells = within(screen.getByRole("table")).getAllByRole("row")[1].querySelectorAll("td");
    expect(cells[1].querySelector("p")!.textContent).toBe(expected);
  });
  it("labels a mixed known subtotal and keeps missing classified supplies unavailable", () => {
    const publishedEdges: ReportCardsV9DependencyEdge[] = [
      { ...edges[0], weight: 0.5 },
      { ...edges[0], to: "coin-6", weight: null },
      { ...edges[0], to: "coin-5", kind: "serial", materiality: "serial", weight: null, wrapperForm: "pure" },
      { ...edges[0], to: "coin-4", kind: "serial", materiality: "serial", weight: null, wrapperForm: "strategy-vault" },
    ];
    const model = buildDependencyHubsModel({ cards, edges: publishedEdges, mcapMap: new Map([["coin-7", 100], ["coin-6", 100]]) });
    render(<DependencyHubsBoard model={model} />);
    const cells = within(screen.getByRole("table")).getAllByRole("row")[1].querySelectorAll("td");
    expect(cells[1].querySelector("p")!.textContent).toBe("$50.00 (known only)");
    expect(cells[2].textContent).toBe("Unavailable");
    expect(cells[3].textContent).toBe("Unavailable");
  });
  it("does not let a defunct or absent target make unknown live exposure measurable", () => {
    const publishedEdges = [{ ...edges[0], weight: null }, { ...edges[0], to: "retired" }, { ...edges[0], to: "absent" }];
    const model = buildDependencyHubsModel({ cards: [...cards, { id: "retired", name: "Retired", symbol: "R", isDefunct: true }], edges: publishedEdges, mcapMap: new Map([["coin-7", 100]]) });
    render(<DependencyHubsBoard model={model} />);
    const cells = within(screen.getByRole("table")).getAllByRole("row")[1].querySelectorAll("td");
    expect(cells[1].querySelector("p")!.textContent).toBe("Unavailable");
  });
  it("lists live-state upstreams and chips their board rows", () => {
    const states = new Map([
      ["coin-0", [{ kind: "pre-launch" as const }, { kind: "critical" as const, notice: { type: "danger" as const, title: "Halted" } }]],
      ["coin-7", [{ kind: "dews" as const, band: "ALERT" as const }]],
    ]);
    const { container, unmount } = render(<LiveIncidentsUpstream model={model} coinStates={states} />);
    const rows = within(container).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    for (const text of ["Coin 0", "Critical notice · Halted", "1 direct dependent · 100% from C7", "$100.00"]) expect(rows[0].textContent).toContain(text);
    unmount();
    render(<DependencyHubsBoard model={model} coinStates={states} />);
    expect([...document.querySelectorAll("[data-coin-state]")].map(chip => chip.closest("tr")?.textContent?.includes("Coin 0"))).toEqual([true]);
    // Deadlines, like pre-launch, are scheduled, not incidents.
    const deadline = { kind: "deadline" as const, notice: { type: "warning" as const, title: "M", deadline: "2026-12-01" }, daysToDeadline: 13 };
    expect(render(<LiveIncidentsUpstream model={model} coinStates={new Map([["coin-1", [deadline]]])} />).container.textContent).toBe("");
  });
  it("caps LiveIncidentsUpstream to top 3 rows with a Show all toggle and styled Trace exposure pills", () => {
    const onExposure = vi.fn();
    const states = new Map(
      cards.slice(0, 5).map((card) => [
        card.id,
        [{ kind: "dews" as const, band: "ALERT" as const }],
      ]),
    );
    const { container } = render(<LiveIncidentsUpstream model={model} coinStates={states} onExposure={onExposure} />);
    expect(container.textContent).toContain("5 published upstreams are in an exceptional state now");
    expect(within(container).getAllByRole("listitem")).toHaveLength(3);
    const traceBtn = within(container).getByRole("button", { name: "Trace exposure from Coin 0" });
    expect(traceBtn.textContent).toContain("Trace exposure →");
    fireEvent.click(traceBtn);
    expect(onExposure).toHaveBeenCalledWith("coin-0");
    const toggle = within(container).getByRole("button", { name: /Show all 5/ });
    fireEvent.click(toggle);
    expect(within(container).getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(within(container).getByRole("button", { name: /Show top 3/ }));
    expect(within(container).getAllByRole("listitem")).toHaveLength(3);
  });
  it("does not publish a board for a graph with no dependents", () => {
    const model = buildDependencyHubsModel({ cards, edges: [], mcapMap: new Map() });
    const { container } = render(<DependencyHubsBoard model={model} />);
    expect(container.textContent).toBe("");
  });

});

describe("Shared failure domains", () => {
  const supplyOf: SupplyOf = id => ({ usd: id === "a" ? 100 : 50, asOf: 1790726400, basis: id === "a" ? "publication-circulating" : "market-cap-proxy" });
  const cards = [{ id: "a", name: "Alpha", symbol: "AAA" }, { id: "b", name: "Beta", symbol: "BBB" }];
  const groups: SharedFailureDomainGroups = [{ id: "mint-control:operator", kind: "mint-control", key: "operator", memberAssetIds: ["a", "b"], pricedEffectsIncomplete: true, pricedEffects: [{ assetId: "a", capIndices: [0], deploymentAdjustmentIndices: [0], resolvedCaps: [{ kind: "mint-integrity", limit: 55 }], resolvedAdjustments: [{ scoreBefore: 80, scoreAfter: 72, adjustmentPoints: 8 }] }] }];


  describe("SharedFailureDomainsBoard", () => {
    it("distinguishes unpublished domains from an empty published census", () => {
      const { rerender } = render(<SharedFailureDomainsBoard groups={null} cards={cards} supplyOf={supplyOf} />);
      expect(screen.getByText(/were not published for this generation/)).toBeTruthy();
      expect(screen.queryByRole("table")).toBeNull();
      rerender(<SharedFailureDomainsBoard groups={[]} cards={cards} supplyOf={supplyOf} />);
      expect(screen.getByText(/published census contains no groups/)).toBeTruthy();
      expect(screen.queryByText(/were not published/)).toBeNull();
    });
    it("shows member links, supply provenance, published cap prices and the incomplete warning", () => {
      render(<SharedFailureDomainsBoard groups={groups} cards={cards} supplyOf={supplyOf} />);
      const table = screen.getByRole("table");
      expect(within(table).getByText("Mint control")).toBeTruthy();
      expect(within(table).getByText("$150.00")).toBeTruthy();
      expect(within(table).getByText(/1 publication-bound supplies; 1 market caps/)).toBeTruthy();
      expect(screen.getByRole("link", { name: "BBB" }).getAttribute("href")).toBe("/stablecoin/b");
      expect(within(table).getByText("mint-integrity cap: 55")).toBeTruthy();
      expect(within(table).getByText("Deployment adjustment: 80 → 72 (8 points)")).toBeTruthy();
      expect(within(table).getByText(/Priced effects incomplete: an evaluated structural signal/)).toBeTruthy();
    });
    it("discloses unavailable references without implying a zero effect or using prohibited copy", () => {
      const unresolved = [{ ...groups[0], pricedEffects: [{ assetId: "a", capIndices: [0], deploymentAdjustmentIndices: [] }] }];
      const { container } = render(<SharedFailureDomainsBoard groups={unresolved} cards={cards} supplyOf={supplyOf} />);
      expect(screen.getByText(/Some referenced cap or deployment adjustment values are unavailable/)).toBeTruthy();
      expect(container.textContent).not.toMatch(/likely impact|at risk|expected loss|coins fail|\bsafe\b|\bshock\b|\bscenario\b/i);
      expect(screen.getByText("Shared control or custody identity across tracked coins; not an additive loss estimate")).toBeTruthy();
    });
    it("links validated entity:<id> failure domains to /entities/<id>/ and keeps non-entity keys plain text", () => {
      const domainGroups: SharedFailureDomainGroups = [
        { id: "reserve-custodian:entity:bny-mellon-na", kind: "reserve-custodian", key: "entity:bny-mellon-na", memberAssetIds: ["a", "b"] },
        { id: "reserve-custodian:entity:unregistered", kind: "reserve-custodian", key: "entity:unregistered", memberAssetIds: ["a", "b"] },
        { id: "mint-control:mint-admin:operator", kind: "mint-control", key: "mint-admin:operator", memberAssetIds: ["a", "b"] },
      ];
      render(
        <SharedFailureDomainsBoard
          groups={domainGroups}
          cards={cards}
          supplyOf={supplyOf}
          entityNamesById={{ "bny-mellon-na": "BNY Mellon" }}
        />,
      );
      const entityLink = screen.getByRole("link", { name: "BNY Mellon" });
      expect(entityLink.getAttribute("href")).toMatch(/^\/entities\/bny-mellon-na\/?$/);
      expect(screen.getByText("entity:bny-mellon-na")).toBeTruthy();
      expect(screen.getByText("entity:unregistered")).toBeTruthy();
      expect(screen.queryByRole("link", { name: /unregistered/ })).toBeNull();
      expect(screen.getByText("mint-admin:operator")).toBeTruthy();
      expect(screen.queryByRole("link", { name: /mint-admin:operator/ })).toBeNull();
    });
  });
});
