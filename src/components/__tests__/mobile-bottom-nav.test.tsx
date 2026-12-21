// @vitest-environment jsdom

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileBottomNav } from "@/components/mobile-bottom-nav";
import { QUICK_NAV_ITEMS } from "@/lib/nav-config";
import { OPEN_NAV_DRAWER_EVENT, setNavDrawerOpen } from "@/lib/nav-drawer";

const { pathnameMock, snapshotMock } = vi.hoisted(() => ({ pathnameMock: vi.fn(), snapshotMock: vi.fn(() => ({ data: undefined as unknown })) }));
vi.mock("@/hooks/use-shell-queries", () => ({ useHomepageSnapshot: snapshotMock }));
vi.mock("next/navigation", () => ({ usePathname: () => pathnameMock() }));
vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
const routeItems = QUICK_NAV_ITEMS.filter((i) => !["/stability-index/", "/freezewatch/"].includes(i.href));
afterEach(() => { act(() => setNavDrawerOpen(false)); vi.clearAllMocks(); });

describe("MobileBottomNav", () => {
  it("renders the configured routes and marks Home current", () => {
    pathnameMock.mockReturnValue("/");
    render(<MobileBottomNav />);
    const nav = screen.getByRole("navigation", { name: "Mobile navigation" });
    const links = within(nav).getAllByRole("link");
    expect(links).toHaveLength(routeItems.length); expect(screen.getAllByRole("button")).toHaveLength(1);
    routeItems.forEach((item, i) => {
      expect(links[i]?.getAttribute("href")).toBe(item.href);
      expect(links[i]?.textContent).toContain(item.shortLabel ?? item.label);
    });
    const home = screen.getByRole("link", { name: "Home" });
    expect(home.getAttribute("aria-current")).toBe("page");
    const depeg = screen.getByRole("link", { name: "Depeg" });
    expect(depeg.getAttribute("href")).toBe("/depeg/"); expect(depeg.getAttribute("aria-current")).toBeNull();
  });

  it("badges Depeg with the open-incident count and names it for assistive tech", () => {
    pathnameMock.mockReturnValue("/");
    snapshotMock.mockReturnValue({ data: { incidents: { data: { activeDepegCount: 1, recentActiveDepegCount: 1, longRunningActiveDepegCount: 0 } } } });
    const v = render(<MobileBottomNav />);
    const depeg = screen.getByRole("link", { name: /^Depeg/ });
    expect(screen.getByRole("link", { name: "Depeg, 1 recent depeg" })).toBe(depeg);
    expect(depeg.querySelector('span[aria-hidden="true"]')?.textContent).toBe("1");
    for (const [data, pill, sr] of [
      [{ activeDepegCount: 5, recentActiveDepegCount: 2, longRunningActiveDepegCount: 3 }, "2", ", 2 recent depegs, 3 long-running"],
      [{ activeDepegCount: 4, recentActiveDepegCount: 0, longRunningActiveDepegCount: 4 }, null, ", 0 recent, 4 long-running active depegs"],
      [{ activeDepegCount: 3 }, null, null],
    ] as const) {
      snapshotMock.mockReturnValue({ data: { incidents: { data } } }); v.rerender(<MobileBottomNav />);
      expect(depeg.querySelector('span[aria-hidden="true"]')?.textContent ?? null).toBe(pill);
      expect(screen.getByRole("link", { name: `Depeg${sr ?? ""}` })).toBe(depeg);
    }
    snapshotMock.mockReturnValue({ data: undefined });
  });

  it("opens the drawer and exposes its state on drawer-only routes", () => {
    pathnameMock.mockReturnValue("/");
    const handleOpen = vi.fn(); window.addEventListener(OPEN_NAV_DRAWER_EVENT, handleOpen);
    const { rerender } = render(<MobileBottomNav />);
    const menu = screen.getByRole("button", { name: "Menu" });
    expect([menu.getAttribute("aria-haspopup"), menu.getAttribute("aria-expanded")]).toEqual(["dialog", "false"]);
    fireEvent.click(menu); expect(handleOpen).toHaveBeenCalledOnce();
    act(() => setNavDrawerOpen(true));
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    act(() => setNavDrawerOpen(false));
    pathnameMock.mockReturnValue("/about/"); rerender(<MobileBottomNav />);
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    for (const link of screen.getAllByRole("link")) expect(link.getAttribute("aria-current")).toBeNull();
    window.removeEventListener(OPEN_NAV_DRAWER_EVENT, handleOpen);
  });
});
