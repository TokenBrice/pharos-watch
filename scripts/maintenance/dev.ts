#!/usr/bin/env node

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import type { CompactLogoPaths, GenerateCompactLogosResult } from "./generate-compact-logos";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const USAGE = "Usage: npm run dev -- [--offline-replay | --ensure-compact-logos]";
const COMPACT_LOGO_SOURCE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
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

function defaultDevCompactLogoPaths(): CompactLogoPaths {
  return {
    logosDir: resolve(REPO_ROOT, "public/logos"),
    compactDir: resolve(REPO_ROOT, "public/logos/compact"),
    mapPath: resolve(REPO_ROOT, "src/lib/logo-variants.generated.json"),
    chainsDir: resolve(REPO_ROOT, "public/chains"),
    compactChainsDir: resolve(REPO_ROOT, "public/chains/compact"),
  };
}

interface LogoVariantCollection {
  sizes: number[];
  sources: string[];
}

function isCompactLogoCacheFresh(paths: CompactLogoPaths): boolean {
  if (!existsSync(paths.mapPath)) return false;
  let mapStat: { mtimeMs: number };
  let parsed: Record<string, LogoVariantCollection>;
  try {
    mapStat = statSync(paths.mapPath);
    const raw = JSON.parse(readFileSync(paths.mapPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    parsed = raw as Record<string, LogoVariantCollection>;
  } catch {
    return false;
  }

  const collections = [
    { prefix: "/logos", sourceDir: paths.logosDir, outputDir: paths.compactDir, requireAllRasters: false },
    ...(paths.chainsDir && paths.compactChainsDir
      ? [{ prefix: "/chains", sourceDir: paths.chainsDir, outputDir: paths.compactChainsDir, requireAllRasters: true }]
      : []),
  ];

  for (const collection of collections) {
    const entry = parsed[collection.prefix];
    if (!entry || !Array.isArray(entry.sizes) || !Array.isArray(entry.sources) || entry.sizes.length === 0) {
      return false;
    }
    if (!existsSync(collection.sourceDir) || !existsSync(collection.outputDir)) return false;

    const rasterEntries = readdirSync(collection.sourceDir, { withFileTypes: true })
      .filter((item) => item.isFile() && COMPACT_LOGO_SOURCE_EXTS.has(extname(item.name).toLowerCase()))
      .map((item) => item.name);
    const sourceMtimes = new Map<string, number>();
    for (const name of rasterEntries) {
      const mtimeMs = statSync(resolve(collection.sourceDir, name)).mtimeMs;
      if (mtimeMs > mapStat.mtimeMs) return false;
      sourceMtimes.set(name, mtimeMs);
    }

    const mappedSources = new Set(entry.sources);
    if (collection.requireAllRasters) {
      for (const name of rasterEntries) {
        if (!mappedSources.has(name)) return false;
      }
    }

    const expectedOutputs = new Set<string>();
    for (const sourceName of entry.sources) {
      const sourceMtimeMs = sourceMtimes.get(sourceName);
      if (sourceMtimeMs === undefined) return false;
      const baseName = basename(sourceName, extname(sourceName));
      for (const size of entry.sizes) {
        const outName = `${baseName}${size === 100 ? "-100" : ""}.webp`;
        expectedOutputs.add(outName);
        const outPath = resolve(collection.outputDir, outName);
        if (!existsSync(outPath)) return false;
        if (statSync(outPath).mtimeMs < sourceMtimeMs) return false;
      }
    }

    const actualOutputs = readdirSync(collection.outputDir);
    if (actualOutputs.length !== expectedOutputs.size) return false;
    for (const outName of actualOutputs) {
      if (!expectedOutputs.has(outName)) return false;
    }
  }

  return true;
}

export async function ensureCompactLogosForDev(
  paths: CompactLogoPaths = defaultDevCompactLogoPaths(),
  generate?: (paths: CompactLogoPaths) => Promise<GenerateCompactLogosResult>,
): Promise<boolean> {
  if (isCompactLogoCacheFresh(paths)) return false;
  console.log("[dev] Compact logos missing or stale; generating before starting Next...");
  const runGenerate = generate ?? (await import("./generate-compact-logos")).generateCompactLogos;
  const result = await runGenerate(paths);
  if (!result.ok) {
    throw new Error(`Failed to generate compact logos: ${result.problems.map((problem) => problem.message).join("; ")}`);
  }
  return true;
}

export async function runDev(argv: readonly string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "offline-replay": { type: "boolean" },
      "ensure-compact-logos": { type: "boolean" },
    },
    conflicts: [["offline-replay", "ensure-compact-logos"]],
  });
  if (values.help) return console.log(USAGE);
  await ensureCompactLogosForDev();
  if (values["ensure-compact-logos"]) return;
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
