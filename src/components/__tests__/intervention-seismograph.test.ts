// @vitest-environment jsdom

import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EVENT_CHART_COLORS, EVENT_LABELS } from "@shared/lib/classification";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BlacklistSummaryResponse } from "@shared/types/blacklist";
import { BLACKLIST_STABLECOINS, type BlacklistStablecoin } from "@shared/types/blacklist";
import { buildQuarterPoints, InterventionSeismograph } from "@/components/freezewatch/intervention-seismograph";

type QuarterlyEventPoint =
  BlacklistSummaryResponse["stats"]["perCoinQuarterlyEventTypes"][BlacklistStablecoin][number];

function makeStats(
  overrides: Partial<Record<BlacklistStablecoin, QuarterlyEventPoint[]>>,
): BlacklistSummaryResponse["stats"] {
  return {
    perCoinQuarterlyEventTypes: Object.fromEntries(
      BLACKLIST_STABLECOINS.map((symbol) => [symbol, overrides[symbol] ?? []]),
    ),
  } as BlacklistSummaryResponse["stats"];
}

afterEach(cleanup);

describe("buildQuarterPoints", () => {
  it("sorts quarter labels chronologically and merges matching quarters", () => {
    const points = buildQuarterPoints(
      makeStats({
        USDC: [
          { quarter: "Q1 '23", blacklist: 3, unblacklist: 0, destroy: 0 },
          { quarter: "Q4 '22", blacklist: 1, unblacklist: 0, destroy: 0 },
        ],
        USDT: [
          { quarter: "Q2 '17", blacklist: 2, unblacklist: 0, destroy: 0 },
          { quarter: "Q4 '22", blacklist: 0, unblacklist: 1, destroy: 4 },
          { quarter: "Q1 '26", blacklist: 5, unblacklist: 0, destroy: 0 },
        ],
      }),
    );

    expect(points.map((point) => point.quarter)).toEqual([
      "Q2 '17",
      "Q4 '22",
      "Q1 '23",
      "Q1 '26",
    ]);
    expect(points.find((point) => point.quarter === "Q4 '22")).toMatchObject({
      blacklist: 1,
      unblacklist: 1,
      destroy: 4,
      total: 6,
    });
  });

  it("keeps a producer payload key outside the compiled stablecoin list", () => {
    const stats = makeStats({});
    (stats.perCoinQuarterlyEventTypes as Record<string, QuarterlyEventPoint[]>).MNEE = [
      { quarter: "Q2 '26", blacklist: 0, unblacklist: 0, destroy: 2 },
    ];
    expect(buildQuarterPoints(stats)).toEqual([
      { quarter: "Q2 '26", blacklist: 0, unblacklist: 0, destroy: 2, total: 2 },
    ]);
  });
});

describe("InterventionSeismograph", () => {
  it.each([undefined, new Error("summary unavailable")])("withholds absent summary counts and offers retry (%s)", (error) => {
    const onRetry = vi.fn();
    render(createElement(InterventionSeismograph, {
      stats: undefined, chart: undefined, isLoading: false, error, onRetry,
    }));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Events tracked")).toBeNull();
    expect(screen.queryByText(/No freeze-ledger quarter data/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry intervention seismograph" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("keeps first-read loading distinct from unavailable and measured empty", () => {
    render(createElement(InterventionSeismograph, { stats: undefined, chart: undefined, isLoading: true }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Events tracked")).toBeNull();
    expect(screen.queryByText(/No freeze-ledger quarter data/)).toBeNull();
  });

  it("renders genuine zero only after a successful empty summary", () => {
    render(createElement(InterventionSeismograph, { stats: makeStats({}), chart: [], isLoading: false }));
    expect(screen.getByText("Events tracked").nextElementSibling?.textContent).toBe("0");
    expect(screen.getByText(/No freeze-ledger quarter data/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("preserves the measured total without a reader notice when a refresh fails over saved data", () => {
    render(createElement(InterventionSeismograph, {
      stats: makeStats({ USDC: [{ quarter: "Q1 '26", blacklist: 5, unblacklist: 1, destroy: 2 }] }),
      chart: [], isLoading: true, error: new Error("summary refresh failed"), onRetry: vi.fn(),
    }));
    expect(screen.getByText("Events tracked").nextElementSibling?.textContent).toBe("8");
    expect(screen.queryByText(/refresh failed/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes the authoritative event total and includes off-list payload quarters", () => {
    const stats = makeStats({});
    (stats.perCoinQuarterlyEventTypes as Record<string, QuarterlyEventPoint[]>).MNEE = [
      { quarter: "Q2 '26", blacklist: 0, unblacklist: 0, destroy: 2 },
    ];
    render(createElement(InterventionSeismograph, { stats, chart: [], isLoading: false, totalEvents: 10 }));
    expect(screen.getByText("Events tracked").nextElementSibling?.textContent).toBe("10");
    expect(screen.getByText("Largest wipe quarter").nextElementSibling?.textContent).toBe("Q2 '26");
  });

  it.each([[0, "0"], [-3, "-3"], [1_500, "1.5k"]] as const)("preserves finite count %s in the headline", (blacklist, expected) => {
    render(createElement(InterventionSeismograph, {
      stats: makeStats({ USDC: [{ quarter: "Q1 '26", blacklist, unblacklist: 0, destroy: 0 }] }),
      chart: [], isLoading: false,
    }));
    expect(screen.getByText("Events tracked").nextElementSibling?.textContent).toBe(expected);
  });

  it("shows unavailable rather than zero when the aggregate count overflows", () => {
    render(createElement(InterventionSeismograph, {
      stats: makeStats({ USDC: ["Q1 '26", "Q2 '26"].map((quarter) => ({
        quarter, blacklist: Number.MAX_VALUE, unblacklist: 0, destroy: 0,
      })) }),
      chart: [], isLoading: false,
    }));
    expect(screen.getByText("Events tracked").nextElementSibling?.textContent).toBe("N/A");
  });

  it("pairs each stacked count with its semantic label and color without changing layer order", () => {
    render(createElement(InterventionSeismograph, {
      stats: makeStats({ USDC: [{ quarter: "Q1 '26", blacklist: 3, unblacklist: 1, destroy: 2 }] }),
      chart: [],
      isLoading: false,
    }));

    const chart = screen.getByRole("slider", { name: "Quarterly intervention seismograph" });
    const titles = [...chart.querySelectorAll("rect title")];
    const counts = { blacklist: 3, unblacklist: 1, destroy: 2 };
    for (const [index, key] of (["destroy", "blacklist", "unblacklist"] as const).entries()) {
      expect(titles[index].textContent).toBe(`Q1 '26 · ${EVENT_LABELS[key]}: ${counts[key]}`);
      expect(titles[index].parentElement?.getAttribute("fill")).toBe(EVENT_CHART_COLORS[key]);
      const legendSwatch = screen.getByText(EVENT_LABELS[key]).querySelector("span") as HTMLElement;
      const expectedSwatch = document.createElement("span");
      expectedSwatch.style.backgroundColor = EVENT_CHART_COLORS[key];
      expect(legendSwatch.style.backgroundColor).toBe(expectedSwatch.style.backgroundColor);
    }
  });

  it("keeps quarter focus after pointer exit", () => {
    const { container } = render(
      createElement(InterventionSeismograph, {
        stats: makeStats({ USDC: [{ quarter: "Q4 '25", blacklist: 1, unblacklist: 0, destroy: 0 }, { quarter: "Q1 '26", blacklist: 120, unblacklist: 20, destroy: 10 }] }),
        chart: [],
        isLoading: false,
      }),
    );

    expect(container.querySelectorAll("[data-seismograph-ytick]").length).toBeGreaterThanOrEqual(2);
    const chart = screen.getByRole("slider", { name: "Quarterly intervention seismograph" });
    const quarterGroup = chart.querySelectorAll("g")[1];
    expect(quarterGroup).not.toBeNull();
    fireEvent.mouseEnter(quarterGroup!);
    fireEvent.focus(chart);
    fireEvent.mouseLeave(chart.parentElement!);
    expect(chart.getAttribute("aria-valuetext")).toContain("120");
    fireEvent.keyDown(chart, { key: "End" });
    expect(chart.getAttribute("aria-valuenow")).toBe(chart.getAttribute("aria-valuemax"));
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(chart.getAttribute("aria-valuetext")).toContain("freezes");
    fireEvent.mouseEnter(quarterGroup!);

    const tooltip = screen.getByTestId("seismograph-tooltip");
    expect(tooltip.textContent).toContain("Q1 '26");
    expect(tooltip.textContent).toContain("120");
    expect(tooltip.textContent).toContain("150");
  });
});
