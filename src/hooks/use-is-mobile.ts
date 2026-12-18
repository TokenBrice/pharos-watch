"use client";
import { useCallback, useSyncExternalStore } from "react";

/**
 * Live media-query subscription. Renders `serverSnapshot` on the server and
 * during hydration, then switches to the live `matchMedia` result. Environments
 * without `matchMedia` never receive change notifications and read as `false`.
 */
export function useMediaQuery(query: string, serverSnapshot?: boolean): boolean;
export function useMediaQuery(query: string, serverSnapshot: null): boolean | null;
export function useMediaQuery(query: string, serverSnapshot: boolean | null = false): boolean | null {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const mql = window.matchMedia(query);
      mql.addEventListener("change", onStoreChange);
      return () => mql.removeEventListener("change", onStoreChange);
    },
    [query],
  );

  const getSnapshot = useCallback(
    () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false),
    [query],
  );
  const getServerSnapshot = useCallback(() => serverSnapshot, [serverSnapshot]);

  return useSyncExternalStore<boolean | null>(subscribe, getSnapshot, getServerSnapshot);
}

/** True when the viewport is narrower than `breakpoint` px. */
export function useIsMobile(breakpoint = 640, serverSnapshot = false): boolean {
  return useMediaQuery(`(max-width: ${breakpoint - 1}px)`, serverSnapshot);
}

/** Until hydration, CSS chooses between the rail and its in-flow owners. */
export function useDetailRail(): boolean | null {
  return useMediaQuery("(min-width: 80rem)", null);
}
