"use client";

import { useTheme } from "next-themes";
import { useCallback, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { trackEvent } from "@/lib/analytics";
import type { ToastType } from "@/hooks/use-toast";

interface ThemeToggleOptions {
  toast?: (message: string, type?: ToastType, duration?: number) => void;
}

const getMountedServerSnapshot = () => false;

function suppressThemeTransitions(): () => void {
  const style = document.createElement("style");
  style.appendChild(
    document.createTextNode(
      "*,*::before,*::after{-webkit-transition:none!important;-moz-transition:none!important;-o-transition:none!important;-ms-transition:none!important;transition:none!important}",
    ),
  );
  document.head.appendChild(style);
  return () => {
    style.remove();
  };
}

/**
 * Runs a next-themes `setTheme` call inside a view transition so the whole
 * viewport cross-fades (globals.css `::view-transition-*(root)`) and charts
 * swap together with the chrome. flushSync commits the theme class change
 * inside the snapshot callback while CSS transitions are suppressed only for
 * the snapshot capture (never on initial page load). Instant swap without the
 * API or under reduced motion.
 */
export function applyThemeWithTransition(apply: () => void) {
  if (
    typeof document.startViewTransition !== "function"
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    const restore = suppressThemeTransitions();
    try {
      flushSync(apply);
      // Flush computed styles with transition suppression active so the swap is
      // instant (docs/design-language.md) before removing the override style.
      void window.getComputedStyle(document.body).color;
    } finally {
      restore();
    }
    return;
  }
  const restore = suppressThemeTransitions();
  try {
    const transition = document.startViewTransition(() => flushSync(apply));
    void Promise.resolve(transition?.ready).catch(() => undefined).finally(restore);
  } catch (error) {
    restore();
    throw error;
  }
}

export function useThemeToggle({ toast }: ThemeToggleOptions = {}) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mountStore] = useState(() => {
    let mounted = false;
    return {
      getSnapshot: () => mounted,
      subscribe: (listener: () => void) => {
        mounted = true;
        listener();
        return () => {};
      },
    };
  });
  const mounted = useSyncExternalStore(mountStore.subscribe, mountStore.getSnapshot, getMountedServerSnapshot)
    && (resolvedTheme === "dark" || resolvedTheme === "light");

  const isDark = mounted ? resolvedTheme === "dark" : false;
  const nextTheme = isDark ? "light" : "dark";
  const label = isDark ? "Light mode" : "Dark mode";

  const toggleTheme = useCallback(() => {
    trackEvent("theme_toggled", { theme: nextTheme });
    applyThemeWithTransition(() => setTheme(nextTheme));
    toast?.(`Switched to ${nextTheme} mode`, "info");
  }, [nextTheme, toast, setTheme]);

  return {
    mounted,
    isDark,
    label,
    nextTheme,
    toggleTheme,
  };
}
