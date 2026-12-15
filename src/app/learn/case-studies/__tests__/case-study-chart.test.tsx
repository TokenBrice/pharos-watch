// @vitest-environment jsdom

import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaseStudyFigure } from "../case-study-chart";
import { CASE_STUDY_LIST } from "@/lib/case-studies";
import { getCaseStudyChartDays } from "@/lib/case-study-event-window";

const mocks = vi.hoisted(() => ({
  useSupplyHistory: vi.fn(() => ({
    data: [{ date: 1_700_000_000, circulatingUsd: 1_000_000, price: 0.99 }],
    error: null as Error | null,
    isLoading: false,
  })),
  pegDeviationChart: vi.fn(),
}));

vi.mock("@/hooks/use-stablecoins", () => ({
  useSupplyHistory: mocks.useSupplyHistory,
}));

vi.mock("@/components/chart-primitives/peg-deviation-chart", () => ({
  PegDeviationChart: (props: { data: readonly unknown[] }) => {
    mocks.pegDeviationChart(props);
    return <output data-testid="case-study-peg-chart">{props.data.length}</output>;
  },
}));

vi.mock("@/components/chart-skeleton", () => ({
  ChartSkeleton: () => <div data-testid="chart-skeleton" />,
}));

const NOW_MS = Date.UTC(2026, 8, 22, 12);
const CHART_FIXTURES = CASE_STUDY_LIST.flatMap((study) =>
  (study.dataWidgets ?? []).map((widget) => ({
    slug: study.slug,
    widget,
    eventWindows: study.eventWindows ?? [study.eventWindow],
  })),
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW_MS);
  mocks.useSupplyHistory.mockClear();
  mocks.pegDeviationChart.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(CHART_FIXTURES)("$slug chart", ({ widget, eventWindows }) => {
  it("requests enough history for its event and renders the correct coin series", async () => {
    render(<CaseStudyFigure widget={widget} eventWindows={eventWindows} />);

    expect((await screen.findByTestId("case-study-peg-chart")).textContent).toBe("1");
    expect(mocks.useSupplyHistory).toHaveBeenCalledWith(
      widget.coinId,
      getCaseStudyChartDays(eventWindows, NOW_MS),
    );
    expect(mocks.pegDeviationChart).toHaveBeenCalledWith({
      data: mocks.useSupplyHistory.mock.results[0].value.data,
      pegCurrency: "USD",
      embedded: true,
    });
    expect(screen.getByText(widget.caption)).toBeDefined();
  });
});

describe("case-study chart query states", () => {
  const { widget, eventWindows } = CHART_FIXTURES[0]!;
  const point = { date: 1_700_000_000, circulatingUsd: 1_000_000, price: 0.99 };

  it("keeps a retained series visible when a refresh fails", async () => {
    mocks.useSupplyHistory.mockReturnValue({
      data: [point],
      error: new Error("http 503"),
      isLoading: false,
    });

    render(<CaseStudyFigure widget={widget} eventWindows={eventWindows} />);

    expect(await screen.findByTestId("case-study-peg-chart")).toBeTruthy();
    expect(screen.queryByText("Failed to load this dataset")).toBeNull();
  });

  it("shows a skeleton, not an unavailability claim, while the first read is pending", async () => {
    mocks.useSupplyHistory.mockReturnValue({ data: [], error: null, isLoading: true });

    render(<CaseStudyFigure widget={widget} eventWindows={eventWindows} />);

    await waitFor(() => expect(mocks.useSupplyHistory).toHaveBeenCalled());
    expect(screen.getByTestId("chart-skeleton").parentElement?.className).toContain("min-h-");
    expect(screen.queryByTestId("case-study-peg-chart")).toBeNull();
    expect(screen.queryByText(/No price history available/)).toBeNull();
  });

  it("reports a settled empty failure instead of an empty chart", async () => {
    mocks.useSupplyHistory.mockReturnValue({
      data: [],
      error: new Error("http 503"),
      isLoading: false,
    });

    render(<CaseStudyFigure widget={widget} eventWindows={eventWindows} />);

    expect(await screen.findByText("Failed to load this dataset")).toBeTruthy();
    expect(screen.queryByTestId("case-study-peg-chart")).toBeNull();
  });
});
