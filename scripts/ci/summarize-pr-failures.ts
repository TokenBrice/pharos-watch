#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCliUsage, parseCliInteger, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { compactResults, laneLeaf, type LaneResult } from "../lib/gate-lanes.mts";
import { renderMarkdownRows } from "../lib/markdown-report.ts";

const usage = `Usage: npm run ci:failures -- (--run id | --pr number | --dir artifacts) [--json]
Hosted writer: --record lane --duration-ms n [--exit-code n | --leaf id=code ...]`;

function isLeaf(leaf: unknown): leaf is LaneResult["leaves"][number] {
  const strings = (list: unknown) => Array.isArray(list) && list.every((s) => typeof s === "string");
  return !!leaf && typeof leaf === "object" && "id" in leaf && typeof leaf.id === "string"
    && "cmd" in leaf && typeof leaf.cmd === "string" && "exitCode" in leaf && Number.isInteger(leaf.exitCode)
    && "errorLines" in leaf && strings(leaf.errorLines) && "failedTests" in leaf && strings(leaf.failedTests);
}

function readResults(dir: string): LaneResult[] {
  const results: LaneResult[] = [];
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || (file.name !== "lane-result.json" && !/^lane-result-[\w.-]+\.json$/.test(file.name))) continue;
    const raw = readFileSync(join(file.parentPath, file.name), "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data.lane !== "string" || !Number.isFinite(data.durationMs) || data.durationMs < 0 ||
        !Array.isArray(data.leaves) || !data.leaves.every(isLeaf) || !["passed", "failed"].includes(data.status)
        || (data.status === "passed" && data.leaves.some((leaf: LaneResult["leaves"][number]) => leaf.exitCode !== 0))
        || (data.omittedLeaves !== undefined && !Number.isInteger(data.omittedLeaves))) {
      throw new Error(`Invalid lane result: ${file.name}`);
    }
    results.push(data);
  }
  return results.sort((a, b) => a.lane.localeCompare(b.lane));
}

export function summarize(results: LaneResult[], json: boolean): string {
  if (!results.length) throw new Error("No lane results available. Check job setup and artifact retention.");
  const failed = results.filter((result) => result.status === "failed").map((result) => ({
    ...result, leaves: result.leaves.filter((leaf) => leaf.exitCode),
  }));
  if (json) return compactResults(failed);
  const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("\\", "\\\\")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("[", "&#91;");
  return compactResults(failed, (lanes) => [
    "### PR failures", "",
    ...renderMarkdownRows({
      headings: ["Lane", "Leaf", "Exit", "Command", "Failed test", "First error"],
      rows: lanes.flatMap(({ lane, leaves, omittedLeaves }) => [
        ...leaves.map((leaf) => [
          lane, leaf.id, String(leaf.exitCode), leaf.cmd, leaf.failedTests[0] ?? "",
          leaf.errorLines.find((line) => !/^(?:FAIL |× |❯ )/.test(line)) ?? leaf.errorLines[0] ?? "See job log",
        ]),
        ...(!leaves.length || omittedLeaves ? [[lane, `${omittedLeaves ?? "Details"} omitted — see job log`, "", "", "", ""]] : []),
      ]),
      cells: (row) => row.map(cell),
      empty: "No failures in the available lane results.",
    }),
  ].join("\n"));
}

function gh(...args: string[]) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function prRun(number: string) {
  const sha = gh("pr", "view", number, "--json", "headRefOid", "--jq", ".headRefOid");
  assertCliUsage(/^[a-f0-9]{40}$/.test(sha), "Cannot determine PR head");
  return gh("api", `repos/{owner}/{repo}/actions/workflows/pull-request-checks.yml/runs?event=pull_request&head_sha=${sha}`,
    "--jq", `[.workflow_runs[] | select(any(.pull_requests[]; .number == ${number}))][0].id // .workflow_runs[0].id`);
}

async function record(lane: string, durationMs: number, code: number, entries: string[]) {
  assertCliUsage(/^[\w-]+$/.test(lane), "Invalid lane");
  const { hostedLaneCommand, PR_PREPARE_COMMANDS } = await import("../lib/pr-lanes.mts");
  const leaves = entries.map((entry) => {
    const match = /^([\w-]+)=(\d+)$/.exec(entry);
    assertCliUsage(match, "Expected --leaf id=code");
    const [, id, status] = match;
    const spec = PR_PREPARE_COMMANDS.find((command) => command.id === id);
    const cmd = spec ? [spec.program, ...spec.args].join(" ") : id === "plan" ? "npm run test:pr -- --plan-out=.tmp/pr-test-plan.json"
      : id === "donor" ? "node --import tsx scripts/ci/check-donation-ledger-transition.ts" : id;
    const path = `.tmp/${id}.log`;
    return laneLeaf(id, cmd, Number(status), existsSync(path) ? readFileSync(path, "utf8") : "");
  });
  const temp = process.env.RUNNER_TEMP;
  assertCliUsage(Boolean(temp), "RUNNER_TEMP is required for --record");
  if (!entries.length) {
    const staticFile = join(temp!, "static-results.json");
    if (lane.startsWith("static-") && existsSync(staticFile)) {
      const children: unknown = JSON.parse(readFileSync(staticFile, "utf8"));
      if (Array.isArray(children) && children.every(isLeaf)) leaves.push(...children);
    }
    if (!leaves.length || (code && !leaves.some((leaf) => leaf.exitCode))) {
      const { id, cmd } = hostedLaneCommand(process.env);
      leaves.push(laneLeaf(id, cmd, code, readFileSync(join(temp!, "lane.log"), "utf8")));
    }
  }
  const status = code || leaves.some((leaf) => leaf.exitCode) ? "failed" : "passed";
  const content = compactResults([{ lane, durationMs, status, leaves }], ([result]) => JSON.stringify(result));
  writeFileSync(join(temp!, `lane-result-${lane}.json`), content + "\n");
}

runDirectCli(import.meta.url, async () => {
  const { values, positionals } = parseStrictCliArgs(process.argv.slice(2), {
    allowPositionals: true,
    conflicts: [["run", "pr", "dir", "record"], ["exit-code", "leaf"]],
    options: {
      run: { type: "string" }, pr: { type: "string" }, dir: { type: "string" }, json: { type: "boolean" },
      record: { type: "string" }, "exit-code": { type: "string" }, "duration-ms": { type: "string" },
      leaf: { type: "string", multiple: true },
    },
  });
  if (writeCliHelpIfRequested(values, usage)) return;
  assertCliUsage(!positionals.length || (positionals.length === 1 && !values.run && !values.pr && !values.dir && !values.record), usage);
  if (typeof values.record === "string") {
    assertCliUsage(!values.json && (values.leaf || values["exit-code"]), usage);
    return record(values.record, parseCliInteger(values["duration-ms"], { name: "--duration-ms", min: 0 }),
      parseCliInteger(values["exit-code"] ?? "0", { name: "--exit-code", min: 0 }), (values.leaf ?? []) as string[]);
  }
  assertCliUsage(!values["duration-ms"] && !values["exit-code"] && !values.leaf, usage);
  if (typeof values.dir === "string") return console.log(summarize(readResults(values.dir), !!values.json));
  const id = values.pr ? prRun(String(parseCliInteger(values.pr, { name: "--pr", min: 1 }))) : values.run ?? positionals[0];
  const run = String(parseCliInteger(id, { name: "--run", min: 1 }));
  const dir = mkdtempSync(join(tmpdir(), "pharos-pr-digest-"));
  try {
    // Jobs can fail during setup, before a writer ever starts. Include those
    // failures and the trusted scanner without downloading raw job logs.
    const view = JSON.parse(gh("run", "view", run, "--json", "status,conclusion,jobs")) as {
      status?: string;
      conclusion?: string | null;
      jobs?: Array<{ name: string; conclusion?: string | null; steps?: Array<{ name: string; conclusion?: string | null }> }>;
    };
    const isUnsuccessful = (c?: string | null) => c === "failure" || c === "timed_out" || c === "cancelled";
    const failedJobs = (view.jobs ?? []).filter((job) => isUnsuccessful(job.conclusion));
    if (failedJobs.length === 0) {
      if (view.status === "completed" && view.conclusion === "success") {
        console.log(values.json ? "[]" : "All PR lanes passed (no failure artifacts).");
      } else if (view.status !== "completed") {
        console.log(values.json ? "[]" : `Workflow run ${run} is ${view.status ?? "in_progress"} (no failed jobs yet).`);
      } else {
        console.log(values.json ? "[]" : `Workflow run ${run} finished with conclusion ${view.conclusion ?? "unknown"} (no failed jobs).`);
      }
      return;
    }
    try {
      gh("run", "download", run, "--pattern", "lane-result-*", "--dir", dir);
    } catch {
      console.error("Lane artifacts unavailable. Showing failed jobs and steps.");
    }
    const results = readResults(dir);
    for (const jobEntry of failedJobs) {
      const step = (jobEntry.steps ?? []).filter((s) => isUnsuccessful(s.conclusion)).map((s) => s.name).join(", ");
      const conclusion = jobEntry.conclusion ?? "failure";
      const lane = jobEntry.name.replace(/^tests \((\d+)\/\d+\)$/, "tests-$1").replace("Pages artifact", "pages-artifact");
      if (results.some((result) => result.lane === lane && result.status === "failed")) continue;
      if (lane === "PR gate" && step === "Require the manifest-selected validation path" && results.some((result) => result.status === "failed")) continue;
      results.push({ lane, status: "failed", durationMs: 0, leaves: [laneLeaf(step || jobEntry.name, "See job log", 1, step || conclusion)] });
    }
    console.log(summarize(results, !!values.json));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
