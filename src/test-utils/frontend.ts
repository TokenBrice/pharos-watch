import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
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

export interface IntersectionObserverMock {
  readonly callback: IntersectionObserverCallback;
  readonly options?: IntersectionObserverInit | undefined;
  readonly root: Element | Document | null;
  readonly rootMargin: string;
  readonly thresholds: readonly number[];
  readonly observe: ReturnType<typeof vi.fn>;
  readonly unobserve: ReturnType<typeof vi.fn>;
  readonly disconnect: ReturnType<typeof vi.fn>;
  readonly takeRecords: ReturnType<typeof vi.fn<() => IntersectionObserverEntry[]>>;
  /** Observed elements, in order. */
  readonly targets: Element[];
  /** Fire the callback with `entries`; the observer is the second argument. */
  trigger(...entries: Partial<IntersectionObserverEntry>[]): void;
}

/** Install an IntersectionObserver stub; every instance a component creates is returned for test-driven delivery. */
export function installIntersectionObserverMock(): IntersectionObserverMock[] {
  const instances: IntersectionObserverMock[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    readonly root: Element | Document | null;
    readonly rootMargin: string;
    readonly thresholds: readonly number[];
    readonly observe = vi.fn((target: Element) => { this.targets.push(target); });
    readonly unobserve = vi.fn();
    readonly disconnect = vi.fn();
    readonly takeRecords = vi.fn((): IntersectionObserverEntry[] => []);
    readonly targets: Element[] = [];
    constructor(readonly callback: IntersectionObserverCallback, readonly options?: IntersectionObserverInit) {
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? "";
      this.thresholds = Array.isArray(options?.threshold) ? [...options.threshold] : [options?.threshold ?? 0];
      instances.push(this);
    }
    trigger(...entries: Partial<IntersectionObserverEntry>[]) {
      this.callback(entries as IntersectionObserverEntry[], this as unknown as IntersectionObserver);
    }
  });
  return instances;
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

/** A client without retry backoff, so a rejected query settles on the first attempt. */
export function createTestQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

/** Render inside the component's own `QueryClientProvider`; the client comes back for cache seeding and assertions. */
export function renderWithQueryClient(ui: ReactNode, client: QueryClient = createTestQueryClient()) {
  return { client, ...render(ui, { wrapper: queryWrapper(client) }) };
}

export interface NextNavigationMockOptions {
  push?: ReturnType<typeof vi.fn>;
  replace?: ReturnType<typeof vi.fn>;
  /** A fixed pathname or a reader, for suites that move the route between renders. */
  pathname?: string | (() => string);
}

/** `next/navigation` hooks backed by mocks; hoisted `vi.mock` factories import it via `await import("@/test-utils/frontend")`. */
export function createNextNavigationMock(options: NextNavigationMockOptions = {}) {
  const push = options.push ?? vi.fn();
  const replace = options.replace ?? vi.fn();
  const usePathname = typeof options.pathname === "function" ? options.pathname : () => options.pathname ?? "/";
  return { useRouter: () => ({ push, replace }), usePathname, useSearchParams: () => new URLSearchParams() };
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
