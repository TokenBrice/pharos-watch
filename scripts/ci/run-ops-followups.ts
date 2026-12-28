#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { sweepIssues } from "../maintenance/ops-due-sweep";
import { BOT_LOGIN, GH_MAX_BUFFER_BYTES } from "./upsert-incident-issue";

const USAGE = `Usage: node --import tsx scripts/ci/run-ops-followups.ts [--execute] [--stale-decisions-body <path>] [--today <YYYY-MM-DD>] [--json]

Scans open GitHub issues via sweepIssues() for overdue/missing-Due ops:{followup,calendar,upstream-wait}
issues, posts reminder comments (with a 6-day per-marker cooldown when --execute is passed), and writes
stale ops:decision (>2d) findings for the dedicated ops-stale-decisions incident issue.`;

const DATED_LABELS = new Set(["ops:followup", "ops:calendar", "ops:upstream-wait"]);
const COOLDOWN_DAYS = 6;

export interface RawGitHubIssue {
  number: number;
  title: string;
  body?: string | null;
  state?: string;
  created_at?: string;
  comments?: number;
  pull_request?: unknown;
  labels: Array<{ name: string }>;
}

export interface RawGitHubComment {
  created_at: string;
  body?: string | null;
  user?: { login?: string | null } | null;
}

export interface OpsFollowupsResult {
  today: string;
  reminders: number[];
  invalid: number[];
  staleDecisions: Array<{ number: number; title: string; createdAt?: string }>;
  decisionAgeUnavailable: number[];
  staleDecisionsOutcome: "success" | "failure" | "unavailable";
  skippedCooldown: number[];
}

export type OpsGhExecutor = (...args: string[]) => string;

function parseSlurpedPages<T>(raw: string): T[] {
  if (raw.trim().length === 0) {
    throw new Error("GitHub API returned empty output");
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Expected non-empty slurped GitHub API pages array");
  }
  const flattened: T[] = [];
  for (const page of parsed) {
    if (!Array.isArray(page)) {
      throw new Error("Expected array page inside slurped GitHub API response");
    }
    for (const item of page) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Expected object entry inside slurped GitHub API page");
      }
      flattened.push(item as T);
    }
  }
  return flattened;
}

function createDefaultGh(repo: string): OpsGhExecutor {
  return (...args: string[]) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      maxBuffer: GH_MAX_BUFFER_BYTES,
      env: repo ? { ...process.env, GH_REPO: repo } : process.env,
    });
}

function formatIssueLinks(numbers: readonly number[], serverUrl: string, repo: string): string {
  if (numbers.length === 0) return "None";
  return numbers.map((n) => `[#${n}](${serverUrl}/${repo}/issues/${n})`).join(", ");
}

export function runOpsFollowups({
  repo,
  serverUrl = "https://github.com",
  runId = "",
  now = new Date(),
  today = now.toISOString().slice(0, 10),
  execute = false,
  staleDecisionsBodyPath,
  githubOutputPath,
  stepSummaryPath,
  gh = createDefaultGh(repo),
  warn = (msg: string) => console.log(msg),
}: {
  repo: string;
  serverUrl?: string;
  runId?: string;
  now?: Date;
  today?: string;
  execute?: boolean;
  staleDecisionsBodyPath?: string;
  githubOutputPath?: string;
  stepSummaryPath?: string;
  gh?: OpsGhExecutor;
  warn?: (message: string) => void;
}): OpsFollowupsResult {
  if (!repo.trim()) {
    throw new Error("GH_REPO or GITHUB_REPOSITORY is required");
  }
  const cleanServerUrl = serverUrl.replace(/\/+$/, "");
  const nowMs = now.getTime();
  const recentIso = new Date(nowMs - COOLDOWN_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");

  const rawIssues = parseSlurpedPages<RawGitHubIssue>(
    gh("api", "--paginate", "--slurp", `repos/${repo}/issues?state=open&per_page=100`),
  ).filter((issue) => issue.pull_request == null);

  const issueByNumber = new Map(rawIssues.map((issue) => [issue.number, issue]));
  const normalized = rawIssues.map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body ?? null,
    labels: issue.labels.map((label) => label.name),
    state: issue.state,
    ...(issue.created_at ? { createdAt: issue.created_at } : {}),
  }));

  const rows = sweepIssues(normalized, today, nowMs);
  const reminders: number[] = [];
  const invalid: number[] = [];
  const skippedCooldown: number[] = [];
  const staleDecisions: Array<{ number: number; title: string; createdAt?: string }> = [];
  const decisionAgeUnavailable: number[] = [];

  for (const row of rows) {
    const rawIssue = issueByNumber.get(row.number);
    if (row.reasons.includes("Decision pending over two days")) {
      staleDecisions.push({
        number: row.number,
        title: row.title,
        createdAt: rawIssue?.created_at,
      });
    }
    if (row.reasons.includes("Decision age unavailable")) {
      decisionAgeUnavailable.push(row.number);
    }

    const hasDatedLabel = row.labels.some((label) => DATED_LABELS.has(label));
    if (!hasDatedLabel) continue;

    let marker: string | null = null;
    let message: string | null = null;
    if (row.reasons.includes("Missing Due header") || row.reasons.includes("Malformed Due header")) {
      invalid.push(row.number);
      marker = "<!-- ops-followup-reminder:missing-due -->";
      message = "Please add a valid calendar date on its own line in the issue body using `Due: YYYY-MM-DD`.";
    } else if (row.due && (row.reasons.includes("Overdue") || row.reasons.includes("Due today"))) {
      marker = `<!-- ops-followup-reminder:due=${row.due} -->`;
      message = `Overdue since ${row.due}. Run the **Check**, then close this issue or move its \`Due:\` line.`;
    }
    if (!marker || !message) continue;

    if (rawIssue?.comments && rawIssue.comments > 0) {
      const recentComments = parseSlurpedPages<RawGitHubComment>(
        gh("api", "--paginate", "--slurp", `repos/${repo}/issues/${row.number}/comments?since=${recentIso}&per_page=100`),
      );
      const recentlyReminded = recentComments.some(
        (comment) =>
          comment.user?.login === BOT_LOGIN &&
          comment.created_at >= recentIso &&
          (comment.body ?? "").startsWith(marker),
      );
      if (recentlyReminded) {
        skippedCooldown.push(row.number);
        continue;
      }
    }

    if (execute) {
      gh("issue", "comment", String(row.number), "--body", `${marker}\n${message}`);
    }
    reminders.push(row.number);
  }

  if (invalid.length > 0) {
    warn(`::warning::Missing or invalid standalone Due: YYYY-MM-DD — ${invalid.join(" ")}`);
  }

  const decisionNumbers = staleDecisions.map((item) => item.number);
  if (stepSummaryPath) {
    const staleDecisionSummary = decisionNumbers.length > 0
      ? decisionAgeUnavailable.length > 0
        ? `${formatIssueLinks(decisionNumbers, cleanServerUrl, repo)} (age unavailable: ${formatIssueLinks(decisionAgeUnavailable, cleanServerUrl, repo)})`
        : formatIssueLinks(decisionNumbers, cleanServerUrl, repo)
      : decisionAgeUnavailable.length > 0
        ? `Unavailable (missing created_at: ${formatIssueLinks(decisionAgeUnavailable, cleanServerUrl, repo)})`
        : "None";
    const summaryLines = [
      "## Ops follow-ups",
      `- Reminders posted — ${formatIssueLinks(reminders, cleanServerUrl, repo)}`,
      `- **Open decisions older than 2 days** — ${staleDecisionSummary}`,
      `- **Missing or invalid standalone \`Due: YYYY-MM-DD\`** — ${formatIssueLinks(invalid, cleanServerUrl, repo)}`,
      "",
    ];
    appendFileSync(stepSummaryPath, summaryLines.join("\n"), "utf8");
  }

  const hasStaleDecisions = staleDecisions.length > 0;
  const staleDecisionsOutcome: "success" | "failure" | "unavailable" = hasStaleDecisions
    ? "failure"
    : decisionAgeUnavailable.length > 0
      ? "unavailable"
      : "success";
  if (decisionAgeUnavailable.length > 0) {
    warn(`::warning::Decision age unavailable for ops:decision issue(s) — ${decisionAgeUnavailable.join(" ")}; leaving ops-stale-decisions untouched unless stale decisions were confirmed.`);
  }
  if (hasStaleDecisions && staleDecisionsBodyPath) {
    const runUrl = `${cleanServerUrl}/${repo}/actions/runs/${runId}`;
    const bodyLines = [
      `Open \`ops:decision\` issues older than 2 days as of ${today} (checked by [ops-daily run ${runId || "local"}](${runUrl})).`,
      "",
      ...staleDecisions.map((item) => {
        const created = item.createdAt ? ` (opened ${item.createdAt.slice(0, 10)})` : "";
        return `- [#${item.number}](${cleanServerUrl}/${repo}/issues/${item.number}) ${item.title}${created}`;
      }),
      "",
      `Policy: [agent-artifacts.md](${cleanServerUrl}/${repo}/blob/main/docs/process/agent-artifacts.md#follow-up-issues)`,
      "",
    ];
    mkdirSync(dirname(staleDecisionsBodyPath), { recursive: true });
    writeFileSync(staleDecisionsBodyPath, bodyLines.join("\n"), "utf8");
  }

  if (githubOutputPath) {
    appendFileSync(
      githubOutputPath,
      [
        `stale_decisions_outcome=${staleDecisionsOutcome}`,
        `stale_decisions_body_ready=${hasStaleDecisions && Boolean(staleDecisionsBodyPath) ? "true" : "false"}`,
      ].join("\n") + "\n",
      "utf8",
    );
  }

  return { today, reminders, invalid, staleDecisions, decisionAgeUnavailable, staleDecisionsOutcome, skippedCooldown };
}

runDirectCli(
  import.meta.url,
  () => {
    const { values } = parseStrictCliArgs(process.argv.slice(2), {
      options: {
        execute: { type: "boolean" },
        "stale-decisions-body": { type: "string" },
        today: { type: "string" },
        json: { type: "boolean" },
      },
    });
    if (writeCliHelpIfRequested(values, USAGE)) return;
    const now = new Date();
    const today = typeof values.today === "string" ? values.today : now.toISOString().slice(0, 10);
    const repo = process.env.GH_REPO?.trim() || process.env.GITHUB_REPOSITORY?.trim() || "";
    const result = runOpsFollowups({
      repo,
      serverUrl: process.env.GITHUB_SERVER_URL?.trim() || "https://github.com",
      runId: process.env.GITHUB_RUN_ID?.trim() || "",
      now: typeof values.today === "string" ? new Date(`${today}T07:30:00Z`) : now,
      today,
      execute: values.execute === true,
      staleDecisionsBodyPath:
        typeof values["stale-decisions-body"] === "string" ? values["stale-decisions-body"] : undefined,
      githubOutputPath: process.env.GITHUB_OUTPUT,
      stepSummaryPath: process.env.GITHUB_STEP_SUMMARY,
    });
    if (values.json === true) {
      console.log(JSON.stringify(result));
    }
  },
  { label: "run-ops-followups", usage: USAGE },
);
