#!/usr/bin/env node

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const USAGE = "Usage: npm run dev -- [--offline-replay]";
let closeReplay: (() => void) | undefined;
const children = new Set<ChildProcess>();
let shuttingDown = false;

function spawnChild(label: string, command: string, args: string[], env = process.env): void {
  const child = spawn(command, args, {
    env,
    stdio: "inherit",
  });
  children.add(child);

  child.on("exit", (code, signal) => {
    children.delete(child);
    if (shuttingDown) return;
    if (label === "proxy" && code === 0) return;

    shuttingDown = true;
    for (const other of children) {
      other.kill("SIGTERM");
    }
    closeReplay?.();
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });

  child.on("error", (error) => {
    console.error(`[dev:${label}] ${error.message}`);
    children.delete(child);
    shutdown("SIGTERM");
    process.exit(1);
  });
}

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  closeReplay?.();
  for (const child of children) {
    child.kill(signal);
  }
}

async function ensureCompactLogosForDev(): Promise<void> {
  const dirs = [
    resolve(REPO_ROOT, "public/logos/compact"),
    resolve(REPO_ROOT, "public/chains/compact"),
  ];
  if (dirs.every((dir) => existsSync(dir) && readdirSync(dir).length > 0)) return;
  console.log("[dev] Compact logos missing; generating before starting Next...");
  const { generateCompactLogos } = await import("./generate-compact-logos");
  const result = await generateCompactLogos();
  if (!result.ok) {
    throw new Error(`Failed to generate compact logos: ${result.problems.map((problem) => problem.message).join("; ")}`);
  }
}

export async function runDev(argv: readonly string[]) {
  const { values } = parseStrictCliArgs(argv, { options: { "offline-replay": { type: "boolean" } } });
  if (values.help) return console.log(USAGE);
  await ensureCompactLogosForDev();
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  if (values["offline-replay"]) {
    const { startReplay } = await import("./preview-agent");
    const replay = await startReplay(0);
    if (shuttingDown) return replay.close();
    closeReplay = replay.close;
    console.log(`[dev] Using simulated API data on ${replay.origin}`);
    // next.config.ts enables the loopback rewrite only for a nonempty secret.
    // Only Next receives this marker. No authenticated proxy is started.
    spawnChild("next", "next", ["dev", "--webpack"], {
      ...process.env, SITE_API_SHARED_SECRET: "offline-replay", DEV_PROXY_PORT: String(replay.port),
      NEXT_PUBLIC_FORCE_SITE_DATA_PROXY: "false", NEXT_PUBLIC_API_BASE: "",
    });
  } else {
    spawnChild("proxy", process.execPath, ["--import", "tsx", "scripts/maintenance/dev-api-proxy.ts"]);
    spawnChild("next", "next", ["dev", "--webpack"]);
  }
}

runDirectCli(import.meta.url, () => runDev(process.argv.slice(2)), { label: "dev", usage: USAGE });
