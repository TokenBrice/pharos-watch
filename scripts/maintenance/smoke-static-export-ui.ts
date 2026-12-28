#!/usr/bin/env node

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type Page, type Request, type Route } from "playwright";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { projectV9Detail } from "@shared/lib/report-cards-v9-projections";
import { toSiteDataPath } from "@shared/lib/site-data-lane";
import { ReportCardsV9CurrentResponseSchema } from "@shared/types/report-cards-v9-current";
import type { PagesDomManifest, PagesDomManifestRoute } from "../ci/diff-pages-dom-manifest";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { launchChromiumBrowser } from "../lib/smoke-runtime.mjs";
import { loadSafetyScoresReplay } from "../lib/safety-scores-replay";
import { createStaticExportServer, type StaticExportReplayEntry } from "./serve-static-export";

const USAGE = "Usage: npm run smoke:static-export-ui -- [--out-dir out] --data-status degraded-data|release-snapshot [--manifest-out <path>]";
const HOST = "127.0.0.1";
const PROBE_TIMEOUT_MS = 120_000;
const LAUNCH_TIMEOUT_MS = 25_000;
const STEP_TIMEOUT_MS = 10_000;
const TETHER = "/stablecoin/usdt-tether/";
const SCENARIOS_HUB = "/learn/scenarios/";
const TETHER_SCENARIO = "/learn/scenarios/usdt-tether/";
const SCREENER = "/screener/";
const STATUS = "/status/";
const STATUS_OPERATIONAL = "All systems operational";
const STATUS_UNAVAILABLE = "The status check could not be reached.";
const REPLAY_FIXTURE_EPOCH_SEC = 1_796_256_000;
const LEGACY_MINT_BURN_SYNC_EPOCH_SEC = 1_699_999_970;
const LOOPBACK_CHROME_ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"];
const ASSET_ERROR_GLOBAL = "__pharosAssetErrors";

export const MANIFEST_FLAGSHIP_ROUTES = [
  "/",
  "/stablecoin/usdt-tether/",
  "/stablecoin/usdc-circle/",
  "/stablecoin/usde-ethena/",
  "/learn/scenarios/",
  "/learn/scenarios/usdt-tether/",
  "/safety-scores/",
  "/depeg/",
  "/yield/",
  "/chains/",
  "/compare/",
  "/liquidity/",
  "/flows/",
  "/methodology/",
  "/docs/",
] as const;

export const ASSET_LOAD_WATCHER_SCRIPT = `(() => {
  const errors = [];
  window.${ASSET_ERROR_GLOBAL} = errors;
  window.addEventListener("error", (event) => {
    const target = event.target;
    if (!target || target === window) return;
    const tag = target.tagName;
    if (tag !== "SCRIPT" && !(tag === "LINK" && /\\bstylesheet\\b/i.test(target.rel || ""))) return;
    const raw = tag === "SCRIPT" ? target.src : target.href;
    if (!raw) return;
    try {
      const url = new URL(raw, window.location.href);
      if (url.origin === window.location.origin) {
        errors.push(\`asset load error (\${tag.toLowerCase()}): \${url.pathname}\${url.search}\`);
      }
    } catch {
      errors.push(\`asset load error (\${tag.toLowerCase()}): \${raw}\`);
    }
  }, true);
})();`;

const ROUTES: Record<string, {
  heading: RegExp;
  afterShell?: (page: Page, origin: string, waitForQuiet: () => Promise<void>) => Promise<void>;
}> = {
  "/": { heading: /^Stablecoin Market Pulse$/ },
  [TETHER]: { heading: /^Tether \(USDT\)$/, afterShell: assertTetherFlagshipSections },
  [SCENARIOS_HUB]: { heading: /^How stablecoins could break$/, afterShell: assertScenariosHub },
  [TETHER_SCENARIO]: { heading: /^How could USDT break\?$/, afterShell: assertTetherScenarioDossier },
  "/depeg/": { heading: /^Depeg Tracker$/ },
  "/safety-scores/": { heading: /^Safety Scores$/ },
  [SCREENER]: { heading: /^Pharos Screener$/, afterShell: proveScreenerHydration },
  "/yield/": { heading: /^Yield Intelligence$/ },
  [STATUS]: {
    heading: /^System Status$/,
    afterShell: async (page) => {
      const main = page.getByRole("main");
      await main.getByRole("heading", { name: STATUS_OPERATIONAL, exact: true }).waitFor();
      assert.equal(await main.getByText(STATUS_UNAVAILABLE, { exact: true }).count(), 0,
        "Healthy status visit unexpectedly displayed the unavailable banner");
    },
  },
};
const HEALTH_PATHS = [API_PATHS.health(), toSiteDataPath(API_PATHS.health())];

export function parseSmokeOptions(argv: readonly string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "out-dir": { type: "string" },
      "data-status": { type: "string" },
      "manifest-out": { type: "string" },
    },
  });
  if (values.help) return null;
  const dataStatus = values["data-status"];
  if (dataStatus !== "release-snapshot" && dataStatus !== "degraded-data") {
    throw new CliUsageError("--data-status must be release-snapshot or degraded-data");
  }
  const typedDataStatus: "release-snapshot" | "degraded-data" = dataStatus;
  const manifestOut = typeof values["manifest-out"] === "string" && values["manifest-out"].trim().length > 0
    ? resolve(values["manifest-out"])
    : undefined;
  return { outDir: resolve(String(values["out-dir"] ?? "out")), dataStatus: typedDataStatus, ...(manifestOut ? { manifestOut } : {}) };
}

/**
 * Runs inside Chromium (or jsdom in unit tests). Keep every step inline without
 * nested named helper functions so tsx/esbuild never injects `__name(...)`
 * references into the browser-evaluated function body.
 */
export function collectRouteDomSnapshot(route: string): PagesDomManifestRoute {
  const main = document.querySelector("main") ?? document.body;
  const landmarkSelector = [
    "section[id]",
    "article[id]",
    "nav[id]",
    "aside[id]",
    '[role="region"][id]',
    '[role="complementary"][id]',
    "#failure-scenario",
    "#how-it-breaks",
    "#reserves",
    "#report-card",
    "#failure-map",
    "#scenario-path",
    "#scenario-steps",
    "#scenario-defenders",
    "#scenario-exposure",
    "#scenario-falsifiers",
    "#scenario-sources",
  ].join(", ");

  const landmarkSet = new Set<string>();
  const landmarkTextLengths: Record<string, number> = {};
  if (main) {
    const mainRaw = (main as HTMLElement).innerText ?? main.textContent ?? "";
    landmarkTextLengths.main = mainRaw.replace(/\s+/g, " ").trim().length;
    for (const el of main.querySelectorAll(landmarkSelector)) {
      const id = el.getAttribute("id");
      if (!id || el.closest("[hidden], .sr-only, [aria-hidden='true'], [inert]")) continue;
      let visible = true;
      if (typeof (el as HTMLElement).checkVisibility === "function") {
        try {
          visible = (el as HTMLElement).checkVisibility({ visibilityProperty: true, opacityProperty: true });
        } catch {
          visible = true;
        }
      } else if (typeof getComputedStyle === "function") {
        const style = getComputedStyle(el);
        visible = style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
      }
      if (!visible) continue;
      landmarkSet.add(id);
      const text = ((el as HTMLElement).innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
      landmarkTextLengths[id] = text.length;
    }
  }

  let routeLayoutCount = 0;
  let chartCount = 0;
  let tableCount = 0;
  let hasKeyFigures = false;

  if (main) {
    for (const el of main.querySelectorAll("[data-route-layout]")) {
      if (!el.closest("[hidden], .sr-only, [aria-hidden='true'], [inert]")) routeLayoutCount++;
    }
    for (const svg of main.querySelectorAll('svg.recharts-surface, [role="figure"] svg, figure svg')) {
      if (svg.closest("button, .lucide, .sr-only, [hidden], [aria-hidden='true'], [inert]")) continue;
      let visible = true;
      if (typeof (svg as unknown as HTMLElement).checkVisibility === "function") {
        try {
          visible = (svg as unknown as HTMLElement).checkVisibility({ visibilityProperty: true, opacityProperty: true });
        } catch {
          visible = true;
        }
      }
      if (visible) chartCount++;
    }
    for (const table of main.querySelectorAll("table")) {
      if (table.closest(".sr-only, [hidden], [aria-hidden='true'], [inert]")) continue;
      let visible = true;
      if (typeof (table as HTMLElement).checkVisibility === "function") {
        try {
          visible = (table as HTMLElement).checkVisibility({ visibilityProperty: true, opacityProperty: true });
        } catch {
          visible = true;
        }
      }
      if (visible) tableCount++;
    }
    for (const keyFigures of main.querySelectorAll('[aria-label="Key figures"], [aria-labelledby="scenario-figures-heading"]')) {
      if (!keyFigures.closest("[hidden], .sr-only, [aria-hidden='true'], [inert]")) {
        hasKeyFigures = true;
        break;
      }
    }
  }

  return {
    route,
    landmarkIds: [...landmarkSet].sort(),
    routeLayoutCount,
    chartCount,
    tableCount,
    hasKeyFigures,
    landmarkTextLengths,
  };
}

export function routeLoopbackOnly(origin: string, route: Route) {
  return new URL(route.request().url()).origin === origin ? route.continue() : route.abort("blockedbyclient");
}

export function shiftReplayTimestamps<T>(value: T, nowSec = Math.floor(Date.now() / 1000)): T {
  const delta = nowSec - REPLAY_FIXTURE_EPOCH_SEC;
  const shift = (node: unknown): unknown => {
    if (typeof node === "number") {
      if (node === LEGACY_MINT_BURN_SYNC_EPOCH_SEC) return nowSec - 60;
      if (node >= REPLAY_FIXTURE_EPOCH_SEC - 7 * 86_400 && node <= REPLAY_FIXTURE_EPOCH_SEC + 7 * 86_400) {
        return node + delta;
      }
      return node;
    }
    if (Array.isArray(node)) return node.map(shift);
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([key, entry]) => [key, shift(entry)]));
    }
    return node;
  };
  return shift(value) as T;
}

export async function watchRuntime(page: Page, origin: string, deliberateFailures: ReadonlySet<string>) {
  const { isFatalRuntimeMessage } = await import("../lib/pages-asset-smoke.mjs");
  const failures = new Set<string>();
  const observed503s = new Set<string>();
  const pending = new Set<Request>();
  let lastRequestSettled = 0;
  const classify = (request: Request) => {
    const { origin: requestOrigin, pathname } = new URL(request.url());
    if (requestOrigin !== origin) {
      if (request.redirectedFrom()) failures.add(`external redirect blocked: ${request.url()}`);
      return null;
    }
    if (["document", "script", "stylesheet"].includes(request.resourceType())
      || pathname.startsWith("/_next/") || /\.(?:m?js|css|html)$/i.test(pathname)) return "asset";
    if ((pathname.startsWith("/api/") && pathname !== "/api/") || pathname.startsWith("/_site-data/")) return "api";
    return null;
  };
  page.on("pageerror", (error) => failures.add(`pageerror: ${error.message}`));
  page.on("request", (request) => {
    const requestOrigin = new URL(request.url()).origin;
    if (requestOrigin !== origin) {
      if (request.redirectedFrom()) failures.add(`external redirect blocked: ${request.url()}`);
      return;
    }
    pending.add(request);
  });
  const settle = (request: Request) => {
    if (pending.delete(request)) lastRequestSettled = performance.now();
  };
  page.on("requestfinished", settle);
  page.on("console", (message) => {
    if (isFatalRuntimeMessage(message.text())) failures.add(`fatal console: ${message.text()}`);
  });
  page.on("response", (response) => {
    const request = response.request();
    const requestOrigin = new URL(response.url()).origin;
    if (requestOrigin !== origin) {
      if (request.redirectedFrom()) failures.add(`external redirect blocked: ${response.url()}`);
      return;
    }
    const status = response.status();
    if (status < 400) return;
    const kind = classify(request);
    if (!kind) return;
    const { pathname, search } = new URL(response.url());
    const path = pathname + search;
    const isApiRead = kind === "api" && request.method() === "GET"
      && (request.resourceType() === "fetch" || request.resourceType() === "xhr");
    if (isApiRead && status === 503 && deliberateFailures.has(path)) observed503s.add(path);
    else failures.add(`HTTP ${status} ${path}`);
  });
  page.on("requestfailed", (request) => {
    settle(request);
    const kind = classify(request);
    const failure = request.failure()?.errorText;
    // React Query can cancel a superseded read, including Status probe fan-out during mount.
    if (!kind || (kind === "api" && failure === "net::ERR_ABORTED")) return;
    const { pathname, search } = new URL(request.url());
    failures.add(`request failed ${pathname}${search}: ${failure}`);
  });
  const collectAssetLoadErrors = async () => {
    if (typeof page.evaluate !== "function") return;
    const domErrors = await page.evaluate((key) => {
      const list = (window as unknown as Record<string, unknown>)[key];
      return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : [];
    }, ASSET_ERROR_GLOBAL).catch(() => [] as string[]);
    for (const error of domErrors) failures.add(error);
  };
  const assertClean = () => {
    if (failures.size) throw new Error([...failures].slice(0, 8).join("\n"));
  };
  async function waitForQuiet() {
    const started = performance.now();
    // Let Next prefetches complete before an interaction or navigation can cancel them.
    while (pending.size > 0 || performance.now() - Math.max(started, lastRequestSettled) < 350) {
      assertClean();
      assert(performance.now() - started < STEP_TIMEOUT_MS, "First-party requests did not settle");
      await delay(50);
    }
  }
  return { observed503s, assertClean, collectAssetLoadErrors, waitForQuiet };
}

async function loadReplay(nowSec = Math.floor(Date.now() / 1000)) {
  const replay = new Map<string, StaticExportReplayEntry>(await loadSafetyScoresReplay());
  const filePath = "responses.json";
  const rawFixtures = JSON.parse(
    await readFile(new URL("./static-export-replay/responses.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  const fixtures = shiftReplayTimestamps(rawFixtures, nowSec);
  const v9 = ReportCardsV9CurrentResponseSchema.parse(fixtures[API_PATHS.reportCardsV9()]);
  for (const card of v9.cards) {
    fixtures[`${API_PATHS.reportCardsV9Detail(card.id)}&freshness=operands&payout=assets`] = projectV9Detail(v9, card.id);
  }
  for (const [path, value] of Object.entries(fixtures)) {
    const entry = { file: Buffer.from(JSON.stringify(value)), filePath };
    replay.set(path, entry);
    if (path.startsWith("/api/")) replay.set(toSiteDataPath(path), entry);
  }
  return replay;
}

async function assertShell(page: Page, origin: string, pathname: string) {
  const url = new URL(page.url());
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, pathname);
  const main = page.getByRole("main");
  await main.getByRole("heading", { level: 1, name: ROUTES[pathname].heading }).waitFor();
  const { findFrameworkErrorMarker } = await import("../lib/pages-asset-smoke.mjs");
  const marker = findFrameworkErrorMarker(await page.locator("body").innerText());
  assert(!marker, `Framework error marker: ${marker}`);
}

export async function verifyRoute(
  page: Page, origin: string, path: string,
  runtime: Awaited<ReturnType<typeof watchRuntime>>,
  afterShell = ROUTES[path]?.afterShell,
) {
  try {
    const response = await page.goto(origin + path, { waitUntil: "load" });
    assert.equal(response?.status(), 200, `Expected document HTTP 200; received ${response?.status()}`);
    assert(!response?.request().redirectedFrom(), "Unexpected document redirect");
    await runtime.collectAssetLoadErrors();
    runtime.assertClean();
    await assertShell(page, origin, path);
    await runtime.waitForQuiet();
    if (afterShell) {
      await afterShell(page, origin, runtime.waitForQuiet);
      await runtime.waitForQuiet();
    }
    await assertShell(page, origin, path === SCREENER ? TETHER : path);
    await runtime.collectAssetLoadErrors();
    runtime.assertClean();
  } catch (error) {
    try {
      await runtime.collectAssetLoadErrors();
      runtime.assertClean();
    } catch (runtimeError) {
      throw new Error(`${path}: ${String(runtimeError)}`, { cause: error });
    }
    throw new Error(`${path}: ${String(error)}`, { cause: error });
  }
}

async function assertTetherFlagshipSections(page: Page) {
  const main = page.getByRole("main");
  const failureScenario = main.locator("#failure-scenario");
  await failureScenario.waitFor({ state: "visible" });
  const routeLayouts = failureScenario.locator("[data-route-layout]");
  assert((await routeLayouts.count()) > 0, `${TETHER}: #failure-scenario is missing [data-route-layout]`);
  await failureScenario.locator("[data-route-layout]:visible").first().waitFor({ state: "visible" });
  await failureScenario.locator('[aria-label="Key figures"]').first().waitFor({ state: "visible" });

  const reserves = main.locator("#reserves");
  await reserves.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const el = document.querySelector("#reserves");
    return Boolean(el && el.getAttribute("aria-busy") !== "true" && (el.textContent ?? "").trim().length > 0);
  });

  const reportCard = main.locator("#report-card");
  await reportCard.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const el = document.querySelector("#report-card");
    return Boolean(el && !el.querySelector("[data-score-card-placeholder]") && (el.textContent ?? "").trim().length > 0);
  });
}

async function assertScenariosHub(page: Page) {
  const main = page.getByRole("main");
  await main.locator("#failure-map").waitFor({ state: "visible" });
  await main.locator(`a[href="${TETHER_SCENARIO}"]`).first().waitFor({ state: "visible" });
}

async function assertTetherScenarioDossier(page: Page) {
  const main = page.getByRole("main");
  await main.locator("#scenario-figures-heading").waitFor({ state: "visible" });
  const pathSection = main.locator("#scenario-path");
  await pathSection.waitFor({ state: "visible" });
  assert((await pathSection.locator("[data-route-layout]").count()) > 0,
    `${TETHER_SCENARIO}: #scenario-path is missing [data-route-layout]`);
  await pathSection.locator("[data-route-layout]:visible").first().waitFor({ state: "visible" });
  for (const id of ["#scenario-steps", "#scenario-defenders", "#scenario-falsifiers", "#scenario-sources"]) {
    await main.locator(id).waitFor({ state: "visible" });
  }
}

async function proveScreenerHydration(page: Page, origin: string, waitForQuiet: () => Promise<void>) {
  const main = page.getByRole("main");
  const coin = main.locator(`a[href="${TETHER}"]:visible`).first();
  const search = main.getByRole("textbox", { name: "Search stablecoins by name or ticker" });
  const empty = main.getByText("No stablecoins match these filters.", { exact: true }).filter({ visible: true });
  await coin.waitFor({ state: "visible" });
  assert.equal(await empty.count(), 0, "Screener displayed empty-results message before filtering");
  await search.fill("pharos-smoke-no-such-coin");
  await empty.first().waitFor({ state: "visible" });
  await coin.waitFor({ state: "hidden" });
  await waitForQuiet();
  await search.fill("");
  await empty.first().waitFor({ state: "hidden" });
  await coin.waitFor({ state: "visible" });
  await coin.scrollIntoViewIfNeeded();
  await waitForQuiet();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await coin.click();
  await page.waitForURL(origin + TETHER);
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart, "The screener link performed a full document navigation");
}

async function verifyStatusUnavailable(page: Page, runtime: Awaited<ReturnType<typeof watchRuntime>>) {
  const main = page.getByRole("main");
  await main.getByText(STATUS_UNAVAILABLE, { exact: true }).waitFor({ state: "visible" });
  assert.equal(await main.getByRole("heading", { name: STATUS_OPERATIONAL, exact: true }).count(), 0,
    "Status fallback still displayed operational heading during controlled HTTP 503");
  assert(runtime.observed503s.size > 0, "The status fallback did not consume the replayed health HTTP 503");
}

async function runNegativeControls(browser: Browser) {
  let rootHtml = "";
  const pages = new Map<string, { status?: number; contentType?: string; body: string }>([
    ["/_next/static/style.css", { contentType: "text/css; charset=utf-8", body: "body { color: black; }" }],
    ["/inert-screener.html", {
      body: `<!doctype html><main><h1>Pharos Screener</h1><input aria-label="Search stablecoins by name or ticker"><a href="${TETHER}">Tether</a><p>No stablecoins match these filters.</p></main>`,
    }],
    ["/reload-screener.html", {
      body: `<!doctype html><main><h1>Pharos Screener</h1><input aria-label="Search stablecoins by name or ticker"><a id="t" href="${TETHER}">Tether</a><p id="e" style="display:none">No stablecoins match these filters.</p><script>const i=document.querySelector("input"),t=document.getElementById("t"),e=document.getElementById("e");i.addEventListener("input",()=>{const miss=i.value.length>0;t.style.display=miss?"none":"inline";e.style.display=miss?"block":"none";});</script></main>`,
    }],
    [TETHER, { body: "<!doctype html><main><h1>Tether (USDT)</h1></main>" }],
    ["/healthy-during-outage.html", {
      body: `<!doctype html><main><h1>System Status</h1><h2>${STATUS_OPERATIONAL}</h2><p>${STATUS_UNAVAILABLE}</p></main><script>fetch("/_site-data/health");</script>`,
    }],
    ["/_site-data/health", { status: 503, contentType: "text/plain", body: "outage" }],
  ]);
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", `http://${HOST}`).pathname;
    if (pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(rootHtml);
      return;
    }
    const entry = pages.get(pathname);
    if (!entry) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    res.writeHead(entry.status ?? 200, { "Content-Type": entry.contentType ?? "text/html; charset=utf-8" });
    res.end(entry.body);
  });
  await new Promise<void>((done) => server.listen(0, HOST, done));
  const origin = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(2_000);
    await context.addInitScript(ASSET_LOAD_WATCHER_SCRIPT);
    await context.route("**/*", (route) => routeLoopbackOnly(origin, route));
    const cases: Array<{ name: string; run: (page: Page) => Promise<void>; expected: RegExp }> = [
      {
        name: "missing chunk",
        expected: /HTTP 404 \/_next\/static\/chunks\/missing\.js/,
        run: async (p) => {
          rootHtml = '<!doctype html><main><h1>Stablecoin Market Pulse</h1></main><script src="/_next/static/chunks/missing.js"></script>';
          const runtime = await watchRuntime(p, origin, new Set());
          await verifyRoute(p, origin, "/", runtime);
        },
      },
      {
        name: "stylesheet SRI mismatch",
        expected: /asset load error \(link\): \/_next\/static\/style\.css/,
        run: async (p) => {
          rootHtml = '<!doctype html><link rel="stylesheet" href="/_next/static/style.css" integrity="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="><main><h1>Stablecoin Market Pulse</h1></main>';
          const runtime = await watchRuntime(p, origin, new Set());
          await verifyRoute(p, origin, "/", runtime);
        },
      },
      {
        name: "uncaught pageerror",
        expected: /pageerror: negative-control-crash/,
        run: async (p) => {
          rootHtml = '<!doctype html><main><h1>Stablecoin Market Pulse</h1></main><script>throw new Error("negative-control-crash");</script>';
          const runtime = await watchRuntime(p, origin, new Set());
          await verifyRoute(p, origin, "/", runtime);
        },
      },
      {
        name: "inert screener search",
        expected: /empty-results message before filtering/,
        run: async (p) => {
          const runtime = await watchRuntime(p, origin, new Set());
          await p.goto(`${origin}/inert-screener.html`, { waitUntil: "load" });
          await proveScreenerHydration(p, origin, runtime.waitForQuiet);
        },
      },
      {
        name: "native anchor reload",
        expected: /full document navigation/,
        run: async (p) => {
          const runtime = await watchRuntime(p, origin, new Set());
          await p.goto(`${origin}/reload-screener.html`, { waitUntil: "load" });
          await proveScreenerHydration(p, origin, runtime.waitForQuiet);
        },
      },
      {
        name: "status operational during 503",
        expected: /operational heading during controlled HTTP 503/,
        run: async (p) => {
          const runtime = await watchRuntime(p, origin, new Set(["/_site-data/health"]));
          await p.goto(`${origin}/healthy-during-outage.html`, { waitUntil: "load" });
          await runtime.waitForQuiet();
          await verifyStatusUnavailable(p, runtime);
        },
      },
    ];
    for (const control of cases) {
      const controlPage = await context.newPage();
      try {
        let caught: unknown;
        try {
          await control.run(controlPage);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error && control.expected.test(caught.message),
          `Negative control "${control.name}" did not fail with ${control.expected}; received: ${String(caught)}`);
      } finally {
        await controlPage.close().catch(() => {});
      }
    }
  } finally {
    await context?.close().catch(() => {});
    await new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
  }
}

async function captureManifestOnlyRoute(
  context: BrowserContext,
  origin: string,
  route: string,
): Promise<PagesDomManifestRoute> {
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
  try {
    const response = await page.goto(origin + route, { waitUntil: "load" });
    assert.equal(response?.status(), 200, `${route}: expected document HTTP 200; received ${response?.status()}`);
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
    const { findFrameworkErrorMarker } = await import("../lib/pages-asset-smoke.mjs");
    const marker = findFrameworkErrorMarker(await page.locator("body").innerText());
    assert(!marker, `${route}: framework error marker: ${marker}`);
    assert.equal(pageErrors.length, 0, `${route}: ${pageErrors.join("; ")}`);
    return await page.evaluate(collectRouteDomSnapshot, route);
  } finally {
    await page.close().catch(() => {});
  }
}

async function smoke(outDir: string, dataStatus: "release-snapshot" | "degraded-data", manifestOut?: string) {
  const started = performance.now();
  const replay = await loadReplay();
  const app = createStaticExportServer({ host: HOST, port: 0, rootDir: outDir, offlineReplay: replay, compression: "none" });
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let expired = false;
  const timeout = setTimeout(() => {
    expired = true;
    app.server.closeAllConnections();
    void browser?.close().catch(() => {});
  }, PROBE_TIMEOUT_MS);
  try {
    const address = (await app.listen()).address();
    assert(address && typeof address !== "string");
    const origin = `http://${HOST}:${address.port}`;
    const launchStarted = performance.now();
    browser = await launchChromiumBrowser(chromium, {
      env: process.env, log: console.log, timeout: LAUNCH_TIMEOUT_MS, args: LOOPBACK_CHROME_ARGS,
    });
    console.log(`[smoke-static-export-ui] Browser launched (${Math.round(performance.now() - launchStarted)}ms)`);
    context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(STEP_TIMEOUT_MS);
    await context.addInitScript(ASSET_LOAD_WATCHER_SCRIPT);
    await context.route("**/*", (route) => routeLoopbackOnly(origin, route));
    await context.routeWebSocket("**/*", (route) => route.close());
    page = await context.newPage();
    const expected503s = new Set<string>();
    const runtime = await watchRuntime(page, origin, expected503s);
    const manifestRoutes: Record<string, PagesDomManifestRoute> = {};
    const manifestRouteSet = new Set<string>(MANIFEST_FLAGSHIP_ROUTES);
    let pendingManifest: PagesDomManifest | null = null;
    for (const path of Object.keys(ROUTES)) {
      const routeStarted = performance.now();
      await verifyRoute(page, origin, path, runtime);
      if (manifestOut && manifestRouteSet.has(path)) {
        manifestRoutes[path] = await page.evaluate(collectRouteDomSnapshot, path);
      }
      console.log(`[smoke-static-export-ui] Healthy replay: ${path} (${Math.round(performance.now() - routeStarted)}ms)`);
    }
    if (manifestOut) {
      for (const route of MANIFEST_FLAGSHIP_ROUTES) {
        if (Object.hasOwn(manifestRoutes, route)) continue;
        const routeStarted = performance.now();
        manifestRoutes[route] = await captureManifestOnlyRoute(context, origin, route);
        console.log(`[smoke-static-export-ui] Manifest snapshot: ${route} (${Math.round(performance.now() - routeStarted)}ms)`);
      }
      const orderedRoutes = Object.fromEntries(
        MANIFEST_FLAGSHIP_ROUTES.map((route) => [route, manifestRoutes[route]!]),
      );
      pendingManifest = {
        schemaVersion: 1,
        dataStatus,
        routes: orderedRoutes,
      };
    }
    for (const path of HEALTH_PATHS) {
      expected503s.add(path);
      replay.set(path, { status: 503, body: "Controlled offline health failure" });
    }
    const outageStarted = performance.now();
    await verifyRoute(page, origin, STATUS, runtime, async (p) => verifyStatusUnavailable(p, runtime));
    console.log(`[smoke-static-export-ui] Status unavailable fallback verified (${Math.round(performance.now() - outageStarted)}ms)`);
    const controlsStarted = performance.now();
    await runNegativeControls(browser);
    console.log(`[smoke-static-export-ui] Negative controls verified (${Math.round(performance.now() - controlsStarted)}ms)`);
    assert(!expired, `Offline UI smoke exceeded ${PROBE_TIMEOUT_MS / 1000}s`);
    // Write the hydrated DOM manifest only after every route, fallback, and
    // negative control succeeds so a failed smoke run never publishes a manifest.
    if (manifestOut && pendingManifest) {
      mkdirSync(dirname(manifestOut), { recursive: true });
      writeFileSync(manifestOut, `${JSON.stringify(pendingManifest, null, 2)}\n`);
      console.log(`[smoke-static-export-ui] Wrote hydrated DOM manifest (${MANIFEST_FLAGSHIP_ROUTES.length} routes) -> ${manifestOut}`);
    }
  } catch (error) {
    if (expired) throw new Error(`Offline UI smoke exceeded ${PROBE_TIMEOUT_MS / 1000}s`, { cause: error });
    throw error;
  } finally {
    await page?.close().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await new Promise<void>((done) => {
      app.server.close(() => done());
      app.server.closeAllConnections();
    });
    clearTimeout(timeout);
  }
  assert(!expired, `Offline UI smoke exceeded ${PROBE_TIMEOUT_MS / 1000}s`);
  console.log(`[smoke-static-export-ui] Passed in ${((performance.now() - started) / 1000).toFixed(3)}s`);
}

runDirectCli(import.meta.url, async () => {
  const options = parseSmokeOptions(process.argv.slice(2));
  if (!options) {
    console.log(USAGE);
    return;
  }
  const provenance = `- Offline UI smoke build data: \`${options.dataStatus}\`. Runtime: simulated loopback replay, independent of production API health.`;
  console.log(provenance);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${provenance}\n`);
  await smoke(options.outDir, options.dataStatus, options.manifestOut);
}, { label: "smoke-static-export-ui", usage: USAGE });
