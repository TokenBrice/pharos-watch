import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAFETY_SCORE_METHODOLOGY_VERSION as METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import type { PegSummaryCoin } from "@shared/types/peg";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { DEFAULT_CRON_TIMEOUT_MS } from "@shared/lib/scheduled-runner-registry";
import { createSlotDeadline } from "../../lib/cron-timeouts";
import type { DwellirNativeCapability } from "../../lib/dwellir-native";

const ASSET_ID = "usdc-circle";
const CLOCK_SEC = 1_783_891_200;
const DEX_UPDATED_AT = 1_783_891_100;
const STABLECOINS_UPDATED_AT = 1_783_891_000;
const DEX_GENERATION_ID = `dex-liquidity-${DEX_UPDATED_AT}`;

const mockLoadInputs = vi.fn();
const mockDerivePegAnalytics = vi.fn();
const mockPublishPegAnalytics = vi.fn();
const mockLoadExactDexGeneration = vi.fn();
const mockCommitCaptureControl = vi.fn();
const mockGetCacheUpdatedAt = vi.fn();
const mockLoadStablecoinsCache = vi.fn();
const mockCapturePegProvenance = vi.fn();
const mockBuildV9PegProvenanceSeed = vi.fn();
const mockObserveTransferMateriality = vi.fn();

vi.mock("@shared/lib/stablecoins/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@shared/lib/stablecoins/registry")>();
  const meta = original.ACTIVE_STABLECOINS.find((coin) => coin.id === ASSET_ID)!;
  return { ...original, ACTIVE_STABLECOINS: [meta], ACTIVE_IDS: new Set([ASSET_ID]), ACTIVE_META_BY_ID: new Map([[ASSET_ID, meta]]) };
});

vi.mock("../../lib/report-cards-snapshot-inputs", () => ({ loadReportCardsSnapshotInputs: mockLoadInputs }));

vi.mock("../../lib/peg-analytics", () => ({ derivePegAnalyticsSnapshot: mockDerivePegAnalytics }));

vi.mock("../../lib/peg-analytics-cache", () => ({ publishPegAnalyticsCache: mockPublishPegAnalytics }));

vi.mock("../../lib/report-cards-snapshot", () => ({
  loadExactDexPublicationGeneration: mockLoadExactDexGeneration,
  buildNavPriceById: () => ({}),
  buildExitOutputPriceById: () => ({}),
  resolveExactRedemptionPublicationGeneration: () => "redemption-backstops-unavailable",
}));

vi.mock("../../lib/db-cache", () => ({ getCacheUpdatedAt: mockGetCacheUpdatedAt }));

vi.mock("../../lib/safety-score-v9/capture-control", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/safety-score-v9/capture-control")>(),
  commitCaptureControl: mockCommitCaptureControl,
}));

vi.mock("../../lib/stablecoins-cache", () => ({ loadStablecoinsCache: mockLoadStablecoinsCache }));

vi.mock("../../lib/safety-score-v9/peg-provenance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/safety-score-v9/peg-provenance")>()),
  captureSafetyScoreV9PegProvenanceById: mockCapturePegProvenance,
  buildSafetyScoreV9PegProvenanceSeedCacheEntry: mockBuildV9PegProvenanceSeed,
}));

vi.mock("../../lib/safety-score-v9/transfer-materiality-observer", () => ({
  observeSafetyScoreV9TransferMaterialityGeneration: mockObserveTransferMateriality,
  // The rows record whether the scoring clock had been taken when they were read.
  observeSolanaChainPartitions: async () => new Map([["clockTaken", mockDerivePegAnalytics.mock.calls.length > 0]]),
}));

vi.mock("../../lib/report-card-evidence-journal-store", () => ({ loadReportCardEvidenceJournalByIdV1: async () => ({}) }));

const { prepareSafetyScoreV9Input, V9_INPUT_STABLECOINS_SETTLE_MAX_WAIT_MS } = await import("../prepare-safety-score-v9-input");
const { buildNativeSafetyScoreV9Capture } = await import("../../lib/__tests__/safety-score-v9-capture.test-support");
const { NativeSafetyScoreV9InputSchema } = await import("../../lib/safety-score-v9/native-input");

type ProgressRow = {
  started_at: number;
  updated_at: number;
  stage: string | null;
  lease_owner: string | null;
  lease_until: number;
} | null;

function makeDb(progressRows: ProgressRow[] = [null], publicationRows: ({ published_at: number } | null)[] = [null]): D1Database {
  let progressIndex = 0;
  let publicationIndex = 0;
  return makeNoopD1({
    prepare: (sql: string) => ({
      bind: () => ({
        first: async () => {
          if (sql.includes("surface_publication_generations")) {
            return publicationRows[Math.min(publicationIndex++, publicationRows.length - 1)] ?? null;
          }
          return progressRows[Math.min(progressIndex++, progressRows.length - 1)] ?? null;
        },
      }),
    }),
  });
}

function pegSummary(): PegSummaryCoin {
  return {
    id: ASSET_ID,
    symbol: "USDC",
    name: "USD Coin",
    pegType: "peggedUSD",
    pegCurrency: "USD",
    governance: "centralized",
    currentDeviationBps: 1,
    // A scored row must carry the tracking anchor its score was computed at: the
    // capture recomputes the public score there as an equality guard, and an
    // empty event set over a known span scores 100.
    pegScore: 100,
    pegPct: 99.9,
    severityScore: 0,
    spreadPenalty: 0,
    eventCount: 0,
    worstDeviationBps: 12,
    activeDepeg: false,
    lastEventAt: null,
    trackingSpanDays: 1_000,
    historyCoverage: { startedAt: CLOCK_SEC - 1_000 * 86_400, source: "asset-age", status: "assumed" },
    methodologyVersion: "6.0",
  };
}

function snapshotInputs() {
  return {
    stablecoinsCached: stablecoinsCache(),
    dexLiquiditySnapshot: {
      map: {
        [ASSET_ID]: {
          liquidityScore: 80, concentrationHhi: 0.2, poolCount: 4, chainCount: 2, methodologyVersion: "1.0", updatedAt: DEX_UPDATED_AT,
        },
      },
      latestUpdatedAt: DEX_UPDATED_AT,
    },
    redemptionBackstopMap: {},
    redemptionSnapshotProvenance: { runId: null, methodologyVersion: null, latestUpdatedAt: null },
    liveReserveMap: new Map(),
    liveReserveProvenanceMap: new Map(),
    liquidityStale: false,
    redemptionStale: true,
    inputFreshness: {
      dexLiquidity: { updatedAt: DEX_UPDATED_AT, ageSeconds: 0, stale: false },
      redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
    },
    v9PublicationInputHealth: {
      dex: { state: "current" as const, generationId: DEX_GENERATION_ID, updatedAtSec: DEX_UPDATED_AT },
      redemption: { state: "not-applicable" as const, generationId: null, updatedAtSec: null },
      liveReserves: { state: "available" as const, coverageRatio: 1 },
    },
  };
}

function stablecoinsCache(updatedAt = STABLECOINS_UPDATED_AT) {
  return {
    kind: "ok" as const,
    updatedAt,
    payload: {
      peggedAssets: [
        {
          id: ASSET_ID,
          circulating: { peggedUSD: 1_000 },
          chainCirculating: { ethereum: { current: 1_000, circulatingPrevDay: 900, circulatingPrevWeek: 800, circulatingPrevMonth: 700 } },
          supplyObservedAt: updatedAt,
        },
      ],
      fxFallbackRates: {},
    },
  };
}

const FIXED_INPUT_KEYS = ["report-cards:fixed-input:exact", "safety-score-v9:supply-attribution-source:v1", "report-cards:v9-peg-provenance-seed:exact"];
const metadataOf = (result: { metadata?: string | null }) => JSON.parse(result.metadata ?? "{}");
const prepareDueSlot = (db: Parameters<typeof prepareSafetyScoreV9Input>[0], deadline?: Parameters<typeof prepareSafetyScoreV9Input>[5]) =>
  prepareSafetyScoreV9Input(db, undefined, undefined, new Map(), undefined, deadline, undefined, 900);

describe("prepareSafetyScoreV9Input", () => {
  beforeEach(() => {
    vi.useRealTimers();
    for (const mock of [
      mockLoadInputs,
      mockDerivePegAnalytics,
      mockPublishPegAnalytics,
      mockLoadExactDexGeneration,
      mockCommitCaptureControl,
      mockGetCacheUpdatedAt,
      mockLoadStablecoinsCache,
      mockCapturePegProvenance,
      mockBuildV9PegProvenanceSeed,
      mockObserveTransferMateriality,
    ]) {
      mock.mockReset();
    }
    mockLoadInputs.mockResolvedValue(snapshotInputs());
    mockDerivePegAnalytics.mockResolvedValue({
      nowSec: CLOCK_SEC, allEvents: [], eventsByCoin: new Map(), pegDataById: new Map([[ASSET_ID, pegSummary()]]),
    });
    mockPublishPegAnalytics.mockResolvedValue(true);
    mockLoadExactDexGeneration.mockResolvedValue({ generationId: DEX_GENERATION_ID, updatedAt: DEX_UPDATED_AT });
    mockCommitCaptureControl.mockResolvedValue(undefined);
    mockGetCacheUpdatedAt.mockResolvedValue(STABLECOINS_UPDATED_AT);
    mockLoadStablecoinsCache.mockResolvedValue(stablecoinsCache());
    mockCapturePegProvenance.mockReturnValue({ [ASSET_ID]: { marker: "compact-peg-provenance" } });
    mockBuildV9PegProvenanceSeed.mockImplementation(({ safetyScoreIdentity }) => ({
      key: "report-cards:v9-peg-provenance-seed:exact",
      value: JSON.stringify({ seed: "v9-peg-provenance", safetyScoreIdentity }),
      storedBytes: 320,
    }));
    mockObserveTransferMateriality.mockImplementation((input) =>
      ({
        schemaVersion: 1,
        kind: "safety-score-v9-transfer-materiality-generation",
        sourceBaseInputGenerationId: input.baseInputGenerationId,
        registryFingerprint: input.registryFingerprint,
        capturedAtSec: input.scoringClockSec,
        observationsByAssetId: {},
        generationId: `safety-score-v9-transfer-materiality:v1:${"a".repeat(64)}`,
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes an envelope-v2 capture and its seed under one v9-input identity", async () => {
    const dwellirNative: DwellirNativeCapability = { readJson: vi.fn() };
    const result = await prepareSafetyScoreV9Input(makeDb(), undefined, undefined, new Map(), undefined, undefined, dwellirNative);

    expect(mockCommitCaptureControl).toHaveBeenCalledTimes(1);
    const [, entries] = mockCommitCaptureControl.mock.calls[0]!;
    expect(entries.map((entry: { key: string }) => entry.key)).toEqual([...FIXED_INPUT_KEYS, "safety-score-v9:transfer-materiality-generation:v1"]);

    const envelope = JSON.parse(entries[0].value) as Record<string, unknown>;
    expect(envelope.schemaVersion).toBe(2);
    expect(envelope.safetyScoreIdentity).toMatchObject({
      model: "v9-input",
      schemaVersion: 1,
      methodologyVersion: METHODOLOGY_VERSION,
      publicationGenerationId: `report-cards:${METHODOLOGY_VERSION}:${STABLECOINS_UPDATED_AT}`,
    });
    expect((envelope.safetyScoreIdentity as { baseInputGenerationId: string }).baseInputGenerationId).toMatch(
      /^report-cards-input:v1:[a-f0-9]{64}$/,
    );

    expect(mockBuildV9PegProvenanceSeed).toHaveBeenCalledTimes(1);
    expect(mockBuildV9PegProvenanceSeed.mock.calls[0]![0].safetyScoreIdentity).toEqual(envelope.safetyScoreIdentity);
    const observedTransferInput = mockObserveTransferMateriality.mock.calls[0]![0];
    expect(JSON.parse(entries[1].value)).toMatchObject({
      schemaVersion: 1,
      kind: "safety-score-v9-supply-attribution-source",
      activeAssetIds: [],
    });
    const transferMateriality = JSON.parse(entries[3].value) as Record<string, unknown>;
    expect(transferMateriality).toMatchObject({
      sourceBaseInputGenerationId:
        (envelope.safetyScoreIdentity as { baseInputGenerationId: string }).baseInputGenerationId,
      registryFingerprint: observedTransferInput.registryFingerprint,
      capturedAtSec: observedTransferInput.scoringClockSec,
    });
    expect(mockObserveTransferMateriality).toHaveBeenCalledWith(expect.objectContaining({
      baseInputGenerationId:
        (envelope.safetyScoreIdentity as { baseInputGenerationId: string }).baseInputGenerationId,
      registryFingerprint: observedTransferInput.registryFingerprint,
      scoringClockSec: observedTransferInput.scoringClockSec,
      dwellirNative,
      solanaPartitionRows: new Map([["clockTaken", false]]),
    }));

    const metadata = JSON.parse(String(result.metadata));
    expect(metadata.activeAssets).toBe(1);
    expect(metadata.pegAnalyticsPublished).toBe(true);
    expect(metadata.dexGenerationId).toBe(DEX_GENERATION_ID);
    expect(metadata.redemptionGenerationSkew).toMatchObject({ skewSec: null, affectedAssetCount: null });
    expect(metadata.transferMateriality).toMatchObject({
      status: "published", generationId: transferMateriality.generationId, observedAssetCount: 0, acceptedAssetCount: 0,
      rejectedAssetCount: 0,
    });
    expect(metadata.stablecoinsCacheReadiness).toMatchObject({ pendingStartedAt: null });
    expect(result.itemCount).toBe(1);
  });

  it("passes the existing slot deadline, clipped to the preparation budget, to the census", async () => {
    vi.useFakeTimers();
    const now = CLOCK_SEC * 1000;
    vi.setSystemTime(now);
    const slot = createSlotDeadline(now - 13 * 60_000);
    await prepareSafetyScoreV9Input(makeDb(), undefined, undefined, new Map(), undefined, slot);
    expect(mockObserveTransferMateriality.mock.calls[0]![0].deadlineMs).toBe(slot.platformDeadlineMs);
    mockObserveTransferMateriality.mockClear();
    await prepareSafetyScoreV9Input(makeDb());
    expect(mockObserveTransferMateriality.mock.calls[0]![0].deadlineMs).toBe(now + DEFAULT_CRON_TIMEOUT_MS);
  });

  it("publishes the exact input without replacing transfer materiality after an unexpected observer failure", async () => {
    mockObserveTransferMateriality.mockRejectedValueOnce(new TypeError("observer invariant failed"));

    const result = await prepareSafetyScoreV9Input(makeDb());

    expect(mockCommitCaptureControl).toHaveBeenCalledTimes(1);
    const [, entries] = mockCommitCaptureControl.mock.calls[0]!;
    expect(entries.map((entry: { key: string }) => entry.key)).toEqual(FIXED_INPUT_KEYS);
    expect(result).toMatchObject({ status: "degraded", itemCount: 1 });
    expect(result.productivity).toEqual({
      productive: true,
      reason: "safety-score-v9-input-published-with-transfer-materiality-unavailable",
    });
    expect(JSON.parse(String(result.metadata)).transferMateriality).toEqual({
      status: "unavailable",
      code: "TypeError",
      message: "TypeError: observer invariant failed",
    });
  });

  it("propagates genuine observer cancellation without publishing a partial input batch", async () => {
    const controller = new AbortController();
    mockObserveTransferMateriality.mockImplementationOnce(async () => {
      controller.abort(new Error("observer cancelled"));
      throw new Error("observer stopped");
    });

    await expect(prepareSafetyScoreV9Input(makeDb(), controller.signal)).rejects.toThrow("observer cancelled");
    expect(mockCommitCaptureControl).not.toHaveBeenCalled();
  });

  it("captures a payload that parses under the native v4 schema and carries peg rows", async () => {
    const capture = await buildNativeSafetyScoreV9Capture({} as D1Database);

    expect(NativeSafetyScoreV9InputSchema.safeParse(capture.input).success).toBe(true);
    expect(capture.input.schemaVersion).toBe(4);
    expect(capture.input.captureKind).toBe("native-v9-inputs");
    expect(Object.keys(capture.input.pegDataById)).toEqual([ASSET_ID]);
    expect(capture.input.chainCirculatingById[ASSET_ID]).toEqual({ ethereum: { current: 1_000 } });
    expect(capture.input.dexLiqMap[ASSET_ID]).toEqual({ updatedAt: DEX_UPDATED_AT });
    expect(capture.input.inputMethodologyVersions.dexLiquidity).toEqual(["1.0"]);
    expect(capture.pegAnalyticsPublished).toBe(true);
  });

  it("publishes the peg-analytics aggregate exactly once per capture", async () => {
    await prepareSafetyScoreV9Input(makeDb());

    expect(mockPublishPegAnalytics).toHaveBeenCalledTimes(1);
    expect(mockPublishPegAnalytics.mock.calls[0]![1]).toMatchObject({ nowSec: CLOCK_SEC });
  });

  it("refuses a capture whose DEX generation is not the one the scheduler observed", async () => {
    await expect(
      prepareSafetyScoreV9Input(makeDb(), undefined, "dex-liquidity-1"),
    ).rejects.toThrow(/captured DEX generation .* expected dex-liquidity-1/);
    expect(mockPublishPegAnalytics).toHaveBeenCalledTimes(1);
    expect(mockPublishPegAnalytics.mock.invocationCallOrder[0]).toBeLessThan(mockLoadExactDexGeneration.mock.invocationCallOrder[0]!);
    expect(mockCommitCaptureControl).not.toHaveBeenCalled();
  });

  it("passes the settled stablecoins cache into the native capture", async () => {
    const settledCache = stablecoinsCache();

    mockLoadStablecoinsCache.mockResolvedValueOnce(settledCache);
    await prepareSafetyScoreV9Input(makeDb());

    expect(mockLoadInputs).toHaveBeenCalledWith(expect.anything(), { preloadedStablecoinsCache: settledCache });
  });

  it("waits for an active stablecoins run before capturing V9 input", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const settledCache = stablecoinsCache(200);
    const activeProgress = { started_at: 200, updated_at: 201, stage: "pricing", lease_owner: "lease-a", lease_until: 999 };
    mockGetCacheUpdatedAt
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(200);
    mockLoadStablecoinsCache.mockResolvedValueOnce(settledCache);

    const promise = prepareSafetyScoreV9Input(makeDb([activeProgress, activeProgress]));
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await promise;

    expect(result.status).toBeUndefined();
    expect(mockLoadInputs).toHaveBeenCalledWith(expect.anything(), { preloadedStablecoinsCache: settledCache });
    expect(metadataOf(result)).toMatchObject({ stablecoinsCacheReadiness: { waitedMs: 5000, pendingStartedAt: 200 } });
  });

  it.each([1, Infinity])("polls through %s overloaded readiness read(s) instead of failing the run", async (overloads) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const overload = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    if (overloads === 1) mockGetCacheUpdatedAt.mockRejectedValueOnce(overload);
    else mockGetCacheUpdatedAt.mockRejectedValue(overload);
    const promise = prepareSafetyScoreV9Input(makeDb());
    await vi.advanceTimersByTimeAsync(V9_INPUT_STABLECOINS_SETTLE_MAX_WAIT_MS);
    const result = await promise;
    if (overloads === 1) {
      expect(result.status).toBeUndefined();
      expect(metadataOf(result).stablecoinsCacheReadiness).toMatchObject({ waitedMs: 5_000 });
      return;
    }
    // Unconfirmed readiness preserves the prior fixed input; it is never a terminal error.
    expect(result).toMatchObject({ status: "degraded", productivity: { reason: "safety-score-v9-input-source-unavailable" } });
    expect(metadataOf(result)).toMatchObject({
      reason: "stablecoins-generation-pending", cacheUpdatedAt: null,
      readinessOverloadedPolls: V9_INPUT_STABLECOINS_SETTLE_MAX_WAIT_MS / 5_000 + 1, readinessLastPollReadFailure: "d1-overloaded",
    });
    expect(mockCommitCaptureControl).not.toHaveBeenCalled();
  });

  it("waits for a due stablecoins slot whose lease has not appeared yet", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(960_000);
    const activeProgress = { started_at: 963, updated_at: 964, stage: "pricing", lease_owner: "due-slot", lease_until: 1200 };
    const settledCache = stablecoinsCache(966);
    mockGetCacheUpdatedAt.mockResolvedValueOnce(850).mockResolvedValueOnce(850).mockResolvedValue(966);
    mockLoadStablecoinsCache.mockResolvedValue(settledCache);
    const promise = prepareDueSlot(makeDb([null, activeProgress, null], [null, null, { published_at: 966 }]));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockLoadStablecoinsCache).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockLoadInputs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await promise;
    expect(mockLoadInputs).toHaveBeenCalledWith(expect.anything(), { preloadedStablecoinsCache: settledCache });
    expect(metadataOf(result).stablecoinsCacheReadiness).toEqual({ expectedSlotStartedAt: 900, waitedMs: 10_000, pendingStartedAt: 963 });
  });

  it.each([false, true])("admits an already-published due generation with active lease=%s", async (active) => {
    mockGetCacheUpdatedAt.mockResolvedValue(966);
    mockLoadStablecoinsCache.mockResolvedValue(stablecoinsCache(966));
    const lease = { started_at: 963, updated_at: 966, stage: "published", lease_owner: "due-slot", lease_until: 1200 };
    await prepareDueSlot(makeDb([active ? lease : null], [{ published_at: 966 }]));
    expect(mockLoadInputs).toHaveBeenCalledExactlyOnceWith(expect.anything(), { preloadedStablecoinsCache: stablecoinsCache(966) });
  });

  it.each(["failed", "skipped", "never-started"] as const)(
    "defers without capturing the previous generation when the due producer is %s",
    async (outcome) => {
      vi.useFakeTimers();
      vi.setSystemTime(960_000);
      mockGetCacheUpdatedAt.mockResolvedValue(850);
      const started = outcome === "failed" ? {
        started_at: 963, updated_at: 964, stage: "pricing", lease_owner: "due-slot", lease_until: 1200,
      } : null;
      const promise = prepareDueSlot(makeDb([started, null]));
      await vi.advanceTimersByTimeAsync(V9_INPUT_STABLECOINS_SETTLE_MAX_WAIT_MS);
      const result = await promise;
      expect(result).toMatchObject({
        status: "degraded", itemCount: 0,
        productivity: { productive: false, reason: "safety-score-v9-input-source-unavailable" },
      });
      expect(metadataOf(result)).toMatchObject({
        reason: "stablecoins-generation-pending", expectedStablecoinsSlotStartedAt: 900, waitedMs: V9_INPUT_STABLECOINS_SETTLE_MAX_WAIT_MS,
        pendingStablecoinsStartedAt: started?.started_at ?? null,
      });
      expect(mockLoadStablecoinsCache).not.toHaveBeenCalled();
      expect(mockCommitCaptureControl).not.toHaveBeenCalled();
    },
  );

  it("clips the due-slot wait to the inherited slot deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(960_000);
    const deadline = createSlotDeadline(950_000, 965_000);
    const promise = prepareDueSlot(makeDb(), deadline);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(JSON.parse((await promise).metadata ?? "{}").waitedMs).toBe(5_000);
    expect(mockCommitCaptureControl).not.toHaveBeenCalled();
  });

  it("does not capture a cache that changed after due-slot admission", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(960_000);
    mockGetCacheUpdatedAt.mockResolvedValue(966);
    mockLoadStablecoinsCache.mockResolvedValue(stablecoinsCache(967));
    const promise = prepareDueSlot(makeDb([null], [{ published_at: 966 }]));
    await vi.advanceTimersByTimeAsync(V9_INPUT_STABLECOINS_SETTLE_MAX_WAIT_MS);
    expect((await promise).status).toBe("degraded");
    expect(mockLoadInputs).not.toHaveBeenCalled();
    expect(mockCommitCaptureControl).not.toHaveBeenCalled();
  });

  it("does not overwrite the fixed input while a newer stablecoins generation remains pending", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const activeProgress = { started_at: 200, updated_at: 201, stage: "pricing", lease_owner: "lease-a", lease_until: 999 };
    mockGetCacheUpdatedAt.mockResolvedValue(100);

    const promise = prepareSafetyScoreV9Input(makeDb([activeProgress]));
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(V9_INPUT_STABLECOINS_SETTLE_MAX_WAIT_MS);
    const result = await promise;

    expect(result).toMatchObject({
      status: "degraded",
      itemCount: 0,
      productivity: { productive: false, reason: "safety-score-v9-input-source-unavailable" },
    });
    expect(metadataOf(result)).toMatchObject({
      stage: "stablecoins-cache-readiness", reason: "stablecoins-generation-pending", pendingStablecoinsStartedAt: 200,
      pendingStablecoinsStage: "pricing",
    });
    expect(mockLoadInputs).not.toHaveBeenCalled();
    expect(mockCommitCaptureControl).not.toHaveBeenCalled();
  });
  it("recaptures real inputs with Worker provenance and atomically commits a complete seed", async () => {
    const worker = { id: "worker-new", timestamp: "2026-07-12T00:00:00Z" };
    await prepareSafetyScoreV9Input(makeDb(), undefined, DEX_GENERATION_ID, new Map(), worker);
    expect(mockLoadInputs).toHaveBeenCalledOnce();
    const [, entries, control, completeSeed] = mockCommitCaptureControl.mock.calls[0]!;
    expect(completeSeed).toBe(true);
    expect(control.capture.workerVersion).toBe(worker.id);
    expect(control.capture.workerUploadedAtSec).toBe(Date.parse(worker.timestamp) / 1_000);
    expect(control.capture.safetyScoreIdentity).toEqual(JSON.parse(entries[0].value).safetyScoreIdentity);
  });

  it("degrades with explicit reason and cannot clear recapture when exact seed capture fails", async () => {
    mockCapturePegProvenance.mockImplementationOnce(() => {
      throw new TypeError("depeg_event_provenance row 42 invalid; contact ops@example.com " + "x".repeat(400));
    });
    const result = await prepareSafetyScoreV9Input(makeDb());
    expect(result.status).toBe("degraded");
    expect(result.productivity).toEqual({
      productive: true,
      reason: "safety-score-v9-input-published-with-peg-seed-unavailable",
    });
    const parsed = JSON.parse(result.metadata!);
    expect(parsed.reason).toBe("v9-exact-peg-seed-unavailable");
    const { v9ExactSeed } = parsed;
    expect(v9ExactSeed).toMatchObject({ status: "unavailable", code: "TypeError" });
    expect(v9ExactSeed.message).toMatch(/^TypeError: depeg_event_provenance row 42 invalid; contact \[email\] x+…$/);
    expect(v9ExactSeed.message.length).toBeLessThanOrEqual(220);
    expect(mockCommitCaptureControl.mock.calls[0]![3]).toBe(false);
    expect(mockCommitCaptureControl.mock.calls[0]![1].map((entry: { key: string }) => entry.key))
      .not.toContain("report-cards:v9-peg-provenance-seed:exact");
  });
});
