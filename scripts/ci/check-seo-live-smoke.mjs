#!/usr/bin/env node

import { tsImport } from "tsx/esm/api";
const { siteSessionCookie } = await tsImport("../lib/site-session.ts", import.meta.url);
const { API_PATHS } = await tsImport("../../shared/lib/api-endpoints/paths.ts", import.meta.url);
const { toSiteDataPath } = await tsImport("../../shared/lib/site-data-lane.ts", import.meta.url);
const { SITE_SESSION_HINT_HEADER, SITE_SESSION_COOKIE_NAME } = await tsImport("../../shared/lib/site-session-constants.ts", import.meta.url);
const { API_ORIGIN, SITE_ORIGIN, PAGES_APP_HOSTNAME } = await tsImport("../../shared/lib/runtime-origins.ts", import.meta.url);

import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findDuplicateSitemapLocs, parseSitemapLocs } from "../lib/seo-sitemap.mjs";
import { getCanonical, getMetaContents } from "../lib/seo-html-parse.mjs";
import { assertStaticCspHtml } from "../maintenance/smoke-ops.mjs";
import { VITAL_BUDGETS } from "../maintenance/analyze-web-vitals.mjs";
import { launchChromiumBrowser, loadChromium, parseCliOptions, parseNonNegativeInt, readEnvFirst } from "../lib/smoke-runtime.mjs";

const SITEMAP_CONCURRENCY = 8;
const DOSSIER = "/stablecoin/usdt-tether/";
const WITHDRAWN_GUIDES = [
  "eu-mica-stablecoin-compliance-jan-2027",
  "us-genius-act-stablecoin-framework-jan-2027",
  "yield-bearing-stablecoins-and-nav-token-mechanics",
  "stablecoin-bridge-and-mint-authority-risk",
];
const JS_DISABLED_ROUTES = [
  { route: "/", minMainChars: 800, minLinks: 20 },
  { route: DOSSIER, minMainChars: 500, minLinks: 10 },
  { route: "/chains/ethereum/", minMainChars: 350, minLinks: 10 },
];

function parseArgs(argv) {
  const args = {
    baseUrl: readEnvFirst("SEO_LIVE_SMOKE_URL", "https://pharos.watch"),
    sitemapLimit: Number.POSITIVE_INFINITY,
    skipSitemap: false,
    skipBrowser: false,
  };

  parseCliOptions(argv, {
    "--url": ({ readValue }) => {
      args.baseUrl = readValue();
      return "value";
    },
    "--sitemap-limit": ({ readValue }) => {
      args.sitemapLimit = parseNonNegativeInt(readValue(), args.sitemapLimit);
      return "value";
    },
    "--skip-sitemap": () => {
      args.skipSitemap = true;
    },
    "--skip-browser": () => {
      args.skipBrowser = true;
    },
  });

  return args;
}

function normalizeBaseUrl(input) {
  const url = new URL(input);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

function resolveRoute(baseUrl, route) {
  return new URL(route.startsWith("/") ? route : `/${route}`, baseUrl).toString();
}

function hasImmutableCache(headers) {
  return /\bimmutable\b/i.test(headers.get("cache-control") ?? "");
}

async function fetchManual(url, { headers, ...init } = {}) {
  return fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "User-Agent": "PharosSeoLiveSmoke/1.0",
      ...headers,
    },
    ...init,
  });
}

async function cancelResponseBody(response) {
  await response.body?.cancel?.().catch(() => {});
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = [];
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export async function checkSitemap(baseUrl, errors) {
  const sitemapUrl = resolveRoute(baseUrl, "/sitemap.xml");
  const sitemapResponse = await fetchManual(sitemapUrl, {
    headers: { Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8" },
  });
  if (sitemapResponse.status !== 200) {
    errors.push(`sitemap.xml returned ${sitemapResponse.status}`);
    await cancelResponseBody(sitemapResponse);
    return [];
  }

  const locs = parseSitemapLocs(await sitemapResponse.text());
  if (locs.length === 0) {
    errors.push("sitemap.xml has no <loc> entries");
  }
  const duplicateLocs = findDuplicateSitemapLocs(locs);
  if (duplicateLocs.length > 0) {
    errors.push(
      `sitemap.xml contains duplicate <loc> entries: ${duplicateLocs.slice(0, 10).join(", ")}${duplicateLocs.length > 10 ? " ..." : ""}`,
    );
  }
  return locs;
}

export async function checkSitemapUrls(locs, limit, errors) {
  const selected = Number.isFinite(limit) ? locs.slice(0, limit) : locs;
  await mapWithConcurrency(selected, SITEMAP_CONCURRENCY, async (loc) => {
    const response = await fetchManual(loc);
    try {
      if (response.status >= 300 && response.status < 400) {
        errors.push(`${loc}: sitemap URL redirects with ${response.status}`);
        return;
      }
      if (response.status === 404) {
        errors.push(`${loc}: sitemap URL returns 404`);
        return;
      }
      if (response.status !== 200) {
        errors.push(`${loc}: sitemap URL returns ${response.status}`);
        return;
      }

      const headerRobots = response.headers.get("x-robots-tag") ?? "";
      if (/\b(?:noindex|none)\b/i.test(headerRobots)) {
        errors.push(`${loc}: sitemap URL is noindexed by X-Robots-Tag (${headerRobots})`);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (/^text\/html(?:\s*;|$)/i.test(contentType)) {
        const html = await response.text();
        const robots = [
          ...getMetaContents(html, "name", "robots"),
          ...getMetaContents(html, "name", "googlebot"),
        ].join(",");
        if (/\b(?:noindex|none)\b/i.test(robots)) {
          errors.push(`${loc}: sitemap URL is noindexed (${robots})`);
        }
        const canonical = getCanonical(html);
        if (canonical !== loc) {
          errors.push(`${loc}: sitemap URL canonical must match itself (got ${canonical || "missing"})`);
        }
      } else {
        errors.push(`${loc}: sitemap URL has unexpected Content-Type (${contentType || "missing"})`);
      }
    } finally {
      await cancelResponseBody(response);
    }
  });
}

function matchesCrawlRule(value, path) {
  const anchored = value.endsWith("$");
  const [prefix, ...segments] = (anchored ? value.slice(0, -1) : value).split("*");
  if (!path.startsWith(prefix)) return false;
  if (anchored && segments.length === 0) return path === prefix;

  const suffix = anchored ? segments.pop() : "";
  if (!path.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (const segment of segments) {
    const next = path.indexOf(segment, offset);
    if (next === -1) return false;
    offset = next + segment.length;
  }
  return offset <= path.length - suffix.length;
}

async function readRobotsGroups(url, label, errors) {
  const response = await fetchManual(url, { headers: { Accept: "text/plain" } });
  if (response.status !== 200 || !hasContentType(response, "text/plain")) {
    errors.push(`${label}: expected 200 text/plain, got ${response.status} ${response.headers.get("content-type")}`);
    await cancelResponseBody(response);
    return null;
  }

  const groups = [];
  let group = { agents: [], rules: [] };
  let hasRules = false;
  for (const line of (await response.text()).split(/\r?\n/)) {
    const [, directive, value] = line.split("#", 1)[0].trim().match(/^(user-agent|allow|disallow)\s*:\s*(.*?)$/i) ?? [];
    if (!directive) continue;
    if (directive.toLowerCase() === "user-agent") {
      if (hasRules) {
        groups.push(group);
        group = { agents: [], rules: [] };
        hasRules = false;
      }
      group.agents.push(value.toLowerCase());
    } else if (group.agents.length > 0) {
      hasRules = true;
      if (!value.startsWith("/")) continue;
      group.rules.push({ allow: directive.toLowerCase() === "allow", value });
    }
  }
  groups.push(group);
  return groups;
}

function crawlRulesFor(groups, agent) {
  const selected = groups.some(({ agents }) => agents.includes(agent)) ? agent : "*";
  return groups.filter(({ agents }) => agents.includes(selected)).flatMap(({ rules }) => rules)
    .sort((a, b) => b.value.length - a.value.length || Number(b.allow) - Number(a.allow));
}

export async function checkSitemapCrawl(baseUrl, locs, errors) {
  const groups = await readRobotsGroups(resolveRoute(baseUrl, "/robots.txt"), "robots.txt", errors);
  if (!groups) return;
  const rules = crawlRulesFor(groups, "googlebot");
  const blocked = [resolveRoute(baseUrl, "/sitemap.xml"), ...locs].filter((loc) => {
    const { pathname, search } = new URL(loc);
    return rules.find(({ value }) => matchesCrawlRule(value, pathname + search))?.allow === false;
  });
  if (blocked.length > 0) {
    errors.push(`robots.txt blocks Googlebot from ${blocked.length} sitemap resources: ${blocked.slice(0, 10).join(", ")}`);
  }
}

const API_IMAGE_PATHS = ["/api/og/v2/dossier/usdt-tether", "/api/badge/usdt-tether.svg"];

export async function checkApiImageCrawl(baseUrl, errors) {
  const url = resolveRoute(baseUrl, "/robots.txt");
  const groups = await readRobotsGroups(url, url, errors);
  if (!groups) return;
  for (const agent of ["googlebot-image", "twitterbot", "linkedinbot"]) {
    const rules = crawlRulesFor(groups, agent);
    for (const path of API_IMAGE_PATHS) {
      if (rules.find(({ value }) => matchesCrawlRule(value, path))?.allow === false) {
        errors.push(`${url} blocks ${agent} from ${path}`);
      }
    }
  }
}

function hasContentType(response, expected) {
  return response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === expected;
}

function checkDirectMarkdownHeaders(response, route, errors) {
  const robots = response.headers.get("x-robots-tag") ?? "";
  const link = response.headers.get("link") ?? "";
  const canonical = `<${SITE_ORIGIN}${route.slice(0, -"index.md".length)}>; rel="canonical"`;
  if (!/\bnoindex\b/i.test(robots)) errors.push(`${route} ${response.status}: missing X-Robots-Tag noindex`);
  if (!link.includes(canonical)) errors.push(`${route} ${response.status}: missing ${canonical} Link header`);
}

export async function checkHtmlCache(baseUrl, route, errors) {
  const url = new URL(route, baseUrl);
  const deployment = url.hostname.endsWith(`.${PAGES_APP_HOSTNAME}`);
  const read = async (phase, headers) => {
    const start = performance.now();
    const response = await fetchManual(url.href, { headers, signal: AbortSignal.timeout(10_000) });
    const ttfb = Math.round(performance.now() - start);
    const age = response.headers.get("age");
    const etag = response.headers.get("etag");
    const cache = response.headers.get("cache-control") ?? "";
    console.log(`${url.href} ${phase} HTTP ${response.status}, TTFB ${ttfb}ms, Age ${age ?? "missing"}, ETag ${etag ?? "missing"}, Cache-Control ${cache}`);
    if (ttfb > VITAL_BUDGETS.TTFB) console.warn(`::warning::${url.href} ${phase} TTFB ${ttfb}ms exceeds ${VITAL_BUDGETS.TTFB}ms`);
    if (phase === "conditional") {
      if (response.status !== 304 || response.body !== null) errors.push(`${url.href}: expected bodyless 304, got ${response.status}`);
    } else {
      if (response.status !== 200 || !hasContentType(response, "text/html")) errors.push(`${url.href}: expected HTML 200, got ${response.status}`);
      if (deployment ? !/\bno-store\b/i.test(cache) : !/\bmust-revalidate\b/i.test(cache) || hasImmutableCache(response.headers)) {
        errors.push(`${url.href}: unexpected HTML cache policy (${cache})`);
      }
      if (!deployment && phase === "warm" && !/^\d+$/.test(age ?? "")) console.warn(`::warning::${url.href} warm repeat lacks a valid Age header`);
    }
    // Finish the first transfer before looking for the newly stored POP copy.
    await response.arrayBuffer();
    return etag;
  };
  await read("initial");
  const etag = await read("warm");
  if (!deployment) {
    if (!etag) errors.push(`${url.href}: missing HTML ETag`);
    else await read("conditional", { "If-None-Match": etag });
  }
}

async function checkResponsePolicies(baseUrl, errors) {
  const deployment = readEnvFirst("SEO_LIVE_SMOKE_DEPLOYMENT_URL");
  const origins = [baseUrl];
  if (deployment) {
    const url = normalizeBaseUrl(deployment);
    if (url.protocol !== "https:" || url.port || url.username || url.password || !url.hostname.endsWith(`.${PAGES_APP_HOSTNAME}`)) {
      throw new Error("Expected an immutable Pages deployment URL");
    }
    origins.push(url);
  } else {
    console.warn("::notice::Deployment cache comparison unavailable. Set SEO_LIVE_SMOKE_DEPLOYMENT_URL to the immutable Pages URL.");
  }
  for (const origin of origins) {
    for (const route of ["/", DOSSIER]) {
      try { await checkHtmlCache(origin, route, errors); }
      catch (error) { errors.push(`${origin.origin}${route}: cache probe failed (${error.message})`); }
    }
  }
  for (const slug of WITHDRAWN_GUIDES) {
    const route = `/blog/${slug}/`;
    const response = await fetchManual(resolveRoute(baseUrl, route));
    if (response.status !== 404) errors.push(`${route}: withdrawn guide returned ${response.status}, expected 404`);
    await cancelResponseBody(response);
  }

  for (const route of ["/chains/", "/chains/ethereum/"]) {
    const response = await fetchManual(resolveRoute(baseUrl, route));
    if (response.status !== 200) {
      errors.push(`${route}: expected 200, got ${response.status}`);
    }
    if (hasImmutableCache(response.headers)) {
      errors.push(`${route}: HTML response has immutable cache-control`);
    }
    const ogUrls = getMetaContents(await response.text(), "property", "og:url");
    if (ogUrls.length !== 1 || ogUrls[0] !== resolveRoute(SITE_ORIGIN, route)) {
      errors.push(`${route}: expected one canonical og:url, got ${ogUrls.join(", ") || "none"}`);
    }
  }

  for (const route of ["/404", "/404/", "/_not-found", "/_not-found/"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await fetchManual(resolveRoute(baseUrl, route), { method });
      if (response.status !== 404 || !hasContentType(response, "text/html")
        || !/\bno-store\b/i.test(response.headers.get("cache-control") ?? "")
        || (method === "HEAD" && response.body !== null)) {
        errors.push(`${method} ${route}: expected 404 HTML with no-store, got ${response.status}`);
      }
      try {
        assertStaticCspHtml(response, await response.text(), `${method} ${route}`, { requireExternalized: method === "GET" });
      } catch (error) {
        errors.push(error.message);
      }
    }
  }

  await checkApiImageCrawl(API_ORIGIN, errors);
  const og = await fetchManual(resolveRoute(API_ORIGIN, API_IMAGE_PATHS[0]), { method: "HEAD" });
  const fallback = og.headers.get("location") ?? "";
  const validFallback = fallback.startsWith(`${SITE_ORIGIN}/og/v2/`) && /\/image-[a-f0-9]{64}\.png$/.test(fallback);
  if (og.body !== null || !(og.status === 200 && hasContentType(og, "image/png") || og.status === 302 && validFallback)) {
    errors.push(`HEAD /api/og/v2/dossier/usdt-tether: expected PNG headers or evergreen fallback, got ${og.status}`);
  }
  await cancelResponseBody(og);

  const map = await fetchManual(resolveRoute(baseUrl, "/safety-scores/map.json"), { method: "HEAD" });
  if (map.status !== 200 || !hasContentType(map, "application/json") || map.body !== null
    || map.headers.get("x-robots-tag") !== "noindex, follow" || map.headers.get("cache-control") !== "no-store") {
    errors.push(`HEAD /safety-scores/map.json: expected 200 JSON with noindex, follow and no-store, got ${map.status}`);
  }
  await cancelResponseBody(map);

  for (const [method, accept, type] of [
    ["GET", "text/html,text/markdown;q=0.2,*/*;q=1", "text/html"],
    ["GET", "text/markdown;q=0.8,text/html;q=0.2,*/*;q=1", "text/markdown"],
    ["HEAD", "text/*;q=0.2,text/markdown;q=0.8,*/*;q=1", "text/markdown"],
  ]) {
    const response = await fetchManual(resolveRoute(baseUrl, DOSSIER), { method, headers: { Accept: accept } });
    const vary = (response.headers.get("vary") ?? "").toLowerCase().split(",").map((value) => value.trim());
    if (response.status !== 200 || !hasContentType(response, type) || !vary.includes("accept")
      || (method === "HEAD" && response.body !== null)) {
      errors.push(`${method} ${DOSSIER} with Accept: ${accept}: expected 200 ${type} and Vary: Accept`);
    }
    await cancelResponseBody(response);
  }

  for (const route of [`${DOSSIER}index.md`, "/methodology/index.md"]) {
    const url = resolveRoute(baseUrl, route);
    const headers = { Accept: "text/markdown,*/*;q=0.8" };
    const response = await fetchManual(url, { headers });
    await cancelResponseBody(response);
    if (response.status !== 200 || !hasContentType(response, "text/markdown")) {
      errors.push(`${route}: expected direct markdown asset 200, got ${response.status}`);
      continue;
    }
    checkDirectMarkdownHeaders(response, route, errors);
    const etag = response.headers.get("etag");
    const modified = response.headers.get("last-modified");
    if (!etag && !modified) {
      errors.push(`${route}: missing validator for revalidation`);
      continue;
    }
    const condition = etag ? { "If-None-Match": etag } : { "If-Modified-Since": modified };
    for (const method of ["GET", "HEAD"]) {
      const revalidated = await fetchManual(url, { method, headers: { ...headers, ...condition } });
      if (revalidated.status !== 304 || revalidated.body !== null) {
        errors.push(`${method} ${route}: expected bodyless 304, got ${revalidated.status}`);
      } else {
        checkDirectMarkdownHeaders(revalidated, route, errors);
      }
      await cancelResponseBody(revalidated);
    }
  }
}

async function createContext(browser, baseUrl, { javaScriptEnabled, noSession = false }) {
  const context = await browser.newContext({
    javaScriptEnabled, serviceWorkers: "block", viewport: { width: 390, height: 844 },
  });
  if (noSession) {
    // A fresh context and a refused handshake keep even a successful browser
    // challenge from replacing the cookie-free state during hydration.
    // Analytics and challenge scripts can set cookies independently of the site session.
    await context.route((url) => url.origin !== baseUrl.origin, (route) => route.abort());
    await context.route("**/_site-data/session", (route) => route.fulfill({ status: 401, json: { error: "Site session required" } }));
  } else {
    const sessionCookie = await siteSessionCookie(baseUrl);
    if (sessionCookie) await context.addCookies([{ ...sessionCookie, domain: baseUrl.hostname }]);
  }
  return context;
}

export function readSnippetState(main, home) {
  const copy = main.cloneNode(true);
  copy.querySelectorAll("script,style,template,[hidden],[inert]").forEach((node) => node.remove());
  const grade = home
    ? copy.querySelector('[data-testid="homepage-overview-static"] tr:has(a[href="/stablecoin/usdt-tether/"]) td:last-child')?.textContent.trim()
    : copy.querySelector('[data-safety-grade-track] [aria-label^="Explain Safety Score "]')?.getAttribute("aria-label");
  const summary = copy.querySelector('[data-slot="card"]:has(a[href="/about/#editorial-ai-policy"]) p.font-serif')?.textContent.trim();
  copy.querySelectorAll("[data-nosnippet]").forEach((node) => node.remove());
  const leak = copy.textContent.replace(/\s+/g, " ").match(/Refresh failed|Failed to load this dataset/i)?.[0];
  return { grade, summary, leak };
}

async function checkSessionless(browser, baseUrl, route, baked, errors) {
  const context = await createContext(browser, baseUrl, { javaScriptEnabled: true, noSession: true });
  try {
    const page = await context.newPage();
    const response = await page.goto(resolveRoute(baseUrl, route), { waitUntil: "domcontentloaded", timeout: 20_000 });
    if (response?.status() !== 200) throw new Error(`document returned ${response?.status() ?? "no response"}`);
    // SessionLoader inserts this script from its mount effect. A sessionless
    // client may suppress API requests entirely, so probe admission separately.
    await page.locator("#pharos-turnstile").waitFor({ state: "attached", timeout: 15_000 });
    if (route === "/") await page.locator("#home-alt-rankings").scrollIntoViewIfNeeded({ timeout: 5_000 });
    const path = toSiteDataPath(route === "/" ? API_PATHS.reportCardsV9Table() : API_PATHS.reportCardsV9Detail("usdt-tether"));
    const denied = await page.evaluate(async ({ path, hint }) => {
      const result = await fetch(path, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000) });
      await result.body?.cancel();
      return { status: result.status, required: result.headers.get(hint) === "required" };
    }, { path, hint: SITE_SESSION_HINT_HEADER });
    if (denied.status !== 401 || !denied.required) errors.push(`${route}: expected session-required 401, got ${denied.status}`);
    console.log(`${route}: anonymous ${path} returned ${denied.status}, checking hydrated content`);
    // Cover both three-second session waits plus retry backoff. Sampling
    // immediately after mount can catch only the still-pending baked state.
    await page.waitForTimeout(10_000);
    if ((await context.cookies()).some((cookie) => cookie.name === SITE_SESSION_COOKIE_NAME)) {
      errors.push(`${route}: unexpected site session during cookie-free probe`);
    }
    const live = await page.locator("main").evaluate(readSnippetState, route === "/");
    if (live.leak) errors.push(`${route}: snippet-eligible <main> contains "${live.leak}" after 401`);
    if (!baked.grade || !/^(?:Explain Safety Score )?[A-F][+-]?(?:\s|$)/.test(baked.grade) || live.grade !== baked.grade) {
      errors.push(`${route}: baked USDT Safety Grade missing or changed after 401`);
    }
    if (route === DOSSIER && (!baked.summary || live.summary !== baked.summary)) {
      errors.push(`${route}: baked editorial summary missing or changed after 401`);
    }
  } catch (error) {
    errors.push(`${route}: sessionless 401 hydration check incomplete (${error.message})`);
  } finally {
    await context.close();
  }
}

async function checkBrowser(baseUrl, errors) {
  const chromium = await loadChromium();
  const browser = await launchChromiumBrowser(chromium);
  try {
    const context = await createContext(browser, baseUrl, { javaScriptEnabled: false });
    for (const check of JS_DISABLED_ROUTES) {
      const page = await context.newPage();
      const response = await page.goto(resolveRoute(baseUrl, check.route), {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      if (!response || response.status() >= 400) {
        errors.push(`${check.route}: JS-disabled navigation returned ${response?.status() ?? "no response"}`);
        await page.close();
        continue;
      }
      const h1Count = await page.locator("h1").count();
      const mainChars = await page
        .locator("main")
        .evaluate((main) => {
          const copy = main.cloneNode(true);
          copy.querySelectorAll("script,style,template").forEach((element) => element.remove());
          return copy.textContent?.replace(/\s+/g, " ").trim().length ?? 0;
        })
        .catch(() => 0);
      const linkCount = await page
        .locator("main a[href]")
        .count()
        .catch(() => 0);
      if (h1Count !== 1) {
        errors.push(`${check.route}: JS-disabled page has ${h1Count} h1 elements`);
      }
      if (mainChars < check.minMainChars) {
        errors.push(`${check.route}: JS-disabled main text too short (${mainChars} chars)`);
      }
      if (linkCount < check.minLinks) {
        errors.push(`${check.route}: JS-disabled link count too low (${linkCount})`);
      }
      if (check.route === "/" || check.route === DOSSIER) {
        const baked = await page.locator("main").evaluate(readSnippetState, check.route === "/");
        await checkSessionless(browser, baseUrl, check.route, baked, errors);
      }
      await page.close();
    }
    await context.close();
  } finally {
    await browser.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = normalizeBaseUrl(args.baseUrl);
  const errors = [];

  const locs = args.skipSitemap ? [] : await checkSitemap(baseUrl, errors);
  if (!args.skipSitemap && locs.length > 0) {
    await checkSitemapCrawl(baseUrl, locs, errors);
    await checkSitemapUrls(locs, args.sitemapLimit, errors);
  }
  await checkResponsePolicies(baseUrl, errors);
  if (!args.skipBrowser) {
    await checkBrowser(baseUrl, errors);
  }

  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`ERROR: ${error}`);
    }
    process.exit(1);
  }

  const sitemapLabel = args.skipSitemap
    ? "sitemap skipped"
    : `${Number.isFinite(args.sitemapLimit) ? Math.min(locs.length, args.sitemapLimit) : locs.length} sitemap URLs`;
  console.log(`OK: SEO live smoke passed for ${baseUrl.toString()} (${sitemapLabel})`);
}

export function isMainEntrypoint(importMetaUrl, argvPath = process.argv[1]) {
  if (!argvPath) {
    return false;
  }
  try {
    const modulePath = realpathSync(fileURLToPath(importMetaUrl));
    return pathToFileURL(modulePath).href === pathToFileURL(realpathSync(argvPath)).href;
  } catch {
    return false;
  }
}

if (isMainEntrypoint(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
