"use client";

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useUrlFilters } from "@/hooks/use-url-filters";
import { trackSearch } from "@/lib/analytics";
import { decodeState, encodeState, type UrlStateSchema } from "@/lib/url-state";

type UseUrlStateOptions<T> = {
  enabled?: boolean;
  interruptible?: boolean;
  pushState?: boolean;
  clear?: "schema" | { key: keyof T & string };
  fallback?: T;
  normalize?: keyof T & string;
};

export function useUrlState<T>(schema: UrlStateSchema<T>, options?: UseUrlStateOptions<T>) {
  const enabled = options?.enabled;
  const interruptible = options?.interruptible;
  const pushState = options?.pushState ?? false;
  const fallback = options?.fallback;
  const clear = options?.clear;
  const normalizeKey = options?.normalize;

  const {
    searchParams,
    isReady,
    getParam,
    setParam,
    setParams,
    replaceParams,
    pushSearchParams,
  } = useUrlFilters({
    interruptible,
    enabled: enabled !== false,
  });

  const state = useMemo(
    () => (enabled === false ? fallback ?? decodeState("", schema) : decodeState(searchParams, schema)),
    [enabled, fallback, schema, searchParams],
  );

  const applyStateToParams = useCallback(
    (params: URLSearchParams, next: T) => {
      const encoded = new URLSearchParams(encodeState(next, schema));
      const keysToDelete = new Set<string>(typeof clear === "object" ? [clear.key] : Object.keys(schema));
      for (const key of encoded.keys()) keysToDelete.add(key);
      for (const key of keysToDelete) params.delete(key);
      for (const [key, value] of encoded) params.append(key, value);
    },
    [clear, schema],
  );

  const writeState = useCallback(
    (next: T, mode: "replace" | "push") => {
      const writer = mode === "push" ? pushSearchParams : replaceParams;
      writer((params) => applyStateToParams(params, next));
    },
    [applyStateToParams, pushSearchParams, replaceParams],
  );

  const replaceState = useCallback(
    (next: T) => writeState(next, pushState ? "push" : "replace"),
    [pushState, writeState],
  );

  const patchState = useCallback(
    (patch: Partial<T>) => {
      const writer = pushState ? pushSearchParams : replaceParams;
      writer((params) => {
        const current = decodeState(params, schema);
        applyStateToParams(params, { ...current, ...patch });
      });
    },
    [applyStateToParams, pushSearchParams, pushState, replaceParams, schema],
  );

  useEffect(() => {
    if (!isReady || !normalizeKey || enabled === false) return;
    const encoded = new URLSearchParams(encodeState(state, schema));
    const expected = encoded.getAll(normalizeKey);
    const current = searchParams.getAll(normalizeKey);
    if (
      expected.length === current.length &&
      expected.every((value, index) => value === current[index])
    ) {
      return;
    }
    replaceParams((params) => {
      if (expected.length === 0) {
        params.delete(normalizeKey);
      } else if (expected.length === 1) {
        params.set(normalizeKey, expected[0]);
      } else {
        params.delete(normalizeKey);
        for (const value of expected) params.append(normalizeKey, value);
      }
    });
  }, [enabled, isReady, normalizeKey, replaceParams, schema, searchParams, state]);

  return {
    state,
    replaceState,
    patchState,
    searchParams,
    isReady,
    getParam,
    setParam,
    setParams,
    replaceParams,
    pushSearchParams,
  };
}

interface UrlSearchController {
  getParam: (key: string, defaultValue?: string) => string;
  setParam: (key: string, value: string) => void;
}

/**
 * Shared debounced URL-search pattern used by coverage, compliance, screener,
 * and liquidity clients.
 *
 * Returns `{searchInput, setSearchInput, deferredSearch}`.
 * After `delayMs` of inactivity, syncs `deferredSearch` to the `?q=` URL
 * param. Only manual input schedules the separately debounced search event;
 * initial URL state and browser navigation are not searches.
 *
 * Do NOT fold freezewatch in — its debounce shape and absence of
 * useDeferredValue differ.
 */
export function useUrlSearchSync(
  pageName: string,
  { getParam, setParam }: UrlSearchController,
  delayMs = 300,
): { searchInput: string; setSearchInput: (v: string) => void; deferredSearch: string } {
  const urlSearch = getParam("q");
  const [searchDraft, setSearchDraft] = useState(() => ({ value: urlSearch, baseUrlSearch: urlSearch }));
  if (searchDraft.baseUrlSearch !== urlSearch) {
    setSearchDraft({ value: urlSearch, baseUrlSearch: urlSearch });
  }
  const searchInput = searchDraft.baseUrlSearch === urlSearch ? searchDraft.value : urlSearch;
  const setSearchInput = useCallback((value: string) => {
    setSearchDraft({ value, baseUrlSearch: urlSearch });
    trackSearch(pageName, value.length);
  }, [pageName, urlSearch]);
  const deferredSearch = useDeferredValue(searchInput);
  const urlSyncTimer = useRef<ReturnType<typeof setTimeout>>(null);

  useEffect(() => {
    if (urlSyncTimer.current) clearTimeout(urlSyncTimer.current);
    urlSyncTimer.current = setTimeout(() => {
      setParam("q", deferredSearch);
    }, delayMs);
    return () => {
      if (urlSyncTimer.current) clearTimeout(urlSyncTimer.current);
    };
  }, [deferredSearch, setParam, delayMs]);
  return { searchInput, setSearchInput, deferredSearch };
}
