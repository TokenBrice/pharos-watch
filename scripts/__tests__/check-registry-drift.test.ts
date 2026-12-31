import { describe, expect, it } from "vitest";
import {
  checkLinks, compareSupply, driftStatus, parseDriftFindings, readPublishedCoins, renderDriftReport, runSection, type Finding, type RegistryCoin,
} from "../maintenance/check-registry-drift";
import { compareControls, createControlReader, type ContractState, type ControlFact, type ControlledCoin } from "../lib/registry-control-drift";

const NOW = Date.parse("2026-12-30");
const addr = (digit: string) => `0x${digit.repeat(40)}`;
const word = (value: string) => `0x${value.replace("0x", "").padStart(64, "0")}`;
const coin = (id: string, extra: Partial<RegistryCoin> = {}): RegistryCoin => ({ id, symbol: id.toUpperCase(), geckoId: id, ...extra });

describe("control coverage", () => {
  const role = `role-MINTER_ROLE-0x${"b".repeat(40)}` as const;
  type Reply = { result: string } | { error: { code: number; message: string } };
  const reverted: Reply = { error: { code: 3, message: "execution reverted" } };
  const [none, malformed, zero]: Reply[] = [{ result: "0x" }, { result: "0x12" }, { result: word("0") }];
  /** Reads one contract through the real JSON-RPC reader. Calls and storage default to `call` and an empty slot. */
  const read = (facts: ControlFact[], call: Reply | ((data: string, to: string) => Reply), { code = "0x6001", slot = word("0") }: { code?: string | null | ((to: string) => string | null); slot?: string } = {}) =>
    createControlReader(async (_url, init) => {
      const { method, params } = JSON.parse(String(init!.body));
      const resolvedCode = typeof code === "function" ? code(params[0]) : code;
      const reply = method === "eth_chainId" ? { result: "0x1" }
        : method === "eth_getBlockByNumber" ? { result: { number: "0x12", hash: word("42"), timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` } }
        : method === "eth_getCode" ? resolvedCode === null ? { error: { code: -1, message: "rate limit" } } : { result: resolvedCode }
        : method === "eth_getStorageAt" ? { result: slot }
        : typeof call === "function" ? call(params[0].data, params[0].to) : call;
      return Response.json({ jsonrpc: "2.0", id: 1, ...reply });
    }, 60_000, 0)("https://rpc.test", addr("a"), new Set(facts), "ethereum");
  const absentIn = async (...args: Parameters<typeof read>) => [...(await read(...args)).absent ?? []].sort();

  it("takes only an empty answer from a deployed contract for a missing getter", async () => {
    const facts: ControlFact[] = ["owner", "min-delay", role];
    expect(await absentIn(facts, none)).toEqual(["admin-owner", ...facts].sort());
    // A revert, a malformed word and a zero owner or role id prove no missing getter. Empty admin slots on a contract leave no admin to ask.
    for (const reply of [reverted, malformed, zero]) expect(await absentIn(facts, reply)).toEqual(["admin-owner"]);
    // No code, malformed odd-length hex, or code that could not be read proves no absence for any fact (including admin-owner).
    for (const code of ["0x", "0x1", null]) expect(await absentIn(facts, none, { code })).toEqual([]);
    // Both delay getters must be missing.
    expect(await absentIn(["min-delay"], (data) => data === "0xf27a0c92" ? reverted : none)).toEqual([]);
    // A live proxy admin contract without owner() has none; a non-contract admin (EOA / malformed bytecode) or one that reverts proves nothing.
    const slot = word(addr("c"));
    expect(await absentIn(["owner"], (_, to) => to === addr("c") ? none : reverted, { slot })).toEqual(["admin-owner"]);
    for (const adminCode of ["0x", "0x1", null]) {
      expect(await absentIn(["owner"], (_, to) => to === addr("c") ? none : reverted, { slot, code: (to) => to === addr("c") ? adminCode : "0x6001" })).toEqual([]);
    }
    expect(await absentIn(["owner"], reverted, { slot })).toEqual([]);
    // A recorded admin, implementation or Safe that reads empty is unexpected, not absent.
    expect(await absentIn(["admin", "implementation", "safe"], none)).toEqual(["admin-owner"]);
  });

  const holder = addr("b");
  const coins: ControlledCoin[] = ["1", "2", "3", "4"].map((digit) => ({ id: `c${digit}`, contracts: [{ chain: "ethereum", address: addr(digit) }],
    mintAuthority: { controls: [{ chain: "ethereum", address: holder, deploymentRefs: [`ethereum:${addr(digit)}`] }] } }));
  const live: ContractState = { owner: holder, adminOwner: null, absent: new Set<ControlFact>(["admin-owner"]) };
  const ABSENT: ContractState = { owner: null, adminOwner: null, absent: new Set<ControlFact>(["owner", "admin-owner"]) };
  const UNPROVEN: ContractState = { ...live, owner: null };
  const compare = (last: readonly (ContractState | null)[], earlier: readonly Finding[] = []) => compareControls(coins, earlier, async (url, address) => {
    const state = address === addr("4") ? last[Number(url)] : live;
    if (!state) throw new Error("down");
    return state;
  }, async () => last.map((_, index) => String(index)));

  it("leaves only an absence that two operators confirm out of the floor, and keeps the comparison count", async () => {
    // Eight claims: four owners and four proxy-admin owners. No contract has a proxy admin.
    const confirmed = await compare([ABSENT, ABSENT]);
    expect([confirmed.compared, confirmed.mostlyUnread, confirmed.findings]).toEqual([3, false, []]);
    expect(confirmed.note).toBe("5 have no such getter on chain, confirmed by two operators and left out of the coverage floor");
    // One unproven owner leaves 3 of 4 compared, which is exactly the floor.
    const unproven = await compare([UNPROVEN, UNPROVEN]);
    expect([unproven.compared, unproven.mostlyUnread]).toEqual([3, false]);
    expect(unproven.note).toContain("1 reverted, were malformed or read empty, which proves no absence and counts against the floor");
    // One operator that shows no getter while the other reverts confirms nothing.
    for (const pair of [[ABSENT, UNPROVEN], [UNPROVEN, ABSENT]]) expect((await compare(pair)).note).toContain("1 reverted, were malformed");
    // A single operator confirms no absence at all, so every empty claim stays unread.
    const single = await compare([ABSENT]);
    expect([single.compared, single.mostlyUnread]).toEqual([3, true]);
    expect(single.note).toBe("5 recorded values were not read (ethereum)");
  });

  it("fails the floor on reverts that a confirmed absence would pass", async () => {
    const all = (state: ContractState) => compareControls(coins, [], async (_url, address) => address === addr("1") ? live : state, async () => ["0", "1"]);
    const [absent, unproven] = [await all(ABSENT), await all(UNPROVEN)];
    expect([absent, unproven].map(({ compared, mostlyUnread }) => [compared, mostlyUnread])).toEqual([[1, false], [1, true]]);
    // Nothing compared is never a clean run, however well its absences are confirmed.
    const empty = await runSection("controls", () => compareControls(coins, [], async () => ABSENT, async () => ["0", "1"]), NOW, []);
    expect([empty.unavailable, driftStatus([empty])]).toEqual(["nothing-compared", "unavailable"]);
  });

  it("keeps an earlier finding when the getter is gone and rejects conflicting admin addresses", async () => {
    const earlier = [{ key: `c4:ethereum:${addr("4")}:owner#0`, text: "owner() moved" }];
    const section = await runSection("controls", () => compare([ABSENT, ABSENT], earlier), NOW, [], earlier);
    expect(section).toMatchObject({ compared: 3, findings: [{ ...earlier[0], kept: true }] });
    // Conflicting admin addresses across operators never confirm admin-owner absence.
    const conflicting = await compare([
      { ...live, admin: addr("c"), adminOwner: null, absent: new Set<ControlFact>(["admin-owner"]) },
      { ...live, admin: addr("d"), adminOwner: null, absent: new Set<ControlFact>(["admin-owner"]) },
    ]);
    expect(conflicting.note).toContain("1 recorded values were not read");
  });
});

describe("link coverage", () => {
  it("keeps the 75% floor", async () => {
    const links = Array.from({ length: 20 }, (_, i) => ({ url: `https://l${i}.test/` }));
    const section = (answered: number) => runSection("links", () => checkLinks([coin("a", { links })],
      async (url) => links.findIndex((link) => link.url === url) < answered ? "live" : "unverified", 0), NOW, []);
    expect((await section(15)).unavailable).toBeUndefined();
    for (const answered of [14, 12]) expect(await section(answered)).toMatchObject({ compared: answered, unavailable: "too-much-unread" });
  });
});

describe("CoinGecko supply that contradicts itself", () => {
  const compare = (id: string, native: number, market: { circulating_supply: number | null; total_supply: number | null }, supplySource = "onchain-total-supply") =>
    compareSupply([coin(id)], readPublishedCoins({ _meta: { status: "fresh" },
      peggedAssets: [{ id, circulating: { peggedUSD: 0 }, circulatingNative: native, supplySource }] }), [{ id, ...market }]);
  const contradiction = { circulating_supply: 150, total_supply: 100 };

  it("compares the total only with a whole published supply, and always says so", () => {
    const matching = compare("x", 100, contradiction);
    expect([matching.compared, matching.findings]).toEqual([1, []]);
    expect(matching.note).toBe("CoinGecko contradicts itself on 1 coins: x circulating 150 above total 100, compared with the total");
    expect(compare("x", 50, contradiction).findings).toEqual([{ key: "x", ratio: 2,
      text: "published 50 tokens from chain, CoinGecko 100 total (circulating 150 exceeds it)" }]);
    // Our figure leaves out reviewed stock or unread deployments, or covers only the wrapper, so the total measures something else.
    for (const [id, source] of [["x", "onchain-circulating-supply"], ["ausd-agora", undefined], ["wm-m0", undefined], ["kau-kinesis", undefined]] as const) {
      const result = compare(id, 100, contradiction, source);
      expect(result.findings, id).toEqual([{ key: id, ratio: 1.5, text: "published 100 tokens from chain, CoinGecko 150" }]);
      expect(result.note, id).toContain("total not used because our supply covers something else");
      expect(result.unread!(id), id).toBe(false);
    }
  });

  it("changes nothing without a contradiction", () => {
    for (const market of [{ circulating_supply: 100, total_supply: 100 }, { circulating_supply: 100, total_supply: 400 },
      { circulating_supply: 100, total_supply: 0 }, { circulating_supply: 100, total_supply: null }, { circulating_supply: 0, total_supply: 100 }]) {
      const result = compare("x", 100, market);
      expect([result.compared, result.findings, result.note, result.unread!("x")]).toEqual([1, [], undefined, false]);
    }
  });

  it("never clears an earlier discrepancy through the substituted total", async () => {
    const run = (native: number, market: typeof contradiction, earlier: readonly Finding[] = []) =>
      runSection("supply", async () => compare("x", native, market), NOW, [], earlier);
    const opened = await run(100, { circulating_supply: 150, total_supply: 200 });
    const { supply: earlier } = parseDriftFindings(renderDriftReport([opened], ""));
    expect(earlier).toHaveLength(1);
    const next = await run(100, contradiction, earlier);
    expect(next.findings).toEqual([{ ...earlier[0], kept: true }]);
    expect(driftStatus([next])).toBe("findings");
    expect(renderDriftReport([next], "")).toMatch(/x circulating 150 above total 100[\s\S]*\(not rechecked\)/);
    // An accepted ratio on the substituted total must never silently clear an earlier circulating discrepancy.
    const acceptedRow = [{ check: "supply" as const, key: "gldt", ratio: 1.202, reason: "known gap", reviewedAt: "2026-12-25", expiresAt: "2027-01-25" }];
    const gldtEarlier = parseDriftFindings(renderDriftReport([await runSection("supply", async () => compare("gldt", 100, { circulating_supply: 180, total_supply: 200 }), NOW, acceptedRow)], "")).supply;
    expect(gldtEarlier).toHaveLength(1);
    const gldtNext = await runSection("supply", async () => compare("gldt", 100, { circulating_supply: 180, total_supply: 120 }), NOW, acceptedRow, gldtEarlier);
    expect(gldtNext.findings).toEqual([{ ...gldtEarlier[0], kept: true }]);
    expect(driftStatus([gldtNext])).toBe("findings");
    // It clears once CoinGecko's own circulating figure agrees too.
    for (const market of [{ circulating_supply: 105, total_supply: 100 }, { circulating_supply: 100, total_supply: 200 }]) {
      expect((await run(100, market, earlier)).findings).toEqual([]);
    }
  });
});
