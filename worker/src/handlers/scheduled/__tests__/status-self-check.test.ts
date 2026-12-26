import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeScheduledRuntime } from "../../../test-helpers/scheduled-runtime.test-support";

const mocks = vi.hoisted(() => ({
  runStatusSelfCheck: vi.fn(),
  runDataInvariantCanary: vi.fn(),
  runCronSentinel: vi.fn(),
  runPriceCorroboration: vi.fn(),
  runPriceDexRefresh: vi.fn(),
  logCronEvent: vi.fn(async () => undefined),
  recordBudgetSurfaceTelemetry: vi.fn(async () => undefined),
}));

vi.mock("../../../cron/sync-stablecoins/price-dex-refresh", () => ({ runPriceDexRefresh: mocks.runPriceDexRefresh }));

vi.mock("../../../cron/status-self-check", () => ({ runStatusSelfCheck: mocks.runStatusSelfCheck }));
vi.mock("../../../cron/data-invariant-canary", () => ({ runDataInvariantCanary: mocks.runDataInvariantCanary }));
vi.mock("../../../cron/cron-sentinel", () => ({ runCronSentinel: mocks.runCronSentinel }));

vi.mock("../../../cron/sync-stablecoins/price-corroboration", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../cron/sync-stablecoins/price-corroboration")>(),
  runPriceCorroboration: mocks.runPriceCorroboration,
}));
vi.mock("../../../lib/cron-logger", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/cron-logger")>(), logCronEvent: mocks.logCronEvent,
}));

vi.mock("../../../lib/budget-surface-telemetry", () => ({ recordBudgetSurfaceTelemetry: mocks.recordBudgetSurfaceTelemetry }));

import { runStatusSelfCheckSlot } from "../status-self-check";
import type { DexRefreshSummary } from "../../../cron/sync-stablecoins/price-dex-refresh";

/** The exact-price refresh summary a slot reports. A slot that never reaches a
 * coverage refresh reports the address lane as disabled. */
const dexRefreshSummary = (overrides: Partial<DexRefreshSummary> = {}): DexRefreshSummary => ({
  cohortSize: 0, resolved: 0, attemptedBatches: 0, deferredBatches: 0, unsupportedAssets: 0, missingQuotes: 0,
  acknowledgedGapsSkipped: 0, hintedAttempted: 0, hintedResolved: 0, timedOut: false, cacheWritten: true, errorClasses: [],
  assetDiagnostics: [], assetDiagnosticsTruncated: 0, providerDiagnostics: [],
  addressRefresh: { enabled: false, cohortSize: 0, targetCount: 0, resolved: 0, attemptedRequests: 0,
    successfulRequests: 0, cappedTargets: 0, failureClasses: [], circuitOpen: false, timedOut: false },
  contractRefresh: { cohortSize: 0, resolved: 0, failedPasses: [], timedOut: false },
  jupiterRefresh: { cohortSize: 0, resolved: 0, failedPasses: [], timedOut: false },
  ...overrides,
});

const addressRefresh = (overrides: Partial<DexRefreshSummary["addressRefresh"]> = {}) => ({
  enabled: true, cohortSize: 1, targetCount: 1, resolved: 1, attemptedRequests: 1, successfulRequests: 1,
  cappedTargets: 0, failureClasses: [], circuitOpen: false, timedOut: false, ...overrides,
});

const mockPriceCorroboration = () => mocks.runPriceCorroboration.mockResolvedValueOnce({ cohortSize: 2, cacheEntriesWritten: 2,
addressProviderCount: 0, providerDiagnosticCount: 0, fallbackStats: { totalMissing: 2, finalMissing: 0,
  pass1: 2, pass1b: 0, passCmc: 0, passJupiter: 0, passDex: 0, passCgLowVolume: 0,
  failedPasses: [], providerDiagnostics: [] } });

describe("hourly corroboration before the next publication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runPriceDexRefresh.mockResolvedValue(dexRefreshSummary({ cohortSize: 1, resolved: 1, attemptedBatches: 1 }));
    mocks.runStatusSelfCheck.mockResolvedValue({ status: "ok", itemCount: 1 });
    mocks.runDataInvariantCanary.mockResolvedValue({ status: "ok", itemCount: 1 });
    mocks.runCronSentinel.mockResolvedValue({ status: "ok", itemCount: 1 });
  });

  function runtime(order: string[], minute = 9) {
    return makeScheduledRuntime({
      scheduleKey: "statusSelfCheckOffset", cron: `${minute} * * * *`,
      slotStartedAt: 3600 + minute * 60, workerVersion: "deployed-v1",
      runLeasedCron: vi.fn(async (job, fn) => {
        order.push(job);
        return fn(new AbortController().signal, vi.fn());
      }),
    });
  }


  it.each([false, true])("runs before monitors, shares receipts, and persists slot/version (provider failed: %s)", async (failed) => {
    const order: string[] = [];
    const sharedRefreshReceipts = { observations: [], coveredContractIds: new Set(["usdc-circle"]) };
    mocks.runPriceDexRefresh.mockImplementation(async () => {
      order.push("dex-refresh");
      return { ...dexRefreshSummary({ cohortSize: 1, resolved: 1, attemptedBatches: 1 }), sharedRefreshReceipts };
    });
    mocks.runPriceCorroboration.mockImplementation(async () => {
      order.push("price-corroboration");
      return { cohortSize: 2, cacheEntriesWritten: 1,
        addressProviderCount: 0, providerDiagnosticCount: 0,
        fallbackStats: { totalMissing: 2, finalMissing: 1, pass1: 1, pass1b: 0, passCmc: 0,
          passJupiter: 0, passDex: 0, passCgLowVolume: 0, failedPasses: [], providerDiagnostics: [{
            source: "dexscreener-exact", stage: "fallback", endpoint: "api.dexscreener.com/tokens/v1/base/0xabc",
            status: failed ? 429 : 200, ok: !failed, success: !failed, errorClass: failed ? "rate-limited" : undefined,
          }] } };
    });
    const ctx = runtime(order);
    ctx.env.SITE_SESSION_SIGNING_KEY = "session-key";
    await runStatusSelfCheckSlot(ctx);
    expect(mocks.runStatusSelfCheck).toHaveBeenCalledWith(ctx.db, expect.objectContaining({ siteSessionSigningKey: "session-key" }));
    expect(order).toEqual(["dex-refresh", "price-corroboration", "data-invariant-canary", "cron-sentinel", "status-self-check"]);
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(ctx.db, expect.objectContaining({
      surface: "price-corroboration", outcome: failed ? "degraded" : "ok", dueCount: 2, processedCount: 1,
    }));
    expect(mocks.runPriceCorroboration).toHaveBeenCalledWith(expect.objectContaining({
      signal: ctx.slotSignal, syncStartSec: 4140, chainRpcs: ctx.chainRpcs, sharedDexRefresh: sharedRefreshReceipts,
    }));
    expect(mocks.logCronEvent).toHaveBeenCalledWith(ctx.db, expect.objectContaining({
      job: "sync-stablecoins", eventType: "price-corroboration", severity: failed ? "warning" : "info",
      metadata: expect.objectContaining({ slotStartedAt: 4140, workerVersion: "deployed-v1", cohortSize: 2 }),
    }));
  });

  it("finishes the canary and sentinel before a self-check that never returns", async () => {
    // A platform kill inside the self-check ends the invocation: observers
    // queued behind it never start, and observers beside it collide in D1.
    const events: string[] = [];
    const observer = (name: string, failure?: Error) => async () => {
      events.push(`${name}:start`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      events.push(`${name}:end`);
      if (failure) throw failure;
      return { status: "ok", itemCount: 1 };
    };
    mocks.runDataInvariantCanary.mockImplementationOnce(observer("canary", new Error("canary failed")));
    mocks.runCronSentinel.mockImplementationOnce(observer("sentinel"));
    let release = (_result: { status: string; itemCount: number }) => {};
    mocks.runStatusSelfCheck.mockImplementationOnce(() => {
      events.push("self-check:start");
      return new Promise((resolve) => { release = resolve; });
    });
    const slot = runStatusSelfCheckSlot(runtime([]));
    await vi.waitFor(() => expect(mocks.runStatusSelfCheck).toHaveBeenCalledOnce());
    expect(events).toEqual(["canary:start", "canary:end", "sentinel:start", "sentinel:end", "self-check:start"]);
    release({ status: "ok", itemCount: 1 });
    expect((await slot).jobs.map((job) => [job.job, job.outcome])).toEqual([
      ["data-invariant-canary", "error"], ["cron-sentinel", "ok"], ["status-self-check", "ok"],
    ]);
  });

  it("keeps a failed DEX refresh degraded when broad collection succeeds", async () => {
    mocks.runPriceDexRefresh.mockResolvedValueOnce(dexRefreshSummary({ cohortSize: 1, attemptedBatches: 1,
      missingQuotes: 1, errorClasses: ["http-error"] }));
    mockPriceCorroboration();
    await runStatusSelfCheckSlot(runtime([]));
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "degraded" }));
  });

  it.each([
    ["reports ok when a successful round-trip resolves only unsupported and pool-less cohort rows", { cohortSize: 10, attemptedBatches: 3, unsupportedAssets: 3, missingQuotes: 6 }, "ok"],
    ["degrades when previously resolvable routes answer without any quote", { cohortSize: 10, attemptedBatches: 3, unsupportedAssets: 3, missingQuotes: 7, hintedAttempted: 1 }, "degraded"],
    ["keeps budget-exhaustion deferrals degraded without error classes", { cohortSize: 320, resolved: 30, attemptedBatches: 9, deferredBatches: 2 }, "degraded"],
  ] as const)("%s", async (_title, input, outcome) => {
    mocks.runPriceDexRefresh.mockResolvedValueOnce(dexRefreshSummary(input));
    await runStatusSelfCheckSlot(runtime([], 24));
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome }));
  });

  it.each([
    [["rate-limited"], "ok"],
    [["circuit-open"], "degraded"],
    [["rate-limited", "http-error"], "degraded"],
  ])("treats a slot refused with %j as %s (throttling escalates through the refresh circuit)", async (errorClasses, outcome) => {
    mocks.runPriceDexRefresh.mockResolvedValueOnce(dexRefreshSummary({ cohortSize: 2, attemptedBatches: 1, deferredBatches: 1,
      missingQuotes: 2, hintedAttempted: 1, errorClasses }));
    await runStatusSelfCheckSlot(runtime([], 24));
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome }));
  });

  it.each([
    [addressRefresh(), "ok"],
    [addressRefresh({ failureClasses: ["upstream-error"] }), "degraded"],
    [addressRefresh({ timedOut: true }), "degraded"],
    [addressRefresh({ circuitOpen: true, attemptedRequests: 0, successfulRequests: 0 }), "degraded"],
  ])("reports a coverage refresh of %j as %s", async (refresh, outcome) => {
    mocks.runPriceDexRefresh.mockResolvedValueOnce(dexRefreshSummary({ addressRefresh: refresh }));
    await runStatusSelfCheckSlot(runtime([], 24));
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome }));
    expect(mocks.logCronEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      metadata: expect.objectContaining({ addressRefresh: refresh }),
    }));
  });

  it.each(["contractRefresh", "jupiterRefresh"] as const)("keeps a failed %s degraded", async (lane) => {
    mocks.runPriceDexRefresh.mockResolvedValueOnce(dexRefreshSummary({
      [lane]: { cohortSize: 1, resolved: 0, failedPasses: ["upstream-error"], timedOut: false },
    }));
    await runStatusSelfCheckSlot(runtime([], 24));
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "degraded" }));
  });

  it("continues hourly recovery when the DEX routing cache fails", async () => {
    mocks.runPriceDexRefresh.mockRejectedValueOnce(new Error("private cache detail"));
    mockPriceCorroboration();
    await runStatusSelfCheckSlot(runtime([]));
    expect(mocks.runPriceCorroboration).toHaveBeenCalledOnce();
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "error",
      metadata: expect.objectContaining({ phaseErrors: { "dex-refresh": "Error" } }) }));
    expect(JSON.stringify(mocks.recordBudgetSurfaceTelemetry.mock.calls)).not.toContain("private cache detail");
  });

  it("retains only exception class without changing the monitor result", async () => {
    mocks.runPriceCorroboration.mockRejectedValueOnce(new Error("https://provider/?apikey=secret-token"));
    const summary = await runStatusSelfCheckSlot(runtime([]));
    expect(mocks.logCronEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      severity: "warning", metadata: expect.objectContaining({ errorClass: "Error" }),
    }));
    expect(JSON.stringify(mocks.logCronEvent.mock.calls)).not.toContain("secret-token");
    expect(summary.jobsErrored).toBe(0);
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      metadata: expect.objectContaining({ dexRefresh: expect.objectContaining({ resolved: 1 }), phaseErrors: { hourly: "Error" } }),
    }));
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      surface: "price-corroboration", outcome: "error", error: "Error",
    }));
    expect(JSON.stringify(mocks.recordBudgetSurfaceTelemetry.mock.calls)).not.toContain("secret-token");
  });

  it("records price-corroboration under its budget-only producer identity", async () => {
    await runStatusSelfCheckSlot(runtime([]));
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      surface: "price-corroboration",
      producer: expect.objectContaining({
        scheduleKey: "statusSelfCheckOffset",
        job: "price-corroboration",
        producerKind: "budget-only",
      }),
    }));
  });

  it("refreshes DEX only on minute 24", async () => {
    await runStatusSelfCheckSlot(runtime([], 24));
    expect(mocks.runPriceCorroboration).not.toHaveBeenCalled();
    expect(mocks.runPriceDexRefresh).toHaveBeenCalledOnce();
    expect(mocks.logCronEvent).toHaveBeenCalledOnce();
    expect(mocks.recordBudgetSurfaceTelemetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "ok" }));
  });
});
