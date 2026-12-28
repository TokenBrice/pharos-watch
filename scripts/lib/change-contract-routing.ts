import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { hasDeployImpact, hasPagesDeployImpact, hasWorkerDeployImpact, normalizeRepoPath } from "./deploy-impact.mts";
import { collectGitPaths } from "./changed-files.mts";
import type { PathFamily, RunbookEntry } from "./doc-ownership-registry.mts";
import type * as RoutingRegistry from "./doc-ownership-registry.mts";
import { unique, require, REPO_ROOT, normalizeChangedFiles } from "./change-contract-common.ts";

type GitExec = (
  file: string,
  args: readonly string[],
  options: { cwd: string; encoding: "utf8" },
) => string;

export interface MatchedMapping {
  id: string;
  label: string;
  matchedFiles: string[];
  risk: string;
  tier: "specific" | "fallback";
}

export interface ChangeContract {
  changedFiles: string[];
  checks: string[];
  declaredTests: string[];
  deploy: {
    deployImpact: boolean;
    pagesImpact: boolean;
    workerImpact: boolean;
  };
  mappings: MatchedMapping[];
  runbooks: RunbookEntry[];
  scopedContext: string[];
  source: ChangeSource;
  warnings: string[];
}

export type ChangeSource = "explicit files" | "staged index" | "base/head range" | "working tree";

interface ChangedFileOptions {
  baseRef?: string;
  execFile?: GitExec;
  headRef?: string;
  staged?: boolean;
}

const RISK_RANK: ReadonlyMap<string, number> = new Map([
  ["high", 3],
  ["medium", 2],
  ["low", 1],
]);

function isGuide(file: string): boolean {
  return file === "CLAUDE.md" || /(?:^|\/)AGENTS\.md$/.test(file);
}

let routingRegistry: typeof RoutingRegistry | undefined;
function getRoutingRegistry() {
  return routingRegistry ??= require("./doc-ownership-registry.mts") as typeof RoutingRegistry;
}

export class ExplicitPathError extends Error {}

function fileMatchesRule(file: string, rule: PathFamily): boolean {
  if (isGuide(file) && rule.id !== "agent-guides") return false;
  return rule.sourceGlobs.some((glob) => getRoutingRegistry().matchesOwnershipGlob(file, glob));
}

function compareFamilyRisk(a: PathFamily, b: PathFamily): number {
  if (a.tier !== b.tier) return a.tier === "specific" ? -1 : 1;
  const rankDelta = (RISK_RANK.get(b.risk) ?? 0) - (RISK_RANK.get(a.risk) ?? 0);
  if (rankDelta !== 0) return rankDelta;
  return a.label.localeCompare(b.label);
}

function discoverScopedContext(files: readonly string[]): string[] {
  const discovered: string[] = [];
  for (const file of files) {
    let directory = dirname(file);
    while (directory !== "." && directory !== "/") {
      const candidate = `${normalizeRepoPath(directory)}/AGENTS.md`;
      if (existsSync(resolve(REPO_ROOT, candidate))) discovered.push(candidate);
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return unique(discovered);
}

interface ExplicitPathResolution {
  existencePaths: string[];
  rawPath: string;
  repoPath: string;
}

const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/;

function isWindowsDriveAbsolutePath(value: string): boolean {
  return WINDOWS_DRIVE_ABSOLUTE_PATH.test(value);
}

function isAbsoluteRepoPath(value: string): boolean {
  return isAbsolute(value) || isWindowsDriveAbsolutePath(value);
}

function getRelativeRepoPath(absolutePath: string, root: string): string | null {
  const relativePath = normalizeRepoPath(relative(resolve(root), absolutePath));
  if (
    relativePath === ".." ||
    relativePath.startsWith("../") ||
    isAbsoluteRepoPath(relativePath)
  ) {
    return null;
  }
  return relativePath.replace(/^(?:\.\/)+/, "");
}

function getCurrentWorktreeRoot(execFile: GitExec = execFileSync as GitExec): string {
  try {
    const output = execFile("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
      encoding: "utf8",
    }).trim();
    return output ? resolve(normalizeRepoPath(output)) : REPO_ROOT;
  } catch {
    return REPO_ROOT;
  }
}

function validateExistingExplicitPath(
  { existencePaths, rawPath }: ExplicitPathResolution,
  roots: readonly string[],
): void {
  const existingPaths = existencePaths.filter((path) => existsSync(path));
  if (existingPaths.length === 0) return;

  const realRoots = roots.map((root) => realpathSync(root));
  for (const existingPath of existingPaths) {
    let realPath: string;
    try {
      realPath = realpathSync(existingPath);
    } catch {
      throw new ExplicitPathError(`explicit path resolves outside repository: ${rawPath}`);
    }

    if (!realRoots.some((root) => getRelativeRepoPath(realPath, root) !== null)) {
      throw new ExplicitPathError(`explicit path resolves outside repository: ${rawPath}`);
    }
  }
}

function resolveExplicitPath(
  value: unknown,
  currentWorktreeRoot: string,
): ExplicitPathResolution | null {
  const rawPath = normalizeRepoPath(String(value ?? "").trim());
  if (!rawPath) return null;

  const withoutFilePrefix = rawPath.startsWith("file://") ? rawPath.slice("file://".length) : rawPath;
  const repoRoot = resolve(REPO_ROOT);
  const currentRoot = resolve(currentWorktreeRoot);

  if (isWindowsDriveAbsolutePath(withoutFilePrefix) && !isAbsolute(withoutFilePrefix)) {
    throw new ExplicitPathError(`explicit path resolves outside repository: ${rawPath}`);
  }

  if (isAbsoluteRepoPath(withoutFilePrefix)) {
    const absolutePath = resolve(withoutFilePrefix);
    const roots = currentRoot === repoRoot ? [repoRoot] : [currentRoot, repoRoot];
    for (const root of roots) {
      const repoPath = getRelativeRepoPath(absolutePath, root);
      if (repoPath !== null) {
        return {
          existencePaths: unique([absolutePath, resolve(repoRoot, repoPath)]),
          rawPath,
          repoPath,
        };
      }
    }

    throw new ExplicitPathError(`explicit path resolves outside repository: ${rawPath}`);
  }

  const relativeInput = withoutFilePrefix.replace(/^(?:\.\/)+/, "");
  const absolutePath = resolve(repoRoot, relativeInput);
  const repoPath = getRelativeRepoPath(absolutePath, repoRoot);
  if (repoPath === null) {
    throw new ExplicitPathError(`explicit path resolves outside repository: ${rawPath}`);
  }

  return {
    existencePaths: unique([
      absolutePath,
      ...(currentRoot === repoRoot ? [] : [resolve(currentRoot, repoPath)]),
    ]),
    rawPath,
    repoPath,
  };
}

export function normalizeExplicitFiles(
  files: readonly string[],
  { allowMissing = false, execFile = execFileSync as GitExec }: { allowMissing?: boolean; execFile?: GitExec } = {},
): string[] {
  const currentWorktreeRoot = getCurrentWorktreeRoot(execFile);
  const missingWarnings = new Set<string>();
  const resolvedFiles = files
    .map((file) => resolveExplicitPath(file, currentWorktreeRoot))
    .filter((file): file is ExplicitPathResolution => file !== null)
    .map((resolution) => {
      validateExistingExplicitPath(resolution, [REPO_ROOT, currentWorktreeRoot]);
      const { existencePaths, repoPath } = resolution;
      if (!allowMissing && !existencePaths.some((path) => existsSync(path)) && !missingWarnings.has(repoPath)) {
        console.error(`warning: ${repoPath} does not exist (routing as a planned new file)`);
        missingWarnings.add(repoPath);
      }
      return repoPath;
    });

  return normalizeChangedFiles(resolvedFiles);
}

function selectRelevantRunbooks(changedFiles: readonly string[], runbooks: readonly RunbookEntry[]): RunbookEntry[] {
  const selected = new Map<string, RunbookEntry>();
  const addByPath = (pattern: RegExp) => {
    for (const entry of runbooks) {
      if (pattern.test(entry.path)) selected.set(entry.path, entry);
    }
  };
  for (const file of changedFiles) {
    for (const entry of runbooks) {
      if (entry.path === file) selected.set(entry.path, entry);
    }
    if (file.startsWith("worker/migrations/") || file.includes("/db")) addByPath(/db-connectivity\.md$/);
    if (file.includes("telegram")) addByPath(/telegram-/);
    if (file.includes("blacklist")) addByPath(/blacklist-sync\.md$/);
    if (file.includes("mint-burn")) addByPath(/mint-burn-integrity\.md$/);
    if (file.includes("yield")) addByPath(/yield-/);
    if (file.includes("depeg")) addByPath(/depeg-/);
    if (file.startsWith("worker/src/handlers/scheduled") || file.includes("cron-lease") || file.includes("scheduled-slot")) {
      addByPath(/(?:cron-delivery-stall|cron-slot-abandonment|lease-and-breaker-recovery)\.md$/);
    }
    if (file.startsWith(".github/workflows/")) addByPath(/workflow-incidents\.md$/);
    if (file.includes("sync-stablecoins")) addByPath(/stablecoins-cache\.md$/);
    if (file.includes("digest")) addByPath(/blocked-digest-edition\.md$/);
  }
  return [...selected.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function buildWarnings(changedFiles: readonly string[]): string[] {
  const warnings: string[] = [];
  if (changedFiles.some((file) => file.startsWith("src/components/ui/"))) {
    warnings.push("src/components/ui contains shadcn primitives; edit only when explicitly required.");
  }
  if (changedFiles.some((file) => file.startsWith("worker/migrations/"))) {
    warnings.push("D1 migrations are applied before the new Worker is live; keep them backward-compatible.");
  }
  if (changedFiles.some((file) => file.startsWith("shared/data/stablecoins/"))) {
    warnings.push("Stablecoin data changes must not introduce manual supply overrides.");
  }
  return warnings;
}

export function classifyChangedFiles(files: readonly string[]): ChangeContract {
  return classifyChangedFilesWithSource(files, "explicit files");
}

export function classifyChangedFilesWithSource(files: readonly string[], source: ChangeSource): ChangeContract {
  const changedFiles = normalizeChangedFiles(files);
  const { PATH_FAMILIES, DECLARED_TEST_OWNERSHIP, RUNBOOK_INDEX, createOwnershipGlobMatcher } = getRoutingRegistry();

  const matchedFamilies = PATH_FAMILIES.map((family) => ({
    ...family,
    matchedFiles: changedFiles.filter((file) => fileMatchesRule(file, family)),
  }))
    .filter((family) => family.matchedFiles.length > 0)
    .sort(compareFamilyRisk);

  const declaredTests = unique(
    DECLARED_TEST_OWNERSHIP
      .filter((entry) => entry.sources.some((glob) => {
        const match = createOwnershipGlobMatcher(glob);
        return changedFiles.some((file) => match(file));
      }))
      .flatMap((entry) => entry.tests),
  ).sort();

  const scopedContext = discoverScopedContext(changedFiles);
  const checks = unique(matchedFamilies.flatMap((family) => family.checks));
  const runbooks = selectRelevantRunbooks(changedFiles, RUNBOOK_INDEX);
  const warnings = buildWarnings(changedFiles);

  return {
    changedFiles,
    checks,
    declaredTests,
    deploy: {
      deployImpact: hasDeployImpact(changedFiles),
      pagesImpact: hasPagesDeployImpact(changedFiles),
      workerImpact: hasWorkerDeployImpact(changedFiles),
    },
    mappings: matchedFamilies.map((family) => ({
      id: family.id,
      label: family.label,
      matchedFiles: family.matchedFiles,
      risk: family.risk,
      tier: family.tier,
    })),
    runbooks,
    scopedContext,
    source,
    warnings,
  };
}

export function readChangedFiles({
  baseRef,
  execFile = execFileSync as GitExec,
  headRef,
  staged = false,
}: ChangedFileOptions = {}): string[] {
  const mode = staged
    ? { kind: "staged" as const, noRenames: true }
    : baseRef || headRef
      ? { kind: "range" as const, base: baseRef || "origin/main", head: headRef || "HEAD", noRenames: true }
      : { kind: "working" as const, includeUntracked: true, noRenames: true };
  return normalizeChangedFiles(collectGitPaths(mode, { cwd: REPO_ROOT, execFile }));
}

export { normalizeChangedFiles } from "./change-contract-common.ts";
