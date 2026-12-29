import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEX_MEASURED_FRESHNESS_MAX_SEC, validateDexMeasuredExecutionProfile, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type * as Persistence from "../persistence";
import type * as Admission from "../admission";
import type * as EvmRpc from "../../../lib/evm-rpc";
import type * as Quoter from "../quoter-v2";
import type * as Registry from "../registry";
import type * as CryptoSwap from "../curve-cryptoswap";
import type * as StableSwap from "../curve-stableswap";
import { makeMeasuredTarget } from "@shared/test-utils/measured-execution.test-support";
import { DEX_MEASURED_EMPTY_POOL_REPROBE_SEC, type DexMeasuredQuoteOutcome } from "../persistence";
import { CURVE_STABLESWAP_ADAPTER_PROFILE_ID } from "../curve-stableswap";
import { UNISWAP_V4_ADAPTER_PROFILE_ID } from "../uniswap-v4";
import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { makeV3Target } from "./measured-execution.test-support";
import { syncDexMeasuredExecution, syncDexShadowMeasuredExecution } from "../sync";

const mocks = vi.hoisted(() => ({
  load: vi.fn(), publish: vi.fn(), block: vi.fn(), header: vi.fn(), verify: vi.fn(), bindings: vi.fn(), quotes: vi.fn(), cryptoVerify: vi.fn(),
  stableVerify: vi.fn(), quarantines: vi.fn(),
}));
vi.mock("../persistence", async (importOriginal) => ({
  ...await importOriginal<typeof Persistence>(),
  loadLatestPublishedDexMeasuredTargets: mocks.load,
  publishDexMeasuredQuoteGeneration: mocks.publish,
  loadLatestPublishedDexShadowMeasuredTargets: mocks.load,
  loadPositiveEmptyPoolQuarantines: mocks.quarantines,
  publishDexShadowMeasuredQuoteGeneration: mocks.publish,
  pruneDexMeasuredExecutionGenerations: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock("../admission", async (importOriginal) => ({
  ...await importOriginal<typeof Admission>(),
  loadPublishedScoreBearingDexRoutes: vi.fn(async () => []),
}));
vi.mock("../../../lib/evm-rpc", async (importOriginal) => ({
  ...await importOriginal<typeof EvmRpc>(),
  fetchEvmBlockNumber: mocks.block,
  fetchEvmBlockHeader: mocks.header,
}));
vi.mock("../../../lib/dex-market-primitives/source-pagination-state", () => ({
  readDexSourcePaginationState: vi.fn(async () => ({ cursor: null, cycleStartedAt: null })),
  writeDexSourcePaginationState: vi.fn(async () => ({ written: true })),
}));
vi.mock("../registry", async (importOriginal) => ({
  ...await importOriginal<typeof Registry>(),
  verifyDexMeasuredExecutionDeployment: mocks.verify,
}));
vi.mock("../quoter-v2", async (importOriginal) => ({
  ...await importOriginal<typeof Quoter>(),
  resolveQuoterV2PoolBindings: mocks.bindings,
  quoteQuoterV2Requests: mocks.quotes,
  validateQuoterV2ProfileProof: vi.fn(() => []),
}));
vi.mock("../curve-cryptoswap", async (importOriginal) => ({
  ...await importOriginal<typeof CryptoSwap>(),
  verifyCurveCryptoSwapDeployment: mocks.cryptoVerify,
}));
vi.mock("../curve-stableswap", async (importOriginal) => ({
  ...await importOriginal<typeof StableSwap>(),
  verifyCurveStableSwapDeployment: mocks.stableVerify,
}));

beforeEach(() => {
  mocks.load.mockReset();
  mocks.quarantines.mockReset().mockResolvedValue(new Map());
  mocks.block.mockReset().mockResolvedValue(null);
  mocks.header.mockReset().mockResolvedValue(null);
  mocks.verify.mockReset().mockResolvedValue({ ok: true, codeHash: `0x${"ab".repeat(32)}` });
  mocks.cryptoVerify.mockReset().mockResolvedValue({ ok: false, reason: "ng-kill-probe-unavailable" });
  mocks.stableVerify.mockReset().mockResolvedValue({ ok: false, reason: "block-header-unavailable" });
  mocks.bindings.mockReset().mockImplementation(async ({ requests }: Parameters<typeof Quoter.resolveQuoterV2PoolBindings>[0]) =>
    requests.map(({ target, factoryAddress, factoryCodeHash }) => ({ proof: {
      factoryAddress, factoryCodeHash, resolvedPoolAddress: target.poolId.split(":")[1],
      callData: "0x12", returnData: "0x34",
    } })));
  mocks.quotes.mockReset().mockImplementation(async ({ requests }: Parameters<typeof Quoter.quoteQuoterV2Requests>[0]) =>
    requests.map(({ target, inputUsd }) => ({ point: {
      amountInRaw: (BigInt(inputUsd) * 10n ** BigInt(target.tokenIn.decimals)).toString(),
      amountOutRaw: (BigInt(inputUsd) * 10n ** BigInt(target.tokenOut.decimals)).toString(),
      callData: "0x12", returnData: "0x34", inputUsd, outputUsd: inputUsd,
      costBps: 0, passesCostBound: true,
    } })));
  mocks.publish.mockReset().mockImplementation(async ({ generationId, outcomes }) => ({
    generationId, measuredCount: 0, failedCount: outcomes.length,
  }));
});
afterEach(() => vi.restoreAllMocks());

function catalog(targets: DexMeasuredExecutionTarget[]) {
  return { generationId: "pre-retirement-shadow-targets", publishedAt: 1_000, targets };
}

const retired = [
  makeV3Target({ adapterProfileId: "hybra-v3-quoter-v2", protocol: "hybra-finance-v3", chain: "hyperevm" }),
  makeV3Target({ adapterProfileId: "xswap-v3-quoter-v2", protocol: "xswap-v3", chain: "xdc" }),
  makeV3Target({ adapterProfileId: "uniswap-v4-hook-free-quoter-v1", protocol: "uniswap-v4", chain: "unichain" }),
  makeV3Target({ chain: "ethereum" }),
];

describe("measured EVM source-header admission", () => {
  const now = 1_790_000_000;
  const blockNumber = 25_536_894;

  it.each([
    ["old responsive head", now - DEX_MEASURED_FRESHNESS_MAX_SEC - 1, "stale-pinned-block"],
    ["future head", now + 61, "future-pinned-block"],
    ["missing header", null, "block-header-unavailable"],
  ] as const)("does not refresh measured evidence from %s", async (_label, timestamp, reason) => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const target = makeV3Target({ capturedAt: now - DEX_MEASURED_FRESHNESS_MAX_SEC - 600 });
    mocks.load.mockResolvedValue(catalog([target]));
    mocks.block.mockResolvedValue(blockNumber);
    mocks.header.mockResolvedValue(timestamp == null ? null : {
      number: blockNumber, timestamp, hash: `0x${"ab".repeat(32)}`,
    });
    await syncDexMeasuredExecution(makeNoopD1(), new Map());
    expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({
      outcomes: [expect.objectContaining({ status: "failed", failureReason: reason })],
    }));
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.quotes).not.toHaveBeenCalled();
  });

  it.each([30, DEX_MEASURED_FRESHNESS_MAX_SEC])("publishes the original source clock at inclusive age %s", async (age) => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const target = makeV3Target({ capturedAt: now - DEX_MEASURED_FRESHNESS_MAX_SEC - 600 });
    const generation = catalog([target]);
    mocks.load.mockResolvedValue(generation);
    mocks.block.mockResolvedValue(blockNumber);
    mocks.header.mockResolvedValue({ number: blockNumber, timestamp: now - age, hash: `0x${"ab".repeat(32)}` });
    await syncDexMeasuredExecution(makeNoopD1(), new Map());
    const publication = mocks.publish.mock.calls[0]![0];
    const outcome = publication.outcomes[0] as DexMeasuredQuoteOutcome;
    expect(outcome.status).toBe("measured");
    expect(outcome.profile?.quotedAt).toBe(now - age);
    expect(outcome.profile?.blockHash).toBe(`0x${"ab".repeat(32)}`);
    for (const read of [mocks.verify, mocks.bindings, mocks.quotes]) {
      expect(read.mock.calls.length).toBeGreaterThan(0);
      for (const [request] of read.mock.calls) {
        expect(request).toMatchObject({ blockNumber, blockHash: `0x${"ab".repeat(32)}` });
      }
    }
    expect(publication.quotedAt).toBe(now);
    expect(mocks.header).toHaveBeenCalledWith("ethereum", blockNumber, expect.any(Object));
    expect(validateDexMeasuredExecutionProfile({
      profile: outcome.profile, quotedTarget: target, currentTarget: target,
      expectedTargetGenerationId: generation.generationId,
      expectedQuoteGenerationId: publication.generationId,
      nowSec: now - age + DEX_MEASURED_FRESHNESS_MAX_SEC + 1,
    })).toContain("stale-observation");
  });

  it("does not accept a replacement canonical hash at the same number after verification", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const target = makeV3Target({ capturedAt: now - 60 });
    const hashA = `0x${"ab".repeat(32)}`;
    const hashB = `0x${"cd".repeat(32)}`;
    mocks.load.mockResolvedValue(catalog([target]));
    mocks.block.mockResolvedValue(blockNumber);
    mocks.header.mockResolvedValue({ number: blockNumber, timestamp: now - 30, hash: hashA });
    mocks.verify.mockImplementation(async () => {
      mocks.header.mockResolvedValue({ number: blockNumber, timestamp: now - 30, hash: hashB });
      return { ok: true, codeHash: hashA };
    });
    mocks.bindings.mockResolvedValue([{ failureReason: "factory-pool-rpc-unavailable" }]);
    await syncDexMeasuredExecution(makeNoopD1(), new Map());
    expect(mocks.bindings).toHaveBeenCalledWith(expect.objectContaining({ blockNumber, blockHash: hashA }));
    expect(mocks.header).toHaveBeenCalledTimes(1);
    expect(mocks.quotes).not.toHaveBeenCalled();
    expect(mocks.publish.mock.calls[0]![0].outcomes[0]).toMatchObject({
      status: "failed", failureReason: "factory-pool-rpc-unavailable",
    });
  });

  it("publishes an unavailable CryptoSwap kill proof as an observed failed attempt, never a measured quote", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const target = makeMeasuredTarget({
      stablecoinId: "crvusd-curve", adapterProfileId: "curve-cryptoswap-get-dy-v1", protocol: "curve",
      poolId: "ethereum:0x313698667d7fdd6789a9bc70821309ff891e729a", capturedAt: now - 60,
    });
    mocks.load.mockResolvedValue(catalog([target]));
    mocks.block.mockResolvedValue(blockNumber);
    mocks.header.mockResolvedValue({ number: blockNumber, timestamp: now - 30, hash: `0x${"ab".repeat(32)}` });
    const result = await syncDexMeasuredExecution(makeNoopD1(), new Map());
    expect(mocks.cryptoVerify).toHaveBeenCalledWith(expect.objectContaining({
      blockNumber, blockHash: `0x${"ab".repeat(32)}`,
    }));
    expect(mocks.quarantines).not.toHaveBeenCalled();
    expect(mocks.publish.mock.calls[0]![0].outcomes).toEqual([expect.objectContaining({
      status: "failed", failureReason: "ng-kill-probe-unavailable", observedThisRun: true,
    })]);
    expect(result.status).toBe("degraded");
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ failedCount: 1, attemptedFailureCount: 1 });
  });

  it("passes current wall-clock nowSec to Curve StableSwap verify rather than stale startedAt", async () => {
    let clockMs = now * 1000;
    vi.spyOn(Date, "now").mockImplementation(() => clockMs);
    const target = makeMeasuredTarget({
      stablecoinId: "dai-makerdao", adapterProfileId: CURVE_STABLESWAP_ADAPTER_PROFILE_ID, protocol: "curve",
      poolId: "ethereum:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7", capturedAt: now - 60,
    });
    mocks.load.mockResolvedValue(catalog([target]));
    mocks.block.mockImplementation(async () => {
      clockMs += 90_000;
      return blockNumber;
    });
    await syncDexMeasuredExecution(makeNoopD1(), new Map());
    expect(mocks.stableVerify).toHaveBeenCalledWith(expect.objectContaining({
      blockNumber,
      nowSec: now + 90,
    }));
  });
});

describe("positively empty pool quarantine reuse", () => {
  const now = 1_790_000_000;

  it("matches a raw V4 PoolId proof against the target's chain-scoped identity and scopes quarantine lookup to uniswap-v4", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const rawPoolId = `0x${"11".repeat(32)}`;
    const v3Target = makeV3Target({ chain: "ethereum", capturedAt: now - 600 });
    const target = makeV3Target({
      adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
      protocol: "uniswap-v4",
      poolId: `ethereum:${rawPoolId}`,
      capturedAt: now - 600,
    });
    // The persisted proof names the bare 32-byte PoolId; the target stores the
    // chain-scoped key, so the hold predicate must compare them in one space.
    expect(canonicalExitRouteAssetKey(target.chain, rawPoolId)).toBe(target.poolId);
    mocks.load.mockResolvedValue(catalog([v3Target, target]));
    mocks.quarantines.mockResolvedValue(new Map([[target.targetId, {
      adapterProfileId: target.adapterProfileId,
      targetId: target.targetId,
      emptyPoolObservation: {
        observedAtSec: now - 1_800,
        sourceQuoteGenerationId: "empty-generation",
        blockNumber: 25_618_353,
        poolId: rawPoolId,
        liquidity: "0",
        sqrtPriceX96: "0",
      },
      reprobeEligibleAtSec: now - 1_800 + DEX_MEASURED_EMPTY_POOL_REPROBE_SEC,
      reused: false,
    }]]));

    const result = await syncDexMeasuredExecution(makeNoopD1(), new Map());

    expect(mocks.quarantines).toHaveBeenCalledWith(
      expect.anything(),
      "active",
      [target.targetId],
      undefined,
      new Map([[target.targetId, target.stablecoinId]]),
      now,
    );
    expect(mocks.publish.mock.calls[0]![0].outcomes).toContainEqual(expect.objectContaining({
      target,
      status: "failed",
      failureReason: "pool-uninitialized-or-empty",
      observedThisRun: false,
      rawPayload: expect.objectContaining({
        reused: true,
        emptyPoolObservation: expect.objectContaining({ poolId: rawPoolId, observedAtSec: now - 1_800 }),
      }),
    }));
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      quarantinedEmptyPoolCount: 1,
      positiveEmptyPoolCount: 1,
    });
  });
});

describe("current shadow membership at the persisted catalog boundary", () => {
  it("never requotes retired or moved-active IDs from an old published pointer", async () => {
    mocks.load.mockResolvedValue(catalog(retired));
    await syncDexShadowMeasuredExecution(makeNoopD1(), new Map());
    expect(mocks.block).not.toHaveBeenCalled();
    expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({
      outcomes: retired.map((target) => expect.objectContaining({
        target, status: "failed", failureReason: "current-policy-target-excluded", observedThisRun: false,
      })),
    }));
  });

  it.each([null, catalog([])])("distinguishes missing and intentional empty catalogs without publishing quotes", async (generation) => {
    mocks.load.mockResolvedValue(generation);
    const result = await syncDexShadowMeasuredExecution(makeNoopD1(), new Map());
    expect(result.productivity?.reason).toBe(generation ? "target-generation-empty" : "target-generation-missing");
    expect(mocks.block).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("does not convert a failed catalog read into accepted empty evidence", async () => {
    mocks.load.mockRejectedValue(new Error("catalog-read-failed"));
    await expect(syncDexShadowMeasuredExecution(makeNoopD1(), new Map())).rejects.toThrow("catalog-read-failed");
    expect(mocks.block).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });
});
