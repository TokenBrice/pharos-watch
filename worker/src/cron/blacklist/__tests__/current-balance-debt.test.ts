import { includeActiveTrackedIds } from "../../shared/exclude-frozen";
import { publishBlacklistEventCoverage } from "../coverage";
import { collectWeeklyBlacklistPeriods } from "../../weekly-recap/blacklist";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { computeBlacklistTrackedSummaryStats } from "@shared/lib/blacklist-active-records";
import { CONTRACT_CONFIGS } from "../../../lib/blacklist-contracts";
import { loadBlacklistCurrentBalanceMap } from "../../../lib/blacklist-current-balances";
import { handleBlacklistSummary, materializeBlacklistSummarySnapshot } from "../../../lib/blacklist-summary-service";
import { BLACKLIST_POST_WIPE_BALANCE_PREFIX, BLACKLIST_POST_WIPE_MAX_AGE_SEC, BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY } from "../../../lib/blacklist-cache-keys";
import { CURRENT_BALANCE_DEBT_PREFIX, syncCurrentBalanceCacheForRows } from "../../../lib/blacklist/current-balance-cache";
import { MAX_DEBT_DRAIN_CAPTURES, reconcileCurrentBalanceDebt } from "../../../lib/blacklist/current-balance-debt";
import { resolveTronBlacklistOrder } from "../../../lib/blacklist/tron-order-recovery";
import { createBlacklistRunBudget } from "../../../lib/blacklist/run-budget";
import { insertBlacklistRows } from "../persistence";
import { makeCacheRow, ethereumConfig } from "./balance.test-support";

vi.mock("../../../lib/blacklist/balance-providers", () => ({
  fetchEvmTokenBalance: vi.fn(async () => 125),
  fetchTronTokenCurrentBalance: vi.fn(async () => 250),
}));
vi.mock("../../../lib/blacklist/tron-replay-provider", () => ({
  fetchTronBlockTransactionPositions: vi.fn(),
}));
vi.mock("../../../lib/evm-rpc", async (original) => ({
  ...await original<object>(), fetchEvmBlockHeader: vi.fn(),
}));
import { fetchTronBlockTransactionPositions } from "../../../lib/blacklist/tron-replay-provider";
import { fetchEvmTokenBalance, fetchTronTokenCurrentBalance } from "../../../lib/blacklist/balance-providers";
import { fetchEvmBlockHeader } from "../../../lib/evm-rpc";

const fixtures = createLatestSchemaFixtureTracker();
const retryDebt = (db: D1Database) => reconcileCurrentBalanceDebt(db, context(), { tronGridAllowed: true });
function context() {
  return {
    etherscanApiKey: null, drpcApiKey: null, trongridApiKey: null,
    etherscanLimiter: async <T>(fn: () => Promise<T>) => fn(),
    tronLimiter: async <T>(fn: () => Promise<T>) => fn(),
    runBudget: createBlacklistRunBudget({ subrequestLimit: 100, runtimeBudgetMs: 60_000, minimumConfigWindowMs: 0 }),
  };
}
const debtCount = (sqlite: DatabaseSync) =>
  sqlite.prepare("SELECT COUNT(*) AS n FROM cache WHERE key GLOB ?").get(`${CURRENT_BALANCE_DEBT_PREFIX}*`);
const commitCursor = (sqlite: DatabaseSync, block: number) =>
  sqlite.prepare("INSERT INTO blacklist_sync_state (config_key, last_block, cursor_value, cursor_kind) VALUES (?, ?, ?, 'evm_block')")
    .run(ethereumConfig.configKey, block, block);
const summaryStats = async (db: D1Database) =>
  (await (await handleBlacklistSummary(db)).json<{ stats: unknown }>()).stats;
afterEach(() => { fixtures.closeAll(); vi.clearAllMocks(); vi.useRealTimers(); });

const blockHash = `0x${"a".repeat(64)}` as const;

describe("durable current snapshot reconciliation", () => {
  it.each([0, 101])("fills its own capture cap past 24 blocked Tron debts with %i extra configs", async (extraConfigs) => {
    const { sqlite, db } = fixtures.open();
    const tron = CONTRACT_CONFIGS.find((config) => config.chain.type === "tron" && config.stablecoin === "USDT")!;
    const rows = Array.from({ length: 24 + MAX_DEBT_DRAIN_CAPTURES + 1 }, (_, i) => {
      const config = i < 24 ? tron : ethereumConfig;
      return makeCacheRow({ id: `debt-${i}`, address: `address-${i}`, config_key: config.configKey,
        chain_id: config.chain.chainId, contract_address: config.contractAddress });
    });
    await insertBlacklistRows(db, rows);
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    rows.forEach((row, i) => insert.run(`${CURRENT_BALANCE_DEBT_PREFIX}${row.id}`, row.id, i));
    const registrySize = CONTRACT_CONFIGS.length;
    CONTRACT_CONFIGS.push(...Array.from({ length: extraConfigs }, (_, i) => ({ ...ethereumConfig, configKey: `extra-${i}` })));
    try {
      expect(await reconcileCurrentBalanceDebt(db, context(), { tronGridAllowed: false }))
        .toMatchObject({ pending: 25, drained: MAX_DEBT_DRAIN_CAPTURES, warning: "backlog-stale" });
    } finally { CONTRACT_CONFIGS.splice(registrySize); }
    expect(fetchEvmTokenBalance).toHaveBeenCalledTimes(MAX_DEBT_DRAIN_CAPTURES);
    expect(fetchTronTokenCurrentBalance).toHaveBeenCalledTimes(0);
    expect(debtCount(sqlite)).toEqual({ n: 25 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM cache WHERE key GLOB ? AND updated_at < 24")
      .get(`${CURRENT_BALANCE_DEBT_PREFIX}*`)).toEqual({ n: 24 });
  });

  it("rotates every sibling of a failed address and reports backlog progress", async () => {
    const { sqlite, db } = fixtures.open();
    const row = (id: string, address: string) => makeCacheRow({ id, address, config_key: ethereumConfig.configKey });
    await insertBlacklistRows(db, [row("a1", "0xa"), row("a2", "0xa"), row("b", "0xb")]);
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, 1)");
    for (const id of ["a1", "a2", "b"]) insert.run(`${CURRENT_BALANCE_DEBT_PREFIX}${id}`, id);
    vi.mocked(fetchEvmTokenBalance).mockResolvedValueOnce(null);
    expect(await retryDebt(db)).toEqual({ pending: 2, drained: 1, oldestAgeSec: expect.any(Number), warning: null });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key GLOB ? AND updated_at > 1 ORDER BY value")
      .all(`${CURRENT_BALANCE_DEBT_PREFIX}*`)).toEqual([{ value: "a1" }, { value: "a2" }]);
  });

  it.each([
    ["pacing wakes on the deadline", 55_000, 1, ["a"]],
    ["the history read outlives the budget", 61_000, 0, []],
  ])("keeps unattempted debt aged when %s", async (_case, readMs, captures, rotated) => {
    vi.useFakeTimers();
    const { sqlite } = fixtures.open();
    let historyReads = 0;
    const db = createSqliteD1(sqlite, { onAll: (sql) => {
      if (sql.includes("WHERE config_key = ? AND (LOWER(address)") && ++historyReads === 1) vi.advanceTimersByTime(readMs);
    } });
    const queuedAt = Math.floor(Date.now() / 1000) - 7 * 3600;
    await insertBlacklistRows(db, ["a", "b"].map((id) => makeCacheRow({ id, address: `0x${id}`, config_key: ethereumConfig.configKey })));
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    for (const id of ["a", "b"]) insert.run(`${CURRENT_BALANCE_DEBT_PREFIX}${id}`, id, queuedAt);
    vi.mocked(fetchEvmTokenBalance).mockResolvedValueOnce(null);
    const pending = retryDebt(db);
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ pending: 2, drained: 0, warning: "backlog-stale",
      oldestAgeSec: Math.floor(Date.now() / 1000) - queuedAt });
    expect([historyReads, vi.mocked(fetchEvmTokenBalance).mock.calls.length]).toEqual([1, captures]);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key GLOB ? AND updated_at > ?")
      .all(`${CURRENT_BALANCE_DEBT_PREFIX}*`, queuedAt).map((row) => row.value)).toEqual(rotated);
    // Leave no queued provider answer for the next test.
    vi.mocked(fetchEvmTokenBalance).mockReset().mockResolvedValue(125);
  });

  it.each(["JOIN blacklist_events AS events", "WHERE config_key = ? AND (LOWER(address)", "DELETE FROM cache", "UPDATE cache SET updated_at"])(
    "never waits out a D1 window past the debt deadline for %s", async (match) => {
      vi.useFakeTimers();
      const { sqlite } = fixtures.open();
      let refusals = 0;
      const refuse = (sql: string) => {
        if (sql.includes(match) && refusals++ === 0) throw new Error("D1 DB is overloaded: consumed within a 10 second window");
      };
      const db = createSqliteD1(sqlite, { onAll: refuse, onRun: refuse });
      const row = makeCacheRow({ id: "debt", config_key: ethereumConfig.configKey });
      await insertBlacklistRows(db, [row]);
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, 1)").run(`${CURRENT_BALANCE_DEBT_PREFIX}${row.id}`, row.id);
      const startedAt = Date.now();
      const runBudget = createBlacklistRunBudget({ subrequestLimit: 100, runtimeBudgetMs: 10_000 });
      const pending = reconcileCurrentBalanceDebt(db, { ...context(), runBudget }, { tronGridAllowed: true });
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({ pending: 0, drained: 1 });
      expect(refusals).toBeGreaterThan(1);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    });

  // Each address holds two debt rows; D1 refuses `match` from the nth statement on, `headroomMs` before the deadline.
  async function drainThroughRefusals(match: string, nth: number, headroomMs: number, abortAfterMs?: number) {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.25);
    const { sqlite } = fixtures.open();
    const caller = new AbortController();
    const startedAt = Date.now();
    const attempts: number[] = [];
    const refuse = (sql: string) => {
      if (!sql.includes(match)) return;
      attempts.push(Date.now() - startedAt);
      if (attempts.length < nth) return;
      if (attempts.length === nth) {
        vi.advanceTimersByTime(60_000 - headroomMs);
        if (abortAfterMs != null) setTimeout(() => caller.abort(new Error("run cancelled")), abortAfterMs);
      }
      throw new Error("D1 DB is overloaded: consumed within a 10 second window");
    };
    const db = createSqliteD1(sqlite, { onAll: refuse, onRun: refuse });
    const ids = ["a1", "a2", "b1", "b2"];
    await insertBlacklistRows(db, ids.map((id) => makeCacheRow({ id, address: `0x${id[0]}`, config_key: ethereumConfig.configKey })));
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, 1)");
    for (const id of ids) insert.run(`${CURRENT_BALANCE_DEBT_PREFIX}${id}`, id);
    // The first address stays unresolved, so only its rotation is completed work.
    vi.mocked(fetchEvmTokenBalance).mockResolvedValueOnce(null);
    let outcome: { value?: unknown; error?: Error; elapsedMs: number };
    try {
      const settled = reconcileCurrentBalanceDebt(db, { ...context(), signal: caller.signal }, { tronGridAllowed: true })
        .then((value) => ({ value, elapsedMs: Date.now() - startedAt }), (error: Error) => ({ error, elapsedMs: Date.now() - startedAt }));
      await vi.runAllTimersAsync();
      outcome = await settled;
    } finally {
      vi.mocked(Math.random).mockRestore();
      vi.mocked(fetchEvmTokenBalance).mockReset().mockResolvedValue(125);
    }
    const rotated = sqlite.prepare("SELECT value FROM cache WHERE key GLOB ? AND updated_at > 1 ORDER BY value")
      .all(`${CURRENT_BALANCE_DEBT_PREFIX}*`).map((row) => row.value);
    return { ...outcome, attempts: attempts.length, rotated };
  }

  it.each([
    ["DELETE FROM cache", 1, 1],
    ["DELETE FROM cache", 1, 90],
    ["WHERE config_key = ? AND (LOWER(address)", 2, 1],
  ])("starts no retry of %s (statement %i) past a debt deadline %i ms away", async (match, nth, headroomMs) => {
    expect(await drainThroughRefusals(match, nth, headroomMs)).toMatchObject({
      value: { pending: 4, drained: 0 }, elapsedMs: 60_000, attempts: nth, rotated: ["a1", "a2"],
    });
  });

  it("caps a refused rotation flush just past the debt deadline", async () => {
    const outcome = await drainThroughRefusals("UPDATE cache SET updated_at", 1, 1);
    expect(outcome).toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining("overloaded") }), rotated: [] });
    expect(outcome.elapsedMs).toBeLessThanOrEqual(60_250);
  });

  it("wakes a sibling cleanup on a caller abort and still keeps the finished rotation", async () => {
    expect(await drainThroughRefusals("DELETE FROM cache", 2, 40_000, 1_000)).toMatchObject({
      error: expect.objectContaining({ message: "run cancelled" }), elapsedMs: 21_000, attempts: 2, rotated: ["a1", "a2"],
    });
  });

  it("treats debt-deadline expiry during candidate lookup or post-wipe header fetch as a planned stop", async () => {
    // 1. Candidate query refused with 25ms left -> planned stop, no throw.
    expect(await drainThroughRefusals("JOIN blacklist_events AS events", 1, 25)).toMatchObject({
      value: { pending: 4, drained: 0 }, elapsedMs: 60_000, attempts: 1, rotated: [],
    });

    // 2. Stalled finalized-header fetch past debt deadline -> planned stop, no throw.
    vi.useFakeTimers();
    const { sqlite, db } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const wipe = makeCacheRow({ id: "ethereum-0xfee9-0", config_key: ethereumConfig.configKey,
      address: `0x${"9".repeat(40)}`, event_type: "destroy", block_number: 101, timestamp: now - 2 });
    await insertBlacklistRows(db, [wipe]);
    commitCursor(sqlite, wipe.block_number);
    vi.mocked(fetchEvmBlockHeader).mockImplementationOnce(async (_chain, _sel, opts) =>
      new Promise((_, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(opts.signal!.reason), { once: true });
      }));
    const pending = reconcileCurrentBalanceDebt(db, {
      ...context(), runBudget: createBlacklistRunBudget({ subrequestLimit: 100, runtimeBudgetMs: 100 }),
    }, { tronGridAllowed: true });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ pending: 0, drained: 0 });
    expect(fetchEvmBlockHeader).toHaveBeenCalledTimes(1);
  });

  it("skips flush retries when a late history read finishes past the deadline grace window", async () => {
    vi.useFakeTimers();
    const { sqlite } = fixtures.open();
    let historyReads = 0;
    let flushAttempts = 0;
    const db = createSqliteD1(sqlite, {
      onAll: (sql) => {
        if (sql.includes("WHERE config_key = ? AND (LOWER(address)") && ++historyReads === 2) {
          vi.advanceTimersByTime(500);
        }
      },
      onRun: (sql) => {
        if (sql.includes("UPDATE cache SET updated_at")) {
          flushAttempts++;
          throw new Error("D1 DB is overloaded: consumed within a 10 second window");
        }
      },
    });
    const ids = ["a1", "b1"];
    await insertBlacklistRows(db, ids.map((id) => makeCacheRow({ id, address: `0x${id[0]}`, config_key: ethereumConfig.configKey })));
    for (const id of ids) sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, 1)").run(`${CURRENT_BALANCE_DEBT_PREFIX}${id}`, id);
    vi.mocked(fetchEvmTokenBalance).mockResolvedValueOnce(null);
    try {
      const pending = reconcileCurrentBalanceDebt(db, {
        ...context(), runBudget: createBlacklistRunBudget({ subrequestLimit: 100, runtimeBudgetMs: 100 }),
      }, { tronGridAllowed: true });
      const settled = pending.then(() => null, (error: Error) => error);
      await vi.runAllTimersAsync();
      expect((await settled)?.message).toContain("overloaded");
      expect(flushAttempts).toBe(1);
    } finally {
      vi.mocked(fetchEvmTokenBalance).mockReset().mockResolvedValue(125);
    }
  });

  it("warns when more fresh debt waits than one drain can retry", async () => {
    const { sqlite, db } = fixtures.open();
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    for (let i = 0; i <= MAX_DEBT_DRAIN_CAPTURES; i++) insert.run(`${CURRENT_BALANCE_DEBT_PREFIX}${i}`, `${i}`, Math.floor(Date.now() / 1000));
    expect(await retryDebt(db)).toMatchObject({ pending: MAX_DEBT_DRAIN_CAPTURES + 1, drained: 0, warning: "backlog-exceeds-drain-cap" });
  });

  it("recovers budget-skipped freeze capture on quiet maintenance without rewinding the event cursor", async () => {
    const { sqlite, db } = fixtures.open();
    const row = makeCacheRow({ id: "debt-freeze", config_key: ethereumConfig.configKey });
    await insertBlacklistRows(db, [makeCacheRow({ ...row, id: "prior", tx_hash: "0xabc", block_number: row.block_number - 1 }), row]);
    const exhausted = context();
    exhausted.runBudget.subrequestBudget.count = 100;
    expect(await syncCurrentBalanceCacheForRows(db, ethereumConfig, [row], exhausted))
      .toMatchObject({ skippedDueBudget: 1, budgetExhausted: true });
    commitCursor(sqlite, row.block_number);
    expect(debtCount(sqlite)).toEqual({ n: 1 });
    expect((await loadBlacklistCurrentBalanceMap(db)).size).toBe(0);
    vi.mocked(fetchEvmTokenBalance).mockResolvedValueOnce(null);
    await retryDebt(db);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key GLOB ?").all(`${CURRENT_BALANCE_DEBT_PREFIX}*`)).toEqual([{ value: row.id }]);
    await retryDebt(db);
    const balances = await loadBlacklistCurrentBalanceMap(db);
    expect(computeBlacklistTrackedSummaryStats(balances)).toMatchObject({ trackedAddressCount: 1, trackedFrozenTotal: 125 });
    expect(sqlite.prepare("SELECT cursor_value FROM blacklist_sync_state WHERE config_key = ?").get(ethereumConfig.configKey))
      .toEqual({ cursor_value: row.block_number });
    expect(debtCount(sqlite)).toEqual({ n: 0 });
  });

  it("keeps an emitted destroy snapshot when a deferred replay folds a later release", async () => {
    const { sqlite, db } = fixtures.open();
    const address = "0xfeed";
    const freeze = makeCacheRow({
      id: "ethereum-0xfee1-0",
      address,
      event_type: "blacklist",
      amount_native: null,
      amount_usd_at_event: null,
      amount_source: "unavailable",
      amount_status: "recoverable_pending",
      tx_hash: "0xfee1",
      block_number: 24_000_001,
      timestamp: 1_760_000_000,
      event_signature: "AddedBlackList(address)",
    });
    const destroy = {
      ...freeze,
      id: "ethereum-0xfee2-0",
      event_type: "destroy" as const,
      amount_native: 500,
      amount_usd_at_event: 500,
      amount_source: "event" as const,
      amount_status: "resolved" as const,
      tx_hash: "0xfee2",
      block_number: 24_000_002,
      timestamp: 1_760_000_100,
      event_signature: "DestroyedBlackFunds(address,uint256)",
    };
    const release = {
      ...freeze,
      id: "ethereum-0xfee3-0",
      event_type: "unblacklist" as const,
      tx_hash: "0xfee3",
      block_number: 24_000_003,
      timestamp: 1_760_000_200,
      event_signature: "RemovedBlackList(address)",
    };
    await insertBlacklistRows(db, [freeze, destroy, release]);

    // The freeze capture for the blacklist row is budget-skipped, retaining its
    // debt key; a later scan writes the emitted destroy snapshot, then the
    // release arrives, and the maintenance tail replays the whole history.
    const exhausted = context();
    exhausted.runBudget.subrequestBudget.count = 100;
    expect(await syncCurrentBalanceCacheForRows(db, ethereumConfig, [freeze], exhausted))
      .toMatchObject({ skippedDueBudget: 1, budgetExhausted: true });
    await syncCurrentBalanceCacheForRows(db, ethereumConfig, [destroy], context());
    await syncCurrentBalanceCacheForRows(db, ethereumConfig, [release], context());
    await retryDebt(db);

    // The release must not downgrade the newer destroy snapshot to the older
    // blacklist row and overwrite its value with a post-wipe live balance.
    expect(sqlite.prepare(
      `SELECT amount_native, amount_usd, source, status, observed_at FROM blacklist_current_balances`,
    ).get()).toMatchObject({
      amount_native: 500,
      amount_usd: 500,
      source: "destroy_event",
      status: "resolved",
      observed_at: destroy.timestamp,
    });
    expect(vi.mocked(fetchEvmTokenBalance)).not.toHaveBeenCalled();
    expect(computeBlacklistTrackedSummaryStats(await loadBlacklistCurrentBalanceMap(db)).trackedFrozenTotal).toBe(500);
    expect(debtCount(sqlite)).toEqual({ n: 0 });
  });

  it.each([[0, null], [100_000, ethereumConfig.configKey]])("refreshes an open Ethereum USDT wipe at %s with config %s", async (amount, configKey) => {
    const { db, sqlite } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const freeze = makeCacheRow({
      id: "ethereum-0xfee1-0", tx_hash: "0xfee1", block_number: 24_000_001, timestamp: now - 3,
      address: "0x1111111111111111111111111111111111111111", config_key: ethereumConfig.configKey,
    });
    const wipe = makeCacheRow({ ...freeze, id: "ethereum-0xfee2-0", tx_hash: "0xfee2", block_number: 24_000_002,
      timestamp: now - 2, event_type: "destroy", amount_native: 500, amount_usd_at_event: 500,
      amount_source: "event", amount_status: "resolved" });
    await insertBlacklistRows(db, [freeze, { ...wipe, config_key: configKey }]);
    await syncCurrentBalanceCacheForRows(db, ethereumConfig, [wipe], context());
    commitCursor(sqlite, wipe.block_number);
    vi.mocked(fetchEvmBlockHeader).mockResolvedValue({ number: wipe.block_number, hash: blockHash, timestamp: now - 2 });
    async function stats() {
      const at = Math.floor(Date.now() / 1000);
      await materializeBlacklistSummarySnapshot(db, at, at);
      return summaryStats(db);
    }
    vi.mocked(fetchEvmTokenBalance).mockResolvedValueOnce(null).mockResolvedValueOnce(amount).mockResolvedValueOnce(null);
    await retryDebt(db);
    expect(await stats()).toMatchObject({ activeAddressCount: 1, activeAmountGapCount: 1, trackedFrozenTotal: 500 });
    await retryDebt(db);
    expect(await stats()).toMatchObject({ activeAddressCount: 1, activeFrozenTotal: amount, activeAmountGapCount: 0,
      destroyedTotal: 500, trackedFrozenTotal: 500 });
    await retryDebt(db);
    expect(await stats()).toMatchObject({ activeFrozenTotal: amount, activeAmountGapCount: 0 });
    const newerWipe = makeCacheRow({ ...wipe, id: "ethereum-0xfee3-0", tx_hash: "0xfee3",
      block_number: 24_000_003, timestamp: now - 1, amount_native: 5, amount_usd_at_event: 5 });
    await insertBlacklistRows(db, [newerWipe]);
    expect(await stats()).toMatchObject({ activeFrozenTotal: 0, activeAmountGapCount: 1, destroyedTotal: 505 });
    await insertBlacklistRows(db, [makeCacheRow({ ...freeze, id: "ethereum-0xfee4-0", tx_hash: "0xfee4",
      block_number: 24_000_004, timestamp: now - 1, event_type: "unblacklist" })]);
    await retryDebt(db);
    expect(fetchEvmTokenBalance).toHaveBeenCalledTimes(3);
    expect(await stats()).toMatchObject({ activeAddressCount: 0, activeFrozenTotal: 0, trackedFrozenTotal: 500 });
  });

  it("rejects a lagging finalized head and expires an earlier balance after failed retries", async () => {
    const { db, sqlite } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now * 1000);
    const wipe = makeCacheRow({ id: "ethereum-0xfee1-0", config_key: ethereumConfig.configKey,
      address: `0x${"1".repeat(40)}`, event_type: "destroy", block_number: 101, timestamp: now - 2 });
    await insertBlacklistRows(db, [wipe]);
    await syncCurrentBalanceCacheForRows(db, ethereumConfig, [wipe], context());
    commitCursor(sqlite, wipe.block_number);
    const header = { number: 101, hash: blockHash, timestamp: now - 1 };
    vi.mocked(fetchEvmBlockHeader).mockResolvedValueOnce({ ...header, number: 100 }).mockResolvedValueOnce(header);
    const amount = vi.mocked(fetchEvmTokenBalance);
    const snapshot = () => sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?")
      .get(`${BLACKLIST_POST_WIPE_BALANCE_PREFIX}${wipe.id}`);
    await retryDebt(db);
    expect(amount).not.toHaveBeenCalled();
    expect(snapshot()).toMatchObject({ value: "null" });

    amount.mockResolvedValueOnce(125);
    await retryDebt(db);
    expect(amount.mock.calls[0]?.[2]).toBe(101);
    expect(amount.mock.calls[0]?.[9]?.finalizedPin?.header).toEqual(header);
    const value = JSON.stringify({ amountUsd: 125, blockNumber: header.number, blockHash, observedAt: header.timestamp });
    expect(snapshot()).toEqual({ value, updated_at: now });
    await materializeBlacklistSummarySnapshot(db, now, now);
    const summary = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY);
    expect(JSON.parse(String(summary?.value))).toMatchObject({ version: 6,
      postWipeValidThrough: header.timestamp + BLACKLIST_POST_WIPE_MAX_AGE_SEC });
    expect(await summaryStats(db)).toMatchObject({ activeFrozenTotal: 125, activeAmountGapCount: 0 });

    const expired = now + BLACKLIST_POST_WIPE_MAX_AGE_SEC;
    vi.setSystemTime(expired * 1000);
    sqlite.prepare("UPDATE blacklist_sync_state SET last_block = 102, cursor_value = 102 WHERE config_key = ?").run(ethereumConfig.configKey);
    vi.mocked(fetchEvmBlockHeader).mockResolvedValueOnce({ ...header, number: 102, timestamp: expired - 1 });
    amount.mockResolvedValueOnce(null);
    await retryDebt(db);
    expect(snapshot()).toEqual({ value, updated_at: expired });
    expect(await summaryStats(db)).toMatchObject({ activeAddressCount: 1, activeFrozenTotal: 0, activeAmountGapCount: 1 });
  });

  it("withholds a post-wipe read above its committed cursor and folds the subsequently ingested release", async () => {
    const { db, sqlite } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const wipe = makeCacheRow({ id: "wipe-before-release", tx_hash: "0x123", address: `0x${"1".repeat(40)}`,
      config_key: ethereumConfig.configKey, event_type: "destroy", block_number: 100, timestamp: now - 2 });
    await insertBlacklistRows(db, [wipe]);
    commitCursor(sqlite, 100);
    vi.mocked(fetchEvmBlockHeader).mockImplementation(async (_, selector) =>
      selector === "finalized" ? { number: 110, hash: blockHash, timestamp: now - 1 } : null);
    await retryDebt(db);
    expect(fetchEvmBlockHeader).toHaveBeenCalledWith("ethereum", 100, expect.anything());
    expect(fetchEvmTokenBalance).not.toHaveBeenCalled();
    const stats = async () => {
      await materializeBlacklistSummarySnapshot(db, now, now);
      return summaryStats(db);
    };
    expect(await stats()).toMatchObject({ activeAddressCount: 1, activeFrozenTotal: 0, activeAmountGapCount: 1 });
    await insertBlacklistRows(db, [makeCacheRow({ ...wipe, id: "release-on-ledger", tx_hash: "0x456",
      event_type: "unblacklist", block_number: 105, timestamp: now - 1 })]);
    sqlite.prepare("UPDATE blacklist_sync_state SET last_block = 110, cursor_value = 110 WHERE config_key = ?").run(ethereumConfig.configKey);
    await retryDebt(db);
    expect(fetchEvmTokenBalance).not.toHaveBeenCalled();
    expect(await stats()).toMatchObject({ activeAddressCount: 0, activeFrozenTotal: 0, activeAmountGapCount: 0 });
  });

  it("certifies a quiet finalized roster and withholds it after repair rotates the generation", async () => {
    const { db, sqlite } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const configStates = includeActiveTrackedIds(CONTRACT_CONFIGS, (config) => config.stablecoinId).map((config) => ({
      config, configKey: config.configKey, cursorKind: config.chain.type === "tron" ? "tron_timestamp_ms" as const : "evm_block" as const,
      cursorValue: config.chain.type === "tron" ? (now - 20) * 1000 : 110, attemptGeneration: 1,
      lastAttemptedAt: now, lastSucceededAt: now, lastSkippedAt: null, lastFailedAt: null,
      consecutiveSkips: 0, consecutiveFailures: 0, lastOutcome: "quiet",
    }));
    const save = sqlite.prepare(`INSERT INTO blacklist_sync_state (config_key, last_block, cursor_value, attempt_generation, cursor_kind)
      VALUES (?, ?, ?, 1, ?) ON CONFLICT(config_key) DO UPDATE SET last_block = excluded.last_block,
        cursor_value = excluded.cursor_value, attempt_generation = 1, cursor_kind = excluded.cursor_kind`);
    const committedScans = Object.fromEntries(configStates.map((state) => {
      save.run(state.configKey, state.cursorValue, state.cursorValue, state.cursorKind);
      return [state.configKey, { fromCursor: state.cursorKind === "tron_timestamp_ms" ? (now - 180) * 1000 : 100, toCursor: state.cursorValue }];
    }));
    vi.mocked(fetchEvmBlockHeader).mockImplementation(async (_, selector) => {
      const number = selector === "finalized" ? 108 : selector;
      return { number, hash: blockHash, timestamp: now - 100 + (number - 100) * 10 };
    });
    const periods = { current: { start: now - 60, end: now - 25 }, prior: { start: now - 78, end: now - 60 } };
    const resultBefore = await collectWeeklyBlacklistPeriods(db, periods);
    expect(resultBefore.current?.coverage.reason).toBe("weekly-blacklist-coverage-missing");
    await publishBlacklistEventCoverage(db, { configStates, committedScans }, null, context().runBudget);
    expect(await collectWeeklyBlacklistPeriods(db, periods)).toMatchObject({
      current: { eventCount: 0, coverage: { reason: null } },
      prior: { eventCount: 0, coverage: { reason: null } },
    });
    const extending = configStates.find((state) => state.cursorKind === "evm_block")!;
    const fromCursor = extending.cursorValue++;
    save.run(extending.configKey, extending.cursorValue, extending.cursorValue, extending.cursorKind);
    vi.mocked(fetchEvmBlockHeader).mockResolvedValue(null);
    await publishBlacklistEventCoverage(db, { configStates, committedScans: {
      [extending.configKey]: { fromCursor, toCursor: extending.cursorValue },
    } }, null, context().runBudget);
    const extended = await collectWeeklyBlacklistPeriods(db, {
      prior: periods.current, current: { start: now - 20, end: now - 10 },
    });
    expect(extended.prior?.coverage.reason).toBeNull();
    expect(extended.current?.coverage.reason).toBeTruthy();
    sqlite.prepare("INSERT INTO cache VALUES ('blacklist:derived-generation', 'repaired', ?)").run(now);
    // A delayed producer cannot republish the pre-repair receipt.
    await publishBlacklistEventCoverage(db, { configStates, committedScans }, null, context().runBudget);
    expect((await collectWeeklyBlacklistPeriods(db, periods)).current?.coverage.reason)
      .toBe("weekly-blacklist-coverage-invalid");

    vi.mocked(fetchEvmBlockHeader).mockClear();
    const unsupported = new Map([[extending.config.chain.chainId, { chainId: extending.config.chain.chainId, chainName: extending.config.chain.chainName, type: "evm" as const, explorerUrl: "https://x", endpoints: [{ url: "https://dw.x", operator: "dwellir" as const, keyed: true, position: "registry" as const, stateHistory: "archive" as const, logsHistory: "full" as const, finalizedTagUnsupported: true }] }]]);
    await publishBlacklistEventCoverage(db, { configStates, committedScans }, "repaired", context().runBudget, unsupported);
    expect(vi.mocked(fetchEvmBlockHeader).mock.calls.some(([c, s]) => c === extending.config.chain.chainId && s === "finalized")).toBe(false);
    expect((await collectWeeklyBlacklistPeriods(db, periods)).current?.coverage.reason).toBe("weekly-blacklist-coverage-missing");
  });

  it("captures a withheld Tron identity after transaction order recovery", async () => {
    const { sqlite, db } = fixtures.open();
    const config = CONTRACT_CONFIGS.find((candidate) => candidate.chain.type === "tron" && candidate.stablecoin === "USDT")!;
    const freeze = makeCacheRow({ id: "tron-freeze-0", stablecoin: "USDT", chain_id: "tron", chain_name: "Tron",
      config_key: config.configKey, contract_address: config.contractAddress, block_number: 100, timestamp: 1000,
      tx_hash: "a".repeat(64), transaction_index: null, address: "T-address" });
    const release = { ...freeze, id: "tron-release-0", event_type: "unblacklist" as const, tx_hash: "b".repeat(64) };
    await insertBlacklistRows(db, [freeze, release]);
    await syncCurrentBalanceCacheForRows(db, config, [freeze, release], context());
    expect((await loadBlacklistCurrentBalanceMap(db)).size).toBe(0);
    // Simulate pre-deploy withheld events too: order repair must enqueue independently.
    sqlite.prepare("DELETE FROM cache WHERE key GLOB ?").run(`${CURRENT_BALANCE_DEBT_PREFIX}*`);
    vi.mocked(fetchTronBlockTransactionPositions).mockResolvedValue({
      timestamp: 1000, positions: new Map([[freeze.tx_hash, 0], [release.tx_hash, 1]]),
    });
    const ctx = context();
    await resolveTronBlacklistOrder(db, { apiKey: null, limiter: ctx.tronLimiter,
      budget: ctx.runBudget.subrequestBudget, pagesFetched: { count: 0 } }, ctx.runBudget);
    await retryDebt(db);
    expect(computeBlacklistTrackedSummaryStats(await loadBlacklistCurrentBalanceMap(db)))
      .toMatchObject({ trackedAddressCount: 1, trackedFrozenTotal: 250 });
    expect(sqlite.prepare("SELECT transaction_index FROM blacklist_events ORDER BY transaction_index").all())
      .toEqual([{ transaction_index: 0 }, { transaction_index: 1 }]);
  });
});
