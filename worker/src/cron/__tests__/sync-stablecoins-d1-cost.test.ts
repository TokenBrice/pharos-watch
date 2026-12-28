import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import type { CronResult } from "../../lib/cron-logger";
import { observeMockD1Cost } from "../../lib/__tests__/d1-cost.test-support";

const stages = vi.hoisted(() => ({ intake: vi.fn(), pricing: vi.fn(), publish: vi.fn() }));
vi.mock("../sync-stablecoins/stages", () => ({
  runStablecoinsPricingStage: stages.pricing,
}));
vi.mock("../sync-stablecoins/intake", () => ({ loadStablecoinsIntake: stages.intake }));
vi.mock("../sync-stablecoins/publication", () => ({
  loadStablecoinsPublicationContinuity: vi.fn(async () => ({})),
  runStablecoinsPostIntakePublication: stages.publish,
}));

import { CRON_TIMEOUT_MS } from "../../lib/cron-timeouts";
import { syncStablecoins } from "../sync-stablecoins";

const POST_PUBLICATION_DEADLINE_MS = CRON_TIMEOUT_MS["sync-stablecoins"] - 20_000;

const replay = new Map();
const tradedPairNativeQuotes = new Map([["brz", {}]]);
beforeEach(() => {
  vi.clearAllMocks();
  stages.intake.mockReset().mockResolvedValue({
    replayPriceCache: replay, kind: "main", canonicalDeduplication: { duplicateRows: 0, affectedIds: [] }, supplyChainGuard: {},
  });
  stages.pricing.mockReset().mockResolvedValue({ metadata: {}, priceCacheEntries: [], providerDiagnostics: [], tradedPairNativeQuotes });
  stages.publish.mockReset();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("syncStablecoins D1 cost metadata", () => {
  it("snapshots after publication SQL settles without changing its rows or result", async () => {
    const rows = [{ id: "stablecoin-evidence" }];
    const db = mockD1([{ match: "SELECT stablecoin_evidence", rows }, { match: "UPDATE stablecoins_cache", rows: [] }]);
    const assertCost = observeMockD1Cost(db);
    const metadata = JSON.stringify({ path: "main", outputPublishedAt: 123 });
    const published: CronResult = { status: "ok", itemCount: 1, metadata };
    stages.publish.mockImplementationOnce(async ({ db: trackedDb }: { db: D1Database }) => {
      expect((await trackedDb.prepare("SELECT stablecoin_evidence").all()).results).toBe(rows);
      await trackedDb.batch([trackedDb.prepare("UPDATE stablecoins_cache"), trackedDb.prepare("UPDATE stablecoins_cache")]);
      return published;
    });
    const result = await syncStablecoins(db);
    expect(stages.pricing.mock.calls[0][0].replayPriceCache).toBe(replay);
    expect(stages.publish.mock.calls[0][0].nativePegSession.tradedPairQuotes).toBe(tradedPairNativeQuotes);
    expect(result).toMatchObject({ status: published.status, itemCount: published.itemCount });
    expect(JSON.parse(result.metadata!)).toMatchObject(JSON.parse(published.metadata!));
    expect(assertCost(result)).toMatchObject({ queries: 3, bindingCalls: 2, batchCalls: 1 });
    expect(published.metadata).toBe(metadata);
  });

  it.each(["intake", "fallback", "pricing"])("preserves %s early-return results and includes their SQL costs", async (path) => {
    const db = mockD1([{ match: "SELECT early_result", rows: [{ id: path }] }]);
    const assertCost = observeMockD1Cost(db);
    const returned = { status: "degraded", itemCount: 2, metadata: JSON.stringify({ path }), error: "original diagnostic" };
    const execute = async ({ db: trackedDb }: { db: D1Database }) => {
      expect((await trackedDb.prepare("SELECT early_result").first<{ id: string }>())?.id).toBe(path);
      return path === "pricing" ? returned : { kind: path === "fallback" ? "fallback" : "withheld", result: returned };
    };
    if (path === "pricing") stages.pricing.mockImplementationOnce(execute);
    else stages.intake.mockImplementationOnce(execute);
    const result = await syncStablecoins(db);
    expect(result).toMatchObject({ status: returned.status, itemCount: returned.itemCount, error: returned.error });
    expect(JSON.parse(result.metadata!)).toMatchObject({ path });
    expect(assertCost(result)).toMatchObject({ queries: 1, bindingCalls: 1, batchCalls: 0, sqlDurationMs: null, servedByRegion: null });
    expect(stages.publish).not.toHaveBeenCalled();
  });

  it.each([
    ["standalone", undefined, POST_PUBLICATION_DEADLINE_MS],
    ["after a 21 s lease wait", CRON_TIMEOUT_MS["sync-stablecoins"] - 21_000, POST_PUBLICATION_DEADLINE_MS - 21_000],
    ["in a shortened slot", 60_000, 40_000],
    ["inside the settlement window", 10_000, 0],
  ] as const)("reserves settlement against the absolute child deadline %s", async (_case, remainingMs, softMs) => {
    vi.useFakeTimers();
    stages.publish.mockImplementationOnce(async ({ signal, reportProgress }) => {
      await reportProgress({ stage: "cache-write" });
      vi.advanceTimersByTime(Math.max(0, softMs - 1));
      expect(signal.aborted).toBe(false); // a progress stage is not commit evidence
      reportProgress.publicationCommitted();
      expect(signal.aborted).toBe(softMs === 0);
      vi.advanceTimersByTime(1);
      expect(signal.reason).toMatchObject({ name: "TimeoutError" });
      return { status: "degraded", itemCount: 1, metadata: "{}" };
    });
    await syncStablecoins(mockD1(), undefined, remainingMs === undefined ? {} : { deadlineMs: Date.now() + remainingMs });
    expect(stages.publish).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("spares uncommitted work at the soft deadline, stops it on a late commit and times only reached phases", async () => {
    vi.useFakeTimers();
    const reportProgress = vi.fn(async () => {});
    stages.publish.mockImplementationOnce(async ({ signal, reportProgress: report }) => {
      await report({ stage: "price-validation" });
      vi.advanceTimersByTime(POST_PUBLICATION_DEADLINE_MS + 5_000);
      expect(signal.aborted).toBe(false);
      report.publicationCommitted();
      expect(signal.reason).toMatchObject({ name: "TimeoutError" });
      return { status: "degraded", itemCount: 1, metadata: "{}" };
    });
    const result = await syncStablecoins(mockD1(), undefined, { reportProgress });
    expect(JSON.parse(result.metadata!).stageTimingsMs).toEqual({
      intake: 0, publication: POST_PUBLICATION_DEADLINE_MS + 5_000, postPublication: 0, total: POST_PUBLICATION_DEADLINE_MS + 5_000,
    });
    expect(reportProgress).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains the outer insufficient-fallback error decision", async () => {
    stages.intake.mockResolvedValueOnce({ kind: "fallback", result: { metadata: "{}" }, errorMessage: "fallback insufficient" });
    await expect(syncStablecoins(mockD1())).rejects.toThrow("fallback insufficient");
    expect(stages.publish).not.toHaveBeenCalled();
  });

  it("keeps pre-aborted work at zero observed calls", async () => {
    const db = mockD1();
    const assertCost = observeMockD1Cost(db);
    const controller = new AbortController();
    controller.abort("already cancelled");
    const result = await syncStablecoins(db, controller.signal);
    expect(result).toMatchObject({ aborted: true });
    expect(assertCost(result)).toMatchObject({ queries: 0, bindingCalls: 0, batchCalls: 0 });
    expect(stages.intake).not.toHaveBeenCalled();
  });

  it.each(["intake", "publication"])("preserves the original %s SQL exception", async (stage) => {
    const failure = new Error("original SQL failure");
    const db = mockD1([{ match: "SELECT failed_evidence", rows: [], throwError: failure }]);
    const execute = async ({ db: trackedDb }: { db: D1Database }) => trackedDb.prepare("SELECT failed_evidence").all();
    (stage === "intake" ? stages.intake : stages.publish).mockImplementationOnce(execute);
    await expect(syncStablecoins(db)).rejects.toBe(failure);
  });

  it("never overwrites a failed Binance probe or mixed block with stale cached 403 state", async () => {
    const db = mockD1([{ match: "FROM pricing_provider_runtime_state", rows: [{ availability: "blocked", blocked_status: 403, blocked_at: 100, consecutive_blocked: 5 }] }]);
    const run = async (input: Record<string, unknown>) => {
      stages.publish.mockResolvedValueOnce({ status: "ok", itemCount: 1, metadata: JSON.stringify({ cacheWriteMode: "published", pricingYield: { providers: { binance: input } } }) });
      return JSON.parse((await syncStablecoins(db)).metadata!).pricingYield.providers.binance;
    };
    expect(await run({ status: "zero", resolved: 0 })).toEqual({ status: "zero", resolved: 0 });
    const mixed = await run({ status: "blocked", blocked: true, blockedStatuses: [403, 451], resolved: 0 });
    expect(mixed).toMatchObject({ status: "blocked", blocked: true, blockedStatuses: [403, 451], consecutiveBlocked: 5 });
    expect(mixed.blockedStatus).toBeUndefined();
  });

  it.each([
    ["main", "late commit"], ["fallback", "late commit"], ["main", "stalled read"], ["fallback", "stalled read"],
  ] as const)("settles a committed %s publication without optional block history on a %s", async (path, stop) => {
    vi.useFakeTimers();
    const db = mockD1();
    const historyRead = vi.fn(() => new Promise<never>(() => {}));
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => sql.includes("pricing_provider_runtime_state")
      ? { ...prepare(sql), first: historyRead } : prepare(sql)) as typeof db.prepare;
    const binance = { status: "blocked", blocked: true, resolved: 0 };
    const committed = { status: "ok", itemCount: 1, abortResultPolicy: "preserve-committed-publication",
      metadata: JSON.stringify({ cacheWriteMode: "published", pricingYield: { providers: { binance } } }) };
    const publish = async ({ reportProgress }: { reportProgress: { publicationCommitted: () => void } }) => {
      if (stop === "late commit") vi.advanceTimersByTime(POST_PUBLICATION_DEADLINE_MS + 5_000);
      reportProgress.publicationCommitted();
      return committed;
    };
    if (path === "main") stages.publish.mockImplementationOnce(publish);
    else stages.intake.mockImplementationOnce(async (input) => ({ kind: "fallback", result: await publish(input) }));

    let result: CronResult | undefined;
    void syncStablecoins(db).then((settled) => { result = settled; });
    await vi.advanceTimersByTimeAsync(0);
    if (stop === "stalled read") {
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(POST_PUBLICATION_DEADLINE_MS);
    }
    expect(historyRead).toHaveBeenCalledTimes(stop === "late commit" ? 0 : 1);
    expect(result).toMatchObject({ status: "ok", itemCount: 1, abortResultPolicy: "preserve-committed-publication" });
    expect(JSON.parse(result!.metadata!)).toMatchObject({ cacheWriteMode: "published" });
    expect(JSON.parse(result!.metadata!).pricingYield.providers.binance).toEqual(binance);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([["no such table: pricing_provider_runtime_state", 0], ["D1 down", 1]])("publishes without block history on %s", async (message, warnings) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = mockD1([{ match: "FROM pricing_provider_runtime_state", rows: [], throwError: new Error(message) }]);
    const binance = { status: "blocked", blocked: true, resolved: 0 };
    stages.publish.mockResolvedValueOnce({ status: "ok", itemCount: 1, metadata: JSON.stringify({ cacheWriteMode: "published", pricingYield: { providers: { binance } } }) });
    const result = await syncStablecoins(db);
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata!).pricingYield.providers.binance).toEqual(binance);
    expect(warn).toHaveBeenCalledTimes(warnings);
  });
});
