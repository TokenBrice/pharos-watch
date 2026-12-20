#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { inspectAgentHooks, runAgentHookSetup } from "./setup-agent-hooks.ts";

type PrepareWorkspaceEnv = Record<string, string | undefined>;
type PrepareWorkspaceCommand = [string, string[]];
interface PrepareWorkspaceSpawnOptions {
  env: PrepareWorkspaceEnv;
  stdio: "inherit";
}
interface PrepareWorkspaceCommandResult {
  status?: number | null;
  error?: Error;
}
type PrepareWorkspaceRunCommand = (
  command: string,
  args: string[],
  options: PrepareWorkspaceSpawnOptions,
) => PrepareWorkspaceCommandResult;

interface RunPrepareWorkspaceOptions {
  env?: PrepareWorkspaceEnv;
  runCommand?: PrepareWorkspaceRunCommand;
}

function isTruthy(value: string | undefined): boolean {
  return value === "1" || String(value ?? "").toLowerCase() === "true";
}

export function isCiEnvironment(env: PrepareWorkspaceEnv = process.env): boolean {
  return isTruthy(env.CI) || isTruthy(env.GITHUB_ACTIONS);
}

export function buildPrepareWorkspaceCommands(env: PrepareWorkspaceEnv = process.env): PrepareWorkspaceCommand[] {
  const commands: PrepareWorkspaceCommand[] = [];
  const ci = isCiEnvironment(env);
  const forceBootstrap = isTruthy(env.PHAROS_PREPARE_BOOTSTRAP);

  if (!ci || forceBootstrap) {
    commands.push(["npm", ["run", "bootstrap:generated"]]);
  }

  if (!ci) {
    // Local clones always carry full history. CI opts in per job through the
    // setup-workspace `bootstrap-history` input so deliberately shallow jobs
    // stay shallow rather than tripping the generators' full-history guard --
    // including a CI caller that forces the ordinary bootstrap.
    commands.push(["npm", ["run", "bootstrap:generated:history"]]);
  }

  return commands;
}

export function runPrepareWorkspace({ env = process.env, runCommand = spawnSync }: RunPrepareWorkspaceOptions = {}): {
  status: number;
} {
  const commands = buildPrepareWorkspaceCommands(env);

  if (commands.length === 0) {
    console.log("[prepare] CI environment detected; skipping local bootstrap.");
    console.log("[prepare] GitHub Actions runs bootstrap:generated explicitly through setup-workspace.");
    return { status: 0 };
  }

  for (const [command, args] of commands) {
    const commandEnv = args[1] === "bootstrap:generated:history"
      ? { ...env, PHAROS_GENERATED_SKIP_EXISTING_DEPS: "1" }
      : env;
    const result = runCommand(command, args, { env: commandEnv, stdio: "inherit" });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      return { status: result.status ?? 1 };
    }
  }

  return { status: 0 };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2));
  if (writeCliHelpIfRequested(values, "Usage: npm run prepare")) return;
  const { status } = runPrepareWorkspace();
  process.exitCode = status;
  if (status !== 0 || isCiEnvironment()) return;

  // Local executable hooks remain per-checkout opt-in. Never rewrite tracked settings during install.
  if (process.env.PHAROS_INSTALL_CODEX_HOOKS === "1") {
    process.exitCode = runAgentHookSetup({ install: true });
  } else {
    const { claude, codex } = inspectAgentHooks();
    if (claude !== "current") console.warn(`[prepare] Claude hooks ${claude}. Run npm run agent:setup -- --check.`);
    if (codex !== "current") console.log(`[prepare] Codex hooks ${codex}. Review npm run agent:setup -- --help to opt in.`);
  }
}, { label: "prepare" });
