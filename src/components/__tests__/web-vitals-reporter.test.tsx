// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { pathnameMock, reportCallbacks } = vi.hoisted(() => ({
  pathnameMock: vi.fn(),
  reportCallbacks: [] as Array<(metric: unknown) => void>,
}));

vi.mock("next/navigation", () => ({
  usePathname: pathnameMock,
}));

vi.mock("next/web-vitals", () => ({
  useReportWebVitals: (cb: (metric: unknown) => void) => {
    reportCallbacks.push(cb);
  },
}));

import { WebVitalsReporter } from "@/components/web-vitals-reporter";

afterEach(() => {
  delete window.gtag;
  delete window.dataLayer;
  pathnameMock.mockReset();
  reportCallbacks.length = 0;
  window.history.replaceState(null, "", "/");
});

describe("WebVitalsReporter", () => {

  it("blocks a previously registered callback after navigating from a public page to ops", () => {
    pathnameMock.mockReturnValue("/");
    window.gtag = vi.fn();
    const view = render(<WebVitalsReporter />);
    const callback = reportCallbacks[0];

    window.history.replaceState(null, "", "/admin/crons/");
    callback({ name: "LCP", value: 1234, id: "before-router-update" });
    pathnameMock.mockReturnValue("/admin/crons/");
    view.rerender(<WebVitalsReporter />);
    expect(reportCallbacks[1]).toBe(callback);
    callback({ name: "LCP", value: 1234, id: "after-router-update" });

    expect(window.gtag).not.toHaveBeenCalled();
  });

  it("attributes late document and soft vitals to their measured routes and BFCache vitals to the restore", () => {
    const origin = window.location.origin;
    window.history.replaceState(null, "", "/?private=landing#hash");
    pathnameMock.mockReturnValue("/");
    const gtag = vi.fn();
    window.gtag = gtag;
    const view = render(<WebVitalsReporter />);
    const report = reportCallbacks[0];
    window.history.replaceState(null, "", "/safety-scores/?private=soft#hash");
    pathnameMock.mockReturnValue("/safety-scores/");
    view.rerender(<WebVitalsReporter />);
    report({ name: "CLS", value: 0.05, id: "cls" });
    report({ name: "INP", value: 123, id: "inp", navigationType: "navigate", rating: "good" });
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    window.history.replaceState(null, "", "/yield/");
    report({ name: "LCP", value: 1234, id: "soft", navigationType: "soft-navigation",
      navigationURL: `${origin}/safety-scores/?private=measured#hash` });
    report({ name: "CLS", value: 0.01, id: "restore", navigationType: "back-forward-cache",
      navigationURL: `${origin}/` });
    report({ name: "INP", value: 45, id: "private", navigationType: "soft-navigation",
      navigationURL: `${origin}/admin/crons/` });

    expect(reportCallbacks[1]).toBe(report);
    expect(gtag.mock.calls.map(([, , event]) => [event.id, event.page_location, event.rating])).toEqual([
      ["cls", `${origin}/`, "unknown"], ["inp", `${origin}/`, "good"],
      ["soft", `${origin}/safety-scores/`, "unknown"], ["restore", `${origin}/safety-scores/`, "unknown"],
    ]);
  });

  it("names the region behind the worst layout shift from a closed vocabulary", () => {
    pathnameMock.mockReturnValue("/");
    const gtag = vi.fn();
    window.gtag = gtag;
    render(<WebVitalsReporter />);
    document.body.insertAdjacentHTML("beforeend",
      '<main><section id="usdc-circle"><p>Coin</p></section><div data-slot="card"><b>Big</b></div></main>');
    const source = (selector: string, height: number) => ({
      node: document.querySelector(selector)!.firstChild, previousRect: new DOMRect(0, 0, 10, height), currentRect: new DOMRect(),
    });
    const report = (id: string, entries?: unknown[]) => reportCallbacks[0]({ name: "CLS", value: 0.3, id, entries });
    report("worst", [{ value: 0.01, sources: [source("p", 900)] }, { value: 0.3, sources: [source("p", 5), source("b", 50)] }]);
    report("section", [{ value: 0.3, sources: [source("p", 5)] }]);
    report("detached", [{ value: 0.3, sources: [{ ...source("p", 5), node: null }] }]);
    report("none");
    reportCallbacks[0]({ name: "LCP", value: 1, id: "lcp" });
    document.querySelector("main")!.remove();

    expect(gtag.mock.calls.map(([, , event]) => event.cls_target)).toEqual(["card", "section", "detached", "unknown", undefined]);
  });

  it("does not send Web Vitals from the embedded Telegram Mini App", () => {
    window.history.replaceState(null, "", "/pharoswatchbot/app/");
    pathnameMock.mockReturnValue("/pharoswatchbot/app/");
    const gtag = vi.fn();
    window.gtag = gtag;

    render(<WebVitalsReporter />);
    reportCallbacks[0]({ name: "LCP", value: 1234.5, id: "v4-mini-app" });

    expect(gtag).not.toHaveBeenCalled();
  });

});
