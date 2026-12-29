/**
 * Lane input closures.
 *
 * A lane's inputs are the modules reachable from the entry points it executes
 * plus the data and configuration it reads at runtime — not every file under a
 * broad directory prefix. `shared/**` and `worker/src/lib/**` selected the
 * Pages artifact and V9 resource lanes for edits neither lane can observe, so
 * both predicates now walk a forward import closure from their real entries
 * with the planner's resolver ([`pr-import-graph.mts`](./pr-import-graph.mts)),
 * which places aliases, package imports and globs exactly as the build and the
 * test plan do.
 *
 * Fail closed: an empty or malformed diff, an unreadable module, a local
 * specifier the resolver cannot place, a path the checkout no longer contains,
 * or a change outside every area a lane is known not to read selects the lane.
 * Root-level files are not lane inputs unless listed, because the entry points
 * are repository modules and declared data, never ambient checkout files.
 *
 * The import closure only narrows where it can: the Pages artifact lane takes
 * every non-test path under `src/` by prefix because Next compiles more than
 * module specifiers reach (CSS `@import` chains, `next/font/local` path strings,
 * `fs`-read blog posts, app file conventions such as `favicon.ico`), and
 * `shared/` and `scripts/` stay closure-narrowed.
 */
import { isRecord } from "../../shared/lib/type-guards.ts";
import { AGENT_HARNESS_DIRS } from "./agent-harness-dirs.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";

import { GENERATED_ARTIFACT_REGISTRY, DEPLOY_IMPACT_REGISTRY, PAGES_RUNTIME_REPLAY_PREFIXES, SOCIAL_CARD_FONT_PREFIX } from "./automation-registry.mjs";
import { deepJsonEqual, isMalformedRepoPath, normalizeRepoPath, SAFE_GIT_REF_RE, ZERO_SHA_RE } from "./deploy-impact.mts";
import { cachedGlobMatcher } from "./glob-matcher.mts";
import {
  collectModuleSpecifiers,
  expandSyntheticGeneratedBarrel,
  GENERATED_LEAF_OUTPUTS,
  resolveModulePattern,
  resolveModuleSpecifier,
  TEST_FILE_PATTERN,
  type PrImportGraphFs,
} from "./pr-import-graph.mts";
import { collectSourceFilesUnderRoots } from "./source-files.mts";

export interface ForwardImportClosure {
  /** Repository-relative modules and data files reached from the roots. */
  files: ReadonlySet<string>;
  /** Local specifiers the resolver could not place; non-empty means "select the lane". */
  unresolved: readonly string[];
}

export interface LaneInputSpec {
  /** Cache key; one closure per process per spec id and checkout. */
  id: string;
  /** Entry modules whose forward import closure belongs to the lane. */
  roots: readonly string[];
  /** Literal inputs the lane reads without importing (data, policy, workflow). */
  exactPaths?: readonly string[];
  /** Directory prefixes read at runtime rather than imported. */
  prefixes?: readonly string[];
  /** Configuration and toolchain names that always rebuild or remeasure. */
  patterns?: readonly RegExp[];
  /** Inputs whose decision lives in another authority (e.g. a sub-predicate). */
  matches?: (file: string) => boolean;
  /** Test-only paths that cannot reach the lane however the change is classified. */
  nonInputPatterns?: readonly RegExp[];
  /** Areas that cannot reach the lane; an unlisted change there is not an input. */
  ignoredPrefixes: readonly string[];
  /**
   * Areas whose deletion cannot reach the lane. Every other path the checkout no
   * longer contains selects it, because the closure below describes the
   * post-change tree only.
   */
  deletionNonInputPrefixes: readonly string[];
}

const PARSE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const SOURCE_EXTENSIONS = [...PARSE_EXTENSIONS, ".json"];
const defaultFs: PrImportGraphFs = { existsSync, readFileSync, readdirSync, realpathSync, statSync };
const closureCache = new WeakMap<PrImportGraphFs, Map<string, ForwardImportClosure>>();

/** Follow every local import, re-export, template import and glob from `roots`. */
function buildForwardImportClosure(
  roots: readonly string[],
  { cwd, fs }: { cwd: string; fs: PrImportGraphFs },
): ForwardImportClosure {
  const files = new Set<string>();
  const unresolved = new Map<string, string>();
  const pending: string[] = [];
  for (const root of roots) {
    // A missing entry module means the lane's real graph is unknown.
    if (!fs.existsSync(resolve(cwd, root))) unresolved.set(root, `${root} is not present in this checkout`);
    else pending.push(root);
  }
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    const syntheticEntries = !fs.existsSync(resolve(cwd, file))
      ? expandSyntheticGeneratedBarrel(file, { cwd, fs })
      : null;
    if (syntheticEntries) {
      if (syntheticEntries.length === 0) {
        unresolved.set(file, `${file} is missing and synthetic barrel matched no entries`);
      } else {
        pending.push(...syntheticEntries);
      }
      continue;
    }
    if (!PARSE_EXTENSIONS.has(extname(file)) || (GENERATED_LEAF_OUTPUTS.has(file) && !fs.existsSync(resolve(cwd, file)))) {
      continue;
    }
    let source: string;
    try {
      source = fs.readFileSync(resolve(cwd, file), "utf8");
    } catch (error) {
      unresolved.set(file, `${file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const collected = collectModuleSpecifiers(source);
    if (collected.unterminated) unresolved.set(`${file}\u0000tokenizer`, `${file} has an ${collected.unterminated}; later imports may be hidden`);
    for (const specifier of collected.specifiers) {
      const resolution = resolveModuleSpecifier(specifier, file, { cwd, fs });
      if (resolution.kind === "external") continue;
      if (resolution.kind === "unresolved") {
        unresolved.set(`${file}\u0000${specifier}`, resolution.reason);
        continue;
      }
      pending.push(resolution.file);
    }
    for (const pattern of collected.patterns) {
      const expansion = resolveModulePattern(pattern, file, { cwd, fs });
      if (expansion.unresolved) {
        unresolved.set(`${file}\u0000${pattern.value}`, expansion.unresolved);
        continue;
      }
      pending.push(...expansion.files);
    }
  }
  return { files, unresolved: [...unresolved.values()].sort() };
}

function laneClosure(spec: LaneInputSpec, { cwd, fs }: { cwd: string; fs: PrImportGraphFs }): ForwardImportClosure {
  let cache = closureCache.get(fs);
  if (!cache) closureCache.set(fs, cache = new Map());
  const key = `${spec.id}\u0000${cwd}\u0000${spec.roots.join("\u0000")}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const built = buildForwardImportClosure([...new Set(spec.roots)], { cwd, fs });
  cache.set(key, built);
  return built;
}

function isUnderPrefix(file: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => file.startsWith(prefix));
}

/**
 * The modules and data files a lane's closure reaches in this checkout. Callers
 * that must derive further inputs (a generated artifact whose output the lane
 * bundles) read it instead of restating an import graph.
 */
export function laneInputFiles(
  spec: LaneInputSpec,
  { cwd = process.cwd(), fs = defaultFs }: { cwd?: string; fs?: PrImportGraphFs } = {},
): ReadonlySet<string> {
  return laneClosure(spec, { cwd, fs }).files;
}

/**
 * Whether a changed-file set reaches a lane's inputs. Malformed paths, an
 * unbuildable closure and any area the lane is not known to read miss fail
 * closed: only a path under a declared non-input area skips the lane, and a path
 * absent from the checkout is treated as a deletion rather than as out of scope.
 */
export function hasLaneInputImpact(
  files: readonly string[],
  spec: LaneInputSpec,
  { cwd = process.cwd(), fs = defaultFs }: { cwd?: string; fs?: PrImportGraphFs } = {},
): boolean {
  // An empty diff cannot establish that no input changed.
  if (files.length === 0) return true;
  const closure = laneClosure(spec, { cwd, fs });
  return files.some((rawFile) => {
    const file = normalizeRepoPath(rawFile);
    // Reject absolute, empty-component and traversal paths: a malformed diff
    // cannot establish that inputs are absent.
    if (!file || file.startsWith("/") || file.split("/").some((part) => part === "." || part === ".." || part === "")) return true;
    if (closure.unresolved.length > 0) return true;
    if (closure.files.has(file)) return true;
    // A test-only file compiles into no artifact and runs in no lane, whether
    // the change adds, edits or deletes it.
    if (spec.nonInputPatterns?.some((pattern) => pattern.test(file))) return false;
    if (spec.exactPaths?.includes(file)) return true;
    if (isUnderPrefix(file, spec.prefixes ?? [])) return true;
    if (spec.patterns?.some((pattern) => pattern.test(file))) return true;
    if (spec.matches?.(file)) return true;
    // The closure describes the post-change tree, so a path the checkout does
    // not contain either left that tree (a deletion) or never existed. Base∪head
    // semantics make it an input unless its area cannot reach the lane at all.
    if (!fs.existsSync(resolve(cwd, file))) return !isUnderPrefix(file, spec.deletionNonInputPrefixes);
    // Ambient checkout files (root manifests are listed) are not modules or data.
    if (!file.includes("/")) return false;
    return !isUnderPrefix(file, spec.ignoredPrefixes);
  });
}

/**
 * The modules the Pages artifact lane executes. Keep in step with the npm
 * scripts the lane and its gates spawn (`check:pages-artifact`,
 * `generated:compile-input`, `generated:post-refresh`, `postbuild`,
 * `check:pages-release`, its gates, and `smoke:static-export-ui`). The owning
 * suite reads `package.json` and checks that each command still selects the lane.
 */
const PAGES_ARTIFACT_LANE_SCRIPTS = [
  "scripts/ci/run-pages-artifact-lane.ts",
  "scripts/maintenance/run-generated-artifacts.ts",
  "scripts/build-data/build-stablecoin-detail-snapshots.ts",
  "scripts/maintenance/run-pages-release-checks.ts",
  "scripts/maintenance/smoke-static-export-ui.ts",
  "scripts/ci/check-feature-flag-inlining.ts",
  "scripts/maintenance/report-build-size.mjs",
  "scripts/ci/check-phishing-signatures.ts",
  "scripts/ci/check-seo-static.mjs",
  "scripts/maintenance/generate-markdown-exports.ts",
  "scripts/maintenance/inline-homepage-critical-css.ts",
  "scripts/maintenance/mark-export-scripts.ts",
  // Loaded as a `new Worker(new URL(...))` module, so not an import edge.
  "scripts/maintenance/critical-css-worker.mjs",
  "scripts/maintenance/mark-export-scripts-worker.mjs",
  "scripts/lib/social-preview-worker.mjs",
  "scripts/lib/social-preview-worker-runtime.ts",
] as const;
/**
 * Workflow and registry edits that redefine what the lane builds or runs. The
 * deploy registry's Pages exact paths join them: that is the declared list of
 * build inputs the generator lifecycle cannot derive (public doc sources the
 * export reads from disk, `tsconfig.json`, the non-maintenance generator
 * scripts), and the PR lane must not rebuild less than a deploy does.
 */
const PAGES_ARTIFACT_EXACT_PATHS = [
  ".github/workflows/deploy-cloudflare.yml",
  ".github/workflows/pull-request-checks.yml",
  "package.json",
  "package-lock.json",
  // Read from disk by the real-export `seo:check` legacy OG parity gate.
  "scripts/ci/legacy-og-redirects.json",
  "scripts/lib/automation-registry.mjs",
  // The selector is its own input: a change here redefines what the lane builds.
  "scripts/lib/agent-harness-dirs.mjs",
  "scripts/lib/lane-input-closure.mts",
  "tsconfig.json",
] as const;
/**
 * Read by the generators and the export instead of being imported. `src/` is a
 * prefix rather than a closure because Next compiles more than module specifiers
 * reach: CSS `@import` chains, `next/font/local` path strings, blog posts read
 * with `fs` and the app file conventions (`favicon.ico`, icons, manifest,
 * robots, opengraph images). Test-only files under it are excluded below.
 */
const PAGES_ARTIFACT_PREFIXES = [
  "data/", "public/", "shared/data/annotations/", "shared/data/stablecoins/", "src/",
  SOCIAL_CARD_FONT_PREFIX, ...PAGES_RUNTIME_REPLAY_PREFIXES,
] as const;
const PAGES_ARTIFACT_PATTERNS = [
  /^(?:next|postcss|tailwind)\.config\.[cm]?[jt]s$/,
  // Any workspace manifest can add a package import the export resolves.
  /(^|\/)package\.json$/,
  /(^|\/)(?:\.nvmrc|\.npmrc|\.node-version|\.tool-versions|mise\.toml|\.mise\.toml)$/,
] as const;
/** The export compiles no test module and runs no support file. */
/** Test-only paths: they compile into no artifact and run in neither lane's measurement. */
export const LANE_TEST_FILE_PATTERNS = [
  /^(?:shared\/test-utils|worker\/src\/test-helpers)\//,
  /(^|\/)__tests__\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)[^/]*test-support\.[cm]?[jt]sx?$/,
] as const;
const PAGES_ARTIFACT_NON_INPUT_PREFIXES = [
  ...AGENT_HARNESS_DIRS, ".ci/", ".github/", "agents/", "docs/", "functions/",
  "scripts/", "shared/", "tests/", "worker/",
] as const;
/**
 * Areas a deletion cannot reach in either lane: agent skills and scratch,
 * internal docs, CI-local policy and the end-to-end suite. Every other deleted
 * path selects both lanes, because neither closure can see what it removed.
 */
export const LANE_DELETION_NON_INPUT_PREFIXES = [
  ...AGENT_HARNESS_DIRS, ".ci/", ".github/", "agents/", "docs/", "tests/",
] as const;

const pagesArtifactRootCache = new Map<string, string[]>();

/**
 * Build entries: every module Next compiles from the app directory plus the
 * generators, detail-snapshot bootstrap and gates the lane runs.
 */
function pagesArtifactRoots(cwd: string): string[] {
  const cached = pagesArtifactRootCache.get(cwd);
  if (cached) return cached;
  const appFiles = collectSourceFilesUnderRoots(["src/app"], cwd, {
    extensions: SOURCE_EXTENSIONS,
    excludedDirs: ["node_modules", "dist"],
    skipDotEntries: true,
  }).filter((file) => !TEST_FILE_PATTERN.test(file));
  const artifactScripts = (GENERATED_ARTIFACT_REGISTRY as { buildLifecycle: string; script: string }[])
    .filter((artifact) => artifact.buildLifecycle !== "maintenance-only")
    .map((artifact) => artifact.script);
  const roots = [...new Set([...appFiles, ...artifactScripts, ...PAGES_ARTIFACT_LANE_SCRIPTS])].sort();
  pagesArtifactRootCache.set(cwd, roots);
  return roots;
}

/**
 * Whether the PR Pages-artifact lane must build: the change reaches the static
 * export's import closure, one of its declared inputs, or any non-test path
 * under `src/` (Next compiles more than module edges). Test-only edits and
 * changes outside the build (Worker source, unrelated CI tooling, internal
 * docs) still validate but do not rebuild the artifact, and a push deploy
 * keeps the broader publish predicate. A deleted path selects the lane: the
 * closure is built from the post-change tree and cannot place it.
 */
const COIN_JSON_PATH_PATTERN = /^shared\/data\/stablecoins\/coins\/[^/]+\.json$/;
const BATCH_HEADER_RE = /^[0-9a-f]{40,64} ([a-z]+) (\d+)$/;
const BATCH_MISSING_SUFFIX_RE = / (?:missing|ambiguous|excluded)$/;
const GIT_BATCH_MAX_BUFFER = 64 * 1024 * 1024;
const jsonDiffEvidenceCache = new WeakMap<CoinJsonDiffContext, Map<string, string[] | null>>();

export interface CoinJsonDiffContext {
  baseSha?: string;
  headSha?: string;
  execFile?: (file: string, args: readonly string[], options: { encoding: "utf8" }) => string;
  /** Optional raw `git cat-file --batch` runner for testing batch parsing without spawning git. */
  execBatch?: (input: string) => Buffer;
}

/**
 * Top-level keys of `shared/data/stablecoins/coins/<id>.json` proven to have
 * zero Pages rendering consumers (never projected to client list/detail/
 * compliance/mini-app payloads, detail snapshots, llms.txt, markdown exports,
 * OG cards, or static SEO). Any other key, added/deleted coin, parse error, or
 * missing diff context fails closed to selecting the Pages artifact lane.
 */
export const NON_RENDERED_COIN_JSON_KEYS: ReadonlySet<string> = new Set([
  "exitMechanism",
  "parentBackingInheritance",
  "pegScoreCoverage",
  "priceBasis",
  "windDownAnnouncedAt",
  "windDownSourceUrl",
  "wrapperOperator",
]);

export function isCoinJsonFile(file: string): boolean {
  return COIN_JSON_PATH_PATTERN.test(file);
}

/**
 * Parse binary `git cat-file --batch` output into one UTF-8 blob string (or
 * `null` for missing/non-blob entries) per requested spec. Returns `null`
 * (fail closed) on any truncated, malformed, or count-mismatched output.
 */
export function parseGitCatFileBatchOutput(output: Buffer, expectedCount: number): Array<string | null> | null {
  const results: Array<string | null> = [];
  let offset = 0;
  for (let i = 0; i < expectedCount; i++) {
    if (offset >= output.length) return null;
    const lineEnd = output.indexOf(0x0a, offset);
    if (lineEnd < 0) return null;
    const header = output.subarray(offset, lineEnd).toString("utf8");
    offset = lineEnd + 1;
    const match = BATCH_HEADER_RE.exec(header);
    if (match) {
      const type = match[1];
      const size = Number.parseInt(match[2], 10);
      if (!Number.isSafeInteger(size) || offset + size >= output.length || output[offset + size] !== 0x0a) {
        return null;
      }
      results.push(type === "blob" ? output.subarray(offset, offset + size).toString("utf8") : null);
      offset += size + 1;
      continue;
    }
    if (BATCH_MISSING_SUFFIX_RE.test(header)) {
      results.push(null);
      continue;
    }
    return null;
  }
  return offset === output.length ? results : null;
}

function diffJsonObjectTopLevelKeys(baseRaw: string, headRaw: string): string[] | null {
  let baseParsed: unknown;
  let headParsed: unknown;
  try {
    baseParsed = JSON.parse(baseRaw);
    headParsed = JSON.parse(headRaw);
  } catch {
    return null;
  }
  if (!isRecord(baseParsed) || !isRecord(headParsed)) return null;
  const changed: string[] = [];
  for (const key of new Set([...Object.keys(baseParsed), ...Object.keys(headParsed)])) {
    if (Object.hasOwn(baseParsed, key) !== Object.hasOwn(headParsed, key)
      || !deepJsonEqual(baseParsed[key], headParsed[key])) {
      changed.push(key);
    }
  }
  return changed.sort();
}

function hasValidGitDiffRefs(diff?: CoinJsonDiffContext): diff is CoinJsonDiffContext & { baseSha: string; headSha: string } {
  return Boolean(
    diff?.baseSha
    && diff.headSha
    && !ZERO_SHA_RE.test(diff.baseSha)
    && !ZERO_SHA_RE.test(diff.headSha)
    && SAFE_GIT_REF_RE.test(diff.baseSha)
    && SAFE_GIT_REF_RE.test(diff.headSha),
  );
}

function usesBatchReader(diff: CoinJsonDiffContext): boolean {
  return typeof diff.execBatch === "function" || !diff.execFile || diff.execFile === (execFileSync as unknown);
}

/**
 * Populate a range-scoped evidence map of changed top-level JSON keys for
 * `files` using a single `git cat-file --batch` invocation (memoized per
 * `CoinJsonDiffContext`). Preserves strict fail-closed (`null`) semantics on
 * invalid refs, missing/non-blob objects, malformed batch output, or parse errors.
 */
export function preloadJsonDiffEvidence(
  files: readonly string[],
  diff?: CoinJsonDiffContext,
): ReadonlyMap<string, string[] | null> {
  const result = new Map<string, string[] | null>();
  if (!hasValidGitDiffRefs(diff)) {
    for (const file of files) result.set(file, null);
    return result;
  }
  let cache = jsonDiffEvidenceCache.get(diff);
  if (!cache) jsonDiffEvidenceCache.set(diff, cache = new Map());

  const uncached: string[] = [];
  for (const file of new Set(files)) {
    if (cache.has(file)) {
      result.set(file, cache.get(file)!);
    } else if (/[\r\n\0]/.test(file)) {
      cache.set(file, null);
      result.set(file, null);
    } else {
      uncached.push(file);
    }
  }

  if (uncached.length === 0) return result;

  if (usesBatchReader(diff)) {
    const specs: string[] = [];
    for (const file of uncached) {
      specs.push(`${diff.baseSha}:${file}`, `${diff.headSha}:${file}`);
    }
    const input = `${specs.join("\n")}\n`;
    let batchOutput: Buffer;
    try {
      batchOutput = diff.execBatch
        ? diff.execBatch(input)
        : execFileSync("git", ["cat-file", "--batch"], { input, maxBuffer: GIT_BATCH_MAX_BUFFER });
    } catch {
      for (const file of uncached) {
        cache.set(file, null);
        result.set(file, null);
      }
      return result;
    }
    const blobs = parseGitCatFileBatchOutput(batchOutput, specs.length);
    if (blobs === null) {
      for (const file of uncached) {
        cache.set(file, null);
        result.set(file, null);
      }
      return result;
    }
    for (let i = 0; i < uncached.length; i++) {
      const file = uncached[i];
      const baseRaw = blobs[i * 2];
      const headRaw = blobs[i * 2 + 1];
      const keys = baseRaw !== null && headRaw !== null ? diffJsonObjectTopLevelKeys(baseRaw, headRaw) : null;
      cache.set(file, keys);
      result.set(file, keys);
    }
    return result;
  }

  // Compatibility path for unit tests injecting a custom per-file `execFile` mock.
  const exec = diff.execFile!;
  for (const file of uncached) {
    let keys: string[] | null = null;
    try {
      const baseRaw = exec("git", ["show", `${diff.baseSha}:${file}`], { encoding: "utf8" }).toString();
      const headRaw = exec("git", ["show", `${diff.headSha}:${file}`], { encoding: "utf8" }).toString();
      keys = diffJsonObjectTopLevelKeys(baseRaw, headRaw);
    } catch {
      keys = null;
    }
    cache.set(file, keys);
    result.set(file, keys);
  }
  return result;
}

/**
 * Top-level keys whose values changed between `baseSha` and `headSha` for a
 * JSON object file. Returns `null` (fail closed) whenever diff context is
 * absent, the file was added or deleted, git read fails, or either side is not
 * a valid JSON object.
 */
export function changedJsonTopLevelKeys(
  file: string,
  diff?: CoinJsonDiffContext,
): string[] | null {
  return preloadJsonDiffEvidence([file], diff).get(file) ?? null;
}

/**
 * Omit target JSON files whose changed top-level keys lie entirely inside
 * `allowedKeys`. Every non-target file and every target file whose diff cannot
 * be proven safe (missing refs, added/deleted file, parse error, non-object
 * JSON, or any key outside `allowedKeys`) is retained fail-closed.
 */
export function filterFilesByAllowedJsonKeys(
  files: readonly string[],
  {
    isTargetFile,
    allowedKeys,
    diff,
  }: {
    isTargetFile: (file: string) => boolean;
    allowedKeys: ReadonlySet<string>;
    diff?: CoinJsonDiffContext;
  },
): string[] {
  const targets = files.filter((file) => isTargetFile(file));
  if (targets.length === 0) return [...files];
  const evidence = preloadJsonDiffEvidence(targets, diff);
  return files.filter((file) => {
    if (!isTargetFile(file)) return true;
    const changedKeys = evidence.get(file) ?? null;
    if (changedKeys === null) return true;
    return !changedKeys.every((key) => allowedKeys.has(key));
  });
}

const PAGES_DEPLOY_GLOB_MATCHERS = DEPLOY_IMPACT_REGISTRY.pages.globPatterns.map(cachedGlobMatcher);

export function hasPagesArtifactImpact(
  files: readonly string[],
  {
    cwd = process.cwd(),
    fs = defaultFs,
    coinJsonDiff,
  }: {
    cwd?: string;
    fs?: PrImportGraphFs;
    coinJsonDiff?: CoinJsonDiffContext;
  } = {},
): boolean {
  if (files.length === 0) return true;
  const normalized = files.map((file) => normalizeRepoPath(file));
  if (normalized.some((file) => isMalformedRepoPath(file))) return true;
  const relevant = filterFilesByAllowedJsonKeys(normalized, {
    isTargetFile: isCoinJsonFile,
    allowedKeys: NON_RENDERED_COIN_JSON_KEYS,
    diff: coinJsonDiff,
  });
  if (relevant.length === 0) return false;
  return hasLaneInputImpact(relevant, {
    id: "pages-artifact",
    roots: pagesArtifactRoots(cwd),
    exactPaths: [...PAGES_ARTIFACT_EXACT_PATHS, ...DEPLOY_IMPACT_REGISTRY.pages.exactPaths],
    prefixes: PAGES_ARTIFACT_PREFIXES,
    patterns: PAGES_ARTIFACT_PATTERNS,
    matches: (file) => PAGES_DEPLOY_GLOB_MATCHERS.some((matcher) => matcher(file)),
    nonInputPatterns: LANE_TEST_FILE_PATTERNS,
    ignoredPrefixes: PAGES_ARTIFACT_NON_INPUT_PREFIXES,
    // Worker and Pages Functions code never compiles into the static export
    // (ADR-2); deleting a module an export input imported also edits that importer.
    deletionNonInputPrefixes: [...LANE_DELETION_NON_INPUT_PREFIXES, "functions/", "worker/"],
  }, { cwd, fs });
}
