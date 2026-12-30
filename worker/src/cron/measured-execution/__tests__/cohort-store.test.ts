import { afterEach, describe, expect, it, vi } from "vitest";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { fetchTargetCohortPartBatch, streamTargetCohortRows } from "../cohort-store";
import { loadPositiveEmptyPoolQuarantines } from "../persistence";
import { makeV3Target } from "./measured-execution.test-support";
import { databases, seedGeneration } from "./persistence.test-support";

afterEach(() => {
  vi.useRealTimers();
  databases.closeAll();
});

function timedCohorts(meta: unknown, elapsedMs: number, firstPageError?: string) {
  const { db, sqlite } = databases.open();
  // Both the target scan below and the quarantine reader fetch eight parts per page.
  const targets = Array.from({ length: 9 }, (_, i) => {
    const stablecoinId = "coin-" + i;
    return makeV3Target({ chain: "chain-" + i, stablecoinId, tokenIn: { ...makeV3Target().tokenIn, trackedAssetId: stablecoinId } });
  });
  seedGeneration(sqlite, {
    generationId: "quotes", targetGenerationId: "targets", publishedAt: 2_000,
    rows: targets.map(target => ({ target })),
  });
  const pageStarts: number[] = [];
  const timedDb = makeNoopD1({
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        all: async () => {
          if (!sql.includes("CROSS JOIN")) return db.prepare(sql).bind(...args).all();
          pageStarts.push(Date.now());
          if (pageStarts.length === 1 && firstPageError) throw new Error(firstPageError);
          const result = await db.prepare(sql).bind(...args).all();
          await new Promise(resolve => setTimeout(resolve, elapsedMs));
          return { ...result, meta };
        },
      }),
    }),
  });
  return { db: timedDb, pageStarts, targetIds: targets.map(target => target.targetId) };
}

describe("D1 cohort read pacing", () => {
  it.each([
    { duration: 2, elapsedMs: 200, idleMs: 6 },
    { duration: 0, elapsedMs: 200, idleMs: 0 },
    { duration: 800, elapsedMs: 1_000, idleMs: 2_400 },
    { duration: 4_000, elapsedMs: 4_200, idleMs: 10_000 },
    ...[undefined, -1, NaN, Infinity, "2"].map(duration => ({ duration, elapsedMs: 200, idleMs: 600 })),
  ])("waits $idleMs ms between target pages for duration $duration and $elapsedMs ms elapsed", async ({
    duration, elapsedMs, idleMs,
  }) => {
    vi.useFakeTimers({ now: 0 });
    const { db, pageStarts } = timedCohorts(duration === undefined ? undefined : { duration }, elapsedMs);
    const onRow = vi.fn();
    const read = streamTargetCohortRows({ db, generationId: "targets", label: "pricing", pageSize: 8, onRow });
    await vi.runAllTimersAsync();
    await read;
    expect(onRow).toHaveBeenCalledTimes(9);
    expect(pageStarts).toEqual([0, elapsedMs + idleMs]);
    expect(Date.now()).toBe(2 * elapsedMs + idleMs);
  });

  it.each([
    { sqlMs: 2, idleMs: 6 },
    { sqlMs: 0, idleMs: 0 },
    { sqlMs: -1, idleMs: 90 },
    { sqlMs: NaN, idleMs: 90 },
  ])("prefers valid SQL timing ($sqlMs ms) over legacy duration between quote pages", async ({ sqlMs, idleMs }) => {
    vi.useFakeTimers({ now: 0 });
    const { db, pageStarts, targetIds } = timedCohorts({ duration: 30, timings: { sql_duration_ms: sqlMs } }, 200);
    const read = loadPositiveEmptyPoolQuarantines(db, "active", targetIds);
    await vi.runAllTimersAsync();
    expect(await read).toEqual(new Map());
    expect(pageStarts).toEqual([0, 200 + idleMs]);
    expect(Date.now()).toBe(400 + idleMs);
  });

  it.each([
    { error: "D1 DB is overloaded", waitedOutWindow: false },
    { error: "Too many resources consumed within a 10 second window", waitedOutWindow: true },
  ])("paces the next target page by total elapsed time after $error", async ({ error, waitedOutWindow }) => {
    vi.useFakeTimers({ now: 0 });
    const { db, pageStarts } = timedCohorts({ duration: 5, timings: { sql_duration_ms: 5 } }, 50, error);
    const onRow = vi.fn();
    const read = streamTargetCohortRows({ db, generationId: "targets", label: "pricing", pageSize: 8, onRow });
    await vi.runAllTimersAsync();
    await read;
    expect(onRow).toHaveBeenCalledTimes(9);
    expect(pageStarts).toHaveLength(3);
    expect(pageStarts[1] >= 10_000).toBe(waitedOutWindow);
    const elapsedMs = pageStarts[1] + 50;
    expect(pageStarts[2] - elapsedMs).toBe(waitedOutWindow ? 10_000 : 3 * elapsedMs);
  });

  it("forwards retry wait details to the caller", async () => {
    vi.useFakeTimers({ now: 0 });
    const { db, pageStarts } = timedCohorts({ duration: 5 }, 50, "D1 DB is overloaded");
    const onRetryWait = vi.fn();
    const read = fetchTargetCohortPartBatch(db, [
      { generationId: "targets", stablecoinId: "coin-0", part: 0, payloadBytes: 1 },
    ], undefined, { onRetryWait });
    await vi.runAllTimersAsync();
    expect(await read).toHaveLength(1);
    expect(onRetryWait).toHaveBeenCalledExactlyOnceWith(pageStarts[1], {
      attempt: 1, waitedOutWindow: false, reason: "Error: D1 DB is overloaded",
    });
  });
});
