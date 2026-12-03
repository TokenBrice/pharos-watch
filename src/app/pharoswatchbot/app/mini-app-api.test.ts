// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TELEGRAM_MINI_APP_CATALOG_VERSION,
  TELEGRAM_MINI_APP_CATALOG_VERSION_PARAM,
  TELEGRAM_MINI_APP_CONTRACT_VERSION,
  TELEGRAM_MINI_APP_CONTRACT_VERSION_PARAM,
  TelegramMiniAppStateSchema,
  createTelegramMiniAppSnapshot,
  telegramMiniAppStateRevision,
  type TelegramMiniAppState,
} from "@shared/lib/telegram-mini-app-contract";
import { SchemaValidationError } from "@/lib/api";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  postMiniAppBulkWatchlistPreview,
  postMiniAppContext,
  postMiniAppSnapshot,
  refreshMiniAppBundleOnce,
} from "./mini-app-api";
import { makeMiniAppState } from "@shared/test-utils/telegram-mini-app-state";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, act, renderHook } from "@testing-library/react";
import { AddCoinsScreen } from "./components/AddCoinsScreen";
import { CoinScreen } from "./components/CoinScreen";
import {
  initialStackFromStartParam,
  relaunchPayloadForScreen,
  useMiniAppView,
  type MiniAppScreen,
} from "./use-mini-app-view";
import { useTelegramMainButton, type UseTelegramMainButtonArgs } from "./use-telegram-main-button";
import { applyTelegramTheme, canUseTelegramPopup, getTelegramLaunchContext, type TelegramWebAppSdk } from "./telegram-sdk";
import { telegramThemeContrastRatio } from "./telegram-theme";

const { catalog: _catalog, ...mutableState } = makeMiniAppState();

const legacyState: TelegramMiniAppState = {
  ...mutableState,
  catalog: {
    recommendedPresets: [{ id: "usd-top25", label: "USD Top 25" }],
    searchableCoins: [{ stablecoinId: "legacy", symbol: "OLD", name: "Old Worker" }],
  },
};

const normalizedLegacyState = (() => {
  const state = TelegramMiniAppStateSchema.parse(legacyState);
  const { catalog: _catalog, ...mutable } = state;
  return { state, mutable };
})();

const postSignedSession = () => postMiniAppSnapshot("/api/telegram-mini-app/session", { initData: "signed" });

describe("Mini App versioned API client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends version capabilities and hydrates a compact snapshot from the bundled catalog", async () => {
    const fetchMock = mockFetch([{
      match: "/api/telegram-mini-app/session",
      body: createTelegramMiniAppSnapshot(mutableState, 1_800_000_000),
    }], { requireMatch: true });

    const snapshot = await postSignedSession();

    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]), "https://pharos.watch");
    expect(requestUrl.searchParams.getAll(TELEGRAM_MINI_APP_CONTRACT_VERSION_PARAM)).toEqual([
      TELEGRAM_MINI_APP_CONTRACT_VERSION,
    ]);
    expect(requestUrl.searchParams.getAll(TELEGRAM_MINI_APP_CATALOG_VERSION_PARAM)).toEqual([
      TELEGRAM_MINI_APP_CATALOG_VERSION,
    ]);
    expect(snapshot.state.catalog.searchableCoins.length).toBeGreaterThan(300);
    expect(snapshot.stateRevision).toBe(createTelegramMiniAppSnapshot(mutableState, 1_800_000_000).stateRevision);
    expect(snapshot.serverNowSec).toBe(1_800_000_000);
    expect(snapshot.supportsV10).toBe(true);
  });

  it("appends one version pair after an existing query", async () => {
    const fetchMock = mockFetch([{
      match: "/api/telegram-mini-app/session",
      body: legacyState,
    }], { requireMatch: true });

    await postMiniAppSnapshot("/api/telegram-mini-app/session?source=test", { initData: "signed" });

    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]), "https://pharos.watch");
    expect(requestUrl.searchParams.get("source")).toBe("test");
    expect(requestUrl.searchParams.getAll(TELEGRAM_MINI_APP_CONTRACT_VERSION_PARAM)).toEqual([
      TELEGRAM_MINI_APP_CONTRACT_VERSION,
    ]);
    expect(requestUrl.searchParams.getAll(TELEGRAM_MINI_APP_CATALOG_VERSION_PARAM)).toEqual([
      TELEGRAM_MINI_APP_CATALOG_VERSION,
    ]);
  });

  it("keeps a new client compatible with an old Worker's full-catalog response", async () => {
    mockFetch([{ match: "/api/telegram-mini-app/session", body: legacyState }], { requireMatch: true });

    const snapshot = await postSignedSession();

    expect(snapshot.state.catalog.searchableCoins).toEqual(legacyState.catalog.searchableCoins);
    expect(snapshot.state.subscriber).not.toHaveProperty("recap");
    expect(snapshot.stateRevision).toBe(telegramMiniAppStateRevision(normalizedLegacyState.mutable));
    expect(snapshot.supportsV10).toBe(false);
    expect(snapshot.serverNowSec).toBeUndefined();
  });

  it("posts versioned scoped context requests and enforces contract and catalog versions", async () => {
    const okProv = {
      status: "ok", source: "stablecoins-cache", assessedAt: 1_800_000_000, observedAt: 1_800_000_000, generation: "stablecoins:1800000000", budgetSec: 1200,
    } as const;
    const body = {
      contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION,
      catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
      serverNowSec: 1_800_000_000,
      context: { kind: "presets", provenance: okProv, presets: [{ id: "usd-top25", memberCount: 25, topSymbols: ["USDT", "USDC", "USDS"] }] },
    };
    const fetchMock = mockFetch([{ match: "/api/telegram-mini-app/session", body }], { requireMatch: true });
    const response = await postMiniAppContext("/api/telegram-mini-app/session", {
      initData: "signed", contextRequest: { kind: "presets" },
    });
    expect(response.context.kind).toBe("presets");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`${TELEGRAM_MINI_APP_CONTRACT_VERSION_PARAM}=${TELEGRAM_MINI_APP_CONTRACT_VERSION}`);

    mockFetch([{
      match: "/api/telegram-mini-app/session",
      body: { ...body, contractVersion: "worker-next" },
    }], { requireMatch: true });
    await expect(postMiniAppContext("/api/telegram-mini-app/session", {
      initData: "signed", contextRequest: { kind: "presets" },
    })).rejects.toMatchObject({ status: 409, code: "contract-version-mismatch" });
  });

  it.each([
    ["contractVersion", "worker-contract-next", "contract-version-mismatch"],
    ["catalogVersion", "worker-catalog-next", "catalog-version-mismatch"],
  ] as const)("rejects a compact snapshot with an incompatible %s", async (field, value, code) => {
    mockFetch([{
      match: "/api/telegram-mini-app/session",
      body: { ...createTelegramMiniAppSnapshot(mutableState), [field]: value },
    }], { requireMatch: true });

    await expect(postSignedSession())
      .rejects.toMatchObject({ status: 409, code });
  });

  it("rejects malformed success payloads before they reach Mini App state", async () => {
    mockFetch([{
      match: "/api/telegram-mini-app/session",
      body: { state: "invalid" },
    }], { requireMatch: true });

    await expect(postSignedSession())
      .rejects.toBeInstanceOf(SchemaValidationError);
  });

  it("caps an oversized retry delay reported by the Mini App API", async () => {
    mockFetch([{
      match: "/api/telegram-mini-app/session",
      status: 429,
      body: { code: "rate-limited", retryAfterSec: 7_200.5 },
    }], { requireMatch: true });

    await expect(postSignedSession())
      .rejects.toMatchObject({ status: 429, code: "rate-limited", retryAfterSec: 3_600 });
  });

  it("resolves the retry delay from the parsed body before the Retry-After header", async () => {
    mockFetch([{
      match: "/api/telegram-mini-app/session",
      status: 429,
      body: { code: "rate-limited", retryAfterSec: 120 },
      headers: { "Retry-After": "30" },
    }], { requireMatch: true });
    await expect(postSignedSession())
      .rejects.toMatchObject({ status: 429, code: "rate-limited", retryAfterSec: 120 });

    mockFetch([{
      match: "/api/telegram-mini-app/session",
      status: 503,
      body: { code: "internal", retryAfterSec: 0 },
      headers: { "Retry-After": "30" },
    }], { requireMatch: true });
    await expect(postSignedSession())
      .rejects.toMatchObject({ status: 503, code: "internal", retryAfterSec: 30 });
  });

  it.each([
    [0.2, 1],
    ["90", 90],
    [-5, null],
    ["soon", null],
  ] as const)("normalizes a retryAfterSec of %s to %s", async (retryAfterSec, expected) => {
    mockFetch([{
      match: "/api/telegram-mini-app/session",
      status: 429,
      body: { code: "rate-limited", retryAfterSec },
    }], { requireMatch: true });

    await expect(postSignedSession())
      .rejects.toMatchObject({ status: 429, code: "rate-limited", retryAfterSec: expected });
  });

  it("keeps the HTTP status and header delay when the error body is not JSON", async () => {
    mockFetch([{
      match: "/api/telegram-mini-app/session",
      respond: () => ({
        response: new Response("<html>bad gateway</html>", { status: 504, headers: { "Retry-After": "45" } }),
      }),
    }], { requireMatch: true });

    await expect(postSignedSession())
      .rejects.toMatchObject({ status: 504, code: null, retryAfterSec: 45 });
  });


  it.each([
    ["contractVersion", "worker-contract-next", "contract-version-mismatch"],
    ["catalogVersion", "worker-catalog-next", "catalog-version-mismatch"],
  ] as const)("rejects a bulk watchlist preview with an incompatible %s", async (field, value, code) => {
    mockFetch([{
      match: "/api/telegram-mini-app/mutate",
      body: {
        contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION,
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
        [field]: value,
        result: {
          kind: "bulk-watchlist-preview",
          expectedPreferenceGeneration: 1,
          previewFingerprint: "preview-v1-12-deadbeef",
          adds: ["usdc-circle"],
          removes: [],
          unchanged: [],
          sourceImpact: [],
          undo: {
            expectedPreferenceGeneration: 2,
            expectedFingerprint: "preview-v1-12-deadbeef",
            restoreDirectRows: [],
            removeStablecoinIds: ["usdc-circle"],
          },
        },
      },
    }], { requireMatch: true });

    await expect(postMiniAppBulkWatchlistPreview("/api/telegram-mini-app/mutate", {
      initData: "signed",
      operation: { kind: "preview-bulk-watchlist", addStablecoinIds: ["usdc-circle"], removeStablecoinIds: [] },
    })).rejects.toMatchObject({ status: 409, code });
  });

  it("uses the versioned signed transport for bulk watchlist previews", async () => {
    const fetchMock = mockFetch([{
      match: "/api/telegram-mini-app/mutate",
      body: {
        contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION,
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
        result: {
          kind: "bulk-watchlist-preview",
          expectedPreferenceGeneration: 1,
          previewFingerprint: "preview-v1-12-deadbeef",
          adds: ["usdc-circle"],
          removes: [],
          unchanged: [],
          sourceImpact: [],
          undo: {
            expectedPreferenceGeneration: 2,
            expectedFingerprint: "preview-v1-12-deadbeef",
            restoreDirectRows: [],
            removeStablecoinIds: ["usdc-circle"],
          },
        },
      },
    }], { requireMatch: true });

    await expect(postMiniAppBulkWatchlistPreview("/api/telegram-mini-app/mutate", {
      initData: "signed",
      operation: { kind: "preview-bulk-watchlist", stablecoinIds: ["usdc-circle"], action: "add" },
    })).resolves.toMatchObject({ result: { adds: ["usdc-circle"] } });

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(TELEGRAM_MINI_APP_CONTRACT_VERSION_PARAM);
  });

  it("stores only a non-identifying version flag and refreshes once per target", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const refresh = vi.fn();
    const versions = { contractVersion: "3", catalogVersion: "catalog-v3-next" };

    expect(refreshMiniAppBundleOnce(versions, { storage, refresh })).toBe(true);
    expect(refreshMiniAppBundleOnce(versions, { storage, refresh })).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect([...values.values()]).toEqual(["3:catalog-v3-next"]);
    expect(JSON.stringify([...values.entries()])).not.toContain("initData");
  });

  it("does not auto-refresh when durable session storage is unavailable", () => {
    const refresh = vi.fn();
    const throwingStorage = {
      getItem: () => {
        throw new DOMException("blocked", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    };

    expect(
      refreshMiniAppBundleOnce(
        { contractVersion: "3", catalogVersion: "catalog-v3-next" },
        { storage: throwingStorage, refresh },
      ),
    ).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not refresh when recording the version target fails", () => {
    const refresh = vi.fn();
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("quota exceeded", "QuotaExceededError");
      },
    };

    expect(refreshMiniAppBundleOnce(
      { contractVersion: "3", catalogVersion: "catalog-v3-next" },
      { storage, refresh },
    )).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refreshes again when a genuinely new version target is recorded", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const refresh = vi.fn();

    expect(refreshMiniAppBundleOnce(
      { contractVersion: "3", catalogVersion: "catalog-v3" },
      { storage, refresh },
    )).toBe(true);
    expect(refreshMiniAppBundleOnce(
      { contractVersion: "4", catalogVersion: "catalog-v3" },
      { storage, refresh },
    )).toBe(true);
    expect(refreshMiniAppBundleOnce(
      { contractVersion: "4", catalogVersion: "catalog-v3" },
      { storage, refresh },
    )).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

const NAV_COIN = {
  stablecoinId: "susde-ethena",
  symbol: "sUSDe",
  name: "Ethena Staked USDe",
  peg: "USD",
  pegLabel: "USDe NAV",
  rank: 27,
  variant: true,
};

const state = makeMiniAppState({
  catalog: { recommendedPresets: [], searchableCoins: [NAV_COIN] },
  subscriptions: [],
});

describe("Mini App NAV peg labels", () => {
  afterEach(cleanup);

  it("renders the catalog peg label on a coin screen instead of the raw peg code", () => {
    render(createElement(CoinScreen, {
      state: state,
      nowSec: 0,
      canEdit: true,
      busy: false,
      pendingOperation: null,
      onMutate: () => {},
      coinId: NAV_COIN.stablecoinId,
      webApp: null,
      onRemove: () => {},
    }));
    expect(screen.getByText(/USDe NAV/)).toBeTruthy();
    expect(screen.queryByText(/USD peg/)).toBeNull();
  });

  it("renders the catalog peg label in Add coins search rows", () => {
    render(createElement(AddCoinsScreen, {
      state: state,
      nowSec: 0,
      canEdit: true,
      busy: false,
      pendingOperation: null,
      onMutate: () => {},
      onApply: async () => true,
      onDone: () => {},
    }));
    fireEvent.change(screen.getByLabelText("Search stablecoins"), { target: { value: "susde" } });
    expect(screen.getByText(/USDe NAV/)).toBeTruthy();
    expect(screen.queryByText(/USD peg/)).toBeNull();
  });
});

describe("Mini App navigation", () => {
  afterEach(() => cleanup());

  describe("initialStackFromStartParam", () => {
    it.each<[string | null, MiniAppScreen[]]>([
      [null, [{ name: "home" }]],
      ["unknown-token", [{ name: "home" }]],
      ["watchlist", [{ name: "home" }]],
      ["coin_usdc-circle", [{ name: "home" }, { name: "coin", coinId: "usdc-circle" }]],
      ["why_usdc-circle", [{ name: "home" }, { name: "coin", coinId: "usdc-circle" }]],
      ["coverage_usdc-circle", [{ name: "home" }, { name: "coin", coinId: "usdc-circle" }]],
      ["settings", [{ name: "home" }, { name: "settings" }]],
      ["quiet-hours", [{ name: "home" }, { name: "settings" }]],
      ["snooze", [{ name: "home" }, { name: "settings" }]],
      ["forget", [{ name: "home" }, { name: "settings" }]],
      ["presets", [{ name: "home" }, { name: "add-group" }]],
      ["preset_usd-top25", [{ name: "home" }, { name: "group", groupId: "usd-top25" }]],
      ["preset_all", [{ name: "home" }, { name: "group", groupId: "all" }]],
      ["setup", [{ name: "home" }, { name: "add-coins" }]],
    ])("routes %s", (startParam, stack) => {
      expect(initialStackFromStartParam(startParam)).toEqual({ stack });
    });
  });

  describe("relaunchPayloadForScreen", () => {
    it.each<[MiniAppScreen, string]>([
      [{ name: "home" }, "home"],
      [{ name: "coin", coinId: "usdt-tether" }, "coin_usdt-tether"],
      [{ name: "settings" }, "settings"],
      [{ name: "add-coins" }, "setup"],
      [{ name: "group", groupId: "usd-top25" }, "preset_usd-top25"],
      [{ name: "group", groupId: "all" }, "preset_all"],
      [{ name: "add-group" }, "presets"],
    ])("encodes %o as %s", (screen, payload) => {
      expect(relaunchPayloadForScreen(screen)).toBe(payload);
    });

    it("round-trips coin, group, settings, add-coins and add-group screens", () => {
      for (const screen of [
        { name: "coin", coinId: "usdt-tether" },
        { name: "group", groupId: "usd-top25" },
        { name: "group", groupId: "all" },
        { name: "settings" },
        { name: "add-coins" },
        { name: "add-group" },
      ] as MiniAppScreen[]) {
        expect(initialStackFromStartParam(relaunchPayloadForScreen(screen)).stack.at(-1)).toEqual(screen);
      }
    });
  });

  describe("useMiniAppView", () => {
    it("pushes, ignores duplicate pushes, pops, and initializes only once", () => {
      const { result } = renderHook(() => useMiniAppView());
      act(() => result.current.initializeFromStartParam("coin_usdc-circle"));
      expect(result.current.screen).toEqual({ name: "coin", coinId: "usdc-circle" });
      expect(result.current.depth).toBe(2);
      act(() => result.current.initializeFromStartParam("settings"));
      expect(result.current.depth).toBe(2);
      act(() => result.current.showSettings());
      act(() => result.current.showSettings());
      expect(result.current.depth).toBe(3);
      act(() => result.current.back());
      act(() => result.current.back());
      act(() => result.current.back());
      expect(result.current.screen).toEqual({ name: "home" });
      expect(result.current.depth).toBe(1);
    });
  });
});

it("keeps exactly one native listener across handler, activity, SDK and unmount transitions", () => {
  const button = () => {
    const listeners = new Set<() => void>();
    return {
      listeners,
      show: vi.fn(), hide: vi.fn(), setParams: vi.fn(),
      onClick: vi.fn((handler: () => void) => { listeners.add(handler); }),
      offClick: vi.fn((handler: () => void) => { listeners.delete(handler); }),
    };
  };
  const first = button();
  const second = button();
  const handlerA = vi.fn();
  const handlerB = vi.fn();
  const initialProps: UseTelegramMainButtonArgs = {
    webApp: { initData: "signed", MainButton: first, themeParams: { button_color: "#123456" } },
    text: "Save", handler: handlerA,
  };
  const { rerender, unmount } = renderHook(useTelegramMainButton, { initialProps });
  expect([...first.listeners]).toEqual([handlerA]);
  expect(first.setParams).toHaveBeenLastCalledWith({ text: "Save", is_visible: true, is_active: true, color: "#123456" });
  rerender({ ...initialProps, handler: null });
  expect(first.listeners.size).toBe(0);
  expect(first.offClick).toHaveBeenCalledExactlyOnceWith(handlerA);
  rerender({ ...initialProps, handler: handlerB });
  expect([...first.listeners]).toEqual([handlerB]);
  rerender({ ...initialProps, handler: handlerB, active: false });
  expect(first.listeners.size).toBe(0);
  expect(first.setParams).toHaveBeenLastCalledWith(expect.objectContaining({ is_active: false }));
  rerender({ ...initialProps, handler: handlerB, color: "#654321", textColor: "#ffffff" });
  expect([...first.listeners]).toEqual([handlerB]);
  expect(first.setParams).toHaveBeenLastCalledWith(expect.objectContaining({ color: "#654321", text_color: "#ffffff" }));
  rerender({ ...initialProps, handler: handlerB, webApp: { initData: "signed", MainButton: second } });
  expect(first.listeners.size).toBe(0);
  expect(first.hide).toHaveBeenCalled();
  expect([...second.listeners]).toEqual([handlerB]);
  unmount();
  expect(second.listeners.size).toBe(0);
  expect(second.offClick).toHaveBeenCalledExactlyOnceWith(handlerB);
  expect(second.hide).toHaveBeenCalled();
});

it("updates text and activity in place without hide/show flicker and applies normalized/muted colors", () => {
  const button = { show: vi.fn(), hide: vi.fn(), setParams: vi.fn(), onClick: vi.fn(), offClick: vi.fn() };
  const webApp = {
    initData: "signed", colorScheme: "light" as const, MainButton: button,
    themeParams: { bg_color: "#ffffff", text_color: "#111827", button_color: "#fefefe", button_text_color: "#ffffff" },
  };
  const props: UseTelegramMainButtonArgs = { webApp, text: "Add 1 coin", handler: vi.fn(), visible: true, active: true };
  const { rerender, unmount } = renderHook(useTelegramMainButton, { initialProps: props });
  const activeCall = button.setParams.mock.calls.at(-1)?.[0] as { color?: string; text_color?: string };
  expect(activeCall.color).not.toBe("#fefefe");
  expect(activeCall.text_color).not.toBe("#ffffff");
  rerender({ ...props, text: "Add 2 coins" });
  rerender({ ...props, text: "Add 2 coins", active: false });
  expect([button.show.mock.calls.length, button.hide.mock.calls.length]).toEqual([1, 0]);
  expect(button.setParams.mock.calls.at(-1)?.[0]).toMatchObject({ is_active: false });
  expect((button.setParams.mock.calls.at(-1)?.[0] as { color?: string }).color).not.toBe(activeCall.color);
  unmount();
  expect(button.hide).toHaveBeenCalledOnce();
});

it("shows the native progress spinner only while the action runs", () => {
  const button = { show: vi.fn(), hide: vi.fn(), setParams: vi.fn(), onClick: vi.fn(), offClick: vi.fn(), showProgress: vi.fn(), hideProgress: vi.fn() };
  const initialProps: UseTelegramMainButtonArgs = { webApp: { initData: "signed", MainButton: button }, text: "Add 2 coins", handler: vi.fn(), progress: false };
  const { rerender, unmount } = renderHook(useTelegramMainButton, { initialProps });
  expect(button.showProgress).not.toHaveBeenCalled();
  rerender({ ...initialProps, progress: true });
  expect(button.showProgress).toHaveBeenCalledOnce();
  rerender({ ...initialProps, progress: false });
  expect(button.hideProgress).toHaveBeenCalledOnce();
  unmount();
});

describe("Telegram SDK", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("style");
    window.history.replaceState({}, "", "/");
  });

  function cssVar(name: string): string {
    return document.documentElement.style.getPropertyValue(name);
  }

  describe("getTelegramLaunchContext", () => {
    it("exposes the URL-decoded signed launch payload and start_param without an SDK", () => {
      const signed = "auth_date=1800000000&start_param=coin_usdc-circle&hash=abc&user=%7B%7D";
      window.history.replaceState({}, "", `/pharoswatchbot/app/#tgWebAppData=${encodeURIComponent(signed)}&tgWebAppVersion=9.0&tgWebAppPlatform=tdesktop`);

      const launch = getTelegramLaunchContext();
      expect(launch.hasTelegramLaunchHint).toBe(true);
      expect(launch.webApp).toBeNull();
      expect(launch.launchInitData).toBe(signed);
      expect(launch.startParam).toBe("coin_usdc-circle");
    });

    it("keeps the missing-launch state reachable on a supported host without a payload", () => {
      window.history.replaceState({}, "", "/pharoswatchbot/app/#tgWebAppVersion=9.0&tgWebAppPlatform=tdesktop");

      const launch = getTelegramLaunchContext();
      expect(launch.hasTelegramLaunchHint).toBe(true);
      expect(launch.initData).toBe("");
      expect(launch.launchInitData).toBe("");
    });

    it("keeps an unsupported host in preview without trusting URL launch data", () => {
      window.history.replaceState({}, "", "/pharoswatchbot/app/#tgWebAppData=signed-init-data&tgWebAppVersion=9.0&tgWebAppPlatform=unknown");

      const launch = getTelegramLaunchContext();
      expect(launch.hasTelegramLaunchHint).toBe(false);
      expect(launch.launchInitData).toBe("");
    });
  });

  describe("applyTelegramTheme", () => {
    it("publishes accessible semantic variables, separate safe areas, and native chrome colors", () => {
      const setHeaderColor = vi.fn();
      const setBackgroundColor = vi.fn();
      const setBottomBarColor = vi.fn();
      const webApp: TelegramWebAppSdk = {
        initData: "signed",
        colorScheme: "light",
        viewportStableHeight: 640,
        safeAreaInset: { top: 10, right: 2, bottom: 8, left: 3 },
        contentSafeAreaInset: { top: 4, right: 5, bottom: 6, left: 7 },
        isVersionAtLeast: () => true,
        setHeaderColor,
        setBackgroundColor,
        setBottomBarColor,
        showPopup: vi.fn(),
        themeParams: {
          bg_color: "#ffffff",
          text_color: "#fefefe",
          secondary_bg_color: "#fdfdfd",
          section_bg_color: "#fcfcfc",
          hint_color: "#fafafa",
          subtitle_text_color: "#fbfbfb",
          button_color: "#fefefe",
          button_text_color: "#ffffff",
        },
      };

      applyTelegramTheme(webApp);

      expect(cssVar("--telegram-viewport-height")).toBe("640px");
      for (const [edge, hw, content] of [["top", "10px", "4px"], ["right", "2px", "5px"], ["bottom", "8px", "6px"], ["left", "3px", "7px"]] as const) {
        expect(cssVar(`--telegram-hardware-safe-area-${edge}`)).toBe(hw);
        expect(cssVar(`--telegram-content-safe-area-${edge}`)).toBe(content);
      }
      expect(cssVar("--telegram-color-scheme")).toBe("light");
      for (const [fg, bg, min] of [
        ["--telegram-text", "--telegram-bg", 4.5],
        ["--telegram-subtitle-text", "--telegram-bg", 4.5],
        ["--telegram-button", "--telegram-bg", 3],
        ["--telegram-button-text", "--telegram-button", 4.5],
        ["--telegram-snackbar-action", "--telegram-snackbar-bg", 4.5],
        ["--telegram-snackbar-ring", "--telegram-snackbar-bg", 3],
        ["--telegram-switch-off-bg", "--telegram-section-bg", 3],
      ] as const) {
        expect(telegramThemeContrastRatio(cssVar(fg), cssVar(bg))).toBeGreaterThanOrEqual(min);
      }
      expect(cssVar("--telegram-button")).not.toBe("#fefefe");
      expect(cssVar("--telegram-bottom-bar-bg")).not.toBe("");
      const secBg = cssVar("--telegram-secondary-bg");
      expect([setHeaderColor.mock.calls[0]?.[0], setBackgroundColor.mock.calls[0]?.[0], setBottomBarColor.mock.calls[0]?.[0]]).toEqual([secBg, secBg, secBg]);
      expect([canUseTelegramPopup(webApp), canUseTelegramPopup({ ...webApp, isVersionAtLeast: () => false })]).toEqual([true, false]);
    });

    it("removes stale inline theme values when Telegram supplies no valid palette", () => {
      applyTelegramTheme({
        initData: "signed",
        colorScheme: "light",
        themeParams: { bg_color: "#ffffff", text_color: "#111827" },
      });
      expect(cssVar("--telegram-bg")).toBe("#ffffff");

      applyTelegramTheme({ initData: "signed", colorScheme: "dark", themeParams: {} });

      expect(cssVar("--telegram-bg")).toBe("");
      expect(cssVar("--telegram-text")).toBe("");
      expect(cssVar("--telegram-color-scheme")).toBe("dark");
    });
  });
});
