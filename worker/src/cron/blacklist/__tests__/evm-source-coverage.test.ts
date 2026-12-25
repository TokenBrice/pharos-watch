import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { getBlacklistConfigByKey, type ContractEventConfig } from "../../../lib/blacklist-contracts";

vi.mock("../../../lib/evm-logs", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../lib/evm-logs")>();
  return {
    ...original,
    fetchEvmLogsForTopicWithCompleteness: vi.fn(),
  };
});

vi.mock("../../../lib/alchemy-logs", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../lib/alchemy-logs")>();
  return {
    ...original,
    fetchAlchemyLogs: vi.fn(),
    getAlchemyBlockNumber: vi.fn(),
    resolveBlockTimestamps: vi.fn(),
  };
});

vi.mock("../../../lib/chain-registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../lib/chain-registry")>();
  return {
    ...original,
    getChainRpc: vi.fn(),
  };
});

import {
  DEFAULT_RPC_LOG_SCAN_WINDOW,
  EXPLORER_PRIMARY_CHAIN_IDS,
  EXPLORER_LOG_SCAN_WINDOWS,
  fetchEvmEventsIncremental,
  getEvmSafeHead,
  shouldPreferRpcLogScan,
} from "../evm-source";
import { createBlacklistRunBudget } from "../../../lib/blacklist/run-budget";
import { fetchEvmLogsForTopicWithCompleteness } from "../../../lib/evm-logs";
import { fetchAlchemyLogs, getAlchemyBlockNumber, resolveBlockTimestamps } from "../../../lib/alchemy-logs";
import { buildChainRpcs, getChainRpc, type ChainRpcConfig } from "../../../lib/chain-registry";

const TOPIC_A = "0x" + "11".repeat(32);
const TOPIC_B = "0x" + "22".repeat(32);
const ADDRESS_WORD = "0x" + "00".repeat(12) + "33".repeat(20);

function makeConfig(chainId = "arbitrum", topics = [TOPIC_A]): ContractEventConfig {
  return {
    configKey: `${chainId}-0x${"44".repeat(20)}`,
    chain: {
      chainId,
      chainName: chainId === "arbitrum" ? "Arbitrum" : "Base",
      evmChainId: chainId === "arbitrum" ? 42161 : 8453,
      explorerUrl: "https://example.invalid",
      type: "evm",
    },
    stablecoinId: "usdc-circle",
    stablecoin: "USDC",
    contractAddress: "0x" + "44".repeat(20),
    decimals: 6,
    events: topics.map((topicHash, index) => ({
      signature: index === 0 ? "Blacklisted(address)" : "UnBlacklisted(address)",
      topicHash,
      eventType: index === 0 ? "blacklist" : "unblacklist",
      hasAmount: false,
    })),
  };
}

function makeBudget() {
  return createBlacklistRunBudget({
    subrequestLimit: 900,
    runtimeBudgetMs: 600_000,
    minimumConfigWindowMs: 60_000,
  });
}

function emptyPageThrough(scannedToBlock: number) {
  return { logs: [], complete: true, scannedToBlock, calls: 1, maxDepth: 0 };
}

function scanRpc(
  config: ContractEventConfig,
  chainRpcs: Map<string, ChainRpcConfig>,
  budget: ReturnType<typeof makeBudget>,
) {
  return fetchEvmEventsIncremental(mockD1(), config, null, 1, new Map(), budget, limiter, undefined, chainRpcs);
}

function scanExplorer(config: ContractEventConfig, fromBlock: number, chainHead: number) {
  return fetchEvmEventsIncremental(mockD1(), config, "key", fromBlock, new Map(), makeBudget(), limiter, undefined, undefined, chainHead);
}

const limiter = async <T>(fn: () => Promise<T>) => fn();

describe("EVM blacklist contiguous coverage", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(() => fixtures.closeAll());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(
      async (_chain, _address, _topic, _key, _from, toBlock) => emptyPageThrough(toBlock),
    );
    vi.mocked(fetchAlchemyLogs).mockResolvedValue(emptyPageThrough(1_000_000));
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(1_000_000);
    vi.mocked(resolveBlockTimestamps).mockResolvedValue(new Map());
    vi.mocked(getChainRpc).mockReturnValue(undefined);
  });

  it("derives the 15-minute safe head from reviewed nominal block intervals", () => {
    expect(getEvmSafeHead(56, 10_000)).toBe(8_000); // BSC 0.45 s after Fermi: 2,000 blocks.
    expect(getEvmSafeHead(1, 10_000)).toBe(9_925);
    expect(getEvmSafeHead(8453, 10_000)).toBe(9_550); // Base keeps its 2 s canonical block.
    expect(getEvmSafeHead(999_999_999, 10_000)).toBe(9_550); // Unreviewed chains keep 2 s.
    expect(getEvmSafeHead(56, 1_000)).toBe(0);
  });

  it("inverts RPC log preference and caps default spans", async () => {
    expect([[...EXPLORER_PRIMARY_CHAIN_IDS].sort(), ["ethereum", "arbitrum", "polygon", "tron", "base", "linea", "xlayer"].map(shouldPreferRpcLogScan)])
      .toEqual([["arbitrum", "ethereum", "polygon"], [false, false, false, false, true, true, true]]);
    for (const [id, cap, end] of [["xlayer", 100, 100], ["astar", 1024, 1024], ["linea", undefined, DEFAULT_RPC_LOG_SCAN_WINDOW.fallback]] as const) {
      vi.clearAllMocks();
      const rpc: ChainRpcConfig = { chainId: id, chainName: id, type: "evm", explorerUrl: "https://x", endpoints: [{ url: `https://${id}.x`, operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full", ...(cap ? { maxLogBlockSpan: cap } : {}) }] };
      vi.mocked(getChainRpc).mockReturnValue(rpc);
      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(500_000);
      vi.mocked(fetchAlchemyLogs).mockImplementation(async (_u, _a, _t, _f, to) => emptyPageThrough(to));
      await scanRpc({ ...makeConfig(id), chain: { ...makeConfig(id).chain, chainId: id, evmChainId: 196 } }, new Map([[id, rpc]]), makeBudget());
      expect(vi.mocked(fetchAlchemyLogs).mock.calls[0]?.[4]).toBe(end);
    }
  });

  it.each([{ data: "malformed" }, { transactionHash: "malformed" }, { topics: ["malformed"] }])(
    "holds malformed explorer intake until durable exhaustion and recovers a transient peer: %j", async (defect) => {
      const { db, sqlite } = fixtures.open();
      const config = makeConfig();
      const valid = { address: config.contractAddress, topics: [TOPIC_A, ADDRESS_WORD], data: "0x",
        blockNumber: "0x64", timeStamp: "0x3e8", transactionHash: "0x" + "55".repeat(32), logIndex: "0x0" };
      const repaired = { ...valid, blockNumber: "0x69", logIndex: "0x1" };
      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValue({
        logs: [valid], rejectedLogs: [{ ...repaired, ...defect }], validatedToBlock: 120,
        complete: false, scannedToBlock: 104, calls: 1, maxDepth: 0,
      });
      const first = await fetchEvmEventsIncremental(db, config, "key", 100, new Map(), makeBudget(), limiter, undefined, undefined, 10_000);
      expect(first.scannedToBlock).toBe(104);
      expect(first.rows).toHaveLength(1);
      expect(first.failureSamples).toContain("invalid-log-identity");
      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValueOnce({
        ...emptyPageThrough(120), logs: [repaired],
      });
      const second = await fetchEvmEventsIncremental(db, config, "key", 105, new Map(), makeBudget(), limiter, undefined, undefined, 10_000);
      expect(second.scannedToBlock).toBe(120);
      expect(second.rows.map((row) => row.block_number)).toContain(105);
      for (let scan = 2; scan <= 3; scan++) {
        const result = await fetchEvmEventsIncremental(db, config, "key", 100, new Map(),
          { ...makeBudget(), deadlineMs: Date.now() + 600_000 + scan * 100 }, limiter, undefined, undefined, 10_000);
        expect(result.scannedToBlock).toBe(scan < 3 ? 104 : 120);
      }
      expect(JSON.parse(String(sqlite.prepare("SELECT value FROM cache").get()!.value))).toMatchObject({
        attempts: 3, disposition: "decode-retry-exhausted",
      });
    },
  );

  it.each([TOPIC_A, TOPIC_B])("never releases a conflicting explorer position through quarantine for %s", async (topic) => {
    const { db } = fixtures.open();
    const config = makeConfig("arbitrum", [TOPIC_A, TOPIC_B]);
    const log = { address: config.contractAddress, topics: [TOPIC_A, ADDRESS_WORD], data: "0x",
      blockNumber: "0x69", timeStamp: "0x3e8", transactionHash: TOPIC_A, logIndex: "0x0" };
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(async (_chain, _address, query) => ({
      ...emptyPageThrough(200), logs: query === TOPIC_A ? [log] : [],
      ...(query === topic && { complete: false, scannedToBlock: 104, validatedToBlock: 200,
        rejectedLogs: [{ ...log, topics: [topic, ADDRESS_WORD], logIndex: "0x00", transactionHash: TOPIC_B, timeStamp: "bad" }] }),
    }));
    const budget = makeBudget();
    for (let scan = 1; scan <= 3; scan++) {
      const result = await fetchEvmEventsIncremental(db, config, "key", 100, new Map(),
        { ...budget, deadlineMs: budget.deadlineMs + scan }, limiter, undefined, undefined, 3_800);
      expect(result).toMatchObject({ rows: [], scannedToBlock: 99, coverageOutcome: "incomplete",
        failureSamples: ["invalid-log-identity"] });
    }
  });

  it("admits USDT freeze 0x7cb9f8e6 from a later read after an empty explorer answer let the cursor pass block 25368241", async () => {
    const config = getBlacklistConfigByKey("ethereum-0xdac17f958d2ee523a2206206994597c13d831ec7")!;
    const freeze = { address: config.contractAddress, data: "0x", logIndex: "0x171", blockNumber: "0x18316b1",
      topics: [config.events[0]!.topicHash, "0x00000000000000000000000080b40a60d5d706b7964a9a06960b34f937789c20"],
      timeStamp: "0x6a3843df", transactionHash: "0x7cb9f8e6d729f46162c96b58be38dfeb5194aa9da8770cb581e25b68b7a0fbc5" };
    const missed = await scanExplorer(config, 25_367_900, 25_368_400);
    expect(missed).toMatchObject({ rows: [], coverageOutcome: "quiet", scannedToBlock: 25_368_325, providerCalls: 3 });

    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(async (_chain, _address, topic, _key, from, to) => ({
      ...emptyPageThrough(to), logs: topic === freeze.topics[0] && from <= 25_368_241 ? [freeze] : [],
    }));
    const later = await scanExplorer(config, 25_368_326, 25_370_200);
    expect(later).toMatchObject({ scannedToBlock: 25_370_125, providerCalls: 3, rows: [{
      id: `ethereum-${freeze.transactionHash}-0x171`, block_number: 25_368_241, timestamp: 1_782_072_287,
      address: "0x80b40a60d5d706b7964a9a06960b34f937789c20" }] });
    // An unusable copy of it does not hold back the blocks ahead of the cursor.
    freeze.timeStamp = "0x0";
    expect(await scanExplorer(config, 25_368_326, 25_370_200)).toMatchObject({ scannedToBlock: 25_370_125, rows: [] });
    // The overlap is one day of nominal blocks, never below the deployment block.
    expect(vi.mocked(fetchEvmLogsForTopicWithCompleteness).mock.calls.at(-1)![4]).toBe(25_368_326 - 7_200);
    await scanExplorer({ ...config, startBlock: 25_368_000 }, 25_368_326, 25_370_200);
    expect(vi.mocked(fetchEvmLogsForTopicWithCompleteness).mock.calls.at(-1)![4]).toBe(25_368_000);

    // An overlap past the result cap is not split: the blocks ahead of the cursor are read alone.
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(async (_chain, _address, _topic, _key, from, to, depth) =>
      from < 25_368_326 ? { ...emptyPageThrough(from - 1), complete: false, maxDepth: depth + 1, failureReason: "max-recursion-depth" }
        : { ...emptyPageThrough(to), maxDepth: 2 });
    expect(await scanExplorer(config, 25_368_326, 25_370_200))
      .toMatchObject({ scannedToBlock: 25_370_125, coverageOutcome: "quiet", providerCalls: 6, maxSplitDepth: 2 });
  });

  it("advances Avalanche fallback faster than a moving six-hour safe head without exceeding per-call caps", async () => {
    const config = { ...makeConfig("avalanche"), chain: { ...makeConfig("avalanche").chain, evmChainId: 43114 } };
    const rpc: ChainRpcConfig = {
      chainId: "avalanche", chainName: "Avalanche", type: "evm", explorerUrl: "https://example.invalid",
      endpoints: [{ url: "https://avalanche.invalid", operator: "public", keyed: false,
        position: "registry", stateHistory: "archive", logsHistory: "full" }],
    };
    const chainRpcs = new Map([["avalanche", rpc]]);
    vi.mocked(getChainRpc).mockReturnValue(rpc);
    vi.mocked(fetchAlchemyLogs).mockImplementation(async (_rpc, _address, _topics, from, to) => {
      expect(to - from + 1).toBeLessThanOrEqual(2_000);
      return emptyPageThrough(to);
    });
    let cursor = 10_000;
    let head = 100_000;
    let previousLag = Infinity;
    for (let cycle = 0; cycle < 3; cycle++) {
      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(head);
      const callsBefore = vi.mocked(fetchAlchemyLogs).mock.calls.length;
      const result = await fetchEvmEventsIncremental(
        mockD1(), config, null, cursor + 1, new Map(), makeBudget(), limiter, undefined, chainRpcs,
      );
      expect(result.coverageOutcome).toBe("incomplete");
      expect(result.failureSamples).toContain("behind-safe-head");
      expect(vi.mocked(fetchAlchemyLogs).mock.calls.length - callsBefore).toBe(8);
      expect(result.scannedToBlock).toBeGreaterThan(cursor);
      const lag = result.safeHead! - result.scannedToBlock!;
      expect(lag).toBeLessThan(previousLag);
      previousLag = lag;
      cursor = result.scannedToBlock!;
      head += 10_800;
    }
  });

  describe("reviewed Dwellir blacklist log routing", () => {
    function setup(chainId: "arbitrum" | "base" | "optimism" | "avalanche", disabled = false, alchemy = true) {
      const config = makeConfig(chainId, [TOPIC_A, TOPIC_B]);
      config.chain.evmChainId = chainId === "arbitrum" ? 42161 : chainId === "base" ? 8453 : chainId === "optimism" ? 10 : 43114;
      const chainRpcs = buildChainRpcs(alchemy ? "alchemy" : undefined, undefined, {
        dwellirApiKey: "dwellir", dwellirRoutingDisabledChains: disabled ? new Set([chainId]) : undefined,
      });
      vi.mocked(getChainRpc).mockReturnValue(chainRpcs.get(chainId));
      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(chainId === "arbitrum" ? 20_003_600 : 20_000_450);
      vi.mocked(fetchAlchemyLogs).mockImplementation(async (_rpc, _address, _topics, _from, to, budget) => {
        budget.count++;
        return emptyPageThrough(to);
      });
      return { config, chainRpcs };
    }

    it.each(["arbitrum", "base", "optimism", "avalanche"] as const)(
      "scans %s Dwellir first in 10,000-block pages under the existing catch-up allowance", async (chainId) => {
        const { config, chainRpcs } = setup(chainId);
        const budget = createBlacklistRunBudget({ subrequestLimit: 2_000, runtimeBudgetMs: 600_000 });
        const result = await scanRpc(config, chainRpcs, budget);
        expect(fetchAlchemyLogs).toHaveBeenCalledTimes(600);
        for (const [index, call] of vi.mocked(fetchAlchemyLogs).mock.calls.entries()) {
          expect(call[0]).toContain(".n.dwellir.com");
          expect(call[3]).toBe(index * 10_000 + 1);
          expect(call[4]).toBe((index + 1) * 10_000);
          expect(call[7]?.maxSplitCalls).toBe(600 - index);
        }
        expect(result).toMatchObject({ scannedToBlock: 6_000_000, safeHead: 20_000_000,
          coverageOutcome: "incomplete", providerCalls: chainId === "arbitrum" ? 601 : 600, coveredTopicCount: 2 });
      },
    );

    it.each(["base", "optimism", "avalanche"] as const)(
      "keeps %s's unconditional 100-page allowance when extension reserves are exhausted", async (chainId) => {
        const { config, chainRpcs } = setup(chainId);
        const budget = makeBudget();
        budget.deadlineMs = Date.now() + 200_000;
        const result = await scanRpc(config, chainRpcs, budget);
        expect(fetchAlchemyLogs).toHaveBeenCalledTimes(100);
        expect(result.scannedToBlock).toBe(1_000_000);
      },
    );

    it.each([
      ["base", 500_000, 50_000], ["optimism", 500_000, 50_000], ["avalanche", 250_000, 2_000],
    ] as const)("retains %s incumbent page windows on rollback, failed Dwellir head, and failed Dwellir logs", async (chainId, alchemyWindow, publicWindow) => {
      for (const alchemy of [true, false]) {
        for (const failure of ["disabled", "head", "logs"] as const) {
          vi.clearAllMocks();
          const { config, chainRpcs } = setup(chainId, failure === "disabled", alchemy);
          if (failure === "head") {
            vi.mocked(getAlchemyBlockNumber).mockImplementation(async (url) =>
              url.includes(".n.dwellir.com") ? null : 20_000_450);
          }
          if (failure === "logs") {
            vi.mocked(fetchAlchemyLogs).mockImplementation(async (url, _address, _topics, from, to) =>
              url.includes(".n.dwellir.com")
                ? { logs: [], complete: false, scannedToBlock: from - 1, calls: 1, maxDepth: 0, failureReason: "rpc-error" }
                : emptyPageThrough(to));
          }
          const result = await scanRpc(config, chainRpcs, makeBudget());
          const incumbentCalls = vi.mocked(fetchAlchemyLogs).mock.calls.filter((call) => !call[0].includes(".n.dwellir.com"));
          expect(incumbentCalls).toHaveLength(!alchemy && chainId === "avalanche" ? 8 : 1);
          for (const call of incumbentCalls) {
            expect(call[4] - call[3] + 1).toBe(alchemy ? alchemyWindow : publicWindow);
            expect(call[7]?.maxSplitCalls).toBeUndefined();
          }
          expect(result.scannedToBlock).toBe(alchemy ? alchemyWindow : chainId === "avalanche" ? 16_000 : publicWindow);
        }
      }
    });
  });

  describe("Dwellir serial catch-up pacing", () => {
    function setup() {
      const config = { ...makeConfig("gnosis", [TOPIC_A, TOPIC_B]),
        chain: { ...makeConfig("gnosis").chain, evmChainId: 100 } };
      const rpc: ChainRpcConfig = {
        chainId: "gnosis", chainName: "Gnosis", type: "evm", explorerUrl: "https://example.invalid",
        endpoints: [{ url: "https://gnosis.invalid", operator: "dwellir", keyed: true,
          position: "registry", stateHistory: "archive", logsHistory: "full", maxLogBlockSpan: 10_000 }],
      };
      vi.mocked(getChainRpc).mockReturnValue(rpc);
      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(20_000_180);
      vi.mocked(fetchAlchemyLogs).mockImplementation(async (_rpc, _address, _topics, from, to, budget) => {
        expect(to - from + 1).toBeLessThanOrEqual(9_000);
        budget.count++;
        return emptyPageThrough(to);
      });
      return { config, chainRpcs: new Map([["gnosis", rpc]]) };
    }

    it("scans 600 contiguous pages but does not certify the unscanned safe head", async () => {
      const { config, chainRpcs } = setup();
      const budget = createBlacklistRunBudget({ subrequestLimit: 2_000, runtimeBudgetMs: 600_000 });
      const result = await scanRpc(config, chainRpcs, budget);
      expect(fetchAlchemyLogs).toHaveBeenCalledTimes(600);
      expect(fetchEvmLogsForTopicWithCompleteness).not.toHaveBeenCalled();
      expect(result).toMatchObject({ scannedToBlock: 5_400_000, safeHead: 20_000_000,
        coverageOutcome: "incomplete", providerCalls: 600, coveredTopicCount: 2 });
      for (const [index, call] of vi.mocked(fetchAlchemyLogs).mock.calls.entries()) {
        expect(call[3]).toBe(index * 9_000 + 1);
        expect(call[7]?.maxSplitCalls).toBe(600 - index);
      }
    });

    it.each(["subrequest", "runtime"] as const)("extends past 100 pages only while the %s reserve for queued configs holds", async (reserve) => {
      const { config, chainRpcs } = setup();
      const budget = makeBudget();
      if (reserve === "subrequest") budget.subrequestBudget.count = 550;
      if (reserve === "runtime") budget.deadlineMs = Date.now() + 200_000;
      const result = await scanRpc(config, chainRpcs, budget);
      // The first 100 pages keep their unconditional allowance; extension stops at the reserve.
      expect(fetchAlchemyLogs).toHaveBeenCalledTimes(100);
      expect(result).toMatchObject({ scannedToBlock: 900_000, coverageOutcome: "incomplete" });
    });

    it("stops an extended catch-up when only the subrequest reserve remains", async () => {
      const { config, chainRpcs } = setup();
      const budget = makeBudget();
      budget.subrequestBudget.count = 300;
      const result = await scanRpc(config, chainRpcs, budget);
      expect(fetchAlchemyLogs).toHaveBeenCalledTimes(300);
      expect(budget.subrequestBudget.limit - budget.subrequestBudget.count).toBe(300);
      expect(result).toMatchObject({ scannedToBlock: 2_700_000, coverageOutcome: "incomplete" });
    });

    it.each(["subrequest", "deadline", "split-calls"] as const)("stops at the %s budget with only the proven prefix", async (boundary) => {
      const { config, chainRpcs } = setup();
      const budget = makeBudget();
      vi.mocked(fetchAlchemyLogs).mockImplementation(async (_rpc, _address, _topics, _from, to) => {
        if (boundary === "subrequest") budget.subrequestBudget.count = budget.subrequestBudget.limit;
        if (boundary === "deadline") budget.deadlineMs = Date.now() - 1;
        return { logs: [], complete: true, scannedToBlock: to,
          calls: boundary === "split-calls" ? 600 : 1, maxDepth: 0 };
      });
      const result = await scanRpc(config, chainRpcs, budget);
      expect(fetchAlchemyLogs).toHaveBeenCalledTimes(1);
      expect(result.scannedToBlock).toBe(9_000);
      expect(result.coverageOutcome).not.toBe("quiet");
      expect(result.coverageOutcome).not.toBe("complete");
    });

    it.each(["partial", "null"] as const)("does not advance across a mid-loop %s failure", async (failure) => {
      const { config, chainRpcs } = setup();
      vi.mocked(fetchAlchemyLogs)
        .mockResolvedValueOnce(emptyPageThrough(9_000))
        .mockResolvedValueOnce(failure === "null" ? null
          : { logs: [], complete: false, scannedToBlock: 9_000, calls: 1, maxDepth: 0 });
      const result = await scanRpc(config, chainRpcs, makeBudget());
      expect(fetchAlchemyLogs).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ scannedToBlock: 9_000, coverageOutcome: "partial", apiError: true });
    });

    it("certifies coverage only after the final short page reaches the safe head", async () => {
      const { config, chainRpcs } = setup();
      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(10_180);
      const result = await scanRpc(config, chainRpcs, makeBudget());
      expect(fetchAlchemyLogs).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ scannedToBlock: 10_000, safeHead: 10_000,
        coverageOutcome: "quiet", incomplete: false, apiError: false });
    });
  });

  it.each([null, "[]", "42"])("holds malformed state with prior %s for two scans then durably quarantines it without losing valid rows", async (priorValue) => {
    const { db, sqlite } = fixtures.open();
    const config = makeConfig();
    const valid = {
      address: config.contractAddress, topics: [TOPIC_A, ADDRESS_WORD], data: "0x",
      blockNumber: "0x64", timeStamp: "0x3e8", transactionHash: "0x" + "55".repeat(32), logIndex: "0x0",
    };
    if (priorValue != null) {
      sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(
        `blacklist:decode-retry:${config.configKey}:0x69:${valid.transactionHash}:0x1`, priorValue, 0,
      );
    }
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValue({
      logs: [valid, { ...valid, blockNumber: "0x69", logIndex: "0x1", topics: [TOPIC_A] }],
      complete: true, scannedToBlock: 120, calls: 1, maxDepth: 0,
    });
    const deadline = Date.now() + 600_000;
    for (let scan = 1; scan <= 3; scan++) {
      const result = await fetchEvmEventsIncremental(db, config, "key", 100, new Map(),
        { ...makeBudget(), deadlineMs: deadline + scan }, limiter, undefined, undefined, 10_000);
      expect(result.rows.map((row) => row.block_number)).toEqual([100]);
      expect(result.scannedToBlock).toBe(scan < 3 ? 104 : 120);
    }
    const state = JSON.parse(String(sqlite.prepare("SELECT value FROM cache").get()!.value));
    expect(state).toMatchObject({ attempts: 3, quarantined: true, reason: "invalid-address", evidence: { blockNumber: "0x69" } });
  });

  it("scans above the retired 99,999,999 fence and bounds Arbitrum ranges", async () => {
    const fromBlock = 450_000_000;
    const chainHead = 482_000_000;
    const result = await scanExplorer(makeConfig(), fromBlock, chainHead);

    const expectedToBlock = fromBlock + EXPLORER_LOG_SCAN_WINDOWS.arbitrum - 1;
    expect(fetchEvmLogsForTopicWithCompleteness).toHaveBeenCalledWith(
      42161,
      expect.any(String),
      TOPIC_A,
      "key",
      fromBlock - 345_600, // One day of 0.25 s blocks.
      expectedToBlock,
      8, // The widened request does not split.
      limiter,
      expect.any(Object),
      undefined, undefined, undefined, expect.any(Number),
    );
    expect(expectedToBlock).toBeGreaterThan(99_999_999);
    expect(result).toMatchObject({
      scannedToBlock: expectedToBlock,
      safeHead: getEvmSafeHead(42161, chainHead),
      coverageOutcome: "incomplete",
    });
    expect(result.incomplete).toBe(true);
    expect(result.failureSamples).toContain("behind-safe-head");
  });

  it("fails visibly instead of treating a cursor ahead of the safe head as quiet", async () => {
    const result = await scanExplorer(makeConfig(), 500_000_000, 482_000_000);

    expect(result).toMatchObject({
      rows: [],
      scannedToBlock: null,
      coverageOutcome: "cursor_ahead",
      incomplete: true,
      apiError: true,
    });
    expect(fetchEvmLogsForTopicWithCompleteness).not.toHaveBeenCalled();
  });

  it("advances only to the minimum frontier shared by every topic", async () => {
    vi.mocked(fetchEvmLogsForTopicWithCompleteness)
      .mockResolvedValueOnce(emptyPageThrough(120))
      .mockResolvedValueOnce({
        logs: [],
        complete: false,
        scannedToBlock: 110,
        calls: 3,
        maxDepth: 8,
        failureReason: "provider-timeout",
      });

    const result = await scanExplorer(makeConfig("arbitrum", [TOPIC_A, TOPIC_B]), 100, 10_000);

    expect(result).toMatchObject({
      scannedToBlock: 110,
      coverageOutcome: "partial",
      topicCount: 2,
      coveredTopicCount: 2,
      providerCalls: 4,
      maxSplitDepth: 0, failureSamples: ["provider-timeout"],
    });
  });

  it("checkpoints bootstrap windows across budget stops and provider gaps", async () => {
    const config = { ...makeConfig("ethereum", [TOPIC_A, TOPIC_B]), startBlock: 100, bootstrapWindows: [[100, 199], [200, 299]] as const };
    const scan = (fromBlock: number, budget = makeBudget()) =>
      fetchEvmEventsIncremental(mockD1(), config, "key", fromBlock, new Map(), budget, limiter, undefined, undefined, 10_000);
    const ranges = () => vi.mocked(fetchEvmLogsForTopicWithCompleteness).mock.calls.map((call) => `${call[4]}-${call[5]}`);
    expect(await scan(150)).toMatchObject({ scannedToBlock: 9_550, coverageOutcome: "quiet", incomplete: false, providerCalls: 6 });
    expect(ranges()).toEqual(["100-199", "100-199", "200-299", "200-299", "300-9550", "300-9550"]);

    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockClear();
    const tight = { ...makeBudget(), minimumConfigWindowMs: 600_000 };
    expect(await scan(100, tight)).toMatchObject({ scannedToBlock: 199, coverageOutcome: "incomplete", incomplete: true, apiError: false });
    expect(ranges()).toEqual(["100-199", "100-199"]);

    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockClear();
    vi.mocked(fetchEvmLogsForTopicWithCompleteness)
      .mockResolvedValueOnce(emptyPageThrough(199))
      .mockResolvedValueOnce(emptyPageThrough(199))
      .mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 199, calls: 9, maxDepth: 9, failureReason: "max-recursion-depth" });
    expect(await scan(100)).toMatchObject({ scannedToBlock: 199, coverageOutcome: "partial", apiError: true,
      coveredTopicCount: 2, failureSamples: ["max-recursion-depth"] });

    const log = { address: "0x" + "44".repeat(20), topics: [TOPIC_A, ADDRESS_WORD], data: "0x", blockNumber: "0x96",
      timeStamp: "0x3e8", transactionHash: "0x" + "55".repeat(32), logIndex: "0x0" };
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValueOnce({ logs: [log], complete: true,
      scannedToBlock: 199, calls: 1, maxDepth: 0 });
    expect(await scan(100)).toMatchObject({ rows: [{ block_number: 150 }], scannedToBlock: 9_550, coverageOutcome: "complete" });
    // A duplicate identity in another topic or bootstrap window invalidates both copies.
    for (const sameWindow of [true, false]) {
      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(async (_chain, _address, topic, _key, from, to) => ({
        logs: topic === TOPIC_A && from === 100 ? [log] : topic === TOPIC_B && from === (sameWindow ? 100 : 200)
          ? [{ ...log, blockNumber: sameWindow ? log.blockNumber : "0xc8", topics: [TOPIC_B, ADDRESS_WORD] }] : [],
        complete: true, scannedToBlock: to, calls: 1, maxDepth: 0,
      }));
      expect(await scan(100)).toMatchObject({ rows: [], incomplete: true, scannedToBlock: 99, failureSamples: ["invalid-log-identity"] });
    }
    const budget = makeBudget();
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(async (...a) => {
      if (a[4] === 200) budget.deadlineMs = 0;
      return emptyPageThrough(a[5]);
    });
    expect(await scan(100, budget)).toMatchObject({ scannedToBlock: 199, coverageOutcome: "incomplete", apiError: false });
  });

  it("keeps covered rows without advancing and recovers a missed topic on the next run", async () => {
    const mkLog = (topic: string, blockNumber: string, timeStamp: string, h: string) => ({
      address: "0x" + "44".repeat(20), topics: [topic, ADDRESS_WORD], data: "0x",
      blockNumber, timeStamp, transactionHash: "0x" + h.repeat(32), logIndex: "0x0",
    });
    vi.mocked(fetchEvmLogsForTopicWithCompleteness)
      .mockResolvedValueOnce({ ...emptyPageThrough(120), logs: [mkLog(TOPIC_A, "0x6e", "0x3e8", "55")] })
      .mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 99, calls: 1, maxDepth: 0, failureReason: "provider-error" })
      .mockResolvedValueOnce(emptyPageThrough(120))
      .mockResolvedValueOnce({ ...emptyPageThrough(120), logs: [mkLog(TOPIC_B, "0x73", "0x3e9", "66")] });
    const config = makeConfig("arbitrum", [TOPIC_A, TOPIC_B]);
    const first = await scanExplorer(config, 100, 10_000);
    expect(first).toMatchObject({ scannedToBlock: 99, coverageOutcome: "missing_topic", coveredTopicCount: 1, maxBlock: 110 });
    expect(first.rows.map((r) => r.block_number)).toEqual([110]);
    const second = await scanExplorer(config, first.scannedToBlock! + 1, 10_000);
    expect(second).toMatchObject({ scannedToBlock: 120, coverageOutcome: "incomplete", coveredTopicCount: 2, maxBlock: 115 });
    expect(second.rows.map((r) => r.block_number)).toEqual([115]);
  });

  it("admits only consistent Base logs inside the requested range and rechecks the resolved head", async () => {
    const config = makeConfig("base"), rpcs = buildChainRpcs("key");
    vi.mocked(getChainRpc).mockReturnValue(rpcs.get("base"));
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(650);
    const log = { address: config.contractAddress, topics: [TOPIC_A, ADDRESS_WORD], data: "0x",
      blockNumber: "0x69", transactionHash: TOPIC_B, logIndex: "0x0", blockHash: TOPIC_A, transactionIndex: "0x0", removed: false };
    vi.mocked(resolveBlockTimestamps).mockResolvedValue(new Map([[105, 1000]]));
    const scan = (logs: typeof log[]) => {
      vi.mocked(fetchAlchemyLogs).mockResolvedValue({ logs, complete: true, scannedToBlock: 200, calls: 1, maxDepth: 0 });
      return fetchEvmEventsIncremental(mockD1(), config, null, 100, new Map(), makeBudget(), limiter, undefined, rpcs);
    };
    expect(await scan([])).toMatchObject({ coverageOutcome: "quiet", scannedToBlock: 200 });
    for (const defect of [{ removed: true }, { address: "0x" + "55".repeat(20) }, { blockNumber: "0x63" },
      { blockNumber: "0xc9" }, { blockHash: "0xab" }, { logIndex: "0x1x" }, { transactionHash: "0xabc" }]) {
      expect(await scan([{ ...log, ...defect }])).toMatchObject({ rows: [], incomplete: true, apiError: true, scannedToBlock: 99 });
    }
    for (const conflict of [{ topics: [TOPIC_A, TOPIC_B] }, { transactionHash: TOPIC_A }, { blockHash: TOPIC_B },
      { logIndex: "0x1", transactionHash: TOPIC_A, transactionIndex: "0x00" },
      { logIndex: "0x1", transactionIndex: "0x1" }, { logIndex: "0x1", blockNumber: "0x6a", blockHash: TOPIC_B }]) {
      expect(await scan([log, { ...log, ...conflict }])).toMatchObject({ rows: [], incomplete: true, scannedToBlock: 99 });
    }
    expect(resolveBlockTimestamps).not.toHaveBeenCalled();
    expect(await scan([log, { ...log, logIndex: "0x00" }, { ...log, logIndex: "0x1", transactionIndex: "0x00" },
      { ...log, logIndex: "0x2", transactionIndex: "0x1", transactionHash: TOPIC_A }])).toMatchObject({
      rows: [{ id: `base-${TOPIC_B}-0x0` }, { id: `base-${TOPIC_B}-0x1` }, { id: `base-${TOPIC_A}-0x2` }],
      coverageOutcome: "complete",
    });
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(549);
    expect(await scan([])).toMatchObject({ coverageOutcome: "quiet", scannedToBlock: 99 });
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(548);
    expect(await scan([])).toMatchObject({ coverageOutcome: "cursor_ahead", safeHead: 98, incomplete: true, scannedToBlock: null });
  });

  it.each([true, false])("matches explorer/RPC zero IDs with timestamp coverage %s", async (timestampKnown) => {
    const config = makeConfig();
    const log = { address: config.contractAddress, topics: [TOPIC_A, ADDRESS_WORD], data: "0x",
      blockNumber: "0x69", transactionHash: "0x" + "55".repeat(32), logIndex: "0x0" };
    const actual = await vi.importActual<typeof import("../../../lib/evm-logs")>("../../../lib/evm-logs");
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(actual.fetchEvmLogsForTopicWithCompleteness);
    mockFetch([{ match: () => true, body: { status: "1", message: "OK", result: [{ ...log, logIndex: "0x", timeStamp: "0x3e8" }] } }]);
    const db = mockD1();
    const prepare = vi.spyOn(db, "prepare");
    const chainRpcs = buildChainRpcs("key");
    const scan = (apiKey: string | null) => fetchEvmEventsIncremental(
      db, config, apiKey, 100, new Map(), makeBudget(), limiter, undefined, chainRpcs, apiKey ? 3_800 : null,
    );
    try {
      const explorer = await scan("key");
      expect(explorer).toMatchObject({ coverageOutcome: "complete", scannedToBlock: 200, apiError: false, usedRpcLogs: false });
      expect(explorer.rows[0]?.id).toBe(`arbitrum-${log.transactionHash}-0x0`);
      vi.mocked(getChainRpc).mockReturnValue(chainRpcs.get("arbitrum"));
      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(3_800);
      vi.mocked(fetchAlchemyLogs).mockResolvedValue({
        logs: [{ ...log, transactionIndex: "0x0", blockHash: "0x" + "66".repeat(32), removed: false }],
        complete: true, scannedToBlock: 200, calls: 1, maxDepth: 0,
      });
      vi.mocked(resolveBlockTimestamps).mockResolvedValue(new Map(timestampKnown ? [[105, 1000]] : []));
      const rpc = await scan(null);
      expect(rpc).toMatchObject({ scannedToBlock: timestampKnown ? 200 : 104,
        coverageOutcome: timestampKnown ? "complete" : "partial", usedRpcLogs: true,
        failureSamples: timestampKnown ? [] : ["missing-block-timestamp"] });
      expect(rpc.rows).toEqual(timestampKnown ? explorer.rows : []);
      expect(prepare).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([50, -50])("keeps the original topic safe head when RPC fallback moves by %i blocks", async (headDelta) => {
    const config = makeConfig("arbitrum", [TOPIC_A, TOPIC_B]);
    const rpc: ChainRpcConfig = {
      chainId: "arbitrum", chainName: "Arbitrum", type: "evm", explorerUrl: "https://arbiscan.io",
      endpoints: [{ url: "https://arb.example", operator: "public", keyed: false,
        position: "registry", stateHistory: "archive", logsHistory: "full" }],
    };
    const chainRpcs = new Map([["arbitrum", rpc]]);
    const originalHead = 10_000;
    const originalSafeHead = getEvmSafeHead(42161, originalHead);
    const availableSafeHead = Math.min(originalSafeHead, getEvmSafeHead(42161, originalHead + headDelta));
    vi.mocked(getChainRpc).mockReturnValue(rpc);
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(originalHead + headDelta);
    vi.mocked(fetchEvmLogsForTopicWithCompleteness)
      .mockResolvedValueOnce(emptyPageThrough(originalSafeHead))
      .mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 5_999, calls: 1, maxDepth: 0 });
    vi.mocked(fetchAlchemyLogs).mockImplementation(async (_url, _address, _topics, _from, toBlock) => emptyPageThrough(toBlock));

    const result = await fetchEvmEventsIncremental(
      mockD1(), config, "key", 6_000, new Map(), makeBudget(), limiter, undefined, chainRpcs, originalHead,
    );

    expect(vi.mocked(fetchEvmLogsForTopicWithCompleteness).mock.calls.map((call) => call[5]))
      .toEqual([originalSafeHead, originalSafeHead]);
    expect(vi.mocked(fetchAlchemyLogs).mock.calls[0]?.[4]).toBe(availableSafeHead);
    expect(result).toMatchObject({
      safeHead: originalSafeHead, scannedToBlock: availableSafeHead, coveredTopicCount: 2,
      apiError: false, usedRpcLogs: true,
      coverageOutcome: headDelta > 0 ? "quiet" : "incomplete",
      incomplete: headDelta < 0,
    });
    expect(result.failureSamples).toEqual(headDelta > 0 ? [] : ["behind-safe-head"]);
  });

  it("uses a bounded RPC fallback when explorer head resolution failed", async () => {
    const config = makeConfig("arbitrum");
    const rpc: ChainRpcConfig = { chainId: "arbitrum", chainName: "Arbitrum", type: "evm", explorerUrl: "https://arbiscan.io", endpoints: [{ url: "https://arb.example", operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full" }] };
    vi.mocked(getChainRpc).mockReturnValue(rpc);
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(482_000_000);
    vi.mocked(fetchAlchemyLogs).mockImplementation(async (_u, _a, _t, _f, toBlock) => emptyPageThrough(toBlock));
    const result = await fetchEvmEventsIncremental(mockD1(), config, null, 450_000_000, new Map(), makeBudget(), limiter, undefined, new Map([["arbitrum", rpc]]), null);
    expect(vi.mocked(fetchAlchemyLogs).mock.calls[0]?.[4]).toBe(450_249_999);
    expect(result).toMatchObject({ coverageOutcome: "incomplete", usedRpcLogs: true });
  });

  it("fails over to the secondary RPC when the primary proves zero log coverage", async () => {
    const config = makeConfig("base");
    const rpc: ChainRpcConfig = {
      chainId: "base", chainName: "Base", type: "evm", explorerUrl: "https://basescan.org",
      endpoints: [
        { url: "https://primary.example", operator: "alchemy", keyed: true, position: "registry", stateHistory: "archive", logsHistory: "full" },
        { url: "https://fallback.example", operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full" },
      ],
    };
    vi.mocked(getChainRpc).mockReturnValue(rpc);
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(1_000);
    vi.mocked(fetchAlchemyLogs)
      .mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 99, calls: 9, maxDepth: 8, failureReason: "split-limit" })
      .mockImplementationOnce(async (_u, _a, _t, _f, toBlock) => emptyPageThrough(toBlock));
    const result = await fetchEvmEventsIncremental(mockD1(), config, null, 100, new Map(), makeBudget(), limiter, undefined, new Map([["base", rpc]]));
    expect(vi.mocked(fetchAlchemyLogs).mock.calls.map((c) => c[0])).toEqual(["https://primary.example", "https://fallback.example"]);
    expect(result).toMatchObject({ coverageOutcome: "quiet", usedRpcLogs: true, providerCalls: 10, maxSplitDepth: 8, failureSamples: ["primary-failover:split-limit"] });
  });

  it("honors an already-aborted run before opening a provider request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("lease lost"));

    await expect(
      fetchEvmEventsIncremental(
        mockD1(),
        makeConfig(),
        "key",
        100,
        new Map(),
        makeBudget(),
        limiter,
        controller.signal,
        undefined,
        1_000,
      ),
    ).rejects.toThrow("lease lost");
    expect(fetchEvmLogsForTopicWithCompleteness).not.toHaveBeenCalled();
  });

  it("propagates indexedTopicFilter to explorer and RPC fallback queries", async () => {
    const role = { index: 1 as const, value: "0x0a4af4bcc1942295207d9f047442ebdae6170a6e324850f758b14cf99b65c3bd" };
    const base = makeConfig("ethereum", [TOPIC_A, TOPIC_B]);
    const config = { ...base, chain: { ...base.chain, evmChainId: 1 }, events: base.events.map((e) => ({ ...e, indexedTopicFilter: role, addressTopicIndex: 2 })) };
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValue(emptyPageThrough(199));
    await scanExplorer(config, 100, 274);
    expect(vi.mocked(fetchEvmLogsForTopicWithCompleteness).mock.calls.map((c) => [c[2], c[11]])).toEqual([[TOPIC_A, role], [TOPIC_B, role]]);

    vi.clearAllMocks();
    const rpc: ChainRpcConfig = { chainId: "ethereum", chainName: "Ethereum", type: "evm", explorerUrl: "https://etherscan.io",
      endpoints: [{ url: "https://eth.invalid", operator: "alchemy", keyed: true, position: "registry", stateHistory: "archive", logsHistory: "full" }] };
    vi.mocked(getChainRpc).mockReturnValue(rpc);
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(274);
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValue({ logs: [], complete: false, scannedToBlock: 99, calls: 1, maxDepth: 0, failureReason: "etherscan-api-error" });
    vi.mocked(fetchAlchemyLogs).mockResolvedValue(emptyPageThrough(199));
    await fetchEvmEventsIncremental(mockD1(), config, "key", 100, new Map(), makeBudget(), limiter, undefined, new Map([["ethereum", rpc]]), 274);
    expect(vi.mocked(fetchAlchemyLogs).mock.calls.map((c) => c[2])).toEqual([
      [{ index: 0, value: TOPIC_A }, role],
      [{ index: 0, value: TOPIC_B }, role],
    ]);
  });

  it("holds coverage ceiling on truncated role-filtered logs while ignoring well-formed other roles", async () => {
    const role = { index: 1 as const, value: "0x0a4af4bcc1942295207d9f047442ebdae6170a6e324850f758b14cf99b65c3bd" };
    const otherRole = "0x" + "11".repeat(32);
    const base = makeConfig("ethereum", [TOPIC_A]);
    const config = {
      ...base,
      chain: { ...base.chain, evmChainId: 1 },
      events: base.events.map((e) => ({ ...e, indexedTopicFilter: role, addressTopicIndex: 2 })),
    };
    const truncated = {
      address: config.contractAddress,
      topics: [TOPIC_A],
      data: "0x",
      blockNumber: "0x69",
      timeStamp: "0x3e8",
      transactionHash: "0x" + "77".repeat(32),
      logIndex: "0x0",
    };
    const unrelated = {
      ...truncated,
      topics: [TOPIC_A, otherRole, ADDRESS_WORD, ADDRESS_WORD],
      blockNumber: "0x6a",
      transactionHash: "0x" + "88".repeat(32),
    };

    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValue({
      logs: [unrelated],
      complete: true,
      scannedToBlock: 199,
      calls: 1,
      maxDepth: 0,
    });
    const ignored = await scanExplorer(config, 100, 274);
    expect(ignored.rows).toHaveLength(0);
    expect(ignored.failureSamples).toEqual([]);
    expect(ignored.scannedToBlock).toBe(199);

    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValue({
      logs: [truncated],
      complete: true,
      scannedToBlock: 199,
      calls: 1,
      maxDepth: 0,
    });
    const held = await scanExplorer(config, 100, 274);
    expect(held.rows).toHaveLength(0);
    expect(held.failureSamples).toContain("invalid-log-identity");
    expect(held.scannedToBlock).toBe(104);
  });
});
