import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  BUDGETS,
  capture,
  captureReleaseIdentity,
  countFailedJsonRequests,
  LONG_DWELL_VIEWPORT,
  MAX_DIAGNOSTIC_BODY_BYTES,
  MAX_DIAGNOSTIC_ERRORS,
  MOBILE_ONLY_ROUTES,
  parseDiagnosticReason,
  parseProbeCliOptions,
  scopedRouteFamily,
  sessionCls,
  validatedCoinId,
  VIEWPORTS,
  violations,
  v9RouteFamily,
} from "../probe-page-performance.mjs";

const ORIGIN = "https://pharos.watch";
const siteData = (path: string) => `${ORIGIN}/_site-data/${path}`;
const evaluate = async (run: () => unknown) => run();
const stubPerf = (perf: object = {}) => vi.stubGlobal("window", {
  __pharosPerf: { shifts: [], bannerClearAt: null, bannerSeenAt: null, bannerVisible: false, ...perf },
});
function cdpStub(send: (name: string, params?: { requestId?: string }) => Promise<object>) {
  const listeners = new Map<string, (event: object) => void>();
  return {
    cdp: { on: (name: string, listener: (event: object) => void) => listeners.set(name, listener), send },
    emit: (name: string, event: object) => listeners.get(`Network.${name}`)!(event),
  };
}

describe("production performance probe", () => {
  beforeEach(() => {
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("covers scaled desktop widths and a real mobile DPR", () => {
    expect(VIEWPORTS).toEqual([
      { width: 1440, height: 1000, dpr: 1 }, { width: 1920, height: 960, dpr: 2 },
      { width: 2560, height: 1300, dpr: 1.5 }, { width: 3072, height: 1600, dpr: 1.25 },
      { width: 390, height: 844, dpr: 3 }, { width: 412, height: 915, dpr: 3 },
    ]);
    expect(MOBILE_ONLY_ROUTES).toEqual(["/depeg/", "/safety-scores/", "/stablecoins/"]);
    expect(BUDGETS.clsMobile).toBe(0.10);
    expect(BUDGETS.cls).toBe(0.5);
  });
  it("matches the explicit full/table/detail V9 family by pathname and rejects lookalikes", () => {
    expect(v9RouteFamily("https://pharos.watch/api/report-cards/v9")).toBe("v9");
    expect(v9RouteFamily("https://pharos.watch/api/report-cards/v9?x=1")).toBe("v9");
    expect(v9RouteFamily(siteData("report-cards/v9-table?stablecoin=usdc-circle&freshness=operands"))).toBe("v9-table");
    expect(v9RouteFamily(siteData("report-cards/v9-detail/?stablecoin=usdc-circle"))).toBe("v9-detail");
    expect(v9RouteFamily("https://api.pharos.watch/api/report-cards/v9-detail?stablecoin=usdt-tether")).toBe("v9-detail");
    for (const lookalike of [
      "https://pharos.watch/api/report-cards/v9-detail-extra",
      "https://pharos.watch/api/report-cards/v9-tableau",
      "https://pharos.watch/api/report-cards/v9x",
      "https://pharos.watch/api/report-cards/v9/extra",
      "https://pharos.watch/api/report-cards/v10",
    ]) {
      expect(v9RouteFamily(lookalike)).toBeNull();
    }
  });
  it("classifies only coin-scoped same-origin transports and validates registry coin IDs", () => {
    expect(scopedRouteFamily(siteData("yield-rankings-coin?stablecoin=usdc-circle"))).toBe("yield-rankings-coin");
    expect(scopedRouteFamily(siteData("dex-liquidity-coin?stablecoin=usdc-circle"))).toBe("dex-liquidity-coin");
    expect(scopedRouteFamily(siteData("redemption-backstop-coin?stablecoin=usdc-circle"))).toBe("redemption-backstop-coin");
    expect(scopedRouteFamily(siteData("report-cards/v9-detail?stablecoin=usdc-circle"))).toBe("report-cards/v9-detail");
    expect(scopedRouteFamily(siteData("report-cards/v9"))).toBeNull();
    expect(scopedRouteFamily(siteData("stablecoins"))).toBeNull();
    expect(validatedCoinId(siteData("yield-rankings-coin?stablecoin=usdc-circle"))).toBe("usdc-circle");
    expect(validatedCoinId(siteData("yield-rankings-coin?stablecoin=not-a-registry-coin"))).toBe("unknown");
    expect(validatedCoinId(siteData("yield-rankings-coin?stablecoin="))).toBe("unknown");
    expect(validatedCoinId(siteData("yield-rankings-coin"))).toBe("unknown");
  });
  it("parses only whitelisted reasons and marks malformed error payloads", () => {
    expect(parseDiagnosticReason('{"error":"Yield coin projection unavailable","reason":"yield-cohort-preparing"}')).toEqual({
      reason: "yield-cohort-preparing", malformed: false,
    });
    expect(parseDiagnosticReason('{"error":"Canonical V9 projection is unavailable"}')).toEqual({ reason: null, malformed: false });
    expect(parseDiagnosticReason('{"reason":42}')).toEqual({ reason: null, malformed: true });
    expect(parseDiagnosticReason('{"reason":"../../etc/passwd"}')).toEqual({ reason: null, malformed: true });
    expect(parseDiagnosticReason(JSON.stringify({ reason: "x".repeat(121) }))).toEqual({ reason: null, malformed: true });
    expect(parseDiagnosticReason("not json")).toEqual({ reason: null, malformed: true });
  });
  it("records release identity only when the environment supplies it", () => {
    expect(captureReleaseIdentity({})).toBeNull();
    expect(captureReleaseIdentity({ GITHUB_SHA: "abc123", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2" })).toEqual({
      commit: "abc123", runId: "42", runAttempt: "2",
    });
    expect(captureReleaseIdentity({ GITHUB_SHA: "  " })).toBeNull();
  });
  it.each([
    ["ignores a 200 abort after an earlier completed same-URL request", [{ status: 304 }, { status: 200, error: "net::ERR_ABORTED" }], 0, 1],
    ["fails a first-request abort", [{ status: 200, error: "net::ERR_ABORTED" }], 1, 0],
    ["fails a non-200 abort", [{ status: 200 }, { status: 503, error: "net::ERR_ABORTED" }], 1, 0],
    ["fails a header-less abort", [{ status: 200 }, { error: "net::ERR_ABORTED" }], 1, 0],
    ["fails an abort whose prior same-URL request failed", [{ status: 500 }, { status: 200, error: "net::ERR_ABORTED" }], 2, 0],
    ["fails an abort whose prior same-URL request never finished", [{ status: 200, end: undefined }, { status: 200, error: "net::ERR_ABORTED" }], 2, 0],
    ["fails other errors after a completed request", [{ status: 200 }, { status: 200, error: "net::ERR_FAILED" }], 1, 0],
    ["fails an abort after a different URL completed", [{ status: 200, url: "/_site-data/b" }, { status: 200, error: "net::ERR_ABORTED" }], 1, 0],
  ])("%s", (_name, rows, failedRequests, ignoredAbortedRequests) => {
    const json = rows.map((row) => ({ url: "/_site-data/a", end: row.error ? undefined : 2, ...row }));
    expect(countFailedJsonRequests(json)).toEqual({ failedRequests, ignoredAbortedRequests });
  });

  it("uses largest CLS session instead of summing a long dwell", () => {
    expect(sessionCls([{ time: 100, value: 0.1 }, { time: 800, value: 0.1 }, { time: 3000, value: 0.15 }])).toBeCloseTo(0.2);
    expect(sessionCls(Array.from({ length: 8 }, (_, i) => ({ time: i * 900, value: 0.1 })))).toBeCloseTo(0.6);
    expect(sessionCls([{ time: 100, value: 0.1 }, { time: 1100, value: 0.2 }])).toBeCloseTo(0.2);
    expect(sessionCls(Array.from({ length: 7 }, (_, i) => ({ time: 100 + i * 900, value: 0.1 })))).toBeCloseTo(0.6);
    expect(sessionCls([])).toBe(0);
  });
  it("keeps unobserved V9 and banner timings nullable without inventing a pass/fresh claim", () => {
    const row = { jsonBytes: 0, requests: 1, v9WaitMs: null, bannerClearMs: null, cls: 0, bannerVisible: false, failedRequests: 0 };
    expect(violations(row)).toEqual([]);
    expect(violations({ ...row, requests: BUDGETS.requests + 1 })).toContain(`requests=${BUDGETS.requests + 1} > ${BUDGETS.requests}`);
    expect(violations({ ...row, bannerVisible: true })[0]).toContain("inspect producer health");
    expect(violations({ ...row, failedRequests: 1 })).toContain("1 JSON requests failed");
    expect(violations({ ...row, viewport: VIEWPORTS[4], cls: 0.12,
      clsConfirmation: { ...row, cls: 0.05, violations: ["1 JSON requests failed"] } })).toEqual(["CLS re-capture: 1 JSON requests failed"]);
  });
  it("keeps long-dwell correctness and timing failures while relaxing only cumulative budgets", () => {
    const row = { dwellMs: 1_800_000, jsonBytes: BUDGETS.jsonBytes + 1, requests: BUDGETS.requests + 1,
      v9WaitMs: BUDGETS.v9WaitMs + 1, bannerClearMs: BUDGETS.bannerClearMs + 1,
      cls: BUDGETS.cls + 0.1, bannerVisible: true, failedRequests: 2 };
    expect(violations(row)).toEqual([
      `v9WaitMs=${row.v9WaitMs} > ${BUDGETS.v9WaitMs}`,
      `bannerClearMs=${row.bannerClearMs} > ${BUDGETS.bannerClearMs}`,
      "detail banner still visible at observation end (not proof of a performance defect; inspect producer health)",
      "2 JSON requests failed",
    ]);
    expect(violations({ ...row, dwellMs: 60_000 })).toHaveLength(6);
    expect(violations({ ...row, bannerVisible: false })).toContain(`cls=${row.cls} > ${BUDGETS.cls}`);
    expect(violations({ ...row, v9WaitMs: null, bannerClearMs: null, cls: 0,
      bannerVisible: false, failedRequests: 0 })).toEqual([]);
  });
  it("runs long dwell in the tall scaled-desktop lane that admits rankings", () => {
    expect(LONG_DWELL_VIEWPORT).toEqual({ width: 3072, height: 1600, dpr: 1.25 });
  });
  it("retains correctness violations in the completed long-dwell capture result", async () => {
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", "probe-test-key");
    const addCookies = vi.fn();
    let now = 0;
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    stubPerf({ shifts: [{ time: 100, value: 0.6 }], bannerSeenAt: 10, bannerVisible: true });
    const { cdp, emit } = cdpStub(async () => ({ metrics: [{ name: "JSHeapUsedSize", value: 1000 }] }));
    const page = {
      goto: async () => {
        expect(addCookies).toHaveBeenCalledOnce();
        emit("requestWillBeSent", {
          requestId: "poll", request: { url: siteData("stablecoins") }, timestamp: 1,
        });
        emit("responseReceived", {
          requestId: "poll", response: { mimeType: "application/json", status: 503 }, timestamp: 2,
        });
        emit("dataReceived", { requestId: "poll", dataLength: BUDGETS.jsonBytes + 1 });
        emit("loadingFinished", { requestId: "poll", timestamp: 3 });
        return { status: () => 200 };
      },
      waitForTimeout: async (ms: number) => { now += ms; },
      evaluate,
    };
    const close = vi.fn();
    const browser = { newContext: async () => ({
      addCookies, addInitScript: async () => {}, newPage: async () => page, newCDPSession: async () => cdp, close,
    }) };
    const row = await capture(browser, ORIGIN, "/", LONG_DWELL_VIEWPORT, 901_000);
    expect(row.jsonBytes).toBe(BUDGETS.jsonBytes + 1);
    expect(row.violations).toEqual([
      "detail banner still visible at observation end (not proof of a performance defect; inspect producer health)",
      "1 JSON requests failed",
    ]);
    expect(close).toHaveBeenCalledOnce();
    expect(addCookies).toHaveBeenCalledTimes(2);
    expect(addCookies.mock.calls[0][0][0]).toMatchObject({ domain: "pharos.watch", path: "/_site-data", secure: true, httpOnly: true, sameSite: "Strict" });
    expect(addCookies.mock.calls[1][0][0].value).not.toBe(addCookies.mock.calls[0][0][0].value);
  });
  it.each([
    { name: "confirms a repeated mobile breach once", mobile: true, cls: 0.12, confirmation: 0.13, banner: false, confirmBanner: false, failsCls: true },
    { name: "accepts a clean mobile confirmation", mobile: true, cls: 0.12, confirmation: 0.05, banner: false, confirmBanner: false, failsCls: false },
    { name: "keeps confirmation producer failures without blaming CLS", mobile: true, cls: 0.12, confirmation: 0.13, banner: false, confirmBanner: true, failsCls: false },
    { name: "confirms the exclusive mobile boundary", mobile: true, cls: 0.10, confirmation: 0.10, banner: false, confirmBanner: false, failsCls: true },
    { name: "keeps sub-tripwire desktop CLS without re-capturing", mobile: false, cls: 0.12, confirmation: null, banner: false, confirmBanner: false, failsCls: false },
    { name: "keeps the desktop tripwire without re-capturing", mobile: false, cls: 0.6, confirmation: null, banner: false, confirmBanner: false, failsCls: true },
    { name: "keeps initial producer failures without blaming CLS or re-capturing", mobile: true, cls: 0.6, confirmation: null, banner: true, confirmBanner: false, failsCls: false },
  ])("$name", async ({ mobile, cls, confirmation, banner, confirmBanner, failsCls }) => {
    let now = 0;
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const close = vi.fn();
    const newContext = vi.fn(async () => {
      const second = newContext.mock.calls.length === 2;
      if (second) expect(close).toHaveBeenCalledTimes(1);
      stubPerf({
        shifts: [{ time: 100, value: second ? confirmation : cls }],
        bannerVisible: second ? confirmBanner : banner,
      });
      return {
        addInitScript: async () => {}, close,
        newPage: async () => ({
          goto: async () => ({ status: () => 200 }),
          waitForTimeout: async (ms: number) => { now += ms; },
          evaluate,
        }),
        newCDPSession: async () => ({ on: () => {}, send: async () => ({ metrics: [] }) }),
      };
    });
    const viewport = mobile ? VIEWPORTS[4] : VIEWPORTS[0];
    const row = await capture({ newContext }, ORIGIN, "/", viewport, 30_000);
    expect(newContext).toHaveBeenCalledTimes(confirmation === null ? 1 : 2);
    expect(close).toHaveBeenCalledTimes(newContext.mock.calls.length);
    expect(row.cls).toBe(cls);
    expect(row.clsConfirmation?.cls ?? null).toBe(confirmation);
    expect(row.violations.some((failure: string) => failure.startsWith("cls"))).toBe(failsCls);
    expect(row.violations.some((failure: string) => failure.includes("inspect producer health"))).toBe(banner || confirmBanner);
    if (confirmation !== null && failsCls) expect(row.violations).toContain(`clsMobile=${cls} (re-capture ${confirmation}) >= 0.1`);
    expect(row.clsConfirmation?.clsConfirmation).toBeUndefined();
  });
  it("preserves cache and detects a Pages release transition during the warm visit", async () => {
    const commit = "a".repeat(40);
    const nextCommit = "b".repeat(40);
    let servedCommit = commit;
    const get = vi.fn(async () => ({ ok: () => true, json: async () => ({ commit: servedCommit }) }));
    const states = [0.04, 0.10].map((value) => ({
      shifts: [{ time: 100, value }], topLayoutShifts: [{ time: 100, value, sources: [] }],
    }));
    const goto = vi.fn(async (url: string) => {
      if (url !== "about:blank") {
        vi.stubGlobal("window", { __pharosPerf: states.shift() });
        if (!states.length) servedCommit = nextCommit;
      }
      return { status: () => 200 };
    });
    const send = vi.fn(async (_command: string) => ({ metrics: [] }));
    const newContext = vi.fn(async () => ({
      request: { get }, addInitScript: async () => {}, close: async () => {},
      newCDPSession: async () => ({ on: () => {}, send }),
      newPage: async () => ({ goto, waitForTimeout: async () => {}, evaluate }),
    }));
    const cold = await capture({ newContext }, ORIGIN, "/", VIEWPORTS[5], 0, false, true, true);
    expect(newContext).toHaveBeenCalledOnce();
    expect(goto.mock.calls.map(([url]) => url)).toEqual(["https://pharos.watch/", "about:blank", "https://pharos.watch/"]);
    expect(send.mock.calls.flat().filter((command) => command === "Network.clearBrowserCache")).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(4);
    expect(get).toHaveBeenCalledWith("https://pharos.watch/__pharos_release.json", expect.any(Object));
    expect(cold).toMatchObject({ visit: "cold", servedPagesCommit: commit, releaseTransition: "stable", cls: 0.04, violations: [] });
    expect(cold.warmRepeat).toMatchObject({
      visit: "warm", servedPagesCommit: null, servedPagesCommitBefore: commit, servedPagesCommitAfter: nextCommit,
      releaseTransition: "ambiguous", topLayoutShifts: [{ time: 100, value: 0.10, sources: [] }],
      violations: ["clsMobile=0.1 >= 0.1"],
    });
  });

  it.each([0, 100])("requires a rendered banner before attributing CLS to producer health (height %s)", async (height) => {
    const perfWindow = { __pharosPerf: { bannerVisible: false } };
    vi.stubGlobal("window", perfWindow);
    vi.stubGlobal("document", { body: {}, querySelectorAll: () => [{
      getAttribute: () => "stale", getBoundingClientRect: () => ({ height }),
    }] });
    vi.stubGlobal("PerformanceObserver", class { observe() {} });
    vi.stubGlobal("setInterval", (observe: () => void) => observe());
    const browser = { newContext: async () => ({
      addInitScript: async (install: () => void) => install(), close: async () => {},
      newPage: async () => ({
        goto: async () => ({ status: () => 200 }), waitForTimeout: async () => {},
        evaluate,
      }),
      newCDPSession: async () => ({ on: () => {}, send: async () => ({ metrics: [] }) }),
    }) };
    const row = await capture(browser, ORIGIN, "/", VIEWPORTS[4], 0);
    expect(row.bannerVisible).toBe(height > 0);
    expect(row.violations.some((failure: string) => failure.includes("inspect producer health"))).toBe(height > 0);
  });

  function diagnosticHarness(
    events: Array<{ requestId: string; url: string; status: number; headers?: Record<string, string>; timestamp?: number }>,
    bodies: Record<string, { body: string; base64Encoded?: boolean } | Error>,
  ) {
    const order: string[] = [];
    const bodyReads: string[] = [];
    const goto = vi.fn();
    const close = vi.fn(async () => { order.push("close"); });
    const { cdp, emit } = cdpStub(async (name, params) => {
      if (name === "Network.getResponseBody") {
        const requestId = params!.requestId!;
        bodyReads.push(requestId);
        order.push(`body:${requestId}`);
        const entry = bodies[requestId];
        if (entry instanceof Error) throw entry;
        return { body: entry?.body ?? "", base64Encoded: entry?.base64Encoded ?? false };
      }
      return { metrics: [] };
    });
    const page = {
      goto: async (url: string) => {
        goto(url);
        for (const event of events) {
          emit("requestWillBeSent", { requestId: event.requestId, request: { url: event.url }, timestamp: event.timestamp ?? 1 });
          emit("responseReceived", { requestId: event.requestId,
            response: { mimeType: "application/json", status: event.status, headers: event.headers ?? {} },
            timestamp: (event.timestamp ?? 1) + 0.25 });
          emit("dataReceived", { requestId: event.requestId, dataLength: 100 });
          emit("loadingFinished", { requestId: event.requestId, timestamp: (event.timestamp ?? 1) + 1 });
        }
        return { status: () => 200 };
      },
      waitForTimeout: async () => {},
      evaluate,
    };
    const browser = { newContext: async () => ({
      addInitScript: async () => {}, newPage: async () => page, newCDPSession: async () => cdp, close,
    }) };
    return { browser, bodyReads, close, goto, order };
  }

  it("retains bounded same-origin scoped error diagnostics without re-fetching or reading success bodies", async () => {
    using _clock = vi.spyOn(Date, "now").mockReturnValue(0);
    stubPerf();
    const oversized = `{"error":"Yield coin projection unavailable","reason":"yield-cohort-preparing"}${" ".repeat(MAX_DIAGNOSTIC_BODY_BYTES)}`;
    const harness = diagnosticHarness([
      { requestId: "ok", url: siteData("yield-rankings-coin?stablecoin=usdc-circle"), status: 200 },
      { requestId: "bad", url: siteData("report-cards/v9-detail?stablecoin=usdc-circle&Secret=do-not-keep"),
        status: 503, timestamp: 3,
        headers: { "Retry-After": "1", "X-Safety-Score-Generation": "report-cards:v9:v1:abc", "Set-Cookie": "private" } },
      { requestId: "other-origin", url: "https://api.pharos.watch/api/yield-rankings-coin?stablecoin=usdc-circle", status: 503, timestamp: 4 },
      { requestId: "all-cohort", url: siteData("report-cards/v9"), status: 503, timestamp: 5 },
    ], { bad: { body: oversized } });
    const row = await capture(harness.browser, ORIGIN, "/stablecoin/usdc-circle/", VIEWPORTS[0], 0);
    expect(harness.goto).toHaveBeenCalledOnce();
    expect(harness.bodyReads).toEqual(["bad"]);
    expect(harness.order.indexOf("body:bad")).toBeLessThan(harness.order.indexOf("close"));
    expect(row.scopedDiagnostics).toEqual([{
      endpoint: "/_site-data/report-cards/v9-detail",
      coinId: "usdc-circle",
      status: 503,
      reason: "yield-cohort-preparing",
      reasonMalformed: false,
      retryAfter: "1",
      served: { "retry-after": "1", "x-safety-score-generation": "report-cards:v9:v1:abc" },
      responseTimeMs: 250,
      body: { status: "read", truncated: true, error: null },
      capturedAt: expect.any(String),
      release: captureReleaseIdentity(),
    }]);
    expect(row.scopedDiagnosticsOmitted).toBe(0);
    expect(row.scopedDiagnosticsError).toBeNull();
    expect(row.v9Requests).toBe(2);
    expect(row.capturedAt).toEqual(expect.any(String));
  });

  it("records a failed error-body read explicitly and keeps later diagnostics", async () => {
    using _clock = vi.spyOn(Date, "now").mockReturnValue(0);
    stubPerf();
    const harness = diagnosticHarness([
      { requestId: "gone", url: siteData("yield-rankings-coin?stablecoin=usdc-circle"), status: 503, timestamp: 1 },
      { requestId: "malformed", url: siteData("dex-liquidity-coin?stablecoin=not-a-coin"), status: 503, timestamp: 2 },
    ], {
      gone: new Error("No resource with given identifier"),
      malformed: { body: '{"reason":42}' },
    });
    const row = await capture(harness.browser, ORIGIN, "/", VIEWPORTS[0], 0);
    expect(row.scopedDiagnostics).toHaveLength(2);
    expect(row.scopedDiagnostics[0]).toMatchObject({
      endpoint: "/_site-data/yield-rankings-coin", coinId: "usdc-circle",
      body: { status: "failed", truncated: false, error: "No resource with given identifier" },
    });
    expect(row.scopedDiagnostics[1]).toMatchObject({
      endpoint: "/_site-data/dex-liquidity-coin", coinId: "unknown",
      reason: null, reasonMalformed: true, body: { status: "read", truncated: false },
    });
    expect(harness.close).toHaveBeenCalledOnce();
  });

  it("caps error diagnostics per capture and reports the omitted count", async () => {
    using _clock = vi.spyOn(Date, "now").mockReturnValue(0);
    stubPerf();
    const total = MAX_DIAGNOSTIC_ERRORS + 5;
    const harness = diagnosticHarness(Array.from({ length: total }, (_, index) => ({
      requestId: `bad-${index}`,
      url: siteData("yield-rankings-coin?stablecoin=usdc-circle"),
      status: 503,
      timestamp: index,
    })), Object.fromEntries(Array.from({ length: total }, (_, index) => [
      `bad-${index}`, { body: '{"reason":"yield-cohort-preparing"}' },
    ])));
    const row = await capture(harness.browser, ORIGIN, "/", VIEWPORTS[0], 0);
    expect(harness.bodyReads).toHaveLength(MAX_DIAGNOSTIC_ERRORS);
    expect(row.scopedDiagnostics).toHaveLength(MAX_DIAGNOSTIC_ERRORS);
    expect(row.scopedDiagnosticsOmitted).toBe(5);
  });

  it("supports --dwell-only with --dwell-seconds and gates 30-minute dwell strictly on manual workflow_dispatch opt-in", () => {
    expect(parseProbeCliOptions(["--dwell-only", "--dwell-seconds", "1800", "--out", ".tmp/page-dwell.json"])).toMatchObject({
      help: false,
      dwellOnly: true,
      dwellMs: 1_800_000,
      out: ".tmp/page-dwell.json",
    });
    expect(() => parseProbeCliOptions(["--dwell-only"])).toThrow(/--dwell-only requires --dwell-seconds/);

    const workflow = parseYaml(readFileSync(".github/workflows/production-canaries.yml", "utf8")) as {
      jobs: Record<string, {
        needs?: string[];
        if?: string;
        steps?: Array<{ name?: string; if?: string; run?: string; "continue-on-error"?: boolean; with?: Record<string, string> }>;
      }>;
    };
    expect(workflow.jobs.incident.needs).toEqual(["api-and-transport", "pages-browser", "signals", "safe-browsing"]);
    const browserSteps = workflow.jobs["pages-browser"].steps ?? [];
    const matrixStep = browserSteps.find((step) => step.name === "Capture home and detail viewport matrix");
    expect(matrixStep?.run).toBe("node scripts/maintenance/probe-page-performance.mjs");
    expect(matrixStep?.run).not.toContain("--dwell-seconds");
    const dwellStep = browserSteps.find((step) => step.run?.includes("--dwell-only --dwell-seconds 1800"));
    expect(dwellStep).toBeDefined();
    expect(dwellStep?.if).toContain("github.event_name == 'workflow_dispatch' && inputs.include_dwell == true");
    const seoStep = browserSteps.find((step) => step.run?.includes("check-seo-live-smoke.mjs"));
    expect(seoStep).toBeDefined();
    expect(seoStep?.["continue-on-error"]).not.toBe(true);
    expect(workflow.jobs["page-dwell"]).toBeUndefined();
    expect(workflow.jobs.incident.steps?.some((step) => step.with?.key === "production-canaries")).toBe(true);
  });
});
