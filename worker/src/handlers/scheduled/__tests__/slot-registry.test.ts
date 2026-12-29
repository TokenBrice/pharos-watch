import { afterEach, describe, expect, it, vi } from "vitest";
import { CRON_SCHEDULE_DEFINITIONS, getCronSlotStartedAtForSchedule, type CronScheduleKey } from "@shared/lib/cron-jobs";
import { SCHEDULED_SLOT_DISPATCH_OFFSET_SEC, SCHEDULED_SLOT_PLANS } from "@shared/lib/scheduled-runner-registry";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { ScheduledRuntimeContext } from "../context";
import type { ScheduledSlotSummary } from "../slot-summary";
import { PUBLIC_SLOT_RUNNER_LOADERS } from "../public-runners";
import { HEAVY_SLOT_RUNNER_LOADERS } from "../heavy-runners";
import { makeScheduledRuntime } from "../../../test-helpers/scheduled-runtime.test-support";

/**
 * Dispatch contract for every slot in the registry: a slot leases the jobs its
 * plan declares, in the order each chain declares them, and reports each one.
 * The recorder never invokes a job body — each job's behaviour belongs to its
 * own cron suite, and mocking 23 module graphs to re-assert the plan is what
 * made this directory 29 near-identical files.
 */

/** `sync-stablecoins` publishes this capability; the quarter-hourly slot skips its cache-dependent members without it. */
const CAPABLE_RESULT_METADATA = JSON.stringify({
  downstreamSafe: true,
  capabilities: { stablecoinsCache: true, depegPipeline: true },
});

/**
 * Slots whose member set is decided from stored state this recorder does not
 * seed. Their gating is owned by the named suite; here they still may not
 * lease a job their plan does not declare.
 */
const RUN_TIME_GATED_SLOTS: Partial<Record<CronScheduleKey, string>> = {
  fiveMinuteTelegramAlerts: "dispatch lanes gate on circuit state and stored pending work (five-minute-telegram.test.ts)",
  digestTriggerPoll: "digest jobs run only for trigger requests stored by an earlier slot (digest-trigger-poll.test.ts)",
  fourHourlyReserveSync: "children resume only once the reserve queue checkpoint is exhausted (four-hourly-reserves.test.ts)",
};

const fixtures = createLatestSchemaFixtureTracker();

async function runSlot(scheduleKey: CronScheduleKey): Promise<{
  leased: string[];
  summary: ScheduledSlotSummary | undefined;
}> {
  const plan = SCHEDULED_SLOT_PLANS[scheduleKey];
  const leased: string[] = [];
  const fixture = fixtures.open();
  const runtime = makeScheduledRuntime({
    db: fixture.db,
    scheduleKey,
    cron: plan.triggerSchedules[0],
    invocationId: "registry-invocation",
    // RS-02 admits daily snapshots before leasing. This empty fixture must
    // represent a due catch-up, not the runtime helper's pre-08:00 default,
    // so the full registry-chain assertion still exercises every member.
    ...(scheduleKey === "quarterHourly" ? {
      slotStartedAt: Date.UTC(2025, 0, 1, 9) / 1000,
      scheduledTimeMs: Date.UTC(2025, 0, 1, 9),
    } : {}),
    jobAttemptNo: 1,
    runLeasedCron: vi.fn(async (job: string) => {
      leased.push(job);
      return { status: "ok" as const, itemCount: 1, metadata: CAPABLE_RESULT_METADATA };
    }) as ScheduledRuntimeContext["runLeasedCron"],
  });
  // Gated members write real preflight terminals, which require the same
  // running execution fence that production supplies before dispatch.
  runtime.executionFence = {
    scheduleKey,
    slotStartedAt: runtime.slotStartedAt,
    invocationId: runtime.invocationId!,
    owner: "registry-owner",
    generation: 1,
    workerRole: plan.worker,
  };
  fixture.sqlite.prepare(`INSERT INTO cron_slot_executions (slot_key, slot_started_at, state, execution_owner,
    execution_generation, invocation_id, started_at, updated_at, child_marker_version)
    VALUES (?, ?, 'running', ?, ?, ?, ?, ?, 1)`)
    .run(scheduleKey, runtime.slotStartedAt, runtime.executionFence.owner, runtime.executionFence.generation,
      runtime.executionFence.invocationId, runtime.slotStartedAt, runtime.slotStartedAt);
  const loaders = { ...PUBLIC_SLOT_RUNNER_LOADERS, ...HEAVY_SLOT_RUNNER_LOADERS };
  const runner = await loaders[plan.scheduleKey]();
  const summary = (await runner(runtime)) ?? undefined;
  return { leased, summary };
}

describe("scheduled slot registry", () => {
  afterEach(() => {
    fixtures.closeAll();
  });

  it.each(Object.keys(SCHEDULED_SLOT_PLANS) as CronScheduleKey[])(
    "%s leases the jobs its registry plan declares, in chain order",
    // Each row imports a slot runner's real module graph.
    { timeout: 60_000 },
    async (scheduleKey) => {
      const plan = SCHEDULED_SLOT_PLANS[scheduleKey];
      const { leased, summary } = await runSlot(scheduleKey);
      const gatedReason = RUN_TIME_GATED_SLOTS[scheduleKey];

      for (const chain of plan.jobChains) {
        const expected = gatedReason ? chain.filter((job) => leased.includes(job)) : chain;
        expect(
          leased.filter((job) => chain.includes(job)),
          gatedReason ?? `${scheduleKey} must lease its chain in order`,
        ).toEqual(expected);
      }

      const planned = plan.jobChains.flat();
      expect(leased.filter((job) => !planned.includes(job))).toEqual([]);
      expect(summary?.jobs.map((job) => job.job)).toEqual(expect.arrayContaining(leased));
      const plannedOutcomes = (summary?.jobs ?? []).filter((job) => planned.includes(job.job));
      expect(plannedOutcomes.filter((job) => job.outcome === "error")).toEqual([]);
    },
  );

  it.each([
    ["sixHourlyBlacklist", "sync-blacklist"],
    ["twoHourlyDexDiscovery", "sync-dex-discovery"],
  ] as const)("propagates lease failures with original error cause for %s (%s)", async (scheduleKey, jobName) => {
    const loader = PUBLIC_SLOT_RUNNER_LOADERS[scheduleKey];
    const runner = await loader();
    const boom = new Error(`${jobName} lease explosion`);
    const { db } = fixtures.open();
    const runtime = {
      scheduleKey,
      db,
      env: {},
      chainRpcs: new Map(),
      runLeasedCron: async () => {
        throw boom;
      },
    } as unknown as Parameters<typeof runner>[0];
    await expect(runner(runtime)).rejects.toBe(boom);
  });
});

describe("planned dispatch offsets", () => {
  it("derives the delayed physical triggers from the registry instead of treating them as late", () => {
    expect(SCHEDULED_SLOT_DISPATCH_OFFSET_SEC.halfHourlyMeasuredExecution).toBe(300);
    expect(SCHEDULED_SLOT_DISPATCH_OFFSET_SEC.halfHourlyMeasuredExecutionSupplemental).toBe(300);
    expect(SCHEDULED_SLOT_DISPATCH_OFFSET_SEC.daily0300Utc).toBe(180);
    expect(SCHEDULED_SLOT_DISPATCH_OFFSET_SEC.statusSelfCheckOffset).toBe(0);
  });

  it.each(Object.keys(SCHEDULED_SLOT_PLANS) as CronScheduleKey[])("keeps %s dispatch inside its own logical slot", (key) => {
    const offsetSec = SCHEDULED_SLOT_DISPATCH_OFFSET_SEC[key];
    const slotSec = getCronSlotStartedAtForSchedule(key, Date.UTC(2026, 9, 23, 12));
    expect(offsetSec).toBeGreaterThanOrEqual(0);
    expect(offsetSec).toBeLessThan(CRON_SCHEDULE_DEFINITIONS[key].intervalSec);
    expect(getCronSlotStartedAtForSchedule(key, (slotSec + offsetSec) * 1000)).toBe(slotSec);
  });
});
