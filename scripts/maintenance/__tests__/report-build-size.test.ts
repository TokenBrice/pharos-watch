import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_ROUTE_PATHS } from "../../../src/lib/public-route-inventory";
import { gatedHtmlRoutes, runReportBuildSize } from "../report-build-size.mjs";
import { createTempRepoTracker } from "../../__tests__/helpers/test-state";

const SCRIPT = resolve(process.cwd(), "scripts/maintenance/report-build-size.mjs");
const ZOD_CHUNK = "out/_next/static/chunks/framework-zod.js";
const PAGE_CHUNK = "out/_next/static/chunks/page-abc.js";
const CSS_BUNDLE = "out/_next/static/css/app.css";
const DETAIL_ROUTE = "out/stablecoin/usdc-circle";
const SEARCH_WIDTH_UTILITY = ".xl\\:w-\\[10rem\\]{width:10rem}";
const SHELL_HTML = '<!doctype html><html><body><script src="/_next/static/chunks/framework-zod.js"></script></body></html>';
const DETAIL_HTML = '<!doctype html><html><body><script src="/_next/static/chunks/page-abc.js"></script></body></html>';
const PROSE_ROUTES = PUBLIC_ROUTE_PATHS
  .filter((href) => /^\/(?:privacy|about|methodology|stablecoins|status)\/$|^\/api\/(?:reference\/)?$|^\/docs\//.test(href))
  .map((href) => href.slice(1, -1));
const INACTIVE_DETAIL_ROUTE = "stablecoin/jpysc-sbi-startale";
const BUDGET_ROUTES = ["depeg", "safety-scores", "stablecoins", "status", "screener", "portfolio", INACTIVE_DETAIL_ROUTE];
// Every gated route except the populated detail fixture ships as an empty document.
const REQUIRED_ROUTES = [...new Set([...PROSE_ROUTES, ...gatedHtmlRoutes().map((file) => file.replace(/\/?index\.html$/, ""))])]
  .filter((route) => route && `out/${route}` !== DETAIL_ROUTE);
const REQUIRED_DETAIL_ROUTES = REQUIRED_ROUTES.filter((route) => route.startsWith("stablecoin/"));
const HTML_FILES = 2 + REQUIRED_ROUTES.length;
const OUT_FILES = 9 + REQUIRED_ROUTES.length + REQUIRED_DETAIL_ROUTES.length;
// Every prose route exercises the same branch; these keep the special /status/
// row and one ordinary static-docs row without rebuilding the tree per route.
const PROSE_ROUTE_SAMPLES = [
  "privacy",
  PROSE_ROUTES.find((route) => route.startsWith("docs/"))!,
  "status",
];
const DOCS_ROUTES = PROSE_ROUTES.filter((route) => route.startsWith("docs/"));

// Fixed payload sizes so the reported byte totals are derived, not guessed.
const ZOD_CHUNK_BYTES = 500;
const PAGE_CHUNK_BYTES = 200;
const CSS_BYTES = 300;
const MEDIA_BYTES = 64;
const SHELL_TXT_BYTES = 32;
const DETAIL_TXT_BYTES = 48;
const JS_BYTES = ZOD_CHUNK_BYTES + PAGE_CHUNK_BYTES;
const HTML_BYTES = SHELL_HTML.length + DETAIL_HTML.length;
const TXT_BYTES = SHELL_TXT_BYTES + DETAIL_TXT_BYTES;
// Highly compressible, so its gzip size sits far below its raw size.
const CEMETERY_HTML = `<!doctype html><html><body>${"x".repeat(2_000)}</body></html>`;
const CEMETERY_FLIGHT_BYTES = 400;

const buildRoots = createTempRepoTracker("report-build-size");
const emptyRoots = createTempRepoTracker("report-build-size-empty");

/** Minimal static export with budgeted HTML and detail payloads. */
function syntheticBuild({
  css = SEARCH_WIDTH_UTILITY.padEnd(CSS_BYTES, "\n"),
  extraFiles = {},
}: { css?: string; extraFiles?: Record<string, string> } = {}): string {
  const buildRoot = buildRoots.makeRoot();
  const files: Record<string, string> = {
    ".next/server/next-font-manifest.json": JSON.stringify({
      app: { "/layout": [{ path: "static/media/inter.woff2" }] },
    }),
    [CSS_BUNDLE]: css,
    [PAGE_CHUNK]: 'console.log("page");'.padEnd(PAGE_CHUNK_BYTES, "y"),
    "out/_next/static/media/inter.woff2": "font-bytes".padEnd(MEDIA_BYTES, "0"),
    "out/index.html": SHELL_HTML,
    "out/index.txt": "rsc-helper".padEnd(SHELL_TXT_BYTES, "0"),
    [ZOD_CHUNK]: "globalThis._zod={};/* _zod.traits */".padEnd(ZOD_CHUNK_BYTES, "x"),
    [`${DETAIL_ROUTE}/index.html`]: DETAIL_HTML,
    [`${DETAIL_ROUTE}/usdc-circle.__PAGE__.txt`]: "detail-payload".padEnd(DETAIL_TXT_BYTES, "0"),
    "out/cemetery/index.txt": "",
    ...Object.fromEntries(REQUIRED_ROUTES.map((route) => [`out/${route}/index.html`, ""])),
    ...Object.fromEntries(REQUIRED_DETAIL_ROUTES.map((route) => [`out/${route}/__PAGE__.txt`, ""])),
    ...extraFiles,
  };

  for (const [relativePath, content] of Object.entries(files)) buildRoots.writeText(buildRoot, relativePath, content);
  return buildRoot;
}

function runReport(buildRoot: string, { budgets = {}, check = true }: { budgets?: Record<string, string>; check?: boolean } = {}) {
  const summaryPath = join(buildRoot, "step-summary.md");
  writeFileSync(summaryPath, "");
  const out: string[] = [], err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.map(String).join(" ")); });
  try {
    const status = runReportBuildSize({ cwd: buildRoot, argv: check ? ["--check"] : [], env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath, ...budgets }, publicRoutePaths: PUBLIC_ROUTE_PATHS });
    return { status, stdout: `${out.join("\n")}\n`, stderr: `${err.join("\n")}\n`, stepSummary: readFileSync(summaryPath, "utf8") };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

/** One real child process: CLI wiring and exit codes are the process boundary. */
function runReportProcess(buildRoot: string, { check = true }: { check?: boolean } = {}) {
  const summaryPath = join(buildRoot, "step-summary.md");
  writeFileSync(summaryPath, "");
  const result = spawnSync(process.execPath, check ? [SCRIPT, "--check"] : [SCRIPT], { cwd: buildRoot, encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath } });
  return { ...result, stepSummary: readFileSync(summaryPath, "utf8") };
}

afterEach(() => {
  buildRoots.cleanup();
  emptyRoots.cleanup();
});

describe("report-build-size", () => {
  it("exports the same HTML route set its blocking byte and eager-JS gates measure", () => {
    const routes = gatedHtmlRoutes();
    expect(new Set(routes).size).toBe(routes.length);
    expect(routes).toEqual([...routes].sort());
    expect(routes).toEqual(expect.arrayContaining([
      "index.html",
      "cemetery/index.html",
      "api/reference/index.html",
      DETAIL_ROUTE.replace(/^out\//, "") + "/index.html",
      ...[...BUDGET_ROUTES, "upcoming", "docs/yield-intelligence", "compliance", "stablecoin/gho-aave"].map((route) => `${route}/index.html`),
    ]));
    expect(PUBLIC_ROUTE_PATHS).toContain("/api/reference/");
  });

  it("reports the payload inventory measured from the generated build", () => {
    const result = runReport(syntheticBuild());

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`out total files: ${OUT_FILES}`);
    // Required empty prose documents add file count without changing raw bytes.
    expect(result.stdout).toContain("out total raw size: 1.31 KiB");
    expect(result.stdout).toContain(`JS chunks: ${JS_BYTES} B across 2 files`);
    expect(result.stdout).toContain(`CSS chunks: ${CSS_BYTES} B across 1 files`);
    expect(result.stdout).toContain(`static media: ${MEDIA_BYTES} B across 1 files`);
    expect(result.stdout).toContain(`HTML: ${HTML_BYTES} B across ${HTML_FILES} files`);
    expect(result.stdout).toContain(`TXT/RSC helpers: ${TXT_BYTES} B across ${3 + REQUIRED_DETAIL_ROUTES.length} files`);
    expect(result.stdout).toContain("Font manifest sample\n  /layout: static/media/inter.woff2");
  });


  it("fails the deploy gate when the build exceeds the direct-upload file limit", () => {
    const result = runReport(syntheticBuild(), { budgets: { PHAROS_SIZE_BUDGET_TOTAL_OUT_FILES: "3" } });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`FAIL total out files: ${OUT_FILES} / 3`);
    expect(result.stderr).toContain(`- total out files is ${OUT_FILES}, budget is 3`);
  });

  it("fails the deploy gate when the compiled CSS lost the desktop search width utility", () => {
    const result = runReport(syntheticBuild({ css: ".sm\\:w-full{width:100%}".padEnd(CSS_BYTES, "\n") }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("compiled CSS is missing the desktop search width utility");
  });

  it("blocks an exceeded named payload byte ceiling and identifies its asset", () => {
    const result = runReport(syntheticBuild(), { budgets: { PHAROS_SIZE_BUDGET_LARGEST_JS_BYTES: "100" } });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("OVER largest JS chunk: 500 B / 100 B (+400 B (+400.0%); blocking)");
    expect(result.stderr).toContain(`largest JS chunk exceeds its byte ceiling (500 B / 100 B); responsible: ${ZOD_CHUNK}`);
    expect(result.stepSummary).toContain("| largest JS chunk | 500 B | 100 B | +400 B (+400.0%) | blocking | ⚠️ |");
    expect(result.stepSummary).toContain(`| largest HTML file | ${SHELL_HTML.length} B | 2.64 MiB |`);
    expect(result.stepSummary).toContain("File headroom and classic-Zod reach are advisory diagnostics.");
    expect(result.stepSummary).toContain(`| classic Zod HTML references | ${(100 / HTML_FILES).toFixed(1)}% | 75.0% |`);
  });

  it("gates /cemetery/ on its own raw HTML, gzip HTML and RSC flight ceilings", () => {
    const build = syntheticBuild({ extraFiles: { "out/cemetery/index.html": CEMETERY_HTML, "out/cemetery/index.txt": "cemetery-flight".padEnd(CEMETERY_FLIGHT_BYTES, "0") } });
    const result = runReport(build, { budgets: { PHAROS_SIZE_BUDGET_CEMETERY_HTML_BYTES: "1000", PHAROS_SIZE_BUDGET_CEMETERY_HTML_GZIP_BYTES: "1000", PHAROS_SIZE_BUDGET_CEMETERY_FLIGHT_BYTES: "100" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("- cemetery html exceeds its byte ceiling");
    expect(result.stderr).toContain("responsible: out/cemetery/index.html (html)");
    expect(result.stdout).toContain("  ok cemetery html gzip:");
    expect(result.stderr).not.toContain("cemetery html gzip exceeds");
    expect(result.stderr).toContain(`- cemetery RSC flight exceeds its byte ceiling (${CEMETERY_FLIGHT_BYTES} B / 100 B); responsible: out/cemetery/index.txt (RSC flight)`);
  });

  it.each(PROSE_ROUTE_SAMPLES)(
    "blocks homepage and chart scripts leaking into /%s/",
    (route) => {
      const forbiddenScripts = route === "status"
        ? ["/_next/static/chunks/recharts-vendor-abcd.js"]
        : ["/_next/static/chunks/app/page-abcd.js", "/_next/static/chunks/recharts-vendor-abcd.js"];
      for (const src of forbiddenScripts) {
        const build = syntheticBuild({ extraFiles: { [`out/${route}/index.html`]: `<script src="${src}"></script>` } });
        const result = runReport(build);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`/${route}/ must not reference homepage/chart script: ${src}`);
      }
    },
  );

  it("does not confuse an ordinary prose page chunk with the root homepage chunk", () => {
    const build = syntheticBuild({ extraFiles: {
      "out/privacy/index.html": '<script src="/_next/static/chunks/app/privacy/page-abcd.js"></script>',
    } });
    expect(runReport(build).status).toBe(0);
  });
  it.each(["api", "api/reference", DOCS_ROUTES[0]])(
    "fails closed when required /%s/ HTML is missing",
    (route) => {
      const build = syntheticBuild();
      rmSync(join(build, "out", route, "index.html"));
      const result = runReport(build);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`/${route}/ expected prose HTML is missing: out/${route}/index.html`);
    },
  );

  it("does not apply prose chart exclusions to deliberate chart-bearing routes", () => {
    const build = syntheticBuild({ extraFiles: {
      "out/stability-index/index.html": '<script src="/_next/static/chunks/recharts-vendor-abcd.js"></script>',
    } });
    expect(runReport(build).status).toBe(0);
  });

  it("enforces independent homepage HTML and referenced-script gzip ceilings with env overrides", () => {
    const build = syntheticBuild();
    const html = runReport(build, { budgets: { PHAROS_SIZE_BUDGET_HOME_HTML_BYTES: "10" } });
    expect(html.status).toBe(1);
    expect(html.stderr).toContain("home html exceeds its byte ceiling");
    expect(html.stepSummary).toContain("| home html |");
    const js = runReport(build, { budgets: { PHAROS_SIZE_BUDGET_HOME_EAGER_JS_GZIP_BYTES: "1" } });
    expect(js.status).toBe(1);
    expect(js.stderr).toContain("home eager JS gzip exceeds its byte ceiling");
    expect(js.stepSummary).toContain("| home eager JS gzip |");
    expect(runReport(build).status).toBe(0);
  });

  it("counts a duplicate homepage script reference once", () => {
    const build = syntheticBuild({ extraFiles: { "out/index.html": SHELL_HTML + SHELL_HTML } });
    const result = runReport(build);
    expect(result.stdout).toContain("(1 scripts, gzip)");
    expect(result.status).toBe(0);
  });

  it("counts URL-encoded dynamic-route chunk paths", () => {
    const build = syntheticBuild({ extraFiles: {
      [`${DETAIL_ROUTE}/index.html`]: '<script src="/_next/static/chunks/app/stablecoin/%5Bid%5D/page-abc.js"></script>',
      "out/_next/static/chunks/app/stablecoin/[id]/page-abc.js": 'console.log("detail");',
    } });
    const result = runReport(build, { budgets: { PHAROS_SIZE_BUDGET_DETAIL_EAGER_JS_GZIP_BYTES: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("stablecoin/usdc-circle eager JS gzip exceeds its byte ceiling");
    expect(result.stderr).toContain("stablecoin/usdc-circle (1 scripts, gzip)");
  });

  it.each([BUDGET_ROUTES[0]])("enforces the /%s/ eager-script gzip budget", (route) => {
    const build = syntheticBuild({ extraFiles: { [`out/${route}/index.html`]: SHELL_HTML + SHELL_HTML } });
    // Positive control: the ceiling failing below is otherwise satisfiable.
    expect(runReport(build).status).toBe(0);
    const result = runReport(build, {
      budgets: { [`PHAROS_SIZE_BUDGET_${route.toUpperCase().replaceAll("-", "_")}_EAGER_JS_GZIP_BYTES`]: "1" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${route} eager JS gzip exceeds its byte ceiling`);
    expect(result.stderr).toContain(`${route} (1 scripts, gzip)`);
    expect(result.stepSummary).toContain(`| ${route} eager JS gzip |`);
  });

  it("counts quoted script and module preloads once across cache-busting queries", () => {
    const pageSrc = PAGE_CHUNK.slice(3);
    const zodSrc = ZOD_CHUNK.slice(3);
    const build = syntheticBuild({ extraFiles: {
      [`out/${INACTIVE_DETAIL_ROUTE}/index.html`]:
        DETAIL_HTML
        + `<link rel="preload" as="script" href="${zodSrc}">`
        + "<link href='/_next/static/chunks/extra.js?v=1' rel='modulepreload'>"
        + `<link as="script" href="${pageSrc}?v=2" rel="preload">`
        + '<link rel="prefetch" as="script" href="/_next/static/chunks/ignored.js">'
        + '<link rel="preload" as="style" href="/_next/static/chunks/ignored.js">',
      "out/_next/static/chunks/extra.js": "extra",
      "out/_next/static/chunks/ignored.js": "ignored",
    } });
    const result = runReport(build, { budgets: { PHAROS_SIZE_BUDGET_JPYSC_SBI_STARTALE_EAGER_JS_GZIP_BYTES: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${INACTIVE_DETAIL_ROUTE} eager JS gzip exceeds its byte ceiling`);
    expect(result.stderr).toContain(`${INACTIVE_DETAIL_ROUTE} (3 scripts, gzip)`);
  });

  it("gates heavy profiles and heavy routes on their own HTML ceilings", () => {
    const build = syntheticBuild({ extraFiles: { "out/compliance/index.html": SHELL_HTML, "out/stablecoin/gho-aave/index.html": DETAIL_HTML } });
    const result = runReport(build, { budgets: { PHAROS_SIZE_BUDGET_COMPLIANCE_HTML_BYTES: "10", PHAROS_SIZE_BUDGET_HEAVY_DETAIL_HTML_BYTES: "10" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("compliance html exceeds its byte ceiling");
    expect(result.stderr).toContain("stablecoin/gho-aave html exceeds its byte ceiling");
    expect(result.stderr).not.toContain("usdc-circle html exceeds");
  });

  it.each([
    [BUDGET_ROUTES[0], "index.html"], ["compliance", "index.html"], ["stablecoin/gho-aave", "index.html"],
    [INACTIVE_DETAIL_ROUTE, "index.html"], ["cemetery", "index.html"], ["cemetery", "index.txt"],
    ["stablecoin/usdc-circle", "usdc-circle.__PAGE__.txt"], ["stablecoin/gho-aave", "__PAGE__.txt"],
  ])("requires /%s/%s", (route, file) => {
    const build = syntheticBuild({ extraFiles: { [`out/${route}/yield/__PAGE__.txt`]: "" } });
    rmSync(join(build, "out", route, file));
    const r = runReport(build);
    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining(`/${route}/ expected ${file === "index.html" ? "budgeted HTML" : file === "index.txt" ? "RSC flight payload" : "__PAGE__.txt payload"} is missing`)]);
  });

  it("blocks --check on missing build or eager chunk; advisory without --check", () => {
    const m = runReport(syntheticBuild({ extraFiles: { "out/index.html": '<script src="/_next/static/chunks/m.js"></script><script src="/_next/static/inline/a.js"></script><script src="/data-bootstrap.js?v=1"></script>' } }));
    expect([m.status, m.stderr]).toEqual([1, expect.stringContaining("missing eager JS chunk: /_next/static/inline/a.js")]);
    expect(m.stderr).toContain("missing eager JS chunk: /data-bootstrap.js");
    const ok = runReport(syntheticBuild({ extraFiles: {
      "out/index.html": `${SHELL_HTML}<script src="/_next/static/inline/a.js"></script><script src="/data-bootstrap.js?v=1"></script>`,
      "out/_next/static/inline/a.js": "x".repeat(400), "out/data-bootstrap.js": "y".repeat(200),
    } }), { budgets: { PHAROS_SIZE_BUDGET_HOME_HTML_BYTES: "450" } });
    expect([ok.status, ok.stdout, ok.stderr]).toEqual([1, expect.stringContaining("2 scripts + 1 inline"), expect.stringContaining("home html exceeds")]);
    const emptyRoot = emptyRoots.makeRoot();

    const gated = runReportProcess(emptyRoot, { check: true }), advisory = runReportProcess(emptyRoot, { check: false });
    expect([existsSync(join(emptyRoot, "out")), gated.status, advisory.status]).toEqual([false, 1, 0]);
    expect(gated.stderr).toContain("[build-size] Missing out/. Run npm run build first.");
  });
});
