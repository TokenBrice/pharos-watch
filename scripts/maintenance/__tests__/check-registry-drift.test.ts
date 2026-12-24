import { describe, expect, it } from "vitest";
import {
  checkLinks, compareDeployments, compareSupply, compareYieldSources, driftStatus, findUntrackedSupply, parseDriftFindings, probeLink,
  readPublishedCoins, renderDriftReport, runSection, type RegistryCoin,
} from "../check-registry-drift";

const NOW = Date.parse("2026-12-24");
const keys = (result: { findings: { key: string }[] }) => result.findings.map((finding) => finding.key);
const coin = (id: string, extra: Partial<RegistryCoin> = {}): RegistryCoin => ({ id, symbol: id.toUpperCase(), geckoId: id, ...extra });
const published = (rows: object[], status = "fresh") => readPublishedCoins({ _meta: { status },
  peggedAssets: rows.map((row) => ({ circulating: { peggedUSD: 0 }, supplySource: "onchain-total-supply", ...row })) });

describe("registry drift", () => {
  it("finds missing contracts and unifies XRPL, Stellar and XDC spellings", () => {
    const eth = "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c";
    const contracts = [["ethereum", eth.toLowerCase()], ["xdc", "0xfa2958cb79b0491cc627c1557f441ef849ca8eb1"],
      ["stellar", "USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"], ["xrpl", "EURQ.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs"]]
      .map(([chain, address]) => ({ chain, address }));
    const result = compareDeployments([coin("eurc", { contracts }), coin("onyc"), coin("gone", { status: "delisted" })], [
      { id: "eurc", platforms: { ethereum: eth, ink: "0x7956db5b0e49d12cf9f1216bbb8f60e2d719a63f", "xdc-network": "xdcfa2958cb79b0491cc627c1557f441ef849ca8eb1",
        stellar: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75", xrp: "4555525100000000000000000000000000000000.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs" } },
      { id: "onyc", platforms: { ethereum: "0xad6cbfc79da040713bffb939f16927c15badc837" } }, { id: "gone", platforms: { ethereum: eth } },
    ], [["ethereum", 1], ["ink", 57073], ["xdc-network", 50], ["xrp", null, "XRP Ledger"], ["stellar", null]]
      .map(([id, chain_identifier, name = id]) => ({ id, chain_identifier, name })));
    expect(keys(result)).toEqual(["eurc:ink", "onyc:ethereum"]);
  });

  it("compares current on-chain supply and never reads CoinGecko's zero as a supply", () => {
    const rows = published([{ id: "yousd", circulatingNative: 14_819_395 }, { id: "near", circulatingNative: 100 }, { id: "none", circulatingNative: 100 },
      { id: "listed", circulatingNative: 100, supplySource: "coingecko-fallback" }, { id: "held", circulatingNative: 100, supplyRestored: true }]);
    const result = compareSupply(["yousd", "near", "none", "listed", "held"].map((id) => coin(id)), rows, [
      { id: "yousd", circulating_supply: 0, total_supply: 3_045_546 }, { id: "near", circulating_supply: 109 }, { id: "none", circulating_supply: 0 },
      { id: "listed", circulating_supply: 1 }, { id: "held", circulating_supply: 1 }]);
    expect([result.compared, keys(result)]).toEqual([2, ["yousd"]]);
    expect(() => published([], "stale")).toThrow("published-list-stale");
  });

  it("flags the old sGHO source size and clears it only on a fresh holder comparison", () => {
    const supply = published([{ id: "sgho", circulating: { peggedUSD: 204e6 } }]);
    const check = (sourceTvlUsd: number, sourceRole = "canonical-holder", status = "fresh", yieldBearing = true) => {
      const result = compareYieldSources([coin("sgho", { flags: { yieldBearing } })], { _meta: { status },
        rankings: [{ id: "sgho", sourceTvlUsd, sourceRole, yieldType: "nav-appreciation", dataSource: "onchain" }] }, supply);
      return [...keys(result), result.unread!("sgho")];
    };
    // The last source is a separate deposit: its size is not the coin's supply.
    expect([check(7_769_125), check(203_652_244), check(7_769_125, "degraded-canonical"), check(7_769_125, undefined, undefined, false)])
      .toEqual([["sgho", false], [false], [true], [true]]);
    expect(() => check(1, undefined, "stale")).toThrow("yield-rankings-stale");
  });

  it("reports only large DefiLlama tokens outside the registry and the cemetery", () => {
    const row = (id: string, usd: number, extra = {}) => ({ id, name: id, symbol: id, circulating: { peggedUSD: usd }, ...extra });
    const result = findUntrackedSupply([coin("usdt", { llamaId: "1" }), coin("declined", { status: "delisted" })], [{ name: "dead", symbol: "dead" }],
      { peggedAssets: [row("1", 9e9), row("2", 6e6, { gecko_id: "declined" }), row("dead", 6e6), row("4", 5e6), row("5", 4.9e6), row("6", 0, { circulating: {} })] });
    expect(result).toMatchObject({ compared: 4, findings: [{ key: "defillama-4", text: "4 (4), $5,000,000" }] });
  });

  it("calls a link dead only on 404, 410 or an unknown host, twice", async () => {
    const verdict = (outcome: number | string) => probeLink("https://a.test", async () => {
      if (typeof outcome === "number") return new Response(null, { status: outcome });
      throw new TypeError("fetch failed", { cause: { code: outcome } });
    });
    expect(await Promise.all([200, 403, 404, 410, 429, "ENOTFOUND", "EAI_AGAIN"].map(verdict)))
      .toEqual(["live", "unverified", "dead", "dead", "unverified", "dead", "unverified"]);
    const seen = new Set<string>();
    const links = ["live", "flaky", "dead"].map((name) => ({ url: `https://${name}.test/` }));
    const probe = async (url: string) => url.includes("live") || (url.includes("flaky") && seen.has(url)) ? "live" : (seen.add(url), "dead" as const);
    expect(keys(await checkLinks([coin("a", { links })], probe, 0))).toEqual(["https://dead.test/"]);
    await expect(checkLinks([coin("a", { links })], async () => "dead", 0)).rejects.toThrow("no-link-answered");
  });

  it("hides an accepted row until it expires and lets a failed read neither open nor close the issue", async () => {
    const section = (now: number) => runSection("supply", async () => ({ compared: 1, findings: [{ key: "a", text: "differs" }] }), now,
      [{ check: "supply", key: "a", reason: "reviewed", reviewedAt: "2026-12-01", expiresAt: "2026-12-24" }]);
    const [hidden, expired] = [await section(NOW - 1), await section(NOW)];
    const failed = await runSection("supply", async () => compareSupply([], [], []));
    expect([hidden.findings, hidden.accepted, failed.unavailable]).toEqual([[], 1, "nothing-compared"]);
    expect(expired.findings[0].text).toBe("differs; accepted until 2026-12-24: reviewed");
    expect([[hidden], [hidden, failed], [expired, failed]].map(driftStatus)).toEqual(["clean", "unavailable", "findings"]);
  });

  it("keeps a finding until it is judged and renders outside text inert", async () => {
    const urls = ["https://slow.test/", "https://up.test/"];
    const first = await runSection("links", async () => ({ compared: 2, findings: urls.map((key) => ({ key, text: "a\n::error::`@x`" })) }));
    const { links } = parseDriftFindings(renderDriftReport([first], ""));
    const next = await runSection("links", () => checkLinks([coin("a", { links: urls.map((url) => ({ url })) })], async (url) => url === urls[1] ? "live" : "unverified"), NOW, [], links);
    expect(next.findings).toEqual([{ key: urls[0], text: "a ::error:: @x", kept: true }]);
    expect((await runSection("links", () => Promise.reject(), NOW, [], links)).findings).toHaveLength(2);
  });
});
