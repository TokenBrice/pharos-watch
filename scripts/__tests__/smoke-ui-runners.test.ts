import { describe, expect, it, vi, afterEach } from "vitest";
import { parsePreviewOptions } from "../maintenance/preview-agent";
import { buildA11yReport, parseA11yOptions, WCAG_21_AA_TAGS } from "../maintenance/qa-a11y";
import { contactSheet, CONTRAST_SCAN_SELECTOR, parseVisualOptions, runBoundedPool, scanPage, visualReport } from "../maintenance/qa-visual";
import { changedVisualRoutes } from "../ci/run-pages-artifact-lane";
import { CliUsageError } from "../lib/cli-args.mjs";
import { JSDOM } from "jsdom";
import { parseSmokeOptions, isAnalyticsCspViolation, runSmokeRun, HOMEPAGE_RECENT_EVENTS_SMOKE_PATH } from "../maintenance/smoke-ui.mjs";
import {
  getTouchScanOutcome,
  ROUTE_CAPTURE_FN,
  assertRouteSummary,
  DEFAULT_MOBILE_AXE_TAGS,
  DEFAULT_MOBILE_UI_ROUTES,
  DEFAULT_TABLET_VIEWPORT,
  getMobileWorkerCount,
  getTableScanOutcome,
  parseArgs,
  parseRouteList,
  parseThemeList,
  attachRuntimeMessageListeners,
  captureRoute,
  classifyRuntimeMessage,
  exerciseProfileFeedbackDialog,
  getConsoleScanOutcome,
  isProfileFeedbackInteractionRoute,
} from "../maintenance/smoke-mobile-ui.mjs";
import { withTempRepo } from "./helpers/test-state";
import { assertOgImageResult, assertOgRedirectResult, isRetryableStatus, OG_REDIRECT_SMOKE_PATH } from "../maintenance/smoke-api.mjs";
import {
  assertStaticCspHtml,
  verifyPagesDeploymentCsp,
  shouldSkipCanaryOpsUiProxyAssertion,
  shouldRetryDirectOpsJson,
  shouldSkipOpsUiProxyAssertion,
  shouldRetryOpsUiProxyStatus,
} from "../maintenance/smoke-ops.mjs";
import { fetchTopYieldIds, verifyBrowserPass, verifyDocument, verifyRetainedDatasetEditions } from "../maintenance/smoke-pages-assets.mjs";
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
import { symlinkSync, writeFileSync } from "node:fs";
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
import { checkHtmlCache, readSnippetState, checkApiImageCrawl, checkSitemapCrawl, checkSitemapUrls } from "../ci/check-seo-live-smoke.mjs";

describe("offline operator previews", () => {
  it("plans loopback URLs without a build, secret or socket", () => {
    expect(parsePreviewOptions(["--help"])).toBeNull();
    expect(parsePreviewOptions(["--check-only"])?.urls).toContain("http://127.0.0.1:4173/safety-scores/");
    expect(parsePreviewOptions(["--port", "4312", "--no-build", "--routes", "/,/status/", "--json", "--dry-run"]))
      .toMatchObject({ dryRun: true, build: false, json: true, urls: ["http://127.0.0.1:4312/", "http://127.0.0.1:4312/status/"] });
    for (const args of [["--port", "65536"], ["--port", "1px"], ["--routes", "//example.org"], ["--unknown"]]) {
      expect(() => parsePreviewOptions(args)).toThrow(CliUsageError);
    }
  });

  it("plans the full and --ci-matrix capture matrices and strictly validates visual overrides", async () => {
    expect(parseVisualOptions(["--help"])).toBeNull();
    expect(parseVisualOptions(["--dry-run"])?.captures).toHaveLength(30);
    const ciPlan = parseVisualOptions([
      "--ci-matrix",
      "--routes", "/,/status/,/depeg/,/yield/,/chains/,/flows/,/liquidity/,/docs/",
    ]);
    expect(ciPlan?.ciMatrix).toBe(true);
    // 6 routes cap x 2 viewports (390x844, 1280x900) x 2 themes = 24 captures.
    expect(ciPlan?.captures).toHaveLength(24);
    expect([...new Set(ciPlan?.captures.map((c) => `${c.width}x${c.height}`))]).toEqual(["390x844", "1280x900"]);
    expect([...new Set(ciPlan?.captures.map((c) => c.route))]).toHaveLength(6);

    let active = 0;
    let peak = 0;
    const poolResults = await runBoundedPool([1, 2, 3, 4, 5, 6, 7], 4, async (item) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((done) => setTimeout(done, 5));
      active--;
      return item * 10;
    });
    expect(poolResults).toEqual([10, 20, 30, 40, 50, 60, 70]);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);

    const plan = parseVisualOptions(["--routes", "/status/", "--viewports", "320x640", "--themes", "dark", "--fail-on-issues", "--json"]);
    expect(plan).toMatchObject({ json: true, failOnIssues: true, captures: [{ route: "/status/", width: 320, height: 640, theme: "dark" }] });
    for (const args of [["--viewports", "0x12"], ["--themes", "system"], ["--routes", "/,"], ["--out-dir", ".", "--base-dir", "./"]]) {
      expect(() => parseVisualOptions(args)).toThrow(CliUsageError);
    }
    expect(CONTRAST_SCAN_SELECTOR).toContain("a,button,span,label,summary,dt,dd,caption,input");
    expect(scanPage.toString()).not.toContain("__name");
    expect(WCAG_21_AA_TAGS).toContain("wcag21a");
    expect(DEFAULT_MOBILE_AXE_TAGS).toContain("wcag21a");
    expect(buildA11yReport([{ route: "/", template: "page.tsx", width: 390, height: 844, theme: "light", status: "error", httpStatus: null, passesCount: 0, incompleteCount: 0, violationCount: 0, nodeCount: 0, violations: [], interactive: [] }], { discoveredTemplates: 1, fullCatalog: true, frozenTime: new Date(0) }).routeTemplateCoverage).toMatchObject({ attemptedTemplates: 1, auditedTemplates: 0, coveragePct: 0 });
    expect(parseA11yOptions(["--help"])).toBeNull();
    const a = parseA11yOptions(["--dry-run", "--interactive"])!;
    expect(a.routes).toHaveLength(a.discoveredTemplates);
    expect(a.routes).toContain("/yield/coin/?id=usdc-circle");
    expect(a.tasks.some((t) => t.interactive)).toBe(true);
  });

  it("aggregates issues and links escaped relative before/after PNGs without base64 bloat", () => {
    const [light, dark] = parseVisualOptions(["--routes", "/?q=<script>", "--viewports", "390x844"])!.captures;
    const report = visualReport([
      { ...light, captured: true, issues: [{ kind: "touch", message: "<script>" }, { kind: "touch", message: "tiny" }] },
      { ...dark, captured: false, issues: [{ kind: "capture", message: "timeout" }] },
    ], new Date(0));
    expect(report).toMatchObject({ captured: 1, issueCount: 3, counts: { touch: 2, capture: 1 } });
    withTempRepo("visual", { [light.file]: "after", [`base/${light.file}`]: "before" }, (dir) => {
      const base = join(dir, "base");
      writeFileSync(join(base, "report.json"), JSON.stringify(report));
      expect(contactSheet(report, dir, base)).not.toContain(`./base/${light.file}`);
      writeFileSync(join(base, "report.json"), JSON.stringify(visualReport([report.results[0]!], new Date(0))));
      const html = contactSheet(report, dir, base);
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("data:image/png;base64,");
      expect(html).toContain("No capture");
      expect(html).toContain(`src="./base/${light.file}"`);
      expect(html).toContain(`src="./${light.file}"`);
    });
  });

  it("targets exported routes using canonical dynamic representatives, styles and failure scenarios, and caps CI routes at 6", () => {
    const routes = changedVisualRoutes([
      "src/app/(public)/status/page.tsx",
      "src/app/stablecoin/[id]/page.tsx",
      "src/app/learn/scenarios/[coinId]/page.tsx",
      "src/app/docs/[slug]/page.tsx",
      "src/components/ui/button.tsx",
      "src/app/yield/page.tsx",
      "src/app/depeg/page.tsx",
    ], (route) => route !== "/ui/");
    expect(routes).toEqual([
      "/status/",
      "/stablecoin/usdt-tether/",
      "/learn/scenarios/usdt-tether/",
      "/docs/classification/",
      "/",
      "/yield/",
    ]);
    expect(changedVisualRoutes([
      "src/app/methodology/[slug]/page.tsx",
      "src/app/learn/case-studies/[slug]/page.tsx",
      "src/app/freezewatch/[coin]/page.tsx",
      "src/app/entities/[slug]/page.tsx",
      "src/app/stablecoins/backing/[backing]/page.tsx",
      "src/app/stablecoins/governance/[governance]/page.tsx",
    ], () => true)).toEqual([
      "/methodology/scoring-changelog/",
      "/learn/case-studies/usdc-svb-2023/",
      "/freezewatch/usdt/",
      "/entities/aave/",
      "/stablecoins/backing/rwa/",
      "/stablecoins/governance/cefi-dependent/",
    ]);
    expect(changedVisualRoutes(["src/app/learn/mechanisms/[archetype]/page.tsx"], () => true)).toEqual([
      "/learn/mechanisms/fiat-cash/",
    ]);
    expect(changedVisualRoutes(["src/styles/tokens/semantic.css"], () => true)).toEqual(["/", "/stablecoin/usdt-tether/"]);
    expect(changedVisualRoutes(["data/failure-scenarios.json"], () => true)).toEqual([
      "/stablecoin/usdt-tether/",
      "/learn/scenarios/usdt-tether/",
      "/learn/scenarios/",
    ]);
  });
});

function makeFixture(html: string, { stubGeometry = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: "https://example.com" });
  const win = dom.window;

  win.Element.prototype.scrollIntoView = vi.fn();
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
  runOverflow: false,
  uiRetryCount: 0,
  uiRetryDelayMs: 0,
  waitTimeoutMs: 40,
};

const ROW_HTML = `<section id="home-alt-rankings">
  <div role="group" aria-label="Filter by peg currency"><button aria-pressed="false">Non-USD</button></div>
  <table><tbody><tr><td><a data-stablecoin-detail-link="true" href="/stablecoin/usdt-tether/">USDT Tether</a></td></tr></tbody></table>
</section>`;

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
  async function runHome(html: string, body: string, updateRows = true) {
    const { dom, page, win } = makeFixture(html);
    try {
      win.document.querySelector("button")?.addEventListener("click", (event) => {
        (event.target as Element).setAttribute("aria-pressed", "true");
        if (updateRows) win.document.querySelector("a")?.setAttribute("href", "/stablecoin/eurc-circle/");
      });
      const requestedUrls = makeEventsFetch(win, body);
      const result = await runSmokeRun(page as never, HOME_CONFIG as never, homepageDeps(win) as never);
      return { requestedUrls, result };
    } finally {
      dom.window.close();
    }
  }

  it("captures a valid recent-events payload with count and ok state", async () => {
    const { requestedUrls, result } = await runHome(ROW_HTML, JSON.stringify({ events: [{ id: "a" }, { id: "b" }] }));
    expect(requestedUrls).toEqual([HOMEPAGE_RECENT_EVENTS_SMOKE_PATH]);
    expect(result.homepage?.timedOut).toBe(false);
    expect(result.homepage?.rows).toBe(1);
    expect(result.homepage?.pegFilterChanged).toBe(true);
    expect(result.homepage?.recentEvents).toMatchObject({ ok: true, status: 200, count: 2, error: null });
  });

  it.each([
    ["invalid JSON", "not-json{", "invalid JSON"],
    ["payload missing events[]", JSON.stringify({ other: true }), "missing events[]"],
  ])("reports %s as a failed events contract", async (_label, body, error) => {
    const { result } = await runHome(ROW_HTML, body);
    expect(result.homepage?.recentEvents).toMatchObject({ ok: false, status: 200, count: null, error });
  });

  it("rejects static rankings and a pressed filter that leaves the same rows", async () => {
    for (const html of [ROW_HTML.replace(/<div.*<\/div>/, ""), ROW_HTML]) {
      const { result } = await runHome(html, '{"events":[]}', false);
      expect(result.homepage).toMatchObject({ timedOut: true, pegFilterChanged: false });
    }
  });

  it("waits for a real row instead of reporting one that never appears", async () => {
    const { result } = await runHome("<table><tbody></tbody></table>", JSON.stringify({ events: [] }));
    expect(result.homepage?.timedOut).toBe(true);
    expect(result.homepage?.rows).toBe(0);
  });
});

const strictTouch = { strictTouchTargets: true };

describe("smoke-mobile-ui table scan", () => {
  const issuePair = ({ kind, selector }: { kind: string; selector: string }) => [kind, selector];
  function size(win: Window, id: string, key: "clientWidth" | "scrollWidth", value: number) {
    Object.defineProperty(win.document.getElementById(id)!, key, { configurable: true, value });
  }
  function table(id: string, width: number, top: number, middle?: string, fixed = false) {
    const overflow = middle !== undefined;
    const pegEnd = overflow ? 260 : 240, capEnd = overflow ? 400 : 360;
    const cell = (tag: "th" | "td", start: number, end: number, text: string) => {
      const y = tag === "th" ? top : top + 20;
      return `<${tag} data-rect="${start},${y},${end},${y + 20}">${text}</${tag}>`;
    };
    const layout = fixed ? ' class="table-fixed" data-table-layout="fixed"' : "";
    return `<table id="${id}"${layout} data-rect="0,${top},${width},${top + 80}">
      <thead><tr>${cell("th", 0, 120, "Coin")}${cell("th", 120, pegEnd, "Peg")}${cell("th", pegEnd, capEnd, "MCap")}</tr></thead>
      <tbody><tr data-rect="0,${top + 20},${width},${top + 40}">
        ${cell("td", 0, 120, overflow ? "XAUT" : "USDC")}${middle ?? cell("td", 120, pegEnd, "$1.00")}${cell("td", pegEnd, capEnd, overflow ? "$2.66B" : "$60B")}
      </tr></tbody></table>`;
  }
  const SKELETON_ROW = `<tr data-slot="skeleton"><td data-rect="0,0,100,20"></td></tr>`;
  const overlappingTable = (bodyRows: string) => `
    <div class="sr-only"><table data-rect="0,0,500,120"><thead><tr><th data-rect="0,0,90,20">Hidden A</th><th data-rect="80,0,170,20">Hidden B</th><th data-rect="160,0,250,20">Hidden C</th></tr></thead><tbody>${bodyRows}</tbody></table></div>
    <table id="visible" data-rect="0,0,500,120"><thead><tr><th data-rect="0,0,90,20">Market cap</th><th data-rect="80,0,170,20">Peg</th><th data-rect="160,0,250,20">Reserves</th></tr></thead><tbody>${bodyRows}</tbody></table>`;

  const runTableScan = (win: Window, opts: { table?: boolean; touch?: boolean } = {}) =>
    ROUTE_CAPTURE_FN({
      scanTableGeometry: opts.table ?? true, scanTouchTargets: opts.touch ?? false,
      touchHardFloorPx: 24, touchTargetPx: 44,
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
    const fixedTable = (id: string, top: number, cell: string, overflow?: "clip" | "ellipsis") => {
      const clip = overflow ? ` data-overflow-x="hidden" data-text-overflow="${overflow}"` : "";
      return table(id, 500, top, `<td id="${cell}"${clip} data-rect="120,${top + 20},260,${top + 40}">Reference mark stale</td>`, true);
    };
    const html = [
      fixedTable("fixed-visible", 0, "wide-overflow"),
      fixedTable("fixed-clip", 100, "clipped-no-ellipsis", "clip"),
      fixedTable("fixed-ellipsis", 200, "clipped-ellipsis", "ellipsis"),
      table("child-spill", 500, 300, `<td data-rect="120,320,260,340"><span data-rect="120,320,290,340">Reference mark stale</span></td>`),
    ].join("");
    const { dom, win } = makeFixture(html, { stubGeometry: true });
    win.innerWidth = 500;
    for (const id of ["wide-overflow", "clipped-no-ellipsis", "clipped-ellipsis"]) {
      size(win, id, "clientWidth", 140);
      size(win, id, "scrollWidth", 165);
    }
    const summary = await runTableScan(win);
    expect(summary.tableScan.checked).toBe(4);
    expect(summary.tableScan.issues.map(issuePair)).toEqual([
      ["body-cell-text-overflow", "table#fixed-visible"],
      ["body-cell-text-overflow", "table#fixed-clip"],
      ["body-cell-text-overflow", "table#child-spill"],
    ]);
    dom.window.close();
  });

  it("keeps the 24px floor on chart toolbars and ordinary controls", async () => {
    const { dom, win } = makeFixture(`
      <div class="recharts-wrapper chart-toolbar"><button id="chart" data-rect="0,0,16,16">Zoom</button></div>
      <button id="roadmap" class="roadmap graph" data-rect="0,20,16,36">Next</button>
      <svg class="recharts-surface"><circle tabindex="0" data-rect="0,40,16,56"></circle></svg>
      <button data-mobile-smoke-allow-small-target data-rect="0,60,16,76">Mark</button>`, { stubGeometry: true });
    const { touchScan } = await runTableScan(win, { table: false, touch: true });
    expect(touchScan.allowedSmallTargets).toBe(2);
    expect(touchScan.violations).toMatchObject([
      { selector: "button#chart", severity: "hard-floor" }, { selector: "button#roadmap", severity: "hard-floor" },
    ]);
    dom.window.close();
  });

  it("enforces strict touch targets on buttons missing h-11 while respecting explicit allowlists", async () => {
    const html = `
      <button id="small-btn" class="px-2 py-1" data-rect="0,0,64,32">Filter</button>
      <div id="role-btn" role="button" tabindex="0" data-rect="0,40,64,72">Tab</div>
      <button id="allowed-btn" data-mobile-smoke-allow-small-target data-rect="0,80,32,112">Info</button>`;
    const { dom, win } = makeFixture(html, { stubGeometry: true });
    win.innerWidth = 390;
    const summary = await runTableScan(win, { table: false, touch: true });
    expect(summary.touchScan.allowedSmallTargets).toBe(1);
    expect(summary.touchScan.violations).toHaveLength(2);
    expect(summary.touchScan.violations.every((entry: { strictRequired: boolean }) => entry.strictRequired === true)).toBe(true);
    expect(getTouchScanOutcome(summary.touchScan, strictTouch).failCount).toBe(2);
    dom.window.close();
  });

  it("flags wide tables clipped by an overflow-x clip/hidden ancestor when no horizontal scroll viewport intervenes", async () => {
    function shell(id: string, overflow: "clip" | "hidden", top: number, content: string, scroll = false) {
      const rect = `0,${top},1000,${top + 120}`;
      const viewport = scroll ? 'id="scroll-viewport" data-overflow-x="auto"' : 'data-overflow-x="visible"';
      return `<div id="${id}" data-overflow-x="${overflow}" data-rect="${rect}"><div ${viewport} data-rect="${rect}">${content}</div></div>`;
    }
    const html = [
      shell("clip-shell", "clip", 0, table("clipped-wide", 1180, 0)),
      shell("scroll-shell", "clip", 150, table("scrolled-wide", 1180, 150), true),
      shell("fit-shell", "hidden", 300, table("fits-clip", 960, 300)),
    ].join("");
    const { dom, win } = makeFixture(html, { stubGeometry: true });
    win.innerWidth = 1024;
    for (const id of ["clip-shell", "scroll-shell", "scroll-viewport", "fit-shell"]) size(win, id, "clientWidth", 1000);
    for (const id of ["scroll-viewport", "clipped-wide", "scrolled-wide"]) size(win, id, "scrollWidth", 1180);
    size(win, "fits-clip", "scrollWidth", 960);

    const summary = await runTableScan(win);
    expect(summary.tableScan.checked).toBe(3);
    expect(summary.tableScan.issues.map(issuePair)).toEqual([
      ["table-clipped-by-ancestor", "table#clipped-wide"],
    ]);
    dom.window.close();
  });
});

describe("desktop smoke", () => {
  it("checks only the desktop filter viewport and retries persistent overflow", async () => {
    const widths: number[] = [];
    const page = {
      setViewportSize: ({ width }: { width: number }) => widths.push(width),
      goto: async () => {},
      evaluate: async () => ({ hasOverflow: true }),
    };
    const result = await runSmokeRun(page, { ...HOME_CONFIG, runHomepage: false, runOverflow: true });
    expect(widths).toEqual([1280]);
    expect(result.overflowChecks).toEqual([{ route: "/ [desktop filters]", initial: { hasOverflow: true }, retry: { hasOverflow: true } }]);
    expect(() => parseSmokeOptions(["--mode", "invalid"])).toThrow();
  });

  it("matches analytics CSP hosts without spoofed domains", () => {
    for (const [v, ok] of [
      [{ blockedURI: "https://www.googletagmanager.com/gtag/js" }, true],
      [{ blockedURI: "https://www.google.com/g/collect?v=2" }, true],
      [{ violatedDirective: "connect-src https://*.google-analytics.com" }, true],
      [{ blockedURI: "https://evil-googletagmanager.com/gtag/js" }, false],
      [{ blockedURI: "https://google-analytics.com.evil.com/g/collect" }, false],
      [{ blockedURI: "https://evil.com/googletagmanager.com" }, false],
    ] as const) expect(isAnalyticsCspViolation(v, "G-1")).toBe(ok);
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
    ["healthy PNG", 200, "image/png", null, 84_211, "82kb png", null],
    ["503 render error", 503, "text/plain", "Error", 26, null, "returned 503 (x-render-error-class: Error)"],
    ["non-PNG type", 200, "text/html", null, 84_211, null, 'content-type "text/html"'],
    ["tiny payload", 200, "image/png", null, 312, null, "suspiciously small image (312b)"],
  ] as const)("validates %s", (_label, status, contentType, renderErrorClass, bytes, result, error) => {
    const check = () => assertOgImageResult(path, { status, contentType, renderErrorClass, bytes });
    if (error === null) expect(check()).toBe(result);
    else expect(check).toThrow(error);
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

const routeSummary = (overrides: Record<string, unknown> = {}) => ({
  routeUrl: "https://pharos.watch/cemetery/",
  finalUrl: "https://pharos.watch/cemetery/",
  status: 200,
  textLength: 100,
  hasFrameworkOverlay: false,
  overflowDelta: 0,
  tableScan: { checked: 0, issues: [] },
  touchScan: { violations: [] },
  ...overrides,
});

describe("console and table scan outcomes", () => {
  it.each([{ status: 400 }, { textLength: 19 }, { overflowDelta: 2 }, { hasFrameworkOverlay: true }])("rejects each boundary independently: %j", (invalid) => {
    const valid = routeSummary({ status: 399, textLength: 20, overflowDelta: 1, scrollWidth: 392, innerWidth: 390 });
    expect(assertRouteSummary(valid, strictTouch)).toEqual([]);
    expect(assertRouteSummary({ ...valid, ...invalid }, strictTouch)).toHaveLength(1);
  });

  it("surfaces table geometry issues as route failures", () => {
    const failures = assertRouteSummary(
      routeSummary({
        routeUrl: "https://pharos.watch/flows/", finalUrl: "https://pharos.watch/flows/",
        tableScan: { checked: 1, issues: [{ kind: "header-text-overflow", detail: "Name overlaps Score" }] },
      }),
      strictTouch,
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

  it.each([
    ["all sub-44px target findings in strict mode", scan, 2],
    ["advisory non-common sub-44px target findings in strict mode", {
      violations: [
        { selector: "a.footer-pill", severity: "target", strictRequired: false, height: 28 },
        { selector: "tr.row", severity: "target", strictRequired: true, height: 41 },
      ],
    }, 1],
    ["strict targets whose width is under 44px even when height meets 44px", {
      violations: [{ selector: "button.narrow", severity: "target", strictRequired: true, width: 32, height: 44 }],
    }, 1],
  ])("handles %s", (_label, input, failCount) => {
    expect(getTouchScanOutcome(input, { strictTouchTargets: true }).failCount).toBe(failCount);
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
    expect(parseArgs(["--themes", "light,dark", "--include-tablet", "--include-dark", "--all-routes", "--axe"])).toMatchObject({ includeTablet: true, includeDark: true, allRoutes: true, axe: true });
    expect(parseRouteList("", DEFAULT_MOBILE_UI_ROUTES, { allRoutes: true }).length).toBeGreaterThanOrEqual(71);
    expect(assertRouteSummary(routeSummary({ axeScan: { violations: [{ id: "color-contrast", impact: "serious", nodeCount: 1 }] } }), { strictTouchTargets: false })[0]).toContain("axe WCAG 2.1 AA");
  });
});
describe("assertStaticCspHtml", () => {
  const csp = "default-src 'self'; script-src 'self' https://challenges.cloudflare.com/turnstile/v0/api.js";
  const good = '<script type="application/ld+json">{}</script><script src="/_next/static/inline/abc.js"></script>';
  const h = { "content-security-policy": csp, "content-type": "text/html" }, js = { "content-type": "application/javascript" };
  const opts = { attempts: 2, delayMs: 0, sleepImpl: async () => {} };
  it("checks deployed HTML, 404, and an externalized inline JS asset", async () => {
    const paths: string[] = [];
    const origin = "https://example.org";
    const mk = (u: unknown, jsRes = new Response("ok", { headers: js })) => {
      const p = new URL(String(u)).pathname;
      return p.endsWith(".js") ? jsRes : new Response(good, { headers: h, status: p === "/404" ? 404 : 200 });
    };
    await verifyPagesDeploymentCsp(origin, async (u) => { paths.push(new URL(String(u)).pathname); return mk(u); });
    expect(paths).toEqual(["/", "/404", "/stablecoin/usdt-tether/", "/_next/static/inline/abc.js"]);
    let hits = 0;
    await verifyPagesDeploymentCsp(origin, async (u) => new URL(String(u)).pathname === "/stablecoin/usdt-tether/" && ++hits === 1 ? new Response("", { status: 404 }) : mk(u), opts);
    expect(hits).toBe(2);
    for (const transient of [new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } }), new Response("", { status: 503 })]) {
      let n = 0;
      await verifyPagesDeploymentCsp(origin, async (u) => new URL(String(u)).pathname === "/404" && ++n === 1 ? transient.clone() : mk(u), opts);
      expect(n).toBe(2);
    }
    let exhausted = 0;
    await expect(verifyPagesDeploymentCsp(origin, async (u) => new URL(String(u)).pathname === "/404" ? (++exhausted, new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } })) : mk(u), opts)).rejects.toThrow("CSP script-src is missing 'self'");
    expect(exhausted).toBe(2);
    for (const [path, res, err] of [
      ["/404", new Response(good, { status: 404, headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'" } }), "missing 'self'"],
      ["/", new Response(good, { status: 200, headers: { "content-type": "text/html" } }), "missing 'self'"],
    ] as const) {
      let n = 0;
      await expect(verifyPagesDeploymentCsp(origin, async (u) => new URL(String(u)).pathname === path ? (++n, res.clone()) : mk(u), opts)).rejects.toThrow(err);
      expect(n).toBe(1);
    }
    await expect(verifyPagesDeploymentCsp(origin, async (u) => mk(u, new Response("<html/>", { headers: { "content-type": "text/html" } })), { ...opts, attempts: 1 })).rejects.toThrow("JavaScript content-type");
    await expect(verifyPagesDeploymentCsp(origin, async (u) => mk(u), { attempts: 0 })).rejects.toThrow("positive integer attempts");
    await expect(verifyPagesDeploymentCsp(origin, async () => new Response("", { headers: h }))).rejects.toThrow("no externalized /_next/static/inline/*.js");
  });
  it.each([
    ["script-src 'self' 'unsafe-inline'", good, "unsafe inline"],
    ["script-src 'self' 'nonce-abc123'", good, "must not include a nonce"],
    ["script-src 'self'", "<script>1</script>", "1 executable inline script"],
  ])("rejects %s", (policy, html, error) => {
    expect(() => assertStaticCspHtml(new Response(null, { headers: { "Content-Security-Policy": policy } }), html, "Ops UI")).toThrow(error);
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
    [shouldRetryOpsUiProxyStatus, 401, { error: "Unauthorized" }, false],
    [shouldRetryOpsUiProxyStatus, 500, { error: "upstream failed" }, false],
    [shouldRetryDirectOpsJson, 502, "bad gateway", true],
    [shouldRetryDirectOpsJson, 503, "unavailable", true],
    [shouldRetryDirectOpsJson, 504, "gateway timeout", true],
    [shouldRetryDirectOpsJson, 200, { dryRun: true }, false],
  ] as const)("%s classifies %i %j", (detector, status, body, retry) => {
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

  it("requires retained dataset editions only from the retention start", async () => {
    const now = Date.parse("2027-01-04T06:37:00Z");
    const fetcher = vi.fn(async (url: URL) => Response.json({ _meta: { endpoint: url.pathname.split("/")[2], asOfISO: "2027-01-02T08:00:00Z", rowCount: 0 }, rows: [] }));
    vi.stubGlobal("fetch", fetcher);
    try {
      expect(await verifyRetainedDatasetEditions("https://pharos.watch", now)).toEqual(["2027-01-02"]);
      expect(fetcher).toHaveBeenCalledTimes(4);
      fetcher.mockImplementation(async () => new Response("<!DOCTYPE html>", { status: 404 }));
      await expect(verifyRetainedDatasetEditions("https://pharos.watch", now)).rejects.toThrow("returned HTTP 404");
      expect(await verifyRetainedDatasetEditions("https://pharos.watch", Date.parse("2026-12-28T00:00:00Z"))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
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
  const healthy = routeSummary();

  it("accepts canonical slash normalization but rejects healthy wrong routes and origins", () => {
    expect(assertRouteSummary({ ...healthy, finalUrl: "https://pharos.watch/cemetery" }, strictTouch)).toEqual([]);
    for (const finalUrl of ["https://pharos.watch/", "https://example.com/cemetery/"]) {
      expect(assertRouteSummary({ ...healthy, finalUrl }, strictTouch)).toEqual([expect.stringContaining("unexpected destination")]);
    }
  });

  it("accepts only the documented coin-preserving yield fallback", () => {
    const routeUrl = "https://pharos.watch/stablecoin/usdc-circle/yield/";
    expect(assertRouteSummary({ ...healthy, routeUrl, finalUrl: "https://pharos.watch/yield/coin/?id=usdc-circle" }, strictTouch)).toEqual([]);
    expect(assertRouteSummary({ ...healthy, routeUrl, finalUrl: "https://pharos.watch/yield/" }, strictTouch)).toHaveLength(1);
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
        scanTableGeometry: false, scanTouchTargets: false, viewport: { width: 390, height: 844 },
      });
      expect(summary.finalUrl).toBe(`${url}/`);
      expect(assertRouteSummary(summary, strictTouch)).toEqual([expect.stringContaining("unexpected destination")]);
    });
  });
});

describe("mobile hydration signals", () => {
  const healthy = routeSummary({
    routeUrl: "https://pharos.watch/stablecoin/usdt-tether/",
    finalUrl: "https://pharos.watch/stablecoin/usdt-tether/",
  });

  function fakePage() {
    const handlers = new Map<string, Set<(arg: unknown) => void>>();
    return {
      on: (event: string, handler: (arg: unknown) => void) => { handlers.set(event, (handlers.get(event) ?? new Set()).add(handler)); },
      off: (event: string, handler: (arg: unknown) => void) => { handlers.get(event)?.delete(handler); },
      emit: (event: string, arg: unknown) => handlers.get(event)?.forEach((handler) => handler(arg)),
      count: (event: string) => handlers.get(event)?.size ?? 0,
    };
  }
  const consoleMessage = (type: string, text: string) => ({ type: () => type, text: () => text });
  const captureMessages = (emit: (page: ReturnType<typeof fakePage>) => void) => {
    const page = fakePage();
    const sink: Array<{ type: string; text: string; fatal: boolean }> = [];
    attachRuntimeMessageListeners(page, sink);
    emit(page);
    return sink;
  };

  it("fails on fatal hydration console and page errors even though the HTML is readable", () => {
    const sink = captureMessages((page) => {
      page.emit("console", consoleMessage("error", "Hydration failed because the server rendered HTML didn't match"));
      page.emit("pageerror", new Error("Minified React error #418"));
    });
    expect(assertRouteSummary(healthy, { ...strictTouch, consoleMessages: sink })).toEqual([expect.stringContaining("fatal runtime errors=2")]);
  });

  it("keeps ordinary warnings and API 503 messages advisory", () => {
    const sink = captureMessages((page) => {
      page.emit("console", consoleMessage("warning", "deprecated API"));
      page.emit("console", consoleMessage("error", "API request returned 503"));
      page.emit("pageerror", new Error("ordinary uncaught"));
    });
    expect(assertRouteSummary(healthy, { ...strictTouch, consoleMessages: sink })).toEqual([]);
    expect(getConsoleScanOutcome(sink).errors).toHaveLength(2);
  });

  it("classifies the complete text before truncating the displayed copy", () => {
    const sink = captureMessages((page) => {
      page.emit("console", consoleMessage("error", `${"x".repeat(400)} ChunkLoadError: Loading chunk 7 failed`));
    });
    expect(sink[0].text).toHaveLength(240);
    expect(sink[0].fatal).toBe(true);
    expect(assertRouteSummary(healthy, { ...strictTouch, consoleMessages: sink })).toHaveLength(1);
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
  const cemetery = routeSummary();
  const decoderError = classifyRuntimeMessage(
    "pageerror",
    `TypeError: o.href.indexOf is not a function\n${"    at frame (https://pharos.watch/_next/x.js:1:1)\n".repeat(8)}` +
      "    at https://pharos.watch/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js:1:120",
  );
  const checkSummary = (summary: ReturnType<typeof routeSummary>, consoleMessages: ReturnType<typeof classifyRuntimeMessage>[]) =>
    assertRouteSummary(summary, { consoleMessages, strictTouchTargets: true });

  it("passes a healthy Cemetery capture with ordinary advisory console noise", () => {
    expect(checkSummary(cemetery, [
      classifyRuntimeMessage("warning", "Image with src /chains/foo.png has either width or height modified"),
      classifyRuntimeMessage("error", "Failed to load resource: the server responded with a status of 503 ()"),
    ])).toEqual([]);
  });

  it("fails an injected decoder error, including when it surfaces only as a console warning", () => {
    expect(checkSummary(cemetery, [decoderError])).toEqual([expect.stringContaining("fatal runtime errors=1")]);
    expect(checkSummary(cemetery, [classifyRuntimeMessage("warning", "Uncaught TypeError: e.href.indexOf is not a function")]))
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
    expect(checkSummary(cemetery, [decoderError, decoderError])).toEqual([expect.stringContaining("fatal runtime errors=1")]);
  });

  it("keeps the generic fatal matcher and leaves non-Cemetery nonfatal errors advisory", () => {
    const flows = routeSummary({ routeUrl: "https://pharos.watch/flows/", finalUrl: "https://pharos.watch/flows/" });
    expect(checkSummary(flows, [classifyRuntimeMessage("error", "TypeError: Cannot read properties of undefined (reading 'map')")])).toEqual([]);
    expect(checkSummary(flows, [classifyRuntimeMessage("error", "Uncaught Error: Minified React error #418; visit https://react.dev")]))
      .toEqual([expect.stringContaining("fatal runtime errors=1")]);
  });
});

describe("smoke-runtime CLI helpers", () => {
  const mockServer = () => Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
  });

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
      await expect(resolveStaticExportPort("127.0.0.1", { env: { STATIC_EXPORT_PORT: String(address.port) } })).rejects.toThrow("already in use");
    } finally {
      await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each(["error", "exit"])("fails owned-server readiness on early child %s without probing another listener", async (event) => {
    const server = mockServer();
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
    const server = mockServer();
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
    await expect(retrySmokeOperation(operation, { retries: 2, shouldRetry: (() => retryable) as () => true, sleepImpl })).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledTimes(attempts);
    expect(sleepImpl).toHaveBeenCalledTimes(sleeps);
  });
});

const loc = "https://pharos.watch/stablecoin/usdt-tether/";
const selfCanonicalHtml = `<html><head><link rel="canonical" href="${loc}"></head><body>Stablecoin</body></html>`;

describe("live sitemap document admission", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("checks conditional HTML and ignores only excluded failure copy", async () => {
    vi.stubGlobal("fetch", async (_: string, { headers }: { headers: Record<string, string> }) =>
      headers["If-None-Match"] === '"a"' ? new Response(null, { status: 304 }) : new Response("", {
        headers: { "content-type": "text/html", "cache-control": "must-revalidate", etag: '"a"', age: "0" },
      }));
    const errors: string[] = [];
    await checkHtmlCache(loc, "/", errors);
    expect(errors).toEqual([]);
    const main = makeFixture("<main><div data-nosnippet>Refresh failed</div>Failed to load this dataset</main>").win.document.querySelector("main");
    expect(readSnippetState(main, true).leak).toBe("Failed to load this dataset");
  });

  async function runSitemapCheck(response: Response) {
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    const errors: string[] = [];
    await checkSitemapUrls([loc], Number.POSITIVE_INFINITY, errors);
    return { errors, fetchMock };
  }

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
    const response = new Response(new TextEncoder().encode(body), { headers: contentType ? { "Content-Type": contentType } : {} });
    const cancel = vi.spyOn(response.body!, "cancel");
    const { errors } = await runSitemapCheck(response);
    expect(errors).toEqual([`${loc}: sitemap URL has unexpected Content-Type (${contentType ?? "missing"})`]);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["text/html", "Text/HTML; charset=utf-8"])("accepts indexable self-canonical %s", async (contentType) => {
    const { errors } = await runSitemapCheck(new Response(selfCanonicalHtml, { headers: { "Content-Type": contentType } }));
    expect(errors).toEqual([]);
  });

  it.each(["meta", "header"])("rejects HTML noindexed by %s", async (source) => {
    const html = source === "meta" ? selfCanonicalHtml.replace("</head>", '<meta name="robots" content="noindex"></head>') : selfCanonicalHtml;
    const { errors } = await runSitemapCheck(new Response(html, { headers: { "Content-Type": "text/html", ...(source === "header" ? { "X-Robots-Tag": "noindex" } : {}) } }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("noindexed");
  });

  it("rejects HTML whose canonical does not match its sitemap URL", async () => {
    const { errors } = await runSitemapCheck(new Response(selfCanonicalHtml.replace(loc, "https://pharos.watch/"), { headers: { "Content-Type": "text/html" } }));
    expect(errors).toEqual([`${loc}: sitemap URL canonical must match itself (got https://pharos.watch/)`]);
  });

  it("rejects redirects without following them and cancels their bodies", async () => {
    const response = new Response("Moved", { status: 301, headers: { Location: "https://pharos.watch/" } });
    const cancel = vi.spyOn(response.body!, "cancel");
    const { errors, fetchMock } = await runSitemapCheck(response);
    expect(errors).toEqual([`${loc}: sitemap URL redirects with 301`]);
    expect(fetchMock).toHaveBeenCalledWith(loc, expect.objectContaining({ redirect: "manual" }));
    expect(cancel).toHaveBeenCalledOnce();
  });
});
