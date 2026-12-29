#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const PAGES_ARTIFACT_DIRECTORY = "out";
// Local gzip 14.32e6 bytes passed, but 14.87e6 was rejected as 15275KB:
// Cloudflare's effective limit lies between those observations. Leave headroom.
export const WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES = 13.5e6;
// Mirrors Wrangler's "Total Upload ... gzip" figure: one gzip stream over every
// emitted module except private source maps. Calibrated on 2026-12-18 after
// the R2 catalog offload at ~5.60 MB public and ~7.46 MB heavy, both gzip
// against the 13.3 MB budget. Budget changes require review.
export const WORKER_UPLOAD_GZIP_BUDGET_BYTES = 13.3e6;

interface WorkerPackageRunResult {
  status?: number | null;
  error?: unknown;
}

interface WorkerPackageOptions {
  run?: (command: string, args: string[], options: { cwd: string; stdio: "inherit" }) => WorkerPackageRunResult;
}

function findFiles(directory: string, accept: (name: string) => boolean): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...findFiles(path, accept));
    } else if (entry.isFile() && accept(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

function findSourceMaps(directory: string): string[] {
  return findFiles(directory, (name) => name.endsWith(".map"));
}

function gzipSizeReport(bytes: number, budget: number): string {
  const remaining = budget - bytes;
  return `${bytes} gzip bytes (budget ${budget}), headroom ${remaining} bytes (${(100 * remaining / budget).toFixed(2)}%).`;
}

export function checkUploadSize(directory: string): boolean {
  const modules = findFiles(directory, (name) => !name.endsWith(".map") && name !== "README.md").sort();
  const bytes = gzipSync(Buffer.concat(modules.map((path) => readFileSync(path)))).byteLength;
  console.log(`Worker upload ${directory}: ${gzipSizeReport(bytes, WORKER_UPLOAD_GZIP_BUDGET_BYTES)}`);
  if (bytes <= WORKER_UPLOAD_GZIP_BUDGET_BYTES) return true;
  console.error(`Worker upload ${directory} exceeds the ${WORKER_UPLOAD_GZIP_BUDGET_BYTES}-byte gzip upload budget.`);
  return false;
}

export function checkSourceMapSizes(directory: string): boolean {
  let valid = true;
  for (const path of findSourceMaps(directory)) {
    const bytes = gzipSync(readFileSync(path)).byteLength;
    console.log(`Worker source map ${path}: ${gzipSizeReport(bytes, WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES)}`);
    if (bytes > WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES) {
      console.error(`Worker source map ${path} exceeds the ${WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES}-byte gzip budget.`);
      valid = false;
    }
  }
  return valid;
}

/**
 * `upload_source_maps = true` is a deployment-time private upload: Cloudflare
 * retains the map for Workers Logs and never serves it. The Pages artifact is
 * public, so a map emitted under `out/` would publish Worker source.
 */
function checkPrivateSourceMaps(repoRoot: string): boolean {
  const pagesRoot = resolve(repoRoot, PAGES_ARTIFACT_DIRECTORY);
  if (!existsSync(pagesRoot)) return true;
  const [sourceMap] = findSourceMaps(pagesRoot);
  if (!sourceMap) return true;
  console.error(
    `Pages artifact ${pagesRoot} contains a source map (${sourceMap}). ` +
    "Worker source maps are uploaded privately by Cloudflare; never emit source maps into Pages assets.",
  );
  return false;
}

function checkLatin1Scripts(directory: string): boolean {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!checkLatin1Scripts(path)) return false;
    } else if (entry.isFile() && /\.(?:c|m)?js$/.test(entry.name)) {
      const source = readFileSync(path, "utf8");
      const offset = source.search(/[^\u0000-\u00ff]/);
      if (offset !== -1) {
        const code = source.charCodeAt(offset).toString(16).toUpperCase().padStart(4, "0");
        console.error(
          `Worker script ${path} contains non-Latin-1 code unit U+${code} at offset ${offset}. ` +
          "Use equivalent \\uXXXX escapes in Worker source: one raw non-Latin-1 character doubles V8's retained bundle source. " +
          "See docs/worker-infrastructure.md#module-initialization.",
        );
        return false;
      }
      const nonAsciiOffset = source.search(/[^\u0000-\u007f]/);
      if (nonAsciiOffset !== -1) {
        const code = source.charCodeAt(nonAsciiOffset).toString(16).toUpperCase().padStart(4, "0");
        const context = JSON.stringify(source.slice(Math.max(0, nonAsciiOffset - 120), nonAsciiOffset + 80));
        console.warn(
          `Worker script ${path} retains non-ASCII U+${code} at offset ${nonAsciiOffset}; emitted origin/context: ${context}. ` +
          "Escape first-party characters with \\uXXXX. Latin-1 dependency notices are allowed, but UTF-8 loading may still retain two-byte source.",
        );
      }
    }
  }
  return true;
}

// Inspect emitted reachability, not source import spelling: Wrangler resolves aliases
// and dynamic imports before writing the map. Missing evidence must fail closed.
function checkBundleSources(
  directory: string,
  label: string,
  forbidden: string,
  rejectFile: (relPath: string, fullPath: string) => boolean,
  rejectSource: (normalized: string) => boolean,
): boolean {
  let sourceCount = 0;
  let valid = true;
  function reject(path: string): void {
    console.error(`${label} Worker reaches forbidden ${forbidden} source or asset: ${path}`);
    valid = false;
  }
  function visit(current: string): void {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const relPath = relative(directory, path).replaceAll("\\", "/");
      if (rejectFile(relPath, path)) reject(path);
      if (!entry.name.endsWith(".map")) continue;
      try {
        const map: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (
          !map || typeof map !== "object" || !("sources" in map) ||
          !Array.isArray(map.sources) ||
          !map.sources.every((source: unknown) => typeof source === "string" && source.trim().length > 0)
        ) throw new Error("missing sources array");
        for (const source of map.sources as string[]) {
          sourceCount++;
          const slashed = source.replaceAll("\\", "/");
          let offset = 0;
          while (true) {
            if (slashed.startsWith("./", offset)) offset += 2;
            else if (slashed.startsWith("../", offset)) offset += 3;
            else break;
          }
          if (rejectSource(slashed.slice(offset))) reject(source);
        }
      } catch (error) {
        console.error(`Cannot inspect ${label.toLowerCase()} Worker source map ${path}: ${String(error)}`);
        valid = false;
      }
    }
  }
  visit(directory);
  if (sourceCount === 0) {
    console.error(`${label} Worker reachability evidence is missing: no nonempty source map sources.`);
    return false;
  }
  return valid;
}

export function checkHeavyReachability(directory: string): boolean {
  return checkBundleSources(
    directory,
    "Heavy",
    "HTTP/rendering",
    (name) => /\.(?:wasm|ttf|otf|woff2?)$/i.test(name),
    (normalized) =>
      /(?:(?:^|\/)worker\/|^)src\/(?:api\/|routes\/|handlers\/http\/|router\.[cm]?[jt]sx?$|handlers\/scheduled\/public-runners\.[cm]?[jt]s$)/.test(normalized) ||
      // Telegram HTTP seams include the HTTP-bearing telegram-pulse.ts.
      /(?:(?:^|\/)worker\/|^)src\/telegram\/(?:webhook|commands|callbacks|settings|presentation|ops|mini-app|admin)\//.test(normalized) ||
      /(?:^|\/)fonts?\//.test(normalized) ||
      /\.(?:wasm|ttf|otf|woff2?)(?:$|\?)/i.test(normalized) ||
      /(?:^|\/)(?:@resvg|satori|yoga-wasm-web)(?:\/|$)/.test(normalized),
  );
}

const FULL_CATALOG_ASSET = /(?:^|[-/])coins\.(?:worker\.|worker-full\.)?generated\.json$/;

/**
 * The public Worker runs on the bounded runtime registry. Without its
 * `#pharos-full-catalog` alias, a reachable full registry would silently fall
 * back to the 37 MB `coins.generated.json`, so any path to it fails the package.
 */
function checkPublicCatalogIsolation(directory: string): boolean {
  return checkBundleSources(
    directory,
    "Public",
    "full-catalog",
    (name) => FULL_CATALOG_ASSET.test(name),
    (normalized) =>
      normalized.includes("#pharos-full-catalog") ||
      /(?:(?:^|\/)worker\/|^)src\/lib\/full-stablecoin-catalog\.[cm]?[jt]s$/.test(normalized) ||
      /(?:^|\/)shared\/lib\/stablecoins\/(?:registry|full-catalog)\.[cm]?[jt]s$/.test(normalized) ||
      FULL_CATALOG_ASSET.test(normalized),
  );
}

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const cachedMethodologyShardHashesByRoot = new Map<string, ReadonlySet<string>>();

function getMethodologyShardHashes(repoRoot = REPO_ROOT): ReadonlySet<string> {
  const cached = cachedMethodologyShardHashesByRoot.get(repoRoot);
  if (cached) return cached;
  const dir = resolve(repoRoot, "shared/data/methodology-changelogs");
  const hashes = new Set<string>();
  if (existsSync(dir)) {
    for (const file of findFiles(dir, (name) => name.endsWith(".json"))) {
      hashes.add(createHash("sha256").update(readFileSync(file)).digest("hex"));
    }
  }
  if (hashes.size > 0) cachedMethodologyShardHashesByRoot.set(repoRoot, hashes);
  return hashes;
}

/**
 * Raw methodology changelog histories (1.79 MB prose JSON) stay out of both
 * Public and Heavy Worker bundles; Worker code reads lightweight generated
 * version leaves, `windows.generated.ts`, or compressed `tape.generated.json`.
 */
export function checkWorkerMethodologyIsolation(directory: string, role: string, repoRoot = REPO_ROOT): boolean {
  const label = role === "heavy" ? "Heavy" : "Public";
  const shardHashes = getMethodologyShardHashes(repoRoot);
  return checkBundleSources(
    directory,
    label,
    "methodology-changelog-prose",
    (relPath, fullPath) => {
      if (/(?:^|\/)shared\/data\/methodology-changelogs\//.test(relPath)) return true;
      if (!relPath.endsWith(".json") || shardHashes.size === 0) return false;
      try {
        return shardHashes.has(createHash("sha256").update(readFileSync(fullPath)).digest("hex"));
      } catch {
        return false;
      }
    },
    (normalized) =>
      /(?:^|\/)shared\/lib\/methodology-versions\/registry\.generated\.[cm]?[jt]s$/.test(normalized) ||
      /(?:^|\/)shared\/data\/methodology-changelogs\//.test(normalized),
  );
}

export function checkWorkerPackage({ run = spawnSync }: WorkerPackageOptions = {}): WorkerPackageRunResult {
  const repoRoot = process.cwd();
  if (!checkPrivateSourceMaps(repoRoot)) return { status: 1 };
  for (const [role, config] of [["public", "wrangler.toml"], ["heavy", "wrangler.heavy.toml"]]) {
    const outputDirectory = resolve(repoRoot, `.cache/release-check/worker-bundle-${role}`);
    rmSync(outputDirectory, { force: true, recursive: true });
    const result = run(
      "npx",
      ["--no-install", "wrangler", "deploy", "--strict", "--config", config, "--dry-run", "--outdir", outputDirectory],
      { cwd: resolve(repoRoot, "worker"), stdio: "inherit" },
    );
    if (result.error || result.status !== 0) return { status: result.status ?? 1 };
    if (!checkSourceMapSizes(outputDirectory)) return { status: 1 };
    if (!checkUploadSize(outputDirectory)) return { status: 1 };
    if (!checkLatin1Scripts(outputDirectory)) return { status: 1 };
    if (role === "heavy" && !checkHeavyReachability(outputDirectory)) return { status: 1 };
    if (role === "public" && !checkPublicCatalogIsolation(outputDirectory)) return { status: 1 };
    if (!checkWorkerMethodologyIsolation(outputDirectory, role)) return { status: 1 };
  }
  return { status: 0 };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2));
  if (writeCliHelpIfRequested(values, "Usage: tsx scripts/ci/check-worker-package.ts")) return;
  const worker = JSON.parse(readFileSync(resolve("worker/package.json"), "utf8"));
  const root = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  const expected = "node ../node_modules/typescript-7/bin/tsc --noEmit";
  if (!root.devDependencies?.["typescript-7"]?.startsWith("npm:typescript@7.")
    || worker.scripts?.typecheck !== expected
    || root.scripts?.["typecheck:worker"] !== `cd worker && ${expected}`) {
    throw new Error("Worker and root typecheck:worker must use the same root TypeScript 7 compiler.");
  }
  process.exitCode = checkWorkerPackage().status;
});
