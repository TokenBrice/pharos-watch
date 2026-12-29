import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { makeMintBurnConfig } from "../../test-helpers/__shared/mint-burn-config";
import { fetchConservationBoundaries, needsMintBurnConservationBoundaries, persistMintBurnConservation } from "../../lib/mint-burn-conservation";
import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";
import { createMintBurnConfigSummary, syncMintBurnConfig } from "../mint-burn/sync-config";
import type { SyncMintBurnConfigInput } from "../mint-burn/sync-config";
import type * as SyncConfigModule from "../mint-burn/sync-config";
import { mintBurnScanRequestFloor, syncMintBurnConfigWithRetries } from "../mint-burn/scan-with-retry";

vi.mock("../mint-burn/sync-config", async (importOriginal) => ({
  ...await importOriginal<typeof SyncConfigModule>(), syncMintBurnConfig: vi.fn(),
}));
vi.mock("../../lib/mint-burn-conservation", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/mint-burn-conservation")>(),
  fetchConservationBoundaries: vi.fn(),
  conservationOnlyEventDefsFor: () => [],
  needsMintBurnConservationBoundaries: vi.fn(() => false),
}));
const config = makeMintBurnConfig({ events: [{ signature: "Mint(uint256)", topicHash: `0x${"1".repeat(64)}`,
  direction: "mint", amountEncoding: "first-data-uint256" }] });
function input(): SyncMintBurnConfigInput {
  return { db: {} as D1Database, config, key: "key", tier: "critical", fromBlock: 100, scanTo: 199,
    chainHead: 200, rpcEndpoints: [], configBudgetLimit: 20, runTimestamp: 1200,
    priceContext: { priceObservations: new Map(), priceHistory: new Map() }, chainTimestampCache: new Map(),
    txContextCache: new Map(), affectedHours: new Map(), conservationBoundary: { status: "unavailable", reason: "audit-rpc-unavailable" } };
}
beforeEach(() => {
  vi.mocked(needsMintBurnConservationBoundaries).mockReturnValue(false);
  vi.mocked(fetchConservationBoundaries).mockReset().mockResolvedValue(new Map());
  vi.mocked(syncMintBurnConfig).mockReset().mockImplementation(async (request) => ({
    summary: { ...createMintBurnConfigSummary(config, request.key, request.tier),
      requestBudgetUsed: request.configBudgetLimit, errors: 1, advanceReason: "scan-coverage-unproven" },
    apiErrors: 1, effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0, atomicRoundtripsDetected: 0,
    cursorDecision: { kind: "hold" as const, reason: "scan-coverage-unproven" as const }, newLastBlock: null,
  }));
});
describe("certified adaptive scan prefixes", () => {
  it("reserves retry requests and never exceeds the per-config budget", async () => {
    const result = await syncMintBurnConfigWithRetries(input());
    expect(result.newLastBlock).toBeNull();
    expect(result.summary).toMatchObject({ scanAttempts: 3, requestBudgetUsed: 20, advanceReason: "scan-coverage-unproven" });
    expect(vi.mocked(syncMintBurnConfig).mock.calls.map(([scan]) => [scan.fromBlock, scan.scanTo, scan.configBudgetLimit]))
      .toEqual([[100, 199, 10], [100, 149, 5], [100, 124, 5]]);
  });
  it("certifies a smaller prefix with fresh conservation boundaries and retains prior failure health", async ({ onTestFinished }) => {
    const { db, sqlite } = createLatestSchemaSqlite();
    onTestFinished(() => sqlite.close());
    const request = { ...input(), db };
    const boundary = { status: "unavailable" as const, reason: "incomplete-log-range" as const };
    vi.mocked(fetchConservationBoundaries).mockImplementation(async ({ budget }) => {
      budget.count += 1;
      return new Map([[request.key, boundary]]);
    });
    vi.mocked(syncMintBurnConfig).mockImplementation(async (scan) => {
      expect(await persistMintBurnConservation(scan.db, {
        version: 1, key: scan.key, configFingerprint: "test", stablecoinId: config.stablecoinId,
        chainId: config.chain.chainId, address: config.contractAddress, decimals: config.decimals,
        checkedAt: scan.runTimestamp, fromBlock: scan.fromBlock, toBlock: scan.scanTo,
        status: scan.scanTo === 199 ? "unavailable" : "ok",
      })).toEqual({ written: true });
      const scanCoverage = scan.scanTo === 199
        ? undefined
        : { configKey: scan.key, configFingerprint: "test", chainId: config.chain.chainId,
            fromBlock: scan.fromBlock, toBlock: scan.scanTo, fromTimestamp: 1000, toTimestamp: 1100, finalizedBlock: 200, acceptedAt: 1200 };
      return {
        summary: { ...createMintBurnConfigSummary(config, scan.key, scan.tier), requestBudgetUsed: 2,
          errors: scan.scanTo === 199 ? 1 : 0, advanceReason: "full-success-empty" },
        apiErrors: scan.scanTo === 199 ? 1 : 0, rpcEvidenceIncomplete: scan.scanTo === 199,
        effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0, atomicRoundtripsDetected: 0,
        cursorDecision: scanCoverage
          ? { kind: "certified-range" as const, toBlock: scan.scanTo, scanCoverage }
          : { kind: "hold" as const, reason: "scan-coverage-unproven" as const },
        newLastBlock: scan.scanTo === 199 ? null : scan.scanTo,
        ...(scanCoverage ? { scanCoverage } : {}),
      };
    });
    const result = await syncMintBurnConfigWithRetries(request);
    expect(sqlite.prepare("SELECT json_extract(value, '$.status') AS verdict, json_extract(value, '$.toBlock') AS height FROM cache WHERE key = ?").get(request.key))
      .toEqual({ verdict: "ok", height: 149 });
    expect(result.newLastBlock).toBe(149);
    expect(result.scanCoverage?.toBlock).toBe(149);
    expect(result.rpcEvidenceIncomplete).toBe(false);
    expect(result.summary).toMatchObject({ scanAttempts: 2, advanceReason: "partial-frontier", requestBudgetUsed: 5, errors: 1 });
    expect(fetchConservationBoundaries).toHaveBeenCalledWith(expect.objectContaining({
      requests: [{ key: request.key, config, fromBlock: 100, toBlock: 149 }],
    }));
    expect(vi.mocked(syncMintBurnConfig).mock.calls[1]![0].conservationBoundary).toBe(boundary);
  });
  it("does not retry or skip a permanently unproved single block", async () => {
    const result = await syncMintBurnConfigWithRetries({ ...input(), scanTo: 100 });
    expect(result.newLastBlock).toBeNull();
    expect(result.summary).toMatchObject({ scanAttempts: 1, advanceReason: "scan-coverage-unproven" });
    expect(syncMintBurnConfig).toHaveBeenCalledTimes(1);
    expect(fetchConservationBoundaries).not.toHaveBeenCalled();
  });
  it("does not start another attempt past the deadline", async () => {
    const result = await syncMintBurnConfigWithRetries({ ...input(), deadlineMs: Date.now() + 1000 });
    expect(result.summary.scanAttempts).toBe(1);
  });
  it.each(["timestamp", "decode", "partial-topic", "quarantine", "receipt"])("re-scans exactly before a known %s failure near the range start", async (failure) => {
    const request = { ...input(), scanTo: 50_000, chainHead: 50_000 };
    vi.mocked(syncMintBurnConfig).mockImplementation(async (scan) => {
      const summary = createMintBurnConfigSummary(config, scan.key, scan.tier);
      summary.requestBudgetUsed = 2;
      summary.coverageFrontier = scan.scanTo > 102 ? 99 : scan.scanTo;
      if (scan.scanTo > 102) {
        if (failure === "timestamp") summary.earliestMissingTimestampBlock = 103;
        if (failure === "decode") summary.earliestDecodeFailureBlock = 103;
        if (failure === "partial-topic") summary.coverageFrontier = 102;
        // Without its block hour the receipt is not durable and still pins the retry.
        if (failure === "quarantine" || failure === "receipt") summary.decodeQuarantines = [{
          blockNumber: 103, transactionHash: "0xfailed", logIndex: "0x0", reason: "amount-decode-retry-exhausted", attempts: 3,
          disposition: "decode-retry-exhausted", blockTimestamp: failure === "receipt" ? 1050 : null,
        }];
        if (failure === "receipt") summary.advanceReason = "decode-quarantine-advance";
      }
      const scanCoverage = scan.scanTo > 102
        ? undefined
        : { configKey: scan.key, configFingerprint: "test", chainId: "ethereum",
            fromBlock: scan.fromBlock, toBlock: scan.scanTo, fromTimestamp: 1000, toTimestamp: 1100, finalizedBlock: 50_000, acceptedAt: 1200 };
      const cursorDecision = scanCoverage
        ? { kind: "certified-range" as const, toBlock: scan.scanTo, scanCoverage }
        : failure === "receipt"
        ? { kind: "durable-quarantine" as const, toBlock: scan.scanTo }
        : { kind: "hold" as const, reason: "scan-coverage-unproven" as const };
      return { summary, apiErrors: 0, effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0, atomicRoundtripsDetected: 0,
        cursorDecision,
        newLastBlock: scan.scanTo > 102 ? failure === "receipt" ? scan.scanTo : null : scan.scanTo,
        ...(scanCoverage ? { scanCoverage } : {}) };
    });
    const result = await syncMintBurnConfigWithRetries(request);
    if (failure === "receipt") {
      // A durable receipt no longer pins the frontier: one cursor-only advance, no proof.
      expect(syncMintBurnConfig).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ newLastBlock: 50_000, rpcEvidenceIncomplete: false,
        summary: { advanceReason: "decode-quarantine-advance", scanAttempts: 1 } });
      expect(result.scanCoverage).toBeUndefined();
      return;
    }
    expect(vi.mocked(syncMintBurnConfig).mock.calls.map(([scan]) => [scan.fromBlock, scan.scanTo])).toEqual([[100, 50_000], [100, 102]]);
    expect(result.newLastBlock).toBe(102);
    expect(result.scanCoverage?.toBlock).toBe(102);
    expect(result.summary.scanAttempts).toBe(2);
  });

  it("reserves all three fresh conservation batches before retrying a supported prefix", async () => {
    vi.mocked(needsMintBurnConservationBoundaries).mockReturnValue(true);
    vi.mocked(fetchConservationBoundaries).mockImplementation(async ({ budget }) => {
      budget.count += 3;
      return new Map();
    });
    await syncMintBurnConfigWithRetries({ ...input(), configBudgetLimit: 9 });
    expect(vi.mocked(syncMintBurnConfig).mock.calls.map(([scan]) => scan.configBudgetLimit)).toEqual([3, 3]);
  });

  it("funds conditional DAI proof and re-fetches exact shortened boundaries without inheriting the parent", async () => {
    const actual = await vi.importActual<typeof import("../../lib/mint-burn-conservation")>("../../lib/mint-burn-conservation");
    const dai = MINT_BURN_CONFIGS.find((candidate) => candidate.stablecoinId === "dai-makerdao")!;
    expect(actual.getMintBurnConservationEligibility(dai).supported).toBe(false);
    expect(actual.needsMintBurnConservationBoundaries(dai)).toBe(true);
    vi.mocked(needsMintBurnConservationBoundaries).mockImplementation(actual.needsMintBurnConservationBoundaries);
    const request = { ...input(), config: dai, configBudgetLimit: 20 };
    const shortenedBoundary = { status: "unavailable" as const, reason: "incomplete-log-range" as const };
    vi.mocked(fetchConservationBoundaries).mockImplementation(async ({ budget }) => {
      budget.count += 3;
      return new Map([[request.key, shortenedBoundary]]);
    });
    vi.mocked(syncMintBurnConfig).mockImplementation(async (scan) => {
      const scanCoverage = scan.scanTo === 199
        ? undefined
        : { configKey: scan.key, configFingerprint: "shortened", chainId: "ethereum",
            fromBlock: scan.fromBlock, toBlock: scan.scanTo, fromTimestamp: 1000, toTimestamp: 1100, finalizedBlock: 200, acceptedAt: 1200 };
      return {
        summary: { ...createMintBurnConfigSummary(dai, scan.key, scan.tier), requestBudgetUsed: 2,
          errors: scan.scanTo === 199 ? 1 : 0, advanceReason: "full-success-empty" },
        apiErrors: scan.scanTo === 199 ? 1 : 0, effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0,
        atomicRoundtripsDetected: 0,
        cursorDecision: scanCoverage
          ? { kind: "certified-range" as const, toBlock: scan.scanTo, scanCoverage }
          : { kind: "hold" as const, reason: "scan-coverage-unproven" as const },
        newLastBlock: scan.scanTo === 199 ? null : scan.scanTo,
        ...(scanCoverage ? { scanCoverage } : {}),
      };
    });
    const result = await syncMintBurnConfigWithRetries(request);
    expect(result.newLastBlock).toBe(149);
    expect(result.scanCoverage?.configFingerprint).toBe("shortened");
    expect(result.summary.requestBudgetUsed).toBe(7);
    expect(result.summary.requestBudgetUsed).toBeLessThanOrEqual(request.configBudgetLimit);
    expect(fetchConservationBoundaries).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requests: [{ key: request.key, config: dai, fromBlock: 100, toBlock: 149 }],
    }));
    expect(vi.mocked(syncMintBurnConfig).mock.calls.map(([scan]) => [scan.fromBlock, scan.scanTo])).toEqual([[100, 199], [100, 149]]);
    expect(vi.mocked(syncMintBurnConfig).mock.calls[1]![0].conservationBoundary).toBe(shortenedBoundary);
    expect(vi.mocked(syncMintBurnConfig).mock.calls[1]![0].conservationBoundary).not.toBe(request.conservationBoundary);
  });

  it("includes paged logs, a cold provider head and both header phases in the request floor", () => {
    const request = input();
    const preferred = { url: "https://rpc.example", operator: "dwellir" as const, keyed: true, position: "registry" as const,
      stateHistory: "archive" as const, logsHistory: "full" as const, maxLogBlockSpan: 10_000 };
    const scan = { ...request, fromBlock: 1, scanTo: 50_000,
      rpcEndpoints: [preferred, { ...preferred, url: "https://fallback.example", operator: "alchemy" as const }] };
    expect(mintBurnScanRequestFloor(scan)).toBe(8);
    expect(mintBurnScanRequestFloor({ ...scan, endpointHeads: new Map([[preferred.url, 50_000]]) })).toBe(7);
  });

  it("falls back to halfTo when a known timestamp frontier exceeds the remaining retry budget", async () => {
    const preferred = { url: "https://rpc.example", operator: "dwellir" as const, keyed: true, position: "registry" as const,
      stateHistory: "archive" as const, logsHistory: "full" as const, maxLogBlockSpan: 10_000 };
    const twoEvents = makeMintBurnConfig({ events: ["mint", "burn"].map((direction, i) => ({
      signature: `${direction}(uint256)`, topicHash: `0x${String(i + 1).repeat(64)}`,
      direction: direction as "mint" | "burn", amountEncoding: "first-data-uint256" as const,
    })) });
    vi.mocked(needsMintBurnConservationBoundaries).mockReturnValue(true);
    vi.mocked(fetchConservationBoundaries).mockImplementation(async ({ budget }) => {
      budget.count += 3;
      return new Map();
    });
    vi.mocked(syncMintBurnConfig).mockImplementation(async (scan) => {
      const summary = createMintBurnConfigSummary(twoEvents, scan.key, scan.tier);
      summary.requestBudgetUsed = scan.scanTo === 40_000 ? 11 : 6;
      if (scan.scanTo === 40_000) {
        // Known frontier at 35,000 still needs 4 Dwellir pages (floor 10 + 3 boundary = 13 > 11 remaining),
        // whereas halfTo (20,000) needs 2 pages (floor 6 + 3 boundary = 9 <= 11).
        summary.earliestMissingTimestampBlock = 35_001;
        summary.errors = 1;
        summary.advanceReason = "scan-coverage-unproven";
        return { summary, apiErrors: 1, effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0, atomicRoundtripsDetected: 0,
          cursorDecision: { kind: "hold" as const, reason: "scan-coverage-unproven" as const }, newLastBlock: null };
      }
      summary.advanceReason = "full-success-events";
      const scanCoverage = { configKey: scan.key, configFingerprint: "test", chainId: twoEvents.chain.chainId,
        fromBlock: scan.fromBlock, toBlock: scan.scanTo, fromTimestamp: 1000, toTimestamp: 1100, finalizedBlock: 40_000, acceptedAt: 1200 };
      return { summary, apiErrors: 0, effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0, atomicRoundtripsDetected: 0,
        cursorDecision: { kind: "certified-range" as const, toBlock: scan.scanTo, scanCoverage },
        newLastBlock: scan.scanTo,
        scanCoverage };
    });
    const result = await syncMintBurnConfigWithRetries({
      ...input(),
      config: twoEvents,
      fromBlock: 1,
      scanTo: 40_000,
      chainHead: 40_000,
      rpcEndpoints: [preferred],
      endpointHeads: new Map([[preferred.url, 40_000]]),
      configBudgetLimit: 22,
    });
    expect(vi.mocked(syncMintBurnConfig).mock.calls.map(([scan]) => [scan.fromBlock, scan.scanTo])).toEqual([
      [1, 40_000],
      [1, 20_000],
    ]);
    expect(result.newLastBlock).toBe(20_000);
    expect(result.summary.advanceReason).toBe("partial-frontier");
    expect(result.summary.requestBudgetUsed).toBeLessThanOrEqual(22);
  });
});
