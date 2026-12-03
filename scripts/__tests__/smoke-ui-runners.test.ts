import { describe, expect, it, vi, afterEach } from "vitest";
import { JSDOM } from "jsdom";
import { chunkOverflowRoutes, getOverflowWorkerCount, runSmokeRun, HOMEPAGE_RECENT_EVENTS_SMOKE_PATH } from "../maintenance/smoke-ui.mjs";
import {
  getTouchScanOutcome,
  ROUTE_CAPTURE_FN,
  assertRouteSummary,
  DEFAULT_MOBILE_UI_ROUTES,
  DEFAULT_TABLET_VIEWPORT,
  getMobileWorkerCount,
  getTableScanOutcome,
  parseArgs,
  parseThemeList,
  attachRuntimeMessageListeners,
  captureRoute,
  classifyRuntimeMessage,
  exerciseProfileFeedbackDialog,
  getConsoleScanOutcome,
  isProfileFeedbackInteractionRoute,
} from "../maintenance/smoke-mobile-ui.mjs";
import { withEnv, withTempRepo } from "./helpers/test-state";
import { assertOgImageResult, assertOgRedirectResult, isRetryableStatus, OG_REDIRECT_SMOKE_PATH } from "../maintenance/smoke-api.mjs";
import {
  assertNonceProtectedHtml,
  shouldSkipCanaryOpsUiProxyAssertion,
  shouldRetryDirectOpsJson,
  shouldSkipOpsUiProxyAssertion,
  shouldRetryOpsUiProxyStatus,
} from "../maintenance/smoke-ops.mjs";
import { fetchTopYieldIds, verifyBrowserPass, verifyDocument } from "../maintenance/smoke-pages-assets.mjs";
import {
  findFrameworkErrorMarker,
  getTopYieldRankingIds,
  getUnsafeHtmlCacheDirectives,
  classifyFirstPartyAsset,
  hasExpectedAssetMime,
  isFatalRuntimeMessage,
  isExpectedYieldDeepRouteUrl,
} from "../lib/pages-asset-smoke.mjs";
import { jsonResponse } from "./smoke-ops.test-support";
import { withRedirectFixture } from "./smoke-route-identity.test-support";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import {
  isDirectRun,
  resolveStaticExportPort,
  retrySmokeOperation,
  waitForStaticExportServer,
} from "../lib/smoke-runtime.mjs";
import { checkApiImageCrawl, checkSitemapCrawl, checkSitemapUrls } from "../ci/check-seo-live-smoke.mjs";

function makeFixture(html: string, { stubGeometry = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: "https://example.com" });
  const win = dom.window;

  // The homepage capture calls these only on its unrevealed-table path; keep
  // them inert so the empty-table control exercises the loop without jsdom's
  // "not implemented" navigation stubs.
  win.scrollTo = () => undefined;
  win.setTimeout = ((handler: () => void) => {
    handler();
    return 0;
  }) as typeof win.setTimeout;

  if (stubGeometry) {
    // jsdom reports zero-size rects and empty computed styles; give the table
    // scan real geometry so visibility/overlap/intersection checks are meaningful.
    win.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
      const raw = this.getAttribute("data-rect");
      if (!raw) {
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
      }
      const [left, top, right, bottom] = raw.split(",").map(Number);
      return {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
      } as DOMRect;
    };
    win.getComputedStyle = (el?: Element) =>
      ({
        display: el?.getAttribute("data-display") ?? "block",
        visibility: "visible",
        opacity: "1",
        position: el?.getAttribute("data-position") ?? "static",
        overflow: el?.getAttribute("data-overflow") ?? "visible",
        overflowX: el?.getAttribute("data-overflow-x") ?? "visible",
        textOverflow: el?.getAttribute("data-text-overflow") ?? "clip",
        tableLayout: el?.getAttribute("data-table-layout") ?? "auto",
        marginLeft: "0px",
        marginRight: "0px",
      }) as CSSStyleDeclaration;
  }

  const page = {
    // The homepage runner passes its capture callback and an argument object;
    // the callback reads document/window/fetch/setTimeout from that object's
    // `deps` field, so it can run from Node against the jsdom fixture.
    async evaluate<T, R>(fn: (arg: T) => R, arg: T): Promise<R> {
      return fn(arg);
    },
    async goto() {
      return null;
    },
    async waitForTimeout() {
      return null;
    },
    async setViewportSize() {
      return null;
    },
  };

  return { dom, page, win };
}

const HOME_CONFIG = {
  baseUrl: "https://example.com",
  expectedGaId: null,
  mobileHeight: 844,
  mobileWidth: 390,
  overflowRetryExtraWaitMs: 2000,
  overflowSampleIntervalMs: 350,
  overflowSettleSamples: 4,
  overflowWaitMs: 2000,
  routes: [],
  skipOverflow: false,
  styleReadyTimeoutMs: 4000,
  uiRetryCount: 0,
  uiRetryDelayMs: 0,
  waitTimeoutMs: 40,
};

const ROW_HTML = `<table><tbody><tr><td>USDT Tether</td></tr></tbody></table>`;

function homepageDeps(win: Window) {
  return { document: win.document, window: win, fetch: win.fetch, setTimeout: win.setTimeout };
}

function makeEventsFetch(win: Window, body: string) {
  const requestedUrls: string[] = [];
  win.fetch = (async (input: RequestInfo | URL) => {
    requestedUrls.push(String(input));
    return {
      ok: true,
      status: 200,
      async text() {
        return body;
      },
    };
  }) as unknown as typeof fetch;
  return requestedUrls;
}

describe("smoke-ui homepage runner", () => {
  it("captures a valid recent-events payload with count and ok state", async () => {
    const { dom, page, win } = makeFixture(ROW_HTML);
    const requestedUrls = makeEventsFetch(win, JSON.stringify({ events: [{ id: "a" }, { id: "b" }] }));

    const result = await runSmokeRun(page as never, HOME_CONFIG as never, homepageDeps(win) as never);

    expect(requestedUrls).toEqual([HOMEPAGE_RECENT_EVENTS_SMOKE_PATH]);
    expect(result.homepage?.timedOut).toBe(false);
    expect(result.homepage?.rows).toBe(1);
    expect(result.homepage?.recentEvents).toMatchObject({
      ok: true,
      status: 200,
      count: 2,
      error: null,
    });
    dom.window.close();
  });

  it("reports invalid JSON as a failed events contract", async () => {
    const { dom, page, win } = makeFixture(ROW_HTML);
    makeEventsFetch(win, "not-json{");

    const result = await runSmokeRun(page as never, HOME_CONFIG as never, homepageDeps(win) as never);

    expect(result.homepage?.recentEvents).toMatchObject({
      ok: false,
      status: 200,
      count: null,
      error: "invalid JSON",
    });
    dom.window.close();
  });

  it("reports a payload missing the events array as a failed contract", async () => {
    const { dom, page, win } = makeFixture(ROW_HTML);
    makeEventsFetch(win, JSON.stringify({ other: true }));

    const result = await runSmokeRun(page as never, HOME_CONFIG as never, homepageDeps(win) as never);

    expect(result.homepage?.recentEvents).toMatchObject({
      ok: false,
      status: 200,
      count: null,
      error: "missing events[]",
    });
    dom.window.close();
  });

  it("waits for a real row instead of reporting one that never appears", async () => {
    const { dom, page, win } = makeFixture(`<table><tbody></tbody></table>`);
    makeEventsFetch(win, JSON.stringify({ events: [] }));

    const result = await runSmokeRun(page as never, HOME_CONFIG as never, homepageDeps(win) as never);

    expect(result.homepage?.timedOut).toBe(true);
    expect(result.homepage?.rows).toBe(0);
    dom.window.close();
  });
});

describe("smoke-mobile-ui table scan", () => {
  const SKELETON_ROW = `<tr data-slot="skeleton"><td data-rect="0,0,100,20"></td></tr>`;

  const overlappingTable = (bodyRows: string) => `
    <div class="sr-only">
      <table data-rect="0,0,500,120">
        <thead>
          <tr><th data-rect="0,0,90,20">Hidden A</th><th data-rect="80,0,170,20">Hidden B</th><th data-rect="160,0,250,20">Hidden C</th></tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
    <table id="visible" data-rect="0,0,500,120">
      <thead>
        <tr><th data-rect="0,0,90,20">Market cap</th><th data-rect="80,0,170,20">Peg</th><th data-rect="160,0,250,20">Reserves</th></tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>`;

  const runTableScan = (win: Window) =>
    ROUTE_CAPTURE_FN({
      scanTableGeometry: true,
      scanTouchTargets: false,
      touchHardFloorPx: 24,
      touchTargetPx: 44,
      deps: { document: win.document, window: win, getComputedStyle: win.getComputedStyle },
    });

  it("treats a skeleton-only table as unmeasurable and skips it", async () => {
    const { dom, win } = makeFixture(overlappingTable(SKELETON_ROW), { stubGeometry: true });
    win.innerWidth = 390;

    const summary = await runTableScan(win);

    expect(summary.tableScan.checked).toBe(0);
    expect(summary.tableScan.issues).toEqual([]);
    dom.window.close();
  });

  it("detects overlapping headers once real rows replace the skeleton, excluding sr-only tables", async () => {
    const { dom, win } = makeFixture(overlappingTable(SKELETON_ROW), { stubGeometry: true });
    win.innerWidth = 390;

    // Replace the skeleton-only tbody of both tables with a real data row: the
    // visible table becomes measurable while the sr-only wrapper stays excluded.
    for (const tbody of Array.from(win.document.querySelectorAll("tbody"))) {
      tbody.innerHTML = `<tr data-rect="0,20,500,40"><td data-rect="0,20,90,40">USDT</td><td data-rect="80,20,170,40">1.00</td><td data-rect="160,20,250,40">over</td></tr>`;
    }

    const summary = await runTableScan(win);

    expect(summary.tableScan.checked).toBe(1);
    expect(summary.tableScan.issues).toHaveLength(1);
    expect(summary.tableScan.issues[0].kind).toBe("header-overlap");
    expect(summary.tableScan.issues[0].selector).toContain("visible");
    dom.window.close();
  });

  it("catches wide fixed-table cell overflow and hard clipping without ellipsis, while allowing ellipsis", async () => {
    const html = `
      <table id="fixed-visible" class="table-fixed" data-table-layout="fixed" data-rect="0,0,500,80">
        <thead>
          <tr><th data-rect="0,0,120,20">Coin</th><th data-rect="120,0,260,20">Peg</th><th data-rect="260,0,400,20">MCap</th></tr>
        </thead>
        <tbody>
          <tr data-rect="0,20,500,40">
            <td data-rect="0,20,120,40">XAUT</td>
            <td id="wide-overflow" data-rect="120,20,260,40">Reference mark stale</td>
            <td data-rect="260,20,400,40">$2.66B</td>
          </tr>
        </tbody>
      </table>
      <table id="fixed-clip" class="table-fixed" data-table-layout="fixed" data-rect="0,100,500,180">
        <thead>
          <tr><th data-rect="0,100,120,120">Coin</th><th data-rect="120,100,260,120">Peg</th><th data-rect="260,100,400,120">MCap</th></tr>
        </thead>
        <tbody>
          <tr data-rect="0,120,500,140">
            <td data-rect="0,120,120,140">XAUT</td>
            <td id="clipped-no-ellipsis" data-overflow-x="hidden" data-text-overflow="clip" data-rect="120,120,260,140">Reference mark stale</td>
            <td data-rect="260,120,400,140">$2.66B</td>
          </tr>
        </tbody>
      </table>
      <table id="fixed-ellipsis" class="table-fixed" data-table-layout="fixed" data-rect="0,200,500,280">
        <thead>
          <tr><th data-rect="0,200,120,220">Coin</th><th data-rect="120,200,260,220">Peg</th><th data-rect="260,200,400,220">MCap</th></tr>
        </thead>
        <tbody>
          <tr data-rect="0,220,500,240">
            <td data-rect="0,220,120,240">XAUT</td>
            <td id="clipped-ellipsis" data-overflow-x="hidden" data-text-overflow="ellipsis" data-rect="120,220,260,240">Reference mark stale</td>
            <td data-rect="260,220,400,240">$2.66B</td>
          </tr>
        </tbody>
      </table>
      <table id="child-spill" data-rect="0,300,500,380">
        <thead>
          <tr><th data-rect="0,300,120,320">Coin</th><th data-rect="120,300,260,320">Peg</th><th data-rect="260,300,400,320">MCap</th></tr>
        </thead>
        <tbody>
          <tr data-rect="0,320,500,340">
            <td data-rect="0,320,120,340">XAUT</td>
            <td data-rect="120,320,260,340"><span data-rect="120,320,290,340">Reference mark stale</span></td>
            <td data-rect="260,320,400,340">$2.66B</td>
          </tr>
        </tbody>
      </table>`;
    const { dom, win } = makeFixture(html, { stubGeometry: true });
    win.innerWidth = 500;
    for (const id of ["wide-overflow", "clipped-no-ellipsis", "clipped-ellipsis"]) {
      const cell = win.document.getElementById(id)!;
      Object.defineProperty(cell, "clientWidth", { configurable: true, value: 140 });
      Object.defineProperty(cell, "scrollWidth", { configurable: true, value: 165 });
    }

    const summary = await runTableScan(win);
    expect(summary.tableScan.checked).toBe(4);
    expect(summary.tableScan.issues.map((issue: { kind: string; selector: string }) => [issue.kind, issue.selector])).toEqual([
      ["body-cell-text-overflow", "table#fixed-visible"],
      ["body-cell-text-overflow", "table#fixed-clip"],
      ["body-cell-text-overflow", "table#child-spill"],
    ]);
    dom.window.close();
  });

  it("enforces strict touch targets on buttons missing h-11 while respecting explicit allowlists", async () => {
    const html = `
      <button id="small-btn" class="px-2 py-1" data-rect="0,0,64,32">Filter</button>
      <div id="role-btn" role="button" tabindex="0" data-rect="0,40,64,72">Tab</div>
      <button id="allowed-btn" data-mobile-smoke-allow-small-target data-rect="0,80,32,112">Info</button>
    `;
    const { dom, win } = makeFixture(html, { stubGeometry: true });
    win.innerWidth = 390;

    const summary = await ROUTE_CAPTURE_FN({
      scanTableGeometry: false,
      scanTouchTargets: true,
      touchHardFloorPx: 24,
      touchTargetPx: 44,
      deps: { document: win.document, window: win, getComputedStyle: win.getComputedStyle },
    });

    expect(summary.touchScan.allowedSmallTargets).toBe(1);
    expect(summary.touchScan.violations).toHaveLength(2);
    expect(summary.touchScan.violations.every((entry: { strictRequired: boolean }) => entry.strictRequired === true)).toBe(true);
    expect(getTouchScanOutcome(summary.touchScan, { strictTouchTargets: true }).failCount).toBe(2);
    dom.window.close();
  });

  it("flags wide tables clipped by an overflow-x clip/hidden ancestor when no horizontal scroll viewport intervenes", async () => {
    const tableMarkup = (id: string, width: number, top: number) => `
      <table id="${id}" data-rect="0,${top},${width},${top + 80}">
        <thead>
          <tr><th data-rect="0,${top},120,${top + 20}">Coin</th><th data-rect="120,${top},240,${top + 20}">Peg</th><th data-rect="240,${top},360,${top + 20}">MCap</th></tr>
        </thead>
        <tbody>
          <tr data-rect="0,${top + 20},${width},${top + 40}">
            <td data-rect="0,${top + 20},120,${top + 40}">USDC</td>
            <td data-rect="120,${top + 20},240,${top + 40}">$1.00</td>
            <td data-rect="240,${top + 20},360,${top + 40}">$60B</td>
          </tr>
        </tbody>
      </table>`;
    const html = `
      <div id="clip-shell" data-overflow-x="clip" data-rect="0,0,1000,120">
        <div data-overflow-x="visible" data-rect="0,0,1000,120">${tableMarkup("clipped-wide", 1180, 0)}</div>
      </div>
      <div id="scroll-shell" data-overflow-x="clip" data-rect="0,150,1000,270">
        <div id="scroll-viewport" data-overflow-x="auto" data-rect="0,150,1000,270">${tableMarkup("scrolled-wide", 1180, 150)}</div>
      </div>
      <div id="fit-shell" data-overflow-x="hidden" data-rect="0,300,1000,420">
        <div data-overflow-x="visible" data-rect="0,300,1000,420">${tableMarkup("fits-clip", 960, 300)}</div>
      </div>`;
    const { dom, win } = makeFixture(html, { stubGeometry: true });
    win.innerWidth = 1024;
    for (const id of ["clip-shell", "scroll-shell", "scroll-viewport", "fit-shell"]) {
      Object.defineProperty(win.document.getElementById(id)!, "clientWidth", { configurable: true, value: 1000 });
    }
    Object.defineProperty(win.document.getElementById("scroll-viewport")!, "scrollWidth", { configurable: true, value: 1180 });
    Object.defineProperty(win.document.getElementById("clipped-wide")!, "scrollWidth", { configurable: true, value: 1180 });
    Object.defineProperty(win.document.getElementById("scrolled-wide")!, "scrollWidth", { configurable: true, value: 1180 });
    Object.defineProperty(win.document.getElementById("fits-clip")!, "scrollWidth", { configurable: true, value: 960 });

    const summary = await runTableScan(win);
    expect(summary.tableScan.checked).toBe(3);
    expect(summary.tableScan.issues.map((issue: { kind: string; selector: string }) => [issue.kind, issue.selector])).toEqual([
      ["table-clipped-by-ancestor", "table#clipped-wide"],
    ]);
    dom.window.close();
  });
});

describe("getOverflowWorkerCount", () => {
  it("allows env overrides while capping workers to six and route count", () => {
    withEnv("SMOKE_UI_OVERFLOW_WORKERS", "8", () => {
      expect(getOverflowWorkerCount("local", 11)).toBe(6);
      expect(getOverflowWorkerCount("local", 2)).toBe(2);
    });
  });
});

describe("chunkOverflowRoutes", () => {
  it("returns no chunks for empty input or disabled workers", () => {
    expect(chunkOverflowRoutes([], 2)).toEqual([]);
    expect(chunkOverflowRoutes(["/"], 0)).toEqual([]);
  });
});

describe("smoke-api retry policy", () => {
  it.each([
    [403, true], [408, true], [429, true], [500, true], [401, false], [404, false],
  ] as const)("outwaits WAF blocks without retrying normal client errors: %s", (status, expected) => {
    expect(isRetryableStatus(status)).toBe(expected);
  });
});
describe("smoke-api og image assertion", () => {
  const path = "/api/og/v2/scorecard/usdt-tether";
  it.each([
    { label: "healthy PNG", status: 200, contentType: "image/png", renderErrorClass: null, bytes: 84_211, result: "82kb png", error: null },
    { label: "503 render error", status: 503, contentType: "text/plain", renderErrorClass: "Error", bytes: 26, result: null, error: "returned 503 (x-render-error-class: Error)" },
    { label: "non-PNG type", status: 200, contentType: "text/html", renderErrorClass: null, bytes: 84_211, result: null, error: 'content-type "text/html"' },
    { label: "tiny payload", status: 200, contentType: "image/png", renderErrorClass: null, bytes: 312, result: null, error: "suspiciously small image (312b)" },
  ])("validates $label", ({ status, contentType, renderErrorClass, bytes, result, error }) => {
    if (error === null) {
      expect(assertOgImageResult(path, { status, contentType, renderErrorClass, bytes })).toBe(result);
    } else {
      expect(() => assertOgImageResult(path, { status, contentType, renderErrorClass, bytes })).toThrow(error);
    }
  });

  it("requires a retired family to 301 to an absolute evergreen image", () => {
    const location = `https://pharos.watch/og/v2/image-${"a".repeat(64)}.png`;
    expect(assertOgRedirectResult(OG_REDIRECT_SMOKE_PATH, { status: 301, location })).toBe(`301 ${location}`);
    for (const result of [{ status: 200, location: null }, { status: 302, location }, { status: 301, location: "/og/v2/image-a.png" }]) {
      expect(() => assertOgRedirectResult(OG_REDIRECT_SMOKE_PATH, result)).toThrow("expected a 301");
    }
  });
});
describe("getMobileWorkerCount", () => {
  it("clamps worker count by task count and max cap", () => {
    expect(getMobileWorkerCount(1, "3")).toBe(1);
    expect(getMobileWorkerCount(12, "99")).toBe(6);
  });
});

describe("console and table scan outcomes", () => {
  it.each([
    { status: 400 },
    { textLength: 19 },
    { overflowDelta: 2 },
    { hasFrameworkOverlay: true },
  ])("rejects each boundary independently: %j", (invalid) => {
    const valid = {
      routeUrl: "https://pharos.watch/cemetery/",
      finalUrl: "https://pharos.watch/cemetery/",
      status: 399,
      textLength: 20,
      hasFrameworkOverlay: false,
      overflowDelta: 1,
      scrollWidth: 392,
      innerWidth: 390,
      tableScan: { checked: 0, issues: [] },
      touchScan: { violations: [] },
    };
    expect(assertRouteSummary(valid, { strictTouchTargets: true })).toEqual([]);
    expect(assertRouteSummary({ ...valid, ...invalid }, { strictTouchTargets: true })).toHaveLength(1);
  });
  it("surfaces table geometry issues as route failures", () => {
    const failures = assertRouteSummary(
      {
        routeUrl: "https://pharos.watch/flows/",
        finalUrl: "https://pharos.watch/flows/",
        status: 200,
        textLength: 100,
        hasFrameworkOverlay: false,
        overflowDelta: 0,
        tableScan: {
          checked: 1,
          issues: [{ kind: "header-text-overflow", detail: "Name overlaps Score" }],
        },
        touchScan: { violations: [] },
      },
      { strictTouchTargets: true },
    );

    expect(getTableScanOutcome({ issues: [{ kind: "header-overlap" }] }).failCount).toBe(1);
    expect(failures.join("\n")).toContain("table geometry failures=1");
  });
});
describe("getTouchScanOutcome", () => {
  const scan = {
    violations: [
      { selector: "button.small", severity: "target", height: 32 },
      { selector: "a.tiny", severity: "hard-floor", height: 20 },
    ],
  };

  it("always fails hard-floor violations", () => {
    expect(getTouchScanOutcome(scan)).toMatchObject({
      failCount: 1,
      hardFloor: [{ selector: "a.tiny", severity: "hard-floor" }],
      targetWarnings: [{ selector: "button.small", severity: "target" }],
    });
  });

  it("can fail all sub-44px target findings in strict mode", () => {
    expect(getTouchScanOutcome(scan, { strictTouchTargets: true }).failCount).toBe(2);
  });

  it("keeps non-common sub-44px target findings advisory in strict mode", () => {
    expect(
      getTouchScanOutcome(
        {
          violations: [
            { selector: "a.footer-pill", severity: "target", strictRequired: false, height: 28 },
            { selector: "tr.row", severity: "target", strictRequired: true, height: 41 },
          ],
        },
        { strictTouchTargets: true },
      ).failCount,
    ).toBe(1);
  });

  it("also fails strict targets whose width is under 44px even when height meets 44px", () => {
    expect(
      getTouchScanOutcome(
        {
          violations: [
            { selector: "button.narrow", severity: "target", strictRequired: true, width: 32, height: 44 },
          ],
        },
        { strictTouchTargets: true },
      ).failCount,
    ).toBe(1);
  });
});
describe("smoke-mobile-ui defaults and theme/tablet options", () => {
  it("covers core rail instruments and representative USDC dossier in default routes", () => {
    for (const route of ["/safety-scores/", "/depeg/", "/stability-index/", "/stablecoin/usdc-circle/"]) {
      expect(DEFAULT_MOBILE_UI_ROUTES).toContain(route);
    }
  });

  it("parses theme lists and tablet flags cleanly", () => {
    expect(parseThemeList("light,dark,unknown,DARK")).toEqual(["light", "dark"]);
    expect(parseThemeList("")).toEqual(["light"]);
    expect(DEFAULT_TABLET_VIEWPORT).toMatchObject({ width: 768, height: 1024 });
    const parsed = parseArgs(["--themes", "light,dark", "--include-tablet"]);
    expect(parsed.themes).toBe("light,dark");
    expect(parsed.includeTablet).toBe(true);
  });
});
describe("assertNonceProtectedHtml", () => {
  it.each([
    {
      label: "matching nonce",
      csp: "default-src 'self'; script-src 'self' 'nonce-abc123' 'unsafe-eval'",
      html: '<html><body><script nonce="abc123">self.__next_f=[];</script><script src="/_next/static/chunk.js"></script></body></html>',
      error: null,
    },
    {
      label: "missing CSP nonce",
      csp: "default-src 'self'; script-src 'self' 'unsafe-eval'",
      html: "<html><body><script>self.__next_f=[];</script></body></html>",
      error: "Ops UI CSP script-src is missing a nonce",
    },
    {
      label: "wrong and absent script nonces",
      csp: "default-src 'self'; script-src 'self' 'nonce-abc123' 'unsafe-eval'",
      html: '<html><body><script nonce="wrong">self.__next_f=[];</script><script>window.__INLINE__=true;</script></body></html>',
      error: "Ops UI has 2 inline script(s) without the CSP nonce",
    },
  ])("checks $label", ({ csp, html, error }) => {
    const response = new Response(null, { headers: { "Content-Security-Policy": csp } });
    if (error === null) expect(() => assertNonceProtectedHtml(response, html, "Ops UI")).not.toThrow();
    else expect(() => assertNonceProtectedHtml(response, html, "Ops UI")).toThrow(error);
  });
});
describe("shouldSkipOpsUiProxyAssertion", () => {
  it.each([
    { status: 401, error: "Unauthorized", cookie: "cf_clearance=bot-cookie", skip: true },
    { status: 401, error: "Unauthorized", cookie: "CF_Authorization=ui-session", skip: true },
    { status: 502, error: "Upstream failed", cookie: "CF_Authorization=ui-session", skip: false },
  ])("classifies status=$status cookie=$cookie", ({ status, error, cookie, skip }) => {
    expect(shouldSkipOpsUiProxyAssertion(jsonResponse({ error }, status), cookie)).toBe(skip);
  });
});

describe("shouldSkipCanaryOpsUiProxyAssertion", () => {
  it("skips exhausted transient proxy failures only for canary smokes", () => {
    const response = new Response("gateway timeout", {
      status: 504,
      headers: { "content-type": "text/html" },
    });

    expect(shouldSkipCanaryOpsUiProxyAssertion(response, "CF_Authorization=ui-session", "canary")).toBe(true);
    expect(shouldSkipCanaryOpsUiProxyAssertion(response, "CF_Authorization=ui-session", "full")).toBe(false);
  });
});

describe("ops retry detectors", () => {
  it.each([
    { detector: shouldRetryOpsUiProxyStatus, status: 401, body: { error: "Unauthorized" }, retry: false },
    { detector: shouldRetryOpsUiProxyStatus, status: 500, body: { error: "upstream failed" }, retry: false },
    { detector: shouldRetryDirectOpsJson, status: 502, body: "bad gateway", retry: true },
    { detector: shouldRetryDirectOpsJson, status: 503, body: "unavailable", retry: true },
    { detector: shouldRetryDirectOpsJson, status: 504, body: "gateway timeout", retry: true },
    { detector: shouldRetryDirectOpsJson, status: 200, body: { dryRun: true }, retry: false },
  ])("$detector.name classifies $status $body", ({ detector, status, body, retry }) => {
    const response = typeof body === "string" ? new Response(body, { status }) : jsonResponse(body, status);
    expect(detector(response)).toBe(retry);
  });
});
describe("Pages asset-coherence smoke helpers", () => {
  it("accepts the shared workbench directly and after legacy redirects", () => {
    const baseUrl = "https://pharos.watch";
    const id = "usdc-circle";
    const legacy = { id, route: `/stablecoin/${id}/yield/?sources=pool` };
    const finalUrl = `${baseUrl}/yield/coin/?sources=pool&id=${id}`;
    expect(isExpectedYieldDeepRouteUrl(finalUrl, legacy, baseUrl)).toBe(true);
    expect(isExpectedYieldDeepRouteUrl(finalUrl, { id, route: new URL(finalUrl).pathname + new URL(finalUrl).search }, baseUrl)).toBe(true);
    expect(isExpectedYieldDeepRouteUrl(new URL(legacy.route, baseUrl).href, legacy, baseUrl)).toBe(false);
  });

  it.each([
    "/yield/",
    "/yield/?compare=usdc-circle",
    "/yield/?compare=usdc-circle&workbenchFallback=usdc-circle",
    "/yield/?compare=usdc-circle&from=detail-fallback",
    "/yield/?compare=usdt-tether&from=detail-fallback&workbenchFallback=usdc-circle",
    "/yield/?compare=usdc-circle&from=detail-fallback&workbenchFallback=usdt-tether",
  ])("rejects fallback selection or marker loss: %s", (destination) => {
    expect(isExpectedYieldDeepRouteUrl(
      `https://pharos.watch${destination}`,
      { id: "usdc-circle", route: "/stablecoin/usdc-circle/yield/" },
      "https://pharos.watch",
    )).toBe(false);
  });

  it("fails document smoke on a local redirect that drops the selected coin", async () => {
    await withRedirectFixture("/stablecoin/usdc-circle/yield/", "/yield/", async (url) => {
      const scriptChecks = new Map();
      await expect(verifyDocument(
        { id: "usdc-circle", route: "/stablecoin/usdc-circle/yield/" },
        url, "local", scriptChecks,
      )).rejects.toThrow("redirected to unexpected URL");
      expect(scriptChecks.size).toBe(0);
    });
  });

  it("rejects a healthy browser fallback that loses the coin", async () => {
    const page = {
      goto: async () => ({ status: () => 200 }),
      waitForLoadState: async () => {},
      evaluate: async () => {},
      locator: () => ({ innerText: async () => "A healthy yield leaderboard" }),
      url: () => "https://pharos.watch/yield/",
    };
    await expect(verifyBrowserPass(
      page, { id: "usdc-circle", route: "/stablecoin/usdc-circle/yield/" }, "https://pharos.watch",
      { assetFailures: [], pageErrors: [], consoleErrors: [] }, "cold", 1000, 0,
    )).rejects.toThrow("landed on unexpected URL");
  });

  it("rejects malformed rankings and authenticates only trusted site-data rankings", async () => {
    expect(() => getTopYieldRankingIds({}, 1)).toThrow("missing rankings[]");
    expect(() => getTopYieldRankingIds({ rankings: [{ id: "not valid" }] }, 1)).toThrow("only 0 valid unique id(s)");
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", "rankings-test-key");
    try {
      for (const [url, admitted] of [["https://pharos.watch/_site-data/yield-rankings", true], ["https://attacker.example/_site-data/yield-rankings", false]] as const) {
        vi.stubEnv("SMOKE_PAGES_ASSET_RANKINGS_URL", url);
        const fetcher = vi.fn(async () => Response.json({ rankings: [{ id: "usdc-circle" }] }));
        vi.stubGlobal("fetch", fetcher);
        expect(await fetchTopYieldIds("https://pharos.watch", "production", 1)).toEqual(["usdc-circle"]);
        expect(Boolean((fetcher.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1].headers.Cookie)).toBe(admitted);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("validates static asset MIME types", () => {
    expect(hasExpectedAssetMime("script", "application/javascript; charset=utf-8")).toBe(true);
    expect(hasExpectedAssetMime("script", "text/html; charset=utf-8")).toBe(false);
    expect(hasExpectedAssetMime("style", "text/css; charset=utf-8")).toBe(true);
    expect(hasExpectedAssetMime("font", "font/woff2")).toBe(true);
  });

  it("ignores Cloudflare edge-injected /cdn-cgi/ scripts but still checks Pages scripts", () => {
    const origin = "https://pharos.watch";
    expect(classifyFirstPartyAsset(`${origin}/cdn-cgi/challenge-platform/scripts/jsd/main.js`, "script", origin)).toBeNull();
    expect(classifyFirstPartyAsset(`${origin}/_next/static/chunks/app.js`, "script", origin)).toBe("script");
  });

  it("detects stale document directives and fatal browser signals", () => {
    expect(getUnsafeHtmlCacheDirectives("public, max-age=0, s-maxage=300, stale-while-revalidate=86400")).toEqual([
      "s-maxage=300",
      "stale-while-revalidate=86400",
    ]);
    expect(getUnsafeHtmlCacheDirectives("public, max-age=0, must-revalidate")).toEqual([]);
    expect(isFatalRuntimeMessage("ChunkLoadError: Loading chunk 1211 failed")).toBe(true);
    expect(isFatalRuntimeMessage("Hydration failed because the initial UI does not match")).toBe(true);
    expect(isFatalRuntimeMessage("API request returned 503")).toBe(false);
    expect(findFrameworkErrorMarker("This coin's page didn't load. Try again.")).toBe("This coin's page didn't load.");
  });
});

describe("mobile route identity", () => {
  const healthy = {
    routeUrl: "https://pharos.watch/cemetery/",
    finalUrl: "https://pharos.watch/cemetery/",
    status: 200,
    textLength: 100,
    hasFrameworkOverlay: false,
    overflowDelta: 0,
    tableScan: { checked: 0, issues: [] },
    touchScan: { violations: [] },
  };

  it("accepts canonical slash normalization but rejects healthy wrong routes and origins", () => {
    expect(assertRouteSummary({ ...healthy, finalUrl: "https://pharos.watch/cemetery" }, { strictTouchTargets: true }))
      .toEqual([]);
    for (const finalUrl of ["https://pharos.watch/", "https://example.com/cemetery/"]) {
      expect(assertRouteSummary({ ...healthy, finalUrl }, { strictTouchTargets: true }))
        .toEqual([expect.stringContaining("unexpected destination")]);
    }
  });

  it("accepts only the documented coin-preserving yield fallback", () => {
    const routeUrl = "https://pharos.watch/stablecoin/usdc-circle/yield/";
    expect(assertRouteSummary({
      ...healthy, routeUrl,
      finalUrl: "https://pharos.watch/yield/coin/?id=usdc-circle",
    }, { strictTouchTargets: true })).toEqual([]);
    expect(assertRouteSummary({
      ...healthy, routeUrl, finalUrl: "https://pharos.watch/yield/",
    }, { strictTouchTargets: true })).toHaveLength(1);
  });

  it("captures and rejects a local cemetery redirect to a healthy homepage", async () => {
    await withRedirectFixture("/cemetery/", "/", async (url) => {
      let finalUrl = "";
      const page = {
        goto: async (requested: string) => {
          const response = await fetch(requested);
          finalUrl = response.url;
          await response.text();
          return { status: () => response.status };
        },
        url: () => finalUrl,
        waitForLoadState: async () => {},
        evaluate: async () => healthy,
      };
      const summary = await captureRoute(page, {
        route: "/cemetery/", url, waitMs: 0, timeoutMs: 1000,
        scanTableGeometry: false, scanTouchTargets: false,
        viewport: { width: 390, height: 844 },
      });
      expect(summary.finalUrl).toBe(`${url}/`);
      expect(assertRouteSummary(summary, { strictTouchTargets: true }))
        .toEqual([expect.stringContaining("unexpected destination")]);
    });
  });
});


describe("mobile hydration signals", () => {
  const healthy = {
    routeUrl: "https://pharos.watch/stablecoin/usdt-tether/",
    finalUrl: "https://pharos.watch/stablecoin/usdt-tether/",
    status: 200, textLength: 100, hasFrameworkOverlay: false, overflowDelta: 0,
    tableScan: { checked: 0, issues: [] }, touchScan: { violations: [] },
  };

  function fakePage() {
    const handlers = new Map<string, Set<(arg: unknown) => void>>();
    return {
      on: (event: string, handler: (arg: unknown) => void) => {
        handlers.set(event, (handlers.get(event) ?? new Set()).add(handler));
      },
      off: (event: string, handler: (arg: unknown) => void) => { handlers.get(event)?.delete(handler); },
      emit: (event: string, arg: unknown) => handlers.get(event)?.forEach((handler) => handler(arg)),
      count: (event: string) => handlers.get(event)?.size ?? 0,
    };
  }
  const consoleMessage = (type: string, text: string) => ({ type: () => type, text: () => text });

  it("fails on fatal hydration console and page errors even though the HTML is readable", () => {
    const page = fakePage();
    const sink: Array<{ type: string; text: string; fatal: boolean }> = [];
    attachRuntimeMessageListeners(page, sink);
    page.emit("console", consoleMessage("error", "Hydration failed because the server rendered HTML didn't match"));
    page.emit("pageerror", new Error("Minified React error #418"));
    const failures = assertRouteSummary(healthy, { consoleMessages: sink, strictTouchTargets: true });
    expect(failures).toEqual([expect.stringContaining("fatal runtime errors=2")]);
  });

  it("keeps ordinary warnings and API 503 messages advisory", () => {
    const page = fakePage();
    const sink: Array<{ type: string; text: string; fatal: boolean }> = [];
    attachRuntimeMessageListeners(page, sink);
    page.emit("console", consoleMessage("warning", "deprecated API"));
    page.emit("console", consoleMessage("error", "API request returned 503"));
    page.emit("pageerror", new Error("ordinary uncaught"));
    expect(assertRouteSummary(healthy, { consoleMessages: sink, strictTouchTargets: true })).toEqual([]);
    expect(getConsoleScanOutcome(sink).errors).toHaveLength(2);
  });

  it("classifies the complete text before truncating the displayed copy", () => {
    const page = fakePage();
    const sink: Array<{ type: string; text: string; fatal: boolean }> = [];
    attachRuntimeMessageListeners(page, sink);
    page.emit("console", consoleMessage("error", `${"x".repeat(400)} ChunkLoadError: Loading chunk 7 failed`));
    expect(sink[0].text).toHaveLength(240);
    expect(sink[0].fatal).toBe(true);
    expect(assertRouteSummary(healthy, { consoleMessages: sink, strictTouchTargets: true })).toHaveLength(1);
  });

  it("detaches both listeners", () => {
    const page = fakePage();
    const detach = attachRuntimeMessageListeners(page, []);
    expect(page.count("console")).toBe(1);
    expect(page.count("pageerror")).toBe(1);
    detach();
    expect(page.count("console")).toBe(0);
    expect(page.count("pageerror")).toBe(0);
  });
});

describe("representative profile interaction", () => {
  function interactionPage({ opens = true, closes = true, missing = false } = {}) {
    const calls: string[] = [];
    return {
      calls,
      getByRole: (role: string, options: { name: string; exact?: boolean }) => ({
        click: async () => {
          calls.push(`click:${role}:${options.name}:${options.exact}`);
          if (missing) throw new Error("locator not found");
        },
        waitFor: async ({ state }: { state: string }) => {
          calls.push(`wait:${role}:${options.name}:${state}`);
          if ((state === "visible" && !opens) || (state === "hidden" && !closes)) throw new Error("timeout");
        },
      }),
      keyboard: { press: async (key: string) => { calls.push(`press:${key}`); } },
    };
  }

  it("applies only to the representative profile route", () => {
    expect(isProfileFeedbackInteractionRoute("/stablecoin/usdt-tether/")).toBe(true);
    expect(isProfileFeedbackInteractionRoute("/stablecoin/usdt-tether")).toBe(true);
    for (const route of ["/", "/stablecoin/usdc-circle/", "/depeg/"]) {
      expect(isProfileFeedbackInteractionRoute(route)).toBe(false);
    }
  });

  it("opens the Send Feedback dialog and requires Escape to close it without submitting", async () => {
    const page = interactionPage();
    await exerciseProfileFeedbackDialog(page);
    expect(page.calls).toEqual([
      "click:button:Report issue:true",
      "wait:dialog:Send Feedback:visible",
      "press:Escape",
      "wait:dialog:Send Feedback:hidden",
    ]);
  });

  it.each([{ missing: true }, { opens: false }, { closes: false }])("fails a missing or nonresponsive dialog (%j)", async (state) => {
    await expect(exerciseProfileFeedbackDialog(interactionPage(state))).rejects.toThrow();
  });

  it("runs the interaction before geometry capture only for the profile route", async () => {
    const order: string[] = [];
    const page = {
      ...interactionPage(),
      goto: async () => ({ status: () => 200 }),
      url: () => "https://pharos.watch/",
      waitForLoadState: async () => {},
      evaluate: async () => { order.push("evaluate"); return {}; },
    };
    const wrapped = {
      ...page,
      getByRole: (role: string, options: { name: string; exact?: boolean }) => {
        order.push("interaction");
        return page.getByRole(role, options);
      },
    };
    const base = { url: "https://pharos.watch", waitMs: 0, timeoutMs: 1000, scanTableGeometry: false, scanTouchTargets: false, viewport: { width: 390, height: 844 } };
    await captureRoute(wrapped, { ...base, route: "/stablecoin/usdt-tether/" });
    expect(order[0]).toBe("interaction");
    expect(order.at(-1)).toBe("evaluate");
    order.length = 0;
    await captureRoute(wrapped, { ...base, route: "/depeg/" });
    expect(order).toEqual(["evaluate"]);
  });
});

describe("Cemetery email-decoder incompatibility", () => {
  const cemetery = {
    routeUrl: "https://pharos.watch/cemetery/",
    finalUrl: "https://pharos.watch/cemetery/",
    status: 200,
    textLength: 100,
    hasFrameworkOverlay: false,
    overflowDelta: 0,
    tableScan: { checked: 0, issues: [] },
    touchScan: { violations: [] },
  };
  // The page error Cloudflare's injected decoder throws on SVG grave anchors,
  // with a long stack so the signature sits beyond any display truncation.
  const decoderError = classifyRuntimeMessage(
    "pageerror",
    `TypeError: o.href.indexOf is not a function\n${"    at frame (https://pharos.watch/_next/x.js:1:1)\n".repeat(8)}` +
      "    at https://pharos.watch/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js:1:120",
  );

  it("passes a healthy Cemetery capture with ordinary advisory console noise", () => {
    const consoleMessages = [
      classifyRuntimeMessage("warning", "Image with src /chains/foo.png has either width or height modified"),
      classifyRuntimeMessage("error", "Failed to load resource: the server responded with a status of 503 ()"),
    ];
    expect(assertRouteSummary(cemetery, { consoleMessages, strictTouchTargets: true })).toEqual([]);
  });

  it("fails an injected decoder error, including when it surfaces only as a console warning", () => {
    expect(assertRouteSummary(cemetery, { consoleMessages: [decoderError], strictTouchTargets: true }))
      .toEqual([expect.stringContaining("fatal runtime errors=1")]);
    const warningOnly = classifyRuntimeMessage("warning", "Uncaught TypeError: e.href.indexOf is not a function");
    expect(assertRouteSummary(cemetery, { consoleMessages: [warningOnly], strictTouchTargets: true }))
      .toEqual([expect.stringContaining("href.indexOf is not a function")]);
  });

  it("classifies the complete stack, not the 240-character display preview", () => {
    const fullText = `TypeError: x is undefined\n${"    at f (a.js:1:1)\n".repeat(12)}    at email-decode.min.js:1:1`;
    expect(fullText.length).toBeGreaterThan(240);
    const entry = classifyRuntimeMessage("pageerror", fullText);
    expect(entry.text).not.toContain("email-decode");
    expect(entry.fatal).toBe(true);
  });

  it("collapses duplicate decoder errors into one fatal entry", () => {
    expect(assertRouteSummary(cemetery, { consoleMessages: [decoderError, decoderError], strictTouchTargets: true }))
      .toEqual([expect.stringContaining("fatal runtime errors=1")]);
  });

  it("keeps the generic fatal matcher and leaves non-Cemetery nonfatal errors advisory", () => {
    const flows = { ...cemetery, routeUrl: "https://pharos.watch/flows/", finalUrl: "https://pharos.watch/flows/" };
    expect(assertRouteSummary(flows, {
      consoleMessages: [classifyRuntimeMessage("error", "TypeError: Cannot read properties of undefined (reading 'map')")],
      strictTouchTargets: true,
    })).toEqual([]);
    expect(assertRouteSummary(flows, {
      consoleMessages: [classifyRuntimeMessage("error", "Uncaught Error: Minified React error #418; visit https://react.dev")],
      strictTouchTargets: true,
    })).toEqual([expect.stringContaining("fatal runtime errors=1")]);
  });
});

describe("smoke-runtime CLI helpers", () => {
  it("rejects imports and missing argv paths", () => {
    const argvPath = "/tmp/pharos-watch/scripts/maintenance/build-annotation-candidates.ts";

    expect(isDirectRun("file:///tmp/pharos-watch/other.ts", argvPath)).toBe(false);
    expect(isDirectRun(pathToFileURL(argvPath).href, undefined)).toBe(false);
  });

  it("recognizes a CLI invoked through a symlink on either side", () => {
    const runtimeUrl = pathToFileURL(resolve("scripts/lib/smoke-runtime.mjs")).href;
    withTempRepo("pharos-smoke-runtime", {
      "entry.mjs": `import { isDirectRun } from ${JSON.stringify(runtimeUrl)};\nconsole.log(isDirectRun(import.meta.url, process.argv[1]));\n`,
    }, (cwd) => {
      const entry = join(cwd, "entry.mjs");
      const alias = join(cwd, "alias.mjs");
      symlinkSync(entry, alias);
      expect(execFileSync(process.execPath, [alias], { encoding: "utf8" })).toBe("true\n");
      expect(isDirectRun(pathToFileURL(alias).href, entry)).toBe(true);
      expect(isDirectRun(pathToFileURL(entry).href, alias)).toBe(true);
    });
  });

  it("rejects an explicitly occupied port even when its unrelated listener serves successful HTTP", async () => {
    const listener = createServer((_req, res) => { res.end("unrelated artifact"); });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing listener address");
    try {
      expect((await fetch(`http://127.0.0.1:${address.port}/`)).status).toBe(200);
      await expect(resolveStaticExportPort("127.0.0.1", {
        env: { STATIC_EXPORT_PORT: String(address.port) },
      })).rejects.toThrow("already in use");
    } finally {
      await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each(["error", "exit"])("fails owned-server readiness on early child %s without probing another listener", async (event) => {
    const server = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    });
    const fetchImpl = vi.fn(async () => new Response("unrelated", { status: 200 }));
    const waiting = waitForStaticExportServer(server, "http://127.0.0.1:4173", {
      fetchImpl, sleepImpl: async () => {
        if (event === "error") server.emit("error", new Error("bind failed"));
        else server.emit("exit", 1, null);
      },
    });
    await expect(waiting).rejects.toThrow(event === "error" ? "bind failed" : "exited before readiness");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requires the owned server startup marker before HTTP readiness", async () => {
    const server = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    });
    const fetchImpl = vi.fn(async () => new Response("current artifact", { status: 200 }));
    const baseUrl = "http://127.0.0.1:4173";
    const sleepImpl = vi.fn(async () => {
      expect(fetchImpl).not.toHaveBeenCalled();
      server.stdout.write(`[serve-static-export] Serving /current/out on ${baseUrl} with /api proxy local\n`);
    });
    await expect(waitForStaticExportServer(server, baseUrl, { fetchImpl, sleepImpl })).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sleepImpl).toHaveBeenCalledOnce();
  });

  it.each([
    { retryable: true, attempts: 3, sleeps: 2 },
    { retryable: false, attempts: 1, sleeps: 0 },
  ])("bounds failed retries when retryable=$retryable", async ({ retryable, attempts, sleeps }) => {
    const failure = new Error("original failure");
    const operation = vi.fn().mockRejectedValue(failure);
    const sleepImpl = vi.fn().mockResolvedValue(undefined);
    await expect(retrySmokeOperation(operation, {
      retries: 2, shouldRetry: (() => retryable) as () => true, sleepImpl,
    })).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledTimes(attempts);
    expect(sleepImpl).toHaveBeenCalledTimes(sleeps);
  });
});

const loc = "https://pharos.watch/stablecoin/usdt-tether/";
const selfCanonicalHtml = `<html><head><link rel="canonical" href="${loc}"></head><body>Stablecoin</body></html>`;

describe("live sitemap document admission", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([["", 6], ["Allow: /api/og/\nAllow: /api/badge/\n", 0]])("checks API image crawl rules %s", async (allow, count) => {
    vi.stubGlobal("fetch", async () => new Response(`User-agent: *\n${allow}Disallow: /\n`));
    const errors: string[] = [];
    await checkApiImageCrawl("https://api.pharos.watch", errors);
    expect(errors).toHaveLength(count);
  });

  it("checks sitemap URLs against the Googlebot group and the most specific rule", async () => {
    const robots = "User-agent: *\nAllow: /\nUser-agent: Googlebot\nDisallow: /stablecoin/*\nAllow: /stablecoin/usdt-tether/$\n";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(robots)));
    const errors: string[] = [];
    const blocked = loc.replace("usdt-tether", "usdc-circle");
    await checkSitemapCrawl(new URL(loc), [loc, blocked], errors);
    expect(errors).toEqual([`robots.txt blocks Googlebot from 1 sitemap resources: ${blocked}`]);
  });
  it.each([
    ["JSON error", "application/json", '{"error":"unavailable"}'],
    ["missing Content-Type", null, selfCanonicalHtml],
    ["HTML-like media type", "text/html-error", selfCanonicalHtml],
  ])("rejects HTTP-200 %s documents and cancels their bodies", async (_name, contentType, body) => {
    const response = new Response(new TextEncoder().encode(body), {
      headers: contentType ? { "Content-Type": contentType } : {},
    });
    const cancel = vi.spyOn(response.body!, "cancel");
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const errors: string[] = [];

    await checkSitemapUrls([loc], Number.POSITIVE_INFINITY, errors);

    expect(errors).toEqual([`${loc}: sitemap URL has unexpected Content-Type (${contentType ?? "missing"})`]);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["text/html", "Text/HTML; charset=utf-8"])("accepts indexable self-canonical %s", async (contentType) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(selfCanonicalHtml, {
      headers: { "Content-Type": contentType },
    })));
    const errors: string[] = [];

    await checkSitemapUrls([loc], Number.POSITIVE_INFINITY, errors);

    expect(errors).toEqual([]);
  });

  it.each(["meta", "header"])("rejects HTML noindexed by %s", async (source) => {
    const html = source === "meta"
      ? selfCanonicalHtml.replace("</head>", '<meta name="robots" content="noindex"></head>')
      : selfCanonicalHtml;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html, {
      headers: { "Content-Type": "text/html", ...(source === "header" ? { "X-Robots-Tag": "noindex" } : {}) },
    })));
    const errors: string[] = [];

    await checkSitemapUrls([loc], Number.POSITIVE_INFINITY, errors);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("noindexed");
  });

  it("rejects HTML whose canonical does not match its sitemap URL", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(selfCanonicalHtml.replace(loc, "https://pharos.watch/"), {
      headers: { "Content-Type": "text/html" },
    })));
    const errors: string[] = [];

    await checkSitemapUrls([loc], Number.POSITIVE_INFINITY, errors);

    expect(errors).toEqual([`${loc}: sitemap URL canonical must match itself (got https://pharos.watch/)`]);
  });

  it("rejects redirects without following them and cancels their bodies", async () => {
    const response = new Response("Moved", { status: 301, headers: { Location: "https://pharos.watch/" } });
    const cancel = vi.spyOn(response.body!, "cancel");
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    const errors: string[] = [];

    await checkSitemapUrls([loc], Number.POSITIVE_INFINITY, errors);

    expect(errors).toEqual([`${loc}: sitemap URL redirects with 301`]);
    expect(fetchMock).toHaveBeenCalledWith(loc, expect.objectContaining({ redirect: "manual" }));
    expect(cancel).toHaveBeenCalledOnce();
  });
});
