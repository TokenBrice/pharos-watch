import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectCriticalCssPages,
  compileCriticalCssPlans,
  criticalCssWorkerCount,
  GATE_SCOPED_LARGEST_HTML_PAGES,
  narrowFunctionalSelectorMatch,
  optimizeCriticalCssPages,
  selectCriticalCssPages,
} from "../maintenance/inline-homepage-critical-css";
import { gatedHtmlRoutes } from "../maintenance/report-build-size.mjs";

const temporaryRoots: string[] = [];
const evidenceRule = String.raw`:is(:where(.group\/evidence)[data-expanded=false] .group-data-\[expanded\=false\]\/evidence\:hidden)`;
const stylesheet = ".home{color:red}.coin{color:blue}.yield{color:green}.dark{color-scheme:dark;--background:black}.unused{padding:2rem}";
const pageNames = ["index.html", "stablecoin/alpha/index.html", "stablecoin/alpha/yield/index.html", "stablecoin/beta/index.html", "stablecoin/beta/yield/index.html", "stablecoin/gamma/index.html", "stablecoin/delta/index.html", "depeg/index.html", "about/index.html", "stablecoin/alpha/history/index.html", "methodology/scoring/example/index.html", "digest/index.html", "digest/2026-10-25/index.html", "404.html", "archive/legacy.html", "admin-guide/index.html"];

function fixture(): string {
  const root = mkdtempSync(path.join(tmpdir(), "pharos-critical-css-"));
  temporaryRoots.push(root);
  const outDir = path.join(root, "out");
  const cssPath = path.join(outDir, "_next/static/css/app.css");
  mkdirSync(path.dirname(cssPath), { recursive: true });
  writeFileSync(cssPath, stylesheet);
  for (const name of [...pageNames, "admin/index.html", "admin/nested/index.html", "index.txt", "digest/feed.xml"]) {
    const file = path.join(outDir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    const className = name === "index.html" ? "home" : name.includes("yield/") ? "yield" : "coin";
    writeFileSync(file, `<!DOCTYPE html><html><head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body><main class="${className}">Page</main></body></html>`);
  }
  // A previously processed page must be skipped without adding another loader.
  writeFileSync(path.join(outDir, "stablecoin/beta/yield/index.html"),
    '<html><head><style>.yield{color:green}</style><link data-pharos-critical-css="async" rel="stylesheet" media="print" href="/_next/static/css/app.css"><script src="/critical-css-loader.js?v=2" defer></script></head><body class="yield">Processed</body></html>');
  return outDir;
}

function addGateRoutes(outDir: string): void {
  for (const route of gatedHtmlRoutes()) {
    const file = path.join(outDir, route);
    if (existsSync(file)) continue;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '<!DOCTYPE html><html><head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body><main class="coin">Page</main></body></html>');
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("critical CSS worker pool", () => {
  it("selects every public HTML page, including nested routes and digests, but excludes admin and non-HTML files", () => {
    const outDir = fixture();
    expect(collectCriticalCssPages(outDir)).toEqual(pageNames.map((name) => path.join(outDir, name)).sort());
  });

  it("narrows to every artifact-gate route only for the gates scope, falling back to the full pass otherwise", () => {
    const outDir = fixture();
    addGateRoutes(outDir);
    const all = collectCriticalCssPages(outDir);
    vi.stubEnv("PHAROS_CRITICAL_CSS_SCOPE", undefined);
    expect(selectCriticalCssPages(outDir)).toEqual(all);
    expect(selectCriticalCssPages(outDir, "all")).toEqual(all);
    expect(selectCriticalCssPages(outDir, "everything")).toEqual(all);
    const scoped = selectCriticalCssPages(outDir, "gates").map((file) => path.relative(outDir, file).split(path.sep).join("/"));
    const gateRoutes = gatedHtmlRoutes();
    expect(scoped).toEqual(expect.arrayContaining(gateRoutes));
    expect(scoped.filter((route) => !gateRoutes.includes(route))).toHaveLength(GATE_SCOPED_LARGEST_HTML_PAGES);
  });

  it("adds the largest exported HTML files so the largest-HTML gate always measures an inlined page", () => {
    const outDir = fixture();
    addGateRoutes(outDir);
    const oversized = (bytes: number) => `<!DOCTYPE html><html><head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body><main class="coin">${"x".repeat(bytes)}</main></body></html>`;
    const routes = [["digest/oversized/index.html", 20_000], ["digest/second/index.html", 10_000], ["digest/third/index.html", 5_000], ["digest/fourth/index.html", 1_000]] as const;
    for (const [route, bytes] of routes) {
      const file = path.join(outDir, route);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, oversized(bytes));
    }
    const scoped = selectCriticalCssPages(outDir, "gates").map((file) => path.relative(outDir, file).split(path.sep).join("/"));
    expect(scoped).toEqual(expect.arrayContaining([...gatedHtmlRoutes(), "digest/oversized/index.html", "digest/second/index.html", "digest/third/index.html"]));
    expect(scoped).not.toContain("digest/fourth/index.html");
  });

  it("falls back to the full pass when a gate-measured route is missing", () => {
    const outDir = fixture();
    addGateRoutes(outDir);
    rmSync(path.join(outDir, "cemetery/index.html"));
    expect(selectCriticalCssPages(outDir, "gates")).toEqual(collectCriticalCssPages(outDir));
  });

  it("bounds the default pool by available CPUs and pages, with a local override", () => {
    vi.stubEnv("PHAROS_CRITICAL_CSS_WORKERS", undefined);
    expect(criticalCssWorkerCount(7)).toBe(Math.max(1, Math.min(availableParallelism() - 1, 7)));
    vi.stubEnv("PHAROS_CRITICAL_CSS_WORKERS", "3");
    expect(criticalCssWorkerCount(7)).toBe(3);
    expect(criticalCssWorkerCount(2)).toBe(2);
    vi.stubEnv("PHAROS_CRITICAL_CSS_WORKERS", "1");
    expect(criticalCssWorkerCount(7)).toBe(1);
    vi.stubEnv("PHAROS_CRITICAL_CSS_WORKERS", "0");
    expect(() => criticalCssWorkerCount(7)).toThrow("PHAROS_CRITICAL_CSS_WORKERS must be a positive integer.");
  });

  it.each([[1, false], [3, false], [1, true]] as const)("propagates page failures without writing (%i workers, gates %s)", async (workers, gates) => {
    const outDir = fixture();
    if (gates) addGateRoutes(outDir);
    const brokenPath = path.join(outDir, "depeg/index.html");
    const broken = "<!DOCTYPE html><html><head></head><body>No stylesheet</body></html>";
    writeFileSync(brokenPath, broken);
    await expect(optimizeCriticalCssPages(outDir, selectCriticalCssPages(outDir, gates ? "gates" : "all"), workers))
      .rejects.toThrow("out/depeg/index.html: Beasties did not inline a critical style block.");
    expect(readFileSync(brokenPath, "utf8")).toBe(broken);
  }, 20_000);

  it("keeps CSP inline-handler validation inside each worker", async () => {
    const outDir = fixture();
    const file = path.join(outDir, "depeg/index.html");
    const before = readFileSync(file, "utf8").replace('<main class="coin">', '<main class="coin" onclick="alert(1)">');
    writeFileSync(file, before);
    await expect(optimizeCriticalCssPages(outDir, collectCriticalCssPages(outDir), 3))
      .rejects.toThrow("out/depeg/index.html: contains an inline event handler outside <noscript>.");
    expect(readFileSync(file, "utf8")).toBe(before);
  }, 20_000);

  it("inlines non-profile pages with CSP-safe async CSS and leaves a rerun unchanged", async () => {
    const outDir = fixture();
    const pages = collectCriticalCssPages(outDir);
    await optimizeCriticalCssPages(outDir, pages, 3);
    const file = path.join(outDir, "depeg/index.html");
    const after = readFileSync(file, "utf8");
    expect(after).toContain("<style>");
    expect(after).toContain(".coin{color:blue}");
    expect(after).toContain(".dark{color-scheme:dark;--background:black}");
    expect(after).not.toContain(".unused");
    expect(after).toMatch(/<link\b[^>]*media="print"[^>]*data-pharos-critical-css="async"/);
    expect(after).toMatch(/data-pharos-critical-css="async"><script src="\/critical-css-loader.js\?v=2" async><\/script>/);
    const withoutNoscript = after.replace(/<noscript\b[\s\S]*?<\/noscript>/gi, "");
    expect(withoutNoscript).not.toMatch(/\son[a-z]+\s*=/i);
    expect(withoutNoscript).not.toMatch(/<link\b(?=[^>]*rel="stylesheet")(?![^>]*media="print")[^>]*>/);
    const rerun = await optimizeCriticalCssPages(outDir, pages, 3);
    expect(rerun.every((result) => result.skipped)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(after);
    expect(readFileSync(path.join(outDir, "admin/index.html"), "utf8")).not.toContain("<style>");
    expect(readFileSync(path.join(outDir, "_next/static/css/app.css"), "utf8")).toBe(stylesheet);
  }, 20_000);

  it("moves head share metadata, in order, ahead of the inlined style", async () => {
    const outDir = fixture();
    const file = path.join(outDir, "depeg/index.html");
    const share = '<title>T</title><meta name="description" content="D"><link rel="canonical" href="/d/"><meta property="og:image" content="/i.png"><meta name="twitter:card" content="c"><meta property="article:published_time" content="t">';
    const crawl = '<meta name="robots" content="index"><meta name="googlebot" content="follow"><link rel="alternate" type="application/rss+xml" href="/feed.xml"><link type="text/markdown" rel="alternate" href="index.md">';
    writeFileSync(file, `<html><head><meta charset="utf-8"><link rel="stylesheet" href="/_next/static/css/app.css">${crawl}${share}</head><body class="coin"><svg><title>Chart</title></svg></body></html>`);
    await optimizeCriticalCssPages(outDir, [file], 1);
    const after = readFileSync(file, "utf8");
    expect(after).toContain(`<head><meta charset="utf-8">${crawl}${share}<style>`);
    expect(after).toMatch(/<\/style><link\b[^>]*data-pharos-critical-css="async">/);
    expect(after).toContain('</head><body class="coin"><svg><title>Chart</title></svg>');
  });

  it("preserves functional-selector spacing, responsive/nested/:root rules, strips @font-face, and finds chunk CSS", async () => {
    const outDir = fixture();
    const css = [
      '@font-face{font-family:"I";src:url(/i.woff2);unicode-range:U+0-FF}',
      "@layer theme,base,utilities;@layer theme{:root{--spacing:.25rem}}@layer base{:where(p){margin:0}}",
      "@layer utilities{:where(.space-y-2>:not(:last-child)){--tw-space-y-reverse:0;margin-block-end:calc(var(--spacing) * 2)}",
      "@media(min-width:40rem){:where(.sm\\:space-y-4>:not(:last-child)){margin-block-end:calc(var(--spacing) * 4)}}",
      ":is(.coin,.home)>p{line-height:1.5}.unused{padding:2rem}}",
      '@property --tw-space-y-reverse{syntax:"*";inherits:false;initial-value:0}',
    ].join("");
    const chunk = path.join(outDir, "_next/static/chunks/l.css");
    mkdirSync(path.dirname(chunk), { recursive: true });
    writeFileSync(chunk, css);
    const { plans } = compileCriticalCssPlans(outDir);
    expect([plans.map((p) => p[1]), /@font-face|unicode-range/.test(JSON.stringify(plans))]).toEqual([["/_next/static/chunks/l.css", "/_next/static/css/app.css"], false]);
    const file = path.join(outDir, "depeg/index.html");
    writeFileSync(file, '<html><head><link rel="stylesheet" href="/_next/static/chunks/l.css"></head><body><main class="coin space-y-2 sm:space-y-4"><p>A</p><p>B</p></main></body></html>');
    await optimizeCriticalCssPages(outDir, [file], 1);
    const after = readFileSync(file, "utf8");
    expect(after).toContain(`<style>${css.replace('@font-face{font-family:"I";src:url(/i.woff2);unicode-range:U+0-FF}', "").replace(".unused{padding:2rem}", "")}</style>`);
    expect(readFileSync(chunk, "utf8")).toBe(css);
  });

  it.each([
    ['<html lang="en">', false], ['<html lang="en" class="font-sans">', false], ['<html lang="en">', true],
  ] as const)('retains runtime selectors and restores %s (portfolio %s)', async (htmlTag, portfolio) => {
    const outDir = fixture();
    const file = path.join(outDir, "depeg/index.html");
    writeFileSync(file, `${htmlTag}<head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body class="coin dark:bg-muted">${portfolio ? '<script src="/portfolio-bootstrap.js"></script>' : ""}<main class="first pending">Page</main></body></html>`);
    const selectors = "html[data-portfolio-empty] .first{display:block}html[data-portfolio-empty] .pending{display:none}";
    writeFileSync(path.join(outDir, "_next/static/css/app.css"), `${stylesheet}.dark\\:bg-muted:is(.dark *){background:black}.dark\\:bg-unused:is(.dark *){background:purple}${selectors}`);

    await optimizeCriticalCssPages(outDir, [file], 1);

    const after = readFileSync(file, "utf8");
    expect(after.match(/<html[^>]*>/)?.[0]).toBe(htmlTag);
    expect(after.includes(selectors)).toBe(portfolio);
    expect(after).toContain(".dark\\:bg-muted:is(.dark *){background:black}");
    expect(after).not.toContain("bg-unused");
  });

  it("rejects an existing deferred loader without writing the invalid output", async () => {
    const outDir = fixture();
    const file = path.join(outDir, "depeg/index.html");
    const before = readFileSync(file, "utf8").replace("</head>", '<script src="/critical-css-loader.js?v=2" defer></script></head>');
    writeFileSync(file, before);
    await expect(optimizeCriticalCssPages(outDir, [file], 1))
      .rejects.toThrow("without the CSP-safe async loader script");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps the client-mounted navigation sheet usable before the full stylesheet loads", async () => {
    const outDir = fixture();
    const file = path.join(outDir, "depeg/index.html");
    const chrome = ".inset-y-0{inset-block:0}.z-modal{z-index:50}.overflow-y-auto{overflow-y:auto}.grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.data-\\[state\\=open\\]\\:slide-in-from-left[data-state=open]{--tw-enter-translate-x:-100%}.motion-reduce\\:data-\\[state\\=open\\]\\:animate-none[data-state=open]{animation:none}";
    writeFileSync(path.join(outDir, "_next/static/css/app.css"), stylesheet + chrome);

    await optimizeCriticalCssPages(outDir, [file], 1);

    const after = readFileSync(file, "utf8");
    expect(after).toContain(chrome);
    expect(after).not.toContain(".unused");
  });

  it("keeps classes after U+0130, whose lowercase is two code units, and rejects its placeholder", async () => {
    const outDir = fixture();
    const file = path.join(outDir, "depeg/index.html");
    writeFileSync(path.join(outDir, "_next/static/css/app.css"), `${stylesheet}.flex{display:flex}.gap-2{gap:.5rem}`);
    writeFileSync(file, '<html><head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body><p class="coin">İsbank</p><div class="flex gap-2">x</div></body></html>');
    await optimizeCriticalCssPages(outDir, [file], 1);
    const after = readFileSync(file, "utf8");
    expect([after.includes(".flex{display:flex}.gap-2{gap:.5rem}"), after.includes('<p class="coin">İsbank</p><div class="flex gap-2">')]).toEqual([true, true]);
    writeFileSync(file, "<html>\uFDD0</html>");
    await expect(optimizeCriticalCssPages(outDir, [file], 1)).rejects.toThrow("out/depeg/index.html: contains U+FDD0");
  });

  it("narrows :where/:is selectors to mandatory DOM tokens and defers @media (hover:hover) rules", async () => {
    expect(narrowFunctionalSelectorMatch(":where(.space-y-6>:not(:last-child))")).toEqual({ classes: ["space-y-6"] });
    expect(narrowFunctionalSelectorMatch(":where(.\\32 xl\\:space-y-4>:not(:last-child))")).toEqual({ classes: ["2xl:space-y-4"] });
    expect(narrowFunctionalSelectorMatch(":is(:where(.group\\/step):is([open],:popover-open,:open) .group-open\\/step\\:rotate-180)"))
      .toEqual({ classes: ["group/step", "group-open/step:rotate-180"] });
    expect(narrowFunctionalSelectorMatch(":is([data-theme=dark],.dark) :where(.react-tweet-theme)"))
      .toEqual({ classes: ["react-tweet-theme"] });
    expect(narrowFunctionalSelectorMatch(":where(.pharos-density-compact,.pharos-density-spacious) :where([data-slot=table-cell]).py-2"))
      .toEqual({ classes: ["py-2"], attrs: ["data-slot"] });
    expect(narrowFunctionalSelectorMatch(":where(select:is([multiple],[size])) optgroup"))
      .toEqual({ tags: ["select", "optgroup"] });
    expect(narrowFunctionalSelectorMatch(":is(.coin,.home)>p")).toEqual({ tags: ["p"] });
    expect(narrowFunctionalSelectorMatch(":is(.a,.b)")).toBe(true);
    // Escaped brackets stay inside class names; pseudo-class arguments are never tags.
    expect(narrowFunctionalSelectorMatch(evidenceRule))
      .toEqual({ classes: ["group/evidence", "group-data-[expanded=false]/evidence:hidden"], attrs: ["data-expanded"] });
    expect(narrowFunctionalSelectorMatch(":is(.data-\\[variant\\=destructive\\]\\:\\*\\:\\[svg\\]\\:\\!x[data-variant=destructive]>*):is(svg)"))
      .toEqual({ classes: ["data-[variant=destructive]:*:[svg]:!x"], attrs: ["data-variant"], tags: ["svg"] });
    expect(narrowFunctionalSelectorMatch(":where(.a>li:nth-child(2n+1):lang(en) :dir(rtl)::part(x))")).toEqual({ classes: ["a"], tags: ["li"] });

    const outDir = fixture();
    const css = [
      stylesheet,
      ":where(.space-y-2>:not(:last-child)){margin-top:.5rem}",
      ":where(.space-y-12>:not(:last-child)){margin-top:3rem}",
      ":is([data-theme=dark],.dark) :where(.react-tweet-theme){--tweet-bg:#000}",
      "@media (hover:hover){.hover\\:underline:hover{text-decoration:underline}}",
      "@layer base{@media print{@page{margin:1cm}.coin{color:black}}}",
      `${evidenceRule}{display:none}`, `${evidenceRule.replaceAll("false", "true")}{rotate:180deg}`,
    ].join("");
    writeFileSync(path.join(outDir, "_next/static/css/app.css"), css);
    const file = path.join(outDir, "depeg/index.html");
    writeFileSync(file, '<!DOCTYPE html><html><head><link rel="stylesheet" href="/_next/static/css/app.css"></head><body><main class="coin space-y-2 hover:underline group/evidence" data-expanded="false"><p class="group-data-[expanded=false]/evidence:hidden">Page</p></main></body></html>');

    await optimizeCriticalCssPages(outDir, [file], 1);
    const after = readFileSync(file, "utf8");
    expect(after).toContain(".dark{color-scheme:dark;--background:black}");
    expect(after).toContain(":where(.space-y-2>:not(:last-child))");
    expect(after).not.toContain("space-y-12");
    expect(after).not.toContain("react-tweet-theme");
    expect(after).not.toMatch(/hover:hover|@media print/);
    expect([after.includes(`${evidenceRule}{display:none}`), after.includes("expanded\\=true")]).toEqual([true, false]);
    expect(readFileSync(path.join(outDir, "_next/static/css/app.css"), "utf8")).toBe(css);
  });
});

describe("critical CSS browser loader", () => {
  it.each(["loading", "complete"])("activates loaded sheets immediately and retains the DOMContentLoaded fallback (%s)", (readyState) => {
    const cached = Object.assign(new EventTarget(), { sheet: {}, media: "print", dataset: { pharosCriticalCss: "async" } });
    const pending = Object.assign(new EventTarget(), { sheet: null, media: "print", dataset: { pharosCriticalCss: "async" } });
    const fallback = Object.assign(new EventTarget(), { sheet: null, media: "print", dataset: { pharosCriticalCss: "async" } });
    const document = Object.assign(new EventTarget(), {
      readyState,
      querySelectorAll: () => [cached, pending, fallback].filter((link) => link.dataset.pharosCriticalCss === "async"),
    });
    runInNewContext(readFileSync(new URL("../../public/critical-css-loader.js", import.meta.url), "utf8"), { document });

    expect(cached.media).toBe("all");
    expect(pending.media).toBe(readyState === "loading" ? "print" : "all");
    pending.dispatchEvent(new Event("load"));
    expect(pending.media).toBe("all");
    expect(pending.dataset.pharosCriticalCss).toBe("loaded");
    expect(fallback.media).toBe(readyState === "loading" ? "print" : "all");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(fallback.media).toBe("all");
    expect(fallback.dataset.pharosCriticalCss).toBe("loaded");
  });
});
