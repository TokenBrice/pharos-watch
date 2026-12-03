// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { YieldAccessStructure } from "@/components/yield/yield-access-structure";
import { YieldChangeAttributionCard } from "@/components/yield/yield-change-attribution-card";
import { YieldSourceRiskBar } from "@/components/yield/yield-source-risk-bar";
import { YieldWatchlistStar } from "@/components/yield/yield-watchlist-star";
import { YieldApiWarnings } from "@/components/yield/yield-data-health";
import {
  PysHistorySparkline,
  type PysHistorySparklinePoint,
} from "@/components/yield/pys-history-sparkline";
import { CHART_GREEN } from "@/lib/chart-colors";
import { YieldRiskBudgetSlider } from "@/components/yield/yield-risk-budget-slider";
import type { YieldRiskBudgetStop } from "@/lib/yield-view-model";

describe("YieldApiWarnings", () => {
  afterEach(cleanup);

  it("keeps safety-hydration fallbacks operator-only and shows other API warnings", () => {
    const { container, rerender } = render(<YieldApiWarnings warnings={[
      { code: "yield-safety-hydration-stale", message: "Serving the last coherent published safety snapshot." },
      { code: "yield-safety-hydration-degraded", message: "Live safety hydration is degraded.", reasons: ["v9-held"] },
    ]} />);
    expect(container.textContent).toBe("");

    rerender(<YieldApiWarnings warnings={[{ code: "yield-new-advisory", message: "Rankings advisory." }]} />);
    expect(screen.getByLabelText("Yield API warnings").textContent).toContain("Rankings advisory.");
  });
});

describe("YieldAccessStructure", () => {
  afterEach(cleanup);

  it.each([
    [undefined, "Unknown"],
    [null, "Unknown"],
    [0, "0 min"],
    [1, "<1 min"],
    [29, "<1 min"],
    [59, "<1 min"],
    [60, "1 min"],
    [3_599, "60 min"],
    [3_600, "1 hr"],
    [5_400, "1.5 hr"],
    [86_400, "1 days"],
    [129_600, "1.5 days"],
  ] as const)("displays withdrawal delay %s as %s", (withdrawalDelaySeconds, expected) => {
    render(<YieldAccessStructure sourceRisk={{ withdrawalDelaySeconds }} />);
    expect(screen.getByText("Withdrawal delay").nextElementSibling?.textContent).toBe(expected);
  });
});

describe("YieldChangeAttributionCard", () => {
  it("does not label a source-switch delta as a 30d APY impact", () => {
    const { container } = render(
      <YieldChangeAttributionCard
        attribution={{
          attribution: "source-switch",
          confidence: "medium",
          headline: "Source switched from Aave (+1.2pp impact).",
          largestDelta: { value: 1.2, ts: Date.UTC(2026, 9, 1) },
          sourceSwitchDetail: { previousSourceKey: "aave", previousSourceLabel: "Aave", apy30dDelta: 1.2 },
        }}
      />,
    );

    expect(container.textContent).toContain("impact on APY.");
    expect(container.textContent).not.toContain("impact on 30d APY");
  });
});

describe("YieldSourceRiskBar", () => {
  it("renders unavailable state for null score", () => {
    render(<YieldSourceRiskBar score={null} />);
    expect(screen.getByLabelText("Source-risk score unavailable")).toBeTruthy();
  });

  it("renders aria label for score 0", () => {
    render(<YieldSourceRiskBar score={0} />);
    expect(screen.getByLabelText("Source-risk score: 0 of 100")).toBeTruthy();
  });

  it("renders aria label for score 100", () => {
    render(<YieldSourceRiskBar score={100} />);
    expect(screen.getByLabelText("Source-risk score: 100 of 100")).toBeTruthy();
  });
});

describe("YieldWatchlistStar", () => {
  const STORAGE_KEY = "pharos-watchlist-v1";
  const gtag = vi.fn();

  beforeEach(() => {
    window.localStorage.clear();
    window.gtag = gtag;
  });

  afterEach(() => {
    window.localStorage.removeItem(STORAGE_KEY);
    gtag.mockReset();
    delete window.gtag;
  });

  it("toggles to aria-pressed true after click and persists to storage", async () => {
    render(<YieldWatchlistStar stablecoinId="usdc-circle" symbol="USDC" />);
    const button = await screen.findByRole("button", { name: "Add USDC to watchlist" });

    fireEvent.click(button);

    const toggled = await screen.findByRole("button", { name: "Remove USDC from watchlist" });
    expect(toggled.getAttribute("aria-pressed")).toBe("true");
    expect(toggled.getAttribute("data-active")).toBe("true");

    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
      expect(stored).toEqual(["usdc-circle"]);
    });
    expect(gtag).toHaveBeenCalledWith("event", "yield_watchlist_changed", {
      action: "added",
      coin_id: "usdc-circle",
    });
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TS = 1_700_000_000_000;

function buildPoints(
  count: number,
  valueFn: (i: number) => number | null | undefined,
): PysHistorySparklinePoint[] {
  return Array.from({ length: count }, (_, i) => ({
    ts: BASE_TS + i * DAY_MS,
    pysAtPublish: valueFn(i),
  }));
}


describe("PysHistorySparkline", () => {
  it("renders the collecting placeholder when fewer than 7 non-null points exist", () => {
    const history = buildPoints(5, (i) => 50 + i);
    const { container } = render(<PysHistorySparkline history={history} />);
    expect(container.querySelector("polyline")).toBeNull();
    expect(screen.getByTestId("pys-sparkline-placeholder").textContent).toContain(
      "PYS history collecting",
    );
  });

  it("breaks SVG segments across unavailable scores without counting gaps as measurements", () => {
    const tooFew = render(<PysHistorySparkline history={buildPoints(10, (i) => i % 2 === 0 ? 60 : null)} />);
    expect(tooFew.container.querySelector("polyline")).toBeNull();
    expect(screen.getByTestId("pys-sparkline-placeholder")).toBeDefined();
    cleanup();

    const history = buildPoints(12, (i) => {
      if (i === 0 || i === 5) return null;
      if (i === 6 || i === 11) return undefined;
      return 50 + i;
    });
    const { container } = render(<PysHistorySparkline history={history} />);
    const segments = [...container.querySelectorAll("polyline")];
    expect(segments).toHaveLength(2);
    expect(segments.map((segment) => segment.getAttribute("points")?.split(" ").length)).toEqual([4, 4]);
    expect(segments.every((segment) => segment.getAttribute("stroke") === CHART_GREEN)).toBe(true);
    expect(screen.getByRole("img").getAttribute("aria-label")).toContain("starts at 51, ends at 60, ranges 51 to 60");
    expect(screen.getByText("PYS 60 (+9)")).toBeDefined();
  });

  it("never connects isolated measurements across alternating NR observations", () => {
    const history = Array.from({ length: 16 }, (_, i) => ({
      ts: BASE_TS + i * 60 * 60 * 1000,
      pysAtPublish: i % 2 === 0 ? 50 + i : null,
    }));
    const { container } = render(<PysHistorySparkline history={history} />);
    expect(container.querySelectorAll("polyline")).toHaveLength(0);
    expect(screen.getByText("PYS 64 (+14)")).toBeDefined();
  });

  it("labels the observed span, not the requested window, when data is shorter (E22)", () => {
    const history: PysHistorySparklinePoint[] = Array.from({ length: 8 }, (_, i) => ({
      ts: BASE_TS + i * 60 * 60 * 1000, // hourly points: 7h span
      pysAtPublish: 50 + i,
    }));
    render(<PysHistorySparkline history={history} />);
    const svg = screen.getByRole("img");
    const label = svg.getAttribute("aria-label") ?? "";
    expect(label).toContain("1-day PYS history");
    expect(label).not.toContain("30-day PYS history");
  });
});

const stops: YieldRiskBudgetStop[] = [
  { key: "conservative", label: "Conservative", description: "A- safety", count: 3, active: false, overrides: { minSafety: 80 } },
  { key: "balanced", label: "Balanced", description: "B safety", count: 19, active: true, overrides: { minSafety: 70 } },
  { key: "opportunistic", label: "Opportunistic", description: "safety 50+", count: 70, active: false, overrides: { minSafety: 50 } },
  { key: "all", label: "All", description: "Show all rows", count: 163, active: false, overrides: {} },
];

const unmatchedStops: YieldRiskBudgetStop[] = stops.map((stop) => ({ ...stop, active: false }));

describe("YieldRiskBudgetSlider", () => {
  it("renders a segmented Risk tolerance bar with inline safety thresholds and row counts", () => {
    render(<YieldRiskBudgetSlider stops={stops} onSelect={vi.fn()} />);

    const conservative = screen.getByRole("button", { name: /Conservative/ });
    const balanced = screen.getByRole("button", { name: /Balanced/ });
    const opportunistic = screen.getByRole("button", { name: /Opportunistic/ });
    const all = screen.getByRole("button", { name: /^All/ });

    expect(conservative.textContent).toContain("≥80");
    expect(conservative.textContent).toContain("(3)");
    expect(balanced.textContent).toContain("≥70");
    expect(balanced.getAttribute("aria-pressed")).toBe("true");
    expect(balanced.getAttribute("data-active")).toBe("true");
    expect(opportunistic.textContent).toContain("≥50");
    expect(all.textContent).not.toContain("≥");
  });

  it("calls onSelect with the clicked stop key", () => {
    const onSelect = vi.fn();
    render(<YieldRiskBudgetSlider stops={stops} onSelect={onSelect} />);

    fireEvent.click(screen.getByRole("button", { name: /Opportunistic/ }));
    expect(onSelect).toHaveBeenCalledWith("opportunistic");
  });

  it("treats clicking the already-active stop as a no-op", () => {
    const onSelect = vi.fn();
    render(<YieldRiskBudgetSlider stops={stops} onSelect={onSelect} />);

    fireEvent.click(screen.getByRole("button", { name: /Balanced/ }));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("renders Custom state when no stop is active and allows selecting All", () => {
    const onSelect = vi.fn();
    render(<YieldRiskBudgetSlider stops={unmatchedStops} onSelect={onSelect} />);

    expect(screen.getByText("Custom")).toBeTruthy();
    expect(document.querySelector('[data-active="true"]')).toBeNull();
    expect(document.querySelectorAll('[data-active="false"]').length).toBe(stops.length);

    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    expect(onSelect).toHaveBeenCalledWith("all");
  });
});
