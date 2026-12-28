import { describe, expect, it, vi } from "vitest";
import {
  checkLinks, compareDeployments, compareSupply, compareYieldSources, driftStatus, findUntrackedSupply, parseDriftFindings, probeLink,
  readPublishedCoins, renderDriftReport, runSection, type Finding, type RegistryCoin,
} from "../check-registry-drift";
import { compareControls, createControlReader, type ContractState, type ControlFact, type ControlledCoin } from "../../lib/registry-control-drift";
import { recordedMinDelay } from "../../lib/registry-control-authorities";
import { compareDeploymentChains } from "../../lib/registry-deployment-drift";
import { compareListedSupply, createTokenReader } from "../../lib/registry-supply-drift";

const NOW = Date.parse("2026-12-24");
const keys = (result: { findings: { key: string }[] }) => result.findings.map((finding) => finding.key);
const coin = (id: string, extra: Partial<RegistryCoin> = {}): RegistryCoin => ({ id, symbol: id.toUpperCase(), geckoId: id, ...extra });
const addr = (digit: string) => `0x${digit.repeat(40)}`;
const published = (rows: object[], status = "fresh") => readPublishedCoins({ _meta: { status },
  peggedAssets: rows.map((row) => ({ circulating: { peggedUSD: 0 }, supplySource: "onchain-total-supply", ...row })) });

const word = (value: string) => `0x${value.replace("0x", "").padStart(64, "0")}`;
const rpcFetch = (answer: (method: string, params: ReturnType<JSON["parse"]>, url: string) => object, status = 200): typeof fetch => async (url, init) => {
  const { method, params } = JSON.parse(String(init!.body));
  return Response.json({ jsonrpc: "2.0", id: 1, ...answer(method, params, String(url)) }, { status });
};
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const account = (type: string, info: object, owner?: string, program = "spl-token") => ({
  executable: false, owner, data: { program, parsed: { type, info } },
});
const solanaReply = (mint: unknown, unixTimestamp = Math.floor(Date.now() / 1000), slot = 1) => ({ context: { slot },
  value: [account("clock", { unixTimestamp, slot }, "Sysvar1111111111111111111111111111111111111", "sysvar"), mint] });
type Answer = (method: string, target: string) => object;
const readWith = (facts: ControlFact[], answer: Answer, ageHours = 0, status = 200) => createControlReader(rpcFetch((method, params) =>
  method === "eth_getBlockByNumber" ? { result: { number: "0x12", hash: word("42"), timestamp: `0x${Math.floor(Date.now() / 1000 - ageHours * 3600).toString(16)}` } }
    : method === "eth_chainId" ? { result: "0x1" }
    : answer(method, method === "eth_getStorageAt" ? params[1].slice(0, 6) : params[0].data), status), 60_000, 0)("https://rpc.test", addr("a"), new Set(facts), facts.includes("mint-authority") ? "solana" : "ethereum");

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
    const read = (answer: Answer, age = 0, status = 200) => readWith(["implementation", "owner"], answer, age, status);
    const old: Record<string, string> = { "0x7050": addr("d"), "0x10d6": addr("b") };
    expect(await read((method, target) => method === "eth_call" ? { error: { code: 3, message: "execution reverted" } } : { result: word(old[target] ?? "0x0") }))
      .toEqual({ implementation: addr("d"), admin: addr("b"), adminOwner: null, owner: null });
    const [result, error] = [word(addr("d")), { message: "rate limit" }];
    for (const [answer, status] of [[{ error }, 200], [{ result }, 503], [{ result, error }, 200]] as const) {
      await expect(read(() => answer, 0, status)).rejects.toThrow("control-read-failed");
    }
    const call = (answer: object) => read((method) => method === "eth_call" ? answer : { result: word("0x0") });
    const [code, message] = [3, "execution reverted"];
    for (const answer of [{ result: "oops" }, { result: "0x123" }, { error: { code, message }, result: null }, { error: { message } }, { error: { code, message: "upstream execution error" } }]) {
      await expect(call(answer)).rejects.toThrow("control-read-failed");
    }
    for (const refusal of [`evm: ${message}`, `${message}: 0x`, "VM Exception while processing transaction: revert", "message execution failed (exit=[33], "]) {
      expect(await call({ error: { code, message: refusal } })).toMatchObject({ owner: null });
    }
    for (const hours of [2, -2]) await expect(read(() => ({ result: word("0x0") }), hours)).rejects.toThrow("control-read-stale");
  });

  it("requires a complete Safe owner array and threshold", async () => {
    const [a, b] = [addr("a"), addr("b")], list = (...words: string[]) => "0x" + words.map((w) => word(w).slice(2)).join("");
    const valid = list("20", "2", a, b);
    const read = (owners: string, min = word("2")) => readWith(["safe"], (_, call) => ({ result: call === "0xe75235b8" ? min : owners }));
    expect((await read(valid)).safe).toEqual({ threshold: 2, owners: [a, b] });
    for (const owners of [list("40", "2", a, b), list("20", "2", a, a), list("20", "2", a, b, "0"), valid + "00"]) {
      expect((await read(owners)).safe).toBeNull();
    }
    for (const min of ["0x02", word("3")]) expect((await read(valid, min)).safe).toBeNull();
  });

  it("compares delays, roles and Solana authorities only where the record states them", async () => {
    const [mint, key, other, stray] = ["1", "2", "3", "4"].map((digit) => digit.repeat(43));
    const [token, holder, lock, portal] = ["a", "b", "c", "d"].map(addr);
    const [minter, admin, burner] = ["MINTER", "ADMIN", "BURNER"].map((name) => `role-${name}_ROLE-${holder}`);
    const control = (address: string, evidence: string, authorityType = "timelock") => ({ address, deploymentRefs: [`base:${token}`], evidence, authorityType, timelockDelaySec: 0 });
    const coins: ControlledCoin[] = [{ id: "x", symbol: "X+", contracts: [{ chain: "solana", address: mint }], mintAuthority: { controls: [
      control(holder, `token hasRole(MINTER_ROLE, ${holder}) = true; hasRole(ADMIN_ROLE, this address) was true on Portal ${portal}. hasRole(BURNER_ROLE, ${holder}) = true on X+, twice. hasRole(OTHER_ROLE, ${holder}) = true on X+ Portal. hasRole(PAUSER_ROLE, Safe) was true.`, "safe"),
      // A bypass sets the second floor to zero; that contract itself reported three hours.
      control(lock, ""), control(portal, "getMinDelay() is 10,800 seconds"),
      { address: key, deploymentRefs: [`solana:${mint}`], label: "mint and freeze authority" }, { address: other, deploymentRefs: [`solana:${mint}`] },
    ] } }];
    const state = (minDelay: number | null, held: boolean, mintAuthority?: string, freezeAuthority?: string | null): ContractState =>
      ({ minDelay, roles: { [minter]: held, [admin]: true, [burner]: true }, mintAuthority, freezeAuthority });
    const check = (...answers: ContractState[]) => compareControls(coins, [], async (url) => answers[Number(url)]!, async () => ["0", "1"]);
    const [recorded, changed, unnamed] = [state(0, true, key, key), state(60, false, other, null), state(0, true, key, stray)];
    const [same, differs, split, strange] = await Promise.all([[recorded, recorded], [changed, changed], [changed, recorded], [unnamed, unnamed]].map((pair) => check(...pair)));
    expect(same).toMatchObject({ compared: 7, findings: [{ text: "minimum delay is 0 s, recorded 10800 s" }], note: expect.stringMatching(/^2 recorded role/) });
    expect(differs.findings.map(({ text }) => text)).toEqual([`${holder} no longer holds MINTER_ROLE`, ...[0, 10800].map((was) => `minimum delay is 60 s, recorded ${was} s`),
      `freeze authority is revoked, recorded ${key}`, `mint authority is ${other}, recorded ${key}`]);
    expect(strange.findings[1].text).toBe(`freeze authority is ${stray}, not named in the record`);
    // A missing getter or mint, and two answers that disagree, are no change.
    const missing = await check({ minDelay: null }, { minDelay: null });
    expect([split, missing].map(({ findings, mostlyUnread }) => [findings, mostlyUnread])).toEqual([[[], true], [[], true]]);
  });

  it("binds each Solana authority to its mint and kind", async () => {
    const [mint, a, b, vault] = ["1", "2", "3", "4"].map((digit) => digit.repeat(43));
    const check = async (evidence: string, label: string, ...answers: ContractState[]) => {
      const earlier = ["mint", "freeze"].map((kind) => ({ key: `x:solana:${mint}:${kind}-authority#0`, text: "" }));
      const coin = { id: "x", contracts: [{ chain: "solana", address: mint }], mintAuthority: { controls: [{ address: a, deploymentRefs: [`solana:${mint}`], label, evidence }] } };
      const result = await compareControls([coin], earlier, async (url) => answers[Number(url)]!, async () => ["0", "1"]);
      return [result.compared, result.findings.map(({ text }) => text), earlier.map(({ key }) => result.unread!(key))];
    };
    const state = (mintAuthority: string | null, freezeAuthority: string | null) => ({ mintAuthority, freezeAuthority });
    const stated = `Token-2022 mint authority ${a}, freeze authority ${b}, delegate ${vault}.`;
    const [live, swapped, revoked] = [state(a, b), state(b, a), state(null, null)];
    const open = [0, [], [true, true]];
    expect(await check(stated, "", live, live)).toEqual([2, [], [false, false]]);
    expect(await check(stated, "", swapped, swapped)).toEqual([2, [`freeze authority is ${a}, recorded ${b}`, `mint authority is ${b}, recorded ${a}`], [false, false]]);
    expect(await check(stated, "", revoked, revoked)).toEqual([2, [`freeze authority is revoked, recorded ${b}`, `mint authority is revoked, recorded ${a}`], [false, false]]);
    // An absent mint is no revoked authority. A name alone, or two stated values, settle nothing.
    for (const answers of [[revoked, {}], [{}, {}]]) expect(await check(stated, "", ...answers)).toEqual(open);
    expect(await check(`mint authority and freeze authority were read near ${b}.`, "", swapped, swapped)).toEqual([0, [], [true, true]]);
    expect(await check(`${stated} mintAuthority = ${b}; freezeAuthority = ${a}`, "", swapped, swapped)).toEqual(open);
    // The control is the multisig; its own evidence names the vault that holds the authority.
    expect(await check(`mint freezeAuthority, State.owner, and State.admin all resolved to off-curve address ${vault}. mintAuthority is None.`, "freeze-authority multisig", state(null, vault), state(null, vault)))
      .toEqual([2, [], [false, false]]);
    expect(["86400s", "86,400 seconds", "24 hours"].map((delay) => recordedMinDelay({ evidence: `getMinDelay() = ${delay}` }))).toEqual([86400, 86400, null]);
  });

  it("reads zero delays, role ids and Solana mints from the contract", async () => {
    const id = word("77"), [role, zeroRole] = (["MINTER", "BURNER"] as const).map((name) => `role-${name}_ROLE-0x${"b".repeat(40)}` as const);
    const words: Record<string, string> = { "0xd5391393": id, [`0x91d14854${(id + word(addr("b"))).replaceAll("0x", "")}`]: word("1"), "0xf27a0c92": word(""),
      // BURNER_ROLE() answers zero, which is the id of the default admin role.
      "0x282c51f3": word(""), [`0x91d14854${(word("") + word(addr("b"))).replaceAll("0x", "")}`]: word("1") };
    for (const zero of [word(""), word("").toUpperCase()]) {
      words["0x282c51f3"] = zero;
      expect(await readWith([role!, zeroRole!, "min-delay"], (_, data) => ({ result: words[data] ?? "0x" }))).toEqual({ minDelay: 0, roles: { [role!]: true, [zeroRole!]: null } });
    }
    const delay = (reply: string) => readWith(["min-delay"], (_, data) => ({ result: data === "0xf27a0c92" ? reply : word("3") }));
    expect([await delay("0x"), await delay("0x12")]).toEqual([{ minDelay: 3 }, { minDelay: null }]);
    const live = { mintAuthority: "2".repeat(44), freezeAuthority: null };
    const minted = account("mint", { ...live, supply: "5", decimals: 6, isInitialized: true }, TOKEN_PROGRAM);
    const solana = (row: unknown, age = 0) => readWith(["mint-authority"], () => ({ result: solanaReply(row, Math.floor(Date.now() / 1000) - age) }));
    expect([await solana(minted), await solana(null), await solana(account("mint", live))]).toEqual([live, {}, {}]);
    for (const mintAuthority of ["1".repeat(31) + "2", "1".repeat(32)]) {
      expect(await solana(account("mint", { ...minted.data.parsed.info, mintAuthority }, TOKEN_PROGRAM)))
        .toEqual({ mintAuthority, freezeAuthority: null });
    }
    await expect(solana(minted, 7200)).rejects.toThrow("stale");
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

  it("finds a chain with issued tokens, not bridged copies, issuer stock or an unreadable feed", async () => {
    const compare = ({ circulating = 20e6, minted = 20e6 as number | null, unreleased = 0, over = {}, label = "Ink", known = ["ethereum"],
      covered = ["Ethereum"], absent = [] as string[], pegType = "peggedEUR", current = { [pegType]: 21.6e6 } as object | null,
      listId = "50" as unknown, detailId = "50" as unknown } = {}) => {
      const bucket = (peggedEUR: number | null) => ({ peggedEUR });
      const tokens = [{ date: NOW / 1000, circulating: bucket(circulating), minted: bucket(minted), unreleased: bucket(unreleased), bridgedTo: bucket(0), ...over }];
      const balances = [...covered, label];
      return compareDeploymentChains([coin("eurc", { llamaId: "50", contracts: known.map((chain) => ({ chain, address: addr("a") })) })],
        { peggedAssets: [{ id: listId, pegType, chains: [...balances, ...absent], chainCirculating: Object.fromEntries(balances.map((name) => [name, { current: name === label ? current : { [pegType]: 21.6e6 } }])) }] },
        async () => ({ id: detailId, pegType: "peggedEUR", chainBalances: { [label]: { tokens } } }), NOW);
    };
    const check = async ({ key = "eurc:ink", ...row }: Parameters<typeof compare>[0] & { key?: string } = {}) => {
      const result = await compare(row);
      return [keys(result), result.unread!(key), result.mostlyUnread];
    };
    expect(await check()).toEqual([["eurc:ink"], false, false]);
    const prior = { key: "eurc:ink", text: "earlier" };
    for (const row of [{ listId: ["50"] }, { detailId: ["50"] }, { over: { bridgedTo: { peggedEUR: 0, bridges: 1 } } },
      ...["circulating", "minted", "unreleased", "bridgedTo"].map((k) => ({ over: { [k]: { peggedEUR: 10, peggedUSD: -10 } } }))]) {
      const result = await runSection("deployment-chains", () => compare({ minted: 0, ...row }), NOW, [], [prior]);
      expect(result.findings).toEqual([{ ...prior, kept: true }]);
      expect(result.unavailable).toBeTruthy();
    }
    expect(await check({ over: { bridgedTo: { peggedEUR: 20e6, bridges: { tempo: { Ethereum: { amount: 20e6 } } } } } })).toEqual([[], false, false]);
    // One label covers both Hyperliquid chains, so either contract settles the finding, also after the label is gone.
    for (const label of ["Hyperliquid L1", "Ethereum"]) {
      expect(await check({ label, known: ["ethereum", "hyperevm"], covered: [], key: "eurc:hyperliquid" })).toEqual([[], false, false]);
    }
    for (const row of [{ minted: 0 }, { unreleased: 20e6 }, { over: { bridgedTo: { peggedEUR: 20e6 } } }]) expect(await check(row)).toEqual([[], false, false]);
    // Four covered chains must not outweigh the failed issuance check, nor one balance a list of four chains.
    const covered = ["Ethereum", "Base", "Polygon", "Arbitrum"];
    for (const row of [{ minted: null }, { circulating: 0, minted: 0 }, { label: "Anubis" }, { pegType: "peggedUSD" },
      { minted: null, covered, known: covered.map((name) => name.toLowerCase()) }, { label: "Ethereum", covered: [], absent: covered.slice(1) },
      ...[-3, 1].map((days) => ({ over: { date: NOW / 1000 + days * 86_400 } })),
      ...[null, {}, { peggedUSD: 21.6e6 }].map((current) => ({ current, covered, known: covered.map((name) => name.toLowerCase()) }))]) {
      expect(await check(row)).toEqual([[], true, true]);
    }
    // A label that names none of our chains asks for no issuance check.
    expect(await check({ label: "Anubis", covered, known: covered.map((name) => name.toLowerCase()) })).toEqual([[], true, false]);
    // Base has no balance, so no coin is complete. The verified lead and the unread one both stay, and nothing reads as clean.
    const section = (accepted: Parameters<typeof runSection>[3]) => runSection("deployment-chains", () => compare({ absent: ["Base"] }), NOW, accepted,
      [{ key: "eurc:base", text: "earlier" }]);
    const partial = await section([]);
    expect([partial.compared, partial.unavailable, keys(partial), partial.findings.map(({ kept }) => kept)])
      .toEqual([0, "no-complete-comparison", ["eurc:ink", "eurc:base"], [undefined, true]]);
    expect(renderDriftReport([partial], "")).toContain("Partial read below the coverage floor. 0 compared, 2 to review");
    const reviewed = ["ink", "base"].map((chain) => ({ check: "deployment-chains" as const, key: `eurc:${chain}`, reason: "", reviewedAt: "", expiresAt: "2026-12-25" }));
    expect(driftStatus([await section(reviewed)])).toBe("unavailable");
  });

  it("keeps identifiable issuance checks in the floor even when their list row is malformed", async () => {
    const ids = ["a", "b", "c", "d"], pegType = "peggedUSD", balance = { current: { [pegType]: 5 } };
    const coins = ids.map((id) => coin(id, { llamaId: id, contracts: [{ chain: "ethereum", address: addr("a") }] }));
    const covered = ids.slice(0, 3).map((id) => ({ id, pegType, chains: ["Ethereum"], chainCirculating: { Ethereum: balance } }));
    const ink = { id: "d", pegType, chains: ["Ink"], chainCirculating: { Ink: balance } };
    const read = vi.fn(async () => null);
    for (const bad of [{ chainCirculating: null }, { pegType: undefined }, { chains: null }]) {
      const result = await compareDeploymentChains(coins, { peggedAssets: [...covered, { ...ink, ...bad }] }, read);
      expect([result.compared, result.mostlyUnread, result.unread!("d:ink")]).toEqual([3, true, true]);
      expect(result.note).toContain("1 with unknown issuance");
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("checks CoinGecko's published total only against a complete, agreeing chain read", async () => {
    const asset = (id: string, contracts: string[]) => ({ id, symbol: id, contracts: contracts.map((chain) => ({ chain, address: addr("a"), decimals: 18 })) });
    const now = Math.floor(Date.now() / 1000);
    const check = async (native: number, reads: Record<string, number>, contracts = ["ethereum"], id = "x", row = {}, earlier: Finding[] = []) => {
      const listed = published([{ id, supplySource: "coingecko-fallback", circulatingNative: native, supplyObservedAt: now, ...row }]);
      const result = await compareListedSupply([asset(id, contracts)], listed, { band: 0.1, earlier, operatorsOf: async () => ["a", "b"],
        read: async (url, { chain }) => reads[`${chain}:${url}`] ?? reads[url] ?? Promise.reject(new Error("down")) });
      return [result.findings.map(({ ratio, text }) => [ratio, text.endsWith("(one operator)")]), result.unread!(id), result.mostlyUnread];
    };
    expect([await check(105, { a: 100 }), await check(200, { a: 100, b: 100 }), await check(200, { b: 100 })])
      .toEqual([[[], false, false], [[[2, false]], false, false], [[[2, true]], false, false]]);
    for (const row of [{ supplyRestored: true }, { supplyObservedAt: undefined }, { supplyObservedAt: now - 7200 }]) {
      expect(await check(200, { a: 100, b: 100 }, ["ethereum"], "x", row)).toEqual([[], true, true]);
    }
    const open = (reads: Record<string, number>) => check(105, reads, ["ethereum"], "x", {}, [{ key: "x", text: "prior" }]);
    expect([await open({ a: 100 }), await open({ a: 100, b: 100 })]).toEqual([[[], true, true], [[], false, false]]);
    for (const reads of [{ a: 100, b: 199 }, { a: 100, b: 150 }, { a: 0, b: 0 }, {}] as Record<string, number>[]) expect(await check(200, reads)).toEqual([[], true, true]);
    // Neither a coin without a reviewed plan nor a Kinesis wrapper has a total. A plan with its own reader or a missing contract cannot be added up.
    for (const [contracts, id, expected] of [[["ethereum", "base"], "x", false], [["ethereum"], "kau-kinesis", false], [["gnosis"], "xdai-gnosis", true],
      [["ethereum"], "scrvusd-curve", true], [["base", "ethereum"], "yousd-yield-optimizer", true]] as const) {
      expect(await check(200, { a: 100, b: 100 }, [...contracts], id)).toEqual([[], true, expected]);
    }
    const curve = ["ethereum", "optimism", "base", "fraxtal", "fantom", "bsc", "avalanche", "xdc", "sonic", "etherlink"];
    expect(await check(100, { "ethereum:a": 100, a: 50 }, curve, "scrvusd-curve")).toEqual([[], false, false]);
  });

  it("reads a listed supply only at a recent block that the operator honours", async () => {
    let [now, height, asked, pruned] = [Date.now(), 0x12, [] as string[], false];
    const rpc = "https://rpc.test";
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const leg = { chain: "ethereum", address: addr("a"), decimals: 6, mayBeZero: false };
    const reader = (decimals = 6, chainId = 1, changed = false) => createTokenReader(rpcFetch((method, params, url) => {
      asked.push(params[0] === "latest" ? "head" : url);
      if (method === "eth_chainId") return { result: "0x" + chainId.toString(16) };
      if (method === "eth_call") return { result: !pruned && params[1] === `0x${height.toString(16)}` && word((params[0].data === "0x18160ddd" ? 5e6 : decimals).toString(16)) };
      return { result: { number: `0x${height.toString(16)}`, hash: word(changed && params[0] !== "latest" ? "11" : "42"), timestamp: `0x${Math.floor(now / 1000).toString(16)}` } };
    }), 0);
    const heads = () => asked.filter((call) => call === "head").length;
    try {
      for (const bad of [reader(18), reader(6, 10), reader(6, 1, true)]) await expect(bad(rpc, leg)).rejects.toThrow(/^supply-read-/);
      const [read, down] = [reader(), reader(6, 10)];
      asked = [];
      expect([await read(rpc, leg), await read(rpc, leg), heads()]).toEqual([5, 5, 1]);
      [now, height] = [now + 15_000, 0x13];
      expect([await read(rpc, leg), heads()]).toEqual([5, 2]);
      pruned = true;
      await expect(read(rpc, leg)).rejects.toThrow("supply-read-invalid");
      pruned = false;
      expect([await read(rpc, leg), heads()]).toEqual([5, 3]);
      asked = [];
      for (let i = 0; i < 5; i++) await expect(down(rpc, leg)).rejects.toThrow(/^supply-read-/);
      expect(asked).toHaveLength(3);
      // HyperEVM's own endpoint ignores the block, so only the second operator is asked.
      asked = [];
      const listed = published([{ id: "x", supplySource: "coingecko-fallback", circulatingNative: 5, supplyObservedAt: Math.floor(now / 1000) }]);
      expect(await compareListedSupply([{ id: "x", symbol: "X", contracts: [{ ...leg, chain: "hyperevm" }] }], listed,
        { band: 0.1, operatorsOf: async () => ["https://rpc.hyperliquid.xyz/evm", rpc], read: reader(6, 999) })).toMatchObject({ compared: 1, findings: [] });
      expect(asked.filter((call) => call.includes("hyperliquid"))).toEqual([]);
      const solana = (decimals: number, age = 0, program = "spl-token") => createTokenReader(rpcFetch((method, [accounts]) => ({ result: method === "getMultipleAccounts" && accounts[1] === leg.address
        && solanaReply(account("mint", { mintAuthority: null, freezeAuthority: null, supply: "5000000", decimals, isInitialized: true }, TOKEN_PROGRAM, program), Math.floor(now / 1000) - age) })), 0)(rpc, { ...leg, chain: "solana" });
      expect(await solana(6)).toBe(5);
      for (const bad of [() => solana(9), () => solana(6, 7200), () => solana(6, 0, "stake")]) await expect(bad()).rejects.toThrow(/^supply-read-/);
    } finally { clock.mockRestore(); }
  });

  it("clears an earlier finding only on valid JSON-RPC envelopes", async () => {
    const [id, key, now] = ["x", "2".repeat(44), Math.floor(Date.now() / 1000)];
    const header = { number: "0x12", hash: word("42"), timestamp: `0x${now.toString(16)}` };
    const info = { mintAuthority: key, freezeAuthority: null, supply: "5000000", decimals: 6, isInitialized: true };
    const mint = account("mint", info, TOKEN_PROGRAM);
    const answers: Record<string, unknown> = { eth_chainId: "0x1", eth_getStorageAt: word(""), "0x18160ddd": word("4c4b40"), "0x313ce567": word("6"), "0x8da5cb5b": word(addr("b")),
      eth_getBlockByNumber: header, getMultipleAccounts: solanaReply(mint, now) };
    const listed = published([{ id, supplySource: "coingecko-fallback", circulatingNative: 5, supplyObservedAt: now }]);
    for (const [chain, address, holder, fact] of [["ethereum", addr("a"), addr("b"), "owner"], ["solana", "3".repeat(44), key, "mint-authority"]] as const) {
      const [ref, contracts, operatorsOf] = [`${chain}:${address}`, [{ chain, address, decimals: 6 }], async () => ["https://a.test", "https://b.test"]];
      const unread = async (over: object, second?: Record<string, unknown>) => {
        const fetcher = rpcFetch((method, [first], url) => ({ result: (url === "https://b.test" && second?.[method] != null)
          ? second[method] : answers[method] ?? answers[first.data], ...over }));
        const [supply, control] = [id, `x:${ref}:${fact}#0`].map((key) => [{ key, text: "" }]);
        const results = [await compareListedSupply([{ id, symbol: id, contracts }], listed, { band: 0.1, earlier: supply, operatorsOf, read: createTokenReader(fetcher, 0) }),
          await compareControls([{ id, contracts, mintAuthority: { controls: [{ address: holder, deploymentRefs: [ref], label: "mint authority" }] } }], control, createControlReader(fetcher, 60_000, 0), operatorsOf)];
        return results.map((result, index) => result.unread!([supply, control][index][0].key));
      };
      expect(await unread({})).toEqual([false, false]);
      const bad = chain === "ethereum" ? [header.timestamp, ...["0x", String(now), String(now + 0.5)].map((timestamp) => ({ ...header, timestamp })),
          ...[word(""), word("").toUpperCase()].map((hash) => ({ ...header, hash }))]
        : [solanaReply(mint, now, -1), { ...solanaReply(mint, now), context: { slot: 2 } }, solanaReply(mint, now + 0.5),
          ...[{ ...mint, owner: [TOKEN_PROGRAM] }, { ...mint, owner: key }, { ...mint, executable: true },
            ...["2".repeat(32), "2".repeat(43), "1".repeat(43), "z".repeat(44)].flatMap((bad) => ["mintAuthority", "freezeAuthority"]
              .map((k) => account("mint", { ...info, [k]: bad }, TOKEN_PROGRAM))),
            account("mint", { ...info, isInitialized: false }, TOKEN_PROGRAM), account("mint", info, TOKEN_PROGRAM, "spl-token-2022")].map((row) => solanaReply(row, now))];
      for (const reply of bad) {
        expect(await unread({}, { [chain === "ethereum" ? "eth_getBlockByNumber" : "getMultipleAccounts"]: reply })).toEqual([true, true]);
      }
      if (chain === "ethereum") expect(await unread({}, { eth_chainId: "0xa" })).toEqual([true, true]);
      for (const over of [{ jsonrpc: "1.0" }, { jsonrpc: undefined }, { id: undefined }, { id: "1" }, { id: 2 }, { error: null }, { error: false }, { result: undefined }, { result: null }]) {
        expect(await unread(over)).toEqual([true, true]);
      }
    }
  });
});
