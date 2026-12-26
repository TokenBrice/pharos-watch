"use client";

import { startTransition, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

/**
 * Shared hook for managing URL search-param-based filters.
 *
 * - `getParam(key, default?)` — read a param (falls back to default or "")
 * - `setParam(key, value)` / `setParams(updates)` — replace the current search state
 * - `pushSearchParams(updater)` — create a new history entry
 *
 * This keeps route-local filter state shareable without requiring App Router navigation.
 */

export const URL_FILTER_HISTORY_CHANGE_EVENT = "pharos:url-filter-history-change";
let historyPatchSubscribers = 0;
let originalPushState: History["pushState"] | null = null;
let originalReplaceState: History["replaceState"] | null = null;
let patchedPushState: History["pushState"] | null = null;
let patchedReplaceState: History["replaceState"] | null = null;
// Set while the hook writes: it announces its own change once, synchronously.
let isHookOwnedWrite = false;

function dispatchHistoryChangeEvent(targetWindow: Window): void {
  if (isHookOwnedWrite) return;
  const event = new Event(URL_FILTER_HISTORY_CHANGE_EVENT);
  const dispatch = () => {
    if (historyPatchSubscribers === 0) return;
    targetWindow.dispatchEvent(event);
  };
  if (typeof targetWindow.queueMicrotask === "function") {
    targetWindow.queueMicrotask(dispatch);
  } else {
    targetWindow.setTimeout(dispatch, 0);
  }
}

function subscribeToHistoryChanges(listener: () => void): () => void {
  const targetWindow = window;
  if (historyPatchSubscribers === 0) {
    const pushStateOriginal = targetWindow.history.pushState;
    const replaceStateOriginal = targetWindow.history.replaceState;
    originalPushState = pushStateOriginal;
    originalReplaceState = replaceStateOriginal;

    patchedPushState = ((data, unused, url) => {
      pushStateOriginal.call(targetWindow.history, data, unused, url);
      dispatchHistoryChangeEvent(targetWindow);
    }) satisfies History["pushState"];
    targetWindow.history.pushState = patchedPushState;

    patchedReplaceState = ((data, unused, url) => {
      replaceStateOriginal.call(targetWindow.history, data, unused, url);
      dispatchHistoryChangeEvent(targetWindow);
    }) satisfies History["replaceState"];
    targetWindow.history.replaceState = patchedReplaceState;
  }

  historyPatchSubscribers += 1;
  targetWindow.addEventListener(URL_FILTER_HISTORY_CHANGE_EVENT, listener);

  return () => {
    targetWindow.removeEventListener(URL_FILTER_HISTORY_CHANGE_EVENT, listener);
    historyPatchSubscribers = Math.max(0, historyPatchSubscribers - 1);
    if (historyPatchSubscribers === 0 && originalPushState && originalReplaceState) {
      if (targetWindow.history.pushState === patchedPushState) {
        targetWindow.history.pushState = originalPushState;
      }
      if (targetWindow.history.replaceState === patchedReplaceState) {
        targetWindow.history.replaceState = originalReplaceState;
      }
      originalPushState = null;
      originalReplaceState = null;
      patchedPushState = null;
      patchedReplaceState = null;
    }
  };
}

export function isUrlFilterClearValue(value: string): boolean {
  return value === "all" || value === "";
}

function subscribeToUrlChanges(listener: () => void): () => void {
  window.addEventListener("popstate", listener);
  const unsubscribe = subscribeToHistoryChanges(listener);
  return () => {
    window.removeEventListener("popstate", listener);
    unsubscribe();
  };
}

const getSearchSnapshot = () => window.location.search;
const getServerSearchSnapshot = () => null;
const subscribeToNothing = () => () => {};
const getReadySnapshot = () => "";
const readLiveSearchParams = () =>
  new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);

/**
 * `interruptible` reads the URL through a transition instead of the external
 * store, whose updates React always renders synchronously. Use it where a
 * filter change re-renders a chart or long list, and keep any text input it
 * feeds on local draft state: the returned params lag the keystroke.
 */
export function useUrlFilters({ interruptible = false }: { interruptible?: boolean } = {}) {
  // Static HTML and its first hydration render cannot know the browser query.
  // null distinguishes that phase from a ready URL with no search parameters.
  const storeSearch = useSyncExternalStore(
    interruptible ? subscribeToNothing : subscribeToUrlChanges,
    interruptible ? getReadySnapshot : getSearchSnapshot,
    getServerSearchSnapshot,
  );
  const [transitionSearch, setTransitionSearch] = useState(() =>
    typeof window === "undefined" ? "" : window.location.search,
  );
  useEffect(() => {
    if (!interruptible) return;
    const syncSearch = () => startTransition(() => setTransitionSearch(window.location.search));
    const unsubscribe = subscribeToUrlChanges(syncSearch);
    // Catch a write committed between the first render and this subscription.
    syncSearch();
    return unsubscribe;
  }, [interruptible]);
  const search = interruptible && storeSearch !== null ? transitionSearch : storeSearch;
  const isReady = search !== null;
  const searchParams = useMemo(() => new URLSearchParams(search ?? ""), [search]);

  const getParam = useCallback(
    (key: string, defaultValue = ""): string => {
      return searchParams.get(key) ?? defaultValue;
    },
    [searchParams],
  );

  const writeParams = useCallback((params: URLSearchParams, mode: "replace" | "push" = "replace") => {
    if (typeof window === "undefined") return;
    const qs = params.toString();
    const nextSearch = qs ? `?${qs}` : "";
    const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
    if (window.location.search === nextSearch) return;
    isHookOwnedWrite = true;
    try {
      if (mode === "push") {
        window.history.pushState(null, "", nextUrl);
      } else {
        window.history.replaceState(null, "", nextUrl);
      }
    } finally {
      isHookOwnedWrite = false;
    }
    // Hook-owned writes retain immediate state updates; unrelated history
    // wrappers still notify in a microtask to avoid render-phase updates.
    window.dispatchEvent(new Event(URL_FILTER_HISTORY_CHANGE_EVENT));
  }, []);

  const setParam = useCallback(
    (key: string, value: string) => {
      const params = readLiveSearchParams();
      if (isUrlFilterClearValue(value)) {
        params.delete(key);
      } else {
        params.set(key, value);
      }
      writeParams(params, "replace");
    },
    [writeParams],
  );

  const setParams = useCallback(
    (updates: Record<string, string>) => {
      const params = readLiveSearchParams();
      for (const [key, value] of Object.entries(updates)) {
        if (isUrlFilterClearValue(value)) {
          params.delete(key);
        } else {
          params.set(key, value);
        }
      }
      writeParams(params, "replace");
    },
    [writeParams],
  );

  const pushSearchParams = useCallback(
    (updater: (params: URLSearchParams) => void) => {
      const params = readLiveSearchParams();
      updater(params);
      writeParams(params, "push");
    },
    [writeParams],
  );

  const replaceParams = useCallback(
    (updater: (params: URLSearchParams) => void) => {
      const params = readLiveSearchParams();
      updater(params);
      writeParams(params, "replace");
    },
    [writeParams],
  );

  return { searchParams, isReady, getParam, setParam, setParams, pushSearchParams, replaceParams };
}
