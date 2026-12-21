import { createElement, type ReactNode } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { cleanup, screen } from "@testing-library/react";
import { expect, vi } from "vitest";

type MatchMediaMock = ReturnType<typeof vi.fn>;

/**
 * `matches` accepts a predicate so a suite can answer per query — e.g. only
 * `(prefers-reduced-motion: reduce)`, or a simulated viewport width — without
 * hand-rolling the whole `MediaQueryList` shape.
 */
type MatchMediaMatches = boolean | ((query: string) => boolean);

function createMatchMediaMock(matches: MatchMediaMatches = false): MatchMediaMock {
  return vi.fn().mockImplementation((query: string) => ({
    matches: typeof matches === "function" ? matches(query) : matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

export function installMatchMediaMock(matches: MatchMediaMatches = false): MatchMediaMock {
  const mock = createMatchMediaMock(matches);
  vi.stubGlobal("matchMedia", mock);
  return mock;
}

/** jsdom ships no ResizeObserver; passive stub for suites that never depend on callback delivery. */
export function installNoopResizeObserver(): void {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
}

export function resetBrowserStorage(): void {
  window.localStorage.clear();
  window.sessionStorage.clear();
}

export function cleanupFrontendTest(): void {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

export async function createNextLinkMock() {
  const React = await import("react");
  return {
    default: React.forwardRef<HTMLAnchorElement, { href: string; children: React.ReactNode; prefetch?: boolean }>(
      function MockLink({ href, children, prefetch: _prefetch, ...rest }, ref) {
        return React.createElement("a", { ref, href, ...rest }, children);
      },
    ),
  };
}

export function queryWrapper(client: QueryClient) {
  return function QueryWrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

export function expectText(...args: Parameters<typeof screen.getByText>) {
  expect(screen.getByText(...args)).toBeTruthy();
}

export function expectRole(...args: Parameters<typeof screen.getByRole>) {
  expect(screen.getByRole(...args)).toBeTruthy();
}

export function expectLabel(...args: Parameters<typeof screen.getByLabelText>) {
  expect(screen.getByLabelText(...args)).toBeTruthy();
}

export function expectNoText(...args: Parameters<typeof screen.queryByText>) {
  expect(screen.queryByText(...args)).toBeNull();
}

export function expectNoRole(...args: Parameters<typeof screen.queryByRole>) {
  expect(screen.queryByRole(...args)).toBeNull();
}

export function expectNoLabel(...args: Parameters<typeof screen.queryByLabelText>) {
  expect(screen.queryByLabelText(...args)).toBeNull();
}
