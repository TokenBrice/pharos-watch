// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { PublicStatusComponent, PublicStatusTransition } from "@shared/types/status/public-health";
import { PUBLIC_STATUS_COMPONENT_IDS } from "@shared/types/status";
import { PublicServiceSummarySection } from "../public-service-summary-section";
import { PublicIncidentList } from "../public-transition-timeline";
import { PUBLIC_COMPONENT_STATE_TONE } from "@shared/lib/classification";
import { UptimeBar, summarizeDayCells } from "../uptime-bar";

const NOW = 1_790_000_000;

function components(overrides: Partial<Record<string, Partial<PublicStatusComponent>>> = {}): PublicStatusComponent[] {
  return PUBLIC_STATUS_COMPONENT_IDS.map((id) => ({
    id, state: "operational", summary: "", reasons: [], ageSeconds: null, budget: null, since: null, ...overrides[id],
  }));
}

describe("PublicServiceSummarySection", () => {
  it("renders the dedicated Safety Scores row with its scope and held reason", () => {
    render(<PublicServiceSummarySection
      components={components({
        "safety-scores": {
          state: "degraded",
          summary: "Safety Score publication is held.",
          reasons: ["safety-score-publication-held:redemption-stale"],
          held: { since: NOW - 600, confirmedAt: NOW - 900, sections: ["circuits"], expired: false },
        },
        blacklist: { held: { since: NOW, confirmedAt: NOW - 2000, sections: ["blacklist"], expired: false } },
        charts: { held: { since: NOW, confirmedAt: null, sections: [], expired: true } },
      })}
      dayCells={null} historyState="loading" historyDays={30} nowSec={NOW} publicHistoryStartedAt={null}
    />);
    expect(screen.getByTestId("public-component-blacklist").textContent).toContain("Not confirmed since 2026-09-21 13:40 UTC.");
    expect(screen.getByTestId("public-component-charts").textContent).toContain("Not confirmed. Some evidence cannot be read right now.");
    const row = within(screen.getByTestId("public-component-safety-scores"));
    expect(row.getByText(/^Held since 2026-09-21 14:03 UTC\./)).toBeTruthy();
    expect(row.getByText("Safety Scores")).toBeTruthy();
    expect(row.getByText("Pharos Safety Scores and their publication.")).toBeTruthy();
    expect(row.getByText("Degraded")).toBeTruthy();
    expect(row.getByText("safety-score-publication-held:redemption-stale")).toBeTruthy();
    expect(screen.getByTestId("public-component-risk-signals")).toBeTruthy();
  });

  it("renders an operational component notice without presenting healthy-state age as incident duration", () => {
    render(<PublicServiceSummarySection
      components={components({
        "mint-burn": {
          summary: "Critical mint and burn data is fresh. The latest run reported an execution notice.",
          reasons: ["mint-burn-run-degraded"], since: NOW - 3600,
        },
      })}
      dayCells={null} historyState="loading" historyDays={30} nowSec={NOW} publicHistoryStartedAt={null}
    />);
    const row = within(screen.getByTestId("public-component-mint-burn"));
    expect(row.getByText("Operational")).toBeTruthy();
    expect(row.getByText(/Critical mint and burn data is fresh/)).toBeTruthy();
    expect(row.getByText("mint-burn-run-degraded")).toBeTruthy();
    expect(row.queryByText(/^For /)).toBeNull();
  });

  it("names the summary, budget and machine reason of a non-operational component (R3/R4)", () => {
    render(<PublicServiceSummarySection
      components={components({
        yield: {
          state: "delayed", summary: "Yield rankings last updated 2h ago.", reasons: ["cache-stale:yield-data:delayed"],
          ageSeconds: 7200, budget: { delayedAfterSec: 3600, degradedAfterSec: 10_800, outageAfterSec: 21_600 }, since: NOW - 1800,
        },
      })}
      dayCells={null} historyState="error" historyDays={30} nowSec={NOW} publicHistoryStartedAt={null}
    />);

    const row = within(screen.getByTestId("public-component-yield"));
    expect(row.getByText("Delayed")).toBeTruthy();
    expect(row.getByText("Yield rankings last updated 2h ago.")).toBeTruthy();
    expect(row.getByText("Delayed after 1h, degraded after 3h, outage after 6h without an update.")).toBeTruthy();
    expect(row.getByText("cache-stale:yield-data:delayed")).toBeTruthy();
    expect(screen.getByText(`${PUBLIC_STATUS_COMPONENT_IDS.length - 1} of ${PUBLIC_STATUS_COMPONENT_IDS.length} operational`)).toBeTruthy();
    // A failed history read shows no bars rather than an empty (healthy-looking) runway.
    expect(screen.queryAllByRole("group", { name: /last \d+ days/ })).toHaveLength(0);
    expect(screen.getByText(/Component history could not be loaded/)).toBeTruthy();
  });

  it("states when component history began inside the window", () => {
    const cells = Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, [
      { date: "2026-10-12", state: "no-data" as const }, { date: "2026-10-13", state: "operational" as const },
    ]])) as never;
    render(<PublicServiceSummarySection components={components()} dayCells={cells} historyState="ready"
      historyDays={30} nowSec={NOW} publicHistoryStartedAt={NOW - 3600} footnote="Two price gaps are under review." />);

    expect(screen.getAllByRole("group", { name: /last \d+ days/ })).toHaveLength(PUBLIC_STATUS_COMPONENT_IDS.length);
    expect(screen.getByText(/Component history began/)).toBeTruthy();
    expect(screen.getByText("Two price gaps are under review.")).toBeTruthy();
  });
});

const INCIDENT_NOW = 1_790_000_000;

describe("PublicIncidentList", () => {
  it("shows folded incidents with component labels and hides machine reasons behind a disclosure", () => {
    const transitions: PublicStatusTransition[] = [
      { id: 2, at: INCIDENT_NOW - 600, source: "public", from: "degraded", to: "healthy", transitionType: "recover",
        reason: "public-projection-changed", components: [] },
      { id: 1, at: INCIDENT_NOW - 3600, source: "public", from: "healthy", to: "degraded", transitionType: "degrade",
        reason: "public-projection-changed",
        components: [{ id: "mint-burn", state: "degraded", reasons: ["mint-burn-sync-age:degraded"] }] },
    ];
    render(<PublicIncidentList transitions={transitions} nowSec={INCIDENT_NOW} historyDays={30} hasMore={false} />);

    expect(screen.getByText("Mint and burn flows")).toBeTruthy();
    expect(screen.getByText("Degraded")).toBeTruthy();
    expect(screen.getByText("50m")).toBeTruthy();
    const detail = screen.getByText("mint-burn-sync-age:degraded").closest("details");
    expect(detail?.open).toBe(false);
    expect(screen.queryByText(/older changes in this window were not loaded/)).toBeNull();
  });

  it("shows an ongoing incident at its current state and names its earlier peak", () => {
    const row = (id: number, components: PublicStatusTransition["components"]): PublicStatusTransition => ({
      id, at: INCIDENT_NOW - 600 * id, source: "public", from: "healthy", to: "degraded", transitionType: "degrade", reason: "x", components });
    render(<PublicIncidentList nowSec={INCIDENT_NOW} historyDays={30} hasMore={false} transitions={[
      row(1, [{ id: "yield", state: "degraded", reasons: [] }]),
      row(2, [{ id: "charts", state: "outage", reasons: [] }]),
    ]} />);
    expect(screen.getByText("Yield")).toBeTruthy();
    expect(screen.queryByText(/Historical charts/)).toBeNull();
    expect(screen.getByText(/Peaked at outage/)).toBeTruthy();
  });

  it("labels legacy operator rows honestly and states the load bound (R7)", () => {
    const transitions: PublicStatusTransition[] = [
      { id: 1, at: INCIDENT_NOW - 7200, source: "legacy", from: "healthy", to: "degraded", transitionType: "degrade",
        reason: "raw-degraded-consecutive-threshold" },
    ];
    render(<PublicIncidentList transitions={transitions} nowSec={INCIDENT_NOW} historyDays={30} hasMore />);

    expect(screen.getByText("Earlier incidents")).toBeTruthy();
    expect(screen.getByText("Earlier incident (overall state only)")).toBeTruthy();
    // Legacy degraded maps onto the component vocabulary, never a raw "Stale".
    expect(screen.getByText("Degraded")).toBeTruthy();
    expect(screen.getByText("Ongoing")).toBeTruthy();
    expect(screen.getByText("No incidents recorded in the last 30 days.")).toBeTruthy();
    expect(screen.getByText("Showing the latest 1 status changes; older changes in this window were not loaded.")).toBeTruthy();
  });

  it("labels a legacy incident still open at the cutover as handed off, not resolved", () => {
    const transitions: PublicStatusTransition[] = [
      { id: 1, at: INCIDENT_NOW - 2 * 86_400, source: "legacy", from: "healthy", to: "degraded", transitionType: "degrade",
        reason: "raw-degraded-consecutive-threshold" },
    ];
    const { container } = render(
      <PublicIncidentList transitions={transitions} nowSec={INCIDENT_NOW} historyDays={30} hasMore={false} publicHistoryStartedAt={INCIDENT_NOW} />,
    );

    expect(screen.queryByText(/Resolved/)).toBeNull();
    expect(screen.getByText(/Handed off to the component log/)).toBeTruthy();
    expect(container.querySelector(`time[datetime="${new Date(INCIDENT_NOW * 1000).toISOString()}"]`)).not.toBeNull();
  });

});

describe("UptimeBar", () => {
  it("colours observed days by component state and keeps no-data days apart", () => {
    const cells = [
      { date: "2026-10-11", state: "no-data" as const },
      { date: "2026-10-12", state: "degraded" as const },
      { date: "2026-10-13", state: "operational" as const },
    ];
    const { container } = render(<UptimeBar cells={cells} label="Yield" />);

    const noDataCell = container.querySelector('[title="2026-10-11: No data"]');
    expect(noDataCell?.className).toContain("bg-muted/60");
    expect(noDataCell?.className).toContain("ring-border/60");
    expect(container.querySelector('[title="2026-10-12: Degraded"]')?.className).toContain(PUBLIC_COMPONENT_STATE_TONE.degraded.bar);
    expect(screen.getByRole("group").getAttribute("aria-label")).toBe(
      "Yield, last 3 days: 1d operational · 1d degraded · 1d no data",
    );
  });

  it("surfaces a sub-hour blip via top indicator, summary count, and keyboard/tap inspection", () => {
    const { container } = render(
      <UptimeBar cells={[{ date: "2026-10-22", state: "operational", brief: "degraded" }]} label="Stablecoin data" />,
    );
    const cell = container.querySelector('[title="2026-10-22: Operational (briefly degraded, under 1 h)"]') as HTMLButtonElement | null;
    expect(cell?.className).toContain(PUBLIC_COMPONENT_STATE_TONE.operational.bar);
    expect(cell?.querySelector("span")?.className).toContain(PUBLIC_COMPONENT_STATE_TONE.degraded.bar);
    expect(screen.getByRole("group").getAttribute("aria-label")).toBe(
      "Stablecoin data, last 1 days: 1d operational · 1d with brief blip",
    );

    fireEvent.focus(cell!);
    expect(screen.getByTestId("uptime-bar-readout").textContent).toBe(
      "2026-10-22: Operational (briefly degraded, under 1 h)",
    );

    fireEvent.click(cell!);
    expect(cell?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(cell!);
    expect(cell?.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("uptime-bar-readout").textContent).toBe("");
  });

  it("uses roving tabindex and arrow keys so each bar is one tab stop", () => {
    const cells = [
      { date: "2026-10-11", state: "operational" as const },
      { date: "2026-10-12", state: "degraded" as const },
      { date: "2026-10-13", state: "operational" as const },
    ];
    render(<UptimeBar cells={cells} label="Yield" />);
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);

    buttons[2].focus();
    fireEvent.keyDown(screen.getByRole("group"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);

    fireEvent.keyDown(screen.getByRole("group"), { key: "Home" });
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("never counts no-data days as operational", () => {
    expect(summarizeDayCells([{ date: "a", state: "no-data" }, { date: "b", state: "no-data" }])).toBe("2d no data");
  });
});
