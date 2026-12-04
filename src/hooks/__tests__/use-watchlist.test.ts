// @vitest-environment jsdom

import { act, renderHook, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWatchlist, WATCHLIST_STORAGE_KEY } from "@/hooks/use-watchlist";
import { usePinnedStablecoins } from "@/hooks/use-pinned-stablecoins";
import { MAX_PINNED_STABLECOINS, PINNED_STABLECOINS_STORAGE_KEY } from "@/lib/pinned-stablecoins";
import { CLIENT_ACTIVE_IDS } from "@shared/lib/stablecoins/client-registry";
import { useCommandPaletteHistory } from "@/hooks/use-command-palette-history";
import { usePortfolio } from "../use-portfolio";
import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ALL_COLUMNS } from "@/lib/column-visibility";
import {
  DEFAULT_VISIBLE_COLUMNS,
  MOBILE_DEFAULT_COLUMNS,
  normalizeVisibleColumns,
  usePreference,
} from "@/hooks/use-preferences";
import { useShowWorkMode } from "@/hooks/use-show-work-mode";

const LEGACY_PINNED_STORAGE_KEY = "pharos-pinned-stablecoins";
const LEGACY_YIELD_STORAGE_KEY = "pharos:yield-watchlist:v1";

describe("useWatchlist", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds, checks, removes, and toggles ids", async () => {
    const { result } = renderHook(() => useWatchlist());
    await waitFor(() => expect(result.current.isHydrated).toBe(true));

    act(() => result.current.add("usdc-circle"));
    expect(result.current.has("usdc-circle")).toBe(true);

    act(() => result.current.toggle("usdc-circle"));
    expect(result.current.has("usdc-circle")).toBe(false);

    act(() => result.current.toggle("usdt-tether"));
    expect(result.current.has("usdt-tether")).toBe(true);

    act(() => result.current.remove("usdt-tether"));
    expect(result.current.has("usdt-tether")).toBe(false);
  });

  it("persists changes to localStorage", async () => {
    const { result } = renderHook(() => useWatchlist());
    await waitFor(() => expect(result.current.isHydrated).toBe(true));

    act(() => {
      result.current.add("usdc-circle");
      result.current.add("dai-mkr");
    });

    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem(WATCHLIST_STORAGE_KEY) ?? "null");
      expect(Array.isArray(stored)).toBe(true);
      expect(stored).toContain("usdc-circle");
      expect(stored).toContain("dai-mkr");
    });
  });

  it("reads existing legacy yield watchlist from storage and dedupes", async () => {
    window.localStorage.setItem(
      LEGACY_YIELD_STORAGE_KEY,
      JSON.stringify(["usdc-circle", "usdc-circle", "dai-mkr"]),
    );

    const { result } = renderHook(() => useWatchlist());

    await waitFor(() => expect(result.current.isHydrated).toBe(true));
    await waitFor(() => expect([...result.current.idSet].sort()).toEqual(["dai-mkr", "usdc-circle"]));
  });

  it("keeps legacy watchlist keys when canonical migration storage write fails", async () => {
    const pinned = ["usdc-circle"];
    const yieldList = ["dai-mkr"];
    window.localStorage.setItem(LEGACY_PINNED_STORAGE_KEY, JSON.stringify(pinned));
    window.localStorage.setItem(LEGACY_YIELD_STORAGE_KEY, JSON.stringify(yieldList));

    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function setItem(this: Storage, key, value) {
      if (key === WATCHLIST_STORAGE_KEY) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return Reflect.apply(originalSetItem, this, [key, value]);
    });

    const { result } = renderHook(() => useWatchlist());

    await waitFor(() => expect(result.current.isHydrated).toBe(true));
    await waitFor(() => expect([...result.current.idSet].sort()).toEqual(["dai-mkr", "usdc-circle"]));
    expect(window.localStorage.getItem(WATCHLIST_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(LEGACY_PINNED_STORAGE_KEY) ?? "null")).toEqual(pinned);
    expect(JSON.parse(window.localStorage.getItem(LEGACY_YIELD_STORAGE_KEY) ?? "null")).toEqual(yieldList);
  });

  it("clears the list", async () => {
    const { result } = renderHook(() => useWatchlist());
    await waitFor(() => expect(result.current.isHydrated).toBe(true));

    act(() => {
      result.current.add("a");
      result.current.add("b");
    });
    expect(result.current.count).toBe(2);

    act(() => result.current.clear());
    expect(result.current.count).toBe(0);
  });

  it("propagates mutations between concurrently mounted consumers", async () => {
    const first = renderHook(() => useWatchlist());
    const second = renderHook(() => useWatchlist());
    await waitFor(() => expect(first.result.current.isHydrated).toBe(true));
    await waitFor(() => expect(second.result.current.isHydrated).toBe(true));

    act(() => first.result.current.add("usdc-circle"));

    await waitFor(() => expect(second.result.current.has("usdc-circle")).toBe(true));
    expect(second.result.current.count).toBe(1);

    act(() => second.result.current.remove("usdc-circle"));
    await waitFor(() => expect(first.result.current.has("usdc-circle")).toBe(false));
    expect(first.result.current.count).toBe(0);
  });

  it("syncs every mounted consumer when another tab writes canonical storage", async () => {
    const first = renderHook(() => useWatchlist());
    const second = renderHook(() => useWatchlist());
    await waitFor(() => expect(first.result.current.isHydrated).toBe(true));
    await waitFor(() => expect(second.result.current.isHydrated).toBe(true));

    const nextValue = JSON.stringify(["dai-mkr", "usdc-circle"]);
    act(() => {
      window.localStorage.setItem(WATCHLIST_STORAGE_KEY, nextValue);
      window.dispatchEvent(new StorageEvent("storage", {
        key: WATCHLIST_STORAGE_KEY,
        newValue: nextValue,
        storageArea: window.localStorage,
      }));
    });

    await waitFor(() => expect(first.result.current.ids).toEqual(["dai-mkr", "usdc-circle"]));
    await waitFor(() => expect(second.result.current.ids).toEqual(["dai-mkr", "usdc-circle"]));
  });
});

describe("usePinnedStablecoins", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("migrates legacy pinned ids into the canonical watchlist", async () => {
    window.localStorage.setItem(
      PINNED_STABLECOINS_STORAGE_KEY,
      JSON.stringify(["usdc-circle", "usdc-circle", "dai-makerdao"]),
    );

    const { result } = renderHook(() => usePinnedStablecoins());

    await waitFor(() => expect(result.current.pinnedIds).toEqual(["usdc-circle", "dai-makerdao"]));
    expect(JSON.parse(window.localStorage.getItem(WATCHLIST_STORAGE_KEY) ?? "null")).toEqual([
      "usdc-circle",
      "dai-makerdao",
    ]);
  });

  it("writes pin toggles through the shared watchlist storage", async () => {
    const { result } = renderHook(() => usePinnedStablecoins());

    await waitFor(() => expect(result.current.pinnedIds).toEqual([]));

    act(() => result.current.togglePinned("usdt-tether"));

    await waitFor(() => {
      expect(result.current.isPinned("usdt-tether")).toBe(true);
      expect(JSON.parse(window.localStorage.getItem(WATCHLIST_STORAGE_KEY) ?? "null")).toEqual(["usdt-tether"]);
      expect(window.localStorage.getItem(PINNED_STABLECOINS_STORAGE_KEY)).toBeNull();
    });
  });

  it("promotes a hidden saved star without dropping other watchlist entries and synchronizes ordinary unstars", () => {
    const savedIds = [...CLIENT_ACTIVE_IDS].slice(0, MAX_PINNED_STABLECOINS + 1);
    const hiddenId = savedIds[MAX_PINNED_STABLECOINS];
    window.localStorage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify(savedIds));
    const pins = renderHook(() => usePinnedStablecoins());
    const workspace = renderHook(() => useWatchlist());
    expect(pins.result.current.pinnedIds).toEqual(savedIds.slice(0, MAX_PINNED_STABLECOINS));
    expect(workspace.result.current.ids).toEqual(savedIds);
    expect(pins.result.current.isPinned(hiddenId)).toBe(false);
    expect(workspace.result.current.has(hiddenId)).toBe(true);

    act(() => pins.result.current.togglePinned(hiddenId));
    expect(pins.result.current.isPinned(hiddenId)).toBe(true);
    expect(pins.result.current.pinnedIds[0]).toBe(hiddenId);
    expect(workspace.result.current.ids).toEqual([hiddenId, ...savedIds.slice(0, MAX_PINNED_STABLECOINS)]);
    expect(JSON.parse(window.localStorage.getItem(WATCHLIST_STORAGE_KEY) ?? "null")).toEqual(workspace.result.current.ids);

    act(() => pins.result.current.togglePinned(hiddenId));
    expect(pins.result.current.isPinned(hiddenId)).toBe(false);
    expect(workspace.result.current.has(hiddenId)).toBe(false);
    expect(workspace.result.current.ids).toEqual(savedIds.slice(0, MAX_PINNED_STABLECOINS));

    act(() => workspace.result.current.add(hiddenId));
    expect(pins.result.current.isPinned(hiddenId)).toBe(true);
  });
});

const STORAGE_KEY = "pharos-command-palette-history";
const NOW = 1_750_000_000_000;
const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function makeStoredItem(id: string, timestamp: number) {
  return { id, type: "stablecoin", label: id.toUpperCase(), href: `/stablecoin/${id}/`, timestamp };
}

describe("useCommandPaletteHistory", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the same snapshot reference across rerenders when storage is unchanged", () => {
    const { result, rerender } = renderHook(() => useCommandPaletteHistory());
    const initialHistory = result.current.history;

    rerender();

    expect(result.current.history).toBe(initialHistory);
  });

  it("writes and clears recent history through the localStorage-backed store", () => {
    const { result } = renderHook(() => useCommandPaletteHistory());

    act(() => {
      result.current.addToHistory(
        "usdt-tether",
        "stablecoin",
        "Tether",
        "USDT",
        "/stablecoin/usdt-tether/",
      );
    });

    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toMatchObject({
      id: "usdt-tether",
      type: "stablecoin",
      label: "Tether",
      sublabel: "USDT",
      href: "/stablecoin/usdt-tether/",
    });

    act(() => {
      result.current.clearHistory();
    });

    expect(result.current.history).toEqual([]);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("ignores malformed items inside a valid history array", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        null,
        { id: "missing-fields" },
        {
          id: "usdc-usd-coin",
          type: "stablecoin",
          label: "USD Coin",
          sublabel: "USDC",
          href: "/stablecoin/usdc-usd-coin/",
          timestamp: Date.now(),
        },
      ]),
    );

    const { result } = renderHook(() => useCommandPaletteHistory());

    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toMatchObject({
      id: "usdc-usd-coin",
      type: "stablecoin",
      label: "USD Coin",
      sublabel: "USDC",
      href: "/stablecoin/usdc-usd-coin/",
    });
  });

  it("drops stored history at or before the seven-day cutoff but keeps fresher records", () => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      makeStoredItem("stale", NOW - HISTORY_RETENTION_MS - 1_000),
      makeStoredItem("at-cutoff", NOW - HISTORY_RETENTION_MS),
      makeStoredItem("fresh", NOW - HISTORY_RETENTION_MS + 1_000),
    ]));

    const { result } = renderHook(() => useCommandPaletteHistory());

    expect(result.current.history.map((item) => item.id)).toEqual(["fresh"]);
  });

  it("orders history newest-first and evicts entries beyond five", () => {
    vi.useFakeTimers({ now: NOW });
    const { result } = renderHook(() => useCommandPaletteHistory());

    for (const id of ["one", "two", "three", "four", "five", "six"]) {
      act(() => {
        vi.advanceTimersByTime(60_000);
        result.current.addToHistory(id, "stablecoin", id.toUpperCase(), undefined, `/stablecoin/${id}/`);
      });
    }

    expect(result.current.history).toHaveLength(5);
    expect(result.current.history.map((item) => item.id)).toEqual(["six", "five", "four", "three", "two"]);
    for (let i = 1; i < result.current.history.length; i++) {
      expect(result.current.history[i].timestamp).toBeLessThan(result.current.history[i - 1].timestamp);
    }
  });

  it.each(["rerender", "remount", "write"])("expires admitted history on %s with a stable snapshot", (boundary) => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      makeStoredItem("fresh", NOW),
      makeStoredItem("expiring", NOW - HISTORY_RETENTION_MS + 1_000),
    ]));
    let hook = renderHook(() => useCommandPaletteHistory());
    expect(hook.result.current.history.map((item) => item.id)).toEqual(["fresh", "expiring"]);

    act(() => vi.advanceTimersByTime(1_000));
    if (boundary === "remount") {
      hook.unmount();
      hook = renderHook(() => useCommandPaletteHistory());
    } else if (boundary === "write") {
      act(() => hook.result.current.addToHistory("fresh", "stablecoin", "FRESH", undefined, "/stablecoin/fresh/"));
    } else {
      hook.rerender();
    }

    expect(hook.result.current.history.map((item) => item.id)).toEqual(["fresh"]);
    const retained = hook.result.current.history;
    hook.rerender();
    expect(hook.result.current.history).toBe(retained);
  });

});

describe("Portfolio storage", () => {
  const STORAGE_KEY = "pharos:portfolio";

  describe("usePortfolio", () => {
    beforeEach(() => {
      window.localStorage.clear();
      window.history.replaceState(null, "", "/portfolio/");
    });

    it("normalizes stored holdings and writes the migrated state back", () => {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify([
          { coinId: "usdc-circle", amount: 0 },
          { coinId: "usdt-tether", amount: -1 },
          { coinId: "1", amount: 2 },
          { coinId: "not-a-coin", amount: 5 },
        ]),
      );

      const { result } = renderHook(() => usePortfolio());

      expect(result.current.holdings).toEqual([
        { coinId: "usdc-circle", amount: 0 },
      ]);
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual(result.current.holdings);
    });

    it("ignores invalid programmatic amounts", () => {
      const { result } = renderHook(() => usePortfolio());

      act(() => {
        result.current.addCoin("usdc-circle", 10);
        result.current.setAmount("usdc-circle", Infinity);
      });

      expect(result.current.holdings).toEqual([{ coinId: "usdc-circle", amount: 10 }]);
      expect(result.current.totalUsd).toBe(10);
    });

    it("persists clearAll for local storage portfolios", async () => {
      const { result } = renderHook(() => usePortfolio());

      act(() => {
        result.current.addCoin("usdc-circle", 10);
        result.current.clearAll();
      });

      await waitFor(() => {
        expect(window.localStorage.getItem(STORAGE_KEY)).toBe("[]");
      });
    });

    it("does not persist URL-sourced holdings to storage", () => {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([{ coinId: "usdt-tether", amount: 50 }]));
      window.history.replaceState(null, "", "/portfolio/?p=usdc-circle:0");

      const { result } = renderHook(() => usePortfolio());

      expect(result.current.isFromUrl).toBe(true);
      expect(result.current.holdings).toEqual([{ coinId: "usdc-circle", amount: 0 }]);
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual([
        { coinId: "usdt-tether", amount: 50 },
      ]);
    });

    it("seeds URL-sourced holdings from a router-supplied param without reading the location bar", () => {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([{ coinId: "usdt-tether", amount: 50 }]));
      // location bar is bare ("/portfolio/"); the param arrives from the caller.
      const { result } = renderHook(() => usePortfolio("usdc-circle:0"));

      expect(result.current.isFromUrl).toBe(true);
      expect(result.current.holdings).toEqual([{ coinId: "usdc-circle", amount: 0 }]);
    });

    it("ignores ?p= and ?coins= URL params when ignoreUrl is true and waits for urlReady", () => {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([{ coinId: "usde-ethena", amount: 500 }]));
      window.history.replaceState(null, "", "/pharoswatchbot/?coins=usdc-circle&p=usdt-tether:100");

      const { result, rerender } = renderHook(
        ({ ready }: { ready: boolean }) => usePortfolio(null, ready, { ignoreUrl: true }),
        { initialProps: { ready: false } },
      );

      expect(result.current.initialized).toBe(false);
      expect(result.current.holdings).toEqual([]);

      rerender({ ready: true });
      expect(result.current.initialized).toBe(true);
      expect(result.current.isFromUrl).toBe(false);
      expect(result.current.holdings).toEqual([{ coinId: "usde-ethena", amount: 500 }]);
    });

    it("switches between URL-owned and locally owned holdings on back/forward navigation", () => {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([{ coinId: "usdt-tether", amount: 50 }]));
      const { result, unmount } = renderHook(() => usePortfolio());
      expect(result.current.isFromUrl).toBe(false);

      const navigate = (path: string) => act(() => {
        window.history.pushState(null, "", path);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });

      navigate("/portfolio/?p=usdt-tether:25&coins=usdc-circle");
      expect(result.current.isFromUrl).toBe(true);
      expect(result.current.holdings).toEqual([
        { coinId: "usdt-tether", amount: 25 },
        { coinId: "usdc-circle", amount: 0 },
      ]);
      act(() => {
        result.current.setAmount("usdc-circle", 10);
      });
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual([
        { coinId: "usdt-tether", amount: 50 },
      ]);

      navigate("/portfolio/");
      expect(result.current.isFromUrl).toBe(false);
      expect(result.current.holdings).toEqual([{ coinId: "usdt-tether", amount: 50 }]);
      act(() => {
        result.current.addCoin("usdc-circle", 5);
      });
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual(result.current.holdings);

      unmount();
      navigate("/portfolio/?p=usdc-circle:1");
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null")).toHaveLength(2);
    });

    it("strips ?coins= from shareUrl() after removing or clearing handoff holdings", () => {
      window.history.replaceState(null, "", "/portfolio/?coins=usdc-circle,usdt-tether");
      const { result } = renderHook(() => usePortfolio());

      expect(result.current.holdings).toEqual([
        { coinId: "usdc-circle", amount: 0 },
        { coinId: "usdt-tether", amount: 0 },
      ]);

      act(() => {
        result.current.removeCoin("usdc-circle");
      });
      const afterRemove = new URL(result.current.shareUrl());
      expect(afterRemove.searchParams.has("coins")).toBe(false);
      expect(afterRemove.searchParams.get("p")).toBe("usdt-tether:0");

      act(() => {
        result.current.clearAll();
      });
      const afterClear = new URL(result.current.shareUrl());
      expect(afterClear.searchParams.has("coins")).toBe(false);
      expect(afterClear.searchParams.has("p")).toBe(false);
    });
  });
});

function renderToStringWithoutWindow(element: React.ReactElement): string {
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: undefined,
  });
  try {
    return renderToString(element);
  } finally {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    });
  }
}

describe("normalizeVisibleColumns", () => {
  it("uses the table's Blacklist and Mint Score labels in the column picker", () => {
    expect(ALL_COLUMNS.filter((column) => ["blacklistable", "mintAuthority", "mcap"].includes(column.id)))
      .toEqual([
        { id: "mcap", label: "Market cap" },
        { id: "blacklistable", label: "Blacklist", hiddenMobile: true },
        { id: "mintAuthority", label: "Mint Score", hiddenMobile: true },
      ]);
  });

  it("keeps locked columns, drops invalid values, and de-duplicates by canonical order", () => {
    expect(
      normalizeVisibleColumns(["flags", "bogus", "mcap", "rank", "flags"], DEFAULT_VISIBLE_COLUMNS),
    ).toEqual(["rank", "name", "mcap", "flags"]);
  });
});

describe("usePreference", () => {
  function PreferenceProbe({ storageKey }: { storageKey: string }) {
    const [columns] = usePreference(storageKey, MOBILE_DEFAULT_COLUMNS, {
      decode: (raw) => normalizeVisibleColumns(raw, MOBILE_DEFAULT_COLUMNS),
    });
    return createElement("div", null, columns.join(","));
  }

  it("hydrates from default markup before applying persisted localStorage state", async () => {
    const storageKey = "pharos-table-columns-hydration";
    localStorage.setItem(storageKey, JSON.stringify(["mcap", "bogus", "flags"]));

    const element = createElement(PreferenceProbe, { storageKey });
    const serverHtml = renderToStringWithoutWindow(element);
    expect(serverHtml).toContain(MOBILE_DEFAULT_COLUMNS.join(","));

    const container = document.createElement("div");
    container.innerHTML = serverHtml;
    const recoverableErrors: unknown[] = [];
    const root = hydrateRoot(container, element, {
      onRecoverableError: (error) => recoverableErrors.push(error),
    });

    await waitFor(() => {
      expect(container.textContent).toBe("rank,name,mcap,flags");
    });
    expect(recoverableErrors).toEqual([]);

    root.unmount();
  });
});

describe("useShowWorkMode", () => {
  const STORAGE_KEY = "pharos.show-work";

  function setUrl(path: string) {
    window.history.replaceState(null, "", path);
  }

  let originalUrl: string;
  let originalState: unknown;

  beforeEach(() => {
    originalUrl = window.location.href;
    originalState = window.history.state;
    window.localStorage.clear();
    setUrl("/methodology/");
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.history.replaceState(originalState, "", originalUrl);
  });

  it("lets localStorage override a URL initializer", () => {
    window.localStorage.setItem(STORAGE_KEY, "false");
    setUrl("/methodology/?show-work=1");

    const { result } = renderHook(() => useShowWorkMode());

    expect(result.current.enabled).toBe(false);

    act(() => result.current.enable());

    expect(result.current.enabled).toBe(true);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("true");
  });
});
