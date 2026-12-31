#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { escapeHtml } from "@shared/lib/markup-escape";
import { assertCliUsage, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { launchChromiumBrowser } from "../lib/smoke-runtime.mjs";
import { previewRoutes, requireExport, startReplay } from "./preview-agent";
import { routeLoopbackOnly } from "./smoke-static-export-ui";

const USAGE = `Usage: npm run qa:visual -- [--routes /,/status/] [--viewports 390x844,768x1024,1280x900]
  [--themes light,dark] [--ci-matrix] [--out-dir agents/visual-qa/latest] [--base-dir prior-run]
  [--dry-run] [--json] [--fail-on-issues]
Uses the existing out/ export with simulated data. Dry runs only print the capture plan.
--ci-matrix caps routes at 6 and defaults viewports to 390x844,1280x900 (light & dark).`;

export const DEFAULT_VISUAL_VIEWPORTS = "390x844,768x1024,1280x900";
export const CI_MATRIX_VIEWPORTS = "390x844,1280x900";
export const CI_MATRIX_MAX_ROUTES = 6;
export const VISUAL_QA_CONCURRENCY = 4;

type Capture = { route: string; width: number; height: number; theme: "light" | "dark"; file: string };
type Issue = { kind: "page" | "console" | "overflow" | "chart" | "touch" | "contrast" | "capture"; message: string };
type Result = Capture & { issues: Issue[]; captured: boolean };

export function parseVisualOptions(argv: readonly string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      routes: { type: "string" }, viewports: { type: "string" }, themes: { type: "string" },
      "ci-matrix": { type: "boolean" },
      "out-dir": { type: "string" }, "base-dir": { type: "string" },
      json: { type: "boolean" }, "dry-run": { type: "boolean" }, "fail-on-issues": { type: "boolean" },
    },
  });
  if (values.help) return null;
  const ciMatrix = !!values["ci-matrix"];
  const outDir = resolve(String(values["out-dir"] ?? "agents/visual-qa/latest"));
  const baseDir = values["base-dir"] ? resolve(String(values["base-dir"])) : undefined;
  assertCliUsage(baseDir !== outDir, "--base-dir must differ from --out-dir");
  const csv = (value: unknown) => [...new Set(String(value).split(",").map((item) => item.trim()))];
  const viewports = csv(values.viewports ?? (ciMatrix ? CI_MATRIX_VIEWPORTS : DEFAULT_VISUAL_VIEWPORTS)).map((size) => {
    const [width, height] = size.split("x").map(Number);
    assertCliUsage(/^[1-9]\d*x[1-9]\d*$/.test(size) && width <= 8192 && height <= 8192,
      "--viewports requires WIDTHxHEIGHT pairs with dimensions from 1 to 8192");
    return { width, height };
  });
  const themes = csv(values.themes ?? "light,dark").map((theme) => {
    assertCliUsage(theme === "light" || theme === "dark", "--themes accepts light,dark");
    return theme;
  });
  const routes = previewRoutes(values.routes);
  const boundedRoutes = ciMatrix ? routes.slice(0, CI_MATRIX_MAX_ROUTES) : routes;
  const captures: Capture[] = [];
  for (const route of boundedRoutes) {
    const key = createHash("sha256").update(route).digest("hex").slice(0, 12);
    for (const { width, height } of viewports) {
      for (const theme of themes) {
        captures.push({ route, width, height, theme, file: `${key}-${width}x${height}-${theme}.png` });
      }
    }
  }
  return { captures, outDir, baseDir, ciMatrix, json: !!values.json, dryRun: !!values["dry-run"], failOnIssues: !!values["fail-on-issues"] };
}

export async function runBoundedPool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]!, index);
    }
  }));
  return results;
}

// Runs inside Chromium. Canvas converts computed colours (including oklch)
// to sRGB and composites translucent backgrounds and inherited ancestor
// opacity before sampling leaf text contrast.
export const CONTRAST_SCAN_SELECTOR =
  "h1,h2,h3,h4,h5,h6,p,li,td,th,[role=heading],a,button,span,label,summary,dt,dd,caption,input,strong,em,code,small,time";

// Keep every step inline without nested named helper functions so tsx/esbuild
// never injects __name(...) references into the browser-evaluated function body.
export function scanPage({ mobile, selector }: { mobile: boolean; selector: string }) {
  const issues: Issue[] = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth + 1) {
    issues.push({ kind: "overflow", message: `Document ${root.scrollWidth}px exceeds ${root.clientWidth}px` });
  }
  for (const svg of document.querySelectorAll<SVGSVGElement>('svg.recharts-surface, [role="figure"] svg, figure svg')) {
    if (!svg.checkVisibility() || svg.closest("button, .lucide, .sr-only")) continue;
    const { width, height } = svg.getBoundingClientRect();
    if (!(width > 0 && height > 0) || svg.outerHTML.includes("NaN")) {
      issues.push({ kind: "chart", message: `${svg.closest("[aria-label]")?.getAttribute("aria-label") ?? "SVG"} · ${width}×${height} or invalid geometry` });
    }
  }
  if (mobile) {
    const controls = 'button, a[href], input, select, textarea, summary, [role="button"], [role="tab"], [role="switch"], [role="checkbox"]';
    for (const element of document.querySelectorAll<HTMLElement>(controls)) {
      if (element.matches("svg g[data-chart-mark]")) continue;
      if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || element.matches(":disabled") || element.closest(".sr-only, [inert]")) continue;
      const { width, height } = element.getBoundingClientRect();
      if (width >= 24 && height >= 24) continue;
      const label = element.getAttribute("aria-label") || element.innerText || element.tagName;
      issues.push({ kind: "touch", message: `${label.trim().slice(0, 64)} · ${width.toFixed(1)}×${height.toFixed(1)}px` });
    }
  }
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const isDarkSurface =
    root.classList.contains("dark") || getComputedStyle(root).colorScheme.split(/\s+/).includes("dark");
  let baseR = isDarkSurface ? 0 : 255;
  let baseG = isDarkSurface ? 0 : 255;
  let baseB = isDarkSurface ? 0 : 255;
  let baseA = 1;
  for (const surface of [root, document.body]) {
    if (!surface) continue;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = getComputedStyle(surface).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, aByte] = ctx.getImageData(0, 0, 1, 1).data;
    const topA = aByte / 255;
    const outA = topA + baseA * (1 - topA);
    if (outA > 0) {
      baseR = (r * topA + baseR * baseA * (1 - topA)) / outA;
      baseG = (g * topA + baseG * baseA * (1 - topA)) / outA;
      baseB = (b * topA + baseB * baseA * (1 - topA)) / outA;
      baseA = outA;
    }
  }
  const nonTextInputTypes = new Set(["hidden", "checkbox", "radio", "range", "color", "file", "image"]);
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    if (
      !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      || element.matches(":disabled, [aria-disabled='true']")
      || element.closest(".sr-only, [inert]")
    ) continue;
    let text = "";
    if (element instanceof HTMLInputElement) {
      if (!nonTextInputTypes.has((element.type || "text").toLowerCase())) {
        text = (element.value || element.placeholder || "").trim();
      }
    } else {
      for (const node of element.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          text += node.nodeValue ?? "";
        }
      }
      text = text.replace(/\s+/g, " ").trim();
    }
    if (!text || !element.offsetWidth || !element.offsetHeight) continue;
    const style = getComputedStyle(element);
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = style.backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const [ebR, ebG, ebB, ebAByte] = ctx.getImageData(0, 0, 1, 1).data;
    const ebA = ebAByte / 255;

    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = style.color;
    ctx.fillRect(0, 0, 1, 1);
    const [fcR, fcG, fcB, fcAByte] = ctx.getImageData(0, 0, 1, 1).data;
    const fcA = fcAByte / 255;

    const elementOpacity = Math.min(1, Math.max(0, Number.parseFloat(style.opacity) || 0));
    let bgR = ebR;
    let bgG = ebG;
    let bgB = ebB;
    let bgA = ebA * elementOpacity;

    const fgSelfA = fcA + ebA * (1 - fcA);
    let fgR = fgSelfA > 0 ? (fcR * fcA + ebR * ebA * (1 - fcA)) / fgSelfA : 0;
    let fgG = fgSelfA > 0 ? (fcG * fcA + ebG * ebA * (1 - fcA)) / fgSelfA : 0;
    let fgB = fgSelfA > 0 ? (fcB * fcA + ebB * ebA * (1 - fcA)) / fgSelfA : 0;
    let fgA = fgSelfA * elementOpacity;

    for (let node: HTMLElement | null = element.parentElement; node; node = node.parentElement) {
      const nodeStyle = getComputedStyle(node);
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0, 0, 0, 0)";
      ctx.fillStyle = nodeStyle.backgroundColor;
      ctx.fillRect(0, 0, 1, 1);
      const [nbR, nbG, nbB, nbAByte] = ctx.getImageData(0, 0, 1, 1).data;
      const nbA = nbAByte / 255;
      const nodeOpacity = Math.min(1, Math.max(0, Number.parseFloat(nodeStyle.opacity) || 0));

      const nextBgA = bgA + nbA * (1 - bgA);
      if (nextBgA > 0) {
        bgR = (bgR * bgA + nbR * nbA * (1 - bgA)) / nextBgA;
        bgG = (bgG * bgA + nbG * nbA * (1 - bgA)) / nextBgA;
        bgB = (bgB * bgA + nbB * nbA * (1 - bgA)) / nextBgA;
        bgA = nextBgA * nodeOpacity;
      } else {
        bgR = 0; bgG = 0; bgB = 0; bgA = 0;
      }

      const nextFgA = fgA + nbA * (1 - fgA);
      if (nextFgA > 0) {
        fgR = (fgR * fgA + nbR * nbA * (1 - fgA)) / nextFgA;
        fgG = (fgG * fgA + nbG * nbA * (1 - fgA)) / nextFgA;
        fgB = (fgB * fgA + nbB * nbA * (1 - fgA)) / nextFgA;
        fgA = nextFgA * nodeOpacity;
      } else {
        fgR = 0; fgG = 0; fgB = 0; fgA = 0;
      }
    }

    const finalBgA = bgA + baseA * (1 - bgA);
    const compBgR = finalBgA > 0 ? (bgR * bgA + baseR * baseA * (1 - bgA)) / finalBgA : 0;
    const compBgG = finalBgA > 0 ? (bgG * bgA + baseG * baseA * (1 - bgA)) / finalBgA : 0;
    const compBgB = finalBgA > 0 ? (bgB * bgA + baseB * baseA * (1 - bgA)) / finalBgA : 0;

    const finalFgA = fgA + baseA * (1 - fgA);
    const compFgR = finalFgA > 0 ? (fgR * fgA + baseR * baseA * (1 - fgA)) / finalFgA : 0;
    const compFgG = finalFgA > 0 ? (fgG * fgA + baseG * baseA * (1 - fgA)) / finalFgA : 0;
    const compFgB = finalFgA > 0 ? (fgB * fgA + baseB * baseA * (1 - fgA)) / finalFgA : 0;

    const bgChan = [compBgR, compBgG, compBgB];
    const fgChan = [compFgR, compFgG, compFgB];
    const weights = [0.2126, 0.7152, 0.0722];
    let bg = 0;
    let fg = 0;
    for (let i = 0; i < 3; i++) {
      const bx = Math.min(255, Math.max(0, bgChan[i]!)) / 255;
      const fx = Math.min(255, Math.max(0, fgChan[i]!)) / 255;
      bg += weights[i]! * (bx <= 0.04045 ? bx / 12.92 : ((bx + 0.055) / 1.055) ** 2.4);
      fg += weights[i]! * (fx <= 0.04045 ? fx / 12.92 : ((fx + 0.055) / 1.055) ** 2.4);
    }
    const ratio = (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
    const size = parseFloat(style.fontSize);
    const floor = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    if (ratio < floor) issues.push({ kind: "contrast", message: `${text.slice(0, 64)} · ${ratio.toFixed(2)}:1 below ${floor}:1` });
  }
  return issues;
}

async function capturePage(browser: Browser, origin: string, outDir: string, capture: Capture, frozenTime: Date): Promise<Result> {
  const { width, height, theme, route, file } = capture;
  const issues: Issue[] = [];
  const context = await browser.newContext({
    viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce", timezoneId: "UTC",
    locale: "en-US", serviceWorkers: "block", hasTouch: width < 768,
  });
  context.setDefaultTimeout(12_000);
  try {
    await context.route("**/*", (request) => routeLoopbackOnly(origin, request));
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.addInitScript((value) => localStorage.setItem("theme", value), theme);
    const page = await context.newPage();
    await page.clock.setFixedTime(frozenTime);
    page.on("pageerror", (error) => issues.push({ kind: "page", message: error.message }));
    page.on("console", (message) => {
      if (message.type() === "error") issues.push({ kind: "console", message: `${message.text()} ${message.location().url.replace(origin, "")}`.trim() });
    });
    const response = await page.goto(origin + route, { waitUntil: "networkidle" });
    if (!response?.ok()) issues.push({ kind: "page", message: `Navigation HTTP ${response?.status() ?? "failed"}` });
    await page.evaluate(async () => { await document.fonts.ready; });
    try {
      await page.waitForFunction(() => [...document.querySelectorAll('[role="figure"], .recharts-responsive-container')]
        .every((frame) => !frame.checkVisibility() || (!frame.querySelector("[data-chart-skeleton-variant]")
          && frame.querySelector("svg, canvas, [data-tier-step]"))),
      undefined, { timeout: 2500 });
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
      issues.push({ kind: "chart", message: "A visible chart figure did not render an SVG" });
    }
    // Reveal offscreen `content-visibility: auto` subtrees before the full-page
    // audit and screenshot so Chromium paints skipped sections instead of empty
    // intrinsic-size boxes (preserving on-screen `layout style paint` containment
    // and leaving `content-visibility: hidden` untouched).
    await page.evaluate(() => {
      for (const element of document.querySelectorAll<HTMLElement>("*")) {
        const computed = getComputedStyle(element);
        if (computed.contentVisibility === "auto") {
          element.style.contentVisibility = "visible";
          if (computed.contain === "none") {
            element.style.contain = "layout style paint";
          }
        }
      }
    });
    issues.push(...await page.evaluate(scanPage, { mobile: width < 768, selector: CONTRAST_SCAN_SELECTOR }));
    await page.screenshot({ path: join(outDir, file), fullPage: true, animations: "disabled", caret: "hide" });
    return { ...capture, issues, captured: true };
  } catch (error) {
    issues.push({ kind: "capture", message: error instanceof Error ? error.message : String(error) });
    return { ...capture, issues, captured: false };
  } finally {
    await context.close();
  }
}

export function visualReport(results: Result[], frozenTime: Date) {
  const counts: Record<string, number> = {};
  let issueCount = 0;
  for (const { issues } of results) {
    issueCount += issues.length;
    for (const { kind } of issues) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  const captured = results.filter((r) => r.captured).length;
  return { status: captured === results.length ? "ok" : "incomplete", frozenTime: frozenTime.toISOString(), captured, issueCount, counts, results };
}

function relativeImageSrc(fromDir: string, targetDir: string, file: string): string {
  const rel = relative(fromDir, join(targetDir, file)).replaceAll("\\", "/");
  const prefixed = rel.startsWith("./") || rel.startsWith("../") ? rel : `./${rel}`;
  return prefixed
    .split("/")
    .map((segment) => (segment === "." || segment === ".." ? segment : encodeURIComponent(segment)))
    .join("/");
}

export function contactSheet(report: ReturnType<typeof visualReport>, outDir: string, baseDir?: string) {
  const sections = new Map<string, string[]>();
  const path = baseDir && join(baseDir, "report.json");
  const baseline: ReturnType<typeof visualReport> | undefined = path && existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  const availableFiles = new Set(baseline?.status === "ok"
    ? baseline.results.filter((entry) => entry.captured).map((entry) => entry.file) : []);
  for (const result of report.results) {
    const { route, theme, width, height, file, issues } = result;
    const label = `${width}×${height} · ${theme}`;
    const picture = (dir: string, caption: string, available: boolean) => {
      const src = available ? relativeImageSrc(outDir, dir, file) : null;
      return `<figure><figcaption>${caption}</figcaption>${src
        ? `<label><input type="checkbox" aria-label="Enlarge ${label} ${caption}"><img alt="${label} ${caption}" src="${escapeHtml(src)}" loading="lazy"></label>`
        : "No capture"}</figure>`;
    };
    const before = baseDir ? picture(baseDir, "Before", availableFiles.has(file) && existsSync(join(baseDir, file))) : "";
    const group = sections.get(route) ?? [];
    group.push(`<article><strong>${label}</strong><div>${before}${picture(outDir, baseDir ? "After" : "Current", result.captured)}</div>
      ${issues.length ? `<details><summary>${issues.length} issues</summary><ul>${issues.map((i) =>
        `<li>${i.kind} · ${escapeHtml(i.message)}</li>`).join("")}</ul></details>` : "No issues"}</article>`);
    sections.set(route, group);
  }
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Pharos visual QA</title><style>
body{font:15px/1.5 system-ui;background:#eff3f7;color:#162a3e;margin:2vw}h2{overflow-wrap:anywhere}
section,article div{display:flex;gap:10px;align-items:flex-start}section{overflow:auto;padding-bottom:12px}
article{padding:12px;background:white;border-radius:10px;flex:1}figure{margin:6px 0;flex:1;min-width:155px}
img{width:100%;cursor:zoom-in}input{position:absolute;opacity:0}input:focus-visible+img{outline:3px solid teal}
input:checked+img{position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#102030ed;cursor:zoom-out;z-index:1}
summary{cursor:pointer;color:#92251a}ul{padding-left:18px;overflow-wrap:anywhere;max-width:26ch}
</style><h1>Pharos visual QA</h1><p>${report.captured}/${report.results.length} captures · ${report.issueCount} issues · Simulated data · Click a screenshot to enlarge</p>
${[...sections].map(([route, items]) => `<h2>${escapeHtml(route)}</h2><section>${items.join("")}</section>`).join("")}</html>`;
}

runDirectCli(import.meta.url, async () => {
  const options = parseVisualOptions(process.argv.slice(2));
  if (!options) return console.log(USAGE);
  if (options.dryRun) return console.log(options.json ? JSON.stringify(options) : options.captures);
  requireExport();
  const { outDir, baseDir, captures } = options;
  if (baseDir && (!existsSync(baseDir) || !statSync(baseDir).isDirectory())) throw new Error(`Missing baseline directory ${baseDir}`);
  mkdirSync(outDir, { recursive: true });
  // Freeze at the export, so server-rendered relative times and replay data
  // share a clock even when inspecting the same build days later.
  const frozenTime = statSync("out/index.html").mtime;
  const replay = await startReplay(0, Math.floor(frozenTime.getTime() / 1000));
  let browser: Browser | undefined;
  try {
    browser = await launchChromiumBrowser(chromium, {
      log: console.error, timeout: 25_000, args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    const results = await runBoundedPool(
      captures,
      VISUAL_QA_CONCURRENCY,
      (capture) => capturePage(browser!, replay.origin, outDir, capture, frozenTime),
    );
    const report = visualReport(results, frozenTime);
    const sheet = join(outDir, "index.html");
    writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
    writeFileSync(sheet, contactSheet(report, outDir, baseDir));
    console.log(options.json ? JSON.stringify(report) : `${report.captured}/${captures.length} captures · ${report.issueCount} issues · ${sheet}`);
    if (report.captured !== captures.length || (options.failOnIssues && report.issueCount)) process.exitCode = 1;
  } finally {
    replay.close();
    await browser?.close();
  }
}, { label: "qa:visual", usage: USAGE });
