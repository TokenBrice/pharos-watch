import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { CHAIN_META } from "@shared/types/chain-identity";
import { getBlacklistConfigByKey, type ContractEventConfig } from "../../../lib/blacklist-contracts";

vi.mock("../../../lib/evm-logs", async (imp) => ({ ...await imp<typeof import("../../../lib/evm-logs")>(), fetchEvmLogsForTopicWithCompleteness: vi.fn() }));
vi.mock("../../../lib/alchemy-logs", async (imp) => ({ ...await imp<typeof import("../../../lib/alchemy-logs")>(), fetchAlchemyLogs: vi.fn(), getAlchemyBlockNumber: vi.fn(), resolveBlockTimestamps: vi.fn() }));
vi.mock("../../../lib/chain-registry", async (imp) => ({ ...await imp<typeof import("../../../lib/chain-registry")>(), getChainRpc: vi.fn() }));

import { fetchEvmEventsIncremental, getEvmSafeHead, shouldPreferRpcLogScan } from "../evm-source";
import { createBlacklistRunBudget, createBlacklistConfigBudget } from "../../../lib/blacklist/run-budget";
import { fetchEvmLogsForTopicWithCompleteness } from "../../../lib/evm-logs";
import { fetchAlchemyLogs, getAlchemyBlockNumber, resolveBlockTimestamps } from "../../../lib/alchemy-logs";
import { buildChainRpcs, getChainRpc, type ChainRpcConfig } from "../../../lib/chain-registry";

const mEvm = vi.mocked(fetchEvmLogsForTopicWithCompleteness), mAlc = vi.mocked(fetchAlchemyLogs), mBlk = vi.mocked(getAlchemyBlockNumber);
// Endpoints come from mRpc, so scans take an empty registry.
const mTs = vi.mocked(resolveBlockTimestamps), mRpc = vi.mocked(getChainRpc);
const TOPIC_A = "0x" + "11".repeat(32), TOPIC_B = "0x" + "22".repeat(32), ADDR_WORD = "0x" + "00".repeat(12) + "33".repeat(20);
const BOTH = [TOPIC_A, TOPIC_B], CONTRACT = "0x" + "44".repeat(20), limiter = async <T>(fn: () => Promise<T>) => fn();

const makeConfig = (chainId = "arbitrum", topics = [TOPIC_A], evmChainId = chainId === "arbitrum" ? 42161 : 8453): ContractEventConfig => ({
  configKey: `${chainId}-${CONTRACT}`,
  chain: { chainId, chainName: chainId, evmChainId, explorerUrl: "https://example.invalid", type: "evm" },
  stablecoinId: "usdc-circle", stablecoin: "USDC", contractAddress: CONTRACT, decimals: 6,
  events: topics.map((topicHash, i) => ({ signature: i === 0 ? "Blacklisted(address)" : "UnBlacklisted(address)", topicHash, eventType: i === 0 ? "blacklist" : "unblacklist", hasAmount: false })),
});
const makeBudget = (subrequestLimit = 900) => createBlacklistRunBudget({ subrequestLimit, runtimeBudgetMs: 600_000, minimumConfigWindowMs: 60_000 });
const emptyPage = (scannedToBlock: number) => ({ logs: [], complete: true, scannedToBlock, calls: 1, maxDepth: 0 });
const gapPage = <Reason extends string = never>(scannedToBlock: number, failureReason?: Reason) => ({ ...emptyPage(scannedToBlock), complete: false, failureReason });
const pubEp = (url: string, o: Partial<ChainRpcConfig["endpoints"][number]> = {}) => ({ url, operator: "public" as const, keyed: false, position: "registry" as const, stateHistory: "archive" as const, logsHistory: "full" as const, ...o });
const dwellirEp = (url: string) => pubEp(url, { operator: "dwellir", keyed: true, maxLogBlockSpan: 10_000 });
const alchemyEp = (url: string) => pubEp(url, { operator: "alchemy", keyed: true });
const serve = (chainId: string, endpoints: ChainRpcConfig["endpoints"], head = 1_000_000) => {
  mRpc.mockReturnValue({ chainId, chainName: chainId, type: "evm", explorerUrl: "https://example.invalid", endpoints });
  mBlk.mockResolvedValue(head);
};
const scanRpc = (cfg: ContractEventConfig, rpcs = new Map<string, ChainRpcConfig>(), budget = makeBudget(), onboarding = false, from = 1) =>
  fetchEvmEventsIncremental(mockD1(), cfg, null, from, new Map(), budget, limiter, undefined, rpcs, undefined, onboarding);
const scanFrom = (cfg: ContractEventConfig, from: number, rpcs?: Map<string, ChainRpcConfig>) => scanRpc(cfg, rpcs, undefined, false, from);
const scanExp = (cfg: ContractEventConfig, from: number, head: number, db: D1Database = mockD1(), budget = makeBudget(), rpcs?: Map<string, ChainRpcConfig>) =>
  fetchEvmEventsIncremental(db, cfg, "key", from, new Map(), budget, limiter, undefined, rpcs, head);
const mkLog = (o: Record<string, unknown> = {}) => ({
  address: CONTRACT, topics: [TOPIC_A, ADDR_WORD], data: "0x", blockNumber: "0x64", timeStamp: "0x3e8", transactionHash: "0x" + "55".repeat(32), logIndex: "0x0", ...o,
});

describe("EVM blacklist contiguous coverage", () => {
  const fixtures = setupSqliteFixtures(afterEach);
  beforeEach(() => {
    vi.clearAllMocks();
    mEvm.mockImplementation(async (_c, _a, _t, _k, _f, to) => emptyPage(to));
    mAlc.mockImplementation(async (_u, _a, _t, _f, to) => emptyPage(to));
    mBlk.mockResolvedValue(1_000_000);
    mTs.mockResolvedValue(new Map());
    mRpc.mockReturnValue(undefined);
  });

  it("derives the 15-minute safe head from reviewed nominal block intervals", () => {
    expect([getEvmSafeHead(56, 10_000), getEvmSafeHead(1, 10_000), getEvmSafeHead(8453, 10_000), getEvmSafeHead(999_999_999, 10_000), getEvmSafeHead(56, 1_000)])
      .toEqual([8_000, 9_925, 9_550, 9_550, 0]);
  });

  it("inverts RPC log preference and caps default spans", async () => {
    for (const chainId of Object.keys(CHAIN_META)) {
      expect(shouldPreferRpcLogScan(chainId), chainId)
        .toBe(chainId !== "tron" && !["ethereum", "arbitrum", "polygon", "linea", "mantle", "plasma", "celo"].includes(chainId));
    }
    expect(shouldPreferRpcLogScan("tron")).toBe(false);
    for (const [id, cap, end] of [["xlayer", 100, 100], ["astar", 1024, 1024], ["linea", undefined, 10_000]] as const) {
      vi.clearAllMocks();
      serve(id, [pubEp(`https://${id}.x`, cap ? { maxLogBlockSpan: cap } : {})], 500_000);
      await scanRpc(makeConfig(id, undefined, 196));
      expect(mAlc.mock.calls[0]?.[4]).toBe(end);
    }
    vi.clearAllMocks();
    serve("polygon", [alchemyEp("https://poly.x")], 11_250);
    mEvm.mockResolvedValue(gapPage(0));
    const polyRes = await scanRpc(makeConfig("polygon", undefined, 137));
    expect([mAlc.mock.calls[0]?.[3], mAlc.mock.calls[0]?.[4], polyRes.scannedToBlock, polyRes.incomplete]).toEqual([1, 10_650, 10_650, false]);
  });

  it("requires the Celo explorer through the last legacy block and bounds L2 RPC failover", async () => {
    const config = makeConfig("celo", BOTH, 42220);
    serve("celo", [pubEp("https://celo.x")], 32_000_000);
    const scan = (from: number) => scanExp(config, from, 32_000_000, mockD1(), makeBudget(), new Map());
    const result = await scan(31_056_499);
    expect(result.scannedToBlock).toBe(getEvmSafeHead(42220, 32_000_000));
    expect(mEvm).toHaveBeenCalledTimes(2);
    mEvm.mockResolvedValue(gapPage(0));
    expect(await scan(31_056_499)).toMatchObject({ scannedToBlock: 31_056_498, incomplete: true,
      failureSamples: ["celo-legacy-logs-require-explorer"] });
    expect(mAlc).not.toHaveBeenCalled();
    await scan(31_056_500);
    expect(mAlc.mock.calls[0]?.slice(3, 5)).toEqual([31_056_500, 31_066_499]);
  });

  it.each([{ data: "malformed" }, { transactionHash: "malformed" }, { topics: ["malformed"] }])(
    "holds malformed explorer intake until durable exhaustion and recovers a transient peer: %j", async (defect) => {
      const { db, sqlite } = fixtures.open(), config = makeConfig(), valid = mkLog(), repaired = { ...valid, blockNumber: "0x69", logIndex: "0x1" };
      mEvm.mockResolvedValue({ ...gapPage(104), logs: [valid], rejectedLogs: [{ ...repaired, ...defect }], validatedToBlock: 120 });
      const first = await scanExp(config, 100, 10_000, db);
      expect([first.scannedToBlock, first.rows.length]).toEqual([104, 1]);
      expect(first.failureSamples).toContain("invalid-log-identity");
      mEvm.mockResolvedValueOnce({ ...emptyPage(120), logs: [repaired] });
      const second = await scanExp(config, 105, 10_000, db);
      expect(second.scannedToBlock).toBe(120);
      expect(second.rows.map((r) => r.block_number)).toContain(105);
      for (let scan = 2; scan <= 3; scan++) {
        expect((await scanExp(config, 100, 10_000, db, { ...makeBudget(), deadlineMs: Date.now() + 600_000 + scan * 100 })).scannedToBlock).toBe(scan < 3 ? 104 : 120);
      }
      expect(JSON.parse(String(sqlite.prepare("SELECT value FROM cache").get()!.value))).toMatchObject({ attempts: 3, disposition: "decode-retry-exhausted" });
    },
  );

  it.each(BOTH)("never releases a conflicting explorer position through quarantine for %s", async (topic) => {
    const { db } = fixtures.open(), config = makeConfig("arbitrum", BOTH), log = mkLog({ blockNumber: "0x69", transactionHash: TOPIC_A });
    mEvm.mockImplementation(async (_c, _a, q) => ({
      ...emptyPage(200), logs: q === TOPIC_A ? [log] : [],
      ...(q === topic && { complete: false, scannedToBlock: 104, validatedToBlock: 200, rejectedLogs: [{ ...log, topics: [topic, ADDR_WORD], logIndex: "0x00", transactionHash: TOPIC_B, timeStamp: "bad" }] }),
    }));
    const b = makeBudget();
    for (let s = 1; s <= 3; s++) {
      expect(await scanExp(config, 100, 3_800, db, { ...b, deadlineMs: b.deadlineMs + s })).toMatchObject({ rows: [], scannedToBlock: 99, coverageOutcome: "incomplete", failureSamples: ["invalid-log-identity"] });
    }
  });

  it("admits USDT freeze 0x7cb9f8e6 from a later read after an empty explorer answer let the cursor pass block 25368241", async () => {
    const config = getBlacklistConfigByKey("ethereum-0xdac17f958d2ee523a2206206994597c13d831ec7")!;
    const freeze = { address: config.contractAddress, data: "0x", logIndex: "0x171", blockNumber: "0x18316b1",
      topics: [config.events[0]!.topicHash, "0x00000000000000000000000080b40a60d5d706b7964a9a06960b34f937789c20"],
      timeStamp: "0x6a3843df", transactionHash: "0x7cb9f8e6d729f46162c96b58be38dfeb5194aa9da8770cb581e25b68b7a0fbc5" };
    expect(await scanExp(config, 25_367_900, 25_368_400)).toMatchObject({ rows: [], coverageOutcome: "quiet", scannedToBlock: 25_368_325, providerCalls: 3 });
    mEvm.mockImplementation(async (_c, _a, t, _k, from, to) => ({ ...emptyPage(to), logs: t === freeze.topics[0] && from <= 25_368_241 ? [freeze] : [] }));
    expect(await scanExp(config, 25_368_326, 25_370_200)).toMatchObject({ scannedToBlock: 25_370_125, providerCalls: 3, rows: [{
      id: `ethereum-${freeze.transactionHash}-0x171`, block_number: 25_368_241, timestamp: 1_782_072_287, address: "0x80b40a60d5d706b7964a9a06960b34f937789c20" }] });
    freeze.timeStamp = "0x0";
    expect(await scanExp(config, 25_368_326, 25_370_200)).toMatchObject({ scannedToBlock: 25_370_125, rows: [] });
    expect(mEvm.mock.calls.at(-1)![4]).toBe(25_368_326 - 7_200);
    await scanExp({ ...config, startBlock: 25_368_000 }, 25_368_326, 25_370_200);
    expect(mEvm.mock.calls.at(-1)![4]).toBe(25_368_000);
    mEvm.mockImplementation(async (_c, _a, _t, _k, from, to, d) =>
      from < 25_368_326 ? { ...emptyPage(from - 1), complete: false, maxDepth: d + 1, failureReason: "max-recursion-depth" } : { ...emptyPage(to), maxDepth: 2 });
    expect(await scanExp(config, 25_368_326, 25_370_200)).toMatchObject({ scannedToBlock: 25_370_125, coverageOutcome: "quiet", providerCalls: 6, maxSplitDepth: 2 });
  });

  it.each([3, 6])("bounds Avalanche fallback and measures lag after %ih", async (hours) => {
    const config = makeConfig("avalanche", undefined, 43114);
    serve("avalanche", [pubEp("https://avalanche.invalid")]);
    mAlc.mockImplementation(async (_r, _a, _t, from, to) => { expect(to - from + 1).toBeLessThanOrEqual(2_000); return emptyPage(to); });
    let cursor = 10_000, head = 100_000, prevLag = Infinity;
    for (let c = 0; c < 3; c++) {
      mBlk.mockResolvedValue(head);
      const before = mAlc.mock.calls.length;
      const res = await scanFrom(config, cursor + 1);
      expect(res).toMatchObject({ coverageOutcome: "incomplete", failureSamples: expect.arrayContaining(["behind-safe-head"]) });
      expect([mAlc.mock.calls.length - before, res.scannedToBlock! > cursor]).toEqual([8, true]);
      const lag = res.safeHead! - res.scannedToBlock!;
      if (c && hours === 6) expect(lag).toBeGreaterThan(prevLag);
      else expect(lag).toBeLessThan(prevLag);
      prevLag = lag; cursor = res.scannedToBlock!; head += Math.ceil(hours * 3600 / 1.1);
    }
  });

  describe("reviewed Dwellir blacklist log routing", () => {
    const ids = { arbitrum: 42161, base: 8453, optimism: 10, avalanche: 43114, bsc: 56 } as const;
    function setup(chainId: keyof typeof ids, disabled = false, alchemy = true) {
      const config = makeConfig(chainId, BOTH, ids[chainId]);
      mRpc.mockReturnValue(buildChainRpcs(alchemy ? "alchemy" : undefined, undefined, { dwellirApiKey: "dwellir", dwellirRoutingDisabledChains: disabled ? new Set([chainId]) : undefined }).get(chainId));
      mBlk.mockResolvedValue(chainId === "arbitrum" ? 20_003_600 : chainId === "avalanche" ? 20_000_819 : 20_000_450);
      mAlc.mockImplementation(async (_r, _a, _t, _f, to, b) => { b.count++; return emptyPage(to); });
      return config;
    }

    it.each(["arbitrum", "base", "optimism", "avalanche"] as const)(
      "scans %s Dwellir first in 10,000-block pages under the existing catch-up allowance", async (chainId) => {
        const config = setup(chainId);
        const res = await scanRpc(config, undefined, makeBudget(2_000));
        // Arbitrum scans its two topics one by one, so each pages through half of the config's calls.
        const pages = chainId === "arbitrum" ? 300 : 600;
        expect(fetchAlchemyLogs).toHaveBeenCalledTimes(pages);
        for (const [i, call] of mAlc.mock.calls.entries()) {
          expect(call[0]).toContain(".n.dwellir.com");
          expect([call[3], call[4], call[7]?.maxSplitCalls]).toEqual([i * 10_000 + 1, (i + 1) * 10_000, pages - i]);
        }
        expect(res).toMatchObject({ scannedToBlock: pages * 10_000, safeHead: 20_000_000, coverageOutcome: "incomplete", providerCalls: chainId === "arbitrum" ? 301 : 600, coveredTopicCount: 2 });
      },
    );

    it.each(["base", "optimism", "avalanche"] as const)(
      "keeps %s's unconditional 100-page allowance when extension reserves are exhausted", async (chainId) => {
        const config = setup(chainId), b = makeBudget();
        b.deadlineMs = Date.now() + 200_000;
        const res = await scanRpc(config, undefined, b);
        expect([mAlc.mock.calls.length, res.scannedToBlock]).toEqual([100, 1_000_000]);
      },
    );

    it.each([["base", 500_000, 50_000], ["optimism", 500_000, 50_000], ["avalanche", 10_000, 2_000]] as const)(
      "retains %s incumbent page windows on rollback, failed Dwellir head, and failed Dwellir logs", async (chainId, alcWin, pubWin) => {
        for (const alc of [true, false]) {
          for (const fail of ["disabled", "head", "logs"] as const) {
            vi.clearAllMocks();
            const config = setup(chainId, fail === "disabled", alc);
            if (fail === "head") mBlk.mockImplementation(async (u) => u.includes(".n.dwellir.com") ? null : 20_000_450);
            if (fail === "logs") mAlc.mockImplementation(async (u, _a, _t, from, to) => u.includes(".n.dwellir.com") ? gapPage(from - 1, "provider-error") : emptyPage(to));
            const res = await scanRpc(config);
            const inc = mAlc.mock.calls.filter((c) => !c[0].includes(".n.dwellir.com"));
            const pages = chainId === "avalanche" ? 8 : 1;
            expect(inc).toHaveLength(pages);
            for (const c of inc) expect([c[4] - c[3] + 1, c[7]?.maxSplitCalls]).toEqual([alc ? alcWin : pubWin, undefined]);
            expect(res.scannedToBlock).toBe(pages * (alc ? alcWin : pubWin));
          }
        }
      },
    );

    it.each([["base", "alchemy.com", 500_000, 20_000_000], ["optimism", "alchemy.com", 500_000, 20_000_000],
      ["bsc", "alchemy.com", 250_000, 19_998_450], ["avalanche", ".n.dwellir.com", 10_000, 6_000_000]] as const)(
      "pages an onboarding %s config through its widest endpoint (%s) first", async (chainId, host, window, scannedToBlock) => {
        const config = setup(chainId);
        expect(await scanRpc(config, undefined, makeBudget(2_000), true))
          .toMatchObject({ scannedToBlock, apiError: false, providerCalls: Math.ceil(scannedToBlock / window) });
        expect(mAlc.mock.calls.every(([url]) => url.includes(host))).toBe(true);
        expect(mAlc.mock.calls[0]?.[4]).toBe(window);
        if (chainId === "avalanche") return;
        for (const [fail, served] of [["head", 6_000_000], ["logs", 5_990_000]] as const) {
          mAlc.mockClear();
          if (fail === "head") mBlk.mockImplementation(async (url) => url.includes(host) ? null : 20_000_450);
          else {
            mBlk.mockResolvedValue(20_000_450);
            mAlc.mockImplementation(async (url, _a, _t, from, to) => url.includes(host) ? gapPage(from - 1, "provider-error") : emptyPage(to));
          }
          expect(await scanRpc(config, undefined, makeBudget(2_000), true)).toMatchObject({ scannedToBlock: served, apiError: false });
          expect(mAlc.mock.calls.filter(([url]) => !url.includes(host)).every(([url]) => url.includes(".n.dwellir.com"))).toBe(true);
        }
      },
    );

    it.each([[4, 25], [6, 16]])("splits one config's allowance over %i separately scanned topics at the catch-up reserve", async (topics, pages) => {
      const config = makeConfig("mantle", Array.from({ length: topics }, (_, i) => `0x${String(i + 1).repeat(64)}`));
      serve("mantle", [dwellirEp("https://a.invalid"), dwellirEp("https://b.invalid")], 20_000_000);
      mEvm.mockResolvedValue(gapPage(0));
      const budget = makeBudget(150);
      // The first endpoint answers one page per topic, so every topic also pays for a failover.
      mAlc.mockImplementation(async (url, _a, _t, from, to, b) => { b.count++; return url.includes("a.invalid") ? gapPage(from - 1, "provider-error") : emptyPage(to); });
      const res = await scanRpc(config, undefined, budget);
      expect(res).toMatchObject({ scannedToBlock: (pages - 1) * 10_000, coverageOutcome: "incomplete", apiError: false, coveredTopicCount: topics });
      expect(mAlc.mock.calls.length).toBe(topics * pages);
      // A failed read that spends the last call leaves none for the next endpoint.
      mAlc.mockClear().mockResolvedValue({ ...gapPage(0, "provider-error"), calls: 600 / topics });
      expect(await scanRpc(config)).toMatchObject({ apiError: true });
      expect(mAlc).toHaveBeenCalledTimes(topics);
    });
  });

  describe("Dwellir serial catch-up pacing", () => {
    function setup() {
      serve("gnosis", [dwellirEp("https://gnosis.invalid")], 20_000_180);
      mAlc.mockImplementation(async (_r, _a, _t, from, to, b) => { expect(to - from + 1).toBeLessThanOrEqual(9_000); b.count++; return emptyPage(to); });
      return makeConfig("gnosis", BOTH, 100);
    }

    it.each([[0, 97], [101, 95]])("batches Linea topics without an explorer head and dates %i blocks", async (n, pages) => {
      serve("linea", [dwellirEp("https://linea.invalid")], 20_000_000);
      const b = createBlacklistConfigBudget(makeBudget(600), { established: 0, onboarding: 5 }, true);
      mBlk.mockImplementationOnce(async (_, budget) => { budget.count++; return 20_000_000; });
      const logs = Array.from({ length: n }, (_, i) => ({
        ...mkLog(), blockNumber: "0x" + (i + 1).toString(16), transactionHash: "0x" + String(i).padStart(64, "0"),
        blockHash: TOPIC_B, transactionIndex: "0x0", removed: false,
      }));
      mAlc.mockImplementation(async (_r, _a, _t, from, to, budget) => {
        budget.count++;
        return { ...emptyPage(to), logs: from === 1 ? logs : [] };
      });
      mTs.mockImplementation(async (_, blocks, budget) => {
        const dated = blocks.slice(0, (budget.limit - budget.count) * 50);
        budget.count += Math.ceil(dated.length / 50);
        return new Map(dated.map(block => [block, 1000]));
      });
      const result = await scanRpc(makeConfig("linea", BOTH), undefined, b, true);
      expect(result).toMatchObject({ scannedToBlock: pages * 10_000, coveredTopicCount: 2,
        providerCalls: pages, failureSamples: ["behind-safe-head"] });
      expect(result.rows).toHaveLength(n);
      expect(mAlc.mock.calls[0][2]).toEqual([{ index: 0, value: BOTH }]);
    });
    it("starts only Robinhood onboarding at the official RPC's 100k window and never reads the recent-only node", async () => {
      const official = "https://rpc.mainnet.chain.robinhood.com", archive = "https://robinhood.n.dwellir.com";
      serve("robinhood", [pubEp("https://robinhood-rpc.publicnode.com"), pubEp(official), dwellirEp(archive)], 1_000_000);
      const firstPage = () => { const [url, , , from, to] = mAlc.mock.calls[0]; return [url, to - from + 1]; };
      const config = makeConfig("robinhood", BOTH, 4663);

      expect(await scanRpc(config, undefined, undefined, true)).toMatchObject({ coverageOutcome: "quiet" });
      expect(firstPage()).toEqual([official, 100_000]);
      expect(mAlc.mock.calls.every(([url]) => url === official)).toBe(true);

      mAlc.mockClear();
      await scanRpc(config);
      expect(firstPage()).toEqual([archive, 10_000]);

      for (const failure of ["head", "logs"]) {
        mAlc.mockClear(); mBlk.mockClear();
        mBlk.mockImplementation(async (url) => failure === "head" && url === official ? null : 1_000_000);
        mAlc.mockImplementation(async (url, _a, _t, from, to) => url === official ? gapPage(from - 1, "provider-error") : emptyPage(to));
        expect(await scanRpc(config, undefined, undefined, true)).toMatchObject({ apiError: false, coveredTopicCount: 2 });
        const pages = mAlc.mock.calls.filter(([url]) => url === archive);
        expect(pages.length).toBeGreaterThan(0);
        expect(pages.every(([, , , from, to]) => to - from < 10_000)).toBe(true);
        expect([...mAlc.mock.calls, ...mBlk.mock.calls].some(([url]) => url.includes("publicnode"))).toBe(false);
      }
    });

    it("reports an onboarding config's planned paging deadline as backlog and a spent run as exhausted", async () => {
      const config = setup();
      for (const [spent, label] of [[false, "behind-safe-head"], [true, "runtime-budget"]] as const) {
        const run = makeBudget(), budget = createBlacklistConfigBudget(run, { established: 0, onboarding: 0 }, true);
        mAlc.mockImplementationOnce(async (_r, _a, _t, _f, to) => {
          // The last config's paging deadline and the run's 60 s config window are the same instant.
          budget.deadlineMs = Date.now() + (spent ? -1 : 59_000);
          budget.catchUpDeadlineMs = Date.now() - 1;
          return emptyPage(to);
        });
        expect(await scanRpc(config, undefined, budget, true)).toMatchObject({
          scannedToBlock: 9_000, coverageOutcome: "incomplete", apiError: false, failureSamples: [label] });
      }
    });

    it("enforces 600-page cap, reserve stops, budget boundaries, mid-loop failures, and final short page", async () => {
      const config = setup();
      expect(await scanRpc(config, undefined, makeBudget(2_000))).toMatchObject({ scannedToBlock: 5_400_000, safeHead: 20_000_000, coverageOutcome: "incomplete", providerCalls: 600, coveredTopicCount: 2 });
      expect([mAlc.mock.calls.length, mEvm.mock.calls.length]).toEqual([600, 0]);
      for (const [i, call] of mAlc.mock.calls.entries()) expect([call[3], call[7]?.maxSplitCalls]).toEqual([i * 9_000 + 1, 600 - i]);

      for (const [kind, limit, count, calls, blk] of [
        ["subrequest", 600, 400, 100, 900_000],
        ["runtime", 600, 0, 100, 900_000],
        ["reserve", 600, 0, 450, 4_050_000],
      ] as const) {
        mAlc.mockClear(); const b = makeBudget(limit);
        if (count) b.subrequestBudget.count = count;
        if (kind === "runtime") b.deadlineMs = Date.now() + 200_000;
        expect(await scanRpc(config, undefined, b)).toMatchObject({ scannedToBlock: blk, coverageOutcome: "incomplete" });
        expect(mAlc).toHaveBeenCalledTimes(calls);
        if (kind === "reserve") expect(b.subrequestBudget.limit - b.subrequestBudget.count).toBe(150);
      }

      for (const boundary of ["subrequest", "deadline", "split-calls"] as const) {
        mAlc.mockClear(); mBlk.mockResolvedValue(9_244); const b = makeBudget();
        mAlc.mockImplementationOnce(async (_r, _a, _t, _f, to) => {
          if (boundary === "subrequest") b.subrequestBudget.count = b.subrequestBudget.limit;
          if (boundary === "deadline") b.deadlineMs = Date.now() - 1;
          return { ...emptyPage(to), calls: boundary === "split-calls" ? 600 : 1 };
        });
        const res = await scanRpc(config, undefined, b);
        expect(mAlc).toHaveBeenCalledTimes(1);
        // 64 blocks short: only the planned stop may read as a tolerated lag.
        expect(res).toMatchObject({ scannedToBlock: 9_000, safeHead: 9_064, coverageOutcome: "incomplete", apiError: false,
          failureSamples: [{ subrequest: "subrequest-budget-exhausted", deadline: "runtime-budget", "split-calls": "behind-safe-head" }[boundary]] });
      }
      mBlk.mockResolvedValue(20_000_180);

      for (const reason of ["subrequest-budget-exhausted", "split-call-cap", "runtime-budget"] as const) {
        mAlc.mockResolvedValueOnce(emptyPage(9_000)).mockResolvedValueOnce(gapPage(12_000, reason));
        expect(await scanRpc(config)).toMatchObject({ scannedToBlock: 12_000, coverageOutcome: "incomplete", apiError: false,
          failureSamples: reason === "split-call-cap" ? [reason, "behind-safe-head"] : [reason] });
      }

      for (const failure of ["partial", "null"] as const) {
        mAlc.mockClear();
        mAlc.mockResolvedValueOnce(emptyPage(9_000)).mockResolvedValueOnce(failure === "null" ? null : gapPage(9_000));
        expect(await scanRpc(config)).toMatchObject({ scannedToBlock: 9_000, coverageOutcome: "partial", apiError: true });
        expect(mAlc).toHaveBeenCalledTimes(2);
      }

      mAlc.mockClear(); mBlk.mockResolvedValue(10_180);
      expect(await scanRpc(config)).toMatchObject({ scannedToBlock: 10_000, safeHead: 10_000, coverageOutcome: "quiet", incomplete: false, apiError: false });
      expect(mAlc).toHaveBeenCalledTimes(2);
    });
  });

  it.each([null, "[]", "42"])("holds malformed state with prior %s for two scans then durably quarantines it without losing valid rows", async (priorValue) => {
    const { db, sqlite } = fixtures.open(), config = makeConfig(), valid = mkLog();
    if (priorValue != null) sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(`blacklist:decode-retry:${config.configKey}:0x69:${valid.transactionHash}:0x1`, priorValue, 0);
    mEvm.mockResolvedValue({ ...emptyPage(120), logs: [valid, { ...valid, blockNumber: "0x69", logIndex: "0x1", topics: [TOPIC_A] }] });
    const deadline = Date.now() + 600_000;
    for (let s = 1; s <= 3; s++) {
      const r = await scanExp(config, 100, 10_000, db, { ...makeBudget(), deadlineMs: deadline + s });
      expect([r.rows.map((x) => x.block_number), r.scannedToBlock]).toEqual([[100], s < 3 ? 104 : 120]);
    }
    expect(JSON.parse(String(sqlite.prepare("SELECT value FROM cache").get()!.value))).toMatchObject({ attempts: 3, quarantined: true, reason: "invalid-address", evidence: { blockNumber: "0x69" } });
  });

  it("bounds Arbitrum ranges, rejects cursor ahead, and advances only to shared minimum topic frontier", async () => {
    const from = 450_000_000, head = 482_000_000, to = from + 25_000_000 - 1, safeHead = getEvmSafeHead(42161, head);
    expect(await scanExp(makeConfig(), from, head)).toMatchObject({ scannedToBlock: safeHead, coverageOutcome: "quiet", incomplete: false });
    expect(mEvm.mock.calls.map((c) => [c[4], c[5]])).toEqual([[from - 345_600, to], [to + 1, safeHead]]);
    mEvm.mockClear();
    // Later windows are catch-up and yield to the shared runtime reserve.
    const arb = await scanExp(makeConfig(), from, head, mockD1(), { ...makeBudget(), deadlineMs: Date.now() + 200_000 });
    expect(mEvm).toHaveBeenCalledTimes(1);
    expect(mEvm).toHaveBeenCalledWith(42161, expect.any(String), TOPIC_A, "key", from - 345_600, to, 8, limiter, expect.any(Object), undefined, undefined, undefined, expect.any(Number));
    expect(arb).toMatchObject({ scannedToBlock: to, safeHead, coverageOutcome: "incomplete", incomplete: true, apiError: false,
      failureSamples: ["behind-safe-head"] });
    for (const [limit, ms, reason] of [[900, 50_000, "runtime-budget"], [1, 600_000, "subrequest-budget-exhausted"]] as const) {
      const b = { ...makeBudget(limit), deadlineMs: Date.now() + ms };
      mEvm.mockImplementationOnce(async (_c, _a, _t, _k, _f, end) => { b.subrequestBudget.count++; return emptyPage(end); });
      expect(await scanExp(makeConfig(), from, head, mockD1(), b)).toMatchObject({ scannedToBlock: to, apiError: false, failureSamples: [reason] });
    }

    mEvm.mockClear();
    expect(await scanExp(makeConfig(), 500_000_000, 482_000_000)).toMatchObject({ rows: [], scannedToBlock: null, coverageOutcome: "cursor_ahead", incomplete: true, apiError: true });
    expect(mEvm).not.toHaveBeenCalled();

    mEvm.mockResolvedValueOnce(emptyPage(120)).mockResolvedValueOnce({ ...gapPage(110, "provider-timeout"), calls: 3, maxDepth: 8 });
    expect(await scanExp(makeConfig("arbitrum", BOTH), 100, 10_000))
      .toMatchObject({ scannedToBlock: 110, coverageOutcome: "partial", topicCount: 2, coveredTopicCount: 2, providerCalls: 4, maxSplitDepth: 0, failureSamples: ["provider-timeout"] });
  });

  it("checkpoints bootstrap windows across budget stops and provider gaps", async () => {
    const config = { ...makeConfig("ethereum", BOTH), startBlock: 100, bootstrapWindows: [[100, 199], [200, 299]] as const };
    const scan = (from: number, b = makeBudget()) => scanExp(config, from, 10_000, mockD1(), b);
    const ranges = () => mEvm.mock.calls.map((c) => `${c[4]}-${c[5]}`);
    expect(await scan(150)).toMatchObject({ scannedToBlock: 9_550, coverageOutcome: "quiet", incomplete: false, providerCalls: 6 });
    expect(ranges()).toEqual(["100-199", "100-199", "200-299", "200-299", "300-9550", "300-9550"]);

    mEvm.mockClear();
    expect(await scan(100, { ...makeBudget(), minimumConfigWindowMs: 600_000 })).toMatchObject({ scannedToBlock: 199, coverageOutcome: "incomplete", incomplete: true, apiError: false });
    expect(ranges()).toEqual(["100-199", "100-199"]);

    mEvm.mockClear();
    mEvm.mockResolvedValueOnce(emptyPage(199)).mockResolvedValueOnce(emptyPage(199)).mockResolvedValueOnce({ ...gapPage(199, "max-recursion-depth"), calls: 9, maxDepth: 9 });
    expect(await scan(100)).toMatchObject({ scannedToBlock: 199, coverageOutcome: "partial", apiError: true, coveredTopicCount: 2, failureSamples: ["max-recursion-depth"] });

    const log = mkLog({ blockNumber: "0x96" });
    mEvm.mockResolvedValueOnce({ ...emptyPage(199), logs: [log] });
    expect(await scan(100)).toMatchObject({ rows: [{ block_number: 150 }], scannedToBlock: 9_550, coverageOutcome: "complete" });
    // A conflict confined to the second window still replays the whole range.
    for (const [a, b] of [[100, 100], [100, 200], [200, 200]]) {
      mEvm.mockImplementation(async (_c, _a, t, _k, from, to) => ({
        ...emptyPage(to), logs: from === (t === TOPIC_A ? a : b) ? [{ ...log, blockNumber: `0x${from!.toString(16)}`, topics: [t, ADDR_WORD] }] : [],
      }));
      expect(await scan(100)).toMatchObject({ rows: [], incomplete: true, scannedToBlock: 99, failureSamples: ["invalid-log-identity"] });
    }
    const b = makeBudget();
    mEvm.mockImplementation(async (...a) => { if (a[4] === 200) b.deadlineMs = 0; return emptyPage(a[5]); });
    expect(await scan(100, b)).toMatchObject({ scannedToBlock: 199, coverageOutcome: "incomplete", apiError: false });
  });

  it("keeps covered rows without advancing and recovers a missed topic on the next run", async () => {
    mEvm.mockResolvedValueOnce({ ...emptyPage(120), logs: [mkLog({ blockNumber: "0x6e" })] })
      .mockResolvedValueOnce(gapPage(99, "provider-error"))
      .mockResolvedValueOnce(emptyPage(120))
      .mockResolvedValueOnce({ ...emptyPage(120), logs: [mkLog({ topics: [TOPIC_B, ADDR_WORD], blockNumber: "0x73", timeStamp: "0x3e9", transactionHash: "0x" + "66".repeat(32) })] });
    const config = makeConfig("arbitrum", BOTH);
    const first = await scanExp(config, 100, 10_000);
    expect(first).toMatchObject({ scannedToBlock: 99, coverageOutcome: "missing_topic", coveredTopicCount: 1, maxBlock: 110 });
    expect(first.rows.map((r) => r.block_number)).toEqual([110]);
    const second = await scanExp(config, first.scannedToBlock! + 1, 10_000);
    expect(second).toMatchObject({ scannedToBlock: 120, coverageOutcome: "incomplete", coveredTopicCount: 2, maxBlock: 115 });
    expect(second.rows.map((r) => r.block_number)).toEqual([115]);
  });

  it("admits only consistent Base logs inside the requested range and rechecks the resolved head", async () => {
    const config = makeConfig("base"), rpcs = buildChainRpcs("key");
    mRpc.mockReturnValue(rpcs.get("base")); mBlk.mockResolvedValue(650); mTs.mockResolvedValue(new Map([[105, 1000]]));
    const log = { ...mkLog({ blockNumber: "0x69", transactionHash: TOPIC_B }), blockHash: TOPIC_A, transactionIndex: "0x0", removed: false };
    const scan = (logs: typeof log[]) => {
      mAlc.mockResolvedValue({ ...emptyPage(200), logs });
      return scanFrom(config, 100, rpcs);
    };
    expect(await scan([])).toMatchObject({ coverageOutcome: "quiet", scannedToBlock: 200 });
    for (const d of [{ removed: true }, { address: "0x" + "55".repeat(20) }, { blockNumber: "0x63" }, { blockNumber: "0xc9" }, { blockHash: "0xab" }, { logIndex: "0x1x" }, { transactionHash: "0xabc" }]) {
      expect(await scan([{ ...log, ...d }])).toMatchObject({ rows: [], incomplete: true, apiError: true, scannedToBlock: 99 });
    }
    for (const c of [{ topics: [TOPIC_A, TOPIC_B] }, { transactionHash: TOPIC_A }, { blockHash: TOPIC_B }, { logIndex: "0x1", transactionHash: TOPIC_A, transactionIndex: "0x00" }, { logIndex: "0x1", transactionIndex: "0x1" }, { logIndex: "0x1", blockNumber: "0x6a", blockHash: TOPIC_B }]) {
      expect(await scan([log, { ...log, ...c }])).toMatchObject({ rows: [], incomplete: true, scannedToBlock: 99 });
    }
    expect(mTs).not.toHaveBeenCalled();
    expect(await scan([log, { ...log, logIndex: "0x00" }, { ...log, logIndex: "0x1", transactionIndex: "0x00" }, { ...log, logIndex: "0x2", transactionIndex: "0x1", transactionHash: TOPIC_A }]))
      .toMatchObject({ rows: [{ id: `base-${TOPIC_B}-0x0` }, { id: `base-${TOPIC_B}-0x1` }, { id: `base-${TOPIC_A}-0x2` }], coverageOutcome: "complete" });
    mBlk.mockResolvedValue(549); expect(await scan([])).toMatchObject({ coverageOutcome: "quiet", scannedToBlock: 99 });
    mBlk.mockResolvedValue(548); expect(await scan([])).toMatchObject({ coverageOutcome: "cursor_ahead", safeHead: 98, incomplete: true, scannedToBlock: null });
  });

  it.each([true, false])("matches explorer/RPC zero IDs with timestamp coverage %s", async (tsKnown) => {
    const config = makeConfig(), { timeStamp, ...log } = mkLog({ blockNumber: "0x69" });
    mEvm.mockImplementation((await vi.importActual<typeof import("../../../lib/evm-logs")>("../../../lib/evm-logs")).fetchEvmLogsForTopicWithCompleteness);
    mockFetch([{ match: () => true, body: { status: "1", message: "OK", result: [{ ...log, logIndex: "0x", timeStamp }] } }]);
    const db = mockD1(), prepare = vi.spyOn(db, "prepare"), chainRpcs = buildChainRpcs("key");
    const scan = (k: string | null) => fetchEvmEventsIncremental(db, config, k, 100, new Map(), makeBudget(), limiter, undefined, chainRpcs, k ? 3_800 : null);
    try {
      const exp = await scan("key");
      expect(exp).toMatchObject({ coverageOutcome: "complete", scannedToBlock: 200, apiError: false, usedRpcLogs: false });
      expect(exp.rows[0]?.id).toBe(`arbitrum-${log.transactionHash}-0x0`);
      mRpc.mockReturnValue(chainRpcs.get("arbitrum")); mBlk.mockResolvedValue(3_800);
      mAlc.mockResolvedValue({ ...emptyPage(200), logs: [{ ...log, transactionIndex: "0x0", blockHash: "0x" + "66".repeat(32), removed: false }] });
      mTs.mockResolvedValue(new Map(tsKnown ? [[105, 1000]] : []));
      const rpc = await scan(null);
      expect(rpc).toMatchObject({ scannedToBlock: tsKnown ? 200 : 104, coverageOutcome: tsKnown ? "complete" : "partial", usedRpcLogs: true, failureSamples: tsKnown ? [] : ["missing-block-timestamp"] });
      expect([rpc.rows, prepare.mock.calls.length]).toEqual([tsKnown ? exp.rows : [], 0]);
      // Dating obeys the scan deadline: stopping there is the run's limit, not a provider failure.
      const budget = makeBudget(), { deadlineMs } = budget;
      mTs.mockImplementation(async (_u, _b, _s, options) => { expect(options?.deadlineMs).toBe(deadlineMs); budget.deadlineMs = 0; if (tsKnown) throw new Error("deadline"); return new Map(); });
      expect(await fetchEvmEventsIncremental(db, config, null, 100, new Map(), budget, limiter, undefined, chainRpcs, null))
        .toMatchObject({ rows: [], scannedToBlock: 104, coverageOutcome: "incomplete", apiError: false, failureSamples: ["runtime-budget"] });
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([50, -50])("keeps the original topic safe head when RPC fallback moves by %i blocks", async (delta) => {
    const config = makeConfig("arbitrum", BOTH), rpcs = new Map();
    const head = 10_000, origSafe = getEvmSafeHead(42161, head), availSafe = Math.min(origSafe, getEvmSafeHead(42161, head + delta));
    serve("arbitrum", [pubEp("https://arb.example")], head + delta);
    mEvm.mockResolvedValueOnce(emptyPage(origSafe)).mockResolvedValueOnce(gapPage(5_999));
    const res = await scanExp(config, 6_000, head, undefined, undefined, rpcs);
    expect([mEvm.mock.calls.map((c) => c[5]), mAlc.mock.calls[0]?.[4]]).toEqual([[origSafe, origSafe], availSafe]);
    expect(res).toMatchObject({ explorerOutcome: false, safeHead: origSafe, scannedToBlock: availSafe, coveredTopicCount: 2, apiError: false, usedRpcLogs: true, coverageOutcome: delta > 0 ? "quiet" : "incomplete", incomplete: delta < 0, failureSamples: delta > 0 ? [] : ["behind-safe-head"] });
    // A window that RPC finishes under its own head must not lower the target of the windows after it.
    mEvm.mockResolvedValue(gapPage(0));
    expect(await scanExp({ ...config, bootstrapWindows: [[6_000, 6_099]] }, 6_000, head, undefined, undefined, rpcs))
      .toMatchObject({ safeHead: origSafe, scannedToBlock: availSafe, incomplete: delta < 0 });
  });

  it("shares only successful endpoint heads and keeps cached heads behind the explorer gate", async () => {
    serve("arbitrum", [pubEp("https://arb.example")], 10_000);
    const providers = { explorerAllowed: false, rpcHeads: new Map() };
    mBlk.mockResolvedValueOnce(null);
    const scan = () => fetchEvmEventsIncremental(mockD1(), makeConfig("arbitrum", BOTH), "key", 6_000,
      new Map(), makeBudget(), limiter, undefined, new Map(), 10_000, false, providers);
    expect((await scan()).apiError).toBe(true);
    for (let i = 0; i < 2; i++) expect(await scan()).toMatchObject({ usedRpcLogs: true, apiError: false, explorerOutcome: undefined });
    expect([mBlk.mock.calls.length, mEvm.mock.calls.length]).toEqual([2, 0]);
  });

  it("handles RPC fallback on missing explorer head, primary failover, abort, and role-filtered logs", async () => {
    serve("arbitrum", [pubEp("https://arb.example")], 482_000_000);
    expect(await scanFrom(makeConfig(), 450_000_000)).toMatchObject({ coverageOutcome: "incomplete", usedRpcLogs: true });
    expect(mAlc.mock.calls[0]?.[4]).toBe(450_249_999);

    vi.clearAllMocks();
    serve("base", [alchemyEp("https://primary.example"), pubEp("https://fallback.example")], 1_000);
    mAlc.mockResolvedValueOnce({ ...gapPage(99, "split-limit"), calls: 9, maxDepth: 8 }).mockImplementationOnce(async (_u, _a, _t, _f, to) => emptyPage(to));
    expect(await scanFrom(makeConfig("base"), 100))
      .toMatchObject({ coverageOutcome: "quiet", usedRpcLogs: true, providerCalls: 10, maxSplitDepth: 8, failureSamples: ["primary-failover:split-limit"] });
    expect(mAlc.mock.calls.map((c) => c[0])).toEqual(["https://primary.example", "https://fallback.example"]);

    // A budget spent on the RPC head or an explorer split neither fails over nor blames the provider.
    const stop = { scannedToBlock: 99, incomplete: true, apiError: false, failureSamples: ["subrequest-budget-exhausted"] };
    mAlc.mockResolvedValueOnce(gapPage(99, "subrequest-budget-exhausted"));
    expect(await scanFrom(makeConfig("base"), 100)).toMatchObject(stop);
    for (const scannedToBlock of [99, 110]) {
      mEvm.mockResolvedValueOnce(gapPage(scannedToBlock, "budget-exhausted"));
      expect(await scanExp(makeConfig(), 100, 10_000, undefined, undefined, new Map())).toMatchObject({ ...stop, scannedToBlock });
    }

    const ctl = new AbortController(); ctl.abort(new Error("lease lost"));
    await expect(fetchEvmEventsIncremental(mockD1(), makeConfig(), "key", 100, new Map(), makeBudget(), limiter, ctl.signal, undefined, 1_000)).rejects.toThrow("lease lost");

    vi.clearAllMocks();
    const role = { index: 1 as const, value: "0x0a4af4bcc1942295207d9f047442ebdae6170a6e324850f758b14cf99b65c3bd" };
    const base = makeConfig("ethereum", BOTH, 1);
    const roleCfg = { ...base, events: base.events.map((e) => ({ ...e, indexedTopicFilter: role, addressTopicIndex: 2 })) };
    mEvm.mockResolvedValue(emptyPage(199));
    await scanExp(roleCfg, 100, 274);
    expect(mEvm.mock.calls.map((c) => [c[2], c[11]])).toEqual([[TOPIC_A, role], [TOPIC_B, role]]);

    vi.clearAllMocks();
    serve("ethereum", [alchemyEp("https://eth.invalid")], 274);
    mEvm.mockResolvedValue(gapPage(99, "etherscan-api-error"));
    mAlc.mockResolvedValue(emptyPage(199));
    await scanExp(roleCfg, 100, 274, undefined, undefined, new Map());
    expect(mAlc.mock.calls.map((c) => c[2])).toEqual([[{ index: 0, value: TOPIC_A }, role], [{ index: 0, value: TOPIC_B }, role]]);

    const singleRole = { ...roleCfg, events: [roleCfg.events[0]!] };
    const truncated = mkLog({ blockNumber: "0x69", topics: [TOPIC_A], transactionHash: "0x" + "77".repeat(32) });
    const unrelated = { ...truncated, topics: [TOPIC_A, TOPIC_A, ADDR_WORD, ADDR_WORD], blockNumber: "0x6a", transactionHash: "0x" + "88".repeat(32) };
    mEvm.mockResolvedValue({ ...emptyPage(199), logs: [unrelated] });
    expect(await scanExp(singleRole, 100, 274)).toMatchObject({ rows: [], failureSamples: [], scannedToBlock: 199 });
    mEvm.mockResolvedValue({ ...emptyPage(199), logs: [truncated] });
    expect(await scanExp(singleRole, 100, 274)).toMatchObject({ rows: [], scannedToBlock: 104, failureSamples: expect.arrayContaining(["invalid-log-identity"]) });
  });
});
