// @vitest-environment jsdom

import { expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StatusTransition } from "@shared/types/status/core";
import { DEFAULT_INCIDENT_HISTORY_QUERY } from "@/lib/incident-history-view-model";
import { makeHealthyStatusResponse } from "@/test-utils/status-fixtures";
import { HistorySection } from "../history-section";


const transition: StatusTransition = {
  id: 7,
  scope: "global",
  from: "healthy",
  to: "degraded",
  rawStatus: "degraded",
  transitionType: "degrade",
  reason: "Fixture degradation",
  confidence: 0.9,
  causes: [
    {
      code: "db_unhealthy",
      layer: "availability",
      severity: "critical",
      message: "Database unavailable.",
    },
  ],
  at: 1_700_000_100,
};

function baseProps() {
  const status = makeHealthyStatusResponse();
  return {
    allTransitions: [transition],
    latestTransition: transition,
    reserveComposition: status.reserveComposition,
    releaseMetadataState: {
      status: "ready" as const,
      metadata: {
        commit: "abcdef1234567890",
        runId: "run-42",
        runAttempt: "1",
        createdAt: "2023-11-14T22:15:00.000Z",
        createdAtSec: 1_700_000_100,
      },
    },
    workerVersions: {
      public: { scriptName: "stablecoin-api", workerVersion: "public-v2", activatedAt: 1_700_000_100 },
      heavy: { scriptName: "stablecoin-heavy", workerVersion: "heavy-v3", activatedAt: 1_700_000_200 },
    },
    adminActionLog: {
      entries: [],
      error: null,
      isLoading: false,
      isFetching: false,
      onRetry: vi.fn(),
    },
    credentialAudit: {
      entries: [],
      error: null,
      isLoading: false,
      isFetching: false,
      onRetry: vi.fn(),
    },
    nowSeconds: 1_700_001_000,
    transitionsLast24h: 4,
    historyWindow: "24h" as const,
    historyFilters: DEFAULT_INCIDENT_HISTORY_QUERY,
    setHistoryWindow: vi.fn(),
    setHistoryFilters: vi.fn(),
    historyLoading: false,
    historyEvidence: {
      source: "history" as const,
      state: "ready" as const,
      completeness: "complete" as const,
      message: "Showing the complete persisted transition window.",
    },
  };
}

describe("HistorySection", () => {
  it("renders both verified Worker activations separately from Pages correlation", () => {
    render(<HistorySection {...baseProps()} />);

    const pageHeading = screen.getByRole("heading", { level: 1, name: "History" });
    expect(pageHeading).toBeTruthy();
    expect(pageHeading.className).not.toContain("pharos-display");
    expectRole("heading", { name: "Pages deployment" });
    expectText(/First degradation after release/i);
    expectRole("heading", { name: "Worker deployments" });
    expectRole("heading", { name: "Public Worker" });
    expectRole("heading", { name: "Heavy Worker" });
    expectText("stablecoin-api");
    expectText("stablecoin-heavy");
    expectText("public-v2");
    expectText("heavy-v3");
    expect(screen.getAllByText("Activated at")).toHaveLength(2);
    expectText(/Activation does not attribute a transition/i);
    // Flapping is stated once, by the timeline banner, not repeated as a header chip.
    expectNoText("Stability");
    expect(screen.getAllByText("4").length).toBeGreaterThan(0);
  });

  it.each(["public", "heavy"] as const)("keeps missing %s evidence unavailable without hiding the other role", (role) => {
    const props = baseProps();
    render(<HistorySection {...props} workerVersions={{ ...props.workerVersions, [role]: null }} />);
    expectText(/Verified activation unavailable/i);
    expectText(role === "public" ? "heavy-v3" : "public-v2");
    expectNoText(role === "public" ? "public-v2" : "heavy-v3");
  });

  it("keeps Pages correlation Unknown when its release timestamp is unavailable", () => {
    const props = baseProps();
    render(
      <HistorySection
        {...props}
        releaseMetadataState={{
          status: "ready",
          metadata: { ...props.releaseMetadataState.metadata!, createdAt: null, createdAtSec: null },
        }}
      />,
    );

    expectText(/Pages transition correlation is Unknown/i);
  });

  it("ends retained history durations at the retained response clock and marks the newest row last known", () => {
    const props = baseProps();
    render(
      <HistorySection
        {...props}
        nowSeconds={transition.at + 9_000}
        historyObservedAt={transition.at + 3_600}
        historyEvidence={{
          source: "history",
          state: "stale",
          completeness: "complete",
          message: "History refresh failed; showing retained history data. refresh failed",
        }}
      />,
    );

    expectText("Retained history evidence");
    expectText(/Last known state: 1h/);
    expectNoText(/Current state/);
    expectText(/Held for 1h/);
    expectNoText(/Held for 2h 30m/);
    // Only durations end at the retained clock; "ago" labels stay relative to
    // the live clock so a stale read does not re-base reader-facing times.
    expect(screen.getAllByText(/2h 30m ago/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/1h ago/)).toHaveLength(0);
  });

  it("keeps the current-state label when the history read is not retained", () => {
    const props = baseProps();
    render(<HistorySection {...props} nowSeconds={transition.at + 3_600} />);

    expectText(/Current state: 1h/);
    expectNoText(/Last known state/);
  });

  it("labels a failed history query as partial fallback and avoids negative deployment conclusions", () => {
    const props = baseProps();
    render(
      <HistorySection
        {...props}
        allTransitions={[]}
        latestTransition={null}
        historyEvidence={{
          source: "status-fallback",
          state: "error",
          completeness: "unknown",
          message: "History query failed; showing recent status transitions only.",
        }}
      />,
    );

    const alerts = screen.getAllByRole("alert").map((alert) => alert.textContent ?? "");
    expect(alerts.some((text) => text.includes("History query failed"))).toBe(true);
    expectText("Recent fallback");
    // B3/R2: a failed read never reads as "nothing happened".
    expectText("Status transitions could not be loaded for this window.");
    expectNoText(/No status transitions recorded/i);
    expectText("Unavailable");
    expectText(/correlation is Unknown because only recent status fallback/i);
    expectNoText(/No degradation transition appears/i);
  });

  it("does not name the selected window for a fallback recurrence summary", () => {
    const props = baseProps();
    render(
      <HistorySection
        {...props}
        historyWindow="6h"
        allTransitions={[
          { ...transition, id: 1, at: props.nowSeconds - 10 * 86_400 },
          { ...transition, id: 2, at: props.nowSeconds - 3 * 86_400 },
        ]}
        transitionsLast24h={2}
        historyEvidence={{
          source: "status-fallback",
          state: "error",
          completeness: "unknown",
          message: "History query failed; showing recent status transitions only.",
        }}
      />,
    );

    expectNoText(/Recurring causes in the loaded 6h window/);
    expectText(/Recurring causes in the recent status fallback/);
  });

  it("labels row-limited history as bounded and keeps negative deployment correlation unknown", () => {
    const props = baseProps();
    const boundedTransitions: StatusTransition[] = [{
      ...transition,
      from: "degraded",
      to: "healthy",
      rawStatus: "healthy",
      transitionType: "recover",
    }];
    render(
      <HistorySection
        {...props}
        allTransitions={boundedTransitions}
        latestTransition={boundedTransitions[0] ?? null}
        historyEvidence={{
          source: "history",
          state: "ready",
          completeness: "truncated",
          message: "The history result reached its row limit; older transitions are omitted.",
        }}
      />,
    );

    expectText("Bounded history");
    expect(screen.getByRole("status").textContent).toContain("row limit");
    expectText(/correlation is Unknown because the history result reached its row limit/i);
    expectNoText(/No degradation transition appears/i);
  });

  it("does not infer complete coverage when the API cannot determine hasMore", () => {
    const props = baseProps();
    render(
      <HistorySection
        {...props}
        allTransitions={[]}
        latestTransition={null}
        historyEvidence={{
          source: "history",
          state: "ready",
          completeness: "unknown",
          message: "History loaded, but completeness could not be determined.",
        }}
      />,
    );

    expectText("Coverage unknown");
    expectText(/complete coverage of the selected history window is unproven/i);
    expectNoText(/No degradation transition appears/i);
  });
});
