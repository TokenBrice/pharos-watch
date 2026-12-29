#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { findMissingBootstrapArtifacts } from "../lib/missing-artifact-preflight.mts";
import { assertPinnedRuntime, readRuntimeVersions } from "../lib/runtime-guard.mts";
import { inspectAgentHooks } from "./setup-agent-hooks.ts";
import { inspectAgentSkills } from "./sync-agent-skills.mjs";

const root = resolve(import.meta.dirname, "../..");
const usage = "Usage: npm run agent:doctor -- [--json]\nInspect this checkout without changing it. Credential values are never reported.";

function harnessHints() {
  const keys = Object.keys(process.env);
  return Object.entries({
    Codex: /^CODEX_/,
    Claude: /^CLAUDE(?:CODE|_)/,
    Antigravity: /^ANTIGRAVITY(?:_|$)/,
    Hobotnica: /^(?:HOBOTNICA|HBT)_/,
  }).filter(([, pattern]) => keys.some((key) => pattern.test(key))).map(([name]) => name);
}

function runtime() {
  let expectedNode = null;
  let versions;
  try {
    expectedNode = readFileSync(resolve(root, ".nvmrc"), "utf8").trim();
    versions = readRuntimeVersions();
    assertPinnedRuntime(versions, root);
    return { ...versions, expectedNode, expectedNpm: "11.x", status: "current" };
  } catch {
    return { node: process.versions.node, npm: versions?.npm ?? null, expectedNode, expectedNpm: "11.x",
      status: versions ? "mismatch" : "unavailable" };
  }
}

function credentials() {
  // Local site proxy, API curation and Cloudflare operator tools have distinct requirements.
  const names = ["SITE_API_SHARED_SECRET", "SITE_SESSION_SIGNING_KEY", "PHAROS_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];
  let local: NodeJS.Dict<string> = {};
  let status = "readable";
  try {
    local = parseEnv(readFileSync(resolve(root, ".env.local"), "utf8"));
  } catch (error) {
    status = error instanceof Error && "code" in error && error.code === "ENOENT" ? "missing" : "unreadable";
  }
  return {
    status,
    inFile: names.filter((key) => local[key]?.trim()),
    inEnvironment: names.filter((key) => process.env[key]?.trim()),
    missing: status === "unreadable" ? null : names.filter((key) => !local[key]?.trim() && !process.env[key]?.trim()),
  };
}

function gitStatus() {
  try {
    const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return {
      worktree: git("rev-parse", "--show-toplevel"),
      branch: git("branch", "--show-current") || "(detached)",
      status: git("status", "--porcelain") ? "dirty" : "clean",
    };
  } catch {
    return { status: "unavailable" };
  }
}

function fastPath() {
  const result = spawnSync(process.execPath, ["--no-experimental-strip-types", "scripts/ci/pharos-hook-fast.mjs", "--hook=pre-tool-use"], {
    cwd: root, encoding: "utf8", input: JSON.stringify({ command: "git restore ." }),
    env: { ...process.env, NODE_OPTIONS: "", PHAROS_HOOK_DIAGNOSTICS: "0" }, timeout: 5000,
  });
  return result.status === 0 && result.stdout.includes("[rule:git-destructive]") ? "working" : "failed";
}

function generatedArtifacts() {
  const preflight = findMissingBootstrapArtifacts({ cwd: root });
  return {
    status: preflight.ok ? "present" : "missing",
    missingCount: preflight.missing.length,
    missing: preflight.missing.map((entry) => entry.outputPath),
    remediation: preflight.ok ? null : preflight.remediation,
  };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, usage)) return;
  const { canonicalSkills, violations } = inspectAgentSkills(root);
  const report = {
    harnessHints: harnessHints(),
    hooks: { ...inspectAgentHooks(), fastPath: fastPath() },
    skills: { count: canonicalSkills.length, status: violations.length ? "issues" : "healthy", violations },
    runtime: runtime(),
    generatedArtifacts: generatedArtifacts(),
    credentials: credentials(),
    git: gitStatus(),
  };
  if (values.json) {
    console.log(JSON.stringify(report));
    return;
  }
  const { hooks, skills, runtime: versions, generatedArtifacts: generated, credentials: keys, git } = report;
  const missingPreview = generated.missing.slice(0, 5).join(", ")
    + (generated.missing.length > 5 ? `, ... (+${generated.missing.length - 5} more)` : "");
  const generatedLine = generated.status === "present"
    ? "Generated  present"
    : `Generated  missing (${generated.missingCount}: ${missingPreview}; run \`${generated.remediation}\`)`;
  console.log([
    `Harness hints  ${report.harnessHints.join(", ") || "none"}`,
    `Hooks  Claude ${hooks.claude}, Codex ${hooks.codex}, fast runner ${hooks.fastPath}`,
    `Skills  ${skills.status} (${skills.count})`,
    ...violations,
    `Runtime  ${versions.status} (Node ${versions.node}, npm ${versions.npm ?? "unknown"}, expected ${versions.expectedNode ?? "unknown"} and ${versions.expectedNpm})`,
    generatedLine,
    `.env.local  ${keys.status} (${keys.inFile.join(", ") || "no matching names"})`,
    `Environment  ${keys.inEnvironment.join(", ") || "no matching names"}`,
    `Missing names  ${keys.missing === null ? "unknown" : keys.missing.join(", ") || "none"}`,
    `Git  ${git.status} ${git.branch ?? ""} ${git.worktree ?? ""}`.trimEnd(),
  ].join("\n"));
}, { label: "agent:doctor", usage });
