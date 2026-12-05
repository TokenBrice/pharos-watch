import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_FRESHNESS_HYGIENE_ROOTS, evaluateCadenceFreshnessAuthority, evaluateCronScheduleSync, parseWranglerCronTriggers, scanFreshnessClockSource } from "../ci/check-cron-schedule-sync";
import { compareBaselineRatchet } from "../lib/static-guard-baseline.mjs";

import { replaceWranglerCronTriggers, syncWranglerCronTriggers } from "../maintenance/generate-wrangler-cron-triggers";

describe("check-cron-schedule-sync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses configured wrangler triggers", () => {
    expect(
      parseWranglerCronTriggers(`
      [triggers]
      crons = [
        "*/15 * * * *",
        "2,7,12,17,22,27,32,37,42,47,52,57 * * * *",
      ]
    `),
    ).toEqual(["*/15 * * * *", "2,7,12,17,22,27,32,37,42,47,52,57 * * * *"]);
  });

  it("keeps budget-only entries valid without requiring runtime job definitions", () => {
    const report = evaluateCronScheduleSync({
      cronSchedules: {
        configuredSlot: "1 * * * *",
      },
      scheduledSlotPlans: {
        configuredSlot: {
          worker: "public",
          jobChains: [["runtime-job"]],
          budgetOnlyJobs: ["budget-only-sidecar"],
        },
      },
      cronJobDefinitions: [{ job: "runtime-job" }],
      cronConnectionBudgetEntries: [{ job: "runtime-job" }, { job: "budget-only-sidecar" }],
      wranglerCronTriggers: { public: ["1 * * * *"], heavy: [] },
    });

    expect(report.failed).toBe(false);
    expect(report.missingRuntimeJobs).toEqual([]);
    expect(report.unknownRuntimeJobs).toEqual([]);
    expect(report.missingBudgetJobs).toEqual([]);
    expect(report.unknownBudgetJobs).toEqual([]);
  });

  it("maps multiple physical triggers to one logical scheduled slot", () => {
    const report = evaluateCronScheduleSync({
      cronSchedules: {
        v9PublicationOffset: "22,52 * * * *",
      },
      cronTriggerSchedules: {
        v9PublicationOffset: ["22 * * * *", "52 * * * *"],
      },
      scheduledSlotPlans: {
        v9PublicationOffset: {
          worker: "heavy",
          schedule: "22,52 * * * *",
          triggerSchedules: ["22 * * * *", "52 * * * *"],
          jobChains: [["compute-safety-score-v9"]],
        },
      },
      cronJobDefinitions: [{ job: "compute-safety-score-v9" }],
      cronConnectionBudgetEntries: [{ job: "compute-safety-score-v9" }],
      wranglerCronTriggers: { public: [], heavy: ["22 * * * *", "52 * * * *"] },
    });

    expect(report.failed).toBe(false);
    expect(report.wranglerTriggerCount).toBe(2);
    expect(report.slotPlanTriggerCount).toBe(2);
    expect(report.scheduleKeyByExpression.get("22 * * * *")).toBe("v9PublicationOffset");
    expect(report.scheduleKeyByExpression.get("52 * * * *")).toBe("v9PublicationOffset");
  });

  it("requires consolidation before the reviewed physical trigger topology grows", () => {
    const report = evaluateCronScheduleSync({
      cronSchedules: {
        slotA: "1 * * * *",
        slotB: "2 * * * *",
      },
      cronJobDefinitions: [{ job: "job-a" }, { job: "job-b" }],
      cronConnectionBudgetEntries: [{ job: "job-a" }, { job: "job-b" }],
      growthPolicy: { maxPhysicalTriggersBeforeRebalance: 1 },
      scheduledSlotPlans: {
        slotA: { worker: "public", jobChains: [["job-a"]] },
        slotB: { worker: "heavy", jobChains: [["job-b"]] },
      },
      wranglerCronTriggers: { public: ["1 * * * *"], heavy: ["2 * * * *"] },
    });

    expect(report.physicalTriggerLimitExceeded).toBe(true);
    expect(report.failed).toBe(true);
  });

  it("generates only cron array contents, preserves deployed order and rejects hand edits", () => {
    const root = mkdtempSync(join(tmpdir(), "wrangler-crons-"));
    const configs = [["public", "wrangler.toml"], ["heavy", "wrangler.heavy.toml"]] as const;
    try {
      mkdirSync(join(root, "worker"));
      for (const [role, name] of configs) {
        const existing = readFileSync(`worker/${name}`, "utf8");
        expect(replaceWranglerCronTriggers(existing, role)).toBe(existing);
        const authored = `# before\n${existing}\n# after\n`;
        expect(replaceWranglerCronTriggers(authored, role)).toBe(authored);
        writeFileSync(join(root, "worker", name), existing);
      }
      syncWranglerCronTriggers(root, true);
      for (const [, name] of configs) {
        const path = join(root, "worker", name);
        const existing = readFileSync(path, "utf8");
        const mutations = [
          existing.replace(/^(  "[^"\n]+",)$/m, "$1 "),
          existing.replace(/^(  "[^"\n]+",)\n/m, ""),
          existing.replace(/^(  "[^"\n]+",)\n/m, "$1\n$1\n"),
          existing.replace(/^(  "[^"\n]+",)\n(  "[^"\n]+",)\n/m, "$2\n$1\n"),
          existing.replace(/^(  ")[^"\n]+/m, '$199 * * * *'),
        ];
        for (const changed of mutations) {
          expect(changed).not.toBe(existing);
          writeFileSync(path, changed);
          expect(() => syncWranglerCronTriggers(root, true)).toThrow("cron arrays are out of date");
          expect(readFileSync(path, "utf8")).toBe(changed);
          syncWranglerCronTriggers(root);
          expect(readFileSync(path, "utf8")).toBe(existing);
        }
      }
      for (const malformed of [
        "[vars]\ncrons = [\n]\n",
        "[triggers]\ncrons = [\n[vars]\nother = [\n]\n",
        "[triggers]\ncrons = []\n",
        "[triggers]\ncrons = [\n]\ncrons = [\n]\n",
        "[triggers]\ncrons = [\n]\n[triggers]\ncrons = [\n]\n",
      ]) expect(() => replaceWranglerCronTriggers(malformed, "public")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a duplicate raw Wrangler cron expression before set comparison", () => {
    const report = evaluateCronScheduleSync({
      cronSchedules: { slotA: "1 * * * *" },
      scheduledSlotPlans: { slotA: { worker: "public", jobChains: [["job-a"]] } },
      cronJobDefinitions: [{ job: "job-a" }],
      cronConnectionBudgetEntries: [{ job: "job-a" }],
      wranglerCronTriggers: { public: ["1 * * * *"], heavy: ["1 * * * *"] },
    });

    expect(report.duplicateWranglerSchedules).toEqual(["1 * * * *"]);
    expect(report.duplicateSlotPlanSchedules).toEqual([]);
    expect(report.failed).toBe(true);
  });

  it("rejects a duplicate raw slot trigger schedule before set comparison", () => {
    const report = evaluateCronScheduleSync({
      cronSchedules: { slotA: "1 * * * *" },
      cronTriggerSchedules: { slotA: ["1 * * * *"] },
      scheduledSlotPlans: {
        slotA: {
          worker: "public",
          triggerSchedules: ["1 * * * *", "1 * * * *"],
          jobChains: [["job-a"]],
        },
      },
      cronJobDefinitions: [{ job: "job-a" }],
      cronConnectionBudgetEntries: [{ job: "job-a" }],
      wranglerCronTriggers: { public: ["1 * * * *"], heavy: [] },
    });

    expect(report.duplicateSlotPlanSchedules).toEqual(["1 * * * *"]);
    expect(report.duplicateWranglerSchedules).toEqual([]);
    expect(report.onlyInSlotPlanSchedules).toEqual([]);
    expect(report.missingSlotPlanSchedules).toEqual([]);
    expect(report.failed).toBe(true);
  });

  it.each([
    ["missingPlanKeys", { cronSchedules: { slotA: "1 * * * *", missing: "1 * * * *" } }, "missing"],
    ["extraPlanKeys", { scheduledSlotPlans: {
      slotA: { worker: "public", jobChains: [["job-a"]] },
      extra: { worker: "public", jobChains: [] },
    } }, "extra"],
    ["missingRuntimeJobs", { cronJobDefinitions: [{ job: "job-a" }, { job: "missing" }] }, "missing"],
    ["unknownRuntimeJobs", { cronJobDefinitions: [] }, "job-a"],
    ["missingBudgetJobs", { cronConnectionBudgetEntries: [{ job: "job-a" }, { job: "missing" }] }, "missing"],
    ["unknownBudgetJobs", { cronConnectionBudgetEntries: [] }, "job-a"],
    ["missingWranglerSchedules", { wranglerCronTriggers: { public: [], heavy: [] } }, "1 * * * *"],
    ["extraWranglerSchedules", { wranglerCronTriggers: { public: ["1 * * * *", "9 * * * *"], heavy: [] } }, "9 * * * *"],
  ] as const)("fails independently for %s", (field, mutation, offender) => {
    const valid = {
      cronSchedules: { slotA: "1 * * * *" },
      scheduledSlotPlans: { slotA: { worker: "public" as const, jobChains: [["job-a"]] } },
      cronJobDefinitions: [{ job: "job-a" }],
      cronConnectionBudgetEntries: [{ job: "job-a" }],
      wranglerCronTriggers: { public: ["1 * * * *"], heavy: [] },
      growthPolicy: { maxPhysicalTriggersBeforeRebalance: 1 },
    };
    expect(evaluateCronScheduleSync(valid).failed).toBe(false);
    const report = evaluateCronScheduleSync({ ...valid, ...mutation });
    expect(report[field]).toEqual([offender]);
    expect(report.failed).toBe(true);
    for (const other of [
      "duplicateSlotPlanSchedules", "duplicateWranglerSchedules", "missingPlanKeys",
      "extraPlanKeys", "missingRuntimeJobs", "unknownRuntimeJobs", "missingBudgetJobs",
      "unknownBudgetJobs", "missingWranglerSchedules", "extraWranglerSchedules",
      "onlyInSlotPlanSchedules", "missingSlotPlanSchedules",
    ] as const) {
      if (other !== field) expect(report[other]).toEqual([]);
    }
  });

  it("rejects wrong-owner and substituted triggers", () => {
    const input = {
      cronSchedules: { slot: "1 * * * *" },
      scheduledSlotPlans: { slot: { worker: "public" as const, jobChains: [] } },
      cronJobDefinitions: [],
      cronConnectionBudgetEntries: [],
      wranglerCronTriggers: { public: [], heavy: ["1 * * * *"] },
    };
    expect(evaluateCronScheduleSync(input)).toMatchObject({ failed: true, misownedWranglerSchedules: ["heavy:1 * * * *"] });
    expect(evaluateCronScheduleSync({ ...input, wranglerCronTriggers: { public: ["9 * * * *"], heavy: [] } }))
      .toMatchObject({ failed: true, missingWranglerSchedules: ["1 * * * *"], extraWranglerSchedules: ["9 * * * *"] });
  });

  it("enforces G2 authority, hygiene, and ratchet", () => {
    const ev = evaluateCadenceFreshnessAuthority, sub = "consumer-admission-below-cadence", k = "g2-freshness-clock-hygiene", r = "adhoc-age-clamp";
    expect(ev().failed).toBe(false);
    expect(ev({ extraConsumerBudgets: [{ consumer: "t", producerJob: "sync-stablecoins", maxAgeSec: 300 }] }).violations[0]?.rule).toBe(sub);
    expect(ev({ sourceOverrides: { "worker/src/lib/safety-score-v9/supply-attribution-capture.ts": "export const x = 1;" } }).violations[0]?.rule).toBe(sub);
    expect(scanFreshnessClockSource("worker/src/cron/s.ts", `const a=Math.max(0,nowSec-r.updatedAt),b=Math.max(0,observedAt-prevObservedAt),c=Math.max(0,Date.now()-startedAtMs),e=API_FRESHNESS_MAX_AGE_SEC.stablecoins,f=API_FRESHNESS_MAX_AGE_SEC["mintBurnEvents"];\n// pharos-allow-freshness-clamp: telemetry\nconst d=Math.max(0,nowSec-q.createdAt),g=API_FRESHNESS_MAX_AGE_SEC.mintBurnEvents,i=API_FRESHNESS_MAX_AGE_SEC["mintBurnEvents"],h={"X-Data-Freshness":"stale"};`).map((v) => v.rule)).toEqual([r, "advisory-budget-as-admission", "advisory-budget-as-admission", "hardcoded-stale-header"]);
    expect(DEFAULT_FRESHNESS_HYGIENE_ROOTS).toContain("src");
    const g = { "g1-fail-open-reads": {}, [k]: { a: { [r]: 1 } }, "g3-sql-d1-safety": {} };
    expect(compareBaselineRatchet({ schemaVersion: 1, guards: g }, { schemaVersion: 1, guards: { ...g, [k]: { a: { [r]: 2 } } } })).toHaveLength(1);
    expect(compareBaselineRatchet({ schemaVersion: 1, guards: g }, { schemaVersion: 1, guards: { ...g, [k]: {} } })).toEqual([]);
  });
});
