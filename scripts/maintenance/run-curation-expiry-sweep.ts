#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildCurationExpiryReport,
  defaultCurationExpirySources,
  parseCurationExpiryHorizon,
  renderCurationExpiryReport,
  ReplaySchema,
  type CurationExpiryHorizon,
} from "../lib/curation-expiry-queue-bridge.mjs";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const USAGE = `Usage: node --import tsx scripts/maintenance/run-curation-expiry-sweep.ts --phase <generate|render> [options]

Options:
  --phase <generate|render>      generate runs all 9 sweep reports + compact queues; render builds the 60 KB issue body
  --sweep-dir <path>             Raw sweep output directory (default: agents/sweep)
  --queues-dir <path>            Compact queues directory (default: agents/curation-queues)
  --body-out <path>              Issue body Markdown path for --phase render (default: <sweep-dir>/issue-body.md)
  --renewal-horizon <value>      Exclusive UTC date (YYYY-MM-DD) or positive day count ahead (default: 45)
  --github-output <path>         Optional GITHUB_OUTPUT path (defaults to env GITHUB_OUTPUT)
  -h, --help                     Show this help`;

export const SWEEP_GENERATOR_IDS = [
  "replay",
  "worklist",
  "queue",
  "live_withheld",
  "registry",
  "renewals",
  "calendar",
  "sentinels",
  "ratios",
] as const;

export type SweepGeneratorId = (typeof SWEEP_GENERATOR_IDS)[number];
export type SweepStatuses = Record<SweepGeneratorId, number>;

export const COMPACT_QUEUE_BUDGET_BYTES = 1_950_000;
export const ISSUE_BODY_BUDGET_BYTES = 60_000;
export const SENTINEL_HEAP_NODE_OPTIONS = "--max-old-space-size=12288";
export const EXCERPT_NOTE = "\n\n_Excerpt only. See curation-replay-raw for the full report._\n";
export const TRUNCATION_MARKER =
  "\n... output truncated to fit the 60,000-byte issue body budget; download the full artifact ...\n";

export const GENERATOR_TIMEOUTS_MS: Readonly<Record<SweepGeneratorId, number>> = {
  ratios: 5 * 60_000,
  replay: 10 * 60_000,
  worklist: 10 * 60_000,
  queue: 10 * 60_000,
  renewals: 10 * 60_000,
  calendar: 10 * 60_000,
  registry: 10 * 60_000,
  sentinels: 10 * 60_000,
  live_withheld: 25 * 60_000,
};

export interface CommandInvocation {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type CommandRunner = (invocation: CommandInvocation) => CommandResult;

const DEFAULT_COMMAND_RUNNER: CommandRunner = ({ command, args, cwd, env, timeoutMs }) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 128 * 1024 * 1024,
  });
  const timedOut = result.error !== undefined && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  const stderrParts = [result.stderr ?? ""];
  if (result.error) stderrParts.push(String(result.error));
  const status = timedOut ? 124 : result.status ?? 1;
  return {
    status,
    stdout: result.stdout ?? "",
    stderr: stderrParts.filter(Boolean).join("\n"),
    timedOut,
  };
};

function scrubbedEnv(baseEnv: NodeJS.ProcessEnv, extra: Partial<NodeJS.ProcessEnv> = {}): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  delete next.CLOUDFLARE_API_TOKEN;
  delete next.CLOUDFLARE_MONITOR_API_TOKEN;
  delete next.CLOUDFLARE_D1_WRITE_API_TOKEN;
  delete next.CLOUDFLARE_ACCOUNT_ID;
  return { ...next, ...extra };
}

function utcDatePlusDays(nowMs: number, days: number): string {
  return new Date(nowMs + days * 86_400_000).toISOString().slice(0, 10);
}

export function resolveRenewalHorizon(raw: string | undefined, nowMs: number): CurationExpiryHorizon {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    const fallback = parseCurationExpiryHorizon(utcDatePlusDays(nowMs, 45));
    if (!fallback) throw new Error("Failed to derive default 45-day renewal horizon");
    return fallback;
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    const days = Number(trimmed);
    const derived = parseCurationExpiryHorizon(utcDatePlusDays(nowMs, days));
    if (!derived) throw new Error(`Invalid renewal horizon day offset: ${trimmed}`);
    return derived;
  }
  const parsed = parseCurationExpiryHorizon(trimmed);
  if (!parsed) {
    throw new Error(`--renewal-horizon must be a UTC date (YYYY-MM-DD) or positive day count, got ${JSON.stringify(trimmed)}`);
  }
  return parsed;
}

/** Truncate a UTF-8 buffer to at most `maxBytes` without splitting a multibyte codepoint. */
export function sliceUtf8Safe(bytes: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (bytes.length <= maxBytes) return bytes;
  let end = maxBytes;
  // Walk back past any UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // If we landed on a multi-byte lead byte whose sequence extends past maxBytes, drop it too.
  if (end > 0) {
    const lead = bytes[end - 1];
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end - 1 + seqLen > maxBytes) {
      end -= 1;
    }
  }
  return bytes.subarray(0, end);
}

function runAndLog(
  runner: CommandRunner,
  invocation: CommandInvocation,
  logPath: string,
): number {
  const result = runner(invocation);
  const combined = `${result.stdout}${result.stderr && result.stdout && !result.stdout.endsWith("\n") ? "\n" : ""}${result.stderr}`;
  writeFileSync(logPath, combined, "utf8");
  return result.status;
}

export function runLiveReserveRatiosStep(
  sweepDir: string,
  repoRoot: string,
  baseEnv: NodeJS.ProcessEnv,
  runner: CommandRunner = DEFAULT_COMMAND_RUNNER,
): number {
  const ratiosJsonPath = join(sweepDir, "live-ratios.json");
  const ratiosMdPath = join(sweepDir, "live-ratios.md");
  const query =
    "SELECT c.*, s.last_success_at, s.last_success_attempt_id FROM reserve_composition c " +
    "LEFT JOIN reserve_sync_state s USING (stablecoin_id) " +
    "WHERE json_extract(c.metadata, '$.collateralizationRatio') IS NOT NULL";
  const d1 = runner({
    command: "npx",
    args: ["--no-install", "wrangler", "d1", "execute", "stablecoin-db", "--remote", "--json", "--command", query],
    cwd: join(repoRoot, "worker"),
    env: { ...baseEnv },
    timeoutMs: GENERATOR_TIMEOUTS_MS.ratios,
  });
  if (d1.status !== 0) {
    // Raw wrangler stderr/stdout can embed CLOUDFLARE_ACCOUNT_ID (/accounts/<id>/d1/...);
    // keep raw output in masked CI logs only and never publish it into public issue #945 or artifacts.
    if (d1.stdout) process.stderr.write(d1.stdout);
    if (d1.stderr) process.stderr.write(d1.stderr);
    writeFileSync(ratiosMdPath, "D1 read failed; see run log.\n", "utf8");
    return 1;
  }
  writeFileSync(ratiosJsonPath, d1.stdout, "utf8");
  const check = runner({
    command: "npx",
    args: ["--no-install", "tsx", "worker/scripts/check-live-reserve-ratios.ts", "--rows", ratiosJsonPath],
    cwd: repoRoot,
    env: scrubbedEnv(baseEnv),
    timeoutMs: GENERATOR_TIMEOUTS_MS.ratios,
  });
  const output = `${check.stdout}${check.stderr && check.stdout && !check.stdout.endsWith("\n") ? "\n" : ""}${check.stderr}`;
  writeFileSync(ratiosMdPath, output, "utf8");
  // Exit 3 lists coins to review, so the check itself worked.
  return check.status === 3 ? 0 : check.status;
}

export function generateInProcessExpiryViews(
  sweepDir: string,
  renewalHorizonRaw: string | undefined,
  nowMs: number = Date.now(),
): Pick<SweepStatuses, "queue" | "renewals" | "calendar"> {
  const replayPath = join(sweepDir, "replay.json");
  const writeFailure = (logName: string, message: string) => {
    writeFileSync(join(sweepDir, logName), `${message}\n`, "utf8");
  };

  let replay: ReturnType<typeof ReplaySchema.parse>;
  try {
    if (!existsSync(replayPath)) {
      throw new Error(`Replay file missing: ${replayPath}`);
    }
    replay = ReplaySchema.parse(JSON.parse(readFileSync(replayPath, "utf8")));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeFailure("queue-command.log", message);
    writeFailure("renewals-command.log", message);
    writeFailure("calendar-command.log", message);
    return { queue: 1, renewals: 1, calendar: 1 };
  }

  const sources = defaultCurationExpirySources();
  const extractedAtSec = Math.floor(nowMs / 1_000);
  const clockSec = replay.pipeline.fixedInput.clockSec;

  const runView = (
    label: string,
    outFile: string,
    logFile: string,
    opts: { lookaheadDays: number; horizon: CurationExpiryHorizon | null; byWeek: boolean },
  ): number => {
    try {
      const report = buildCurationExpiryReport(replay, opts.lookaheadDays, sources, extractedAtSec, opts.horizon);
      const markdown = renderCurationExpiryReport(report, { byWeek: opts.byWeek });
      writeFileSync(join(sweepDir, outFile), markdown, "utf8");
      const windowLabel = opts.horizon === null ? `within ${opts.lookaheadDays}d` : `before ${opts.horizon.date}`;
      const logLines = [
        `curation-expiry-queue (${label}): ${report.reserveRows.length} admitted composition(s) and ${report.upcoming.length} family record(s) reaching their boundary ${windowLabel}; ${report.lapsed.length} already lapsed; status ${report.status}`,
        ...report.diagnostics.map(
          (diagnostic) => `curation-expiry-queue: census diagnostic ${diagnostic.family} ${diagnostic.assetId ?? "-"} ${diagnostic.scope}: ${diagnostic.message}`,
        ),
      ];
      writeFileSync(join(sweepDir, logFile), `${logLines.join("\n")}\n`, "utf8");
      return report.status === "partial" ? 1 : 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeFailure(logFile, message);
      return 1;
    }
  };

  const queue = runView("10d", "expiry-queue.md", "queue-command.log", {
    lookaheadDays: 10,
    horizon: null,
    byWeek: false,
  });
  const renewals = runView("14d", "renewals-next-14-days.md", "renewals-command.log", {
    lookaheadDays: 14,
    horizon: null,
    byWeek: true,
  });

  let calendar = 1;
  try {
    const horizon = resolveRenewalHorizon(renewalHorizonRaw, nowMs);
    if (horizon.startSec <= clockSec) {
      throw new Error(`--horizon ${horizon.date} is not after the capture clock ${new Date(clockSec * 1_000).toISOString()}`);
    }
    calendar = runView("calendar", "expiry-queue-calendar.md", "calendar-command.log", {
      lookaheadDays: 10,
      horizon,
      byWeek: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeFailure("calendar-command.log", message);
    calendar = 1;
  }

  return { queue, renewals, calendar };
}

export function buildCompactReviewQueues(sweepDir: string, queuesDir: string): void {
  const stagingDir = mkdtempSync(join(tmpdir(), "pharos-curation-queues-"));
  try {
    const registryPath = join(sweepDir, "missing-data-registry.json");
    if (existsSync(registryPath)) {
      const data = JSON.parse(readFileSync(registryPath, "utf8")) as {
        snapshot: unknown;
        summary: unknown;
        stablecoins: Array<{ assetId: string; missingItems: Array<{ ownerDomain: string }> }>;
      };
      const coins = data.stablecoins
        .filter((coin) => coin.missingItems.length > 0)
        .map((coin) => {
          const domains: Record<string, number> = {};
          for (const row of coin.missingItems) {
            domains[row.ownerDomain] = (domains[row.ownerDomain] ?? 0) + 1;
          }
          return { assetId: coin.assetId, domains };
        });
      const queue = { snapshot: data.snapshot, summary: data.summary, coins };
      writeFileSync(join(stagingDir, "missing-data-queue.json"), JSON.stringify(queue), "utf8");
    }

    const sentinelsPath = join(sweepDir, "sentinel-resolutions.json");
    if (existsSync(sentinelsPath)) {
      const data = JSON.parse(readFileSync(sentinelsPath, "utf8")) as { inputs: unknown; summary: unknown };
      const summary = { inputs: data.inputs, summary: data.summary };
      writeFileSync(join(stagingDir, "sentinel-summary.json"), JSON.stringify(summary), "utf8");
    }

    // Short reports leave more room for larger ones. Reserve 50 KB for ZIP overhead.
    const existingBytes = readdirSync(stagingDir).reduce((sum, name) => sum + statSync(join(stagingDir, name)).size, 0);
    let remaining = COMPACT_QUEUE_BUDGET_BYTES - existingBytes;
    const reports = readdirSync(sweepDir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => ({ name, path: join(sweepDir, name), size: statSync(join(sweepDir, name)).size }))
      .sort((left, right) => left.size - right.size || left.name.localeCompare(right.name));

    const noteBytes = Buffer.from(EXCERPT_NOTE, "utf8");
    if (remaining < reports.length * noteBytes.length) {
      throw new Error("Compact queue JSON exceeds the artifact budget");
    }

    for (let index = 0; index < reports.length; index += 1) {
      const report = reports[index]!;
      const limit = Math.floor(remaining / (reports.length - index));
      let content = readFileSync(report.path);
      if (content.length > limit) {
        const sliced = sliceUtf8Safe(content, limit - noteBytes.length);
        content = Buffer.concat([sliced, noteBytes]);
      }
      writeFileSync(join(stagingDir, report.name), content);
      remaining -= content.length;
    }

    mkdirSync(queuesDir, { recursive: true });
    for (const name of readdirSync(stagingDir)) {
      copyFileSync(join(stagingDir, name), join(queuesDir, name));
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function formatRenewalsNext14DaysExcerpt(markdown: string): string {
  const out: string[] = [];
  const order: string[] = [];
  const count = new Map<string, number>();
  const earliest = new Map<string, string>();
  let weekly = false;

  for (const line of markdown.split(/\r?\n/)) {
    if (/^Report status:/.test(line) || /^No upcoming rows to group/.test(line)) {
      out.push(line);
      continue;
    }
    if (/^\| Week \(Mon\) \| Boundary/.test(line)) {
      weekly = true;
      continue;
    }
    if (weekly && line === "") {
      weekly = false;
      continue;
    }
    if (weekly && /^\| [0-9]/.test(line)) {
      const cols = line.split(" | ");
      const key = `${cols[0]} | ${cols[5]} | ${cols[4]}`;
      const seen = count.get(key) ?? 0;
      count.set(key, seen + 1);
      if (seen === 0) {
        order.push(key);
        earliest.set(key, `${cols[1]} | ${cols[2]}`);
      }
    }
  }

  if (order.length > 0) {
    out.push("| Week (Mon) | Asset | Family | Earliest boundary | Earliest renew by | Rows |");
    const shown = Math.min(order.length, 120);
    for (let index = 0; index < shown; index += 1) {
      const key = order[index]!;
      out.push(`${key} | ${earliest.get(key)} | ${count.get(key)} |`);
    }
    if (order.length > 120) {
      out.push(`... showing 120 of ${order.length} groups ...`);
    }
  }
  return out.join("\n");
}

function truncateLines(text: string, maxLines: number, notice?: string): string {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  const head = lines.slice(0, maxLines);
  if (notice) head.push(notice);
  return head.join("\n");
}

function formatExpiryQueueExcerpt(markdown: string): string {
  const lines = markdown.replace(/\r?\n$/, "").split(/\r?\n/);
  const out: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^## Upcoming active evidence deadlines/.test(line)) {
      out.push(line);
      break;
    }
    if (index < 80) {
      out.push(line);
    } else {
      out.push("... output truncated after 80 lines ...");
      break;
    }
  }
  return out.join("\n");
}

function formatWorklistExcerpt(markdown: string): string {
  const out: string[] = [];
  let keep = false;
  let shown = 0;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^## /.test(line)) {
      keep = /^## (DEP|RESV) /.test(line);
      if (keep) out.push(line);
      continue;
    }
    if (keep && /^\| ☐ /.test(line)) {
      shown += 1;
      if (shown <= 200) {
        const cols = line.split(" | ");
        out.push(`${cols[1]} | ${cols[2]} | ${cols[3]} | ${cols[4]}`);
      } else if (shown === 201) {
        out.push("... output truncated after 200 rows ...");
      }
    }
  }
  return out.join("\n");
}

function tailLines(text: string, maxLines: number): string {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  return lines.slice(-maxLines).join("\n");
}

export function capIssueBodyToBudget(rawBody: string, runUrl: string, limit = ISSUE_BODY_BUDGET_BYTES): string {
  const footer = `\nRun: ${runUrl}\n`;
  const bodyBytes = Buffer.from(rawBody, "utf8");
  const footerBytes = Buffer.from(footer, "utf8");
  if (bodyBytes.length + footerBytes.length <= limit) {
    return `${rawBody}${footer}`;
  }
  const markerBytes = Buffer.from(TRUNCATION_MARKER, "utf8");
  const closingFenceBytes = Buffer.from("\n```", "utf8");
  let cut = sliceUtf8Safe(bodyBytes, limit - closingFenceBytes.length - markerBytes.length - footerBytes.length);
  const fenceCount = cut.toString("utf8").split(/\r?\n/).filter((line) => line.startsWith("```")).length;
  if (fenceCount % 2 === 1) {
    cut = Buffer.concat([cut, closingFenceBytes]);
  }
  const finalBytes = Buffer.concat([cut, markerBytes, footerBytes]);
  if (finalBytes.length > limit) {
    throw new Error(`Issue body exceeded ${limit}-byte budget (${finalBytes.length} bytes)`);
  }
  return finalBytes.toString("utf8");
}

export interface RenderSweepIssueOptions {
  sweepDir: string;
  queuesDir: string;
  statuses: SweepStatuses;
  env: Readonly<Record<string, string | undefined>>;
  todayUtc?: string;
  packingError?: string | null;
}

export function renderSweepIssueBody({
  sweepDir,
  queuesDir,
  statuses,
  env,
  todayUtc = new Date().toISOString().slice(0, 10),
  packingError = null,
}: RenderSweepIssueOptions): string {
  const sha = env.GITHUB_SHA ?? "unknown";
  const serverUrl = (env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  const repo = env.GITHUB_REPOSITORY ?? "TokenBrice/pharos-watch";
  const runId = env.GITHUB_RUN_ID ?? "";
  const runUrl = `${serverUrl}/${repo}/actions/runs/${runId}`;
  const snapshotStatus = env.SNAPSHOT_STATUS || "unavailable";
  const snapshotUrl = env.SNAPSHOT_URL || "artifact upload unavailable";
  const rawStatus = env.RAW_STATUS || "unavailable";
  const rawUrl = env.RAW_URL || "artifact upload unavailable";

  const lines: string[] = [
    "<!-- curation-expiry-sweep -->",
    "# Safety Score curation expiry sweep",
    "",
    `Generated from commit \`${sha}\` on ${todayUtc}. Read-only review queues; no product data was changed. Drain per docs/process/safety-score-curation-expiry-sweep.md.`,
    "",
    "## Summary",
  ];

  const queueJsonPath = join(queuesDir, "missing-data-queue.json");
  let queueData: {
    summary: {
      openItemCount: number;
      claimGroupCount: number;
      compiledFactItemCount: number;
      supplementalScoreItemCount: number;
      affectedStablecoinCount: number;
    };
    coins: Array<{ assetId: string; domains: Record<string, number> }>;
  } | null = null;
  if (!packingError && existsSync(queueJsonPath)) {
    queueData = JSON.parse(readFileSync(queueJsonPath, "utf8"));
  }
  if (queueData) {
    lines.push(
      `- Open task rows: **${queueData.summary.openItemCount}**`,
      `- Claim groups: **${queueData.summary.claimGroupCount}**`,
      `- Compiled-fact tasks: **${queueData.summary.compiledFactItemCount}**`,
      `- Score-projection supplements: **${queueData.summary.supplementalScoreItemCount}**`,
      `- Affected stablecoins: **${queueData.summary.affectedStablecoinCount}**`,
      "",
      "These are routing counts, not mechanically closable facts. Download the raw registry and drain by typed workType/claimGroupId.",
    );
  } else {
    lines.push("Registry summary unavailable.");
  }

  lines.push(
    "",
    `Command status: replay=${statuses.replay}, worklist=${statuses.worklist}, expiry queue=${statuses.queue}, live-withheld=${statuses.live_withheld}, missing-data registry=${statuses.registry}.`,
    `Process status: renewals (next 14 days)=${statuses.renewals}, renewal calendar=${statuses.calendar}, ledger sentinels=${statuses.sentinels}, reserve ratios=${statuses.ratios}.`,
    ...(packingError ? [`Compact queue packing failed: ${packingError} (download curation-replay-raw for full outputs).`] : []),
    "",
    `- Compact queues and summaries (30 days, ${snapshotStatus}) — ${snapshotUrl}`,
    `- Full downloadable reports, registry, capture, replay and logs (7 days, ${rawStatus}) — ${rawUrl}`,
  );

  if (queueData) {
    lines.push("", "### Open tasks by asset and owner domain (up to 60 assets in registry order)", "");
    for (const coin of queueData.coins.slice(0, 60)) {
      const entries = Object.entries(coin.domains).map(([domain, count]) => `${domain} ×${count}`).join(", ");
      lines.push(`- ${coin.assetId} — ${entries}`);
    }
  }

  lines.push(
    "",
    "## Renewals due next 14 days (by UTC week)",
    "",
    "Re-author or renew each row from current primary sources before its `Renew by` date; a renewal never re-dates an unchanged fact. The full week-by-week calendar through the selected horizon is `expiry-queue-calendar.md` in the raw archive.",
    "```text",
  );
  const renewalsPath = join(sweepDir, "renewals-next-14-days.md");
  lines.push(existsSync(renewalsPath) ? formatRenewalsNext14DaysExcerpt(readFileSync(renewalsPath, "utf8")) : "Renewal view unavailable.");
  lines.push("```", "", "## Ledger sentinel check", "");

  const sentinelSummaryPath = join(queuesDir, "sentinel-summary.json");
  if (!packingError && existsSync(sentinelSummaryPath)) {
    const sentinelData = JSON.parse(readFileSync(sentinelSummaryPath, "utf8")) as {
      summary: {
        verdictCounts: Record<string, number>;
        admissionCounts: Record<string, number>;
        closure: { groupsWithOpenItems: number; derivedFactsClosed: number };
      };
      inputs: {
        registry: { missingDataRegistryFingerprint: string; binding?: { asOfIso?: string | null } };
        closureEvidence: string;
      };
    };
    lines.push(
      `- Closure-bookable claim groups: **${sentinelData.summary.verdictCounts.closed}** (${sentinelData.summary.closure.groupsWithOpenItems} still carry open items; ${sentinelData.summary.closure.derivedFactsClosed} decision task ids are absent from the registry)`,
      `- Verdicts: still-open ${sentinelData.summary.verdictCounts["still-open"]}, replaced-adversely ${sentinelData.summary.verdictCounts["replaced-adversely"]}, unverifiable ${sentinelData.summary.verdictCounts.unverifiable}`,
      `- Structured-pending-production admission: verified ${sentinelData.summary.admissionCounts.verified}, failed ${sentinelData.summary.admissionCounts.failed}, unverifiable ${sentinelData.summary.admissionCounts.unverifiable}`,
      `- Missing-data registry fingerprint: ${sentinelData.inputs.registry.missingDataRegistryFingerprint} at ${sentinelData.inputs.registry.binding?.asOfIso ?? "unavailable"}; closure evidence ${sentinelData.inputs.closureEvidence}`,
      "",
      "Verdicts are findings, not bookings: nothing is appended to the ledger here. Book `closed` groups only through the sentinel-closure applier PR, copying the row's registry fingerprint, capture clock, and derived task ids.",
    );
  } else {
    lines.push("Sentinel summary unavailable.");
  }

  lines.push("```text");
  const sentinelMdPath = join(sweepDir, "sentinel-resolutions.md");
  lines.push(
    existsSync(sentinelMdPath)
      ? truncateLines(readFileSync(sentinelMdPath, "utf8"), 30, "... output truncated after 30 lines ...")
      : "Sentinel report unavailable.",
  );
  lines.push("```", "", "## Reserve ratios below 1 and CDP collateralization drift", "```text");
  const ratiosPath = join(sweepDir, "live-ratios.md");
  lines.push(existsSync(ratiosPath) ? truncateLines(readFileSync(ratiosPath, "utf8"), 40) : "Ratio check unavailable.");
  lines.push("```", "", "## Live-withheld counterfactual grade-drop report", "```text");
  const liveWithheldPath = join(sweepDir, "live-withheld.md");
  lines.push(
    existsSync(liveWithheldPath)
      ? truncateLines(readFileSync(liveWithheldPath, "utf8"), 160, "... output truncated after 160 lines ...")
      : "Live-withheld report unavailable.",
  );
  lines.push("```", "", "## Evidence pre-expiry queue", "```text");
  const queueMdPath = join(sweepDir, "expiry-queue.md");
  lines.push(existsSync(queueMdPath) ? formatExpiryQueueExcerpt(readFileSync(queueMdPath, "utf8")) : "Queue unavailable.");
  lines.push("```", "", "## Dependency and backing worklist streams", "```text");
  const worklistPath = join(sweepDir, "worklist.md");
  lines.push(existsSync(worklistPath) ? formatWorklistExcerpt(readFileSync(worklistPath, "utf8")) : "Worklist unavailable.");
  lines.push("```", "");

  const failureSpecs: ReadonlyArray<readonly [string, number, string]> = [
    ["replay", statuses.replay, join(sweepDir, "replay-command.log")],
    ["worklist", statuses.worklist, join(sweepDir, "worklist-command.log")],
    ["expiry queue", statuses.queue, join(sweepDir, "queue-command.log")],
    ["live-withheld", statuses.live_withheld, join(sweepDir, "live-withheld-command.log")],
    ["missing-data registry", statuses.registry, join(sweepDir, "missing-data-registry-command.log")],
    ["renewals", statuses.renewals, join(sweepDir, "renewals-command.log")],
    ["renewal calendar", statuses.calendar, join(sweepDir, "calendar-command.log")],
    ["ledger sentinels", statuses.sentinels, join(sweepDir, "sentinel-resolutions-command.log")],
    ["reserve ratios", statuses.ratios, join(sweepDir, "live-ratios.md")],
  ];

  if (failureSpecs.some(([, status]) => status !== 0)) {
    lines.push("## Generation failures");
    for (const [label, status, logFile] of failureSpecs) {
      if (status === 0) continue;
      lines.push(`### ${label} (status ${status})`, "```text");
      lines.push(existsSync(logFile) ? tailLines(readFileSync(logFile, "utf8"), 30) : "Command log unavailable.");
      lines.push("... log truncated to the last 30 lines ...", "```");
    }
    lines.push("");
  }

  return capIssueBodyToBudget(`${lines.join("\n")}\n`, runUrl);
}

export function runCurationExpirySweepGenerate({
  sweepDir,
  queuesDir,
  repoRoot = process.cwd(),
  renewalHorizon,
  env = process.env,
  githubOutputPath = env.GITHUB_OUTPUT,
  nowMs = Date.now(),
  runner = DEFAULT_COMMAND_RUNNER,
  runExpiryViews = generateInProcessExpiryViews,
  packQueues = buildCompactReviewQueues,
}: {
  sweepDir: string;
  queuesDir: string;
  repoRoot?: string;
  renewalHorizon?: string;
  env?: NodeJS.ProcessEnv;
  githubOutputPath?: string;
  nowMs?: number;
  runner?: CommandRunner;
  runExpiryViews?: typeof generateInProcessExpiryViews;
  packQueues?: typeof buildCompactReviewQueues;
}): SweepStatuses {
  mkdirSync(sweepDir, { recursive: true });
  const capturePath = join(sweepDir, "capture.json");
  if (!existsSync(capturePath)) {
    throw new Error(`Missing normalized capture input: ${capturePath}`);
  }
  const capture = JSON.parse(readFileSync(capturePath, "utf8")) as { clockSec?: unknown };
  if (typeof capture.clockSec !== "number" || !Number.isInteger(capture.clockSec)) {
    throw new Error(`Invalid capture clockSec in ${capturePath}`);
  }
  const clockSec = String(capture.clockSec);
  const cleanEnv = scrubbedEnv(env);

  const ratios = runLiveReserveRatiosStep(sweepDir, repoRoot, env, runner);

  const replay = runAndLog(
    runner,
    {
      command: "npm",
      args: [
        "run",
        "safety-score-v9:replay",
        "--",
        "--input",
        capturePath,
        "--output",
        join(sweepDir, "replay.json"),
        "--published-at",
        clockSec,
        "--allow-registry-mismatch",
        "--rederive-current-redemption",
      ],
      cwd: repoRoot,
      env: cleanEnv,
      timeoutMs: GENERATOR_TIMEOUTS_MS.replay,
    },
    join(sweepDir, "replay-command.log"),
  );

  const worklist = runAndLog(
    runner,
    {
      command: "npm",
      args: [
        "run",
        "safety-score-v9:curation-worklist",
        "--",
        "--replay",
        join(sweepDir, "replay.json"),
        "--output",
        join(sweepDir, "worklist.md"),
      ],
      cwd: repoRoot,
      env: cleanEnv,
      timeoutMs: GENERATOR_TIMEOUTS_MS.worklist,
    },
    join(sweepDir, "worklist-command.log"),
  );

  // Derive 10d queue, 14d renewals, and renewal_horizon calendar in-process from one parsed replay.
  const { queue, renewals, calendar } = runExpiryViews(sweepDir, renewalHorizon, nowMs);

  // Registry precedes live-withheld so sentinel verdicts never wait on counterfactual shards.
  const registry = runAndLog(
    runner,
    {
      command: "npm",
      args: [
        "run",
        "safety-score-v9:missing-data-registry",
        "--",
        "--replay",
        join(sweepDir, "replay.json"),
        "--policy",
        "shared/data/safety-score-v9/methodology-policy-candidate-v1.json",
        "--output",
        join(sweepDir, "missing-data-registry.json"),
      ],
      cwd: repoRoot,
      env: cleanEnv,
      timeoutMs: GENERATOR_TIMEOUTS_MS.registry,
    },
    join(sweepDir, "missing-data-registry-command.log"),
  );

  let sentinels = 1;
  if (registry === 0) {
    sentinels = runAndLog(
      runner,
      {
        command: "npx",
        args: [
          "--no-install",
          "tsx",
          "worker/scripts/check-safety-score-v9-ledger-sentinels.ts",
          "--registry",
          join(sweepDir, "missing-data-registry.json"),
          "--ledger",
          ".github/artifacts/safety-score-missing-data-reviewed-ledger/",
          "--replay",
          join(sweepDir, "replay.json"),
          "--output",
          join(sweepDir, "sentinel-resolutions.json"),
          "--markdown",
          join(sweepDir, "sentinel-resolutions.md"),
        ],
        cwd: repoRoot,
        env: scrubbedEnv(env, { NODE_OPTIONS: SENTINEL_HEAP_NODE_OPTIONS }),
        timeoutMs: GENERATOR_TIMEOUTS_MS.sentinels,
      },
      join(sweepDir, "sentinel-resolutions-command.log"),
    );
  } else {
    writeFileSync(
      join(sweepDir, "sentinel-resolutions-command.log"),
      "Skipped ledger sentinel check because missing-data registry generation failed.\n",
      "utf8",
    );
  }

  const live_withheld = runAndLog(
    runner,
    {
      command: "npm",
      args: [
        "run",
        "safety-score-v9:live-withheld",
        "--",
        "--replay",
        join(sweepDir, "replay.json"),
        "--workers",
        "3",
        "--output",
        join(sweepDir, "live-withheld.md"),
      ],
      cwd: repoRoot,
      env: cleanEnv,
      timeoutMs: GENERATOR_TIMEOUTS_MS.live_withheld,
    },
    join(sweepDir, "live-withheld-command.log"),
  );

  const statuses: SweepStatuses = {
    replay,
    worklist,
    queue,
    live_withheld,
    registry,
    renewals,
    calendar,
    sentinels,
    ratios,
  };
  let queuesReady = true;
  let packingError: string | null = null;
  const stagingQueuesDir = mkdtempSync(join(tmpdir(), "pharos-curation-queues-stage-"));
  try {
    packQueues(sweepDir, stagingQueuesDir);
    mkdirSync(queuesDir, { recursive: true });
    for (const name of readdirSync(stagingQueuesDir)) {
      copyFileSync(join(stagingQueuesDir, name), join(queuesDir, name));
    }
  } catch (error) {
    // Discard only the owned staging directory so pre-existing caller files in queuesDir
    // survive intact while recording the failure in statuses.json for #945 publication.
    queuesReady = false;
    packingError = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::Compact review queue packing failed: ${packingError}\n`);
  } finally {
    rmSync(stagingQueuesDir, { recursive: true, force: true });
  }
  const statusRecord = {
    ...statuses,
    packing: queuesReady ? 0 : 1,
    ...(packingError ? { packingError } : {}),
  };
  writeFileSync(join(sweepDir, "statuses.json"), `${JSON.stringify(statusRecord, null, 2)}\n`, "utf8");
  if (githubOutputPath) {
    appendFileSync(githubOutputPath, `queues_ready=${queuesReady ? "true" : "false"}\n`, "utf8");
  }
  return statuses;
}

export function runCurationExpirySweepRender({
  sweepDir,
  queuesDir,
  bodyOut,
  env = process.env,
  githubOutputPath = env.GITHUB_OUTPUT,
  todayUtc,
}: {
  sweepDir: string;
  queuesDir: string;
  bodyOut: string;
  env?: Readonly<Record<string, string | undefined>>;
  githubOutputPath?: string;
  todayUtc?: string;
}): { body: string; failed: boolean; statuses: SweepStatuses } {
  const statusesPath = join(sweepDir, "statuses.json");
  if (!existsSync(statusesPath)) {
    throw new Error(`Missing generator statuses file: ${statusesPath}`);
  }
  const raw = JSON.parse(readFileSync(statusesPath, "utf8")) as Partial<
    Record<SweepGeneratorId | "packing" | "packingError", unknown>
  >;
  const statuses = Object.fromEntries(
    SWEEP_GENERATOR_IDS.map((id) => [id, typeof raw[id] === "number" && Number.isInteger(raw[id]) ? raw[id] : 1]),
  ) as SweepStatuses;
  const packingFailed = raw.packing !== undefined && raw.packing !== 0;
  const packingError = typeof raw.packingError === "string" && raw.packingError.trim().length > 0
    ? raw.packingError.trim()
    : packingFailed
      ? "compact review queue packing failed"
      : null;

  const body = renderSweepIssueBody({ sweepDir, queuesDir, statuses, env, todayUtc, packingError });
  mkdirSync(dirname(bodyOut), { recursive: true });
  writeFileSync(bodyOut, body, "utf8");
  if (githubOutputPath) {
    appendFileSync(githubOutputPath, "body_ready=true\n", "utf8");
  }
  const failed = SWEEP_GENERATOR_IDS.some((id) => statuses[id] !== 0) || packingFailed;
  if (failed) {
    console.log("::error title=Curation sweep incomplete::See the sweep issue for command status and available output.");
  }
  return { body, failed, statuses };
}

export function runCurationExpirySweepCli(argv: readonly string[] = process.argv.slice(2)): number {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      phase: { type: "string" },
      "sweep-dir": { type: "string" },
      "queues-dir": { type: "string" },
      "body-out": { type: "string" },
      "renewal-horizon": { type: "string" },
      "github-output": { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return 0;
  const phase = typeof values.phase === "string" ? values.phase : "";
  assertCliUsage(phase === "generate" || phase === "render", "--phase must be 'generate' or 'render'");
  const sweepDir = resolve(typeof values["sweep-dir"] === "string" ? values["sweep-dir"] : "agents/sweep");
  const queuesDir = resolve(typeof values["queues-dir"] === "string" ? values["queues-dir"] : "agents/curation-queues");
  const githubOutputPath = typeof values["github-output"] === "string" ? values["github-output"] : process.env.GITHUB_OUTPUT;

  if (phase === "generate") {
    runCurationExpirySweepGenerate({
      sweepDir,
      queuesDir,
      renewalHorizon: typeof values["renewal-horizon"] === "string" ? values["renewal-horizon"] : undefined,
      githubOutputPath,
    });
    return 0;
  }

  const bodyOut = resolve(typeof values["body-out"] === "string" ? values["body-out"] : join(sweepDir, "issue-body.md"));
  const { failed } = runCurationExpirySweepRender({
    sweepDir,
    queuesDir,
    bodyOut,
    githubOutputPath,
  });
  return failed ? 1 : 0;
}

runDirectCli(
  import.meta.url,
  () => {
    process.exitCode = runCurationExpirySweepCli();
  },
  { label: "run-curation-expiry-sweep", usage: USAGE },
);
