// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef, type ImgHTMLAttributes, type RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeStablecoin, makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { makeV9Card } from "@/test/fixtures/safety-score-v9";
import { cleanupFrontendTest, installMatchMediaMock } from "@/test-utils/frontend";

vi.mock("next/image", () => ({
  default: ({ alt, ...props }: ImgHTMLAttributes<HTMLImageElement>) => <img alt={alt} {...props} />,
}));

import { LongformScrollspyNav } from "@/components/longform-scrollspy-nav";
import { MobileStickySummary } from "../mobile-sticky-summary";

const COIN = makeStablecoinMeta({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" });
const COIN_DATA = makeStablecoin({ priceSource: "coingecko" });
const REPORT_CARD = makeV9Card({ id: COIN.id, grade: "B+", score: 79 });

const HEIGHT_VAR = "--pharos-scrollspy-offset";
let viewportWidth = 390;

// Supply real dimensions for the bar only. Measuring a child instead would
// leave the shared offset at zero in jsdom.
function makeObserverHook(height: number) {
  let intersect: (entries: Partial<IntersectionObserverEntry>[]) => void;
  const resize = new Set<() => void>();
  const ioObserve = vi.fn();
  const ioDisconnect = vi.fn();
  const roObserve = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: typeof intersect) { intersect = callback; }
    observe = ioObserve;
    disconnect = ioDisconnect;
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) { resize.add(callback); }
    observe = roObserve;
    disconnect() { resize.delete(this.callback); }
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.matches(".sticky") ? new DOMRect(0, 0, 390, height) : new DOMRect();
  });

  return {
    ioObserve,
    ioDisconnect,
    roObserve,
    resize,
    resizeTo(next: number) {
      height = next;
      act(() => resize.forEach((callback) => callback()));
    },
    fireIntersecting(isIntersecting: boolean) {
      act(() => intersect([{ isIntersecting }]));
    },
  };
}

function Summary({ targetRef }: { targetRef: RefObject<HTMLElement | null> }) {
  return (
    <>
      <section ref={targetRef as RefObject<HTMLElement>} />
      <LongformScrollspyNav
        sections={[{ id: "history", label: "History" }]}
        navAriaLabel="Sections"
        stickyOffsetPx={59}
        summarySlot={
          <MobileStickySummary
            coin={COIN}
            coinData={COIN_DATA}
            pegRef={1}
            logoSrc="/logos/usdc.svg"
            reportCard={REPORT_CARD}
            observeTarget={targetRef}
          />
        }
      />
      <h2 id="history">History</h2>
    </>
  );
}

function renderSummary() {
  const targetRef = createRef<HTMLElement>();
  const view = render(<Summary targetRef={targetRef} />);
  return {
    unmount: view.unmount,
    rerender: () => view.rerender(<Summary targetRef={targetRef} />),
    summary: () => screen.queryByText("USDC"),
    publishedMargin: () => document.documentElement.style.getPropertyValue(HEIGHT_VAR),
  };
}

describe("MobileStickySummary", () => {
  beforeEach(() => {
    viewportWidth = 390;
    document.documentElement.style.scrollPaddingTop = "59px";
    installMatchMediaMock((query) => query === "(max-width: 1023px)" && viewportWidth < 1024);
  });

  afterEach(() => {
    cleanupFrontendTest();
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty(HEIGHT_VAR);
    document.documentElement.style.removeProperty("scroll-padding-top");
    document.documentElement.classList.remove("dark");
  });

  it("stays inactive on desktop viewports without attaching observers", () => {
    viewportWidth = 1024;
    const io = makeObserverHook(57.6);
    const view = renderSummary();

    expect(view.summary()).toBeNull();
    expect(io.ioObserve).not.toHaveBeenCalled();
  });

  it("disconnects the hero observer on desktop and rechecks the hero on return", () => {
    const io = makeObserverHook(48);
    const view = renderSummary();
    io.fireIntersecting(false);
    expect(view.summary()).toBeTruthy();

    viewportWidth = 1024;
    act(() => view.rerender());
    expect(view.summary()).toBeNull();
    expect(io.ioDisconnect).toHaveBeenCalledTimes(1);

    viewportWidth = 1023;
    act(() => view.rerender());
    expect(io.ioObserve).toHaveBeenCalledTimes(2);
    expect(view.summary()).toBeNull();
    io.fireIntersecting(false);
    expect(view.summary()).toBeTruthy();
  });

  it("measures the combined region once and clears its shared scroll margin on unmount", () => {
    const io = makeObserverHook(56);
    const view = renderSummary();
    const sticky = screen.getByRole("navigation").closest(".sticky");
    expect(io.roObserve).toHaveBeenCalledWith(sticky);
    expect(view.publishedMargin()).toBe("72px");
    io.fireIntersecting(false);
    io.resizeTo(112.6);
    expect(view.summary()?.closest(".sticky")).toBe(sticky);
    expect(view.publishedMargin()).toBe("129px");
    expect(document.getElementById("history")?.style.scrollMarginTop).toBe("129px");

    io.fireIntersecting(true);
    io.resizeTo(56);
    expect(view.summary()).toBeNull();
    expect(view.publishedMargin()).toBe("72px");
    view.unmount();
    expect(io.ioDisconnect).toHaveBeenCalledTimes(1);
    expect(io.resize.size).toBe(0);
    expect(view.publishedMargin()).toBe("");
  });

  it.each(["light", "dark"])("opens grade help and dismisses it with Escape past the hero (%s)", (theme) => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    const io = makeObserverHook(113);
    renderSummary();
    io.fireIntersecting(false);
    const [trigger] = screen.getAllByRole("button", { name: "Explain Safety Score" });
    trigger.focus();
    fireEvent.touchStart(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Safety Score" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
