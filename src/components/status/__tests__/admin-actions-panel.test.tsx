// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStatusPageActions } from "@shared/lib/api-endpoints/status";
import { AdminActionExecutionProvider } from "@/components/status/admin-action-execution-provider";
import type { ActionReadinessCheck } from "@/lib/status/admin-ops-insights";
import type { StatusActionRecommendation } from "@/lib/status/action-recommendations";

const { useAdminActionLogMock } = vi.hoisted(() => ({ useAdminActionLogMock: vi.fn() }));
vi.mock("@/hooks/admin-api-hooks", () => ({ useAdminActionLog: useAdminActionLogMock }));
const { AdminActionsPanel } = await import("../admin-actions-panel");
const ACTIONS = getStatusPageActions();

function renderPanel({ systemHealthy = true, recommendations = [], readinessChecks = [] }: {
  systemHealthy?: boolean;
  recommendations?: StatusActionRecommendation[];
  readinessChecks?: ActionReadinessCheck[];
} = {}) {
  return render(
    <AdminActionExecutionProvider createIdempotencyKey={() => "actions-panel-intent"}>
      <AdminActionsPanel nowSeconds={1_700_000_000} readinessChecks={readinessChecks} systemHealthy={systemHealthy} recommendations={recommendations} />
    </AdminActionExecutionProvider>,
  );
}

function recommendation(path: string): StatusActionRecommendation {
  const action = ACTIONS.find((candidate) => candidate.path === path);
  if (!action) throw new Error(`Missing test action ${path}`);
  return { action, reason: "The matching lane is unhealthy.", severity: "warning", source: "cron", sourceKey: "test-lane" };
}

const mkLog = (ov: Record<string, unknown> = {}) => ({ data: { entries: [] }, error: null, isLoading: false, isFetching: false, isError: false, refetch: vi.fn().mockResolvedValue(undefined), ...ov });
beforeEach(() => { useAdminActionLogMock.mockReturnValue(mkLog()); });
afterEach(() => { vi.restoreAllMocks(); });

describe("AdminActionsPanel", () => {
  it("offers retry when persisted history fails", () => {
    const refetch = vi.fn().mockResolvedValue(undefined);
    useAdminActionLogMock.mockReturnValue(mkLog({ data: undefined, error: new Error("audit unavailable"), isError: true, refetch }));
    renderPanel();
    expect(screen.getByRole("alert").textContent).toContain("audit unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("opens a direct dry run and enforces live readiness without an override", () => {
    const readinessChecks: ActionReadinessCheck[] = [
      { id: "fresh-status-view", label: "Dashboard data", state: "ready", detail: "Fresh." },
      { id: "public-health", label: "Public health", state: "ready", detail: "Healthy." },
      { id: "d1-writes", label: "D1 write path", state: "blocked", detail: "D1 is unhealthy." },
    ];
    renderPanel({ recommendations: [recommendation("/api/remediate-blacklist-amount-gaps")], readinessChecks });
    fireEvent.click(screen.getAllByRole("button", { name: "Dry run" })[0]);
    const dryRun = within(screen.getByRole("dialog")).getByLabelText(/^Dry run/) as HTMLInputElement;
    expect([dryRun.checked, screen.queryByText("Live execution blocked")]).toEqual([true, null]);
    fireEvent.click(dryRun);
    expect([screen.getByText("Live execution blocked"), screen.getByText("No audited override is available for this action."), (screen.getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled])
      .toEqual([expect.anything(), expect.anything(), true]);
  });
});
