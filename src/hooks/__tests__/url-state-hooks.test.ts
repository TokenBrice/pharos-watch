// @vitest-environment jsdom

import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement, useLayoutEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCompareSelection } from "@/hooks/use-compare-selection";
import { useHomeAltFilters } from "@/hooks/use-home-alt-filters";
import { isUrlFilterClearValue, useUrlFilters } from "@/hooks/use-url-filters";

vi.mock("@/lib/analytics", () => ({
  trackEvent: vi.fn(),
}));

function UrlFilterProbe() {
  const { searchParams } = useUrlFilters();
  return createElement("div", { "data-testid": "peg-filter" }, searchParams.get("peg") ?? "");
}

function LateCommittedUrlProbe({ nextUrl }: { nextUrl: string }) {
  const { searchParams } = useUrlFilters();
  useLayoutEffect(() => {
    window.history.replaceState(null, "", nextUrl);
  }, [nextUrl]);
  return createElement("div", { "data-testid": "peg-filter" }, searchParams.get("peg") ?? "");
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});


describe("isUrlFilterClearValue", () => {
  it.each([
    { name: "clears only explicit global sentinel values", values: ["", "all"], expected: true },
    { name: "preserves numeric and non-sentinel string values", values: ["1", "0", "USD"], expected: false },
  ])("$name", ({ values, expected }) => {
    for (const value of values) {
      expect(isUrlFilterClearValue(value)).toBe(expected);
    }
  });
});

describe("useUrlFilters", () => {
  it("syncs search params after same-page history navigation", async () => {
    render(createElement(UrlFilterProbe));

    expect(screen.getByTestId("peg-filter").textContent).toBe("");

    await act(async () => {
      window.history.pushState(null, "", "/?peg=fiat-non-usd-peg#home-alt-rankings");
      await Promise.resolve();
    });

    expect(screen.getByTestId("peg-filter").textContent).toBe("fiat-non-usd-peg");
  });

  it("syncs the current browser URL after a route commits during mount", async () => {
    render(createElement(LateCommittedUrlProbe, { nextUrl: "/screener/?peg=USD" }));

    await waitFor(() => {
      expect(screen.getByTestId("peg-filter").textContent).toBe("USD");
    });
  });

  it("preserves same-tick multi-writes, hash, and synchronous history notifications", () => {
    window.history.replaceState(null, "", "/liquidity/?existing=1#data");
    const events: Event[] = [];
    const listener = (e: Event) => events.push(e);
    window.addEventListener("pharos:url-filter-history-change", listener);
    try {
      const { result } = renderHook(() => useUrlFilters());
      act(() => {
        result.current.setParam("peg", "EUR");
        result.current.setParams({ tier: "deep" });
        result.current.replaceParams((p) => p.set("sort", "tvl"));
        result.current.pushSearchParams((p) => p.set("route", "protocol:curve"));
      });
      const qs = new URLSearchParams(window.location.search);
      expect(Object.fromEntries(qs)).toEqual({
        existing: "1",
        peg: "EUR",
        tier: "deep",
        sort: "tvl",
        route: "protocol:curve",
      });
      expect(window.location.hash).toBe("#data");
      expect(events.length).toBeGreaterThanOrEqual(4);
    } finally {
      window.removeEventListener("pharos:url-filter-history-change", listener);
    }
  });
});

describe("useHomeAltFilters", () => {
  it("updates after same-page URL navigation", async () => {
    const { result } = renderHook(() => useHomeAltFilters());

    expect(result.current.activePeg).toBe("all");

    await act(async () => {
      window.history.pushState(null, "", "/?peg=fiat-non-usd-peg#home-alt-rankings");
      await Promise.resolve();
    });

    expect(result.current.activePeg).toBe("fiat-non-usd-peg");
    expect(result.current.activeFilters).toEqual(["fiat-non-usd-peg"]);
  });

  it("defaults to the core universe and exposes variants, catalog, and funds through the URL", async () => {
    const { result } = renderHook(() => useHomeAltFilters());

    expect(result.current.activeUniverse).toBe("core");

    await act(async () => {
      result.current.setActiveUniverse("variants");
      await Promise.resolve();
    });

    expect(result.current.activeUniverse).toBe("variants");
    expect(window.location.search).toBe("?variant=variants");

    await act(async () => {
      result.current.setActiveUniverse("funds");
      await Promise.resolve();
    });

    expect(result.current.activeUniverse).toBe("funds");
    expect(window.location.search).toBe("?variant=funds");

    await act(async () => {
      result.current.setActiveUniverse("core");
      await Promise.resolve();
    });

    expect(window.location.search).toBe("");
  });
});

function renderAt(url: string | URL | null) {
  window.history.replaceState(null, "", url);

  const { result } = renderHook(() => useCompareSelection());
  return result;
}

describe("useCompareSelection", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/compare/");
  });

  it("rewrites mixed legacy and canonical compare params to canonical ids", async () => {
    const result = renderAt("/compare/?coins=1,usdc-circle&range=30d");

    await waitFor(() => {
      expect(window.location.search).toBe("?coins=usdc-circle&range=30d");
    });

    expect(result.current.selectedIds).toEqual(["usdc-circle"]);
  });

  it("leaves canonical params unchanged", async () => {
    const result = renderAt("/compare/?coins=usdc-circle,usdt-tether&range=90d");

    await waitFor(() => {
      expect(result.current.selectedIds).toEqual(["usdc-circle", "usdt-tether"]);
    });

    expect(window.location.search).toBe("?coins=usdc-circle,usdt-tether&range=90d");
  });

  it("adopts a static-link #coins= prefill into the query and drops the fragment", async () => {
    const result = renderAt("/compare/#coins=usdc-circle,1");

    await waitFor(() => {
      expect(window.location.search).toBe("?coins=usdc-circle");
    });
    expect(window.location.hash).toBe("");
    expect(result.current.selectedIds).toEqual(["usdc-circle"]);
  });

  it("keeps an explicit query selection over a prefill fragment", async () => {
    const result = renderAt("/compare/?coins=usdt-tether#coins=usdc-circle");

    await waitFor(() => {
      expect(window.location.hash).toBe("");
    });
    expect(window.location.search).toBe("?coins=usdt-tether");
    expect(result.current.selectedIds).toEqual(["usdt-tether"]);
  });

  it("adopts a #coins= prefill after a same-route history push", async () => {
    const result = renderAt("/compare/");
    expect(result.current.selectedIds).toEqual([]);

    // Next commits a same-route hash link with pushState, which fires no
    // `hashchange`; only the patched history event announces it.
    await act(async () => {
      window.history.pushState(null, "", "/compare/#coins=paxg-paxos,xaut-tether");
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.selectedIds).toEqual(["paxg-paxos", "xaut-tether"]);
    });
    expect(window.location.search).toBe("?coins=paxg-paxos%2Cxaut-tether");
    expect(window.location.hash).toBe("");
  });

  it("switches an explicit selection when a same-route prefill link clears the query", async () => {
    const result = renderAt("/compare/?coins=usdt-tether,usdc-circle");
    await waitFor(() => {
      expect(result.current.selectedIds).toEqual(["usdt-tether", "usdc-circle"]);
    });

    await act(async () => {
      window.history.pushState(null, "", "/compare/#coins=paxg-paxos,xaut-tether");
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.selectedIds).toEqual(["paxg-paxos", "xaut-tether"]);
    });
    expect(window.location.search).toBe("?coins=paxg-paxos%2Cxaut-tether");
    expect(window.location.hash).toBe("");
  });
});
