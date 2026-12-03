// @vitest-environment jsdom

import { cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildBlacklistChartModel,
  getBlacklistChartCoins,
  getBlacklistTooltipSummary,
  BlacklistChart,
} from "@/components/freezewatch/blacklist-chart";
import type { QuarterlyStackedBarChart } from "@/components/chart-primitives/quarterly-stacked-bar-chart";
import type { BlacklistSummaryResponse } from "@shared/types/blacklist";
import { BlacklistDetailChart } from "@/components/stablecoin-detail/blacklist-detail-chart";
import { EVENT_LABELS } from "@shared/lib/classification";

const { quarterlyChartMock } = vi.hoisted(() => ({
  quarterlyChartMock: vi.fn<(props: FrameProps) => ReactNode>(),
}));

vi.mock("@/components/chart-primitives/quarterly-stacked-bar-chart", () => ({
  QuarterlyStackedBarChart: quarterlyChartMock,
}));

describe("getBlacklistTooltipSummary", () => {
  beforeEach(() => {
    quarterlyChartMock.mockReturnValue(null);
  });

  afterEach(() => {
    quarterlyChartMock.mockReset();
  });

  it("excludes the total series from issuer rows and uses it for the summary total", () => {
    const summary = getBlacklistTooltipSummary([
      { dataKey: "USDT", value: 638_490_000, color: "#1" },
      { dataKey: "USDC", value: 5_540_000, color: "#2" },
      { dataKey: "total", value: 644_040_000, color: "#3" },
    ]);

    expect(summary.rows).toHaveLength(2);
    expect(summary.rows.map((row) => row.dataKey)).toEqual(["USDT", "USDC"]);
    expect(summary.total).toBe(644_040_000);
  });

  it("falls back to summing issuer rows when no total series is present", () => {
    const summary = getBlacklistTooltipSummary([
      { dataKey: "USDT", value: 10_000, color: "#1" },
      { dataKey: "USDC", value: 5_000, color: "#2" },
    ]);

    expect(summary.rows).toHaveLength(2);
    expect(summary.total).toBe(15_000);
  });

  it("derives rendered chart coins from all supported non-zero series", () => {
    const coins = getBlacklistChartCoins([
      {
        quarter: "Q2 '26",
        USDT: 0,
        USDC: 0,
        PYUSD: 0,
        USD1: 0,
        PAXG: 0,
        XAUT: 0,
        USDG: 0,
        RLUSD: 0,
        U: 0,
        USDTB: 0,
        A7A5: 0,
        FDUSD: 0,
        BRZ: 125,
        AUSD: 0,
        EURI: 0,
        USDQ: 0,
        USDO: 0,
        USDX: 0,
        AID: 0,
        TGBP: 0,
        EURC: 0,
        BUIDL: 250,
        total: 375,
      },
    ]);

    expect(coins).toEqual(["BRZ", "BUIDL"]);
  });

  it("collapses more than 5 active coins into top-5 plus an Other rollup without a bar-slicing Total spline", () => {
    const chart = [
      {
        quarter: "Q1 '26",
        USDT: 500,
        USDC: 300,
        PAXG: 200,
        XAUT: 150,
        USDG: 100,
        PYUSD: 50,
        FDUSD: 30,
        BRZ: 20,
        total: 1_350,
      },
    ] as unknown as BlacklistSummaryResponse["chart"];

    const model = buildBlacklistChartModel(chart);
    expect(model.topCoins).toEqual(["USDT", "USDC", "PAXG", "XAUT", "USDG"]);
    expect(model.otherCoins).toEqual(["PYUSD", "FDUSD", "BRZ"]);
    expect(model.seriesKeys).toEqual(["USDT", "USDC", "PAXG", "XAUT", "USDG", "Other"]);
    expect(model.rows[0]).toMatchObject({ quarter: "Q1 '26", USDT: 500, Other: 100, total: 1_350 });

    render(createElement(BlacklistChart, { chart, isLoading: false }));

    const legend = screen.getByTestId("blacklist-chart-legend");
    expect(legend.textContent).toContain("USDT");
    expect(legend.textContent).toContain("Other (3)");
    expect(legend.textContent).not.toContain("PYUSD");
    expect(legend.textContent).not.toContain("Total");

    expect(quarterlyChartMock).toHaveBeenCalledOnce();
    const props = quarterlyChartMock.mock.calls[0]![0];
    expect(props.series.map((s) => s.dataKey)).toEqual(["USDT", "USDC", "PAXG", "XAUT", "USDG", "Other"]);
    expect(props.children).toBeUndefined();
    expect(props.yAxis.width).toBe(62);
    expect(props.yAxis.tickFormatter!(1_000, 0)).toBe("$1K");
    expect(props.ariaLabel).toContain("showing 1 quarters");
    expect(props.height).toBe("h-[220px] sm:h-[280px]");
    expect(isValidElement(props.tooltipContent)).toBe(true);
  });

  it("renders a bar-variant ChartSkeleton while loading", () => {
    const { container } = render(createElement(BlacklistChart, { chart: undefined, isLoading: true }));
    expect(container.querySelector('[data-chart-skeleton-variant="bars"]')).not.toBeNull();
  });

  it("shows an unavailable notice instead of the empty-ledger copy when the summary read fails", () => {
    render(createElement(BlacklistChart, { chart: undefined, isLoading: false, error: new Error("summary down") }));

    expect(screen.getByRole("alert").textContent).toContain(
      "Freeze ledger chart is temporarily unavailable. No status claim is being made.",
    );
    expect(screen.queryByText("No valued freeze-ledger snapshots to chart.")).toBeNull();
    expect(quarterlyChartMock).not.toHaveBeenCalled();
  });

  it("scopes empty valued snapshots without claiming empty event history", () => {
    render(createElement(BlacklistChart, { chart: [], isLoading: false }));

    expect(screen.getByText("No valued freeze-ledger snapshots to chart.")).toBeTruthy();
    expect(screen.queryByText(/No freeze events/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// The shared frame needs a measured SVG container, so it is replaced by a stub
// that plots the same rows through the feature-owned tooltip: what a reader can
// actually see (accessible name, per-quarter event values) stays under test.
type FrameProps = Parameters<typeof QuarterlyStackedBarChart>[0];

function renderStubbedFrame(props: FrameProps) {
  const rows = props.data as Array<Record<string, number | string>>;
  return createElement(
    "div",
    { role: "img", "aria-label": props.ariaLabel },
    ...rows.map((row) =>
      createElement(
        "div",
        { key: String(row.quarter), "data-testid": `plotted-${String(row.quarter)}` },
        isValidElement(props.tooltipContent)
          ? cloneElement(props.tooltipContent as ReactElement<Record<string, unknown>>, {
              active: true,
              label: row.quarter,
              payload: props.series.map((series) => ({
                dataKey: series.dataKey,
                value: row[series.dataKey],
                color: series.color,
              })),
            })
          : null,
      ),
    ),
  );
}

describe("BlacklistDetailChart", () => {
  beforeEach(() => {
    quarterlyChartMock.mockImplementation(renderStubbedFrame);
  });

  afterEach(() => {
    quarterlyChartMock.mockReset();
  });

  it("plots every quarter with its own event tallies and suppresses empty series", () => {
    const data = [
      { quarter: "Q1 '26", blacklist: 3, unblacklist: 1, destroy: 2 },
      { quarter: "Q2 '26", blacklist: 4, unblacklist: 0, destroy: 0 },
    ];

    render(createElement(BlacklistDetailChart, { data, isLoading: false }));

    expect(screen.getByText("Events per quarter")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Quarterly blacklist events chart showing 2 quarters" })).toBeTruthy();

    expect(screen.getByTestId("plotted-Q1 '26").textContent).toBe(
      `Q1 '26${EVENT_LABELS.blacklist}3${EVENT_LABELS.unblacklist}1${EVENT_LABELS.destroy}2`,
    );
    // Zero-count series must not be drawn as rows in the quarter tooltip.
    expect(screen.getByTestId("plotted-Q2 '26").textContent).toBe(`Q2 '26${EVENT_LABELS.blacklist}4`);
  });

  it("hides the quarterly view when there is no quarter to draw", () => {
    const { container } = render(createElement(BlacklistDetailChart, { data: [], isLoading: false }));

    expect(container.firstChild).toBeNull();
    expect(screen.queryByText(/Insufficient data/)).toBeNull();
    expect(quarterlyChartMock).not.toHaveBeenCalled();
  });
});
