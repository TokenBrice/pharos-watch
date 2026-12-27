import { describe, expect, it } from "vitest";
import {
  checkLinks, compareDeployments, compareSupply, compareYieldSources, driftStatus, findUntrackedSupply, parseDriftFindings, probeLink,
  readPublishedCoins, renderDriftReport, runSection, type Finding, type RegistryCoin,
} from "../check-registry-drift";
import { compareControls, createControlReader, type ContractState, type ControlledCoin } from "../../lib/registry-control-drift";

const NOW = Date.parse("2026-12-24");
const keys = (result: { findings: { key: string }[] }) => result.findings.map((finding) => finding.key);
const coin = (id: string, extra: Partial<RegistryCoin> = {}): RegistryCoin => ({ id, symbol: id.toUpperCase(), geckoId: id, ...extra });
const addr = (digit: string) => `0x${digit.repeat(40)}`;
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
    expect(keys(result).map((key) => key.split("#")[0])).toEqual(["eurc:ink", "onyc:ethereum"]);
  });

  it("counts only resolved deployments and retains unjudged platform findings", async () => {
    const rows = [coin("x", { contracts: [{ chain: "ethereum", address: addr("a") }] }), coin("y")];
    const earlier = [{ key: "x:unknown#123", text: "pending" }];
    const read = (platforms: object) => runSection("deployments", async () => compareDeployments(rows,
      [{ id: "x", platforms }, { id: "y", platforms: {} }], [{ id: "ethereum" }]), NOW, [], earlier);
    expect(await read({ unknown: addr("a") })).toMatchObject({ compared: 0, unavailable: "nothing-compared" });
    expect(await read({ ethereum: addr("a") })).toMatchObject({ compared: 1, unavailable: "too-much-unread", findings: [{ kept: true }] });
  });

  it("accepts the reviewed contract only, not another one on the same chain", async () => {
    const brz = (avalanche: string) => runSection("deployments", async () => compareDeployments([coin("brz-transfero")],
      [{ id: "brz-transfero", platforms: { avalanche } }], [{ id: "avalanche", chain_identifier: 43114 }]), NOW);
    const [reviewed, other] = [await brz("0x491A4EB4f1fc3bff8e1d2fc856a6a46663ad556f"), await brz(addr("a"))];
    expect([reviewed.accepted, reviewed.findings, other.accepted, other.findings.length]).toEqual([1, [], 0, 1]);
  });

  it("compares current on-chain supply and never reads CoinGecko's zero as a supply", () => {
    const rows = published([{ id: "yousd", circulatingNative: 14_819_395 }, { id: "near", circulatingNative: 100 }, { id: "none", circulatingNative: 100 },
      { id: "listed", circulatingNative: 100, supplySource: "coingecko-fallback" }, { id: "held", circulatingNative: 100, supplyRestored: true }]);
    const result = compareSupply(["yousd", "near", "none", "listed", "held"].map((id) => coin(id)), rows, [
      { id: "yousd", circulating_supply: 0, total_supply: 3_045_546 }, { id: "near", circulating_supply: 109 }, { id: "none", circulating_supply: 0 },
      { id: "listed", circulating_supply: 1 }, { id: "held", circulating_supply: 1 }]);
    expect([result.compared, keys(result), result.mostlyUnread]).toEqual([2, ["yousd"], true]);
    const id = "zero", market = { id, circulating_supply: 1 };
    const compare = (...rows: object[]) => compareSupply([coin(id)], published([{ id, circulatingNative: 0 }]), rows);
    expect(keys(compare(market))).toEqual([id]);
    expect(() => compare(market, { id, circulating_supply: 2 })).toThrow(/conflicting/);
    expect(() => compareDeployments([], [], [{ id: "ethereum", chain_identifier: 137 }])).toThrow(/contradictory/);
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

  it("reports a changed Safe, proxy or owner only after a real comparison", async () => {
    const [token, admin, safe, impl, impl2, owners] = [addr("a"), addr("b"), addr("c"), addr("d"), addr("6"), [addr("1"), addr("2")]];
    const coins: ControlledCoin[] = [{ id: "x", contracts: [{ chain: "ethereum", address: token }, { chain: "base", address: token }], mintAuthority: {
      controls: [{ chain: "ethereum", address: safe, deploymentRefs: [`ethereum:${token}`], authorityType: "safe", threshold: 2, signerCount: 2, safe: { owners } }],
      upgradeability: { deploymentRefs: [`ethereum:${token}`], proxyAddresses: [token, addr("e")], implementationAddresses: [impl, impl2], adminAddresses: [admin, "0x77777777...77"] },
    } }];
    const recorded: ContractState = { safe: { threshold: 2, owners }, implementation: impl, admin, adminOwner: safe, owner: safe };
    let earlier: { key: string; text: string }[] = [];
    const check = async (...operators: (ContractState | null)[]) => {
      const result = await compareControls(coins, earlier, async (url) => { const state = operators[Number(url)]; if (!state) throw new Error("down"); return { ...recorded, ...state }; },
        async () => operators.map((_, index) => String(index)));
      expect(result.findings.every(({ key }) => /^x:ethereum:0x\w{40}:[a-z-]+#[0-9a-f]{8}$/.test(key) && !result.unread!(key))).toBe(true);
      expect(result.note).toContain("1 contracts have no recorded owner on their chain");
      return [result.compared, ...result.findings.map(({ text }) => text), result.unread!(earlier[0]?.key ?? `x:ethereum:${token}:implementation#0`), result.mostlyUnread];
    };
    const [same, moved] = [{}, { implementation: addr("9") }];
    expect(await check(same, moved)).toEqual([5, true, false]);
    expect(await check(moved, moved)).toEqual([5, `implementation is ${addr("9")}, recorded ${impl}`, false, false]);
    expect(await check(moved, null)).toEqual([5, expect.stringMatching(/ \(one operator\)$/), true, false]);
    // Two answers that disagree, or a proxy form the check cannot read, settle nothing.
    const none = { implementation: null };
    for (const answers of [[moved, same], [moved, { implementation: addr("8") }], [none], [none, none], [none, moved]]) expect(await check(...answers)).toEqual([4, true, false]);
    // One operator that answers zero everywhere leaves too much unread for a clean result.
    expect(await check({ ...none, safe: null, admin: null, adminOwner: null, owner: addr("0") }, moved)).toEqual([0, true, true]);
    const swapped = { safe: { threshold: 2, owners: [owners[0], addr("3")] }, owner: addr("4") };
    expect(await check(swapped, swapped)).toEqual([5, `owner() is ${addr("4")}, not named in the record`, `Safe is 2 of 2, recorded 2 of 2; new signers ${addr("3")}; gone ${owners[1]}`, false, false]);
    // Neither owner is in the record; it names two addresses with the same start.
    for (const start of ["0x22222222", "0x77777777"]) {
      const owner = start.padEnd(42, "5");
      expect(await check({ owner })).toEqual([5, `owner() is ${owner}, not named in the record (one operator)`, true, false]);
    }
    expect((await check({ owner: null, adminOwner: null }, { owner: null, adminOwner: null })).at(-1)).toBe(true);
    expect(await check(null)).toEqual([0, true, true]);
    // A value the open issue lists needs two equal answers before its finding goes. Two recorded implementations are not equal.
    earlier = [{ key: `x:ethereum:${token}:implementation#0`, text: "" }];
    expect([await check(same), await check(same, moved), await check(same, { implementation: impl2 })])
      .toEqual([[5, true, false], [4, true, false], [4, true, false]]);
    // The order of the signers does not matter.
    earlier = [{ key: `x:ethereum:${safe}:safe#0`, text: "" }];
    expect([await check(same), await check(same, { safe: { threshold: 2, owners: owners.toReversed() } })]).toEqual([[5, true, false], [5, false, false]]);
    // An owner that the record names elsewhere, in full or shortened, was read and settles its finding.
    earlier = [{ key: `x:ethereum:${token}:owner#0`, text: "" }];
    for (const owner of [owners[1], addr("7")]) expect(await check({ owner }, { owner })).toEqual([4, false, false]);
  });

  it("rejects another deployment's implementation and admin", async () => {
    const upgradeability = { deploymentRefs: [`base:${addr("b")}`, `ethereum:${addr("a")}`], proxyAddresses: [addr("a"), addr("b")],
      implementationAddresses: [addr("1"), addr("2")], adminAddresses: [addr("3"), addr("4")] };
    const result = await compareControls([{ id: "x", mintAuthority: { upgradeability } }], [],
      async () => ({ implementation: addr("2"), admin: addr("4") }), async () => ["a", "b"]);
    expect(keys(result).map((key) => key.split("#")[0])).toEqual(["admin", "implementation"].map((fact) => `x:ethereum:${addr("a")}:${fact}`));
    const shared = { ...upgradeability, deploymentRefs: ["base", "ethereum"].map((c) => `${c}:${addr("a")}`), proxyAddresses: [addr("a")] };
    expect((await compareControls([{ id: "x", mintAuthority: { upgradeability: shared } }], [],
      async () => ({ implementation: addr("2"), admin: addr("4") }), async () => ["a", "b"])).findings).toHaveLength(2);
  });

  it("reads old proxy slots and never takes a failed call for an empty one", async () => {
    const word = (address: string) => `0x${address.slice(2).padStart(64, "0")}`;
    const read = (answer: (method: string, target: string) => object, blockAgeHours = 0, status = 200) => createControlReader(async (_, init) => {
      const { method, params } = JSON.parse(String(init!.body));
      if (method === "eth_getBlockByNumber") return Response.json({ result: { timestamp: `0x${Math.floor(Date.now() / 1000 - blockAgeHours * 3600).toString(16)}` } });
      return Response.json(answer(method, method === "eth_call" ? params[0].data : params[1].slice(0, 6)), { status });
    }, 60_000, 0)("https://rpc.test", addr("a"), new Set(["implementation", "owner"]));
    const old: Record<string, string> = { "0x7050": addr("d"), "0x10d6": addr("b") };
    expect(await read((method, target) => method === "eth_call" ? { error: { code: 3, message: "execution reverted" } } : { result: word(old[target] ?? "0x0") }))
      .toEqual({ implementation: addr("d"), admin: addr("b"), adminOwner: null, owner: null });
    const [result, error] = [word(addr("d")), { message: "rate limit" }];
    for (const [answer, status] of [[{ error }, 200], [{ result }, 503], [{ result, error }, 200]] as const) {
      await expect(read(() => answer, 0, status)).rejects.toThrow("control-read-failed");
    }
    for (const hours of [2, -2]) await expect(read(() => ({ result: word("0x0") }), hours)).rejects.toThrow("control-read-stale");
  });

  it("hides an accepted row until it expires and lets a failed read neither open nor close the issue", async () => {
    const section = (now: number) => runSection("supply", async () => ({ compared: 1, findings: [{ key: "a", text: "differs" }] }), now,
      [{ check: "supply", key: "a", reason: "reviewed", reviewedAt: "2026-12-01", expiresAt: "2026-12-24" }]);
    const [hidden, expired] = [await section(NOW - 1), await section(NOW)];
    const failed = await runSection("supply", async () => compareSupply([], [], []));
    const partial = await runSection("controls", async () => ({ compared: 1, findings: [], mostlyUnread: true, note: "5 unread" }));
    expect(renderDriftReport([failed], "")).toContain("Not read this time");
    expect(renderDriftReport([partial], "")).toMatch(/Partial read.*1 compared.*5 unread/);
    expect([hidden.findings, hidden.accepted, failed.unavailable, partial.unavailable]).toEqual([[], 1, "nothing-compared", "too-much-unread"]);
    expect(expired.findings[0].text).toBe("differs; accepted until 2026-12-24: reviewed");
    expect([[hidden], [hidden, failed], [expired, failed]].map(driftStatus)).toEqual(["clean", "unavailable", "findings"]);
  });

  it("hides only the reviewed supply gap", async () => {
    const id = "gldt-gold-dao";
    const gldt = (other: number, supplySource?: string, earlier?: Finding[]) => runSection("supply", async () => compareSupply([coin(id), coin("a")],
      published([{ id, circulatingNative: 494_000, ...(supplySource && { supplySource }) }, { id: "a", circulatingNative: 1 }]),
      [{ id, circulating_supply: other }, { id: "a", circulating_supply: 1 }]), NOW, undefined, earlier);
    const [reviewed, reversed, larger] = await Promise.all([593_999, 240_000, 900_000].map((other) => gldt(other)));
    expect([reviewed, reversed, larger].map(({ findings }) => findings.length)).toEqual([0, 1, 1]);
    // A week without an on-chain read cannot clear it.
    const { supply } = parseDriftFindings(renderDriftReport([reversed], ""));
    expect((await gldt(240_000, "coingecko-fallback", supply)).findings).toEqual([{ ...supply[0], kept: true }]);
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
