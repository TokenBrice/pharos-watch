#!/usr/bin/env node

import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Result as AxeViolation } from "axe-core";
import { chromium, type Browser, type Page } from "playwright";
import { resolveAppRouteCatalog } from "../lib/app-route-catalog.mjs";
import { assertCliUsage, parseCliInteger, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { launchChromiumBrowser } from "../lib/smoke-runtime.mjs";
import { previewRoutes, requireExport, startReplay } from "./preview-agent";
import { routeLoopbackOnly } from "./smoke-static-export-ui";

const USAGE = `Usage: npm run qa:a11y -- [--routes /,/status/] [--themes light,dark]
  [--viewports 390x844,768x1024,1280x900] [--interactive] [--workers 2]
  [--out-dir agents/a11y-qa/latest] [--dry-run] [--json] [--fail-on-violations]
Audits all src/app/**/page.tsx route templates (or explicit --routes) with @axe-core/playwright
against WCAG 2.1 AA tags on the local static export replay. Dry runs only print the audit plan.`;

export const WCAG_21_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] as const;
export const DEFAULT_A11Y_THEMES = ["light", "dark"] as const;
export const DEFAULT_A11Y_VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1280, height: 900 },
] as const;
export const INTERACTIVE_HUB_ROUTES = new Set([
  "/",
  "/screener/",
  "/yield/",
  "/stablecoin/usdt-tether/",
]);

type Theme = "light" | "dark";
type Viewport = { width: number; height: number };

export interface A11yAuditTask {
  route: string;
  template: string | null;
  width: number;
  height: number;
  theme: Theme;
  interactive: boolean;
}

export interface CompactAxeViolation {
  id: string;
  impact: string;
  help: string;
  helpUrl: string;
  tags: string[];
  nodeCount: number;
  sampleTargets: string[];
}

export interface InteractiveAuditOutcome {
  state: string;
  status: "audited" | "skipped" | "error";
  reason?: string;
  violationCount: number;
  nodeCount: number;
  violations: CompactAxeViolation[];
}

export interface A11yAuditResult {
  route: string;
  template: string | null;
  width: number;
  height: number;
  theme: Theme;
  status: "ok" | "error";
  httpStatus: number | null;
  error?: string;
  passesCount: number;
  incompleteCount: number;
  violationCount: number;
  nodeCount: number;
  violations: CompactAxeViolation[];
  interactive: InteractiveAuditOutcome[];
}

export function parseA11yOptions(argv: readonly string[], { appDir }: { appDir?: string } = {}) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      routes: { type: "string" },
      themes: { type: "string" },
      viewports: { type: "string" },
      "out-dir": { type: "string" },
      workers: { type: "string" },
      interactive: { type: "boolean" },
      "fail-on-violations": { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help) return null;

  const outDir = resolve(String(values["out-dir"] ?? "agents/a11y-qa/latest"));
  const workers = parseCliInteger(values.workers ?? 2, { name: "--workers", min: 1, max: 6 });
  const csv = (value: unknown) => [...new Set(String(value).split(",").map((item) => item.trim()).filter(Boolean))];

  const rawViewports = csv(values.viewports ?? "390x844,768x1024,1280x900");
  assertCliUsage(rawViewports.length > 0, "--viewports requires at least one WIDTHxHEIGHT pair");
  const viewports: Viewport[] = rawViewports.map((size) => {
    const [width, height] = size.split("x").map(Number);
    assertCliUsage(
      /^[1-9]\d*x[1-9]\d*$/.test(size) && width <= 8192 && height <= 8192,
      "--viewports requires WIDTHxHEIGHT pairs with dimensions from 1 to 8192",
    );
    return { width, height };
  });

  const rawThemes = csv(values.themes ?? "light,dark");
  assertCliUsage(rawThemes.length > 0, "--themes accepts light,dark");
  const themes: Theme[] = rawThemes.map((theme) => {
    assertCliUsage(theme === "light" || theme === "dark", "--themes accepts light,dark");
    return theme;
  });

  const catalog = resolveAppRouteCatalog({ appDir, strict: true });
  const templateByRoute = new Map(catalog.entries.map((entry) => [entry.route, entry.template]));
  const fullCatalog = values.routes === undefined;
  const routes = fullCatalog ? catalog.routes : previewRoutes(values.routes);
  const interactive = Boolean(values.interactive);

  const tasks: A11yAuditTask[] = [];
  for (const route of routes) {
    const template = templateByRoute.get(route) ?? null;
    for (const { width, height } of viewports) {
      for (const theme of themes) {
        tasks.push({
          route,
          template,
          width,
          height,
          theme,
          interactive: interactive && INTERACTIVE_HUB_ROUTES.has(route),
        });
      }
    }
  }

  return {
    fullCatalog,
    discoveredTemplates: catalog.templates.length,
    routes,
    themes,
    viewports,
    tasks,
    workers,
    interactive,
    outDir,
    dryRun: Boolean(values["dry-run"]),
    json: Boolean(values.json),
    failOnViolations: Boolean(values["fail-on-violations"]),
  };
}

function summarizeViolations(violations: readonly AxeViolation[]): {
  compact: CompactAxeViolation[];
  nodeCount: number;
} {
  let nodeCount = 0;
  const compact: CompactAxeViolation[] = violations.map((violation) => {
    const count = violation.nodes.length;
    nodeCount += count;
    const sampleTargets = violation.nodes
      .slice(0, 5)
      .map((node) => node.target.map(String).join(" > "));
    return {
      id: violation.id,
      impact: violation.impact ?? "unknown",
      help: violation.help,
      helpUrl: violation.helpUrl,
      tags: [...violation.tags],
      nodeCount: count,
      sampleTargets,
    };
  });
  return { compact, nodeCount };
}

async function runAxe(page: Page) {
  const axe = await new AxeBuilder({ page }).withTags([...WCAG_21_AA_TAGS]).analyze();
  const { compact, nodeCount } = summarizeViolations(axe.violations);
  return {
    passesCount: axe.passes.length,
    incompleteCount: axe.incomplete.length,
    violationCount: compact.length,
    nodeCount,
    violations: compact,
  };
}

interface InteractiveProbe {
  state: string;
  matches: (route: string, width: number) => boolean;
  open: (page: Page) => Promise<boolean>;
  close: (page: Page) => Promise<void>;
}

const INTERACTIVE_PROBES: readonly InteractiveProbe[] = [
  {
    state: "mobile-nav-drawer",
    matches: (_route, width) => width < 1024,
    open: async (page) => {
      const trigger = page.getByRole("button", { name: "Menu", exact: true }).first();
      if (!(await trigger.isVisible().catch(() => false))) return false;
      await trigger.click({ timeout: 3000 });
      await page.getByRole("dialog").first().waitFor({ state: "visible", timeout: 3000 });
      return true;
    },
    close: async (page) => {
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").first().waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
    },
  },
  {
    state: "command-palette",
    matches: (route) => route === "/",
    open: async (page) => {
      const trigger = page.locator(
        'button[aria-label="Search stablecoins and pages"]:visible, button[aria-label*="Search"]:visible',
      ).first();
      if (!(await trigger.isVisible().catch(() => false))) return false;
      await trigger.click({ timeout: 3000 });
      await page.getByRole("dialog").first().waitFor({ state: "visible", timeout: 3000 });
      return true;
    },
    close: async (page) => {
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").first().waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
    },
  },
  {
    state: "filter-menu",
    matches: (route) => route === "/screener/" || route === "/yield/",
    open: async (page) => {
      const trigger = page.locator(
        'main [role="combobox"]:visible, main button[aria-haspopup="listbox"]:visible, main button[aria-haspopup="menu"]:visible, main button[aria-haspopup="dialog"]:visible',
      ).first();
      if (!(await trigger.isVisible().catch(() => false))) return false;
      await trigger.click({ timeout: 3000 });
      await page.waitForTimeout(200);
      return true;
    },
    close: async (page) => {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
    },
  },
  {
    state: "feedback-dialog",
    matches: (route) => route === "/stablecoin/usdt-tether/",
    open: async (page) => {
      const trigger = page.getByRole("button", { name: "Report issue", exact: true }).first();
      if (!(await trigger.isVisible().catch(() => false))) return false;
      await trigger.click({ timeout: 3000 });
      await page.getByRole("dialog", { name: "Send Feedback" }).waitFor({ state: "visible", timeout: 3000 });
      return true;
    },
    close: async (page) => {
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "Send Feedback" }).waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
    },
  },
];

async function runInteractiveProbes(page: Page, task: A11yAuditTask): Promise<InteractiveAuditOutcome[]> {
  if (!task.interactive) return [];
  const outcomes: InteractiveAuditOutcome[] = [];
  for (const probe of INTERACTIVE_PROBES) {
    if (!probe.matches(task.route, task.width)) continue;
    try {
      const opened = await probe.open(page);
      if (!opened) {
        outcomes.push({
          state: probe.state,
          status: "skipped",
          reason: "trigger not visible at viewport",
          violationCount: 0,
          nodeCount: 0,
          violations: [],
        });
        continue;
      }
      const axe = await runAxe(page);
      outcomes.push({
        state: probe.state,
        status: "audited",
        violationCount: axe.violationCount,
        nodeCount: axe.nodeCount,
        violations: axe.violations,
      });
    } catch (error) {
      outcomes.push({
        state: probe.state,
        status: "error",
        reason: error instanceof Error ? error.message : String(error),
        violationCount: 0,
        nodeCount: 0,
        violations: [],
      });
    } finally {
      await probe.close(page).catch(() => {});
    }
  }
  return outcomes;
}

async function auditTask(browser: Browser, origin: string, task: A11yAuditTask, frozenTime: Date): Promise<A11yAuditResult> {
  const context = await browser.newContext({
    viewport: { width: task.width, height: task.height },
    colorScheme: task.theme,
    reducedMotion: "reduce",
    timezoneId: "UTC",
    locale: "en-US",
    serviceWorkers: "block",
    hasTouch: task.width < 768,
  });
  context.setDefaultTimeout(15_000);
  try {
    await context.route("**/*", (request) => routeLoopbackOnly(origin, request));
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.addInitScript((value) => localStorage.setItem("theme", value), task.theme);
    const page = await context.newPage();
    await page.clock.setFixedTime(frozenTime);
    const response = await page.goto(origin + task.route, { waitUntil: "networkidle" });
    const httpStatus = response?.status() ?? null;
    if (!response?.ok()) {
      return {
        route: task.route,
        template: task.template,
        width: task.width,
        height: task.height,
        theme: task.theme,
        status: "error",
        httpStatus,
        error: `Navigation HTTP ${httpStatus ?? "failed"}`,
        passesCount: 0,
        incompleteCount: 0,
        violationCount: 0,
        nodeCount: 0,
        violations: [],
        interactive: [],
      };
    }
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.waitForTimeout(150);
    const baseAxe = await runAxe(page);
    const interactive = await runInteractiveProbes(page, task);
    const hasInteractiveError = interactive.some((entry) => entry.status === "error");
    return {
      route: task.route,
      template: task.template,
      width: task.width,
      height: task.height,
      theme: task.theme,
      status: hasInteractiveError ? "error" : "ok",
      httpStatus,
      ...(hasInteractiveError ? { error: "One or more interactive probes failed" } : {}),
      ...baseAxe,
      interactive,
    };
  } catch (error) {
    return {
      route: task.route,
      template: task.template,
      width: task.width,
      height: task.height,
      theme: task.theme,
      status: "error",
      httpStatus: null,
      error: error instanceof Error ? error.message : String(error),
      passesCount: 0,
      incompleteCount: 0,
      violationCount: 0,
      nodeCount: 0,
      violations: [],
      interactive: [],
    };
  } finally {
    await context.close();
  }
}

export function buildA11yReport(
  results: readonly A11yAuditResult[],
  {
    discoveredTemplates,
    fullCatalog,
    frozenTime,
  }: { discoveredTemplates: number; fullCatalog: boolean; frozenTime: Date },
) {
  const byImpact: Record<string, number> = {};
  const byRule: Record<string, { impact: string; occurrences: number; nodes: number }> = {};
  const byTheme: Record<string, number> = {};
  const byViewport: Record<string, number> = {};
  const attemptedTemplates = new Set<string>();
  const okTemplates = new Set<string>();
  const failedTemplates = new Set<string>();
  let completedAudits = 0;
  let failedAudits = 0;
  let totalViolations = 0;
  let totalViolationNodes = 0;

  const tallyViolations = (violations: readonly CompactAxeViolation[], theme: Theme, viewportKey: string) => {
    for (const violation of violations) {
      totalViolations += 1;
      totalViolationNodes += violation.nodeCount;
      byImpact[violation.impact] = (byImpact[violation.impact] ?? 0) + violation.nodeCount;
      byTheme[theme] = (byTheme[theme] ?? 0) + violation.nodeCount;
      byViewport[viewportKey] = (byViewport[viewportKey] ?? 0) + violation.nodeCount;
      const current = byRule[violation.id] ?? { impact: violation.impact, occurrences: 0, nodes: 0 };
      current.occurrences += 1;
      current.nodes += violation.nodeCount;
      byRule[violation.id] = current;
    }
  };

  for (const result of results) {
    if (result.template) {
      attemptedTemplates.add(result.template);
      if (result.status === "ok") okTemplates.add(result.template);
      else failedTemplates.add(result.template);
    }
    if (result.status === "ok") completedAudits += 1;
    else failedAudits += 1;
    const viewportKey = `${result.width}x${result.height}`;
    tallyViolations(result.violations, result.theme, viewportKey);
    for (const probe of result.interactive) {
      tallyViolations(probe.violations, result.theme, viewportKey);
    }
  }

  const completedTemplates = new Set([...okTemplates].filter((template) => !failedTemplates.has(template)));
  const coveragePct = discoveredTemplates > 0
    ? Number(((completedTemplates.size / discoveredTemplates) * 100).toFixed(2))
    : 0;
  const coverageComplete = !fullCatalog || completedTemplates.size === discoveredTemplates;

  return {
    status: failedAudits === 0 && coverageComplete ? "ok" : "incomplete",
    wcagTags: [...WCAG_21_AA_TAGS],
    frozenTime: frozenTime.toISOString(),
    routeTemplateCoverage: {
      fullCatalog,
      discoveredTemplates,
      attemptedTemplates: attemptedTemplates.size,
      auditedTemplates: completedTemplates.size,
      coveragePct,
    },
    summary: {
      totalAudits: results.length,
      completedAudits,
      failedAudits,
      totalViolations,
      totalViolationNodes,
      byImpact,
      byTheme,
      byViewport,
      byRule,
    },
    results,
  };
}

export function renderA11ySummaryMarkdown(report: ReturnType<typeof buildA11yReport>): string {
  const { routeTemplateCoverage: cov, summary } = report;
  const lines = [
    "# Pharos WCAG 2.1 AA Accessibility Audit",
    "",
    `- Status: \`${report.status}\``,
    `- WCAG Tags: ${report.wcagTags.map((tag) => `\`${tag}\``).join(", ")}`,
    `- Route template coverage: ${cov.auditedTemplates}/${cov.discoveredTemplates} (${cov.coveragePct}%)`,
    `- Audits completed: ${summary.completedAudits}/${summary.totalAudits} (errors: ${summary.failedAudits})`,
    `- Total violations: ${summary.totalViolations} (${summary.totalViolationNodes} nodes)`,
    "",
  ];

  const ruleEntries = Object.entries(summary.byRule).sort((a, b) => b[1].nodes - a[1].nodes || a[0].localeCompare(b[0]));
  if (ruleEntries.length > 0) {
    lines.push("## Violations by Rule", "", "| Rule | Impact | Route Audits | Nodes |", "| --- | --- | ---: | ---: |");
    for (const [ruleId, stats] of ruleEntries) {
      lines.push(`| \`${ruleId}\` | ${stats.impact} | ${stats.occurrences} | ${stats.nodes} |`);
    }
    lines.push("");
  }

  const failingResults = report.results.filter(
    (entry) => entry.status === "error" || entry.violationCount > 0 || entry.interactive.some((p) => p.violationCount > 0 || p.status === "error"),
  );
  if (failingResults.length > 0) {
    lines.push("## Affected Routes", "", "| Route | Viewport | Theme | Status | Violations (Nodes) | Rules |", "| --- | --- | --- | --- | ---: | --- |");
    for (const entry of failingResults) {
      const interactiveNodes = entry.interactive.reduce((acc, probe) => acc + probe.nodeCount, 0);
      const interactiveViolations = entry.interactive.reduce((acc, probe) => acc + probe.violationCount, 0);
      const ruleIds = [
        ...new Set([
          ...entry.violations.map((v) => v.id),
          ...entry.interactive.flatMap((probe) => probe.violations.map((v) => `${probe.state}:${v.id}`)),
        ]),
      ];
      const detail = entry.error ? `ERROR: ${entry.error}` : ruleIds.join(", ");
      lines.push(
        `| \`${entry.route}\` | ${entry.width}x${entry.height} | ${entry.theme} | ${entry.status} | ${entry.violationCount + interactiveViolations} (${entry.nodeCount + interactiveNodes}) | ${detail} |`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

runDirectCli(import.meta.url, async () => {
  const options = parseA11yOptions(process.argv.slice(2));
  if (!options) return console.log(USAGE);
  if (options.dryRun) {
    const plan = {
      fullCatalog: options.fullCatalog,
      discoveredTemplates: options.discoveredTemplates,
      routeCount: options.routes.length,
      taskCount: options.tasks.length,
      themes: options.themes,
      viewports: options.viewports,
      interactive: options.interactive,
      outDir: options.outDir,
      routes: options.routes,
    };
    return console.log(options.json ? JSON.stringify(plan, null, 2) : `${plan.routeCount} routes (${plan.discoveredTemplates} templates) · ${plan.taskCount} audits`);
  }

  requireExport();
  mkdirSync(options.outDir, { recursive: true });
  const frozenTime = statSync("out/index.html").mtime;
  const replay = await startReplay(0, Math.floor(frozenTime.getTime() / 1000));
  let browser: Browser | undefined;
  try {
    browser = await launchChromiumBrowser(chromium, {
      log: console.error,
      timeout: 25_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    const results: A11yAuditResult[] = new Array(options.tasks.length);
    const workerCount = Math.min(options.workers, Math.max(1, options.tasks.length));
    let cursor = 0;
    const worker = async () => {
      while (cursor < options.tasks.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await auditTask(browser!, replay.origin, options.tasks[index]!, frozenTime);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const report = buildA11yReport(results, {
      discoveredTemplates: options.discoveredTemplates,
      fullCatalog: options.fullCatalog,
      frozenTime,
    });
    const reportPath = join(options.outDir, "report.json");
    const summaryPath = join(options.outDir, "summary.md");
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(summaryPath, renderA11ySummaryMarkdown(report));
    console.log(
      options.json
        ? JSON.stringify(report)
        : `${report.summary.completedAudits}/${report.summary.totalAudits} audits · ${report.routeTemplateCoverage.auditedTemplates}/${report.routeTemplateCoverage.discoveredTemplates} templates · ${report.summary.totalViolations} violations (${report.summary.totalViolationNodes} nodes) · ${summaryPath}`,
    );
    if (report.status !== "ok" || (options.failOnViolations && report.summary.totalViolations > 0)) {
      process.exitCode = 1;
    }
  } finally {
    replay.close();
    await browser?.close();
  }
}, { label: "qa:a11y", usage: USAGE });
