import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeGscPerformanceInputs, expectedCtr, isSyntheticQuery, renderGscPerformanceReport, runCli, syntheticClass } from "../analyze-gsc-performance.mjs";
import { defaultWindow, foldPages, postWithRetry, queryAll, toCsv } from "../fetch-gsc-search-analytics.mjs";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));
const pageCsv = "Page,Clicks,Impressions,Position\n/stablecoin/usdt-tether,100,1000,4\n";
const combinedCsv = "Page,Query,Clicks,Impressions,Position\n/stablecoin/usdt-tether?view=all,stablecoin research,10,100,20\n";

function capture(files: Record<string, string>) {
  const directory = mkdtempSync(path.join(tmpdir(), "gsc-performance-"));
  directories.push(directory);
  for (const [name, content] of Object.entries(files)) {
    const destination = path.join(directory, name);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  return directory;
}

function expectMetrics(report: Awaited<ReturnType<typeof analyzeGscPerformanceInputs>>, clicks: number, impressions: number) {
  expect(report.site).toMatchObject({ clicks, impressions });
  expect(report.pages[0]).toMatchObject({ path: "/stablecoin/usdt-tether/", clicks, impressions });
  expect(report.families[0]).toMatchObject({ family: "stablecoin-detail:active", pageCount: 1, clicks, impressions });
}

describe("GSC performance metric authority", () => {
  it("uses page-only metrics across site, page and family", async () => {
    const report = await analyzeGscPerformanceInputs([capture({ "Pages.csv": pageCsv })]);
    expectMetrics(report, 100, 1000);
    expect(report.pages[0].queryCount).toBe(0);
    expect(report.rows[0]).toMatchObject({ grain: "page" });
    expect(renderGscPerformanceReport(report)).toContain("impressions=1,000 | clicks=100");
  });

  it("aggregates combined-only captures without dropping query opportunities", async () => {
    const report = await analyzeGscPerformanceInputs([capture({ "Combined.csv": combinedCsv +
      "/stablecoin/usdt-tether,stablecoin research,20,200,5\n" })], { targetCtr: 0.2 });
    expectMetrics(report, 30, 300);
    expect(report.site.averagePosition).toBe(10);
    expect(report.pages[0]).toMatchObject({ queryCount: 1, queryKeys: ["view"] });
    expect(report.queryOpportunities[0]).toMatchObject({ query: "stablecoin research", clicks: 30, impressions: 300 });
    expect(report.rows[0].grain).toBe("page-query");
  });

  it("uses same-capture page totals once while retaining detail queries, keys and sources", async () => {
    const directory = capture({ "Pages.csv": pageCsv, "Table.csv": combinedCsv });
    const report = await analyzeGscPerformanceInputs([directory], { targetCtr: 0.2 });
    expectMetrics(report, 100, 1000);
    expect(report.site.averagePosition).toBe(4);
    expect(report.pages[0]).toMatchObject({ queryCount: 1, queryKeys: ["view"] });
    expect(report.pages[0].sources).toHaveLength(2);
    expect(report.queryOpportunities[0]).toMatchObject({ query: "stablecoin research", clicks: 10, impressions: 100 });
    expect(new Set(report.rows.map((row) => row.captureKey)).size).toBe(1);
    expect(renderGscPerformanceReport(report)).toContain("impressions=1,000 | clicks=100");
    expect(renderGscPerformanceReport(report)).not.toContain("impressions=1,100 | clicks=110");
    const explicitFiles = await analyzeGscPerformanceInputs([path.join(directory, "Pages.csv"), path.join(directory, "Table.csv")]);
    expectMetrics(explicitFiles, 100, 1000);
  });

  it("retains metrics for combined pages lacking their own page total", async () => {
    const report = await analyzeGscPerformanceInputs([capture({ "Pages.csv": pageCsv,
      "Combined.csv": combinedCsv + "/stablecoin/usdc-circle,usdc,5,500,8\n" })]);
    expect(report.site).toMatchObject({ clicks: 105, impressions: 1500 });
    expect(report.families[0]).toMatchObject({ pageCount: 2, clicks: 105, impressions: 1500 });
    expect(report.pages.find((page) => page.path === "/stablecoin/usdc-circle/")).toMatchObject({ clicks: 5, impressions: 500 });
  });

  it("keeps separate query totals authoritative over combined query metrics", async () => {
    const report = await analyzeGscPerformanceInputs([capture({ "Pages.csv": pageCsv, "Combined.csv": combinedCsv,
      "Queries.csv": "Query,Clicks,Impressions,Position\nstablecoin research,12,200,7\n" })], { targetCtr: 0.2 });
    expectMetrics(report, 100, 1000);
    expect(report.queries[0]).toMatchObject({ clicks: 12, impressions: 200, averagePosition: 7 });
    expect(report.pages[0].queryCount).toBe(1);
  });

  it("rejects ambiguous multi-capture inputs before rendering numeric output", async () => {
    const first = capture({ "Pages.csv": pageCsv });
    const second = capture({ "Combined.csv": combinedCsv });
    await expect(analyzeGscPerformanceInputs([first, second])).rejects.toThrow("Ambiguous GSC performance captures");
    let stdout = "";
    let stderr = "";
    expect(await runCli([first, second], { write: (text: string) => { stdout += text; } },
      { write: (text: string) => { stderr += text; } })).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Analyze each export separately");
  });

  it("requires separate analysis even for named disjoint periods rather than discarding combined rows", async () => {
    const directory = capture({ "2026-09/Pages.csv": pageCsv, "2026-10/Combined.csv": combinedCsv });
    await expect(analyzeGscPerformanceInputs([directory])).rejects.toThrow("date-window overlap is not proven");
    expectMetrics(await analyzeGscPerformanceInputs([path.join(directory, "2026-09")]), 100, 1000);
    expectMetrics(await analyzeGscPerformanceInputs([path.join(directory, "2026-10")]), 10, 100);
  });

  it("rejects duplicate page totals instead of double-counting an unproven second observation", async () => {
    await expect(analyzeGscPerformanceInputs([capture({ "Pages.csv": pageCsv, "Pages-copy.csv": pageCsv })]))
      .rejects.toThrow("Ambiguous duplicate page totals");
  });
});

describe("GSC performance expectations and sitelinks", () => {
  it("uses the capped site position curve by default and a flat override on request", async () => {
    expect(expectedCtr(1)).toBeCloseTo(0.132, 6);
    expect(expectedCtr(4)).toBeCloseTo(0.132 * 4 ** -1.64, 6);
    expect(expectedCtr(0.5)).toBeCloseTo(0.132 * 0.5 ** -1.64, 6);
    expect(expectedCtr(0.1)).toBe(0.6);
    expect(expectedCtr(null)).toBeNull();

    const curve = await analyzeGscPerformanceInputs([capture({ "Pages.csv": pageCsv })]);
    const expectedClicks = 1000 * 0.132 * 4 ** -1.64;
    expect(curve.site.expectedCtr).toBeCloseTo(expectedClicks / 1000, 6);
    expect(curve.site.actualToExpected).toBeCloseTo(100 / expectedClicks, 6);
    expect(curve.site.clickGap).toBe(Math.round(expectedClicks - 100));
    expect(renderGscPerformanceReport(curve)).toContain("Expected CTR: site position curve");

    const flat = await analyzeGscPerformanceInputs([capture({ "Pages.csv": pageCsv })], { targetCtr: 0.2 });
    expect(flat.site).toMatchObject({ expectedCtr: 0.2, clickGap: 100, actualToExpected: 0.5 });
    expect(flat.priorityPages[0]).toMatchObject({ path: "/stablecoin/usdt-tether/", clickGap: 100 });
    expect(renderGscPerformanceReport(flat)).toContain("actual/expected=0.50x | clickGap=100");
  });

  it("reports an unavailable expectation, not zero, for rows without a position", async () => {
    const report = await analyzeGscPerformanceInputs([capture({ "Pages.csv": "Page,Clicks,Impressions\n/about,1,500\n" })]);
    expect(report.site).toMatchObject({ expectedCtr: null, actualToExpected: null, clickGap: null });
    expect(report.priorityPages).toEqual([]);
    expect(renderGscPerformanceReport(report)).toContain("expectedCtr=n/a | actual/expected=n/a | clickGap=n/a");
  });

  it("folds #fragment rows into a sitelink note instead of failing as duplicate page totals", async () => {
    const report = await analyzeGscPerformanceInputs([capture({ "Pages.csv": `${pageCsv}`
      + "https://pharos.watch/stablecoin/usdt-tether/#context,0,300,5\n"
      + "https://pharos.watch/stablecoin/usdt-tether/#liquidity,1,40,6\n"
      + "https://pharos.watch/stablecoin/usdc-circle/#context,0,20,7\n" })], { targetCtr: 0.2 });
    expectMetrics(report, 100, 1000);
    expect(report.pages).toHaveLength(1);
    expect(report.pages[0]).toMatchObject({
      sitelinkImpressions: 340,
      sitelinkClicks: 1,
      sitelinkFragments: ["#context", "#liquidity"],
    });
    expect(report.notes).toContain("Folded 3 #fragment sitelink rows into per-page notes; they are not summed into page totals.");
    expect(report.notes).toContain("Sitelink fragment rows without a page total: /stablecoin/usdc-circle/ (#context)");
    expect(renderGscPerformanceReport(report)).toContain("sitelinks=#context,#liquidity (340 impr, 1 clicks)");
  });

  it("keeps brand queries out of query opportunities and reports the brand split", async () => {
    const queries = "Query,Clicks,Impressions,Position\npharos,0,900,9\nPharos Watch,1,200,2\nusdt freeze tracker,4,58,3.3\n";
    const report = await analyzeGscPerformanceInputs([capture({ "Queries.csv": queries })], { minImpressions: 10 });
    expect(report.querySplit.brand).toMatchObject({ clicks: 1, impressions: 1100 });
    expect(report.querySplit.nonBrand).toMatchObject({ clicks: 4, impressions: 58 });
    expect(report.queryOpportunities.map((query) => query.query)).not.toContain("pharos");
    expect(report.queries.find((query) => query.query === "Pharos Watch")?.brand).toBe(true);

    const custom = await analyzeGscPerformanceInputs([capture({ "Queries.csv": queries })], { brandPattern: "freeze" });
    expect(custom.querySplit.brand).toMatchObject({ clicks: 4, impressions: 58 });
    await expect(analyzeGscPerformanceInputs([capture({ "Queries.csv": queries })], { brandPattern: "(" }))
      .rejects.toThrow("Invalid --brand-pattern");
  });

  it("splits stablecoin detail pages by registry status", async () => {
    const csv = "Page,Clicks,Impressions,Position\n/stablecoin/usdt-tether/,1,100,4\n/stablecoin/soon-coin/,1,100,4\n"
      + "/stablecoin/old-coin/yield/,0,100,4\n/stablecoin/gone-coin/,0,100,4\n/stablecoin/never-coin/,0,100,4\n";
    const stablecoinStatusById = new Map([
      ["usdt-tether", "active"], ["soon-coin", "pre-launch"], ["old-coin", "frozen"], ["gone-coin", "delisted"],
    ]);
    const report = await analyzeGscPerformanceInputs([capture({ "Pages.csv": csv })], { stablecoinStatusById });
    expect(Object.fromEntries(report.pages.map((page) => [page.path, page.family]))).toEqual({
      "/stablecoin/gone-coin/": "stablecoin-detail:inactive",
      "/stablecoin/never-coin/": "stablecoin-detail:unlisted",
      "/stablecoin/old-coin/yield/": "stablecoin-detail:frozen",
      "/stablecoin/soon-coin/": "stablecoin-detail:pre-launch",
      "/stablecoin/usdt-tether/": "stablecoin-detail:active",
    });
  });

  it("maps compare, blog, changelog, upcoming, api and about to their own families", async () => {
    const csv = "Page,Clicks,Impressions,Position\n/compare/,0,10,4\n/blog/x/,0,10,4\n/changelog/,0,10,4\n/upcoming/,0,10,4\n/api/,0,10,4\n/about/,0,10,4\n";
    const report = await analyzeGscPerformanceInputs([capture({ "Pages.csv": csv })]);
    expect(report.pages.map((page) => page.family).sort()).toEqual(["about", "api", "blog", "changelog", "compare-hub", "upcoming"]);
  });

  it("tags synthetic queries, splits them out and keeps them from opportunities", async () => {
    const rules: Record<string, string | null> = {
      "site:pharos.watch usdt": "search-operator", "a OR b": "search-operator", '"usdt reserves"': "quoted-string",
      "pharos.watch/api/x": "url-or-path", "flows.csv": "url-or-path", [`0x${"a".repeat(40)}`]: "address-or-long-token",
      "one two three four five six seven eight": "long-query", "evaluate usdt": "prompt-style",
      "which stablecoin is safest for me?": null, "https usdt": null, "usdt depeg": null,
    };
    for (const [query, rule] of Object.entries(rules)) expect(isSyntheticQuery(query), query).toBe(rule);
    expect(isSyntheticQuery("a b c", 3)).toBe("long-query");
    expect(["long-query", "prompt-style", "url-or-path", "search-operator", null].map(syntheticClass))
      .toEqual(["ai-grounding", "ai-grounding", "bot-operator", "bot-operator", null]);
    const csv = 'Page,Query,Clicks,Impressions,Position\n/compare/,"""usdt reserves""",0,300,2\n/compare/,usdt depeg,1,100,3\n'
      + "/compare/,what risks should enterprises consider before using usdgo?,0,50,4\n";
    const report = await analyzeGscPerformanceInputs([capture({ "page-query.csv": csv })], { minImpressions: 10 });
    expect([report.querySplit.synthetic, report.querySplit.aiGrounding, report.querySplit.botOperator].map((split) => split.impressions)).toEqual([350, 50, 300]);
    expect(report.syntheticFamilies).toEqual([{ family: "compare-hub", impressions: 450, syntheticImpressions: 350, aiGroundingImpressions: 50, botOperatorImpressions: 300 }]);
    expect(report.topSyntheticQueries[0]).toMatchObject({ query: '"usdt reserves"', syntheticRule: "quoted-string", syntheticClass: "bot-operator" });
    expect(renderGscPerformanceReport(report)).toContain("- synthetic:ai-grounding | impressions=50");
    expect(report.queryOpportunities.map((query) => query.query)).toEqual(["usdt depeg"]);
  });

  it("keeps branded sitelink rows (position <= 1.2, not /) in observed totals but out of CTR scoring", async () => {
    const report = await analyzeGscPerformanceInputs([capture({ "pages.csv": "Page,Clicks,Impressions,Position\n/stability-index/,0,345,2.8\n",
      "page-query.csv": "Page,Query,Clicks,Impressions,Position\n/stability-index/,pharos watch,0,206,1\n/stability-index/,stability index,0,10,9\n"
        + "/,pharos watch,50,300,1\n/yield/,pharos yield,0,40,1.1\n" })]);
    const byPath = Object.fromEntries(report.pages.map((page) => [page.path, page]));
    const residualPosition = (2.8 * 345 - 206) / 139;
    expect(byPath["/stability-index/"]).toMatchObject({ impressions: 345, averagePosition: 2.8, brandSitelinkImpressions: 206,
      clickGap: Math.round(139 * expectedCtr(residualPosition)!) });
    expect(byPath["/stability-index/"].expectedCtr).toBeCloseTo(expectedCtr(residualPosition)!, 6);
    expect(byPath["/"]).toMatchObject({ brandSitelinkImpressions: 0, expectedCtr: 0.132 });
    expect(byPath["/yield/"]).toMatchObject({ impressions: 40, brandSitelinkImpressions: 40, expectedCtr: null, clickGap: null });
    expect(report.site).toMatchObject({ impressions: 685, brandSitelinkImpressions: 246 });
    const rendered = renderGscPerformanceReport(report);
    expect(rendered).toContain("brandSitelinkImpressionsUnscored=206 | positionBucket=1-3");
    expect(rendered).toMatch(/\/stability-index\/ .*labels=sitelink-brand,quick-win/);
  });

  it("flags non-US mobile deep-SERP spikes from fetcher series, skips pages-raw.csv and degrades on older exports", async () => {
    const days = Array.from({ length: 10 }, (_, day) => `2026-11-${16 + day},3,300,0.01,7`);
    const report = await analyzeGscPerformanceInputs([capture({ "pages.csv": pageCsv,
      "pages-raw.csv": `${pageCsv}https://pharos.watch/stablecoin/usdt-tether?x=1,1,9,4\n`,
      "series/date-mobile-non-us.csv": ["Date,Clicks,Impressions,CTR,Position", ...days, "2026-11-26,0,853,0,38.08", "2026-11-27,0,400,0,20"].join("\n"),
      "series/date.csv": "Date,Clicks,Impressions,CTR,Position\n2026-11-26,10,1810,0.005,22.52\n",
      "series/country-device.csv": "Country,Device,Clicks,Impressions,CTR,Position\nbra,MOBILE,0,230,0,38.4\nusa,MOBILE,0,40,0,30\n"
        + "vnm,DESKTOP,0,50,0,40\nind,MOBILE,1,177,0.005,10\n" })]);
    expectMetrics(report, 100, 1000);
    const { spikes, deepSerpCountries } = report.nonUsMobile;
    expect(spikes!.map((spike) => spike.date)).toEqual(["2026-11-26"]);
    expect(spikes![0]).toMatchObject({ baselineImpressions: 300, sitePosition: 22.52 });
    expect(spikes![0].sitePositionExcludingSegment).toBeCloseTo((22.52 * 1810 - 38.08 * 853) / 957, 6);
    expect(deepSerpCountries).toEqual([{ country: "bra", clicks: 0, impressions: 230, position: 38.4 }]);
    expect(report.notes.join("\n")).toMatch(/Flagged 1 non-US mobile deep-SERP spike day\(s\): 2026-11-26[\s\S]*Skipped .*pages-raw\.csv/);
    expect(renderGscPerformanceReport(report)).toContain("2026-11-26 | impressions=853 vs median 300 (2.84x) | avgPosition=38.1");
    const legacy = await analyzeGscPerformanceInputs([capture({ "pages.csv": pageCsv })]);
    expect(legacy.nonUsMobile).toEqual({ spikes: null, deepSerpCountries: null });
    expect(renderGscPerformanceReport(legacy)).toContain("- unavailable: no usable series/date-mobile-non-us.csv");
  });

  it("accepts --brand-pattern on the CLI", async () => {
    let stdout = "";
    const directory = capture({ "Queries.csv": "Query,Clicks,Impressions,Position\nacme,0,500,3\n" });
    expect(await runCli(["--brand-pattern", "acme", directory], { write: (text: string) => { stdout += text; } },
      { write: () => undefined })).toBe(0);
    expect(stdout).toContain("Brand query pattern: /acme/i");
    expect(stdout).toContain("- brand | impressions=500");
  });
});

describe("GSC Search Analytics fetch helpers", () => {
  it("picks the default window, folds page variants and writes CSV", () => {
    expect(defaultWindow(new Date("2026-11-14T10:00:00Z"))).toEqual({ start: "2026-08-14", end: "2026-11-11" });
    const row = (page: string, clicks: number, impressions: number, position: number) => ({ keys: [page, "q,1"], clicks, impressions, position });
    const folded = foldPages([row("https://p.w/a/", 1, 100, 2), row("http://p.w/a?x=1#y", 0, 300, 6), row("https://other.p.w/a/", 9, 9, 9)], "https://p.w");
    expect(folded).toEqual([{ keys: ["https://p.w/a/", "q,1"], clicks: 1, impressions: 400, ctr: 0.0025, position: 5 }]);
    expect(toCsv(["Page", "Query"], folded)).toBe('Page,Query,Clicks,Impressions,CTR,Position\nhttps://p.w/a/,"q,1",1,400,0.002500,5.00\n');
  });

  it("pages until a short page and retries thrown and non-2xx failures", async () => {
    const calls: number[] = [];
    const full = Array.from({ length: 25_000 }, () => ({ keys: ["x"], clicks: 0, impressions: 1, position: 1 }));
    const rows = await queryAll(async (body: { startRow: number }) => { calls.push(body.startRow); return { rows: body.startRow ? [full[0]] : full }; }, {});
    expect([rows.length, calls]).toEqual([25_001, [0, 25_000]]);
    const answers = [() => { throw new TypeError("fetch failed"); }, () => ({ ok: false, status: 503 }), () => ({ ok: true, json: async () => ({ rows: [] }) })];
    const fake = async () => answers.shift()!();
    expect(await postWithRetry(fake as never, "u", "t", {}, { delayMs: 0 })).toEqual({ rows: [] });
  });
});
