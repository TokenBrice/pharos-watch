import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { CONTRACT_CONFIGS } from "../../../lib/blacklist-contracts";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import type { BlacklistConfigState } from "../../../lib/blacklist/state";
import type { FetchTronEventsIncrementalResult } from "../tron-source";

const mocks = vi.hoisted(() => ({
  loadBlacklistConfigStates: vi.fn(),
  claimBlacklistConfigAttempt: vi.fn(), finalizeBlacklistConfigAttempt: vi.fn(),
  recordBlacklistConfigSkips: vi.fn(), shouldAttemptFetch: vi.fn(), recordOutcomeSafe: vi.fn(),
  fetchEvmEventsIncremental: vi.fn(), fetchTronEventsIncremental: vi.fn(), fetchTronEventsWithRpc: vi.fn(),
  processFetchedBlacklistRows: vi.fn(),
}));
vi.mock("../../../lib/blacklist/config-states", () => mocks);
vi.mock("../../../lib/blacklist/state", async (imp) => ({ ...await imp<typeof import("../../../lib/blacklist/state")>(), ...mocks }));
vi.mock("../../../lib/circuit-breaker", () => mocks);
vi.mock("../evm-source", () => ({ fetchEvmEventsIncremental: mocks.fetchEvmEventsIncremental, shouldPreferRpcLogScan: vi.fn(() => true) }));
vi.mock("../tron-source", () => mocks);
vi.mock("../tron-rpc-source", () => mocks);
vi.mock("../post-fetch", () => mocks);
vi.mock("../../../lib/structured-log", () => ({ logWorkerEventArgs: vi.fn() }));

import { BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS, scanBlacklistConfigs } from "../config-scan";

const EVM_CONFIG = CONTRACT_CONFIGS.find((config) => config.chain.type === "evm")!;
const TRON_CONFIG = CONTRACT_CONFIGS.find((config) => config.chain.type === "tron")!;

const makeState = (config = EVM_CONFIG, overrides: Partial<BlacklistConfigState> = {}): BlacklistConfigState => ({
  config, configKey: config.configKey, cursorKind: config.chain.type === "tron" ? "tron_timestamp_ms" : "evm_block",
  cursorValue: 100, attemptGeneration: 0, lastAttemptedAt: null, lastSucceededAt: null, lastSkippedAt: null,
  lastFailedAt: null, consecutiveSkips: 0, consecutiveFailures: 0, lastOutcome: null, ...overrides,
});
const scanArgs = () => ({
  db: mockD1(), etherscanApiKey: null, trongridApiKey: null, drpcApiKey: null,
  etherscanLimiter: async <T>(fn: () => Promise<T>) => fn(), tronLimiter: async <T>(fn: () => Promise<T>) => fn(),
  runBudget: { subrequestBudget: { count: 0, limit: 100 }, deadlineMs: Date.now() + 60_000, minimumConfigWindowMs: 1_000, windowWaitLimitMs: 7 },
});
const scan = (overrides: Partial<Parameters<typeof scanBlacklistConfigs>[0]> = {}) => scanBlacklistConfigs({ ...scanArgs(), ...overrides });
const expectFinalized = (attempt: Record<string, unknown>) => expect(mocks.finalizeBlacklistConfigAttempt)
  .toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining(attempt), undefined, 7);
const evmResult = () => ({
  rows: [], maxBlock: 120, apiError: false, chainHead: 1_000, usedRpcLogs: true, scannedToBlock: 120, safeHead: 120,
  incomplete: false, coverageOutcome: "quiet", topicCount: 1, coveredTopicCount: 1, providerCalls: 1, maxSplitDepth: 0, failureSamples: [],
} as const);
const dwellirNative = { readJson: vi.fn() };
const behind = (overrides = {}) => ({ ...evmResult(), safeHead: 900, incomplete: true, coverageOutcome: "incomplete", failureSamples: ["behind-safe-head"], ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.shouldAttemptFetch.mockResolvedValue(true);
  mocks.claimBlacklistConfigAttempt.mockImplementation(async (_db: D1Database, s: BlacklistConfigState, attemptedAt: number) => ({
    configKey: s.configKey, cursorKind: s.cursorKind, expectedCursor: s.cursorValue, generation: s.attemptGeneration + 1, attemptedAt,
  }));
  mocks.finalizeBlacklistConfigAttempt.mockResolvedValue(true);
  mocks.recordBlacklistConfigSkips.mockResolvedValue(undefined);
  mocks.fetchEvmEventsIncremental.mockResolvedValue(evmResult());
  mocks.processFetchedBlacklistRows.mockResolvedValue({
    insertedRows: 0, enrichCounters: { attempted: 0, succeeded: 0, failed: 0 },
    currentBalanceCacheCounters: { updated: 0, failed: 0, skippedDueBudget: 0, budgetExhausted: false, deferredToDebt: 0 },
  });
});

const loadOnlyConfigState = (...configStates: ReturnType<typeof makeState>[]) =>
  mocks.loadBlacklistConfigStates.mockResolvedValue({ configStates, zeroCursorConfigs: [] });

describe("blacklist config scan accounting", () => {
  it.each([2, 52, BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS])("tolerates a proven all-topic %i-block residual without renewing full coverage", async (lag) => {
    const state = makeState(EVM_CONFIG, { lastSucceededAt: 10 }); loadOnlyConfigState(state);
    mocks.fetchEvmEventsIncremental.mockResolvedValueOnce(behind({ safeHead: 120 + lag }));
    const result = await scan();
    expect([result.coverageVerdicts[state.configKey], result.configsSucceeded, result.runtimeBudgetHit, state.lastSucceededAt]).toEqual(["lagging-within-tolerance", 0, false, 10]);
    expect(result.coverageFailureConfigs[0]).toMatchObject({ lag, samples: ["behind-safe-head"] });
  });
  it.each([{ safeHead: 121 + BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS }, { apiError: true }, { coveredTopicCount: 0 }, { scannedToBlock: null }, { safeHead: null }, { safeHead: Number.NaN }, { failureSamples: ["runtime-budget"] }, { failureSamples: ["behind-safe-head", "decode-error"] }])("keeps missing or failed evidence outside tolerance: %j", async (overrides) => {
    const state = makeState(); loadOnlyConfigState(state);
    mocks.fetchEvmEventsIncremental.mockResolvedValueOnce(behind({ safeHead: 122, ...overrides }));
    expect((await scan()).coverageVerdicts[state.configKey]).toBe("failed");
  });
  it("retains catch-up progress and lag without refreshing success until safe head is reached", async () => {
    const state = makeState(EVM_CONFIG, { lastSucceededAt: 10 }); loadOnlyConfigState(state);
    mocks.fetchEvmEventsIncremental.mockResolvedValueOnce(behind());
    const first = await scan();
    expect([state.cursorValue, state.lastSucceededAt, first.configsSucceeded, first.runtimeBudgetHit]).toEqual([120, 10, 0, false]);
    expect(first.configLag[state.configKey]).toEqual({ cursorKind: "evm_block", frontier: 120, safeHead: 900, lag: 780 });
    expect(first.coverageFailureConfigs).toEqual([{ configKey: state.configKey, outcome: "incomplete", cursorKind: "evm_block", frontier: 120, safeHead: 900, lag: 780, samples: ["behind-safe-head"] }]);
    mocks.fetchEvmEventsIncremental.mockResolvedValueOnce({ ...evmResult(), scannedToBlock: 900, safeHead: 900 });
    const second = await scan();
    expect([second.configsSucceeded, state.cursorValue, second.configLag[state.configKey]?.lag, second.coverageVerdicts[state.configKey], second.coverageFailureConfigs]).toEqual([1, 900, 0, "covered", []]);
    expect(state.lastSucceededAt).toBeGreaterThan(10);
  });
  it("samples only the first six failed source scans without capping failure counts", async () => {
    const states = Array.from({ length: 9 }, (_, i) => makeState(EVM_CONFIG, { configKey: `${EVM_CONFIG.configKey}-${i}`, lastSucceededAt: 10 }));
    loadOnlyConfigState(...states);
    for (let i = 0; i < 8; i++) mocks.fetchEvmEventsIncremental.mockResolvedValueOnce(behind());
    const result = await scan();
    expect(result).toMatchObject({ configsAttempted: 9, configsSucceeded: 1, coverageOutcomeCounts: { incomplete: 8, quiet: 1 }, coverageVerdicts: Object.fromEntries(states.map((s, i) => [s.configKey, i < 8 ? "failed" : "covered"])) });
    expect(result.coverageFailureConfigs).toEqual(states.slice(0, 6).map((s) => ({ configKey: s.configKey, outcome: "incomplete", cursorKind: "evm_block", frontier: 120, safeHead: 900, lag: 780, samples: ["behind-safe-head"] })));
  });

  it("retains unavailable frontier evidence instead of inventing zero lag", async () => {
    const state = makeState(); loadOnlyConfigState(state);
    mocks.fetchEvmEventsIncremental.mockResolvedValueOnce({ ...evmResult(), apiError: true, coverageOutcome: "provider_error", scannedToBlock: null, safeHead: null, failureSamples: ["rpc-error"] });
    const result = await scan();
    expect([result.configsSucceeded, result.coverageFailureConfigs]).toEqual([0, [{ configKey: state.configKey, outcome: "provider_error", cursorKind: "evm_block", frontier: null, safeHead: null, lag: null, samples: ["rpc-error"] }]]);
  });
  it("leaves the explorer circuit neutral when a budget stop proved no topic", async () => {
    loadOnlyConfigState(makeState());
    mocks.fetchEvmEventsIncremental.mockResolvedValueOnce(behind({ coveredTopicCount: 0 }));
    await scan();
    expect(mocks.recordOutcomeSafe).not.toHaveBeenCalled();
  });
  it("records explorer failure independently of successful RPC rescue", async () => {
    loadOnlyConfigState(makeState());
    mocks.fetchEvmEventsIncremental.mockResolvedValueOnce({ ...evmResult(), explorerOutcome: false });
    expect((await scan()).configsSucceeded).toBe(1);
    expect(mocks.recordOutcomeSafe).toHaveBeenCalledExactlyOnceWith(expect.anything(), CIRCUIT_SOURCE.ETHERSCAN, false);
  });
  it("keeps Tron failure diagnostic units and source reason", async () => {
    const state = makeState(TRON_CONFIG); loadOnlyConfigState(state);
    mocks.fetchTronEventsIncremental.mockResolvedValueOnce({ rows: [], maxBlock: 120, scannedToTimestamp: 120_000, safeHead: 900_000, incomplete: true, apiError: false, topicCount: 1, coveredTopicCount: 0, providerCalls: 1 });
    const result = await scan();
    expect(result).toMatchObject({ configsAttempted: 1, configsSucceeded: 0, incompleteRuntimeConfigs: 1, runtimeBudgetHit: true });
    expect(result.coverageFailureConfigs).toEqual([{ configKey: state.configKey, outcome: "incomplete", cursorKind: "tron_timestamp_ms", frontier: 120_000, safeHead: 900_000, lag: 780_000, samples: ["trongrid-incomplete"] }]);
  });
  it("shares the scan counter across native Tron, EVM and the last Robinhood bootstrap", async () => {
    const states = [makeState(TRON_CONFIG), ...CONTRACT_CONFIGS.filter(c => c.chain.chainId === "robinhood")
      .map(c => makeState(c, { cursorValue: 0, lastAttemptedAt: c.configKey.startsWith("robinhood-0xce244") ? 2 : 1 }))];
    loadOnlyConfigState(...states);
    const { runBudget } = scanArgs(), b = runBudget.subrequestBudget;
    b.limit = 2_000; b.count = 200;
    mocks.fetchTronEventsWithRpc.mockImplementationOnce(async ({ reader, runBudget: phase }) => {
      phase.subrequestBudget.count = phase.subrequestBudget.limit;
      await expect(reader.getBlock(1)).rejects.toThrow("tron-rpc-budget-exhausted");
      return { ...behind(), scannedToTimestamp: 120, failureSamples: ["tron-rpc-budget-exhausted"] };
    });
    const shares: number[] = [];
    mocks.fetchEvmEventsIncremental.mockImplementation((_d, _c, _k, from, _t, { subrequestBudget: cap }) => {
      shares.push(cap.limit - b.count); cap.count = cap.limit - 1;
      return behind({ scannedToBlock: from });
    });
    const result = await scan({ runBudget, dwellirNative });
    expect(result).toMatchObject({ configsAttempted: 6, contractsSkipped: 0, runtimeBudgetHit: false, apiErrors: 0 });
    expect([shares, b.count, result.shardConfigStates.at(-1)?.cursorValue]).toEqual([[300, 300, 300, 301, 303], 1999, 53_925_982]);
  });
  it("records every remaining config when the budget is reached mid-loop", async () => {
    const states = [makeState(), makeState(EVM_CONFIG, { configKey: `${EVM_CONFIG.configKey}-2` }), makeState(EVM_CONFIG, { configKey: `${EVM_CONFIG.configKey}-3` })];
    loadOnlyConfigState(...states);
    const { runBudget } = scanArgs();
    mocks.fetchEvmEventsIncremental.mockImplementationOnce(() => { runBudget.deadlineMs = 0; return evmResult(); });
    expect(await scan({ runBudget })).toMatchObject({ runtimeBudgetHit: true, contractsSkipped: 2, configsAttempted: 1,
      coverageFailureConfigs: states.slice(1).map(({ configKey }) => ({ configKey, samples: ["runtime-budget"] })) });
    expect(mocks.recordBlacklistConfigSkips).toHaveBeenCalledWith(expect.anything(), states.slice(1), expect.any(Number), undefined, 7);
    expect(states.slice(1).map((s) => s.lastOutcome)).toEqual(["budget_skipped", "budget_skipped"]);
  });
  it("counts a failed attempt claim as a conflict and skip", async () => {
    const state = makeState(); loadOnlyConfigState(state);
    mocks.claimBlacklistConfigAttempt.mockResolvedValueOnce(null);
    const result = await scan();
    expect(result).toMatchObject({ stateConflicts: 1, contractsSkipped: 1, configsAttempted: 0 });
    expect(result.apiErrorConfigs).toEqual([expect.objectContaining({ configKey: state.configKey, reason: "state-claim-conflict" })]);
    expect(mocks.fetchEvmEventsIncremental).not.toHaveBeenCalled();
  });

  it("finalizes a Tron config skipped by an open provider circuit", async () => {
    const state = makeState(TRON_CONFIG);
    loadOnlyConfigState(state);
    mocks.shouldAttemptFetch.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const result = await scan();
    expect(result).toMatchObject({ contractsSkipped: 1, providerCircuitSkips: 1, tronGridCircuitSkips: 1, configsAttempted: 1, coverageOutcomeCounts: { provider_skipped: 1 }, coverageFailureConfigs: [] });
    expectFinalized({ outcome: "provider_skipped" });
    expect(state.lastOutcome).toBe("provider_skipped");
    expect(mocks.fetchTronEventsIncremental).not.toHaveBeenCalled();
  });

  it("records and finalizes exceptions without losing failure counters", async () => {
    const state = makeState();
    loadOnlyConfigState(state);
    mocks.fetchEvmEventsIncremental.mockRejectedValueOnce(new TypeError("provider exploded"));
    const result = await scan();
    expect(result).toMatchObject({ apiErrors: 1, configsAttempted: 1, stateConflicts: 0, apiErrorClasses: { TypeError: 1 }, coverageOutcomeCounts: { exception: 1 }, coverageFailureConfigs: [] });
    expect(result.apiErrorConfigs).toEqual([expect.objectContaining({ configKey: state.configKey, reason: "exception:TypeError" })]);
    expectFinalized({ outcome: "exception" });
    expect(state).toMatchObject({ lastOutcome: "exception", consecutiveFailures: 1, consecutiveSkips: 0 });
  });
});


describe("Tron native scan admission", () => {
  const telemetry = {
    source: "dwellir-jsonrpc", dwellirCalls: 5, trongridRpcCalls: 0, eventApiCalls: 0,
    trongridFailureReason: null,
    fallbackReason: null, orderRepairSkippedRows: 0, orderRepairSkipReason: null,
    amountRepairSkippedRows: 0, amountRepairSkipReason: null,
  };
  const result = {
    rows: [], maxBlock: 200, scannedToTimestamp: 200, safeHead: 200,
    incomplete: false, apiError: false, topicCount: 3, coveredTopicCount: 3,
    providerCalls: 5, usedRpcLogs: true, tronRpc: telemetry,
  };

  it("keeps admitted Dwellir scanning with TronGrid's circuit open without recording a TronGrid success", async () => {
    const state = makeState(TRON_CONFIG);
    loadOnlyConfigState(state);
    mocks.shouldAttemptFetch.mockResolvedValue(false);
    mocks.fetchTronEventsWithRpc.mockResolvedValue(result);
    const summary = await scan({ dwellirNative });
    expect(mocks.fetchTronEventsWithRpc).toHaveBeenCalledWith(expect.objectContaining({ eventApiAllowed: false }));
    expect(mocks.fetchTronEventsIncremental).not.toHaveBeenCalled();
    expect(mocks.recordOutcomeSafe).not.toHaveBeenCalled();
    expect(summary.tronRpc[TRON_CONFIG.configKey]).toEqual(telemetry);
    expect(summary.configsSucceeded).toBe(1);
    expect(summary.rpcLogConfigs).toBe(1);
    expectFinalized({ nextCursor: 200, observedSafeHead: 200, outcome: "quiet" });
  });

  it.each([[false, "tron-rpc-range-budget", "incomplete", false], [false, "tron-rpc-budget-exhausted", "incomplete", true],
    [true, "tron-rpc-provider-error", "partial", false]] as const)("keeps all-topic progress off the success clock (apiError %s, %s)", async (apiError, reason, outcome, runtimeBudgetHit) => {
    const state = makeState(TRON_CONFIG, { lastSucceededAt: 10 });
    loadOnlyConfigState(state);
    mocks.fetchTronEventsWithRpc.mockResolvedValue({ ...result, safeHead: 300, incomplete: true, apiError, failureSamples: [reason] });
    const summary = await scan({ dwellirNative });
    expect(summary).toMatchObject({ configsSucceeded: 0, runtimeBudgetHit, coverageVerdicts: { [state.configKey]: "failed" } });
    expect(state.lastSucceededAt).toBe(10);
    expect(state.cursorValue).toBe(200);
    expectFinalized({ nextCursor: 200, outcome });
  });

  it.each([["config cap", 1, true], ["shared scan cap", 0, false]] as const)("attributes a Tron stop one request short to its %s", async (_cap, queued, planned) => {
    const onboarding = CONTRACT_CONFIGS.filter((config) => config.chain.chainId === "robinhood").slice(0, queued)
      .map((config) => makeState(config, { cursorValue: 0, lastAttemptedAt: 2 }));
    const state = makeState(TRON_CONFIG, { lastAttemptedAt: 1 });
    loadOnlyConfigState(state, ...onboarding);
    const { runBudget } = scanArgs();
    runBudget.subrequestBudget.limit = 1_000;
    mocks.fetchTronEventsWithRpc.mockImplementationOnce(async ({ runBudget: { subrequestBudget: cap } }) => {
      cap.count = cap.limit - 1;
      return { ...result, safeHead: 300, incomplete: true, failureSamples: ["tron-rpc-budget-exhausted"] };
    });
    const summary = await scan({ runBudget, dwellirNative });
    expect(summary.runtimeBudgetHit).toBe(!planned);
    expect(summary.coverageFailureConfigs[0]).toMatchObject({ configKey: state.configKey,
      samples: ["tron-rpc-budget-exhausted", ...(planned ? ["config-subrequest-limit"] : [])] });
  });

  it("keeps a stale solid-head failure unavailable without advancing its cursor or success clock", async () => {
    const desiredSafeHead = 1_793_196_000_000, cursorValue = desiredSafeHead - 6 * 60 * 60_000, lastSucceededAt = Math.floor(cursorValue / 1000);
    const state = makeState(TRON_CONFIG, { cursorValue, lastSucceededAt });
    loadOnlyConfigState(state);
    mocks.fetchTronEventsWithRpc.mockResolvedValueOnce({
      ...result, maxBlock: cursorValue, scannedToTimestamp: null, safeHead: desiredSafeHead, incomplete: true, apiError: true, coveredTopicCount: 0,
      failureSamples: ["tron-rpc-stale-solid-head"], tronRpc: { ...telemetry, source: "unavailable", fallbackReason: "tron-rpc-stale-solid-head" },
    } satisfies FetchTronEventsIncrementalResult);
    const summary = await scan({ dwellirNative });
    expect(state).toMatchObject({ cursorValue, lastSucceededAt, lastOutcome: "provider_error", consecutiveFailures: 1 });
    expect(summary).toMatchObject({ configsAttempted: 1, configsSucceeded: 0, apiErrors: 1, runtimeBudgetHit: false, coverageOutcomeCounts: { provider_error: 1 } });
    expect(summary.coverageVerdicts[state.configKey]).toBe("failed");
    expect(summary.configLag[state.configKey]).toEqual({ cursorKind: "tron_timestamp_ms", frontier: null, safeHead: desiredSafeHead, lag: null });
    expect(summary.coverageFailureConfigs).toEqual([{ configKey: state.configKey, outcome: "provider_error", cursorKind: "tron_timestamp_ms", frontier: null, safeHead: desiredSafeHead, lag: null, samples: ["tron-rpc-stale-solid-head"] }]);
    expect(mocks.finalizeBlacklistConfigAttempt).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ expectedCursor: cursorValue }), expect.objectContaining({ nextCursor: null, observedSafeHead: desiredSafeHead, outcome: "provider_error" }), undefined, 7);
    expect(mocks.fetchTronEventsIncremental).not.toHaveBeenCalled();
  });

  it("retains the old event path when Tron is disabled in the admitted capability", async () => {
    loadOnlyConfigState(makeState(TRON_CONFIG));
    mocks.fetchTronEventsIncremental.mockResolvedValue({ ...result, usedRpcLogs: false, tronRpc: undefined });
    await scan({ dwellirNative: { readJson: vi.fn(), isNetworkEnabled: () => false } });
    expect(mocks.fetchTronEventsWithRpc).not.toHaveBeenCalled();
    expect(mocks.fetchTronEventsIncremental).toHaveBeenCalledOnce();
  });

  it("leaves the TronGrid circuit untouched when local admission truncates the event scan", async () => {
    loadOnlyConfigState(makeState(TRON_CONFIG));
    mocks.fetchTronEventsIncremental.mockResolvedValue({ ...result, usedRpcLogs: false, tronRpc: undefined, incomplete: true, apiError: false, scannedToTimestamp: null, coveredTopicCount: 0, localBudgetStop: true });
    const summary = await scan({ dwellirNative: { readJson: vi.fn(), isNetworkEnabled: () => false } });
    expect(mocks.recordOutcomeSafe).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ apiErrors: 0, runtimeBudgetHit: true, coverageOutcomeCounts: { incomplete: 1 } });
  });

  it("records an observed TronGrid failure even when the scan ends on a neutral request budget limit", async () => {
    loadOnlyConfigState(makeState(TRON_CONFIG));
    mocks.fetchTronEventsWithRpc.mockResolvedValue({ ...result, incomplete: true, apiError: false, safeHead: 300,
      tronRpc: { ...telemetry, trongridRpcCalls: 1, fallbackReason: "tron-rpc-budget-exhausted",
        trongridFailureReason: "tron-rpc-transport-error" },
    });
    await scan({ dwellirNative });
    expect(mocks.recordOutcomeSafe).toHaveBeenCalledExactlyOnceWith(expect.anything(), CIRCUIT_SOURCE.TRONGRID, false);
    expectFinalized({ nextCursor: 200, outcome: "incomplete" });
  });

  it("rechecks TronGrid admission after a failed config opens its circuit while continuing Dwellir", async () => {
    const configs = CONTRACT_CONFIGS.filter((config) => config.chain.type === "tron" && !config.tronRpcBootstrap).slice(0, 2);
    loadOnlyConfigState(...configs.map((config) => makeState(config)));
    let tronGridAllowed = true;
    mocks.shouldAttemptFetch.mockImplementation(async (_db, source) => source !== CIRCUIT_SOURCE.TRONGRID || tronGridAllowed);
    mocks.recordOutcomeSafe.mockImplementationOnce(async (_db, source, successful) => {
      if (source === CIRCUIT_SOURCE.TRONGRID && !successful) tronGridAllowed = false;
    });
    mocks.fetchTronEventsWithRpc.mockResolvedValueOnce({ ...result,
      incomplete: true, apiError: true, scannedToTimestamp: null, coveredTopicCount: 0,
      tronRpc: { ...telemetry, trongridRpcCalls: 1, fallbackReason: "tron-rpc-providers-unavailable",
        trongridFailureReason: "tron-rpc-transport-error" },
    }).mockResolvedValue(result);
    const readJson = vi.fn().mockRejectedValue(new Error("Dwellir unavailable"));
    const summary = await scan({ shardCount: 1, dwellirNative: { readJson } });
    expect(mocks.fetchTronEventsWithRpc.mock.calls.map(([args]) => args.eventApiAllowed)).toEqual([true, false]);
    expect(summary.configsAttempted).toBe(2);
    expect(mocks.fetchTronEventsIncremental).not.toHaveBeenCalled();
    expect(mocks.recordOutcomeSafe).toHaveBeenCalledExactlyOnceWith(expect.anything(), CIRCUIT_SOURCE.TRONGRID, false);

    // The shared RPC reader must honor the updated gate too, not only the event fallback.
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
    try {
      await expect(mocks.fetchTronEventsWithRpc.mock.calls[1][0].reader.getBlock(1))
        .rejects.toThrow("tron-rpc-providers-unavailable");
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
    }
  });
});
