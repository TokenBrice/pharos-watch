import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { CHAIN_META } from "@shared/types/chain-identity";
import { getBlacklistConfigByKey, type ContractEventConfig } from "../../../lib/blacklist-contracts";

vi.mock("../../../lib/evm-logs", async (imp) => ({ ...await imp<typeof import("../../../lib/evm-logs")>(), fetchEvmLogsForTopicWithCompleteness: vi.fn() }));
vi.mock("../../../lib/alchemy-logs", async (imp) => ({ ...await imp<typeof import("../../../lib/alchemy-logs")>(), fetchAlchemyLogs: vi.fn(), getAlchemyBlockNumber: vi.fn(), resolveBlockTimestamps: vi.fn() }));
vi.mock("../../../lib/chain-registry", async (imp) => ({ ...await imp<typeof import("../../../lib/chain-registry")>(), getChainRpc: vi.fn() }));

import { fetchEvmEventsIncremental, getEvmSafeHead, shouldPreferRpcLogScan } from "../evm-source";
import { createBlacklistRunBudget } from "../../../lib/blacklist/run-budget";
import { fetchEvmLogsForTopicWithCompleteness } from "../../../lib/evm-logs";
import { fetchAlchemyLogs, getAlchemyBlockNumber, resolveBlockTimestamps } from "../../../lib/alchemy-logs";
import { buildChainRpcs, getChainRpc, type ChainRpcConfig } from "../../../lib/chain-registry";

const mEvm = vi.mocked(fetchEvmLogsForTopicWithCompleteness), mAlc = vi.mocked(fetchAlchemyLogs), mBlk = vi.mocked(getAlchemyBlockNumber);
const mTs = vi.mocked(resolveBlockTimestamps), mRpc = vi.mocked(getChainRpc);
const TOPIC_A = "0x" + "11".repeat(32), TOPIC_B = "0x" + "22".repeat(32), ADDR_WORD = "0x" + "00".repeat(12) + "33".repeat(20);
const CONTRACT = "0x" + "44".repeat(20), limiter = async <T>(fn: () => Promise<T>) => fn();

const makeConfig = (chainId = "arbitrum", topics = [TOPIC_A]): ContractEventConfig => ({
  configKey: `${chainId}-${CONTRACT}`,
  chain: { chainId, chainName: chainId === "arbitrum" ? "Arbitrum" : "Base", evmChainId: chainId === "arbitrum" ? 42161 : 8453, explorerUrl: "https://example.invalid", type: "evm" },
  stablecoinId: "usdc-circle", stablecoin: "USDC", contractAddress: CONTRACT, decimals: 6,
  events: topics.map((topicHash, i) => ({ signature: i === 0 ? "Blacklisted(address)" : "UnBlacklisted(address)", topicHash, eventType: i === 0 ? "blacklist" : "unblacklist", hasAmount: false })),
});
const makeBudget = () => createBlacklistRunBudget({ subrequestLimit: 900, runtimeBudgetMs: 600_000, minimumConfigWindowMs: 60_000 });
const emptyPage = (scannedToBlock: number) => ({ logs: [], complete: true, scannedToBlock, calls: 1, maxDepth: 0 });
const makeRpc = (chainId: string, endpoints: ChainRpcConfig["endpoints"]): ChainRpcConfig => ({ chainId, chainName: chainId, type: "evm", explorerUrl: "https://example.invalid", endpoints });
const pubEp = (url: string, o: Partial<ChainRpcConfig["endpoints"][number]> = {}) => ({ url, operator: "public" as const, keyed: false, position: "registry" as const, stateHistory: "archive" as const, logsHistory: "full" as const, ...o });
const scanRpc = (cfg: ContractEventConfig, rpcs: Map<string, ChainRpcConfig>, budget: ReturnType<typeof makeBudget>) =>
  fetchEvmEventsIncremental(mockD1(), cfg, null, 1, new Map(), budget, limiter, undefined, rpcs);
const scanExp = (cfg: ContractEventConfig, from: number, head: number, db: D1Database = mockD1(), budget = makeBudget()) =>
  fetchEvmEventsIncremental(db, cfg, "key", from, new Map(), budget, limiter, undefined, undefined, head);
const mkLog = (o: Record<string, unknown> = {}) => ({
  address: CONTRACT, topics: [TOPIC_A, ADDR_WORD], data: "0x", blockNumber: "0x64", timeStamp: "0x3e8", transactionHash: "0x" + "55".repeat(32), logIndex: "0x0", ...o,
});

describe("EVM blacklist contiguous coverage", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(() => fixtures.closeAll());
  beforeEach(() => {
    vi.clearAllMocks();
    mEvm.mockImplementation(async (_c, _a, _t, _k, _f, to) => emptyPage(to));
    mAlc.mockResolvedValue(emptyPage(1_000_000));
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
        .toBe(chainId !== "tron" && !["ethereum", "arbitrum", "polygon"].includes(chainId));
    }
    expect(shouldPreferRpcLogScan("tron")).toBe(false);
    for (const [id, cap, end] of [["xlayer", 100, 100], ["astar", 1024, 1024], ["linea", undefined, 10_000]] as const) {
      vi.clearAllMocks();
      const rpc = makeRpc(id, [pubEp(`https://${id}.x`, cap ? { maxLogBlockSpan: cap } : {})]);
      mRpc.mockReturnValue(rpc); mBlk.mockResolvedValue(500_000); mAlc.mockImplementation(async (_u, _a, _t, _f, to) => emptyPage(to));
      await scanRpc({ ...makeConfig(id), chain: { ...makeConfig(id).chain, chainId: id, evmChainId: 196 } }, new Map([[id, rpc]]), makeBudget());
      expect(mAlc.mock.calls[0]?.[4]).toBe(end);
    }
    vi.clearAllMocks();
    const polyRpc = makeRpc("polygon", [pubEp("https://poly.x", { operator: "alchemy", keyed: true })]);
    mRpc.mockReturnValue(polyRpc); mEvm.mockResolvedValue({ logs: [], complete: false, scannedToBlock: 0, calls: 1, maxDepth: 0 });
    mBlk.mockResolvedValue(11_250); mAlc.mockImplementation(async (_u, _a, _t, _f, to) => emptyPage(to));
    const polyCfg = { ...makeConfig("polygon"), chain: { ...makeConfig("polygon").chain, chainId: "polygon", chainName: "Polygon", evmChainId: 137 } };
    const polyRes = await scanRpc(polyCfg, new Map([["polygon", polyRpc]]), makeBudget());
    expect([mAlc.mock.calls[0]?.[3], mAlc.mock.calls[0]?.[4], polyRes.scannedToBlock, polyRes.incomplete]).toEqual([1, 10_800, 10_800, false]);
  });

  it.each([{ data: "malformed" }, { transactionHash: "malformed" }, { topics: ["malformed"] }])(
    "holds malformed explorer intake until durable exhaustion and recovers a transient peer: %j", async (defect) => {
      const { db, sqlite } = fixtures.open(), config = makeConfig(), valid = mkLog(), repaired = { ...valid, blockNumber: "0x69", logIndex: "0x1" };
      mEvm.mockResolvedValue({ logs: [valid], rejectedLogs: [{ ...repaired, ...defect }], validatedToBlock: 120, complete: false, scannedToBlock: 104, calls: 1, maxDepth: 0 });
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

  it.each([TOPIC_A, TOPIC_B])("never releases a conflicting explorer position through quarantine for %s", async (topic) => {
    const { db } = fixtures.open(), config = makeConfig("arbitrum", [TOPIC_A, TOPIC_B]), log = mkLog({ blockNumber: "0x69", transactionHash: TOPIC_A });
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

  it("advances Avalanche fallback faster than a moving six-hour safe head without exceeding per-call caps", async () => {
    const config = { ...makeConfig("avalanche"), chain: { ...makeConfig("avalanche").chain, evmChainId: 43114 } };
    const rpc = makeRpc("avalanche", [pubEp("https://avalanche.invalid")]), chainRpcs = new Map([["avalanche", rpc]]);
    mRpc.mockReturnValue(rpc);
    mAlc.mockImplementation(async (_r, _a, _t, from, to) => { expect(to - from + 1).toBeLessThanOrEqual(2_000); return emptyPage(to); });
    let cursor = 10_000, head = 100_000, prevLag = Infinity;
    for (let c = 0; c < 3; c++) {
      mBlk.mockResolvedValue(head);
      const before = mAlc.mock.calls.length;
      const res = await fetchEvmEventsIncremental(mockD1(), config, null, cursor + 1, new Map(), makeBudget(), limiter, undefined, chainRpcs);
      expect(res).toMatchObject({ coverageOutcome: "incomplete", failureSamples: expect.arrayContaining(["behind-safe-head"]) });
      expect([mAlc.mock.calls.length - before, res.scannedToBlock! > cursor]).toEqual([8, true]);
      const lag = res.safeHead! - res.scannedToBlock!;
      expect(lag).toBeLessThan(prevLag);
      prevLag = lag; cursor = res.scannedToBlock!; head += 10_800;
    }
  });

  describe("reviewed Dwellir blacklist log routing", () => {
    const ids = { arbitrum: 42161, base: 8453, optimism: 10, avalanche: 43114 } as const;
    function setup(chainId: keyof typeof ids, disabled = false, alchemy = true) {
      const config = makeConfig(chainId, [TOPIC_A, TOPIC_B]);
      config.chain.evmChainId = ids[chainId];
      const chainRpcs = buildChainRpcs(alchemy ? "alchemy" : undefined, undefined, { dwellirApiKey: "dwellir", dwellirRoutingDisabledChains: disabled ? new Set([chainId]) : undefined });
      mRpc.mockReturnValue(chainRpcs.get(chainId));
      mBlk.mockResolvedValue(chainId === "arbitrum" ? 20_003_600 : 20_000_450);
      mAlc.mockImplementation(async (_r, _a, _t, _f, to, b) => { b.count++; return emptyPage(to); });
      return { config, chainRpcs };
    }

    it.each(["arbitrum", "base", "optimism", "avalanche"] as const)(
      "scans %s Dwellir first in 10,000-block pages under the existing catch-up allowance", async (chainId) => {
        const { config, chainRpcs } = setup(chainId);
        const res = await scanRpc(config, chainRpcs, createBlacklistRunBudget({ subrequestLimit: 2_000, runtimeBudgetMs: 600_000 }));
        expect(fetchAlchemyLogs).toHaveBeenCalledTimes(600);
        for (const [i, call] of mAlc.mock.calls.entries()) {
          expect(call[0]).toContain(".n.dwellir.com");
          expect([call[3], call[4], call[7]?.maxSplitCalls]).toEqual([i * 10_000 + 1, (i + 1) * 10_000, 600 - i]);
        }
        expect(res).toMatchObject({ scannedToBlock: 6_000_000, safeHead: 20_000_000, coverageOutcome: "incomplete", providerCalls: chainId === "arbitrum" ? 601 : 600, coveredTopicCount: 2 });
      },
    );

    it.each(["base", "optimism", "avalanche"] as const)(
      "keeps %s's unconditional 100-page allowance when extension reserves are exhausted", async (chainId) => {
        const { config, chainRpcs } = setup(chainId), b = makeBudget();
        b.deadlineMs = Date.now() + 200_000;
        const res = await scanRpc(config, chainRpcs, b);
        expect([mAlc.mock.calls.length, res.scannedToBlock]).toEqual([100, 1_000_000]);
      },
    );

    it.each([["base", 500_000, 50_000], ["optimism", 500_000, 50_000], ["avalanche", 250_000, 2_000]] as const)(
      "retains %s incumbent page windows on rollback, failed Dwellir head, and failed Dwellir logs", async (chainId, alcWin, pubWin) => {
        for (const alc of [true, false]) {
          for (const fail of ["disabled", "head", "logs"] as const) {
            vi.clearAllMocks();
            const { config, chainRpcs } = setup(chainId, fail === "disabled", alc);
            if (fail === "head") mBlk.mockImplementation(async (u) => u.includes(".n.dwellir.com") ? null : 20_000_450);
            if (fail === "logs") mAlc.mockImplementation(async (u, _a, _t, from, to) => u.includes(".n.dwellir.com") ? { logs: [], complete: false, scannedToBlock: from - 1, calls: 1, maxDepth: 0, failureReason: "rpc-error" } : emptyPage(to));
            const res = await scanRpc(config, chainRpcs, makeBudget());
            const inc = mAlc.mock.calls.filter((c) => !c[0].includes(".n.dwellir.com"));
            expect(inc).toHaveLength(!alc && chainId === "avalanche" ? 8 : 1);
            for (const c of inc) expect([c[4] - c[3] + 1, c[7]?.maxSplitCalls]).toEqual([alc ? alcWin : pubWin, undefined]);
            expect(res.scannedToBlock).toBe(alc ? alcWin : chainId === "avalanche" ? 16_000 : pubWin);
          }
        }
      },
    );
  });

  describe("Dwellir serial catch-up pacing", () => {
    function setup() {
      const config = { ...makeConfig("gnosis", [TOPIC_A, TOPIC_B]), chain: { ...makeConfig("gnosis").chain, evmChainId: 100 } };
      const rpc = makeRpc("gnosis", [pubEp("https://gnosis.invalid", { operator: "dwellir", keyed: true, maxLogBlockSpan: 10_000 })]);
      mRpc.mockReturnValue(rpc); mBlk.mockResolvedValue(20_000_180);
      mAlc.mockImplementation(async (_r, _a, _t, from, to, b) => { expect(to - from + 1).toBeLessThanOrEqual(9_000); b.count++; return emptyPage(to); });
      return { config, chainRpcs: new Map([["gnosis", rpc]]) };
    }

    it("enforces 600-page cap, reserve stops, budget boundaries, mid-loop failures, and final short page", async () => {
      const { config, chainRpcs } = setup();
      expect(await scanRpc(config, chainRpcs, createBlacklistRunBudget({ subrequestLimit: 2_000, runtimeBudgetMs: 600_000 }))).toMatchObject({ scannedToBlock: 5_400_000, safeHead: 20_000_000, coverageOutcome: "incomplete", providerCalls: 600, coveredTopicCount: 2 });
      expect([mAlc.mock.calls.length, mEvm.mock.calls.length]).toEqual([600, 0]);
      for (const [i, call] of mAlc.mock.calls.entries()) expect([call[3], call[7]?.maxSplitCalls]).toEqual([i * 9_000 + 1, 600 - i]);

      for (const [kind, limit, count, calls, blk] of [
        ["subrequest", 600, 400, 100, 900_000],
        ["runtime", 600, 0, 100, 900_000],
        ["reserve", 600, 0, 450, 4_050_000],
      ] as const) {
        mAlc.mockClear(); const b = createBlacklistRunBudget({ subrequestLimit: limit, runtimeBudgetMs: 600_000, minimumConfigWindowMs: 60_000 });
        if (count) b.subrequestBudget.count = count;
        if (kind === "runtime") b.deadlineMs = Date.now() + 200_000;
        expect(await scanRpc(config, chainRpcs, b)).toMatchObject({ scannedToBlock: blk, coverageOutcome: "incomplete" });
        expect(mAlc).toHaveBeenCalledTimes(calls);
        if (kind === "reserve") expect(b.subrequestBudget.limit - b.subrequestBudget.count).toBe(150);
      }

      for (const boundary of ["subrequest", "deadline", "split-calls"] as const) {
        mAlc.mockClear(); const b = makeBudget();
        mAlc.mockImplementationOnce(async (_r, _a, _t, _f, to) => {
          if (boundary === "subrequest") b.subrequestBudget.count = b.subrequestBudget.limit;
          if (boundary === "deadline") b.deadlineMs = Date.now() - 1;
          return { logs: [], complete: true, scannedToBlock: to, calls: boundary === "split-calls" ? 600 : 1, maxDepth: 0 };
        });
        const res = await scanRpc(config, chainRpcs, b);
        expect([mAlc.mock.calls.length, res.scannedToBlock]).toEqual([1, 9_000]);
        expect(["quiet", "complete"]).not.toContain(res.coverageOutcome);
      }

      for (const failure of ["partial", "null"] as const) {
        mAlc.mockClear();
        mAlc.mockResolvedValueOnce(emptyPage(9_000)).mockResolvedValueOnce(failure === "null" ? null : { logs: [], complete: false, scannedToBlock: 9_000, calls: 1, maxDepth: 0 });
        expect(await scanRpc(config, chainRpcs, makeBudget())).toMatchObject({ scannedToBlock: 9_000, coverageOutcome: "partial", apiError: true });
        expect(mAlc).toHaveBeenCalledTimes(2);
      }

      mAlc.mockClear(); mBlk.mockResolvedValue(10_180);
      expect(await scanRpc(config, chainRpcs, makeBudget())).toMatchObject({ scannedToBlock: 10_000, safeHead: 10_000, coverageOutcome: "quiet", incomplete: false, apiError: false });
      expect(mAlc).toHaveBeenCalledTimes(2);
    });
  });

  it.each([null, "[]", "42"])("holds malformed state with prior %s for two scans then durably quarantines it without losing valid rows", async (priorValue) => {
    const { db, sqlite } = fixtures.open(), config = makeConfig(), valid = mkLog();
    if (priorValue != null) sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(`blacklist:decode-retry:${config.configKey}:0x69:${valid.transactionHash}:0x1`, priorValue, 0);
    mEvm.mockResolvedValue({ logs: [valid, { ...valid, blockNumber: "0x69", logIndex: "0x1", topics: [TOPIC_A] }], complete: true, scannedToBlock: 120, calls: 1, maxDepth: 0 });
    const deadline = Date.now() + 600_000;
    for (let s = 1; s <= 3; s++) {
      const r = await scanExp(config, 100, 10_000, db, { ...makeBudget(), deadlineMs: deadline + s });
      expect([r.rows.map((x) => x.block_number), r.scannedToBlock]).toEqual([[100], s < 3 ? 104 : 120]);
    }
    expect(JSON.parse(String(sqlite.prepare("SELECT value FROM cache").get()!.value))).toMatchObject({ attempts: 3, quarantined: true, reason: "invalid-address", evidence: { blockNumber: "0x69" } });
  });

  it("bounds Arbitrum ranges, rejects cursor ahead, and advances only to shared minimum topic frontier", async () => {
    const from = 450_000_000, head = 482_000_000, to = from + 25_000_000 - 1;
    const arb = await scanExp(makeConfig(), from, head);
    expect(mEvm).toHaveBeenCalledWith(42161, expect.any(String), TOPIC_A, "key", from - 345_600, to, 8, limiter, expect.any(Object), undefined, undefined, undefined, expect.any(Number));
    expect([to > 99_999_999, arb.incomplete, arb.failureSamples.includes("behind-safe-head")]).toEqual([true, true, true]);
    expect(arb).toMatchObject({ scannedToBlock: to, safeHead: getEvmSafeHead(42161, head), coverageOutcome: "incomplete" });

    mEvm.mockClear();
    expect(await scanExp(makeConfig(), 500_000_000, 482_000_000)).toMatchObject({ rows: [], scannedToBlock: null, coverageOutcome: "cursor_ahead", incomplete: true, apiError: true });
    expect(mEvm).not.toHaveBeenCalled();

    mEvm.mockResolvedValueOnce(emptyPage(120)).mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 110, calls: 3, maxDepth: 8, failureReason: "provider-timeout" });
    expect(await scanExp(makeConfig("arbitrum", [TOPIC_A, TOPIC_B]), 100, 10_000))
      .toMatchObject({ scannedToBlock: 110, coverageOutcome: "partial", topicCount: 2, coveredTopicCount: 2, providerCalls: 4, maxSplitDepth: 0, failureSamples: ["provider-timeout"] });
  });

  it("checkpoints bootstrap windows across budget stops and provider gaps", async () => {
    const config = { ...makeConfig("ethereum", [TOPIC_A, TOPIC_B]), startBlock: 100, bootstrapWindows: [[100, 199], [200, 299]] as const };
    const scan = (from: number, b = makeBudget()) => scanExp(config, from, 10_000, mockD1(), b);
    const ranges = () => mEvm.mock.calls.map((c) => `${c[4]}-${c[5]}`);
    expect(await scan(150)).toMatchObject({ scannedToBlock: 9_550, coverageOutcome: "quiet", incomplete: false, providerCalls: 6 });
    expect(ranges()).toEqual(["100-199", "100-199", "200-299", "200-299", "300-9550", "300-9550"]);

    mEvm.mockClear();
    expect(await scan(100, { ...makeBudget(), minimumConfigWindowMs: 600_000 })).toMatchObject({ scannedToBlock: 199, coverageOutcome: "incomplete", incomplete: true, apiError: false });
    expect(ranges()).toEqual(["100-199", "100-199"]);

    mEvm.mockClear();
    mEvm.mockResolvedValueOnce(emptyPage(199)).mockResolvedValueOnce(emptyPage(199)).mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 199, calls: 9, maxDepth: 9, failureReason: "max-recursion-depth" });
    expect(await scan(100)).toMatchObject({ scannedToBlock: 199, coverageOutcome: "partial", apiError: true, coveredTopicCount: 2, failureSamples: ["max-recursion-depth"] });

    const log = mkLog({ blockNumber: "0x96" });
    mEvm.mockResolvedValueOnce({ logs: [log], complete: true, scannedToBlock: 199, calls: 1, maxDepth: 0 });
    expect(await scan(100)).toMatchObject({ rows: [{ block_number: 150 }], scannedToBlock: 9_550, coverageOutcome: "complete" });
    for (const same of [true, false]) {
      mEvm.mockImplementation(async (_c, _a, t, _k, from, to) => ({
        logs: t === TOPIC_A && from === 100 ? [log] : t === TOPIC_B && from === (same ? 100 : 200) ? [{ ...log, blockNumber: same ? log.blockNumber : "0xc8", topics: [TOPIC_B, ADDR_WORD] }] : [],
        complete: true, scannedToBlock: to, calls: 1, maxDepth: 0,
      }));
      expect(await scan(100)).toMatchObject({ rows: [], incomplete: true, scannedToBlock: 99, failureSamples: ["invalid-log-identity"] });
    }
    const b = makeBudget();
    mEvm.mockImplementation(async (...a) => { if (a[4] === 200) b.deadlineMs = 0; return emptyPage(a[5]); });
    expect(await scan(100, b)).toMatchObject({ scannedToBlock: 199, coverageOutcome: "incomplete", apiError: false });
  });

  it("keeps covered rows without advancing and recovers a missed topic on the next run", async () => {
    mEvm.mockResolvedValueOnce({ ...emptyPage(120), logs: [mkLog({ blockNumber: "0x6e" })] })
      .mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 99, calls: 1, maxDepth: 0, failureReason: "provider-error" })
      .mockResolvedValueOnce(emptyPage(120))
      .mockResolvedValueOnce({ ...emptyPage(120), logs: [mkLog({ topics: [TOPIC_B, ADDR_WORD], blockNumber: "0x73", timeStamp: "0x3e9", transactionHash: "0x" + "66".repeat(32) })] });
    const config = makeConfig("arbitrum", [TOPIC_A, TOPIC_B]);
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
    const log = { address: CONTRACT, topics: [TOPIC_A, ADDR_WORD], data: "0x", blockNumber: "0x69", transactionHash: TOPIC_B, logIndex: "0x0", blockHash: TOPIC_A, transactionIndex: "0x0", removed: false };
    const scan = (logs: typeof log[]) => {
      mAlc.mockResolvedValue({ logs, complete: true, scannedToBlock: 200, calls: 1, maxDepth: 0 });
      return fetchEvmEventsIncremental(mockD1(), config, null, 100, new Map(), makeBudget(), limiter, undefined, rpcs);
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
    const config = makeConfig(), log = { address: CONTRACT, topics: [TOPIC_A, ADDR_WORD], data: "0x", blockNumber: "0x69", transactionHash: "0x" + "55".repeat(32), logIndex: "0x0" };
    mEvm.mockImplementation((await vi.importActual<typeof import("../../../lib/evm-logs")>("../../../lib/evm-logs")).fetchEvmLogsForTopicWithCompleteness);
    mockFetch([{ match: () => true, body: { status: "1", message: "OK", result: [{ ...log, logIndex: "0x", timeStamp: "0x3e8" }] } }]);
    const db = mockD1(), prepare = vi.spyOn(db, "prepare"), chainRpcs = buildChainRpcs("key");
    const scan = (k: string | null) => fetchEvmEventsIncremental(db, config, k, 100, new Map(), makeBudget(), limiter, undefined, chainRpcs, k ? 3_800 : null);
    try {
      const exp = await scan("key");
      expect(exp).toMatchObject({ coverageOutcome: "complete", scannedToBlock: 200, apiError: false, usedRpcLogs: false });
      expect(exp.rows[0]?.id).toBe(`arbitrum-${log.transactionHash}-0x0`);
      mRpc.mockReturnValue(chainRpcs.get("arbitrum")); mBlk.mockResolvedValue(3_800);
      mAlc.mockResolvedValue({ logs: [{ ...log, transactionIndex: "0x0", blockHash: "0x" + "66".repeat(32), removed: false }], complete: true, scannedToBlock: 200, calls: 1, maxDepth: 0 });
      mTs.mockResolvedValue(new Map(tsKnown ? [[105, 1000]] : []));
      const rpc = await scan(null);
      expect(rpc).toMatchObject({ scannedToBlock: tsKnown ? 200 : 104, coverageOutcome: tsKnown ? "complete" : "partial", usedRpcLogs: true, failureSamples: tsKnown ? [] : ["missing-block-timestamp"] });
      expect([rpc.rows, prepare.mock.calls.length]).toEqual([tsKnown ? exp.rows : [], 0]);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([50, -50])("keeps the original topic safe head when RPC fallback moves by %i blocks", async (delta) => {
    const config = makeConfig("arbitrum", [TOPIC_A, TOPIC_B]), rpc = makeRpc("arbitrum", [pubEp("https://arb.example")]);
    const head = 10_000, origSafe = getEvmSafeHead(42161, head), availSafe = Math.min(origSafe, getEvmSafeHead(42161, head + delta));
    mRpc.mockReturnValue(rpc); mBlk.mockResolvedValue(head + delta);
    mEvm.mockResolvedValueOnce(emptyPage(origSafe)).mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 5_999, calls: 1, maxDepth: 0 });
    mAlc.mockImplementation(async (_u, _a, _t, _f, to) => emptyPage(to));
    const res = await fetchEvmEventsIncremental(mockD1(), config, "key", 6_000, new Map(), makeBudget(), limiter, undefined, new Map([["arbitrum", rpc]]), head);
    expect([mEvm.mock.calls.map((c) => c[5]), mAlc.mock.calls[0]?.[4]]).toEqual([[origSafe, origSafe], availSafe]);
    expect(res).toMatchObject({ safeHead: origSafe, scannedToBlock: availSafe, coveredTopicCount: 2, apiError: false, usedRpcLogs: true, coverageOutcome: delta > 0 ? "quiet" : "incomplete", incomplete: delta < 0, failureSamples: delta > 0 ? [] : ["behind-safe-head"] });
  });

  it("handles RPC fallback on missing explorer head, primary failover, abort, and role-filtered logs", async () => {
    const arbRpc = makeRpc("arbitrum", [pubEp("https://arb.example")]);
    mRpc.mockReturnValue(arbRpc); mBlk.mockResolvedValue(482_000_000); mAlc.mockImplementation(async (_u, _a, _t, _f, to) => emptyPage(to));
    expect(await fetchEvmEventsIncremental(mockD1(), makeConfig("arbitrum"), null, 450_000_000, new Map(), makeBudget(), limiter, undefined, new Map([["arbitrum", arbRpc]]), null)).toMatchObject({ coverageOutcome: "incomplete", usedRpcLogs: true });
    expect(mAlc.mock.calls[0]?.[4]).toBe(450_249_999);

    vi.clearAllMocks();
    const baseRpc = makeRpc("base", [pubEp("https://primary.example", { operator: "alchemy", keyed: true }), pubEp("https://fallback.example")]);
    mRpc.mockReturnValue(baseRpc); mBlk.mockResolvedValue(1_000);
    mAlc.mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 99, calls: 9, maxDepth: 8, failureReason: "split-limit" }).mockImplementationOnce(async (_u, _a, _t, _f, to) => emptyPage(to));
    expect(await fetchEvmEventsIncremental(mockD1(), makeConfig("base"), null, 100, new Map(), makeBudget(), limiter, undefined, new Map([["base", baseRpc]])))
      .toMatchObject({ coverageOutcome: "quiet", usedRpcLogs: true, providerCalls: 10, maxSplitDepth: 8, failureSamples: ["primary-failover:split-limit"] });
    expect(mAlc.mock.calls.map((c) => c[0])).toEqual(["https://primary.example", "https://fallback.example"]);

    const ctl = new AbortController(); ctl.abort(new Error("lease lost"));
    await expect(fetchEvmEventsIncremental(mockD1(), makeConfig(), "key", 100, new Map(), makeBudget(), limiter, ctl.signal, undefined, 1_000)).rejects.toThrow("lease lost");

    vi.clearAllMocks();
    const role = { index: 1 as const, value: "0x0a4af4bcc1942295207d9f047442ebdae6170a6e324850f758b14cf99b65c3bd" };
    const base = makeConfig("ethereum", [TOPIC_A, TOPIC_B]);
    const roleCfg = { ...base, chain: { ...base.chain, evmChainId: 1 }, events: base.events.map((e) => ({ ...e, indexedTopicFilter: role, addressTopicIndex: 2 })) };
    mEvm.mockResolvedValue(emptyPage(199));
    await scanExp(roleCfg, 100, 274);
    expect(mEvm.mock.calls.map((c) => [c[2], c[11]])).toEqual([[TOPIC_A, role], [TOPIC_B, role]]);

    vi.clearAllMocks();
    const ethRpc = makeRpc("ethereum", [pubEp("https://eth.invalid", { operator: "alchemy", keyed: true })]);
    mRpc.mockReturnValue(ethRpc); mBlk.mockResolvedValue(274);
    mEvm.mockResolvedValue({ logs: [], complete: false, scannedToBlock: 99, calls: 1, maxDepth: 0, failureReason: "etherscan-api-error" });
    mAlc.mockResolvedValue(emptyPage(199));
    await fetchEvmEventsIncremental(mockD1(), roleCfg, "key", 100, new Map(), makeBudget(), limiter, undefined, new Map([["ethereum", ethRpc]]), 274);
    expect(mAlc.mock.calls.map((c) => c[2])).toEqual([[{ index: 0, value: TOPIC_A }, role], [{ index: 0, value: TOPIC_B }, role]]);

    const singleRole = { ...roleCfg, events: [roleCfg.events[0]!] };
    const truncated = mkLog({ blockNumber: "0x69", topics: [TOPIC_A], transactionHash: "0x" + "77".repeat(32) });
    const unrelated = { ...truncated, topics: [TOPIC_A, TOPIC_A, ADDR_WORD, ADDR_WORD], blockNumber: "0x6a", transactionHash: "0x" + "88".repeat(32) };
    mEvm.mockResolvedValue({ logs: [unrelated], complete: true, scannedToBlock: 199, calls: 1, maxDepth: 0 });
    expect(await scanExp(singleRole, 100, 274)).toMatchObject({ rows: [], failureSamples: [], scannedToBlock: 199 });
    mEvm.mockResolvedValue({ logs: [truncated], complete: true, scannedToBlock: 199, calls: 1, maxDepth: 0 });
    expect(await scanExp(singleRole, 100, 274)).toMatchObject({ rows: [], scannedToBlock: 104, failureSamples: expect.arrayContaining(["invalid-log-identity"]) });
  });
});
