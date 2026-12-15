// @vitest-environment jsdom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBandStripCells, RegimeBar, RegimeBarToggle } from "@/components/psi-beacon/regime-bar";
import { CHROME_DISMISS_EVENT, dismissChromeOverlays } from "@/lib/chrome-popover";
import { PSI_HEX_COLORS, PSI_UNKNOWN_BAND_HEX } from "@shared/lib/classification";
import { DATA_HEALTH_PRESETS } from "@/lib/data-health-config";

afterEach(cleanup);

const useStabilityIndexMock = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-shell-queries", () => ({ useStabilityIndex: useStabilityIndexMock }));
vi.mock("@/hooks/use-hydrated", () => ({ useHydrated: () => true }));
const usePathnameMock = vi.hoisted(() => vi.fn(() => "/depeg/"));
vi.mock("next/navigation", () => ({ usePathname: usePathnameMock }));

describe("buildBandStripCells", () => {
  const todayMidnight = Date.UTC(2026, 9, 9) / 1000;
  const computedAt = todayMidnight + 12 * 3600;

  it("aligns a complete month oldest-first and excludes current and expired days", () => {
    const history = Array.from({ length: 31 }, (_, index) => ({
      date: todayMidnight - index * 86_400,
      band: "STEADY",
    }));
    const cells = buildBandStripCells([
      ...history,
      { date: todayMidnight - 90 * 86_400, band: "CRISIS" },
    ], computedAt);
    expect(cells).toHaveLength(30);
    expect(cells.map((cell) => cell?.date)).toEqual(
      Array.from({ length: 30 }, (_, index) => todayMidnight - (30 - index) * 86_400),
    );
    expect(cells.every((cell) => cell?.band === "STEADY")).toBe(true);
  });

  it("leaves sparse bootstrap and interior missing days in their calendar positions", () => {
    const yesterday = todayMidnight - 86_400;
    const threeDaysAgo = todayMidnight - 3 * 86_400;
    const cells = buildBandStripCells([
      { date: yesterday, band: "TREMOR" },
      { date: threeDaysAgo, band: "STEADY" },
      { date: todayMidnight - 90 * 86_400, band: "CRISIS" },
    ], computedAt);
    expect(cells).toHaveLength(30);
    expect(cells.slice(0, 27)).toEqual(Array(27).fill(null));
    expect(cells.slice(27)).toEqual([
      { date: threeDaysAgo, band: "STEADY" },
      null,
      { date: yesterday, band: "TREMOR" },
    ]);
    expect(buildBandStripCells(undefined, computedAt)).toEqual(Array(30).fill(null));
  });
});

describe("RegimeBar freshness", () => {
  it.each(["fresh", "expired", "refresh-failed", "generation-expired", "authority-unavailable", "warning-only", "metadata-absent"] as const)(
    "qualifies %s PSI using the canonical producer freshness policy",
    (state) => {
      const now = Date.now();
      const generation = Math.floor((state === "expired" || state === "generation-expired" || state === "metadata-absent"
        ? now - DATA_HEALTH_PRESETS.stabilityIndex.staleTime * 10 : now) / 1000);
      useStabilityIndexMock.mockReturnValue({
        data: { current: { score: 5, band: "BEDROCK", computedAt: generation, components: {} } },
        dataUpdatedAt: now,
        error: state === "refresh-failed" ? new Error("refresh failed") : null,
        meta: state === "authority-unavailable"
          ? { updatedAt: null, ageSeconds: null, status: "unknown", reason: "producer-clock-unavailable" }
          : state === "warning-only"
            ? { status: "degraded", warning: "Producer unavailable" }
            : state === "metadata-absent" ? null
              : { updatedAt: state === "generation-expired" ? Math.floor(now / 1000) : generation,
                ageSeconds: (now / 1000) - generation, status: "fresh" },
      });
      const html = renderToStaticMarkup(createElement(RegimeBar));
      if (state === "fresh") {
        expect(html).toContain('aria-label="Market regime: Bedrock, PSI 5.0, raw instant"');
        expect(html).toContain(`background-color:${PSI_HEX_COLORS.BEDROCK}`);
        expect(html).not.toContain("Retained observation");
      } else {
        // Global chrome: a neutral date, never data-health state words.
        expect(html).toContain('aria-label="Market regime as of ');
        expect(html).toMatch(/>As of [^<]+</);
        expect(html).not.toMatch(/unavailable|Retained observation|refresh failed|stale|degraded/i);
        expect(html).toContain(`background-color:${PSI_UNKNOWN_BAND_HEX}`);
        expect(html).not.toContain('aria-label="Market regime:');
        expect(html).not.toContain(`background-color:${PSI_HEX_COLORS.BEDROCK}`);
      }
      // The 3px line is decorative: the bar is not a control, and its only
      // button is the panel's close control (inert while collapsed).
      expect(html.startsWith("<div")).toBe(true);
      expect(html.match(/<button/g)).toHaveLength(1);
      expect(html).toContain('aria-label="Close market regime details"');
      expect(html).toContain("size-11");
      expect(html).toContain("lg:size-9");
      expect(html).toContain("lg:min-h-0");
      expect(html).toContain("invisible");
      expect(html).toContain("visibility_0ms_linear_200ms");
      expect(html).toContain("motion-reduce:transition-none");
      expect(html).toContain("top-[var(--sticky-header-bottom,3.75rem)]");
      expect(html).toMatch(/href="\/stability-index\/?"/);
      expect(html).toContain("Open Stability Index");
      // The beacon glyph is decorative (the button carries the label) and drops to an outline when retained.
      expect(html).toMatch(/<svg[^>]*aria-hidden="true"[^>]*data-testid="psi-beacon-micro"[^>]*data-state="(current|retained)"/);
      expect(html).toContain(`data-state="${state === "fresh" ? "current" : "retained"}"`);
    },
  );

  it("renders a visible hairline while PSI is loading instead of a transparent bar", () => {
    useStabilityIndexMock.mockReturnValue({
      data: undefined,
      dataUpdatedAt: 0,
      error: null,
      meta: null,
      isPending: true,
    });
    const html = renderToStaticMarkup(createElement(RegimeBar));
    expect(html).toContain("bg-border/60");
    expect(html).toContain("h-[3px]");
  });
});

describe("RegimeBarToggle", () => {
  const now = Date.now();
  const fresh = () => useStabilityIndexMock.mockReturnValue({
    data: { current: { score: 72, band: "STEADY", computedAt: Math.floor(now / 1000), components: {} } },
    dataUpdatedAt: now,
    error: null,
    meta: { updatedAt: Math.floor(now / 1000), ageSeconds: 0, status: "fresh" },
  });

  it("is a labelled disclosure for the regime panel whose name contains its visible text", () => {
    usePathnameMock.mockReturnValue("/depeg/");
    fresh();
    const html = renderToStaticMarkup(createElement(RegimeBarToggle));
    expect(html).toMatch(/^<button type="button" aria-expanded="false" aria-controls="regime-bar-panel"/);
    // One decimal, as on the pages.
    expect(html).toContain('aria-label="Market regime: Steady, PSI 72.0, raw instant. Market regime details"');
    expect(html).toMatch(/PSI <span[^>]*>72\.0<\/span>/);
    expect(html).toContain("rounded-full border");
    expect(html).toContain("min-w-[6rem]");
    expect(html).toContain("<svg");
  });

  it("reserves pill width on interior routes while loading and renders nothing on home", () => {
    useStabilityIndexMock.mockReturnValue({
      data: undefined,
      dataUpdatedAt: 0,
      error: null,
      meta: null,
      isPending: true,
    });
    usePathnameMock.mockReturnValue("/depeg/");
    const loadingHtml = renderToStaticMarkup(createElement(RegimeBarToggle));
    expect(loadingHtml).toContain("min-w-[6rem]");
    expect(loadingHtml).toContain('aria-hidden="true"');

    usePathnameMock.mockReturnValue("/");
    expect(renderToStaticMarkup(createElement(RegimeBarToggle))).toBe("");
    usePathnameMock.mockReturnValue("/depeg/");
  });

  it("coordinates with chrome-dismiss events, outside clicks, and Escape without overriding handled Escape", () => {
    usePathnameMock.mockReturnValue("/depeg/");
    fresh();
    const dismissSpy = vi.fn();
    window.addEventListener(CHROME_DISMISS_EVENT, dismissSpy);
    try {
      render(
        createElement(
          "div",
          null,
          createElement(RegimeBar),
          createElement(RegimeBarToggle),
          createElement("button", { type: "button" }, "Outside control"),
        ),
      );

      const toggle = screen.getByRole("button", { name: /Market regime details/ });
      const panel = document.getElementById("regime-bar-panel")!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(panel.className).toContain("invisible");

      // Expanding broadcasts chrome-dismiss("regime-bar").
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(panel.className).toContain("visible");
      expect(dismissSpy).toHaveBeenCalledTimes(1);
      expect((dismissSpy.mock.calls[0]![0] as CustomEvent<{ source: string }>).detail.source).toBe("regime-bar");

      // Clicking inside the panel keeps it open; clicking outside collapses it.
      fireEvent.pointerDown(panel);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      fireEvent.pointerDown(screen.getByRole("button", { name: "Outside control" }));
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      // Dismiss broadcast from another overlay collapses the panel.
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      act(() => {
        dismissChromeOverlays("top-nav");
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      // Escape with defaultPrevented=true is ignored; fresh Escape closes the panel.
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const handledEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
      handledEscape.preventDefault();
      act(() => {
        document.dispatchEvent(handledEscape);
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("true");

      const freshEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
      act(() => {
        document.dispatchEvent(freshEscape);
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
    } finally {
      window.removeEventListener(CHROME_DISMISS_EVENT, dismissSpy);
    }
  });
});
