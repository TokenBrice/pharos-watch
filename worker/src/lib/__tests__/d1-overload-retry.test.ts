import { afterEach, describe, expect, it, vi } from "vitest";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import {
  createBudgetedD1Retry,
  D1_RESOURCE_WINDOW_MS,
  d1All,
  d1First,
} from "../d1-overload-retry";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("d1First and d1All", () => {
  it("retries transient D1 overload errors and supports bound and unbound queries", async () => {
    vi.useFakeTimers();
    const first = vi.fn()
      .mockRejectedValueOnce(new Error("D1 DB is overloaded"))
      .mockResolvedValueOnce({ cnt: 7 });
    const all = vi.fn()
      .mockRejectedValueOnce(new Error("D1 DB is overloaded"))
      .mockResolvedValueOnce({ results: [{ id: "a" }, { id: "b" }], success: true, meta: {} });
    const binds: unknown[][] = [];
    const db = makeNoopD1({
      prepare: () => ({
        first,
        all,
        bind: (...args: unknown[]) => {
          binds.push(args);
          return { first, all };
        },
      }),
    });

    const firstPending = d1First<{ cnt: number }>(db, "SELECT COUNT(*) AS cnt FROM t WHERE x = ?", ["v"]);
    await vi.runAllTimersAsync();
    await expect(firstPending).resolves.toEqual({ cnt: 7 });
    expect(first).toHaveBeenCalledTimes(2);
    expect(binds).toEqual([["v"], ["v"]]);

    const allPending = d1All<{ id: string }>(db, "SELECT id FROM t");
    await vi.runAllTimersAsync();
    await expect(allPending).resolves.toEqual([{ id: "a" }, { id: "b" }]);
    expect(all).toHaveBeenCalledTimes(2);
  });

  it("refuses reads immediately when the abort signal is already aborted", async () => {
    const prepare = vi.fn();
    const db = makeNoopD1({ prepare });
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await expect(d1First(db, "SELECT 1", [], { signal: controller.signal })).rejects.toThrow("cancelled");
    await expect(d1All(db, "SELECT 1", [], { signal: controller.signal })).rejects.toThrow("cancelled");
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("createBudgetedD1Retry", () => {
  it("enables resource-window waits until the budget elapses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const budget = createBudgetedD1Retry(25_000);
    expect(budget.options.waitOutResourceWindow).toBe(true);

    const err = new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
    const fn = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce("ok");
    const pending = budget.retry(fn);
    await vi.advanceTimersByTimeAsync(D1_RESOURCE_WINDOW_MS - 1);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(pending).resolves.toBe("ok");

    vi.advanceTimersByTime(25_000);
    expect(budget.options.waitOutResourceWindow).toBe(false);
  });

  it("refuses a 10s resource-window wait when remaining budget is shorter than one window while still allowing short backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const budget = createBudgetedD1Retry(1_000);
    const delays: number[] = [];
    const waitedFlags: boolean[] = [];
    budget.options.onRetryWait = (delayMs, info) => {
      delays.push(delayMs);
      waitedFlags.push(info.waitedOutWindow);
    };
    const err = new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
    const fn = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce("ok");

    const pending = budget.retry(fn);
    expect(budget.options.windowWaitLimitMs).toBe(1_001_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThan(0);
    expect(delays[0]).toBeLessThan(D1_RESOURCE_WINDOW_MS);
    expect(waitedFlags).toEqual([false]);
  });
});
