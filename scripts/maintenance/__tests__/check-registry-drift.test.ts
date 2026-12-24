import { describe, expect, it, vi } from "vitest";
import {
  checkLinks, compareDeployments, compareSupply, compareYieldSources, driftStatus, findUntrackedSupply, probeLink,
  readPublishedCoins, renderDriftReport, runSection, stellarAssetContractId, type RegistryCoin,
} from "../check-registry-drift";

const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const USDC_STELLAR = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const NOW = Date.parse("2026-12-24T00:00:00Z");
const keys = (result: { findings: { key: string }[] }) => result.findings.map((finding) => finding.key);
const coin = (id: string, extra: Partial<RegistryCoin> = {}): RegistryCoin => ({ id, symbol: id.split("-")[0].toUpperCase(), geckoId: id, ...extra });
const published = (rows: Record<string, unknown>[], status = "fresh") => ({
  _meta: { status }, peggedAssets: rows.map((row) => ({ circulating: { peggedUSD: 0 }, supplySource: "onchain-total-supply", ...row })),
});

describe("registry drift", () => {
  it("finds the contracts the registry missed and unifies XRPL, Stellar and XDC spellings", () => {
    const platforms = [["ethereum", 1], ["ink", 57073], ["xdc-network", 50], ["xrp", null], ["stellar", null], ["solana", null]]
      .map(([id, chain_identifier]) => ({ id, chain_identifier, name: id === "xrp" ? "XRP Ledger" : id }));
    const coins = [
      coin("eurc-circle", { contracts: [{ chain: "ethereum", address: "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c" }] }),
      coin("onyc-onre", { contracts: [{ chain: "solana", address: "5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5" }] }),
      coin("usdc-circle", { contracts: [
        { chain: "stellar", address: `USDC-${USDC_ISSUER}` }, { chain: "xdc", address: "0xfa2958cb79b0491cc627c1557f441ef849ca8eb1" },
        { chain: "xrpl", address: "EURQ.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs" },
      ] }),
      coin("gone-coin", { status: "delisted" }),
    ];
    const result = compareDeployments(coins, [
      { id: "eurc-circle", platforms: { ethereum: "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c", ink: "0x7956db5b0e49d12cf9f1216bbb8f60e2d719a63f" } },
      { id: "onyc-onre", platforms: { solana: "5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5", ethereum: "0xad6cbfc79da040713bffb939f16927c15badc837" } },
      { id: "usdc-circle", platforms: { stellar: USDC_STELLAR, "xdc-network": "xdcfa2958cb79b0491cc627c1557f441ef849ca8eb1", xrp: "4555525100000000000000000000000000000000.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs" } },
      { id: "gone-coin", platforms: { ethereum: "0x2222222222222222222222222222222222222222" } },
    ], platforms);
    expect(stellarAssetContractId("USDC", USDC_ISSUER)).toBe(USDC_STELLAR);
    expect(keys(result)).toEqual(["eurc-circle:ink", "onyc-onre:ethereum"]);
  });

  it("compares current on-chain supply only and never reads CoinGecko's zero as a supply", () => {
    const rows = readPublishedCoins(published([
      { id: "yousd", circulatingNative: 14_819_395 }, { id: "near", circulatingNative: 100 }, { id: "none", circulatingNative: 100 },
      { id: "listed", circulatingNative: 100, supplySource: "coingecko-fallback" }, { id: "held", circulatingNative: 100, supplyRestored: true },
    ]));
    const result = compareSupply(["yousd", "near", "none", "listed", "held"].map((id) => coin(id)), rows, [
      { id: "yousd", circulating_supply: 0, total_supply: 3_045_546 }, { id: "near", circulating_supply: 109 },
      { id: "none", circulating_supply: 0, total_supply: null }, { id: "listed", circulating_supply: 1 }, { id: "held", circulating_supply: 1 },
    ]);
    expect(result).toMatchObject({ compared: 2, note: "1 coins have no CoinGecko supply" });
    expect(keys(result)).toEqual(["yousd"]);
    expect(() => readPublishedCoins(published([], "stale"))).toThrow("published-list-stale");
  });

  it("flags a holder source far below its coin's supply and leaves outside venues alone", () => {
    const supply = readPublishedCoins(published([{ id: "sgho-aave", circulating: { peggedUSD: 204e6 } }, { id: "usdc", circulating: { peggedUSD: 60e9 } }]));
    const row = { sourceRole: "canonical-holder" };
    const check = (rankings: unknown[]) => keys(compareYieldSources({ rankings }, supply));
    expect(check([{ ...row, id: "sgho-aave", sourceTvlUsd: 7_769_125 }, { id: "usdc", sourceTvlUsd: 1e6, sourceRole: "external-opportunity" }])).toEqual(["sgho-aave"]);
    expect(check([{ ...row, id: "sgho-aave", sourceTvlUsd: 203_652_244 }, { ...row, id: "usdc", sourceTvlUsd: null }])).toEqual([]);
    expect(() => check([])).toThrow();
  });

  it("reports only large DefiLlama tokens outside the registry and the cemetery", () => {
    const row = (id: string, usd: number, extra = {}) => ({ id, name: id, symbol: id, circulating: { peggedUSD: usd }, ...extra });
    const result = findUntrackedSupply(
      [coin("usdt-tether", { llamaId: "1" }), coin("declined", { status: "delisted", geckoId: "declined-usd" })],
      [{ name: "Dead", symbol: "DEAD" }],
      { peggedAssets: [row("1", 9e9), row("2", 6e6, { gecko_id: "declined-usd" }), row("3", 6e6, { name: "Dead", symbol: "DEAD" }),
        row("4", 5e6, { name: "Newcomer", symbol: "NEW" }), row("5", 4.9e6), row("6", 0, { circulating: {} })] },
    );
    expect(result).toMatchObject({ compared: 4, note: "1 DefiLlama rows have no supply", findings: [{ key: "defillama-4", text: "Newcomer (NEW), $5,000,000" }] });
  });

  it("calls a link dead only on 404, 410 or an unknown host, twice", async () => {
    const answer = (status: number) => vi.fn(async () => new Response(null, { status })) as unknown as typeof fetch;
    const failure = (code: string) => vi.fn(async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }); }) as unknown as typeof fetch;
    const verdicts = [200, 403, 404, 410, 429, 500].map((status) => probeLink("https://a.test", answer(status)));
    expect(await Promise.all(verdicts)).toEqual(["live", "unverified", "dead", "dead", "unverified", "unverified"]);
    expect(await probeLink("https://a.test", failure("ENOTFOUND"))).toBe("dead");
    expect(await probeLink("https://a.test", failure("EAI_AGAIN"))).toBe("unverified");

    const seen = new Map<string, number>();
    const probe = async (url: string) => {
      seen.set(url, (seen.get(url) ?? 0) + 1);
      return url.includes("live") || (url.includes("flaky") && seen.get(url) === 2) ? "live" as const : "dead" as const;
    };
    const coins = [coin("a", { links: [{ url: "https://live.test/" }, { url: "https://flaky.test/" }], notices: [{ sources: [{ url: "https://dead.test/" }] }] })];
    expect(keys(await checkLinks(coins, probe, 0))).toEqual(["https://dead.test/"]);
    await expect(checkLinks(coins, async () => "dead", 0)).rejects.toThrow("no-link-answered");
  });

  it("hides an accepted row until it expires and lets a failed read neither open nor close the issue", async () => {
    const read = async () => ({ compared: 1, findings: [{ key: "a", text: "differs" }] });
    const accepted = [{ check: "supply" as const, key: "a", reason: "reviewed", reviewedAt: "2026-12-01", expiresAt: "2026-12-24" }];
    const hidden = await runSection("supply", read, NOW - 1, accepted);
    const expired = await runSection("supply", read, NOW, accepted);
    const failed = await runSection("links", async () => { throw new Error("no-link-answered"); });
    expect(hidden).toMatchObject({ findings: [], accepted: 1 });
    expect(expired.findings).toEqual([{ key: "a", text: "differs; accepted until 2026-12-24: reviewed" }]);
    expect([[hidden], [hidden, failed], [expired, failed]].map(driftStatus)).toEqual(["clean", "unavailable", "findings"]);
    expect(renderDriftReport([failed], "now")).toContain("Not read this time (`no-link-answered`)");
  });
});
