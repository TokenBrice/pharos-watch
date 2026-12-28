#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CliUsageError,
  assertCliUsage,
  parseStrictCliArgs,
  requireCliString,
  runDirectCli,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";

export const INCIDENT_MARKER_PREFIX = "<!-- pharos-incident:";
export const BOT_LOGIN = "github-actions[bot]";
export const GH_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

const KEY_PATTERN = /^[a-z0-9-]+$/;
const VALID_OUTCOMES = new Set(["success", "failure", "cancelled", "unavailable"]);
const VALID_POLICIES = new Set(["incident", "report"]);

export type IncidentOutcome = "success" | "failure" | "cancelled" | "unavailable";
export type IncidentPolicy = "incident" | "report";
export type IncidentAction = "noop" | "close" | "upsert";

export interface GitHubIssueSummary {
  number: number;
  title?: string | null;
  body?: string | null;
  pull_request?: unknown;
  user?: { login?: string | null } | null;
}

export interface IncidentInput {
  key: string;
  title: string;
  outcome: IncidentOutcome;
  policy?: IncidentPolicy;
  bodyFile?: string;
  label?: string;
  recoveryCommentFile?: string;
  runbook?: string;
}

export interface IncidentPlan {
  key: string;
  title: string;
  outcome: IncidentOutcome;
  policy: IncidentPolicy;
  action: IncidentAction;
  marker: string;
  label: string | null;
  repo: string;
  runUrl: string;
  renderedBody: string | null;
  recoveryComment: string | null;
}

export interface ReconcileResult {
  action: IncidentAction;
  executed: boolean;
  result: "noop" | "dry-run" | "closed" | "created" | "updated";
  matched: number[];
  primary: number | null;
  created: number | null;
  closed: number[];
}

export type GhExecutor = (...args: string[]) => string;

const USAGE = `Usage: upsert-incident-issue --key <slug> --title <string> --outcome <success|failure|cancelled|unavailable>
  [--policy <incident|report>] [--body-file <path>] [--label <string>]
  [--recovery-comment-file <path>] [--runbook <path>] [--dry-run | --execute] [--json]

Reconcile one bot-owned GitHub incident or report issue per hidden marker.
Defaults to dry-run (validates inputs and renders the plan without calling gh).
Use --execute to query and update GitHub issues.`;

export function buildIncidentMarker(key: string): string {
  assertCliUsage(KEY_PATTERN.test(key), "--key must match /^[a-z0-9-]+$/");
  return `${INCIDENT_MARKER_PREFIX}${key} -->`;
}

function readNonEmptyFile(filePath: string, optionName: string): string {
  if (!existsSync(filePath)) {
    throw new Error(`${optionName} does not exist: ${filePath}`);
  }
  const content = readFileSync(filePath, "utf8");
  if (content.trim().length === 0) {
    throw new Error(`${optionName} is empty: ${filePath}`);
  }
  return content;
}

export function selectMatchingIncidentIssues(
  issues: readonly GitHubIssueSummary[],
  marker: string,
  title: string,
): number[] {
  const matched: number[] = [];
  for (const issue of issues) {
    const body = issue.body ?? "";
    const isMatch = issue.pull_request == null
      && issue.user?.login === BOT_LOGIN
      && (body.startsWith(marker)
        || (issue.title === title && !body.includes(INCIDENT_MARKER_PREFIX)));
    if (isMatch && typeof issue.number === "number" && Number.isInteger(issue.number) && issue.number > 0) {
      matched.push(issue.number);
    }
  }
  return [...new Set(matched)].sort((a, b) => a - b);
}

export function buildIncidentPlan(
  input: IncidentInput,
  env: Readonly<Record<string, string | undefined>> = process.env,
): IncidentPlan {
  assertCliUsage(KEY_PATTERN.test(input.key), "--key must match /^[a-z0-9-]+$/");
  assertCliUsage(input.title.trim().length > 0, "--title is required");
  assertCliUsage(
    VALID_OUTCOMES.has(input.outcome),
    "--outcome must be one of: success, failure, cancelled, unavailable",
  );
  const policy: IncidentPolicy = input.policy ?? "incident";
  assertCliUsage(VALID_POLICIES.has(policy), "--policy must be incident or report");

  const marker = buildIncidentMarker(input.key);
  const repo = env.GH_REPO?.trim() || env.GITHUB_REPOSITORY?.trim() || "";
  const serverUrl = (env.GITHUB_SERVER_URL?.trim() || "https://github.com").replace(/\/+$/, "");
  const runId = env.GITHUB_RUN_ID?.trim() || "";
  const runUrl = `${serverUrl}/${repo}/actions/runs/${runId}`;
  const label = input.label?.trim() ? input.label.trim() : null;

  const basePlan = {
    key: input.key,
    title: input.title,
    outcome: input.outcome,
    policy,
    marker,
    label,
    repo,
    runUrl,
  };

  if (input.outcome === "cancelled" || input.outcome === "unavailable") {
    return { ...basePlan, action: "noop", renderedBody: null, recoveryComment: null };
  }

  if (policy === "incident" && input.outcome === "success") {
    const recoveryComment = input.recoveryCommentFile
      ? readNonEmptyFile(input.recoveryCommentFile, "--recovery-comment-file").replace(/\n+$/, "")
      : `Recovered in ${runUrl}`;
    return { ...basePlan, action: "close", renderedBody: null, recoveryComment };
  }

  let renderedBody: string;
  if (input.bodyFile) {
    const rawBody = readNonEmptyFile(input.bodyFile, "--body-file");
    renderedBody = `${marker}\n${rawBody}`;
  } else if (input.outcome === "failure") {
    const runbook = input.runbook?.trim() ?? "";
    assertCliUsage(runbook.length > 0, "--runbook is required on failure when --body-file is omitted");
    renderedBody = `${marker}\n\n[Monitor run](${runUrl}) failed. [Runbook](${serverUrl}/${repo}/blob/main/${runbook})\n`;
  } else {
    throw new CliUsageError("--body-file is required when --policy is report and --outcome is success");
  }

  return { ...basePlan, action: "upsert", renderedBody, recoveryComment: null };
}

export function parseIssuePages(raw: string): GitHubIssueSummary[] {
  if (raw.trim().length === 0) {
    throw new Error("GitHub issues API returned empty output");
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Unexpected GitHub issues API response shape: expected a non-empty array of pages");
  }
  const flattened: GitHubIssueSummary[] = [];
  for (const page of parsed) {
    if (!Array.isArray(page)) {
      throw new Error("Unexpected GitHub issues API page shape: expected an array");
    }
    for (const issue of page) {
      if (!issue || typeof issue !== "object" || Array.isArray(issue)) {
        throw new Error("Unexpected GitHub issue entry shape: expected an object");
      }
      const candidate = issue as Partial<GitHubIssueSummary>;
      if (typeof candidate.number !== "number" || !Number.isSafeInteger(candidate.number) || candidate.number <= 0) {
        throw new Error("Unexpected GitHub issue entry: missing positive integer number");
      }
      flattened.push(candidate as GitHubIssueSummary);
    }
  }
  return flattened;
}

function parseCreatedIssueNumber(output: string): number {
  const trimmed = output.trim();
  const match = /\/(\d+)$/.exec(trimmed) ?? /^(\d+)$/.exec(trimmed);
  if (!match) {
    throw new Error(`Could not parse created issue number from gh output: ${trimmed}`);
  }
  const num = Number(match[1]);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid created issue number: ${trimmed}`);
  }
  return num;
}

function createDefaultGh(repo: string): GhExecutor {
  return (...args: string[]) => execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: GH_MAX_BUFFER_BYTES,
    env: repo ? { ...process.env, GH_REPO: repo } : process.env,
  }).trim();
}

function makeReconcileResult(
  action: IncidentAction,
  overrides: Partial<ReconcileResult>,
): ReconcileResult {
  return {
    action,
    executed: false,
    result: "noop",
    matched: [],
    primary: null,
    created: null,
    closed: [],
    ...overrides,
  };
}

export function reconcileIncidentIssue(
  plan: IncidentPlan,
  options: {
    dryRun?: boolean;
    gh?: GhExecutor;
    log?: (message: string) => void;
  } = {},
): ReconcileResult {
  const dryRun = options.dryRun ?? false;
  if (plan.action === "noop") {
    return makeReconcileResult("noop", { result: "noop" });
  }
  if (dryRun) {
    return makeReconcileResult(plan.action, { result: "dry-run" });
  }

  const effectiveRepo = plan.repo.trim();
  if (!effectiveRepo) {
    throw new Error("GH_REPO or GITHUB_REPOSITORY is required for --execute");
  }
  const gh = options.gh ?? createDefaultGh(effectiveRepo);
  const lookup = (): number[] => {
    const raw = gh("api", "--paginate", "--slurp", `repos/${effectiveRepo}/issues?state=open&per_page=100`);
    return selectMatchingIncidentIssues(parseIssuePages(raw), plan.marker, plan.title);
  };

  if (plan.action === "close") {
    const matched = lookup();
    const comment = plan.recoveryComment ?? `Recovered in ${plan.runUrl}`;
    for (const num of matched) {
      gh("issue", "close", String(num), "--reason", "completed", "--comment", comment);
    }
    return makeReconcileResult("close", {
      executed: true,
      result: "closed",
      matched,
      closed: matched,
    });
  }

  const tempDir = mkdtempSync(join(tmpdir(), "pharos-incident-"));
  const bodyPath = join(tempDir, "body.md");
  try {
    writeFileSync(bodyPath, plan.renderedBody ?? "", "utf8");

    let numbers = lookup();
    let created: number | null = null;
    if (numbers.length === 0) {
      const createArgs = [
        "issue",
        "create",
        ...(plan.label ? ["--label", plan.label] : []),
        "--title",
        plan.title,
        "--body-file",
        bodyPath,
      ];
      const createdOutput = gh(...createArgs);
      if (createdOutput) options.log?.(createdOutput);
      created = parseCreatedIssueNumber(createdOutput);
      // The list can lag behind the new issue, and a concurrent retry may have created a duplicate. Keep the oldest.
      const relookup = lookup();
      numbers = [...new Set([created, ...relookup])].sort((a, b) => a - b);
    }

    const primary = numbers[0];
    if (primary === undefined || !Number.isInteger(primary) || primary <= 0) {
      throw new Error("Failed to resolve primary incident issue number");
    }

    const createdUncontested = created !== null && primary === created;
    if (!createdUncontested) {
      const editArgs = [
        "issue",
        "edit",
        String(primary),
        ...(plan.label ? ["--add-label", plan.label] : []),
        "--body-file",
        bodyPath,
      ];
      gh(...editArgs);
    }

    const duplicates = numbers.slice(1);
    for (const dup of duplicates) {
      gh("issue", "close", String(dup), "--comment", `Duplicate of #${primary}`);
    }

    return makeReconcileResult("upsert", {
      executed: true,
      result: createdUncontested ? "created" : "updated",
      matched: numbers,
      primary,
      created,
      closed: duplicates,
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function runIncidentCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  gh?: GhExecutor,
): { plan: IncidentPlan; reconciliation: ReconcileResult } | null {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["dry-run", "execute"]],
    options: {
      key: { type: "string" },
      title: { type: "string" },
      outcome: { type: "string" },
      policy: { type: "string" },
      "body-file": { type: "string" },
      label: { type: "string" },
      "recovery-comment-file": { type: "string" },
      runbook: { type: "string" },
      "dry-run": { type: "boolean" },
      execute: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return null;

  const key = requireCliString(values.key, "--key");
  const title = requireCliString(values.title, "--title");
  const outcome = requireCliString(values.outcome, "--outcome") as IncidentOutcome;
  const policy = (typeof values.policy === "string" ? values.policy : "incident") as IncidentPolicy;
  const plan = buildIncidentPlan(
    {
      key,
      title,
      outcome,
      policy,
      bodyFile: typeof values["body-file"] === "string" ? values["body-file"] : undefined,
      label: typeof values.label === "string" ? values.label : undefined,
      recoveryCommentFile: typeof values["recovery-comment-file"] === "string"
        ? values["recovery-comment-file"]
        : undefined,
      runbook: typeof values.runbook === "string" ? values.runbook : undefined,
    },
    env,
  );

  const execute = values.execute === true;
  const reconciliation = reconcileIncidentIssue(plan, {
    dryRun: !execute,
    gh,
    log: values.json ? undefined : (message) => console.log(message),
  });

  if (values.json) {
    console.log(JSON.stringify({ plan, reconciliation }));
  } else {
    const summary = reconciliation.primary !== null
      ? `${plan.key} (${plan.policy}/${plan.outcome}) — ${reconciliation.result} #${reconciliation.primary}`
      : `${plan.key} (${plan.policy}/${plan.outcome}) — ${reconciliation.result}`;
    console.log(summary);
  }

  return { plan, reconciliation };
}

runDirectCli(
  import.meta.url,
  () => {
    runIncidentCli(process.argv.slice(2));
  },
  { label: "upsert-incident-issue", usage: USAGE },
);
