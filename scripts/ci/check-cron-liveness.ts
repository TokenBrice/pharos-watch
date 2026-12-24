import { readFileSync } from "node:fs";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { CRON_SLOT_EXECUTIONS_RETENTION_SEC } from "@shared/lib/retention-policy";
import { SCHEDULED_SLOT_PLANS } from "@shared/lib/scheduled-runner-registry";
import {
  getScheduledLaneLivenessThresholds,
  STATUS_HEAVY_SCHEDULER_LIVENESS_THRESHOLDS,
  STATUS_SCHEDULER_LIVENESS_THRESHOLDS,
} from "@shared/lib/status-thresholds";
import { HealthResponseSchema } from "@shared/types/status/public-health";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

const schema = HealthResponseSchema.pick({
  status: true, timestamp: true, warnings: true, schedulerLiveness: true, operatorAlerts: true,
}).required({ schedulerLiveness: true, warnings: true });

// Match the producer's five-minute sentinels, fastest Heavy plan and retained slot clocks.
const plans = Object.values(SCHEDULED_SLOT_PLANS).map(({ scheduleKey, worker }) => ({
  scheduleKey, worker, interval: CRON_SCHEDULE_CADENCES[scheduleKey].intervalSec,
}));
const sentinels = plans.filter(p => p.worker === "public" && p.interval === 5 * 60);
const heavy = plans.filter(p => p.worker === "heavy").sort((a, b) => a.interval - b.interval)[0];
const expected = new Map(plans.map(p => [p.scheduleKey, getScheduledLaneLivenessThresholds(p.interval)] as const)
  .filter(([, budget]) => budget.staleAfterSec <= CRON_SLOT_EXECUTIONS_RETENTION_SEC));

export function checkCronLiveness(input: unknown, now = Date.now() / 1000) {
  const parsed = schema.safeParse(input);
  const warnings: string[] = [];
  const errors: string[] = [];
  if (!parsed.success) return { ok: false, warnings, errors: ["Scheduler health schema invalid"] };
  const { schedulerLiveness: s, operatorAlerts, warnings: flags } = parsed.data;
  const h = s.heavy;
  const validClock = (clock: number | null): clock is number => clock !== null && clock > 0 && clock <= s.observedAt;
  const lanes = new Map((s.expectedLanes ?? []).map(l => [l.scheduleKey, l]));
  const oldest = s.lastFiveMinuteStartedAt;
  if (!heavy || h.scheduleKey !== heavy.scheduleKey || s.lanes.length !== sentinels.length ||
      !sentinels.every(p => s.lanes.some(l => l.scheduleKey === p.scheduleKey && validClock(l.lastStartedAt))) ||
      s.expectedLanes?.length !== expected.size || lanes.size !== expected.size) {
    errors.push("Scheduler lanes missing or invalid");
  }
  if (s.status !== "healthy" || h.status !== "healthy" || flags.some(w =>
    ["scheduled_delivery_stalled", "scheduler_liveness_unavailable", "heavy_scheduled_delivery_stalled", "heavy_scheduler_liveness_unavailable"].includes(w))) {
    errors.push("Scheduler delivery stalled or unavailable");
  }
  if (s.readFailed || h.readFailed || Math.abs(now - s.observedAt) > 120 || !validClock(s.lastAnyStartedAt) ||
      !validClock(oldest) || s.ageSeconds !== s.observedAt - oldest ||
      s.ageSeconds > STATUS_SCHEDULER_LIVENESS_THRESHOLDS.warningAfterSec ||
      s.lanes.some(l => l.lastStartedAt !== null && l.lastStartedAt < oldest) ||
      !validClock(h.lastStartedAt) || h.ageSeconds !== s.observedAt - h.lastStartedAt ||
      h.ageSeconds > STATUS_HEAVY_SCHEDULER_LIVENESS_THRESHOLDS.warningAfterSec) {
    errors.push("Scheduler evidence invalid or not live");
  }
  for (const [key, budget] of expected) {
    const lane = lanes.get(key);
    if (!lane) { errors.push(`Missing scheduled lane: ${key}`); continue; }
    const { ageSeconds, lastStartedAt, status } = lane;
    const evidence = `${key} ${status} (${ageSeconds ?? "unknown"}s, warn >${budget.warningAfterSec}s, stale >${budget.staleAfterSec}s)`;
    if (!validClock(lastStartedAt) || ageSeconds !== s.observedAt - lastStartedAt ||
        status === "stale" || status === "unavailable" || ageSeconds > budget.staleAfterSec) errors.push(evidence);
    else if (status === "degraded" || ageSeconds > budget.warningAfterSec) warnings.push(`Scheduled lane delivery degraded: ${evidence}`);
  }
  if (!operatorAlerts) warnings.push("Operator alert receipt absent from the served health snapshot. Channel unknown.");
  else if (operatorAlerts.status !== "healthy") errors.push(`Operator alert channel ${operatorAlerts.status}`);
  return { ok: !errors.length, observedAt: s.observedAt, warnings, errors };
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    conflicts: [["input", "execute"]],
    options: { input: { type: "string" }, execute: { type: "boolean" }, json: { type: "boolean" } },
  });
  if (values.help) return console.log("Usage: node --import tsx scripts/ci/check-cron-liveness.ts [--input health.json | --execute] [--json]");
  if (!values.input && !values.execute) return console.log(values.json ? '{"dryRun":true}' : "Use --execute for live health.");
  const read = async () => {
    if (typeof values.input === "string") return JSON.parse(readFileSync(values.input, "utf8"));
    const res = await fetch("https://api.pharos.watch/api/health", {
      headers: { "Cache-Control": "no-cache" }, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    return res.ok ? body : null;
  };
  const result = checkCronLiveness(await read().catch(() => null));
  if (values.json) console.log(JSON.stringify(result));
  else {
    for (const warning of result.warnings) console.warn(`::warning::${warning}`);
    for (const error of result.errors) console.error(error);
    if (result.ok) console.log("Scheduled delivery healthy");
  }
  if (!result.ok) process.exitCode = 1;
});
