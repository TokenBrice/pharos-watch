#!/usr/bin/env node

import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { tsImport } from "tsx/esm/api";
import {
  assert,
  ensureHttpUrl,
  launchChromiumBrowser,
  loadChromium,
  readNonNegativeIntEnv,
  readPositiveIntEnv,
  sleep,
} from "../lib/smoke-runtime.mjs";

export { getBrowserLaunchOptions, launchChromiumBrowser, loadChromium } from "../lib/smoke-runtime.mjs";

const DEFAULT_URL = process.env.SMOKE_UI_URL ?? "https://pharos.watch";
const DEFAULT_MODE = process.env.SMOKE_UI_MODE ?? "local";
const DEFAULT_UI_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_UI_RETRY_COUNT = 1;
const DEFAULT_UI_RETRY_DELAY_MS = 1500;
const DEFAULT_LIVE_ANALYTICS_RETRY_COUNT = 1;
const DEFAULT_LIVE_ANALYTICS_RETRY_DELAY_MS = 5000;
const DEFAULT_OVERFLOW_WAIT_MS = 2000;
const DEFAULT_OVERFLOW_SETTLE_SAMPLES = 4;
const DEFAULT_OVERFLOW_SAMPLE_INTERVAL_MS = 350;
const DEFAULT_STYLE_READY_TIMEOUT_MS = 4000;
const DEFAULT_OVERFLOW_RETRY_EXTRA_WAIT_MS = 2000;
// Homepage tape now hits the unified events endpoint; the smoke check pings
// it to verify the site-data lane is reachable from the page host.
export const HOMEPAGE_RECENT_EVENTS_SMOKE_PATH = "/_site-data/events?limit=1";

export function parseSmokeOptions(argv) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      url: { type: "string" },
      mode: { type: "string" },
      "skip-overflow": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, "Usage: node --import tsx scripts/maintenance/smoke-ui.mjs [--url URL] [--mode local|live] [--skip-overflow] [--json]")) return;
  const mode = String(values.mode ?? DEFAULT_MODE).trim().toLowerCase();
  if (mode !== "local" && mode !== "live") throw new CliUsageError('Expected mode "local" or "live".');
  let url;
  try {
    url = ensureHttpUrl(values.url ?? DEFAULT_URL);
    if (!/^https?:/.test(url)) throw new Error("Expected HTTP(S)");
  } catch {
    throw new CliUsageError("Expected an HTTP(S) URL.");
  }
  return { mode, url, skipOverflow: !!values["skip-overflow"], json: !!values.json };
}

function getUiWaitTimeoutMs() {
  return readPositiveIntEnv("SMOKE_UI_WAIT_TIMEOUT_MS", DEFAULT_UI_WAIT_TIMEOUT_MS);
}

function getUiRetryCount() {
  return readNonNegativeIntEnv("SMOKE_UI_RETRY_COUNT", DEFAULT_UI_RETRY_COUNT);
}

function getUiRetryDelayMs() {
  return readPositiveIntEnv("SMOKE_UI_RETRY_DELAY_MS", DEFAULT_UI_RETRY_DELAY_MS);
}

function getExpectedGaId() {
  const configured = (process.env.SMOKE_UI_EXPECT_GA_ID ?? "").trim();
  return configured || null;
}

// `deps` is the browser-lane test seam: the capture callback runs in the
// page realm and therefore reads document/window/fetch/setTimeout as bare
// globals. Production omits it (Playwright cannot clone DOM objects across
// `page.evaluate`); script tests inject a controlled jsdom realm through it.
export async function runSmokeRun(page, config, deps = undefined) {
  const waitForRetryDelay = async (ms) => {
    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(ms);
      return;
    }
    await page.evaluate((timeoutMs) => new Promise((resolve) => window.setTimeout(resolve, timeoutMs)), ms);
  };

  async function captureHomepageSummary() {
    return page.evaluate(async ({ recentEventsPath, waitTimeoutMs, deps }) => {
      const { document = globalThis.document, window = globalThis.window, fetch: fetchImpl = globalThis.fetch, setTimeout: setTimeoutImpl = globalThis.setTimeout } = deps ?? {};
      const delay = (ms) => new Promise((resolve) => setTimeoutImpl(resolve, ms));
      const matchesAny = (text, values) => values.some((value) => text.includes(value));
      const timeoutAt = Date.now() + waitTimeoutMs;
      const captureRecentEventsContract = async () => {
        try {
          const response = await fetchImpl(recentEventsPath, {
            cache: "no-store", signal: AbortSignal.timeout(waitTimeoutMs),
            headers: { Accept: "application/json" },
          });
          const text = await response.text();
          let body = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            return {
              bodyPreview: text.slice(0, 180),
              count: null,
              ok: false,
              status: response.status,
              error: "invalid JSON",
            };
          }
          const events = body && Array.isArray(body.events) ? body.events : null;
          return {
            bodyPreview: text.slice(0, 180),
            count: events ? events.length : null,
            ok: response.ok && events !== null,
            status: response.status,
            error: response.ok && events === null ? "missing events[]" : null,
          };
        } catch (error) {
          return {
            bodyPreview: "",
            count: null,
            ok: false,
            status: null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      };

      const maybeRevealHomepageTable = () => {
        const tableAnchor = document.getElementById("home-alt-rankings") || document.getElementById("data");
        if (tableAnchor) {
          tableAnchor.scrollIntoView({ behavior: "instant", block: "start" });
          return;
        }
        window.scrollTo(0, document.body.scrollHeight);
      };

      let baseline = null;
      let pegFilterChanged = false;
      const buildSummary = async (text, rows, timedOut) => ({
        pegFilterChanged,
        hasConnectionIssue: matchesAny(text, ["Connection issue", "Unable to reach the Pharos data API right now."]),
        hasDataNotYetAvailable: matchesAny(text, ["Data not yet available", "Waiting for first sync"]),
        hasFailedToLoad: matchesAny(text, ["Failed to load data", "Failed to load this dataset"]),
        hasKnownTicker: /\bUSDT\b|\bUSDC\b/.test(text),
        hasLiveRefreshDelayed: matchesAny(text, ["Live refresh delayed", "Live refresh is running behind"]),
        hasNoStablecoinData: text.includes("No stablecoin data available"),
        hasStablecoins404: text.includes("stablecoins:404"),
        recentEvents: await captureRecentEventsContract(),
        rows,
        textPreview: text.replace(/\s+/g, " ").trim().slice(0, 180),
        timedOut,
        title: document.title,
        waitTimeoutMs,
      });

      while (Date.now() < timeoutAt) {
        const text = document.body?.innerText ?? "";
        const rankings = document.getElementById("home-alt-rankings");
        const links = Array.from(rankings?.querySelectorAll('tbody tr a[data-stablecoin-detail-link="true"]') ?? [],
          (link) => link.getAttribute("href")).filter(Boolean);
        const rows = links.length;
        const hasFailedToLoad = matchesAny(text, ["Failed to load data", "Failed to load this dataset"]);
        const hasStablecoins404 = text.includes("stablecoins:404");
        const hasDataNotYetAvailable = matchesAny(text, ["Data not yet available", "Waiting for first sync"]);
        const hasConnectionIssue = matchesAny(text, ["Connection issue", "Unable to reach the Pharos data API right now."]);
        const hasNoStablecoinData = text.includes("No stablecoin data available");
        const hasTerminalError =
          hasFailedToLoad
          || hasStablecoins404
          || hasDataNotYetAvailable
          || hasConnectionIssue
          || hasNoStablecoinData;

        if (hasTerminalError) return buildSummary(text, rows, false);

        // Static preview rows can be present before the workbench even loads.
        if (!baseline) maybeRevealHomepageTable();
        const buttons = Array.from(rankings?.querySelectorAll('[role="group"][aria-label="Filter by peg currency"] button') ?? []);
        const nonUsd = buttons.find((button) => button.textContent.trim() === "Non-USD");
        if (rows && nonUsd && !nonUsd.disabled) {
          const hasUsdLeader = links.some((link) => /\/stablecoin\/(usdt-tether|usdc-circle)\//.test(link));
          if (!baseline && hasUsdLeader && nonUsd.getAttribute("aria-pressed") === "false") {
            baseline = { text, rows };
            nonUsd.click();
          } else if (baseline && !hasUsdLeader && nonUsd.getAttribute("aria-pressed") === "true") {
            pegFilterChanged = true;
            return buildSummary(baseline.text, baseline.rows, false);
          }
        }
        await delay(250);
      }

      const text = document.body?.innerText ?? "";
      return buildSummary(text, baseline?.rows ?? 0, true);
    }, {
      recentEventsPath: HOMEPAGE_RECENT_EVENTS_SMOKE_PATH,
      waitTimeoutMs: config.waitTimeoutMs,
      ...(deps === undefined ? {} : { deps }),
    });
  }

  async function captureAnalyticsRuntime() {
    if (!config.expectedGaId) {
      return null;
    }

    return page.evaluate(async ({ expectedGaId, waitTimeoutMs }) => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const serializeValue = (value) => {
        if (value instanceof Date) return "[Date]";
        if (value && typeof value === "object") {
          try {
            return JSON.parse(JSON.stringify(value));
          } catch {
            return "[unserializable]";
          }
        }
        return value;
      };
      const summarize = () => {
        const dataLayer = Array.isArray(window.dataLayer) ? window.dataLayer : [];
        const entries = dataLayer.map((entry) => Array.from(entry).map(serializeValue));
        const pageViewEntry = entries.find((entry) => entry[0] === "event" && entry[1] === "page_view");
        return {
          dataLayerLength: dataLayer.length,
          gtagType: typeof window.gtag,
          hasExpectedConfig: entries.some((entry) => entry[0] === "config" && entry[1] === expectedGaId),
          hasPageView: Boolean(pageViewEntry),
          pageViewPath:
            pageViewEntry && pageViewEntry[2] && typeof pageViewEntry[2] === "object"
              ? pageViewEntry[2].page_path ?? null
              : null,
          timedOut: false,
        };
      };

      const timeoutAt = Date.now() + waitTimeoutMs;
      while (Date.now() < timeoutAt) {
        const summary = summarize();
        if (summary.gtagType === "function" && summary.hasExpectedConfig && summary.hasPageView) {
          await delay(3000);
          return summary;
        }
        await delay(250);
      }

      return { ...summarize(), timedOut: true };
    }, { expectedGaId: config.expectedGaId, waitTimeoutMs: config.waitTimeoutMs });
  }

  async function measureDesktopFilters(waitMs) {
    await page.goto(config.baseUrl, { timeout: config.waitTimeoutMs, waitUntil: "domcontentloaded" });

    return page.evaluate(
      async ({ sampleIntervalMs, settleSamples, styleReadyTimeoutMs, summaryLabel, waitMs }) => {
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const measure = () => {
          const doc = document.documentElement;
          const body = document.body;
          const innerWidth = window.innerWidth;
          const scrollWidth = Math.max(
            doc?.scrollWidth ?? 0,
            body?.scrollWidth ?? 0,
          );
          return {
            delta: scrollWidth - innerWidth,
            innerWidth,
            scrollWidth,
          };
        };
        const isCssReady = () => {
          const rootStyles = getComputedStyle(document.documentElement);
          const bodyStyles = getComputedStyle(document.body);
          const hasRootToken = (rootStyles.getPropertyValue("--background") ?? "").trim().length > 0;
          const hasMarginReset = bodyStyles.marginLeft === "0px" && bodyStyles.marginRight === "0px";
          return hasRootToken && hasMarginReset;
        };

        await delay(waitMs);

        const cssReadyDeadline = Date.now() + styleReadyTimeoutMs;
        let cssReady = isCssReady();
        while (!cssReady && Date.now() < cssReadyDeadline) {
          await delay(100);
          cssReady = isCssReady();
        }

        const filterToggle = Array.from(document.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Filters" || button.textContent?.trim() === "Hide");
        filterToggle?.click();
        await delay(200);

        const samples = [];
        for (let i = 0; i < settleSamples; i += 1) {
          samples.push(measure());
          if (i < settleSamples - 1) {
            await delay(sampleIntervalMs);
          }
        }

        const finalSample = samples[samples.length - 1];
        const sampledDeltas = samples.map((sample) => sample.delta);
        const maxDelta = Math.max(...sampledDeltas);
        const hasOverflow = sampledDeltas.every((value) => value > 1);
        const offenders = [];

        if (maxDelta > 1) {
          const walker = document.querySelectorAll("body *");
          for (const el of walker) {
            const rect = el.getBoundingClientRect();
            if (!Number.isFinite(rect.right) || !Number.isFinite(rect.left) || rect.width <= 0) {
              continue;
            }
            if (rect.right > finalSample.innerWidth + 1 || rect.left < -1) {
              offenders.push({
                className: (el.className || "").toString().slice(0, 80),
                id: el.id || "",
                left: Math.round(rect.left),
                right: Math.round(rect.right),
                tag: el.tagName.toLowerCase(),
                width: Math.round(rect.width),
              });
              if (offenders.length >= 8) {
                break;
              }
            }
          }
        }

        const bodyStyles = getComputedStyle(document.body);
        return {
          bodyMarginLeft: bodyStyles.marginLeft,
          bodyMarginRight: bodyStyles.marginRight,
          cssReady,
          delta: finalSample.delta,
          hasOverflow,
          innerWidth: finalSample.innerWidth,
          maxDelta,
          offenders,
          path: summaryLabel,
          sampledDeltas,
          scrollWidth: finalSample.scrollWidth,
        };
      },
      {
        sampleIntervalMs: config.overflowSampleIntervalMs,
        settleSamples: config.overflowSettleSamples,
        summaryLabel: "/ [desktop filters]",
        styleReadyTimeoutMs: config.styleReadyTimeoutMs,
        waitMs,
      },
    );
  }

  let homepage = null;
  let analyticsRuntime = null;
  if (config.runHomepage !== false) {
    await page.goto(config.baseUrl, { timeout: config.waitTimeoutMs, waitUntil: "domcontentloaded" });

    for (let attempt = 0; attempt <= config.uiRetryCount; attempt += 1) {
      homepage = await captureHomepageSummary();
      if (!homepage.timedOut) {
        break;
      }
      if (attempt < config.uiRetryCount) {
        await waitForRetryDelay(config.uiRetryDelayMs);
        await page.goto(config.baseUrl, { timeout: config.waitTimeoutMs, waitUntil: "domcontentloaded" });
      }
    }

    analyticsRuntime = await captureAnalyticsRuntime();
    if (config.expectedGaId) {
      await waitForRetryDelay(1000);
    }
  }

  const overflowChecks = [];
  // Mobile and tablet route coverage lives in smoke-mobile-ui.mjs.
  if (config.runOverflow !== false && !config.skipOverflow) {
    await page.setViewportSize({ height: 900, width: 1280 });
    const initial = await measureDesktopFilters(config.overflowWaitMs);
    const retry = initial.hasOverflow
      ? await measureDesktopFilters(config.overflowWaitMs + config.overflowRetryExtraWaitMs)
      : null;
    overflowChecks.push({ initial, retry, route: "/ [desktop filters]" });
  }

  return { analyticsRuntime, homepage, overflowChecks };
}

function formatRecentEventsSmoke(summary) {
  if (!summary || typeof summary !== "object") {
    return "missing recent-events smoke result";
  }
  const status = summary.status == null ? "n/a" : String(summary.status);
  const count = summary.count == null ? "n/a" : String(summary.count);
  const error = typeof summary.error === "string" && summary.error.length > 0 ? summary.error : "none";
  const preview =
    typeof summary.bodyPreview === "string" && summary.bodyPreview.length > 0
      ? summary.bodyPreview.replace(/\s+/g, " ").replace(/"/g, "'").slice(0, 180)
      : "n/a";
  return `status=${status}, events=${count}, error=${error}, preview="${preview}"`;
}

function formatOverflowFailure(summary) {
  const sampledDeltas = Array.isArray(summary.sampledDeltas) ? summary.sampledDeltas.join(",") : "n/a";
  const offenders =
    Array.isArray(summary.offenders) && summary.offenders.length > 0
      ? summary.offenders
          .map((offender) => {
            const idPart = offender.id ? `#${offender.id}` : "";
            const classPart =
              typeof offender.className === "string" && offender.className.trim().length > 0
                ? `.${offender.className.trim().replace(/\s+/g, ".")}`
                : "";
            return `${offender.tag}${idPart}${classPart}[${offender.left},${offender.right}]`;
          })
          .join("; ")
      : "none";
  return `Horizontal overflow detected on ${summary.path} (${summary.scrollWidth}px > ${summary.innerWidth}px, sampledDeltas=${sampledDeltas}, cssReady=${summary.cssReady}, bodyMargins=${summary.bodyMarginLeft}/${summary.bodyMarginRight}, offenders=${offenders})`;
}

function formatUiSummary(summary) {
  const markers = [];
  if (summary.hasFailedToLoad) markers.push("Failed to load data / Failed to load this dataset");
  if (summary.hasStablecoins404) markers.push("stablecoins:404");
  if (summary.hasDataNotYetAvailable) markers.push("Data not yet available / Waiting for first sync");
  if (summary.hasConnectionIssue) markers.push("Connection issue / Unable to reach the Pharos data API right now.");
  if (summary.hasLiveRefreshDelayed) markers.push("Live refresh delayed / Live refresh is running behind");
  if (summary.hasNoStablecoinData) markers.push("No stablecoin data available");
  const markerSummary = markers.length > 0 ? markers.join(", ") : "none";
  const preview =
    typeof summary.textPreview === "string" && summary.textPreview.length > 0
      ? summary.textPreview.replace(/"/g, "'")
      : "n/a";
  return `title="${summary.title}", rows=${summary.rows}, knownTicker=${summary.hasKnownTicker}, markers=${markerSummary}, recentEvents=(${formatRecentEventsSmoke(summary.recentEvents)}), preview="${preview}"`;
}

export function isExpectedGaCollectUrl(url, expectedGaId) {
  if (!expectedGaId) return false;
  let collectUrl;
  try {
    collectUrl = new URL(url);
  } catch {
    return false;
  }
  const host = collectUrl.hostname;
  return collectUrl.protocol === "https:"
    && (host === "google-analytics.com" || host.endsWith(".google-analytics.com") || host === "analytics.google.com")
    && collectUrl.pathname === "/g/collect"
    && collectUrl.searchParams.get("tid") === expectedGaId;
}

export function isExpectedGaPageViewCollectUrl(url, expectedGaId) {
  if (!isExpectedGaCollectUrl(url, expectedGaId)) return false;

  const collectUrl = new URL(url);
  return collectUrl.searchParams.get("en") === "page_view";
}

export function isToleratedGaCollectFailure(failure, successfulCollectUrls) {
  return (
    failure?.errorText === "net::ERR_ABORTED" &&
    typeof failure.url === "string" &&
    successfulCollectUrls.has(failure.url)
  );
}

export function isExpectedGaCollectAbort(failure, expectedGaId) {
  return (
    failure?.errorText === "net::ERR_ABORTED" &&
    typeof failure.url === "string" &&
    isExpectedGaCollectUrl(failure.url, expectedGaId)
  );
}

export function getUnexpectedGaAnalyticsFailures(
  failures,
  successfulCollectUrls,
  expectedGaId,
  { tolerateExpectedCollectAbort = false } = {},
) {
  return failures.filter(
    (failure) =>
      !isToleratedGaCollectFailure(failure, successfulCollectUrls) &&
      !(tolerateExpectedCollectAbort && isExpectedGaCollectAbort(failure, expectedGaId)),
  );
}

const ANALYTICS_CSP_HOSTS = ["googletagmanager.com", "google-analytics.com", "analytics.google.com"];

function isAnalyticsHostMatch(host) {
  return ANALYTICS_CSP_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isAnalyticsUrlToken(token) {
  let parsed;
  try {
    parsed = new URL(token);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (isAnalyticsHostMatch(host)) return true;
  return (host === "google.com" || host.endsWith(".google.com")) && parsed.pathname.startsWith("/g/collect");
}

export function isAnalyticsCspViolation(violation, expectedGaId) {
  if (!expectedGaId || !violation) {
    return false;
  }

  for (const value of [violation.blockedURI, violation.sourceFile, violation.violatedDirective, violation.effectiveDirective]) {
    if (typeof value !== "string") continue;
    for (const token of value.split(/\s+/)) {
      if (!token) continue;
      if (isAnalyticsUrlToken(token)) return true;
      const host = token.replace(/^https?:\/\//i, "").replace(/^\*\./, "").split(/[:/?#]/, 1)[0].toLowerCase();
      if (isAnalyticsHostMatch(host)) return true;
    }
  }
  return false;
}

export function getUnexpectedGaCspViolations(violations, expectedGaId) {
  return violations.filter((violation) => isAnalyticsCspViolation(violation, expectedGaId));
}

export function hasExpectedGaRuntimeState(runtime) {
  return runtime?.gtagType === "function" && runtime.hasExpectedConfig === true && runtime.hasPageView === true;
}

export function hasRetryBlockingGaAnalyticsSignal(network, expectedGaId) {
  return (
    (Array.isArray(network?.requests) && network.requests.length > 0) ||
    (Array.isArray(network?.responses) && network.responses.length > 0) ||
    (Array.isArray(network?.failures) && network.failures.length > 0) ||
    getUnexpectedGaCspViolations(network?.violations ?? [], expectedGaId).length > 0
  );
}

export function shouldRetryLiveAnalyticsSmoke({ expectedGaId, mode, network, runtime }) {
  return (
    mode === "live"
    && Boolean(expectedGaId)
    && !hasExpectedGaRuntimeState(runtime)
    && !hasRetryBlockingGaAnalyticsSignal(network, expectedGaId)
  );
}

export function getExpectedGaNetworkSignals(network, expectedGaId, { tolerateCollectAbortAsSignal = false } = {}) {
  const responses = Array.isArray(network?.responses) ? network.responses : [];
  const failures = Array.isArray(network?.failures) ? network.failures : [];
  const collectResponses = responses.filter(
    (entry) => isExpectedGaPageViewCollectUrl(entry.url, expectedGaId) && entry.status >= 200 && entry.status < 400,
  );
  const collectAborts = tolerateCollectAbortAsSignal
    ? failures.filter((failure) => isExpectedGaCollectAbort(failure, expectedGaId))
    : [];
  const hasGtagScriptResponse = responses.some(
    (entry) => entry.url.includes("googletagmanager.com/gtag/js") && entry.status === 200,
  );

  return {
    collectAborts,
    collectResponses,
    hasCollectSignal: collectResponses.length + collectAborts.length > 0,
    hasGtagScriptResponse,
  };
}

export async function verifyAnalyticsSnippet(url, expectedGaId, fetchImpl = fetch) {
  if (!expectedGaId) {
    return;
  }

  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) await response.body?.cancel();
  assert(response.ok, `Failed to fetch ${url} while checking analytics HTML contract (${response.status})`);
  const html = await response.text();
  const gaUrl = `https://www.googletagmanager.com/gtag/js?id=${expectedGaId}`;
  const hasPreload =
    html.includes(`rel="preload" href="${gaUrl}"`) ||
    html.includes(`href="${gaUrl}" rel="preload"`) ||
    html.includes(`href="${gaUrl}" as="script"`);

  assert(
    !hasPreload,
    `Expected GA ${expectedGaId} to load from the runtime component, not a first-paint HTML preload in ${url}`,
  );
}

export async function run() {
  const options = parseSmokeOptions(process.argv.slice(2));
  if (!options) return;
  const { mode, url, skipOverflow, json } = options;
  const { siteSessionCookie } = await tsImport("../lib/site-session.ts", import.meta.url);
  const log = json ? console.error : console.log;
  const waitTimeoutMs = getUiWaitTimeoutMs();
  const uiRetryCount = getUiRetryCount();
  const uiRetryDelayMs = getUiRetryDelayMs();
  const expectedGaId = getExpectedGaId();

  const config = {
    baseUrl: url,
    overflowRetryExtraWaitMs: DEFAULT_OVERFLOW_RETRY_EXTRA_WAIT_MS,
    overflowSampleIntervalMs: readPositiveIntEnv(
      "SMOKE_UI_OVERFLOW_SAMPLE_INTERVAL_MS",
      DEFAULT_OVERFLOW_SAMPLE_INTERVAL_MS,
    ),
    overflowSettleSamples: Math.max(
      2,
      readPositiveIntEnv("SMOKE_UI_OVERFLOW_SETTLE_SAMPLES", DEFAULT_OVERFLOW_SETTLE_SAMPLES),
    ),
    overflowWaitMs: readPositiveIntEnv("SMOKE_UI_OVERFLOW_WAIT_MS", DEFAULT_OVERFLOW_WAIT_MS),
    skipOverflow,
    styleReadyTimeoutMs: readPositiveIntEnv("SMOKE_UI_STYLE_READY_TIMEOUT_MS", DEFAULT_STYLE_READY_TIMEOUT_MS),
    uiRetryCount,
    uiRetryDelayMs,
    waitTimeoutMs,
    expectedGaId,
    liveAnalyticsRetryCount:
      mode === "live" && expectedGaId
        ? readNonNegativeIntEnv("SMOKE_UI_LIVE_ANALYTICS_RETRY_COUNT", DEFAULT_LIVE_ANALYTICS_RETRY_COUNT)
        : 0,
    liveAnalyticsRetryDelayMs: readPositiveIntEnv(
      "SMOKE_UI_LIVE_ANALYTICS_RETRY_DELAY_MS",
      DEFAULT_LIVE_ANALYTICS_RETRY_DELAY_MS,
    ),
  };
  log(`[smoke-ui] Running ${mode} browser smoke checks against ${url}`);

  let browser = null;
  try {
    await verifyAnalyticsSnippet(url, expectedGaId);
    if (expectedGaId) {
      log(`[smoke-ui] OK analytics HTML preload contract ${expectedGaId}`);
    }

    const chromium = await loadChromium();
    browser = await launchChromiumBrowser(chromium, { log });

    const runSmokeSession = async (smokeConfig, stepLabel) => {
      const context = await browser.newContext();
      const sessionCookie = await siteSessionCookie(url);
      if (sessionCookie) await context.addCookies([{ ...sessionCookie, domain: new URL(url).hostname }]);
      // Local GA smoke: the site admits loopback hosts only after this browser-side opt-in.
      if (config.expectedGaId) await context.addInitScript(() => localStorage.setItem("pharos-ga-loopback", "1"));
      const page = await context.newPage();
      const analyticsNetwork = {
        failures: [],
        requests: [],
        responses: [],
        violations: [],
      };
      const isAnalyticsUrl = (requestUrl) =>
        Boolean(smokeConfig.expectedGaId) && /googletagmanager|google-analytics|analytics\.google/.test(requestUrl);

      if (smokeConfig.expectedGaId) {
        await page.addInitScript(() => {
          window.__pharosSmokeCspViolations = [];
          document.addEventListener("securitypolicyviolation", (event) => {
            window.__pharosSmokeCspViolations.push({
              blockedURI: event.blockedURI,
              effectiveDirective: event.effectiveDirective,
              sourceFile: event.sourceFile,
              violatedDirective: event.violatedDirective,
            });
          });
        });
      }

      page.on("request", (request) => {
        if (isAnalyticsUrl(request.url())) {
          analyticsNetwork.requests.push({
            method: request.method(),
            resourceType: request.resourceType(),
            url: request.url(),
          });
        }
      });
      page.on("response", (response) => {
        if (isAnalyticsUrl(response.url())) {
          analyticsNetwork.responses.push({
            status: response.status(),
            url: response.url(),
          });
        }
      });
      page.on("requestfailed", (request) => {
        if (isAnalyticsUrl(request.url())) {
          analyticsNetwork.failures.push({
            errorText: request.failure()?.errorText ?? "unknown",
            url: request.url(),
          });
        }
      });

      try {
        const result = await runSmokeRun(page, smokeConfig);
        if (smokeConfig.expectedGaId) {
          analyticsNetwork.violations = await page.evaluate(() => window.__pharosSmokeCspViolations ?? []);
        }
        return { ...result, analyticsNetwork };
      } catch (error) {
        throw new Error(`[smoke-ui] ${stepLabel} failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await context.close();
      }
    };

    const runHomepageSmokeSession = (stepLabel) =>
      runSmokeSession(
        {
          ...config,
          runOverflow: false,
        },
        stepLabel,
      );

    let homepageResult = await runHomepageSmokeSession("homepage");
    for (let attempt = 0; attempt < config.liveAnalyticsRetryCount; attempt += 1) {
      if (
        !shouldRetryLiveAnalyticsSmoke({
          expectedGaId,
          mode,
          network: homepageResult.analyticsNetwork,
          runtime: homepageResult.analyticsRuntime,
        })
      ) {
        break;
      }
      const retryNumber = attempt + 1;
      log(
        `[smoke-ui] WARN live analytics produced no runtime or network signal for ${expectedGaId}; retrying homepage smoke ${retryNumber}/${config.liveAnalyticsRetryCount}`,
      );
      await sleep(config.liveAnalyticsRetryDelayMs);
      homepageResult = await runHomepageSmokeSession(`homepage analytics retry ${retryNumber}`);
    }
    const summary = homepageResult.homepage;

    assert(summary, "Homepage smoke check did not produce a summary result");
    assert(
      !summary.timedOut,
      `Timed out waiting for hydrated rankings and Non-USD rows after ${summary.waitTimeoutMs}ms (${formatUiSummary(summary)})`,
    );
    assert(!summary.hasFailedToLoad, "Found generic dataset-load failure UI banner");
    assert(!summary.hasStablecoins404, "Found '/api/stablecoins:404' style UI error");
    assert(!summary.hasDataNotYetAvailable, "Found first-sync unavailable UI banner");
    assert(!summary.hasConnectionIssue, "Found API-connection failure UI banner");
    assert(!summary.hasNoStablecoinData, "Found 'No stablecoin data available' empty state");
    assert(summary.pegFilterChanged, "Homepage peg filter did not update the rankings");
    assert(summary.rows > 0, "Expected at least one stablecoin row in the homepage table");
    assert(summary.hasKnownTicker, "Could not find a known ticker (USDT/USDC) in homepage text");
    assert(
      summary.recentEvents?.ok === true,
      `Homepage recent-events site-data check failed (${formatRecentEventsSmoke(summary.recentEvents)}; ${formatUiSummary(summary)})`,
    );

    if (summary.hasLiveRefreshDelayed) {
      log(`[smoke-ui] WARN homepage shows a stale-data banner (${formatUiSummary(summary)})`);
    }
    log(`[smoke-ui] OK ${summary.title}`);
    log(`[smoke-ui] OK table rows=${summary.rows}, knownTicker=${summary.hasKnownTicker}`);
    log(`[smoke-ui] OK recent-events site-data ${formatRecentEventsSmoke(summary.recentEvents)}`);

    if (expectedGaId) {
      const runtime = homepageResult.analyticsRuntime;
      assert(runtime, `Expected analytics runtime result for ${expectedGaId}`);
      const network = homepageResult.analyticsNetwork ?? { failures: [], requests: [], responses: [] };
      const tolerateCollectAbortAsSignal = mode === "local";
      const { collectResponses, hasCollectSignal, hasGtagScriptResponse } = getExpectedGaNetworkSignals(
        network,
        expectedGaId,
        { tolerateCollectAbortAsSignal },
      );
      const diagnostics = `runtime=${JSON.stringify(runtime)}, network=${JSON.stringify(network)}`;
      const hasRuntimeState = hasExpectedGaRuntimeState(runtime);
      if (mode === "local") {
        assert(hasRuntimeState, `Expected local analytics runtime state for ${expectedGaId}; ${diagnostics}`);
      } else if (!hasRuntimeState) {
        log(
          `[smoke-ui] WARN live analytics runtime global not observable for ${expectedGaId}; requiring network signal instead (${JSON.stringify(runtime)})`,
        );
      }
      assert(hasGtagScriptResponse, `Expected successful gtag.js load for ${expectedGaId}; ${diagnostics}`);
      assert(hasCollectSignal, `Expected GA4 page_view collect signal for ${expectedGaId}; ${diagnostics}`);
      const successfulCollectUrls = new Set(collectResponses.map((entry) => entry.url));
      const tolerateExpectedCollectAbort = tolerateCollectAbortAsSignal || collectResponses.length > 0;
      const unexpectedFailures = getUnexpectedGaAnalyticsFailures(
        network.failures,
        successfulCollectUrls,
        expectedGaId,
        { tolerateExpectedCollectAbort },
      );
      assert(
        unexpectedFailures.length === 0,
        `Found failed analytics request(s) for ${expectedGaId}; failures=${JSON.stringify(unexpectedFailures)}`,
      );
      const unexpectedCspViolations = getUnexpectedGaCspViolations(network.violations, expectedGaId);
      assert(
        unexpectedCspViolations.length === 0,
        `Found analytics CSP violation(s) for ${expectedGaId}; violations=${JSON.stringify(unexpectedCspViolations)}`,
      );
      const expectedCollectAbortCount = network.failures.filter((failure) =>
        isExpectedGaCollectAbort(failure, expectedGaId),
      ).length;
      if (tolerateExpectedCollectAbort && expectedCollectAbortCount > 0) {
        log(
          `[smoke-ui] WARN tolerated ${expectedCollectAbortCount} ${mode} GA collect abort(s) for ${expectedGaId}`,
        );
      }
      log(`[smoke-ui] OK analytics runtime ${expectedGaId}`);
    }

    const { overflowChecks } = skipOverflow
      ? { overflowChecks: [] }
      : await runSmokeSession({ ...config, runHomepage: false }, "desktop filters");

    for (const check of overflowChecks) {
      const finalSummary = check.retry ?? check.initial;
      if (check.initial?.hasOverflow && check.retry?.hasOverflow) {
        throw new Error(formatOverflowFailure(check.retry));
      }
      if (check.initial?.hasOverflow && check.retry && !check.retry.hasOverflow) {
        log(
          `[smoke-ui] WARN transient overflow resolved on ${check.route} (initial=${check.initial.scrollWidth}/${check.initial.innerWidth}, retry=${check.retry.scrollWidth}/${check.retry.innerWidth})`,
        );
      }
      log(
        `[smoke-ui] OK overflow ${finalSummary.path} (${finalSummary.scrollWidth}/${finalSummary.innerWidth})`,
      );
    }

    if (json) console.log(JSON.stringify({ ok: true, mode, rows: summary.rows, pegFilterChanged: summary.pegFilterChanged, overflowChecks }));
    else log("[smoke-ui] All checks passed.");
  } finally {
    await browser?.close();
  }
}

runDirectCli(import.meta.url, run, { label: "[smoke-ui] FAILED" });
