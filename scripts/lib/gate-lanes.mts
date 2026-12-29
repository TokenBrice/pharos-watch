import { appendFileSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { renderMarkdownRows } from "./markdown-report.ts";
import type { CommandResult } from "./command-runner.mts";
import { formatFailureTail, type GateLaneReport, type GateLaneStatus } from "./report-violations.mts";

export type GateLeaf = GateLaneReport & { firstError?: string; exitCode?: number };

export function actionableLines(output: string | undefined): string[] {
  const lines = stripVTControlCharacters(output ?? "").split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/^(?:>|npm (?:warn|notice)|npm (?:error|ERR!) (?:Lifecycle|command failed))/i.test(line));
  const errors = lines.filter((line) => /error|fail|exception|cannot|could not|ENOENT|violation|✖|×|❯|^\[budget\]/i.test(line));
  return errors.length ? [...new Set(errors)].slice(0, 20) : lines.filter((line) => !line.startsWith("[check:")).slice(0, 1);
}

export function firstActionableError(output: string | undefined, fallback: string): string {
  return actionableLines(output)[0] ?? fallback;
}

export function appendGateSummary(path: string | undefined, lanes: readonly GateLeaf[]): void {
  if (!lanes.length) return;
  // The static coordinator already collected each child. Transport those
  // results directly instead of reparsing interleaved console output.
  if (process.env.PHAROS_STATIC_RESULTS && process.env.npm_lifecycle_event === "check:pr:static") {
    const leaves = lanes.map((leaf) => laneLeaf(leaf.id, leaf.command,
      leaf.exitCode ?? (leaf.status === "passed" ? 0 : leaf.status === "skipped" ? 130 : 1),
      [leaf.firstError, leaf.failureTail].filter(Boolean).join("\n"), leaf.durationMs));
    writeFileSync(process.env.PHAROS_STATIC_RESULTS, JSON.stringify(leaves));
  }
  if (!path) return;
  const cell = (text: string) => text.replace(/\s+/g, " ").slice(0, 240)
    .replaceAll("\\", "\\\\").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const lines = renderMarkdownRows({
    headings: ["leaf", "status", "durationMs", "command", "firstError"],
    rows: lanes,
    cells: (lane) => [cell(lane.id), lane.status, String(lane.durationMs), cell(lane.command), cell(lane.firstError ?? "")],
  });
  appendFileSync(path, lines.join("\n") + "\n\n");
}

export function gateFailure(result: CommandResult): string {
  return firstActionableError(result.output, result.error?.message ?? `Exit ${result.status}`);
}

export interface RunGateLanesOptions<TCommand> {
  command: (command: TCommand) => string;
  failureTail?: (result: CommandResult, command: TCommand) => string;
  id: (command: TCommand) => string;
  now?: () => number;
  onResult?: (result: CommandResult, command: TCommand, lane: GateLeaf) => void;
  run: (command: TCommand) => Promise<number | CommandResult> | number | CommandResult;
  status?: (result: CommandResult, command: TCommand) => GateLaneStatus;
}

function normalizeCommandResult(result: number | CommandResult): CommandResult {
  if (typeof result === "number") return { status: result, aborted: false };
  return result.error && !result.status ? { ...result, status: 1 } : result;
}

export async function runGateLanes<TCommand>(
  commands: readonly TCommand[],
  {
    failureTail = (result) => result.status === 0 || result.aborted ? "" : formatFailureTail(result.output),
    command: getCommand,
    onResult,
    run,
    id: getId,
    now = Date.now,
    status = (result) => result.aborted ? "skipped" : result.status === 0 ? "passed" : "failed",
  }: RunGateLanesOptions<TCommand>,
): Promise<GateLeaf[]> {
  const lanes: GateLeaf[] = commands.map((command) => ({
    id: getId(command),
    command: getCommand(command),
    status: "skipped",
    durationMs: 0,
    failureTail: "",
  }));

  for (const [index, command] of commands.entries()) {
    const startedAt = now();
    let result: CommandResult;
    try {
      result = normalizeCommandResult(await run(command));
    } catch (error) {
      result = {
        status: 1,
        aborted: false,
        output: error instanceof Error ? error.message : String(error),
      };
    }

    const laneStatus = status(result, command);
    lanes[index] = {
      ...lanes[index],
      durationMs: Math.max(0, now() - startedAt),
      failureTail: failureTail(result, command),
      status: laneStatus,
      ...(laneStatus === "failed" ? { firstError: gateFailure(result) } : {}),
    };
    onResult?.(result, command, lanes[index]);
  }

  return lanes;
}

export interface LaneResult {
  lane: string;
  status: "passed" | "failed";
  durationMs: number;
  leaves: Array<{ id: string; cmd: string; exitCode: number; durationMs?: number; failedTests: string[]; errorLines: string[] }>;
  omittedLeaves?: number;
}

export function laneLeaf(id: string, cmd: string, exitCode: number, output = "", durationMs?: number): LaneResult["leaves"][number] {
  const failedTests = exitCode ? [...stripVTControlCharacters(output).matchAll(/^\s*(?:FAIL\s+|×\s+)(.+)$/gm)]
    .map((match) => match[1].trim()).slice(0, 20) : [];
  return { id, cmd, exitCode, durationMs, failedTests, errorLines: exitCode ? actionableLines(output) : [] };
}

/** Keep the first error of each failure ahead of additional context or passing leaves. */
export function compactResults(results: LaneResult[], render: (results: LaneResult[]) => string = JSON.stringify): string {
  for (const [width, lines] of [[400, 20], [200, 5], [120, 1], [60, 1], [30, 1], [12, 1]]) {
    const clip = (s: string) => s.length > width ? s.slice(0, width - 1) + "…" : s;
    const compact = results.map((result) => ({
      ...result,
      leaves: result.leaves.filter((leaf) => lines > 1 || leaf.exitCode || result.status === "passed").map((leaf) => ({
        ...leaf, cmd: clip(leaf.cmd), failedTests: leaf.failedTests.slice(0, lines).map(clip),
        errorLines: leaf.errorLines.slice(0, lines).map(clip),
      })),
    }));
    const text = render(compact);
    if (Buffer.byteLength(text) < 4700) return text;
  }
  // Extreme fan-out. Never imply complete evidence when even the identifiers overflow.
  const subset = results.map((result) => ({ ...result, leaves: result.leaves.filter((leaf) => leaf.exitCode || result.status === "passed")
    .map((leaf) => ({ ...leaf, cmd: "", failedTests: [], errorLines: [] })) }));
  while (subset.length) {
    const text = render(subset);
    if (Buffer.byteLength(text) < 4700) return text;
    const largest = subset.reduce((a, b) => a.leaves.length > b.leaves.length ? a : b);
    if (!largest.leaves.length) break;
    largest.leaves.pop();
    largest.omittedLeaves = (largest.omittedLeaves ?? 0) + 1;
  }
  throw new Error("Too many lanes to summarize");
}
