import { readFileSync, existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { describe, expect, it, beforeAll, afterEach, vi } from "vitest";
import {
  DEPEG_HUB_LOWS,
  buildSocialCardCatalog,
  caseStudyCard,
  socialCardViolations,
  stripOngoingMarker,
  volatileTitleReason,
} from "../lib/social-card-catalog";
import { discoverSocialPreviewPages, loadSocialCardValidationAssets } from "../lib/social-preview-build";
import { resolveMechanismArchetype, GRADE_ON_DARK_HEX } from "../../shared/lib/classification";
import { BRZ_UNVERIFIED_PEAK_EVENT_IDS } from "../../shared/data/depegs/backfill-replay-suppressions";
import { isDisputedAuditVerdict } from "../../shared/lib/depeg-audit";
import { formatDeathDate } from "../../shared/lib/format";
import type { SocialCardSpec, SocialScorecardCard } from "../../shared/lib/social-card/spec";
import { ACTIVE_STABLECOINS, FROZEN_STABLECOINS, PRE_LAUNCH_STABLECOINS, TRACKED_META_BY_ID } from "../../shared/lib/stablecoins/registry";
import { buildStablecoinUrl } from "../../shared/lib/urls";
import { CASE_STUDIES } from "../../src/lib/case-studies";
import { readDepegEventSnapshot } from "../../src/lib/depeg-event-snapshot";
import { DIGEST_ENTRIES } from "../../src/lib/digest-registry";
import { ARCHETYPE_CONTENT } from "../../src/lib/mechanism-explainers";
import { PUBLIC_ROUTE_PATHS } from "../../src/lib/public-route-inventory";
import sharp from "sharp";
import { PHAROS_MARK_ON_DARK_SVG, PHAROS_MARK_ON_LIGHT_SVG } from "../../shared/lib/social-card/brand";
import { buildSocialCardElement, buildSocialScorecardElement, buildSocialScorecardOverviewElement } from "../../shared/lib/social-card/templates";
import { FROST, SocialCardError } from "../../shared/lib/social-card/tokens";
import { renderSvgPngWithResvg } from "../lib/og-resvg-render.mts";
import {
  loadSocialCardAssets,
  renderSocialCardSvg,
  renderSocialScorecardSvg,
  validateSocialCardSpec,
  type SocialCardRenderAssets,
} from "../lib/social-card-render";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOgCemetery,
  checkOgCemetery,
  type OgCemeteryDocument,
} from "../maintenance/build-og-cemetery";
import { resolveRootTokens, rootCustomProperties, type SignedPngPaths } from "../lib/scene-og";

const pages = discoverSocialPreviewPages(process.cwd());
const catalog = buildSocialCardCatalog(pages);
const byPath = new Map(catalog.cards.map((card) => [card.path, card]));
const dossierFor = (id: string) => byPath.get(buildStablecoinUrl(id)) as Extract<SocialCardSpec, { template: "dossier" }>;
const ai = JSON.parse(readFileSync("data/ai-summaries.json", "utf8")) as Record<string, { title: string }>;

describe("social card catalog", () => {
  it("covers every public destination once, deterministically, and fails closed on an unknown one", () => {
    const covered = [...catalog.cards, ...catalog.authored].map((entry) => entry.path);
    expect(new Set(covered).size).toBe(covered.length);
    expect(covered).toEqual(expect.arrayContaining([...PUBLIC_ROUTE_PATHS, ...pages]));
    expect(catalog.authored).toEqual(expect.arrayContaining([expect.objectContaining({ path: "/cemetery/", sourcePath: "/og-cemetery.png" })]));
    expect(buildSocialCardCatalog(pages)).toEqual(catalog);
    expect(() => buildSocialCardCatalog(["/new-public-destination/"])).toThrow("no authored social preview");
  });

  it("keeps every card inside its budgets and fonts, and private tools generic", () => {
    expect(catalog.cards.flatMap((card) => socialCardViolations(card).map((issue) => `${card.path}: ${issue}`))).toEqual([]);
    const home = byPath.get("/")!;
    expect(socialCardViolations({ ...home, label: "x".repeat(29), copy: { ...home.copy, title: "Supply fell \u2014 the peg held." } }))
      .toEqual(["label exceeds 28 characters", "copy.title is empty, over 70 characters or has a clause dash"]);
    for (const path of ["/portfolio/", "/screener/picker/"]) {
      expect(JSON.stringify(byPath.get(path))).not.toMatch(/holdings|balance|wallet|address|\bgrade\b|\bscore\b|[?&]|\d+%/i);
    }
  });

  it("prints an AI title only when the volatility screen passes, else the mechanism headline", () => {
    expect(["Treasury Wall, Thin Equity Cushion", "Known renewals and stillness"].map(volatileTitleReason)).toEqual([null, null]);
    expect(["A 2019 Real", "Frozen at Sixteen Cents", "Now Mostly Cash", "Still Dollar-Backed", "Currently Paused", "New Issuer"].map(volatileTitleReason))
      .toEqual(["digit", "currency amount", 'word "now"', 'word "still"', 'word "currently"', 'word "new"']);
    for (const coin of ACTIVE_STABLECOINS) {
      const title = ai[coin.id]?.title;
      const archetype = resolveMechanismArchetype(coin, TRACKED_META_BY_ID);
      if (title && volatileTitleReason(title) && archetype) expect(dossierFor(coin.id).hook).toBe(ARCHETYPE_CONTENT[archetype].headline);
    }
  });

  it("dates frozen cards by the obituary and launched pre-launch cards by their launch", () => {
    for (const coin of FROZEN_STABLECOINS) {
      expect(dossierFor(coin.id)).toMatchObject({ lifecycle: "historical", stamp: "HISTORICAL RECORD", hook: coin.obituary!.epitaph });
      expect(dossierFor(coin.id).chips[0]).toBe(`Died ${formatDeathDate(coin.obituary!.deathDate)}`);
    }
    expect(dossierFor("aeur-anchored-coins").chips).toEqual(["Died Jul 2024", "Regulatory"]);
    for (const coin of PRE_LAUNCH_STABLECOINS) {
      const card = dossierFor(coin.id);
      expect(card.lifecycle).toBe(coin.launchPhase === "launched" ? "launched-untracked" : "pre-launch");
      expect(card.chips.some((chip) => chip.startsWith("Launched"))).toBe(coin.launchPhase === "launched");
    }
    expect(dossierFor("usd-dinari").chips).toContain("Launched Feb 2024");
  });

  it("keeps tokenized funds off peg hub cards", () => {
    const mxn = JSON.stringify(byPath.get("/stablecoins/mxn/"));
    expect([mxn.includes("MXNT"), mxn.includes("CETES")]).toEqual([true, false]);
  });

  it("uses one ongoing pill and removes repeated markers from the case-study dateline", () => {
    expect(caseStudyCard({ ...CASE_STUDIES["apxusd-dat-collateral"]!, eventDateLabel: "June (ongoing) \t2026\t (OnGoInG) ((ONGOING)ongoing) " }))
      .toMatchObject({ dateline: "June 2026", pill: { text: "Ongoing", tone: "neutral" }, facts: [] });
    expect(stripOngoingMarker("İzmir 2026 (ongoing)")).toEqual({ dateline: "İzmir 2026", ongoing: true });
  });

  it("draws only real, closed, undisputed USD lows on the depeg hub ruler", () => {
    const events = new Map(readDepegEventSnapshot({ missing: "throw" }).map((event) => [event.slug, event]));
    const ruler = (byPath.get("/depeg/") as Extract<SocialCardSpec, { template: "hub" }>).subject;
    expect(ruler).toMatchObject({ kind: "peg-ruler", peg: 1, floor: 0, currencySymbol: "$" });
    DEPEG_HUB_LOWS.forEach(({ slug }, index) => {
      const event = events.get(slug)!;
      expect(event).toMatchObject({ pegType: "peggedUSD", direction: "below", endedAt: expect.any(Number) });
      expect(isDisputedAuditVerdict(event.provenance?.auditVerdict)).toBe(false);
      expect(Math.abs(event.peakDeviationBps)).toBeLessThanOrEqual(10_000);
      expect(ruler.kind === "peg-ruler" && ruler.lows[index].price).toBeCloseTo(event.peakPrice!, 3);
    });
    expect(byPath.get("/depeg/rubt-2026-02-19/")).toMatchObject({ title: "RUBT: depeg above peg", facts: [] });
  });

  it("withholds the four reviewed BRZ peaks from retained incident previews", () => {
    const events = readDepegEventSnapshot({ missing: "throw" }).filter(event =>
      event.stablecoinId === "brz-transfero" && BRZ_UNVERIFIED_PEAK_EVENT_IDS.some(id => id === event.id));
    expect(events).toHaveLength(BRZ_UNVERIFIED_PEAK_EVENT_IDS.length);
    for (const event of events) {
      const card = byPath.get(`/depeg/${event.slug}/`);
      expect(card).toMatchObject({ title: "BRZ: peak unverified", facts: [] });
      expect(card).not.toHaveProperty("ruler");
    }
  });

  it.each([
    ["/", { template: "hub", subject: { kind: "cluster" } }],
    ["/safety-scores/", { template: "hub", subject: { kind: "grade-shield" } }],
    ["/freezewatch/", { template: "hub", headline: "Who can freeze the money?", subject: { kind: "glyph", glyph: "lock" } }],
    ["/chains/ethereum/", { template: "hub", headline: "Stablecoins on Ethereum", subject: { kind: "orbit", center: { name: "Ethereum", logoPath: "/chains/ethereum.png" } } }],
    ["/stablecoins/governance/cefi-dependent/", { template: "hub", headline: "CeFi-dependent stablecoins", subject: { kind: "cluster" } }],
    ["/stablecoin/usdc-circle/", { template: "dossier", lifecycle: "active", headline: "USDC", subline: "USD Coin · since 2018", chips: ["USD peg", "Custodial cash"] }],
    ["/stablecoin/jusd-juicedollar/", { template: "dossier", lifecycle: "review", stamp: "LISTING REVIEW", hook: "Issuer wind-down" }],
    ["/compare/usdt-tether-vs-usdc-circle/", { template: "versus", left: { symbol: "USDT" }, right: { symbol: "USDC" }, hook: "Same peg. Different promises.", copy: { title: "USDT vs USDC" } }],
    ["/learn/mechanisms/fiat-cash/", { template: "record", title: ARCHETYPE_CONTENT["fiat-cash"].headline }],
    ["/learn/case-studies/usdc-svb-2023/", { template: "record", identity: { symbol: "USDC" }, dateline: "March 2023", pill: { text: "Survived", tone: "positive" }, facts: ["Low $0.87"] }],
    ["/learn/case-studies/apxusd-dat-collateral/", { template: "record", dateline: "June-September 2026", pill: { text: "Wounded" }, facts: ["Low $0.684"] }],
    ["/depeg/usdc-2023-03-11/", {
      template: "record", dateline: "11 Mar 2023", title: "USDC: 12.1% below peg", facts: ["Low $0.8789", "Recovered after 1.9 days"],
      ruler: { peg: 1, floor: 0.8, low: 0.8789, currencySymbol: "$" }, copy: { title: "USDC Depeg, March 11, 2023: 12.1% Below Peg" },
    }],
    ["/methodology/scoring-changelog/archive/v1/", { template: "record", dateline: "Feb 2026", facts: ["v1.0"] }],
    ["/docs/dews/", { template: "record", title: "Depeg Early Warning System (DEWS)" }],
  ])("golden %s", (path, expected) => {
    expect(byPath.get(path)).toMatchObject(expected);
  });

  it("mastheads digests with their edition number and date", () => {
    expect(byPath.has("/digest/2026-03-01/")).toBe(false);
    const digest = DIGEST_ENTRIES.find((entry) => entry.editionNumber > 0)!;
    expect(byPath.get(`/digest/${digest.date}/`)).toMatchObject({
      template: "record", masthead: true, title: digest.title, dateline: expect.stringContaining(`No. ${digest.editionNumber} · `),
    });
  });
});

const copy = { title: "t", description: "d", alt: "a" };
const usdt = { symbol: "USDT", name: "Tether", logoPath: "/logos/1-usdt.svg" };
const usdc = { symbol: "USDC", name: "USD Coin", logoPath: "/logos/2-usdc.svg" };
const hub: SocialCardSpec = { template: "hub", path: "/", label: "Stablecoin intelligence", copy, headline: "Stablecoins, under the lens.", deck: "See the peg. Trace the backing. Know the exit.", subject: { kind: "cluster", members: [usdt, usdc] } };
const dossier: SocialCardSpec = { template: "dossier", path: "/stablecoin/eurr-revolut/", label: "Upcoming stablecoin", copy, identity: { symbol: "EURR", name: "Revolut Euro" }, headline: "EURR", subline: "Revolut Euro", hook: "The neobank that rented its own coin", chips: ["EUR peg", "Launched Aug 2026"], lifecycle: "launched-untracked", stamp: "NOT YET TRACKED" };
const versus: SocialCardSpec = { template: "versus", path: "/compare/usdt-vs-usdc/", label: "Stablecoin comparison", copy, left: { ...usdt, detail: "Tether · El Salvador" }, right: { ...usdc, detail: "Circle · United States" }, hook: "Same peg. Different promises." };
const record: SocialCardSpec = { template: "record", path: "/depeg/usdc/", label: "Confirmed depeg record", copy, accent: "severity", identity: usdc, dateline: "11 Mar 2023", title: "USDC: 12.1% below peg", facts: ["Recovered after 46 hours"], ruler: { peg: 1, floor: 0.85, low: 0.879, currencySymbol: "$" } };
const scorecard: SocialScorecardCard = { identity: usdt, grade: "A+", score: 87, asOf: "17 Nov 2026", pillars: [{ name: "Backing", score: 65, grade: "C+" }, { name: "Exit", score: 92, grade: "A+" }, { name: "Economic control", score: 70, grade: "B" }] };

let assets: SocialCardRenderAssets;

describe("social card renderer", () => {
  beforeAll(async () => {
    assets = await loadSocialCardAssets(process.cwd(), [hub, dossier, versus, record, scorecard]);
  });

  it("renders every template as a 1200×630 SVG that resvg rasterises within the size budget", async () => {
    const svgs = [...await Promise.all([hub, dossier, versus, record].map((spec) => renderSocialCardSvg(spec, assets))), await renderSocialScorecardSvg(scorecard, assets)];
    for (const svg of svgs) expect(svg).toMatch(/^<svg width="1200" height="630" viewBox="0 0 1200 630"/);
    for (const svg of svgs.slice(-2)) {
      const png = await renderSvgPngWithResvg({ svg, fontBuffers: assets.fontBuffers, background: "#f4f6f7", width: 1200 });
      expect(await sharp(png).metadata()).toMatchObject({ width: 1200, height: 630, format: "png" });
      expect(png.byteLength).toBeLessThan(300 * 1024);
    }
  });

  it("fails loudly with the spec path instead of clipping or dropping copy", () => {
    expect(() => validateSocialCardSpec({ ...dossier, hook: "x".repeat(65) } as SocialCardSpec)).toThrow("/stablecoin/eurr-revolut/ hook: 65 characters exceed the 64-character budget");
    expect(() => validateSocialCardSpec({ ...hub, headline: "Peg ≠ par" } as SocialCardSpec)).toThrow('headline: no glyph for "≠"');
    // Within budget but wider than the column at the floor size: one unbreakable 40-character word.
    expect(() => validateSocialCardSpec({ ...hub, headline: "W".repeat(40) } as SocialCardSpec, assets)).toThrow(SocialCardError);
    expect(() => validateSocialCardSpec({ ...hub, headline: "W".repeat(40) } as SocialCardSpec, assets)).toThrow(/headline: .* exceeds 4 line\(s\)/);
    // A pillar bar never clamps; the registry's longest ticker fits down instead of failing.
    expect(() => buildSocialScorecardElement({ ...scorecard, pillars: [{ name: "Exit", score: 100.5, grade: "A+" }] }, assets)).toThrow("pillars[0].score: 100.5 is outside 0-100");
    const longest = { symbol: "skyMoneyUsdsFlagship", name: "sky.money USDS Flagship" };
    for (const pillars of [scorecard.pillars, []]) expect(JSON.stringify(buildSocialScorecardElement({ ...scorecard, identity: longest, pillars }, assets))).toContain('"skyMoneyUsdsFlagship"');
  });

  it.each([
    [0.000055164025388120685, "$0.00005516"],
    [0.0000431234, "$0.00004312"],
  ])("draws a sub-cent USD low with its significant digits", (low, expected) => {
    const card = { ...record, ruler: { peg: 1, floor: 0, low, currencySymbol: "$" } } as SocialCardSpec;
    expect(JSON.stringify(buildSocialCardElement(card, assets))).toContain(expected);
  });

  it("draws a dashed monogram for an identity without a registered logo", () => {
    const element = JSON.stringify(buildSocialCardElement(dossier, assets));
    expect(element).toContain("dashed");
    expect(element).toContain('"children":"EURR"');
    expect(() => buildSocialCardElement({ ...dossier, identity: { ...dossier.identity, logoPath: "/logos/unloaded.png" } } as SocialCardSpec, assets)).toThrow("logo /logos/unloaded.png");
  });

  it("colours grades only from the classification authority", () => {
    const element = JSON.stringify(buildSocialScorecardElement(scorecard, assets));
    expect(element).toContain(`4px solid ${GRADE_ON_DARK_HEX.A}`);
    expect(element).toContain(`"background":"${GRADE_ON_DARK_HEX.C}"`);
    // An observed zero is an empty track, not a stub of fill.
    expect(JSON.stringify(buildSocialScorecardElement({ ...scorecard, pillars: [{ name: "Exit", score: 0, grade: "F" }] }, assets))).not.toContain(`"background":"${GRADE_ON_DARK_HEX.F}"`);
    expect(element).toContain("As of 17 Nov 2026");
    expect(element).not.toMatch(/not live|v\d+\.\d+/i);
    const legend = JSON.stringify(buildSocialCardElement({ ...hub, subject: { kind: "grade-shield" } } as SocialCardSpec, assets));
    for (const family of ["A", "B", "C", "D", "F"] as const) expect(legend).toContain(`2.5px solid ${GRADE_ON_DARK_HEX[family]}`);
    expect(() => buildSocialScorecardElement({ ...scorecard, grade: "NR" }, assets)).toThrow('"NR" is not a published grade');
  });

  it("dates the pillarless Worker scorecard and the letterless overview with a frost outline", () => {
    const sealed = JSON.stringify(buildSocialScorecardElement({ ...scorecard, pillars: [] }, assets));
    const overview = JSON.stringify(buildSocialScorecardOverviewElement({ meanScore: 71.84, rated: 142, notRated: 3, unavailable: 0, asOf: "17 Nov 2026" }, assets));
    expect(sealed).not.toContain("By pillar");
    expect(JSON.stringify(buildSocialScorecardElement({ ...scorecard, identity: { ...usdt, name: "Usdt" }, pillars: [] }, assets))).not.toContain('"Usdt"');
    expect(overview).toContain('"142\u00a0rated\u00a0· 3\u00a0not\u00a0rated"');
    expect(overview).toContain('"71.8"');
    expect(overview).not.toMatch(/unavailable|"children":"[A-F][+-]?"/);
    for (const card of [sealed, overview]) {
      expect(card).toContain(`"border":"2px solid ${FROST}"`);
      expect(card).not.toContain(`"background":"${FROST}"`);
      expect(card).toContain('"As of 17 Nov 2026"');
    }
    expect(() => buildSocialScorecardOverviewElement({ meanScore: 70, rated: 0, notRated: 2, unavailable: 0, asOf: "17 Nov 2026" }, assets)).toThrow("at least one rated");
  });

  it("inlines the brand marks and matches validation-only light-plate analysis", async () => {
    expect(PHAROS_MARK_ON_DARK_SVG).toBe(readFileSync("public/pharos-mark-on-dark.svg", "utf8").trim());
    expect(PHAROS_MARK_ON_LIGHT_SVG).toBe(readFileSync("public/pharos-mark-on-light.svg", "utf8").trim());
    const specs: SocialCardSpec[] = [hub, { ...dossier, identity: { symbol: "0G", name: "0G", logoPath: "/chains/0g.png" }, lifecycle: "historical", stamp: "HISTORICAL" }];
    const [full, val] = await Promise.all([loadSocialCardAssets(process.cwd(), specs), loadSocialCardValidationAssets(process.cwd(), specs)]);
    expect(val.logos.get("/chains/0g.png")).toMatchObject({ lightPlate: true, grey: expect.any(String) });
    expect([...val.logos.keys()]).toEqual([...full.logos.keys()]);
  });
});

describe("resolveRootTokens", () => {
  const moduleCss = `
.tokens { --beam: color-mix(in oklab, var(--frost-blue) 40%, transparent); --plot-mono: var(--font-geist-mono), monospace; }
.figure { right: calc(var(--lantern-right) + 22px); color: var(--foreground); }
.beam { fill: var(--beam); }
`;

  it("fails on a dangling reference inside the closure instead of rendering an unstyled fallback", () => {
    const broken = ":root { --foreground: var(--text-missing); --frost-blue: blue; }";
    expect(() => resolveRootTokens(moduleCss, rootCustomProperties([broken]))).toThrow(/--foreground references --text-missing/);
  });
});

// Nightly tier: the pure dangling-reference case above stays on PR; the render/
// check cases retain PR coverage via scripts/maintenance/run-pr-static-checks.ts
// (`check:generated-artifacts --only=og-cemetery`).
describe("buildOgCemetery + checkOgCemetery", { tags: ["nightly"] }, () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function makePaths(): SignedPngPaths {
    const root = mkdtempSync(join(tmpdir(), "og-cemetery-"));
    roots.push(root);
    return { imagePath: join(root, "public/og-cemetery.png"), signaturePath: join(root, "state/og-cemetery-signature.json") };
  }

  const makeDocument = (html: string): OgCemeteryDocument => ({
    html,
    summary: { total: 3, firstYear: 2018, latestYear: 2026, asOf: "2026-08-27", atlasImageSha256: "a".repeat(64) },
  });

  const png = (width = 1200, height = 630, background = "#f8f8fa") =>
    sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();

  async function problemKinds(document: OgCemeteryDocument, paths: SignedPngPaths): Promise<string[]> {
    return (await checkOgCemetery(document, paths)).map((problem) => problem.kind);
  }

  it("reports a missing signature before the first run, then passes after writing", async () => {
    const paths = makePaths();
    const document = makeDocument("<p>113</p>");
    expect(await problemKinds(document, paths)).toEqual(["missing-signature"]);

    const result = await buildOgCemetery({ paths, document, render: () => png() });
    expect(result.status).toBe("written");
    expect(await problemKinds(document, paths)).toEqual([]);
  });

  it("flags a new death (a changed document) as stale inputs and re-renders on the next run", async () => {
    const paths = makePaths();
    await buildOgCemetery({ paths, document: makeDocument("<p>113</p>"), render: () => png() });
    const next = makeDocument("<p>114</p>");
    expect(await problemKinds(next, paths)).toEqual(["stale-inputs", "stale-signature"]);

    const render = vi.fn(() => png());
    expect((await buildOgCemetery({ paths, document: next, render })).status).toBe("written");
    expect(render).toHaveBeenCalledOnce();
    expect(await problemKinds(next, paths)).toEqual([]);
  });

  it("flags a hand-edited or deleted PNG", async () => {
    const paths = makePaths();
    const document = makeDocument("<p>113</p>");
    await buildOgCemetery({ paths, document, render: () => png() });

    writeFileSync(paths.imagePath, await png(1200, 628));
    expect(await problemKinds(document, paths)).toEqual(["image-modified", "image-dimensions"]);

    unlinkSync(paths.imagePath);
    expect(await problemKinds(document, paths)).toEqual(["missing-image"]);
  });

  it("refuses to write a render with the wrong dimensions", async () => {
    const paths = makePaths();
    await expect(buildOgCemetery({ paths, document: makeDocument("<p>113</p>"), render: () => png(1200, 628) })).rejects.toThrow(
      /1200x628, expected png 1200x630; nothing written/,
    );
    expect(existsSync(paths.imagePath)).toBe(false);
    expect(existsSync(paths.signaturePath)).toBe(false);
  });
});
