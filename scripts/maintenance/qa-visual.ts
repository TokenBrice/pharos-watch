#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { escapeHtml } from "@shared/lib/markup-escape";
import { assertCliUsage, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { launchChromiumBrowser } from "../lib/smoke-runtime.mjs";
import { previewRoutes, requireExport, startReplay } from "./preview-agent";
import { routeLoopbackOnly } from "./smoke-static-export-ui";

const USAGE = `Usage: npm run qa:visual -- [--routes /,/status/] [--viewports 390x844,768x1024,1280x900]
  [--themes light,dark] [--out-dir agents/visual-qa/latest] [--base-dir prior-run]
  [--dry-run] [--json] [--fail-on-issues]
Uses the existing out/ export with simulated data. Dry runs only print the capture plan.`;

type Capture = { route: string; width: number; height: number; theme: "light" | "dark"; file: string };
type Issue = { kind: "page" | "console" | "overflow" | "chart" | "touch" | "contrast" | "capture"; message: string };
type Result = Capture & { issues: Issue[]; captured: boolean };

export function parseVisualOptions(argv: readonly string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      routes: { type: "string" }, viewports: { type: "string" }, themes: { type: "string" },
      "out-dir": { type: "string" }, "base-dir": { type: "string" },
      json: { type: "boolean" }, "dry-run": { type: "boolean" }, "fail-on-issues": { type: "boolean" },
    },
  });
  if (values.help) return null;
  const outDir = resolve(String(values["out-dir"] ?? "agents/visual-qa/latest"));
  const baseDir = values["base-dir"] ? resolve(String(values["base-dir"])) : undefined;
  assertCliUsage(baseDir !== outDir, "--base-dir must differ from --out-dir");
  const csv = (value: unknown) => [...new Set(String(value).split(",").map((item) => item.trim()))];
  const viewports = csv(values.viewports ?? "390x844,768x1024,1280x900").map((size) => {
    const [width, height] = size.split("x").map(Number);
    assertCliUsage(/^[1-9]\d*x[1-9]\d*$/.test(size) && width <= 8192 && height <= 8192,
      "--viewports requires WIDTHxHEIGHT pairs with dimensions from 1 to 8192");
    return { width, height };
  });
  const themes = csv(values.themes ?? "light,dark").map((theme) => {
    assertCliUsage(theme === "light" || theme === "dark", "--themes accepts light,dark");
    return theme;
  });
  const captures: Capture[] = [];
  for (const route of previewRoutes(values.routes)) {
    const key = createHash("sha256").update(route).digest("hex").slice(0, 12);
    for (const { width, height } of viewports) {
      for (const theme of themes) {
        captures.push({ route, width, height, theme, file: `${key}-${width}x${height}-${theme}.png` });
      }
    }
  }
  return { captures, outDir, baseDir, json: !!values.json, dryRun: !!values["dry-run"], failOnIssues: !!values["fail-on-issues"] };
}

// Runs inside Chromium. Canvas converts computed colours (including oklch)
// to sRGB and composites translucent backgrounds and inherited ancestor
// opacity before sampling leaf text contrast.
export const CONTRAST_SCAN_SELECTOR =
  "h1,h2,h3,h4,h5,h6,p,li,td,th,[role=heading],a,button,span,label,summary,dt,dd,caption,input,strong,em,code,small,time";

function scanPage({ mobile, selector }: { mobile: boolean; selector: string }) {
  const issues: Issue[] = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth + 1) {
    issues.push({ kind: "overflow", message: `Document ${root.scrollWidth}px exceeds ${root.clientWidth}px` });
  }
  for (const svg of document.querySelectorAll<SVGSVGElement>('svg.recharts-surface, [role="figure"] svg, figure svg')) {
    if (!svg.checkVisibility() || svg.closest('button, .lucide, .sr-only')) continue;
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
  type Rgba = { r: number; g: number; b: number; a: number };
  const parseRgba = (color: string): Rgba => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a: a / 255 };
  };
  const sourceOver = (top: Rgba, bottom: Rgba): Rgba => {
    const a = top.a + bottom.a * (1 - top.a);
    if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
      g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
      b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
      a,
    };
  };
  const relativeLuminance = ({ r, g, b }: Rgba) => {
    const channel = (byte: number) => {
      const x = Math.min(255, Math.max(0, byte)) / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const isDarkSurface =
    root.classList.contains("dark") || getComputedStyle(root).colorScheme.split(/\s+/).includes("dark");
  let baseSurface: Rgba = isDarkSurface ? { r: 0, g: 0, b: 0, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
  for (const surface of [root, document.body]) {
    if (!surface) continue;
    baseSurface = sourceOver(parseRgba(getComputedStyle(surface).backgroundColor), baseSurface);
  }
  const NON_TEXT_INPUT_TYPES = new Set(["hidden", "checkbox", "radio", "range", "color", "file", "image"]);
  const leafTextFor = (element: HTMLElement): string => {
    if (element instanceof HTMLInputElement) {
      if (NON_TEXT_INPUT_TYPES.has((element.type || "text").toLowerCase())) return "";
      return (element.value || element.placeholder || "").trim();
    }
    let text = "";
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.nodeValue ?? "";
      }
    }
    return text.replace(/\s+/g, " ").trim();
  };
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    if (
      !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      || element.matches(":disabled, [aria-disabled='true']")
      || element.closest(".sr-only, [inert]")
    ) continue;
    const text = leafTextFor(element);
    if (!text || !element.offsetWidth || !element.offsetHeight) continue;
    const style = getComputedStyle(element);
    const elementBg = parseRgba(style.backgroundColor);
    const elementOpacity = Math.min(1, Math.max(0, Number.parseFloat(style.opacity) || 0));
    let bgLayer: Rgba = { ...elementBg, a: elementBg.a * elementOpacity };
    const fgOverSelf = sourceOver(parseRgba(style.color), elementBg);
    let fgLayer: Rgba = { ...fgOverSelf, a: fgOverSelf.a * elementOpacity };
    for (let node: HTMLElement | null = element.parentElement; node; node = node.parentElement) {
      const nodeStyle = getComputedStyle(node);
      const nodeBg = parseRgba(nodeStyle.backgroundColor);
      const nodeOpacity = Math.min(1, Math.max(0, Number.parseFloat(nodeStyle.opacity) || 0));
      bgLayer = sourceOver(bgLayer, nodeBg);
      bgLayer = { ...bgLayer, a: bgLayer.a * nodeOpacity };
      fgLayer = sourceOver(fgLayer, nodeBg);
      fgLayer = { ...fgLayer, a: fgLayer.a * nodeOpacity };
    }
    const bg = relativeLuminance(sourceOver(bgLayer, baseSurface));
    const fg = relativeLuminance(sourceOver(fgLayer, baseSurface));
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
    issues.push(...await page.evaluate(scanPage, { mobile: width < 768, selector: CONTRAST_SCAN_SELECTOR }));
    await page.screenshot({ path: join(outDir, file), animations: "disabled", caret: "hide" });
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
      const src = available ? `data:image/png;base64,${readFileSync(join(dir, file)).toString("base64")}` : null;
      return `<figure><figcaption>${caption}</figcaption>${src
        ? `<label><input type="checkbox" aria-label="Enlarge ${label} ${caption}"><img alt="${label} ${caption}" src="${src}"></label>`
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
    const results: Result[] = [];
    for (const capture of captures) results.push(await capturePage(browser, replay.origin, outDir, capture, frozenTime));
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
