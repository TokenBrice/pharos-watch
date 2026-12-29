/**
 * Vitest global setup: keep the gitignored stablecoin catalog artifacts fresh.
 *
 * `coins.generated.json` and the client projections built from it are
 * locally-built (gitignored) inputs that many suites import statically. A copy
 * left stale by a pull or schema change makes those suites fail with
 * misleading validation errors on unrelated coins (observed 2026-08-20: a
 * pre-tightening artifact produced mint-authority schema failures that looked
 * like data regressions). Regenerating here means no test run can observe a
 * stale artifact.
 *
 * Cached input/output metadata guards the fast path so per-suite dev loops stay fast;
 * `npm run check:generated-artifacts` (CI) remains the authoritative
 * content-level guard.
 */
import type { TestProject } from "vitest/node";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, globSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import { selectGeneratedArtifacts } from "../lib/automation-registry.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Keep the ordinary workspace digest independent of the optional packed catalog.
// The graph test checks this small list against every runtime importer. The
// evaluation suites also read the packed bytes from disk for input identity.
export const WORKER_CATALOG_TESTS = new Set([
  "worker/src/__tests__/index.scheduled.test.ts",
  "worker/src/handlers/scheduled/__tests__/context.test.ts",
  "worker/src/handlers/scheduled/__tests__/placed-executor.test.ts",
  "worker/src/handlers/scheduled/__tests__/scheduled-runner-contract.test.ts",
  "worker/src/handlers/scheduled/__tests__/slot-registry.test.ts",
  "worker/src/lib/__tests__/full-stablecoin-catalog.test.ts",
  "scripts/__tests__/generate-safety-score-v9-evaluation-build-manifest.test.ts",
  "shared/lib/__tests__/safety-score-v9-input-identity.test.ts",
  "worker/scripts/__tests__/replay-safety-score-v9.test.ts",
  "worker/scripts/__tests__/measure-v9-resource.nightly.test.ts",
]);

function* stablecoinArtifacts(includeWorker = false) {
  // Expand each dependent's inputs only after its prerequisite has been materialized.
  const only = ["stablecoin-client-registry"];
  if (includeWorker) only.push("stablecoin-worker-full-catalog");
  for (const artifact of selectGeneratedArtifacts({ only })) {
    if (artifact.id === "stablecoin-worker-full-catalog" && !includeWorker) continue;
    yield {
      ...artifact,
      artifactPaths: artifact.outputPaths.map((path: string) => join(REPO_ROOT, path)),
      inputPaths: [
        fileURLToPath(import.meta.url),
        join(REPO_ROOT, artifact.script),
        ...(artifact.id === "stablecoin-client-registry"
          ? [join(REPO_ROOT, "shared/lib/stablecoins/worker-runtime-projection.ts")] : []),
        ...globSync(artifact.sourcePaths, { cwd: REPO_ROOT })
          .map((path) => join(REPO_ROOT, path))
          .filter((path) => statSync(path).isFile()),
      ],
    };
  }
}

// The prepare job publishes this through its run/attempt/SHA-scoped artifact name.
// Include relative paths and file boundaries so renames and missing details invalidate reuse.
export function stablecoinWorkspaceDigest(): string {
  const hash = createHash("sha256");
  function visit(path: string) {
    const stats = lstatSync(path);
    hash.update(JSON.stringify([relative(REPO_ROOT, path), stats.isDirectory() ? null : stats.size]));
    if (stats.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    } else if (stats.isFile()) {
      hash.update(readFileSync(path));
    } else {
      throw new Error(`Unexpected stablecoin workspace entry: ${path}`);
    }
  }
  const paths = new Set<string>();
  for (const { inputPaths, artifactPaths } of stablecoinArtifacts()) {
    for (const path of [...inputPaths, ...artifactPaths]) paths.add(path);
  }
  for (const path of [...paths].sort()) visit(path);
  return hash.digest("hex");
}

function metadataFingerprint(paths: string[]): string {
  const hash = createHash("sha256");
  function visit(path: string) {
    const stats = existsSync(path) ? statSync(path) : undefined;
    hash.update(JSON.stringify([path, stats?.size, stats?.mtimeMs, stats?.ctimeMs]));
    if (stats?.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    }
  }
  for (const path of [...paths].sort()) visit(path);
  return hash.digest("hex");
}

const LOCK_POLL_MS = 50;
const LOCK_TIMEOUT_MS = 60_000;

/**
 * Admit one bootstrap at a time per cache path through an exclusive directory.
 * Waiters poll; a lock is never stolen. If a crashed bootstrap left one behind,
 * remove `${cachePath}.lock` only after confirming no bootstrap is running.
 */
async function withBootstrapLock<T>(lockPath: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lockPath);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${LOCK_TIMEOUT_MS}ms waiting for ${lockPath}; remove it only if no stablecoin artifact bootstrap is running`);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, LOCK_POLL_MS));
    }
  }
  try {
    return await run();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

export async function refreshArtifactsIfChanged({ artifactPaths, inputPaths, cachePath, build, force = false }: {
  artifactPaths: string[];
  inputPaths: string[];
  cachePath: string;
  build: () => void | Promise<void>;
  force?: boolean;
}): Promise<void> {
  await withBootstrapLock(`${cachePath}.lock`, async () => {
    // Fingerprint only after admission, so a waiter observes the winner's output.
    const inputs = metadataFingerprint(inputPaths);
    const current = `${inputs}\n${metadataFingerprint(artifactPaths)}\n`;
    if (!force && existsSync(cachePath) && readFileSync(cachePath, "utf8") === current) return;
    rmSync(cachePath, { force: true });
    await build();
    if (metadataFingerprint(inputPaths) !== inputs) {
      throw new Error("Stablecoin artifact inputs changed during the bootstrap build; rerun to stamp a coherent generation");
    }
    mkdirSync(dirname(cachePath), { recursive: true });
    // ponytail: metadata catches normal edits/deletions; CI checks content when metadata is preserved.
    atomicWriteFileSync(cachePath, `${inputs}\n${metadataFingerprint(artifactPaths)}\n`);
  });
}

export default async function ensureFreshStablecoinArtifacts(project?: TestProject): Promise<void> {
  const selected = project?.vitest.state.getPaths() ?? [];
  const includeWorker = selected.some((path) => WORKER_CATALOG_TESTS.has(relative(REPO_ROOT, path).replaceAll("\\", "/")));
  let verified = false;
  const expected = process.env.PHAROS_STABLECOIN_WORKSPACE_DIGEST;
  if (expected) {
    const start = performance.now();
    try {
      if (stablecoinWorkspaceDigest() === expected) {
        console.log(`[vitest-setup] verified prepared stablecoin artifacts in ${Math.round(performance.now() - start)}ms`);
        if (!includeWorker) return;
        verified = true;
      }
    } catch {
      // A missing or unreadable tree must go through the normal locked bootstrap.
    }
  }
  for (const artifact of stablecoinArtifacts(includeWorker)) {
    if (verified && artifact.id !== "stablecoin-worker-full-catalog") continue;
    await refreshArtifactsIfChanged({
      // A content mismatch overrides metadata. Without proof, use the ordinary
      // locked bootstrap (its local stamps never travel in the archive).
      force: Boolean(expected) && !verified,
      artifactPaths: artifact.artifactPaths,
      inputPaths: artifact.inputPaths,
      cachePath: join(REPO_ROOT, ".cache/vitest-stablecoin-artifacts", `${artifact.id}.stamp`),
      build: () => {
        // The catalog generator parses the existing aggregate before replacing it.
        if (artifact.id === "stablecoin-catalog" && expected) {
          const [aggregate] = artifact.artifactPaths;
          if (existsSync(aggregate)) {
            try {
              JSON.parse(readFileSync(aggregate, "utf8"));
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
              rmSync(aggregate);
            }
          }
        }
        execFileSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, artifact.script)], { cwd: REPO_ROOT, stdio: "pipe" });
        console.log(`[vitest-setup] refreshed ${artifact.id}`);
      },
    });
  }
}
