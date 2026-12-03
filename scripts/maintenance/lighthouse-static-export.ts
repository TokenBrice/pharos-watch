#!/usr/bin/env node

import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import type { Server } from "node:http";
import { chromium } from "playwright";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { toSiteDataPath } from "@shared/lib/site-data-lane";
import { SAFETY_MAP_TEASER_MOBILE_WIDTH } from "@shared/lib/safety-map-artifacts";
import type { ReportCardsV9TableResponse } from "@shared/types/report-cards-v9-projections";
import { createStaticExportServer } from "./serve-static-export";
import { isDirectRun, launchChromiumBrowser, resolveStaticExportPort } from "../lib/smoke-runtime.mjs";

const OUT_DIR = path.resolve("out");
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_THRESHOLD = 95;
const DEFAULT_THROTTLING_METHOD = "devtools";
const DEFAULT_FORM_FACTOR = "mobile";
// Keep Lighthouse out of the default install because this is an advisory local
// probe; the pinned npx package makes the runtime-download tradeoff explicit.
const LIGHTHOUSE_PACKAGE = process.env.LIGHTHOUSE_PACKAGE?.trim() || "lighthouse@13.3.0";
const MAP_IMAGE = "/safety-scores/map.webp";
const MOBILE_MAP_IMAGE = `${MAP_IMAGE}?w=${SAFETY_MAP_TEASER_MOBILE_WIDTH}`;
const MAP_FALLBACK = "/safety-scores/map.png";
const MAP_IMAGES = [MAP_IMAGE, MOBILE_MAP_IMAGE, MAP_FALLBACK];
const V9_TABLE_PATH = API_PATHS.reportCardsV9Table();
const REPLAY_REQUIRED_DATA_PATHS = [
  [V9_TABLE_PATH, toSiteDataPath(V9_TABLE_PATH)],
  [toSiteDataPath(API_PATHS.stablecoins())],
];
const REPLAY_FIXTURES = new URL("./lighthouse-replay/safety-scores/", import.meta.url);
const ENV_FILE = path.resolve(".env.local");
const LIGHTHOUSE_CHILD_ENV_ALLOWLIST = [
  "CHROME_PATH",
  "CI",
  "HOME",
  "LOCALAPPDATA",
  "PATH",
  "PATHEXT",
  "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "XDG_CACHE_HOME",
];
const VALID_FORM_FACTORS = new Set(["mobile", "desktop"]);
const VALID_THROTTLING_METHODS = new Set(["devtools", "simulate", "provided"]);

if (existsSync(ENV_FILE)) {
  process.loadEnvFile(ENV_FILE);
}

interface LighthouseOptions {
  formFactor: string;
  help?: boolean;
  outputDir: string;
  route: string;
  threshold: number;
  throttlingMethod: string;
  url: string;
}

interface LighthouseNode {
  type?: string;
  selector?: string;
  snippet?: string;
}

interface LighthouseAuditItem extends LighthouseNode {
  node?: LighthouseNode;
  url?: string;
  statusCode?: number;
  finished?: boolean;
  mimeType?: string;
  resourceSize?: number;
  observedLargestContentfulPaintTs?: number;
}

interface LighthouseAudit {
  displayValue?: string;
  numericValue?: number;
  details?: { items?: LighthouseAuditItem[] };
}

interface LcpTraceEvent {
  name: string;
  ts: number;
  args?: {
    frame?: string;
    data?: { nodeId?: number; nodeName?: string; type?: string; DOMNodeId?: number; imageUrl?: string };
  };
}

interface LighthouseReport {
  audits: Record<string, LighthouseAudit>;
  categories: { performance: { score?: number | null } };
}

export function parseArgs(argv: readonly string[]): LighthouseOptions {
  const options: LighthouseOptions = {
    formFactor: process.env.LIGHTHOUSE_FORM_FACTOR?.trim() || DEFAULT_FORM_FACTOR,
    outputDir: process.env.LIGHTHOUSE_OUTPUT_DIR?.trim() || "agents/lighthouse",
    route: process.env.LIGHTHOUSE_ROUTE?.trim() || "/",
    threshold: Number.parseInt(process.env.LIGHTHOUSE_THRESHOLD ?? String(DEFAULT_THRESHOLD), 10),
    throttlingMethod: process.env.LIGHTHOUSE_THROTTLING_METHOD?.trim() || DEFAULT_THROTTLING_METHOD,
    url: process.env.LIGHTHOUSE_URL?.trim() || "",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const readValue = (name: string): string => {
      const inlinePrefix = `${name}=`;
      if (arg.startsWith(inlinePrefix)) return arg.slice(inlinePrefix.length);
      const value = argv[index + 1];
      if (!value) throw new Error(`Missing value for ${name}`);
      index += 1;
      return value;
    };

    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--form-factor" || arg.startsWith("--form-factor=")) {
      options.formFactor = readValue("--form-factor");
    } else if (arg === "--output-dir" || arg.startsWith("--output-dir=")) {
      options.outputDir = readValue("--output-dir");
    } else if (arg === "--route" || arg.startsWith("--route=")) {
      options.route = readValue("--route");
    } else if (arg === "--threshold" || arg.startsWith("--threshold=")) {
      options.threshold = Number.parseInt(readValue("--threshold"), 10);
    } else if (arg === "--throttling-method" || arg.startsWith("--throttling-method=")) {
      options.throttlingMethod = readValue("--throttling-method");
    } else if (arg === "--url" || arg.startsWith("--url=")) {
      options.url = readValue("--url");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isFinite(options.threshold) || options.threshold < 0 || options.threshold > 100) {
    throw new Error("--threshold must be a number from 0 to 100");
  }
  if (!VALID_FORM_FACTORS.has(options.formFactor)) {
    throw new Error("--form-factor must be one of: mobile, desktop");
  }
  if (!VALID_THROTTLING_METHODS.has(options.throttlingMethod)) {
    throw new Error("--throttling-method must be one of: devtools, simulate, provided");
  }

  return options;
}

function printHelp() {
  console.log(`Run Lighthouse performance scoring against the built static export.

Usage:
  npm run lighthouse:static
  npm run lighthouse:static -- --form-factor desktop
  npm run lighthouse:static -- --route /stability-index/ --threshold 95

Options:
  --route <path>       Static-export route to audit. Default: /
  --form-factor <type> Lighthouse form factor: mobile or desktop. Default: mobile
  --threshold <0-100> Minimum performance score required. Default: 95
  --throttling-method <method> Lighthouse throttling method. Default: devtools
  --output-dir <dir>  Directory for HTML/JSON reports. Default: agents/lighthouse
  --url <url>         Audit an already-running URL instead of starting the static server
`);
}

function normalizeRoute(route: string): string {
  if (!route || route === "/") return "/";
  return `/${route.replace(/^\/+/, "")}`;
}

function routeSlug(route: string): string {
  return (
    normalizeRoute(route)
      .replace(/^\/|\/$/g, "")
      .replace(/[^a-zA-Z0-9]+/g, "-") || "home"
  );
}

function timestampSlug(date = new Date()): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function buildBaseUrl(host: string, port: number): string {
  return `http://${host}:${port}`;
}

async function waitForReady(url: string): Promise<void> {
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.status < 400) return;
    } catch {
      // Server still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Static export server did not become ready at ${url}`);
}

export function createLighthouseChildEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  // Not `NodeJS.ProcessEnv`: Next's type augmentation makes NODE_ENV required,
  // and this is a deliberately empty allowlist-filtered env for a child process.
  const env: Record<string, string> = {};
  for (const key of LIGHTHOUSE_CHILD_ENV_ALLOWLIST) {
    const value = sourceEnv[key];
    if (value) env[key] = value;
  }
  return env;
}

function runCommand(command: string, args: string[]): Promise<number> {
  return new Promise<number>((resolve) => {
    const child = spawn(command, args, {
      // Next augments the global `NodeJS.ProcessEnv` to require NODE_ENV, which no
      // allowlist-filtered child env can satisfy — and NODE_ENV is deliberately not
      // in LIGHTHOUSE_CHILD_ENV_ALLOWLIST. Narrow cast at the boundary only.
      env: createLighthouseChildEnv() as NodeJS.ProcessEnv,
      stdio: "inherit",
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export async function loadSafetyScoresReplay() {
  const fixtures = new Map([
    [MOBILE_MAP_IMAGE, "map-400.webp"],
    [MAP_IMAGE, "map.webp"],
    [V9_TABLE_PATH, "v9-table.json"],
    [API_PATHS.stablecoins(), "stablecoins.json"],
    [API_PATHS.homepageSnapshot(), "homepage-snapshot.json"],
  ]);
  const replay = new Map<string, { file: Buffer; filePath: string }>();
  await Promise.all([...fixtures].map(async ([url, filePath]) => {
    let file = await readFile(new URL(filePath, REPLAY_FIXTURES));
    if (url === V9_TABLE_PATH) {
      // The synthetic publication must outrank any older preview embedded by the build.
      const table = JSON.parse(file.toString("utf8")) as ReportCardsV9TableResponse;
      const now = Math.floor(Date.now() / 1000);
      table.asOfSec = now - 60;
      table.updatedAt = now;
      table.publicationHealth.acceptedAtSec = now;
      table.publicationHealth.attemptedAtSec = now;
      file = Buffer.from(JSON.stringify(table));
    }
    const fixture = { file, filePath };
    replay.set(url, fixture);
    if (url.startsWith("/api/")) replay.set(toSiteDataPath(url), fixture);
  }));
  return replay;
}

export function assertHeroRequest(report: LighthouseReport, targetUrl: string, formFactor: string) {
  const expected = new URL(formFactor === "mobile" ? MOBILE_MAP_IMAGE : MAP_IMAGE, targetUrl).href;
  const allowed = MAP_IMAGES.map((image) => new URL(image, targetUrl).href);
  const requests = report.audits["network-requests"]?.details?.items ?? [];
  for (const request of requests) {
    if (!request.url || !allowed.includes(request.url)) continue;
    if (request.statusCode !== 200 || !request.finished || !request.resourceSize || !request.mimeType?.startsWith("image/")) {
      throw new Error(`Safety Scores hero media failed in Lighthouse: ${request.url} (HTTP ${request.statusCode ?? "unknown"})`);
    }
  }
  if (!requests.some((request) => request.url === expected)) {
    throw new Error(`Safety Scores hero media was not requested by Lighthouse: ${expected}`);
  }
  return expected;
}

export function assertReplayDataRequests(report: LighthouseReport, targetUrl: string) {
  const requests = report.audits["network-requests"]?.details?.items ?? [];
  for (const paths of REPLAY_REQUIRED_DATA_PATHS) {
    const expected = paths.map((pathname) => new URL(pathname, targetUrl).href);
    if (!requests.some(({ url, statusCode, finished }) => url && expected.includes(url) && statusCode === 200 && finished)) {
      throw new Error(`Safety Scores replay did not complete an HTTP 200 response for ${expected.join(" or ")}`);
    }
  }
}

async function verifyHeroDecode(targetUrl: string, formFactor: string, expected: string, verifyReplayRows: boolean) {
  const browser = process.env.CHROME_PATH
    ? await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true })
    : await launchChromiumBrowser(chromium);
  try {
    const viewport = formFactor === "mobile" ? { width: 412, height: 915 } : { width: 1350, height: 940 };
    const page = await browser.newPage({ viewport, isMobile: formFactor === "mobile" });
    await page.goto(targetUrl, { waitUntil: "load", timeout: 30_000 });
    const image = page.locator('a[href="/safety-scores/map/"] img').first();
    const decoded = await image.evaluate(async (img: HTMLImageElement) => {
      await img.decode();
      return { src: img.currentSrc, width: img.naturalWidth };
    }, undefined, { timeout: 5_000 });
    if (decoded.src !== expected || decoded.width <= 0) {
      throw new Error(`Safety Scores hero decoded ${decoded.src || "no source"} instead of ${expected}`);
    }
    if (verifyReplayRows) {
      await page.locator('#data a[href="/stablecoin/usdt-tether/"]:visible').first().waitFor({ timeout: 10_000 });
    }
  } finally {
    await browser.close();
  }
}

function buildScreenEmulationArgs(formFactor: string): string[] {
  if (formFactor === "desktop") {
    return [
      "--screenEmulation.mobile=false",
      "--screenEmulation.width=1350",
      "--screenEmulation.height=940",
      "--screenEmulation.deviceScaleFactor=1",
    ];
  }

  return ["--screenEmulation.mobile=true"];
}

export function buildLighthouseArgs({
  formFactor,
  reportBase,
  targetUrl,
  throttlingMethod,
  saveTrace = false,
}: {
  formFactor: string;
  reportBase: string;
  targetUrl: string;
  throttlingMethod: string;
  saveTrace?: boolean;
}): string[] {
  const deviceArgs =
    formFactor === "desktop"
      ? ["--preset=desktop"]
      : [`--form-factor=${formFactor}`, ...buildScreenEmulationArgs(formFactor)];

  return [
    "--yes",
    LIGHTHOUSE_PACKAGE,
    targetUrl,
    "--only-categories=performance",
    "--output=json",
    "--output=html",
    `--output-path=${reportBase}`,
    ...(saveTrace ? ["--save-assets"] : []),
    ...deviceArgs,
    `--throttling-method=${throttlingMethod}`,
    "--chrome-flags=--headless=new --no-sandbox",
    "--quiet",
  ];
}

export function lcpElement(report: LighthouseReport, trace: readonly LcpTraceEvent[] = []): string {
  const audits = report.audits;
  const lcpItems = audits["lcp-breakdown-insight"]?.details?.items
    ?? audits["largest-contentful-paint-element"]?.details?.items ?? [];
  const item = lcpItems.find((entry) => entry.type === "node" || entry.node);
  const node = item?.node ?? item;
  if (node?.selector || node?.snippet) return node.selector || node.snippet!;

  // A handoff can remove the winning node before Lighthouse resolves its selector.
  const timestamp = audits.metrics?.details?.items?.[0]?.observedLargestContentfulPaintTs;
  const winner = trace.find((event) => event.name === "largestContentfulPaint::Candidate" && event.ts === timestamp);
  const data = winner?.args?.data;
  if (!data) return "unknown";
  const image = data.nodeId === undefined ? undefined : trace.findLast((event) =>
    event.name === "LargestImagePaint::Candidate" && event.ts <= winner.ts
    && event.args?.frame === winner.args?.frame && event.args?.data?.DOMNodeId === data.nodeId);
  const source = image?.args?.data?.imageUrl;
  const label = data.nodeName || data.type || "element";
  return source ? `${label} (${source})` : `${label} (trace node ${data.nodeId ?? "unknown"})`;
}

export function printScoreSummary(
  report: LighthouseReport,
  reportPath: string,
  threshold: number,
  throttlingMethod: string,
  formFactor: string,
  hero?: string,
  winningLcp = lcpElement(report),
): void {
  const rawScore = report.categories.performance.score;
  const score = Number.isFinite(rawScore) && rawScore != null ? Math.round(rawScore * 100) : null;
  const audits = report.audits;
  const measure = (label: string, id: string, budget?: number) => {
    const audit = audits[id];
    const value = audit?.numericValue;
    const verdict = budget === undefined ? "—" : value === undefined || !Number.isFinite(value) ? "unknown"
      : value <= budget ? `pass (≤ ${budget})` : `fail (≤ ${budget})`;
    return [label, audit?.displayValue ?? (value === undefined ? "unknown" : String(value)), verdict];
  };
  const summary = [
    ["Score", score === null ? "unknown" : String(score), score === null ? "unknown" : score >= threshold ? "pass" : "fail"],
    measure("FCP", "first-contentful-paint"),
    measure("LCP", "largest-contentful-paint", 2500),
    ["LCP element", winningLcp, "—"],
    measure("Speed Index", "speed-index"),
    measure("TBT", "total-blocking-time", formFactor === "desktop" ? 150 : 200),
    measure("CLS", "cumulative-layout-shift", 0.10),
  ];
  if (hero) summary.push(["Safety Scores hero", hero, "—"]);

  console.log("\n[lighthouse-static] Performance summary");
  console.log(`[lighthouse-static] Form factor: ${formFactor}`);
  console.log(`[lighthouse-static] Throttling: ${throttlingMethod}`);
  for (const [label, value, verdict] of summary) {
    console.log(`[lighthouse-static] ${label}: ${value} | ${verdict}`);
  }
  console.log(`[lighthouse-static] Report: ${reportPath}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const cell = (value: string) => value.replace(/[|<>\r\n]/g, (char) => `&#${char.charCodeAt(0)};`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      `\n### Lighthouse: ${reportPath}`,
      `Form factor: ${formFactor}; throttling: ${throttlingMethod}; score threshold: ${threshold}.`,
      "",
      "| Metric | Measured | Verdict |",
      "| --- | --- | --- |",
      ...summary.map((row) => `| ${row.map(cell).join(" | ")} |`),
      "",
    ].join("\n"));
  }

  if (score === null) throw new Error("Lighthouse performance score is unavailable");
  if (score < threshold) {
    throw new Error(`Lighthouse performance score ${score} is below threshold ${threshold}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  if (!options.url && !existsSync(OUT_DIR)) {
    throw new Error("out/ not found. Run `npm run build` before `npm run lighthouse:static`.");
  }

  const outputDir = path.resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });

  const route = normalizeRoute(options.route);
  let server: Server | null = null;
  let targetUrl = options.url;
  const safetyScoresAudit = (targetUrl ? new URL(targetUrl).pathname : route).replace(/\/$/, "") === "/safety-scores";

  try {
    if (!targetUrl) {
      const host = process.env.STATIC_EXPORT_HOST?.trim() || DEFAULT_HOST;
      const port = await resolveStaticExportPort(host, {
        allocationErrorMessage: "Could not allocate local Lighthouse port",
      });
      const app = createStaticExportServer({
        host, port, rootDir: OUT_DIR,
        lighthouseReplay: safetyScoresAudit ? await loadSafetyScoresReplay() : undefined,
      });
      server = await app.listen();
      targetUrl = new URL(route, buildBaseUrl(host, port)).toString();
      await waitForReady(targetUrl);
      console.log(`[lighthouse-static] Serving static export at ${buildBaseUrl(host, port)}`);
    }

    const reportBase = path.join(outputDir, `${timestampSlug()}-${options.formFactor}-${routeSlug(route)}`);
    const lighthouseArgs = buildLighthouseArgs({
      formFactor: options.formFactor,
      reportBase,
      targetUrl,
      throttlingMethod: options.throttlingMethod,
      saveTrace: safetyScoresAudit,
    });

    console.log(`[lighthouse-static] Auditing ${targetUrl} (${options.formFactor}, threshold ${options.threshold})`);
    const code = await runCommand("npx", lighthouseArgs);
    if (code !== 0) {
      throw new Error(`Lighthouse exited with code ${code}`);
    }

    const jsonPath = `${reportBase}.report.json`;
    const report = JSON.parse(await readFile(jsonPath, "utf8")) as LighthouseReport;
    let winningLcp = lcpElement(report);
    if (safetyScoresAudit) {
      const tracePath = `${reportBase}-0.trace.json`;
      try {
        if (winningLcp === "unknown") {
          const { traceEvents } = JSON.parse(await readFile(tracePath, "utf8")) as { traceEvents: LcpTraceEvent[] };
          winningLcp = lcpElement(report, traceEvents);
        }
      } finally {
        await Promise.all([rm(tracePath, { force: true }), rm(`${reportBase}-0.devtoolslog.json`, { force: true })]);
      }
    }
    let hero: string | undefined;
    let heroError: unknown;
    if (safetyScoresAudit) {
      try {
        const expected = assertHeroRequest(report, targetUrl, options.formFactor);
        if (server) assertReplayDataRequests(report, targetUrl);
        await verifyHeroDecode(targetUrl, options.formFactor, expected, server !== null);
        hero = `decoded ${new URL(expected).pathname}${new URL(expected).search}`;
      } catch (error) {
        heroError = error;
        hero = error instanceof Error ? error.message : String(error);
      }
    }
    printScoreSummary(report, jsonPath, options.threshold, options.throttlingMethod, options.formFactor, hero, winningLcp);
    if (heroError) throw heroError;
  } finally {
    const runningServer = server;
    if (runningServer) {
      await new Promise<void>((resolve, reject) => {
        runningServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  }
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  main().catch((error) => {
    console.error(`[lighthouse-static] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
