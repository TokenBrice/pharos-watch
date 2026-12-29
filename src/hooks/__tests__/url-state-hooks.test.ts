// @vitest-environment jsdom

import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement, useLayoutEffect, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCompareSelection } from "@/hooks/use-compare-selection";
import { useHomeAltFilters } from "@/components/homepage/use-home-alt-filters";
import { useUrlSort } from "@/hooks/use-sort";
import { isUrlFilterClearValue, useUrlFilters } from "@/hooks/use-url-filters";
import { useUrlState } from "@/hooks/use-url-state";
import { pushHash, replaceSearch, type UrlStateSchema } from "@/lib/url-state";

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

describe("replaceSearch, pushHash, useUrlState, and disabled useUrlSort", () => {
  it("preserves history.state and hash by default in replaceSearch and updates hash in pushHash", () => {
    window.history.replaceState({ kept: 1 }, "", "/yield/?a=1#section");
    expect(replaceSearch((params) => params.set("b", "2"))).toBe(true);
    expect([window.location.search, window.location.hash, window.history.state]).toEqual([
      "?a=1&b=2",
      "#section",
      { kept: 1 },
    ]);
    expect(replaceSearch("?a=1&b=2")).toBe(false);
    expect(pushHash("next-section")).toBe(true);
    expect([window.location.search, window.location.hash, window.history.state]).toEqual([
      "?a=1&b=2",
      "#next-section",
      { kept: 1 },
    ]);
    expect(pushHash("#next-section")).toBe(false);
  });

  it("supports multiParam and pushState options in useUrlState", () => {
    const schema: UrlStateSchema<{ tags: readonly ("usd" | "eur")[] }> = {
      tags: { kind: "enumList", defaultValue: [], allowedValues: ["usd", "eur"], multiParam: true },
    };
    const pushSpy = vi.spyOn(window.history, "pushState");
    const { result } = renderHook(() => useUrlState(schema, { pushState: true }));
    act(() => { result.current.replaceState({ tags: ["usd", "eur"] }); });
    expect(window.location.search).toBe("?tags=usd&tags=eur");
    expect(result.current.state.tags).toEqual(["usd", "eur"]);
    expect(pushSpy).toHaveBeenCalled();
    pushSpy.mockRestore();
  });

  it("merges two same-tick patchState calls against live URL params in push and interruptible modes while preserving unrelated params and hash", () => {
    window.history.replaceState(null, "", "/?utm=keep#section");
    const schema: UrlStateSchema<{ tags: string[]; sort: "mcap" | "name" }> = {
      tags: { kind: "enumList", defaultValue: [], multiParam: true },
      sort: { kind: "enum", defaultValue: "mcap", allowedValues: ["mcap", "name"] },
    };
    const { result } = renderHook(() => useUrlState(schema, { pushState: true, interruptible: true }));
    act(() => {
      result.current.patchState({ tags: ["a", "b"] });
      result.current.patchState({ sort: "name" });
    });
    expect(window.location.search).toBe("?utm=keep&sort=name&tags=a&tags=b");
    expect(window.location.hash).toBe("#section");
    expect(result.current.state).toEqual({ tags: ["a", "b"], sort: "name" });

    // Back/Forward via popstate reconciles while keeping hash/unrelated params.
    act(() => {
      window.history.replaceState(null, "", "/?utm=keep&tags=a#section");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(result.current.state).toEqual({ tags: ["a"], sort: "mcap" });
    expect(window.location.hash).toBe("#section");
  });

  it("normalizes non-empty hash without leading # in replaceSearch", async () => {
    const { replaceSearch } = await import("@/lib/url-state");
    window.history.replaceState(null, "", "/?a=1");
    expect(replaceSearch("a=2", { hash: "target" })).toBe(true);
    expect(window.location.search).toBe("?a=2");
    expect(window.location.hash).toBe("#target");
  });

  it("does not subscribe to URL history when useUrlSort is disabled", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const { result } = renderHook(() => useUrlSort("mcap", "desc", ["mcap", "price"] as const, { enabled: false }));
    expect(addSpy.mock.calls.some(([type]) => type === "popstate" || type === "pharos:url-filter-history-change")).toBe(false);
    await act(async () => { window.history.replaceState(null, "", "/?sort=price&dir=asc"); await Promise.resolve(); });
    expect([result.current.sortKey, result.current.sortDirection]).toEqual(["mcap", "desc"]);
    addSpy.mockRestore();
  });
});
