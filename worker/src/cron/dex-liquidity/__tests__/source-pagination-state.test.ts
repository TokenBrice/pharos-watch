import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as structuredLog from "../../../lib/structured-log";

import {
  readDexSourcePaginationState,
  writeDexSourcePaginationState,
} from "../source-pagination-state";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";

const fixtures = createLatestSchemaFixtureTracker();
beforeEach(() => {
  vi.spyOn(structuredLog, "logWorkerEvent").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.closeAll();
});

describe("DEX source pagination state", () => {
  it("fences stale same-second acknowledgements and permits idempotent data-first replay", async () => {
    const { db } = fixtures.open();
    const expectedRevision = (await readDexSourcePaginationState(db, "orca:solana")).revision!;
    const first = {
      db, sourceKey: "orca:solana", cursor: "page9", cycleStartedAt: 100, nowSec: 100,
      completed: false, pagesFetched: 4, expectedRevision, generation: "attempt-a",
    };
    await expect(writeDexSourcePaginationState(first)).resolves.toEqual({ written: true, errorClass: null });
    // An ambiguous response after the data/cursor commit can replay the same attempt.
    await expect(writeDexSourcePaginationState(first)).resolves.toEqual({ written: true, errorClass: null });
    const nextRevision = (await readDexSourcePaginationState(db, "orca:solana")).revision!;
    await writeDexSourcePaginationState({
      ...first, expectedRevision: nextRevision, generation: "attempt-b", cursor: "page12",
    });
    await expect(writeDexSourcePaginationState(first)).resolves.toEqual({ written: false, errorClass: "write-failed" });
    await expect(readDexSourcePaginationState(db, "orca:solana")).resolves.toMatchObject({ cursor: "page12" });
  });
  it("round-trips opaque cursors and bounds persisted diagnostics", async () => {
    const { db, sqlite } = fixtures.open();
    const sourceKey = "orca:solana";
    await writeDexSourcePaginationState({
      db, sourceKey, cursor: "opaque-tail", cycleStartedAt: 90, nowSec: 100,
      completed: false, pagesFetched: 4,
    });
    await expect(readDexSourcePaginationState(db, sourceKey)).resolves.toMatchObject({
      cursor: "opaque-tail", cycleStartedAt: 90, updatedAt: 100, completedAt: null, pagesFetched: 4,
    });
    await expect(writeDexSourcePaginationState({
      db, sourceKey, cursor: "next-tail", cycleStartedAt: 95, nowSec: 110,
      completed: true, pagesFetched: 7,
      diagnostics: ["x".repeat(250), ...Array.from({ length: 19 }, (_, index) => `failure-${index}`)],
    })).resolves.toEqual({ written: true, errorClass: null });
    await expect(readDexSourcePaginationState(db, sourceKey)).resolves.toMatchObject({
      cursor: "next-tail", cycleStartedAt: 95, updatedAt: 110, completedAt: 110, pagesFetched: 7,
    });
    const rows = sqlite.prepare("SELECT source_key, diagnostics_json FROM dex_source_pagination_state").all();
    expect(rows).toEqual([{
      source_key: sourceKey,
      diagnostics_json: JSON.stringify(["x".repeat(240), ...Array.from({ length: 11 }, (_, index) => `failure-${index}`)]),
    }]);
  });

  it("returns a bounded write failure and lets the same cursor retry", async () => {
    const { db, sqlite } = fixtures.open();
    const read = () => readDexSourcePaginationState(db, "orca:solana");
    const write = (cursor = "retryable-tail", nowSec = 110) => writeDexSourcePaginationState({
      db, sourceKey: "orca:solana", cursor, cycleStartedAt: 90,
      nowSec, completed: false, pagesFetched: 4,
    });
    await write("previous", 100);
    const previous = await read();
    sqlite.exec(`CREATE TRIGGER fail BEFORE INSERT ON dex_source_pagination_state
      BEGIN SELECT RAISE(FAIL, 'D1 write unavailable'); END`);
    await expect(write()).resolves.toEqual({ written: false, errorClass: "write-failed" });
    await expect(read()).resolves.toEqual(previous);
    sqlite.exec("DROP TRIGGER fail");
    await expect(write()).resolves.toEqual({ written: true, errorClass: null });
    await expect(read()).resolves.toMatchObject({
      cursor: "retryable-tail", cycleStartedAt: 90, updatedAt: 110, completedAt: null, pagesFetched: 4,
    });
  });

  it("retries a transient D1 overload on the cursor write before reporting the bounded failure", async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long."))
      .mockResolvedValueOnce({ success: true, meta: { changes: 1 } });
    const bind = vi.fn((..._values: unknown[]) => ({ run }));
    const db = makeNoopD1({ prepare: vi.fn(() => ({ bind })) });

    await expect(writeDexSourcePaginationState({
      db, sourceKey: "measured-execution:quote-admission", cursor: "opaque-tail",
      cycleStartedAt: 90, nowSec: 110, completed: false, pagesFetched: 4, job: "sync-cl-exit-depth",
    })).resolves.toEqual({ written: true, errorClass: null });

    expect(run).toHaveBeenCalledTimes(2);
  });

  it("retries a transient D1 overload on reads instead of silently restarting cursor rotation", async () => {
    const opened = fixtures.open();
    await writeDexSourcePaginationState({
      db: opened.db, sourceKey: "measured-execution:quote-admission", cursor: "opaque-tail",
      cycleStartedAt: 90, nowSec: 100, completed: false, pagesFetched: 4, job: "sync-cl-exit-depth",
    });
    let overloaded = false;
    const db = {
      ...opened.db,
      prepare(sql: string) {
        if (!overloaded && sql.includes("FROM dex_source_pagination_state")) {
          overloaded = true;
          throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
        }
        return opened.db.prepare(sql);
      },
    } as typeof opened.db;

    await expect(readDexSourcePaginationState(db, "measured-execution:quote-admission", "sync-cl-exit-depth"))
      .resolves.toMatchObject({ cursor: "opaque-tail", pagesFetched: 4 });
    expect(overloaded).toBe(true);
  });

  it("reports a missing mandatory table as a degrading write failure", async () => {
    const run = vi.fn(async () => {
      throw new Error("D1_ERROR: no such table: dex_source_pagination_state");
    });
    const db = makeNoopD1({
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ run })) })),
    });

    await expect(writeDexSourcePaginationState({
      db,
      sourceKey: "pancakeswap-v3:bsc",
      cursor: "500",
      cycleStartedAt: 90,
      nowSec: 110,
      completed: false,
      pagesFetched: 3,
    })).resolves.toEqual({ written: false, errorClass: "write-failed" });
  });

  it("surfaces a missing mandatory table on reads", async () => {
    const first = vi.fn(async () => {
      throw new Error("D1_ERROR: no such table: dex_source_pagination_state");
    });
    const db = makeNoopD1({
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })),
    });

    await expect(
      readDexSourcePaginationState(db, "orca:solana"),
    ).rejects.toThrow("no such table: dex_source_pagination_state");
  });

  it("marks optional no-database usage without throwing", async () => {
    await expect(writeDexSourcePaginationState({
      sourceKey: "orca:solana",
      cursor: "tail",
      cycleStartedAt: 90,
      nowSec: 110,
      completed: false,
      pagesFetched: 4,
    })).resolves.toEqual({ written: false, errorClass: "not-configured" });
  });
});
