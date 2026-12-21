// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { SelectorRecommendation } from "@shared/lib/selector";

import { SelectorShortlistCard } from "@/components/selector/selector-shortlist-card";
import { cleanupFrontendTest, expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";

const { trendHistory } = vi.hoisted(() => ({
  trendHistory: { data: [] as Array<{ date: number; price: number | null; circulatingUsd: number }> },
}));

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

vi.mock("@/hooks/use-stablecoins", () => ({
  useSupplyHistory: () => ({
    data: trendHistory.data,
    dataUpdatedAt: 1,
    isLoading: false,
    isSuccess: true,
    error: null,
  }),
}));

afterEach(() => {
  cleanupFrontendTest();
  trendHistory.data = [];
});

const baseRecommendation: SelectorRecommendation = {
  id: "usdc-usd-coin",
  symbol: "USDC",
  name: "USD Coin",
  rank: 1,
  score: 87,
  confidence: 58,
  components: [
    {
      key: "resilience",
      weight: 20,
      rawValue: 91,
      normalizedValue: 91,
      contribution: 18.2,
      redistributed: false,
    },
    {
      key: "dependencyRisk",
      weight: 17,
      rawValue: 88,
      normalizedValue: 88,
      contribution: 14.96,
      redistributed: false,
    },
  ],
  whyKeys: ["top-safety", "strong-resilience"],
  lowestSubDimension: {
    key: "decentralization",
    score: 45,
    contextKeys: [],
  },
  chainHints: { topByLiquidity: ["Ethereum"], topByYield: [], primary: "Ethereum" },
  isRecentListing: false,
  safetyGrade: "A",
  supplyUsd: 32_000_000_000,
  isBeta: true,
  profile: "treasury",
  recommendedSource: null,
  perInputStaleness: null,
};

describe("SelectorShortlistCard", () => {
  it.each([
    { symbol: "USD-OFF", prices: [0.8, 0.8, 0.8] },
    { symbol: "EUR", prices: [1.1, 1.15, 1.2] },
  ])("describes $symbol samples as price trajectory, never peg deviation", ({ symbol, prices }) => {
    trendHistory.data = prices.map((price, index) => ({
      date: 1_790_000_000 + index * 86_400, price, circulatingUsd: 1000,
    }));
    render(<SelectorShortlistCard rank={1} recommendation={{ ...baseRecommendation, symbol }}
      profile="treasury" isMobile={false} />);
    expectText("7d price");
    expectRole("img", { name: (name) => name.startsWith(`${symbol} 7-day price trajectory relative to latest observed price`) });
    expectNoText("7d peg");
    expectNoRole("img", { name: /current peg level|peg deviation/i });
  });

  it("keeps price gaps disconnected in the mobile price-only strip", () => {
    trendHistory.data = [0.8, null, 0.8].map((price, index) => ({
      date: 1_790_000_000 + index * 86_400, price, circulatingUsd: 1000,
    }));
    render(<SelectorShortlistCard rank={1} recommendation={baseRecommendation}
      profile="treasury" isMobile />);
    const price = screen.getByRole("img", { name: /7-day price trajectory relative to latest observed price/ });
    expect(price.querySelector("polyline, path")).toBeNull();
    expectNoText("30d supply");
  });


  it("renders evidence chip accessible text as screen-reader content", () => {
    render(
      <SelectorShortlistCard
        rank={1}
        recommendation={baseRecommendation}
        profile="treasury"
        isMobile={false}
      />,
    );

    expectText("Safety grade A");
    expectText("Resilience score 91 of 100");
  });

  it("renders an expandable effective score breakdown", () => {
    render(
      <SelectorShortlistCard
        rank={1}
        recommendation={{
          ...baseRecommendation,
          components: [
            ...baseRecommendation.components,
            {
              key: "dewsInverted",
              weight: 0,
              rawValue: null,
              normalizedValue: null,
              contribution: 0,
              redistributed: true,
            },
          ],
        }}
        profile="treasury"
        isMobile={false}
      />,
    );

    expectText(/Score breakdown/i);
    expectText(/effective per-coin weights/i);
    // After the mono/tabular pass, numbers live in nested <span>s, so use
    // normalizer-aware matchers that flatten descendant text content.
    const breakdown = screen.getByText(/Score breakdown/i).closest("details") as HTMLElement;
    expect(breakdown.textContent).toMatch(/Weight\s*20\s*%/);
    expect(breakdown.textContent).toMatch(/Normalized\s*91/);
    expect(breakdown.textContent).toMatch(/\+18\.2\s*pts/);
    expect(breakdown.textContent).toMatch(/Redistributed/);
  });

  it("discloses yield rail risk and freshness", () => {
    render(
      <SelectorShortlistCard
        rank={1}
        recommendation={{
          ...baseRecommendation,
          profile: "yield",
          recommendedSource: {
            protocol: "Aave",
            chain: "Ethereum",
            apy30d: 5.4,
            pharosYieldScore: 82,
            sourceRiskTier: "mid",
            freshness: { capturedAt: 1_700_000_000_000, ageSeconds: 180 },
          },
          perInputStaleness: null,
        }}
        profile="yield"
        isMobile={false}
        yieldInspectionHref="/stablecoin/usdc-usd-coin/yield/"
      />,
    );

    expectText(/Source risk: mid/i);
    expectText(/Data freshness: 3m old/i);
    expect(screen.getByRole("link", { name: /Inspect on Yield Intelligence/i }).getAttribute("href")).toBe(
      "/stablecoin/usdc-usd-coin/yield/",
    );
  });

  it.each([false, true])("shows Trading input ages as neutral provenance (mobile=%s)", (isMobile) => {
    const trading = { ...baseRecommendation, profile: "trading" as const };
    const { container, rerender } = render(
      <SelectorShortlistCard rank={1} recommendation={{ ...trading, perInputStaleness: { pegSummary: 361, dexTvl: 90 } }}
        profile="trading" isMobile={isMobile} />,
    );
    expectText("Oldest input");
    expectText("6m");
    expectText("Oldest input 6 minutes old when results were computed");
    expect(container.textContent).not.toMatch(/Stale|Freshness|freshness watch/);
    expect(screen.getByLabelText("Profile-conditioned evidence").innerHTML).not.toContain("state-warn");

    for (const [age, text] of [[0, "0s"], [60, "1m"], [120, "2m"], [360, "6m"]] as const) {
      rerender(
        <SelectorShortlistCard rank={1} recommendation={{ ...trading, perInputStaleness: { pegSummary: age } }}
          profile="trading" isMobile={isMobile} />,
      );
      expectText(text);
    }
  });

  it("falls back to the DEWS chip when no Trading input ages are carried", () => {
    render(
      <SelectorShortlistCard rank={1}
        recommendation={{
          ...baseRecommendation, profile: "trading", perInputStaleness: {},
          components: [...baseRecommendation.components,
            { key: "dewsInverted", weight: 10, rawValue: 12, normalizedValue: 88, contribution: 8.8, redistributed: false }],
        }}
        profile="trading" isMobile={false} />,
    );
    expectNoText("Oldest input");
    expectText("DEWS stress Calm, score 12 of 100. Lower is better.");
    expectText("Calm 12");
  });
});
