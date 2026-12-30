/**
 * Static import-graph planner for the PR test lane.
 *
 * Answers the same question as `vitest list --changed <base> --filesOnly`
 * without booting Vite: a test is selected when a changed file is the test
 * itself or lies in its transitive import closure. Resolution mirrors
 * `vitest.config.ts` aliases (including the `?raw` worker-full catalog entry),
 * `tsconfig.json` paths, `package.json#imports` and workspace exports.
 * Type-only imports and `vi.mock(...)` specifiers are not runtime edges;
 * `export ... from` re-exports are.
 *
 * Fail closed: changes to package resolution, Vitest/TypeScript config or
 * a global setup entrypoint select the whole executable
 * test universe, and any local specifier this resolver cannot place reports a
 * fallback reason so the caller can run the authoritative `vitest list`
 * selection instead. Nothing is cached on disk.
 */
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { extname, resolve } from "node:path";
import {
  buildReverseIndex, compileTestProjects, defaultFs, MODULE_EXTENSIONS, normalizeOwnershipPath,
  PARSE_EXTENSIONS, reachable, resolveModulePattern as resolvePattern, resolveModuleSpecifier as resolveSpecifier,
  TEST_FILE_PATTERN, TEST_SCAN_ROOTS, traceModules, type ModulePattern, type ModuleOptions, type PrImportGraphFs,
} from "./module-graph.mts";
export { collectModuleSpecifiers, TEST_FILE_PATTERN, type ModulePattern, type PrImportGraphFs } from "./module-graph.mts";
import { GENERATED_ARTIFACT_REGISTRY } from "./automation-registry.mjs";
import { hasOnlyInternalDocsImpact, isRootPackageJsonScriptsOnlyInGitRange } from "./deploy-impact.mts";
import { EXECUTABLE_TEST_PROJECTS, WORKER_SHARED_TEST_FILES } from "./critical-ownership.mts";
import { cachedGlobMatcher } from "./glob-matcher.mts";
import { isNightlyTestFile } from "./nightly-test-tier.mts";
import { collectSourceFilesUnderRoots } from "./source-files.mts";
import { VITEST_GLOBAL_SETUP_FILES, VITEST_PROJECT_SETUP_FILES, VITEST_SETUP_FILES } from "./vitest-setup-files.mts";

/**
 * Selection logic itself is a toolchain input: changing the planner must not
 * narrow the planner. Changes to ownership data are checked separately.
 */
const PLANNER_SOURCE_FILES = [
  "scripts/lib/pr-import-graph.mts",
  "scripts/lib/module-graph.mts",
  "scripts/lib/pr-test-selection.mts",
  "scripts/lib/pr-test-plan.mts",
  "scripts/lib/glob-matcher.mts",
  "scripts/lib/vitest-setup-files.mts",
  "scripts/maintenance/run-pr-tests.ts",
  "scripts/lib/critical-ownership.mts",
  "scripts/lib/critical-test-files.mts",
  "scripts/lib/doc-ownership-registry.mts",
  // The nightly-tier vocabulary decides what the planner may select.
  "scripts/lib/nightly-test-tier.mts",
] as const;

// Only the shared Worker project installs its isolation hooks.
const WORKER_SHARED_SETUP = new Set(VITEST_PROJECT_SETUP_FILES["worker-shared"]);
const FORCE_RERUN_FILES = new Set<string>([
  ...VITEST_SETUP_FILES.filter(file => !WORKER_SHARED_SETUP.has(file)), ...PLANNER_SOURCE_FILES,
]);
const FORCE_RERUN_PREFIXES = ["scripts/test/"] as const;
const FORCE_RERUN_PATTERNS = [
  /(^|\/)package(?:-lock)?\.json$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(?:vitest|vite)\.config\.[cm]?[jt]s$/,
] as const;
/** Config and setup files whose import closure is a toolchain input. */
const TOOLCHAIN_ROOTS = ["vitest.config.ts", ...Object.values(VITEST_PROJECT_SETUP_FILES).flat()];
const ADAPTER_ROOT = "worker/src/cron/reserve-adapters";
const REGISTRY_SUITES = new Set([
  ...["registry", "registry-lazy-loading", "adapter-corpus"].map(name => `${ADAPTER_ROOT}/__tests__/${name}.test.ts`),
  "worker/src/cron/__tests__/reserve-adapter-real-registry-smoke.test.ts",
  "worker/src/cron/__tests__/sync-live-reserves-independent.test.ts",
]);

/**
 * Stablecoin catalog data routing (C8). Catalog edits always select their
 * contract owners. Only pure catalog edits may omit the full closure.
 */
export const STABLECOIN_CATALOG_DATA_PREFIX = "shared/data/stablecoins/";
const CATALOG_DATA_EXTENSIONS = new Set([".json", ".ndjson", ".csv"]);
export const STABLECOIN_CATALOG_ENTRY_MODULES = [
  "shared/lib/stablecoins/registry.ts",
  "shared/lib/stablecoins/full-catalog.ts",
  "scripts/lib/stablecoin-catalog-sources.ts",
] as const;

/**
 * Git-history-derived JSON projections (`sitemap-dates`, `docs-metadata`,
 * `case-study-content-dates`). Used to detect when selected tests require
 * `bootstrap:generated:history`.
 */
export const HISTORY_DERIVED_JSON_OUTPUTS: ReadonlySet<string> = new Set(
  (GENERATED_ARTIFACT_REGISTRY as ReadonlyArray<{ requiresGitHistory?: boolean; outputPaths: readonly string[] }>)
    .filter((artifact) => artifact.requiresGitHistory === true)
    .flatMap((artifact) => artifact.outputPaths)
    .filter((path) => path.endsWith(".json")),
);

const GENERATED_LEAF_EXTENSIONS = new Set<string>(MODULE_EXTENSIONS);

/**
 * Generated artifact outputs declared `importLeaf: true` in the registry:
 * zero-runtime-edge `.json` projections and type-only-import `.ts` data modules
 * (such as `shared/lib/editorial-style.generated.ts`). Treating them as leaf
 * nodes lets the static planner resolve local specifiers cleanly on
 * unbootstrapped or partial checkouts without widening to the full suite, while
 * unknown imports stay strictly fail-closed.
 */
export const GENERATED_LEAF_OUTPUTS: ReadonlySet<string> = new Set(
  (GENERATED_ARTIFACT_REGISTRY as ReadonlyArray<{ importLeaf?: boolean; outputPaths: readonly string[] }>)
    .filter((artifact) => artifact.importLeaf === true)
    .flatMap((artifact) => artifact.outputPaths)
    .filter((path) => !/[*?[{]/.test(path) && !/\.d\.[cm]?ts$|\.d\.[^/]+\.ts$/.test(path) && GENERATED_LEAF_EXTENSIONS.has(extname(path)))
    .map(normalizeOwnershipPath),
);

/**
 * Generated artifact output directories whose files are leaf projections loaded
 * via dynamic template imports (for example `coins.client.detail/${id}.generated.json`).
 * When empty on a clean unbootstrapped checkout, template expansion emits the
 * directory node so planning stays resolved without forcing a full-suite
 * fallback; on bootstrapped checkouts, template expansion emits only real files
 * and selectImportGraphTests expands directory outputs to matching child files.
 */
export const GENERATED_LEAF_DIRECTORIES: ReadonlySet<string> = new Set(
  (GENERATED_ARTIFACT_REGISTRY as ReadonlyArray<{ importLeafDirectories?: readonly string[] }>)
    .flatMap((artifact) => artifact.importLeafDirectories ?? [])
    .map(normalizeOwnershipPath),
);


export const GENERATED_MODULES = { leaves: GENERATED_LEAF_OUTPUTS, directories: GENERATED_LEAF_DIRECTORIES };
export function resolveModuleSpecifier(specifier: string, importer: string, options?: ModuleOptions) {
  return resolveSpecifier(specifier, importer, { ...GENERATED_MODULES, ...options });
}
export function resolveModulePattern(pattern: ModulePattern, importer: string, options?: ModuleOptions) {
  return resolvePattern(pattern, importer, { ...GENERATED_MODULES, ...options });
}

export interface PrImportGraph {
  cwd: string;
  /** Every executable test file in the Vitest universe (repo-relative). */
  testFiles: string[];
  testFileSet: ReadonlySet<string>;
  /** Direct local imports per parsed module. */
  dependencies: ReadonlyMap<string, readonly string[]>;
  /** Direct local importers per module, test files included. */
  importers: ReadonlyMap<string, readonly string[]>;
  /** Toolchain inputs (Vitest config closure, setup files): any change reruns everything. */
  forceRerunFiles: ReadonlySet<string>;
  workerSharedInputs: ReadonlySet<string>;
  /** Local specifiers that could not be placed; non-empty means "fall back". */
  unresolved: string[];
}

export interface BuildPrImportGraphOptions {
  cwd?: string;
  fs?: PrImportGraphFs;
  /** Override the executable test universe (fixtures); defaults to the checkout scan. */
  testFiles?: readonly string[];
  /**
   * Parity checks only: restore the lazy registry edges Vitest follows, which
   * PR selection deliberately narrows to registry suites and keyed callers.
   */
  includeLazyAdapters?: boolean;
}

export function isStablecoinCatalogDataFile(file: string): boolean {
  const normalized = normalizeOwnershipPath(file);
  return normalized.startsWith(STABLECOIN_CATALOG_DATA_PREFIX)
    && CATALOG_DATA_EXTENSIONS.has(extname(normalized).toLowerCase());
}

/** True when every changed file is non-code stablecoin catalog data. */
export function isStablecoinCatalogDataOnly(changedFiles: readonly string[]): boolean {
  return changedFiles.length > 0 && changedFiles.every(isStablecoinCatalogDataFile);
}

export function isForceRerunInput(file: string): boolean {
  const normalized = normalizeOwnershipPath(file);
  if (FORCE_RERUN_FILES.has(normalized)) return true;
  if (FORCE_RERUN_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return FORCE_RERUN_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Expand changed files matching any generated artifact's `sourcePaths` or
 * `script` into that artifact's concrete `outputPaths`. Untracked/gitignored
 * generated modules never appear in `git diff`, so PR test selection must map
 * edited generator sources and scripts to the generated modules tests import.
 */
export function expandGeneratedArtifactOutputs(changedFiles: readonly string[]): string[] {
  if (changedFiles.length === 0) return [];
  const normalized = changedFiles.map(normalizeOwnershipPath);
  const outputs = new Set<string>();
  for (const artifact of GENERATED_ARTIFACT_REGISTRY as ReadonlyArray<{
    script?: string;
    sourcePaths: readonly string[];
    outputPaths: readonly string[];
  }>) {
    const inputs = artifact.script ? [artifact.script, ...artifact.sourcePaths] : artifact.sourcePaths;
    const matched = normalized.some((file) =>
      inputs.some((pattern) => file === pattern || cachedGlobMatcher(pattern)(file)),
    );
    if (!matched) continue;
    for (const outputPath of artifact.outputPaths) {
      if (!/[*?[{]/.test(outputPath)) outputs.add(normalizeOwnershipPath(outputPath));
    }
  }
  return [...outputs].sort();
}

/**
 * Every test-shaped file under the roots the executable projects scan: the
 * candidate set `EXECUTABLE_TEST_PROJECTS` partitions. Exported so the owning
 * test can compare the compiled matchers with `path.matchesGlob` over the real
 * tree instead of the already-filtered universe.
 */
export function collectExecutableTestCandidates(cwd = process.cwd()): string[] {
  return collectSourceFilesUnderRoots(TEST_SCAN_ROOTS, cwd, {
    extensions: PARSE_EXTENSIONS,
    excludedDirs: ["node_modules", "dist"],
    skipDotEntries: true,
  }).filter((file) => TEST_FILE_PATTERN.test(file));
}

/**
 * Enumerate Vitest's executable test universe: the `EXECUTABLE_TEST_PROJECTS`
 * include/exclude sets, restricted to the roots those projects scan. The
 * patterns are compiled once when first requested.
 *
 * Nightly-tier files (`*.nightly.test.ts`, `scripts/lib/nightly-test-tier.mts`)
 * stay in the execution projects, so `npm test` and the nightly shards run
 * them, but they are never part of the universe this planner can select.
 */
export function collectExecutableTestFiles(cwd = process.cwd()): string[] {
  const matchers = compileTestProjects(EXECUTABLE_TEST_PROJECTS);
  return collectExecutableTestCandidates(cwd)
    .filter(file => matchers.some(match => match(file)))
    .filter((file) => !isNightlyTestFile(file))
    .sort();
}

/** Build the forward import graph reachable from the test universe and the Vitest toolchain. */
export function buildPrImportGraph({
  cwd = process.cwd(),
  fs = defaultFs,
  testFiles = collectExecutableTestFiles(cwd),
  includeLazyAdapters = false,
}: BuildPrImportGraphOptions = {}): PrImportGraph {
  const { dependencies, unresolved } = traceModules(
    [...testFiles, ...TOOLCHAIN_ROOTS, ...VITEST_GLOBAL_SETUP_FILES], { cwd, fs, ...GENERATED_MODULES },
    includeLazyAdapters ? undefined : REGISTRY_SUITES,
  );

  const forceRerunFiles = new Set<string>(FORCE_RERUN_FILES);
  const workerSharedInputs = new Set(WORKER_SHARED_SETUP);
  // The config/setup import closures are toolchain inputs: changing any module
  // they load changes how Vitest resolves and runs the tests they cover.
  for (const root of TOOLCHAIN_ROOTS) {
    if (!dependencies.has(root)) continue;
    const inputs = WORKER_SHARED_SETUP.has(root) ? workerSharedInputs : forceRerunFiles;
    for (const input of reachable([root], dependencies)) inputs.add(input);
  }

  return {
    cwd,
    testFiles: [...testFiles],
    testFileSet: new Set(testFiles),
    dependencies,
    importers: buildReverseIndex(dependencies),
    forceRerunFiles,
    workerSharedInputs,
    unresolved,
  };
}

/** Tests whose closure reaches a changed file (the `vitest list --changed` set). */
export function selectImportGraphTests(graph: PrImportGraph, changedFiles: readonly string[]): string[] {
  const pending = [...new Set(changedFiles.map(normalizeOwnershipPath))];
  for (const entry of [...pending]) {
    if (!GENERATED_LEAF_DIRECTORIES.has(entry)) continue;
    const prefix = `${entry}/`;
    for (const candidate of graph.importers.keys()) {
      if (candidate.startsWith(prefix)) pending.push(candidate);
    }
  }
  return [...reachable(pending, graph.importers, graph.testFileSet)].filter(file => graph.testFileSet.has(file)).sort();
}

/**
 * Direct test importers of the cursor modules (no transitive closure): the
 * C8 data-only selection for the changed catalog JSON and its entry modules.
 */
export function selectDirectImporters(graph: PrImportGraph, files: readonly string[]): string[] {
  return selectImportersWithinHops(graph, files, 1);
}

/**
 * Tests within `maxHops` of the changed files. C8's data-only routing uses two
 * hops so a validator that reaches the JSON through one wrapper module is
 * still selected; the full transitive closure remains the non-data path.
 */
export function selectImportersWithinHops(graph: PrImportGraph, files: readonly string[], maxHops: number): string[] {
  const roots = new Set(files.map(normalizeOwnershipPath));
  return [...reachable(roots, graph.importers, graph.testFileSet, maxHops)]
    .filter(file => !roots.has(file) && graph.testFileSet.has(file)).sort();
}

export type PrTestSelectionMode = "closure" | "data-only";

export interface PrTestSelectionResult {
  /** Affected tests. On fallback, only known catalog owners remain. */
  files: string[];
  /** For mixed catalog edits, the import closure before supplemental owners. */
  closureFiles?: string[];
  mode: PrTestSelectionMode;
  /** Non-empty reason to run the authoritative `vitest list --changed` path. */
  fallback?: string;
}

export interface PlanPrTestSelectionOptions {
  cwd?: string;
  fs?: PrImportGraphFs;
  baseSha?: string;
  headSha?: string;
  /** Reuse an already-built graph (parity tooling, tests). */
  graph?: PrImportGraph;
}

// Only actual edits to setup dependencies affect the outputs. Linking each
// generated leaf back to its setup would also propagate through unrelated
// generators that share an input with the automation registry.
function setupOutputsForChanges(graph: PrImportGraph, changed: readonly string[]): string[] {
  const affected = (root: string) => {
    const inputs = reachable([root], graph.dependencies);
    return changed.some(file => inputs.has(file));
  };
  const outputs: string[] = [];
  if (affected("scripts/test/ensure-fresh-stablecoin-artifacts.ts")) {
    for (const artifact of GENERATED_ARTIFACT_REGISTRY) {
      if (["stablecoin-catalog", "stablecoin-client-registry", "stablecoin-worker-full-catalog"].includes(artifact.id)) {
        outputs.push(...artifact.outputPaths);
      }
    }
  }
  if (affected("scripts/test/prepare-latest-schema-sqlite-template.ts")) outputs.push("shared/test-utils/latest-schema-sqlite.ts");
  return outputs;
}

const OWNERSHIP_FILE = "docs/doc-ownership.json";

function parseOwnership(text: string) {
  const { testOwnership, ...structure } = JSON.parse(text);
  const strings = (values: unknown): values is string[] =>
    Array.isArray(values) && values.length > 0 && values.every(value => typeof value === "string" && value.trim());
  if (!Array.isArray(testOwnership)) throw new Error("Invalid testOwnership");
  const declarations = new Map<string, string[]>();
  for (const entry of testOwnership) {
    if (Object.keys(entry).length !== 2 || !strings(entry.sources) || !strings(entry.tests)) throw new Error("Invalid declaration");
    declarations.set(JSON.stringify([entry.sources, entry.tests]), entry.tests);
  }
  return { structure, declarations };
}

/** A removed or retargeted source must still exercise its previous owners. */
function changedDeclarationTests(base: string, head: string): string[] | null {
  const before = parseOwnership(base);
  const after = parseOwnership(head);
  if (!isDeepStrictEqual(before.structure, after.structure)) return null;
  const tests = new Set<string>();
  for (const [current, other] of [[before, after], [after, before]]) {
    for (const [key, owners] of current.declarations) {
      if (!other.declarations.has(key)) for (const test of owners) tests.add(normalizeOwnershipPath(test));
    }
  }
  return [...tests];
}

/** The PR runner includes working edits. Never exempt a file on stale Git evidence. */
function rangeOwners(
  file: string, cwd: string, fs: PrImportGraphFs, baseSha?: string, headSha?: string,
): string[] | null {
  if (!baseSha || !headSha || [baseSha, headSha].some(ref => ref.startsWith("-") || /^0+$/.test(ref))) return null;
  const git = (args: readonly string[]) => {
    const content = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (args[0] === "show" && args[1] === `${headSha}:${file}` && content !== fs.readFileSync(resolve(cwd, file), "utf8")) {
      throw new Error(`Uncommitted changes to ${file}`);
    }
    return content;
  };
  try {
    if (file === "package.json") {
      return isRootPackageJsonScriptsOnlyInGitRange({ baseSha, headSha, execFile: (_, args) => git(args) }) ? [] : null;
    }
    const mergeBase = git(["merge-base", baseSha, headSha]).trim();
    return changedDeclarationTests(git(["show", `${mergeBase}:${file}`]), git(["show", `${headSha}:${file}`]));
  } catch {
    return null;
  }
}

/**
 * Plan the affected-test portion of the PR selection. Declaration and
 * always-run unions stay in `selectPrTestFiles`; this only replaces the
 * `vitest list --changed` input.
 */
export function planPrTestSelection(
  changedFiles: readonly string[],
  { graph, cwd = graph?.cwd ?? process.cwd(), fs = defaultFs, baseSha, headSha }: PlanPrTestSelectionOptions = {},
): PrTestSelectionResult {
  const changed = [...new Set(changedFiles.map(normalizeOwnershipPath))].filter(Boolean);
  const dataOnly = isStablecoinCatalogDataOnly(changed);
  const mode: PrTestSelectionMode = dataOnly ? "data-only" : "closure";
  const built = graph ?? buildPrImportGraph({ cwd, fs });
  const declarationOwners: string[] = [];
  for (const file of changed) {
    if (file !== OWNERSHIP_FILE && file !== "package.json") continue;
    const owners = rangeOwners(file, cwd, fs, baseSha, headSha);
    if (!owners) return { files: [...built.testFiles].sort(), mode };
    declarationOwners.push(...owners.filter(test => built.testFileSet.has(test)));
  }
  // Entry modules need not import the edited JSON, and gitignored generated
  // modules never appear in `git diff`. Their owners supplement both the
  // ordinary import closure and Vitest's unresolved-import fallback.
  const catalog = changed.filter(isStablecoinCatalogDataFile);
  // Only a proven scripts-only root manifest reaches this point. Its commands
  // cannot change the V9 input graph derived from package resolution.
  const generatedOutputs = [
    ...expandGeneratedArtifactOutputs(changed.filter(file => file !== "package.json")),
    ...(dataOnly ? [] : setupOutputsForChanges(built, changed)),
  ];
  const owners = [...new Set([
    ...declarationOwners,
    ...(changed.some(file => built.workerSharedInputs.has(file))
      ? WORKER_SHARED_TEST_FILES.filter(file => built.testFileSet.has(file)) : []),
    ...(catalog.length ? [
      ...selectImportersWithinHops(built, catalog, 2),
      ...selectDirectImporters(built, STABLECOIN_CATALOG_ENTRY_MODULES),
    ] : []),
    ...(generatedOutputs.length
      ? (dataOnly ? selectDirectImporters(built, generatedOutputs) : selectImportGraphTests(built, generatedOutputs))
      : []),
  ])].sort();
  if (built.unresolved.length > 0) {
    return {
      files: owners,
      mode,
      fallback: `${built.unresolved.length} unresolved local specifier(s): ${built.unresolved.slice(0, 3).join("; ")}`,
    };
  }
  if (changed.some((file) => file !== "package.json" && (built.forceRerunFiles.has(file) || isForceRerunInput(file)))) {
    return { files: [...built.testFiles].sort(), mode };
  }
  if (dataOnly) return { files: owners, mode };
  const closureFiles = selectImportGraphTests(built, changed);
  if (!owners.length) return { files: closureFiles, mode };
  return { files: [...new Set([...closureFiles, ...owners])].sort(), closureFiles, mode };
}

/** Whether the PR touched internal docs (the static-guards/docs-inline owner runs its suites). */
export function hasDocsChanges(changedFiles: readonly string[]): boolean {
  return changedFiles.some((file) => hasOnlyInternalDocsImpact([normalizeOwnershipPath(file)]));
}

/** True when any selected test transitively imports a git-history-derived JSON projection. */
export function testsRequireHistoryBootstrap(testFiles: readonly string[], graph: PrImportGraph): boolean {
  return [...reachable(testFiles, graph.dependencies)].some(file => HISTORY_DERIVED_JSON_OUTPUTS.has(file));
}
