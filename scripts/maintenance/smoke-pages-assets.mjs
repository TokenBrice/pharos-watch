#!/usr/bin/env node

import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { tsImport } from "tsx/esm/api";
const { siteSessionCookie, siteDataSessionHeaders } = await tsImport("../lib/site-session.ts", import.meta.url);
const { SITE_ORIGIN, API_ORIGIN } = await tsImport("../../shared/lib/runtime-origins.ts", import.meta.url);
const { assertDatasetEdition, datasetEditionIdentity } =
  await tsImport("../../shared/lib/dataset-edition-storage.ts", import.meta.url);
const { PUBLIC_DATASET_TOPICS } = await tsImport("../../shared/lib/api-endpoints/datasets.ts", import.meta.url);

import {
  WARM_CACHE_YIELD_CANARY_IDS,
  buildYieldDeepRoutes,
  classifyFirstPartyAsset,
  extractScriptUrls,
  findFrameworkErrorMarker,
  getTopYieldRankingIds,
  getUnsafeHtmlCacheDirectives,
  hasExpectedAssetMime,
  isFatalRuntimeMessage,
  isExpectedYieldDeepRouteUrl,
} from "../lib/pages-asset-smoke.mjs";
import {
  assert,
  chunkRoundRobin,
  ensureHttpUrl,
  loadRepoEnvLocal,
  launchChromiumBrowser,
  loadChromium,
  readPositiveIntEnv,
  sleep,
} from "../lib/smoke-runtime.mjs";

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_SETTLE_MS = 1000;
const DEFAULT_LOCAL_WORKERS = 4;
const DEFAULT_LIVE_WORKERS = 4;

function parseArgs(argv) {
  const { values } = parseStrictCliArgs(argv, { options: { url: { type: "string" }, mode: { type: "string" } } });
  if (writeCliHelpIfRequested(values, "Usage: smoke-pages-assets [--url URL] [--mode local|live]")) return;
  loadRepoEnvLocal();
  return {
    mode: values.mode ?? process.env.SMOKE_PAGES_ASSET_MODE ?? "local",
    url: values.url ?? process.env.SMOKE_PAGES_ASSET_URL ?? "https://pharos.watch",
  };
}

function ensureMode(value) {
  const mode = (value ?? "").trim().toLowerCase();
  if (mode === "local" || mode === "live") return mode;
  throw new CliUsageError(`Invalid mode "${value}". Expected "local" or "live".`);
}


function resolveRankingsUrl(baseUrl, mode) {
  const explicit = process.env.SMOKE_PAGES_ASSET_RANKINGS_URL?.trim();
  if (explicit) return new URL(explicit).toString();
  if (mode === "local") return new URL("/api/yield-rankings", baseUrl).toString();

  const apiBase =
    process.env.SMOKE_API_BASE_URL?.trim() || process.env.NEXT_PUBLIC_API_BASE?.trim() || "https://api.pharos.watch";
  return new URL("/api/yield-rankings", apiBase).toString();
}

function getApiKey() {
  return [process.env.SMOKE_API_KEY, process.env.PHAROS_API_KEY, process.env.STATIC_EXPORT_API_KEY]
    .map((value) => value?.trim())
    .find(Boolean);
}

export async function fetchTopYieldIds(baseUrl, mode, rankingCount) {
  const rankingsUrl = resolveRankingsUrl(baseUrl, mode);
  const apiKey = new URL(rankingsUrl).origin === API_ORIGIN ? getApiKey() : undefined;
  const response = await fetch(rankingsUrl, {
    signal: AbortSignal.timeout(DEFAULT_WAIT_TIMEOUT_MS), redirect: "error",
    headers: {
      Accept: "application/json",
      ...(new URL(rankingsUrl).pathname.startsWith("/_site-data/")
        ? { Origin: SITE_ORIGIN, ...await siteDataSessionHeaders(rankingsUrl) } : {}),
      ...(apiKey ? { "X-API-Key": apiKey } : {}),
    },
  });
  const bodyText = await response.text();
  assert(response.ok, `Yield rankings request failed (${response.status}) at ${rankingsUrl}`);

  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    throw new Error(`Yield rankings returned invalid JSON at ${rankingsUrl}`);
  }
  return getTopYieldRankingIds(payload, rankingCount);
}

/** Every edition from this date on must stay readable; the live canary enforces it. */
const DATASET_EDITION_RETENTION_START = "2027-01-01";

/** Editions two and thirty days old, which only the permanent archive can still serve. */
export async function verifyRetainedDatasetEditions(baseUrl, now = Date.now()) {
  const dates = [2, 30].map((days) => new Date(now - days * 86_400_000).toISOString().slice(0, 10))
    .filter((date) => date >= DATASET_EDITION_RETENTION_START);
  await Promise.all(dates.flatMap((date) => PUBLIC_DATASET_TOPICS.map(async (topic) => {
    const path = `/datasets/${topic}/${date}.json`;
    const response = await fetch(new URL(path, baseUrl), { signal: AbortSignal.timeout(DEFAULT_WAIT_TIMEOUT_MS) });
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert(response.ok, `Dated dataset edition ${path} returned HTTP ${response.status}`);
    assertDatasetEdition(datasetEditionIdentity(path), bytes);
  })));
  return dates;
}

export function parseRouteOverride() {
  const raw = process.env.SMOKE_PAGES_ASSET_ROUTES?.trim();
  if (!raw) return null;
  const routes = raw
    .split(",")
    .map((route) => route.trim())
    .filter(Boolean)
    .map((route) => {
      const parsed = new URL(route, "https://pharos.watch");
      const pathname = parsed.pathname;
      const id = pathname === "/yield/coin/"
        ? parsed.searchParams.get("id")
        : /^\/stablecoin\/([^/]+)\/yield\/?$/.exec(pathname)?.[1];
      if (!id) throw new Error(`Invalid yield asset-smoke route: ${route}`);
      return { id, route: `${pathname}${parsed.search}${parsed.hash}` };
    });
  assert(routes.length > 0, "SMOKE_PAGES_ASSET_ROUTES did not contain any routes");
  return routes;
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Headers and status are the contract under test; the body is unnecessary.
  }
}

async function verifyReferencedScript(scriptUrl, expectedOrigin) {
  const parsed = new URL(scriptUrl);
  if (parsed.origin !== expectedOrigin) return;

  const response = await fetch(scriptUrl, {
    signal: AbortSignal.timeout(DEFAULT_WAIT_TIMEOUT_MS),
    headers: { Accept: "application/javascript,text/javascript,*/*;q=0.1" },
  });
  const contentType = response.headers.get("content-type") ?? "";
  await cancelBody(response);
  assert(response.ok, `Referenced script returned ${response.status}: ${scriptUrl}`);
  assert(
    hasExpectedAssetMime("script", contentType),
    `Referenced script returned non-JavaScript MIME "${contentType || "missing"}": ${scriptUrl}`,
  );
}

export async function verifyDocument(routeInfo, baseUrl, mode, scriptChecks) {
  const routeUrl = new URL(routeInfo.route, baseUrl).toString();
  const response = await fetch(routeUrl, {
    signal: AbortSignal.timeout(DEFAULT_WAIT_TIMEOUT_MS),
    headers: { Accept: "text/html,application/xhtml+xml" },
    redirect: "follow",
  });
  const contentType = response.headers.get("content-type") ?? "";
  const cacheControl = response.headers.get("cache-control") ?? "";
  const finalUrl = response.url;
  const html = await response.text();

  assert(response.ok, `${routeInfo.route} returned ${response.status}`);
  assert(contentType.toLowerCase().startsWith("text/html"), `${routeInfo.route} returned MIME ${contentType}`);
  assert(
    isExpectedYieldDeepRouteUrl(finalUrl, routeInfo, baseUrl),
    `${routeInfo.route} redirected to unexpected URL ${finalUrl}`,
  );
  if (mode === "live") {
    const unsafeCacheDirectives = getUnsafeHtmlCacheDirectives(cacheControl);
    assert(
      unsafeCacheDirectives.length === 0,
      `${routeInfo.route} HTML permits deployment-skewed stale serving: ${unsafeCacheDirectives.join(", ")}`,
    );
  }

  const scriptUrls = extractScriptUrls(html, finalUrl).filter(
    (scriptUrl) => new URL(scriptUrl).origin === new URL(baseUrl).origin,
  );
  assert(scriptUrls.length > 0, `${routeInfo.route} HTML did not reference any first-party scripts`);
  await Promise.all(
    scriptUrls.map((scriptUrl) => {
      if (!scriptChecks.has(scriptUrl)) {
        scriptChecks.set(scriptUrl, verifyReferencedScript(scriptUrl, new URL(baseUrl).origin));
      }
      return scriptChecks.get(scriptUrl);
    }),
  );

  return scriptUrls.length;
}

function createDiagnostics() {
  return {
    assetFailures: [],
    assetResponses: 0,
    consoleErrors: [],
    pageErrors: [],
  };
}

export async function verifyBrowserPass(page, routeInfo, baseUrl, diagnostics, label, waitTimeoutMs, settleMs) {
  const routeUrl = new URL(routeInfo.route, baseUrl).toString();
  const response = await page.goto(routeUrl, {
    timeout: waitTimeoutMs,
    waitUntil: "domcontentloaded",
  });
  assert(response, `${routeInfo.route} ${label} navigation returned no response`);
  assert(response.status() < 400, `${routeInfo.route} ${label} navigation returned ${response.status()}`);

  try {
    await page.waitForLoadState("networkidle", { timeout: Math.min(5000, waitTimeoutMs) });
  } catch {
    // Live data polling can keep the page non-idle; the bounded settle below is
    // enough for chunk and hydration failures to surface.
  }
  await sleep(settleMs);
  await page.evaluate(async () => {
    if (!document.fonts) return;
    await Promise.race([document.fonts.ready, new Promise((resolve) => window.setTimeout(resolve, 2000))]);
  });

  const bodyText = await page.locator("body").innerText();
  const errorMarker = findFrameworkErrorMarker(bodyText);
  assert(!errorMarker, `${routeInfo.route} ${label} rendered framework error boundary: ${errorMarker}`);
  assert(
    isExpectedYieldDeepRouteUrl(page.url(), routeInfo, baseUrl),
    `${routeInfo.route} ${label} landed on unexpected URL ${page.url()}`,
  );
  await page.locator('nav[aria-label$="workspace navigation"]').waitFor({ timeout: waitTimeoutMs });
  assert(
    diagnostics.assetFailures.length === 0,
    `${routeInfo.route} ${label} first-party asset failure(s): ${diagnostics.assetFailures.join("; ")}`,
  );
  assert(
    diagnostics.pageErrors.length === 0,
    `${routeInfo.route} ${label} runtime error(s): ${diagnostics.pageErrors.join("; ")}`,
  );
  assert(
    diagnostics.consoleErrors.length === 0,
    `${routeInfo.route} ${label} console runtime error(s): ${diagnostics.consoleErrors.join("; ")}`,
  );
}

async function verifyBrowserRoute(browser, routeInfo, baseUrl, warmCacheIds, waitTimeoutMs, settleMs) {
  const context = await browser.newContext();
  const sessionCookie = await siteSessionCookie(baseUrl);
  if (sessionCookie) await context.addCookies([{ ...sessionCookie, domain: new URL(baseUrl).hostname }]);
  const expectedOrigin = new URL(baseUrl).origin;
  async function verifyNavigation(label) {
    const page = await context.newPage();
    const diagnostics = createDiagnostics();

    page.on("response", (response) => {
      const request = response.request();
      const assetType = classifyFirstPartyAsset(response.url(), request.resourceType(), expectedOrigin);
      if (!assetType) return;
      diagnostics.assetResponses += 1;
      const contentType = response.headers()["content-type"] ?? "";
      if (response.status() >= 400) {
        diagnostics.assetFailures.push(`${response.status()} ${response.url()}`);
      } else if (!hasExpectedAssetMime(assetType, contentType)) {
        diagnostics.assetFailures.push(`${assetType} MIME "${contentType || "missing"}" ${response.url()}`);
      }
    });
    page.on("requestfailed", (request) => {
      const assetType = classifyFirstPartyAsset(request.url(), request.resourceType(), expectedOrigin);
      if (!assetType) return;
      diagnostics.assetFailures.push(`${request.failure()?.errorText ?? "request failed"} ${request.url()}`);
    });
    page.on("pageerror", (error) => {
      if (isFatalRuntimeMessage(error.message)) diagnostics.pageErrors.push(error.message);
    });
    page.on("console", (message) => {
      if (message.type() === "error" && isFatalRuntimeMessage(message.text())) {
        diagnostics.consoleErrors.push(message.text());
      }
    });

    try {
      await verifyBrowserPass(page, routeInfo, baseUrl, diagnostics, label, waitTimeoutMs, settleMs);
      return diagnostics;
    } finally {
      // Keep cache state in the context but prevent a navigation's late requests
      // from being attributed to the next pass when this page is closed.
      page.removeAllListeners();
      await page.close();
    }
  }

  try {
    const freshDiagnostics = await verifyNavigation("fresh-cache");
    assert(
      freshDiagnostics.assetResponses > 0,
      `${routeInfo.route} fresh-cache navigation observed no first-party script/style/font responses`,
    );

    if (warmCacheIds.has(routeInfo.id)) {
      await verifyNavigation("warm-cache");
    }
  } finally {
    await context.close();
  }
}

export async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) return;
  const baseUrl = ensureHttpUrl(args.url);
  const mode = ensureMode(args.mode);
  const rankingCount = readPositiveIntEnv("SMOKE_PAGES_ASSET_RANKING_COUNT", 25);
  const waitTimeoutMs = readPositiveIntEnv("SMOKE_PAGES_ASSET_TIMEOUT_MS", DEFAULT_WAIT_TIMEOUT_MS);
  const settleMs = readPositiveIntEnv("SMOKE_PAGES_ASSET_SETTLE_MS", DEFAULT_SETTLE_MS);
  const workerCount = readPositiveIntEnv(
    "SMOKE_PAGES_ASSET_WORKERS",
    mode === "live" ? DEFAULT_LIVE_WORKERS : DEFAULT_LOCAL_WORKERS,
  );
  const routeOverride = parseRouteOverride();
  const routes = routeOverride ?? buildYieldDeepRoutes(await fetchTopYieldIds(baseUrl, mode, rankingCount));
  const routeChunks = chunkRoundRobin(routes, workerCount);
  const warmCacheIds = new Set(WARM_CACHE_YIELD_CANARY_IDS);

  console.log(
    `[smoke-pages-assets] Checking ${routes.length} Yield deep route(s) (${rankingCount} live rankings + source-family canaries) against ${baseUrl}`,
  );

  if (mode === "live") {
    const dates = await verifyRetainedDatasetEditions(baseUrl);
    console.log(`[smoke-pages-assets] OK retained dataset editions (${dates.join(", ") || "none due yet"})`);
  }

  const scriptChecks = new Map();
  const documentResults = await Promise.all(
    routeChunks.map(async (chunk) => {
      let scriptReferenceCount = 0;
      for (const routeInfo of chunk) {
        try {
          scriptReferenceCount += await verifyDocument(routeInfo, baseUrl, mode, scriptChecks);
        } catch (error) {
          throw new Error(
            `${routeInfo.route} document asset check failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return scriptReferenceCount;
    }),
  );
  await Promise.all(scriptChecks.values());
  console.log(
    `[smoke-pages-assets] OK HTML/script coherence (${documentResults.reduce((sum, count) => sum + count, 0)} references, ${scriptChecks.size} unique scripts)`,
  );

  const chromium = await loadChromium();
  const browser = await launchChromiumBrowser(chromium);
  try {
    await Promise.all(
      routeChunks.map(async (chunk, index) => {
        for (const routeInfo of chunk) {
          try {
            await verifyBrowserRoute(browser, routeInfo, baseUrl, warmCacheIds, waitTimeoutMs, settleMs);
          } catch (error) {
            throw new Error(
              `${routeInfo.route} browser check failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        console.log(
          `[smoke-pages-assets] OK browser worker ${index + 1}/${routeChunks.length} (${chunk.length} routes)`,
        );
      }),
    );
  } finally {
    await browser.close();
  }

  console.log("[smoke-pages-assets] All checks passed.");
}

runDirectCli(import.meta.url, run, { label: "smoke-pages-assets" });
