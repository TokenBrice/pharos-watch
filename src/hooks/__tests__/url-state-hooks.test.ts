// @vitest-environment jsdom

import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement, useLayoutEffect, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCompareSelection } from "@/hooks/use-compare-selection";
import { useHomeAltFilters } from "@/hooks/use-home-alt-filters";
import { isUrlFilterClearValue, useUrlFilters } from "@/hooks/use-url-filters";

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
const Probe = () => createElement("div", { "data-testid": "peg-filter" }, useUrlFilters().searchParams.get("peg") ?? "");
function LateProbe({ nextUrl }: { nextUrl: string }) {
  const { searchParams } = useUrlFilters();
  useLayoutEffect(() => { window.history.replaceState(null, "", nextUrl); }, [nextUrl]);
  return createElement("div", { "data-testid": "peg-filter" }, searchParams.get("peg") ?? "");
}
beforeEach(() => { window.history.replaceState(null, "", "/"); });

describe("isUrlFilterClearValue", () => {
  it.each([[["", "all"], true], [["1", "0", "USD"], false]] as const)("classifies %j -> %s", (vals, exp) => {
    for (const v of vals) expect(isUrlFilterClearValue(v)).toBe(exp);
  });
});

describe("useUrlFilters", () => {
  it("syncs same-page pushState, mount-committed replaceState, and batched same-tick writes", async () => {
    const first = render(createElement(Probe));
    expect(screen.getByTestId("peg-filter").textContent).toBe("");
    await act(async () => { window.history.pushState(null, "", "/?peg=fiat-non-usd-peg#home-alt-rankings"); await Promise.resolve(); });
    expect(screen.getByTestId("peg-filter").textContent).toBe("fiat-non-usd-peg");
    first.unmount();

    const late = render(createElement(LateProbe, { nextUrl: "/screener/?peg=USD" }));
    await waitFor(() => expect(screen.getByTestId("peg-filter").textContent).toBe("USD"));
    late.unmount();

    window.history.replaceState(null, "", "/liquidity/?existing=1#data");
    const events: Event[] = [], onEvt = (e: Event) => events.push(e);
    window.addEventListener("pharos:url-filter-history-change", onEvt);
    try {
      const { result } = renderHook(() => useUrlFilters());
      act(() => {
        result.current.setParam("peg", "EUR");
        result.current.setParams({ tier: "deep" });
        result.current.replaceParams((p) => p.set("sort", "tvl"));
        result.current.pushSearchParams((p) => p.set("route", "protocol:curve"));
      });
      expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({ existing: "1", peg: "EUR", tier: "deep", sort: "tvl", route: "protocol:curve" });
      expect([window.location.hash, events.length]).toEqual(["#data", 4]);
      // The patched history method must not announce the same write again.
      await act(async () => { await Promise.resolve(); });
      expect(events).toHaveLength(4);
    } finally { window.removeEventListener("pharos:url-filter-history-change", onEvt); }
  });
});

describe("useUrlFilters interruptible reads", () => {
  it("keeps urgent state ahead of the URL-driven render and still catches mount writes", async () => {
    const seen: string[] = [];
    let type = (_value: string) => {};
    function Draft() {
      const { getParam, setParam } = useUrlFilters({ interruptible: true });
      const [draft, setDraft] = useState("");
      useLayoutEffect(() => { window.history.replaceState(null, "", "/yield/?q=mount"); }, []);
      useLayoutEffect(() => { type = (value) => { setDraft(value); setParam("q", value); }; });
      seen.push(`${draft}|${getParam("q")}`);
      return createElement("div", { "data-testid": "q" }, getParam("q"));
    }
    render(createElement(Draft));
    await waitFor(() => expect(screen.getByTestId("q").textContent).toBe("mount"));
    seen.length = 0;
    await act(async () => { type("dai"); });
    expect([seen[0], seen.at(-1)]).toEqual(["dai|mount", "dai|dai"]);
  });
});

describe("useHomeAltFilters", () => {
  it("syncs URL navigation and universe transitions", async () => {
    const { result } = renderHook(() => useHomeAltFilters());
    expect([result.current.activePeg, result.current.activeUniverse]).toEqual(["all", "core"]);
    await act(async () => { window.history.pushState(null, "", "/?peg=fiat-non-usd-peg#home-alt-rankings"); await Promise.resolve(); });
    expect([result.current.activePeg, result.current.activeFilters]).toEqual(["fiat-non-usd-peg", ["fiat-non-usd-peg"]]);
    for (const [u, search] of [["variants", "?variant=variants"], ["funds", "?variant=funds"], ["core", ""]] as const) {
      window.history.replaceState(null, "", "/");
      await act(async () => { result.current.setActiveUniverse(u); await Promise.resolve(); });
      expect([result.current.activeUniverse, window.location.search]).toEqual([u, search]);
    }
  });
});

describe("useCompareSelection", () => {
  const renderAt = (url: string) => { window.history.replaceState(null, "", url); return renderHook(() => useCompareSelection()).result; };
  beforeEach(() => { window.history.replaceState(null, "", "/compare/"); });

  it.each([
    ["/compare/?coins=1,usdc-circle&range=30d", "?coins=usdc-circle&range=30d", ["usdc-circle"]],
    ["/compare/?coins=usdc-circle,usdt-tether&range=90d", "?coins=usdc-circle,usdt-tether&range=90d", ["usdc-circle", "usdt-tether"]],
    ["/compare/#coins=usdc-circle,1", "?coins=usdc-circle", ["usdc-circle"]],
    ["/compare/?coins=usdt-tether#coins=usdc-circle", "?coins=usdt-tether", ["usdt-tether"]],
  ] as const)("normalizes %s", async (url, search, ids) => {
    const result = renderAt(url);
    await waitFor(() => expect([window.location.search, window.location.hash, result.current.selectedIds]).toEqual([search, "", ids]));
  });

  it.each(["/compare/", "/compare/?coins=usdt-tether,usdc-circle"])("adopts same-route #coins= pushState from %s", async (start) => {
    const result = renderAt(start);
    if (start.includes("usdt")) await waitFor(() => expect(result.current.selectedIds).toEqual(["usdt-tether", "usdc-circle"]));
    else expect(result.current.selectedIds).toEqual([]);
    await act(async () => { window.history.pushState(null, "", "/compare/#coins=paxg-paxos,xaut-tether"); await Promise.resolve(); });
    await waitFor(() => expect(result.current.selectedIds).toEqual(["paxg-paxos", "xaut-tether"]));
    expect([window.location.search, window.location.hash]).toEqual(["?coins=paxg-paxos%2Cxaut-tether", ""]);
  });
});
