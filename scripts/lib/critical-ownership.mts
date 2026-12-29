import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import { collectSourceFilesUnderRoot, collectSourceFilesUnderRoots } from "./source-files.mts";
import { cachedGlobMatcher } from "./glob-matcher.mts";
import { isNightlyTestFile } from "./nightly-test-tier.mts";
import { resolveLocalPackageImport } from "./package-imports.mts";

const TEST_SCAN_ROOTS = [
  "src",
  "shared",
  "worker",
  "functions",
  "scripts",
] as const;
const TEST_FILE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const RESOLVABLE_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const ownershipFs: CriticalOwnershipFs = { existsSync, readFileSync, realpathSync, statSync };

export const ISOLATED_NODE_TESTS = [
  // The route's cached import must not retain this suite's evidence-free
  // recomputer mock when canonical snapshot integration tests run afterward.
  "functions/__tests__/selector-snapshot.test.ts",
  // Its vi.mock("playwright") only stops the real Firefox launch when this file
  // loads the map builder first; under isolate:false a sibling map suite that
  // already imported the builder leaves the real browser in place.
  "scripts/__tests__/build-safety-score-map-key.test.ts",
  // The release rehearsal can cache pages-release-data before this suite
  // mocks child_process, letting fixture calls reach the real gh and tar.
  "scripts/__tests__/pages-artifact-lane.test.ts",
  "scripts/__tests__/remote-d1.test.ts",
  // Its vi.mock of collectChangedFiles only applies when this file loads the
  // runner first; under isolate:false a sibling suite that already imported
  // run-pr-checks leaves the real git-backed implementation cached.
  "scripts/__tests__/run-pr-checks-execution.test.ts",
  // Its vi.mock("node:fs") read patch must reach the router's fs binding, which
  // only happens when this file loads the router first in its own module cache.
  "scripts/__tests__/pharos-change-contract.test.ts",
  "scripts/__tests__/serve-static-export.test.ts",
  // Its vi.mock("node:fs") rename failure must reach the catalog helper's fs
  // binding, which only happens when this file loads the helper first.
  "scripts/__tests__/stablecoin-catalog-sources.test.ts",
  "shared/lib/__tests__/psi-eligible.test.ts",
  "shared/lib/__tests__/stablecoin-id-registry.test.ts",
  // vi.mock("vitest") only intercepts mock-d1's onTestFinished import when
  // this file owns the module cache; under isolate:false another node-project
  // file that imports mock-d1 first leaves the real binding in place.
  "shared/test-utils/__tests__/mock-d1.test.ts",
];
export const THREADED_WORKER_TESTS = [
  "worker/src/lib/__tests__/safety-score-v9-native-input-pipeline.test.ts",
];

// Phased non-isolated worker project: `worker/src/{api,cron,handlers,lib,telegram}`
// suites that own no per-file module state run in the shared `worker-shared`
// project. Everything else stays in the isolated `worker` project, so the
// classifier is deliberately fail-closed: an unknown input (unreadable file,
// new mock or global-stub pattern, or unreset mutable support module) runs
// isolated.
const WORKER_SHARED_TEST_ROOTS = [
  "worker/src/api",
  "worker/src/cron",
  "worker/src/handlers",
  "worker/src/lib",
  "worker/src/telegram",
] as const;
// Every `process.env` write form: plain/compound assignment on the object or a
// key, increment/decrement, `delete`, and an in-place `Object.assign`.
const PROCESS_ENV_WRITE_PATTERNS = [
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded single-line match over repo-controlled test sources
  /process\.env(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])?\s*(?:\*\*|&&|\|\||\?\?|[-+*/%])?=(?!=)/,
  /process\.env(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])\s*(?:\+\+|--)/,
  /delete\s+process\.env\b/,
  /Object\.assign\s*\(\s*process\.env\b/,
] as const;
const WORKER_SHARED_INELIGIBLE_PATTERNS = [
  /vi\.mock\s*\(/,
  /vi\.doMock\s*\(/,
  /vi\.resetModules\s*\(/,
  /vi\.hoisted\s*\(/,
  ...PROCESS_ENV_WRITE_PATTERNS,
] as const;

// Module-scope mutable state that one shared module cache would carry into the
// next test file. Matching stays textual because `vitest.config.ts` imports
// this module before install, so no TypeScript parser is available.
const MODULE_SCOPE_LET =
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded single-line match over repo-controlled support modules
  /^(?:export\s+)?(?:let|var)\s+[A-Za-z_$][\w$]*/m;
const MODULE_SCOPE_COLLECTION =
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded single-line match over repo-controlled support modules
  /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*[^=\n]*=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\s*[<(]/m;
const MODULE_SCOPE_LITERAL =
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded single-line match over repo-controlled support modules
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*[[{]/gm;

function moduleScopeLiteralIsWritten(source: string, name: string): boolean {
  return new RegExp(
    `(?<!const\\s)(?<!let\\s)(?<!var\\s)\\b${name}\\b\\s*(?:\\[[^\\]]*\\]|\\.\\w+)?\\s*(?:[-+*/%]?=(?!=)|\\+\\+|--|\\.(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear)\\s*\\()`,
  ).test(source);
}

const RESET_HOOK_EXPORT = (hook: string) => new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let)\\s+${hook}\\b`);
const RESET_HOOK_CALL = (hook: string) => new RegExp(`\\b${hook}\\s*\\(`);

/** True when a module keeps mutable state a shared module cache would carry
 * into the next test file. */
export function hasModuleScopeMutableState(source: string): boolean {
  if (MODULE_SCOPE_LET.test(source) || MODULE_SCOPE_COLLECTION.test(source)) return true;
  for (const match of source.matchAll(MODULE_SCOPE_LITERAL)) {
    if (match[1] && moduleScopeLiteralIsWritten(source, match[1])) return true;
  }
  return false;
}

// Local helper/support modules own part of a test file's state.
const SUPPORT_MODULE_DIR_PATH = /(?:^|\/)(?:test-helpers|test-utils|__mocks__)\//;
const SUPPORT_MODULE_FILE_PATH = /\.test-support\.[cm]?[jt]sx?$/;
function isSupportModulePath(filePath: string): boolean {
  return SUPPORT_MODULE_DIR_PATH.test(filePath) || SUPPORT_MODULE_FILE_PATH.test(filePath);
}
// A support module's state is safe only when it exports the reset hook the
// shared-isolation setup runs after every test.
const WORKER_SHARED_RESET_HOOKS: Readonly<Record<string, string>> = {
  "worker/src/cron/reserve-adapters/__tests__/erc4626-network.test-support.ts": "resetErc4626NetworkForTests",
};
// Support modules whose only module-scope Map/Set is a read-only cache of
// immutable repo assets (never mutated by tests; every fixture deserializes
// its own independent copy). Audited manually; keep this list minimal.
const IMMUTABLE_CACHE_SUPPORT_MODULES = new Set<string>([
  "shared/test-utils/latest-schema-sqlite.ts",
]);
const WORKER_SHARED_ISOLATION_SETUP_PATH = "worker/src/test-helpers/setup-shared-isolation.ts";

/** True when a worker test source can share one module cache. */
export function isWorkerSharedTestEligible(source: string): boolean {
  if (WORKER_SHARED_INELIGIBLE_PATTERNS.some((pattern) => pattern.test(source))) return false;
  if (/vi\.stubGlobal\s*\(/.test(source) && !/vi\.unstubAllGlobals\s*\(/.test(source)) return false;
  if (/vi\.stubEnv\s*\(/.test(source) && !/vi\.unstubAllEnvs\s*\(/.test(source)) return false;
  return true;
}

// Files that pass the source scan but failed a shuffled shared-process run.
// Each keeps per-file isolation (the value names the observed failure); remove
// the entry only after the cause is fixed and the stability protocol passes
// again.
export const WORKER_SHARED_ISOLATED_OVERRIDES: Readonly<Record<string, string>> = {
  "worker/src/api/__tests__/stablecoin-reserves.test.ts":
    "Calls installYuzuReview() at module scope to register a suite-wide spy across cases; setup-shared-isolation's afterEach(vi.restoreAllMocks) clears that spy after the first test.",
  "worker/src/cron/reserve-adapters/__tests__/frax.test.ts":
    "Asserts the complete request URL set immediately after a rejection; a stray in-flight retry from an earlier shared file can append a URL.",
  "worker/src/cron/reserve-adapters/__tests__/request.test.ts":
    "Asserts exact fetch call counts; a preceding shared file's pending retry can consume its scripted mock.",
  "worker/src/lib/__tests__/safety-score-v9-extension-reserves.test.ts":
    "Its executed cases leave module-singleton state that suppresses the route-compilation spy in safety-score-v9-fact-set-exit-coverage.test.ts > \"resolves one policy per fixed input without leaking another capture's clock\"; an import-only run of this file leaves that suite green.",
  "worker/src/lib/__tests__/safety-score-v9-fact-set-exit-coverage.test.ts":
    "Asserts exact route-compiler spy call counts; once any earlier shared file has compiled a route the compiler's module-level caches are warm, so the spy records no call. Passes as the only file in its fork.",
};

/** Classify the current `worker/src/{cron,lib}` candidate files once per process. */
export function collectWorkerSharedTestFiles(cwd = process.cwd()): string[] {
  const helperImports = new Map<string, string[]>();
  return collectSourceFilesUnderRoots(WORKER_SHARED_TEST_ROOTS, cwd, {
    extensions: TEST_FILE_EXTENSIONS,
    excludedDirs: ["node_modules", "dist"],
    skipDotEntries: true,
  })
    .filter((file) => file.split("/").includes("__tests__") && TEST_FILE_PATTERN.test(file))
    .filter((file) => !THREADED_WORKER_TESTS.includes(file))
    // Nightly-only suites never enter the PR tier and stay in the isolated `worker` project.
    .filter((file) => !isNightlyTestFile(file))
    .filter((file) => !Object.hasOwn(WORKER_SHARED_ISOLATED_OVERRIDES, file))
    .filter((file) => {
      try {
        const source = readFileSync(resolve(cwd, file), "utf8");
        return isWorkerSharedTestEligible(source)
          && findUnresetMutableSupportImports(file, source, cwd, ownershipFs, helperImports).length === 0;
      } catch {
        return false;
      }
    })
    .sort();
}

// Existing planner and coverage callers consume arrays directly. Materialize
// the real array on first use, including iteration, enumeration and indexing.
export function lazyFileList<T>(collect: () => T[]): T[] {
  const files: T[] = [];
  let loaded = false;
  function load() {
    if (!loaded) {
      files.push(...collect());
      loaded = true;
    }
    return files;
  }
  return new Proxy(files, {
    get: (_, key) => Reflect.get(load(), key),
    has: (_, key) => Reflect.has(load(), key),
    ownKeys: () => Reflect.ownKeys(load()),
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(load(), key),
  });
}

export const WORKER_SHARED_TEST_FILES = lazyFileList(collectWorkerSharedTestFiles);

const SRC_NODE_TEST_PATTERN = /\.(?:test|spec)\.[cm]?tsx?$/;
const SRC_NODE_INELIGIBLE_DOM_PATTERNS = [
  /@vitest-environment\s+(?:jsdom|happy-dom)/,
  /@testing-library\//,
  /["']react-dom(?:\/(?!server["'])|["'])/,
  /["']@\/test-utils\/frontend["']/,
  /(?<!\.)\b(?:document|window|navigator)\s*(?:\.|\[|\?\.)/,
  /\btypeof\s+(?:window|document|navigator|localStorage|sessionStorage|Storage)\b/,
  /\b(?:HTMLElement|SVGElement|HTMLInputElement|HTMLButtonElement|DOMParser|localStorage|sessionStorage|matchMedia|ResizeObserver|IntersectionObserver|MutationObserver|CustomEvent|MouseEvent|KeyboardEvent|PointerEvent|Storage\.prototype)\b/,
] as const;

/**
 * Pure-Node `src/` suites that fail shuffled shared-process execution stay in
 * the isolated `src` project here (value names the observed failure).
 */
export const SRC_NODE_ISOLATED_OVERRIDES: Readonly<Record<string, string>> = {};

/**
 * True when a `.ts` or `.tsx` `src/` test source uses no jsdom/DOM/Testing-Library
 * APIs (pure `react-dom/server` rendering is allowed), no hoisted module mocks,
 * no `process.env` writes, and restores any global/env/timer stubs so it can run
 * safely in the non-isolated `src-node` project without loading `src/test/setup.ts`.
 */
export function isSrcNodeTestEligible(source: string): boolean {
  if (SRC_NODE_INELIGIBLE_DOM_PATTERNS.some((pattern) => pattern.test(source))) return false;
  if (!isWorkerSharedTestEligible(source)) return false;
  if (/vi\.useFakeTimers\s*\(/.test(source) && !/vi\.useRealTimers\s*\(/.test(source)) return false;
  if (/vi\.setSystemTime\s*\(/.test(source) && !/vi\.useRealTimers\s*\(/.test(source)) return false;
  return true;
}

/** Classify pure-Node `.ts`/`.tsx` `src/` suites eligible for the non-isolated `src-node` project. */
export function collectSrcNodeTestFiles(cwd = process.cwd()): string[] {
  const helperImports = new Map<string, string[]>();
  return collectSourceFilesUnderRoots(["src"], cwd, {
    extensions: new Set([".ts", ".tsx", ".mts", ".cts"]),
    excludedDirs: ["node_modules", "dist"],
    skipDotEntries: true,
  })
    .filter((file) => SRC_NODE_TEST_PATTERN.test(file))
    .filter((file) => !isNightlyTestFile(file))
    .filter((file) => !Object.hasOwn(SRC_NODE_ISOLATED_OVERRIDES, file))
    .filter((file) => {
      try {
        const source = readFileSync(resolve(cwd, file), "utf8");
        return isSrcNodeTestEligible(source)
          && findUnresetMutableSupportImports(file, source, cwd, ownershipFs, helperImports, { allowWorkerResetHooks: false }).length === 0;
      } catch {
        return false;
      }
    })
    .sort();
}

export const SRC_NODE_TEST_FILES = lazyFileList(collectSrcNodeTestFiles);

export const EXECUTABLE_TEST_PROJECTS = lazyFileList(() => [
  { name: "node", include: ["{functions,scripts,shared}/**/*.{test,spec}.?(c|m)[jt]s?(x)"], exclude: ISOLATED_NODE_TESTS },
  { name: "node-isolated", include: ISOLATED_NODE_TESTS, exclude: [] },
  { name: "worker", include: ["worker/**/*.{test,spec}.?(c|m)[jt]s?(x)"], exclude: [...THREADED_WORKER_TESTS, ...WORKER_SHARED_TEST_FILES] },
  ...(WORKER_SHARED_TEST_FILES.length > 0
    ? [{ name: "worker-shared", include: WORKER_SHARED_TEST_FILES, exclude: [] }]
    : []),
  { name: "worker-threads", include: THREADED_WORKER_TESTS, exclude: [] },
  { name: "src", include: ["src/**/*.{test,spec}.?(c|m)[jt]s?(x)"], exclude: SRC_NODE_TEST_FILES },
  ...(SRC_NODE_TEST_FILES.length > 0
    ? [{ name: "src-node", include: SRC_NODE_TEST_FILES, exclude: [] }]
    : []),
]);

interface CompiledTestProject {
  include: ((file: string) => boolean)[];
  exclude: ((file: string) => boolean)[];
}

/** Compile the constant project patterns once: `matchesGlob` parses per call, not per pattern. */
function compileTestProjects(
  projects: readonly { include: readonly string[]; exclude: readonly string[] }[],
): CompiledTestProject[] {
  return projects.map((project) => ({
    include: project.include.map(cachedGlobMatcher),
    exclude: project.exclude.map(cachedGlobMatcher),
  }));
}

let executableTestMatchers: CompiledTestProject[] | undefined;

export function assertExecutableTestFiles(
  files: readonly string[],
  { cwd = process.cwd(), exists = (path: string) => existsSync(path) && statSync(path).isFile(), projects = EXECUTABLE_TEST_PROJECTS } = {},
): void {
  if (files.length === 0) throw new Error("Empty executable test selection");
  const matchers = projects === EXECUTABLE_TEST_PROJECTS
    ? executableTestMatchers ??= compileTestProjects(projects)
    : compileTestProjects(projects);
  for (const input of files) {
    const file = normalizeOwnershipPath(isAbsolute(input) ? relative(cwd, input) : input);
    const owners = matchers.filter((project) =>
      project.include.some((matcher) => matcher(file))
      && !project.exclude.some((matcher) => matcher(file)));
    if (!TEST_FILE_PATTERN.test(file) || owners.length !== 1 || !exists(resolve(cwd, file))) {
      throw new Error(`Invalid executable test ${file}: expected an existing file owned by exactly one project (found ${owners.length})`);
    }
  }
}

export type CriticalOwnership = ReadonlyMap<string, readonly string[]>;

export interface CriticalOwnershipFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
  statSync?(path: string): { isFile(): boolean };
  realpathSync?(path: string): string;
}

export interface CriticalOwnershipOptions {
  cwd?: string;
  testFiles?: readonly string[];
  sourceFiles?: Iterable<string>;
  fsImpl?: CriticalOwnershipFs;
}

// These candidate sources were already critical at the 2026-09-03 cutover but
// have no static importing test. Keep the gap visible without turning the
// generated ownership set into a false claim of coverage. A new unowned
// candidate is still a completeness failure.
export interface CriticalOwnershipWaiver {
  reason: string;
  reviewAfter: string;
}

export const CRITICAL_OWNERSHIP_WAIVERS: Readonly<Record<string, CriticalOwnershipWaiver>> = {
};

export function normalizeOwnershipPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function collectCriticalOwnershipTestFiles(cwd = process.cwd()): string[] {
  const files = TEST_SCAN_ROOTS.flatMap((root) =>
    collectSourceFilesUnderRoot(root, cwd, {
      extensions: TEST_FILE_EXTENSIONS,
      excludedDirs: ["node_modules", "dist"],
      skipDotEntries: true,
    }),
  );
  return [...new Set(files
    .filter((file) => TEST_FILE_PATTERN.test(file))
    .map((file) => normalizeOwnershipPath(relative(cwd, file))))].sort();
}

/**
 * Resolve the repository module named by a test's runtime import.
 * External packages are ignored; exact local package-private/workspace imports
 * and paths inside this checkout can own a critical source.
 */
export function resolveCriticalImport(
  specifier: string,
  importer: string,
  cwd = process.cwd(),
  fsImpl: CriticalOwnershipFs = ownershipFs,
): string | null {
  let modulePath: string;
  const target = resolveLocalPackageImport(specifier, cwd, fsImpl);
  if (target) modulePath = target;
  else if (specifier.startsWith("#")) return null;
  else if (specifier.startsWith("@shared/")) modulePath = specifier.slice("@shared/".length) ? `shared/${specifier.slice("@shared/".length)}` : "shared";
  else if (specifier.startsWith("@data/")) modulePath = `data/${specifier.slice("@data/".length)}`;
  else if (specifier.startsWith("@/")) modulePath = `src/${specifier.slice(2)}`;
  else if (specifier.startsWith("./") || specifier.startsWith("../")) modulePath = join(dirname(importer), specifier);
  else if (specifier.startsWith("worker/") || specifier.startsWith("shared/") || specifier.startsWith("functions/") || specifier.startsWith("src/")) modulePath = specifier;
  else return null;

  const absoluteBase = resolve(cwd, modulePath);
  const relativeBase = normalizeOwnershipPath(relative(cwd, absoluteBase));
  if (!relativeBase || relativeBase === ".." || relativeBase.startsWith("../")) return null;

  const candidates = [absoluteBase];
  const explicitExtension = extname(absoluteBase);
  if (explicitExtension && RESOLVABLE_SOURCE_EXTENSIONS.includes(explicitExtension as (typeof RESOLVABLE_SOURCE_EXTENSIONS)[number])) {
    const withoutExtension = absoluteBase.slice(0, -explicitExtension.length);
    candidates.push(...RESOLVABLE_SOURCE_EXTENSIONS.map((extension) => `${withoutExtension}${extension}`));
  } else {
    candidates.push(...RESOLVABLE_SOURCE_EXTENSIONS.map((extension) => `${absoluteBase}${extension}`));
  }
  candidates.push(...RESOLVABLE_SOURCE_EXTENSIONS.map((extension) => join(absoluteBase, `index${extension}`)));

  for (const candidate of [...new Set(candidates)]) {
    if (!fsImpl.existsSync(candidate)) continue;
    if (fsImpl.statSync && !fsImpl.statSync(candidate).isFile()) continue;
    return normalizeOwnershipPath(relative(cwd, candidate));
  }
  return null;
}

function tokenizeSource(source: string): string[] {
  // Lex strings/comments atomically so their text cannot manufacture imports.
  // This remains dependency-free for pre-install PR preflight (including TSX).
  return [...source.matchAll(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g,
  )].map(([token]) => token).filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
}

function isQuoted(token: string | undefined): token is string {
  return token !== undefined && /^["']/.test(token);
}

function collectImportSpecifiers(source: string, tokens = tokenizeSource(source)): string[] {
  const specifiers = new Set<string>();
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index] !== "import" || tokens[index - 1] === ".") continue;
    if (tokens[index + 1] === "type" && tokens[index + 2] !== "from") continue;
    if (tokens[index + 1] === "{") {
      const end = tokens.indexOf("}", index + 2);
      const bindings = tokens.slice(index + 2, end).join(" ").split(",").map((binding) => binding.trim()).filter(Boolean);
      if (end >= 0 && bindings.length > 0 && bindings.every((binding) => /^type\s+\w/.test(binding))) continue;
    }
    let specifier: string | undefined;
    if (tokens[index + 1] === "(") {
      if (isQuoted(tokens[index + 2]) && [")", ","].includes(tokens[index + 3])) specifier = tokens[index + 2];
    } else if (isQuoted(tokens[index + 1])) {
      specifier = tokens[index + 1];
    } else {
      for (let cursor = index + 1; cursor < tokens.length && tokens[cursor] !== ";"; cursor++) {
        if (tokens[cursor] === "from" && isQuoted(tokens[cursor + 1])) {
          specifier = tokens[cursor + 1];
          break;
        }
      }
    }
    if (specifier) specifiers.add(specifier.slice(1, -1));
  }
  return [...specifiers];
}

const ACTUAL_LOADING_VI_METHODS = new Set(["importActual", "importMock", "unmock", "doUnmock"]);

function collectActualLoadedSources(
  tokens: readonly string[],
  resolveImport: (specifier: string) => string | null,
): Set<string> | null {
  const loaded = new Set<string>();
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index] !== "vi" || tokens[index - 1] === "." || tokens[index + 1] !== ".") continue;
    const method = tokens[index + 2];
    if (!ACTUAL_LOADING_VI_METHODS.has(method)) continue;

    let cursor = index + 3;
    if ((method === "importActual" || method === "importMock") && tokens[cursor] === "<") {
      let angles = 1;
      while (angles > 0 && ++cursor < tokens.length) {
        if (tokens[cursor] === "<") angles++;
        if (tokens[cursor] === ">" && tokens[cursor - 1] !== "=") angles--;
      }
      cursor++;
    }
    if (tokens[cursor++] !== "(") continue;
    const dynamic = tokens[cursor] === "import" && tokens[cursor + 1] === "(";
    if (dynamic) cursor += 2;
    const literal = tokens[cursor++];
    if (!isQuoted(literal)) return null;
    if (dynamic && tokens[cursor++] !== ")") return null;
    const resolved = resolveImport(literal.slice(1, -1));
    if (resolved) loaded.add(resolved);
  }
  return loaded;
}

function collectMockOnlySources(
  tokens: readonly string[],
  resolveImport: (specifier: string) => string | null,
): Set<string> {
  const replaced = new Set<string>();
  const mayLoadActual = new Set<string>();
  let depth = 0;
  let controlCondition = false;
  let controlEnd: number | undefined;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const previous = tokens[index - 1];
    if (depth === 0 && token === "(" && ["if", "for", "while", "with"].includes(previous)) {
      controlCondition = true;
    }
    if ("([{".includes(token)) depth++;
    else if (")]}".includes(token)) depth--;
    // Bail out fail-closed if a regex literal or unparsed delimiter skews depth negative.
    if (depth < 0) return new Set();
    if (depth === 0 && controlCondition) {
      controlEnd = index;
      controlCondition = false;
    }
    if (token !== "vi" || previous === "." || tokens[index + 1] !== ".") continue;
    const method = tokens[index + 2];
    if (method !== "mock" && method !== "doMock" && !ACTUAL_LOADING_VI_METHODS.has(method)) continue;

    let cursor = index + 3;
    if ((method === "importActual" || method === "importMock") && tokens[cursor] === "<") {
      let angles = 1;
      while (angles > 0 && ++cursor < tokens.length) {
        if (tokens[cursor] === "<") angles++;
        if (tokens[cursor] === ">" && tokens[cursor - 1] !== "=") angles--;
      }
      cursor++;
    }
    if (tokens[cursor++] !== "(") continue;
    const dynamic = tokens[cursor] === "import" && tokens[cursor + 1] === "(";
    if (dynamic) cursor += 2;
    const literal = tokens[cursor++];
    if (!isQuoted(literal)) {
      if (ACTUAL_LOADING_VI_METHODS.has(method)) return new Set();
      continue;
    }
    if (dynamic && tokens[cursor++] !== ")") continue;
    const separator = tokens[cursor++];
    if (separator !== "," && separator !== ")") continue;
    const resolved = resolveImport(literal.slice(1, -1));
    if (!resolved) continue;

    if (ACTUAL_LOADING_VI_METHODS.has(method) || separator === ")" || tokens[cursor] === "{") {
      // An automock, unmock, importActual/importMock or options object can load the real module.
      mayLoadActual.add(resolved);
      continue;
    }
    if (tokens[cursor] === "async") cursor++;
    const isFunction = tokens[cursor] === "function";
    if (isFunction) {
      cursor++;
      if (tokens[cursor] !== "(") cursor++;
    }
    const zeroParameters = tokens[cursor] === "(" && tokens[cursor + 1] === ")"
      && (isFunction || tokens[cursor + 2] === ":" || (tokens[cursor + 2] === "=" && tokens[cursor + 3] === ">"));
    // An unbraced control body or inline expression may also have depth zero.
    const topLevel = depth === 0 && controlEnd !== index - 1
      && !["else", "do", "?", ":", "=", ">", ","].includes(previous);
    if (method === "mock" && topLevel && zeroParameters) replaced.add(resolved);
    else if (method === "mock" || !zeroParameters) mayLoadActual.add(resolved);
  }
  for (const resolved of mayLoadActual) replaced.delete(resolved);
  return replaced;
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function isRepoAliasedSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith("@shared/") ||
    specifier.startsWith("@/") ||
    specifier.startsWith("@data/") ||
    specifier.startsWith("worker/") ||
    specifier.startsWith("shared/") ||
    specifier.startsWith("functions/") ||
    specifier.startsWith("src/")
  );
}

/** Support modules reachable through local or aliased (`@shared/test-utils/*`,
 * `@/test-utils/*`) helper imports that keep module-scope state no reset hook
 * restores. An unreadable or unresolvable local/support import is treated as
 * stateful so the caller keeps per-file isolation. */
export function findUnresetMutableSupportImports(
  testFile: string,
  source: string,
  cwd = process.cwd(),
  fsImpl: CriticalOwnershipFs = ownershipFs,
  helperImports = new Map<string, string[]>(),
  options: { allowWorkerResetHooks?: boolean } = {},
): string[] {
  const allowWorkerResetHooks = options.allowWorkerResetHooks ?? true;
  const unreset = new Set<string>();
  const seen = new Set<string>();
  let isolationSetup: string | null | undefined;
  // Resolve each helper's imports once per classification, including cycles.
  const pending = [{ file: testFile, imports: collectImportSpecifiers(source) }];
  for (const current of pending) {
    for (const specifier of current.imports) {
      const isRelative = isRelativeSpecifier(specifier);
      if (!isRelative && !isRepoAliasedSpecifier(specifier)) continue;
      const resolved = resolveCriticalImport(specifier, current.file, cwd, fsImpl);
      if (!resolved) {
        if (isRelative || isSupportModulePath(specifier)) {
          unreset.add(specifier);
        }
        continue;
      }
      if (!isSupportModulePath(resolved) || seen.has(resolved)) continue;
      seen.add(resolved);
      let moduleSource: string;
      try {
        moduleSource = fsImpl.readFileSync(resolve(cwd, resolved), "utf8");
      } catch {
        unreset.add(resolved);
        continue;
      }
      // A support module that registers mocks or writes process.env at module
      // scope keeps that registration in the shared module cache for every later
      // file in the process, so its importers stay isolated.
      if (WORKER_SHARED_INELIGIBLE_PATTERNS.some((pattern) => pattern.test(moduleSource))) {
        unreset.add(resolved);
        continue;
      }
      const imports = helperImports.get(resolved) ?? collectImportSpecifiers(moduleSource);
      helperImports.set(resolved, imports);
      pending.push({ file: resolved, imports });
      if (IMMUTABLE_CACHE_SUPPORT_MODULES.has(resolved)) continue;
      if (!hasModuleScopeMutableState(moduleSource)) continue;
      const hook = allowWorkerResetHooks ? WORKER_SHARED_RESET_HOOKS[resolved] : undefined;
      if (!hook || !RESET_HOOK_EXPORT(hook).test(moduleSource)) {
        unreset.add(resolved);
        continue;
      }
      if (isolationSetup === undefined) {
        try {
          isolationSetup = fsImpl.readFileSync(resolve(cwd, WORKER_SHARED_ISOLATION_SETUP_PATH), "utf8");
        } catch {
          isolationSetup = null;
        }
      }
      if (isolationSetup === null || !RESET_HOOK_CALL(hook).test(isolationSetup)) unreset.add(resolved);
    }
  }
  return [...unreset];
}

/** Derive source → importing test files from runtime imports of the actual module. */
export function deriveCriticalOwnership({
  cwd = process.cwd(),
  testFiles = collectCriticalOwnershipTestFiles(cwd),
  sourceFiles,
  fsImpl = ownershipFs,
}: CriticalOwnershipOptions = {}): Map<string, string[]> {
  const sourceFilter = sourceFiles
    ? new Set([...sourceFiles].map((file) => normalizeOwnershipPath(isAbsolute(file) ? relative(cwd, file) : file)))
    : null;
  const ownership = new Map<string, Set<string>>();
  if (testFiles.length > 0) assertExecutableTestFiles(testFiles, { cwd, exists: fsImpl.existsSync });
  for (const inputTestFile of testFiles) {
    const testFile = normalizeOwnershipPath(isAbsolute(inputTestFile) ? relative(cwd, inputTestFile) : inputTestFile);
    const source = fsImpl.readFileSync(resolve(cwd, testFile), "utf8");
    const tokens = tokenizeSource(source);
    const resolveImport = (specifier: string) => resolveCriticalImport(specifier, testFile, cwd, fsImpl);
    const specifiers = collectImportSpecifiers(source, tokens);
    const mockOnlySources = collectMockOnlySources(tokens, resolveImport);
    if (mockOnlySources.size > 0) {
      // One-level support-module scan: if an imported test helper calls
      // vi.importActual / vi.importMock / vi.unmock on a mocked critical source,
      // the suite still exercises the real module.
      for (const specifier of specifiers) {
        if (!isRelativeSpecifier(specifier) && !isRepoAliasedSpecifier(specifier)) continue;
        const supportFile = resolveImport(specifier);
        if (!supportFile || !isSupportModulePath(supportFile)) continue;
        let supportSource: string;
        try {
          supportSource = fsImpl.readFileSync(resolve(cwd, supportFile), "utf8");
        } catch {
          mockOnlySources.clear();
          break;
        }
        const supportActual = collectActualLoadedSources(
          tokenizeSource(supportSource),
          (nested) => resolveCriticalImport(nested, supportFile, cwd, fsImpl),
        );
        if (supportActual === null) {
          mockOnlySources.clear();
          break;
        }
        for (const resolved of supportActual) mockOnlySources.delete(resolved);
      }
    }
    for (const specifier of specifiers) {
      const resolved = resolveImport(specifier);
      if (!resolved || mockOnlySources.has(resolved) || (sourceFilter && !sourceFilter.has(resolved))) continue;
      const owners = ownership.get(resolved) ?? new Set<string>();
      owners.add(testFile);
      ownership.set(resolved, owners);
    }
  }
  return new Map([...ownership.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([source, tests]) => [source, [...tests].sort()]));
}

export function findCriticalOwnershipGaps(
  enrolledSources: Iterable<string>,
  ownership: CriticalOwnership,
  waivers: Readonly<Record<string, unknown>> = CRITICAL_OWNERSHIP_WAIVERS,
): string[] {
  const waived = new Set(Object.keys(waivers));
  return [...new Set([...enrolledSources].map(normalizeOwnershipPath))]
    .filter((source) => (ownership.get(source)?.length ?? 0) === 0 && !waived.has(source))
    .sort();
}

export function collectOwningTests(
  sourceFiles: Iterable<string>,
  ownership: CriticalOwnership,
): string[] {
  const tests = new Set<string>();
  for (const source of sourceFiles) {
    for (const test of ownership.get(normalizeOwnershipPath(source)) ?? []) tests.add(test);
  }
  return [...tests].sort();
}


export type BaseBlobExec = (
  file: string,
  args: readonly string[],
  options: { encoding: "utf8" | null; input?: string; maxBuffer?: number },
) => string | Buffer;

// `git cat-file --batch` buffers every requested blob in one response; the
// default 1 MiB `execFileSync` buffer overflows on a large test-file diff.
const BASE_BLOB_BATCH_MAX_BUFFER = 512 * 1024 * 1024;

/**
 * Read a set of base-revision blobs in a single `git cat-file --batch -Z`
 * invocation. Headers are NUL-terminated; bodies use the declared byte length
 * so embedded NULs cannot shift subsequent records. One subprocess replaces the former
 * per-file `git show` fan-out on a blob:none partial clone.
 */
function readBaseBlobs(
  ref: string,
  paths: readonly string[],
  execFile: BaseBlobExec,
): Map<string, string> {
  const specs = paths.map((path) => `${ref}:${normalizeOwnershipPath(path)}`);
  const output = execFile("git", ["cat-file", "--batch", "-Z"], {
    encoding: null,
    input: specs.map((spec) => `${spec}\0`).join(""),
    maxBuffer: BASE_BLOB_BATCH_MAX_BUFFER,
  });
  const bytes = Buffer.isBuffer(output) ? output : Buffer.from(output);
  const contents = new Map<string, string>();
  let offset = 0;
  for (let index = 0; index < specs.length; index++) {
    const headerEnd = bytes.indexOf(0, offset);
    if (headerEnd < 0) throw new Error("Truncated base blob header");
    const header = bytes.toString("utf8", offset, headerEnd);
    offset = headerEnd + 1;
    if (header.endsWith(" missing")) continue;
    const match = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    const size = match ? Number(match[1]) : Number.NaN;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size >= bytes.length || bytes[offset + size] !== 0) {
      throw new Error("Invalid base blob size or terminator");
    }
    contents.set(normalizeOwnershipPath(paths[index]), bytes.toString("utf8", offset, offset + size));
    offset += size + 1;
  }
  return contents;
}

export function deriveBaseCriticalOwnership(
  ref: string,
  changedFiles: readonly string[],
  execFile: BaseBlobExec = execFileSync as BaseBlobExec,
): CriticalOwnership {
  const tests = changedFiles
    .map(normalizeOwnershipPath)
    .filter((file) => TEST_FILE_PATTERN.test(file) && TEST_SCAN_ROOTS.some((root) => file.startsWith(`${root}/`)));
  if (tests.length === 0) return new Map();
  const cwd = process.cwd();
  const inventory = new Set(execFile("git", ["ls-tree", "-r", "--name-only", "-z", ref], { encoding: "utf8" }).toString().split("\0").filter(Boolean));
  const existingTests = tests.filter((file) => inventory.has(file));
  if (existingTests.length === 0) return new Map();
  // Manifest data must come from the same revision as the importing tests,
  // never from current node_modules links or the working checkout.
  const manifests = [...inventory].filter((file) => file === "package.json" || file.endsWith("/package.json"));
  const contents = readBaseBlobs(ref, [...existingTests, ...manifests], execFile);
  return deriveCriticalOwnership({
    testFiles: existingTests,
    fsImpl: {
      existsSync: (file) => inventory.has(normalizeOwnershipPath(relative(cwd, file))),
      readFileSync: (file) => {
        const key = normalizeOwnershipPath(relative(cwd, file));
        const content = contents.get(key);
        if (content === undefined) throw new Error(`Base blob unavailable for ${key}`);
        return content;
      },
    },
  });
}
