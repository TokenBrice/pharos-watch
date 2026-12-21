// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, lazy, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAllTrackingTimers } from "@/lib/analytics";
import { ComplianceClient } from "./client";
import { ComplianceStatusDistributionBars } from "@/app/compliance/status-distribution-bar";

// Resolve next/dynamic through the real loader so this smoke proves the lazy
// workbench chunk actually loads and mounts instead of pinning source text.
vi.mock("next/dynamic", () => ({
  default: (loader: () => Promise<ComponentType>) => {
    const Workbench = lazy(async () => ({ default: await loader() }));
    return function DynamicWorkbench(props: Record<string, unknown>) {
      return createElement(Workbench, props);
    };
  },
}));


const scrollIntoView = vi.fn();

function panel(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing ${id}`);
  return element;
}

async function renderWorkbench() {
  render(createElement(ComplianceClient));
  await screen.findByRole("region", { name: "Compliance data" }, { timeout: 15_000 });
}

function tab(name: string): HTMLElement {
  return screen.getByRole("tab", { name });
}

describe("Compliance client boundary", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/compliance/");
    scrollIntoView.mockReset();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
  });

  afterEach(() => {
    cleanup();
    clearAllTrackingTimers();
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("keeps every tabpanel target but mounts only the selected panel's rows", async () => {
    await renderWorkbench();

    expect([panel("compliance-overview-panel").hidden, panel("compliance-mica-panel").hidden, panel("compliance-genius-panel").hidden]).toEqual([false, true, true]);
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    expect(screen.getByRole("tabpanel", { name: "Overview" })).toBeTruthy();
    expect(panel("compliance-mica-panel").childElementCount + panel("compliance-genius-panel").childElementCount).toBe(0);
    expect(["#mica", "#genius", "#implementation-watch"].map((id) => document.querySelectorAll(id).length)).toEqual([0, 0, 0]);

    fireEvent.click(tab("MiCA"));
    // `!` is erased at runtime: waitFor retries only while the callback throws.
    const micaHeading = await waitFor(() => {
      const heading = panel("compliance-mica-panel").querySelector("h2#mica");
      expect(heading).not.toBeNull();
      return heading!;
    });
    expect(micaHeading.textContent).toBe("MiCA authorization");
    expect(micaHeading.querySelector("a")?.getAttribute("href")).toBe("/compliance/?regime=mica#mica");
    expect(panel("compliance-overview-panel").childElementCount).toBe(0);
    const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  }, 30_000);

  it("lazily mounts the compliance workbench and applies search filtering", async () => {
    await renderWorkbench();

    expect(screen.getByRole("region", { name: "Compliance data" }).textContent).toContain("stablecoins");
    expect(screen.queryByText(/matching/)).toBeNull();

    fireEvent.change(screen.getByLabelText("Search stablecoins by name or symbol"), {
      target: { value: "zzzz-no-such-stablecoin" },
    });

    await screen.findByText(/matching/);
    // Mounting the lazily loaded workbench chunk dominates this test; the
    // assertions themselves are immediate.
  }, 30_000);

  it("reads canonical type and peg filters and preserves explicit status, search and unrelated state on writes", async () => {
    window.history.replaceState(null, "", "/compliance/?regime=mica&status=authorized&type=EMT&peg=EUR&q=zzzz-no-such-stablecoin&campaign=retained#data");
    await renderWorkbench();

    expect(tab("MiCA").getAttribute("aria-selected")).toBe("true");
    expect(panel("compliance-mica-panel").hidden).toBe(false);
    expect(panel("compliance-overview-panel").hidden).toBe(true);
    expect(panel("compliance-genius-panel").hidden).toBe(true);
    expect(within(screen.getByRole("group", { name: "Filter by MiCA token type" })).getByRole("button", { name: "EMT" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(screen.getByRole("group", { name: "Filter by MiCA status" })).getByRole("button", { name: "Authorized" }).getAttribute("aria-pressed")).toBe("true");
    const pegs = within(screen.getByRole("group", { name: "Filter by peg currency" }));
    expect(pegs.getByRole("button", { name: "EUR" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pegs.getByRole("button", { name: "USD" }));

    await waitFor(() => expect(new URLSearchParams(window.location.search).get("peg")).toBe("USD"));
    const params = new URLSearchParams(window.location.search);
    expect(params.get("type")).toBe("EMT");
    expect(params.get("status")).toBe("authorized");
    expect(params.get("q")).toBe("zzzz-no-such-stablecoin");
    expect(params.get("campaign")).toBe("retained");
    expect(params.has("tokenType")).toBe(false);
    expect(params.has("pegCurrency")).toBe(false);
    expect(window.location.hash).toBe("#data");
  }, 30_000);

  it.each([
    ["/compliance/?status=authorized", "MiCA"],
    ["/compliance/?type=EMT", "MiCA"],
    ["/compliance/?status=issuer-announced-intent", "GENIUS"],
  ])("infers the regime from canonical filters at %s", async (url, expectedTab) => {
    window.history.replaceState(null, "", url);
    await renderWorkbench();

    await waitFor(() => expect(tab(expectedTab).getAttribute("aria-selected")).toBe("true"));
    expect(tab("Overview").getAttribute("aria-selected")).toBe("false");
  }, 30_000);

  it("moves roving tab focus with arrows and Home/End and links tabs to mounted panels", async () => {
    await renderWorkbench();

    const overview = tab("Overview");
    expect(overview.id).toBe("compliance-tab-all");
    expect(overview.getAttribute("aria-controls")).toBe("compliance-overview-panel");
    expect(overview.tabIndex).toBe(0);
    expect(tab("MiCA").tabIndex).toBe(-1);
    expect(panel("compliance-overview-panel").getAttribute("aria-labelledby")).toBe("compliance-tab-all");
    expect(panel("compliance-mica-panel").getAttribute("aria-labelledby")).toBe("compliance-tab-mica");
    expect(panel("compliance-genius-panel").getAttribute("aria-labelledby")).toBe("compliance-tab-genius");
    expect(panel("compliance-genius-panel").getAttribute("role")).toBe("tabpanel");

    overview.focus();
    fireEvent.keyDown(overview, { key: "ArrowRight" });
    await waitFor(() => expect(tab("MiCA").getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(tab("MiCA"));
    expect(tab("MiCA").tabIndex).toBe(0);
    expect(panel("compliance-mica-panel").hidden).toBe(false);

    fireEvent.keyDown(tab("MiCA"), { key: "End" });
    await waitFor(() => expect(tab("GENIUS").getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(tab("GENIUS"));
    expect(panel("compliance-genius-panel").hidden).toBe(false);
    expect(panel("compliance-mica-panel").hidden).toBe(true);

    fireEvent.keyDown(tab("GENIUS"), { key: "ArrowRight" });
    await waitFor(() => expect(tab("Overview").getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(tab("Overview"));

    fireEvent.keyDown(tab("Overview"), { key: "ArrowLeft" });
    await waitFor(() => expect(tab("GENIUS").getAttribute("aria-selected")).toBe("true"));

    fireEvent.keyDown(tab("GENIUS"), { key: "Home" });
    await waitFor(() => expect(tab("Overview").getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(tab("Overview"));
    // Ordinary tab switches never move focus to a heading.
    expect(scrollIntoView).not.toHaveBeenCalled();
  }, 30_000);

  it.each([
    ["/compliance/?regime=mica#mica", "mica"],
    ["/compliance/?regime=genius#genius", "genius"],
    ["/compliance/?regime=genius&status=issuer-announced-intent#implementation-watch", "implementation-watch"],
    ["/compliance/?regime=mica&status=authorized&campaign=x#data", "data"],
  ])("aligns legacy permalink %s once its lazily mounted target is visible", async (url, targetId) => {
    window.history.replaceState(null, "", url);
    await renderWorkbench();

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
    expect(scrollIntoView.mock.instances[0]).toBe(document.getElementById(targetId));
    expect(new URLSearchParams(window.location.search).get("campaign")).toBe(url.includes("campaign") ? "x" : null);
  }, 30_000);

  it("does not infer a regime from a fragment or scroll to a hidden heading", async () => {
    window.history.replaceState(null, "", "/compliance/#genius");
    await renderWorkbench();

    await waitFor(() => expect(tab("Overview").getAttribute("aria-selected")).toBe("true"));
    expect(panel("compliance-genius-panel").hidden).toBe(true);
    expect(scrollIntoView).not.toHaveBeenCalled();
  }, 30_000);

  it("reconciles Back/Forward URL state into the visible panel", async () => {
    window.history.replaceState(null, "", "/compliance/?regime=mica&status=authorized");
    await renderWorkbench();
    await waitFor(() => expect(tab("MiCA").getAttribute("aria-selected")).toBe("true"));

    const watch = "/compliance/?regime=genius&status=issuer-announced-intent#implementation-watch";
    window.history.replaceState(null, "", watch);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(tab("GENIUS").getAttribute("aria-selected")).toBe("true"));
    expect(panel("compliance-genius-panel").hidden).toBe(false);
    expect(panel("compliance-mica-panel").hidden).toBe(true);
    expect([document.getElementById("mica"), document.getElementById("implementation-watch")?.isConnected]).toEqual([null, true]);
    expect(new URLSearchParams(window.location.search).get("status")).toBe("issuer-announced-intent");

    window.history.replaceState(null, "", "/compliance/?peg=EUR&q=zzzz");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(tab("Overview").getAttribute("aria-selected")).toBe("true"));
    expect(within(screen.getByRole("group", { name: "Filter by peg currency" })).getByRole("button", { name: "EUR" }).getAttribute("aria-pressed")).toBe("true");
    expect(document.getElementById("genius")).toBeNull();

    // Back realigns a permalink left earlier.
    window.history.replaceState(null, "", watch);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));
  }, 30_000);
});

describe("ComplianceStatusDistributionBars", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/compliance/");
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/compliance/");
  });

  it("keeps each neutral GENIUS outcome visually distinct and clickable in both bar and legend", () => {
    const { container } = render(
      createElement(ComplianceStatusDistributionBars, { distribution: {
        mica: [{ status: "authorized", count: 12 }],
        genius: [
          { status: "issuer-announced-intent", count: 3 },
          { status: "no-public-authorization-found", count: 137 },
          { status: "not-applicable", count: 52 },
          { status: "unknown", count: 4 },
        ],
      } }),
    );

    const queries = screen.getAllByRole("link").map((link) => link.getAttribute("href")?.split("?")[1]);
    expect(queries).toContain("regime=genius&status=no-public-authorization-found");
    expect(queries).toContain("regime=genius&status=not-applicable");
    expect(queries).toContain("regime=genius&status=unknown");
    expect(queries).not.toContain("regime=genius&status=all");
    expect(screen.getByText("196 assessed")).toBeTruthy();
    expect(screen.getAllByText("Not Applicable").length).toBeGreaterThan(0);

    // Visually differentiate the three GENIUS neutral outcomes (R1-R8).
    const noneFoundClass = container.querySelector('[data-status="no-public-authorization-found"]')?.className ?? "";
    const notApplicableClass = container.querySelector('[data-status="not-applicable"]')?.className ?? "";
    const unknownClass = container.querySelector('[data-status="unknown"]')?.className ?? "";
    expect(noneFoundClass).not.toBe(notApplicableClass);
    expect(unknownClass).toContain("border-dashed");
    expect(unknownClass).toContain("repeating-linear-gradient");

    // Clicking a legend item toggles the status filter on and off.
    const legendUnknown = container.querySelector('[data-legend-status="unknown"]') as HTMLElement;
    expect(legendUnknown.tagName).toBe("A");
    fireEvent.click(legendUnknown);
    expect(new URLSearchParams(window.location.search).get("regime")).toBe("genius");
    expect(new URLSearchParams(window.location.search).get("status")).toBe("unknown");
    expect(legendUnknown.getAttribute("aria-current")).toBe("true");

    fireEvent.click(legendUnknown);
    expect(new URLSearchParams(window.location.search).get("regime")).toBe("genius");
    expect(new URLSearchParams(window.location.search).get("status")).toBeNull();
  });

  it("infers the active regime from status-only URLs so matching bar and legend segments highlight", () => {
    window.history.replaceState(null, "", "/compliance/?status=authorized");
    const { container, unmount } = render(
      createElement(ComplianceStatusDistributionBars, { distribution: {
        mica: [
          { status: "authorized", count: 12 },
          { status: "pending", count: 3 },
        ],
        genius: [{ status: "issuer-announced-intent", count: 4 }],
      } }),
    );

    expect(container.querySelector('[data-status="authorized"]')?.getAttribute("aria-current")).toBe("true");
    expect(container.querySelector('[data-legend-status="authorized"]')?.getAttribute("aria-current")).toBe("true");
    expect(container.querySelector('[data-status="pending"]')?.className).toContain("opacity-45");
    unmount();

    window.history.replaceState(null, "", "/compliance/?status=issuer-announced-intent");
    const geniusView = render(
      createElement(ComplianceStatusDistributionBars, { distribution: {
        mica: [{ status: "authorized", count: 12 }],
        genius: [
          { status: "issuer-announced-intent", count: 4 },
          { status: "unknown", count: 2 },
        ],
      } }),
    );
    expect(geniusView.container.querySelector('[data-status="issuer-announced-intent"]')?.getAttribute("aria-current")).toBe("true");
    expect(geniusView.container.querySelector('[data-legend-status="issuer-announced-intent"]')?.getAttribute("aria-current")).toBe("true");
  });
});
