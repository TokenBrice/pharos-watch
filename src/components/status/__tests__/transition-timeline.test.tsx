// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StatusTransition } from "@shared/types/status/core";
import { DEFAULT_INCIDENT_HISTORY_QUERY } from "@/lib/incident-history-view-model";
import { TransitionTimeline } from "../transition-timeline";
import type { ApiKeyAuditEntry } from "@pharos/contracts/api-keys";
import type { AdminActionAuditEntry } from "@/lib/actions-workbench-model";
import { OperationalActivity, type OperationalActivitySourceState } from "../operational-activity";

describe("TransitionTimeline", () => {
  it("exposes all filter controls and keeps cause-less evidence Unknown", () => {
    const onFiltersChange = vi.fn();
    const transition: StatusTransition = {
      id: 19,
      scope: "global",
      from: "healthy",
      to: "degraded",
      rawStatus: "degraded",
      transitionType: "degrade",
      reason: "Cause payload unavailable",
      confidence: 0.4,
      at: 1_700_000_000,
      causes: [],
    };
    render(
      <TransitionTimeline
        transitions={[transition]}
        nowSeconds={1_700_000_100}
        transitionsLast24h={1}
        window="24h"
        filters={DEFAULT_INCIDENT_HISTORY_QUERY}
        onWindowChange={vi.fn()}
        onFiltersChange={onFiltersChange}
        isLoading={false}
      />,
    );

    expect(screen.getAllByText("Unknown").length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText(/Flapping detected/i)).toBeNull();
    fireEvent.change(screen.getByLabelText("Severity"), { target: { value: "unknown" } });
    fireEvent.change(screen.getByLabelText("Surface"), { target: { value: "unknown" } });
    fireEvent.change(screen.getByLabelText("Cause code"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Public impact"), { target: { value: "unknown" } });
    expect(onFiltersChange).toHaveBeenCalledWith({ severity: "unknown" });
    expect(onFiltersChange).toHaveBeenCalledWith({ surface: "unknown" });
    expect(onFiltersChange).toHaveBeenCalledWith({ causeCode: null });
    expect(onFiltersChange).toHaveBeenCalledWith({ publicImpact: "unknown" });

    fireEvent.click(screen.getByRole("button", { name: "Show 0 causes for transition 19" }));
    expect(screen.getByText(/No persisted causes are available/i)).toBeTruthy();
  });

  it("keeps a window-start recovery's causes unknown instead of printing recovery-time codes", () => {
    const recovery: StatusTransition = {
      id: 20,
      scope: "global",
      from: "stale",
      to: "healthy",
      rawStatus: "healthy",
      transitionType: "recover",
      reason: "Checks recovered",
      confidence: 1,
      causes: [{
        code: "reserve_sync_history_write_gap",
        layer: "data-quality",
        severity: "info",
        message: "Recovery-time observation.",
      }],
      at: 1_700_000_000,
    };
    render(
      <TransitionTimeline
        transitions={[recovery]}
        nowSeconds={1_700_000_100}
        transitionsLast24h={1}
        window="24h"
        filters={DEFAULT_INCIDENT_HISTORY_QUERY}
        onWindowChange={vi.fn()}
        onFiltersChange={vi.fn()}
        isLoading={false}
      />,
    );

    const episode = screen.getByTitle("Worst admin state: stale").closest("li")!;
    expect(episode.textContent).toContain("—");
    expect(episode.textContent).not.toContain("No persisted causes");
    expect(episode.textContent).not.toContain("reserve_sync_history_write_gap");
  });

  it("marks the newest row last known when the clock comes from a retained read", () => {
    const transition: StatusTransition = {
      id: 21,
      scope: "global",
      from: "healthy",
      to: "degraded",
      rawStatus: "degraded",
      transitionType: "degrade",
      reason: "Retained degradation",
      confidence: 1,
      causes: [],
      at: 1_700_000_000,
    };
    render(
      <TransitionTimeline
        transitions={[transition]}
        nowSeconds={1_700_003_600}
        transitionsLast24h={1}
        window="24h"
        filters={DEFAULT_INCIDENT_HISTORY_QUERY}
        onWindowChange={vi.fn()}
        onFiltersChange={vi.fn()}
        isLoading={false}
        retainedClock
      />,
    );

    expect(screen.getByText(/Last known state: 1h/)).toBeTruthy();
    expect(screen.queryByText(/Current state/)).toBeNull();
  });

  it("renders a failed read as an error with retry, never as an empty history", () => {
    const onRetry = vi.fn();
    render(
      <TransitionTimeline
        transitions={[]}
        nowSeconds={1_700_001_000}
        transitionsLast24h={null}
        window="24h"
        filters={DEFAULT_INCIDENT_HISTORY_QUERY}
        onWindowChange={vi.fn()}
        onFiltersChange={vi.fn()}
        isLoading={false}
        readFailed
        onRetry={onRetry}
      />,
    );

    expect(screen.queryByText(/No status transitions recorded/i)).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("could not be loaded");
    fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("only claims an empty window after a successful read", () => {
    render(
      <TransitionTimeline
        transitions={[]}
        nowSeconds={1_700_001_000}
        transitionsLast24h={0}
        window="24h"
        filters={DEFAULT_INCIDENT_HISTORY_QUERY}
        onWindowChange={vi.fn()}
        onFiltersChange={vi.fn()}
        isLoading={false}
      />,
    );
    expect(screen.getByText("No status transitions recorded in this window.")).toBeTruthy();
  });

});

const adminEntry: AdminActionAuditEntry = {
  id: 1,
  at: 1_700_000_000,
  actor: "operator@example.invalid",
  action: "api_key_rotate",
  target: "API key 7",
  result: "ok",
  httpStatus: 200,
  details: { apiKeyId: 7, token: "ph_live_embedded_secret", route: "/api/api-keys/7/rotate" },
};

const credentialEntry: ApiKeyAuditEntry = {
  id: 8,
  apiKeyId: 7,
  action: "rotated",
  actor: "admin",
  detail: { name: "Partner reader", secret: "hidden" },
  createdAt: 1_700_000_003,
};

function state<T>(entries: readonly T[]): OperationalActivitySourceState<T> {
  return {
    entries,
    error: null,
    isLoading: false,
    isFetching: false,
    onRetry: vi.fn(),
  };
}

describe("OperationalActivity", () => {
  it("keeps lifecycle source records separate, redacts detail, and links to focused workspaces", () => {
    render(
      <OperationalActivity
        adminActions={state([adminEntry])}
        credentialAudit={state([credentialEntry])}
        nowSeconds={1_700_000_100}
      />,
    );

    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("Credential audit")).toBeTruthy();
    expect(within(rows[0]!).getByText("recorded")).toBeTruthy();
    expect(within(rows[1]!).getByText("Admin action")).toBeTruthy();
    expect(within(rows[1]!).getByText("ok")).toBeTruthy();
    expect(screen.queryByText(/cross-source lifecycle duplicate reconciled/i)).toBeNull();
    expect(screen.getByText(/Partner reader \(API key 7\)/i)).toBeTruthy();
    expect(screen.getAllByText(/1m ago/i)).toHaveLength(2);
    expect(screen.getByRole("link", { name: /Actions workspace/i }).getAttribute("href")).toBe("/admin/actions");
    expect(screen.getByRole("link", { name: /API Management/i }).getAttribute("href")).toBe("/admin-api");

    screen.getAllByText("Safe structured detail").forEach((summary) => fireEvent.click(summary));
    expect(screen.getAllByText(/\[redacted\]/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/ph_live_embedded_secret/i)).toBeNull();
    expect(screen.queryByText(/"hidden"/i)).toBeNull();
    expect(screen.getByText(/Coverage reflects audit rows emitted by the deployed backend/i)).toBeTruthy();
  });

  it("keeps source failures independent with local retries", () => {
    const retryActions = vi.fn();
    const retryCredentials = vi.fn();
    render(
      <OperationalActivity
        adminActions={{
          ...state<AdminActionAuditEntry>([]),
          error: new Error("action log offline"),
          onRetry: retryActions,
        }}
        credentialAudit={{
          ...state<ApiKeyAuditEntry>([]),
          error: new Error("credential audit offline"),
          onRetry: retryCredentials,
        }}
        nowSeconds={1_700_000_100}
      />,
    );

    expect(screen.getByText("action log offline")).toBeTruthy();
    expect(screen.getByText("credential audit offline")).toBeTruthy();
    // R2: failed reads never render as an empty activity history.
    expect(screen.getByText(/does not mean no activity happened/i)).toBeTruthy();
    expect(screen.queryByText(/No persisted operational activity in the returned/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry admin action log" }));
    expect(retryActions).toHaveBeenCalledOnce();
    expect(retryCredentials).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry credential audit" }));
    expect(retryCredentials).toHaveBeenCalledOnce();
    expect(retryActions).toHaveBeenCalledOnce();
  });

  it("distinguishes loading from a complete empty response without claiming complete coverage", () => {
    const { rerender } = render(
      <OperationalActivity
        adminActions={{ ...state<AdminActionAuditEntry>([]), isLoading: true }}
        credentialAudit={{ ...state<ApiKeyAuditEntry>([]), isLoading: true }}
        nowSeconds={1_700_000_100}
      />,
    );
    expect(screen.getByText("Loading operational activity...")).toBeTruthy();

    rerender(
      <OperationalActivity
        adminActions={state<AdminActionAuditEntry>([])}
        credentialAudit={state<ApiKeyAuditEntry>([])}
        nowSeconds={1_700_000_100}
      />,
    );
    expect(screen.getByText(/No persisted operational activity in the returned audit rows/i)).toBeTruthy();
    expect(screen.getByText(/Coverage reflects audit rows emitted by the deployed backend/i)).toBeTruthy();
  });

});
