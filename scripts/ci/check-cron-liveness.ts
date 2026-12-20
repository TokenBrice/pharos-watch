import { readFileSync } from "node:fs";
import { HealthResponseSchema } from "@shared/types/status/public-health";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

const schema = HealthResponseSchema.pick({
  status: true, timestamp: true, warnings: true, schedulerLiveness: true, operatorAlerts: true,
}).required({ schedulerLiveness: true, warnings: true });

export function checkCronLiveness(input: unknown, now = Date.now() / 1000) {
  const parsed = schema.safeParse(input);
  const warnings: string[] = [];
  const errors: string[] = [];
  if (!parsed.success) return { ok: false, warnings, errors: ["Scheduler health schema invalid"] };
  const { schedulerLiveness: s, operatorAlerts, warnings: flags } = parsed.data;
  const h = s.heavy;
  if (s.lanes.length !== 3 || !h.scheduleKey || !["fiveMinuteReserveRecovery", "fiveMinuteTelegramAlerts", "digestTriggerPoll"].every(key =>
    s.lanes.some(l => l.scheduleKey === key)) || !s.expectedLanes?.some(l => l.scheduleKey === "statusSelfCheckOffset")) {
    errors.push("Scheduler lanes missing");
  }
  if (s.status !== "healthy" || h.status !== "healthy" || flags.some(w =>
    ["scheduled_delivery_stalled", "scheduler_liveness_unavailable", "heavy_scheduled_delivery_stalled", "heavy_scheduler_liveness_unavailable"].includes(w))) {
    errors.push("Scheduler delivery stalled or unavailable");
  }
  if (s.readFailed || h.readFailed || s.ageSeconds === null || s.lastFiveMinuteStartedAt === null || s.lastAnyStartedAt === null ||
      Math.abs(now - s.observedAt) > 120 || s.ageSeconds > s.warningAfterSec ||
      s.lastFiveMinuteStartedAt > s.observedAt || s.lastAnyStartedAt > s.observedAt ||
      h.ageSeconds === null || h.ageSeconds > h.warningAfterSec || h.lastStartedAt === null || h.lastStartedAt > s.observedAt) {
    errors.push("Scheduler evidence invalid or not live");
  }
  for (const l of s.expectedLanes ?? []) {
    if (!/^[\w-]+$/.test(l.scheduleKey)) { errors.push("Invalid lane key"); continue; }
    const evidence = `${l.scheduleKey} ${l.status} (${l.ageSeconds ?? "unknown"}s, warn >${l.warningAfterSec}s, stale >${l.staleAfterSec}s)`;
    if (l.status === "stale" || l.status === "unavailable" || l.ageSeconds === null || l.ageSeconds > l.staleAfterSec) errors.push(evidence);
    else if (l.status === "degraded") warnings.push(`Scheduled lane delivery degraded: ${evidence}`);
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
