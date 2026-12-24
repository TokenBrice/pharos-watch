#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { register as registerCommonJs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";
import { collectWorkerHttpProbes } from "../lib/worker-http-probes.mts";
import { getCronQualityReasons } from "../../shared/lib/cron-quality-reasons.ts";
import { CliUsageError, parseStrictCliArgs, parseCliInteger, runCliEntrypoint } from "../lib/cli-args.mjs";
import { summarizeWorkerEvidence, renderWorkerEvidenceTable } from "./worker-evidence-report.mjs";
import {
  collectWorkerCronSnapshot,
  workerProbeErrors,
  WORKER_WATCH_DEFAULTS,
} from "./watch-worker-cron.mjs";

registerCommonJs();
registerEsm();
const { CRON_JOB_DEFINITIONS, CRON_CONNECTION_BUDGET_ENTRIES } = await import("../../shared/lib/cron-jobs.ts");
const {
  SCHEDULED_SLOT_PLANS,
  SHARED_SCHEDULED_JOB_IDENTITIES,
  isConditionallyAdmittedScheduledTask,
} = await import("../../shared/lib/scheduled-runner-registry.ts");

const DEFAULT_API_URL = WORKER_WATCH_DEFAULTS.apiUrl;
const DEFAULT_ADMIN_API_URL = WORKER_WATCH_DEFAULTS.adminApiUrl;
const DEFAULT_DATABASE = WORKER_WATCH_DEFAULTS.database;
const DEFAULT_EVIDENCE_JSON = "agents/night-watch-evidence.json";
const DEFAULT_CHECKPOINT_JSONL = "agents/night-watch-evidence.jsonl";
const DEFAULT_OUTPUT = "agents/night-watch-report.md";
const DEFAULT_INTERVAL_MINUTES = 15;
const DEFAULT_METADATA_BYTES = WORKER_WATCH_DEFAULTS.metadataBytes;
const DEFAULT_SAMPLE_LIMIT = 120;
const CYCLE_MS = 4 * 60 * 60 * 1000;

const NIGHT_WATCH_OPTION_SCHEMA = [
  ["cycles", "cycles", "integer"], ["start", "start", "iso"], ["end", "end", "iso"],
  ["interval-minutes", "intervalMinutes", "integer"],
  ["include-status", "includeStatus", "boolean"],
  ["include-status-history", "includeStatusHistory", "boolean"],
  ["include-d1", "includeD1", "boolean"], ["include-worker-tail", "includeWorkerTail", "boolean"],
  ["database", "database", "string"], ["api-url", "apiUrl", "string"],
  ["admin-api-url", "adminApiUrl", "string"], ["metadata-bytes", "metadataBytes", "integer"],
  ["sample-limit", "sampleLimit", "integer"], ["output", "outputPath", "string"],
  ["evidence-json", "evidenceJsonPath", "string"], ["checkpoint-jsonl", "checkpointJsonlPath", "string"],
  ["no-resume", "resume", "false"], ["fixture", "fixturePath", "string"],
  ["dry-run", "dryRun", "boolean"], ["local", "remote", "false"],
  ["cf-access-client-id", "cfAccessClientId", "string"],
  ["cf-access-client-secret", "cfAccessClientSecret", "string"], ["json", "json", "boolean"],
];

const __filename = fileURLToPath(import.meta.url);
const ROOT_DIR = resolve(dirname(__filename), "../..");

function usage() {
  return [
    "Usage: node scripts/maintenance/night-watch-worker.mjs [options]",
    "",
    "Collect repeated read-only Worker cron snapshots and write a structured night-watch report.",
    "",
    "Options:",
    "  --cycles <1|2>               Four-hour watch cycles to cover (default: 1)",
    "  --start <iso>                Observation start timestamp (default: now)",
    "  --end <iso>                  Observation end timestamp (default: start + cycles*4h)",
    "  --interval-minutes <n>       Sampling interval (default: 15)",
    "  --include-status             Fetch admin /api/status",
    "  --include-status-history     Fetch admin /api/status-history",
    "  --include-d1                 Include remote/local D1 snapshots through watch-worker-cron",
    "  --include-worker-tail        Mark worker-tail evidence as requested (manual attachment)",
    "  --database <name>            D1 database name (default: stablecoin-db)",
    "  --api-url <url>              Public API origin for /api/health (default: https://api.pharos.watch)",
    "  --admin-api-url <url>        Admin API origin for /api/status* (default: https://ops-api.pharos.watch)",
    "  --metadata-bytes <n>         Metadata preview bytes for D1 rows (default: 800)",
    "  --sample-limit <n>           cron_runs limit per D1 sample (default: 120)",
    "  --output <path>              Markdown report path (default: agents/night-watch-report.md)",
    "  --evidence-json <path>       JSON evidence path (default: agents/night-watch-evidence.json)",
    "  --checkpoint-jsonl <path>    Atomic resumable sample log (default: agents/night-watch-evidence.jsonl)",
    "  --no-resume                  Recollect matching samples; existing checkpoint is still identity-checked",
    "                               Move/rename legacy or mismatched checkpoints, or choose a new path",
    "  --fixture <path>             Render saved scope/window; collection flags are not accepted",
    "  --dry-run                   Print preview (or fixture report) without writes or network/D1 reads",
    "  --local                     Use local D1 for --include-d1",
    "  --cf-access-client-id <v>    Cloudflare Access service token client id (or CF_ACCESS_CLIENT_ID)",
    "  --cf-access-client-secret <v> Cloudflare Access service token secret (or CF_ACCESS_CLIENT_SECRET)",
    "  --json                      Print evidence JSON to stdout instead of a short summary",
    "  --help                      Show this help",
  ].join("\n");
}


function parseIso(value, label) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new CliUsageError(`${label} must be an ISO timestamp`);
  return date.toISOString();
}

export function parseArgs(argv, now = new Date()) {
  const args = {
    cycles: 1,
    start: now.toISOString(),
    end: null,
    intervalMinutes: DEFAULT_INTERVAL_MINUTES,
    includeStatus: false,
    includeStatusHistory: false,
    includeD1: false,
    includeWorkerTail: false,
    database: DEFAULT_DATABASE,
    apiUrl: DEFAULT_API_URL,
    adminApiUrl: DEFAULT_ADMIN_API_URL,
    metadataBytes: DEFAULT_METADATA_BYTES,
    sampleLimit: DEFAULT_SAMPLE_LIMIT,
    outputPath: DEFAULT_OUTPUT,
    evidenceJsonPath: DEFAULT_EVIDENCE_JSON,
    checkpointJsonlPath: DEFAULT_CHECKPOINT_JSONL,
    resume: true,
    fixturePath: null,
    dryRun: false,
    remote: true,
    json: false,
    cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID ?? "",
    cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET ?? "",
  };

  const { values } = parseStrictCliArgs(argv, {
    options: Object.fromEntries(NIGHT_WATCH_OPTION_SCHEMA.map(([flag, , kind]) => [
      flag, { type: kind === "boolean" || kind === "false" ? "boolean" : "string" },
    ])),
  });
  if (values.help) {
    console.log(usage());
    process.exit(0);
  }
  for (const [flag, key, kind] of NIGHT_WATCH_OPTION_SCHEMA) {
    const value = values[flag];
    if (value === undefined) continue;
    args[key] = kind === "false" ? false
      : kind === "integer" ? parseCliInteger(value, { name: `--${flag}`, min: 1 })
      : kind === "iso" ? parseIso(value, `--${flag}`) : value;
  }

  if (args.fixturePath) {
    const renderingFlags = new Set(["fixture", "output", "evidence-json", "checkpoint-jsonl", "dry-run", "json", "cf-access-client-id", "cf-access-client-secret"]);
    const collectionFlag = Object.keys(values).find((flag) => !renderingFlags.has(flag));
    if (collectionFlag) throw new CliUsageError(`--fixture preserves collection scope and window; --${collectionFlag} is not supported`);
  }
  if (args.cycles !== 1 && args.cycles !== 2) throw new CliUsageError("--cycles must be 1 or 2");
  if (args.includeStatusHistory && !args.includeStatus) args.includeStatus = true;
  const startMs = new Date(args.start).getTime();
  const end = args.end ?? new Date(startMs + args.cycles * CYCLE_MS).toISOString();
  if (new Date(end).getTime() <= startMs) throw new CliUsageError("--end must be after --start");
  return Object.defineProperty({ ...args, end }, "explicitOptions", {
    value: NIGHT_WATCH_OPTION_SCHEMA.filter(([flag]) => values[flag] !== undefined).map(([, key]) => key),
  });
}

function ensureParent(path) {
  mkdirSync(dirname(resolve(ROOT_DIR, path)), { recursive: true });
}

async function collectProbeOnlySnapshot(args) {
  const probes = await collectWorkerHttpProbes(args, {
    includeStatus: args.includeStatus,
    includeStatusHistory: args.includeStatusHistory,
  });
  return {
    collectedAt: new Date().toISOString(),
    mode: "probe-only",
    probeErrors: workerProbeErrors(probes),
    probes,
    recentRuns: [],
    slots: [],
    leases: [],
    progress: [],
  };
}

export async function collectD1Snapshot(args, sinceMinutes, collector = collectWorkerCronSnapshot) {
  const collectedAt = new Date().toISOString();
  try {
    const report = await collector({
      ...WORKER_WATCH_DEFAULTS,
      database: args.database,
      sinceMinutes: Math.max(1, Math.ceil(sinceMinutes)),
      limit: args.sampleLimit,
      apiUrl: args.apiUrl,
      adminApiUrl: args.adminApiUrl,
      metadataBytes: args.metadataBytes,
      remote: args.remote,
      json: true,
      skipHealth: false,
      includeStatus: args.includeStatus,
      includeStatusHistory: args.includeStatusHistory,
      includeFullMetadata: false,
      cfAccessClientId: args.cfAccessClientId,
      cfAccessClientSecret: args.cfAccessClientSecret,
    });
    return { collectedAt, mode: "d1", ...report };
  } catch (error) {
    return {
      collectedAt,
      mode: "d1-error",
      error: redactCredentialText(childProcessErrorMessage(error), args),
      probes: {},
      recentRuns: [],
      slots: [],
      leases: [],
      progress: [],
    };
  }
}

function redactCredentialText(message, args) {
  let redacted = message;
  for (const credential of [args.cfAccessClientId, args.cfAccessClientSecret]) {
    if (credential) redacted = redacted.replaceAll(credential, "[redacted]");
  }
  return redacted;
}

function childProcessErrorMessage(error) {
  const value = error && typeof error === "object" ? error : {};
  const stderr = "stderr" in value ? value.stderr : null;
  if (Buffer.isBuffer(stderr) && stderr.length > 0) return stderr.toString("utf8").trim().slice(0, 1000);
  if (typeof stderr === "string" && stderr.length > 0) return stderr.trim().slice(0, 1000);
  if (error instanceof Error) return error.message.slice(0, 1000);
  return String(error).slice(0, 1000);
}

function loadScheduleMatrix() {
  return {
    cronJobs: CRON_JOB_DEFINITIONS,
    budgetEntries: CRON_CONNECTION_BUDGET_ENTRIES,
    slotPlans: SCHEDULED_SLOT_PLANS,
    sharedJobPaths: SHARED_SCHEDULED_JOB_IDENTITIES,
  };
}

function latestBy(items, keyFn, timeFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    const existing = map.get(key);
    if (!existing || Number(timeFn(item) ?? 0) > Number(timeFn(existing) ?? 0)) map.set(key, item);
  }
  return map;
}

function flattenSnapshots(snapshots, key) {
  return snapshots.flatMap((snapshot) => Array.isArray(snapshot[key]) ? snapshot[key] : []);
}

function uniqueBy(items, keyFn) {
  return [...new Map(items.map((item) => [keyFn(item), item])).values()];
}

function findLatestStatusPayload(snapshots) {
  for (const snapshot of [...snapshots].reverse()) {
    if (!snapshot.probes?.status?.ok || snapshot.probeErrors?.some((error) => error.startsWith("status:"))) continue;
    const payload = snapshot.probes.status.payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) return payload;
  }
  return null;
}

function accessGapForProbe(name, probe) {
  if (!probe) return `${name} not collected`;
  if ([401, 403, 302].includes(probe.status)) return `${name} gated (${probe.status})`;
  if (!probe.ok) return `${name} failed (${probe.status || "network"})`;
  return null;
}

function cronPartMatches(value, expression, min, max) {
  return expression.split(",").some((rawPart) => {
    const [rangePart, stepText] = rawPart.split("/");
    const step = stepText == null ? 1 : Number.parseInt(stepText, 10);
    if (!Number.isInteger(step) || step <= 0) return false;
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [startText, endText] = rangePart.split("-");
        start = Number.parseInt(startText, 10);
        end = Number.parseInt(endText, 10);
      } else {
        start = Number.parseInt(rangePart, 10);
        end = start;
      }
    }
    return Number.isInteger(start) && Number.isInteger(end) && value >= start && value <= end && (value - start) % step === 0;
  });
}

export function scheduledMinutesInWindow(schedule, startIso, endIso) {
  const fields = String(schedule).trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Unsupported cron expression: ${schedule}`);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  const startMs = Math.ceil(new Date(startIso).getTime() / 60_000) * 60_000;
  const endMs = new Date(endIso).getTime();
  const matches = [];

  for (let timestamp = startMs; timestamp <= endMs; timestamp += 60_000) {
    const date = new Date(timestamp);
    if (
      cronPartMatches(date.getUTCMinutes(), minute, 0, 59) &&
      cronPartMatches(date.getUTCHours(), hour, 0, 23) &&
      cronPartMatches(date.getUTCDate(), dayOfMonth, 1, 31) &&
      cronPartMatches(date.getUTCMonth() + 1, month, 1, 12) &&
      (cronPartMatches(date.getUTCDay(), dayOfWeek, 0, 7) ||
        (date.getUTCDay() === 0 && cronPartMatches(7, dayOfWeek, 0, 7)))
    ) {
      matches.push(Math.floor(timestamp / 1000));
    }
  }
  return matches;
}

function epochInWindow(value, startSec, endSec) {
  const epoch = Number(value);
  return Number.isFinite(epoch) && epoch >= startSec && epoch <= endSec;
}

function windowRuns(snapshots, startSec, endSec) {
  return uniqueBy(
    flattenSnapshots(snapshots, "recentRuns").filter((run) => epochInWindow(run.slot_started_at ?? run.started_at, startSec, endSec)),
    (run) => `${run.job}|${run.schedule_key ?? "unknown"}|${run.invocation_id ?? run.slot_started_at ?? "manual"}|${run.started_at ?? "unknown"}`,
  );
}

export function buildNightWatchCoverage(scheduleMatrix, snapshots, window) {
  const startSec = Math.floor(new Date(window.start).getTime() / 1000);
  const endSec = Math.floor(new Date(window.end).getTime() / 1000);
  const runs = windowRuns(snapshots, startSec, endSec);
  const slots = uniqueBy(
    flattenSnapshots(snapshots, "slots").filter((slot) => epochInWindow(slot.slot_started_at, startSec, endSec)),
    (slot) => `${slot.slot_key}|${slot.slot_started_at}`,
  );
  const statusPayload = findLatestStatusPayload(snapshots);
  const statusCrons = statusPayload?.crons && typeof statusPayload.crons === "object" ? statusPayload.crons : {};
  const hasD1 = snapshots.some((snapshot) => snapshot.mode === "d1");
  const jobDefinitionById = new Map(scheduleMatrix.cronJobs.map((job) => [job.job, job]));
  const dueByScheduleKey = new Map(
    Object.values(scheduleMatrix.slotPlans).map((plan) => [
      plan.scheduleKey,
      scheduledMinutesInWindow(plan.schedule, window.start, window.end),
    ]),
  );

  const jobPaths = Object.values(scheduleMatrix.slotPlans).flatMap((plan) => {
    const due = dueByScheduleKey.get(plan.scheduleKey) ?? [];
    const dueSet = new Set(due);
    return plan.jobChains.flat().map((jobId) => {
      const definition = jobDefinitionById.get(jobId) ?? {};
      const pathKey = `${plan.scheduleKey}:${jobId}`;
      const pathRuns = runs.filter((run) => run.job === jobId && run.schedule_key === plan.scheduleKey && dueSet.has(Number(run.slot_started_at)));
      const latestRun = [...pathRuns].sort((left, right) => Number(right.started_at ?? 0) - Number(left.started_at ?? 0))[0];
      const statusRun = statusCrons[jobId]?.runs?.[0];
      const statusInWindow = epochInWindow(statusRun?.startedAt, startSec, endSec);
      const sharedPath = (scheduleMatrix.sharedJobPaths?.[jobId]?.length ?? 0) > 1;
      const conditional = isConditionallyAdmittedScheduledTask(plan.scheduleKey, jobId);
      const expectedDue = conditional ? 0 : due.length;
      const observedSlots = new Set(pathRuns.map((run) => Number(run.slot_started_at))).size;
      const evidenceGrade = latestRun
        ? "confirmed"
        : !sharedPath && statusInWindow
          ? "runtime-only"
          : expectedDue === 0
            ? "not-due"
            : hasD1 || statusPayload
              ? "code-only"
              : "access-gap";
      return {
        pathKey,
        job: jobId,
        label: definition.label ?? jobId,
        scheduleKey: plan.scheduleKey,
        intervalSec: definition.intervalSec ?? 0,
        maxConnections: definition.maxConnections ?? 0,
        expectedDue,
        observedSlots,
        observed: observedSlots > 0 || (!sharedPath && statusInWindow),
        evidenceGrade,
        latestStatus: latestRun?.status ?? (!sharedPath && statusInWindow ? statusRun?.status : null) ?? null,
        latestStartedAt: latestRun?.started_at ?? (!sharedPath && statusInWindow ? statusRun?.startedAt : null) ?? null,
        notes: evidenceGrade === "code-only"
          ? `missing ${Math.max(0, expectedDue - observedSlots)} of ${expectedDue} due execution(s)`
          : conditional
            ? "conditional path; no invocation expected without admission evidence"
            : "",
      };
    });
  });

  const jobs = scheduleMatrix.cronJobs.map((job) => {
    const paths = jobPaths.filter((path) => path.job === job.job);
    const latestPath = [...paths]
      .filter((path) => path.latestStartedAt != null)
      .sort((left, right) => Number(right.latestStartedAt) - Number(left.latestStartedAt))[0];
    const expectedDue = paths.reduce((sum, path) => sum + path.expectedDue, 0);
    const observedSlots = paths.reduce((sum, path) => sum + path.observedSlots, 0);
    const observed = paths.some((path) => path.observed);
    const grade = paths.some((path) => path.evidenceGrade === "confirmed")
      ? "confirmed"
      : paths.some((path) => path.evidenceGrade === "runtime-only")
        ? "runtime-only"
        : expectedDue === 0
          ? "not-due"
          : hasD1 || statusPayload
            ? "code-only"
            : "access-gap";
    return {
      job: job.job,
      label: job.label,
      scheduleKey: job.scheduleKey,
      intervalSec: job.intervalSec,
      maxConnections: job.maxConnections ?? 0,
      expectedDue,
      observedSlots,
      observed,
      evidenceGrade: grade,
      latestStatus: latestPath?.latestStatus ?? null,
      latestStartedAt: latestPath?.latestStartedAt ?? null,
      notes: grade === "code-only" ? `missing ${Math.max(0, expectedDue - observedSlots)} of ${expectedDue} due execution(s)` : "",
    };
  });

  const slotsByKey = Object.values(scheduleMatrix.slotPlans).map((plan) => {
    const due = dueByScheduleKey.get(plan.scheduleKey) ?? [];
    const pathSlots = slots.filter((slot) => slot.slot_key === plan.scheduleKey && due.includes(Number(slot.slot_started_at)));
    const latestSlot = latestBy(pathSlots, () => plan.scheduleKey, (slot) => slot.slot_started_at).get(plan.scheduleKey);
    return {
      scheduleKey: plan.scheduleKey,
      schedule: plan.schedule,
      jobs: plan.jobChains.flat(),
      budgetOnlyJobs: plan.budgetOnlyJobs ?? [],
      expectedSlots: due.length,
      observedSlots: pathSlots.length,
      latestState: latestSlot?.state ?? null,
      latestUpdatedAt: latestSlot?.updated_at ?? latestSlot?.slot_started_at ?? null,
      evidenceGrade: pathSlots.length === due.length && due.length > 0
        ? "confirmed"
        : due.length === 0
          ? "not-due"
          : hasD1
            ? "code-only"
            : "access-gap",
    };
  });

  const cronJobSet = new Set(scheduleMatrix.cronJobs.map((job) => job.job));
  const budgetStatuses = Array.isArray(statusPayload?.budgetOnlySurfaces) ? statusPayload.budgetOnlySurfaces : [];
  const budgetOnly = scheduleMatrix.budgetEntries
    .filter((entry) => !cronJobSet.has(entry.job))
    .map((entry) => {
      const due = dueByScheduleKey.get(entry.scheduleKey) ?? [];
      const status = budgetStatuses.find((candidate) => candidate.job === entry.job);
      const observed = epochInWindow(status?.checkedAt, startSec, endSec);
      return {
        job: entry.job,
        scheduleKey: entry.scheduleKey,
        maxConnections: entry.maxConnections ?? 0,
        expectedDue: due.length,
        observed: Boolean(observed),
        checkedAt: observed ? status.checkedAt : null,
        outcome: observed ? status.outcome : null,
        evidenceGrade: observed ? "runtime-only" : statusPayload ? "code-only" : "access-gap",
      };
    });

  const sharedPaths = jobPaths.filter((path) => (scheduleMatrix.sharedJobPaths?.[path.job]?.length ?? 0) > 1);
  const unattributedRuns = runs.filter((run) => !jobPaths.some((path) =>
    path.job === run.job && path.scheduleKey === run.schedule_key
      && dueByScheduleKey.get(path.scheduleKey)?.includes(Number(run.slot_started_at))));
  return { jobs, jobPaths, sharedPaths, slots: slotsByKey, budgetOnly, unattributedRuns };
}

function summarizeFindings(snapshots, statusPayload, coverage, args) {
  const findings = [];
  const startSec = Math.floor(new Date(args.start).getTime() / 1000);
  const endSec = Math.floor(new Date(args.end).getTime() / 1000);
  const runs = windowRuns(snapshots, startSec, endSec);
  const nonOkRuns = runs.filter((run) => run.status && run.status !== "ok");
  if (nonOkRuns.length > 0) {
    findings.push({
      severity: nonOkRuns.some((run) => run.status === "error") ? "High" : "Medium",
      title: `${nonOkRuns.length} non-ok cron run rows in collected window`,
      evidence: nonOkRuns.slice(0, 8).map((run) => `${run.job}: ${run.status} [${run.degraded_reason ?? "(no-reason)"}]${run.error ? ` (${String(run.error).slice(0, 120)})` : ""}`),
    });
  }

  const qualityRuns = runs.flatMap((run) => {
    let quality = run.quality;
    if (typeof quality === "string") {
      try { quality = JSON.parse(quality); } catch { return []; }
    }
    const reasons = getCronQualityReasons({ quality });
    return reasons.length > 0 ? [{ job: run.job, reasons }] : [];
  });
  if (qualityRuns.length > 0) {
    findings.push({
      severity: "Medium",
      title: `${qualityRuns.length} cron runs reported quality warnings`,
      evidence: qualityRuns.slice(0, 8).map((run) => `${run.job}: ${run.reasons.join(", ")}`),
    });
  }

  const progress = flattenSnapshots(snapshots, "progress");
  if (progress.length > 0) {
    findings.push({
      severity: "Medium",
      title: `${progress.length} active progress rows present during collection`,
      evidence: progress.slice(0, 8).map((row) => `${row.job}: ${row.stage ?? "unknown"} updated_at=${row.updated_at ?? "unknown"}`),
    });
  }

  const dependencyGroups = statusPayload?.dependencyHealth?.rootCauseGroups;
  if (Array.isArray(dependencyGroups) && dependencyGroups.length > 0) {
    findings.push({
      severity: "Medium",
      title: `${dependencyGroups.length} dependency root-cause group(s) reported by status`,
      evidence: dependencyGroups.slice(0, 6).map((group) =>
        `${group.dependencyId ?? group.rootDependencyId ?? group.rootCauseId ?? "dependency"}: ${group.status ?? group.rootStatus ?? "unknown"}`),
    });
  }

  const canaries = statusPayload?.canaries;
  if (canaries?.errorCount > 0 || canaries?.degradedCount > 0) {
    findings.push({
      severity: canaries.errorCount > 0 ? "High" : "Medium",
      title: `Canaries report ${canaries.errorCount ?? 0} errors and ${canaries.degradedCount ?? 0} degraded checks`,
      evidence: Object.values(canaries.checks ?? {}).slice(0, 8).map((check) => `${check.checkId}: ${check.status}`),
    });
  }

  const missingDuePaths = coverage.jobPaths.filter((path) => path.expectedDue > path.observedSlots);
  if (missingDuePaths.length > 0) {
    findings.push({
      severity: "Low",
      title: `${missingDuePaths.length} due job path(s) have incomplete in-window evidence`,
      evidence: missingDuePaths.slice(0, 10).map((path) =>
        `${path.job} (${path.scheduleKey}): ${path.observedSlots}/${path.expectedDue} due slots observed`),
    });
  }

  return findings;
}

function summarizeAnalysis(evidence) {
  const statusPayload = findLatestStatusPayload(evidence.snapshots);
  const coverage = buildNightWatchCoverage(evidence.scheduleMatrix, evidence.snapshots, evidence.options);
  const probeGaps = [];
  const artifactGaps = [];
  for (const snapshot of evidence.snapshots) {
    for (const error of snapshot.probeErrors ?? []) probeGaps.push(`${snapshot.collectedAt}: ${error}`);
    for (const key of snapshot.truncated ?? []) probeGaps.push(`${snapshot.collectedAt}: ${key} truncated`);
    if (snapshot.mode === "d1-error") {
      probeGaps.push(`${snapshot.collectedAt}: D1 snapshot failed (${snapshot.error ?? "unknown error"})`);
    }
    if (Array.isArray(snapshot.artifactGaps)) {
      for (const gap of snapshot.artifactGaps) {
        const label = gap.optional && gap.code === "missing_table" ? "optional artifact gap" : "artifact gap";
        artifactGaps.push(
          `${snapshot.collectedAt}: ${gap.artifact ?? "artifact"} ${label} (${gap.code ?? "unknown"}: ${gap.message ?? "no details"})`,
        );
      }
    } else {
      for (const [artifact, error] of Object.entries(snapshot.artifactErrors ?? {})) {
        probeGaps.push(`${snapshot.collectedAt}: ${artifact} unavailable (${error})`);
      }
    }
    for (const [name, probe] of Object.entries(snapshot.probes ?? {})) {
      const gap = accessGapForProbe(name, probe);
      if (gap) probeGaps.push(`${snapshot.collectedAt}: ${gap}`);
    }
  }
  if (!evidence.options.includeD1) probeGaps.push("D1 snapshots not requested; run with --include-d1 for runtime slot/lease/progress evidence");
  if (evidence.options.includeWorkerTail) probeGaps.push("Worker tail requested; attach Cloudflare tail output manually in the report appendix");

  const findings = summarizeFindings(evidence.snapshots, statusPayload, coverage, evidence.options);
  const runs = windowRuns(evidence.snapshots,
    Math.floor(new Date(evidence.options.start).getTime() / 1000),
    Math.floor(new Date(evidence.options.end).getTime() / 1000));
  return {
    generatedAt: new Date().toISOString(),
    health: {
      latestHealthStatus: [...evidence.snapshots].reverse().find((snapshot) => snapshot.probes?.health?.ok && !snapshot.probeErrors?.some((error) => error.startsWith("health:")))?.probes.health.payload?.status ?? null,
      latestStatusOverall: statusPayload?.overallStatus ?? statusPayload?.status ?? null,
      latestStatusRaw: statusPayload?.rawOverallStatus ?? null,
    },
    coverage,
    runEvidence: summarizeWorkerEvidence(runs, [...evidence.snapshots].reverse().find((snapshot) => snapshot.publicationGenerations)?.publicationGenerations),
    dependencyHealth: statusPayload?.dependencyHealth ?? null,
    publicationHealth: statusPayload?.publicationHealth ?? null,
    providerCircuitHealth: statusPayload?.providerCircuitHealth ?? null,
    canaries: statusPayload?.canaries ?? null,
    repairDebt: statusPayload?.dataQuality?.repairDebt ?? null,
    findings,
    artifactGaps: [...new Set(artifactGaps)],
    accessGaps: [...new Set(probeGaps)],
  };
}

function markdownTable(rows, headers) {
  if (rows.length === 0) return "_None._";
  const escapeCell = (value) =>
    String(value ?? "")
      .replace(/\\/g, "\\\\")
      .replace(/\n/g, " ")
      .replace(/\|/g, "\\|");
  return [
    `| ${headers.map((header) => escapeCell(header.label)).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${headers.map((header) => escapeCell(header.value(row))).join(" | ")} |`),
  ].join("\n");
}

function formatIsoFromSec(value) {
  return typeof value === "number" ? new Date(value * 1000).toISOString() : "";
}

function redactOptions(options) {
  return {
    ...options,
    cfAccessClientId: options.cfAccessClientId ? "[redacted]" : "",
    cfAccessClientSecret: options.cfAccessClientSecret ? "[redacted]" : "",
  };
}

function redactEvidence(evidence) {
  return {
    ...evidence,
    options: redactOptions(evidence.options ?? {}),
  };
}

function redactCheckpointValue(value, key = "") {
  if (/secret|authorization|cookie|api[_-]?key|access[_-]?token/i.test(key)) return value ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map((entry) => redactCheckpointValue(entry));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([entryKey, entry]) => [
      entryKey,
      redactCheckpointValue(entry, entryKey),
    ]));
  }
  return value;
}

function writeTextAtomic(path, contents) {
  const absolutePath = resolve(ROOT_DIR, path);
  const temporaryPath = `${absolutePath}.${process.pid}.tmp`;
  ensureParent(path);
  writeFileSync(temporaryPath, contents, "utf8");
  renameSync(temporaryPath, absolutePath);
}

export function createNightWatchCollectionIdentity(options) {
  return {
    database: options.database,
    remote: options.remote,
    apiOrigin: new URL(options.apiUrl).origin,
    adminApiOrigin: new URL(options.adminApiUrl).origin,
    includeD1: options.includeD1,
    includeStatus: options.includeStatus,
    includeStatusHistory: options.includeStatusHistory,
    includeWorkerTail: options.includeWorkerTail,
    start: options.start,
    end: options.end,
    cycles: options.cycles,
    intervalMinutes: options.intervalMinutes,
    sampleLimit: options.sampleLimit,
    metadataBytes: options.metadataBytes,
  };
}

export function loadNightWatchCheckpoint(path, options) {
  const absolutePath = resolve(ROOT_DIR, path);
  if (!existsSync(absolutePath)) return [];
  const collectionIdentity = createNightWatchCollectionIdentity(options);
  const records = [];
  for (const [index, line] of readFileSync(absolutePath, "utf8").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`Invalid Night Watch checkpoint JSON at line ${index + 1}`);
    }
    if (record.version !== 2 || !isDeepStrictEqual(record.collectionIdentity, collectionIdentity) || !record.snapshot) {
      throw new Error(`Night Watch checkpoint identity mismatch at line ${index + 1}; retain this evidence and choose a new --checkpoint-jsonl path (render saved evidence JSON with --fixture)`);
    }
    records.push(record);
  }
  return records;
}

export function persistNightWatchCheckpoint(path, records) {
  const contents = records.map((record) => JSON.stringify(redactCheckpointValue(record))).join("\n");
  writeTextAtomic(path, contents ? `${contents}\n` : "");
}

export function renderNightWatchMarkdown(evidence) {
  const analysis = evidence.analysis ?? summarizeAnalysis(evidence);
  const startedAt = evidence.options.start;
  const endedAt = evidence.options.end;
  const adminApiUrl = evidence.options.adminApiUrl ?? DEFAULT_ADMIN_API_URL;
  const accessLevel = [
    "public health",
    evidence.options.includeStatus ? "admin status" : null,
    evidence.options.includeStatusHistory ? "status history" : null,
    evidence.options.includeD1 ? `D1 ${evidence.options.remote ? "remote" : "local"}` : null,
  ].filter(Boolean).join(", ");
  const confirmedJobs = analysis.coverage.jobs.filter((job) => job.evidenceGrade === "confirmed").length;
  const observedJobs = analysis.coverage.jobs.filter((job) => job.observed).length;
  const totalJobs = analysis.coverage.jobs.length;
  const accessGaps = analysis.accessGaps ?? [];
  const artifactGaps = analysis.artifactGaps ?? [];

  return [
    "# Worker Night Watch Report",
    "",
    "## Observation Window",
    "",
    `- Generated at: ${evidence.generatedAt}`,
    `- Window: ${startedAt} to ${endedAt} UTC`,
    `- Access level: ${accessLevel || "none"}`,
    `- Evidence JSON: ${evidence.options.evidenceJsonPath}`,
    "",
    "## Executive Summary",
    "",
    `- Latest public health: ${analysis.health.latestHealthStatus ?? "unknown"}`,
    `- Latest admin status: ${analysis.health.latestStatusOverall ?? "not collected"}`,
    `- Cron jobs observed: ${observedJobs}/${totalJobs} (${confirmedJobs} confirmed from D1 rows)`,
    `- Findings generated: ${analysis.findings.length}`,
    "",
    "## Literal Terminal Status And Output Evidence",
    "",
    renderWorkerEvidenceTable(analysis.runEvidence ?? summarizeWorkerEvidence([])),
    `Unattributed in-window cron rows: ${(analysis.coverage.unattributedRuns ?? []).length} (retained in literal counts).`,
    "",
    "## Coverage Matrix",
    "",
    markdownTable(analysis.coverage.jobs, [
      { label: "Job", value: (row) => row.job },
      { label: "Schedule", value: (row) => row.scheduleKey },
      { label: "Due/observed", value: (row) => `${row.expectedDue}/${row.observedSlots}` },
      { label: "Latest", value: (row) => row.latestStatus ?? "none" },
      { label: "Started", value: (row) => formatIsoFromSec(row.latestStartedAt) },
      { label: "Evidence", value: (row) => row.evidenceGrade },
      { label: "Notes", value: (row) => row.notes },
    ]),
    "",
    "## Per-Slot Notes",
    "",
    markdownTable(analysis.coverage.slots, [
      { label: "Slot", value: (row) => row.scheduleKey },
      { label: "Schedule", value: (row) => row.schedule },
      { label: "Jobs", value: (row) => row.jobs.join(", ") },
      { label: "Budget-only", value: (row) => row.budgetOnlyJobs.join(", ") },
      { label: "Due/observed", value: (row) => `${row.expectedSlots}/${row.observedSlots}` },
      { label: "Latest state", value: (row) => row.latestState ?? "none" },
      { label: "Evidence", value: (row) => row.evidenceGrade },
    ]),
    "",
    "## Shared Job Paths",
    "",
    markdownTable(analysis.coverage.sharedPaths, [
      { label: "Job", value: (row) => row.job },
      { label: "Path", value: (row) => row.scheduleKey },
      { label: "Due/observed", value: (row) => `${row.expectedDue}/${row.observedSlots}` },
      { label: "Evidence", value: (row) => row.evidenceGrade },
      { label: "Notes", value: (row) => row.notes },
    ]),
    "",
    "## Budget-Only Surfaces",
    "",
    markdownTable(analysis.coverage.budgetOnly, [
      { label: "Surface", value: (row) => row.job },
      { label: "Schedule", value: (row) => row.scheduleKey },
      { label: "Max connections", value: (row) => row.maxConnections },
      { label: "Due", value: (row) => row.expectedDue },
      { label: "Checked", value: (row) => formatIsoFromSec(row.checkedAt) },
      { label: "Outcome", value: (row) => row.outcome ?? "none" },
      { label: "Evidence", value: (row) => row.evidenceGrade },
    ]),
    "",
    "## Findings",
    "",
    analysis.findings.length === 0
      ? "_No automated findings from collected evidence. Review appendix evidence before closing the watch._"
      : analysis.findings.map((finding) => [
          `### ${finding.severity}: ${finding.title}`,
          "",
          ...(finding.evidence ?? []).map((line) => `- ${line}`),
        ].join("\n")).join("\n\n"),
    "",
    "## Quick Wins",
    "",
    analysis.findings.length === 0
      ? "- No immediate automated quick wins."
      : "- Inspect the finding evidence above and rerun the affected slots or targeted status queries before remediation.",
    "",
    "## Deeper Refactors",
    "",
    "- Use this report alongside `agents/worker-hardening-structural.md` to decide whether follow-up work belongs in ledger, dependency, publication, provider, repair, or canary hardening.",
    "",
    "## Open Questions And Access Gaps",
    "",
    accessGaps.length === 0 ? "_None._" : accessGaps.map((gap) => `- ${gap}`).join("\n"),
    "",
    "## Artifact Gaps",
    "",
    artifactGaps.length === 0 ? "_None._" : artifactGaps.map((gap) => `- ${gap}`).join("\n"),
    "",
    "## Verification Appendix",
    "",
    `- Command: \`node scripts/maintenance/night-watch-worker.mjs --cycles ${evidence.options.cycles}${evidence.options.includeD1 ? " --include-d1" : ""}${evidence.options.includeStatus ? ` --include-status --admin-api-url ${adminApiUrl}` : ""}${evidence.options.includeStatusHistory ? " --include-status-history" : ""}\``,
    `- Samples collected: ${evidence.snapshots.length}`,
    `- Schedule registry jobs: ${evidence.scheduleMatrix.cronJobs.length}`,
    `- Slot plans: ${Object.keys(evidence.scheduleMatrix.slotPlans).length}`,
    "",
  ].join("\n");
}

function prepareOutputs(evidence) {
  const redactedEvidence = redactEvidence(evidence);
  const analysis = summarizeAnalysis(redactedEvidence);
  const withAnalysis = { ...redactedEvidence, analysis };
  const markdown = renderNightWatchMarkdown(withAnalysis);
  return { withAnalysis, markdown: `${markdown.trimEnd()}\n` };
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function collectEvidence(args) {
  const scheduleMatrix = loadScheduleMatrix();
  if (args.fixturePath) {
    const fixture = JSON.parse(readFileSync(resolve(ROOT_DIR, args.fixturePath), "utf8"));
    return {
      ...fixture,
      options: {
        ...(fixture.options ?? {}),
        ...Object.fromEntries(args.explicitOptions.map((key) => [key, args[key]])),
      },
      scheduleMatrix: fixture.scheduleMatrix ?? scheduleMatrix,
      snapshots: fixture.snapshots ?? [],
      generatedAt: fixture.generatedAt ?? new Date().toISOString(),
    };
  }
  const collectionIdentity = createNightWatchCollectionIdentity(args);
  if (args.dryRun) {
    return {
      generatedAt: new Date().toISOString(),
      options: args,
      collectionIdentity,
      scheduleMatrix,
      snapshots: [],
    };
  }

  const savedRecords = loadNightWatchCheckpoint(args.checkpointJsonlPath, args);
  const checkpointRecords = args.resume ? savedRecords : [];
  const snapshots = checkpointRecords.map((record) => record.snapshot);
  const completedTargets = new Set(checkpointRecords.map((record) => record.targetAt));
  const startMs = new Date(args.start).getTime();
  const endMs = new Date(args.end).getTime();
  const intervalMs = args.intervalMinutes * 60 * 1000;
  for (let targetMs = startMs; targetMs <= endMs; targetMs += intervalMs) {
    const targetAt = new Date(targetMs).toISOString();
    if (completedTargets.has(targetAt)) continue;
    const delayMs = targetMs - Date.now();
    if (delayMs > 0) await sleep(delayMs);
    const elapsedMinutes = Math.max(args.intervalMinutes, Math.ceil((Date.now() - startMs) / 60_000) + args.intervalMinutes);
    const snapshot = args.includeD1
      ? await collectD1Snapshot(args, elapsedMinutes)
      : await collectProbeOnlySnapshot(args);
    const checkpointedSnapshot = { ...snapshot, watchTargetAt: targetAt };
    snapshots.push(checkpointedSnapshot);
    checkpointRecords.push({
      version: 2,
      collectionIdentity,
      targetAt,
      snapshot: checkpointedSnapshot,
    });
    persistNightWatchCheckpoint(args.checkpointJsonlPath, checkpointRecords);
  }

  return {
    generatedAt: new Date().toISOString(),
    options: args,
    collectionIdentity,
    scheduleMatrix,
    snapshots,
  };
}

export async function runCli(argv, stdout = process.stdout) {
  const args = parseArgs(argv);
  const evidence = await collectEvidence(args);
  const { withAnalysis, markdown } = prepareOutputs(evidence);
  if (!args.dryRun) {
    writeTextAtomic(args.evidenceJsonPath, `${JSON.stringify(withAnalysis, null, 2)}\n`);
    writeTextAtomic(args.outputPath, markdown);
  }
  if (args.json) {
    stdout.write(`${JSON.stringify(withAnalysis, null, 2)}\n`);
  } else if (args.dryRun) {
    stdout.write(markdown);
  } else {
    stdout.write(`Night-watch report written to ${args.outputPath}\nEvidence JSON written to ${args.evidenceJsonPath}\n`);
  }
  return 0;
}

if (process.argv[1] === __filename) {
  void runCliEntrypoint(() => runCli(process.argv.slice(2)), { usage: usage() });
}
