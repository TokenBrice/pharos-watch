#!/usr/bin/env node

import { resolveD1DatabaseId, selectD1Statement } from "../lib/cloudflare-api.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { SCHEDULED_SLOT_PLANS } from "../../shared/lib/scheduled-runner-registry.ts";
import { CRON_JOB_DEFINITIONS, getCronJobMeta, CRON_INTERVALS, CRON_SCHEDULE_DEFINITIONS, V9_PUBLICATION_SECOND_CHANCE } from "../../shared/lib/cron-jobs.ts";
import { isRecord } from "../../shared/lib/type-guards.ts";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { evaluateFirstExecutionAcceptance, type FirstExecutionAcceptanceResult } from "../lib/first-execution-acceptance.mts";
import { fetchWorkerDeployments } from "./verify-worker-deployment.ts";

type Worker = "stablecoin-api" | "stablecoin-heavy";
type Job = string;
// child: the job behind a queue whose receipts do not name their child jobs.
const QUEUES = new Map<string, { worker: Worker; table: string; child?: Job }>([
  ["pharos-reserve-continuation", { worker: "stablecoin-api", table: "reserve_continuation_executions" }],
  ["pharos-v9-continuation", { worker: "stablecoin-heavy", table: "v9_eval_queue_executions", child: "compute-safety-score-v9" }],
]);
const scopedJobs = [
  ...CRON_JOB_DEFINITIONS.map(({ job, scheduleKey, statusImpact }) => ({
    job, worker: SCHEDULED_SLOT_PLANS[scheduleKey].worker === "heavy" ? "stablecoin-heavy" as const : "stablecoin-api" as const,
    required: statusImpact === "critical" || job === "sync-dex-liquidity" || job === "compute-safety-score-v9",
  })),
  ...Array.from(QUEUES, ([job, { worker }]) => ({ job, worker, required: true })),
].map(entry => ({ ...entry, key: `${entry.worker}:${entry.job}` }));
const workerNames: Worker[] = ["stablecoin-api", "stablecoin-heavy"];

/** `reason` is the exact degraded_reason of the run. From `expiresAt` (UTC) the row itself fails the check. */
export interface KnownOutage { worker: Worker; job: Job; reason: string; issue: number; expiresAt: string }
// Upstream outages that are not this deployment's fault. A row is a waiver, so the Operator approves each one.
const KNOWN_OUTAGES: readonly KnownOutage[] = [];

// #2864: only an attributed, completed follow-up can resolve these degradations.
const TRANSIENT_REASONS = new Map([
  ["prepare-safety-score-v9-input", "stablecoins-generation-pending"],
  ["sync-blacklist", "blacklist-source-coverage-incomplete"],
]);

export function changedCronJobs(files: readonly string[]) {
  const slots = new Set<string>();
  // Use the loader map for non-literal names such as daily-0800 and hourly-yield.
  if (files.some(path => path.startsWith("worker/src/handlers/scheduled/"))) {
    for (const role of ["public", "heavy"]) {
      const dir = "worker/src/handlers/scheduled";
      const source = readFileSync(`${dir}/${role}-runners.ts`, "utf8");
      for (const [, key, module] of source.replaceAll("Object.assign(", "").matchAll(/^  (\w+):\s*\(\) =>\s*import\("\.\/([^"]+)"\)/gm)) {
        if (files.includes(`${dir}/${module}.ts`)) slots.add(key);
      }
    }
  }
  // Shared cron modules whose names differ from their importing entrypoints.
  const owners = new Set<string>();
  for (const file of files) {
    if (file.startsWith("worker/src/cron/tbill-sources/") || file.startsWith("worker/src/lib/tbill-sources/")) {
      owners.add("fetch-tbill-rate");
    }
    if (file === "worker/src/cron/reserve-adapter-runner.ts") {
      owners.add("sync-live-reserves");
      owners.add("reserve-recovery");
    }
    if (file.startsWith("worker/src/cron/digest/")) {
      owners.add("daily-digest");
      owners.add("weekly-recap");
    }
  }
  const stems = files.flatMap(file => {
    const match = /^worker\/src\/(?:cron|handlers\/scheduled)\/([^/.]+)/.exec(file);
    return match ? [match[1]] : [];
  });
  return CRON_JOB_DEFINITIONS.filter(({ job, scheduleKey }) => owners.has(job) || slots.has(scheduleKey) || stems.some(stem =>
    [job, job.replace(/^(sync|compute|observe)-/, "")]
      .some(name => stem === name || stem.startsWith(name + "-")) ||
    (stem === "measured-execution" && job === "sync-cl-exit-depth") ||
    (stem === "reserve-adapters" && job === "sync-live-reserves") ||
    (stem === "telegram" && job.includes("telegram"))
  )).map(({ job }) => job);
}

function trackedWorkers(extra: readonly string[]) {
  return workerNames.map(worker => [worker, scopedJobs.filter(entry => entry.worker === worker &&
    (entry.required || extra.includes(entry.job))).map(({ job }) => job)] as const);
}

// GitHub delivers scheduled runs hours late, so a six-hour window let deployments age out unobserved.
const LOOKBACK_SEC = 36 * 3600;
const GRACE_SEC = 15 * 60;
// The five-minute jobs log 432 runs in the lookback, so one page holds every graded window.
const ROW_LIMIT = 500;
const PRE_DEPLOY_BASELINE_LIMIT = 3;
const minimumLookbackSec = Math.max(...scopedJobs.filter(entry => entry.required && !QUEUES.has(entry.job))
  .map(({ job }) => CRON_INTERVALS[job])) + GRACE_SEC;

type Deployment = { deploySha: string | null; workerVersion: string; activationAtSec: number };
type ServingWindow = { deployment: Deployment; until: number; active: boolean };
// first: activation within the lookback; recover: an older active version with an open issue;
// unconfirmed: an older active version, graded only until it records a confirmed attempt.
type Mode = "first" | "recover" | "unconfirmed";
// superseded: a replaced version's failure or missing evidence, shown for information only.
// known-outage: every failure carries the reason of a current KNOWN_OUTAGES row. It never confirms or closes anything.
// pre-existing: every degraded reason on an active version was already present in the pre-deploy baseline (up to 3 prior runs). It never confirms or closes anything.
// passedAfter: a later execution in the same serving window passed.
// childJobs: the jobs whose run of the same delivery is graded in place of a degraded queue delivery.
type ExecutionVerdict = {
  outcome: FirstExecutionAcceptanceResult["outcome"] | "unavailable" | "recovered" | "skip" | "superseded" | "known-outage" | "pre-existing";
  reason: string; degradedReason?: string; passedAfter?: boolean; childJobs?: Job[];
};
type JobVerdict = ExecutionVerdict & { worker: Worker; job: Job; deployment: Deployment | null; active: boolean };
type Issue = { recurring?: string[]; jobs: Job[]; due: string | null };
type Verdict = {
  status: "skip" | "pending" | "passed" | "recovered" | "failed" | "unavailable";
  jobs: JobVerdict[];
  reason?: string;
  issue?: Issue;
  pendingWarning?: string;
  canCloseIssue?: boolean;
};

interface MonitorInput {
  deployments: unknown;
  cronRuns: unknown;
  publishedStablecoins: unknown;
  nowSec: number;
  lookbackSec: number;
  openIssue?: unknown;
  changedFiles?: readonly string[];
  deploySha?: string;
  changesBySha?: Record<string, string[]>;
  diffUnavailable?: boolean;
  knownOutages?: readonly KnownOutage[];
}

const isExpired = ({ expiresAt }: KnownOutage, nowSec: number) => !(Date.parse(expiresAt) / 1000 > nowSec);

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 8.64e12;
}

function readOpenIssue(input: unknown): Issue | null {
  if (input === null || input === undefined) return { jobs: [], due: null };
  if (!isRecord(input) || typeof input.number !== "number" || !Number.isSafeInteger(input.number) ||
      input.number < 1 || typeof input.body !== "string") return null;
  const body = input.body;
  const marker = /^<!-- post-deploy-failed-jobs: ([^\r\n]*) -->\r?$/m.exec(body);
  const legacyRows = /^\| (stablecoin-(?:api|heavy)) \| [^|\r\n]* \| [^|\r\n]* \| [^|\r\n]* \| ([\w-]+) \| failed \|/gm;
  const keys = marker ? marker[1].split(" ") : Array.from(body.matchAll(legacyRows), ([, worker, job]) => `${worker}:${job}`);
  const jobs = keys.map((key) => scopedJobs.find((entry) => entry.key === key)?.job);
  if (!jobs.length || jobs.some((job) => job === undefined)) return null;
  return {
    recurring: Array.from(body.matchAll(/^<!-- recurring: ([\w.:-]+) -->\r?$/gm), match => match[1]),
    jobs: jobs.filter((job) => job !== undefined),
    due: /^Due: (\d{4}-\d{2}-\d{2})\r?$/m.exec(body)?.[1] ?? null,
  };
}

function activationTime(entry: unknown): number {
  return isRecord(entry) && typeof entry.created_on === "string" ? Math.floor(Date.parse(entry.created_on) / 1000) : NaN;
}

function readServingWindows(history: unknown, since: number, nowSec: number): ServingWindow[] | null {
  if (!Array.isArray(history) || !history.length) return null;
  const entries = history.map((entry: unknown) => ({ entry, activationAtSec: activationTime(entry) }));
  const [active, ...previous] = entries;
  if (entries.some(({ activationAtSec }) => !isTimestamp(activationAtSec) || activationAtSec > active.activationAtSec) ||
      active.activationAtSec > nowSec) return null;
  const windows: ServingWindow[] = [];
  let until = nowSec + 1;
  for (const { entry, activationAtSec } of [active, ...previous.sort((a, b) => b.activationAtSec - a.activationAtSec)]) {
    if (windows.length && activationAtSec < since) break;
    if (!isRecord(entry) || typeof entry.id !== "string") return null;
    const versions = Array.isArray(entry.versions) ? entry.versions : [];
    const version = versions[0];
    if (versions.length !== 1 || !isRecord(version) || version.percentage !== 100 || typeof version.version_id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(version.version_id)) return null;
    const message = isRecord(entry.annotations) ? entry.annotations["workers/message"] : null;
    const deploySha = typeof message === "string" ? /^GitHub Actions deploy ([0-9a-f]{40})$/.exec(message)?.[1] : undefined;
    windows.push({ deployment: { deploySha: deploySha ?? null, workerVersion: version.version_id, activationAtSec }, until, active: !windows.length });
    until = activationAtSec;
  }
  return windows;
}

function readCronRuns(input: unknown, job: Job, since: number) {
  const evidence = isRecord(input) ? input[job] : null;
  // One page must be complete. Split pages hold the first attempts from the oldest
  // graded activation and the latest attempts in the lookback; rows between them may be unread.
  // Optional preDeploy holds up to PRE_DEPLOY_BASELINE_LIMIT runs strictly before the oldest activation.
  const split = isRecord(evidence) && Array.isArray(evidence.first) && Array.isArray(evidence.latest);
  const preDeployRaw = split && evidence.preDeploy !== undefined ? evidence.preDeploy : [];
  if (split && (!Array.isArray(preDeployRaw) || preDeployRaw.length > ROW_LIMIT)) return null;
  const preDeploy: unknown[] = Array.isArray(preDeployRaw) ? preDeployRaw : [];
  const pages: unknown[][] | null = Array.isArray(evidence) ? (evidence.length < ROW_LIMIT ? [evidence] : null)
    : split && [evidence.first, evidence.latest].every((page) => Array.isArray(page) && page.length <= ROW_LIMIT)
      ? [evidence.first as unknown[], evidence.latest as unknown[]] : null;
  if (!pages) return null;
  // D1 row ids identify a run across pages; synthetic rows without one fall back to their content.
  const key = (row: unknown) => isRecord(row) && Number.isSafeInteger(row.id) ? `id:${row.id}` : JSON.stringify(row);
  const keys = pages.map((page) => new Set(page.map(key)));
  const rows = [...new Map([...preDeploy, ...pages.flat()].map((row) => [key(row), row])).values()];
  const runs = [];
  for (const row of rows) {
    if (!isRecord(row) || row.job !== job || !isTimestamp(row.started_at) ||
        (row.id != null && (!Number.isSafeInteger(row.id) || (row.id as number) < 1)) ||
        typeof row.duration_ms !== "number" || !Number.isSafeInteger(row.duration_ms) || row.duration_ms < 0 ||
        typeof row.status !== "string" || !row.status.trim()) return null;
    const metadata: unknown = typeof row.metadata === "string" ? parseJson(row.metadata) : row.metadata;
    if (row.metadata !== null && !isRecord(metadata)) return null;
    const fields = isRecord(metadata) ? metadata : {};
    const workerVersion = row.worker_version ?? fields.workerVersion;
    if (workerVersion != null && typeof workerVersion !== "string") return null;
    // Queue receipts keep the reason in metadata: on the unsuccessful child job, or at the top level.
    const queue = row.status === "ok" ? undefined : QUEUES.get(job);
    const children = queue && Array.isArray(fields.jobs) ? fields.jobs.filter(isRecord)
      .filter(({ outcome }) => outcome === "degraded" || outcome === "error") : [];
    const reason = [row.degraded_reason, ...(queue ? [...children.map((child) => child.reason), fields.reason] : [])]
      .find((value) => typeof value === "string" && value.trim());
    runs.push({
      id: typeof row.id === "number" ? row.id : null,
      job, startedAt: row.started_at, durationMs: row.duration_ms, status: row.status,
      degradedReason: typeof reason === "string" ? reason.trim() : "",
      reasons: fields.reasons,
      childJobs: queue?.child ? [queue.child] : children.map((child) => String(child.job)),
      // On the queue's receipt, or on the run that its delivery recorded for a child job.
      deliveryId: row.delivery_id ?? fields.deliveryId ?? (isRecord(fields.reserveQueue) ? fields.reserveQueue.deliveryId : undefined),
      metadata: {
        workerVersion, reason: fields.reason, syncStartSec: fields.syncStartSec,
        cacheWriteMode: fields.cacheWriteMode, cacheWriteSucceeded: fields.cacheWriteSucceeded,
      },
      queueSeed: job === "compute-safety-score-v9" && (fields.mode === "queue-seed" || fields.productive === false ||
        typeof fields.runId === "string" || typeof fields.queueRunId === "string"),
      queueRun: { state: row.v9_state, version: row.v9_worker_version, generation: row.v9_generation, finishedAt: row.v9_finished_at },
    });
  }
  // Same-second runs keep D1's (started_at, id) order, so the latest attempt is the newest row.
  runs.sort((a, b) => a.startedAt - b.startedAt || (a.id ?? 0) - (b.id ?? 0));
  let gap: { from: number; to: number } | null = null;
  if (pages.length === 2 && pages[0].length === ROW_LIMIT && ![...keys[1]].some((entry) => keys[0].has(entry))) {
    const startedAt = (page: unknown[]) => page.map((row) => (row as { started_at: number }).started_at);
    const from = Math.max(...startedAt(pages[0]));
    const to = pages[1].length === ROW_LIMIT ? Math.min(...startedAt(pages[1])) : since - 1;
    if (from <= to) gap = { from, to };
  }
  return { runs, gap };
}

type CronEvidence = NonNullable<ReturnType<typeof readCronRuns>>;
type CronRun = CronEvidence["runs"][number];

function neutralSkip(run: CronRun): boolean {
  if (run.job !== "compute-safety-score-v9" && run.job !== "sync-dex-liquidity" && run.job !== "sync-stablecoins") {
    return run.status === "skipped_locked" || run.status === "skipped_neutral";
  }
  if (run.job === "sync-stablecoins") return run.status === "skipped_locked";
  const { reason } = run.metadata;
  if (run.job === "compute-safety-score-v9" && run.status === "ok" &&
      reason === "v9-public-materialization-retry-materialized") return true;
  if (run.status !== "skipped_neutral") return false;
  if (run.job === "sync-dex-liquidity") {
    return reason === "liquidity-cadence-reuse" || reason === "scoring-stage-producer-running" ||
      reason === "scoring-stage-payload-version-mismatch";
  }
  return typeof reason === "string" && [
    "v9-publication-hourly-already-accepted", "v9-evaluator-changed-recapture-pending", "v9-capture-advanced",
    "v9-capture-already-accepted", "v9-slot-window-too-short", "v9-core-slot-not-ready", "v9-competing-slot-active",
    "v9-memory-lane-active", "v9-public-materialization-already-selected", "v9-public-materialization-retry-superseded",
    "v9-public-materialization-retry-already-failed",
  ].includes(reason);
}

function firstScheduledOpportunity(job: Job, from: number): number {
  const schedule = CRON_SCHEDULE_DEFINITIONS[getCronJobMeta(job)!.scheduleKey];
  const next = (offset: number) => Math.ceil((from - offset) / schedule.intervalSec) * schedule.intervalSec + offset;
  return job === "compute-safety-score-v9"
    ? Math.min(next(schedule.offsetSec), next(V9_PUBLICATION_SECOND_CHANCE.offsetSec))
    : next(schedule.offsetSec);
}

function degradedReasons(run: CronRun): string[] | null {
  if (run.status !== "degraded" || !run.degradedReason) return null;
  if (run.reasons == null) return [run.degradedReason];
  if (!Array.isArray(run.reasons) || run.reasons.length === 0 ||
      run.reasons.some((reason) => typeof reason !== "string" || !reason.trim())) {
    return null;
  }
  return [...new Set([run.degradedReason, ...run.reasons.map((reason) => reason.trim())])];
}

function runCompletedBeforeActivation(run: CronRun, activationAtSec: number): boolean {
  if (run.startedAt >= activationAtSec) return false;
  if (!Number.isFinite(run.durationMs) || run.durationMs < 0) return false;
  return run.startedAt * 1_000 + run.durationMs < activationAtSec * 1_000;
}

function preDeployBaselineReasons({ runs, gap }: CronEvidence, window: ServingWindow): ReadonlySet<string> {
  if (!window.active) return new Set();
  const { activationAtSec, workerVersion } = window.deployment;
  const prior = runs.filter((run) => runCompletedBeforeActivation(run, activationAtSec) &&
    run.metadata.workerVersion !== workerVersion && !neutralSkip(run));
  if (gap && gap.from < activationAtSec) {
    // An unread gap right before activation prevents proving the pre-deploy baseline.
    const afterGap = prior.filter((run) => run.startedAt > gap.to);
    if (gap.to >= activationAtSec || afterGap.length < PRE_DEPLOY_BASELINE_LIMIT) return new Set();
  }
  const baselineRuns = prior.slice(-PRE_DEPLOY_BASELINE_LIMIT);
  if (baselineRuns.length === 0) return new Set();
  const counts = new Map<string, number>();
  for (const run of baselineRuns) {
    const reasons = degradedReasons(run);
    if (!reasons) continue;
    for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const latestReasons = new Set(degradedReasons(baselineRuns.at(-1)!) ?? []);
  const baseline = new Set<string>();
  for (const [reason, count] of counts) {
    // Active on the immediately preceding run or recurring across >=2 of the last 3 runs.
    if (count >= 2 || latestReasons.has(reason)) baseline.add(reason);
  }
  return baseline;
}

function evaluateJob(
  input: MonitorInput, job: Job, window: ServingWindow, evidence: CronEvidence, since: number, mode: Mode,
  queueDelegated = false,
): ExecutionVerdict | null {
  const { runs, gap } = evidence;
  const { workerVersion, activationAtSec } = window.deployment;
  const recovering = mode === "recover";
  const baselineReasons = preDeployBaselineReasons(evidence, window);
  const knownOutage = ({ degradedReason }: CronRun): ExecutionVerdict | undefined => {
    const row = (input.knownOutages ?? KNOWN_OUTAGES).find((entry) => entry.job === job && entry.reason === degradedReason &&
      degradedReason !== "" && !isExpired(entry, input.nowSec));
    return row && { outcome: "known-outage", reason: `#${row.issue} until ${row.expiresAt}`, degradedReason };
  };
  const preExisting = (run: CronRun): ExecutionVerdict | undefined => {
    if (!window.active || run.metadata.workerVersion !== workerVersion || baselineReasons.size === 0) return undefined;
    const reasons = degradedReasons(run);
    if (!reasons || !reasons.every((reason) => baselineReasons.has(reason))) return undefined;
    return { outcome: "pre-existing", reason: "pre-existing-degradation", degradedReason: run.degradedReason };
  };
  const excuse = (run: CronRun): ExecutionVerdict | undefined => knownOutage(run) ?? preExisting(run);
  const from = recovering ? since : activationAtSec;
  const served = runs.filter((run) => run.startedAt >= activationAtSec && run.startedAt < window.until &&
    (run.metadata.workerVersion === workerVersion || !run.metadata.workerVersion) && !neutralSkip(run));
  if (QUEUES.get(job)) {
    // An event-driven consumer has no due slot. An idle queue cannot prove recovery.
    const windowGap = gap !== null && gap.to >= activationAtSec && gap.from < window.until;
    if (!served.length && mode === "unconfirmed" && !windowGap) return null;
    if (!served.length) return windowGap ? { outcome: "unavailable", reason: "queue-evidence-truncated" }
      : { outcome: "skip", reason: "no-queue-delivery" };
    const delivery = recovering ? served.at(-1)! : served[0];
    if (gap && !recovering && gap.from < delivery.startedAt && gap.to >= activationAtSec) {
      return { outcome: "unavailable", reason: "queue-evidence-truncated" };
    }
    // A replaced version cannot finish this delivery inside its window, so waiting for it proves nothing.
    const unfinished = window.active ? "pending" : "superseded";
    if (delivery.startedAt + Math.floor(delivery.durationMs / 1_000) >= window.until) {
      return { outcome: unfinished, reason: "queue-completion-outside-window" };
    }
    if (delivery.status === "running") return { outcome: unfinished, reason: "queue-delivery-running" };
    // A finished delivery whose child job degraded was still delivered. It passes only when that job's run of the same
    // delivery is on record to be graded in its place: another run's success says nothing about an aborted stage.
    const degradedReason = delivery.degradedReason ? { degradedReason: delivery.degradedReason } : {};
    const childRuns = (job: Job) => readCronRuns(input.cronRuns, job, since)?.runs;
    const delivered = (run: CronRun) => run.status === "ok" || (run.status === "degraded" && run.childJobs.length > 0 &&
      run.childJobs.every((child) => childRuns(child)?.some(({ deliveryId }) => deliveryId != null && deliveryId === run.deliveryId)));
    if (delivery.status === "degraded" && delivery.childJobs.some((child) => getCronJobMeta(child) && !childRuns(child))) {
      return { outcome: "unavailable", reason: "queue-child-evidence-unavailable", ...degradedReason };
    }
    if (!delivered(delivery)) return knownOutage(delivery) ??
      { outcome: "failed", reason: "queue-delivery-failed", ...degradedReason, passedAfter: delivered(served.at(-1)!) };
    if (!delivery.metadata.workerVersion) return { outcome: "unavailable", reason: "queue-version-missing" };
    const delegatedChildJobs = [...new Set(
      served
        .filter((run) => run.status === "degraded" && run.metadata.workerVersion === workerVersion && delivered(run))
        .flatMap((run) => run.childJobs),
    )];
    if (delivery.status === "degraded") {
      return { outcome: "passed", reason: "queue-delivery-confirmed", ...degradedReason, childJobs: delegatedChildJobs };
    }
    if (mode === "unconfirmed") {
      return delegatedChildJobs.length ? { outcome: "passed", reason: "queue-delivery-confirmed", childJobs: delegatedChildJobs } : null;
    }
    return {
      outcome: "passed",
      reason: "queue-delivery-confirmed",
      ...(delegatedChildJobs.length ? { childJobs: delegatedChildJobs } : {}),
    };
  }
  const attempts = served.filter((run) => run.startedAt >= from);
  const evaluate = (run: CronRun | undefined, requirePublication = false) => evaluateFirstExecutionAcceptance({
    job, workerVersion, notBefore: activationAtSec,
    status: { timestamp: input.nowSec, job, cron: { runs: run ? [run] : [] } },
    ...(requirePublication ? { requirePublication, publishedStablecoins: input.publishedStablecoins } : {}),
  });
  const inspect = (run: CronRun): ExecutionVerdict => {
    if (!run.metadata.workerVersion && ["error", "failed", "degraded"].includes(run.status)) {
      return { outcome: "failed", reason: "unattributed-post-activation-failure" };
    }
    const verdict = evaluate(run);
    if (verdict.reason === "run-not-successful" && run.status.startsWith("skipped")) {
      return { outcome: "failed", reason: "unexpected-run-skip" };
    }
    if (verdict.outcome !== "passed" || !run.queueSeed) return verdict;
    const terminal = run.queueRun;
    if (terminal.version === workerVersion && (terminal.state === "active" ||
        (!window.active && isTimestamp(terminal.finishedAt) && terminal.finishedAt >= window.until))) {
      return { outcome: "pending", reason: "v9-queue-publication-pending" };
    }
    if (terminal.version !== workerVersion || !isTimestamp(terminal.finishedAt) ||
        terminal.finishedAt < run.startedAt || terminal.finishedAt >= window.until) {
      return { outcome: "pending", reason: "v9-queue-publication-unconfirmed" };
    }
    return terminal.state === "completed" && typeof terminal.generation === "string" && terminal.generation.length > 0
      ? { outcome: "passed", reason: "v9-queue-publication-confirmed" }
      : { outcome: "failed", reason: "v9-queue-publication-failed" };
  };
  const attributed = (run: CronRun) => run.metadata.workerVersion === workerVersion;
  // A qualifying execution is confirmed end to end: sync-stablecoins must also have
  // written the generation that is served now.
  const qualifies = (run: CronRun) => attributed(run) && inspect(run).outcome === "passed" &&
    (job !== "sync-stablecoins" || evaluate(run, true).outcome === "passed");
  // Rows between split pages are unread, so no verdict that rests on a missing
  // confirmation may treat them as absent.
  const unreadFrom = (start: number) => gap !== null && gap.to >= start && gap.from < window.until;
  const truncated: ExecutionVerdict = { outcome: "unavailable", reason: "cron-runs-truncated" };
  // sync-stablecoins publishes minutes before its run ends and writes its cron_runs row. That one publication may wait a
  // cadence for its row. The wait is anchored to the last recorded write, which advancing generations cannot move: only
  // the slot right after it (within 1.5 cadences, to absorb start jitter) qualifies, so a second missing row fails.
  const publicationRunUnrecorded = (generation: number): boolean => {
    const cadence = CRON_INTERVALS[job];
    const lastWrite = attempts.findLast((run) => {
      const recordedGen = run.metadata.syncStartSec;
      const runEndSec = Math.ceil(run.startedAt + run.durationMs / 1_000);
      return attributed(run) &&
        isTimestamp(recordedGen) &&
        recordedGen >= activationAtSec &&
        recordedGen >= run.startedAt &&
        recordedGen <= runEndSec &&
        recordedGen < generation &&
        evaluate(run, true).reason === "publication-generation-unconfirmed";
    });
    const lastWriteGen = lastWrite?.metadata.syncStartSec;
    return window.active && lastWrite !== undefined && isTimestamp(lastWriteGen) && generation > activationAtSec &&
      input.nowSec - generation < cadence && generation - lastWriteGen < 1.5 * cadence &&
      !unreadFrom(recovering ? lastWrite.startedAt : activationAtSec) &&
      // Any recorded run that reaches the generation contradicts a run that is still unrecorded.
      runs.every((run) => run.startedAt < generation && run.startedAt * 1_000 + run.durationMs <= generation * 1_000 &&
        !(isTimestamp(run.metadata.syncStartSec) && run.metadata.syncStartSec >= generation));
  };
  // Recent activations retain failures in their read serving window. An old active
  // activation is revisited for an open issue, using its latest execution, or until
  // one of its executions qualifies; a qualifying one is not re-graded.
  const candidates = recovering ? attempts.slice(-1) : attempts;
  if (mode === "unconfirmed" && candidates.some(qualifies)) return null;
  if (mode === "unconfirmed" && unreadFrom(activationAtSec)) return truncated;
  if (recovering && unreadFrom(Math.max(from, candidates.at(-1)?.startedAt ?? from))) return truncated;
  const excused = candidates.filter((run) => inspect(run).outcome === "failed" && excuse(run));
  const graded = candidates.filter((run) => !excused.includes(run));
  const failures = graded.filter(run => inspect(run).outcome === "failed");
  if (failures.length) {
    const transient = TRANSIENT_REASONS.get(job);
    const hardFailure = failures.find(run => !transient || !attributed(run) || run.status !== "degraded" ||
      run.degradedReason !== transient || (run.reasons != null &&
        (!Array.isArray(run.reasons) || run.reasons.some(reason => reason !== transient))));
    const candidate = hardFailure ?? failures[0];
    const last = graded.at(-1)!;
    const passedAfter = last.startedAt >= candidate.startedAt && qualifies(last);
    if (!hardFailure && passedAfter && !unreadFrom(activationAtSec)) {
      return { outcome: "recovered", reason: "subsequent-execution-confirmed", degradedReason: transient };
    }
    const allAttributedDegraded = failures.every(run => attributed(run) && run.status === "degraded");
    // Require the final two chronological eligible attempts (including any excused outages)
    // to qualify, and reject flapping where a degradation recurs after an intervening pass.
    const twoConsecutivePasses = candidates.length >= 2 && candidates.slice(-2).every(qualifies);
    let sawPassAfterFailure = false;
    let sawFailureBeforePass = false;
    let flappedAfterPass = false;
    for (const run of candidates) {
      if (qualifies(run)) {
        if (sawFailureBeforePass) sawPassAfterFailure = true;
      } else if (!excused.includes(run) && inspect(run).outcome === "failed") {
        if (sawPassAfterFailure) {
          flappedAfterPass = true;
          break;
        }
        sawFailureBeforePass = true;
      }
    }
    if (
      allAttributedDegraded &&
      twoConsecutivePasses &&
      !flappedAfterPass &&
      recurringReasons(evidence, window).size === 0 &&
      !unreadFrom(activationAtSec) &&
      !queueDelegated
    ) {
      return {
        outcome: "recovered",
        reason: "subsequent-executions-confirmed",
        ...(candidate.degradedReason ? { degradedReason: candidate.degradedReason } : {}),
      };
    }
    return { ...inspect(candidate), ...(candidate.degradedReason ? { degradedReason: candidate.degradedReason } : {}), passedAfter };
  }
  const first = graded.find(attributed);
  // A recent activation's first execution must lie in read rows, not between split pages.
  if (mode === "first" && gap && gap.to >= activationAtSec && gap.from <= (first?.startedAt ?? window.until - 1)) {
    return { outcome: "unavailable", reason: "cron-runs-truncated" };
  }
  if (!first && excused.length) return excuse(excused.at(-1)!)!;
  let verdict = first ? inspect(first) : evaluate(undefined);
  if (first && verdict.outcome === "passed" && job === "sync-stablecoins") {
    const payload = input.publishedStablecoins;
    const generation = isRecord(payload) && isRecord(payload._meta) ? payload._meta.updatedAt : null;
    if (!isTimestamp(generation) || generation > input.nowSec) {
      return { outcome: "unavailable", reason: "publication-input-unavailable" };
    }
    verdict = evaluate(first, true);
    const firstGeneration = first.metadata.syncStartSec;
    if (verdict.reason === "publication-generation-unconfirmed" && isTimestamp(firstGeneration) &&
        firstGeneration >= activationAtSec && generation > firstGeneration) {
      // The hourly reader can see a later generation from the same version.
      const publisher = attempts.find((attempt) => attempt.metadata.syncStartSec === generation && attempt.status === "ok" &&
        attempt.metadata.workerVersion === workerVersion);
      if (publisher) verdict = evaluate(publisher, true);
      else if (!window.active) {
        return unreadFrom(first.startedAt)
          ? truncated
          : { outcome: "skip", reason: "superseded-publication-advanced" };
      } else if (publicationRunUnrecorded(generation)) {
        return { outcome: "pending", reason: "publication-run-unrecorded" };
      }
    }
  }
  if (first?.degradedReason) verdict = { ...verdict, degradedReason: first.degradedReason };
  if (verdict.outcome !== "pending") return verdict;
  if (!window.active && !first && window.until <= firstScheduledOpportunity(job, activationAtSec)) {
    return { outcome: "skip", reason: "superseded-before-first-slot" };
  }
  const observedUntil = window.active ? input.nowSec : window.until;
  // A recovering deployment is timed from the start of its uninterrupted unconfirmed
  // period, never from a later unconfirmed attempt: the first attempt after its last
  // qualifying one, the slot after that one when none followed, or activation.
  // Unread rows can only move that start up to the first read attempt after them.
  let unconfirmedSince = activationAtSec;
  let recoveryGapAmbiguous = false;
  if (recovering) {
    const confirmedIndex = served.findLastIndex(qualifies);
    const confirmed = confirmedIndex >= 0 ? served[confirmedIndex] : undefined;
    if (confirmed) {
      unconfirmedSince = served[confirmedIndex + 1]?.startedAt ?? confirmed.startedAt + CRON_INTERVALS[job];
    }
    if (gap && unreadFrom(confirmed?.startedAt ?? activationAtSec)) {
      const readAfterGap = served.find((run) => run.startedAt > gap.to)?.startedAt;
      const withoutGapOverdue = observedUntil >= unconfirmedSince + CRON_INTERVALS[job] + GRACE_SEC;
      if (readAfterGap === undefined) return truncated;
      if (withoutGapOverdue && observedUntil < readAfterGap + CRON_INTERVALS[job] + GRACE_SEC) {
        recoveryGapAmbiguous = true;
      } else if (withoutGapOverdue) {
        unconfirmedSince = Math.max(unconfirmedSince, readAfterGap);
      }
    }
  }
  if (recoveryGapAmbiguous) return truncated;
  const deadline = verdict.reason === "v9-queue-publication-pending" && first
    ? first.startedAt + CRON_INTERVALS[job]
    : unconfirmedSince + CRON_INTERVALS[job] + GRACE_SEC;
  if (observedUntil >= deadline) {
    // A recent activation's confirmation (e.g. its publisher) may lie in unread rows.
    return !recovering && unreadFrom(activationAtSec) ? truncated : { ...verdict, outcome: "failed" };
  }
  return window.active ? verdict : { outcome: "skip", reason: "superseded-before-confirmation" };
}

function recurringReasons({ runs, gap }: CronEvidence, window: ServingWindow) {
  const reasons = new Set<string>();
  let streak = 0;
  let previous: CronRun | undefined;
  for (const run of runs) {
    if (run.startedAt < window.deployment.activationAtSec || run.startedAt >= window.until) continue;
    const failed = run.metadata.workerVersion === window.deployment.workerVersion &&
      ["degraded", "error", "failed"].includes(run.status);
    const consecutive = previous && previous.status === run.status && previous.degradedReason === run.degradedReason &&
      !(gap && previous.startedAt <= gap.from && run.startedAt >= gap.to);
    streak = !failed ? 0 : consecutive ? streak + 1 : 1;
    if (streak === 3) reasons.add(safeReason(run.degradedReason || run.status));
    previous = run;
  }
  return reasons;
}

// Verdicts are newest window first. Windows without a graded execution neither extend nor break the run.
function repeatedFailures(verdicts: readonly ExecutionVerdict[]): Set<ExecutionVerdict> {
  const executed = verdicts.filter(({ outcome, reason }) => outcome === "failed" || outcome === "passed" || outcome === "recovered" ||
    reason === "superseded-publication-advanced");
  const end = executed.findIndex((entry) => entry.outcome !== "failed" || entry.passedAfter ||
    entry.reason !== executed[0].reason || entry.degradedReason !== executed[0].degradedReason);
  const streak = end < 0 ? executed : executed.slice(0, end);
  return new Set(streak.length >= 3 ? streak : []);
}

export function evaluatePostDeployFirstExecutions(input: MonitorInput): Verdict {
  const jobs: JobVerdict[] = [];
  if (!isRecord(input.deployments)) return { status: "unavailable", reason: "deployment-input-unavailable", jobs, canCloseIssue: false };
  if (!isTimestamp(input.nowSec) || !Number.isSafeInteger(input.lookbackSec) ||
      input.lookbackSec < minimumLookbackSec) {
    return { status: "unavailable", reason: "watch-window-unavailable", jobs, canCloseIssue: false };
  }
  const issue = readOpenIssue(input.openIssue);
  if (!issue) return { status: "unavailable", reason: "issue-input-unavailable", jobs, canCloseIssue: false };
  const activeRecurring = new Set<string>();
  const repeatedSuperseded: string[] = [];
  const publishedGeneration = isRecord(input.publishedStablecoins) && isRecord(input.publishedStablecoins._meta)
    ? input.publishedStablecoins._meta.updatedAt : null;
  const publicationUnavailable = !isTimestamp(publishedGeneration) || publishedGeneration > input.nowSec;
  const since = input.nowSec - input.lookbackSec;
  const changed = changedCronJobs(input.changedFiles ?? []);
  const workers = trackedWorkers([...issue.jobs, ...changed, ...Object.values(input.changesBySha ?? {}).flat()]);
  for (const [worker, trackedJobs] of workers) {
    const windows = readServingWindows(input.deployments[worker], since, input.nowSec);
    if (!windows || (input.deploySha && !windows.some(w => w.deployment.deploySha === input.deploySha))) {
      for (const job of trackedJobs) jobs.push({ worker, job, deployment: null, active: true,
        outcome: "unavailable", reason: "deployment-input-unavailable" });
      continue;
    }
    const workerHasIssue = trackedJobs.some((job) => issue.jobs.includes(job));
    // Queues first: a job that a degraded delivery is graded on is then graded in every serving window.
    const gradedJobs = trackedJobs.toSorted((a, b) => Number(QUEUES.has(b)) - Number(QUEUES.has(a)));
    const delegated = new Set<Job>();
    const delegatedByWindow = new Map<ServingWindow, Set<Job>>();
    const markDelegated = (window: ServingWindow, child: Job) => {
      delegated.add(child);
      let windowSet = delegatedByWindow.get(window);
      if (!windowSet) {
        windowSet = new Set<Job>();
        delegatedByWindow.set(window, windowSet);
      }
      windowSet.add(child);
      if (!gradedJobs.includes(child)) gradedJobs.push(child);
    };
    for (const job of gradedJobs) {
      const runs = readCronRuns(input.cronRuns, job, since);
      const graded: Array<{ window: ServingWindow; verdict: ExecutionVerdict }> = [];
      for (const window of windows) {
        const sha = window.deployment.deploySha;
        if (!window.active && !delegated.has(job) && !scopedJobs.some(entry => entry.job === job && entry.required) && !issue.jobs.includes(job) &&
            !(changed.includes(job) && (!input.deploySha || input.deploySha === sha)) &&
            !(sha && input.changesBySha?.[sha]?.includes(job))) continue;
        const mode: Mode | null = window.deployment.activationAtSec >= since ? "first"
          : !window.active ? null : workerHasIssue ? "recover" : "unconfirmed";
        if (!mode) continue;
        const verdict = runs ? evaluateJob(input, job, window, runs, since, mode, delegatedByWindow.get(window)?.has(job) ?? false)
          : { outcome: "unavailable" as const, reason: "cron-runs-input-unavailable" };
        if (verdict) graded.push({ window, verdict });
        for (const child of verdict?.childJobs ?? []) {
          markDelegated(window, child);
        }
      }
      const repeated = repeatedFailures(graded.map(({ verdict }) => verdict));
      const prior = repeated.values().next().value;
      if (prior && graded.some(({ window, verdict }) => window.active && verdict.outcome === "pending")) {
        repeatedSuperseded.push(`${worker}:${job}:${safeReason(prior.degradedReason || prior.reason)}`);
      }
      for (const { window, verdict } of graded) {
        // Keep recurrence evidence without re-filing an incident for a replaced version.
        const outcome = !window.active && (verdict.outcome === "unavailable" || verdict.outcome === "failed")
          ? "superseded" : verdict.outcome;
        if (outcome === "failed" && runs) {
          if (repeated.has(verdict)) activeRecurring.add(`${worker}:${job}:${safeReason(verdict.degradedReason || verdict.reason)}`);
          for (const reason of recurringReasons(runs, window)) {
            activeRecurring.add(`${worker}:${job}:${reason}`);
          }
        }
        jobs.push({ worker, job, deployment: window.deployment, active: window.active, ...verdict, outcome });
      }
    }
  }
  // Streaks restart per deployment, so a prior marker stays until the active version passes
  // or the job is no longer tracked. Known outages, added below, are not execution evidence.
  for (const key of issue.recurring ?? []) {
    const [markerWorker, markerJob] = key.split(":", 2);
    if (jobs.some((entry) => entry.active && entry.worker === markerWorker && entry.job === markerJob &&
      entry.outcome !== "passed" && entry.outcome !== "recovered")) {
      activeRecurring.add(key);
    }
  }
  for (const row of input.knownOutages ?? KNOWN_OUTAGES) {
    if (!scopedJobs.some(({ key }) => key === `${row.worker}:${row.job}`)) throw new Error(`Unknown outage job ${row.worker}:${row.job}`);
    if (isExpired(row, input.nowSec)) jobs.push({ worker: row.worker, job: row.job, deployment: null, active: true,
      outcome: "failed", reason: "known-outage-expired", degradedReason: row.reason });
  }
  const nextIssue: Issue = { ...issue, recurring: [...activeRecurring] };
  const reason = publicationUnavailable ? "publication-input-unavailable"
    : input.diffUnavailable ? "deployment-diff-unavailable" : undefined;
  const affectedJobs = workers
    .filter(([, tracked]) => tracked.some((job) => issue.jobs.includes(job)))
    .flatMap(([, tracked]) => tracked.filter(job => issue.jobs.includes(job) ||
      (!QUEUES.has(job) && jobs.some(entry => entry.active && entry.job === job))));
  const unresolved = affectedJobs.filter(job => !jobs.some(entry => entry.active && entry.job === job &&
    (entry.outcome === "passed" || entry.outcome === "recovered")));
  const status = jobs.some(({ outcome }) => outcome === "failed") ? "failed"
    : reason || jobs.some(({ outcome }) => outcome === "unavailable") ? "unavailable"
    : unresolved.length || jobs.some(({ outcome }) => outcome === "pending") ? "pending"
    : jobs.some(entry => entry.active && entry.outcome === "recovered") ? "recovered"
    : jobs.some(({ outcome }) => outcome === "passed") ? "passed" : "skip";
  // A pending rollout on a different Worker still warns, but cannot hold a recovered incident open.
  const canCloseIssue = affectedJobs.length > 0 && !unresolved.length && status !== "failed" && status !== "unavailable";
  const pendingWarning = status === "pending"
    ? "First execution pending." +
      (repeatedSuperseded.length ? ` Repeated superseded failures: ${repeatedSuperseded.join(", ")}.` : "") +
      (issue.jobs.length && !canCloseIssue ? ` Open failure scope retained: ${issue.jobs.join(", ")}.` : "")
    : undefined;
  return { status, jobs, issue: nextIssue, canCloseIssue, pendingWarning, ...(reason ? { reason } : {}) };
}

function safeReason(value: string) {
  return value.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 160);
}

export function renderPostDeployFirstExecutionSummary(verdict: Verdict, nowSec: number): string {
  const lines = [`Post-deploy first-execution verdict: **${verdict.status}**`, ""];
  if (verdict.reason) lines.push(`Reason: \`${verdict.reason}\``, "");
  if (verdict.pendingWarning) lines.push(verdict.pendingWarning, "");
  if (verdict.status === "failed") {
    const failures = verdict.jobs.filter(({ outcome }) => outcome === "failed");
    const failedJobs = new Set([...(verdict.issue?.jobs ?? []), ...failures.map(({ job }) => job)]);
    const shas = [...new Set(failures.map(({ deployment }) => deployment?.deploySha))];
    lines.push(
      `Due: ${verdict.issue?.due ?? new Date((nowSec + 86_400) * 1000).toISOString().slice(0, 10)}`,
      `Origin: ${shas.map((sha) => sha ? `\`${sha}\`` : "Worker deploy SHA unavailable").join(", ")}`,
      "[First-execution runbook](https://github.com/TokenBrice/pharos-watch/blob/main/docs/deployment-process.md#independent-production-monitors)",
      ...Array.from(new Set(verdict.issue?.recurring), key => `<!-- recurring: ${key} -->\nRecurring failure: \`${key}\``),
      "Check: Run Cron Liveness Monitor (mode=post-deploy) on main and review the per-job verdicts.",
      "Done when: The monitor confirms the tracked executions for the affected jobs on the active Worker versions.",
      `<!-- post-deploy-failed-jobs: ${scopedJobs.filter(({ job }) => failedJobs.has(job)).map(({ key }) => key).join(" ")} -->`,
      "",
    );
  }
  if (verdict.jobs.length > 0) {
    lines.push(
      "| Worker | Version | Deploy SHA | Activation (UTC) | Job | Outcome | Reason |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...verdict.jobs.map(({ worker, deployment, job, outcome, reason, degradedReason }) =>
        `| ${worker} | ${deployment?.workerVersion ?? "—"} | ` +
        `${deployment ? deployment.deploySha ?? "Worker deploy SHA unavailable" : "—"} | ` +
        `${deployment ? new Date(deployment.activationAtSec * 1000).toISOString() : "—"} | ${job} | ${outcome} | \`${reason}\`` +
        `${degradedReason ? ` (degraded_reason: \`${safeReason(degradedReason)}\`)` : ""} |`),
      "",
    );
  }
  return lines.join("\n");
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

function readJson(directory: string, file: string): unknown {
  try { return parseJson(readFileSync(join(directory, file), "utf8")); } catch { return undefined; }
}

export async function collectPostDeployCloudflareEvidence(
  directory: string,
  deploySha?: string,
  changedFiles: string[] = [],
  options: { fetchImpl?: typeof fetch; nowSec?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const baseFetch = options.fetchImpl ?? fetch;
  const fetchRead: typeof fetch = (url, init) => baseFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
  const histories = await Promise.all(workerNames.map(async (worker) =>
    [worker, await fetchWorkerDeployments(env, fetchRead, worker).catch(() => null)] as const));
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const since = nowSec - LOOKBACK_SEC;
  const changesBySha: Record<string, string[]> = {};
  const inspected = new Set<string>();
  let diffUnavailable = false;
  for (const [, history] of histories) {
    const windows = readServingWindows(history, since, nowSec) ?? [];
    for (const [index, { deployment }] of windows.entries()) {
      const sha = deployment.deploySha;
      if (!sha) continue;
      const base = windows[index + 1]?.deployment.deploySha ?? sha + "^1";
      const range = `${base}..${sha}`;
      if (inspected.has(range)) continue;
      inspected.add(range);
      let paths: string;
      try {
        paths = execFileSync("git", ["diff", "--name-only", base, sha, "--", "worker/src"], {
          encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        // Preserve other windows and required-job evidence without certifying an unknown scope.
        diffUnavailable = true;
        console.warn(`Deployment diff unavailable for ${range}`);
        continue;
      }
      changesBySha[sha] = [...new Set([...(changesBySha[sha] ?? []), ...changedCronJobs(paths.split("\n"))])];
    }
  }
  const issue = readOpenIssue(readJson(directory, "issue.json"));
  const workers = new Map(trackedWorkers([...Object.values(changesBySha).flat(), ...changedCronJobs(changedFiles), ...(issue?.jobs ?? [])]));
  const cronRuns: Partial<Record<Job, unknown>> = {};
  try {
    const id = resolveD1DatabaseId(env);
    const accountId = env.CLOUDFLARE_ACCOUNT_ID;
    const token = env.CLOUDFLARE_API_TOKEN;
    if (id && accountId && token) {
      const query = async (
        job: Job,
        bound: number,
        mode: "since-asc" | "since-desc" | "pre-deploy",
      ): Promise<unknown[] | null> => {
        const limit = mode === "pre-deploy" ? PRE_DEPLOY_BASELINE_LIMIT : ROW_LIMIT;
        const sql = job === "pharos-reserve-continuation"
          ? (mode === "since-asc"
            ? "SELECT rowid AS id, ? AS job, delivery_id, started_at, worker_version, metadata, CASE WHEN state = 'finished' THEN (finished_at - started_at) * 1000 ELSE 0 END AS duration_ms, CASE WHEN state = 'finished' THEN result_status WHEN deadline_ms < unixepoch() * 1000 THEN 'error' ELSE 'running' END AS status, NULL AS degraded_reason FROM reserve_continuation_executions WHERE started_at >= ? ORDER BY started_at ASC, rowid ASC LIMIT ?"
            : mode === "since-desc"
              ? "SELECT rowid AS id, ? AS job, delivery_id, started_at, worker_version, metadata, CASE WHEN state = 'finished' THEN (finished_at - started_at) * 1000 ELSE 0 END AS duration_ms, CASE WHEN state = 'finished' THEN result_status WHEN deadline_ms < unixepoch() * 1000 THEN 'error' ELSE 'running' END AS status, NULL AS degraded_reason FROM reserve_continuation_executions WHERE started_at >= ? ORDER BY started_at DESC, rowid DESC LIMIT ?"
              : "SELECT rowid AS id, ? AS job, delivery_id, started_at, worker_version, metadata, CASE WHEN state = 'finished' THEN (finished_at - started_at) * 1000 ELSE 0 END AS duration_ms, CASE WHEN state = 'finished' THEN result_status WHEN deadline_ms < unixepoch() * 1000 THEN 'error' ELSE 'running' END AS status, NULL AS degraded_reason FROM reserve_continuation_executions WHERE started_at < ? AND state = 'finished' AND finished_at IS NOT NULL AND finished_at < ? ORDER BY started_at DESC, rowid DESC LIMIT ?")
          : job === "pharos-v9-continuation"
            ? (mode === "since-asc"
              ? "SELECT rowid AS id, ? AS job, delivery_id, started_at, worker_version, metadata, CASE WHEN state = 'finished' THEN (finished_at - started_at) * 1000 ELSE 0 END AS duration_ms, CASE WHEN state = 'finished' THEN result_status WHEN deadline_ms < unixepoch() * 1000 THEN 'error' ELSE 'running' END AS status, failure_reason AS degraded_reason FROM v9_eval_queue_executions WHERE started_at >= ? ORDER BY started_at ASC, rowid ASC LIMIT ?"
              : mode === "since-desc"
                ? "SELECT rowid AS id, ? AS job, delivery_id, started_at, worker_version, metadata, CASE WHEN state = 'finished' THEN (finished_at - started_at) * 1000 ELSE 0 END AS duration_ms, CASE WHEN state = 'finished' THEN result_status WHEN deadline_ms < unixepoch() * 1000 THEN 'error' ELSE 'running' END AS status, failure_reason AS degraded_reason FROM v9_eval_queue_executions WHERE started_at >= ? ORDER BY started_at DESC, rowid DESC LIMIT ?"
                : "SELECT rowid AS id, ? AS job, delivery_id, started_at, worker_version, metadata, CASE WHEN state = 'finished' THEN (finished_at - started_at) * 1000 ELSE 0 END AS duration_ms, CASE WHEN state = 'finished' THEN result_status WHEN deadline_ms < unixepoch() * 1000 THEN 'error' ELSE 'running' END AS status, failure_reason AS degraded_reason FROM v9_eval_queue_executions WHERE started_at < ? AND state = 'finished' AND finished_at IS NOT NULL AND finished_at < ? ORDER BY started_at DESC, rowid DESC LIMIT ?")
            : job === "compute-safety-score-v9"
              ? (mode === "since-asc"
                ? "SELECT c.id, c.job, c.started_at, c.duration_ms, c.status, c.degraded_reason, c.metadata, c.worker_version, c.productive, v.state AS v9_state, v.worker_version AS v9_worker_version, v.publication_generation_id AS v9_generation, v.finished_at AS v9_finished_at FROM cron_runs c LEFT JOIN v9_eval_runs v ON v.run_id = CASE WHEN json_valid(c.metadata) THEN coalesce(json_extract(c.metadata, '$.runId'), json_extract(c.metadata, '$.queueRunId')) END WHERE c.job = ? AND c.started_at >= ? ORDER BY c.started_at ASC, c.id ASC LIMIT ?"
                : mode === "since-desc"
                  ? "SELECT c.id, c.job, c.started_at, c.duration_ms, c.status, c.degraded_reason, c.metadata, c.worker_version, c.productive, v.state AS v9_state, v.worker_version AS v9_worker_version, v.publication_generation_id AS v9_generation, v.finished_at AS v9_finished_at FROM cron_runs c LEFT JOIN v9_eval_runs v ON v.run_id = CASE WHEN json_valid(c.metadata) THEN coalesce(json_extract(c.metadata, '$.runId'), json_extract(c.metadata, '$.queueRunId')) END WHERE c.job = ? AND c.started_at >= ? ORDER BY c.started_at DESC, c.id DESC LIMIT ?"
                  : "SELECT c.id, c.job, c.started_at, c.duration_ms, c.status, c.degraded_reason, c.metadata, c.worker_version, c.productive, v.state AS v9_state, v.worker_version AS v9_worker_version, v.publication_generation_id AS v9_generation, v.finished_at AS v9_finished_at FROM cron_runs c LEFT JOIN v9_eval_runs v ON v.run_id = CASE WHEN json_valid(c.metadata) THEN coalesce(json_extract(c.metadata, '$.runId'), json_extract(c.metadata, '$.queueRunId')) END WHERE c.job = ? AND c.started_at < ? AND c.duration_ms IS NOT NULL AND c.duration_ms >= 0 AND (c.started_at * 1000 + c.duration_ms) < (? * 1000) AND c.status IN ('ok', 'degraded', 'error', 'failed') ORDER BY c.started_at DESC, c.id DESC LIMIT ?")
              : (mode === "since-asc"
                ? "SELECT c.id, c.job, c.started_at, c.duration_ms, c.status, c.degraded_reason, c.metadata, c.worker_version, c.productive FROM cron_runs c WHERE c.job = ? AND c.started_at >= ? ORDER BY c.started_at ASC, c.id ASC LIMIT ?"
                : mode === "since-desc"
                  ? "SELECT c.id, c.job, c.started_at, c.duration_ms, c.status, c.degraded_reason, c.metadata, c.worker_version, c.productive FROM cron_runs c WHERE c.job = ? AND c.started_at >= ? ORDER BY c.started_at DESC, c.id DESC LIMIT ?"
                  : "SELECT c.id, c.job, c.started_at, c.duration_ms, c.status, c.degraded_reason, c.metadata, c.worker_version, c.productive FROM cron_runs c WHERE c.job = ? AND c.started_at < ? AND c.duration_ms IS NOT NULL AND c.duration_ms >= 0 AND (c.started_at * 1000 + c.duration_ms) < (? * 1000) AND c.status IN ('ok', 'degraded', 'error', 'failed') ORDER BY c.started_at DESC, c.id DESC LIMIT ?");
        const params = mode === "pre-deploy"
          ? [job, String(bound), String(bound), String(limit)]
          : [job, String(bound), String(limit)];
        return (await selectD1Statement({ accountId, token, databaseId: id, fetchImpl: baseFetch }, sql, params)
          .catch(() => null))?.results ?? null;
      };
      const readJobs = async (jobsOf: (worker: Worker) => Job[]) => {
        const reads = histories.flatMap(([worker, history]) => {
          const windows = readServingWindows(history, since, nowSec);
          if (!windows) return [];
          // The active deployment is always gradeable, even when it activated before the lookback.
          const oldest = windows[windows.length - 1].deployment.activationAtSec;
          return jobsOf(worker).map(job => async () => {
            try {
              const first = await query(job, oldest, "since-asc");
              const latest = first && first.length >= ROW_LIMIT ? await query(job, since, "since-desc") : [];
              const preDeploy = first && latest ? await query(job, oldest, "pre-deploy") : null;
              if (first && latest) cronRuns[job] = preDeploy ? { first, latest, preDeploy } : { first, latest };
            } catch {
              // Missing results are graded without exposing provider errors.
            }
          });
        });
        for (let i = 0; i < reads.length; i += 6) await Promise.all(reads.slice(i, i + 6).map(read => read()));
      };
      await readJobs(worker => workers.get(worker)!);
      // A degraded queue delivery is graded on its child jobs, which are not otherwise tracked.
      await readJobs(worker => [...new Set([...QUEUES].flatMap(([queue, entry]) => entry.worker !== worker ? []
        : (readCronRuns(cronRuns, queue, since)?.runs ?? []).flatMap(({ childJobs }) => childJobs)))]
        .filter(job => getCronJobMeta(job) && !workers.get(worker)!.includes(job)));
    }
  } catch {
    // A missing binding leaves the required D1 evidence unavailable.
  }
  writeFileSync(join(directory, "cloudflare.json"), JSON.stringify({
    deployments: Object.fromEntries(histories), cronRuns, deploySha, changedFiles, changesBySha, diffUnavailable, lookbackSec: LOOKBACK_SEC,
  }));
}

export function runPostDeployFirstExecutionCheck(directory: string, deploySha?: string, changedFiles?: string[]): void {
  const cloudflare = readJson(directory, "cloudflare.json");
  const evidence = isRecord(cloudflare) ? cloudflare : {};
  const nowSec = Math.floor(Date.now() / 1000);
  const openIssue = readJson(directory, "issue.json");
  const verdict = evaluatePostDeployFirstExecutions({
    deployments: evidence.deployments,
    diffUnavailable: evidence.diffUnavailable === true,
    changedFiles: changedFiles ?? (Array.isArray(evidence.changedFiles) ? evidence.changedFiles : []),
    changesBySha: evidence.changesBySha as Record<string, string[]> | undefined,
    deploySha: deploySha ?? (typeof evidence.deploySha === "string" ? evidence.deploySha : undefined),
    cronRuns: evidence.cronRuns,
    publishedStablecoins: readJson(directory, "stablecoins.json"),
    nowSec,
    lookbackSec: typeof evidence.lookbackSec === "number" ? evidence.lookbackSec : Number.NaN,
    openIssue: openIssue === undefined ? {} : openIssue,
  });
  console.log(JSON.stringify({
    ...verdict,
    summary: renderPostDeployFirstExecutionSummary(verdict, nowSec),
    recoveryComment: verdict.canCloseIssue ?
      "Recovered. The monitor confirmed the tracked executions for the affected jobs on the active Worker versions." : undefined,
  }));
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {
    "changed-files": { type: "string", multiple: true }, "deploy-sha": { type: "string" },
    execute: { type: "boolean" }, json: { type: "boolean" },
  } });
  if (values.help) return console.log("Usage: node --import tsx scripts/ci/check-post-deploy-first-execution.ts [--deploy-sha SHA] [--changed-files path,...] [--execute] [--json] (default: evaluate saved evidence)");
  const directory = process.env.POST_DEPLOY_EVIDENCE_DIR ?? ".";
  const sha = values["deploy-sha"] as string | undefined;
  if (sha && !/^[a-f0-9]{40}$/.test(sha)) throw new CliUsageError("Invalid deployment SHA");
  const files = (values["changed-files"] as string[] | undefined)?.flatMap(value => value.split(/[,\n]/));
  if (values.execute) await collectPostDeployCloudflareEvidence(directory, sha, files);
  else runPostDeployFirstExecutionCheck(directory, sha, files);
});
