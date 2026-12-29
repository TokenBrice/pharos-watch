#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import {
  ISSUE_BODY_BUDGET_BYTES,
  capMarkdownWithFooterToBudget,
  tailLines,
  truncateLines,
} from "../lib/issue-body-budget";

const USAGE = `Usage: node --import tsx scripts/maintenance/render-maintenance-candidates-body.ts [options]

Assemble the bounded Markdown body for the weekly Agent maintenance candidates
issue from the generated queues and logs under --agents-dir.

Options:
  --agents-dir <path>      Directory containing generated queues and logs (default: agents)
  --body-out <path>        Output Markdown path (default: <agents-dir>/agent-maintenance-candidates.md)
  --github-output <path>   Optional GITHUB_OUTPUT path (defaults to env GITHUB_OUTPUT)
  -h, --help               Show this help`;

const FOOTER_NOTE =
  "\nPre-launch and funding research remain manual because they require external-source verification and explicit review.\n";

interface AnnotationSnapshot {
  collection?: {
    unresolvedGaps?: Array<{
      source?: unknown;
      since?: unknown;
      until?: unknown;
      pages?: unknown;
      note?: unknown;
    }>;
    missingSources?: unknown[];
  };
}

function formatAnnotationCollectionGaps(snapshotPath: string): string {
  if (!existsSync(snapshotPath)) return "Snapshot unavailable.";
  try {
    const parsed = JSON.parse(readFileSync(snapshotPath, "utf8")) as AnnotationSnapshot;
    const lines: string[] = [];
    for (const gap of parsed.collection?.unresolvedGaps ?? []) {
      const note = typeof gap.note === "string" && gap.note.length > 0 ? gap.note : "no note";
      lines.push(
        `unresolved window: ${String(gap.source ?? "")} ${String(gap.since ?? "")} through ${String(gap.until ?? "")}; ${String(gap.pages ?? "")} page(s); ${note}`,
      );
    }
    for (const source of parsed.collection?.missingSources ?? []) {
      lines.push(`missing source: ${String(source)}`);
    }
    return lines.join("\n");
  } catch {
    return "Snapshot unavailable.";
  }
}

function findLatestCurationDigest(agentsDir: string): string | null {
  if (!existsSync(agentsDir)) return null;
  const matches = readdirSync(agentsDir)
    .filter((name) => /^curation-digest-.*\.md$/.test(name))
    .sort();
  if (matches.length === 0) return null;
  return join(agentsDir, matches[matches.length - 1]!);
}

export interface RenderMaintenanceCandidatesOptions {
  agentsDir: string;
  env: Readonly<Record<string, string | undefined>>;
  todayUtc?: string;
  budgetBytes?: number;
}

export interface RenderMaintenanceCandidatesResult {
  body: string;
  failed: boolean;
  commandFailed: boolean;
  collectionFailed: boolean;
  annotationCollection: string;
}

export function renderMaintenanceCandidatesBody({
  agentsDir,
  env,
  todayUtc = new Date().toISOString().slice(0, 10),
  budgetBytes = ISSUE_BODY_BUDGET_BYTES,
}: RenderMaintenanceCandidatesOptions): RenderMaintenanceCandidatesResult {
  const sha = env.GITHUB_SHA ?? "unknown";
  const serverUrl = (env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  const repo = env.GITHUB_REPOSITORY ?? "TokenBrice/pharos-watch";
  const annotationStatus = env.ANNOTATION_STATUS ?? "unavailable";
  const summaryStatus = env.SUMMARY_STATUS ?? "unavailable";
  const digestStatus = env.DIGEST_STATUS ?? "unavailable";
  const annotationCollection = env.ANNOTATION_COLLECTION || "unavailable";
  const snapshotUrl = env.SNAPSHOT_URL || "artifact upload unavailable";
  const snapshotStatus = env.SNAPSHOT_STATUS || "unavailable";

  const lines: string[] = [
    "<!-- agent-maintenance-candidates -->",
    "# Agent maintenance candidates",
    "",
    `Generated from commit \`${sha}\` on ${todayUtc}. These are review queues only; no product data was changed.`,
    "",
    `Command status: annotations=${annotationStatus}, AI summaries=${summaryStatus}, curation digest=${digestStatus}.`,
    `Annotation collection: ${annotationCollection}.`,
    "",
  ];

  if (annotationCollection !== "complete") {
    lines.push(
      `## Annotation collection ${annotationCollection}`,
      "Collected rows are preserved below, but the queue is not the full backlog: every unresolved window or missing source is unreviewed coverage.",
      "```text",
      formatAnnotationCollectionGaps(join(agentsDir, "annotation-candidates.json")),
      "```",
      "",
    );
  }

  lines.push(
    `Full downloadable queues, source coverage, digest, and logs: ${snapshotUrl}. Retained for 90 days; the excerpts below are not the backlog.`,
    `Snapshot upload: ${snapshotStatus}. Replay retained annotation snapshots using the annotations-refresh skill before reviewing; record reviewer decisions in the tracked shared/data/annotations/review-ledger.json.`,
    `Run history: ${serverUrl}/${repo}/actions/workflows/curation-weekly.yml`,
    "",
    "## Curation digest",
    "```text",
  );
  const digestFile = findLatestCurationDigest(agentsDir);
  lines.push(digestFile ? truncateLines(readFileSync(digestFile, "utf8"), 180) : "Digest unavailable.");
  lines.push("```", "", "## Annotation queue", "```text");
  const annotationQueuePath = join(agentsDir, "annotation-candidates.md");
  lines.push(
    existsSync(annotationQueuePath)
      ? truncateLines(readFileSync(annotationQueuePath, "utf8"), 140)
      : "Queue unavailable.",
  );
  lines.push("```", "", "## AI-summary queue", "```text");
  const summaryQueuePath = join(agentsDir, "ai-summary-candidates.md");
  lines.push(
    existsSync(summaryQueuePath)
      ? truncateLines(readFileSync(summaryQueuePath, "utf8"), 140)
      : "Queue unavailable.",
  );
  lines.push("```", "");

  const commandFailed = annotationStatus !== "0" || summaryStatus !== "0" || digestStatus !== "0";
  const collectionFailed = annotationCollection !== "complete";

  if (commandFailed) {
    lines.push("## Generation failures");
    const specs: ReadonlyArray<readonly [string, string, string]> = [
      ["annotations", annotationStatus, join(agentsDir, "annotation-command.log")],
      ["AI summaries", summaryStatus, join(agentsDir, "ai-summary-command.log")],
      ["curation digest", digestStatus, join(agentsDir, "curation-digest-command.log")],
    ];
    for (const [label, status, logFile] of specs) {
      if (status === "0") continue;
      lines.push(`### ${label} (status ${status})`, "```text");
      lines.push(existsSync(logFile) ? tailLines(readFileSync(logFile, "utf8"), 30) : "Command log unavailable.");
      lines.push("```");
    }
    lines.push("");
  }

  const body = capMarkdownWithFooterToBudget(lines.join("\n"), FOOTER_NOTE, budgetBytes);
  return {
    body,
    failed: commandFailed || collectionFailed,
    commandFailed,
    collectionFailed,
    annotationCollection,
  };
}

export function runRenderMaintenanceCandidatesBody({
  agentsDir,
  bodyOut,
  env = process.env,
  githubOutputPath = env.GITHUB_OUTPUT,
  todayUtc,
  budgetBytes,
  log = console.log,
}: {
  agentsDir: string;
  bodyOut: string;
  env?: Readonly<Record<string, string | undefined>>;
  githubOutputPath?: string;
  todayUtc?: string;
  budgetBytes?: number;
  log?: (line: string) => void;
}): RenderMaintenanceCandidatesResult {
  const result = renderMaintenanceCandidatesBody({ agentsDir, env, todayUtc, budgetBytes });
  mkdirSync(dirname(bodyOut), { recursive: true });
  writeFileSync(bodyOut, result.body, "utf8");
  if (result.commandFailed) {
    log("::error title=Candidate generation incomplete::See the maintenance issue for command status and available output.");
  }
  if (result.collectionFailed) {
    log(
      `::error title=Annotation collection ${result.annotationCollection}::Collected rows were published; unresolved source windows are listed in the maintenance issue.`,
    );
  }
  if (githubOutputPath) {
    appendFileSync(githubOutputPath, `body_ready=true\nfailed=${result.failed ? "true" : "false"}\n`, "utf8");
  }
  return result;
}

export function runRenderMaintenanceCandidatesBodyCli(argv: readonly string[] = process.argv.slice(2)): number {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "agents-dir": { type: "string" },
      "body-out": { type: "string" },
      "github-output": { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return 0;
  const agentsDir = resolve(typeof values["agents-dir"] === "string" ? values["agents-dir"] : "agents");
  const bodyOut = resolve(
    typeof values["body-out"] === "string" ? values["body-out"] : join(agentsDir, "agent-maintenance-candidates.md"),
  );
  const githubOutputPath =
    typeof values["github-output"] === "string" ? values["github-output"] : process.env.GITHUB_OUTPUT;

  runRenderMaintenanceCandidatesBody({ agentsDir, bodyOut, githubOutputPath });
  return 0;
}

runDirectCli(
  import.meta.url,
  () => {
    process.exitCode = runRenderMaintenanceCandidatesBodyCli();
  },
  { label: "render-maintenance-candidates-body", usage: USAGE },
);
