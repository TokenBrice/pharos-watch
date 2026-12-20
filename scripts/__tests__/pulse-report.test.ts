import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { aggregatePulseSupply, pulseDailySupply, summarizeNonUsdShare } from "../maintenance/pulse-report/fetch-pulse-data.mjs";
import { allowlistedRichText, auditPulseContent, validateEditorialContent } from "../maintenance/pulse-report/rich-text.mjs";

const SCRIPTS = "scripts/maintenance/pulse-report";
const coin = (id: string, cur: Record<string, number>, prev = cur, grp = id) => ({
  id, symbol: id, pegType: "peggedUSD", pegMechanism: grp, circulating: cur, circulatingPrevMonth: prev, price: 1,
});
const coins = [
  coin("empty", {}), coin("negative", { usd: 100, eur: -1 }), coin("overflow", { usd: Number.MAX_VALUE, eur: Number.MAX_VALUE }),
  coin("zero", { usd: 0 }), coin("complete", { usd: 120 }, { usd: 100 }), coin("paired", { usd: 30 }, { usd: 20 }, "partial"),
  coin("cur", { usd: 70 }, {}, "partial"), coin("base", {}, { usd: 90 }, "partial"), coin("123", { usd: 999 }, { usd: 999 }, "partial"),
];
const cov = (c: string) => ({ currentCoverage: c, previousCoverage: c, comparableCoverage: c });
const nil = { comparableCurrentUsd: null, comparablePreviousUsd: null, comparableCoverage: "none", deltaUsd: null, deltaPct: null };
const BAD = '<img src="https://x.test/x" onerror="alert(1)">';
const pulse = ({
  tldr = "B", watch = "W", body = "B", why = "R", launch = "I", methodology = "M",
  sources = [{ label: "S", url: "https://x.test" }],
} = {}) => ({
  title: "P", subtitle: "S", window: "W", footer: "F", period: { start: "2026-10-01", end: "2026-10-02" },
  kpis: [{ label: "L", value: "$1", delta: "0", tone: "flat" }], tldr: [tldr], watch: [watch], chartAnnotations: [],
  sections: [
    { id: "movers", title: "M", rows: [{ asset: "U", delta: "0", pct: "0%", why, tone: "flat" }] },
    ...["launches", "stress", "market"].map(id => ({ id, title: id, items: [id === "launches" ? launch : "I"] })),
  ],
  annex: { title: "E", methodology, blocks: [{ tag: "T", heading: "H", body, sources }] },
});

async function withDir(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), "p-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function cliFail(dir: string, content: object, msg: string) {
  writeFileSync(join(dir, "content.json"), JSON.stringify(content));
  const result = spawnSync(process.execPath, ["--import", "tsx", `${SCRIPTS}/build-pulse-pdf.mjs`, "--dir", dir, "--partner", "P"], {
    encoding: "utf8",
  });
  expect(result.status).toBeGreaterThan(0);
  expect(result.stderr).toContain(msg);
  expect(existsSync(join(dir, "out/report.html"))).toBe(false);
}

const covered = { complete: true, observedCount: 1, unavailableCount: 0 };
describe("Pulse supply", () => {
  it("withholds unverified daily revisions from both headline and chart", () => {
    const daily = { digestType: "daily", generatedAt: 1, totalMcapUsd: 100, supplyCoverage: covered };
    for (const supplyCoverage of [undefined, { complete: false, observedCount: 1 }, { complete: true, observedCount: 0 }]) {
      expect(pulseDailySupply([{ ...daily, generatedAt: 2, supplyCoverage }, daily])).toMatchObject({
        series: [], withheld: [{ generatedAt: 2 }],
      });
    }
  });
  it("aggregates supply, coverage, and non-USD withholding", () => {
    const g = aggregatePulseSupply(coins, "pegMechanism");
    for (const k of ["empty", "negative", "overflow"]) expect(g[k]).toMatchObject({ currentUsd: null, previousUsd: null, currentCoins: 0, previousCoins: 0, comparableCoins: 0, ...cov("none"), ...nil });
    expect(g.zero).toMatchObject({ currentUsd: 0, previousUsd: 0, currentCoins: 1, ...cov("complete"), deltaUsd: 0, deltaPct: null });
    expect(g.partial).toMatchObject({ currentUsd: 100, previousUsd: 110, totalCoins: 3, currentCoins: 2, previousCoins: 2, comparableCoins: 1, ...cov("partial"), comparableCurrentUsd: 30, comparablePreviousUsd: 20, deltaUsd: 10, deltaPct: 50 });
    expect(g.complete).toMatchObject({ currentUsd: 120, previousUsd: 100, totalCoins: 1, ...cov("complete"), deltaUsd: 20 });
    expect(aggregatePulseSupply([coins[6], coins[7]], "pegMechanism").partial).toMatchObject({ currentUsd: 70, previousUsd: 90, ...nil });

    const r = ["2026-10-31", "2026-11-25", "2026-11-30", "2026-12-25"].map((d, i) => ({ date: Date.parse(d) / 1e3, commodityShare: 1.8, fiatNonUsdShare: i ? 0.6 : 1.39 }));
    expect(summarizeNonUsdShare(r, r[0].date, r[2].date)).toMatchObject({ start: r[0], end: r[2], withheld: "crosses Listing policy v2 (2026-11-25)" });
    expect(summarizeNonUsdShare(r, r[1].date, r[3].date)).toMatchObject({ start: r[1], end: r[3], withheld: null });
  });

  it("writes offline market, mover, mint, and brief artifacts", () => withDir(dir => {
    const now = Math.floor(Date.now() / 1e3);
    const fx = {
      "/api/stablecoins": { peggedAssets: [...coins, coin("usdt-tether", { usd: -1 }), coin("usdc-circle", { usd: 0 }), coin("rwausdi-multipli", { usd: 250 }, { usd: 200 }, "fiat"), coin("susde-ethena", { usd: 6e8 }, { usd: 5e8 }, "crypto")] },
      "/api/chains": { chains: [{ name: "F", totalUsd: 0, change30d: 0, change30dPct: 0 }] },
      "/api/digest-archive": { digests: [now - 2678400, now - 60].map(generatedAt => ({ digestType: "daily", generatedAt, totalMcapUsd: 1e9, supplyCoverage: covered })) },
      "/api/stability-index?detail=true": { history: [{ date: now - 60, score: 90, band: "STABLE" }] },
      "/api/peg-summary": { coins: [], summary: { coinsAtPeg: 0, totalTracked: coins.length } },
      "/api/blacklist-summary": { stats: { count7d: 0 } },
      "/api/non-usd-share?days=60": [{ date: now - 60, commodityShare: 0, fiatNonUsdShare: 0 }],
    };
    const preload = join(dir, "o.mjs");
    const rd = (f: string) => readFileSync(join(dir, "data", f), "utf8");
    const has = (t: string, xs: string[]) => xs.forEach(s => expect(t).toContain(s));
    writeFileSync(preload, `import t from'node:timers/promises';import{syncBuiltinESMExports as s}from'node:module';t.setTimeout=async()=>{};s();const f=${JSON.stringify(fx)},j=Response.json,ev=(flowType,a)=>({direction:'mint',flowType,amount:a,amountUsd:a,timestamp:${now - 60},chainId:'eth',counterparty:'x',txHash:'0x1'});globalThis.fetch=async i=>{const u=new URL(i),k=u.pathname+u.search;if(u.host!=='api.pharos.watch')throw Error(u.host);if(k in f)return j(f[k]);if(u.pathname.endsWith('events'))return j({events:u.search.includes('susde-ethena')?[ev('atomic_roundtrip',8e7),ev('bridge_transfer',5e7)]:[]});throw Error(k);};`);
    execFileSync(process.execPath, ["--import", "tsx", "--import", pathToFileURL(preload).href, `${SCRIPTS}/fetch-pulse-data.mjs`, "--out", dir], {
      env: { ...process.env, PHAROS_API_KEY: "test" }, stdio: "pipe",
    });
    expect(JSON.parse(rd("market.json"))).toMatchObject({
      current: { totalMcapUsd: 1e9 },
      byPegMechanism: { empty: { currentUsd: null }, zero: { currentUsd: 0 }, partial: { currentUsd: 100, currentCoverage: "partial", currentCoins: 2, totalCoins: 3, deltaUsd: 10 } },
      byPegType: { peggedUSD: { currentCoverage: "partial", previousCoverage: "partial" } },
      shares: { "usdt-tether": { supplyUsd: null }, "usdc-circle": { supplyUsd: 0 } },
    });
    has(rd("brief.md"), [
      "empty: unavailable now; current coverage 0/1 (none)", "zero: $0.00M now; current coverage 1/1 (complete)",
      "partial: $0.00M now; current coverage 2/3 (partial)", "comparable coverage 1/3 (partial)", "- peg peggedUSD:",
      "- susde-ethena (susde-ethena) [stablecoin-variant]:", "FLAGGED single mint [bridge_transfer]:", "Excluded from single-event flags: 1 atomic_roundtrip event(s)",
    ]);
    expect(rd("movers-30d.csv")).not.toContain("rwausdi-multipli");
    has(rd("movers-excluded.csv"), [
      "negative,negative,peggedUSD,negative,,,,,,absent-current;absent-baseline",
      "zero,zero,peggedUSD,zero,0,0,0,,,zero-baseline",
      "rwausdi-multipli,rwausdi-multipli,peggedUSD,fiat,250,200,50,25,excluded,excluded",
    ]);
    expect(JSON.parse(rd("large-mints.json")).find((e: { id: string }) => e.id === "susde-ethena").events.map((e: { flowType: string; flagged: boolean }) => [e.flowType, e.flagged])).toEqual([["atomic_roundtrip", false], ["bridge_transfer", true]]);
  }));
});

describe("Pulse rich text & preflight", () => {
  it("enforces rich-text allowlist", () => {
    for (const s of [
      '<script>alert(1)</script>', BAD, '<svg><a href="https://x.test">x</a></svg>', '<style>body{display:none}</style>',
      '<b onclick="alert(1)">x</b>', '<a href="javascript:alert(1)">x</a>', '<a href="java&#x73;cript:alert(1)">x</a>',
      '<a href="https://x.test" style="color:red">x</a>', '<iframe src="https://x.test"></iframe>', '<a href="//x.test">x</a>',
    ]) expect(() => allowlistedRichText(s, "c")).toThrow("content.json: c");
    expect(allowlistedRichText('&lt;script&gt;alert(1)&lt;/script&gt;', "c")).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');

    const fields = {
      tldr: "tldr[0]",
      watch: "watch[0]",
      why: "sections.movers.rows[0].why",
      launch: "sections.launches.items[0]",
      body: "annex.blocks[0].body",
      methodology: "annex.methodology",
    };
    for (const [field, path] of Object.entries(fields)) {
      expect(() => validateEditorialContent(pulse({ [field]: BAD })))
        .toThrow(`content.json: ${path} contains unsupported rich-text markup`);
    }
  });

  it("audits style, provenance, and CLI rejection", () => withDir(async dir => {
    expect(await auditPulseContent(pulse({ tldr: "USD fell $15B beside ETH −25%; Ethereum −\u2060$5B." }))).toMatchObject({ hard: [], advisory: [], provenanceChecked: false });
    cliFail(dir, pulse({ body: BAD }), "unsupported rich-text markup");

    for (const d of ["research", "data"]) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, "research/a.md"), "https://v.test/r");
    writeFileSync(join(dir, "data/large-mints.json"), '[{"explorerTxUrl":"https://etherscan.io/tx/0x1"}]');
    writeFileSync(join(dir, "data/digest-archive.json"), JSON.stringify({
      digests: [{ digestType: "daily", generatedAt: Date.parse("2026-10-02") / 1000, totalMcapUsd: 1e9 }],
    }));
    cliFail(dir, pulse(), "complete supply coverage on 2026-10-02");
    const dirty = pulse({
      tldr: "Supply fell — peg held.",
      watch: "Supply fell − peg held; testament to demand.",
      body: "Supply fell −\u2060$5B on ETH; USDC added +$1M.",
      sources: [
        { label: "A", url: "https://v.test/r" }, { label: "B", url: "https://etherscan.io/tx/0x1" }, { label: "C", url: "https://m.test/x" },
      ],
    });
    const a = await auditPulseContent(dirty, { workDir: dir });
    const ids = (xs: { ruleId: string }[]) => xs.map(f => f.ruleId);
    expect(ids(a.hard)).toEqual(["no-clause-dash", "no-minus-as-dash", "no-stale-phrase"]);
    expect(ids(a.advisory)).toEqual(["pulse-double-sign", "pulse-double-sign", "pulse-eth-chain-shorthand"]);
    expect(a.unverifiedUrls).toEqual([{ field: "annex.blocks[0].sources[2].url", url: "https://m.test/x" }]);
    cliFail(dir, dirty, "Editorial style violation(s)");
  }));
});
