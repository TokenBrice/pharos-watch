import { describe, expect, it } from "vitest";
import {
  CRON_CONNECTION_BUDGET_ENTRIES,
  CRON_GROWTH_HEADROOM_POLICY,
  CRON_INTERVALS,
  CRON_JOB_DEFINITIONS,
  CRON_SCHEDULE_DEFINITIONS,
  CRON_SCHEDULES,
  CRON_TRIGGER_SCHEDULES,
  REDEMPTION_BACKSTOP_RESOLVE_CONCURRENCY,
  SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC,
  SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC,
  getCronSlotStartedAtForSchedule,
  getCronSlotStartedAtForTrigger,
  isProvenSatisfiedNeutralSkipReason,
} from "../cron-jobs";
import { SCHEDULED_SLOT_DISPATCH_OFFSET_SEC, SCHEDULED_SLOT_PLANS } from "../scheduled-runner-registry";
import { isReserveConfigRecoverySlot, V9_EVIDENCE_PRODUCER_INTERVAL_SEC } from "../cron-cadences";

function isHourlyCpuTrigger(schedule: string): boolean {
  return /^(?:[0-5]?\d) \* \* \* \*$/.test(schedule);
}

const findJob = (job: string) => CRON_JOB_DEFINITIONS.find((definition) => definition.job === job);

describe("cron job schedule metadata", () => {
  it("projects each job once with all its slots and a primary schedule", () => {
    const plans = Object.values(SCHEDULED_SLOT_PLANS);
    const jobs = CRON_JOB_DEFINITIONS.map(({ job }) => job);
    expect(new Set(jobs).size).toBe(jobs.length);
    for (const { job, slots, scheduleKey, schedule, triggerMode, connectionGroup } of CRON_JOB_DEFINITIONS) {
      const scheduled = plans.filter((plan) => plan.jobChains.flat().includes(job));
      expect([...slots].sort(), job).toEqual(scheduled.map((plan) => plan.scheduleKey).sort());
      expect(scheduleKey, job).toBe(slots[0]);
      expect(schedule, job).toBe(CRON_SCHEDULES[slots[0]]);
      const shared = scheduled.some((plan) => plan.jobChains.flat().some((other) => other !== job));
      expect(triggerMode, job).toBe(shared ? "shared" : "isolated");
      const entries = CRON_CONNECTION_BUDGET_ENTRIES.filter((entry) => entry.job === job);
      expect(entries.map((entry) => entry.scheduleKey), job).toEqual(slots);
      expect(entries[0]?.connectionGroup, job).toBe(connectionGroup);
    }
  });

  it.each([
    ["daily-digest", "daily0805Utc"],
    ["sync-yield-supplemental", "fourHourlyYieldSupplemental"],
    ["sync-cl-exit-depth", "halfHourlyMeasuredExecution"],
  ])("counts secondary shared slots for %s without moving its primary cadence", (job, scheduleKey) => {
    expect(findJob(job)).toMatchObject({ scheduleKey, triggerMode: "shared" });
  });

  it("assigns one schedule-specific group to each serial chain and a separate group to side work", () => {
    for (const plan of Object.values(SCHEDULED_SLOT_PLANS)) {
      const entries = CRON_CONNECTION_BUDGET_ENTRIES.filter((entry) => entry.scheduleKey === plan.scheduleKey);
      const expected = plan.jobChains.flatMap((chain, index) =>
        chain.map((job) => [job, `${plan.scheduleKey}:chain-${index + 1}`]));
      for (const job of plan.budgetOnlyJobs ?? []) expected.push([job, `${plan.scheduleKey}:budget-only`]);
      expect(entries.map(({ job, connectionGroup }) => [job, connectionGroup]).sort(), plan.scheduleKey)
        .toEqual(expected.sort());
    }
  });

  it("resolves only the artifact-proven supplemental catch-up identity", () => {
    expect(isProvenSatisfiedNeutralSkipReason("supplemental-catch-up-not-due")).toBe(true);
    expect(isProvenSatisfiedNeutralSkipReason("supplemental-catch-up-marker-not-due")).toBe(false);
  });

  it("does not treat an already accepted V9 capture as proof of the current period's output", () => {
    expect(isProvenSatisfiedNeutralSkipReason("v9-capture-already-accepted")).toBe(false);
  });

  it("excludes the retired Workflow observer from the registered cohort", () => {
    expect(CRON_JOB_DEFINITIONS.some((definition) => definition.job === "compute-safety-score-v9-workflow")).toBe(false);
    expect(CRON_INTERVALS).not.toHaveProperty("compute-safety-score-v9-workflow");
  });
  it("reserves a three-connection redemption backstop pool", () => {
    expect(REDEMPTION_BACKSTOP_RESOLVE_CONCURRENCY).toBe(3);
  });

  it("retains the durable reserve identity on five-minute polls that are all config opportunities", () => {
    expect(findJob("reserve-recovery")).toMatchObject({
      intervalSec: 300, group: "five-minute", scheduleKey: "fiveMinuteReserveRecovery",
    });
    expect(V9_EVIDENCE_PRODUCER_INTERVAL_SEC["sync-live-reserves"]).toBe(14400);
    expect(Array.from({ length: 60 }, (_, minute) => minute)
      .filter((minute) => isReserveConfigRecoverySlot(minute * 60)))
      .toEqual([1, 6, 11, 16, 21, 26, 31, 36, 41, 46, 51, 56]);
    expect(isReserveConfigRecoverySlot(Number.NaN)).toBe(false);
    expect(isReserveConfigRecoverySlot(61)).toBe(false);
    expect(getCronSlotStartedAtForSchedule("fiveMinuteReserveRecovery", Date.parse("2026-10-19T04:22:44Z")))
      .toBe(Date.parse("2026-10-19T04:21:00Z") / 1000);
  });

  it.each([
    ["status-self-check", 2], ["price-corroboration", 4], ["sync-dex-discovery", 2],
    ["sync-dex-liquidity-stage", 4], ["sync-dex-liquidity", 4],
    ["sync-mint-burn", 3], ["sync-mint-burn-extended", 3],
  ] as const)("declares the real connection peak for %s", (job, maxConnections) => {
    expect(CRON_CONNECTION_BUDGET_ENTRIES.find((definition) => definition.job === job)).toMatchObject({ maxConnections });
    if (job !== "price-corroboration") expect(findJob(job)).toMatchObject({ maxConnections });
  });
  it("reserves one project-tape service-binding connection without adding a trigger", () => {
    expect(CRON_CONNECTION_BUDGET_ENTRIES.find((definition) => definition.job === "project-tape")).toMatchObject({
      scheduleKey: "dewsPsiOffset", maxConnections: 1, connectionGroup: "dewsPsiOffset:chain-1",
    });
    expect(CRON_GROWTH_HEADROOM_POLICY.maxFetchCapableEntriesBeforeRebalance).toBe(35);
    expect(CRON_GROWTH_HEADROOM_POLICY.maxPhysicalTriggersBeforeRebalance).toBe(43);
    expect(CRON_GROWTH_HEADROOM_POLICY.maxHeadroomFullTriggersBeforeRebalance).toBe(2);
  });


  it("requires an explicit CPU placement policy on every logical schedule", () => {
    expect(Object.keys(CRON_SCHEDULE_DEFINITIONS)).toEqual(Object.keys(CRON_SCHEDULES));
    for (const [scheduleKey, definition] of Object.entries(CRON_SCHEDULE_DEFINITIONS)) {
      expect(
        ["hourly-physical-required", "sub-hourly-allowed"],
        scheduleKey,
      ).toContain(definition.cpuPlacement);
    }
  });


  // Cloudflare caps Cron expressions with an interval below one hour at 30
  // seconds of CPU time, and 15 minutes at hourly or longer. These lanes carry
  // CPU-heavy legs (full DefiLlama parse plus price enrichment, V9 capture, DDR,
  // the one-shot V9 publication compiler, status serialization, and mint/burn),
  // so each is deployed as single-minute hourly
  // expressions to earn the hourly class. A regression back to one comma
  // expression silently re-enters the 30-second class and gets the isolate
  // killed mid-chain, which starves the chain tail.
  it("keeps CPU-heavy sub-hourly lanes on hourly physical triggers", () => {
    for (const [scheduleKey, definition] of Object.entries(CRON_SCHEDULE_DEFINITIONS)) {
      if (definition.cpuPlacement !== "hourly-physical-required") continue;
      const key = scheduleKey as keyof typeof CRON_SCHEDULE_DEFINITIONS;
      expect(CRON_TRIGGER_SCHEDULES[key].length, scheduleKey).toBeGreaterThan(0);

      for (const triggerSchedule of CRON_TRIGGER_SCHEDULES[key]) {
        expect(isHourlyCpuTrigger(triggerSchedule), `${scheduleKey}: ${triggerSchedule}`).toBe(true);
      }
    }

    // The logical cadence, and therefore slot identity and status freshness,
    // must not move when the physical topology changes.
    for (const [minute, logicalMinute] of [["20", "15"], ["50", "45"]] as const) {
      expect(getCronSlotStartedAtForSchedule(
        "halfHourlyMeasuredExecutionSupplemental", Date.parse(`2026-10-08T19:${minute}:03Z`),
      )).toBe(Date.parse(`2026-10-08T19:${logicalMinute}:00Z`) / 1000);
    }

    // Every physical alias must normalize to the logical slot it fired in.
    for (const [key, minute, second] of [
      ["quarterHourly", "45", "03"],
      ["v9SupplyAttributionOffset", "53", "04"],
      ["depegResolverOffset", "58", "04"],
      ["v9PublicationOffset", "22", "04"],
      ["statusSelfCheckOffset", "24", "07"],
      ["dewsPsiOffset", "26", "30"],
      ["dewsPsiOffset", "56", "05"],
    ] as const) {
      expect(getCronSlotStartedAtForSchedule(key, Date.parse(`2026-08-21T19:${minute}:${second}Z`)))
        .toBe(Date.parse(`2026-08-21T19:${minute}:00Z`) / 1000);
    }

    // The :52 V9 second chance claims its own slot; :22 keeps the logical one.
    expect(CRON_TRIGGER_SCHEDULES.v9PublicationOffset).toEqual(["22 * * * *", "52 * * * *"]);
    expect(getCronSlotStartedAtForTrigger("v9PublicationOffset", "22 * * * *", Date.parse("2026-10-23T16:22:04Z")))
      .toBe(Date.parse("2026-10-23T16:22:00Z") / 1000);
    expect(getCronSlotStartedAtForTrigger("v9PublicationOffset", "52 * * * *", Date.parse("2026-10-23T16:52:04Z")))
      .toBe(Date.parse("2026-10-23T16:52:00Z") / 1000);
    expect(getCronSlotStartedAtForSchedule("v9PublicationOffset", Date.parse("2026-10-23T16:52:04Z")))
      .toBe(Date.parse("2026-10-23T16:22:00Z") / 1000);
    expect(SCHEDULED_SLOT_DISPATCH_OFFSET_SEC.v9PublicationOffset).toBe(0);

  });

  it.each(["2026-09", "2027-01", "2027-02", "2027-03", "2028-02", "2028-03"])(
    "normalizes the monthly audit to UTC month %s",
    (month) => {
      expect(getCronSlotStartedAtForSchedule("monthlyYieldAudit", Date.parse(`${month}-01T06:00:03Z`)))
        .toBe(Date.parse(`${month}-01T06:00:00Z`) / 1000);
    },
  );

  it("preserves the leap-day interval between monthly slots", () => {
    const slot = (month: string) =>
      getCronSlotStartedAtForSchedule("monthlyYieldAudit", Date.parse(`${month}-01T06:00:03Z`));
    expect(slot("2028-03") - slot("2028-02")).toBe(29 * 86400);
  });

  // Packets must precede the scoring clock and retain the 45-minute consumer
  // freshness window. The grid supplies older :08/:38 packets to :22/:52;
  // missing or temporally incompatible packets can instead be bounded pending
  // provenance under an exact prepare-owned :23/:53 request, never future data.
  //
  // The capture must also stay inside the 45-minute consumer acceptance window,
  // or the publication rejects it as generation-stale and xaut-tether falls to
  // the 55 control-unverified ceiling (safetyScoreV9ChainRows returns no rows
  // for XAUT without a packet).
  // The generation cache is a single row, so each capture overwrites the last and
  // the publication only ever sees the MOST RECENT capture. It is that capture,
  // not the best-fitting one, that must satisfy both admission rules.
  it("keeps the last V9 capture before each publication admissible", () => {
    const minutesOf = (schedule: string): number[] =>
      schedule.split(" ")[0]!.split(",").map(Number);

    // SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_CONSUMER_ACCEPTANCE_WINDOW_SEC.
    const CONSUMER_ACCEPTANCE_WINDOW_MINUTES = 45;

    const prepareMinutes = minutesOf(CRON_SCHEDULES.halfHourlyChartsOffset);
    const captureMinutes = minutesOf(CRON_SCHEDULES.v9SupplyAttributionOffset);

    for (const publishMinute of minutesOf(CRON_SCHEDULES.v9PublicationOffset)) {
      const prepareMinute = Math.max(
        ...prepareMinutes.filter((minute) => minute < publishMinute),
      );
      // Lag back from the publication, wrapping the hour so a capture in the
      // previous half hour is still reachable.
      const lagOf = (minute: number) =>
        minute < publishMinute ? publishMinute - minute : publishMinute - minute + 60;
      const lastCaptureLag = Math.min(...captureMinutes.map(lagOf));
      const prepareLag = publishMinute - prepareMinute;

      // captureClockSec <= fixedInput.clockSec: the last capture must be at or
      // before the prepare slot, i.e. at least as far back from the publication.
      expect(
        lastCaptureLag,
        `the last V9 capture before publication :${publishMinute} lands after prepare :${prepareMinute}, so it is rejected as capture-clock-after-consumer and the publication cadence-defers forever`,
      ).toBeGreaterThanOrEqual(prepareLag);

      expect(
        lastCaptureLag,
        `the last V9 capture before publication :${publishMinute} is older than the ${CONSUMER_ACCEPTANCE_WINDOW_MINUTES}min consumer window`,
      ).toBeLessThanOrEqual(CONSUMER_ACCEPTANCE_WINDOW_MINUTES);
    }
  });

  it("captures V9 supply attribution before its dedicated publication trigger", () => {
    expect(findJob("sync-v9-supply-attribution")).toMatchObject({
      scheduleKey: "v9SupplyAttributionOffset",
      intervalSec: SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC,
      triggerMode: "isolated",
      connectionGroup: "v9SupplyAttributionOffset:chain-1",
    });
    expect(findJob("compute-depeg-resolver")).toMatchObject({
      scheduleKey: "depegResolverOffset",
      intervalSec: 15 * 60,
      triggerMode: "isolated",
      connectionGroup: "depegResolverOffset:chain-1",
    });
    expect(findJob("compute-safety-score-v9")).toMatchObject({
      scheduleKey: "v9PublicationOffset",
      intervalSec: SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC,
      triggerMode: "isolated",
      connectionGroup: "v9PublicationOffset:chain-1",
    });
    expect(CRON_JOB_DEFINITIONS.filter((definition) => definition.scheduleKey === "quarterHourly")
      .map((definition) => definition.job)).not.toContain("sync-v9-supply-attribution");
  });

  it.each(["* * * * *", "*/5 * * * *", "0,30 * * * *", "0-30 * * * *", "60 * * * *", "5 */2 * * *"])(
    "rejects non-hourly CPU trigger %s",
    (trigger) => expect(isHourlyCpuTrigger(trigger)).toBe(false),
  );

  it.each(["0 * * * *", "59 * * * *"])("accepts hourly CPU trigger %s", (trigger) => {
    expect(isHourlyCpuTrigger(trigger)).toBe(true);
  });

  it("starts yield publication only after the active V9 identity has settled", () => {
    const minuteOf = (schedule: string): number => Number(schedule.split(" ")[0]);
    const minutesOf = (schedule: string): number[] =>
      schedule.split(" ")[0]!.split(",").map(Number);
    const yieldMinute = minuteOf(CRON_SCHEDULES.hourlyYieldSync);
    const v9Minutes = minutesOf(CRON_SCHEDULES.v9PublicationOffset);
    const previousV9Minute = Math.max(...v9Minutes.filter((minute) => minute < yieldMinute));
    const nextV9Minute = Math.min(...v9Minutes.map((minute) =>
      minute > yieldMinute ? minute : minute + 60
    ));

    // Recent production V9 publications took at most 56s. Keep two additional
    // full minutes for scheduler/visibility skew before loading yield inputs.
    expect(yieldMinute - previousV9Minute).toBeGreaterThanOrEqual(3);

    // A deliberately conservative ten-minute yield budget must finish well
    // before the next V9 writer can rotate the active safety identity.
    expect(nextV9Minute - yieldMinute).toBeGreaterThan(10);
    expect(CRON_SCHEDULES.hourlyYieldSync).toBe("55 */2 * * *");
    expect(CRON_TRIGGER_SCHEDULES.hourlyYieldSync).toEqual(["55 */2 * * *"]);
    expect(minuteOf(CRON_SCHEDULES.fourHourlyYieldSupplemental)).not.toBe(yieldMinute);
  });
});
