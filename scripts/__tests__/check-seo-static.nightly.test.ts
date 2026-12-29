// Nightly tier: PR coverage retained by scripts/maintenance/run-pages-release-checks.ts
// (the Pages artifact lane runs `npm run seo:check` against the real exported `out/`).
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CHAIN_META } from "@shared/types/chain-identity";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import {
  buildCompliancePanelExpectation,
  buildSafetyScoresPreviewExpectation,
  buildSeoPageRecord,
  collectSeoStaticCheckResult,
  collectSeoStaticCheckResultParallel,
  findMarkdownTwinParityErrors,
  findPublishedArchiveContinuityErrors,
  partitionFilesByByteSize,
  summarizeSitemapLastmodChurn,
} from "../ci/check-seo-static.mjs";
import { STRUCTURED_DATA_ROUTE_MATRIX } from "../lib/seo-static/structured-data.mjs";

const roots: string[] = [];
const BASELINE_HEADERS = `/*
  Cache-Control: public, max-age=0, must-revalidate

/*.txt
  X-Robots-Tag: noindex, nofollow

/yield/coin/
  X-Robots-Tag: noindex, follow

/yield/coin/*
  X-Robots-Tag: noindex, follow

/llms.txt
  ! X-Robots-Tag

/robots.txt
  ! X-Robots-Tag

/openapi.json
  X-Robots-Tag: noindex, follow

/datasets/*.json
  X-Robots-Tag: noindex, follow

/datasets/*.csv
  X-Robots-Tag: noindex, follow

/datasets/*.ndjson
  X-Robots-Tag: noindex, follow

/sheets/*.csv
  X-Robots-Tag: noindex, follow

/postman/*.json
  X-Robots-Tag: noindex, follow
`;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function makeOutDir() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pharos-seo-static-"));
  roots.push(root);
  await writeFile(path.join(root, "_headers"), BASELINE_HEADERS);
  return root;
}

function pageUrl(route: string) {
  return `https://pharos.watch${route === "/" ? "/" : route}`;
}

function pagePath(root: string, route: string) {
  return route === "/" ? path.join(root, "index.html") : path.join(root, route.slice(1), "index.html");
}

const streamedCaption = "Latest <!-- -->6<!-- --> of <!-- -->248 archived incidents · as of <!-- -->2026-10-17<!-- --> UTC. Recorded history; coverage may be incomplete.";
const historyPreview = ({ rows = 6, anchors = 1, withCaption = true }: { rows?: number; anchors?: number; withCaption?: boolean } = {}) => {
  const anchor = `<div id="depeg-history" data-history-tab="depeg" hidden><div data-testid="depeg-history-preview"><table>${withCaption ? `<caption>${streamedCaption}</caption>` : ""}<tbody>${Array.from({ length: rows }, (_, i) => `<tr><td>2024-01-0${i + 1}</td><td>+1${i} bps</td><td>1h</td><td>Recovered</td><td>Historical backfill</td></tr>`).join("")}</tbody></table></div></div>`;
  return `<div data-history-tab="grade" hidden></div>${Array.from({ length: anchors }, () => anchor).join("")}`;
};

async function writePage(
  root: string, route: string,
  {
    h1 = "Test page", links = [], mainText = "Static body text for a crawlable page.",
    robots = [], googleBotRobots = [], ogType = "website", ogSiteName = "Pharos Watch",
    ogImage = "https://images.example.test/card.png", canonical = pageUrl(route),
    title = `${h1} | Pharos`, description = `${h1} description`, extraHead = "", extraMain = "", quote = '"',
  }: {
    h1?: string; links?: string[]; mainText?: string; robots?: string[]; googleBotRobots?: string[];
    ogType?: string | null; ogSiteName?: string | null; ogImage?: string | null; canonical?: string | null;
    title?: string; description?: string; extraHead?: string; extraMain?: string; quote?: '"' | "'";
  } = {},
) {
  const filePath = pagePath(root, route);
  await mkdir(path.dirname(filePath), { recursive: true });
  const robotsTags = robots.map((c) => `<meta name="robots" content="${c}"/>`).join("");
  const googleBotTags = googleBotRobots.map((c) => `<meta name="googlebot" content="${c}"/>`).join("");
  const linkTags = links.map((href) => `<a href=${quote}${href}${quote}>${href}</a>`).join("");
  const ogTypeTag = ogType ? `<meta property="og:type" content="${ogType}"/>` : "";
  const ogSiteNameTag = ogSiteName ? `<meta property="og:site_name" content="${ogSiteName}"/>` : "";
  const ogImageTag = ogImage === null ? "" : `<meta property="og:image" content="${ogImage}"/>`;
  const canonicalTag = canonical ? `<link rel="canonical" href="${canonical}"/>` : "";
  await writeFile(filePath, `<!doctype html><html><head><title>${title}</title><meta name="description" content="${description}"/>${robotsTags}${googleBotTags}${canonicalTag}<meta property="og:title" content="${h1}"/><meta property="og:description" content="${h1} description"/>${ogSiteNameTag}${ogTypeTag}<meta name="twitter:card" content="summary_large_image"/>${extraHead}${ogImageTag}</head><body><main><h1>${h1}</h1>${linkTags}<p>${mainText}</p>${extraMain}</main></body></html>`);
}

it.each([
  ["/", "static B3 overview"],
  ["/stablecoins/usd/", "at-a-glance table"],
  ["/stablecoins/cpi/", "at-a-glance table"],
  ["/alt-pegs/", "static preview"],
  ["/dependency-map/", "static preview"],
])("rejects missing static content for %s", async (route, issue) => {
  const root = await makeOutDir();
  await writePage(root, route, { extraMain: '<div hidden data-testid="homepage-overview-static"><table><tbody><tr></tr></tbody></table></div>' });
  expect(collectSeoStaticCheckResult({ outDir: root }).errors).toContainEqual(expect.stringContaining(issue));
});

async function writeSitemap(root: string, routes: string[]) {
  await writeFile(
    path.join(root, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset>${routes.map((route) => `<url><loc>${pageUrl(route)}</loc></url>`).join("")}</urlset>`,
  );
}

function collectFixtureSeoResult(
  root: string,
  options: {
    safetyScoresPreviewExpectation?: unknown;
    compliancePanelExpectation?: unknown;
    legacyRedirectMapPath?: string;
    legacyOgRedirectMapPath?: string;
  } = {},
) {
  return collectSeoStaticCheckResult({
    outDir: root,
    enforceGooglePreviewDirectives: false,
    enforceStaticPreviews: false,
    enforceSnippetQuality: false,
    enforceStructuredDataMatrix: false,
    enforceMarkdownTwinParity: false,
    ...options,
  });
}

function jsonLdScript(data: unknown) {
  return `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
}

async function writeBaselinePages(
  root: string,
  rootLinks: string[] = [],
  overrides: Record<string, Parameters<typeof writePage>[2]> = {},
  sitemapRoutes?: string[],
) {
  await writePage(root, "/", { h1: "Home", links: ["/stability-index/", ...rootLinks], ...overrides["/"] });
  await writePage(root, "/stability-index/", { h1: "Stability Index", ...overrides["/stability-index/"] });
  if (sitemapRoutes) await writeSitemap(root, sitemapRoutes);
}

describe("check-seo-static", () => {
  it("keys the first complete heading by its parsed text, decoding references once", async () => {
    const root = await makeOutDir();
    const file = pagePath(root, "/");
    for (const [html, key] of [
      ["<h2>Missing</h2>", ""],
      ["<h1>Unclosed", ""],
      ['<script>"<h1>Decoy</h1>"</script><!-- <h1>Hidden</h1> --><h1>Real</h1>', "real"],
      ['<H1 title="a > b"> No<!-- -->.\n <em>1 &amp; &#x41;</em></H1><h1>Second</h1>', "no1a"],
      ["<h1>R&amp;D&nbsp;&#50; &amp;#65;</h1>", "rd265"],
      ['<h1>One <span title="a > b">two</h1>', "onetwo"],
    ]) {
      await writeFile(file, html);
      expect(buildSeoPageRecord(file, root).h1Key, html).toBe(key);
    }
  });

  it("rejects a doc heading matching the related product after parsing inline markup", async () => {
    const root = await makeOutDir();
    const route = "/docs/stability-index/";
    await writeBaselinePages(root, [route], {}, ["/", "/stability-index/", route]);
    await writePage(root, route, { extraMain: '<a data-doc-related-route="/stability-index/"></a>' });
    const file = pagePath(root, route);
    const html = await readFile(file, "utf8");
    const duplicates = () => collectFixtureSeoResult(root).errors.filter((error) => error.includes("<h1> repeats"));
    expect(duplicates()).toEqual([]);
    await writeFile(file, html.replace("<h1>Test page</h1>", '<h1>Stability&nbsp;<em title="a > b">Ind&#101;x</em></h1>'));
    expect(duplicates()).toEqual([expect.stringContaining(`${route}: <h1> repeats /stability-index/'s <h1>`)]);
  });

  it("guards mobile snippets and Markdown claims", async () => {
    const root = await makeOutDir();
    const financial = "Pharos Watch provides independent stablecoin analytics, safety scores, and risk ratings for 348 active stablecoins.";
    await writePage(root, "/", { mainText: "<div data-nosnippet><span>PSI …</span> Updated —</div>", extraMain: financial });
    expect(buildSeoPageRecord(pagePath(root, "/"), root).snippetTextErrors).toEqual([]);
    await writePage(root, "/", { mainText: "<p data-nosnippet>Loading cohort</p>", extraMain: `<section data-nosnippet>${financial}</section>` });
    expect(buildSeoPageRecord(pagePath(root, "/"), root).snippetTextErrors).toEqual([
      '/: snippet-eligible <main> contains loading text ("Loading cohort")',
      "/: mobile snippet-eligible <main> is missing the financial text",
    ]);
    const route = "/stablecoin/usdt-tether/";
    const reserve = "USDT (Tether) is a dollar stablecoin backed by short-term U.S. Treasuries.";
    const profile = () => buildSeoPageRecord(pagePath(root, route), root);
    await writePage(root, route, { extraMain: `<details><summary>Reserves</summary><details open>${reserve}</details></details>Loading…` });
    expect(profile().snippetTextErrors).toHaveLength(2);
    await writePage(root, route, { extraMain: `<details><summary>${reserve}</summary></details><span id="stablecoin-static-profile-title" data-nosnippet>Loading research dossier…</span>${historyPreview()}` });
    expect(profile().snippetTextErrors).toEqual([]);
    const md = path.join(path.dirname(pagePath(root, route)), "index.md");
    for (const claim of ["Reserve profile.", "N/A", "{{grade}}"]) {
      await writeFile(md, `## Overview\n\n${claim}\n\n## Jurisdiction\n\n| Country | N/A | N/A |`);
      expect(profile().profileRenderErrors).toHaveLength(claim === "Reserve profile." ? 0 : 1);
    }
  });

  it.each([
    ["/stablecoins/dola-inverse-finance", "/stablecoin/dola-inverse-finance/"],
    ["/stablecoins/backing/algorithmic", "/stablecoins/backing/"],
  ])("redirects retired taxonomy URL %s directly before dynamic rules", async (source, destination) => {
    const redirects = await readFile(new URL("../../public/_redirects", import.meta.url), "utf8");
    const rules = redirects.split("\n").filter((line) => line.trim() && !line.startsWith("#"));
    const firstDynamic = rules.findIndex((line) => /[*:]/.test(line.split(/\s+/)[0]));
    for (const alias of [source, `${source}/`]) {
      const index = rules.indexOf(`${alias} ${destination} 301`);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(firstDynamic);
    }
    expect(rules.some((line) => line.split(/\s+/)[0].replace(/\/$/, "") === destination.replace(/\/$/, "")))
      .toBe(false);
  });

  it("reuses complete redirect rules for archive continuity while retaining source-only sitemap conflicts", async () => {
    const root = await makeOutDir();
    await writeBaselinePages(root, ["/digest/new/"], {}, ["/", "/stability-index/", "/digest/new/"]);
    await writePage(root, "/digest/new/", { h1: "New digest" });
    await writeFile(path.join(root, "_redirects"), [
      "# Authored redirects",
      "/digest/old/ /digest/new/ 301",
      "/stability-index",
      "/external https://example.test",
      "",
    ].join("\n"));

    const result = collectFixtureSeoResult(root);
    expect(result.redirectRules).toEqual([
      { source: "/digest/old/", destination: "/digest/new/", status: "301" },
      { source: "/external", destination: "https://example.test", status: "" },
    ]);
    expect(result.errors).toContain(
      "sitemap.xml URL https://pharos.watch/stability-index/ conflicts with _redirects source /stability-index; drop one of the two signals",
    );
    expect(findPublishedArchiveContinuityErrors(
      `<urlset><url><loc>${pageUrl("/digest/old/")}</loc></url></urlset>`,
      `<urlset><url><loc>${pageUrl("/digest/new/")}</loc></url></urlset>`,
      result.redirectRules,
      new Set(result.pageRecords.map((record: { route: string }) => record.route)),
    )).toEqual([]);
    const sitemapOf = (...urls: [string, string][]) =>
      `<urlset>${urls.map(([route, lastmod]) => `<url><loc>${pageUrl(route)}</loc><lastmod>${lastmod}</lastmod></url>`).join("")}</urlset>`;
    expect(summarizeSitemapLastmodChurn(
      sitemapOf(["/", "1"], ["/digest/a/", "1"], ["/digest/b/", "1"]),
      sitemapOf(["/", "1"], ["/digest/a/", "2"], ["/digest/b/", "2"], ["/digest/c/", "2"]),
    )).toEqual(["/digest/ 2/3"]);
  });

  it.each([
    { robots: ["noindex, follow"] },
    { robots: ["none"] },
    { googleBotRobots: ["noindex, follow"] },
    { googleBotRobots: ["none"] },
  ])("rejects sitemap targets with effective HTML noindex metadata %j", async (metadata) => {
    const root = await makeOutDir();
    await writeBaselinePages(root, ["/private/"], {}, ["/", "/stability-index/", "/private/"]);
    await writePage(root, "/private/", metadata);
    const result = collectFixtureSeoResult(root);
    expect(result.pageRecords.find((page: { route: string }) => page.route === "/private/")?.indexable).toBe(false);
    expect(result.errors).toContain(
      "sitemap.xml URL https://pharos.watch/private/ conflicts with non-indexable HTML metadata; drop one of the two signals",
    );
    await writeSitemap(root, ["/", "/stability-index/"]);
    expect(collectFixtureSeoResult(root).errors).toEqual([]);
  });

  type SeoFixtureCase = {
    name: string;
    rootLinks?: string[];
    overrides?: Record<string, Parameters<typeof writePage>[2]>;
    extraPages?: Record<string, Parameters<typeof writePage>[2]>;
    sitemapRoutes?: string[];
    headers?: string;
    redirects?: string;
    errors?: string[];
    absentErrors?: string[];
    warnings?: string[];
  };

  // One row per gate rule: the fixture that should trip it (or prove it stays quiet).
  it.each([
    { name: "fails invalid application/ld+json blocks", overrides: { "/": { extraHead: '<script type="application/ld+json">{"@context":"https://schema.org",}</script>' } }, errors: ["/: invalid JSON-LD block #1"] },
    { name: "fails missing og:type on indexable pages", overrides: { "/": { ogType: null } }, errors: ["/: missing og:type"] },
    { name: "fails missing og:site_name on indexable pages", overrides: { "/": { ogSiteName: null } }, errors: ["/: missing og:site_name"] },
    { name: "fails missing or empty og:image", overrides: { "/": { ogImage: "" }, "/stability-index/": { ogImage: null } }, errors: ["/: missing or empty og:image", "/stability-index/: missing or empty og:image"] },
    { name: "fails an og:image tag past byte 32,768", overrides: { "/": { extraHead: `<meta property="og:image" content=""><style>${"a".repeat(32_768)}</style>` } }, errors: ["/: first og:image tag starts at byte "] },
    { name: "warns on decoded HTML over 1 MB", overrides: { "/": { extraMain: "x".repeat(1_000_000) } }, warnings: ["1 HTML pages exceed 1000000 decoded bytes"] },
    { name: "allows noindex pages to omit canonical", extraPages: { "/404/": { h1: "Not Found", robots: ["noindex, follow"], canonical: null } }, absentErrors: ["/404/: missing canonical"] },
    { name: "fails when static X-Robots header rules drift", headers: "/llms.txt\n  X-Robots-Tag: noindex, nofollow\n", errors: ["static headers missing raw .txt payloads rule for /*.txt", "static headers LLM-facing index rule /llms.txt must reset X-Robots-Tag"] },
    { name: "fails when document caching can outlive deployment chunks", headers: BASELINE_HEADERS.replace("Cache-Control: public, max-age=0, must-revalidate", "Cache-Control: public, max-age=0, s-maxage=300, stale-while-revalidate=86400"), errors: ["missing Cache-Control directive must-revalidate", "must not use Cache-Control directive s-maxage", "must not use Cache-Control directive stale-while-revalidate"] },
    { name: "fails indexable pages whose canonical does not match their local route", overrides: { "/stability-index/": { canonical: "https://pharos.watch/" } }, errors: ["/stability-index/: canonical does not self-match local route: https://pharos.watch/ (expected https://pharos.watch/stability-index/)"] },
    { name: "requires the homepage canonical to include the root slash", overrides: { "/": { canonical: "https://pharos.watch" } }, errors: ["/: canonical does not self-match local route: https://pharos.watch (expected https://pharos.watch/)"] },
    { name: "fails conflicting robots directives across robots tags", overrides: { "/": { robots: ["noindex", "index, follow"] } }, errors: ["/: conflicting robots directives (noindex conflicts with index)"] },
    { name: "fails sitemap pharos.watch URLs without local HTML artifacts", sitemapRoutes: ["/", "/stability-index/", "/missing/"], errors: ["sitemap.xml URL has no local static HTML artifact: https://pharos.watch/missing/ (expected /missing/)"] },
    { name: "fails duplicate sitemap locations", sitemapRoutes: ["/", "/stability-index/", "/stability-index/"], errors: ["sitemap.xml contains duplicate <loc> entries: https://pharos.watch/stability-index/"] },
    { name: "fails sitemap URLs that conflict with _redirects sources", redirects: "/redirected /target/ 301\n/wildcard/* /target/:splat 301\n", rootLinks: ["/redirected/"], extraPages: { "/redirected/": { h1: "Redirected" } }, sitemapRoutes: ["/", "/stability-index/", "/redirected/"], errors: ["sitemap.xml URL https://pharos.watch/redirected/ conflicts with _redirects source /redirected; drop one of the two signals"], absentErrors: ["/wildcard/"] },
    { name: "fails slashless internal anchor hrefs that map to static routes", rootLinks: ["/stability-index", "https://pharos.watch/about#sources"], extraPages: { "/about/": { h1: "About" } }, sitemapRoutes: ["/", "/stability-index/", "/about/"], errors: ["/: internal anchor href omits canonical trailing slash: /stability-index (use /stability-index/)", "/: internal anchor href omits canonical trailing slash: https://pharos.watch/about#sources (use /about/#sources)"] },
    {
      name: "fails internal anchor hrefs that point at retired route prefixes",
      rootLinks: ["/blacklist/usdt-tether?view=issuer#top", "https://pharos.watch/tape?event=depeg", "/mica/", "/telegram/install/", "/stablecoins/protocol/liquity-v2/risks/", "/about/editorial/history/", "/feed/digest/"],
      errors: [
        "/: internal anchor href points to retired route prefix /blacklist: /blacklist/usdt-tether?view=issuer#top (use /freezewatch/)",
        "/: internal anchor href points to retired route prefix /tape: https://pharos.watch/tape?event=depeg (use /timeline/)",
        "/: internal anchor href points to retired route prefix /mica: /mica/ (use /compliance/mica/)",
        "/: internal anchor href points to retired route prefix /telegram: /telegram/install/ (use /pharoswatchbot/)",
        "/: internal anchor href points to retired route prefix /stablecoins/protocol/liquity-v2: /stablecoins/protocol/liquity-v2/risks/ (use /stablecoins/infrastructure/liquity-v2/)",
        "/: internal anchor href points to retired route prefix /about/editorial: /about/editorial/history/ (use /about/)",
        "/: internal anchor href points to retired route prefix /feed/digest: /feed/digest/ (use /feed/digest.xml)",
      ],
    },
    { name: "fails internal anchor hrefs that point at any _redirects source, not only listed prefixes", redirects: "/about/api/ /api/reference/ 301\n/about/api /api/reference/ 301\n/datasets/x/latest.csv /datasets/x/2026-10-22.csv 200\n/old-tool/* /new-tool/ 301\n", rootLinks: ["/about/api/", "/old-tool/deep/view/", "/datasets/x/latest.csv", "/blacklist/"], errors: ["/: internal anchor href points to _redirects source /about/api/: /about/api/ (use /api/reference/)", "/: internal anchor href points to _redirects source /old-tool/*: /old-tool/deep/view/ (use /new-tool/)", "/: internal anchor href points to retired route prefix /blacklist: /blacklist/ (use /freezewatch/)"], absentErrors: ["/datasets/x/latest.csv", "_redirects source /blacklist"] },
    { name: "fails internal redirect chains and non-permanent internal redirects", redirects: "/legacy /middle/ 302\n/middle /final/ 301\n", errors: ["_redirects internal rule must be permanent (301): /legacy /middle/ 302", "_redirects source /legacy targets another redirect source /middle via /middle/; collapse to one hop"] },
    { name: "fails redirect ordering, caps and unexported targets", redirects: `${"/s /stability-index/ 301\n".repeat(1999)}/stablecoin/retired-coin /stablecoins/hkd/ 301\n/stablecoin/other-coin /stablecoins/usd/ 301\n/gone /missing/ 301\n/old/* /new/:splat 301\n/old/ /new/ 301\n/retired /new/ 301\n`, extraPages: { "/stablecoins/usd/": { h1: "USD" } }, errors: ["has 2002 static rules", "/stablecoin/retired-coin targets /stablecoins/hkd/, which the build does not export; redirect it to /coverage/", "/gone targets /missing/, which the build does not export", "_redirects static rule /old/ follows a dynamic rule; move it above every splat/placeholder rule", "static rule /retired follows a dynamic rule"], absentErrors: ["other-coin targets", "/s targets", "/missing/, which the build does not export;"] },
    { name: "accepts static redirect rules ahead of dynamic rules", redirects: "/old/ /new/ 301\n/retired /new/ 301\n/old/* /new/:splat 301\n", absentErrors: ["follows a dynamic rule", "dynamic-counted rules"] },
    { name: "allows direct public-dataset and Sheets 200 rewrites to dated artifacts", redirects: "/datasets/top-stablecoins/latest.csv /datasets/top-stablecoins/2026-07-08.csv 200\n/datasets/top-stablecoins/latest.json /datasets/top-stablecoins/2026-07-08.json 200\n/datasets/top-stablecoins/latest.ndjson /datasets/top-stablecoins/2026-07-08.ndjson 200\n/sheets/top-stablecoins.csv /datasets/top-stablecoins/2026-07-08.csv 200\n", absentErrors: ["_redirects internal rule must be permanent"] },
    { name: "fails thin representative chain detail static HTML", rootLinks: ["/chains/ethereum/"], extraPages: { "/chains/ethereum/": { h1: "Ethereum Stablecoins", mainText: "" } }, sitemapRoutes: ["/", "/stability-index/", "/chains/ethereum/"], errors: ["/chains/ethereum/: chain detail static HTML visible text is too thin"] },
    { name: "fails thin non-canary stablecoin detail pages", rootLinks: ["/stablecoin/usdt-tether/", "/stablecoin/usdc-circle/", "/stablecoin/thin/"], extraPages: { "/stablecoin/usdt-tether/": { h1: "Tether", mainText: "Useful stablecoin detail text ".repeat(20) }, "/stablecoin/usdc-circle/": { h1: "USD Coin", mainText: "Useful stablecoin detail text ".repeat(20) }, "/stablecoin/thin/": { h1: "Thin Coin", mainText: "" } }, sitemapRoutes: ["/", "/stability-index/", "/stablecoin/usdt-tether/", "/stablecoin/usdc-circle/", "/stablecoin/thin/"], errors: ["/stablecoin/thin/: stablecoin detail static HTML visible text is too thin"] },
    { name: "fails representative detail pages dominated by loading shell text", rootLinks: ["/stablecoin/usdt-tether/"], extraPages: { "/stablecoin/usdt-tether/": { h1: "Tether", mainText: `${"Loading ".repeat(20)}${"analytics ".repeat(50)}` } }, sitemapRoutes: ["/", "/stability-index/", "/stablecoin/usdt-tether/"], errors: ["/stablecoin/usdt-tether/: stablecoin detail static HTML is dominated by loading shell text"] },
    { name: "fails inactive profiles without one visible h1, with a repeated name, or with a tracker reference", rootLinks: ["/stablecoin/jpysc-sbi-startale/", "/stablecoin/usdy-ondo-finance/"], extraPages: { "/stablecoin/jpysc-sbi-startale/": { h1: "JPYSC (JPYSC)", mainText: `<section data-listing-state="delisted">Out of scope under #2250.</section> ${"detail ".repeat(70)}` }, "/stablecoin/usdy-ondo-finance/": { h1: "Ondo US Dollar Yield (USDY)", mainText: `<section data-listing-state="delisted">Out of scope.</section> ${"detail ".repeat(70)}` } }, sitemapRoutes: ["/", "/stability-index/", "/stablecoin/jpysc-sbi-startale/", "/stablecoin/usdy-ondo-finance/"], errors: ['/stablecoin/jpysc-sbi-startale/: inactive profile repeats a name as its own symbol ("JPYSC (JPYSC)")', "/stablecoin/jpysc-sbi-startale/: inactive profile shows an internal tracker reference (#2250)"], absentErrors: ["/stablecoin/usdy-ondo-finance/: inactive profile"] },
    { name: "fails profiles that render an unresolved grade claim or a bare loading dossier", rootLinks: ["/stablecoin/usdt-tether/", "/stablecoin/jpyc-jpyc/", "/stablecoin/usdc-circle/"], extraPages: { "/stablecoin/usdt-tether/": { h1: "Tether (USDT)", mainText: `${"Useful stablecoin detail text ".repeat(20)}<span hidden>USDT carries a N/A overall grade.</span>` }, "/stablecoin/jpyc-jpyc/": { h1: "JPY Coin (JPYC)", mainText: `Loading research dossier… ${"detail ".repeat(70)}` }, "/stablecoin/usdc-circle/": { h1: "USD Coin (USDC)", mainText: `Loading research dossier… ${"detail ".repeat(70)}<h2 id="stablecoin-static-profile-title">Static</h2>` } }, sitemapRoutes: ["/", "/stability-index/", "/stablecoin/usdt-tether/", "/stablecoin/jpyc-jpyc/", "/stablecoin/usdc-circle/"], errors: ['/stablecoin/usdt-tether/: profile HTML renders an unresolved claim ("N/A overall grade")', '/stablecoin/jpyc-jpyc/: profile HTML is a "Loading research dossier" shell without the static profile'], absentErrors: ["/stablecoin/usdc-circle/: profile HTML"] },
  ] as SeoFixtureCase[])("$name", async (fixture) => {
    const root = await makeOutDir();
    if (fixture.headers !== undefined) await writeFile(path.join(root, "_headers"), fixture.headers);
    if (fixture.redirects !== undefined) await writeFile(path.join(root, "_redirects"), fixture.redirects);
    await writeBaselinePages(root, fixture.rootLinks ?? [], fixture.overrides ?? {});
    for (const [route, options] of Object.entries(fixture.extraPages ?? {})) await writePage(root, route, options);
    await writeSitemap(root, fixture.sitemapRoutes ?? ["/", "/stability-index/"]);
    const result = collectFixtureSeoResult(root);
    expect(result.errors).toEqual(expect.arrayContaining((fixture.errors ?? []).map((fragment) => expect.stringContaining(fragment))));
    for (const fragment of fixture.absentErrors ?? []) expect(result.errors.filter((error) => error.includes(fragment))).toEqual([]);
    expect(result.warnings).toEqual(expect.arrayContaining((fixture.warnings ?? []).map((fragment) => expect.stringContaining(fragment))));
  });

  it("enforces the retained depeg History preview in pilot profile HTML", async () => {
    const collect = async (route: string, mainText: string) => {
      const root = await makeOutDir();
      await writeBaselinePages(root, [route]);
      await writePage(root, route, { h1: "Pilot profile", mainText: `${"Useful stablecoin detail text ".repeat(20)}${mainText}` });
      await writeSitemap(root, ["/", "/stability-index/", route]);
      return collectFixtureSeoResult(root).errors.filter((e: string) => e.includes("History preview") || e.includes("NAV profile"));
    };
    expect(await collect("/stablecoin/usdt-tether/", historyPreview())).toEqual([]);
    const decoy = historyPreview({ rows: 0, withCaption: false }).replace("<tbody>", `<template><caption>${streamedCaption}</caption></template><tbody><!--<tr/>--><template><tr/></template>`);
    expect(await collect("/stablecoin/usdt-tether/", decoy + streamedCaption)).toHaveLength(2);
    expect(await collect("/stablecoin/usdt-tether/", historyPreview().replace("<table>", "</div><table>"))).toContainEqual(expect.stringContaining("not parseable"));
    expect(await collect("/stablecoin/usdt-tether/", "")).toContainEqual(expect.stringContaining("missing its History shell"));
    expect(await collect("/stablecoin/usdt-tether/", historyPreview({ anchors: 2 }))).toEqual(expect.arrayContaining([expect.stringContaining("History preview must own exactly one #depeg-history (found 2)"), expect.stringContaining("History preview must render exactly once (found 2)")]));
    expect(await collect("/stablecoin/usdt-tether/", historyPreview({ rows: 7 }))).toEqual([expect.stringContaining("History preview renders 7 incident rows (maximum 6)")]);
    expect(await collect("/stablecoin/usdt-tether/", historyPreview({ rows: 0 }))).toEqual([expect.stringContaining("History preview renders no incident rows")]);
    expect(await collect("/stablecoin/usdt-tether/", historyPreview({ withCaption: false }))).toEqual([expect.stringContaining("History preview is missing its capture date or coverage caption")]);
    expect(await collect("/stablecoin/usdt-tether/", `<div data-history-tab="depeg" hidden><script>{"text":"Latest 6 of 248 archived incidents · as of 2026-10-17 UTC. Recorded history; coverage may be incomplete."}</script></div>`)).toEqual(expect.arrayContaining([expect.stringContaining("History preview must render exactly once (found 0)")]));
    expect(await collect("/stablecoin/aa-falconx-mev-capital/", historyPreview())).toEqual(expect.arrayContaining([expect.stringContaining("NAV profile renders a depeg history preview"), expect.stringContaining("NAV profile renders a #depeg-history panel")]));
  });

  it("derives inactive profile checks from the registry when the listing-state banner is missing", async () => {
    const root = await makeOutDir();
    const route = "/stablecoin/usdy-ondo-finance/";
    await writeBaselinePages(root, [route]);
    await writePage(root, route, { h1: "", mainText: `<h1 hidden>USDY</h1>USDY (USDY) left under #2250. ${"detail ".repeat(70)}` });
    await writeFile(pagePath(root, route), (await readFile(pagePath(root, route), "utf8")).replace("<h1></h1>", ""));
    await writeSitemap(root, ["/", "/stability-index/", route]);
    expect(collectFixtureSeoResult(root).errors.filter((e: string) => e.startsWith(`${route}: inactive profile`))).toEqual([
      `${route}: inactive profile listing-state banner reads nothing, registry status is delisted`,
      `${route}: inactive profile needs exactly one visible <h1> inside <main>, got 0`,
      `${route}: inactive profile repeats a name as its own symbol ("USDY (USDY)")`,
      `${route}: inactive profile shows an internal tracker reference (#2250)`,
    ]);
  });

  it("requires one visible <h1> inside <main> on former loading-boundary route families", async () => {
    const root = await makeOutDir();
    await writeBaselinePages(root, ["/depeg/", "/compare/", "/flows/"]);
    await writePage(root, "/compare/", { h1: "Compare stablecoins" });
    for (const [route, title] of [["/depeg/", "Depeg tracker"], ["/flows/", "Mint/Burn Flows"]] as const) {
      await mkdir(path.join(root, route.slice(1, -1)), { recursive: true });
      await writeFile(pagePath(root, route), `<!doctype html><html><head><title>${title} | Pharos</title><meta name="description" content="${title} description"/><link rel="canonical" href="https://pharos.watch${route}"/></head><body><main><div class="skeleton">Loading</div></main><div hidden id="S:0"><h1>${title}</h1></div></body></html>`);
    }
    await writeSitemap(root, ["/", "/stability-index/", "/depeg/", "/compare/", "/flows/"]);
    const result = collectFixtureSeoResult(root);
    expect(result.errors).toContainEqual(expect.stringContaining("/depeg/: expected exactly one visible <h1> inside <main>, got 0"));
    expect(result.errors).toContainEqual(expect.stringContaining("/flows/: expected exactly one visible <h1> inside <main>, got 0"));
    expect(result.errors.filter((e) => e.startsWith("/compare/: expected exactly one visible"))).toEqual([]);
    expect(result.errors.filter((e) => e.startsWith("/stability-index/: expected exactly one visible"))).toEqual([]);
  });

  it("fails indexable pages with titles or descriptions outside the search-snippet envelope", async () => {
    const root = await makeOutDir();
    await writePage(root, "/", { h1: "Home", links: ["/stability-index/"], title: "Tiny | Pharos", description: "Too shor..." });
    await writePage(root, "/stability-index/", { h1: "Stability Index", title: "This Stability Index Title Is Deliberately Too Long For The Static Search Snippet Envelope | Pharos", description: "This description is deliberately much longer than the envelope used by Pharos because it keeps adding terms until the static SEO check catches it as snippet bloat, prevents vague search results, and asks the author to tighten the value proposition." });
    await writeSitemap(root, ["/", "/stability-index/"]);
    expect(collectSeoStaticCheckResult({ outDir: root, enforceStructuredDataMatrix: false }).errors).toEqual(expect.arrayContaining([
      expect.stringContaining("/: <title> is too short for search snippets"),
      expect.stringContaining("/: meta description is too short for search snippets"),
      expect.stringContaining('meta description ends in "..."'),
      expect.stringContaining("/stability-index/: <title> is too long for search snippets"),
      expect.stringContaining("/stability-index/: meta description is too long for search snippets"),
    ]));
  });

  it("enforces title brand, dash and description ellipsis hygiene with warn-only families", async () => {
    const root = await makeOutDir();
    const description = "A complete meta description sentence that is long enough for the snippet envelope used by the check.";
    const pages: Record<string, Parameters<typeof writePage>[2]> = {
      "/": { h1: "Home", title: "Pharos: Stablecoin Analytics Dashboard Home | Pharos", description },
      "/stablecoin/a/": { h1: "A", title: "AAA Stablecoin on Pharos: Safety Score & Risk | Pharos", description },
      "/stablecoin/b/": { h1: "B", title: "BBB Stablecoin \u2014 Safety Score and Risk Profile | Pharos", description },
      "/stablecoin/c/": { h1: "C", title: "CCC Stablecoin: Safety Score & Risk Profile | Pharos", description: `${description.slice(0, -1)}…` },
      "/chains/pharos/": { h1: "Chain", title: "Pharos Network Stablecoins: Supply & Risk | Pharos", description },
      "/blog/post/": { h1: "Post", title: "Pharos at Six Months: The Lighthouse Is Lit | Pharos Blog", description },
      "/docs/dews/": { h1: "Docs", title: "DEWS Methodology - Pharos Docs | Pharos", description },
      "/depeg/x/": { h1: "Depeg", title: "XYZ Depeg \u2014 March 2026: 2% Below Peg Event | Pharos", description },
      "/compare/a-vs-b/": { h1: "Compare", title: "AAA vs BBB: Safety Scores, Reserves & Risk | Pharos", description: `${description.slice(0, -1)}…` },
      "/stablecoin/long/": { h1: "Long", title: "LONGSYM Stablecoin (Some Issuer): Safety Score & Risk | Pharos", description },
    };
    for (const [route, options] of Object.entries(pages)) await writePage(root, route, { ...options, links: route === "/" ? Object.keys(pages).filter((r) => r !== "/") : [] });
    await writeSitemap(root, Object.keys(pages));
    const result = collectSeoStaticCheckResult({ outDir: root, enforceStructuredDataMatrix: false });
    const hygiene = (messages: string[]) => messages.filter((m) => /repeats "Pharos"|dash \(U\+2012|ends in "…"|exceed 60 chars/.test(m));
    expect(hygiene(result.errors)).toHaveLength(4);
    expect(hygiene(result.errors)).toEqual(expect.arrayContaining([
      expect.stringContaining('/stablecoin/a/: <title> repeats "Pharos" before the suffix'),
      expect.stringContaining("/stablecoin/b/: <title> contains a figure, en or em dash"),
      expect.stringContaining('/stablecoin/c/: meta description ends in "…"'),
      expect.stringContaining('/compare/a-vs-b/: meta description ends in "…"'),
    ]));
    expect(hygiene(result.warnings)).toHaveLength(3);
    expect(hygiene(result.warnings)).toEqual(expect.arrayContaining([
      expect.stringContaining('/docs/dews/: <title> repeats "Pharos" before the suffix'),
      expect.stringContaining("/depeg/x/: <title> contains a figure, en or em dash"),
      expect.stringMatching(/^1 indexable <title>s exceed 60 chars .*\/stablecoin\/long\/$/),
    ]));
  });

  it("checks static image files and admits R2-first mapped /og/v2/ and API dossier previews", async () => {
    const root = await makeOutDir();
    const hStatic = "a".repeat(64), hMapped = "b".repeat(64), hUnmapped = "c".repeat(64), hScenarioHub = "d".repeat(64);
    const rStatic = "/stablecoin/usdc-circle/", rMapped = "/stablecoin/usdt-tether/";
    const rDraftScenario = "/learn/scenarios/dai-makerdao/", rBadScenario = "/learn/scenarios/usdc-circle/";
    const scenarioHubImg = `/og/v2/image-${hScenarioHub}.png`;
    const apiStatic = `https://api.pharos.watch/api/og/v2/dossier/usdc-circle?fallback=${hStatic}`;
    const apiMapped = `https://api.pharos.watch/api/og/v2/dossier/usdt-tether?fallback=${hMapped}`;
    const mapPath = path.join(root, "preview-map.json");
    await writeFile(mapPath, JSON.stringify({
      [rMapped]: { url: `/og/v2/image-${hMapped}.png` },
      "/learn/scenarios/": { url: scenarioHubImg },
    }));
    await mkdir(path.join(root, "og/v2"), { recursive: true });
    await writeFile(path.join(root, `og/v2/image-${hStatic}.png`), "");
    await writeBaselinePages(root, [rStatic, rMapped], {
      "/": { ogImage: "https://pharos.watch/og-missing.png", extraHead: '<meta name="twitter:image" content="/og-missing.png"/>' },
      "/stability-index/": { ogImage: apiStatic, extraHead: `<meta name="twitter:image" content="/og/v2/image-${hUnmapped}.png"/>` },
    }, ["/", "/stability-index/", rStatic, rMapped]);
    await writePage(root, rStatic, { ogImage: apiStatic, extraHead: `<meta name="twitter:image" content="${apiStatic}"/>` });
    await writePage(root, rMapped, { ogImage: apiMapped, extraHead: `<meta name="twitter:image" content="/og/v2/image-${hMapped}.png"/>` });
    await writePage(root, rDraftScenario, { robots: ["noindex, follow"], ogImage: `https://pharos.watch${scenarioHubImg}`, extraHead: `<meta name="twitter:image" content="https://pharos.watch${scenarioHubImg}"/>` });
    await writePage(root, rBadScenario, { ogImage: `https://pharos.watch${scenarioHubImg}`, extraHead: `<meta name="twitter:image" content="https://pharos.watch${scenarioHubImg}"/>` });
    const result = collectSeoStaticCheckResult({ outDir: root, enforceSnippetQuality: false, enforceStructuredDataMatrix: false, socialPreviewMapPath: mapPath });
    expect(result.errors.filter((e) => /references missing file|API-hosted dossier preview/.test(e))).toEqual([
      "/: og:image references missing file /og-missing.png", "/: twitter:image references missing file /og-missing.png",
      `${rBadScenario}: og:image references missing file ${scenarioHubImg}`, `${rBadScenario}: twitter:image references missing file ${scenarioHubImg}`,
      "/stability-index/: og:image has an invalid API-hosted dossier preview", `/stability-index/: twitter:image references missing file /og/v2/image-${hUnmapped}.png`,
    ]);
  });

  it("asserts required structured-data fields across ALL matching candidates and excludes /depeg/archive/ from depeg events", async () => {
    const root = await makeOutDir();
    const okEvent = [
      { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Home", item: "https://pharos.watch/" }] },
      { "@context": "https://schema.org", "@type": "NewsArticle", "@id": "https://pharos.watch/depeg/a-event/", headline: "A", dateModified: "2026-10-01", mainEntityOfPage: "https://pharos.watch/depeg/a-event/" },
    ];
    await writeBaselinePages(root, ["/api/", "/depeg/a-event/", "/depeg/z-broken/", "/depeg/archive/"]);
    await writePage(root, "/api/", { h1: "API Reference", extraHead: jsonLdScript({ "@context": "https://schema.org", "@type": "DataCatalog", name: "Pharos Public API Data Catalog", url: "https://pharos.watch/api/" }) });
    await writePage(root, "/depeg/a-event/", { h1: "Event A", extraHead: jsonLdScript(okEvent) });
    // Second matching candidate fails even though the first candidate passes.
    await writePage(root, "/depeg/z-broken/", { h1: "Event Z", extraHead: jsonLdScript(okEvent[0]) });
    // /depeg/archive/ is a hub page (no NewsArticle) and must NOT match the depeg event regex.
    await writePage(root, "/depeg/archive/", { h1: "Depeg Archive", extraHead: jsonLdScript(okEvent[0]) });
    await writeSitemap(root, ["/", "/stability-index/", "/api/", "/depeg/a-event/", "/depeg/z-broken/", "/depeg/archive/"]);

    const depegExpectation = STRUCTURED_DATA_ROUTE_MATRIX.find((entry: { label: string }) => entry.label === "depeg event detail")!;
    const result = collectSeoStaticCheckResult({
      outDir: root,
      structuredDataRouteMatrix: [
        { label: "API page", route: "/api/", nodes: [{ type: "DataCatalog", requiredPaths: ["name", "url", "dataset.0.@id"] }] },
        depegExpectation,
      ],
    });
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.stringContaining("/api/: API page DataCatalog structured data missing dataset.0.@id"),
      expect.stringContaining("/depeg/z-broken/: depeg event detail missing NewsArticle structured data"),
    ]));
    expect(result.errors.some((error: string) => error.includes("/depeg/archive/: depeg event detail"))).toBe(false);

    // Ensure the five newly added route families are registered in STRUCTURED_DATA_ROUTE_MATRIX.
    const labels = STRUCTURED_DATA_ROUTE_MATRIX.map((entry: { label: string }) => entry.label);
    expect(labels).toEqual(expect.arrayContaining([
      "blog post",
      "static comparison",
      "mechanism explainer",
      "case study",
      "FreezeWatch coin sub-hub",
    ]));
  });

  it("byte-balances worker chunks and restores deterministic record order in parallel mode", async () => {
    const root = await makeOutDir();
    const routes = Array.from({ length: 24 }, (_, index) => `/page-${String(index).padStart(2, "0")}/`);
    await writePage(root, "/", { h1: "Home", links: routes });
    for (let index = 0; index < routes.length; index += 1) {
      await writePage(root, routes[index]!, {
        h1: `Page ${index}`,
        mainText: `Body ${"w".repeat((index + 1) * 200)}`,
      });
    }
    await writeSitemap(root, ["/", ...routes]);

    const files = ["/", ...routes].map((route) => pagePath(root, route));
    const chunks = partitionFilesByByteSize(files, 3);
    expect(chunks).toHaveLength(3);
    expect(chunks.flat().sort()).toEqual([...files].sort());

    const sequential = collectSeoStaticCheckResult({
      outDir: root,
      enforceGooglePreviewDirectives: false,
      enforceStaticPreviews: false,
      enforceSnippetQuality: false,
      enforceStructuredDataMatrix: false,
      enforceMarkdownTwinParity: false,
    });
    vi.stubEnv("SEO_CHECK_WORKERS", "3");
    const parallel = await collectSeoStaticCheckResultParallel({
      outDir: root,
      enforceGooglePreviewDirectives: false,
      enforceStaticPreviews: false,
      enforceSnippetQuality: false,
      enforceStructuredDataMatrix: false,
      enforceMarkdownTwinParity: false,
    });
    expect(parallel.errors).toEqual(sequential.errors);
    expect(parallel.pageRecords.map((record: { route: string; h1Key: string }) => [record.route, record.h1Key]))
      .toEqual(sequential.pageRecords.map((record: { route: string; h1Key: string }) => [record.route, record.h1Key]));
  });

  it("checks dossier reciprocity and withdrawn continuity", async () => {
    const root = await makeOutDir(), d = "/learn/scenarios/a/";
    await writePage(root, "/stablecoin/a/");
    await writePage(root, d);
    const errors = collectFixtureSeoResult(root).errors.join();
    expect(["back to /stablecoin/a/#how-it-breaks", "link its dossier", "Article is not about", "too thin"].filter((e) => !errors.includes(e))).toEqual([]);
    expect(findPublishedArchiveContinuityErrors("<html>unavailable</html>", "")).toHaveLength(1);
    const old = `<loc>${pageUrl(d)}</loc>`;
    expect([findPublishedArchiveContinuityErrors(old, "", [], new Set([d])), findPublishedArchiveContinuityErrors(old, "")].map((e) => e.length)).toEqual([0, 1]);
  });

  it("distinguishes mobile links, streamed evidence and invalid nested schema", async () => {
    const root = await makeOutDir(), route = "/stablecoin/a/";
    await writeBaselinePages(root, [], { "/": { extraMain: `<details><a href="${route}">closed</a></details><div inert><a href="${route}">inert</a></div>` } });
    await writePage(root, route, { extraMain: '<div hidden id="S:0"><div id="chart"></div></div><div hidden id="S:1"><section id="reserves"></section></div>',
      extraHead: jsonLdScript([{ "@type": "Dataset", isPartOf: { "@type": "WebPage" }, image: [{ url: "a.svg?v=1" }] },
        { "@type": "ProfilePage", mainEntity: { "@type": "SoftwareApplication", additionalType: "Thing" } }]) });
    const result = collectSeoStaticCheckResult({ outDir: root, structuredDataRouteMatrix: [] });
    expect(result.warnings.join()).toContain("mobile-visible");
    for (const term of ["core profile module reserves", "Dataset.isPartOf", "ProfilePage.mainEntity", "additionalType", "SVG URL"]) expect(result.errors.join()).toContain(term);
  });

  it("checks dataset identities and mirror anchors", async () => {
    const root = await makeOutDir();
    await writeBaselinePages(root, [], { "/": { extraHead: jsonLdScript({ "@type": "Dataset", "@id": "https://pharos.watch/datasets/a/#dataset", url: "/x", sameAs: "/x.json" }) } });
    await writePage(root, "/api/reference/", { extraMain: '<p id="dataset-b">' });
    expect(collectSeoStaticCheckResult({ outDir: root, structuredDataRouteMatrix: [] }).errors.join("\n"))
      .toMatch(/Dataset\.sameAs.*\n.*a mirror Dataset url must be \S+#dataset-a \(got \/x\)\n.*anchor id="dataset-a" is missing/);
  });
});

const USDC = TRACKED_META_BY_ID.get("usdc-circle")!;
const USDC_CONTRACTS = USDC.contracts ?? [];
const USDC_LAST_DEPLOYMENT = USDC_CONTRACTS[USDC_CONTRACTS.length - 1];
const USDC_PREVIEW_CHAIN = USDC_CONTRACTS[0].chain;

async function writeContractProfilePage(root: string, { omitLastAddress = false, omitFold = false, omitModuleAnchor = false } = {}) {
  const rows = (omitLastAddress ? USDC_CONTRACTS.slice(0, -1) : USDC_CONTRACTS).map((c) => `<li>${CHAIN_META[c.chain]?.name ?? c.chain} ${c.address}</li>`);
  await writePage(root, "/stablecoin/usdc-circle/", {
    h1: "USD Coin (USDC)", mainText: Array.from({ length: 70 }, (_, i) => `word${i}`).join(" "),
    extraMain: `${historyPreview()}<section${omitModuleAnchor ? "" : ' id="contracts"'} aria-label="Contracts, ${USDC_CONTRACTS.length} deployments">${omitFold ? "" : `<details data-module-fold=""><summary>Contract addresses (${USDC_CONTRACTS.length})</summary><ul>${rows.join("")}</ul></details>`}<a href="/chains/${USDC_PREVIEW_CHAIN}/">Chain</a></section>`,
  });
}

async function writePilotChainPage(root: string, chain: "solana" | "base" | "tron", { omitHeading = false, omitDirectory = false, wrongFragment = false } = {}) {
  const chainName = CHAIN_META[chain].name, contract = USDC_CONTRACTS.find((c) => c.chain === chain)!;
  const fragment = wrongFragment ? "contract-solana%3A0xmissing" : "contracts";
  const directory = omitDirectory ? "" : '<nav aria-labelledby="chain-deployment-anchors-heading"><a href="/stablecoin/usdc-circle/">USD Coin</a></nav>';
  await writePage(root, `/chains/${chain}/`, {
    h1: `${chainName} Stablecoins`, mainText: Array.from({ length: 45 }, (_, i) => `word${i}`).join(" "),
    extraMain: `<section id="chain-contract-addresses" aria-labelledby="chain-contract-addresses-heading" class="space-y-3">${omitHeading ? "" : `<h2 id="chain-contract-addresses-heading">Recorded contract addresses on ${chainName}</h2>`}<p class="text-sm text-muted-foreground">Showing 1 of 1 recorded deployments</p><table><thead><tr><th scope="col">Stablecoin</th><th scope="col">Contract address</th><th scope="col">Decimals</th><th scope="col">Explorer</th></tr></thead><tbody><tr><th scope="row"><a href="/stablecoin/usdc-circle/#${fragment}">USD Coin (USDC)</a></th><td>${contract.address}</td><td>6</td><td><a href="https://example.test">Explorer</a></td></tr></tbody></table></section>${directory}`,
  });
}

async function writeContractSurfaces(root: string, profileOptions = {}, chainOptions: Record<string, object> = {}) {
  const routes = ["/stablecoin/usdc-circle/", "/chains/solana/", "/chains/base/", "/chains/tron/"];
  await writeBaselinePages(root, routes);
  await writeSitemap(root, ["/", "/stability-index/", ...routes]);
  await writeContractProfilePage(root, profileOptions);
  for (const chain of ["solana", "base", "tron"] as const) {
    await writePilotChainPage(root, chain, chainOptions[chain]);
  }
}

describe("contract deployment surfaces", () => {
  it("accepts the closed address fold and the three bounded chain tables", async () => {
    const root = await makeOutDir();
    await writeContractSurfaces(root);
    expect(collectFixtureSeoResult(root).errors).toEqual([]);
  });

  it.each([
    ["omitted last address", { omitLastAddress: true }, {}, `/stablecoin/usdc-circle/: contract address fold omits 1 of ${USDC_CONTRACTS.length} recorded addresses (${USDC_LAST_DEPLOYMENT.address})`],
    ["dropped fold", { omitFold: true }, {}, "/stablecoin/usdc-circle/: contract address fold summary missing"],
    ["dropped chain heading", {}, { base: { omitHeading: true } }, '/chains/base/: "Recorded contract addresses on Base" missing'],
    ["wrong fragment", {}, { tron: { wrongFragment: true } }, "/chains/tron/: contract table destination /stablecoin/usdc-circle/#contract-solana%3A0xmissing does not target #contracts"],
    ["missing #contracts anchor", { omitModuleAnchor: true }, {}, "/chains/solana/: contract table destination /stablecoin/usdc-circle/#contracts resolves to 0 ids"],
    ["missing profile directory", {}, { solana: { omitDirectory: true } }, "/chains/solana/: complete profile directory missing, so contract table overflow has no destination"],
  ] as const)("fails on %s", async (_name, profileOpts, chainOpts, expected) => {
    const root = await makeOutDir();
    await writeContractSurfaces(root, profileOpts, chainOpts);
    expect(collectFixtureSeoResult(root).errors).toContain(expected);
  });
});

type SafetyPreviewExpectation = {
  status: "ok";
  preview: { snapshotDate: string; publishedAtSec: number; publishedAtIso: string; publishedDate: string; eligibleRatedCount: number; rows: { id: string; href: string; grade: string; score: number }[] };
};

const SAFETY_EXPECTATION = buildSafetyScoresPreviewExpectation() as SafetyPreviewExpectation;
const SAFETY_PREVIEW = SAFETY_EXPECTATION.preview;

/** One preview card, as the exported markup carries it. */
function safetyPreviewCard(row: SafetyPreviewExpectation["preview"]["rows"][number]) {
  return `<a href="${row.href}" title="${row.id}"><div class="pharos-card-shell"><div><div><span class="truncate">${row.id} Stablecoin</span><span>SYM</span></div><span data-slot="badge" aria-label="Safety grade ${row.grade}">${row.grade}</span><div><span class="pharos-numeric">${row.score}<!-- -->/100</span></div></div></div></a>`;
}

/** The dated results region; React separators/scripts stay in the fixture on purpose. */
function safetyPreviewRegion({
  rows = SAFETY_PREVIEW.rows,
  caption = `Top <!-- -->${SAFETY_PREVIEW.rows.length}<!-- --> of <!-- -->${SAFETY_PREVIEW.eligibleRatedCount}<!-- --> rated active stablecoins by Safety Score`,
  datetime = SAFETY_PREVIEW.publishedAtIso, dateText = SAFETY_PREVIEW.publishedDate,
  omitTime = false, extraCards = "", extraHtml = "", regionCount = 1,
}: {
  rows?: SafetyPreviewExpectation["preview"]["rows"]; caption?: string; datetime?: string; dateText?: string;
  omitTime?: boolean; extraCards?: string; extraHtml?: string; regionCount?: number;
} = {}) {
  const region = `<section id="data" aria-label="Safety score cards" tabindex="-1"><div class="mb-3 flex flex-wrap">`
    + (omitTime ? "" : `<a href="/datasets/scores-latest/${SAFETY_PREVIEW.snapshotDate}.json"><time datetime="${datetime}">Grades as of <!-- -->${dateText}</time></a>`)
    + `<span>${caption}</span></div><div class="grid">${rows.map(safetyPreviewCard).join("")}${extraCards}</div>${extraHtml}</section>`;
  return `${region}${Array.from({ length: regionCount - 1 }, () => region).join("")}`;
}

const MAP_PRELOAD_MOBILE = '<link rel="preload" as="image" href="/safety-scores/map.webp?w=400" media="(max-width: 639px)" fetchpriority="high">';
const MAP_PRELOAD_DESKTOP = '<link rel="preload" as="image" href="/safety-scores/map.webp" media="(min-width: 640px)" fetchpriority="high">';
const MAP_PRELOAD_UNSCOPED = '<link rel="preload" as="image" href="/safety-scores/map.webp" fetchpriority="high">';
const MAP_PRELOAD = MAP_PRELOAD_MOBILE + MAP_PRELOAD_DESKTOP;
const HEAD_CHUNK = '<script src="/_next/static/chunks/app/safety-scores/page.js"></script>';

async function writeSafetyScoresPage(root: string, extraMain: string, extraHead = MAP_PRELOAD + HEAD_CHUNK) {
  await writeBaselinePages(root, ["/safety-scores/"]);
  await writePage(root, "/safety-scores/", { h1: "Safety Scores", extraMain, extraHead });
  await writeSitemap(root, ["/", "/stability-index/", "/safety-scores/"]);
}

describe("safety scores dated preview", () => {
  it.each([
    HEAD_CHUNK, HEAD_CHUNK + MAP_PRELOAD, MAP_PRELOAD_DESKTOP + HEAD_CHUNK, MAP_PRELOAD_MOBILE + HEAD_CHUNK,
    MAP_PRELOAD + MAP_PRELOAD_UNSCOPED + HEAD_CHUNK, MAP_PRELOAD_MOBILE + MAP_PRELOAD_DESKTOP.replace('="high"', '="low"') + HEAD_CHUNK,
    MAP_PRELOAD + '<script src="/_next/static/chunks/recharts-vendor-abc.js"></script>',
  ])("rejects late/missing image priority or eager live charts: %s", async (head) => {
    const root = await makeOutDir();
    await writeSafetyScoresPage(root, safetyPreviewRegion(), head);
    expect(collectFixtureSeoResult(root).errors).toContainEqual(expect.stringMatching(/map preload|live card charts/));
  });
  it("projects the expected preview from the committed dataset instead of an inventory", () => {
    expect(SAFETY_EXPECTATION.status).toBe("ok");
    expect(SAFETY_PREVIEW.rows.length).toBeGreaterThan(0);
    expect(SAFETY_PREVIEW.rows.length).toBeLessThanOrEqual(50);
    expect(SAFETY_PREVIEW.eligibleRatedCount).toBeGreaterThanOrEqual(SAFETY_PREVIEW.rows.length);
    expect(SAFETY_PREVIEW.publishedAtIso).toBe(new Date(SAFETY_PREVIEW.publishedAtSec * 1000).toISOString());
    expect(SAFETY_PREVIEW.rows.every((row) => row.href === `/stablecoin/${row.id}/`)).toBe(true);
    const scores = SAFETY_PREVIEW.rows.map((row) => row.score);
    expect(scores).toEqual([...scores].sort((left, right) => right - left));
  });

  it("accepts one projected results region", async () => {
    const root = await makeOutDir();
    await writeSafetyScoresPage(root, safetyPreviewRegion());
    expect(collectFixtureSeoResult(root, { safetyScoresPreviewExpectation: SAFETY_EXPECTATION }).errors).toEqual([]);
  });

  it("dates the caption with the publication clock rather than the dataset date", async () => {
    const publishedAtSec = SAFETY_PREVIEW.publishedAtSec + 86_400;
    const expectation = {
      ...SAFETY_EXPECTATION,
      preview: { ...SAFETY_PREVIEW, publishedAtSec, publishedAtIso: new Date(publishedAtSec * 1000).toISOString(), publishedDate: new Date(publishedAtSec * 1000).toISOString().slice(0, 10) },
    } satisfies SafetyPreviewExpectation;
    expect(expectation.preview.publishedDate).not.toBe(SAFETY_PREVIEW.snapshotDate);
    const root = await makeOutDir();
    await writeSafetyScoresPage(root, safetyPreviewRegion({ datetime: expectation.preview.publishedAtIso, dateText: expectation.preview.publishedDate }));
    expect(collectFixtureSeoResult(root, { safetyScoresPreviewExpectation: expectation }).errors).toEqual([]);
    // A publication that slips past UTC midnight is no longer the dataset's calendar date.
    const staleDate = await makeOutDir();
    await writeSafetyScoresPage(staleDate, safetyPreviewRegion({ datetime: expectation.preview.publishedAtIso }));
    expect(collectFixtureSeoResult(staleDate, { safetyScoresPreviewExpectation: expectation }).errors)
      .toContainEqual(expect.stringContaining(`preview <time> does not carry "Grades as of ${expectation.preview.publishedDate}"`));
  });

  it("rejects duplicate results regions, a missing grade date and a slice caption", async () => {
    const cases: Array<[string, string, string]> = [
      ["duplicate", `${safetyPreviewRegion()}<div hidden id="S:0">${safetyPreviewRegion()}</div>`, 'expected exactly one Safety Scores results region (aria-label "Safety score cards"), found 2'],
      ["streamed", `<div hidden id="S:0">${safetyPreviewRegion()}</div>`, "preview is not visible without JavaScript"],
      ["time", safetyPreviewRegion({ omitTime: true }), "must carry exactly one <time> grade date (found 0)"],
      ["datetime", safetyPreviewRegion({ datetime: "2026-01-01T00:00:00.000Z" }), "is not the publication clock"],
      ["datetext", safetyPreviewRegion({ dateText: "2026-10-01" }), `preview <time> does not carry "Grades as of ${SAFETY_PREVIEW.publishedDate}"`],
      ["caption", safetyPreviewRegion({ caption: `Top ${SAFETY_PREVIEW.rows.length} of ${SAFETY_PREVIEW.rows.length} rated active stablecoins by Safety Score` }), "preview caption reports Top"],
    ];
    for (const [name, extraMain, expected] of cases) {
      const root = await makeOutDir();
      await writeSafetyScoresPage(root, extraMain);
      const result = collectFixtureSeoResult(root, { safetyScoresPreviewExpectation: SAFETY_EXPECTATION });
      expect(result.errors, `${name}: ${result.errors.join(" | ")}`).toContainEqual(expect.stringContaining(expected));
    }
  });

  it("reports the exact grade, score and href mismatches", async () => {
    const [first] = SAFETY_PREVIEW.rows;
    const cases: Array<[string, string, string]> = [
      ["grade", safetyPreviewRegion().replace(`aria-label="Safety grade ${first.grade}"`, 'aria-label="Safety grade B-"'), `preview card ${first.href} carries "B-" grade label, expected the projected "${first.grade}"`],
      ["score", safetyPreviewRegion().replace(`${first.score}<!-- -->/100`, `${first.score + 1}<!-- -->/100`), `preview card ${first.href} does not carry the projected ${first.score}/100 score`],
      ["missing", safetyPreviewRegion({ rows: SAFETY_PREVIEW.rows.slice(1) }), `preview omits projected profile links: ${first.href}`],
      ["unexpected", safetyPreviewRegion({ extraCards: safetyPreviewCard({ id: "not-projected", href: "/stablecoin/not-projected/", grade: "C", score: 51 }) }), "preview renders profile links outside the projected top rows: /stablecoin/not-projected/"],
    ];
    for (const [name, html, expected] of cases) {
      const root = await makeOutDir();
      await writeSafetyScoresPage(root, html);
      expect(collectFixtureSeoResult(root, { safetyScoresPreviewExpectation: SAFETY_EXPECTATION }).errors, name).toContainEqual(expect.stringContaining(expected));
    }
  });

  it("fails when the preview facts exist only inside RSC script strings", async () => {
    const root = await makeOutDir();
    const flight = JSON.stringify({
      caption: `Top ${SAFETY_PREVIEW.rows.length} of ${SAFETY_PREVIEW.eligibleRatedCount} rated active stablecoins by Safety Score`,
      rows: SAFETY_PREVIEW.rows.map((row) => `${row.href} ${row.grade} ${row.score}/100`),
    });
    await writeSafetyScoresPage(root, `<script>self.__next_f.push(${flight})</script><script type="application/ld+json">{"@type":"Dataset"}</script>`);
    expect(collectFixtureSeoResult(root, { safetyScoresPreviewExpectation: SAFETY_EXPECTATION }).errors)
      .toContainEqual(expect.stringContaining('expected exactly one Safety Scores results region (aria-label "Safety score cards"), found 0'));
  });

  it("rejects a preview the build cannot prove from an admissible projection", async () => {
    const root = await makeOutDir();
    await writeSafetyScoresPage(root, safetyPreviewRegion());
    expect(collectFixtureSeoResult(root, { safetyScoresPreviewExpectation: { status: "unavailable", reason: "display-projection-missing" } }).errors)
      .toContainEqual(expect.stringContaining("Safety Scores preview rendered without an admissible dated projection (display-projection-missing)"));
  });

  it("accepts the neutral skeleton and names the reason when no projection is admissible", async () => {
    const root = await makeOutDir();
    await writeSafetyScoresPage(root, '<div class="pharos-card-shell"></div>');
    const result = collectFixtureSeoResult(root, { safetyScoresPreviewExpectation: { status: "unavailable", reason: "display-projection-missing" } });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining("Safety Scores dated preview unavailable (display-projection-missing)"));
  });

  it("withholds the expectation when the committed projection is inconsistent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pharos-preview-source-"));
    roots.push(root);
    const datasetDir = path.join(root, "datasets"), coinDir = path.join(root, "coins");
    await mkdir(path.join(datasetDir, "scores-latest"), { recursive: true });
    await mkdir(coinDir, { recursive: true });
    await writeFile(path.join(coinDir, "coin-a.json"), JSON.stringify({ id: "coin-a", status: "active" }));
    await writeFile(path.join(root, "current.ts"), 'export const PUBLIC_DATASET_CURRENT_DATE = "2026-10-28";\n');
    const row = (id: string, overrides: Record<string, unknown> = {}) => ({ stablecoinId: id, ratingStatus: "rated", safetyScore: 80, safetyGrade: "A-", ...overrides });
    const dataset = (rows: unknown[], overrides: Record<string, unknown> = {}, projection: Record<string, unknown> = {}) => ({
      _meta: {
        methodologyLabel: "safety-score v10.36 | dews v6.38 | liquidity v6.98",
        displayProjection: {
          version: 1, snapshotDate: "2026-10-28", capturedAtSec: 1793174453, sourceSnapshotPath: "/api/snapshots/2026-10-28.json", ...projection,
          safety: { identity: { methodologyVersion: "10.36" }, asOfSec: 1793171906, publishedAtSec: 1793171906, completeness: { expectedCount: 3, ratedCount: 1, notRatedCount: 0, pipelineGapCount: 0 }, ...overrides },
        },
      },
      rows,
    });
    const buildExpectation = async (payload: unknown) => {
      await writeFile(path.join(datasetDir, "scores-latest", "2026-10-28.json"), JSON.stringify(payload));
      return buildSafetyScoresPreviewExpectation({ currentModulePath: path.join(root, "current.ts"), datasetsDir: datasetDir, coinDataDir: coinDir });
    };
    expect(await buildExpectation(dataset([row("coin-a"), row("coin-a")]))).toEqual({ status: "unavailable", reason: "duplicate-dataset-row:coin-a" });
    expect(await buildExpectation(dataset([row("coin-a")], { completeness: { expectedCount: 2, ratedCount: 2, notRatedCount: 0, pipelineGapCount: 0 } }))).toEqual({ status: "unavailable", reason: "completeness-mismatch" });
    expect(await buildExpectation(dataset([row("coin-a", { safetyGrade: "B+" })]))).toEqual({ status: "unavailable", reason: "no-eligible-rated-rows" });
    expect(await buildExpectation(dataset([row("coin-a", { safetyDisplay: { provisional: false } })]))).toEqual({ status: "unavailable", reason: "no-eligible-rated-rows" });
    const notRated = row("coin-b", { ratingStatus: "not-rated", safetyScore: null, safetyGrade: "NR" });
    expect(await buildExpectation(dataset([row("coin-a"), notRated], { completeness: { expectedCount: 2, ratedCount: 1, notRatedCount: 1, pipelineGapCount: 0 } })))
      .toMatchObject({ status: "ok", preview: { rows: [{ id: "coin-a", href: "/stablecoin/coin-a/", grade: "A-", score: 80 }], eligibleRatedCount: 1 } });
    // v2 adds the open-question counts; the Safety block stays admissible.
    expect(await buildExpectation(dataset([row("coin-a")], {}, { version: 2, openEvidence: { semantics: "open-question-v1", totals: { questions: 2, open: 1, issuer: 1, documentation: 0, obligations: 3 } }, openEvidenceUnavailableReason: null })))
      .toMatchObject({ status: "ok", preview: { rows: [{ id: "coin-a" }] } });
    // An unknown version is named, never read as an absent projection.
    expect(await buildExpectation(dataset([row("coin-a")], {}, { version: 3 }))).toEqual({ status: "unavailable", reason: "display-projection-version-unsupported:3" });
    await writeFile(path.join(coinDir, "broken.json"), "{}");
    expect(await buildExpectation(dataset([row("coin-a")]))).toEqual({ status: "unavailable", reason: "active-registry-unavailable" });
  });
});

type CompliancePanelExpectation =
  | { status: "ok"; mica: { id: string; href: string } | null; genius: { id: string; href: string; reviewedAt: string | null } | null }
  | { status: "unavailable"; reason: string };

const COMPLIANCE_EXPECTATION = buildCompliancePanelExpectation() as CompliancePanelExpectation;
const MICA_ROW = COMPLIANCE_EXPECTATION.status === "ok" && COMPLIANCE_EXPECTATION.mica ? COMPLIANCE_EXPECTATION.mica : { id: "mica-fixture", href: "/stablecoin/mica-fixture/" };
const GENIUS_ROW = COMPLIANCE_EXPECTATION.status === "ok" && COMPLIANCE_EXPECTATION.genius ? COMPLIANCE_EXPECTATION.genius : { id: "genius-fixture", href: "/stablecoin/genius-fixture/", reviewedAt: "2026-10-07" };

/** The hub and both regime routes, as the exported markup carries them. */
function complianceHubs({ hubPanel = false, micaRowIn = "mica", geniusRowIn = "genius", hideMica = false, includeWatch = true, hubLinks = true }: {
  hubPanel?: boolean; micaRowIn?: "mica" | "genius" | "none"; geniusRowIn?: "mica" | "genius" | "none"; hideMica?: boolean; includeWatch?: boolean; hubLinks?: boolean;
} = {}) {
  const row = (href: string) => `<tr><th scope="row"><a href="${href}">C</a></th><td>Status</td></tr>`;
  const rows = (regime: string) => `${micaRowIn === regime ? row(MICA_ROW.href) : ""}${geniusRowIn === regime ? row(GENIUS_ROW.href) : ""}<tr><th><a href="/stablecoin/other-coin/">O</a></th></tr>`;
  const geniusTable = `<div data-table-id="compliance-genius-watch"><table><tbody>${rows("genius")}<tr><td>Reviewed <!-- -->${GENIUS_ROW.reviewedAt}</td></tr></tbody></table></div>`;
  return {
    "/compliance/": `${hubLinks ? '<a href="/compliance/mica/">MiCA</a><a href="/compliance/genius-act/">GENIUS</a>' : ""}${hubPanel ? '<div data-table-id="compliance-mica-authorization"></div>' : ""}`,
    "/compliance/mica/": `<div${hideMica ? " hidden" : ""}><div data-table-id="compliance-mica-authorization"><table><tbody>${rows("mica")}<tr><td><a href="https://register.example/emt">Register</a></td></tr></tbody></table></div></div>`,
    "/compliance/genius-act/": includeWatch ? `<section id="implementation-watch">${geniusTable}</section>` : geniusTable,
  };
}

async function writeComplianceHubs(pages: Record<string, string>) {
  const root = await makeOutDir();
  await writeBaselinePages(root, Object.keys(pages));
  for (const [route, extraMain] of Object.entries(pages)) await writePage(root, route, { h1: route, extraMain });
  await writeSitemap(root, ["/", "/stability-index/", ...Object.keys(pages)]);
  return collectFixtureSeoResult(root, { compliancePanelExpectation: COMPLIANCE_EXPECTATION }).errors;
}

it("keeps Markdown twins 1:1", async () => {
  const root = await makeOutDir();
  const pages = { "/compare/": "/compare/", "/blog/a/": "/blog/a/", "/blog/b/": "", "/chains/x/": "", "/about/": "/blog/c/" };
  for (const [route, twin] of Object.entries(pages)) {
    await writePage(root, route, { extraHead: twin && `<link rel="alternate" type="text/markdown" href="${twin}index.md"/>` });
  }
  for (const route of ["/compare/", "/chains/x/", "/blog/c/", "/digest/"]) {
    await mkdir(path.join(root, route), { recursive: true });
    await writeFile(path.join(root, route, "index.md"), route === "/compare/" ? "#" : "");
  }
  const records = Object.keys(pages).map((r) => buildSeoPageRecord(pagePath(root, r), root));
  expect(findMarkdownTwinParityErrors(root, records).sort()).toEqual([
    "/about/: Markdown alternate /blog/c/index.md is not the route twin /about/index.md",
    "/blog/a/: advertises Markdown alternate /blog/a/index.md but out/ has no non-empty twin",
    "/blog/b/: negotiable Markdown route has no generated twin",
    "/blog/c/index.md: Markdown twin has no exported HTML page",
    '/chains/x/: generated Markdown twin is not advertised with <link rel="alternate" type="text/markdown">',
    "/digest/index.md: Markdown twin has no exported HTML page",
  ]);
});

describe("compliance regime hubs", () => {
  it("accepts a lean hub and visible regime-scoped hub tables", async () => {
    expect(await writeComplianceHubs(complianceHubs())).toEqual([]);
  });

  it.each([
    ["hub-panel", { hubPanel: true }, "/compliance/: prerenders workbench panel rows"],
    ["hub-links", { hubLinks: false }, "/compliance/: missing a link to /compliance/mica/"],
    ["hidden", { hideMica: true }, "compliance-mica-authorization sits inside a hidden element"],
    ["watch", { includeWatch: false }, "expected exactly one #implementation-watch section, found 0"],
    ["mica-leak", { micaRowIn: "genius" as const }, `MiCA row ${MICA_ROW.href} leaked into the GENIUS table`],
    ["genius-leak", { geniusRowIn: "mica" as const }, `GENIUS row ${GENIUS_ROW.href} leaked into the MiCA table`],
  ])("rejects %s", async (_name, options, expected) => {
    expect(await writeComplianceHubs(complianceHubs(options))).toContainEqual(expect.stringContaining(expected));
  });

  it("fails when the hub tables exist only inside script strings", async () => {
    const flight = JSON.stringify({ tables: ["compliance-mica-authorization", "compliance-genius-watch"], rows: [MICA_ROW.href, GENIUS_ROW.href] });
    const errors = await writeComplianceHubs({ "/compliance/mica/": `<script>self.__next_f.push(${flight})</script>`, "/compliance/genius-act/": "" });
    expect(errors).toContainEqual(expect.stringContaining("expected exactly one compliance-mica-authorization table, found 0"));
    expect(errors).toContainEqual(expect.stringContaining("expected exactly one compliance-genius-watch table, found 0"));
  });

  it("fails when both regime hubs vanish", async () => {
    expect(await writeComplianceHubs({ "/compliance/": "" })).toEqual(expect.arrayContaining(["mica", "genius-act"].map((hub) => `/compliance/${hub}/: compliance regime hub is missing from the export`)));
  });
});

it("fails unexported legacy Function targets", async () => {
  const root = await makeOutDir(), legacyRedirectMapPath = path.join(root, "m.json");
  await writeBaselinePages(root);
  await writeFile(legacyRedirectMapPath, '{"a":"/stability-index/#x","b":"/stablecoin/gone/"}');
  expect(collectFixtureSeoResult(root, { legacyRedirectMapPath }).errors.filter((e) => e.startsWith("legacy")))
    .toEqual(["legacy Function redirect /stablecoin/b/ targets /stablecoin/gone/, which the build does not export"]);
});

it("admits only checked-in legacy OG R2 targets", async () => {
  const root = await makeOutDir(), map = path.join(root, "o.json"), h = "a".repeat(64), t = `/og/v2/image-${h}.png`;
  const og = async (rules: string, p: string) => (await writeFile(path.join(root, "_redirects"), rules),
    collectFixtureSeoResult(root, { legacyOgRedirectMapPath: p }).errors.filter((e) => /\/og[-/]/.test(e)));
  await writeBaselinePages(root);
  await writeFile(map, `{"og-a.png":{"sha256":"${h}"},"og-b.png":{"sha256":"${h}"}}`);
  expect(await og(await readFile("public/_redirects", "utf8"), "scripts/ci/legacy-og-redirects.json")).toEqual([]);
  expect(await og(`/og-a.png ${t} 301\n/og-c.png ${t.replace(h, "b".repeat(64))} 301`, map))
    .toEqual([expect.stringContaining("/og-b.png needs"), expect.stringContaining("rule /og-c.png")]);
  // An unlisted rule fails even when it targets a mapped identity.
  expect(await og(`/og-a.png ${t} 301\n/og-b.png ${t} 301\n/og-cemetery.png ${t} 301`, map))
    .toEqual([expect.stringContaining("rule /og-cemetery.png")]);
  await writeFile(map, `{"og-a.png":{"sha256":"typo-${h}"}}`);
  expect(await og(`/og-a.png /og/v2/image-typo-${h}.png 301`, map)).toEqual(["legacy OG map entry og-a.png is not an /og-*.png to /og/v2/ identity"]);
});

it("decodes full HTML5 named entities when computing heading duplicate keys", async () => {
  const { withHeadingKey } = await import("../lib/seo-static/page-records.mjs");
  const entityHeading = withHeadingKey({ route: "/a/", h1Html: "<h1>Caf&eacute; Protocol</h1>" } as Parameters<typeof withHeadingKey>[0]);
  const unicodeHeading = withHeadingKey({ route: "/b/", h1Html: "<h1>Café Protocol</h1>" } as Parameters<typeof withHeadingKey>[0]);
  expect(entityHeading.h1Key).toBe(unicodeHeading.h1Key);
  expect(entityHeading.h1Key).not.toContain("eacute");
});
