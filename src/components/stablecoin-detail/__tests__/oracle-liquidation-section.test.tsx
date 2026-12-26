// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { render, within } from "@testing-library/react";
import { CONTROL_COMPONENT_ROLE_LABELS } from "@shared/lib/classification";
import {
  ORACLE_REVIEW_COPY,
  ORACLE_TIER_POLICY_BANDS,
  type OracleBranchClientRow,
  type OracleRiskClientSummary,
} from "@/lib/stablecoin-detail-oracle-client";
import { OracleLiquidationSection, sortOracleBranchesForDisplay } from "../oracle-liquidation-section";
import {
  ETH_USD_ORACLE_FEED as ETH_USD_FEED,
  makeOracleBranch as branch,
  makeRolesWithOracle as rolesWithOracle,
  ORACLE_BRANCHES as BRANCHES,
  ORACLE_NOT_APPLICABLE_FIXTURE as NOT_APPLICABLE,
  ORACLE_PRICE_FEED_FIXTURE as PRICE_FEED,
  ORACLE_SUMMARY_FIXTURE as SUMMARY,
} from "@/test/fixtures/detail-cards";

function ladder(container: HTMLElement): Element | null {
  return container.querySelector('[role="img"][aria-label*="published oracle tier order"]');
}

function pricePath(container: HTMLElement): Element | null {
  return container.querySelector('[role="img"][aria-label^="Price path"]');
}

describe("OracleLiquidationSection", () => {
  it.each(["Verified", "Probable", "Limited", "Unknown"])(
    "names authored oracle review confidence distinctly (%s)",
    (confidenceLabel) => {
      const view = render(<OracleLiquidationSection summary={{ ...PRICE_FEED, confidenceLabel }} />);
      const chip = view.getByText(`Oracle review: ${confidenceLabel}`);
      expect(chip.getAttribute("title")).toBe(ORACLE_REVIEW_COPY.description);
      expect(chip.getAttribute("title")).toBe(
        "The reviewer's confidence in the oracle-profile evidence, not a count of Safety Score inputs.",
      );
      expect(view.queryByText(`Confidence: ${confidenceLabel}`)).toBeNull();
      view.unmount();
    },
  );

  it("renders nothing without an oracle summary", () => {
    expect(render(<OracleLiquidationSection summary={null} />).container.innerHTML).toBe("");
    expect(render(<OracleLiquidationSection />).container.innerHTML).toBe("");
  });

  it("tags the oracle component as limiting only when it sits at the Control minimum", () => {
    const limiting = render(<OracleLiquidationSection summary={PRICE_FEED} controlRoles={rolesWithOracle("limiting")} />);
    expect(limiting.container.querySelectorAll('[data-control-role="limiting"]')).toHaveLength(1);
    expect(limiting.container.textContent).toContain(CONTROL_COMPONENT_ROLE_LABELS.limiting);
    limiting.unmount();

    for (const role of ["eligible", "diagnostic"] as const) {
      const view = render(<OracleLiquidationSection summary={PRICE_FEED} controlRoles={rolesWithOracle(role)} />);
      expect(view.container.querySelector('[data-control-role="limiting"]')).toBeNull();
      expect(view.container.textContent).not.toContain(CONTROL_COMPONENT_ROLE_LABELS.limiting);
      view.unmount();
    }
  });

  it("reads a non-binding oracle component as a diagnostic, beside its score", () => {
    const { container } = render(
      <OracleLiquidationSection summary={PRICE_FEED} controlRoles={rolesWithOracle("diagnostic")} />,
    );
    expect(container.querySelector('[data-control-role="diagnostic"]')).not.toBeNull();
    expect(container.textContent).toContain(CONTROL_COMPONENT_ROLE_LABELS.diagnostic);
    expect(container.textContent).toContain("45");
  });

  it("falls back to the review's tier chip without a scored oracle component", () => {
    const withoutCard = render(<OracleLiquidationSection summary={PRICE_FEED} />);
    expect(withoutCard.container.querySelector("[data-control-role]")).toBeNull();
    // Header chip plus the aggregator station.
    expect(withoutCard.getAllByText(PRICE_FEED.tierLabel).length).toBeGreaterThanOrEqual(2);
    withoutCard.unmount();

    const unscored = render(<OracleLiquidationSection summary={PRICE_FEED} controlRoles={rolesWithOracle("excluded", null)} />);
    expect(unscored.container.querySelector("[data-control-role]")).toBeNull();
    expect(unscored.getAllByText(PRICE_FEED.tierLabel).length).toBeGreaterThanOrEqual(2);
  });

  it("lights the scored oracle tier on the published ladder", () => {
    const { container } = render(<OracleLiquidationSection summary={PRICE_FEED} controlRoles={rolesWithOracle("limiting")} />);
    const spectrum = ladder(container);
    expect(spectrum?.getAttribute("aria-label")).toContain("Privileged internal pricing");
    // The unknown band is a state, not a rung: the ladder counts only the quality rungs.
    expect(spectrum?.getAttribute("aria-label")).toContain(`band 1 of ${ORACLE_TIER_POLICY_BANDS.length - 1}`);
  });

  it("names the ladder the scored tier, so a mixed-tier coin's verdict keeps the reviewed tier", () => {
    // SUMMARY is reviewed as redundant-with-failover; the Control component scores privileged-internal-pricing.
    const { container, getAllByText } = render(
      <OracleLiquidationSection summary={SUMMARY} controlRoles={rolesWithOracle("limiting")} />,
    );
    const label = ladder(container)?.getAttribute("aria-label");
    expect(label).toMatch(/^Scored tier Privileged internal pricing: band 1 of /);
    expect(label).not.toContain("Oracle tier");
    // The verdict sentence is the authored review's, unchanged by the scored ladder.
    expect(getAllByText(SUMMARY.verdict!).length).toBeGreaterThanOrEqual(1);
  });

  it("keeps the oracle tier name on a ladder that lights the review's own tier", () => {
    for (const controlRoles of [undefined, rolesWithOracle("excluded", null)]) {
      const view = render(<OracleLiquidationSection summary={PRICE_FEED} controlRoles={controlRoles} />);
      expect(ladder(view.container)?.getAttribute("aria-label")).toMatch(/^Oracle tier Privileged internal pricing: band 1 of /);
      view.unmount();
    }
  });

  it("starts the path at the aggregator when the review names no source, saying why only in its name", () => {
    const { container } = render(<OracleLiquidationSection summary={PRICE_FEED} />);
    const path = pricePath(container)!;
    expect(path).not.toBeNull();
    expect(path.getAttribute("aria-label")).toContain("sources not itemized");
    expect(path.getAttribute("aria-label")).not.toContain("undisclosed");
    expect(path.textContent).not.toMatch(/Sources|—|Undisclosed/);
    expect(path.textContent).toMatch(/^Aggregator/);
  });

  it("names undisclosed sources for an opaque review and draws no unknown rung", () => {
    const { container } = render(
      <OracleLiquidationSection
        summary={{ ...PRICE_FEED, tier: "opaque-or-unknown", tierLabel: "Opaque / unknown" }}
      />,
    );
    const path = pricePath(container)!;
    expect(path.getAttribute("aria-label")).toContain("sources undisclosed");
    expect(path.textContent).not.toContain("Sources");
    // The dashed aggregator chip states the unknown tier; no ladder lights an "unknown" rung.
    expect(path.textContent).toContain("Opaque / unknown");
    expect(ladder(container)).toBeNull();
  });

  it("puts each stacked arrow under its station's chips, not centred across the column", () => {
    const { container } = render(<OracleLiquidationSection summary={SUMMARY} />);
    expect(pricePath(container)!.firstElementChild!.className).toContain("items-start");
  });

  it("names the reviewed providers and the liquidation engine for collateral pricing", () => {
    const { container } = render(<OracleLiquidationSection summary={SUMMARY} />);
    const path = pricePath(container)!;
    expect(path.textContent).toContain("Chainlink");
    expect(path.textContent).not.toContain("Undisclosed");
    expect(path.getAttribute("aria-label")).toContain("liquidation engine");
  });

  it("states a not-applicable review as one S14 line, with the rationale behind the closed provenance fold", () => {
    const { container } = render(<OracleLiquidationSection summary={NOT_APPLICABLE} variant="tile" />);
    const oracleModule = container.querySelector("section#oracle")!;
    expect(oracleModule.getAttribute("data-evidence-state")).toBe("not-applicable");
    expect(within(oracleModule as HTMLElement).getByRole("heading", { level: 3, name: NOT_APPLICABLE.title })).toBeTruthy();
    expect(ladder(container)).toBeNull();
    expect(pricePath(container)).toBeNull();
    expect(oracleModule.querySelector("[data-evidence-module]")).toBeNull();
    expect(oracleModule.textContent).toContain("Not applicable");
    expect(oracleModule.textContent?.toLowerCase()).toContain(NOT_APPLICABLE.tierLabel.toLowerCase());
    // The rationale and sources live in the one fold; the review date stays on the line.
    const fold = oracleModule.querySelector("details#oracle-review-notes")!;
    expect(fold.hasAttribute("open")).toBe(false);
    expect(fold.textContent).toContain(NOT_APPLICABLE.notApplicableRationale!);
    expect(fold.querySelector('a[href="https://example.com/contracts"]')).not.toBeNull();
    expect(oracleModule.textContent).toContain("Reviewed 2026-07-13");
  });

  it("sorts branches by debt share with unmeasured branches last, preserving curated order on ties", () => {
    const row = (id: string, debtSharePct: number | null) => ({ id, debtSharePct }) as unknown as OracleBranchClientRow;
    const sorted = sortOracleBranchesForDisplay([row("a", null), row("b", 20), row("c", 50), row("d", 20), row("e", null)]);
    expect(sorted.map((entry) => entry.id)).toEqual(["c", "b", "d", "a", "e"]);
  });

  it("tags every branch with its own reviewed tier", () => {
    const divergent: OracleRiskClientSummary = {
      ...SUMMARY,
      branches: [
        { ...BRANCHES[0]!, tier: "single-source-or-laggy", tierLabel: "Single-source / laggy" },
        BRANCHES[1]!,
      ],
      branchCount: 2,
    };
    const { container } = render(<OracleLiquidationSection summary={divergent} />);
    const rows = [...container.querySelectorAll('ul[aria-label="Oracle branches"] > li')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Single-source / laggy");
    expect(rows[1]!.textContent).toContain("Redundant + failover");
  });

  it("prints each branch's reviewed minimum collateral ratio, and a dash where none is reviewed", () => {
    const ranged: OracleRiskClientSummary = {
      ...SUMMARY,
      branches: [
        {
          ...BRANCHES[0]!,
          collateralParameters: [
            { ...BRANCHES[0]!.collateralParameters[0]!, minCrPct: 110 },
            { ...BRANCHES[0]!.collateralParameters[0]!, key: "weth:1", minCrPct: 150 },
          ],
        },
        BRANCHES[1]!,
      ],
      branchCount: 2,
    };
    const { container } = render(<OracleLiquidationSection summary={ranged} />);
    const [ranges, unreviewed] = [...container.querySelectorAll('ul[aria-label="Oracle branches"] > li')];
    expect(ranges!.textContent).toContain("Min CR");
    expect(ranges!.textContent).toContain("110–150%");
    expect(unreviewed!.textContent).toContain("not reviewed");
    expect(unreviewed!.textContent).not.toContain("0%");
  });

  it("falls back to the branches' max LTV when no minimum collateral ratio is reviewed", () => {
    const lending: OracleRiskClientSummary = {
      ...SUMMARY,
      branches: BRANCHES.map((entry) => ({
        ...entry,
        collateralParameters: entry.collateralParameters.map((parameter) => ({ ...parameter, minCrPct: null })),
      })),
    };
    const { container } = render(<OracleLiquidationSection summary={lending} />);
    const rows = [...container.querySelectorAll('ul[aria-label="Oracle branches"] > li')];
    expect(rows[0]!.textContent).toContain("Max LTV");
    expect(rows[0]!.textContent).toContain("90.9%");
    expect(rows[0]!.textContent).not.toContain("Min CR");
  });

  it("drops the share bars when no branch's debt share is measured, and says so", () => {
    const unmeasured: OracleRiskClientSummary = {
      ...SUMMARY,
      branches: BRANCHES.map((entry) => ({ ...entry, debtSharePct: null })),
    };
    const { container } = render(<OracleLiquidationSection summary={unmeasured} />);
    const list = container.querySelector('ul[aria-label="Oracle branches"]')!;
    expect(list.querySelector("[style]")).toBeNull();
    expect(list.textContent).not.toContain("debt share not measured");
    expect(container.textContent).toContain("debt shares not measured");
  });

  it("shows the oracle's price delay and the liquidation delay as separate facts", () => {
    const delayed: OracleRiskClientSummary = { ...SUMMARY, priceDelayLabel: "OSM", maxLiquidationDelayLabel: "none" };
    const { getByRole, getByText } = render(<OracleLiquidationSection summary={delayed} />);
    const facts = getByRole("group", { name: `${SUMMARY.title} facts` });
    expect(facts.textContent).toContain("Price delay");
    expect(facts.textContent).toContain("OSM");
    expect(facts.textContent).toContain("Liquidation delay");
    expect(facts.textContent).not.toContain("Liq. delay");
    // A wordy delay reads sentence case, never as a mono "NONE" error code.
    expect(getByText("None").className).not.toContain("uppercase");
  });

  it("draws only quality rungs, with hyphenated tier names that never break at the hyphen", () => {
    const { container } = render(<OracleLiquidationSection summary={SUMMARY} />);
    const ladder = container.querySelector("#oracle-visual [role='img']")!;
    expect(ladder.textContent).not.toMatch(/Opaque|Unknown/);
    expect(container.textContent).not.toMatch(/\(U \d+|cause unavailable/);
    expect(ladder.textContent).toContain("Single\u2011source");
    expect(ladder.textContent).not.toContain("Single-source");
  });

  it("states every fact in one sans style at the label's size", () => {
    const { getByRole } = render(
      <OracleLiquidationSection summary={{ ...SUMMARY, worstMaxLtvPct: 90.91, worstMinCrPct: 110, maxLiquidationDelayLabel: "none" }} />,
    );
    const facts = getByRole("group", { name: `${SUMMARY.title} facts` });
    const values = Array.from(facts.querySelectorAll(":scope > div > span:last-child"));
    expect(values.length).toBeGreaterThanOrEqual(3);
    for (const value of values) {
      expect(value.className).toContain("text-xs");
      expect(value.className).not.toMatch(/font-mono|uppercase/);
    }
    // The facts run the module's full width, like the branch table under them.
    expect(facts.closest("[class*='max-w-']")).toBeNull();
  });

  it("caps the inline branch rows at 5, sorted by debt share, with the rest in the detail fold", () => {
    const manyBranches = Array.from({ length: 8 }, (_, index) =>
      branch({ id: `branch-${index}`, label: `Branch ${index}`, debtSharePct: index === 7 ? null : 80 - index * 10 }),
    );
    const { container } = render(
      <OracleLiquidationSection summary={{ ...SUMMARY, branches: manyBranches, branchCount: manyBranches.length }} />,
    );
    const inline = container.querySelector('ul[aria-label="Oracle branches"]')!;
    expect([...inline.querySelectorAll(":scope > li")].map((row) => row.textContent)).toEqual([
      expect.stringContaining("Branch 0"),
      expect.stringContaining("Branch 1"),
      expect.stringContaining("Branch 2"),
      expect.stringContaining("Branch 3"),
      expect.stringContaining("Branch 4"),
    ]);
    const overflow = container.querySelector('details#oracle-feeds ul[aria-label="Additional oracle branches"]')!;
    expect(overflow.querySelectorAll(":scope > li")).toHaveLength(3);
    expect(overflow.textContent).toContain("Branch 7");
  });

  it("never draws an unmeasured debt share as a measured one", () => {
    const { container } = render(<OracleLiquidationSection summary={SUMMARY} />);
    const rows = [...container.querySelectorAll('ul[aria-label="Oracle branches"] > li')];
    const unmeasured = rows.find((row) => row.textContent?.includes("rETH branch"))!;
    expect(unmeasured.textContent).not.toMatch(/\d+%/);
    expect(unmeasured.querySelector("[style]")).toBeNull();
  });

  it("links resolved oracle providers and feed rows to /entities/[slug]/ outside role=img and buttons", () => {
    const { container } = render(
      <OracleLiquidationSection summary={{
        ...SUMMARY, providerEntities: [{ label: "Chainlink", entityId: "chainlink" }],
        feeds: [{ ...ETH_USD_FEED, providerEntityId: "chainlink", branchLabels: ["WETH branch"] }, { ...ETH_USD_FEED, key: "custom:eth", provider: "Unresolved Internal Feed", branchLabels: ["WETH branch"] }],
      }} />,
    );
    const pLink = within(container.querySelector("ul[aria-label='Oracle providers']") as HTMLElement).getByRole("link", { name: "Chainlink" });
    const fList = container.querySelector("ul[aria-label='Price feeds']") as HTMLElement;
    const fLink = within(fList).getByRole("link", { name: "Chainlink" });
    expect([pLink.getAttribute("href"), pLink.closest("button"), pLink.closest('[role="img"]'), fLink.getAttribute("href"), fLink.closest("button"), within(fList).queryByRole("link", { name: "Unresolved Internal Feed" })])
      .toEqual([expect.stringMatching(/^\/entities\/chainlink\/?$/), null, null, expect.stringMatching(/^\/entities\/chainlink\/?$/), null, null]);
  });

});
