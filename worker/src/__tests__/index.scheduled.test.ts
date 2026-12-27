import { readFileSync } from "node:fs";
import {
  CRON_TRIGGER_SCHEDULES,
} from "@shared/lib/cron-jobs";
import { SCHEDULED_SLOT_PLANS_BY_SCHEDULE } from "@shared/lib/scheduled-runner-registry";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import type * as V9SlotWindow from "../lib/v9-slot-window";
import type { ScheduledExecutionFence } from "../lib/scheduled-execution-contract";
import type { CronLeaseOptions } from "../lib/cron-lease-primitives";
import type { ScheduledSlotExecutionOptions } from "../lib/scheduled-slot-fence";
import { handleScheduledEvent } from "../handlers/scheduled";
import * as handoff from "../lib/reserve-continuation-send";
import { buildScheduledSlotSummary } from "../handlers/scheduled/slot-summary";
import type { CronRunLoggerOptions } from "../lib/cron-logger";
import type { ScheduledChildDisposition } from "@shared/types/live-reserves";

const refresh = vi.hoisted(() => ({ run: vi.fn(), loaded: false }));
vi.mock("../lib/live-reserves/store-history-read", () => {
  refresh.loaded = true;
  return { refreshReserveSyncReliabilityRollup: refresh.run };
});
// 44 of this suite's cron entrypoints are mocked only so the slot stays
// dispatchable; they share one result shape. Entrypoints whose payload a test
// reads are spelled out in `cronMocks` below.
const okCronResults = vi.hoisted(() => <K extends string>(...jobs: K[]) =>
  Object.fromEntries(
    jobs.map((job) => [job, vi.fn(async () => ({ status: "ok", itemCount: 1, metadata: "{}" }))]),
  ) as Record<K, Mock>
);

const cronMocks = vi.hoisted(() => ({
  ...okCronResults(
    "syncStablecoinCharts",
    "syncBlacklist",
    "syncMintBurn",
    "syncDexDiscovery",
    "syncFxRates",
    "computeAndStoreStabilityIndex",
    "computeAndStoreDEWS",
    "projectTape",
    "dispatchTelegramAlerts",
    "runTelegramDegradationWatchdog",
    "runStatusSelfCheck",
    "runCronStalenessWatchdog",
    "runDigestPublicationWatchdog",
    "snapshotSupply",
    "snapshotChainSupply",
    "syncSafetyScoreV9SupplyAttribution",
    "computeSafetyScoreV9",
    "prepareSafetyScoreV9Input",
    "computeDepegResolver",
    "snapshotSafetyGradeHistory",
    "fetchTbillRate",
    "snapshotPsiDaily",
    "snapshotPublicDataset",
    "syncUsdsStatus",
    "syncLiveReserves",
    "syncRedemptionBackstops",
    "stageDexLiquidityScoring",
    "runDexExitRouteTurnoverWatchdog",
    "syncDexMeasuredExecution",
    "syncDexShadowMeasuredExecution",
    "syncYieldData",
    "syncYieldSupplemental",
    "generateDailyDigest",
    "generateWeeklyRecap",
    "runPruneStatusProbeRuns",
    "runPruneCronHistory",
    "runPruneDetailCache",
    "runTelegramInactiveCleanup",
    "runTelegramRetentionCleanup",
    "runMintBurnGrowthWatchdog",
    "runCronDurationWatchdog",
    "runYieldCoverageAudit",
  ),
  syncStablecoins: vi.fn(async () => ({
    status: "ok",
    itemCount: 1,
    metadata: JSON.stringify({
      downstreamSafe: true,
      cacheWriteMode: "published",
      capabilities: {
        stablecoinsCache: true,
        depegPipeline: true,
      },
    }),
  })),
  publishTelegramPulseSnapshotWithOutcome: vi.fn(async () => ({
    pulse: { quality: { status: "complete", unavailableFields: [] } },
    status: "ok",
    snapshotPublished: true,
    heavySectionsRecomputed: false,
    heavyMarkerAdvanced: true,
    error: null,
  })),
  syncKinesisSupply: vi.fn(async () => ({ status: "ok", itemCount: 2, metadata: "{}" })),
  consumeDexLiquidityScoringStage: vi.fn(async () => ({
    status: "ok",
    itemCount: 1,
    metadata: JSON.stringify({
      persistence: { generationId: "dex-liquidity-1785060960" },
    }),
  })),
  runWorkerRepairTaskRunner: vi.fn(async () => ({ status: "ok", itemCount: 0, metadata: "{}" })),
  refreshAggregateMintBurnFlowCache: vi.fn(async () => new Response("{}")),
  logCronRun: vi.fn(async (
    _db: D1Database,
    _job: string,
    fn: (signal: AbortSignal, reportProgress: (update: Record<string, unknown>) => Promise<void>) => Promise<unknown>,
    _options?: CronRunLoggerOptions,
  ) => (
    fn(new AbortController().signal, async () => undefined)
  )),
  runCronWithLease: vi.fn(async (
    _db: D1Database,
    _job: string,
    fn: (ctx: { signal: AbortSignal }) => Promise<unknown>,
    _opts?: CronLeaseOptions,
  ) => ({
    status: "ok",
    leaseOwner: _opts?.owner ?? "test-lease",
    renewFailures: 0,
    leaseLost: false,
    leaseTtlSec: 360,
    leaseHeartbeatSec: _opts?.heartbeatSec ?? 60,
    leaseMaxRenewFailures: _opts?.maxRenewFailures ?? 2,
    leaseRenewAttempts: 0,
    leaseRenewSuccesses: 0,
    leaseRenewFailuresTotal: 0,
    leaseLastRenewedAt: null,
    result: await (async () => {
      await _opts?.onLeaseState?.({
        event: "acquired",
        job: _job,
        leaseOwner: _opts?.owner ?? "test-lease",
        leaseUntil: 1_777_777_900,
        heartbeatAt: 1_777_777_540,
        ttlSec: 360,
      });
      return fn({ signal: new AbortController().signal });
    })(),
  })),
  runScheduledSlotWithFence: vi.fn(async (
    _db: D1Database,
    slotKey: string,
    fn: (signal: AbortSignal, fence: ScheduledExecutionFence) => Promise<{ jobsErrored: number; jobsDegraded: number; jobsSkipped: number } | void>,
    opts: ScheduledSlotExecutionOptions,
  ) => {
    const metadata = await fn(new AbortController().signal, {
      scheduleKey: slotKey, slotStartedAt: opts.slotStartedAt, invocationId: opts.invocationId ?? "slot-invocation",
      owner: "slot-owner", generation: 1, workerRole: opts.workerRole ?? "public",
    });
    return {
      status: "ok",
      resultStatus:
        metadata && metadata.jobsErrored > 0
          ? "error"
          : metadata && (metadata.jobsDegraded > 0 || metadata.jobsSkipped > 0)
            ? "degraded"
            : "ok",
      slotKey,
      slotStartedAt: opts.slotStartedAt,
      owner: "slot-owner",
      metadata,
    };
  }),
  getCache: vi.fn<typeof import("../lib/db-cache").getCache>(async () => null),
  setCache: vi.fn<typeof import("../lib/db-cache").setCache>(async () => undefined),
  setCacheIfAbsent: vi.fn(async () => true),
  shouldAttemptFetch: vi.fn(async () => true),
  recordOutcome: vi.fn(async () => undefined),
  reconcileTelegramCommandRegistration: vi.fn(async () => ({ attempted: false })),
  reconcileTelegramMenuButton: vi.fn(async () => ({ attempted: false, miniAppUrl: null })),
  reconcileTelegramProfileRegistration: vi.fn(async () => ({ attempted: false })),
  reconcileTelegramWebhookRegistration: vi.fn(async () => ({ attempted: false, expectedUrl: null })),
}));

vi.mock("../cron/sync-stablecoins", () => ({ syncStablecoins: cronMocks.syncStablecoins }));
vi.mock("../cron/sync-stablecoin-charts", () => ({ syncStablecoinCharts: cronMocks.syncStablecoinCharts }));
vi.mock("../cron/sync-blacklist", () => ({ syncBlacklist: cronMocks.syncBlacklist }));
vi.mock("../cron/sync-mint-burn", () => ({ syncMintBurn: cronMocks.syncMintBurn }));
vi.mock("../cron/dex-discovery/orchestrator", () => ({ syncDexDiscovery: cronMocks.syncDexDiscovery }));
vi.mock("../cron/sync-fx-rates", () => ({ syncFxRates: cronMocks.syncFxRates }));
vi.mock("../cron/stability-index", () => ({ computeAndStoreStabilityIndex: cronMocks.computeAndStoreStabilityIndex }));
vi.mock("../lib/dews/service", () => ({ computeAndStoreDEWS: cronMocks.computeAndStoreDEWS }));
vi.mock("../cron/project-tape", () => ({ projectTape: cronMocks.projectTape }));
vi.mock("../cron/telegram/dispatch/dispatch-telegram-alerts", () => ({ dispatchTelegramAlerts: cronMocks.dispatchTelegramAlerts }));
vi.mock("../cron/telegram/maintenance/telegram-degradation-watchdog", () => ({
  runTelegramDegradationWatchdog: cronMocks.runTelegramDegradationWatchdog,
}));
vi.mock("../telegram/webhook/telegram-pulse", () => ({
  publishTelegramPulseSnapshotWithOutcome: cronMocks.publishTelegramPulseSnapshotWithOutcome,
}));
vi.mock("../handlers/scheduled/preflight-skip", () => ({
  logSkippedCronRun: vi.fn(async () => undefined),
}));
vi.mock("../lib/budget-surface-telemetry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/budget-surface-telemetry")>();
  return { ...actual, recordBudgetSurfaceTelemetry: vi.fn(async () => undefined) };
});
vi.mock("../lib/reserve-checkpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/reserve-checkpoint")>();
  // vi.mock factories are hoisted above static imports; the fixture must load inside the factory.
  const { makeLiveReserveCheckpoint } = await import("../lib/__tests__/scheduled-recovery-checkpoint.test-support");
  let latestCheckpoint: import("../lib/reserve-checkpoint").ScheduledRecoveryCheckpoint | null = null;
  return {
    ...actual,
    beginLiveReserveCheckpoint: vi.fn(async (_db: D1Database, input: Record<string, unknown>) => {
      latestCheckpoint = makeLiveReserveCheckpoint({
        slotStartedAt: input.slotStartedAt as number,
        invocationId: input.invocationId as string,
        workerVersion: (input.workerVersion as string | null) ?? null,
      });
      return latestCheckpoint;
    }),
    loadLiveReserveCheckpoint: vi.fn(async () => latestCheckpoint == null ? null : {
      ...latestCheckpoint,
      nextItemKey: null,
      itemsDone: latestCheckpoint.itemsTotal,
    }),
    setLiveReserveCheckpointChildDisposition: vi.fn(async (
      _db: D1Database,
      _identity: Record<string, unknown>,
      job: string,
      disposition: string,
    ) => {
      if (!latestCheckpoint) return;
      latestCheckpoint = {
        ...latestCheckpoint,
        childDispositions: {
          ...latestCheckpoint.childDispositions,
          [job]: disposition as ScheduledChildDisposition,
        },
      };
    }),
    finishLiveReserveCheckpoint: vi.fn(async () => undefined),
    continueLiveReserveCheckpoint: vi.fn(async () => undefined),
    claimNextLiveReserveCheckpointRecovery: vi.fn(async () => ({ disposition: "none" })),
  };
});
vi.mock("../cron/status-self-check", () => ({ runStatusSelfCheck: cronMocks.runStatusSelfCheck }));
vi.mock("../cron/cron-staleness-watchdog", () => ({
  runCronStalenessWatchdog: cronMocks.runCronStalenessWatchdog,
}));
vi.mock("../cron/digest-publication-watchdog", () => ({
  runDigestPublicationWatchdog: cronMocks.runDigestPublicationWatchdog,
}));
vi.mock("../cron/snapshot-supply", () => ({ snapshotSupply: cronMocks.snapshotSupply }));
vi.mock("../cron/snapshot-chain-supply", () => ({ snapshotChainSupply: cronMocks.snapshotChainSupply }));
vi.mock("../cron/sync-v9-supply-attribution", () => ({
  syncSafetyScoreV9SupplyAttribution: cronMocks.syncSafetyScoreV9SupplyAttribution,
}));
vi.mock("../cron/compute-safety-score-v9", () => ({
  computeSafetyScoreV9: cronMocks.computeSafetyScoreV9,
}));
vi.mock("../lib/v9-slot-window", async (importOriginal) => ({
  ...await importOriginal<typeof V9SlotWindow>(),
  waitForV9MemoryLaneRelease: vi.fn(async () => undefined),
  runV9AfterCoreWithinWindow: vi.fn(
    (
      _options: unknown,
      run: (signal: AbortSignal) => Promise<unknown>,
    ) => run(new AbortController().signal),
  ),
}));
vi.mock("../cron/prepare-safety-score-v9-input", () => ({
  prepareSafetyScoreV9Input: cronMocks.prepareSafetyScoreV9Input,
}));
vi.mock("../cron/compute-depeg-resolver", () => ({ computeDepegResolver: cronMocks.computeDepegResolver }));
vi.mock("../cron/snapshot-safety-grade-history", () => ({
  snapshotSafetyGradeHistory: cronMocks.snapshotSafetyGradeHistory,
}));
vi.mock("../cron/fetch-tbill-rate", () => ({ fetchTbillRate: cronMocks.fetchTbillRate }));
vi.mock("../cron/snapshot-psi", () => ({ snapshotPsiDaily: cronMocks.snapshotPsiDaily }));
vi.mock("../cron/snapshot-public-dataset", () => ({ snapshotPublicDataset: cronMocks.snapshotPublicDataset }));
vi.mock("../cron/sync-usds-status", () => ({ syncUsdsStatus: cronMocks.syncUsdsStatus }));
vi.mock("../cron/sync-live-reserves", () => ({ syncLiveReserves: cronMocks.syncLiveReserves }));
vi.mock("../cron/sync-redemption-backstops", () => ({ syncRedemptionBackstops: cronMocks.syncRedemptionBackstops }));
vi.mock("../cron/sync-kinesis-supply", () => ({ syncKinesisSupply: cronMocks.syncKinesisSupply }));
vi.mock("../cron/dex-liquidity/orchestrator", () => ({
  stageDexLiquidityScoring: cronMocks.stageDexLiquidityScoring,
  consumeDexLiquidityScoringStage: cronMocks.consumeDexLiquidityScoringStage,
}));
vi.mock("../cron/measured-execution/sync", () => ({
  syncDexMeasuredExecution: cronMocks.syncDexMeasuredExecution,
  syncDexShadowMeasuredExecution: cronMocks.syncDexShadowMeasuredExecution,
}));
vi.mock("../cron/dex-exit-route-turnover-watchdog", () => ({
  runDexExitRouteTurnoverWatchdog: cronMocks.runDexExitRouteTurnoverWatchdog,
}));
vi.mock("../cron/sync-yield-data", () => ({ syncYieldData: cronMocks.syncYieldData }));
vi.mock("../cron/sync-yield-supplemental", () => ({ syncYieldSupplemental: cronMocks.syncYieldSupplemental }));
vi.mock("../cron/daily-digest", () => ({ generateDailyDigest: cronMocks.generateDailyDigest }));
vi.mock("../cron/weekly-recap", () => ({ generateWeeklyRecap: cronMocks.generateWeeklyRecap }));
vi.mock("../cron/cron-sentinel", () => ({
  runCronSentinel: vi.fn(async () => ({ status: "ok", itemCount: 0, metadata: "{}" })),
}));
vi.mock("../cron/prune-status-probe-runs", () => ({ runPruneStatusProbeRuns: cronMocks.runPruneStatusProbeRuns }));
vi.mock("../cron/prune-cron-history", () => ({ runPruneCronHistory: cronMocks.runPruneCronHistory }));
vi.mock("../lib/repair-tasks", () => ({ runWorkerRepairTaskRunner: cronMocks.runWorkerRepairTaskRunner }));
vi.mock("../cron/prune-detail-cache", () => ({ runPruneDetailCache: cronMocks.runPruneDetailCache }));
vi.mock("../cron/telegram/maintenance/telegram-inactive-cleanup", () => ({
  runTelegramInactiveCleanup: cronMocks.runTelegramInactiveCleanup,
}));
vi.mock("../cron/telegram/maintenance/telegram-retention-cleanup", () => ({
  runTelegramRetentionCleanup: cronMocks.runTelegramRetentionCleanup,
}));
vi.mock("../cron/mint-burn-growth-watchdog", () => ({
  runMintBurnGrowthWatchdog: cronMocks.runMintBurnGrowthWatchdog,
}));
vi.mock("../cron/cron-duration-watchdog", () => ({ runCronDurationWatchdog: cronMocks.runCronDurationWatchdog }));
vi.mock("../cron/yield-coverage-audit", () => ({ runYieldCoverageAudit: cronMocks.runYieldCoverageAudit }));
vi.mock("../lib/mint-burn-pipeline/flow-aggregate", () => ({
  refreshAggregateMintBurnFlowCache: cronMocks.refreshAggregateMintBurnFlowCache,
}));

vi.mock("../lib/db-cache", () => ({
  getCaches: vi.fn(async () => new Map()),
  getCache: cronMocks.getCache,
  setCache: cronMocks.setCache,
  setCacheIfAbsent: cronMocks.setCacheIfAbsent,
  setCacheIfNewer: vi.fn(async () => ({ written: true, skippedBecauseNewer: false })),
  shouldSkipFreshCache: vi.fn(async () => false),
}));

vi.mock("../lib/price-cache", () => ({
  getPriceCache: vi.fn(async () => new Map()),
  savePriceCache: vi.fn(async () => undefined),
}));

vi.mock("../lib/cron-logger", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/cron-logger")>();
  return {
    ...original,
    logCronRun: cronMocks.logCronRun,
  };
});

vi.mock("../lib/cron-lease-primitives", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/cron-lease-primitives")>();
  return {
    ...original,
    runCronWithLease: cronMocks.runCronWithLease,
  };
});

vi.mock("../lib/scheduled-slot-fence", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/scheduled-slot-fence")>();
  return {
    ...original,
    runScheduledSlotWithFence: cronMocks.runScheduledSlotWithFence,
  };
});
vi.mock("../lib/scheduled-child-terminal", async (importOriginal) => ({
  ...await importOriginal(),
  writeScheduledChildTerminal: vi.fn(async () => ({ accepted: true, attemptKey: "scheduled-child:test", token: "test" })),
}));


vi.mock("../lib/circuit-breaker", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/circuit-breaker")>();
  return {
    ...original,
    shouldAttemptFetch: cronMocks.shouldAttemptFetch,
    recordOutcome: cronMocks.recordOutcome,
    recordOutcomeDecision: vi.fn(async () => undefined),
  };
});

vi.mock("../telegram/webhook/webhook-registration", async (importOriginal) => {
  const original = await importOriginal<typeof import("../telegram/webhook/webhook-registration")>();
  return {
    ...original,
    reconcileTelegramCommandRegistration: cronMocks.reconcileTelegramCommandRegistration,
    reconcileTelegramMenuButton: cronMocks.reconcileTelegramMenuButton,
    reconcileTelegramProfileRegistration: cronMocks.reconcileTelegramProfileRegistration,
    reconcileTelegramWebhookRegistration: cronMocks.reconcileTelegramWebhookRegistration,
  };
});

vi.mock("../lib/chain-registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/chain-registry")>();
  return {
    ...original,
    buildChainRpcs: vi.fn(() => new Map()),
    getChainRpc: vi.fn(() => undefined),
  };
});

import worker from "../index";
import heavyWorker from "../index.heavy";
import { makeExecutionContext } from "../test-helpers/__shared/auth";
import { createWorkerEnv } from "../test-helpers/__shared/worker-env";
import { makeScheduledEnv } from "../test-helpers/scheduled-runtime.test-support";
import { ScheduledSlotAggregateError } from "../handlers/scheduled";

function makeCaptureArchiveBucket(): R2Bucket {
  return { put: vi.fn().mockResolvedValue({ key: "stored" }), get: async () => {
    const blob = readFileSync("worker/.generated/catalog.jsonl.gz");
    return { size: blob.length, body: new Response(blob).body };
  } } as unknown as R2Bucket;
}

const indexImportCronCalls = Object.entries(cronMocks)
  .filter(([, mock]) => mock.mock.calls.length > 0)
  .map(([name]) => name);

describe("worker.scheduled", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects a foreign Heavy batch before reading the catalog", async () => {
    const env = { ...makeScheduledEnv(), SAFETY_CAPTURE_ARCHIVE: makeCaptureArchiveBucket() };
    const get = vi.spyOn(env.SAFETY_CAPTURE_ARCHIVE, "get");
    const ackAll = vi.fn();
    await heavyWorker.queue({ queue: "foreign", messages: [], ackAll } as unknown as MessageBatch<unknown>, env, makeExecutionContext().ctx);
    expect(ackAll).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([false, true, "reject", "error"])("refreshes after event handoff only for settled tails: %s", async (tail) => {
    const send = vi.spyOn(handoff, "sendReserveContinuation").mockResolvedValue();
    const observed: number[] = [];
    refresh.run.mockReset().mockImplementation(async () => {
      observed.push(send.mock.calls.length);
      if (typeof tail === "string") throw Error("refresh failed");
    });
    const work = handleScheduledEvent({ cron: "11 */4 * * *" } as ScheduledEvent,
      makeScheduledEnv(), makeExecutionContext().ctx, "public", {
        fourHourlyReserveSync: async () => async (runtime) => {
          if (typeof tail === "string") runtime.reserveTailSettled = true;
          return { ...buildScheduledSlotSummary([]), jobsErrored: tail === "error" ? 1 : 0, reserveTailSettled: tail === true ? true : undefined };
        },
      }, Date.now());
    if (tail === "error") await expect(work).rejects.toThrow(ScheduledSlotAggregateError);
    else await work;
    expect(refresh.run).toHaveBeenCalledTimes(tail ? 1 : 0);
    expect(observed).toEqual(tail ? [tail === "error" ? 0 : 1] : []);
    if (!tail) expect(refresh.loaded).toBe(false);
  });

  it("rejects a terminal fence error even when no child throws", async () => {
    cronMocks.runScheduledSlotWithFence.mockResolvedValueOnce({
      status: "ok",
      resultStatus: "error",
      slotKey: "quarterHourly",
      slotStartedAt: 1_777_777_800,
      owner: "slot-owner",
      metadata: { jobsErrored: 1, jobsDegraded: 0, jobsSkipped: 0 },
    });
    await expect(worker.scheduled(
      { cron: "0 * * * *", scheduledTime: 1_777_777_800_000 } as ScheduledEvent,
      makeScheduledEnv(),
      makeExecutionContext().ctx,
    )).rejects.toThrow(ScheduledSlotAggregateError);
    expect(cronMocks.syncStablecoins).not.toHaveBeenCalled();
  });

  it("wraps a thrown slot fence and rejects an owned trigger with no runner loader", async () => {
    const cause = new Error("slot fence unavailable");
    cronMocks.runScheduledSlotWithFence.mockRejectedValueOnce(cause);
    await expect(worker.scheduled({ cron: "0 * * * *", scheduledTime: 1_777_777_800_000 } as ScheduledEvent,
      makeScheduledEnv(), makeExecutionContext().ctx)).rejects.toMatchObject({ name: "ScheduledSlotAggregateError", cause });
    await expect(handleScheduledEvent({ cron: "11 */4 * * *" } as ScheduledEvent, makeScheduledEnv(), makeExecutionContext().ctx,
      "public", {}, Date.now())).rejects.toThrow("[cron-slot] Unknown scheduled trigger: 11 */4 * * *");
  });

  it("imports both Worker entrypoints without cron side effects", () => {
    expect(indexImportCronCalls).toEqual([]);
  });

  it.each([null, "0", "3", "broken"])("runs the watchdog with retained streak %j", async (retained) => {
    const { runTelegramDegradationWatchdog, WATCHDOG_KEYS } = await vi.importActual<
      typeof import("../cron/telegram/maintenance/telegram-degradation-watchdog")
    >("../cron/telegram/maintenance/telegram-degradation-watchdog");
    vi.spyOn(cronMocks, "getCache").mockImplementation(async (_db, key) =>
      key === WATCHDOG_KEYS.zeroSendStreak && retained != null ? { value: retained, updatedAt: 1 } : null);
    cronMocks.runTelegramDegradationWatchdog.mockImplementationOnce(runTelegramDegradationWatchdog);
    const env = makeScheduledEnv({ DB: mockD1([{ match: "", rows: [] }]), TELEGRAM_BOT_TOKEN: "bot" });
    const { ctx, waits } = makeExecutionContext();
    await worker.scheduled({ cron: CRON_TRIGGER_SCHEDULES.fiveMinuteTelegramAlerts[0] } as ScheduledEvent, env, ctx);
    await Promise.all(waits);
    const result = await cronMocks.runTelegramDegradationWatchdog.mock.results[0].value;
    expect(JSON.parse(result.metadata).zeroSend).toMatchObject({
      availability: retained === "broken" ? "unknown" : "available",
      reason: retained === "broken" ? "invalid-streak-state" : "no-completed-run",
      streak: retained === "broken" ? null : Number(retained), evaluated: false, recovered: false,
    });
    expect(cronMocks.setCache.mock.calls.some((call) => call[1] === WATCHDOG_KEYS.zeroSendStreak)).toBe(false);
    expect(cronMocks.publishTelegramPulseSnapshotWithOutcome).toHaveBeenCalledOnce();
  });

  it.each([
    ["public", "9 * * * *", worker],
    ["heavy", "16 * * * *", heavyWorker],
  ] as const)("runs fenced %s delivery without retired first-seen telemetry writes", async (_role, cron, entry) => {
    const env = { ...makeScheduledEnv(), SAFETY_CAPTURE_ARCHIVE: makeCaptureArchiveBucket() };
    const { ctx, waits } = makeExecutionContext();

    await entry.scheduled(
      { cron, scheduledTime: Date.parse("2026-08-30T12:09:00Z") } as ScheduledEvent,
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(cronMocks.runScheduledSlotWithFence).toHaveBeenCalledTimes(1);
    expect(cronMocks.setCacheIfAbsent).not.toHaveBeenCalled();
  }, 15_000);

  it("smokes every configured scheduled trigger without live provider fetches", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("scheduled smoke attempted a live fetch");
    });
    const db = mockD1([
      { match: "key GLOB 'daily-digest:twitter-sent:*'", rows: [] },
      { match: "FROM cron_runs", rows: [] },
      { match: "FROM cron_slot_executions", rows: [] },
      { match: "FROM stability_index WHERE computed_at", rows: [{ present: 1 }], first: { present: 1 } },
      { match: "FROM public_snapshots WHERE snapshot_date", rows: [{ present: 1 }], first: { present: 1 } },
    ]);
    const env = createWorkerEnv({
      DB: db,
      CORS_ORIGIN: "https://pharos.watch",
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
      ETHERSCAN_API_KEY: "etherscan",
      ALCHEMY_API_KEY: "alchemy",
      ANTHROPIC_API_KEY: "anthropic",
      TWITTER_API_KEY: "tw-key",
      TWITTER_API_SECRET: "tw-secret",
      TWITTER_ACCESS_TOKEN: "tw-token",
      TWITTER_ACCESS_TOKEN_SECRET: "tw-token-secret",
      COINGECKO_API_KEY: "coingecko",
      HEAVY_EXECUTOR_SHARED_SECRET: "test-placed-executor-secret",
      PROJECT_TAPE_PLACED_EXECUTOR: "on",
      HEAVY_EXECUTOR: { fetch: vi.fn(async () => Response.json({
        status: "ok", itemCount: 1,
        metadata: JSON.stringify({ reason: "tape-projection-completed", executorColo: "FRA" }),
      })), connect: () => { throw new Error("Unexpected executor socket connection"); } },
    });
    const schedules = Object.entries(CRON_TRIGGER_SCHEDULES).flatMap(
      ([scheduleKey, triggerSchedules]) =>
        triggerSchedules.map((cron) => [scheduleKey, cron] as const),
    );

    try {
      expect(new Set(schedules.map(([, cron]) => cron)).size).toBe(schedules.length);

      for (const [index, [, cron]] of schedules.entries()) {
        const { ctx, waits } = makeExecutionContext();
        const owner = SCHEDULED_SLOT_PLANS_BY_SCHEDULE[cron]!.worker;
        const entry = owner === "public" ? worker : heavyWorker;
        await entry.scheduled(
          {
            cron,
            scheduledTime: Date.parse("2026-06-12T08:00:00Z") + index * 60_000,
          } as ScheduledEvent,
          { ...env, SAFETY_CAPTURE_ARCHIVE: makeCaptureArchiveBucket() },
          ctx,
        );
        await Promise.all(waits);
      }

      expect(cronMocks.runScheduledSlotWithFence).toHaveBeenCalledTimes(schedules.length);
      expect(cronMocks.runScheduledSlotWithFence.mock.calls.map((call) => call[1])).toEqual(
        schedules.map(([scheduleKey]) => scheduleKey),
      );
      for (const call of cronMocks.runScheduledSlotWithFence.mock.calls) {
        expect(call[0]).toBe(db);
        expect(call[2]).toEqual(expect.any(Function));
        expect(call[3]).toEqual(expect.objectContaining({ slotStartedAt: expect.any(Number) }));
      }
      expect(cronMocks.logCronRun).toHaveBeenCalled();
      for (const call of cronMocks.logCronRun.mock.calls) {
        expect(call[3]).toEqual(expect.objectContaining({ slotStartedAt: expect.any(Number) }));
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(env.HEAVY_EXECUTOR!.fetch).toHaveBeenCalledOnce();
      expect(cronMocks.projectTape).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  }, 30_000);

  it.each([
    ["public", "16 * * * *", worker],
    ["heavy", "0 * * * *", heavyWorker],
  ] as const)("skips %s wrong-owner delivery before loading runner or writing D1", async (_role, cron, entry) => {
    const { HEAVY_SLOT_RUNNER_LOADERS } = await import("../handlers/scheduled/heavy-runners");
    const { PUBLIC_SLOT_RUNNER_LOADERS } = await import("../handlers/scheduled/public-runners");
    // The foreign runner is not even reachable from the delivered role's map.
    const loader = cron.startsWith("16")
      ? vi.spyOn(HEAVY_SLOT_RUNNER_LOADERS, "halfHourlyChartsOffset")
      : vi.spyOn(PUBLIC_SLOT_RUNNER_LOADERS, "quarterHourly");
    const env = { ...makeScheduledEnv(), SAFETY_CAPTURE_ARCHIVE: makeCaptureArchiveBucket() };
    const prepare = vi.spyOn(env.DB, "prepare");
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await entry.scheduled({ cron } as ScheduledEvent, env, makeExecutionContext().ctx);
    expect(loader).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(cronMocks.setCacheIfAbsent).not.toHaveBeenCalled();
    expect(cronMocks.runScheduledSlotWithFence).not.toHaveBeenCalled();
    expect(cronMocks.logCronRun).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(" ")).toContain("scheduled-worker-not-owner");
  });

  it("bypasses the V9 memory wait on public but retains it on heavy charts", async () => {
    const { waitForV9MemoryLaneRelease } = await import("../lib/v9-slot-window");
    const env = { ...makeScheduledEnv(), SAFETY_CAPTURE_ARCHIVE: makeCaptureArchiveBucket() };
    await worker.scheduled({ cron: "9 * * * *" } as ScheduledEvent, env, makeExecutionContext().ctx);
    expect(waitForV9MemoryLaneRelease).not.toHaveBeenCalled();
    await heavyWorker.scheduled({ cron: "16 * * * *" } as ScheduledEvent, env, makeExecutionContext().ctx);
    expect(waitForV9MemoryLaneRelease).toHaveBeenCalledTimes(1);
  });
  it("skips an unmapped trigger neutrally with a structured warn and no slot claim", async () => {
    const { ctx } = makeExecutionContext();
    const env = makeScheduledEnv();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    // A removed expression Cloudflare still delivers during trigger propagation.
    await expect(
      worker.scheduled(
        { cron: "* * * * *" } as ScheduledEvent,
        env,
        ctx,
      ),
    ).resolves.toBeUndefined();
    expect(cronMocks.runScheduledSlotWithFence).not.toHaveBeenCalled();
    const logged = warn.mock.calls.map((args) => String(args[0])).join("\n");
    expect(logged).toContain("scheduled-trigger-unknown");
    expect(logged).toContain("* * * * *");
  });

  it("derives slot identity from scheduledTime and threads it through slot fencing and cron logging", async () => {
    const { ctx, waits } = makeExecutionContext();
    const env = makeScheduledEnv({
      TELEGRAM_BOT_TOKEN: "bot-token",
      DB: mockD1([
        { match: "FROM stability_index WHERE computed_at", rows: [{ present: 1 }], first: { present: 1 } },
        { match: "FROM public_snapshots WHERE snapshot_date", rows: [{ present: 1 }], first: { present: 1 } },
      ]),
    });
    const scheduledTime = Date.parse("2026-03-23T00:15:00Z");
    const expectedSlotStartedAt = Math.floor(scheduledTime / 1000);

    await worker.scheduled(
      { cron: "15 * * * *", scheduledTime } as ScheduledEvent,
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(cronMocks.runScheduledSlotWithFence).toHaveBeenCalledWith(
      expect.anything(),
      "quarterHourly",
      expect.any(Function),
      expect.objectContaining({ slotStartedAt: expectedSlotStartedAt }),
    );
    expect(cronMocks.logCronRun).toHaveBeenCalledWith(
      expect.anything(),
      "sync-stablecoins",
      expect.any(Function),
      expect.objectContaining({ slotStartedAt: expectedSlotStartedAt }),
    );
    expect(cronMocks.runCronWithLease).toHaveBeenCalledWith(
      expect.anything(),
      "sync-stablecoins",
      expect.any(Function),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
    const fenceOptions = cronMocks.runScheduledSlotWithFence.mock.calls[0]![3];
    const loggerOptions = cronMocks.logCronRun.mock.calls.find((call) => call[1] === "sync-stablecoins")![3];
    expect(loggerOptions).toMatchObject({
      jobAttemptNo: 1,
      executionFence: { scheduleKey: "quarterHourly", slotStartedAt: expectedSlotStartedAt,
        invocationId: fenceOptions.invocationId, owner: "slot-owner", generation: 1 },
    });
    expect(loggerOptions?.deadline).toBe(fenceOptions.deadline);
    expect(cronMocks.runCronWithLease.mock.calls.find((call) => call[1] === "sync-stablecoins")![3]?.deadline)
      .toBe(fenceOptions.deadline);
    expect(fenceOptions).not.toHaveProperty("staleAfterSec");
  });

  it.each(["skipped_duplicate", "skipped_running"])("does not dispatch children for fence outcome %s", async (status) => {
    const scheduledTime = Date.parse("2025-11-24T01:45:00Z");
    cronMocks.runScheduledSlotWithFence.mockResolvedValueOnce({
      status,
      slotKey: "quarterHourly",
      slotStartedAt: Math.floor(scheduledTime / 1000),
      owner: "slot-owner",
      resultStatus: "ok",
      metadata: undefined,
    });
    const { ctx, waits } = makeExecutionContext();
    await worker.scheduled({ cron: "45 * * * *", scheduledTime } as ScheduledEvent, makeScheduledEnv(), ctx);
    await Promise.all(waits);
    expect(cronMocks.syncStablecoins).not.toHaveBeenCalled();
    expect(cronMocks.logCronRun).not.toHaveBeenCalled();
  });

  it("contains DEX source-stage failures within its hourly physical cron", async () => {
    cronMocks.stageDexLiquidityScoring.mockRejectedValueOnce(new Error("dex stage failed"));

    const { ctx, waits } = makeExecutionContext();
    const env = makeScheduledEnv();

    await expect(worker.scheduled(
      { cron: "10 * * * *", scheduledTime: Date.parse("2026-08-10T12:10:00Z") } as ScheduledEvent,
      env,
      ctx,
    )).rejects.toThrow(ScheduledSlotAggregateError);
    await Promise.all(waits);

    expect(cronMocks.stageDexLiquidityScoring).toHaveBeenCalledTimes(1);
    expect(cronMocks.consumeDexLiquidityScoringStage).not.toHaveBeenCalled();
    expect(cronMocks.computeAndStoreDEWS).not.toHaveBeenCalled();
    expect(cronMocks.computeAndStoreStabilityIndex).not.toHaveBeenCalled();
    expect(cronMocks.syncYieldData).not.toHaveBeenCalled();
  });
});
