// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { cleanupFrontendTest } from "@/test-utils/frontend";
import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWatchlist, WATCHLIST_STORAGE_KEY } from "@/hooks/use-watchlist";
import { MAX_PINNED_STABLECOINS, usePinnedStablecoins } from "@/hooks/use-pinned-stablecoins";
import { CLIENT_ACTIVE_IDS } from "@shared/lib/stablecoins/client-registry";
import { useCommandPaletteHistory } from "@/hooks/use-command-palette-history";
import { usePortfolio } from "../use-portfolio";
import { ALL_COLUMNS } from "@/lib/column-visibility";
import { DEFAULT_VISIBLE_COLUMNS, MOBILE_DEFAULT_COLUMNS, normalizeVisibleColumns, usePreference } from "@/hooks/use-preferences";
import { DEFAULT_SHORTCUT_HREFS, useShortcuts } from "@/hooks/use-shortcuts";
import { useShowWorkMode } from "@/hooks/use-show-work-mode";

const LEGACY_PINNED_KEY = "pharos-pinned-stablecoins";
const LEGACY_YIELD_KEY = "pharos:yield-watchlist:v1";
const getJson = (key: string) => JSON.parse(window.localStorage.getItem(key) ?? "null");
const setJson = (key: string, value: unknown) => window.localStorage.setItem(key, JSON.stringify(value));
const setUrl = (path: string) => window.history.replaceState(null, "", path);

describe("useWatchlist", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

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
    act(() => { result.current.add("usdc-circle"); result.current.add("dai-mkr"); });
    await waitFor(() => {
      const stored = getJson(WATCHLIST_STORAGE_KEY);
      expect(Array.isArray(stored)).toBe(true);
      expect(stored).toEqual(expect.arrayContaining(["usdc-circle", "dai-mkr"]));
    });
  });

  it("reads existing legacy yield watchlist from storage and dedupes", async () => {
    setJson(LEGACY_YIELD_KEY, ["usdc-circle", "usdc-circle", "dai-mkr"]);
    const { result } = renderHook(() => useWatchlist());
    await waitFor(() => expect(result.current.isHydrated).toBe(true));
    await waitFor(() => expect([...result.current.idSet].sort()).toEqual(["dai-mkr", "usdc-circle"]));
  });

  it("keeps legacy watchlist keys when canonical migration storage write fails", async () => {
    const pinned = ["usdc-circle"], yieldList = ["dai-mkr"];
    setJson(LEGACY_PINNED_KEY, pinned);
    setJson(LEGACY_YIELD_KEY, yieldList);
    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function setItem(this: Storage, key, value) {
      if (key === WATCHLIST_STORAGE_KEY) throw new DOMException("Quota exceeded", "QuotaExceededError");
      return Reflect.apply(originalSetItem, this, [key, value]);
    });
    const { result } = renderHook(() => useWatchlist());
    await waitFor(() => expect(result.current.isHydrated).toBe(true));
    await waitFor(() => expect([...result.current.idSet].sort()).toEqual(["dai-mkr", "usdc-circle"]));
    expect([window.localStorage.getItem(WATCHLIST_STORAGE_KEY), getJson(LEGACY_PINNED_KEY), getJson(LEGACY_YIELD_KEY)]).toEqual([null, pinned, yieldList]);
  });

  it("clears the list", async () => {
    const { result } = renderHook(() => useWatchlist());
    await waitFor(() => expect(result.current.isHydrated).toBe(true));
    act(() => { result.current.add("a"); result.current.add("b"); });
    expect(result.current.count).toBe(2);
    act(() => result.current.clear());
    expect(result.current.count).toBe(0);
  });

  it("propagates mutations between concurrently mounted consumers", async () => {
    const first = renderHook(() => useWatchlist()), second = renderHook(() => useWatchlist());
    await waitFor(() => expect([first.result.current.isHydrated, second.result.current.isHydrated]).toEqual([true, true]));
    act(() => first.result.current.add("usdc-circle"));
    await waitFor(() => expect(second.result.current.has("usdc-circle")).toBe(true));
    expect(second.result.current.count).toBe(1);
    act(() => second.result.current.remove("usdc-circle"));
    await waitFor(() => expect(first.result.current.has("usdc-circle")).toBe(false));
    expect(first.result.current.count).toBe(0);
  });

  it("syncs every mounted consumer when another tab writes canonical storage", async () => {
    const first = renderHook(() => useWatchlist()), second = renderHook(() => useWatchlist());
    await waitFor(() => expect([first.result.current.isHydrated, second.result.current.isHydrated]).toEqual([true, true]));
    const nextValue = JSON.stringify(["dai-mkr", "usdc-circle"]);
    act(() => {
      window.localStorage.setItem(WATCHLIST_STORAGE_KEY, nextValue);
      window.dispatchEvent(new StorageEvent("storage", { key: WATCHLIST_STORAGE_KEY, newValue: nextValue, storageArea: window.localStorage }));
    });
    await waitFor(() => expect(first.result.current.ids).toEqual(["dai-mkr", "usdc-circle"]));
    await waitFor(() => expect(second.result.current.ids).toEqual(["dai-mkr", "usdc-circle"]));
  });
});

describe("usePinnedStablecoins", () => {
  beforeEach(() => window.localStorage.clear());

  it("migrates legacy pinned ids into the canonical watchlist", async () => {
    setJson(LEGACY_PINNED_KEY, ["usdc-circle", "usdc-circle", "dai-makerdao"]);
    const { result } = renderHook(() => usePinnedStablecoins());
    await waitFor(() => expect(result.current.pinnedIds).toEqual(["usdc-circle", "dai-makerdao"]));
    expect(getJson(WATCHLIST_STORAGE_KEY)).toEqual(["usdc-circle", "dai-makerdao"]);
  });

  it("writes pin toggles through the shared watchlist storage", async () => {
    const { result } = renderHook(() => usePinnedStablecoins());
    await waitFor(() => expect(result.current.pinnedIds).toEqual([]));
    act(() => result.current.togglePinned("usdt-tether"));
    await waitFor(() => {
      expect([result.current.isPinned("usdt-tether"), getJson(WATCHLIST_STORAGE_KEY), window.localStorage.getItem(LEGACY_PINNED_KEY)])
        .toEqual([true, ["usdt-tether"], null]);
    });
  });

  it("promotes a hidden saved star without dropping other watchlist entries and synchronizes ordinary unstars", () => {
    const savedIds = [...CLIENT_ACTIVE_IDS].slice(0, MAX_PINNED_STABLECOINS + 1), hiddenId = savedIds[MAX_PINNED_STABLECOINS];
    setJson(WATCHLIST_STORAGE_KEY, savedIds);
    const pins = renderHook(() => usePinnedStablecoins()), ws = renderHook(() => useWatchlist());
    expect([pins.result.current.pinnedIds, ws.result.current.ids, pins.result.current.isPinned(hiddenId), ws.result.current.has(hiddenId)])
      .toEqual([savedIds.slice(0, MAX_PINNED_STABLECOINS), savedIds, false, true]);
    act(() => pins.result.current.togglePinned(hiddenId));
    expect([pins.result.current.isPinned(hiddenId), pins.result.current.pinnedIds[0], ws.result.current.ids, getJson(WATCHLIST_STORAGE_KEY)])
      .toEqual([true, hiddenId, [hiddenId, ...savedIds.slice(0, MAX_PINNED_STABLECOINS)], ws.result.current.ids]);
    act(() => pins.result.current.togglePinned(hiddenId));
    expect([pins.result.current.isPinned(hiddenId), ws.result.current.has(hiddenId), ws.result.current.ids])
      .toEqual([false, false, savedIds.slice(0, MAX_PINNED_STABLECOINS)]);
    act(() => ws.result.current.add(hiddenId));
    expect(pins.result.current.isPinned(hiddenId)).toBe(true);
  });
});

const PALETTE_KEY = "pharos-command-palette-history", NOW = 1_750_000_000_000, RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const storedItem = (id: string, timestamp: number) => ({ id, type: "stablecoin", label: id.toUpperCase(), href: `/stablecoin/${id}/`, timestamp });

describe("useCommandPaletteHistory", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => vi.useRealTimers());

  it("keeps the same snapshot reference across rerenders when storage is unchanged", () => {
    const { result, rerender } = renderHook(() => useCommandPaletteHistory()), initial = result.current.history;
    rerender();
    expect(result.current.history).toBe(initial);
  });

  it("writes and clears recent history through the localStorage-backed store", () => {
    const { result } = renderHook(() => useCommandPaletteHistory());
    act(() => result.current.addToHistory("usdt-tether", "stablecoin", "Tether", "USDT", "/stablecoin/usdt-tether/"));
    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toMatchObject({ id: "usdt-tether", type: "stablecoin", label: "Tether", sublabel: "USDT", href: "/stablecoin/usdt-tether/" });
    act(() => result.current.clearHistory());
    expect([result.current.history, window.localStorage.getItem(PALETTE_KEY)]).toEqual([[], null]);
  });

  it("ignores malformed items inside a valid history array", () => {
    setJson(PALETTE_KEY, [null, { id: "missing-fields" }, { id: "usdc-usd-coin", type: "stablecoin", label: "USD Coin", sublabel: "USDC", href: "/stablecoin/usdc-usd-coin/", timestamp: Date.now() }]);
    const { result } = renderHook(() => useCommandPaletteHistory());
    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toMatchObject({ id: "usdc-usd-coin", type: "stablecoin", label: "USD Coin", sublabel: "USDC", href: "/stablecoin/usdc-usd-coin/" });
  });

  it("drops stored history at or before the seven-day cutoff but keeps fresher records", () => {
    vi.useFakeTimers({ now: NOW });
    setJson(PALETTE_KEY, [storedItem("stale", NOW - RETENTION_MS - 1_000), storedItem("at-cutoff", NOW - RETENTION_MS), storedItem("fresh", NOW - RETENTION_MS + 1_000)]);
    expect(renderHook(() => useCommandPaletteHistory()).result.current.history.map((i) => i.id)).toEqual(["fresh"]);
  });

  it("orders history newest-first and evicts entries beyond five", () => {
    vi.useFakeTimers({ now: NOW });
    const { result } = renderHook(() => useCommandPaletteHistory());
    for (const id of ["one", "two", "three", "four", "five", "six"]) {
      act(() => { vi.advanceTimersByTime(60_000); result.current.addToHistory(id, "stablecoin", id.toUpperCase(), undefined, `/stablecoin/${id}/`); });
    }
    expect(result.current.history.map((i) => i.id)).toEqual(["six", "five", "four", "three", "two"]);
    for (let i = 1; i < result.current.history.length; i++) expect(result.current.history[i].timestamp).toBeLessThan(result.current.history[i - 1].timestamp);
  });

  it.each(["rerender", "remount", "write"])("expires admitted history on %s with a stable snapshot", (boundary) => {
    vi.useFakeTimers({ now: NOW });
    setJson(PALETTE_KEY, [storedItem("fresh", NOW), storedItem("expiring", NOW - RETENTION_MS + 1_000)]);
    let hook = renderHook(() => useCommandPaletteHistory());
    expect(hook.result.current.history.map((i) => i.id)).toEqual(["fresh", "expiring"]);
    act(() => vi.advanceTimersByTime(1_000));
    if (boundary === "remount") { hook.unmount(); hook = renderHook(() => useCommandPaletteHistory()); }
    else if (boundary === "write") act(() => hook.result.current.addToHistory("fresh", "stablecoin", "FRESH", undefined, "/stablecoin/fresh/"));
    else hook.rerender();
    expect(hook.result.current.history.map((i) => i.id)).toEqual(["fresh"]);
    const retained = hook.result.current.history;
    hook.rerender();
    expect(hook.result.current.history).toBe(retained);
  });
});

describe("usePortfolio", () => {
  const KEY = "pharos:portfolio", usdc = { coinId: "usdc-circle", amount: 125 }, usdt = { coinId: "usdt-tether", amount: 250 };
  const mount = (param?: string) => renderHook(() => usePortfolio(param)).result;
  const replay = (key: string | null = KEY) => act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
  beforeEach(() => { window.localStorage.clear(); setUrl("/portfolio/"); });
  afterEach(() => { cleanupFrontendTest(); vi.restoreAllMocks(); });

  it("normalizes only for display on load and merges duplicate amounts", () => {
    const rows = [usdc, usdc, { ...usdt, amount: 0 }, { ...usdt, amount: -1 }, { coinId: "1", amount: 2 }, { coinId: "not-a-coin", amount: 5 }];
    setJson(KEY, rows);
    expect(mount().current.holdings).toEqual([{ ...usdc, amount: 250 }, { ...usdt, amount: 0 }]);
    expect(getJson(KEY)).toEqual(rows);
  });

  it("shares deliberate edits across profile and portfolio writers, including explicit empty", () => {
    const write = vi.spyOn(Storage.prototype, "setItem");
    const book = mount(), profile = renderHook(() => usePortfolio("", true, { ignoreUrl: true })).result;
    act(() => { book.current.setAmount(usdc.coinId, 100); profile.current.removeCoin(usdt.coinId); });
    expect(write).not.toHaveBeenCalled();
    act(() => { book.current.addCoin(usdc.coinId, 125); profile.current.addCoin(usdt.coinId, 250); });
    act(() => { book.current.addCoin(usdc.coinId, 1); profile.current.setAmount(usdt.coinId, Infinity); });
    expect([book.current.totalUsd, profile.current.holdings, getJson(KEY)]).toEqual([375, [usdc, usdt], [usdc, usdt]]);
    act(() => profile.current.clearAll());
    expect([book.current.holdings, getJson(KEY)]).toEqual([[], []]);
    act(() => book.current.addCoin(usdc.coinId, 0));
    expect(profile.current.holdings).toEqual([{ ...usdc, amount: 0 }]);
  });

  it("replays another tab without writing and edits the latest revision even before its event", () => {
    const book = mount();
    setJson(KEY, [usdc]);
    const write = vi.spyOn(Storage.prototype, "setItem");
    replay();
    expect([book.current.holdings, write.mock.calls]).toEqual([[usdc], []]);
    setJson(KEY, [usdc, usdt]);
    act(() => book.current.removeCoin(usdc.coinId));
    expect(getJson(KEY)).toEqual([usdt]);
    window.localStorage.clear(); replay(null);
    expect(book.current.holdings).toEqual([]);
  });

  it.each([true, false])("rebases an interleaved edit with Web Locks available: %s", async (locked) => {
    const book = mount();
    const request = vi.fn(async (_key: string, edit: () => void) => { await Promise.resolve(); setJson(KEY, [usdc]); edit(); });
    vi.stubGlobal("navigator", { locks: locked ? { request } : undefined });
    if (!locked) vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => { setJson(KEY, [usdc]); return null; });
    await act(async () => book.current.addCoin(usdt.coinId, 250));
    if (locked) expect(request).toHaveBeenCalledWith(KEY, expect.any(Function));
    expect(getJson(KEY)).toEqual([usdc, usdt]);
  });

  it("never writes after failed reads and recovers the original holdings on a later edit", () => {
    setJson(KEY, [usdc]);
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    const write = vi.spyOn(Storage.prototype, "setItem"), book = mount();
    act(() => book.current.addCoin(usdt.coinId, 250));
    expect(write).not.toHaveBeenCalled();
    read.mockRestore();
    act(() => book.current.addCoin(usdt.coinId, 250));
    expect(getJson(KEY)).toEqual([usdc, usdt]);
  });

  it("does not publish a failed write", () => {
    setJson(KEY, [usdc]);
    const book = mount(), other = mount();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    act(() => book.current.setAmount(usdc.coinId, 0));
    expect([book.current.holdings, other.current.holdings, getJson(KEY)]).toEqual([[usdc], [usdc], [usdc]]);
  });

  it.each(["{", "{}", "[null]"])("does not replace invalid storage %s with an empty or partial portfolio", (raw) => {
    window.localStorage.setItem(KEY, raw);
    const book = mount();
    act(() => book.current.addCoin(usdt.coinId, 250));
    expect(window.localStorage.getItem(KEY)).toBe(raw);
  });

  it("ignores ?p= and ?coins= when requested and waits for urlReady", () => {
    setJson(KEY, [usdc]);
    setUrl("/pharoswatchbot/?coins=usdc-circle&p=usdt-tether:100");
    const { result, rerender } = renderHook((ready: boolean) => usePortfolio(null, ready, { ignoreUrl: true }), { initialProps: false });
    expect([result.current.initialized, result.current.holdings]).toEqual([false, []]);
    rerender(true);
    expect([result.current.initialized, result.current.isFromUrl, result.current.holdings]).toEqual([true, false, [usdc]]);
  });

  it("switches ownership on back/forward without replaying shared or stale local holdings", () => {
    const nav = (path: string) => act(() => { setUrl(path); window.dispatchEvent(new PopStateEvent("popstate")); });
    const shared = "/portfolio/?p=usdt-tether:25&coins=usdc-circle";
    setJson(KEY, [usdt]);
    const book = mount("usdt-tether:25,usdc-circle:0");
    expect(book.current.holdings).toEqual([{ ...usdt, amount: 25 }, { ...usdc, amount: 0 }]);
    act(() => book.current.setAmount(usdc.coinId, 10));
    expect(getJson(KEY)).toEqual([usdt]);
    setJson(KEY, [usdc]);
    const write = vi.spyOn(Storage.prototype, "setItem");
    replay();
    expect([book.current.isFromUrl, book.current.totalUsd]).toEqual([true, 35]);
    nav("/portfolio/");
    expect([book.current.isFromUrl, book.current.holdings]).toEqual([false, [usdc]]);
    nav(shared);
    expect([book.current.isFromUrl, book.current.holdings]).toEqual([true, [{ ...usdt, amount: 25 }, { ...usdc, amount: 0 }]]);
    act(() => book.current.clearAll());
    expect(write).not.toHaveBeenCalled();
  });

  it("strips ?coins= from shareUrl() after removing or clearing handoff holdings", () => {
    setUrl("/portfolio/?coins=usdc-circle,usdt-tether");
    const book = mount();
    expect(book.current.holdings).toEqual([{ ...usdc, amount: 0 }, { ...usdt, amount: 0 }]);
    act(() => book.current.removeCoin(usdc.coinId));
    const afterRemove = new URL(book.current.shareUrl());
    expect([afterRemove.searchParams.has("coins"), afterRemove.searchParams.get("p")]).toEqual([false, "usdt-tether:0"]);
    act(() => book.current.clearAll());
    const afterClear = new URL(book.current.shareUrl());
    expect([afterClear.searchParams.has("coins"), afterClear.searchParams.has("p")]).toEqual([false, false]);
  });
});

function renderToStringWithoutWindow(element: React.ReactElement): string {
  const orig = globalThis.window;
  Object.defineProperty(globalThis, "window", { configurable: true, value: undefined });
  try { return renderToString(element); } finally { Object.defineProperty(globalThis, "window", { configurable: true, value: orig }); }
}

describe("normalizeVisibleColumns", () => {
  it("uses the table's Blacklist and Mint Score labels in the column picker", () => {
    expect(ALL_COLUMNS.filter((c) => ["blacklistable", "mintAuthority", "mcap"].includes(c.id))).toEqual([
      { id: "mcap", label: "Market cap" },
      { id: "blacklistable", label: "Blacklist", hiddenMobile: true },
      { id: "mintAuthority", label: "Mint Score", hiddenMobile: true },
    ]);
  });

  it("keeps locked columns, drops invalid values, and de-duplicates by canonical order", () => {
    expect(normalizeVisibleColumns(["flags", "bogus", "mcap", "rank", "flags"], DEFAULT_VISIBLE_COLUMNS)).toEqual(["rank", "name", "mcap", "flags"]);
  });
});

describe("usePreference", () => {
  it("migrates only unversioned shortcut lists and removes the key on reset", async () => {
    const key = "pharos-shortcuts";
    const legacy = ["/chains/", "/upcoming/", "/portfolio/", "/alt-pegs/", "/cemetery/", "https://pharosville.pharos.watch/"];
    setJson(key, legacy);
    const first = renderHook(useShortcuts);
    await waitFor(() => expect(getJson(key)).toEqual({ version: 1, hrefs: DEFAULT_SHORTCUT_HREFS }));
    act(() => {
      for (const href of DEFAULT_SHORTCUT_HREFS) first.result.current.remove(href);
      for (const href of legacy) first.result.current.add(href);
    });
    first.unmount();
    const second = renderHook(useShortcuts);
    await waitFor(() => expect(second.result.current.hrefs).toEqual(legacy));
    act(() => second.result.current.reset());
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  function Probe({ storageKey }: { storageKey: string }) {
    const [columns] = usePreference(storageKey, MOBILE_DEFAULT_COLUMNS, { decode: (raw) => normalizeVisibleColumns(raw, MOBILE_DEFAULT_COLUMNS) });
    return createElement("div", null, columns.join(","));
  }

  it("hydrates from default markup before applying persisted localStorage state", async () => {
    const storageKey = "pharos-table-columns-hydration";
    setJson(storageKey, ["mcap", "bogus", "flags"]);
    const el = createElement(Probe, { storageKey }), serverHtml = renderToStringWithoutWindow(el);
    expect(serverHtml).toContain(MOBILE_DEFAULT_COLUMNS.join(","));
    const container = document.createElement("div");
    container.innerHTML = serverHtml;
    const errs: unknown[] = [];
    const root = hydrateRoot(container, el, { onRecoverableError: (e) => errs.push(e) });
    await waitFor(() => expect(container.textContent).toBe("rank,name,mcap,flags"));
    expect(errs).toEqual([]);
    root.unmount();
  });
});

describe("useShowWorkMode", () => {
  const KEY = "pharos.show-work";
  let originalUrl: string, originalState: unknown;
  beforeEach(() => { originalUrl = window.location.href; originalState = window.history.state; window.localStorage.clear(); setUrl("/methodology/"); });
  afterEach(() => { window.localStorage.clear(); window.history.replaceState(originalState, "", originalUrl); });

  it("lets localStorage override a URL initializer", () => {
    window.localStorage.setItem(KEY, "false");
    setUrl("/methodology/?show-work=1");
    const { result } = renderHook(() => useShowWorkMode());
    expect(result.current.enabled).toBe(false);
    act(() => result.current.enable());
    expect([result.current.enabled, window.localStorage.getItem(KEY)]).toEqual([true, "true"]);
  });
});
