// @vitest-environment jsdom

import { expectRole, expectText } from "@/test-utils/frontend";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DepegHistoryPreview } from "../depeg-history-preview";
import type { StablecoinDetailHistorySnapshot } from "@/lib/stablecoin-detail-history-snapshot";

function makeSnapshot(overrides: Partial<StablecoinDetailHistorySnapshot> = {}): StablecoinDetailHistorySnapshot {
  return {
    stablecoinId: "usdt-tether",
    symbol: "USDT",
    sourceGeneration: `sha256:${"a".repeat(64)}`,
    capturedFrom: Math.floor(Date.parse("2026-10-17T23:57:51.608Z") / 1000),
    capturedAt: Math.floor(Date.parse("2026-10-17T23:58:10.527Z") / 1000),
    methodologyVersion: "v6.34",
    recordedCount: 248,
    earliestStartedAt: 1_600_000_000,
    latestStartedAt: 1_679_500_000,
    coverage: "retained-ledger",
    events: [
      {
        id: 1,
        startedAt: 1_679_500_000,
        endedAt: 1_679_586_400,
        peakDeviationBps: 128,
        pegType: "peggedUSD",
        pegReference: 1,
        closure: "recovered",
        durationSeconds: 86_400,
        source: "backfill",
        href: "/depeg/usdt-2023-03-23/",
        provenance: null,
        coverage: null,
      },
      {
        id: 2,
        startedAt: 1_679_000_000,
        endedAt: null,
        peakDeviationBps: -481,
        pegType: "peggedUSD",
        pegReference: 1,
        closure: "open",
        durationSeconds: null,
        source: "live",
        href: null,
        provenance: null,
        coverage: null,
      },
    ],
    ...overrides,
  };
}

describe("DepegHistoryPreview", () => {
  it("captions the display slice against the full retained count and capture date", () => {
    render(<DepegHistoryPreview snapshot={makeSnapshot()} />);

    expectText(/Latest 2 of 248 archived incidents/);
    expectText(/as of 2026-10-17 UTC/);
    expectText(/Recorded history; coverage may be incomplete\./);
    for (const label of ["Date", "Peak deviation", "Duration", "Recorded status", "Source"]) {
      expectRole("columnheader", { name: label });
    }
  });

  it("qualifies recorded states and open durations at capture", () => {
    render(<DepegHistoryPreview snapshot={makeSnapshot()} />);

    expectText("Recovered");
    expectText("Open at capture");
    expectText("Duration unavailable at capture");
    // The dash is decoration: the screen-reader-only text carries the meaning.
    expect(screen.getByText("—").getAttribute("aria-hidden")).toBe("true");
    expectText("+128 bps");
    expectText("-481 bps");
  });

  it("links only a permanent event page and names the recorded source otherwise", () => {
    render(<DepegHistoryPreview snapshot={makeSnapshot()} />);

    const link = screen.getByRole("link", { name: "Event record" });
    expect(link.getAttribute("href")).toBe("/depeg/usdt-2023-03-23/");
    expectText("Live observation");
  });

  it("badges disputed and false-positive rows in the Recorded status cell", () => {
    const events = [
      { ...makeSnapshot().events[0], id: 1, provenance: { sourceKind: "live", auditVerdict: "disputed" } },
      { ...makeSnapshot().events[1], id: 2, provenance: { sourceKind: "live", auditVerdict: "false_positive" } },
    ];
    render(<DepegHistoryPreview snapshot={makeSnapshot({ events })} />);

    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]).getByText("Disputed")).toBeTruthy();
    expect(within(rows[0]).getByText("Recovered")).toBeTruthy();
    expect(within(rows[1]).getByText("Disputed")).toBeTruthy();
    expect(within(rows[1]).getByText("Open at capture")).toBeTruthy();
  });

  it("counts only non-disputed displayed rows in the caption numerator", () => {
    const events = [
      { ...makeSnapshot().events[0], id: 1, provenance: { sourceKind: "live", auditVerdict: "disputed" } },
      { ...makeSnapshot().events[1], id: 2, provenance: null },
    ];
    render(<DepegHistoryPreview snapshot={makeSnapshot({ events })} />);

    expectText(/Latest 1 of 248 archived incidents/);
    expect(screen.getAllByRole("row")).toHaveLength(3); // header + both displayed rows
  });

  it("never renders more than six recorded incidents", () => {
    const events = Array.from({ length: 6 }, (_, index) => ({
      ...makeSnapshot().events[0],
      id: index + 1,
      href: null,
    }));
    render(<DepegHistoryPreview snapshot={makeSnapshot({ recordedCount: 17, events })} />);
    expectText(/Latest 6 of 17 archived incidents/);
    expect(screen.getAllByRole("row")).toHaveLength(7); // header + six events
  });
});
