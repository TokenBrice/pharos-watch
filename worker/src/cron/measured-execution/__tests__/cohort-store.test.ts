import { afterEach, describe, expect, it, vi } from "vitest";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { streamTargetCohortRows } from "../cohort-store";
import { loadPositiveEmptyPoolQuarantines } from "../persistence";
import { makeV3Target } from "./measured-execution.test-support";
import { databases, seedGeneration } from "./persistence.test-support";

afterEach(() => {
  vi.useRealTimers();
  databases.closeAll();
});

function timedCohorts(duration: unknown, elapsedMs: number) {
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
          const result = await db.prepare(sql).bind(...args).all();
          if (!sql.includes("CROSS JOIN")) return result;
          pageStarts.push(Date.now());
          await new Promise(resolve => setTimeout(resolve, elapsedMs));
          return { ...result, meta: duration === undefined ? undefined : { duration } };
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
    const { db, pageStarts } = timedCohorts(duration, elapsedMs);
    const onRow = vi.fn();
    const read = streamTargetCohortRows({ db, generationId: "targets", label: "pricing", pageSize: 8, onRow });
    await vi.runAllTimersAsync();
    await read;
    expect(onRow).toHaveBeenCalledTimes(9);
    expect(pageStarts).toEqual([0, elapsedMs + idleMs]);
    expect(Date.now()).toBe(2 * elapsedMs + idleMs);
  });

  it("also uses SQL time between quote pages while checking empty-pool quarantines", async () => {
    vi.useFakeTimers({ now: 0 });
    const { db, pageStarts, targetIds } = timedCohorts(2, 200);
    const read = loadPositiveEmptyPoolQuarantines(db, "active", targetIds);
    await vi.runAllTimersAsync();
    expect(await read).toEqual(new Map());
    expect(pageStarts).toEqual([0, 206]);
    expect(Date.now()).toBe(406);
  });
});
