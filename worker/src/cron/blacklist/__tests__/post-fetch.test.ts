import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import { makeBlacklistRow } from "../../../test-helpers/__shared/fixtures";
import { D1_BATCH_SIZE } from "../../../lib/constants";
import type { BlacklistRunBudget } from "../../../lib/blacklist/run-budget";
import type { BlacklistRow } from "../../../lib/blacklist/shared";
import type * as CurrentBalanceCache from "../../../lib/blacklist/current-balance-cache";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { ethereumConfig, makePendingBlacklistRow } from "./balance.test-support";

vi.mock("../../../lib/blacklist/amount-recovery", () => ({
  enrichRowBalances: vi.fn(),
}));

vi.mock("../persistence", () => ({
  insertBlacklistRows: vi.fn(),
}));

vi.mock("../../../lib/blacklist/current-balance-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof CurrentBalanceCache>()),
  syncCurrentBalanceCacheForRows: vi.fn(),
}));

vi.mock("../../../lib/blacklist/row-preparation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/blacklist/row-preparation")>();
  return {
    ...actual,
    fetchBlacklistAssetPriceFromCache: vi.fn(async () => null),
  };
});

import { enrichRowBalances } from "../../../lib/blacklist/amount-recovery";
import {
  MAX_SCAN_PHASE_BALANCE_CAPTURES,
  syncCurrentBalanceCacheForRows,
} from "../../../lib/blacklist/current-balance-cache";
import { insertBlacklistRows } from "../persistence";
import { processFetchedBlacklistRows } from "../post-fetch";

const config = ethereumConfig;

function makeRunBudget(): BlacklistRunBudget {
  return {
    subrequestBudget: { count: 0, limit: 10 },
    deadlineMs: Date.now() + 10_000,
    minimumConfigWindowMs: 0,
    windowWaitLimitMs: 7,
  };
}

function postFetchOptions(
  db: D1Database,
  rows: BlacklistRow[],
  overrides: Partial<Parameters<typeof processFetchedBlacklistRows>[0]> = {},
): Parameters<typeof processFetchedBlacklistRows>[0] {
  return {
    db,
    config,
    rows,
    chainLabel: "evm",
    etherscanApiKey: null,
    drpcApiKey: null,
    trongridApiKey: null,
    etherscanLimiter: async <T>(fn: () => Promise<T>) => fn(),
    tronLimiter: async <T>(fn: () => Promise<T>) => fn(),
    runBudget: makeRunBudget(),
    previousCursor: 0,
    ...overrides,
  };
}

const mockBalanceSync = (updated: number, skippedDueBudget: number, budgetExhausted: boolean) => vi.mocked(syncCurrentBalanceCacheForRows).mockResolvedValue({
  updated, failed: 0, skippedDueBudget, budgetExhausted, deferredToDebt: 0,
});

describe("processFetchedBlacklistRows", () => {
  beforeEach(() => {
    vi.mocked(enrichRowBalances).mockReset();
    vi.mocked(insertBlacklistRows).mockReset();
    vi.mocked(syncCurrentBalanceCacheForRows).mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["event", "historical_balance", "derived", "unavailable"] as const)(
    "requires event-time zero evidence before suppressing EURC (%s)",
    async (amountSource) => {
      const row = makePendingBlacklistRow({
        id: "eurc-zero", stablecoin: "EURC", amount_native: 0, amount_source: amountSource,
        amount_status: "resolved",
      });
      const db = mockD1([{ match: "SELECT id FROM blacklist_events WHERE id IN", rows: [] }]);
      vi.mocked(enrichRowBalances).mockResolvedValue({ attempted: 0, succeeded: 0, failed: 0 });
      vi.mocked(insertBlacklistRows).mockResolvedValue(1);
      mockBalanceSync(0, 0, false);
      await processFetchedBlacklistRows(postFetchOptions(db, [row]));
      expect(row.suppression_reason).toBe(amountSource === "event" ? "circle_mirror_zero_balance" : null);
      expect(row.amount_status).toBe(amountSource === "event" ? "permanently_unavailable" : "resolved");
      expect(syncCurrentBalanceCacheForRows).toHaveBeenCalledWith(
        db, config, amountSource === "event" ? [] : [row], expect.anything(),
      );
    },
  );

  it("honors abort before a post-fetch D1 read", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop post-fetch"));
    const prepare = vi.fn();
    const row = makeBlacklistRow({ id: "ethereum-aborted" }) as BlacklistRow;

    await expect(processFetchedBlacklistRows(postFetchOptions(makeNoopD1({ prepare }), [row], {
      signal: controller.signal,
    }))).rejects.toThrow("stop post-fetch");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("retries a transient D1 overload while filtering existing ids", async () => {
    vi.useFakeTimers();
    const row = makeBlacklistRow({
      id: "ethereum-overload-retry",
      suppression_reason: "fixture-suppressed",
    }) as BlacklistRow;
    let attempts = 0;
    const all = vi.fn(async () => {
      attempts++;
      if (attempts === 1) throw new Error("D1 DB is overloaded");
      return { results: [{ id: row.id }] };
    });
    const db = makeNoopD1({
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all })) })),
    });
    vi.spyOn(Math, "random").mockReturnValue(0);

    const pending = processFetchedBlacklistRows(postFetchOptions(db, [row]));
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(attempts).toBe(2);
    expect(result.insertedRows).toBe(0);
  });

  it("runs a current-balance cache repair lane for duplicate fetched rows", async () => {
    const duplicateRow = makePendingBlacklistRow({
      id: "ethereum-0xduplicate-0x0",
      address: "0x0000000000000000000000000000000000000123",
    });
    const db = mockD1([
      matchRows("SELECT id FROM blacklist_events WHERE id IN", [{ id: duplicateRow.id }]),
      matchRows("SELECT * FROM blacklist_events", [duplicateRow as unknown as Record<string, unknown>]),
    ]);
    mockBalanceSync(1, 0, false);

    const result = await processFetchedBlacklistRows(postFetchOptions(db, [duplicateRow]));

    expect(result.insertedRows).toBe(0);
    expect(result.enrichCounters).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
    expect(result.currentBalanceCacheCounters).toMatchObject({ updated: 1, failed: 0 });
    expect(enrichRowBalances).not.toHaveBeenCalled();
    expect(insertBlacklistRows).not.toHaveBeenCalled();
    expect(syncCurrentBalanceCacheForRows).toHaveBeenCalledWith(
      db,
      config,
      [duplicateRow],
      expect.objectContaining({
        assetPriceUsd: null,
        captureLimit: MAX_SCAN_PHASE_BALANCE_CAPTURES,
        latestRows: [duplicateRow],
      }),
    );
  });

  it("ingests a late-found freeze through the debt lane without re-capturing stored rows", async () => {
    const stored = makePendingBlacklistRow({ id: "ethereum-stored", block_number: 25_368_200 });
    const freeze = makePendingBlacklistRow({
      id: "ethereum-0x7cb9f8e6d729f46162c96b58be38dfeb5194aa9da8770cb581e25b68b7a0fbc5-0x171",
      address: "0x80b40a60d5d706b7964a9a06960b34f937789c20", block_number: 25_368_241, timestamp: 1_782_072_287,
    });
    const db = mockD1([
      matchRows("SELECT id FROM blacklist_events WHERE id IN", [{ id: stored.id }]),
      matchRows("INSERT OR IGNORE INTO cache", []),
    ]);
    db.batch = (async (statements: D1PreparedStatement[]) =>
      Promise.all(statements.map((statement) => statement.all()))) as D1Database["batch"];
    const synced = { updated: 1, failed: 0, skippedDueBudget: 0, budgetExhausted: false, deferredToDebt: 0 };
    vi.mocked(enrichRowBalances).mockResolvedValue({ attempted: 0, succeeded: 0, failed: 0 });
    // The debt lane reads the address's whole stored history, so the debt must survive a run that dies after the insert.
    vi.mocked(insertBlacklistRows).mockImplementation(async () => {
      expect(db.getHistory().filter((entry) => entry.sql.includes("INSERT OR IGNORE INTO cache")).map((entry) => entry.binds[1]))
        .toEqual([freeze.id]);
      return 1;
    });
    vi.mocked(syncCurrentBalanceCacheForRows).mockResolvedValue(synced);

    const result = await processFetchedBlacklistRows(postFetchOptions(db, [stored, freeze], { previousCursor: 25_368_325 }));

    expect(result.insertedRows).toBe(1);
    expect(insertBlacklistRows).toHaveBeenCalledWith(db, [freeze], undefined, 7);
    expect(vi.mocked(syncCurrentBalanceCacheForRows).mock.calls.flatMap(([, , rows]) => rows)).toEqual([]);

    // With a release ahead of the cursor, a late destroy keeps its snapshot, as when both are new.
    const late = { ...freeze, id: "ethereum-late-destroy", event_type: "destroy" as const, block_number: 25_368_300,
      amount_native: 155_842.608886, amount_source: "event" as const, amount_status: "resolved" as const };
    const release = { ...late, id: "ethereum-new-release", event_type: "unblacklist" as const, block_number: 25_368_400, amount_native: null };
    vi.mocked(insertBlacklistRows).mockResolvedValue(2);
    const snapshots = [];
    for (const previousCursor of [25_368_299, 25_368_325]) {
      await processFetchedBlacklistRows(postFetchOptions(db, [late, release], { previousCursor }));
      const [, , rows, { latestRows }] = vi.mocked(syncCurrentBalanceCacheForRows).mock.lastCall!;
      snapshots.push({ rows, latestRows });
    }
    expect(snapshots[1]).toEqual(snapshots[0]);
  });

  it("returns canonical current-balance budget signals", async () => {
    const duplicateRow = makePendingBlacklistRow({
      id: "ethereum-0xduplicate-budget-0",
      address: "0x0000000000000000000000000000000000000456",
    });
    const db = mockD1([
      { match: "SELECT id FROM blacklist_events WHERE id IN", rows: [{ id: duplicateRow.id }] },
      { match: "SELECT * FROM blacklist_events", rows: [duplicateRow as unknown as Record<string, unknown>] },
    ]);
    mockBalanceSync(0, 1, true);

    const result = await processFetchedBlacklistRows(postFetchOptions(db, [duplicateRow]));

    expect(result.currentBalanceCacheCounters).toEqual({
      updated: 0,
      failed: 0,
      skippedDueBudget: 1,
      budgetExhausted: true,
      deferredToDebt: 0,
    });
  });

  it("chunks duplicate repair latest-state lookups at the D1 batch limit", async () => {
    const duplicateRows = Array.from({ length: 101 }, (_, index) => makePendingBlacklistRow({
      id: `ethereum-0xduplicate-chunk-${index}`,
      address: `0x${(index + 1).toString(16).padStart(40, "0")}`,
    }));
    const db = mockD1([
      matchRows("SELECT id FROM blacklist_events WHERE id IN", duplicateRows.map((row) => ({ id: row.id }))),
      matchRows("SELECT * FROM blacklist_events"),
    ]);
    const batchSizes: number[] = [];
    const originalBatch = db.batch.bind(db);
    db.batch = (async (statements: D1PreparedStatement[]) => {
      batchSizes.push(statements.length);
      if (statements.length > D1_BATCH_SIZE) {
        throw new Error(`simulated D1 batch limit exceeded: ${statements.length} statements > ${D1_BATCH_SIZE}`);
      }
      return originalBatch(statements);
    }) as D1Database["batch"];
    mockBalanceSync(0, 0, false);

    const result = await processFetchedBlacklistRows(postFetchOptions(db, duplicateRows));

    expect(result.insertedRows).toBe(0);
    expect(batchSizes).toEqual([D1_BATCH_SIZE, 1]);
    expect(syncCurrentBalanceCacheForRows).toHaveBeenCalledWith(
      db,
      config,
      duplicateRows,
      expect.objectContaining({
        assetPriceUsd: null,
      }),
    );
  });

  it("uses duplicate unblacklist rows when selecting repair latest state", async () => {
    const blacklistRow = makePendingBlacklistRow({
      id: "ethereum-0xduplicate-release-0",
      address: "0x0000000000000000000000000000000000000789",
      timestamp: 100,
    });
    const unblacklistRow = makePendingBlacklistRow({
      id: "ethereum-0xduplicate-release-1",
      event_type: "unblacklist",
      address: blacklistRow.address,
      timestamp: 200,
    });
    const db = mockD1([
      matchRows("SELECT id FROM blacklist_events WHERE id IN", [{ id: blacklistRow.id }, { id: unblacklistRow.id }]),
      matchRows("SELECT * FROM blacklist_events", [unblacklistRow as unknown as Record<string, unknown>]),
    ]);
    mockBalanceSync(0, 0, false);

    const result = await processFetchedBlacklistRows(postFetchOptions(db, [blacklistRow, unblacklistRow]));

    expect(result.insertedRows).toBe(0);
    expect(syncCurrentBalanceCacheForRows).toHaveBeenCalledWith(
      db,
      config,
      [blacklistRow, unblacklistRow],
      expect.objectContaining({
        latestRows: [unblacklistRow],
      }),
    );
  });

  it("passes same-batch blacklist rows to cache sync even when a later unblacklist is latest", async () => {
    const blacklistRow = makePendingBlacklistRow({
      id: "ethereum-0xtransient-0",
      address: "0x0000000000000000000000000000000000000456",
      timestamp: 20,
    });
    const unblacklistRow = makePendingBlacklistRow({
      id: "ethereum-0xtransient-1",
      event_type: "unblacklist",
      address: blacklistRow.address,
      timestamp: 21,
    });
    const db = mockD1([
      matchRows("SELECT id FROM blacklist_events WHERE id IN"),
    ]);
    vi.mocked(enrichRowBalances).mockResolvedValue({ attempted: 0, succeeded: 0, failed: 0 });
    vi.mocked(insertBlacklistRows).mockResolvedValue(2);
    mockBalanceSync(1, 0, false);

    const result = await processFetchedBlacklistRows(postFetchOptions(db, [blacklistRow, unblacklistRow]));

    expect(result.insertedRows).toBe(2);
    expect(syncCurrentBalanceCacheForRows).toHaveBeenCalledWith(
      db,
      config,
      [blacklistRow, unblacklistRow],
      expect.objectContaining({
        latestRows: [blacklistRow, unblacklistRow],
      }),
    );
  });

  it("stops mixed-row processing when insertion completes after cancellation", async () => {
    const controller = new AbortController();
    const fresh = makeBlacklistRow({ id: "fresh" }) as BlacklistRow;
    const duplicate = makeBlacklistRow({ id: "duplicate", address: "0xdef" }) as BlacklistRow;
    const db = mockD1([
      { match: "SELECT id FROM blacklist_events WHERE id IN", rows: [{ id: duplicate.id }] },
      { match: "SELECT * FROM blacklist_events", rows: [{ ...duplicate }] },
    ]);
    const batch = vi.spyOn(db, "batch");
    vi.mocked(enrichRowBalances).mockResolvedValue({ attempted: 0, succeeded: 0, failed: 0 });
    vi.mocked(insertBlacklistRows).mockImplementation(async () => {
      controller.abort(new Error("stop after insert"));
      return 1;
    });
    await expect(processFetchedBlacklistRows(postFetchOptions(db, [fresh, duplicate], {
      signal: controller.signal,
    }))).rejects.toThrow("stop after insert");
    expect(batch).not.toHaveBeenCalled();
    expect(syncCurrentBalanceCacheForRows).not.toHaveBeenCalled();
  });

  it("persists non-USD rows after scan deadline expiry", async () => {
    const db = mockD1([matchRows("SELECT id FROM blacklist_events WHERE id IN"), matchRows("supply_history"), matchRows("price_cache")]);
    vi.mocked(enrichRowBalances).mockResolvedValue({ attempted: 0, succeeded: 0, failed: 0 });
    vi.mocked(insertBlacklistRows).mockResolvedValue(1);
    mockBalanceSync(0, 0, false);
    const exp = Date.now() - 1;
    const res = await processFetchedBlacklistRows(postFetchOptions(db, [makePendingBlacklistRow({ id: "eurc-exp", stablecoin: "EURC", timestamp: 1_700_000_000 })], {
      config: { ...config, stablecoin: "EURC" }, runBudget: { ...makeRunBudget(), deadlineMs: exp, windowWaitLimitMs: exp },
    }));
    expect(res.insertedRows).toBe(1);
    expect(insertBlacklistRows).toHaveBeenCalledTimes(1);
  });

});
