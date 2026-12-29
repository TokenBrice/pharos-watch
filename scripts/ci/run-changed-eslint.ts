#!/usr/bin/env node

import { existsSync, globSync, readFileSync } from "node:fs";
import { matchesGlob, relative, resolve, sep } from "node:path";
import {
  DECLARATION_FILE_PATTERN,
  pairedRuntimeAssetForDeclaration,
  TYPED_LINT_IGNORES,
  TYPED_LINT_PATTERNS,
  TYPED_LINT_TEST_IGNORES,
} from "../lib/typed-lint-scope.mjs";
import { collectChangedFiles, collectGitPaths } from "../lib/changed-files.mts";
import { createExecutionUnit, createNpmScriptCommand, createSpawnCommand, runExecutionUnit, runSpawnCommand, type CommandImplementation, type SpawnCommand } from "../lib/command-runner.mts";
import { localBin } from "../lib/local-bin.mts";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

const MAX_TYPED_IMPORTERS = 100;
const LINTABLE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;
const PACKAGE_JSON = resolve(import.meta.dirname, "../../package.json");
// Non-test route modules under `src/app/**` can now be imported by colocated
// `src/app/**/use-*.{ts,tsx}` typed-lint hooks, so only test/mock trees remain
// architecture-enforced non-imported leaves here.
const TYPED_LINT_LEAF_ROOT_GLOBS = [] as const;

export function isTypedLintIgnored(file: string): boolean {
  return TYPED_LINT_IGNORES.some((glob) => matchesGlob(file, glob));
}

export function isLeafNonImportedTypedLintRoot(file: string): boolean {
  return TYPED_LINT_TEST_IGNORES.some((glob) => matchesGlob(file, glob))
    || TYPED_LINT_LEAF_ROOT_GLOBS.some((glob) => matchesGlob(file, glob));
}

function sourceImportToken(file: string): string | null {
  const base = file.slice(file.lastIndexOf("/") + 1);
  const stem = DECLARATION_FILE_PATTERN.test(file)
    ? base.slice(0, base.lastIndexOf(".d."))
    : base.endsWith(".json")
      ? base.slice(0, -".json".length)
      : base.replace(/\.[cm]?[jt]sx?$/, "");
  return !stem || stem === "index" ? null : stem;
}

interface SelectLintableFilesOptions {
  exists?: (file: string) => boolean;
}

interface RunChangedEslintOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  runCommand?: CommandImplementation<SpawnCommand>;
}

export function selectLintableFiles(
  changedFiles: readonly string[],
  { exists = existsSync }: SelectLintableFilesOptions = {},
): string[] {
  return changedFiles.filter((file) => LINTABLE_EXTENSION.test(file) && exists(file));
}

/** The quoted globs of package.json `lint:typed` (the nightly full run's own
 * arguments) are the one typed-lint scope; a missing or glob-less script fails
 * closed instead of selecting nothing. */
export function readTypedLintPatterns(packageJsonPath = PACKAGE_JSON): string[] {
  const { scripts } = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { scripts?: Record<string, string> };
  // Only glob-bearing quoted arguments are source patterns; a quoted option value
  // (for example a config filename) never counts as scope.
  const patterns = Array.from(scripts?.["lint:typed"]?.matchAll(/(["'])(.*?)\1/g) ?? [], (match) => match[2])
    .filter((pattern) => /[*?{[]/.test(pattern));
  if (patterns.length === 0) throw new Error(`No typed-lint globs in ${packageJsonPath} scripts["lint:typed"].`);
  return patterns;
}

/** Existing lintable files inside the typed-lint globs, excluding typed-lint
 * ignores (tests, mocks, generated, arbitrary-extension declarations). */
export function selectTypedLintFiles(
  changedFiles: readonly string[],
  { exists = existsSync, patterns = TYPED_LINT_PATTERNS }: SelectLintableFilesOptions & { patterns?: readonly string[] } = {},
): string[] {
  return selectLintableFiles(changedFiles, { exists }).filter(
    (file) => !isTypedLintIgnored(file) && patterns.some((pattern) => matchesGlob(file, pattern)),
  );
}

// The test graph erases type-only edges. Use the same resolver with TypeScript's
// lightweight scanner so a changed interface also selects its direct consumers.
// Only test/mock trees short-circuit before scanning; `src/app/**`,
// `src/components/**`, and `scripts/**` prefilter candidate typed-lint sources
// (including colocated `src/app/**/use-*` and `src/components/**/use-*` hooks)
// by filename stem so unimported edits avoid loading TypeScript or ESLint while
// genuine importers are never skipped.
// A broad fan-out falls back to the two separate nightly programs, never a
// truncated set of importers.
export async function selectTypedLintWithImporters(
  changedFiles: readonly string[],
  cwd = process.cwd(),
  maxImporters = MAX_TYPED_IMPORTERS,
): Promise<string[] | null> {
  const patterns = TYPED_LINT_PATTERNS;
  const exists = (file: string) => existsSync(resolve(cwd, file));
  const selected = new Set(selectTypedLintFiles(changedFiles, { exists, patterns }));
  const sources = new Set<string>();
  for (const file of selectLintableFiles(changedFiles, { exists })) {
    if (isLeafNonImportedTypedLintRoot(file)) continue;
    sources.add(file);
    // Arbitrary-extension stubs (e.g. foo.d.json.ts) supply inferred types for
    // importers of the paired runtime asset (foo.json); include that target so
    // editing a stub re-lints its typed-lint consumers.
    const pairedAsset = pairedRuntimeAssetForDeclaration(file);
    if (pairedAsset) sources.add(pairedAsset);
  }
  if (!sources.size) return [...selected];
  const tokens = [...sources].map(sourceImportToken);
  const canPrefilter = tokens.every((token): token is string => token !== null);
  const candidateFiles: Array<{ file: string; text: string }> = [];
  for (const path of globSync(patterns, { cwd, exclude: TYPED_LINT_IGNORES })) {
    const file = path.split(sep).join("/");
    if (selected.has(file)) continue;
    const text = readFileSync(resolve(cwd, file), "utf8");
    // Escaped specifiers (e.g. `st\u0061tus`, `st\atus`, or line continuations)
    // resolve in TypeScript without the literal stem, so always include files
    // containing backslashes.
    if (canPrefilter && !text.includes("\\") && !tokens.some((token) => text.includes(token))) {
      continue;
    }
    candidateFiles.push({ file, text });
  }
  if (!candidateFiles.length) return [...selected];
  const [{ default: ts }, { resolveModuleSpecifier }] = await Promise.all([
    import("typescript"), import("../lib/pr-import-graph.mts"),
  ]);
  let added = 0;
  for (const { file, text } of candidateFiles) {
    const imports = ts.preProcessFile(text, true, true).importedFiles;
    if (imports.some(({ fileName }) => {
      const target = resolveModuleSpecifier(fileName, file, { cwd });
      return target.kind === "file" && sources.has(target.file);
    })) {
      if (++added > maxImporters) return null;
      selected.add(file);
    }
  }
  return [...selected];
}

export async function runChangedEslint({
  argv = process.argv.slice(2),
  env = process.env,
  runCommand = runSpawnCommand,
}: RunChangedEslintOptions = {}): Promise<number> {
  const separator = argv.indexOf("--");
  const { values } = parseStrictCliArgs(separator < 0 ? argv : argv.slice(0, separator), {
    conflicts: [["file", "staged", "base"], ["file", "head"], ["staged", "head"]],
    options: {
      file: { type: "string", multiple: true },
      staged: { type: "boolean" },
      base: { type: "string" },
      head: { type: "string" },
      typed: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("Usage: npm run lint:changed -- [--file <path> ... | --staged | --base <ref> [--head <ref>]] [-- <eslint options>]\nWithout selection flags or PR range environment, lint the working tree (including staged and untracked files).\nnpm run lint:typed:changed (--typed) keeps the same selection, includes direct importers, narrows to the lint:typed globs and applies eslint.typed.config.mjs.");
    return 0;
  }
  const typed = values.typed === true;
  const label = typed ? "lint:typed:changed" : "lint:changed";
  const rest = separator < 0 ? [] : argv.slice(separator + 1);
  const explicitFiles = values.file as string[] | undefined;
  const base = typeof values.base === "string" ? values.base : env.PR_BASE_SHA || env.GITHUB_BASE_SHA;
  const head = typeof values.head === "string" ? values.head : env.PR_HEAD_SHA || env.GITHUB_HEAD_SHA;
  const selection = explicitFiles
    // Globs are repository-relative, so `./path` and absolute spellings must not slip past them.
    ? explicitFiles.map((file) => relative(process.cwd(), resolve(file)).split(sep).join("/"))
    : values.staged
      ? collectGitPaths({ kind: "staged", noRenames: true })
      : base || head
        ? collectChangedFiles({ base: base || "origin/main", head: head || "HEAD" })
        : collectGitPaths({ kind: "working", includeUntracked: true, noRenames: true });
  const changed = [...new Set(selection)];
  // A full npm script cannot forward arbitrary ESLint flags to both commands.
  const files = typed
    ? await selectTypedLintWithImporters(changed, process.cwd(), rest.length ? Infinity : MAX_TYPED_IMPORTERS)
    : selectLintableFiles(changed);
  const scope = explicitFiles ? "explicit selection" : values.staged ? "staged files" : base || head ? `${base || "origin/main"}...${head || "HEAD"}` : "working tree and untracked files";

  if (files?.length === 0) {
    console.log(`[${label}] No ${typed ? "typed-lint" : "lintable"} files selected from ${scope}.`);
    return 0;
  }

  console.log(files
    ? `[${label}] Checking ${files.length} file(s) from ${scope}.`
    : `[${label}] Broad importer impact from ${scope}. Running lint:typed.`);
  // Normalized root-level names may start with "-"; keep ESLint from reading them as options.
  const eslintPaths = (files ?? []).map((file) => (file.startsWith("-") ? `./${file}` : file));
  const command = files === null ? createNpmScriptCommand("lint:typed") : createSpawnCommand(localBin("eslint"), [
      // Typed verdicts depend on other files' types, so the content cache would
      // be unsound; the typed lane runs uncached like `lint:typed`.
      ...(typed
        ? ["--config", "eslint.typed.config.mjs", ...eslintPaths]
        : [...eslintPaths, "--cache", "--cache-strategy", "content", "--cache-location", ".cache/eslint/"]),
      "--max-warnings=0",
      // Changed-file runs pass paths explicitly, so ESLint warns when one is
      // covered by a globalIgnores entry (.claude/**, agents/**, caches). Those
      // are deliberately unlinted, and the warning would fail --max-warnings=0.
      "--no-warn-ignored",
      ...rest,
  ]);
  const result = await runExecutionUnit(createExecutionUnit([command]), {
    getCommandEnv: () => env as Record<string, string>,
    reporter: {},
    runCommandImpl: runCommand,
  });
  return result.status;
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runChangedEslint();
});
