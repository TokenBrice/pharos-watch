#!/usr/bin/env node

import { parseCliInteger, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { tsImport } from "tsx/esm/api";
const { siteSessionCookie } = await tsImport("../lib/site-session.ts", import.meta.url);

import { mkdir } from "node:fs/promises";
import { getAllAppRoutes } from "../lib/app-route-catalog.mjs";
import { isExpectedYieldDeepRouteUrl, isFatalRuntimeMessage } from "../lib/pages-asset-smoke.mjs";
import { join } from "node:path";
import {
  captureFailureScreenshot,
  ensureHttpUrl,
  getBoundedWorkerCount,
  isSameRouteUrl,
  launchChromiumBrowser,
  loadChromium,
  normalizeRouteList,
  parsePositiveInt,
  retrySmokeOperation,
} from "../lib/smoke-runtime.mjs";

const DEFAULT_URL = process.env.SMOKE_MOBILE_UI_URL ?? process.env.SMOKE_UI_URL ?? "http://localhost:3000";
const DEFAULT_WAIT_MS = 1500;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TOUCH_TARGET_PX = 44;
const DEFAULT_TOUCH_HARD_FLOOR_PX = 24;
const DEFAULT_DESKTOP_VIEWPORT = { label: "desktop-1280x900", width: 1280, height: 900 };
export const DEFAULT_TABLET_VIEWPORT = { label: "tablet-768x1024", width: 768, height: 1024 };
export const DEFAULT_MOBILE_UI_THEMES = ["light"];
export const DEFAULT_MOBILE_AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const ALLOWED_THEMES = new Set(["light", "dark"]);
const DEFAULT_MOBILE_UI_WORKERS = 2;
const MAX_MOBILE_UI_WORKERS = 6;

export const DEFAULT_MOBILE_UI_ROUTES = [
  "/",
  "/stablecoins/",
  "/screener/",
  "/stablecoin/usdt-tether/",
  "/stablecoin/usdc-circle/",
  "/safety-scores/",
  "/depeg/",
  "/stability-index/",
  "/timeline/",
  "/compare/",
  "/dependency-map/",
  "/flows/",
  "/alt-pegs/",
  "/liquidity/",
  "/chains/",
  "/yield/",
  "/freezewatch/",
  "/coverage/",
  "/portfolio/",
  "/cemetery/",
  "/pharoswatchbot/",
];

export const DEFAULT_MOBILE_UI_VIEWPORTS = [
  { label: "mobile-360x740", width: 360, height: 740 },
  { label: "mobile-390x844", width: 390, height: 844 },
  { label: "mobile-414x896", width: 414, height: 896 },
];

export function parseArgs(argv) {
  const skipDesktopDefault = (process.env.SMOKE_MOBILE_UI_SKIP_DESKTOP ?? "1") !== "0";
  const args = {
    allRoutes: process.env.SMOKE_MOBILE_UI_ALL_ROUTES === "1",
    axe: process.env.SMOKE_MOBILE_UI_AXE === "1",
    desktopViewport: process.env.SMOKE_MOBILE_UI_DESKTOP_VIEWPORT ?? "",
    failureScreenshotDir: process.env.SMOKE_MOBILE_UI_FAILURE_SCREENSHOT_DIR ?? "",
    includeDark: process.env.SMOKE_MOBILE_UI_INCLUDE_DARK === "1",
    includeTablet: process.env.SMOKE_MOBILE_UI_INCLUDE_TABLET === "1",
    routes: process.env.SMOKE_MOBILE_UI_ROUTES ?? "",
    skipDesktop: skipDesktopDefault,
    skipTouch: process.env.SMOKE_MOBILE_UI_SKIP_TOUCH === "1",
    strictTouchTargets: process.env.SMOKE_MOBILE_UI_STRICT_TOUCH_TARGETS === "1",
    themes: process.env.SMOKE_MOBILE_UI_THEMES ?? "",
    timeoutMs: process.env.SMOKE_MOBILE_UI_TIMEOUT_MS ?? "",
    url: DEFAULT_URL,
    viewports: process.env.SMOKE_MOBILE_UI_VIEWPORTS ?? "",
    waitMs: process.env.SMOKE_MOBILE_UI_WAIT_MS ?? "",
    workers: process.env.SMOKE_MOBILE_UI_WORKERS ?? "",
  };

  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["skip-desktop", "include-desktop"]],
    options: {
      "url": { type: "string" },
      "routes": { type: "string" },
      "all-routes": { type: "boolean" },
      "axe": { type: "boolean" },
      "viewports": { type: "string" },
      "themes": { type: "string" },
      "include-dark": { type: "boolean" },
      "include-tablet": { type: "boolean" },
      "desktop-viewport": { type: "string" },
      "timeout-ms": { type: "string" },
      "wait-ms": { type: "string" },
      "skip-desktop": { type: "boolean" },
      "include-desktop": { type: "boolean" },
      "skip-touch": { type: "boolean" },
      "strict-touch-targets": { type: "boolean" },
      "workers": { type: "string" },
      "failure-screenshot-dir": { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, "Usage: smoke-mobile-ui [--url value] [--routes value] [--all-routes] [--axe] [--viewports value] [--themes value] [--include-dark] [--include-tablet] [--desktop-viewport value] [--timeout-ms value] [--wait-ms value] [--skip-desktop] [--include-desktop] [--skip-touch] [--strict-touch-targets] [--workers value] [--failure-screenshot-dir value]")) return;
  if (values["url"] !== undefined) args.url = values["url"];
  if (values["routes"] !== undefined) args.routes = values["routes"];
  if (values["all-routes"] !== undefined) args.allRoutes = true;
  if (values["axe"] !== undefined) args.axe = true;
  if (values["viewports"] !== undefined) args.viewports = values["viewports"];
  if (values["themes"] !== undefined) args.themes = values["themes"];
  if (values["include-dark"] !== undefined) args.includeDark = true;
  if (values["include-tablet"] !== undefined) args.includeTablet = true;
  if (values["desktop-viewport"] !== undefined) args.desktopViewport = values["desktop-viewport"];
  if (values["timeout-ms"] !== undefined) args.timeoutMs = String(parseCliInteger(values["timeout-ms"], { name: "--timeout-ms", min: 1 }));
  if (values["wait-ms"] !== undefined) args.waitMs = String(parseCliInteger(values["wait-ms"], { name: "--wait-ms", min: 0 }));
  if (values["skip-desktop"] !== undefined) args.skipDesktop = true;
  if (values["include-desktop"] !== undefined) args.skipDesktop = false;
  if (values["skip-touch"] !== undefined) args.skipTouch = true;
  if (values["strict-touch-targets"] !== undefined) args.strictTouchTargets = true;
  if (values["workers"] !== undefined) args.workers = String(parseCliInteger(values["workers"], { name: "--workers", min: 1 }));
  if (values["failure-screenshot-dir"] !== undefined) args.failureScreenshotDir = values["failure-screenshot-dir"];
  return args;
}

export function parseRouteList(input, fallback = DEFAULT_MOBILE_UI_ROUTES, { allRoutes = false } = {}) {
  const effectiveFallback = allRoutes ? getAllAppRoutes() : fallback;
  return normalizeRouteList(input, effectiveFallback);
}

function parseViewportToken(token) {
  const normalized = (token ?? "").trim().toLowerCase();
  const match = normalized.match(/^(\d{2,5})x(\d{2,5})$/);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { label: `${width}x${height}`, width, height };
}

export function parseViewportList(input, fallback = DEFAULT_MOBILE_UI_VIEWPORTS) {
  const viewports = (input ?? "")
    .split(",")
    .map((token) => parseViewportToken(token))
    .filter(Boolean);
  return viewports.length > 0 ? viewports : fallback;
}

function parseDesktopViewport(input) {
  return parseViewportToken(input) ?? DEFAULT_DESKTOP_VIEWPORT;
}

export function parseThemeList(input, fallback = DEFAULT_MOBILE_UI_THEMES) {
  const seen = new Set();
  const themes = [];
  for (const token of (input ?? "").split(",")) {
    const normalized = token.trim().toLowerCase();
    if (!normalized || !ALLOWED_THEMES.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    themes.push(normalized);
  }
  return themes.length > 0 ? themes : fallback;
}

export function isAllowedSmallTouchTarget(target) {
  if (target.explicitAllow) return true;
  if (target.inVisualization) return true;
  if (target.isInlineTextLink) return true;
  if (target.isVisuallyHidden) return true;
  if (target.isFixedStatusStrip) return true;
  if (target.disabled) return true;
  return false;
}

export function isMeasurableTableRow(row) {
  // Skeleton rows are real <tr> elements rendered during loading states; they
  // say nothing about real column geometry.
  return !row.querySelector('[data-slot="skeleton"]');
}

export function getTouchScanOutcome(scan, { strictTouchTargets = false } = {}) {
  const hardFloor = scan.violations.filter((entry) => entry.severity === "hard-floor");
  const targetWarnings = scan.violations.filter((entry) => entry.severity === "target");
  const strictFailures = strictTouchTargets
    ? targetWarnings.filter(
        (entry) =>
          entry.strictRequired !== false
          && Math.min(entry.width ?? entry.height, entry.height) < DEFAULT_TOUCH_TARGET_PX,
      )
    : [];
  return {
    failCount: hardFloor.length + strictFailures.length,
    hardFloor,
    strictFailures,
    targetWarnings,
  };
}

/**
 * Cloudflare Email Obfuscation's injected decoder calls `href.indexOf` on every
 * anchor, which throws on Cemetery's SVG grave anchors (SVGAnimatedString).
 * The edge rule disables it for /cemetery/; this signature proves it stays off.
 */
export function isEmailDecoderIncompatibility(message) {
  return /email-decode(?:\.min)?\.js|\bhref\.indexOf is not a function/i.test(message ?? "");
}

/**
 * Classifies one captured runtime message from its complete text: the generic
 * fatal matcher or the Cemetery decoder signature, at any console level. Only
 * the stored display copy is truncated.
 */
/**
 * @param {string} type
 * @param {unknown} text
 */
export function classifyRuntimeMessage(type, text) {
  const fullText = String(text ?? "");
  return {
    type,
    text: fullText.slice(0, 240),
    fatal: isFatalRuntimeMessage(fullText) || isEmailDecoderIncompatibility(fullText),
  };
}

export function getConsoleScanOutcome(messages = []) {
  return {
    errors: messages.filter((entry) => entry.type === "error" || entry.type === "pageerror"),
    warnings: messages.filter((entry) => entry.type === "warning"),
  };
}

export function getTableScanOutcome(tableScan) {
  return {
    failCount: tableScan?.issues?.length ?? 0,
    issues: tableScan?.issues ?? [],
  };
}

export function getAxeScanOutcome(axeScan) {
  const violations = axeScan?.violations ?? [];
  const nodeCount = violations.reduce((sum, entry) => sum + (entry.nodeCount ?? entry.nodes?.length ?? 0), 0);
  return {
    failCount: violations.length,
    nodeCount,
    violations,
  };
}

let cachedAxeBuilderPromise = null;
async function loadAxeBuilder() {
  if (!cachedAxeBuilderPromise) {
    cachedAxeBuilderPromise = import("@axe-core/playwright").then((mod) => mod.default ?? mod.AxeBuilder);
  }
  return cachedAxeBuilderPromise;
}

async function runRouteAxeScan(page) {
  const AxeBuilder = await loadAxeBuilder();
  const axe = await new AxeBuilder({ page }).withTags(DEFAULT_MOBILE_AXE_TAGS).analyze();
  const violations = axe.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact ?? "unknown",
    nodeCount: violation.nodes.length,
  }));
  return {
    passesCount: axe.passes.length,
    violations,
  };
}

function joinUrl(baseUrl, route) {
  const parsed = new URL(baseUrl);
  if (route === "/") return parsed.toString();
  return new URL(route, parsed).toString();
}

function sanitizeLabel(label) {
  return label.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "route";
}

const SETTLE_POLL_INTERVAL_MS = 250;

async function waitForSettledPage(page, waitMs) {
  if (typeof page.waitForLoadState !== "function") {
    await page.evaluate((timeoutMs) => new Promise((resolve) => window.setTimeout(resolve, timeoutMs)), waitMs);
    return;
  }

  // Adaptive settle: the fixed post-load sleep this replaces existed to let
  // client hydration land data-driven table rows before the geometry scan
  // (/flows captured 0/5 columns under CPU contention). Waiting for network
  // idle plus one stable row/text sample pays only the real hydration time;
  // waitMs remains the hard cap so slow machines degrade to the old behavior
  // instead of flaking.
  const deadline = Date.now() + waitMs;
  try {
    await page.waitForLoadState("networkidle", { timeout: waitMs });
  } catch {
    return;
  }

  let previous = null;
  while (Date.now() < deadline) {
    const sample = await page.evaluate(
      () => `${document.querySelectorAll("tbody tr").length}:${(document.body?.innerText ?? "").length}`,
    );
    if (previous !== null && sample === previous) {
      return;
    }
    previous = sample;
    await page.waitForTimeout(Math.min(SETTLE_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
  }
}

function buildRouteCaptureScript() {
  const allowlistFn = isAllowedSmallTouchTarget.toString();
  const measurableRowFn = isMeasurableTableRow.toString();
  return `async ({ scanTableGeometry, scanTouchTargets, touchHardFloorPx, touchTargetPx, deps = {} }) => {
    const isAllowedSmallTouchTarget = ${allowlistFn};
    const isMeasurableTableRow = ${measurableRowFn};
    // Browser-lane test seam: the capture normally reads the page realm's bare
    // globals; injected deps let script tests drive it from a jsdom fixture.
    const { document = globalThis.document, window = globalThis.window, getComputedStyle = globalThis.getComputedStyle } = deps;
    const text = document.body?.innerText ?? "";
    const doc = document.documentElement;
    const body = document.body;
    const innerWidth = window.innerWidth;
    const scrollWidth = Math.max(doc?.scrollWidth ?? 0, body?.scrollWidth ?? 0);
    const overlayTexts = [
      "Unhandled Runtime Error",
      "Application error: a client-side exception has occurred",
      "Build Error",
      "Hydration failed",
    ];
    const hasFrameworkOverlay =
      Boolean(document.querySelector("[data-nextjs-dialog]"))
      || Array.from(document.querySelectorAll("nextjs-portal")).some((el) => (el.textContent ?? "").trim().length > 0)
      || overlayTexts.some((value) => text.includes(value));

    const isElementVisible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return (
        rect.width > 0
        && rect.height > 0
        && style.display !== "none"
        && style.visibility !== "hidden"
        && style.opacity !== "0"
        && !el.closest("[hidden], [inert], [aria-hidden='true']")
      );
    };

    const safeClassName = (el) => {
      const raw = typeof el.className === "string" ? el.className : "";
      return raw.replace(/\\s+/g, " ").trim();
    };

    const shortSelector = (el) => {
      const tag = el.tagName.toLowerCase();
      if (el.id) return \`\${tag}#\${el.id}\`;
      const role = el.getAttribute("role");
      const classes = safeClassName(el).split(" ").filter(Boolean).slice(0, 3).join(".");
      const rolePart = role ? \`[role="\${role}"]\` : "";
      return classes ? \`\${tag}\${rolePart}.\${classes}\` : \`\${tag}\${rolePart}\`;
    };

    const describeTarget = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const tagName = el.tagName.toLowerCase();
      const role = el.getAttribute("role") ?? "";
      const href = el.getAttribute("href") ?? "";
      const className = safeClassName(el);
      const explicitAllow = el.hasAttribute("data-mobile-smoke-allow-small-target");
      const inVisualization = el.matches(
        "svg.recharts-surface :is(path, circle, rect, polygon, line, ellipse, polyline), [data-chart-mark]"
      );
      const inTextBlock = Boolean(el.closest("p, li, article, [class*='prose'], [class*='markdown']"));
      const hasButtonChrome = /(?:^|\\s)(?:border|rounded-full|bg-)/.test(className);
      const isTextAnchor = tagName === "a" && role !== "button" && !hasButtonChrome;
      const isInlineTextLink =
        isTextAnchor
        && (inTextBlock || style.display.startsWith("inline") || (rect.height <= 28 && !hasButtonChrome));
      const isVisuallyHidden = className.split(" ").some((value) => value === "sr-only") && document.activeElement !== el;
      const isFixedStatusStrip =
        style.position === "fixed" && rect.width >= window.innerWidth - 2 && rect.height <= 8;
      const strictRequired = Boolean(
        tagName === "button"
        || tagName === "summary"
        || tagName === "tr"
        || ["input", "select", "textarea"].includes(tagName)
        || ["button", "combobox", "tab", "menuitem", "switch", "checkbox", "radio"].includes(role)
        || hasButtonChrome
        || /(?:^|\\s)(?:h-11|min-h-11|w-11|min-w-11|size-11)(?:\\s|$)/.test(className)
      );
      return {
        className,
        disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
        explicitAllow,
        height: Math.round(rect.height),
        href,
        inVisualization,
        isInlineTextLink,
        isFixedStatusStrip,
        isVisuallyHidden,
        label: (el.getAttribute("aria-label") || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80),
        role,
        selector: shortSelector(el),
        strictRequired,
        tagName,
        width: Math.round(rect.width),
      };
    };

    const intersects = (a, b) => (
      a.right > b.left
      && a.left < b.right
      && a.bottom > b.top
      && a.top < b.bottom
    );

    const getHorizontalViewport = (el) => {
      let current = el.parentElement;
      while (current && current !== document.body) {
        const style = getComputedStyle(current);
        if (style.overflowX === "auto" || style.overflowX === "scroll") {
          return current.getBoundingClientRect();
        }
        current = current.parentElement;
      }
      return { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
    };

    const getHorizontalClipAncestor = (el) => {
      let current = el.parentElement;
      while (current && current !== document.body) {
        const style = getComputedStyle(current);
        const overflowX = style.overflowX || style.overflow || "visible";
        if (overflowX === "auto" || overflowX === "scroll") {
          return null;
        }
        if (overflowX === "clip" || overflowX === "hidden") {
          return current;
        }
        current = current.parentElement;
      }
      return null;
    };

    const hasCollidingInlineChildren = (cell) => {
      const cellRect = cell.getBoundingClientRect();
      if (cellRect.width <= 0) return false;
      for (const child of Array.from(cell.children)) {
        if (!isElementVisible(child)) continue;
        const childStyle = getComputedStyle(child);
        if (childStyle.position === "absolute" || childStyle.position === "fixed") continue;
        if (safeClassName(child).split(" ").includes("sr-only")) continue;
        const childRect = child.getBoundingClientRect();
        if (childRect.right > cellRect.right + 4 || childRect.left < cellRect.left - 4) {
          return true;
        }
      }
      return false;
    };

    const textLikelyOverflowsCell = (cell, { isFixedTable = false } = {}) => {
      const text = (cell.innerText ?? cell.textContent ?? "").replace(/\\s+/g, " ").trim();
      if (text.length <= 1) return false;
      const style = getComputedStyle(cell);
      const overflowX = style.overflowX || style.overflow || "visible";
      const allowsOverflow = overflowX === "visible";
      const clipsWithoutEllipsis =
        (overflowX === "hidden" || overflowX === "clip") && style.textOverflow !== "ellipsis";
      const overflowsHorizontally = cell.clientWidth > 0 && cell.scrollWidth > cell.clientWidth + 4;
      if (allowsOverflow && (overflowsHorizontally || hasCollidingInlineChildren(cell))) {
        return true;
      }
      if (isFixedTable && clipsWithoutEllipsis && overflowsHorizontally) {
        return true;
      }
      return false;
    };

    const describeTableCell = (cell) => {
      const rect = cell.getBoundingClientRect();
      return {
        height: Math.round(rect.height),
        label: (cell.innerText ?? "").replace(/\\s+/g, " ").trim().slice(0, 60),
        selector: shortSelector(cell),
        width: Math.round(rect.width),
      };
    };

    const tableScan = {
      checked: 0,
      issues: [],
    };

    if (scanTableGeometry) {
      for (const table of document.querySelectorAll("table")) {
        if (!isElementVisible(table)) continue;
        // Screen-reader chart data tables live inside an sr-only wrapper: the
        // 1px clipped wrapper hides them visually, but the inner <table> keeps
        // its natural layout rects, so it has no visual geometry to check.
        if (table.closest(".sr-only")) continue;
        const measurableRows = Array.from(table.querySelectorAll("tbody tr"))
          .filter(isElementVisible)
          .filter(isMeasurableTableRow);
        // Column geometry is only meaningful once real data rows exist: an
        // empty or skeleton-only tbody (data still loading, or upstream/proxy
        // failure leaving the shell rendered) collapses fixed-layout columns
        // to zero width, so the table is unmeasurable rather than broken.
        if (measurableRows.length === 0) continue;
        tableScan.checked += 1;
        const tableRect = table.getBoundingClientRect();
        const isFixedTable =
          getComputedStyle(table).tableLayout === "fixed" || table.classList.contains("table-fixed");
        const tableViewport = getHorizontalViewport(table);
        const clipAncestor = getHorizontalClipAncestor(table);
        if (clipAncestor) {
          const clipWidth = clipAncestor.clientWidth || Math.round(clipAncestor.getBoundingClientRect().width);
          const tableWidth = Math.max(table.scrollWidth, Math.round(tableRect.width));
          if (clipWidth > 0 && tableWidth > clipWidth + 2) {
            tableScan.issues.push({
              kind: "table-clipped-by-ancestor",
              selector: shortSelector(table),
              detail: \`table width \${Math.round(tableWidth)}px clipped by \${shortSelector(clipAncestor)} (\${Math.round(clipWidth)}px)\`,
            });
          }
        }
        const headerCells = Array.from(table.querySelectorAll("thead th")).filter(isElementVisible);
        const visibleHeaderCells = headerCells
          .map((cell) => ({ cell, rect: cell.getBoundingClientRect() }))
          .filter(({ rect }) => rect.width > 1 && intersects(rect, tableViewport))
          .sort((a, b) => a.rect.left - b.rect.left);

        if (headerCells.length >= 3 && visibleHeaderCells.length < 3) {
          tableScan.issues.push({
            kind: "too-few-visible-columns",
            selector: shortSelector(table),
            detail: \`\${visibleHeaderCells.length}/\${headerCells.length} header columns visible\`,
          });
        }

        for (let index = 0; index < visibleHeaderCells.length - 1; index += 1) {
          const current = visibleHeaderCells[index];
          const next = visibleHeaderCells[index + 1];
          if (current.rect.right > next.rect.left + 1) {
            tableScan.issues.push({
              kind: "header-overlap",
              selector: shortSelector(table),
              detail: \`\${describeTableCell(current.cell).label || "header"} overlaps \${describeTableCell(next.cell).label || "next header"}\`,
            });
            break;
          }
        }

        const overflowingHeader = visibleHeaderCells.find(({ cell }) =>
          textLikelyOverflowsCell(cell, { isFixedTable }),
        );
        if (overflowingHeader) {
          tableScan.issues.push({
            kind: "header-text-overflow",
            selector: shortSelector(table),
            detail: JSON.stringify(describeTableCell(overflowingHeader.cell)),
          });
        }

        for (const row of measurableRows.slice(0, 3)) {
          const visibleCells = Array.from(row.children)
            .filter(isElementVisible)
            .map((cell) => ({ cell, rect: cell.getBoundingClientRect() }))
            .filter(({ rect }) => rect.width > 1 && intersects(rect, tableViewport))
            .sort((a, b) => a.rect.left - b.rect.left);
          const overflowingCell = visibleCells.find(({ cell }) =>
            textLikelyOverflowsCell(cell, { isFixedTable }),
          );
          if (overflowingCell) {
            tableScan.issues.push({
              kind: "body-cell-text-overflow",
              selector: shortSelector(table),
              detail: JSON.stringify(describeTableCell(overflowingCell.cell)),
            });
            break;
          }
        }

        if (tableRect.width < Math.min(window.innerWidth - 16, 320) && headerCells.length >= 4) {
          tableScan.issues.push({
            kind: "table-too-narrow",
            selector: shortSelector(table),
            detail: \`table width \${Math.round(tableRect.width)}px for \${headerCells.length} columns\`,
          });
        }
      }
    }

    const touchScan = {
      allowedSmallTargets: 0,
      checked: 0,
      skipped: scanTouchTargets ? 0 : null,
      violations: [],
    };

    if (scanTouchTargets) {
      const selector = [
        "a[href]",
        "button",
        "input:not([type='hidden'])",
        "select",
        "textarea",
        "summary",
        "[role='button']",
        "[role='link']",
        "[role='combobox']",
        "[role='tab']",
        "[role='menuitem']",
        "[tabindex]:not([tabindex='-1'])",
      ].join(",");
      const seen = new Set();
      for (const el of document.querySelectorAll(selector)) {
        if (seen.has(el) || !isElementVisible(el)) continue;
        seen.add(el);
        touchScan.checked += 1;
        const target = describeTarget(el);
        const minDimension = Math.min(target.width, target.height);
        if (minDimension >= touchTargetPx) continue;
        if (isAllowedSmallTouchTarget(target)) {
          touchScan.allowedSmallTargets += 1;
          continue;
        }
        touchScan.violations.push({
          ...target,
          minDimension,
          severity: minDimension < touchHardFloorPx ? "hard-floor" : "target",
        });
      }
    }

    return {
      hasFrameworkOverlay,
      innerWidth,
      overflowDelta: scrollWidth - innerWidth,
      scrollWidth,
      textLength: text.replace(/\\s+/g, " ").trim().length,
      textPreview: text.replace(/\\s+/g, " ").trim().slice(0, 160),
      title: document.title,
      tableScan,
      touchScan,
    };
  }`;
}

const ROUTE_CAPTURE_FN = Function(`return (${buildRouteCaptureScript()});`)();

// Exported as the browser-lane test seam: script tests evaluate this exact
// capture function against a controlled jsdom page to exercise the real
// table-scan logic (skeleton transition, header overlap, sr-only exclusion).
export { ROUTE_CAPTURE_FN };

export async function captureRoute(page, { axe = false, route, scanTableGeometry, scanTouchTargets, timeoutMs, url, viewport, waitMs }) {
  const routeUrl = joinUrl(url, route);
  const response = await page.goto(routeUrl, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
  await waitForSettledPage(page, waitMs);
  if (isProfileFeedbackInteractionRoute(route)) await exerciseProfileFeedbackDialog(page, timeoutMs);
  const summary = await page.evaluate(ROUTE_CAPTURE_FN, {
    scanTableGeometry,
    scanTouchTargets,
    touchHardFloorPx: DEFAULT_TOUCH_HARD_FLOOR_PX,
    touchTargetPx: DEFAULT_TOUCH_TARGET_PX,
  });
  const axeScan = axe ? await runRouteAxeScan(page) : null;
  return {
    ...summary,
    axeScan,
    route,
    routeUrl,
    finalUrl: page.url(),
    status: response?.status() ?? null,
    viewport,
  };
}

const PROFILE_FEEDBACK_INTERACTION_PATH = "/stablecoin/usdt-tether/";

export function isProfileFeedbackInteractionRoute(route) {
  try {
    const pathname = new URL(route, "https://pharos.invalid").pathname;
    return (pathname.endsWith("/") ? pathname : `${pathname}/`) === PROFILE_FEEDBACK_INTERACTION_PATH;
  } catch {
    return false;
  }
}

/**
 * Proves the representative profile hydrated: the existing exact-role "Report
 * issue" button opens the "Send Feedback" dialog and Escape closes it. Nothing
 * is submitted. A missing or nonresponsive control throws.
 */
export async function exerciseProfileFeedbackDialog(page, timeoutMs = 5000) {
  const timeout = Math.min(Math.max(timeoutMs, 1000), 10000);
  await page.getByRole("button", { name: "Report issue", exact: true }).click({ timeout });
  const dialog = page.getByRole("dialog", { name: "Send Feedback" });
  await dialog.waitFor({ state: "visible", timeout });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden", timeout });
}

/**
 * Records console errors/warnings and uncaught page errors. Fatal-ness is
 * classified from the complete text before the display copy is truncated.
 * Returns the detach function for the single listener lifecycle.
 */
export function attachRuntimeMessageListeners(page, sink) {
  const onConsole = (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      sink.push(classifyRuntimeMessage(message.type(), message.text()));
    }
  };
  const onPageError = (error) => {
    sink.push(classifyRuntimeMessage("pageerror", String(error?.stack ?? error?.message ?? error)));
  };
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  return () => {
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
  };
}

function formatViewport(viewport) {
  return `${viewport.width}x${viewport.height}`;
}

function formatTouchTarget(entry) {
  const label = entry.label ? ` "${entry.label}"` : "";
  return `${entry.severity} ${entry.selector}${label} ${entry.width}x${entry.height}`;
}

function formatConsoleMessage(entry) {
  return `${entry.type}: ${entry.text}`;
}

/**
 * @param {any} summary
 * @param {{ consoleMessages?: Array<{ type: string, text: string, fatal?: boolean }>, strictTouchTargets?: boolean }} options
 */
export function assertRouteSummary(summary, { consoleMessages = [], strictTouchTargets }) {
  const failures = [];
  const deepYieldId = /^\/stablecoin\/([^/]+)\/yield\/?$/.exec(new URL(summary.routeUrl).pathname)?.[1];
  const hasExpectedDestination = deepYieldId
    ? isExpectedYieldDeepRouteUrl(summary.finalUrl, { id: deepYieldId, route: summary.routeUrl }, summary.routeUrl)
    : isSameRouteUrl(summary.finalUrl, summary.routeUrl);
  if (!hasExpectedDestination) {
    failures.push(`unexpected destination ${summary.finalUrl} (requested ${summary.routeUrl})`);
  }
  if (summary.status != null && summary.status >= 400) {
    failures.push(`HTTP ${summary.status}`);
  }
  if (summary.textLength < 20) {
    failures.push(`blank or nearly blank body (${summary.textLength} chars)`);
  }
  if (summary.hasFrameworkOverlay) {
    failures.push("framework error overlay detected");
  }
  if (summary.overflowDelta > 1) {
    failures.push(`horizontal overflow ${summary.scrollWidth}px > ${summary.innerWidth}px`);
  }
  // Repeated identical errors (e.g. the decoder throwing once per anchor) count once.
  const fatalMessages = [
    ...new Map(
      consoleMessages.filter((entry) => entry.fatal === true).map((entry) => [`${entry.type}:${entry.text}`, entry]),
    ).values(),
  ];
  if (fatalMessages.length > 0) {
    failures.push(
      `fatal runtime errors=${fatalMessages.length} (${fatalMessages.slice(0, 3).map(formatConsoleMessage).join("; ")})`,
    );
  }
  const tableOutcome = getTableScanOutcome(summary.tableScan);
  if (tableOutcome.failCount > 0) {
    failures.push(
      `table geometry failures=${tableOutcome.failCount} (${tableOutcome.issues
        .slice(0, 3)
        .map((entry) => `${entry.kind} ${entry.detail}`)
        .join("; ")})`,
    );
  }
  if (summary.touchScan) {
    const touchOutcome = getTouchScanOutcome(summary.touchScan, { strictTouchTargets });
    if (touchOutcome.failCount > 0) {
      const blockingEntries = strictTouchTargets
        ? [...touchOutcome.hardFloor, ...touchOutcome.strictFailures]
        : touchOutcome.hardFloor;
      failures.push(
        `touch target failures=${touchOutcome.failCount} (${summary.touchScan.violations
          .filter((entry) => blockingEntries.includes(entry))
          .slice(0, 4)
          .map(formatTouchTarget)
          .join("; ")})`,
      );
    }
  }
  if (summary.axeScan) {
    const axeOutcome = getAxeScanOutcome(summary.axeScan);
    if (axeOutcome.failCount > 0) {
      failures.push(
        `axe WCAG 2.1 AA violations=${axeOutcome.failCount} (${axeOutcome.violations
          .slice(0, 4)
          .map((entry) => `${entry.id} [${entry.impact}] x${entry.nodeCount ?? entry.nodes?.length ?? 1}`)
          .join("; ")})`,
      );
    }
  }
  return failures;
}

async function maybeCaptureFailureScreenshot(page, dir, label) {
  const trimmed = (dir ?? "").trim();
  if (!trimmed) return null;
  await mkdir(trimmed, { recursive: true });
  const path = join(trimmed, `${sanitizeLabel(label)}.png`);
  return captureFailureScreenshot(page, path);
}

async function runRouteCheck(page, options) {
  const { failureScreenshotDir, strictTouchTargets, theme = "light", viewport } = options;
  await page.setViewportSize({ height: viewport.height, width: viewport.width });
  const consoleMessages = [];
  const detachRuntimeListeners = attachRuntimeMessageListeners(page, consoleMessages);
  try {
    const summary = await retrySmokeOperation(() => captureRoute(page, options), {
      retries: 1,
      onRetry: ({ error: navigationError }) => {
        console.log(
          `[mobile-ui-smoke] RETRY ${options.route} @ ${formatViewport(viewport)} [${theme}] after navigation error: ${
            navigationError instanceof Error ? navigationError.message.split("\n")[0] : String(navigationError)
          }`,
        );
      },
    });
    const failures = assertRouteSummary(summary, { consoleMessages, strictTouchTargets });
    if (failures.length > 0) {
      const screenshotPath = await maybeCaptureFailureScreenshot(
        page,
        failureScreenshotDir,
        `${theme}-${formatViewport(viewport)}-${options.route}`,
      );
      return { consoleMessages, failures, screenshotPath, summary };
    }
    return { consoleMessages, failures, screenshotPath: null, summary };
  } finally {
    detachRuntimeListeners();
  }
}

function printTouchWarnings(prefix, touchScan) {
  const targetWarnings = touchScan.violations.filter((entry) => entry.severity === "target");
  if (targetWarnings.length === 0) return;
  const preview = targetWarnings.slice(0, 5).map(formatTouchTarget).join("; ");
  console.log(`[mobile-ui-smoke] WARN ${prefix} touch target <44px count=${targetWarnings.length}: ${preview}`);
}

function printConsoleWarnings(prefix, consoleMessages) {
  const { errors, warnings } = getConsoleScanOutcome(consoleMessages);
  if (errors.length > 0) {
    const preview = errors.slice(0, 3).map(formatConsoleMessage).join("; ");
    console.log(`[mobile-ui-smoke] WARN ${prefix} console errors=${errors.length}: ${preview}`);
  }
  if (warnings.length === 0) return;
  const preview = warnings.slice(0, 3).map(formatConsoleMessage).join("; ");
  console.log(`[mobile-ui-smoke] WARN ${prefix} console warnings=${warnings.length}: ${preview}`);
}

function toCheckPlans(routes, viewports, themes = DEFAULT_MOBILE_UI_THEMES) {
  const plans = [];
  for (const theme of themes) {
    for (const viewport of viewports) {
      for (const route of routes) {
        plans.push({ route, theme, viewport });
      }
    }
  }
  return plans;
}

export function getMobileWorkerCount(taskCount, workersInput) {
  if (taskCount <= 0) {
    return 1;
  }
  return getBoundedWorkerCount(taskCount, workersInput, {
    fallback: DEFAULT_MOBILE_UI_WORKERS,
    maximum: MAX_MOBILE_UI_WORKERS,
  });
}

async function createThemedContext(browser, url, sessionCookie, theme) {
  const context = await browser.newContext({ colorScheme: theme });
  if (sessionCookie) await context.addCookies([{ ...sessionCookie, domain: new URL(url).hostname }]);
  await context.addInitScript((selectedTheme) => {
    try {
      window.localStorage.setItem("theme", selectedTheme);
    } catch {
      // Ignore storage restrictions on opaque origins.
    }
  }, theme);
  return context;
}

export async function run(argv = process.argv.slice(2)) {
  const rawArgs = parseArgs(argv);
  if (!rawArgs) return;
  const url = ensureHttpUrl(rawArgs.url, "Missing URL. Pass --url http://localhost:3000 or set SMOKE_MOBILE_UI_URL.");
  const routes = parseRouteList(rawArgs.routes, DEFAULT_MOBILE_UI_ROUTES, { allRoutes: rawArgs.allRoutes });
  const parsedViewports = parseViewportList(rawArgs.viewports);
  const hasTabletViewport = parsedViewports.some(
    (vp) => vp.width === DEFAULT_TABLET_VIEWPORT.width && vp.height === DEFAULT_TABLET_VIEWPORT.height,
  );
  const viewports = rawArgs.includeTablet && !hasTabletViewport
    ? [...parsedViewports, DEFAULT_TABLET_VIEWPORT]
    : parsedViewports;
  const parsedThemes = parseThemeList(rawArgs.themes);
  const themes = rawArgs.includeDark && !parsedThemes.includes("dark")
    ? [...parsedThemes, "dark"]
    : parsedThemes;
  const mobilePlans = toCheckPlans(routes, viewports, themes);
  const mobileWorkerCount = getMobileWorkerCount(mobilePlans.length, rawArgs.workers);
  const desktopViewport = parseDesktopViewport(rawArgs.desktopViewport);
  const timeoutMs = parsePositiveInt(rawArgs.timeoutMs, DEFAULT_TIMEOUT_MS);
  const waitMs = parsePositiveInt(rawArgs.waitMs, DEFAULT_WAIT_MS);

  console.log(`[mobile-ui-smoke] URL ${url}`);
  console.log(`[mobile-ui-smoke] Routes (${routes.length}${rawArgs.allRoutes ? ", all-routes" : ""}) ${routes.join(", ")}`);
  console.log(`[mobile-ui-smoke] Mobile viewports ${viewports.map(formatViewport).join(", ")}`);
  console.log(`[mobile-ui-smoke] Themes ${themes.join(", ")}`);
  if (rawArgs.axe) {
    console.log(`[mobile-ui-smoke] Axe WCAG 2.1 AA gate enabled (${DEFAULT_MOBILE_AXE_TAGS.join(", ")})`);
  }
  if (!rawArgs.skipDesktop) {
    console.log(`[mobile-ui-smoke] Desktop spot viewport ${formatViewport(desktopViewport)}`);
  }
  console.log(
    `[mobile-ui-smoke] Touch scan ${
      rawArgs.skipTouch ? "disabled" : rawArgs.strictTouchTargets ? "strict" : "hard-floor fail, 44px warn"
    }`,
  );
  console.log(`[mobile-ui-smoke] Mobile workers ${mobileWorkerCount}`);

  const chromium = await loadChromium();
  const browser = await launchChromiumBrowser(chromium);
  const sessionCookie = await siteSessionCookie(url);
  const contextsByTheme = new Map();
  for (const theme of themes) {
    contextsByTheme.set(theme, await createThemedContext(browser, url, sessionCookie, theme));
  }
  const failures = [];
  const formatThemeSuffix = (theme) => (themes.length === 1 && theme === "light" ? "" : ` [${theme}]`);

  function reportResult(mode, route, viewport, theme, result) {
    const { summary } = result;
    const prefix = `${route} @ ${formatViewport(viewport)}${formatThemeSuffix(theme)}`;
    if (result.failures.length) {
      failures.push({ ...result, prefix });
      console.log(`[mobile-ui-smoke] FAIL ${mode} ${prefix}: ${result.failures.join("; ")}`);
      if (result.screenshotPath) console.log(`[mobile-ui-smoke] FAIL screenshot ${result.screenshotPath}`);
      return;
    }
    const touch = mode === "mobile" ? ` touchChecked=${summary.touchScan.checked}` : "";
    const axe = summary.axeScan ? ` axeViolations=${summary.axeScan.violations.length}` : "";
    console.log(`[mobile-ui-smoke] OK ${mode} ${prefix} overflow=${summary.overflowDelta}px tablesChecked=${summary.tableScan.checked}${touch}${axe}`);
    printConsoleWarnings(prefix, result.consoleMessages);
    if (mode === "mobile" && !rawArgs.skipTouch && !rawArgs.strictTouchTargets) printTouchWarnings(prefix, summary.touchScan);
  }

  try {
    const runMobileWorker = async (workerIndex) => {
      const pagesByTheme = new Map();
      try {
        for (let planIndex = workerIndex; planIndex < mobilePlans.length; planIndex += mobileWorkerCount) {
          const { route, theme, viewport } = mobilePlans[planIndex];
          let page = pagesByTheme.get(theme);
          if (!page) {
            page = await contextsByTheme.get(theme).newPage();
            pagesByTheme.set(theme, page);
          }
          const result = await runRouteCheck(page, {
            axe: rawArgs.axe,
            failureScreenshotDir: rawArgs.failureScreenshotDir,
            route,
            scanTableGeometry: true,
            scanTouchTargets: !rawArgs.skipTouch,
            strictTouchTargets: rawArgs.strictTouchTargets,
            theme,
            timeoutMs,
            url,
            viewport,
            waitMs,
          });
          reportResult("mobile", route, viewport, theme, result);
        }
      } finally {
        for (const page of pagesByTheme.values()) {
          await page.close();
        }
      }
    };

    await Promise.all(Array.from({ length: mobileWorkerCount }, (_unused, index) => runMobileWorker(index)));

    if (!rawArgs.skipDesktop) {
      for (const theme of themes) {
        const desktopPage = await contextsByTheme.get(theme).newPage();
        try {
          for (const route of routes) {
            const result = await runRouteCheck(desktopPage, {
              axe: rawArgs.axe,
              failureScreenshotDir: rawArgs.failureScreenshotDir,
              route,
              scanTableGeometry: true,
              scanTouchTargets: false,
              strictTouchTargets: false,
              theme,
              timeoutMs,
              url,
              viewport: desktopViewport,
              waitMs,
            });
            reportResult("desktop", route, desktopViewport, theme, result);
          }
        } finally {
          await desktopPage.close();
        }
      }
    }

    if (failures.length > 0) {
      const lines = failures.map((failure) => `- ${failure.prefix}: ${failure.failures.join("; ")}`);
      throw new Error(`Mobile UI smoke found ${failures.length} failing check(s):\n${lines.join("\n")}`);
    }

    console.log("[mobile-ui-smoke] All checks passed.");
  } finally {
    for (const context of contextsByTheme.values()) {
      await context.close();
    }
    await browser.close();
  }
}

runDirectCli(import.meta.url, run, { label: "mobile-ui-smoke" });
