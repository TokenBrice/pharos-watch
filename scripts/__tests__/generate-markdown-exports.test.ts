import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as editorial from "../lib/editorial-content";
import { buildMethodologyChangelogMarkdown, buildMethodologyIndexMarkdown } from "../lib/methodology-to-markdown";
import { absolutizeMarkdownLinks, iterateExportedFamilyRoutes, iterateStablecoinRoutes, renderChangelogIndex, renderStablecoinDetail, renderWithdrawnFailureScenarioMarkdown } from "../lib/markdown-renderers";
import { iterateAllMarkdownRoutes, writeMarkdownRoute } from "../maintenance/generate-markdown-exports";
import { EXACT_EXPORTED_MARKDOWN_ROUTES, getCanonicalPathForMarkdownAsset, isExportedMarkdownFamilyRoute, isNegotiableMarkdownRoute, MARKDOWN_ROUTE_PREFIXES } from "@shared/lib/markdown-route-policy";
import { parsePharosUrn } from "@shared/lib/citation/urn";
import { NOINDEX_DEPEG_EVENT_SLUGS, STATIC_DEPEG_EVENT_ENTRIES } from "../../src/lib/depeg-event-page-data";
import { renderLlmsTxt } from "../maintenance/generate-llms-txt";
import type { SnapshotReleasePin } from "../../src/lib/safety-grade-snapshot";
import { buildStablecoinFaqItems } from "../../src/lib/stablecoin-profile-copy";
import { ContractDeployments } from "../../src/components/stablecoin-detail/contract-deployments";
import { getCurrentRedemptionConfig } from "../../src/lib/redemption-review-currency";
import { changelogs } from "../../src/data/changelogs";
import { CHANGELOG_MONTH_ARCHIVES, RECENT_CHANGELOGS } from "../../src/lib/changelog-history";
import { getListedDefinitions } from "../../src/lib/definitions";
import { ARCHETYPE_CONTENT } from "../../src/lib/mechanism-explainers";
import { METHODOLOGY_INDEX_SECTION_CONTENT } from "../../src/lib/methodology-content";
import { REDEMPTION_BACKSTOP_CONFIGS } from "@shared/lib/redemption-backstop-configs";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/evidence";
import { METHODOLOGY_CHANGELOG_REGISTRY } from "@shared/lib/methodology-versions/registry.generated";
import { METHODOLOGY_HISTORY_ARCHIVES } from "@shared/lib/methodology-versions/archives";
import { CHAIN_META } from "@shared/types/chain-identity";
import { ACTIVE_STABLECOINS, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { isChainProfileIndexable } from "../../src/lib/chain-indexing";
import type { StablecoinAiSummary } from "@shared/types/editorial";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { makeCoverageCoin as coin } from "./helpers/coverage-coin";

vi.mock("next/image", () => ({ default: () => null }));

/** Fixed release view for synthetic Markdown examples, independent of daily mirrors. */
const MARKDOWN_FIXTURE_RELEASE: SnapshotReleasePin = {
  snapshotDate: "2026-10-22",
  assessments: { "usdt-tether": { grade: "A", score: 83, bucket: "safe" } },
};

const claimedSummary: StablecoinAiSummary = {
  title: "Summary", text: "Holds a {{grade}} grade.", updatedAt: "2026-09-01",
  claimTokens: [{ token: "grade", placeholder: "{{grade}}", source: "report-card.grade", factsAsOf: "2026-09-01" }],
};
const supplyClaim = { token: "supplyUsd", placeholder: "{{supplyUsd}}", source: "stablecoin.circulating-usd", factsAsOf: "2026-09-01" } as const;

afterEach(() => { vi.restoreAllMocks(); });

function markdownSection(md: string, heading: string): string {
  const s = md.indexOf(heading);
  if (s < 0) return "";
  const off = s + heading.length, next = md.slice(off).search(heading.startsWith("###") ? /\n##{2,3} / : /\n## /);
  return md.slice(s, next < 0 ? undefined : off + next);
}

function expectContractParity(meta: StablecoinMeta) {
  const contracts = meta.contracts ?? [];
  const mdRows = markdownSection(renderStablecoinDetail(meta.id, {}), "## Contracts").split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Chain") && !l.startsWith("| ---"));
  const mdPairs = mdRows.map((row) => { const m = row.match(/^\| ([^|]+) \| `([^`]+)` \|/); expect(m, row).not.toBeNull(); return `${m![1]}|${m![2]}`; });
  expect([mdPairs.sort(), new Set(mdPairs).size]).toEqual([contracts.map((c) => `${c.chain}|${c.address}`).sort(), contracts.length]);
  const html = renderToStaticMarkup(createElement(ContractDeployments, { coinId: meta.id, contracts }));
  const list = html.slice(html.indexOf("<ul"), html.indexOf("</ul>") + 5);
  expect([...list.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map(([, t]) => t).sort()).toEqual(contracts.map((c) => `${CHAIN_META[c.chain]?.name ?? c.chain} ${c.address}`).sort());
}

describe("writeMarkdownRoute", () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = mkdtempSync(join(tmpdir(), "pharos-md-test-")); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });
  it("rejects paths containing traversal segments", () => {
    expect(() => writeMarkdownRoute(tmpDir, { path: "/docs/../etc/", body: "x" })).toThrow(/path traversal/i);
  });
});

describe("stablecoin markdown", () => {
  it("handles lifecycle statuses, launch retention, claims, pinned grades, wrappers, and glossary markup", () => {
    for (const status of ["pre-launch", "quarantined", "delisted"] as const) {
      const f = coin({ id: "inactive-fixture", status });
      if (status !== "pre-launch") f.listingStatusReview = { reason: "Explicit fixture listing reason.", changedAt: "2026-09-01" };
      vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue(f);
      const md = renderStablecoinDetail(f.id, {});
      expect(md).toContain(`**Status:** ${status}`);
      for (const s of ["Live price, supply, peg, liquidity, and flow data are served by the Pharos API", "https://api.pharos.watch/api/stablecoin/", "## Public snapshots"]) expect(md).not.toContain(s);
      if (status === "pre-launch") { expect(md).toContain("not available until launch"); expect(md).not.toContain("## Overview"); expect(md).not.toContain("## Quick answers"); }
      else { expect(md).toContain("Explicit fixture listing reason."); expect(md).toContain("historical reference"); }
    }
    const launched = coin({ id: "launched-fixture", status: "pre-launch" });
    launched.launchPhase = "launched";
    launched.listingStatusReview = { reason: "No admitted price lane yet.", changedAt: "2026-10-20", reviewBy: "2026-12-19" };
    vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue(launched);
    const lMd = renderStablecoinDetail(launched.id, {});
    expect([lMd.includes("has launched, but Pharos has not yet admitted a price and supply source. No admitted price lane yet."), lMd.includes("unavailable, not zero"), lMd.includes("not available until launch"), lMd.includes("## Public snapshots")]).toEqual([true, true, false, false]);

    const milestones = [{ date: "2026-09-01", type: "audit" as const, title: "Audited", description: "Not reviewed by Pharos." }];
    const renderLaunch = (launchDate: string) => { vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue({ ...coin({ id: "launch-fixture" }), launchDate, milestones }); return renderStablecoinDetail("launch-fixture", {}, MARKDOWN_FIXTURE_RELEASE); };
    expect(renderLaunch("2026-10-01")).toContain("**Launched:** Oct 1, 2026\n\n## Launch timeline\n\n- Sep 1, 2026: Audited. Not reviewed by Pharos.");
    expect(renderLaunch("2026-01-01")).not.toMatch(/Launched|Launch timeline/);
    vi.restoreAllMocks();

    for (const kind of ["unrated", "mixed", "supply-only"] as const) {
      const id = "usdt-tether";
      const summary = kind === "unrated" ? claimedSummary : { ...claimedSummary, text: kind === "mixed" ? "Holds a {{grade}} grade and {{supplyUsd}} in circulation." : "{{supplyUsd}} in circulation.", claimTokens: [...(kind === "mixed" ? claimedSummary.claimTokens! : []), supplyClaim] };
      const md = renderStablecoinDetail(id, { [id]: summary }, kind === "unrated" ? { ...MARKDOWN_FIXTURE_RELEASE, assessments: {} } : MARKDOWN_FIXTURE_RELEASE);
      expect(md).toContain("The current Safety Score and live assessment are available on the interactive page.");
      expect(md).not.toMatch(/Holds|in circulation|\{\{/);
    }
    for (const [id, identity] of [["buidl-blackrock", "Tokenized fund — not a stablecoin; not Safety-graded"], ["fpi-frax", "frozen Pharos archive"], ["wusd-worldwide", "## Listing Status"]] as const) {
      const md = renderStablecoinDetail(id, { [id]: claimedSummary }, { ...MARKDOWN_FIXTURE_RELEASE, assessments: { [id]: MARKDOWN_FIXTURE_RELEASE.assessments["usdt-tether"] } });
      expect(md).toContain(identity);
      expect(md).not.toMatch(/Holds|Safety Score A|available on the interactive page|\{\{grade\}\}/);
    }

    const scoreMd = renderStablecoinDetail("usdt-tether", { "usdt-tether": { ...claimedSummary, text: "Its report card scores {{score}}/100.", claimTokens: [{ token: "score", placeholder: "{{score}}", source: "report-card.score", factsAsOf: "2026-09-01" }] } }, MARKDOWN_FIXTURE_RELEASE);
    expect([scoreMd.includes('dateModified: "2026-09-01"'), /Safety Score A \(83\/100\) as of 2026-10-22[^\n]+\n\nIts report card scores 83\/100/.test(scoreMd), markdownSection(scoreMd, "## Regulatory standing").includes("\n\n### Sources\n\n- ["), scoreMd.includes("## Control")]).toEqual([true, true, true, true]);
    expect(renderStablecoinDetail("susde-ethena", undefined, { ...MARKDOWN_FIXTURE_RELEASE, assessments: { "susde-ethena": { grade: "C-", score: 53, bucket: "neutral" }, "usde-ethena": { grade: "C", score: 58, bucket: "neutral" } } } as const)).toMatch(/Safety Score C- \(53\/100\)[\s\S]*sUSDe cannot rate above USDe/);

    const frozen = coin({ id: "frozen-snapshot-fixture", status: "frozen" });
    vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue(frozen);
    const fMd = renderStablecoinDetail(frozen.id, {});
    expect([fMd.includes("frozen Pharos archive"), fMd.includes("## Public snapshots"), fMd.includes("Live price, supply, peg, liquidity, and flow data are served by the Pharos API"), fMd.includes("currently monitored"), fMd.includes("https://api.pharos.watch/api/stablecoin/")]).toEqual([true, true, false, false, false]);
    vi.restoreAllMocks();

    const gMd = renderStablecoinDetail("xsgd-straitsx", { "xsgd-straitsx": { title: "Summary", text: "Holders use {{term:redemption}}redemption{{/term}} at par.", updatedAt: "2026-09-01" } });
    expect([gMd.includes("Holders use redemption at par."), gMd.includes("{{")]).toEqual([true, false]);
  });

  it("verifies Sources/FAQ/contract parity, deduplication, assurance labels, redemption expiry, and snapshots", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const id of ["usdt-tether", "usdc-circle"] as const) {
        vi.setSystemTime(new Date(`${REDEMPTION_BACKSTOP_CONFIGS[id].reviewedAt}T12:00:00Z`));
        const tracked = TRACKED_META_BY_ID.get(id)!, md = renderStablecoinDetail(id, {});
        const srcStart = md.indexOf("\n## Sources\n");
        expect(md.indexOf("## Quick answers")).toBeLessThan(srcStart);
        expect(srcStart).toBeLessThan(md.indexOf("## Contracts"));
        expectContractParity(tracked);
        const resSrc = markdownSection(md, "### Reserve sources");
        const links = [...(tracked.reserveReview?.sources ?? []), ...(tracked.proofOfReserves?.latestReport?.sources ?? []), { url: tracked.proofOfReserves!.url, label: "Reserve source" }];
        for (const { url, label } of links.filter((l, i) => links.findIndex(({ url: u }) => u === l.url) === i)) { expect(resSrc.split(`(<${url}>)`).length - 1).toBe(1); expect(resSrc).toContain(label); }
        const redSrc = markdownSection(md, "### Redemption sources"), docs = getCurrentRedemptionConfig(id)?.docs ?? [];
        expect(docs.length).toBeGreaterThan(0);
        for (const d of docs) expect(redSrc).toContain(d.url);
        for (const item of buildStablecoinFaqItems(tracked)) expect(md).toContain(absolutizeMarkdownLinks(item.answer));
      }
      const reviewed = Date.parse(`${REDEMPTION_BACKSTOP_CONFIGS["usdt-tether"].reviewedAt}T00:00:00Z`);
      vi.setSystemTime(reviewed);
      const cur = renderStablecoinDetail("usdt-tether", {});
      expect([cur.includes("### Redemption sources"), cur.includes("### How do you redeem USDT?")]).toEqual([true, true]);
      vi.setSystemTime(reviewed + (V9_REVIEW_EVIDENCE_MAX_AGE_SEC + 1) * 1_000);
      const exp = renderStablecoinDetail("usdt-tether", {});
      expect([exp.includes("### Redemption sources"), exp.includes("How do you redeem USDT?"), exp.includes("### Reserve sources"), exp.includes("https://api.pharos.watch/api/stablecoin/")]).toEqual([false, false, true, false]);
    } finally { vi.useRealTimers(); }

    const cp = coin({ id: "contract-parity-fixture" });
    cp.contracts = [{ chain: "base", address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", decimals: 18 }, { chain: "base", address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", decimals: 6 }, { chain: "kava", address: "factory/inj1abc:denom/inj1def", decimals: null, kind: "native-denom" }] as NonNullable<StablecoinMeta["contracts"]>;
    vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue(cp);
    expectContractParity(cp);

    const sf = coin({ id: "sources-fixture" });
    vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue(sf);
    const noSrc = renderStablecoinDetail(sf.id, {});
    expect([noSrc.includes("## Sources"), noSrc.includes("### Reserve sources")]).toEqual([false, false]);
    sf.reserveReview = { sources: [{ label: "Reserve review [draft]", url: "https://example.com/report#page-2" }, { label: "Repeated reserve review", url: "https://example.com/report#page-2" }, { label: "Back\\slash (parentheses) [brackets]\nnewline", url: "https://example.com/report?x=1&y=<2>" }] } as unknown as NonNullable<StablecoinMeta["reserveReview"]>;
    sf.contracts = [{ chain: "ethereum", address: "0xfixture", decimals: 6 }];
    const sMd = renderStablecoinDetail(sf.id, {}), sources = markdownSection(sMd, "## Sources");
    expect([sources.includes("- [Reserve review \\[draft\\]](<https://example.com/report#page-2>)"), sources.includes("Repeated reserve review"), sources.match(/https:\/\/example\.com\/report#page-2/g)?.length, sources.includes("- [Back\\\\slash (parentheses) \\[brackets\\] newline](<https://example.com/report?x=1&y=%3C2%3E>)"), sources.includes("### Redemption sources"), sMd.indexOf("## Sources") < sMd.indexOf("## Contracts")]).toEqual([true, false, 1, true, false, true]);

    for (const [method, label] of [["examination", "Examination"], ["audit", "Audit"], ["unknown", "Independent Report"], [null, "Independent Report"]] as const) {
      const af = coin({ id: `assurance-${method ?? "absent"}` });
      af.proofOfReserves = { type: "independent-audit", url: "https://example.com/reserves", provider: "Example Auditor", ...(method ? { latestReport: { periodEnd: "2026-08-31", publishedAt: "2026-09-05", assuranceMethod: method, scope: "assets-and-liabilities", liabilityReconciliation: "full", reviewer: "test", confidence: "verified", sources: [{ label: "Report", url: "https://example.com/report" }] } } : {}) } as StablecoinMeta["proofOfReserves"];
      vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue(af);
      const md = renderStablecoinDetail(af.id, {}, MARKDOWN_FIXTURE_RELEASE), ans = buildStablecoinFaqItems(af, MARKDOWN_FIXTURE_RELEASE)[2].answer;
      if (method) expect(ans).toContain("latest period ending Aug 31, 2026");
      expect([ans.includes(MARKDOWN_FIXTURE_RELEASE.snapshotDate), ans.includes(`Reserve evidence: ${label} by Example Auditor`), md.includes(ans), md.includes("Independent Audit")]).toEqual([false, true, true, false]);
    }
    vi.restoreAllMocks();

    expect(renderStablecoinDetail("btd-alpen")).toMatch(/AI summary .*facts as of .*#editorial-ai-policy/);
    const actual = await vi.importActual<typeof import("../../src/lib/datasets/public-dataset-current")>("../../src/lib/datasets/public-dataset-current");
    const md = renderStablecoinDetail("usdt-tether", {}), redirs = readFileSync(new URL("../../public/_redirects", import.meta.url), "utf8");
    expect([md.includes('canonical: "https://pharos.watch/stablecoin/usdt-tether/"'), md.includes("https://api.pharos.watch/api/stablecoin/")]).toEqual([true, false]);
    for (const topic of ["top-stablecoins", "scores-latest", "depeg-history"]) {
      const dated = `/datasets/${topic}/${actual.PUBLIC_DATASET_CURRENT_DATE}.json`;
      expect([md.includes(`https://pharos.watch${dated}`), existsSync(new URL(`../../public${dated}`, import.meta.url)), redirs.includes(`/datasets/${topic}/latest.json ${dated} 200`)]).toEqual([true, true, true]);
    }
  });

  it("emits valid URN front matter, zero root-relative links, depeg/chain/scenario twins, and unique stablecoin routes", () => {
    const validate = vi.spyOn(editorial, "validateMethodologyVersion");
    const allRoutes = [...iterateAllMarkdownRoutes()], byPath = new Map(allRoutes.map((r) => [r.path, r.body]));
    expect(validate.mock.calls.map(([lane]) => lane.changelogPath)).toEqual(
      METHODOLOGY_CHANGELOG_REGISTRY.map((lane) => lane.publicPath),
    );
    expect(byPath.size).toBe(allRoutes.length);
    for (const { path, body } of allRoutes) {
      expect(isNegotiableMarkdownRoute(path), path).toBe(true);
      const fmEnd = body.indexOf("\n---\n", 3);
      expect(fmEnd, path).toBeGreaterThan(0);
      const urn = /^urn: "([^"\n]+)"$/m.exec(body.slice(4, fmEnd))?.[1];
      expect(urn && parsePharosUrn(urn), `${path} urn=${urn}`).not.toBeNull();
      let inFence = false;
      for (const line of body.split("\n")) {
        if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
        if (!inFence) expect(line, `${path}: ${line}`).not.toMatch(/\]\((<?)\/(?!\/)/);
      }
    }
    for (const exact of [...EXACT_EXPORTED_MARKDOWN_ROUTES, "/freezewatch/usdt/", "/freezewatch/usdc/", "/freezewatch/paxg/", "/depeg/archive/"])
      expect([byPath.has(exact), isExportedMarkdownFamilyRoute(exact)], exact).toEqual([true, true]);
    const depegRoutes = allRoutes.filter((r) => r.path.startsWith("/depeg/") && r.path !== "/depeg/archive/");
    expect(depegRoutes).toHaveLength(STATIC_DEPEG_EVENT_ENTRIES.length);
    for (const ev of STATIC_DEPEG_EVENT_ENTRIES) expect(byPath.get(`/depeg/${ev.slug}/`)!.includes('robots: "noindex, follow"'), ev.slug).toBe(NOINDEX_DEPEG_EVENT_SLUGS.has(ev.slug));
    for (const b of ["/", "/api/key-pickup/", "/pharoswatchbot/app/", "/freezewatch/", "/depeg/", "/digest/", "/liquidity/"])
      expect([isNegotiableMarkdownRoute(b), isExportedMarkdownFamilyRoute(b), getCanonicalPathForMarkdownAsset(`${b}index.md`)], b).toEqual([false, false, null]);
    expect(renderLlmsTxt()).toContain(MARKDOWN_ROUTE_PREFIXES.join("`, `"));

    const families = [...iterateExportedFamilyRoutes()];
    const md = new Map(families.map((r) => [r.path, r.body]));
    for (const [path, body] of md) { expect(isExportedMarkdownFamilyRoute(path)).toBe(true); expect(body).toMatch(`canonical: "https://pharos.watch${path}"\ndescription: "`); }
    const funds = (p: string, h: string) => [...markdownSection(md.get(p)!, h).matchAll(/stablecoin\/([^/]+)/g)].filter(([, id]) => isTokenizedFundId(id));
    for (const id of Object.keys(CHAIN_META)) { const p = `/chains/${id}/`; if (md.has(p)) expect([funds(p, "## Tracked stablecoins"), md.get(p)!.includes("robots:")]).toEqual([[], !isChainProfileIndexable(id)]); }
    const scroll = md.get("/chains/scroll/")!;
    expect(scroll).toContain("Scroll public network transition");
    expect(scroll).toContain("before January 1, 2027");
    expect(scroll).toContain("January 6, 2027 at 07:00 UTC");
    expect(scroll).toContain("https://www.ankr.com/docs/changelog/scroll-end-of-support/");
    expect(md.get("/chains/ethereum/")).not.toContain("Scroll public network transition");
    const quill = renderStablecoinDetail("usdq-quill");
    expect(quill).toContain("Scroll public network transition");
    expect(quill).toContain("access afterward is unverified");
    expect(quill).toContain("https://gov.scroll.io/proposals/");

    const hkd = md.get("/stablecoins/hkd/")!;
    expect(markdownSection(hkd, "## Launched (awaiting tracking)")).toContain("hkdap-anchorpoint");
    expect(markdownSection(hkd, "## Announced projects (2)")).toContain("hkdr-rd-technologies");
    expect(hkd).not.toContain("is pre-launch");
    for (const { archetype, sources, lastChecked } of Object.values(ARCHETYPE_CONTENT)) {
      const body = md.get(`/learn/mechanisms/${archetype}/`)!;
      for (const s of ["TokenBrice", "#editorial-ai-policy", `Sources checked ${lastChecked}`, ...sources.map(x => x.href)]) expect(body).toContain(s);
    }
    expect(funds("/learn/mechanisms/tbill/", "## Representative stablecoins")).toEqual([]);
    expect(md.get("/compliance/mica/")).toMatch(/and \d+ tokenized funds \(not stablecoins\) are out/);

    const scen = families.find((r) => /^\/learn\/scenarios\/.+\//.test(r.path))!;
    expect(scen.body).toMatch(/^---\ntitle: "How Could .+ Break\?[^]+## Sources[^]+#how-it-breaks/);
    expect([scen.body.includes(`${scen.path.split("/")[3]}/#how-it-breaks`), scen.body.includes("robots:"), renderWithdrawnFailureScenarioMarkdown(coin({ id: "x" })).includes('robots: "noindex, follow"')]).toEqual([true, false, true]);
    const rows = families.filter((r) => r.path.startsWith("/learn/scenarios/")).flatMap((r) => ["## Who could stop it?", "## Who holds the loss?"].flatMap((h) => markdownSection(r.body, h).split("\n").filter((l) => l.startsWith("- "))));
    expect([rows.length > 0, rows.filter((l) => !/\bevidence: (?:Verified onchain|Documented|Inferred|Unverified)\): /.test(l))]).toEqual([true, []]);

    const fixtures = new Map(["first-fixture", "second-fixture"].map((id) => [id, coin({ id, name: id })]));
    vi.spyOn(TRACKED_META_BY_ID, "entries").mockImplementation(() => fixtures.entries());
    vi.spyOn(TRACKED_META_BY_ID, "get").mockImplementation((id) => fixtures.get(id));
    const routes = [...iterateStablecoinRoutes()];
    expect(routes.map((r) => r.path)).toEqual(["/stablecoin/first-fixture/", "/stablecoin/second-fixture/"]);
    for (const r of routes) expect(r.body).toContain(`canonical: "https://pharos.watch${r.path}"`);
  });
});

describe("fixed Markdown examples, llms.txt, and partitioned history", () => {
  const expected = (name: string) => readFileSync(new URL(`./fixtures/markdown/${name}.md`, import.meta.url), "utf8");

  it("pins changelog, synthetic profile, and isolated methodology fixture bytes", async () => {
    expect(renderChangelogIndex([{ dateRange: { from: "2026-01-05", to: "2026-01-11" }, headline: "A fixed release.", summary: [{ label: "Exports", description: "Markdown examples.", tag: "feature" }], stats: { totalCommits: 1 }, commits: [{ hash: "abcdef0", message: "Add exports" }] }], "/changelog/2026-01/")).toBe(expected("changelog-index"));
    const fix = coin({ id: "fixture-dollar", name: "Fixture Dollar", symbol: "FIX", contracts: [{ chain: "ethereum", address: "0xfixture", decimals: 6 }] });
    vi.spyOn(TRACKED_META_BY_ID, "get").mockReturnValue(fix);
    expect(renderStablecoinDetail(fix.id, { [fix.id]: claimedSummary }, { ...MARKDOWN_FIXTURE_RELEASE, assessments: { [fix.id]: MARKDOWN_FIXTURE_RELEASE.assessments["usdt-tether"] } })).toBe(expected("stablecoin-usdt-tether"));
    vi.resetModules();
    vi.doMock("../../src/lib/methodology-content", () => ({ METHODOLOGY_INDEX_SECTION_CONTENT: [{ markdown: "## Example\n\nFixed methodology.\n" }, { markdown: "## Scope\n\nFixed scope.\n" }] }));
    vi.doMock("../../src/lib/definitions", () => ({ getListedDefinitions: () => [{ term: "Example", text: "A fixed definition." }, { term: "Scope", text: "A fixed boundary." }] }));
    try { expect((await import("../lib/methodology-to-markdown")).buildMethodologyIndexMarkdown()).toBe(expected("methodology-index")); }
    finally { vi.doUnmock("../../src/lib/methodology-content"); vi.doUnmock("../../src/lib/definitions"); vi.resetModules(); }
  });

  it("verifies public llms.txt scope, tokenized-fund split, methodology index, and history archives", () => {
    const llms = readFileSync(new URL("../../public/llms.txt", import.meta.url), "utf8");
    for (const s of [
      `Unified methodology changelog across ${METHODOLOGY_CHANGELOG_REGISTRY.length} datasets.`,
      "- [Compliance](https://pharos.watch/compliance/): MiCA and GENIUS Act status, applicability, pathway and disclosure evidence from reviewed records.",
      "- [Safety Scores dataset (JSON)](https://pharos.watch/datasets/scores-latest/latest.json): Dated release snapshot of grades and score fields; source dates and scope are recorded in the file.",
      "- [Depeg history dataset (JSON)](https://pharos.watch/datasets/depeg-history/latest.json): Retrospective depeg-event snapshot with source dates and historical coverage; current depegs are shown on the Depeg Tracker.",
    ]) expect(llms).toContain(s);
    const rendered = renderLlmsTxt();
    expect(rendered.indexOf("https://pharos.watch/datasets/")).toBeGreaterThan(0);
    expect(rendered.indexOf("https://pharos.watch/datasets/")).toBeLessThan(rendered.indexOf("## Methodology"));
    expect(rendered.indexOf("Accept: text/markdown")).toBeGreaterThan(0);
    expect(rendered.indexOf("Accept: text/markdown")).toBeLessThan(rendered.indexOf("## Core Data"));
    expect(rendered).toContain(`> Pharos tracks ${ACTIVE_STABLECOINS.filter((c) => !isTokenizedFundId(c.id)).length} active stablecoins and ${ACTIVE_STABLECOINS.filter((c) => isTokenizedFundId(c.id)).length} tokenized funds`);
    const scIdx = markdownSection(rendered, "## Stablecoins Index"), fIdx = markdownSection(rendered, "## Tokenized Funds Index");
    const buidlDesc = fIdx.split("\n").find((l) => l.includes("/stablecoin/buidl-blackrock/"))?.split("): ")[1] ?? "";
    expect([
      scIdx.includes("https://pharos.watch/stablecoin/usdc-circle/"),
      scIdx.includes("/stablecoin/buidl-blackrock/"),
      fIdx.includes("https://pharos.watch/stablecoin/buidl-blackrock/"),
      buidlDesc.includes("tokenized fund"),
      buidlDesc.includes("Not graded on Safety Score."),
      /\bstablecoin\b/i.test(buidlDesc),
    ]).toEqual([true, false, true, true, true, false]);

    const md = buildMethodologyIndexMarkdown();
    expect(md).toMatch(/^---\ntitle: "Methodology:/); expect(md).toContain('canonical: "https://pharos.watch/methodology/"');
    for (const s of METHODOLOGY_INDEX_SECTION_CONTENT) expect(md).toContain(absolutizeMarkdownLinks(s.markdown.trimEnd()));
    for (const d of getListedDefinitions()) expect(md).toContain(`- **${d.term}**: ${d.text}`);

    const chMd = renderChangelogIndex(), oldest = changelogs.at(-1)!, arch = CHANGELOG_MONTH_ARCHIVES.at(-1)!;
    for (const a of CHANGELOG_MONTH_ARCHIVES) expect(chMd).toContain(`https://pharos.watch${a.path}`);
    for (const e of RECENT_CHANGELOGS) expect(chMd).toContain(e.summary[0].description);
    expect(chMd).not.toContain(oldest.summary[0].description);
    const archBody = renderChangelogIndex(arch.entries, arch.path);
    expect([archBody.includes(`canonical: "https://pharos.watch${arch.path}"`), archBody.includes(oldest.summary[0].description)]).toEqual([true, true]);

    for (const a of METHODOLOGY_HISTORY_ARCHIVES) {
      const m = buildMethodologyChangelogMarkdown(a.changelog.markdownKey, a.archive);
      expect(m).toContain(`canonical: "https://pharos.watch${a.path}"`);
      for (const e of a.entries) { expect(m).toContain(e.summary); expect(m).toContain(e.title); for (const i of e.impact) expect(m).toContain(i); for (const c of e.commits) expect(m).toContain(c); }
    }
    expect(() => buildMethodologyChangelogMarkdown("scoring", "v999")).toThrow("Unknown methodology archive");
  });

  it("keeps standalone methodology Markdown rendering decoupled from catalog bootstrap outputs", () => {
    const helperSource = readFileSync(new URL("../lib/markdown-format-helpers.ts", import.meta.url), "utf8");
    const rendererSource = readFileSync(new URL("../lib/methodology-to-markdown.ts", import.meta.url), "utf8");
    expect(helperSource).not.toContain("stablecoin-detail-json-ld");
    expect(helperSource).not.toContain("coins.generated");
    expect(rendererSource).not.toContain("stablecoin-detail-json-ld");
    expect(rendererSource).not.toContain("coins.generated");
    expect(buildMethodologyIndexMarkdown()).toContain('urn: "urn:pharos:page:methodology"');
  });
});
