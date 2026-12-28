#!/usr/bin/env node

import { HealthResponseSchema } from "../../shared/types/status/public-health.ts";
import { StatusHistoryResponseSchema, StatusResponseSchema } from "../../shared/types/status/response.ts";
import { createD1Client, sqlString } from "../lib/remote-d1.ts";
import { selectD1, D1_QUERIES } from "./ops-d1.ts";
import { collectWorkerHttpProbes } from "../lib/worker-http-probes.mts";
import { summarizeWorkerEvidence, renderWorkerEvidenceTable } from "./worker-evidence-report.mjs";
import { parseStrictCliArgs, parseCliInteger, runDirectCli } from "../lib/cli-args.mjs";

export const WORKER_WATCH_DEFAULTS = Object.freeze({
  database: "stablecoin-db",
  apiUrl: "https://api.pharos.watch",
  adminApiUrl: "https://ops-api.pharos.watch",
  sinceMinutes: 180,
  limit: 80,
  metadataBytes: 800,
  maxBufferMb: 32,
});

export const WORKER_WATCH_OPTION_SCHEMA = Object.freeze([
  ["--database", "database", "value"], ["--since-minutes", "sinceMinutes", "integer"],
  ["--limit", "limit", "integer"], ["--api-url", "apiUrl", "value"],
  ["--admin-api-url", "adminApiUrl", "value"], ["--metadata-bytes", "metadataBytes", "integer"],
  ["--include-full-metadata", "includeFullMetadata", "boolean"], ["--include-status", "includeStatus", "boolean"],
  ["--include-status-history", "includeStatusHistory", "boolean"],
  ["--cf-access-client-id", "cfAccessClientId", "value"],
  ["--cf-access-client-secret", "cfAccessClientSecret", "value"],
  ["--max-buffer-mb", "maxBufferMb", "integer"], ["--json", "json", "boolean"],
  ["--execute", "execute", "boolean"], ["--skip-health", "skipHealth", "boolean"],
  ["--local", "remote", "false"],
]);

function usage() {
  return [
    "Usage: node --import tsx scripts/maintenance/watch-worker-cron.mjs [options]",
    "",
    "Read-only Worker cron watcher for recent cron_runs, fenced slots, leases, progress rows, and public health.",
    "",
    "Options:",
    "  --database <name>        D1 database name (default: stablecoin-db)",
    "  --since-minutes <n>      Recent cron_runs lookback window (default: 180)",
    "  --limit <n>              Maximum recent cron_runs rows (default: 80)",
    "  --api-url <url>          Public API origin for /api/health (default: https://api.pharos.watch)",
    "  --admin-api-url <url>    Admin API origin for /api/status* (default: https://ops-api.pharos.watch)",
    "  --metadata-bytes <n>     Metadata preview bytes for D1 rows (default: 800)",
    "  --include-full-metadata  Select full metadata blobs instead of bounded previews",
    "  --include-status         Fetch /api/status in addition to /api/health",
    "  --include-status-history Fetch /api/status-history in addition to /api/health",
    "  --cf-access-client-id <v> Cloudflare Access service token client id (or CF_ACCESS_CLIENT_ID)",
    "  --cf-access-client-secret <v> Cloudflare Access service token secret (or CF_ACCESS_CLIENT_SECRET)",
    "  --max-buffer-mb <n>      Max stdout buffer for wrangler D1 queries (default: 32)",
    "  --local                  Use local D1 instead of --remote",
    "  --execute                Perform remote reads (default is a dry run)",
    "  --skip-health            Do not fetch /api/health",
    "  --json                   Print JSON only",
    "  --help                   Show this help",
  ].join("\n");
}

export function parseWorkerWatchArgs(argv) {
  const args = {
    ...WORKER_WATCH_DEFAULTS,
    remote: true,
    json: false,
    skipHealth: false,
    includeStatus: false,
    includeStatusHistory: false,
    includeFullMetadata: false,
    cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID ?? "",
    cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET ?? "",
  };

  const { values } = parseStrictCliArgs(argv, {
    options: Object.fromEntries(WORKER_WATCH_OPTION_SCHEMA.map(([flag, , kind]) => [
      flag.slice(2), { type: kind === "boolean" || kind === "false" ? "boolean" : "string" },
    ])),
  });
  if (values.help) {
    console.log(usage());
    process.exit(0);
  }
  for (const [flag, key, kind] of WORKER_WATCH_OPTION_SCHEMA) {
    const value = values[flag.slice(2)];
    if (value === undefined) continue;
    args[key] = kind === "false" ? false : kind === "integer"
      ? parseCliInteger(value, { name: flag, min: 1 }) : value;
  }

  return args;
}

function d1Select(args, sql) {
  if (args.remote && args.database === WORKER_WATCH_DEFAULTS.database &&
      process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_D1_DATABASE_ID && process.env.CLOUDFLARE_API_TOKEN) {
    return selectD1(sql);
  }
  return createD1Client(args.database, {
    maxBuffer: Math.floor(args.maxBufferMb * 1024 * 1024),
    target: args.remote ? "remote" : "local",
  }).query(sql);
}

function errorMessage(error) {
  const value = error && typeof error === "object" ? error : {};
  const stderr = "stderr" in value ? value.stderr : null;
  if (Buffer.isBuffer(stderr) && stderr.length > 0) return stderr.toString("utf8").trim().slice(0, 1000);
  if (typeof stderr === "string" && stderr.length > 0) return stderr.trim().slice(0, 1000);
  if (error instanceof Error) return error.message.slice(0, 1000);
  return String(error).slice(0, 1000);
}

/** Fixed labels only: raw Wrangler output can carry account IDs, SQL and local paths. */
const D1_ERROR_CLASSES = [
  ["overloaded", /D1 DB is overloaded|Requests queued for too long|consumed within a 10 second window|long-running import/i],
  ["missing-schema", /no such (?:table|column)/i],
  ["authentication", /authentication error|not logged in|unauthorized|forbidden|CLOUDFLARE_API_TOKEN/i],
  ["timeout", /timed? ?out|ETIMEDOUT|exceeded timeout/i],
  ["network", /network connection lost|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN/i],
  ["invalid-response", /d1-(?:envelope|result)-|unexpected (?:token|end of JSON)/i],
];

function d1ErrorClass(error) {
  const streams = error && typeof error === "object" ? [error.code, error.stderr, error.stdout] : [];
  const text = [error instanceof Error ? error.message : error, ...streams].filter((part) => part != null).map(String).join("\n");
  return D1_ERROR_CLASSES.find(([, pattern]) => pattern.test(text))?.[0] ?? "unclassified";
}

function isMissingTableMessage(message, table) {
  const normalized = String(message).toLowerCase();
  return normalized.includes("no such table") && normalized.includes(String(table).toLowerCase());
}

export function missingOptionalArtifactGap(descriptor) {
  return {
    artifact: descriptor.artifact,
    table: descriptor.table,
    code: "missing_table",
    severity: "info",
    optional: true,
    message: `Optional D1 artifact table ${descriptor.table} is not present. Deploy the rollout migration, or ignore until this telemetry surface is enabled.`,
  };
}

export function classifyArtifactFailure(descriptor, message) {
  const missingTable = descriptor.table ? isMissingTableMessage(message, descriptor.table) : false;
  return {
    artifact: descriptor.artifact,
    table: descriptor.table ?? null,
    code: missingTable ? "missing_table" : "query_failed",
    severity: missingTable && descriptor.optionalMissing ? "info" : "warning",
    optional: Boolean(descriptor.optionalMissing),
    message: String(message).slice(0, 1000),
  };
}

async function loadExistingTables(args, tables, select = d1Select) {
  if (tables.length === 0) return { tables: new Set(), error: null };
  const tableList = tables.map((table) => sqlString(table)).join(", ");
  try {
    const rows = await select(
      args,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tableList})`,
    );
    return {
      tables: new Set(rows.map((row) => row.name).filter((name) => typeof name === "string")),
      error: null,
    };
  } catch (error) {
    return { tables: null, error: errorMessage(error) };
  }
}

async function optionalD1Select(args, descriptor, existingTables = null, select = d1Select) {
  if (descriptor.optionalMissing && descriptor.table && existingTables?.tables) {
    if (!existingTables.tables.has(descriptor.table)) {
      return { rows: [], error: null, gap: missingOptionalArtifactGap(descriptor) };
    }
  }
  if (descriptor.optionalMissing && descriptor.table && existingTables?.error) {
    const gap = classifyArtifactFailure(descriptor, existingTables.error);
    return { rows: [], error: existingTables.error, gap };
  }

  try {
    return { rows: await select(args, descriptor.sql), error: null, gap: null };
  } catch (error) {
    const message = errorMessage(error);
    const gap = classifyArtifactFailure(descriptor, message);
    return {
      rows: [],
      error: gap.code === "missing_table" && gap.optional ? null : message,
      gap,
    };
  }
}

async function fetchProbes(args) {
  return collectWorkerHttpProbes({ ...args, timeoutMs: 30_000 }, {
    includeHealth: !args.skipHealth,
    includeStatus: args.includeStatus,
    includeStatusHistory: args.includeStatusHistory,
  });
}

function summarizeRuns(runs) {
  const byStatus = new Map();
  for (const run of runs) {
    byStatus.set(run.status, (byStatus.get(run.status) ?? 0) + 1);
  }
  return Object.fromEntries([...byStatus.entries()].sort(([left], [right]) => String(left).localeCompare(String(right))));
}

function formatAge(epochSec, nowSec) {
  if (typeof epochSec !== "number") return "unknown";
  const age = Math.max(0, nowSec - epochSec);
  if (age < 120) return `${age}s`;
  if (age < 7200) return `${Math.round(age / 60)}m`;
  return `${Math.round(age / 3600)}h`;
}

function printHuman(report) {
  const nowSec = Math.floor(Date.now() / 1000);
  console.log(`Worker cron watch (${report.scope})`);
  console.log(`Health: ${report.probes.health ? `${report.probes.health.status} ${report.probes.health.payload?.status ?? ""}`.trim() : "skipped"}`);
  if (report.probes.status) {
    console.log(`Status: ${report.probes.status.status} ${report.probes.status.payload?.overallStatus ?? report.probes.status.payload?.status ?? ""}`.trim());
  }
  if (report.probes.statusHistory) {
    console.log(`Status history: ${report.probes.statusHistory.status}`);
  }
  if (report.truncated.length) console.warn("Truncated (counts cover shown rows only):", report.truncated.join(", "));
  for (const error of report.probeErrors) console.error(error);
  console.log("Unfinished Queue executions:", report.queueBacklog ?? "unavailable");
  console.log(`Recent runs: ${report.recentRuns.length} rows, status counts ${JSON.stringify(report.runStatusCounts)}`);
  console.log(renderWorkerEvidenceTable(report.runEvidence ?? summarizeWorkerEvidence(report.recentRuns, report.publicationGenerations)));

  const notableRuns = report.recentRuns
    .filter((run) => run.status !== "ok")
    .slice(0, 12);
  if (notableRuns.length > 0) {
    console.log("");
    console.log("Recent non-ok cron_runs:");
    for (const run of notableRuns) {
      console.log(`- ${run.job}: ${run.status} ${formatAge(run.started_at, nowSec)} ago${run.error ? ` (${String(run.error).slice(0, 120)})` : ""}`);
    }
  }

  const runningSlots = report.slots.filter((slot) => slot.state === "running");
  if (runningSlots.length > 0) {
    console.log("");
    console.log("Running slots:");
    for (const slot of runningSlots) {
      console.log(`- ${slot.slot_key}@${slot.slot_started_at}: owner=${slot.execution_owner}, updated ${formatAge(slot.updated_at, nowSec)} ago`);
    }
  }

  if (report.progress.length > 0) {
    console.log("");
    console.log("Progress rows:");
    for (const row of report.progress.slice(0, 12)) {
      const count = row.items_total != null ? ` ${row.items_done ?? 0}/${row.items_total}` : "";
      console.log(`- ${row.job}: ${row.stage ?? "unknown"}${count}, updated ${formatAge(row.updated_at, nowSec)} ago`);
    }
  }

  if (report.artifactGaps?.length > 0) {
    console.log("");
    console.log("Artifact gaps:");
    for (const gap of report.artifactGaps) {
      const label = gap.optional && gap.code === "missing_table" ? "optional artifact gap" : "artifact gap";
      console.log(`- ${gap.artifact}: ${label} ${gap.code} (${gap.message})`);
    }
  }

  const expiredLeases = report.leases.filter((lease) => typeof lease.lease_until === "number" && lease.lease_until < nowSec);
  if (expiredLeases.length > 0) {
    console.log("");
    console.log("Expired leases:");
    for (const lease of expiredLeases) {
      console.log(`- ${lease.job}: owner=${lease.lease_owner}, expired ${formatAge(lease.lease_until, nowSec)} ago`);
    }
  }
}

function metadataSelect(args, columnName) {
  if (args.includeFullMetadata) {
    return `${columnName}, length(CAST(${columnName} AS BLOB)) AS metadata_bytes`;
  }
  return `length(CAST(${columnName} AS BLOB)) AS metadata_bytes, substr(${columnName}, 1, ${Math.floor(args.metadataBytes)}) AS metadata_preview`;
}

export function workerProbeErrors(probes) {
  const schemas = { health: HealthResponseSchema, status: StatusResponseSchema, statusHistory: StatusHistoryResponseSchema };
  return Object.entries(probes).filter(([name, probe]) => !probe.ok || !schemas[name]?.safeParse(probe.payload).success)
    .map(([name, probe]) => `${name}: HTTP ${probe.status} unavailable or invalid response`);
}

export async function collectWorkerCronSnapshot(args, {
  select = d1Select,
  probeCollector = fetchProbes,
  now = () => new Date(),
} = {}) {
  const sinceSec = Math.floor(args.sinceMinutes * 60);
  const limit = Math.floor(args.limit);
  const metadataBytes = Math.floor(args.metadataBytes);

  const truncatePreview = (row) => {
    if (typeof row.metadata_preview !== "string" || Buffer.byteLength(row.metadata_preview) <= metadataBytes) return row;
    const prefix = Buffer.from(row.metadata_preview).subarray(0, metadataBytes);
    return { ...row, metadata_preview: new TextDecoder().decode(prefix, { stream: true }) };
  };
  const truncated = [];
  function bounded(name, rows, cap) {
    if (rows.length > cap) truncated.push(name);
    return rows.slice(0, cap).map(truncatePreview);
  }
  async function requiredRows(table, sql) {
    try { return await select(args, sql); }
    catch (cause) { throw new Error(`D1 read unavailable for ${table} (${d1ErrorClass(cause)})`, { cause }); }
  }
  // SAFETY: sinceSec/limit/metadataBytes are positive integers derived from validated CLI numeric options.
  const recentRuns = bounded("recentRuns", await requiredRows("cron_runs", `
    SELECT job, started_at, duration_ms, status, error, degraded_reason, item_count, slot_started_at,
           schedule_key, invocation_id, worker_version, productive, publication_count,
           CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.reason') ELSE NULL END AS synthetic_reason,
           CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.childDisposition') ELSE NULL END AS child_disposition,
           CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.slotOwner') ELSE NULL END AS synthetic_invocation,
           CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.quality') ELSE NULL END AS quality,
           ${metadataSelect(args, "metadata")}
      FROM cron_runs
     WHERE slot_started_at >= unixepoch() - ${sinceSec}
        OR (slot_started_at IS NULL AND started_at >= unixepoch() - ${sinceSec})
     ORDER BY COALESCE(slot_started_at, started_at) DESC, started_at DESC
     LIMIT ${limit + 1}
  `), limit);
  const slots = bounded("slots", await requiredRows("cron_slot_executions", `
    SELECT slot_key, slot_started_at, state, result_status, execution_owner, started_at, finished_at, updated_at, ${metadataSelect(args, "metadata")}
      FROM cron_slot_executions
     WHERE slot_started_at >= unixepoch() - ${Math.max(sinceSec, 24 * 3600)}
     ORDER BY slot_started_at DESC
     LIMIT 81
  `), 80);
  const leases = await requiredRows("cron_leases", `
    SELECT job, lease_owner, lease_until, heartbeat_at, updated_at
      FROM cron_leases
     ORDER BY lease_until ASC
  `);
  const progress = await requiredRows("cron_run_progress", `
    SELECT job, started_at, updated_at, stage, items_done, items_total, message, lease_owner, slot_started_at, ${metadataSelect(args, "metadata")}
      FROM cron_run_progress
     ORDER BY updated_at DESC
  `);
  const optionalArtifactTables = [
    "worker_repair_tasks",
    "worker_canary_runs",
    "surface_publication_generations",
  ];
  const existingOptionalTables = await loadExistingTables(args, optionalArtifactTables, select);
  const repairTasks = await optionalD1Select(args, {
    artifact: "repairTasks",
    table: "worker_repair_tasks",
    optionalMissing: true,
    sql: `
    SELECT task_id, kind, subject_id, priority, state, attempt_count, next_attempt_at, last_attempt_at,
           locked_by, locked_until, created_at, updated_at, closed_at, last_error,
           ${metadataSelect(args, "payload_json")}
      FROM worker_repair_tasks
     ORDER BY updated_at DESC
     LIMIT 81
  `,
  }, existingOptionalTables, select);
  const canaryRuns = await optionalD1Select(args, {
    artifact: "canaryRuns",
    table: "worker_canary_runs",
    optionalMissing: true,
    sql: `
    SELECT check_id, status, severity, observed_at, duration_ms, error, ${metadataSelect(args, "metadata_json")}
      FROM worker_canary_runs
     ORDER BY observed_at DESC
     LIMIT 81
  `,
  }, existingOptionalTables, select);
  const dexPublicationGenerations = await optionalD1Select(args, {
    artifact: "dexPublicationGenerations",
    table: "dex_liquidity_publication_generations",
    optionalMissing: false,
    sql: `
    SELECT generation_id, started_at, state, expected_row_count, written_row_count, current_row_count,
           published_at, failed_at, failure_reason, ${metadataSelect(args, "metadata_json")}
      FROM dex_liquidity_publication_generations
     ORDER BY started_at DESC
     LIMIT 21
  `,
  }, null, select);
  const yieldPublicationGenerations = await optionalD1Select(args, {
    artifact: "yieldPublicationGenerations",
    table: "yield_publication_generations",
    optionalMissing: false,
    sql: `
    SELECT generation_id, started_at, state, cache_key, ranking_updated_at, ranking_count, source_row_count,
           best_row_count, decision_count, published_at, failed_at, failure_reason, ${metadataSelect(args, "metadata_json")}
      FROM yield_publication_generations
     ORDER BY started_at DESC
     LIMIT 21
  `,
  }, null, select);
  const surfacePublicationGenerations = await optionalD1Select(args, {
    artifact: "surfacePublicationGenerations",
    table: "surface_publication_generations",
    optionalMissing: true,
    sql: `
    SELECT surface, generation_id, state, started_at, validated_at, published_at, NULL AS failed_at,
           candidate_rows, published_rows, expected_rows, failure_reason,
           artifact_cache_key, previous_generation_id,
           length(input_watermarks_json) AS input_watermarks_bytes,
           length(dependency_snapshot_json) AS dependency_snapshot_bytes,
           length(validation_summary_json) AS validation_summary_bytes
      FROM surface_publication_generations
     ORDER BY started_at DESC
     LIMIT 41
  `,
  }, existingOptionalTables, select);
  const queueBacklog = await optionalD1Select(args, {
    artifact: "queueBacklog", sql: D1_QUERIES["queue-backlog"],
  }, null, select);
  const probes = await probeCollector(args);
  const probeErrors = workerProbeErrors(probes);
  const optionalResults = {
    queueBacklog,
    repairTasks,
    canaryRuns,
    dexPublicationGenerations,
    yieldPublicationGenerations,
    surfacePublicationGenerations,
  };
  const artifactGaps = Object.values(optionalResults)
    .map((result) => result.gap)
    .filter(Boolean);
  const artifactErrors = Object.fromEntries(
    Object.entries(optionalResults)
      .filter(([, result]) => result.error)
      .map(([artifact, result]) => [artifact, result.error]),
  );

  const report = {
    generatedAt: now().toISOString(),
    scope: args.remote ? "remote" : "local",
    database: args.database,
    sinceMinutes: args.sinceMinutes,
    metadataBytes: args.includeFullMetadata ? null : metadataBytes,
    probes,
    probeErrors,
    queueBacklog: queueBacklog.error ? null : queueBacklog.rows,
    truncated,
    readsSucceeded: !probeErrors.length && !Object.keys(artifactErrors).length,
    runStatusCounts: summarizeRuns(recentRuns),
    recentRuns,
    slots,
    leases,
    progress: progress.map(truncatePreview),
    repairTasks: bounded("repairTasks", repairTasks.rows, 80),
    canaryRuns: bounded("canaryRuns", canaryRuns.rows, 80),
    publicationGenerations: {
      dexLiquidity: bounded("dexPublicationGenerations", dexPublicationGenerations.rows, 20),
      yieldRankings: bounded("yieldPublicationGenerations", yieldPublicationGenerations.rows, 20),
      surface: bounded("surfacePublicationGenerations", surfacePublicationGenerations.rows, 40),
    },
    artifactGaps,
    artifactErrors,
  };

  report.complete = report.readsSucceeded && truncated.length === 0;
  report.runEvidence = summarizeWorkerEvidence(recentRuns, report.publicationGenerations);
  return report;
}

export async function runCli(argv = process.argv.slice(2)) {
  const args = parseWorkerWatchArgs(argv);
  if (!args.execute && args.remote) {
    console.log(args.json ? '{"dryRun":true}' : "Remote reads require --execute.");
    return 0;
  }
  if (!args.execute) {
    args.skipHealth = true;
    args.includeStatus = args.includeStatusHistory = false;
  }
  const report = await collectWorkerCronSnapshot(args);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  return report.readsSucceeded ? 0 : 1;
}

runDirectCli(import.meta.url, async () => {
  try {
    process.exitCode = await runCli();
  } catch (error) {
    if (error?.exitCode === 2) throw error;
    throw new Error("Worker evidence collection failed: " + (error?.message?.startsWith("D1 ") ? error.message : "required D1 or API read unavailable"), { cause: error });
  }
});
