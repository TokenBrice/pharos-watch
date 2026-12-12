// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LongformScrollspyNav } from "@/components/longform-scrollspy-nav";

class ResizeObserverMock {
  static callbacks: ResizeObserverCallback[] = [];
  constructor(callback: ResizeObserverCallback) { ResizeObserverMock.callbacks.push(callback); }
  observe() {}
  disconnect() {}
}

const SECTIONS = [
  { id: "overview", label: "Overview" },
  { id: "pipeline", label: "Pipeline" },
  { id: "reliability", label: "Reliability" },
];
const SECTION_DOCUMENT_TOPS: Record<string, number> = { overview: 100, pipeline: 500, reliability: 1_800 };

function rect({ top = 0, left = 0, width = 100, height = 48 } = {}): DOMRect {
  return { width, height, top, right: left + width, bottom: top + height, left, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

function Harness({ sections = SECTIONS, stickyOffsetPx }: { sections?: Array<{ id: string; label: string }>; stickyOffsetPx?: number }) {
  return (
    <div>
      <LongformScrollspyNav sections={sections} navAriaLabel="Status sections" stickyOffsetPx={stickyOffsetPx} />
      <section id="overview">Overview content</section>
      <section id="pipeline">Pipeline content</section>
      <section id="reliability">Reliability content</section>
    </div>
  );
}

function triggerResize(runTimers = false) {
  act(() => {
    for (const callback of ResizeObserverMock.callbacks) callback([], {} as ResizeObserver);
    if (runTimers) vi.runAllTimers();
  });
}

describe("LongformScrollspyNav", () => {
  const windowScrollToMock = vi.fn();
  const setProp = (target: object, key: string, value: unknown) =>
    Object.defineProperty(target, key, { configurable: true, value, writable: true });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 0; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    ResizeObserverMock.callbacks = [];
    setProp(window, "scrollTo", windowScrollToMock);
    setProp(window, "scrollX", 0);
    setProp(window, "scrollY", 0);
    setProp(window, "innerHeight", 500);
    Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 2_000 });
    setProp(HTMLElement.prototype, "scrollTo", vi.fn());
    setProp(Element.prototype, "scrollIntoView", vi.fn());
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.id in SECTION_DOCUMENT_TOPS) return rect({ top: SECTION_DOCUMENT_TOPS[this.id] - window.scrollY, height: 300 });
      if (this.matches("nav")) return rect({ width: 200 });
      if (this.matches('a[href="#pipeline"]')) return rect({ left: 280, width: 80 });
      if (this.matches("a")) return rect({ left: 20, width: 80 });
      if (this.classList.contains("sticky")) return rect({ height: 48 });
      return rect();
    });
    window.history.replaceState(null, "", window.location.pathname);
    windowScrollToMock.mockClear();
    SECTION_DOCUMENT_TOPS.pipeline = 500;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.history.replaceState(null, "", window.location.pathname);
  });

  it("tracks active section at document top, mid-document, and scroll maximum", () => {
    const { unmount } = render(<Harness stickyOffsetPx={1_000} />);
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("link", { name: "Pipeline" }).getAttribute("aria-current")).toBeNull();
    unmount();

    setProp(window, "scrollY", 600);
    render(<Harness stickyOffsetPx={106} />);
    expect(screen.getByRole("link", { name: "Pipeline" }).getAttribute("aria-current")).toBe("true");

    setProp(window, "scrollY", 1_500);
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(screen.getByRole("link", { name: "Reliability" }).getAttribute("aria-current")).toBe("true");
  });

  it("aligns an initial hash from the explicit sticky offset only once", () => {
    window.history.replaceState(null, "", "#pipeline");
    const { rerender } = render(<Harness stickyOffsetPx={106} />);
    act(() => { vi.runAllTimers(); });

    expect(windowScrollToMock).toHaveBeenLastCalledWith({ top: 330, behavior: "instant" });
    const calls = windowScrollToMock.mock.calls.length;
    expect(document.getElementById("pipeline")?.style.scrollMarginTop).toBe("170px");

    rerender(<Harness sections={[SECTIONS[1], SECTIONS[0], SECTIONS[2]]} stickyOffsetPx={106} />);
    act(() => { vi.runAllTimers(); });
    expect(windowScrollToMock).toHaveBeenCalledTimes(calls);
  });

  it("keeps the initial hash through optional-zone changes before and after the first frame", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => window.setTimeout(() => cb(0), 16));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
    window.history.replaceState(null, "", "#pipeline");
    const { rerender } = render(<Harness stickyOffsetPx={106} />);
    rerender(<Harness sections={SECTIONS.slice(1)} stickyOffsetPx={106} />);
    act(() => { vi.advanceTimersByTime(16); });
    expect(windowScrollToMock).toHaveBeenLastCalledWith({ top: 330, behavior: "instant" });
    rerender(<Harness stickyOffsetPx={106} />);
    act(() => { vi.advanceTimersByTime(8_000); });
    SECTION_DOCUMENT_TOPS.pipeline = 2_394;
    triggerResize();
    act(() => { vi.advanceTimersByTime(16); });
    expect(windowScrollToMock).toHaveBeenLastCalledWith({ top: 2_224, behavior: "instant" });

    const count = windowScrollToMock.mock.calls.length;
    fireEvent.wheel(window);
    rerender(<Harness sections={SECTIONS.slice(1)} stickyOffsetPx={106} />);
    SECTION_DOCUMENT_TOPS.pipeline = 3_000;
    triggerResize(true);
    expect(windowScrollToMock).toHaveBeenCalledTimes(count);
  });

  it("does not realign non-hash visits when deferred content expands", () => {
    render(<Harness stickyOffsetPx={106} />);
    triggerResize(true);
    expect(windowScrollToMock).not.toHaveBeenCalled();
  });

  it("ignores a malformed initial fragment and keeps navigation usable", () => {
    window.history.replaceState(null, "", "#bad%");
    expect(() => render(<Harness stickyOffsetPx={106} />)).not.toThrow();
    expect(windowScrollToMock).not.toHaveBeenCalled();

    const target = document.getElementById("pipeline")!;
    const focus = vi.spyOn(target, "focus");
    fireEvent.click(screen.getByRole("link", { name: "Pipeline" }));
    act(() => { vi.runAllTimers(); });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(target);
    expect(screen.getByRole("link", { name: "Pipeline" }).getAttribute("aria-current")).toBe("true");
    expect(windowScrollToMock).toHaveBeenCalledWith({ top: 330, behavior: "instant" });
  });

  it("shares jumps with an earlier menu and focuses the visible rail heading", () => {
    const jumpRef = { current: null as ((id: string) => void) | null };
    render(<>
      <LongformScrollspyNav sections={SECTIONS} navAriaLabel="Sections" jumpRef={jumpRef} />
      <h2 id="overview">Overview</h2>
      <section id="contracts" hidden />
      <section data-anchor-twin="contracts"><h2>Contracts</h2></section>
    </>);
    act(() => jumpRef.current?.("contracts"));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Contracts" }));
    expect(window.location.hash).toBe("#contracts");
  });

  it("renders flanking rules in pill-tabs emphasis mode", () => {
    const { container } = render(<LongformScrollspyNav sections={SECTIONS} navAriaLabel="Dossier sections" emphasis="pill-tabs" />);
    expect(screen.getByRole("navigation", { name: "Dossier sections" })).toBeTruthy();
    expect(container.querySelectorAll(".pharos-pill-tabs-rule")).toHaveLength(2);
  });
});
