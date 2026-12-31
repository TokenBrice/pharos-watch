// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupFrontendTest } from "@/test-utils/frontend";
import { applyThemeWithTransition, useThemeToggle } from "../use-theme-toggle";

const { themeState, setTheme } = vi.hoisted(() => ({
  themeState: { theme: "system", resolvedTheme: "dark" },
  setTheme: vi.fn(),
}));
vi.mock("next-themes", () => ({ useTheme: () => ({ ...themeState, setTheme }) }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));

afterEach(() => {
  cleanupFrontendTest();
  setTheme.mockClear();
  themeState.resolvedTheme = "dark";
  Reflect.deleteProperty(document, "startViewTransition");
  vi.restoreAllMocks();
});

describe("useThemeToggle", () => {
  it("tracks OS preference changes while System remains selected", () => {
    themeState.resolvedTheme = "light";
    const { result, rerender } = renderHook(() => useThemeToggle());
    expect(result.current.isDark).toBe(false);
    act(() => result.current.toggleTheme());
    expect(setTheme).toHaveBeenLastCalledWith("dark");

    themeState.resolvedTheme = "dark";
    rerender();
    expect(result.current.isDark).toBe(true);
    act(() => result.current.toggleTheme());
    expect(setTheme).toHaveBeenLastCalledWith("light");
  });
});

describe("applyThemeWithTransition", () => {
  it("suppresses CSS transitions only while startViewTransition captures the snapshot", async () => {
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const styleCounts: number[] = [];
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: vi.fn((callback: () => void) => {
        styleCounts.push(document.head.querySelectorAll("style").length);
        callback();
        return { ready };
      }),
    });

    const apply = vi.fn();
    applyThemeWithTransition(apply);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(styleCounts).toEqual([1]);
    expect(document.head.querySelectorAll("style")).toHaveLength(1);

    resolveReady();
    await vi.waitFor(() => expect(document.head.querySelectorAll("style")).toHaveLength(0));
  });

  it("cleans up the injected style if transition.ready rejects or startViewTransition throws", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: vi.fn((callback: () => void) => {
        callback();
        return { ready: Promise.reject(new Error("skipped")) };
      }),
    });

    applyThemeWithTransition(vi.fn());
    await vi.waitFor(() => expect(document.head.querySelectorAll("style")).toHaveLength(0));

    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: vi.fn(() => {
        throw new Error("unsupported");
      }),
    });
    expect(() => applyThemeWithTransition(vi.fn())).toThrow("unsupported");
    expect(document.head.querySelectorAll("style")).toHaveLength(0);
  });

  it("suppresses transitions synchronously and cleans up when startViewTransition is unavailable or reduced motion is active", () => {
    for (const { hasApi, reducedMotion } of [
      { hasApi: false, reducedMotion: false },
      { hasApi: true, reducedMotion: true },
    ]) {
      vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: reducedMotion })));
      if (hasApi) {
        Object.defineProperty(document, "startViewTransition", {
          configurable: true,
          value: vi.fn(),
        });
      } else {
        Reflect.deleteProperty(document, "startViewTransition");
      }

      const styleCountsDuringApply: number[] = [];
      applyThemeWithTransition(() => {
        styleCountsDuringApply.push(document.head.querySelectorAll("style").length);
      });
      expect(styleCountsDuringApply).toEqual([1]);
      expect(document.head.querySelectorAll("style")).toHaveLength(0);
      if (hasApi) {
        expect(document.startViewTransition).not.toHaveBeenCalled();
      }
    }
  });
});
