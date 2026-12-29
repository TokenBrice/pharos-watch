import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { METHODOLOGY_LANES } from "../../shared/lib/methodology-versions/metadata.mts";
import { hasDeployImpact, hasPagesDeployImpact, hasWorkerDeployImpact, normalizeRepoPath } from "./deploy-impact.mts";
import { collectGitPaths } from "./changed-files.mts";
import type { PathFamily, RunbookEntry } from "./doc-ownership-registry.mts";
import type * as RoutingRegistry from "./doc-ownership-registry.mts";
import type * as V9InputsModule from "./safety-score-v9-evaluation-inputs.mts";
import { unique, require, REPO_ROOT, normalizeChangedFiles } from "./change-contract-common.ts";

type GitExec = (
  file: string,
  args: readonly string[],
  options: { cwd: string; encoding: "utf8" },
) => string;

export interface MatchedMapping {
  doc?: string;
  id: string;
  label: string;
  matchedFiles: string[];
  risk: string;
  tier: "specific" | "fallback";
}

export interface MatchedMethodologyLane {
  changelogDirectory: string;
  displayTitle: string;
  docs: string[];
  key: string;
  matchedFiles: string[];
  methodologyAnchor: string;
  syncCommand: string;
}

export interface V9DigestImpact {
  matchedPaths: string[];
  status: "rotates" | "neutral";
}

export interface SymbolDeclarationMatch {
  exported: boolean;
  file: string;
  kind: string;
  line: number;
  name: string;
}

export interface RouteWhyEntry {
  kind: "family" | "declared-test" | "methodology" | "runbook" | "skill" | "v9-digest";
  matchedFiles: string[];
  reason: string;
  target: string;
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
  methodologyLanes: MatchedMethodologyLane[];
  runbooks: RunbookEntry[];
  scopedContext: string[];
  source: ChangeSource;
  suggestedSkills: string[];
  v9Digest: V9DigestImpact;
  warnings: string[];
}

export interface DetailedChangeClassification {
  contract: ChangeContract;
  fallbackOnlyPaths: number;
  selectedFamilies: PathFamily[];
}

export type ChangeSource = "explicit files" | "staged index" | "base/head range" | "working tree";

interface ChangedFileOptions {
  baseRef?: string;
  execFile?: GitExec;
  headRef?: string;
  staged?: boolean;
}

interface RawDocOwnershipExtras {
  mappingDocs: Map<string, string>;
  runbookSources: Map<string, string[]>;
}

interface SkillPathRule {
  id: string;
  paths: string[];
}

const RISK_RANK: ReadonlyMap<string, number> = new Map([
  ["high", 3],
  ["medium", 2],
  ["low", 1],
]);

// Cached V9 evaluation-build exact inputs + transitive generated-artifact upstream source matchers.
interface V9DigestMatchers {
  exactPaths: ReadonlySet<string>;
  upstreamMatchers: ReadonlyArray<(file: string) => boolean>;
}

function isGuide(file: string): boolean {
  return file === "CLAUDE.md" || /(?:^|\/)AGENTS\.md$/.test(file);
}

let routingRegistry: typeof RoutingRegistry | undefined;
function getRoutingRegistry() {
  return routingRegistry ??= require("./doc-ownership-registry.mts") as typeof RoutingRegistry;
}

let v9DigestMatchers: V9DigestMatchers | undefined;
function getV9DigestMatchers(): V9DigestMatchers {
  if (!v9DigestMatchers) {
    const mod = require("./safety-score-v9-evaluation-inputs.mts") as typeof V9InputsModule & {
      V9_EVALUATION_BUILD_SOURCE_PATHS?: readonly string[];
    };
    const exactPaths = new Set<string>(
      mod.V9_EVALUATION_BUILD_SOURCE_PATHS ?? [
        ...mod.V9_SCORE_EVALUATOR_SOURCE_PATHS,
        ...mod.V9_SCORE_INPUT_DATA_PATHS,
      ],
    );
    const { GENERATED_ARTIFACT_REGISTRY } = require("./automation-registry.mjs") as {
      GENERATED_ARTIFACT_REGISTRY: ReadonlyArray<{
        id: string;
        dependsOn?: readonly string[];
        outputPaths?: readonly string[];
        sourcePaths?: readonly string[];
      }>;
    };
    const byId = new Map(GENERATED_ARTIFACT_REGISTRY.map((entry) => [entry.id, entry]));
    const visited = new Set<string>();
    const queue: string[] = [];
    for (const entry of GENERATED_ARTIFACT_REGISTRY) {
      if (
        entry.id === "safety-score-v9-evaluation-build"
        || (entry.outputPaths ?? []).some((output) => exactPaths.has(output))
      ) {
        queue.push(entry.id);
      }
    }
    const { createOwnershipGlobMatcher } = getRoutingRegistry();
    const upstreamPatterns = new Set<string>();
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const entry = byId.get(id);
      if (!entry) continue;
      for (const source of entry.sourcePaths ?? []) {
        // Only propagate authored data inputs from upstream artifacts (never generator scripts, tests, or package.json).
        if (!source.startsWith("shared/data/") && !source.startsWith("data/")) continue;
        if (/[*?[{]/.test(source)) upstreamPatterns.add(source);
        else exactPaths.add(source);
      }
      for (const depId of entry.dependsOn ?? []) {
        if (!visited.has(depId)) queue.push(depId);
      }
    }
    v9DigestMatchers = {
      exactPaths,
      upstreamMatchers: [...upstreamPatterns].map((pattern) => createOwnershipGlobMatcher(pattern)),
    };
  }
  return v9DigestMatchers;
}

let rawDocOwnershipExtras: RawDocOwnershipExtras | undefined;
function getDocOwnershipExtras(): RawDocOwnershipExtras {
  if (rawDocOwnershipExtras) return rawDocOwnershipExtras;
  const mappingDocs = new Map<string, string>();
  const runbookSources = new Map<string, string[]>();
  try {
    const raw = JSON.parse(readFileSync(resolve(REPO_ROOT, "docs/doc-ownership.json"), "utf8")) as {
      mappings?: Array<{ id?: string; doc?: string }>;
      runbooks?: Array<{ path?: string; sources?: string[] }>;
    };
    for (const mapping of raw.mappings ?? []) {
      if (typeof mapping.id === "string" && typeof mapping.doc === "string" && mapping.doc.trim()) {
        mappingDocs.set(mapping.id, mapping.doc.trim());
      }
    }
    for (const runbook of raw.runbooks ?? []) {
      if (typeof runbook.path === "string" && Array.isArray(runbook.sources)) {
        const cleaned = runbook.sources.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
        if (cleaned.length > 0) runbookSources.set(runbook.path, cleaned);
      }
    }
  } catch {
    // Graceful fallback if doc-ownership.json is unavailable in an isolated fixture.
  }
  rawDocOwnershipExtras = { mappingDocs, runbookSources };
  return rawDocOwnershipExtras;
}

let cachedSkillRules: SkillPathRule[] | undefined;

export function parseSkillPathsFrontmatter(content: string): string[] {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return [];
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end < 0) return [];
  let fm: unknown;
  try {
    fm = parseYaml(lines.slice(1, end).join("\n"));
  } catch {
    return [];
  }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) return [];
  const metadata = (fm as Record<string, unknown>).metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const rawPaths = (metadata as Record<string, unknown>).paths;
  if (Array.isArray(rawPaths)) {
    return rawPaths.filter((p): p is string => typeof p === "string").map((p) => p.trim()).filter(Boolean);
  }
  if (typeof rawPaths === "string") {
    return rawPaths
      .split(/[\n,]/)
      .map((p) => p.trim())
      .filter(Boolean);
  }
  return [];
}

function getSkillPathRules(rootDir = REPO_ROOT): SkillPathRule[] {
  if (rootDir === REPO_ROOT && cachedSkillRules) return cachedSkillRules;
  const skillsDir = resolve(rootDir, ".agents/skills");
  const rules: SkillPathRule[] = [];
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(skillsDir, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      try {
        const paths = parseSkillPathsFrontmatter(readFileSync(skillFile, "utf8"));
        if (paths.length > 0) rules.push({ id: entry.name, paths });
      } catch {
        // Ignore unreadable skill files during routing lookup.
      }
    }
  }
  if (rootDir === REPO_ROOT) cachedSkillRules = rules;
  return rules;
}

export function suggestSkillsForFiles(changedFiles: readonly string[], rootDir = REPO_ROOT): string[] {
  if (changedFiles.length === 0) return [];
  const { createOwnershipGlobMatcher } = getRoutingRegistry();
  const matched: string[] = [];
  for (const rule of getSkillPathRules(rootDir)) {
    const matchers = rule.paths.map((glob) => createOwnershipGlobMatcher(glob));
    if (changedFiles.some((file) => matchers.some((m) => m(file)))) {
      matched.push(rule.id);
    }
  }
  return matched;
}

export function classifyV9DigestImpact(changedFiles: readonly string[]): V9DigestImpact {
  if (changedFiles.length === 0) return { status: "neutral", matchedPaths: [] };
  const { exactPaths, upstreamMatchers } = getV9DigestMatchers();
  const matched: string[] = [];
  for (const file of changedFiles) {
    if (exactPaths.has(file) || upstreamMatchers.some((matches) => matches(file))) {
      matched.push(file);
    }
  }
  return {
    status: matched.length > 0 ? "rotates" : "neutral",
    matchedPaths: matched,
  };
}

export function matchMethodologyLanes(changedFiles: readonly string[]): MatchedMethodologyLane[] {
  if (changedFiles.length === 0) return [];
  const { createOwnershipGlobMatcher } = getRoutingRegistry();
  const results: MatchedMethodologyLane[] = [];
  for (const lane of METHODOLOGY_LANES) {
    const sourceMatchers = lane.sources.map((glob) => createOwnershipGlobMatcher(glob));
    const docPaths: string[] = lane.documents.map((d) => d.doc);
    const changelogPrefix = `${lane.changelogDirectory}/`;
    const matchedFiles = changedFiles.filter(
      (file) =>
        sourceMatchers.some((m) => m(file))
        || file.startsWith(changelogPrefix)
        || docPaths.includes(file),
    );
    if (matchedFiles.length > 0) {
      results.push({
        key: lane.key,
        displayTitle: lane.displayTitle,
        methodologyAnchor: lane.methodologyAnchor,
        docs: docPaths,
        changelogDirectory: lane.changelogDirectory,
        syncCommand: "npm run methodology:sync",
        matchedFiles,
      });
    }
  }
  return results;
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

export type RunbookWithOptionalSources = RunbookEntry & { sources?: readonly string[] };

export function selectRelevantRunbooks(
  changedFiles: readonly string[],
  runbooks: readonly RunbookWithOptionalSources[],
  runbookSourcesMap?: ReadonlyMap<string, readonly string[]>,
): RunbookEntry[] {
  const { createOwnershipGlobMatcher } = getRoutingRegistry();
  const sourcesLookup = runbookSourcesMap ?? getDocOwnershipExtras().runbookSources;
  const selected = new Map<string, RunbookEntry>();
  const hasAnyDeclaredSources = runbooks.some(
    (entry) => (entry.sources && entry.sources.length > 0) || (sourcesLookup.get(entry.path)?.length ?? 0) > 0,
  );

  for (const entry of runbooks) {
    const globs = entry.sources && entry.sources.length > 0 ? entry.sources : sourcesLookup.get(entry.path);
    if (changedFiles.includes(entry.path)) {
      selected.set(entry.path, entry);
      continue;
    }
    if (globs && globs.length > 0) {
      const matchers = globs.map((glob) => createOwnershipGlobMatcher(glob));
      if (changedFiles.some((file) => matchers.some((m) => m(file)))) {
        selected.set(entry.path, entry);
      }
    }
  }

  // Graceful fallback when doc-ownership.json does not yet populate runbooks[].sources.
  if (!hasAnyDeclaredSources) {
    const addByPath = (pattern: RegExp) => {
      for (const entry of runbooks) {
        if (pattern.test(entry.path)) selected.set(entry.path, entry);
      }
    };
    for (const file of changedFiles) {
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

export function classifyChangedFilesDetailed(
  files: readonly string[],
  source: ChangeSource = "explicit files",
): DetailedChangeClassification {
  const changedFiles = normalizeChangedFiles(files);
  const { PATH_FAMILIES, DECLARED_TEST_OWNERSHIP, RUNBOOK_INDEX, createOwnershipGlobMatcher } = getRoutingRegistry();
  const { mappingDocs } = getDocOwnershipExtras();

  // Single-pass family classification: compute per-file matches once so both
  // `agent:route` and `run-focused-checks` share exact family selection and
  // specific-vs-fallback resolution (including guide isolation).
  const filesByFamily = new Map<string, string[]>();
  const selectedFamilyMap = new Map<string, PathFamily>();
  let fallbackOnlyPaths = 0;

  for (const file of changedFiles) {
    const matchedForFile: PathFamily[] = [];
    for (const family of PATH_FAMILIES) {
      if (fileMatchesRule(file, family)) {
        matchedForFile.push(family);
        const list = filesByFamily.get(family.id) ?? [];
        list.push(file);
        filesByFamily.set(family.id, list);
      }
    }
    const specificForFile = matchedForFile.filter((family) => family.tier !== "fallback");
    const chosenForFile = specificForFile.length > 0
      ? specificForFile
      : matchedForFile.filter((family) => family.tier === "fallback");
    if (specificForFile.length === 0 && chosenForFile.length > 0) fallbackOnlyPaths += 1;
    for (const family of chosenForFile) selectedFamilyMap.set(family.id, family);
  }

  const matchedFamilies = PATH_FAMILIES
    .filter((family) => (filesByFamily.get(family.id)?.length ?? 0) > 0)
    .sort(compareFamilyRisk);

  const familyOrder = new Map(matchedFamilies.map((family, index) => [family.id, index]));
  const selectedFamilies = [...selectedFamilyMap.values()].sort(
    (a, b) => (familyOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (familyOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );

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
  const methodologyLanes = matchMethodologyLanes(changedFiles);
  const suggestedSkills = suggestSkillsForFiles(changedFiles);
  const v9Digest = classifyV9DigestImpact(changedFiles);
  const warnings = buildWarnings(changedFiles);

  const contract: ChangeContract = {
    changedFiles,
    checks,
    declaredTests,
    deploy: {
      deployImpact: hasDeployImpact(changedFiles),
      pagesImpact: hasPagesDeployImpact(changedFiles),
      workerImpact: hasWorkerDeployImpact(changedFiles),
    },
    mappings: matchedFamilies.map((family) => {
      const doc = mappingDocs.get(family.id);
      return {
        ...(doc ? { doc } : {}),
        id: family.id,
        label: family.label,
        matchedFiles: filesByFamily.get(family.id) ?? [],
        risk: family.risk,
        tier: family.tier,
      };
    }),
    methodologyLanes,
    runbooks,
    scopedContext,
    source,
    suggestedSkills,
    v9Digest,
    warnings,
  };

  return { contract, fallbackOnlyPaths, selectedFamilies };
}

export function classifyChangedFiles(files: readonly string[]): ChangeContract {
  return classifyChangedFilesDetailed(files, "explicit files").contract;
}

export function classifyChangedFilesWithSource(files: readonly string[], source: ChangeSource): ChangeContract {
  return classifyChangedFilesDetailed(files, source).contract;
}

export function buildWhyProvenance(contract: ChangeContract): RouteWhyEntry[] {
  const { PATH_FAMILIES, DECLARED_TEST_OWNERSHIP, createOwnershipGlobMatcher } = getRoutingRegistry();
  const entries: RouteWhyEntry[] = [];
  const familyById = new Map(PATH_FAMILIES.map((f) => [f.id, f]));

  for (const mapping of contract.mappings) {
    const family = familyById.get(mapping.id);
    const globs = family
      ? family.sourceGlobs.filter((g) => mapping.matchedFiles.some((f) => createOwnershipGlobMatcher(g)(f)))
      : [];
    entries.push({
      kind: "family",
      target: mapping.id,
      matchedFiles: mapping.matchedFiles,
      reason: `matched globs: ${globs.join(", ") || "direct"} (${mapping.tier})`,
    });
  }

  for (const lane of contract.methodologyLanes) {
    entries.push({
      kind: "methodology",
      target: lane.key,
      matchedFiles: lane.matchedFiles,
      reason: `METHODOLOGY_LANES.${lane.key} (anchor #${lane.methodologyAnchor})`,
    });
  }

  for (const rule of DECLARED_TEST_OWNERSHIP) {
    const matchedGlobs = rule.sources.filter((g) => contract.changedFiles.some((f) => createOwnershipGlobMatcher(g)(f)));
    if (matchedGlobs.length === 0) continue;
    const matchedFiles = contract.changedFiles.filter((f) => matchedGlobs.some((g) => createOwnershipGlobMatcher(g)(f)));
    for (const test of rule.tests) {
      entries.push({
        kind: "declared-test",
        target: test,
        matchedFiles,
        reason: `testOwnership glob: ${matchedGlobs.join(", ")}`,
      });
    }
  }

  for (const skill of contract.suggestedSkills) {
    entries.push({
      kind: "skill",
      target: skill,
      matchedFiles: contract.changedFiles,
      reason: `.agents/skills/${skill}/SKILL.md metadata.paths`,
    });
  }

  entries.push({
    kind: "v9-digest",
    target: contract.v9Digest.status,
    matchedFiles: contract.v9Digest.matchedPaths,
    reason: contract.v9Digest.status === "rotates"
      ? `V9 evaluation build manifest input (${contract.v9Digest.matchedPaths.join(", ")})`
      : "no changed file in V9 evaluation build manifest or V9 input shards",
  });

  return entries;
}

function collectSharedTsFiles(rootDir: string): string[] {
  const sharedDir = resolve(rootDir, "shared");
  if (!existsSync(sharedDir)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "data" || entry.name === "node_modules") continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        if (!/\.(?:ts|mts)$/.test(entry.name)) continue;
        if (/\.test\.|\.d\.|\.generated\./.test(entry.name)) continue;
        results.push(normalizeRepoPath(relative(rootDir, join(dir, entry.name))));
      }
    }
  };
  walk(sharedDir);
  return results.sort();
}

export function findSymbolDeclarations(symbolName: string, rootDir = REPO_ROOT): SymbolDeclarationMatch[] {
  const trimmed = symbolName.trim();
  if (!trimmed) return [];
  const ts = require("typescript") as typeof import("typescript");
  const files = collectSharedTsFiles(rootDir);
  const matches: SymbolDeclarationMatch[] = [];

  for (const relPath of files) {
    const absPath = resolve(rootDir, relPath);
    const content = readFileSync(absPath, "utf8");
    if (!content.includes(trimmed)) continue;

    const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const hasExportModifier = (node: import("typescript").Node): boolean =>
      Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

    for (const stmt of sf.statements) {
      const exported = hasExportModifier(stmt);
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === trimmed) {
        matches.push({ file: relPath, line: lineOf(stmt.name.getStart(sf)), kind: "function", exported, name: trimmed });
      } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === trimmed) {
        matches.push({ file: relPath, line: lineOf(stmt.name.getStart(sf)), kind: "class", exported, name: trimmed });
      } else if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === trimmed) {
        matches.push({ file: relPath, line: lineOf(stmt.name.getStart(sf)), kind: "interface", exported, name: trimmed });
      } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === trimmed) {
        matches.push({ file: relPath, line: lineOf(stmt.name.getStart(sf)), kind: "type", exported, name: trimmed });
      } else if (ts.isEnumDeclaration(stmt) && stmt.name.text === trimmed) {
        matches.push({ file: relPath, line: lineOf(stmt.name.getStart(sf)), kind: "enum", exported, name: trimmed });
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === trimmed) {
            matches.push({ file: relPath, line: lineOf(decl.name.getStart(sf)), kind: "const", exported, name: trimmed });
          }
        }
      } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.name.text === trimmed) {
            matches.push({ file: relPath, line: lineOf(spec.name.getStart(sf)), kind: "re-export", exported: true, name: trimmed });
          }
        }
      }
    }
  }

  const exportedOnly = matches.filter((m) => m.exported);
  return exportedOnly.length > 0 ? exportedOnly : matches;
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
