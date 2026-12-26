import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { YIELD_LANDING_RISK_BUDGET, YIELD_RISK_BUDGET_MIN_SAFETY, YIELD_RISK_BUDGET_SPECS } from "@/lib/yield-view-config";
import { SiteSessionRequiredError } from "@/lib/api";
import { YieldClient } from "@/components/yield/yield-client";
import YieldPage from "./page";

const rankings = vi.hoisted(() => vi.fn((): object => ({ isLoading: true })));
vi.mock("next/dynamic", () => ({ default: () => ({ preview }: { preview?: React.ReactNode }) =>
  preview && <YieldClient preview={preview} /> }));
vi.mock("@/components/yield/yield-leaderboard", () => ({ YieldLeaderboard: () => null }));
vi.mock("@/hooks/api-hooks", () => ({
  useYieldRankingsSummary: rankings, useYieldAdapterManifest: () => ({}), usePegSummary: () => ({}),
  useStressSignals: () => ({}), useDepegResolver: () => ({}),
}));
vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

it("replaces the preview after a 401 even for empty live rankings", () => {
  const error = new SiteSessionRequiredError("/api/yield-rankings", 401, null);
  rankings.mockReturnValueOnce({ error }).mockReturnValueOnce({ data: { rankings: [] } });
  expect(renderToStaticMarkup(<YieldPage />)).toContain("yield-preview");
  expect(renderToStaticMarkup(<YieldPage />)).not.toContain("yield-preview");
});

describe("yield landing lead", () => {
  it("describes the Opportunistic band by its safety floor instead of a grade", () => {
    const html = renderToStaticMarkup(<YieldPage />);
    const landingSpec = YIELD_RISK_BUDGET_SPECS.find((spec) => spec.key === YIELD_LANDING_RISK_BUDGET)!;
    const landingFloor =
      YIELD_RISK_BUDGET_MIN_SAFETY[landingSpec.key as keyof typeof YIELD_RISK_BUDGET_MIN_SAFETY];

    expect(html.match(/<tr\b/g)).toHaveLength(6);
    expect(html).toMatch(/href="\/stablecoin\//);
    expect(html).toContain(landingSpec.label);
    expect(html).toContain(`safety score ${landingFloor}+`);
    expect(html).not.toMatch(/C-\s*or above/u);
    expect(landingSpec.description).toContain(`safety ${landingFloor}+`);
    expect(landingSpec.description).not.toMatch(/C-\s*safety/u);
  });

  it("enforces Q11 claim-safety copy, strips version prefixes, and includes Alerts header link", () => {
    const html = renderToStaticMarkup(<YieldPage />);

    expect(html).toContain("High grade, modest APY");
    expect(html).toContain("USD 3M T-Bill benchmark");
    expect(html).toContain("Alerts");
    expect(html).not.toContain("Play It Safe");
    expect(html).not.toMatch(/risk-free/i);
    expect(html).not.toMatch(/Safety Score V\d+/u);
  });
});
