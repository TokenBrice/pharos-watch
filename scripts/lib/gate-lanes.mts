import { appendFileSync } from "node:fs";
import { renderMarkdownRows } from "./markdown-report.ts";
import { firstActionableError } from "./pr-check-receipt.mts";
import type { CommandResult } from "./command-runner.mts";
import { formatFailureTail, type GateLaneReport, type GateLaneStatus } from "./report-violations.mts";

export type GateLeaf = GateLaneReport & { firstError?: string };

export function appendGateSummary(path: string | undefined, lanes: readonly GateLeaf[]): void {
  if (!path || !lanes.length) return;
  const cell = (text: string) => text.replace(/\s+/g, " ").slice(0, 240)
    .replaceAll("\\", "\\\\").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const lines = renderMarkdownRows({
    headings: ["leaf", "status", "command", "firstError"],
    rows: lanes,
    cells: (lane) => [cell(lane.id), lane.status, cell(lane.command), cell(lane.firstError ?? "")],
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
