// @vitest-environment jsdom

import { expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SelectorInput } from "@shared/lib/selector";
import {
  SelectorResultSummary,
  type SelectorResultSummaryProps,
} from "@/components/selector/selector-result-summary";
import { SelectorSnapshotBanner } from "@/components/selector/selector-snapshot-banner";
import { SelectorSkippedDisclosure } from "@/components/selector/selector-skipped-disclosure";
import { RequestFailure } from "@/lib/request";
import { SelectorEmptyState } from "@/components/selector/selector-empty-state";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

const input: SelectorInput = {
  profile: "treasury",
  pegCurrency: "USD",
  horizon: "6mplus",
  depegTolerance: "zero",
  composability: "none",
  exitSpeed: "any",
  minApy: null,
  yieldNativeOnly: false,
  decentralization: "any",
  custodyOk: "any",
};

function summaryProps(
  overrides: Partial<SelectorResultSummaryProps> = {},
): SelectorResultSummaryProps {
  return {
    profile: "treasury",
    input,
    universe: { active: 12, surviving: 3 },
    shortlistCount: 2,
    screenerHandoffHref: "/screener/",
    onAdjust: vi.fn(),
    onCopyShareLink: vi.fn().mockResolvedValue(undefined),
    copyShareDisabled: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const shareButton = () => screen.getByRole("button", { name: /Copy share link|Creating link|Link copied/i });

describe("SelectorResultSummary", () => {
  it.each(["aborted", "superseded"] as const)("ignores a late %s rejection after a newer share completes", async (kind) => {
    const previous = deferred<void>();
    const onCopyShareLink = vi.fn().mockImplementationOnce(async () => {
      await previous.promise;
      throw new RequestFailure(kind, "/selector-snapshot/", "Cancelled share");
    }).mockResolvedValue(undefined);
    render(<SelectorResultSummary {...summaryProps({ onCopyShareLink })} />);
    act(() => { fireEvent.click(shareButton()); fireEvent.click(shareButton()); });
    expect(onCopyShareLink).toHaveBeenCalledTimes(2);
    await act(async () => { await Promise.resolve(); });
    expectRole("button", { name: /Link copied/i });
    await act(async () => { previous.resolve(); });
    expectNoRole("alert");
    expectRole("button", { name: /Link copied/i });
  });

  it.each([{ surviving: 1, relaxedReasons: ["exit speed"] }, { surviving: 0, relaxedReasons: [] }])("describes relaxed entries without excluding strict fits (%j)", ({ surviving, relaxedReasons }) => {
    render(<SelectorResultSummary {...summaryProps({ universe: { active: 12, surviving }, usedRelaxedFallback: true, relaxedReasons })} />);
    expectNoText(/No clean fit survived/i);
    expectText(/^Pharos (relaxed: exit speed|widened one or more soft constraints)\.$/i);
  });

  it("renders trust banners, handoff chips, answer chips, and blocks a disabled share", () => {
    const onEditAnswer = vi.fn();
    const onCopyShareLink = vi.fn().mockResolvedValue(undefined);

    render(
      <SelectorResultSummary
        {...summaryProps({
          screenerHandoffHref: "/screener/?dewsMax=60",
          onEditAnswer,
          onCopyShareLink,
          copyShareDisabled: true,
          copyShareDisabledReason: "Trading data is stale.",
          lowConfidence: true,
          coverageWarnings: { sparse: true },
          usedRelaxedFallback: true,
          relaxedReasons: ["exit speed"],
          filterChips: [{ label: "DEWS", value: "60 max" }],
          answerChips: [{ key: "peg", label: "Peg", value: "USD" }],
          priorityLabels: ["Safety", "Resilience", "Dependency Risk"],
        })}
      />,
    );

    expectText(/Low-confidence shortlist/i);
    expectText(/Sparse coverage/i);
    expectText(/Relaxed fallback used/i);
    expectText(/Share links store these answers/i);
    expectText(/^DEWS$/i);
    expectText(/^60 max$/i);
    expectNoText(/Selector constraints cannot be expressed/i);
    expectText(/Safety, Resilience, Dependency Risk/i);
    expectNoRole("navigation", { name: /Next actions/i });
    expectNoRole("button", { name: /Export JSON/i });

    const share = shareButton();
    expect(share.getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Trading data is stale.");

    fireEvent.click(share);
    expect(onCopyShareLink).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Edit peg:\s*USD/i }));
    expect(onEditAnswer).toHaveBeenCalledWith("peg");
  });

  it("keeps the coverage skip count out of the funnel heading", () => {
    render(
      <SelectorResultSummary
        {...summaryProps({
          universe: { active: 287, surviving: 283 },
          shortlistCount: 3,
          coverageWarnings: { sparse: false, uneven: false, skippedForCoverageCount: 4 },
        })}
      />,
    );

    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading.textContent).toBe(
      "287 in scope USD stablecoins → 283 filtered → 3 shortlist entries",
    );
    expect(heading.textContent).not.toContain("skipped");
    expectNoText(/Sparse coverage/i);
  });

  it("names no skipped coins when none were skipped for coverage", () => {
    render(
      <SelectorResultSummary
        {...summaryProps({
          universe: { active: 287, surviving: 283 },
          shortlistCount: 3,
          coverageWarnings: { sparse: false, uneven: false, skippedForCoverageCount: 0 },
        })}
      />,
    );

    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      "287 in scope USD stablecoins → 283 filtered → 3 shortlist entries",
    );
  });

  it("blocks a second submission while the share link is pending", async () => {
    const pending = deferred<void>();
    const onCopyShareLink = vi.fn().mockReturnValue(pending.promise);

    render(<SelectorResultSummary {...summaryProps({ onCopyShareLink })} />);

    fireEvent.click(shareButton());

    const busy = screen.getByRole("button", { name: /Creating link/i });
    expect(busy).toHaveProperty("disabled", true);
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Creating share link.");

    fireEvent.click(busy);
    expect(onCopyShareLink).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve();
      await pending.promise;
    });

    expectRole("button", { name: /Link copied/i });
    expect(screen.getByRole("status").textContent).toBe("Share link copied.");
  });

});

describe("SelectorSnapshotBanner", () => {
  it("labels server-recomputed snapshots as Pharos-verified", () => {
    render(<SelectorSnapshotBanner mode="frozen" trust="verified" capturedAt={1_700_000_000_000} />);

    expectText("Pharos-verified snapshot");
    expectText(/recomputed this snapshot from canonical source data/i);
    expectNoText("Unverified client snapshot");
  });

});

describe("SelectorSkippedDisclosure", () => {
  it("presents unavailable freeze-control evidence without exposing its diagnostic key", () => {
    render(<SelectorSkippedDisclosure coins={[{
      id: "usdc-circle", symbol: "USDC", missingSignals: ["insufficient-control-evidence"],
    }]} />);
    expectText("USDC");
    expectText(/missing:.*freeze-control evidence/i);
    expectNoText(/insufficient-control-evidence/);
  });
});

describe("SelectorEmptyState", () => {
  it("does not claim the Screener handoff carries every Picker filter", () => {
    render(
      <SelectorEmptyState
        profile="treasury"
        pegCurrency="USD"
        coverageSparse={false}
        closestSurvivors={[]}
        relaxableConstraints={[]}
        onRelax={() => {}}
        screenerHandoffHref="/screener/?peg=USD"
      />,
    );

    const link = screen.getByRole("link", { name: /Screener/u });
    expect(link.textContent).toBe("Open the Screener with the filters it can carry");
    expect(link.textContent).not.toContain("these filters");
    expect(link.getAttribute("href")).toBe("/screener/?peg=USD");
  });
});
