#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { isRecord } from "../../shared/lib/type-guards.ts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { buildHookConfig, HOOK_MANIFEST } from "../lib/hook-manifest.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const HOOKS_PATH = resolve(ROOT, ".codex/hooks.json");
const CLAUDE_PATH = resolve(ROOT, ".claude/settings.json");
const CODEX_CONFIG_PATH = resolve(homedir(), ".codex/config.toml");
const WORKTREE_NOTE =
  "Codex hooks are per-checkout; re-run with PHAROS_INSTALL_CODEX_HOOKS=1 in this worktree.";
const DISABLED_HOOK_HINT = "Review disabled hooks in Codex /hooks; installation alone does not prove invocation.";

type CodexHookEvent = keyof typeof HOOK_MANIFEST;
type Harness = "claude" | "codex";

type CodexHookState = {
  event: CodexHookEvent;
  eventIndex: number;
  hookIndex: number;
  label: string;
  stateKey: string;
};

export type GitWorktreePaths = {
  checkoutRoot: string;
  commonDir: string;
};

export function buildCodexHookConfig() {
  return buildHookConfig("codex");
}

export function renderCodexHookConfig() {
  return `${JSON.stringify(buildCodexHookConfig(), null, 2)}\n`;
}

function toSnakeCase(value: string) {
  return value.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
}

// Only claim exact commands generated for this event. Preserve custom matchers,
// sibling hooks, extra fields and array indices (Codex stores state by index).
function planConfig(path: string, harness: Harness) {
  const exists = existsSync(path);
  const config: unknown = exists ? JSON.parse(readFileSync(path, "utf8")) : {};
  if (!isRecord(config)) throw new Error(`Invalid hook config at ${path}`);
  if (!("hooks" in config)) config.hooks = {};
  const hooks = config.hooks;
  if (!isRecord(hooks)) throw new Error(`Invalid hook config at ${path}`);
  const expected = buildHookConfig(harness).hooks;
  const legacy = buildHookConfig(harness, true).hooks;
  const states: CodexHookState[] = [];
  let changed = false;
  for (const event of Object.keys(expected) as CodexHookEvent[]) {
    if (!(event in hooks)) hooks[event] = [];
    const groups = hooks[event];
    if (!Array.isArray(groups)) throw new Error(`Invalid ${event} config at ${path}`);
    const group = expected[event][0];
    const target = group.hooks[0];
    const old = legacy[event][0].hooks[0].command;
    let found = false;
    for (const [eventIndex, entry] of groups.entries()) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) throw new Error(`Invalid ${event} group at ${path}`);
      if (entry.matcher !== group.matcher) continue;
      for (const [hookIndex, hook] of entry.hooks.entries()) {
        if (!isRecord(hook) || hook.type !== "command" || (hook.command !== old && hook.command !== target.command)) continue;
        if (hook.command !== target.command || hook.timeout !== target.timeout) {
          Object.assign(hook, target);
          changed = true;
        }
        found = true;
        states.push(hookState(path, event, eventIndex, hookIndex));
      }
    }
    if (!found) {
      states.push(hookState(path, event, groups.length, 0));
      groups.push(group);
      changed = true;
    }
  }
  return { config, states, status: !exists ? "missing" : changed ? "stale" : "current" };
}

function hookState(path: string, event: CodexHookEvent, eventIndex: number, hookIndex: number): CodexHookState {
  const key = toSnakeCase(event);
  return { event, eventIndex, hookIndex, label: `${key}[${eventIndex}]`,
    stateKey: `${resolve(path)}:${key}:${eventIndex}:${hookIndex}` };
}

export function getCodexHookStates(hooksPath = HOOKS_PATH): CodexHookState[] {
  return planConfig(hooksPath, "codex").states;
}

function installHooks(path: string, harness: Harness) {
  if ([path, dirname(path)].some((file) => lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new Error(`Refusing to install through a symlink at ${path}`);
  }
  const plan = planConfig(path, harness);
  if (plan.status === "current") return;
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(plan.config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

export function inspectAgentHooks() {
  function inspect(path: string, harness: Harness) {
    try {
      return planConfig(path, harness).status;
    } catch {
      return "unreadable";
    }
  }
  return { claude: inspect(CLAUDE_PATH, "claude"), codex: inspect(HOOKS_PATH, "codex") };
}

export function parseCodexHookStates(configText: string): Map<string, boolean> {
  const states = new Map<string, boolean>();
  let activeStateKey: string | undefined;

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const table = line.match(/^\[hooks\.state\."([^"]+)"\]/);
    const trailing = table ? line.slice(table[0].length).trim() : "";
    if (table && (!trailing || trailing.startsWith("#"))) {
      activeStateKey = table[1];
      continue;
    }

    if (line.startsWith("[")) {
      activeStateKey = undefined;
      continue;
    }

    if (!activeStateKey) {
      continue;
    }

    const enabled = line.split("#", 1)[0].trim().match(/^enabled\s*=\s*(true|false)$/);
    if (enabled) {
      states.set(activeStateKey, enabled[1] === "true");
    }
  }

  return states;
}

export function isLinkedWorktree({ checkoutRoot, commonDir }: GitWorktreePaths) {
  const absoluteCheckoutRoot = resolve(checkoutRoot);
  const absoluteCommonDir = resolve(absoluteCheckoutRoot, commonDir);
  return absoluteCheckoutRoot !== dirname(absoluteCommonDir);
}

function readGitWorktreePaths(): GitWorktreePaths | undefined {
  try {
    const output = execFileSync("git", ["rev-parse", "--show-toplevel", "--git-common-dir"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const [checkoutRoot, commonDir] = output.trim().split(/\r?\n/);
    if (!checkoutRoot || !commonDir) {
      return undefined;
    }
    return { checkoutRoot, commonDir };
  } catch {
    return undefined;
  }
}

function readCodexHookStates(configPath: string) {
  if (!existsSync(configPath)) {
    return new Map<string, boolean>();
  }

  try {
    return parseCodexHookStates(readFileSync(configPath, "utf8"));
  } catch {
    return new Map<string, boolean>();
  }
}

function reportCodexHookStates({ hooksPath, configPath, installed }: { hooksPath: string; configPath: string; installed: boolean }) {
  const states = readCodexHookStates(configPath);
  let hasDisabledHook = false;

  for (const hook of getCodexHookStates(hooksPath)) {
    const enabled = states.get(hook.stateKey);
    const state = enabled === undefined ? "unknown (no state recorded)" : `enabled=${enabled}`;
    console.log(`${hook.label}: ${installed ? "installed" : "not installed"}, ${state}`);
    hasDisabledHook ||= enabled === false;
  }

  console.log("Invocation: unverified; confirm a safe tool call in the active Codex session. Recorded per-hook state does not include feature or managed-policy overrides.");
  if (hasDisabledHook) {
    console.log(DISABLED_HOOK_HINT);
  }
}

function reportWorktreeNote(worktreePaths: GitWorktreePaths | undefined) {
  if (worktreePaths && isLinkedWorktree(worktreePaths)) {
    console.log(WORKTREE_NOTE);
  }
}

export function runAgentHookSetup({
  hooksPath = HOOKS_PATH,
  configPath = CODEX_CONFIG_PATH,
  install = process.env.PHAROS_INSTALL_CODEX_HOOKS === "1",
  worktreePaths = readGitWorktreePaths(),
} = {}) {
  if (install) installHooks(hooksPath, "codex");
  const installed = planConfig(hooksPath, "codex").status === "current";
  console.log(installed
    ? "Codex project hooks are installed and current."
    : "Review hook commands, then run PHAROS_INSTALL_CODEX_HOOKS=1 npm run agent:setup in this checkout.");
  reportCodexHookStates({ hooksPath, configPath, installed });
  reportWorktreeNote(worktreePaths);
  return installed ? 0 : 1;
}

const usage = `Usage: npm run agent:setup -- [--check | --write-claude] [--json]
--check verifies tracked Claude hooks and any installed Codex hooks without writing.
--write-claude updates the tracked settings. Set PHAROS_INSTALL_CODEX_HOOKS=1
without either flag to merge the reviewed Codex commands into the local checkout.`;
runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { check: { type: "boolean" }, "write-claude": { type: "boolean" }, json: { type: "boolean" } },
    conflicts: [["check", "write-claude"]],
  });
  if (writeCliHelpIfRequested(values, usage)) return;
  if (values["write-claude"]) installHooks(CLAUDE_PATH, "claude");
  else if (!values.check) {
    if (!values.json) {
      process.exitCode = runAgentHookSetup();
      return;
    }
    if (process.env.PHAROS_INSTALL_CODEX_HOOKS === "1") installHooks(HOOKS_PATH, "codex");
  }
  const status = inspectAgentHooks();
  console.log(values.json ? JSON.stringify(status) : `Claude ${status.claude}, Codex ${status.codex}`);
  if (status.claude !== "current" || (!values["write-claude"] && status.codex !== "current" &&
      !(values.check && status.codex === "missing"))) process.exitCode = 1;
}, { label: "agent:setup", usage });
