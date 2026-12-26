import { loadBlacklistConfigStates } from "../../../lib/blacklist/config-states";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_CONFIGS } from "../../../lib/blacklist-contracts";
import { D1_RESOURCE_WINDOW_MS } from "../../../lib/d1-overload-retry";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { deriveSyncBlacklistStatus, recordProcessedRows } from "../sync-support";
import {
  claimBlacklistConfigAttempt,
  finalizeBlacklistConfigAttempt,
  getOldestBlacklistSuccessAt,
  inferBlacklistCursorKind,
  orderBlacklistConfigStatesFairly,
  recordBlacklistConfigSkips,
  type BlacklistConfigState,
} from "../../../lib/blacklist/state";
import { selectBlacklistShardStates } from "../../../lib/blacklist/sharding";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";

const EVM_CONFIG = CONTRACT_CONFIGS.find((config) => config.chain.type !== "tron")!;
const TRON_CONFIG = CONTRACT_CONFIGS.find((config) => config.chain.type === "tron")!;

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  fixtures.closeAll();
  vi.useRealTimers();
});

function makeState(config: typeof EVM_CONFIG, overrides: Partial<BlacklistConfigState> = {}): BlacklistConfigState {
  return {
    config,
    configKey: config.configKey,
    cursorKind: inferBlacklistCursorKind(config),
    cursorValue: 0,
    attemptGeneration: 0,
    lastAttemptedAt: null,
    lastSucceededAt: null,
    lastSkippedAt: null,
    lastFailedAt: null,
    consecutiveSkips: 0,
    consecutiveFailures: 0,
    lastOutcome: null,
    ...overrides,
  };
}

describe("blacklist fair state", () => {
  it("orders by attempt time instead of incomparable cursor units", () => {
    const states = [
      makeState(EVM_CONFIG, { configKey: "evm-c", cursorValue: 482_000_000 }),
      makeState(EVM_CONFIG, { configKey: "evm-a", cursorValue: 24_000_000 }),
      makeState(TRON_CONFIG, { configKey: "tron-b", cursorValue: 1_783_000_000_000 }),
      makeState(EVM_CONFIG, { configKey: "evm-b", cursorValue: 99_000_000 }),
      makeState(TRON_CONFIG, { configKey: "tron-a", cursorValue: 1_782_000_000_000 }),
    ];

    expect(orderBlacklistConfigStatesFairly(states).map((state) => state.configKey)).toEqual([
      "tron-a",
      "evm-a",
      "tron-b",
      "evm-b",
      "evm-c",
    ]);
  });

  it("puts never-attempted tail configs ahead on the next run", () => {
    const states = [
      makeState(EVM_CONFIG, { configKey: "evm-old-a" }),
      makeState(EVM_CONFIG, { configKey: "evm-old-b" }),
      makeState(TRON_CONFIG, { configKey: "tron-recent", lastAttemptedAt: 1_700_000_100 }),
      makeState(EVM_CONFIG, { configKey: "evm-recent", lastAttemptedAt: 1_700_000_000 }),
    ];

    expect(
      orderBlacklistConfigStatesFairly(states)
        .slice(0, 2)
        .map((state) => state.configKey),
    ).toEqual(["evm-old-a", "evm-old-b"]);
  });

  it("rejects concurrent claims and stale finalizers/skips without changing durable state", async () => {
    const { db, sqlite } = fixtures.open();
    const key = EVM_CONFIG.configKey.toLowerCase();
    sqlite.prepare(`INSERT INTO blacklist_sync_state
      (config_key, last_block, cursor_value, attempt_generation) VALUES (?, 500, 500, 7)`).run(key);
    const load = async () => (await loadBlacklistConfigStates(db)).configStates
      .find((state) => state.configKey === EVM_CONFIG.configKey)!;
    const firstRead = await load();
    const concurrentRead = await load();
    const firstClaim = await claimBlacklistConfigAttempt(db, firstRead, 100);
    expect(firstClaim).toMatchObject({ generation: 8, expectedCursor: 500 });
    await expect(claimBlacklistConfigAttempt(db, concurrentRead, 101)).resolves.toBeNull();
    const newerClaim = await claimBlacklistConfigAttempt(db, await load(), 102);
    expect(newerClaim).toMatchObject({ generation: 9, expectedCursor: 500 });
    const durableBefore = sqlite.prepare("SELECT * FROM blacklist_sync_state WHERE config_key = ?").get(key);
    await expect(finalizeBlacklistConfigAttempt(db, firstClaim!, {
      outcome: "complete", nextCursor: 600, completedAt: 103,
    })).resolves.toBe(false);
    await recordBlacklistConfigSkips(db, [concurrentRead], 104);
    expect(sqlite.prepare("SELECT * FROM blacklist_sync_state WHERE config_key = ?").get(key)).toEqual(durableBefore);
    await expect(finalizeBlacklistConfigAttempt(db, newerClaim!, {
      outcome: "quiet", nextCursor: 400, observedSafeHead: 700, completedAt: 105,
    })).resolves.toBe(true);
    expect(sqlite.prepare("SELECT * FROM blacklist_sync_state WHERE config_key = ?").get(key)).toMatchObject({
      last_block: 500, cursor_value: 500, attempt_generation: 9,
      last_succeeded_at: 105, last_outcome: "quiet", last_observed_safe_head: 700,
    });
  });

  it("rejects cursor-stale claims, finalizers and skips even when generation matches", async () => {
    const { db, sqlite } = fixtures.open();
    const state = makeState(EVM_CONFIG, { cursorValue: 500 });
    const claim = await claimBlacklistConfigAttempt(db, state, 100);
    expect(claim).not.toBeNull();
    sqlite.prepare("UPDATE blacklist_sync_state SET last_block = 600, cursor_value = 600").run();
    const stale = makeState(EVM_CONFIG, { cursorValue: 500, attemptGeneration: 1 });
    await expect(claimBlacklistConfigAttempt(db, stale, 101)).resolves.toBeNull();
    await expect(finalizeBlacklistConfigAttempt(db, claim!, {
      outcome: "complete", nextCursor: 700, completedAt: 102,
    })).resolves.toBe(false);
    await recordBlacklistConfigSkips(db, [stale], 103);
    expect(sqlite.prepare("SELECT * FROM blacklist_sync_state WHERE config_key = ?").get(claim!.configKey)).toMatchObject({
      last_block: 600, cursor_value: 600, attempt_generation: 1, last_outcome: "running", last_skipped_at: null,
    });
  });

  it("records budget skips without advancing a cursor", async () => {
    const { db, sqlite } = fixtures.open();
    const state = makeState(EVM_CONFIG, { cursorValue: 123 });
    await recordBlacklistConfigSkips(db, [state], 100);
    await recordBlacklistConfigSkips(db, [state], 101);
    expect(sqlite.prepare("SELECT * FROM blacklist_sync_state WHERE config_key = ?").get(state.configKey.toLowerCase())).toMatchObject({
      last_block: 123, cursor_value: 123, last_skipped_at: 101,
      consecutive_skips: 2, attempt_generation: 0, last_outcome: "budget_skipped",
    });
  });

  it("batches claim bootstrap/update and waits out a D1 resource window", async () => {
    vi.useFakeTimers();
    const { db } = fixtures.open();
    const batch = db.batch.bind(db);
    let calls = 0;
    db.batch = (async (stmts) => {
      calls++;
      if (calls === 1) throw new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
      return batch(stmts);
    }) as D1Database["batch"];
    const pending = claimBlacklistConfigAttempt(db, makeState(EVM_CONFIG, { cursorValue: 50 }), 100);
    await vi.advanceTimersByTimeAsync(D1_RESOURCE_WINDOW_MS - 1);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(pending).resolves.toMatchObject({ generation: 1, expectedCursor: 50 });
    expect(calls).toBe(2);
  });

  it("uses established oldest success and discloses onboarding configs", () => {
    expect(getOldestBlacklistSuccessAt([makeState(EVM_CONFIG, { lastSucceededAt: 200 }), makeState(TRON_CONFIG, { lastSucceededAt: 100 })]))
      .toEqual({ oldestSuccessAt: 100, neverSucceeded: 0, onboardingConfigCount: 0 });
    expect(getOldestBlacklistSuccessAt([makeState(EVM_CONFIG, { lastSucceededAt: 200 }), makeState(TRON_CONFIG)]))
      .toEqual({ oldestSuccessAt: 200, neverSucceeded: 1, onboardingConfigCount: 1 });
    expect(getOldestBlacklistSuccessAt([makeState(EVM_CONFIG), makeState(TRON_CONFIG)]))
      .toEqual({ oldestSuccessAt: null, neverSucceeded: 2, onboardingConfigCount: 2 });
  });

  it("shards oldest-first per provider class, prioritizes established before onboarding, and caps onboarding", () => {
    const eth = CONTRACT_CONFIGS.find((c) => c.chain.chainId === "ethereum")!, base = CONTRACT_CONFIGS.find((c) => c.chain.chainId === "base")!;
    const now = 1_800_000_000, ok = now - 3600, old = now - CRON_INTERVALS["sync-blacklist"] - 60;
    const mk = (c: typeof eth, k: string, a: number | null, s: number | null, f = 0) => makeState(c, { configKey: k, lastAttemptedAt: a, lastSucceededAt: s, consecutiveFailures: f });
    const st = [mk(eth, "e1", ok - 30, ok), mk(eth, "e2", ok - 20, ok), mk(eth, "e3", ok - 10, old), mk(eth, "e4", ok, ok, 1), mk(base, "b1", ok - 30, ok), mk(base, "b2", ok - 20, ok), mk(base, "b3", ok - 10, ok), mk(TRON_CONFIG, "t1", ok - 30, ok), mk(TRON_CONFIG, "t2", ok - 10, ok)];
    expect([eth, base, TRON_CONFIG].map((c) => Object.entries(selectBlacklistShardStates([makeState(c)], { shardCount: 1, nowSec: now }).byProviderClass).find(([, v]) => v.total === 1)![0])).toEqual(["etherscan", "rpc-log", "tron"]);
    expect(selectBlacklistShardStates(st, { shardCount: 1, nowSec: now }).selectedStates.map((s) => s.configKey)).toEqual(orderBlacklistConfigStatesFairly(st).map((s) => s.configKey));
    const sh = selectBlacklistShardStates(st, { shardCount: 3, nowSec: now });
    expect([sh.baseQuotaCount, sh.overdueCatchUpCount, sh.onboardingSelectedCount, [...sh.selectedKeys].sort()]).toEqual([4, 2, 0, ["b1", "e1", "e2", "e3", "e4", "t1"]]);
    const ob = [mk(base, "bn1", null, null), mk(base, "bn2", null, null), mk(eth, "en1", ok - 5, null)];
    const withOb = selectBlacklistShardStates([...st, ...ob], { shardCount: 3, nowSec: now, maxOnboardingPerRun: 2 });
    expect([withOb.onboardingSelectedCount, withOb.selectedStates.slice(-2).map((s) => s.configKey), withOb.selectedKeys.has("en1")]).toEqual([2, ["bn1", "bn2"], false]);
    expect(["bn1", "b1", "t1"].every((k) => withOb.selectedKeys.has(k))).toBe(true);
  });
});

const threshold = Math.ceil(CONTRACT_CONFIGS.length / 2);

describe("sync blacklist status derivation", () => {
  it.each([
    ["healthy", 0, false, "ok"],
    ["provider-only failure", 1, false, "degraded"],
    ["runtime-only pressure", 0, true, "degraded"],
    ["exact error threshold", threshold, false, "degraded"],
    ["error precedence over runtime pressure", threshold + 1, true, "error"],
  ] as const)("classifies %s", (_name, errors, runtimePressure, expected) => {
    expect(deriveSyncBlacklistStatus(errors, runtimePressure)).toBe(expected);
  });

  it("uses the eligible config count for the error threshold", () => {
    expect(deriveSyncBlacklistStatus(6, false, { totalConfigs: 10 })).toBe("error");
  });
});

describe("blacklist row counter aggregation", () => {
  it("preserves current-balance budget exhaustion signals", () => {
    const counters = {
      totalInsertedRows: 0,
      enrichCounters: { attempted: 0, succeeded: 0, failed: 0 },
      currentBalanceCacheCounters: { updated: 0, failed: 0, skippedDueBudget: 0, budgetExhausted: false, deferredToDebt: 0 },
    };
    const next = { updated: 1, failed: 0, skippedDueBudget: 3, budgetExhausted: true, deferredToDebt: 5 };
    recordProcessedRows(counters, { insertedRows: 2, enrichCounters: { attempted: 1, succeeded: 0, failed: 1 }, currentBalanceCacheCounters: next });
    expect(counters.currentBalanceCacheCounters).toEqual(next);
  });
});
