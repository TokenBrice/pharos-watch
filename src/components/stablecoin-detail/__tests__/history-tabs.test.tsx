// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HistoryTabs } from "../history-tabs";
import { renderToString } from "react-dom/server";
import { HistoryTabs as DetailHistoryTabs } from "@/app/stablecoin/[id]/detail-lazy-sections";
import { alignAnchorAfterHydration } from "@/lib/anchor-reveal";

const hooks = vi.hoisted(() => ({
  v2: vi.fn(),
  ddr: vi.fn(),
}));

vi.mock("@/hooks/api-hooks", () => ({
  useSafetyScoreHistoryV2: hooks.v2,
  useDepegResolverReview: hooks.ddr,
}));
vi.mock("@/components/depeg/depeg-history", () => ({ DepegHistory: () => <div data-testid="depeg-panel" /> }));
vi.mock("@/components/stablecoin-detail/safety-score-history-section", () => ({
  SafetyScoreHistorySection: () => <div data-testid="grade-panel" />,
}));
vi.mock("@/components/stablecoin-detail/ddr-track-record-section", () => ({
  DdrTrackRecordSection: () => <div data-testid="ddr-panel" />,
}));

const depegProps = {
  observationStartedAt: null,
  hasPriceData: true,
  depegEventCoverageLimited: false,
  historyCoverage: null,
  recent90d: null,
};

const preview = <div data-testid="depeg-preview">Latest 6 of 248 archived incidents</div>;

function mockHooks({
  grade = [{ date: 1, grade: "A" }] as unknown[],
  ddrData = undefined as unknown,
  ddrError = null as Error | null,
} = {}) {
  hooks.v2.mockReturnValue({ isLoading: false, error: null, data: { history: [], legacyHistory: grade } });
  hooks.ddr.mockReturnValue({ error: ddrError, data: ddrData });
}

describe("HistoryTabs", () => {
  beforeEach(() => {
    mockHooks({ ddrError: new Error("down") });
  });
  afterEach(() => {
    window.history.replaceState(null, "", "#");
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("preserves the server-rendered pilot shell and the live-only profile's reserved lazy boundary", () => {
    const props = { stablecoinId: "usdc-circle", isNavToken: false, historyActive: false, depegHistoryPreview: preview, ...depegProps };
    expect(renderToString(<DetailHistoryTabs {...props} />)).toBe(renderToString(<HistoryTabs {...props} />));
    expect(renderToString(<DetailHistoryTabs {...props} depegHistoryPreview={null} />)).toBe(
      '<div data-lazy-section="" style="min-height:390px"></div>',
    );
    expect(hooks.v2).not.toHaveBeenCalled();
    expect(hooks.ddr).not.toHaveBeenCalled();
  });

  it("keeps the retained preview in the inactive Depeg panel before the live gate opens", () => {
    const { container } = render(
      <HistoryTabs stablecoinId="usdc-circle" isNavToken={false} historyActive={false}
        depegHistoryPreview={preview} {...depegProps} />,
    );

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Grade", "Depeg"]);
    expect(screen.getByTestId("depeg-preview")).toBeTruthy();
    expect(screen.queryByTestId("grade-panel")).toBeNull();
    expect(screen.queryByTestId("depeg-panel")).toBeNull();
    expect(container.querySelectorAll("#depeg-history")).toHaveLength(1);
    expect(container.querySelector("#depeg-history")?.hasAttribute("hidden")).toBe(true);
    // No live availability read, grade query or event crawl before the gate.
    expect(hooks.v2).not.toHaveBeenCalled();
    expect(hooks.ddr).not.toHaveBeenCalled();
  });

  it("mounts only the active live module once the History viewport gate opens", async () => {
    render(
      <HistoryTabs stablecoinId="usdc-circle" isNavToken={false} historyActive
        depegHistoryPreview={preview} {...depegProps} />,
    );

    expect(await screen.findByTestId("grade-panel")).toBeTruthy();
    expect(screen.queryByTestId("depeg-panel")).toBeNull();
    expect(hooks.v2).toHaveBeenCalledWith("usdc-circle");

    fireEvent.click(screen.getByRole("tab", { name: "Depeg" }));
    expect(await screen.findByTestId("depeg-panel")).toBeTruthy();
    expect(screen.queryByTestId("grade-panel")).toBeNull();
    expect(screen.getByTestId("depeg-preview")).toBeTruthy();
  });

  it("drops the grade tab once its history loads empty, leaving Depeg active", async () => {
    mockHooks({ grade: [], ddrError: null, ddrData: undefined });
    render(
      <HistoryTabs stablecoinId="usdc-circle" isNavToken={false} historyActive
        depegHistoryPreview={preview} {...depegProps} />,
    );

    expect(await screen.findByTestId("depeg-panel")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("grade-panel")).toBeNull());
    // One remaining view needs no tablist; the Depeg panel is the only one.
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    expect(screen.getByTestId("depeg-preview")).toBeTruthy();
  });

  it.each([
    ["legacy rows", { history: [], legacyHistory: [{}] }],
    ["V2 rows", { history: [{}], legacyHistory: [] }],
    ["a body without legacyHistory (unknown, not empty)", { history: [] }],
    ["malformedRows > 0", { history: [], legacyHistory: [], malformedRows: 1 }],
  ])("restores NAV history from %s after an empty result without mounting its preview", async (_source, data) => {
    mockHooks({ grade: [] });
    const props = { stablecoinId: "nav", isNavToken: true, historyActive: true, depegHistoryPreview: preview, ...depegProps };
    const { container, rerender } = render(<HistoryTabs {...props} />);

    await waitFor(() => expect(container.firstElementChild?.innerHTML).toBe(""));
    expect(container.firstElementChild?.hasAttribute("hidden")).toBe(true);
    expect(screen.queryByTestId("depeg-preview")).toBeNull();
    hooks.v2.mockReturnValue({ isLoading: false, error: null, data });
    rerender(<HistoryTabs {...props} />);
    expect(await screen.findByTestId("grade-panel")).toBeTruthy();
    expect(container.firstElementChild?.hasAttribute("hidden")).toBe(false);
    expect(container.querySelectorAll("#grade-history")).toHaveLength(1);
    expect(screen.queryByTestId("depeg-panel")).toBeNull();
    expect(screen.queryByTestId("ddr-panel")).toBeNull();
    expect(screen.queryByTestId("depeg-preview")).toBeNull();
  });

  it("keeps Grade tab on first-load error but stays hidden on refresh error over known-empty data", async () => {
    hooks.v2.mockReturnValue({ isLoading: false, error: new Error("down"), data: undefined });
    hooks.ddr.mockReturnValue({ error: null, data: undefined });
    const props = { stablecoinId: "usdc-circle", isNavToken: false, historyActive: true, depegHistoryPreview: preview, ...depegProps };
    const { rerender } = render(<HistoryTabs {...props} />);
    expect(await screen.findByTestId("grade-panel")).toBeTruthy();

    hooks.v2.mockReturnValue({ isLoading: false, error: new Error("refresh failed"), data: { history: [], legacyHistory: [] } });
    rerender(<HistoryTabs {...props} />);
    await waitFor(() => expect(screen.queryByTestId("grade-panel")).toBeNull());
  });

  it("brings a deferred History shell near, then reveals Depeg with its switcher", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "#depeg-history");
    const { rerender } = render(<h2 id="history">History</h2>);
    const heading = screen.getByRole("heading");
    heading.scrollIntoView = vi.fn();
    const stop = alignAnchorAfterHydration("depeg-history", false, { focus: true });
    expect(heading.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    rerender(
      <HistoryTabs stablecoinId="usdc-circle" isNavToken={false} historyActive={false}
        depegHistoryPreview={preview} {...depegProps} />,
    );

    const tab = screen.getByRole("tab", { name: "Depeg" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(document.getElementById("depeg-history")?.hasAttribute("hidden")).toBe(false);
    expect(tab.getAttribute("aria-controls")).toBe("depeg-history");
    const group = tab.closest<HTMLElement>("[data-tab-group]")!;
    group.scrollIntoView = vi.fn();
    act(() => { vi.advanceTimersByTime(160); });
    stop();
    expect(group.scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
    expect(document.activeElement).toBe(tab);
  });

  it("keeps one anchor per panel and exposes inactive panels as hidden, not active", () => {
    const { container } = render(
      <HistoryTabs stablecoinId="usdc-circle" isNavToken={false} historyActive
        depegHistoryPreview={preview} {...depegProps} />,
    );

    expect(container.querySelectorAll("#depeg-history")).toHaveLength(1);
    expect(container.querySelectorAll("#grade-history")).toHaveLength(1);
    expect(container.querySelectorAll("#ddr-track-record")).toHaveLength(1);
    expect(container.querySelector("#depeg-history")?.getAttribute("role")).toBe("tabpanel");
    expect(container.querySelector("#depeg-history")?.getAttribute("aria-labelledby")).toBe("history-tab-depeg");
    expect(container.querySelector("#depeg-history")?.hasAttribute("hidden")).toBe(true);
    expect(screen.getByRole("tab", { name: "Grade" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Depeg" }).getAttribute("aria-selected")).toBe("false");
  });

  it("opens the Depeg view first when the route's loading branch asks for it", () => {
    render(
      <HistoryTabs stablecoinId="usdc-circle" isNavToken={false} historyActive={false}
        initialTab="depeg" depegHistoryPreview={preview} {...depegProps} />,
    );

    expect(screen.getByRole("tab", { name: "Depeg" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Grade" }).getAttribute("aria-selected")).toBe("false");
    expect(document.getElementById("depeg-history")?.hasAttribute("hidden")).toBe(false);
    expect(screen.getByTestId("depeg-preview")).toBeTruthy();
    expect(screen.queryByTestId("grade-panel")).toBeNull();
  });

  it("keeps the preview node mounted across tab changes", async () => {
    render(
      <HistoryTabs stablecoinId="usdc-circle" isNavToken={false} historyActive
        depegHistoryPreview={preview} {...depegProps} />,
    );
    const before = screen.getByTestId("depeg-preview");
    fireEvent.click(screen.getByRole("tab", { name: "Depeg" }));
    fireEvent.click(screen.getByRole("tab", { name: "Grade" }));
    expect(screen.getByTestId("depeg-preview")).toBe(before);
  });
});
