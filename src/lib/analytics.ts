import { isTelegramMiniAppPath } from "@shared/lib/site-csp";
import { API_KEY_PICKUP_PATH } from "@shared/lib/public-api-contract";
import { SITE_HOSTNAME } from "@shared/lib/runtime-origins";
import { isOpsPath } from "@/lib/admin-workspaces";

// Extend Window to include gtag
declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
  }
}

type EventMap = {
  dependency_map_action: {
    action: "focus" | "type" | "limit" | "trace" | "fullscreen_open" | "hub_open_coin" | "hub_exposure" | "mode_switch" | "root_change" | "share" | "inspect_path" | "view_switch";
    value: string;
  };
  comparison_created: { coin_count: number; coin_ids: string };
  comparison_preset_selected: { preset: string };
  comparison_exported: { method: string; coin_count: number };
  search_performed: { page: string; query_length: number };
  // Global navigation. `surface` and `group` are bounded chrome identifiers;
  // `href` is an internal route path, never a query string. The palette
  // events carry query length and bounded result descriptors only — raw
  // search text must never be sent.
  nav_click: { surface: "rail" | "menu" | "drawer" | "bottom_bar"; group: string; href: string };
  palette_selected: { query_length: number; selected_kind: string; selected_section: string; selected_rank: number };
  palette_zero_results: { query_length: number };
  // Yield Intelligence decision funnel. Values are bounded enums/ids; raw
  // search text and free-form provider data must never be sent.
  yield_risk_budget_selected: { risk_budget: string; result_count: number };
  yield_preset_selected: { preset: string; action: "applied" | "cleared"; result_count: number };
  yield_filter_changed: { filter_type: string; filter_value: string; action: "applied" | "cleared" };
  yield_filters_cleared: { filter_count: number };
  yield_zero_results: { active_filter_count: number };
  yield_sort_changed: { sort_by: string; direction: "asc" | "desc" };
  yield_row_action: {
    action: "history_opened" | "source_opened" | "provider_opened" | "deep_dive_opened";
    coin_id: string;
    warning_count: number;
  };
  yield_watchlist_changed: { action: "added" | "removed"; coin_id: string };
  yield_compare_changed: { action: "added" | "removed" | "cleared"; coin_count: number; coin_id: string };
  yield_compare_opened: { source: "tray" | "deep_link"; coin_count: number };
  yield_comparison_shared: {
    method: "web_share" | "clipboard";
    coin_count: number;
    success: boolean;
  };
  yield_degraded_exposure: { warning_code: string };
  yield_exported: { scope: "ranking" | "comparison"; row_count: number };
  filter_applied: { page: string; filter_type: string; filter_value: string };
  time_range_changed: { page: string; range: string };
  sort_changed: { page: string; sort_by: string };
  contract_copied: { coin_id: string; chain: string };
  portfolio_coin_added: { coin_id: string };
  portfolio_coin_removed: { coin_id: string };
  portfolio_shared: { coin_count: number };
  portfolio_cleared: { coin_count: number };
  portfolio_preset_loaded: { preset: string };
  portfolio_watchlist_imported: { coin_count: number };
  theme_toggled: { theme: string };
  social_share: {
    action: "copy_link" | "copy_badge" | "copy_image" | "download_png" | "dated_scorecard";
    outcome: "success" | "error";
    surface: "stablecoin" | "safety-scores" | "route";
  };
  fresh_data_ready: {
    surface: "home-hero" | "detail-summary";
    value: number;
    id: string;
    navigation_type: "navigate" | "route-change";
    page_path: string;
    page_location: string;
  };
  // Parameterless: the Turnstile browser check passed in this document or within the stored session.
  site_session_ready: Record<string, never>;
  web_vital: {
    name:
      | "CLS"
      | "FCP"
      | "INP"
      | "LCP"
      | "TTFB"
      | "FID"
      | "Next.js-hydration"
      | "Next.js-route-change-to-render"
      | "Next.js-render";
    value: number;
    id: string;
    rating: "good" | "needs-improvement" | "poor" | "unknown";
    navigation_type: string;
    page_path: string;
    page_location: string;
    cls_target?: string;
  };
};

/** Browser-side opt-in for local GA smoke checks: `localStorage["pharos-ga-loopback"] = "1"`. */
function hasLoopbackOptIn(): boolean {
  try {
    return window.localStorage.getItem("pharos-ga-loopback") === "1";
  } catch {
    return false;
  }
}

export function isAnalyticsAllowed(
  pathname: string | null | undefined,
  hostname = typeof window === "undefined" ? "" : window.location.hostname,
): boolean {
  // Loopback (local smoke runs, headless probes) is admitted only on explicit opt-in; layout still requires NEXT_PUBLIC_GA_ID.
  const allowedHost = hostname === SITE_HOSTNAME
    || (["localhost", "127.0.0.1", "[::1]"].includes(hostname) && hasLoopbackOptIn());
  const isKeyPickup = pathname === API_KEY_PICKUP_PATH.slice(0, -1) || pathname?.startsWith(API_KEY_PICKUP_PATH);
  return allowedHost && Boolean(pathname) && !isOpsPath(pathname) && !isTelegramMiniAppPath(pathname ?? "") && !isKeyPickup;
}

export function trackEvent<K extends keyof EventMap>(name: K, params: EventMap[K]): void {
  if (typeof window !== "undefined" && isAnalyticsAllowed(window.location.pathname) && window.gtag) {
    window.gtag("event", name, params);
  }
}

type ReadinessNavigation = { path: string; start: number; sequence: number; sent: Set<string> };
let readinessNavigation: ReadinessNavigation | undefined;

/** Router-observed SPA start; the initial document uses performance.timeOrigin. */
export function beginAnalyticsNavigation(pathname: string): void {
  if (typeof window === "undefined" || readinessNavigation?.path === pathname) return;
  readinessNavigation = {
    path: pathname,
    start: readinessNavigation ? performance.now() : 0,
    sequence: (readinessNavigation?.sequence ?? -1) + 1,
    sent: new Set(),
  };
}

/** Call only after live, schema-admitted data qualifies as fresh at its owner. */
export function trackFreshDataReady(surface: "home-hero" | "detail-summary"): void {
  if (typeof window === "undefined" || !isAnalyticsAllowed(window.location.pathname) || !window.gtag) return;
  const path = window.location.pathname;
  if ((surface === "home-hero" && path !== "/")
    || (surface === "detail-summary" && !/^\/stablecoin\/[^/]+\/?$/.test(path))) return;
  beginAnalyticsNavigation(path);
  const navigation = readinessNavigation!;
  if (navigation.sent.has(surface)) return;
  const value = performance.now() - navigation.start;
  if (!Number.isFinite(value) || value < 0) return;
  navigation.sent.add(surface);
  trackEvent("fresh_data_ready", {
    surface, value: Math.round(value), id: `${performance.timeOrigin}:${navigation.sequence}:${surface}`,
    navigation_type: navigation.sequence === 0 ? "navigate" : "route-change", page_path: path,
    page_location: window.location.origin + path,
  });
}

let siteSessionReadySent = false;

/** Once per document, so reports can separate browsers that passed the check from automated page loads. */
export function trackSiteSessionReady(): void {
  if (siteSessionReadySent || typeof window === "undefined" || !window.gtag || !isAnalyticsAllowed(window.location.pathname)) return;
  siteSessionReadySent = true;
  trackEvent("site_session_ready", {});
}

// ---------------------------------------------------------------------------
// Debounced search tracking (fires once after user stops typing for 1s)
// ---------------------------------------------------------------------------

let searchTimer: ReturnType<typeof setTimeout> | null = null;

export function trackSearch(page: string, queryLength: number): void {
  if (searchTimer) clearTimeout(searchTimer);
  if (queryLength === 0) return;
  searchTimer = setTimeout(() => {
    trackEvent("search_performed", { page, query_length: queryLength });
  }, 1000);
}

/**
 * Cancel any pending debounced tracking timers. Call this on client-side
 * navigation so a mid-debounce search timer does not fire after the user has
 * left the page, which would emit a search_performed event attributed to the
 * previous page captured in the closure.
 */
export function clearAllTrackingTimers(): void {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
}
