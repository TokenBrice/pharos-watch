// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { DepegFeed } from "@/components/depeg/depeg-feed";
import { cleanupFrontendTest, installMatchMediaMock } from "@/test-utils/frontend";
import { makeDews, makeEvent } from "./depeg.test-support";
import { DEWSAlertFeed } from "@/components/dews/dews-alert-feed";

vi.mock("@/hooks/use-prefetch-stablecoin", () => ({
  usePrefetchStablecoin: () => vi.fn(),
}));

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

describe("DepegFeed", () => {
  beforeEach(() => {
    installMatchMediaMock(true);
  });

  afterEach(cleanupFrontendTest);

  it("renders ongoing incidents before newer closed events", () => {
    render(
      <DepegFeed
        events={[
          makeEvent({ id: 1, symbol: "NEW", startedAt: 1_700_100_000, endedAt: 1_700_101_000 }),
          makeEvent({ id: 2, symbol: "OLD", startedAt: 1_700_000_000, endedAt: null }),
        ]}
      />,
    );

    const links = screen.getAllByRole("link");
    expect(links[0].textContent).toContain("OLD");
    expect(links[0].textContent).toContain("LIVE");
    expect(links[0].querySelector("[tabindex]")).toBeNull();
  });

  it("renders an all-clear message when no events exist", () => {
    render(<DepegFeed events={[]} emptyMessage="No confirmed active depeg incidents." />);

    expect(screen.getByText("No confirmed active depeg incidents.")).toBeTruthy();
  });

  it("reflects the current events set after the feed updates (seen-id scope follows events)", () => {
    const { rerender } = render(
      <DepegFeed events={[makeEvent({ id: 1, symbol: "ALPHA" })]} />,
    );
    expect(screen.getByText("ALPHA")).toBeTruthy();

    act(() => {
      rerender(<DepegFeed events={[makeEvent({ id: 2, symbol: "BETA" })]} />);
    });

    expect(screen.getByText("BETA")).toBeTruthy();
    expect(screen.queryByText("ALPHA")).toBeNull();
  });
});

const signal = makeDews({
    score: 70,
    band: "WARNING",
    signals: {
      supply: { value: 80, available: true },
      diverg: { value: 60, available: true },
    },
    amplifiers: { psi: 1.1, contagion: 1.08 },
    computedAt: 1_700_000_000,
});

describe("DEWSAlertFeed", () => {
  it.each([[false, false], [true, false], [true, true]])("shows top drivers and amplifiers for elevated rows (embedded=%s, reserved=%s)", (embedded, reserveSpace) => {
    const { container } = render(<DEWSAlertFeed embedded={embedded} reserveSpace={reserveSpace} signals={{ "test-coin": signal }} />);
    expect(container.innerHTML.includes("min-h-17 sm:min-h-10")).toBe(reserveSpace);

    expect(screen.getByText(/Supply Velocity/i)).toBeTruthy();
    expect(screen.getByText(/PSI 1.10x/i)).toBeTruthy();
    expect(screen.getByText(/Contagion 1.08x/i)).toBeTruthy();
  });

  it("omits the module when the DEWS aggregate is empty or unreadable", () => {
    const { container } = render(<DEWSAlertFeed signals={{}} />);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByText(/below ALERT/)).toBeNull();
  });

  it("keeps the all-clear only for a census whose assets were actually observed", () => {
    render(<DEWSAlertFeed signals={{ "test-coin": { ...signal, band: "CALM" } }} />);

    expect(screen.getByText("All peg-catalog assets with DEWS coverage are below ALERT.")).toBeTruthy();
  });
});
