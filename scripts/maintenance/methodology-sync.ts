#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { METHODOLOGY_LANES } from "@shared/lib/methodology-versions/metadata.mts";
import {
  CliUsageError,
  parseStrictCliArgs,
  runDirectCli,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const VALID_METHODOLOGY_LANES = new Set<string>(METHODOLOGY_LANES.map((lane) => lane.key));

const USAGE = `Usage: node --import tsx scripts/maintenance/methodology-sync.ts [--accept-methodology-digest=<lane> ...]

Regenerate methodology version artifacts, OpenAPI, public API reference docs,
doc contract blocks, and the ADR-3 methodology ledger in dependency order.

Options:
  --accept-methodology-digest=<lane>  Rebaseline one lane's digest under its unchanged version (repeatable)
  -h, --help                          Show this help`;

export interface MethodologySyncStep {
  readonly script: string;
  readonly args: readonly string[];
}

export type MethodologySyncStepRunner = (step: MethodologySyncStep, repoRoot: string) => void;

export function buildMethodologySyncSteps(acceptedLanes: readonly string[]): readonly MethodologySyncStep[] {
  return [
    { script: "scripts/build-data/generate-methodology-versions.ts", args: [] },
    { script: "scripts/maintenance/generate-openapi-spec.ts", args: [] },
    { script: "scripts/maintenance/generate-api-reference.ts", args: [] },
    { script: "scripts/maintenance/generate-doc-contracts.ts", args: [] },
    {
      script: "scripts/maintenance/generate-doc-contracts.ts",
      args: [
        "--record-methodology-ledger",
        ...acceptedLanes.map((lane) => `--accept-methodology-digest=${lane}`),
      ],
    },
  ];
}

function defaultRunStep(step: MethodologySyncStep, repoRoot: string): void {
  execFileSync(process.execPath, ["--import", "tsx", resolve(repoRoot, step.script), ...step.args], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

export function runMethodologySyncCli(
  argv: readonly string[] = process.argv.slice(2),
  {
    repoRoot = ROOT,
    runStep = defaultRunStep,
    stdout = process.stdout,
  }: {
    repoRoot?: string;
    runStep?: MethodologySyncStepRunner;
    stdout?: { write: (text: string) => unknown };
  } = {},
): void {
  // Parse and validate every argument before invoking any writer.
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "accept-methodology-digest": { type: "string", multiple: true },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE, stdout)) return;
  const acceptedValue = values["accept-methodology-digest"];
  const acceptedLanes = Array.isArray(acceptedValue) ? acceptedValue.map(String) : [];
  for (const lane of acceptedLanes) {
    if (!VALID_METHODOLOGY_LANES.has(lane)) {
      throw new CliUsageError(
        `Unknown methodology lane "${lane}" for --accept-methodology-digest. Valid lanes: ${[...VALID_METHODOLOGY_LANES].sort().join(", ")}`,
      );
    }
  }
  for (const step of buildMethodologySyncSteps(acceptedLanes)) {
    runStep(step, repoRoot);
  }
}

runDirectCli(import.meta.url, () => runMethodologySyncCli(), {
  label: "methodology:sync",
  usage: USAGE,
});
