#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { actionableLines } from "../lib/gate-lanes.mts";

type Lane = "nightly" | "weekly";
const usage = `Usage: upsert-red-issue --lane nightly|weekly --run-url URL --summary-file needs.json
  [--failure-log file] [--dry-run | --execute] [--json]
Supply the GitHub Actions needs object. Defaults to dry-run (local files only). Use --execute to reconcile GitHub issues.`;

export function redIssuePlan(
  lane: Lane,
  url: string,
  summary: unknown,
  log = "",
  runDate = new Date(),
  event = "schedule",
  ga4Configured = true,
) {
  const id = /^https:\/\/[^\s]+\/actions\/runs\/(\d+)$/.exec(url)?.[1];
  assertCliUsage(id && Number.isSafeInteger(Number(id)), "Invalid Actions run URL");
  if (!summary || typeof summary !== "object" || Array.isArray(summary) || !Object.keys(summary).length) {
    throw new Error("Missing validation outcomes");
  }
  const failures: string[] = [];
  const skipped: string[] = [];
  const unconfigured: string[] = [];
  const cancelled: string[] = [];
  for (const [job, value] of Object.entries(summary)) {
    if (!/^[\w-]+$/.test(job) || !value || !["success", "failure", "skipped", "cancelled"].includes(value.result)) {
      throw new Error(`Invalid outcome for ${job}`);
    }
    if (value.result === "failure") failures.push(job);
    // The weekly RUM window runs on UTC Mondays and manual dispatches when GA4 is configured.
    if (value.result === "skipped") {
      if (lane === "nightly" && job === "web-vitals") {
        if (!ga4Configured) unconfigured.push(job);
        else if (runDate.getUTCDay() === 1 || event === "workflow_dispatch") skipped.push(job);
      } else {
        skipped.push(job);
      }
    }
    if (value.result === "cancelled") cancelled.push(job);
  }
  const name = lane === "weekly" ? "Weekly" : "Nightly";
  const state = failures.length || skipped.length ? "red" : cancelled.length ? "cancelled" : "green";
  const missing = [
    ...(state === "cancelled" ? [`Cancelled jobs: ${cancelled.join(", ")}.`] : []),
    ...(skipped.length ? [`Skipped expected jobs (no validation evidence): ${skipped.join(", ")}.`] : []),
    ...(unconfigured.length ? [`Optional jobs not configured: ${unconfigured.join(", ")}.`] : []),
  ];
  const marker = `<!-- pharos-red-lane:${lane} -->`;
  const body = [marker, `<!-- ${lane}-red-run: ${id} -->`, "",
    `${name} validation on main is ${state}. [Latest run](${url}).`, ...missing].join("\n");
  // The jobs API also returns advisory steps outside the issue writer's needs.
  const blockingLog = log.replace(/^Failed: (?:Advisory invariants\b|Node 26 advisory typecheck compatibility \/|Weekly CI report \/).*$/gm, "");
  const errors = actionableLines(blockingLog).slice(0, 5).map((line) => "    " + line.slice(0, 300));
  const comment = [`[${name} validation](${url}) is ${state}.`, "", ...failures.map((job) => `- ${job}`), ...missing,
    "", ...(failures.length ? errors : [])].join("\n").trim();
  return { lane, id: Number(id), title: `${name} validation is red`, label: `ci:${lane}-red`, marker, state, body, comment };
}

function github(...args: string[]) {
  return execFileSync("gh", args, { encoding: "utf8" }).trim();
}

// Both workflows serialize publication by lane. Keep the previous run marker
// on closed issues too, so a late red job cannot undo a newer green run.
export function reconcileRedIssue(plan: ReturnType<typeof redIssuePlan>, gh = github) {
  const { lane, id, title, label, state, body, comment } = plan;
  if (state === "cancelled") return "cancelled";
  const newer = gh("run", "list", "--workflow", `${lane}-validation.yml`, "--branch", "main", "--limit", "20",
    "--json", "databaseId,status,conclusion", "--jq",
    `[.[] | select(.databaseId > ${id} and .status == "completed" and .conclusion != "cancelled")] | length`);
  if (!/^\d+$/.test(newer)) throw new Error("Could not verify newer runs");
  if (Number(newer)) return "superseded";
  const trackers = gh("api", `repos/{owner}/{repo}/issues?labels=${label}&state=all&per_page=100`, "--paginate", "--jq",
    `.[] | select(.pull_request == null and .title == "${title}" and .user.login == "github-actions[bot]") |
     [.number, .state, ((.body // "" | [capture("<!-- ${lane}-red-run: (?<id>[0-9]+) -->").id] | first) // "0")] | @tsv`);
  const open: string[] = [];
  for (const row of trackers.split("\n").filter(Boolean)) {
    const match = /^(\d+)\t(open|closed)\t(\d+)$/.exec(row);
    if (!match) throw new Error("Invalid tracker metadata");
    if (Number(match[3]) > id) return "superseded";
    if (match[2] === "open") open.push(match[1]);
  }
  if (state === "red" && !open.length) {
    gh("label", "create", label, "--color", "B60205", "--description", title, "--force");
    const issue = gh("issue", "create", "--title", title, "--label", label, "--body", body);
    gh("issue", "comment", issue, "--body", comment);
  }
  for (const issue of open) {
    gh("issue", "edit", issue, "--body", body);
    if (state === "red") gh("issue", "comment", issue, "--body", comment);
    else gh("issue", "close", issue, "--comment", comment);
  }
  return state;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { conflicts: [["dry-run", "execute"]], options: {
    lane: { type: "string" }, "run-url": { type: "string" }, "summary-file": { type: "string" },
    "failure-log": { type: "string" }, "dry-run": { type: "boolean" }, execute: { type: "boolean" }, json: { type: "boolean" },
  } });
  if (writeCliHelpIfRequested(values, usage)) return;
  const lane = values.lane;
  assertCliUsage(lane === "nightly" || lane === "weekly", "--lane must be nightly or weekly");
  const url = requireCliString(values["run-url"], "--run-url");
  const summary = JSON.parse(readFileSync(requireCliString(values["summary-file"], "--summary-file"), "utf8"));
  const runDate = new Date();
  const ga4Configured = process.env.GA4_CONFIGURED !== "false";
  const buildPlan = (log: string) => redIssuePlan(lane, url, summary, log, runDate, process.env.GITHUB_EVENT_NAME, ga4Configured);
  let plan = buildPlan(values["failure-log"] ? readFileSync(String(values["failure-log"]), "utf8") : "");
  if (values.execute && !values["failure-log"] && plan.state === "red") {
    // The run is still open. Use finished step names, never republish raw
    // logs from credential-bearing jobs in a public issue.
    try {
      const steps = github("api", `repos/{owner}/{repo}/actions/runs/${plan.id}/jobs?per_page=100`, "--jq",
        String.raw`.jobs[] | select(.conclusion == "failure") |
         .name as $job | .steps[] | select(.conclusion == "failure") | "Failed: \($job) / \(.name)"`);
      plan = buildPlan(steps);
    } catch {
      console.error("Step details unavailable. Reporting the blocking job outcomes.");
    }
  }
  if (values.execute && process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, plan.body + "\n");
  }
  const outcome = values.execute ? reconcileRedIssue(plan) : "dry-run";
  console.log(values.json ? JSON.stringify({ ...plan, outcome }) : `${plan.label} — ${outcome}\n${plan.comment}`);
});
