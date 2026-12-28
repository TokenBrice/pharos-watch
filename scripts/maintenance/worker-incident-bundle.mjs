import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createD1Client } from "../lib/remote-d1.ts";
import { readCronDelivery } from "./cron-delivery.mjs";
import { summarizeWorkerEvidence, renderWorkerEvidenceTable } from "./worker-evidence-report.mjs";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const ARCHIVE_WORKFLOW_PATH = ".github/workflows/worker-memory-monitor.yml";
const EXPECTED_ARCHIVE_MEMBERS = ["bundle.json", "report.md"];
const GH_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

const DAY = 86400;
const LIMIT = 50000;
const WORKERS = ["stablecoin-api", "stablecoin-heavy"];
// Only known structural fields cross the artifact boundary; D1 failures add a redacted cause, never stderr/stack.
const CHILD_FIELDS = ["job", "started_at", "duration_ms", "status", "slot_started_at", "schedule_key", "invocation_id", "worker_version", "productive", "publication_count", "synthetic_reason", "child_disposition", "synthetic_invocation", "output_published_at"];
const PUBLICATION_FIELDS = ["surface", "generation_id", "state", "started_at", "published_at", "expected_rows", "published_rows"];
const pick = (row, fields) => Object.fromEntries(fields.map((key) => [key, row[key] ?? null]));
const label = (rows, reason = null) => ({ coverage: reason ? "partial" : rows.length >= LIMIT ? "partial" : "complete", reason: reason ?? (rows.length >= LIMIT ? "row-limit-reached" : null), rows });
const isArchivedSource = (source) => source !== null && typeof source === "object" && !Array.isArray(source) && typeof source.coverage === "string";
// Archived days cross an artifact boundary: reject any shape that could throw
// or misstate coverage when the archive is merged into the rolling bundle.
const isDayShard = (shard) => shard !== null && typeof shard === "object" && !Array.isArray(shard)
  && shard.schemaVersion === 1 && Number.isInteger(shard.from) && shard.to === shard.from + DAY
  && shard.sources !== null && typeof shard.sources === "object" && !Array.isArray(shard.sources)
  && Object.values(shard.sources).every(isArchivedSource);

export function assembleIncidentBundle(shards, endSec) {
  const startSec = endSec - 21 * DAY;
  const days = new Map();
  let quarantinedDayCount = 0;
  for (const shard of shards) {
    if (shard === null || typeof shard !== "object" || Array.isArray(shard)
      || !Number.isInteger(shard.from) || shard.to !== shard.from + DAY) { quarantinedDayCount += 1; continue; }
    if (shard.from < startSec || shard.to > endSec) continue;
    if (!isDayShard(shard)) { quarantinedDayCount += 1; continue; }
    days.set(shard.from, shard);
  }
  const missingDays = [];
  for (let from = startSec; from < endSec; from += DAY) if (!days.has(from)) missingDays.push(new Date(from * 1000).toISOString().slice(0, 10));
  const ordered = [...days.values()].sort((a, b) => a.from - b.from);
  const reasons = [];
  if (missingDays.length) reasons.push("daily-artifact-history-missing");
  if (quarantinedDayCount) reasons.push("archived-day-quarantined");
  return { schemaVersion: 1, from: startSec, to: endSec, days: ordered, missingDays, quarantinedDayCount,
    coverage: missingDays.length || quarantinedDayCount || ordered.some((day) => Object.values(day.sources).some((source) => source.coverage !== "complete")) ? "partial" : "complete",
    reasons,
    limitations: ["Deployment API is a bounded recent inventory, not an activation-time proof", "Delivered-to-child joins require singleton cron + scheduled time and explicit worker version; ambiguous matches remain unjoined", "Publication timestamps are evidence, not proof of child causality without a matching persisted generation", "No hot D1 retention extension; missing historical days cannot be reconstructed as success"],
  };
}

export function joinIncidentEvidence(deliveries, children, deployments, publications, scheduleDefinitions) {
  return deliveries.map((delivery) => {
    const slot = Date.parse(delivery.scheduledDatetime) / 1000;
    const scheduleKeys = Object.entries(scheduleDefinitions).filter(([, definition]) => (definition.triggerSchedules ?? [definition.schedule]).includes(delivery.cron)).map(([key]) => key);
    const peers = deliveries.filter((candidate) => candidate.scriptName === delivery.scriptName && candidate.cron === delivery.cron && candidate.scheduledDatetime === delivery.scheduledDatetime);
    const candidates = children.filter((child) => child.slot_started_at === slot && scheduleKeys.includes(child.schedule_key));
    const childInvocations = candidates.map((child) => child.invocation_id ?? child.synthetic_invocation);
    const childVersions = candidates.map((child) => child.worker_version);
    const fullyIdentified = [...childInvocations, ...childVersions].every((value) => typeof value === "string" && value.trim().length > 0);
    const invocationIds = new Set(childInvocations);
    const versions = new Set(childVersions);
    const matchedDeployment = deployments.filter((deployment) => deployment.scriptName === delivery.scriptName && Array.isArray(deployment.versions)
      && deployment.versions.some((version) => versions.has(version?.version_id)));
    const joined = fullyIdentified && peers.length === 1 && scheduleKeys.length === 1 && invocationIds.size === 1 && versions.size === 1
      && matchedDeployment.length === 1 && typeof matchedDeployment[0].id === "string" && matchedDeployment[0].id.trim().length > 0
      && matchedDeployment[0].versions.length === 1 && matchedDeployment[0].versions[0].percentage === 100;
    return { ...delivery, join: joined ? "singleton-version-match" : "unattributed", reason: joined ? null : "missing-or-ambiguous-identity",
      deployment: joined ? matchedDeployment[0].id : null, invocationId: joined ? [...invocationIds][0] : null,
      children: joined ? candidates : [],
      publications: joined ? publications.filter((publication) => candidates.some((child) => child.output_published_at != null && publication.published_at === child.output_published_at))
        .map((publication) => ({ ...publication, correlation: "timestamp-only-not-causal-proof" })) : [],
    };
  });
}

/**
 * @param {{ outDir?: string, archiveDir?: string, database?: string, remote?: boolean }} args
 * @param {{ env?: Record<string, string | undefined>, now?: Date, query?: (sql: string) => Array<Record<string, unknown>>, fetchImpl?: typeof fetch, deliveryReader?: (input: Record<string, unknown>) => Promise<unknown> }} [options]
 */
export async function captureWorkerIncidentBundle(args, { env = process.env, now = new Date(), query, fetchImpl = fetch, deliveryReader = readCronDelivery } = {}) {
  const to = Math.floor(now.getTime() / 1000 / DAY) * DAY;
  const from = to - DAY;
  const outDir = resolve(args.outDir ?? "agents/worker-incidents");
  mkdirSync(outDir, { recursive: true });
  const sources = {};
  let collectionFailed = false;
  query ??= (sql) => createD1Client(args.database, { target: args.remote ? "remote" : "local", maxBuffer: 64 * 1024 * 1024 }).query(sql);
  const select = (key, sql, fields) => {
    try { const rows = query(sql).map((row) => pick(row, fields)); sources[key] = label(rows); return rows; }
    catch (error) {
      const detail = error && typeof error === "object" ? error : {};
      const classification = error instanceof Error ? error.message.match(/\b(?:7429|7500|overloaded|timeout|D1_ERROR)\b/i)?.[0].toLowerCase() : undefined;
      let cause = [error instanceof Error ? error.name : "UnknownError",
        Number.isInteger(detail.status) ? `status=${detail.status}` : null,
        typeof detail.signal === "string" && /^SIG[A-Z]+$/.test(detail.signal) ? `signal=${detail.signal}` : null,
        classification ? `classification=${classification}` : null].filter(Boolean).join("; ");
      for (const [name, value] of Object.entries(env)) if (/TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL|AUTH/i.test(name) && value) cause = cause.replaceAll(value, "[redacted]");
      cause = cause.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/[\r\n]/g, " ").slice(0, 1000);
      sources[key] = { ...label([], `${key}-read-failed`), cause };
      collectionFailed = true; return [];
    }
  };
  // The started_at range makes the day an index seek instead of a full cron_runs scan (5.5 s of D1 on
  // 2026-11-12). A child starts after its slot, and for the scheduled capture the upper bound lies in the
  // future, so nothing already recorded falls outside it; only a historical replay window could.
  const children = select("children", `SELECT job, started_at, duration_ms, status, slot_started_at, schedule_key, invocation_id, worker_version, productive, publication_count,
    CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.reason') END AS synthetic_reason,
    CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.childDisposition') END AS child_disposition,
    CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.slotOwner') END AS synthetic_invocation,
    CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.outputPublishedAt') END AS output_published_at
    FROM cron_runs WHERE started_at >= ${from - 3600} AND started_at < ${to + DAY}
      AND COALESCE(slot_started_at, started_at) >= ${from} AND COALESCE(slot_started_at, started_at) < ${to}
    ORDER BY COALESCE(slot_started_at, started_at), job LIMIT ${LIMIT}`, CHILD_FIELDS);
  const publications = [
    ...select("surfacePublications", `SELECT surface, generation_id, state, started_at, published_at, expected_rows, published_rows FROM surface_publication_generations WHERE started_at >= ${from} AND started_at < ${to} ORDER BY started_at LIMIT ${LIMIT}`, PUBLICATION_FIELDS),
    ...select("dexPublications", `SELECT 'dex-liquidity' AS surface, generation_id, state, started_at, published_at, expected_row_count AS expected_rows, current_row_count AS published_rows FROM dex_liquidity_publication_generations WHERE started_at >= ${from} AND started_at < ${to} ORDER BY started_at LIMIT ${LIMIT}`, PUBLICATION_FIELDS),
    ...select("yieldPublications", `SELECT 'yield-rankings' AS surface, generation_id, state, started_at, published_at, ranking_count AS published_rows FROM yield_publication_generations WHERE started_at >= ${from} AND started_at < ${to} ORDER BY started_at LIMIT ${LIMIT}`, PUBLICATION_FIELDS),
  ];
  const deliveries = [];
  const deployments = [];
  for (const scriptName of WORKERS) {
    try {
      const result = await deliveryReader({ minutes: 1440, now: new Date(to * 1000), token: env.CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN, accountId: env.CLOUDFLARE_ACCOUNT_ID, scriptName, fetchImpl });
      const rows = result.rows.filter((row) => Date.parse(row.scheduledDatetime) >= from * 1000 && Date.parse(row.scheduledDatetime) < to * 1000)
        .map((row) => ({ ...pick(row, ["datetime", "scheduledDatetime", "cron", "status", "cpuTimeUs"]), scriptName }));
      sources[`deliveries:${scriptName}`] = label(rows); deliveries.push(...rows);
    } catch { sources[`deliveries:${scriptName}`] = label([], "scheduled-invocations-unavailable"); collectionFailed = true; }
    try {
      if (!env.CLOUDFLARE_API_TOKEN || !/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")) throw new Error();
      const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${scriptName}/deployments`, {
        headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, redirect: "error", signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      const body = await response.json();
      if (body.success !== true || !Array.isArray(body.result?.deployments)) throw new Error();
      const rows = body.result.deployments.slice(0, 100).map((row) => ({ ...pick(row, ["id", "created_on"]), scriptName,
        versions: (row.versions ?? []).map((version) => pick(version, ["version_id", "percentage"])) }));
      sources[`deployments:${scriptName}`] = label(rows, "recent-inventory-not-full-window"); deployments.push(...rows);
    } catch { sources[`deployments:${scriptName}`] = label([], "deployment-inventory-unavailable"); collectionFailed = true; }
  }
  const { CRON_SCHEDULE_DEFINITIONS } = await import("../../shared/lib/cron-jobs.ts");
  const shard = { schemaVersion: 1, from, to, capturedAt: now.toISOString(), sources,
    chains: joinIncidentEvidence(deliveries, children, deployments, publications, CRON_SCHEDULE_DEFINITIONS),
    summary: summarizeWorkerEvidence(children, { publications }),
  };
  let previous = [];
  const previousPath = args.archiveDir ? resolve(args.archiveDir, "bundle.json") : null;
  if (previousPath && existsSync(previousPath)) {
    try {
      const archive = JSON.parse(readFileSync(previousPath, "utf8"));
      // A rolling archive holds at most the 21 in-window days; a longer list is
      // not a shape this producer writes, so treat it as unreadable rather than
      // merging an unbounded attacker-supplied day set.
      if (archive.schemaVersion !== 1 || !Array.isArray(archive.days) || archive.days.length > 21) throw new Error();
      previous = archive.days;
    } catch { collectionFailed = true; shard.sources.archive = label([], "previous-artifact-unreadable"); }
  }
  const bundle = assembleIncidentBundle([...previous, shard], to);
  if (bundle.quarantinedDayCount > 0) collectionFailed = true;
  writeFileSync(resolve(outDir, "bundle.json"), `${JSON.stringify(bundle)}\n`);
  writeFileSync(resolve(outDir, "report.md"), [`# Worker incident evidence (21-day bounded archive)`, "", `Coverage: **${bundle.coverage}**; missing UTC days: ${bundle.missingDays.join(", ") || "none"}${bundle.quarantinedDayCount ? `; quarantined archived days: ${bundle.quarantinedDayCount}` : ""}.`, "",
    ...bundle.limitations.map((limitation) => `- ${limitation}`), "", `## Latest captured day: ${new Date(from * 1000).toISOString().slice(0, 10)}`, "",
    renderWorkerEvidenceTable(shard.summary), "", ...Object.entries(sources).map(([key, source]) => `- ${key}: ${source.coverage}; ${source.reason ?? "bounded read complete"}; ${source.rows.length} rows`), "",
  ].join("\n"));
  return { coverage: bundle.coverage, missingDays: bundle.missingDays, quarantinedDayCount: bundle.quarantinedDayCount, collectionFailed, output: outDir };
}

export function validateArchiveProducerRun(run, { repo, artifactName, runId, headSha }) {
  return run !== null && typeof run === "object"
    && run.path === ARCHIVE_WORKFLOW_PATH
    && (run.event === "schedule" || run.event === "workflow_dispatch")
    && run.status === "completed"
    && run.conclusion !== "cancelled"
    && run.head_branch === "main"
    && run.head_sha === headSha
    && run.head_repository?.full_name === repo
    && typeof artifactName === "string"
    && artifactName.startsWith(`worker-incidents-${runId}-`);
}

/**
 * Restore the latest authenticated 21-day incident archive from GitHub Actions.
 * Authenticates the producing run before trusting any artifact so fork PRs on a
 * branch named "main" can never inject archive data. A failed run lookup throws
 * so the caller skips capture rather than overwriting the 21-day archive with a
 * 1-day window.
 * @param {{
 *   archiveDir?: string,
 *   repo?: string,
 *   ghText?: (...args: string[]) => string,
 *   ghBuffer?: (...args: string[]) => Buffer,
 *   unzipList?: (zipPath: string) => string,
 *   unzipExtract?: (zipPath: string, destDir: string) => unknown,
 *   log?: (message: string) => void,
 * }} [options]
 */
export function restorePreviousIncidentArchive({
  archiveDir,
  repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || "",
  ghText = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: GH_MAX_BUFFER_BYTES }),
  ghBuffer = (...args) => execFileSync("gh", args, { maxBuffer: GH_MAX_BUFFER_BYTES }),
  unzipList = (zipPath) => execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" }),
  unzipExtract = (zipPath, destDir) => execFileSync("unzip", ["-q", zipPath, "-d", destDir]),
  log = console.log,
} = {}) {
  assertCliUsage(typeof archiveDir === "string" && archiveDir.trim().length > 0, "--archive-dir is required with --restore-archive");
  const effectiveRepo = repo.trim();
  if (!effectiveRepo) throw new Error("GH_REPO or GITHUB_REPOSITORY is required for --restore-archive");
  const destDir = resolve(archiveDir);
  mkdirSync(destDir, { recursive: true });
  const zipPath = `${destDir}.zip`;

  const rawPages = ghText("api", "--paginate", "--slurp", `repos/${effectiveRepo}/actions/artifacts?per_page=100`);
  const pages = JSON.parse(rawPages);
  if (!Array.isArray(pages)) throw new Error("Malformed artifacts response");
  const candidates = pages
    .flatMap((page) => (Array.isArray(page?.artifacts) ? page.artifacts : []))
    .filter((artifact) => artifact?.expired === false
      && typeof artifact.name === "string"
      && artifact.name.startsWith("worker-incidents-")
      && artifact.workflow_run?.head_branch === "main"
      && Number.isSafeInteger(artifact.id)
      && Number.isSafeInteger(artifact.workflow_run?.id)
      && typeof artifact.workflow_run?.head_sha === "string")
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));

  let rejected = 0;
  let restoredArtifact = null;
  for (const candidate of candidates) {
    const runId = candidate.workflow_run.id;
    let run;
    try {
      run = JSON.parse(ghText("api", `repos/${effectiveRepo}/actions/runs/${runId}`));
    } catch {
      const msg = `::error::Could not read producing run ${runId}; refusing to start a fresh window.`;
      log(msg);
      throw new Error(msg);
    }
    if (!validateArchiveProducerRun(run, {
      repo: effectiveRepo,
      artifactName: candidate.name,
      runId,
      headSha: candidate.workflow_run.head_sha,
    })) {
      rejected += 1;
      continue;
    }
    writeFileSync(zipPath, ghBuffer("api", `repos/${effectiveRepo}/actions/artifacts/${candidate.id}/zip`));
    const members = unzipList(zipPath)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (members.length === EXPECTED_ARCHIVE_MEMBERS.length && members.every((m, i) => m === EXPECTED_ARCHIVE_MEMBERS[i])) {
      unzipExtract(zipPath, destDir);
      rmSync(zipPath, { force: true });
      restoredArtifact = { id: candidate.id, name: candidate.name, runId };
      break;
    }
    rmSync(zipPath, { force: true });
    rejected += 1;
  }

  if (!restoredArtifact && rejected > 0) {
    log(`::warning::Ignored ${rejected} incident artifact(s) that failed producer authentication or archive validation; starting a fresh 21-day window.`);
  }
  return { restored: restoredArtifact !== null, artifact: restoredArtifact, rejected };
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {
    database: { type: "string", default: "stablecoin-db" }, local: { type: "boolean" },
    "out-dir": { type: "string" }, "archive-dir": { type: "string" },
    "restore-archive": { type: "boolean" },
  } });
  if (writeCliHelpIfRequested(values, "Usage: npm run ops:worker-incidents -- [--database <name>] [--local] [--out-dir <path>] [--archive-dir <path>]\n       npm run ops:worker-incidents -- --restore-archive --archive-dir <path>\nCapture yesterday and roll forward a bounded 21-day read-only incident evidence archive.")) return;
  if (values["restore-archive"] === true) {
    const result = restorePreviousIncidentArchive({ archiveDir: values["archive-dir"] });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const result = await captureWorkerIncidentBundle({
    database: values.database, remote: values.local !== true,
    outDir: values["out-dir"], archiveDir: values["archive-dir"],
  });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.collectionFailed ? 1 : 0;
}, { label: "Worker incident evidence" });
