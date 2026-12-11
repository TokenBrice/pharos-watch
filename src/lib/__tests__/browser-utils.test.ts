// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleIdle } from "@/lib/browser-utils";
import {
  parseBooleanSearchParam,
  parseBoundedNumberSearchParam,
  parseEnumSearchParam,
} from "../url-storage-codecs";
import { readJsonStorageValue, writeJsonStorageValue } from "../browser-storage";
import { stripQueryVerificationTokenFromUrl } from "../api-key-verification-url";
import { alignAnchorAfterHydration, revealAnchorId, revealDeferredSectionsThroughAnchor } from "@/lib/anchor-reveal";



describe("scheduleIdle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("cancelIdleCallback", undefined);
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(0), 16)));
    vi.stubGlobal("cancelAnimationFrame", vi.fn((handle: number) => window.clearTimeout(handle)));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("uses the idle timeout as a deadline, not a fixed delay, when rIC exists", () => {
    const requestIdleCallback = vi.fn((_callback: IdleRequestCallback, _options?: IdleRequestOptions) => 7);
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal("requestIdleCallback", requestIdleCallback);
    vi.stubGlobal("cancelIdleCallback", cancelIdleCallback);
    const callback = vi.fn();

    const cancel = scheduleIdle(callback, { timeoutMs: 2_500, fallbackDelayMs: 150 });
    expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 2_500 });
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    requestIdleCallback.mock.calls[0]![0]({ didTimeout: false, timeRemaining: () => 50 });
    expect(callback).toHaveBeenCalledOnce();
    cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(7);
  });

  it("activates after two paints and the short fallback delay without rIC", () => {
    const callback = vi.fn();
    scheduleIdle(callback, { timeoutMs: 2_500, fallbackDelayMs: 150 });
    vi.advanceTimersByTime(181);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(2_500);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("keeps a separately requested long analytics fallback delay", () => {
    const callback = vi.fn();
    scheduleIdle(callback, { timeoutMs: 2_000, fallbackDelayMs: 2_000 });
    vi.advanceTimersByTime(2_031);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledOnce();
  });

  it.each([0, 16, 40])("cancels before either paint or the fallback timer (%i ms)", (elapsed) => {
    const callback = vi.fn();
    const cancel = scheduleIdle(callback, { timeoutMs: 2_500, fallbackDelayMs: 150 });
    vi.advanceTimersByTime(elapsed);
    cancel();
    if (elapsed >= 32) expect(window.cancelAnimationFrame).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3_000);
    expect(callback).not.toHaveBeenCalled();
  });

  it("does not cancel consumed handles after the callback has run", () => {
    const callback = vi.fn();
    const cancel = scheduleIdle(callback, { timeoutMs: 2_500, fallbackDelayMs: 150 });
    vi.advanceTimersByTime(182);
    cancel();
    expect(callback).toHaveBeenCalledOnce();
    expect(window.cancelAnimationFrame).not.toHaveBeenCalled();
  });

  it("retains the matching frame cancellation API if browser globals change", () => {
    const cancelFrame = window.cancelAnimationFrame;
    const cancel = scheduleIdle(vi.fn(), { timeoutMs: 2_500, fallbackDelayMs: 150 });
    const replacementCancelFrame = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", replacementCancelFrame);
    cancel();
    expect(cancelFrame).toHaveBeenCalledOnce();
    expect(replacementCancelFrame).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3_000);
  });
});

describe("URL search codecs", () => {
  it.each([
    { query: "?grade=a", normalize: (value: string) => value.toUpperCase(), expected: "A" },
    { query: "?grade=c", normalize: undefined, expected: null },
  ])("parses enum $query with its normalization policy", ({ query, normalize, expected }) => {
    const result = parseEnumSearchParam(query, "grade", ["A", "B"] as const, { normalize });
    if (expected === null) expect(result).toBeNull();
    else expect(result).toBe(expected);
  });

  it.each([
    { query: "?limit=10", options: { min: 1, max: 20, integer: true }, expected: 10 },
    { query: "?limit=21", options: { min: 1, max: 20, fallback: 5 }, expected: 5 },
  ])("parses bounded numeric $query", ({ query, options, expected }) => {
    expect(parseBoundedNumberSearchParam(query, "limit", options)).toBe(expected);
  });

  it.each([
    { query: "?dryRun=1", fallback: undefined, expected: true },
    { query: "?dryRun=nope", fallback: false, expected: false },
  ])("parses boolean $query", ({ query, fallback, expected }) => {
    expect(parseBooleanSearchParam(query, "dryRun", fallback)).toBe(expected);
  });

});

describe("JSON storage codecs", () => {
  it("reads and writes JSON storage values with safe fallback", () => {
    writeJsonStorageValue(window.localStorage, "codec-test", [{ id: "ok" }]);

    expect(readJsonStorageValue(
      window.localStorage,
      "codec-test",
      (value) => Array.isArray(value) ? value.length : null,
      0,
    )).toBe(1);

    window.localStorage.setItem("codec-test", "{");
    expect(readJsonStorageValue(window.localStorage, "codec-test", () => 1, 0)).toBe(0);
  });
});

let originalUrl: string;
let originalState: unknown;

describe("API-key verification URL handling", () => {
  beforeEach(() => {
    originalUrl = window.location.href;
    originalState = window.history.state;
    window.history.replaceState(null, "", "/api/");
  });

  afterEach(() => {
    window.history.replaceState(originalState, "", originalUrl);
  });

  it("removes legacy query tokens while preserving attribution and the hash", () => {
    window.history.replaceState(null, "", "/api/?verify=secret&utm_source=email#section");

    stripQueryVerificationTokenFromUrl();

    expect(window.location.pathname).toBe("/api/");
    expect(window.location.search).toBe("?utm_source=email");
    expect(window.location.hash).toBe("#section");
  });

  it("removes every verify query parameter while preserving an unrelated fragment", () => {
    window.history.replaceState(null, "", "/api/?verify=first&verify=second&utm_source=email#section");

    stripQueryVerificationTokenFromUrl();

    expect(window.location.search).toBe("?utm_source=email");
    expect(window.location.hash).toBe("#section");
  });
});

/** jsdom has no layout: every `offsetParent` is null unless a test says otherwise. */
function markDisplayed(element: Element | null) {
  Object.defineProperty(element, "offsetParent", { configurable: true, value: document.body });
}

describe("revealAnchorId", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("lands on the visible rail twin when the in-flow owner is display-hidden", () => {
    document.body.innerHTML =
      '<div class="xl:hidden"><section id="collateralization">In flow</section></div>' +
      '<aside><section data-anchor-twin="collateralization">Rail</section></aside>';
    expect(revealAnchorId("collateralization")?.textContent).toBe("Rail");
  });

  it("unfolds a folded evidence module and its disclosures around a nested target", () => {
    document.body.innerHTML =
      '<section data-evidence-module="tile" data-expanded="false">' +
      '<details><summary>Notes</summary><p id="mint-review-notes">Notes</p></details></section>';
    const root = document.querySelector("[data-evidence-module]")!;
    const expanded = vi.fn();
    root.addEventListener("pharos:evidence-module-expand", expanded);
    markDisplayed(document.getElementById("mint-review-notes"));

    expect(revealAnchorId("mint-review-notes")?.id).toBe("mint-review-notes");
    expect(root.getAttribute("data-expanded")).toBe("true");
    expect(expanded).toHaveBeenCalledTimes(1);
    expect(document.querySelector("details")?.open).toBe(true);
  });
});

describe("revealDeferredSectionsThroughAnchor", () => {
  afterEach(() => { document.body.innerHTML = ""; });

  it("mounts preceding islands and all target-zone islands, not later zones or other roots", () => {
    document.body.innerHTML = '<main id="dossier">' +
      '<h2 id="liquidity">Market</h2><div data-lazy-section id="market-chart"></div>' +
      '<h2 id="activity">Activity</h2><div data-lazy-section id="yield"></div>' +
      '<h2 id="history">History</h2><div data-lazy-section id="history-tabs"></div>' +
      '<h2 id="explore">Explore</h2><div data-lazy-section id="peer-links"></div>' +
      '</main><div data-lazy-section id="unrelated"></div>';
    const mounts = new Set<string>();
    document.querySelectorAll("[data-lazy-section]").forEach((node) => {
      node.addEventListener("pharos:lazy-section-reveal", () => mounts.add(node.id));
    });
    revealDeferredSectionsThroughAnchor("history", ["liquidity", "activity", "history", "explore"], document.getElementById("dossier"));
    expect([...mounts]).toEqual(["market-chart", "yield", "history-tabs"]);
    mounts.clear();
    revealDeferredSectionsThroughAnchor("missing", ["history"], document.getElementById("dossier"));
    expect(mounts.size).toBe(0);
  });
});

describe("alignAnchorAfterHydration", () => {
  const scroll = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    window.history.replaceState(null, "", "#depeg-history");
    document.body.innerHTML = '<details><summary>History</summary><section id="depeg-history">Incidents</section></details>';
    scroll.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", window.location.pathname);
  });

  it("reveals and scrolls the initial nested target, then realigns during lazy layout changes", () => {
    const cleanup = alignAnchorAfterHydration("depeg-history");
    vi.runAllTimers();
    expect(document.querySelector("details")?.open).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(5);
    expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
    cleanup();
  });

  it.each(["wheel", "touchstart", "pointerdown", "keydown", "hashchange"])("cancels pending corrections on %s", (event) => {
    const cleanup = alignAnchorAfterHydration("depeg-history");
    vi.advanceTimersByTime(1);
    const calls = scroll.mock.calls.length;
    window.dispatchEvent(new Event(event));
    vi.runAllTimers();
    expect(scroll).toHaveBeenCalledTimes(calls);
    cleanup();
  });
});
