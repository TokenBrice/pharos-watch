import { describe, expect, it } from "vitest";
import { baseState } from "@shared/test-utils/telegram-mini-app-state";
import type { CoinPatch } from "@shared/lib/telegram-mini-app-patch";
import { diffQueuedTarget, mergeCoalescibleTarget, planQueuedMutation, queueMutation, toDisplayQueuedOperation } from "./mutation-queue";

const coin = (patch: CoinPatch) => ({ kind: "set-coin" as const, stablecoinId: "usdc-circle", patch });
const allowed = { accountChanged: false, sameLaunch: true, authExpired: false, writesAllowed: true };

describe("Mini App mutation queue", () => {
  it("retains an explicit reset through off and on without mutating the previous target", () => {
    const off = mergeCoalescibleTarget(null, coin({ alertTypes: { depeg: false }, depegStepBps: 500 }));
    const on = mergeCoalescibleTarget(off, coin({ alertTypes: { depeg: true } }));
    expect(toDisplayQueuedOperation(off)).toEqual(coin({ alertTypes: { depeg: false } }));
    expect(diffQueuedTarget(on, baseState)).toEqual(coin({ alertTypes: { depeg: true }, depegStepBps: null }));
  });

  it("honors v10 aliases and explicit off while preserving untouched tuning", () => {
    const target = mergeCoalescibleTarget(null, coin({
      freeze: true, reserve: true, launch: true, alertTypes: { reserve: false, dews: true },
    }));
    expect(toDisplayQueuedOperation(target)).toEqual(coin({
      alertTypes: { dews: true, freeze: true, reserve: false, launch: true },
    }));
  });

  it("preserves waiter ownership and rejects cross-entity edits", () => {
    const lane = { phase: "inflight" as const, epoch: 3, operation: coin({ reserve: true }), waiters: [] };
    const waiter = () => undefined;
    const queued = queueMutation(lane, coin({ freeze: true }), waiter)!;
    expect(queueMutation(queued, { ...coin({ reserve: true }), stablecoinId: "other" }, waiter)).toBeNull();
    expect(queued.queuedWaiters).toEqual([waiter]);
    expect(lane).not.toHaveProperty("queued");
  });

  it("dispatches residuals only for the same authorized launch and account", () => {
    const target = mergeCoalescibleTarget(null, coin({ depegStepBps: 500 }));
    const plan = (guards: Partial<typeof allowed>) => planQueuedMutation(target, baseState, { ...allowed, ...guards });
    expect(plan({}).kind).toBe("dispatch");
    expect(plan({ accountChanged: true }).kind).toBe("account-changed");
    expect(plan({ sameLaunch: false }).kind).toBe("discard");
    expect(plan({ authExpired: true }).kind).toBe("stale-auth");
    expect(plan({ writesAllowed: false }).kind).toBe("discard");
  });
});
