#!/usr/bin/env node

import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import {
  createSpawnCommand, runParallelExecutionUnits, runSpawnCommand,
  type CommandImplementation, type SpawnCommand,
} from "../lib/command-runner.mts";

const USAGE = "Usage: node --import tsx scripts/maintenance/run-postbuild.ts [--dry-run] [--json]";
const stages = [
  ["scripts/maintenance/generate-markdown-exports.ts", "scripts/maintenance/inline-homepage-critical-css.ts"],
  ["scripts/maintenance/mark-export-scripts.ts"],
];

export async function runPostbuild(argv: string[], run: CommandImplementation<SpawnCommand> = runSpawnCommand) {
  const { values } = parseStrictCliArgs(argv, {
    options: { "dry-run": { type: "boolean" }, json: { type: "boolean" } },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return 0;
  const json = values.json === true;
  const dryRun = values["dry-run"] === true;
  const plan = stages.map((paths) => paths.map((path) => ({
    ...createSpawnCommand(process.execPath, ["--import", "tsx", path]), captureOutput: json,
  })));
  let status = 0;
  for (const stage of plan) {
    if (dryRun) {
      if (!json) console.log(stage.map(({ cmd }) => cmd).join(" & "));
      continue;
    }
    const result = await runParallelExecutionUnits(
      stage.map((command) => ({ commands: [command] })),
      { label: "postbuild", runCommandImpl: run, reporter: json ? {} : undefined },
    );
    if (json) for (const failure of result.failures) console.error(failure.output ?? failure.error ?? failure.failedCmd);
    status = result.status;
    if (status !== 0) break;
  }
  if (json) console.log(JSON.stringify({ status, dryRun, stages }));
  return status;
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runPostbuild(process.argv.slice(2));
}, { label: "postbuild", usage: USAGE });
