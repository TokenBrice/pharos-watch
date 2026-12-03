// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { YieldCoinIndex } from "@/components/yield/coin-index";
import { CLIENT_ACTIVE_TOKENIZED_FUND_IDS } from "@shared/lib/stablecoins/aggregate-client-registry";
import { YieldSourceBoard } from "@/components/yield/yield-source-board";
import { ReferenceRatesStrip } from "@/components/yield/reference-rates-strip";
import { buildYieldSourceBoardModel } from "@/lib/yield-source-board-model";
import { makeAltYieldSource, makeYieldProvenance, makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";

function makeBoardRanking(overrides = {}) {
  return makeYieldRanking({
    altSources: [makeAltYieldSource()],
    provenance: makeYieldProvenance({
      confidenceTier: "deterministic",
      sourceSwitch: true,
      previousBestSourceKey: "previous-source",
      anomalies: ["low-source-tvl"],
    }),
    ...overrides,
  });
}

describe("YieldSourceBoard", () => {
  afterEach(cleanup);

  it("keeps source mix visible alongside unavailable Safety coverage", () => {
    const rankings = [makeBoardRanking()];
    render(<>
      <YieldSourceBoard model={buildYieldSourceBoardModel(rankings)} />
      <ReferenceRatesStrip safetySnapshot={{
        kind: "degraded",
        coverageRatio: null,
        coveredCount: 0,
        trackedCount: null,
        reason: "safety-score-publication-missing",
        safetyScoreIdentity: null,
      }} />
    </>);

    expect(screen.getByRole("heading", { name: "Source mix in the current view" })).toBeTruthy();
    const referenceRates = within(screen.getByRole("region", { name: "Reference benchmark per currency" }));
    expect(referenceRates.getByText("Safety coverage unavailable")).toBeTruthy();
    expect(referenceRates.queryByText(/^(0|100)%$/)).toBeNull();
  });

  beforeAll(() => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });


  it("discloses bounded composition and unavailable anomalies on the summary path", () => {
    const rankings = [makeBoardRanking({
      provenance: null,
      altSources: Array.from({ length: 10 }, (_, i) => makeAltYieldSource({ sourceKey: `alt-${i}` })),
    })];
    const summary = projectYieldRankingsSummary({ rankings, riskFreeRate: 4, scalingFactor: 8, medianApy: null, updatedAt: 1_800_000_000 });
    render(<YieldSourceBoard model={buildYieldSourceBoardModel(summary.rankings)} />);
    expect(screen.getByText(/Lanes show 9 of 11 sources/)).toBeTruthy();
    expect(screen.getByText(/Anomaly evidence unavailable for 1 chosen source/)).toBeTruthy();
    expect(screen.queryByText(/Counts every chosen source plus retained alternates/)).toBeNull();
  });

});

describe("YieldCoinIndex", () => {
  it("renders yield-bearing stablecoin groups while excluding tokenized funds", () => {
    render(<YieldCoinIndex />);
    const links = screen.getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      const href = new URL(link.getAttribute("href")!, window.location.origin);
      expect(href.pathname).toMatch(/^\/yield\/coin\/?$/);
      const id = href.searchParams.get("id")!;
      expect(id).toBeTruthy();
      expect(CLIENT_ACTIVE_TOKENIZED_FUND_IDS.has(id)).toBe(false);
    }
  });
});
