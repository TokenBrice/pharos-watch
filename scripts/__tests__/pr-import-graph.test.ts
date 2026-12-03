import { matchesGlob, join, resolve, relative } from "node:path";
import { describe, expect, it, afterEach, vi } from "vitest";
import {
  buildPrImportGraph,
  collectExecutableTestCandidates,
  collectExecutableTestFiles,
  collectModuleSpecifiers,
  isStablecoinCatalogDataOnly,
  planPrTestSelection,
  resolveModuleSpecifier,
  selectDirectImporters,
  selectImportGraphTests,
} from "../lib/pr-import-graph.mts";
import { cachedGlobMatcher, compileGlobMatcher } from "../lib/glob-matcher.mts";
import { EXECUTABLE_TEST_PROJECTS } from "../lib/critical-ownership.mts";
import { VITEST_SETUP_FILES } from "../lib/vitest-setup-files.mts";
import { isNightlyTestFile } from "../lib/nightly-test-tier.mts";
import { compareCommitSelections, incomparableCommit, summarizeParityFailures } from "../ci/check-test-plan-parity";
import { withTempRepo } from "./helpers/test-state";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  PR_TEST_FILE_OVERHEAD_MS,
  PR_TEST_PLAN_MAX_SHARDS,
  createPrTestPlan,
  partitionTestFiles,
  partitionTestFilesByDuration,
  readPrTestPlan,
  readTestTimings,
  shardCountForFileCount,
  takeTestShard,
} from "../lib/pr-test-plan.mts";
import { collectGzipFixtureConsumers, selectPrTestFiles } from "../lib/pr-test-selection.mts";
import { resolveLocalPackageImport } from "../lib/package-imports.mts";
import { collectStagedFiles, parseChangedFileArgs } from "../lib/changed-files.mts";
import { collectSourceFiles, collectSourceFilesUnderRoots } from "../lib/source-files.mts";
import { assertFullGitHistory } from "../lib/git-history.mts";

const CWD = "/repo";

function fixtureFs(files: Record<string, string>) {
  const relativePath = (path: string): string => path.startsWith(`${CWD}/`) ? path.slice(CWD.length + 1) : path;
  return {
    existsSync: (path: string) => relativePath(path) in files,
    readFileSync: (path: string) => {
      const contents = files[relativePath(path)];
      if (contents === undefined) throw new Error(`fixture missing ${path}`);
      return contents;
    },
    statSync: (path: string) => ({ isFile: () => relativePath(path) in files }),
    readdirSync: (path: string) => {
      const directory = relativePath(path).replace(/\/$/, "");
      const prefix = directory ? `${directory}/` : "";
      const entries = new Map<string, boolean>();
      for (const file of Object.keys(files)) {
        if (!file.startsWith(prefix)) continue;
        const rest = file.slice(prefix.length);
        const slash = rest.indexOf("/");
        entries.set(slash < 0 ? rest : rest.slice(0, slash), slash >= 0);
      }
      return [...entries].map(([name, isDirectory]) => ({
        name,
        isDirectory: () => isDirectory,
        isFile: () => !isDirectory,
      }));
    },
  };
}

const testModule = (source: string, name: string, expression = "{}") =>
  `${source}\nit("${name}", () => ${expression});\n`;

/** Minimal checkout: package imports, an alias target, a re-export barrel and a JSON module. */
const BASE_FILES: Record<string, string> = {
  "vitest.config.ts": "export default {};\n",
  "scripts/test/ensure-fresh-stablecoin-artifacts.ts": "export {};\n",
  "scripts/test/prepare-latest-schema-sqlite-template.ts": "export {};\n",
  "worker/src/test-helpers/setup-shared-isolation.ts": "export {};\n",
  "src/test/setup.ts": "export {};\n",
  "package.json": JSON.stringify({ imports: { "#catalog": "./shared/lib/catalog.ts" } }),
  "node_modules/zod/package.json": "{}",
  "node_modules/@scope/pkg/package.json": "{}",
  "shared/lib/catalog.ts": "export const catalog = [];\n",
  "shared/lib/registry.ts": "import { catalog } from \"./catalog\";\nexport const registry = catalog;\n",
  "shared/lib/barrel.ts": "export { registry } from \"./registry\";\n",
  "shared/data/stablecoins/coins/usdc.json": "{\"id\":\"usdc\"}\n",
  "src/components/badge.tsx": "import { registry } from \"@shared/lib/registry\";\nexport const Badge = () => registry;\n",
  "scripts/__tests__/registry.test.ts": "import { registry } from \"@shared/lib/registry\";\nit(\"registry\", () => {});\n",
  "scripts/__tests__/barrel.test.ts": "import { registry } from \"@shared/lib/barrel\";\nit(\"barrel\", () => {});\n",
  "scripts/__tests__/component.test.ts": "import { Badge } from \"@/components/badge\";\nit(\"component\", () => {});\n",
  "scripts/__tests__/json.test.ts": "import usdc from \"@shared/data/stablecoins/coins/usdc.json\";\nit(\"json\", () => {});\n",
  "scripts/__tests__/types-only.test.ts": "import type { Registry } from \"@shared/lib/registry\";\nit(\"types\", () => {});\n",
  "scripts/__tests__/inline-type.test.ts": "import { type Registry } from \"@shared/lib/registry\";\nit(\"inline\", () => {});\n",
  "scripts/__tests__/mock-only.test.ts": "vi.mock(\"@/components/badge\");\nit(\"mock\", () => {});\n",
  "scripts/__tests__/dynamic.test.ts": "const module = await import(\"@/components/badge\");\nit(\"dynamic\", () => module);\n",
};

const TEST_FILES = Object.keys(BASE_FILES).filter((file) => /\.test\.ts$/.test(file)).sort();

const testFilesOf = (files: Record<string, string>) => Object.keys(files).filter((file) => /\.test\.ts$/.test(file)).sort();

function build(files: Record<string, string> = BASE_FILES, testFiles = TEST_FILES) {
  return buildPrImportGraph({ cwd: CWD, fs: fixtureFs(files), testFiles });
}

const buildFixtureGraph = (files: Record<string, string>) => build(files, testFilesOf(files));

describe("static import-graph PR test selection", () => {
  it("selects every test whose transitive closure reaches a changed module", () => {
    const graph = build();
    expect(selectImportGraphTests(graph, ["shared/lib/catalog.ts"])).toEqual([
      "scripts/__tests__/barrel.test.ts",
      "scripts/__tests__/component.test.ts",
      "scripts/__tests__/dynamic.test.ts",
      "scripts/__tests__/registry.test.ts",
    ]);
    expect(selectImportGraphTests(graph, ["shared/lib/registry.ts"])).toEqual([
      "scripts/__tests__/barrel.test.ts",
      "scripts/__tests__/component.test.ts",
      "scripts/__tests__/dynamic.test.ts",
      "scripts/__tests__/registry.test.ts",
    ]);
    expect(selectImportGraphTests(graph, ["shared/lib/barrel.ts"])).toEqual(["scripts/__tests__/barrel.test.ts"]);
  });

  it("selects a changed test file itself and a direct dynamic import", () => {
    const graph = build();
    expect(selectImportGraphTests(graph, ["scripts/__tests__/registry.test.ts"])).toEqual(["scripts/__tests__/registry.test.ts"]);
    expect(selectImportGraphTests(graph, ["src/components/badge.tsx"])).toContain("scripts/__tests__/dynamic.test.ts");
  });

  it("keeps declaration, dynamic and re-export forms distinct when reading a module", () => {
    const cases: readonly [string, string[]][] = [
      ['import { a } from "./a";', ["./a"]],
      ['import type { a } from "./a";', []],
      ['import { type a } from "./a";', []],
      ['import { type a, b } from "./a";', ["./a"]],
      ['export { a } from "./a";', ["./a"]],
      ['export type { a } from "./a";', []],
      ['export { type a } from "./a";', []],
      ['export * from "./a";', ["./a"]],
      ['export * as ns from "./a";', ["./a"]],
      ['import "./side-effect";', ["./side-effect"]],
      ['const module = await import("./dynamic");', ["./dynamic"]],
      ['vi.mock("./mocked");', []],
      ['// import x from "./commented";', []],
      ['const text = "import x from \\"./string\\"";', []],
    ];
    for (const [source, expected] of cases) expect(collectModuleSpecifiers(source).specifiers).toEqual(expected);
  });

  it("resolves runtime aliases, package imports, re-exports, JSON and index files", () => {
    const fs = fixtureFs({
      ...BASE_FILES,
      "scripts/lib/index.ts": "export {};\n",
      "scripts/lib/helper.mjs": "export const helper = 1;\n",
      "node_modules/next/dist/compiled/server-only/empty.js": "",
    });
    const options = { cwd: CWD, fs };
    expect(resolveModuleSpecifier("server-only", "src/lib/homepage-static-snapshot.ts", options))
      .toEqual({ kind: "file", file: "node_modules/next/dist/compiled/server-only/empty.js" });
    expect(resolveModuleSpecifier("@/components/badge.tsx", "scripts/x.test.ts", options)).toEqual({ kind: "file", file: "src/components/badge.tsx" });
    expect(resolveModuleSpecifier("@shared/lib/registry", "scripts/x.test.ts", options)).toEqual({ kind: "file", file: "shared/lib/registry.ts" });
    expect(resolveModuleSpecifier("./helper.mjs", "scripts/lib/runner.ts", options)).toEqual({ kind: "file", file: "scripts/lib/helper.mjs" });
    expect(resolveModuleSpecifier("#catalog", "scripts/x.test.ts", options)).toEqual({ kind: "file", file: "shared/lib/catalog.ts" });
    expect(resolveModuleSpecifier("../lib", "scripts/__tests__/x.test.ts", options)).toEqual({ kind: "file", file: "scripts/lib/index.ts" });
    expect(resolveModuleSpecifier("zod", "scripts/x.test.ts", options)).toEqual({ kind: "external" });
    expect(resolveModuleSpecifier("@scope/pkg/subpath", "scripts/x.test.ts", options)).toEqual({ kind: "external" });
    expect(resolveModuleSpecifier("node:fs", "scripts/x.test.ts", options)).toEqual({ kind: "external" });
    expect(resolveModuleSpecifier("./missing", "scripts/x.test.ts", options)).toMatchObject({ kind: "unresolved" });
    expect(resolveModuleSpecifier("#unknown", "scripts/x.test.ts", options)).toMatchObject({ kind: "unresolved" });
    expect(resolveModuleSpecifier("../../../outside", "scripts/x.test.ts", options)).toMatchObject({ kind: "unresolved" });
    // A new alias or a package that is not installed is not silently external:
    // it falls back to Vitest instead of dropping the edge.
    expect(resolveModuleSpecifier("@scope/unconfigured", "scripts/x.test.ts", options)).toMatchObject({ kind: "unresolved" });
    expect(resolveModuleSpecifier("not-installed-package", "scripts/x.test.ts", options)).toMatchObject({ kind: "unresolved" });
  });

  it("selects whole-universe reruns for toolchain inputs and planner sources", () => {
    const graph = build();
    for (const changed of [
      "package.json", "worker/package.json", "tsconfig.json", "vitest.config.ts", "src/test/setup.ts", "scripts/test/helper.ts",
      "scripts/lib/pr-import-graph.mts", "scripts/lib/pr-test-selection.mts", "scripts/lib/pr-test-plan.mts",
      "scripts/maintenance/run-pr-tests.ts", "scripts/lib/critical-ownership.mts", "scripts/lib/critical-test-files.mts",
      "scripts/lib/doc-ownership-registry.mts", "docs/doc-ownership.json", "scripts/lib/glob-matcher.mts",
      "scripts/lib/nightly-test-tier.mts",
      ...VITEST_SETUP_FILES,
    ]) {
      expect(planPrTestSelection([changed], { graph }), changed).toEqual({ files: TEST_FILES, mode: "closure" });
    }
  });

  it("compiles the executable-test globs once with the same semantics as path.matchesGlob", () => {
    const files = [
      "src/a.test.ts", "src/a.test.tsx", "src/a.spec.mts", "src/nested/a.test.js",
      "worker/src/a.test.ts", "worker/src/nested/a.spec.mts",
      "scripts/a.test.ts", "shared/lib/a.spec.tsx", "functions/a.test.ts",
      "src/a.ts", "worker/src/a.ts", "scripts/a.mts", "src/__tests__/a.test.ts",
    ];
    for (const project of EXECUTABLE_TEST_PROJECTS) {
      for (const pattern of [...project.include, ...project.exclude]) {
        const matcher = compileGlobMatcher(pattern);
        for (const file of files) expect(matcher(file), `${pattern} vs ${file}`).toBe(matchesGlob(file, pattern));
        // Selection asks these patterns about every candidate and every selected
        // file; a fresh minimatch parse per call is what made that quadratic.
        expect(cachedGlobMatcher(pattern)).toBe(cachedGlobMatcher(pattern));
        for (const file of files) expect(cachedGlobMatcher(pattern)(file), `${pattern} vs ${file}`).toBe(matchesGlob(file, pattern));
      }
    }
  });

  it("delegates glob syntax the compiler does not model to path.matchesGlob instead of escaping it", () => {
    const cases: readonly [string, readonly string[], readonly string[]][] = [
      ["src/**/+(a|b).test.ts", ["src/a.test.ts", "src/aa.test.ts"], ["src/c.test.ts"]],
      ["src/**/@(a|b).test.ts", ["src/a.test.ts", "src/b.test.ts"], ["src/c.test.ts"]],
      ["src/**/!(a).test.ts", ["src/b.test.ts"], ["src/a.test.ts"]],
      ["src/**/*(a).test.ts", ["src/a.test.ts", "src/aa.test.ts"], ["src/c.test.ts"]],
      ["src/**/[!a].test.ts", ["src/b.test.ts"], ["src/a.test.ts"]],
      ["src/**/{a,{b,c}}.test.ts", ["src/a.test.ts", "src/b.test.ts"], ["src/d.test.ts"]],
    ];
    for (const [pattern, matching, rejected] of cases) {
      const matcher = compileGlobMatcher(pattern);
      for (const file of matching) expect(matcher(file), `${pattern} vs ${file}`).toBe(true);
      for (const file of rejected) expect(matcher(file), `${pattern} vs ${file}`).toBe(false);
      for (const file of [...matching, ...rejected]) expect(matcher(file), `${pattern} vs ${file}`).toBe(matchesGlob(file, pattern));
    }
  });

  it("partitions the real candidate universe exactly like path.matchesGlob", () => {
    const candidates = collectExecutableTestCandidates();
    const universe = new Set(collectExecutableTestFiles());
    const patterns = [...new Set(EXECUTABLE_TEST_PROJECTS.flatMap((project) => [...project.include, ...project.exclude]))];
    expect(candidates.length).toBeGreaterThan(1000);
    // Glob patterns select exactly the `matchesGlob` set over every real candidate.
    for (const pattern of patterns.filter((value) => /[*?[{]/.test(value))) {
      const matcher = compileGlobMatcher(pattern);
      expect(candidates.filter((file) => matcher(file)), pattern).toEqual(candidates.filter((file) => matchesGlob(file, pattern)));
    }
    // Literal entries (the isolated/threaded/shared file lists) stay in the
    // universe and match nothing else, without 250 full-universe passes.
    // Nightly-tier files run in the execution projects but sit outside the
    // planner universe, so a literal may name one.
    for (const pattern of patterns.filter((value) => !/[*?[{]/.test(value))) {
      expect(universe.has(pattern) || (isNightlyTestFile(pattern) && candidates.includes(pattern)), pattern).toBe(true);
      const matcher = compileGlobMatcher(pattern);
      for (const file of [pattern, pattern.replace(/\.(test|spec)\./, ".$1-x."), `${pattern}.bak`, `nested/${pattern}`]) {
        expect(matcher(file), `${pattern} vs ${file}`).toBe(matchesGlob(file, pattern));
      }
    }
  });

  it("keeps nightly-tier files in the execution projects but out of the planner universe", () => {
    withTempRepo("pharos-nightly-universe", {
      "src/__tests__/owner.test.ts": "it(\"owner\", () => {});\n",
      "src/__tests__/sweep.nightly.test.ts": "it(\"sweep\", () => {});\n",
      "scripts/__tests__/guard.nightly.test.ts": "it(\"guard\", () => {});\n",
    }, (cwd) => {
      // `npm test`/nightly enumerate the candidate set, so the files still run there.
      expect(collectExecutableTestCandidates(cwd)).toEqual([
        "scripts/__tests__/guard.nightly.test.ts",
        "src/__tests__/owner.test.ts",
        "src/__tests__/sweep.nightly.test.ts",
      ]);
      expect(collectExecutableTestFiles(cwd)).toEqual(["src/__tests__/owner.test.ts"]);
    });
  });

  it("selects every file matched by a template-literal dynamic import", () => {
    const files = {
      ...BASE_FILES,
      "shared/lib/stablecoins/client-detail.ts": "export const load = async (id: string) => import(`../../data/stablecoins/coins.client.detail/${id}.generated.json`);\n",
      "shared/data/stablecoins/coins.client.detail/usdc.generated.json": "{\"id\":\"usdc\"}\n",
      "shared/data/stablecoins/coins.client.detail/usdt.generated.json": "{\"id\":\"usdt\"}\n",
      "scripts/__tests__/client-detail.test.ts": testModule('import { load } from "@shared/lib/stablecoins/client-detail";', "detail", "load"),
    };
    const graph = buildFixtureGraph(files);
    for (const changed of [
      "shared/data/stablecoins/coins.client.detail/usdc.generated.json",
      "shared/data/stablecoins/coins.client.detail/usdt.generated.json",
    ]) {
      expect(selectImportGraphTests(graph, [changed])).toEqual(["scripts/__tests__/client-detail.test.ts"]);
    }
  });

  it("selects every file matched by import.meta.glob", () => {
    const files = {
      ...BASE_FILES,
      "scripts/lib/globbed.ts": "export const modules = import.meta.glob(\"../fixtures/*.json\");\n",
      "scripts/fixtures/a.json": "{\"id\":\"a\"}\n",
      "scripts/fixtures/b.json": "{\"id\":\"b\"}\n",
      "scripts/fixtures/ignored.txt": "not a match\n",
      "scripts/__tests__/globbed.test.ts": testModule('import { modules } from "../lib/globbed";', "glob", "modules"),
    };
    const graph = buildFixtureGraph(files);
    expect(selectImportGraphTests(graph, ["scripts/fixtures/a.json"])).toEqual(["scripts/__tests__/globbed.test.ts"]);
    expect(selectImportGraphTests(graph, ["scripts/fixtures/ignored.txt"])).toEqual([]);
  });

  it("falls back when a template or glob pattern has no usable static directory prefix", () => {
    const files = {
      ...BASE_FILES,
      "src/lib/dynamic.ts": "export const load = async (name: string) => import(`${name}.json`);\n",
      "src/lib/glob-any.ts": "export const modules = import.meta.glob(\"**/*.json\");\n",
      "scripts/__tests__/dynamic.test.ts": testModule('import { load } from "@/lib/dynamic";', "dynamic", "load"),
      "scripts/__tests__/glob-any.test.ts": testModule('import { modules } from "@/lib/glob-any";', "glob", "modules"),
    };
    const graph = buildFixtureGraph(files);
    expect(graph.unresolved.join("\n")).toContain("without a static directory prefix");
    const selection = planPrTestSelection(["shared/lib/registry.ts"], { graph });
    expect(selection.files).toEqual([]);
    expect(selection.fallback).toContain("unresolved local specifier");
  });

  it("marks a file with an unterminated literal unresolved instead of dropping later imports", () => {
    const cases: readonly [string, string, string][] = [
      ["template", "scripts/__tests__/unterminated-template.test.ts", "const value = `open\nimport { registry } from \"@shared/lib/registry\";\n"],
      ["string", "scripts/__tests__/unterminated-string.test.ts", "const value = \"open"],
      ["regex", "scripts/__tests__/unterminated-regex.test.ts", "const value = /open"],
    ];
    for (const [kind, testFile, source] of cases) {
      const files = { ...BASE_FILES, [testFile]: source };
      const testFiles = testFilesOf(files);
      const graph = buildPrImportGraph({ cwd: CWD, fs: fixtureFs(files), testFiles });
      expect(graph.unresolved.join("\n"), kind).toContain(`unterminated ${kind === "regex" ? "regular expression" : kind === "string" ? "string literal" : "template literal"}`);
      expect(planPrTestSelection(["shared/lib/registry.ts"], { graph }).fallback, kind).toContain("unresolved local specifier");
    }
  });

  it("does not treat nested templates or expression regexes as unterminated", () => {
    const files = {
      ...BASE_FILES,
      "scripts/__tests__/nested.test.ts": "const a = `'${value.replace(/'/g, \"''\")}'`;\nconst b = `${sqlString(`x}`)}`;\n",
    };
    const graph = buildFixtureGraph(files);
    expect(graph.unresolved).toEqual([]);
  });

  it("reports selection parity, skips data-only routing and rejects a vacuous Vite result", () => {
    expect(compareCommitSelections("data-only", ["scripts/a.test.ts"], ["scripts/b.test.ts"])).toMatchObject({
      skipped: "data-only", missing: [], vacuous: false, comparable: false, unproven: false,
    });
    expect(compareCommitSelections("closure", ["scripts/a.test.ts"], [])).toMatchObject({ vacuous: true, missing: [], comparable: true });
    expect(compareCommitSelections("closure", ["scripts/a.test.ts"], ["scripts/b.test.ts"])).toMatchObject({
      missing: ["scripts/b.test.ts"], vacuous: false, comparable: true,
    });
    expect(compareCommitSelections("closure", [], [])).toMatchObject({ vacuous: false, comparable: false, unproven: false });
  });

  it("fails a parity run that compares nothing or drops a changed executable test", () => {
    const result = (commit: string, comparison: ReturnType<typeof compareCommitSelections>) => ({
      commit, parent: `${commit}^`, changed: 1, ...comparison,
    });
    const compared = result("a".repeat(40), compareCommitSelections("closure", ["scripts/a.test.ts"], ["scripts/a.test.ts"]));
    expect(summarizeParityFailures([compared])).toEqual([]);
    // A changed executable test that neither side selects is missing evidence.
    const unproven = result("b".repeat(40), compareCommitSelections("closure", [], [], 1));
    expect(unproven.unproven).toBe(true);
    expect(summarizeParityFailures([compared, unproven]).join("\n")).toContain("changed executable test(s) selected nothing");
    // Empty comparisons and data-only skips prove nothing, however many run.
    const empty = result("c".repeat(40), compareCommitSelections("closure", [], []));
    const dataOnly = result("d".repeat(40), compareCommitSelections("data-only", ["scripts/a.test.ts"], []));
    expect(summarizeParityFailures([empty, dataOnly]).join("\n")).toContain("compared no non-vacuous selection across 2 commit(s)");
    // A single real comparison keeps an otherwise empty window valid.
    expect(summarizeParityFailures([empty, dataOnly, compared])).toEqual([]);
  });

  it("reports a commit the current planner cannot plan as not comparable", () => {
    const compared = {
      commit: "a".repeat(40), parent: `${"a".repeat(40)}^`, changed: 1,
      ...compareCommitSelections("closure", ["scripts/a.test.ts"], ["scripts/a.test.ts"]),
    };
    const fellBack = incomparableCommit("c".repeat(40), `${"c".repeat(40)}^`, 2, "closure", "2 unresolved local specifier(s): a; b");
    expect(fellBack).toMatchObject({
      fallback: "2 unresolved local specifier(s): a; b", comparable: false, missing: [], vacuous: false, unproven: false,
    });
    // A fallback commit is missing evidence, never a parity pass: it does not
    // fail a run that compared something, and it cannot carry a run alone.
    expect(summarizeParityFailures([compared, fellBack])).toEqual([]);
    expect(summarizeParityFailures([fellBack]).join("\n")).toContain("compared no non-vacuous selection across 1 commit(s)");
  });

  it("routes stablecoin catalog data to direct catalog/registry owners instead of the closure", () => {
    const graph = build();
    expect(isStablecoinCatalogDataOnly(["shared/data/stablecoins/coins/usdc.json"])).toBe(true);
    expect(planPrTestSelection(["shared/data/stablecoins/coins/usdc.json"], { graph })).toEqual({
      files: ["scripts/__tests__/json.test.ts"],
      mode: "data-only",
    });
    expect(selectDirectImporters(graph, ["shared/data/stablecoins/coins/usdc.json"])).toEqual(["scripts/__tests__/json.test.ts"]);
    // Code and other data families keep the full closure.
    expect(isStablecoinCatalogDataOnly(["shared/data/stablecoins/coins/usdc.json", "shared/lib/registry.ts"])).toBe(false);
    expect(isStablecoinCatalogDataOnly(["shared/data/safety-score-v9/policy.json"])).toBe(false);
    expect(planPrTestSelection(["shared/lib/registry.ts"], { graph }).mode).toBe("closure");
    expect(planPrTestSelection(["shared/lib/registry.ts"], { graph }).files).toEqual([
      "scripts/__tests__/barrel.test.ts",
      "scripts/__tests__/component.test.ts",
      "scripts/__tests__/dynamic.test.ts",
      "scripts/__tests__/registry.test.ts",
    ]);
  });

  it("directly imports changed catalog data and the catalog entry modules only, not their closure", () => {
    const files = {
      ...BASE_FILES,
      "shared/data/stablecoins/coins/usdc.json": "{\"id\":\"usdc\"}\n",
      "shared/lib/stablecoins/registry.ts": "export const registry = [];\n",
      "shared/lib/stablecoins/full-catalog.ts": "export default [];\n",
      "scripts/lib/stablecoin-catalog-sources.ts": "export const sources = [];\n",
      "scripts/__tests__/catalog-entry.test.ts": testModule('import { registry } from "@shared/lib/stablecoins/registry";', "entry"),
      "scripts/__tests__/stablecoins-deep.test.ts": testModule('import { entry } from "@/components/entry";', "deep"),
      "src/components/entry.ts": "import { registry } from \"@shared/lib/stablecoins/registry\";\nexport const entry = registry;\n",
    };
    const graph = buildFixtureGraph(files);
    expect(planPrTestSelection(["shared/data/stablecoins/coins/usdc.json"], { graph })).toEqual({
      files: ["scripts/__tests__/catalog-entry.test.ts", "scripts/__tests__/json.test.ts"],
      mode: "data-only",
    });
  });

  it("routes catalog data through one wrapper module and stops at two hops", () => {
    const files = {
      ...BASE_FILES,
      "shared/data/stablecoins/frozen-snapshots.json": "{\"snapshots\":[]}\n",
      "shared/lib/frozen-snapshots.ts": "import snapshots from \"@shared/data/stablecoins/frozen-snapshots.json\";\nexport const load = () => snapshots;\n",
      "shared/lib/frozen-snapshots-wrapper.ts": "import { load } from \"./frozen-snapshots\";\nexport const value = load;\n",
      "shared/lib/frozen-snapshots-deep.ts": "import { value } from \"./frozen-snapshots-wrapper\";\nexport const deep = value;\n",
      "scripts/__tests__/frozen-snapshots.test.ts": testModule('import { load } from "@shared/lib/frozen-snapshots";', "wrapper", "load"),
      "scripts/__tests__/frozen-snapshots-deep.test.ts": testModule('import { deep } from "@shared/lib/frozen-snapshots-deep";', "deep", "deep"),
    };
    const graph = buildFixtureGraph(files);
    expect(planPrTestSelection(["shared/data/stablecoins/frozen-snapshots.json"], { graph })).toEqual({
      files: ["scripts/__tests__/frozen-snapshots.test.ts"],
      mode: "data-only",
    });
  });

  it("reports a fallback when a reachable local specifier cannot be resolved", () => {
    const files = {
      ...BASE_FILES,
      "scripts/__tests__/broken.test.ts": testModule('import missing from "@/components/missing";', "broken"),
    };
    const graph = buildFixtureGraph(files);
    expect(graph.unresolved).toHaveLength(1);
    const selection = planPrTestSelection(["shared/lib/registry.ts"], { graph });
    expect(selection.files).toEqual([]);
    expect(selection.fallback).toContain("unresolved local specifier");
    expect(selection.fallback).toContain("@/components/missing");
  });
});

const temporary: string[] = [];
function savePlan(value: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), "pharos-plan-test-"));
  temporary.push(directory);
  const path = join(directory, "plan.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}
function saveTimings(value: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), "pharos-timings-test-"));
  temporary.push(directory);
  const path = join(directory, "timings.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}
const DAY_MS = 24 * 60 * 60 * 1000;

describe("PR test plans", () => {
  afterEach(() => { for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true }); });

  it("partitions every selected file exactly once, independent of input order", () => {
    const files = Array.from({ length: 1203 }, (_, index) => `src/file-${index}.test.ts`);
    for (const count of [4, 8]) {
      const shards = partitionTestFiles([...files, files[0]], count);
      expect(shards).toHaveLength(count);
      expect(shards.flat()).toHaveLength(files.length);
      expect(new Set(shards.flat()).size).toBe(files.length);
      expect(shards.flat().sort()).toEqual([...files].sort());
      expect(shards).toEqual(partitionTestFiles([...files].reverse(), count));
      const sizes = shards.map((shard) => shard.length);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    }
  });

  it("distributes sorted unique paths round-robin and preserves the input", () => {
    const files = ["src/d.test.ts", "src/b.test.ts", "src/a.test.ts", "src/c.test.ts", "src/a.test.ts"];
    expect(partitionTestFiles(files, 3)).toEqual([
      ["src/a.test.ts", "src/d.test.ts"], ["src/b.test.ts"], ["src/c.test.ts"],
    ]);
    expect(files).toEqual(["src/d.test.ts", "src/b.test.ts", "src/a.test.ts", "src/c.test.ts", "src/a.test.ts"]);
    expect(partitionTestFiles([], 4)).toEqual([[], [], [], []]);
    expect(partitionTestFiles(["src/a.test.ts"], 4)).toEqual([["src/a.test.ts"], [], [], []]);
  });

  it("scales one shard per 60 files from one up to the ten-shard cap", () => {
    const files = Array.from({ length: 1300 }, (_, index) => `src/file-${index}.test.ts`);
    expect(shardCountForFileCount(0)).toBe(1);
    for (const [count, expected] of [
      [1, 1], [60, 1], [61, 2], [120, 2], [121, 3], [300, 5], [390, 7], [600, PR_TEST_PLAN_MAX_SHARDS], [1300, PR_TEST_PLAN_MAX_SHARDS],
    ] as const) {
      expect(shardCountForFileCount(count)).toBe(expected);
      expect(createPrTestPlan("base", files.slice(0, count)).shardCount).toBe(expected);
    }
    const plan = createPrTestPlan("base", files.slice(0, 401));
    expect(plan.shardCount).toBe(7);
    expect(plan.partitionMode).toBe("round-robin");
    expect(readPrTestPlan(savePlan(plan))).toEqual(plan);
  });

  it("partitions by measured duration with per-file overhead and offloads the longest file", () => {
    const files = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts", "src/e.test.ts"];
    const durations = new Map([
      ["src/a.test.ts", 10_000],
      ["src/b.test.ts", 1_000],
      ["src/c.test.ts", 1_000],
      ["src/d.test.ts", 1_000],
      ["src/e.test.ts", 1_000],
    ]);
    const shards = partitionTestFilesByDuration(files, 2, durations);
    expect(shards).toEqual([
      ["src/a.test.ts"],
      ["src/b.test.ts", "src/c.test.ts", "src/d.test.ts", "src/e.test.ts"],
    ]);
    expect(partitionTestFilesByDuration([...files].reverse(), 2, durations)).toEqual(shards);
    expect(shards.flat().sort()).toEqual(files);
    const load = (shard: readonly string[]) => shard.reduce((sum, file) => sum + (durations.get(file) ?? 0) + PR_TEST_FILE_OVERHEAD_MS, 0);
    expect(Math.max(...shards.map(load)) - Math.min(...shards.map(load))).toBe(1_500);
    // Unknown files inherit the median measurement instead of weight zero.
    const medianWeighted = partitionTestFilesByDuration(["src/a.test.ts", "src/unknown.test.ts"], 2, durations);
    expect(medianWeighted).toEqual([["src/a.test.ts"], ["src/unknown.test.ts"]]);
    expect(partitionTestFilesByDuration([], 3, durations)).toEqual([[], [], []]);
  });

  it("records the duration partition and timing generation in the plan", () => {
    const files = Array.from({ length: 130 }, (_, index) => `src/file-${index}.test.ts`);
    const timings = { generatedAt: "2026-11-01T00:00:00.000Z", files: Object.fromEntries(files.map((file) => [file, 2_000])) };
    const plan = createPrTestPlan("base", files, { timings });
    expect(plan.shardCount).toBe(3);
    expect(plan.partitionMode).toBe("duration");
    expect(plan.timingsGeneratedAt).toBe(timings.generatedAt);
    expect(readPrTestPlan(savePlan(plan))).toEqual(plan);
    const sizes = plan.shards.map((shard) => shard.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  });

  it("prefers measured wall cost over assertion time and adds no overhead to it", () => {
    const files = Array.from({ length: 61 }, (_, index) => `src/file-${String(index).padStart(2, "0")}.test.ts`);
    // Assertion time says file-00 is the outlier; wall time (import included) says file-60.
    const timings = {
      generatedAt: "2026-11-01T00:00:00.000Z",
      files: Object.fromEntries(files.map((file, index) => [file, index === 0 ? 200_000 : 100])),
      wallFiles: Object.fromEntries(files.map((file, index) => [file, index === 60 ? 200_000 : 1_000])),
    };
    const plan = createPrTestPlan("base", files, { timings });
    expect(plan).toMatchObject({ shardCount: 2, partitionMode: "duration" });
    expect(plan.shards).toContainEqual(["src/file-60.test.ts"]);
    expect(partitionTestFilesByDuration(files, 2, new Map(Object.entries(timings.wallFiles)), 0))
      .toEqual(plan.shards);
    // An empty wall table falls back to assertion durations.
    expect(createPrTestPlan("base", files, { timings: { ...timings, wallFiles: {} } }).shards)
      .toContainEqual(["src/file-00.test.ts"]);
  });

  it("fails closed on missing, malformed, duplicate, count-mismatched and unsafe plans", () => {
    const plan = createPrTestPlan("base", ["src/a.test.ts", "src/b.test.ts"]);
    expect(plan).toMatchObject({ fileCount: 2, shardCount: 1, partitionMode: "round-robin" });
    expect(() => readPrTestPlan("/not-a-real-pr-plan.json")).toThrow();
    for (const mutation of [
      { ...plan, version: 2 },
      { ...plan, base: "" },
      { ...plan, fileCount: 3 },
      { ...plan, shardCount: 2, shards: [["src/a.test.ts"], ["src/b.test.ts"]] },
      { ...plan, shardCount: 1, shards: [["src/a.test.ts"], ["src/a.test.ts"]] },
      { ...plan, shardCount: 1, shards: [["../src/a.test.ts", "src/b.test.ts"]] },
      { ...plan, shardCount: 1, shards: [["--flag.test.ts", "src/b.test.ts"]] },
      { ...plan, shardCount: 1, shards: [["src/source.ts", "src/b.test.ts"]] },
      { ...plan, partitionMode: "duration" },
    ]) expect(() => readPrTestPlan(savePlan(mutation))).toThrow();
  });

  it("accepts timing evidence only when it is recent, versioned and non-empty", () => {
    const now = Date.parse("2026-11-02T12:00:00.000Z");
    const timings = { version: 1, generatedAt: "2026-11-01T12:00:00.000Z", files: { "src/a.test.ts": 1_500 } };
    expect(readTestTimings(saveTimings(timings), { now })).toEqual({ ok: true, timings: { generatedAt: timings.generatedAt, files: timings.files } });
    const wallFiles = { "src/a.test.ts": 4_000 };
    expect(readTestTimings(saveTimings({ ...timings, wallFiles }), { now }))
      .toEqual({ ok: true, timings: { generatedAt: timings.generatedAt, files: timings.files, wallFiles } });
    expect(readTestTimings(saveTimings({ ...timings, generatedAt: new Date(now - 7 * DAY_MS).toISOString() }), { now }).ok).toBe(true);
    expect(readTestTimings(saveTimings({ ...timings, generatedAt: new Date(now - 7 * DAY_MS - 1).toISOString() }), { now }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("older than 7 days") });
    expect(readTestTimings(saveTimings({ ...timings, generatedAt: new Date(now + DAY_MS).toISOString() }), { now }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("future") });
    for (const invalid of [
      "{not json",
      { ...timings, version: 2 },
      { ...timings, files: {} },
      { ...timings, files: { "src/a.test.ts": -1 } },
      { ...timings, wallFiles: { "src/a.test.ts": -1 } },
      { ...timings, generatedAt: "yesterday" },
    ]) expect(readTestTimings(saveTimings(invalid), { now }).ok).toBe(false);
    expect(readTestTimings("/not-a-real-timings.json", { now }).ok).toBe(false);
  });

  it("validates shard coordinates and removes both supported spellings", () => {
    expect(takeTestShard(["--shard=2/8", "--coverage"])).toEqual({ args: ["--coverage"], shard: { shard: 2, shardCount: 8 } });
    expect(takeTestShard(["--shard", "1/4"])).toEqual({ args: [], shard: { shard: 1, shardCount: 4 } });
    for (const arg of ["0/8", "9/8", "1/0", "bad", "1.5/4"]) expect(() => takeTestShard([`--shard=${arg}`])).toThrow();
    expect(() => takeTestShard(["--shard=1/4", "--shard=2/4"])).toThrow("Duplicate");
    for (const count of [0, -1, 1.5, NaN, Infinity]) expect(() => partitionTestFiles([], count)).toThrow();
    for (const count of [0, -1, 1.5, NaN, Infinity]) expect(() => partitionTestFilesByDuration([], count, new Map())).toThrow();
  });
});

const docRatchet = "scripts/__tests__/doc-ownership-registry.test.ts";
const router = "scripts/__tests__/pharos-change-contract.test.ts";
const manifest = "scripts/__tests__/generate-safety-score-v9-evaluation-build-manifest.test.ts";
const isolate = "scripts/__tests__/isolate-local-state-registry.test.ts";

describe("declared non-import-graph PR test ownership", () => {
  it.each([
    ["docs/report-cards.md", [docRatchet, router]],
    ["docs/worker-infrastructure.md", [docRatchet, router]],
    ["docs/status-dashboard.md", [docRatchet, router]],
    ["docs/doc-ownership.json", [docRatchet, router]],
    ["AGENTS.md", [router]],
    ["CLAUDE.md", [router]],
    ["src/AGENTS.md", [router]],
    ["worker/AGENTS.md", [router]],
    ["scripts/AGENTS.md", [router]],
    ["shared/lib/safety-score-v9/mint-posture.ts", [manifest]],
    ["shared/types/reserve-input.ts", [manifest]],
    ["shared/lib/supply.ts", [manifest, isolate]],
    ["scripts/lib/safety-score-v9-evaluation-inputs.mts", [manifest]],
    ["worker/src/lib/dex-liquidity/quote-v2.ts", [isolate]],
    ["shared/lib/isolate-local-state-registry.ts", [isolate]],
    ["functions/new-runtime.tsx", [isolate]],
    ["worker/src/lib/safety-score-v9/capture.ts", ["worker/src/lib/__tests__/safety-score-v9-capture.test.ts"]],
    ["shared/types/safety-score-v9-capture-control.ts", ["worker/src/lib/__tests__/safety-score-capture-archive.test.ts"]],
    ["shared/types/safety-score-capture-archive.ts", ["worker/src/lib/__tests__/safety-score-capture-archive.test.ts"]],
    ["scripts/lib/mechanism-measurement/shock-schema.ts", [manifest]],
    ["shared/data/safety-score-v9/mechanism-measurements/usdt.summary.json", [manifest]],
  ] as const)("selects declared invariant owners for %s without import-graph edges", (source, expected) => {
    const selected = selectPrTestFiles([], [], [source], new Map());
    expect(selected).toEqual(expect.arrayContaining([...expected]));
    const plan = createPrTestPlan("frozen-base", selected);
    expect(plan.shards.flat().sort()).toEqual(selected);
    expect(new Set(plan.shards.flat()).size).toBe(selected.length);
  });

  it.each([
    ["scripts/__tests__/fixtures/safety-score-map-census-2026-10-08.json.gz", [
      "scripts/__tests__/build-safety-score-map-composition.test.ts",
    ]],
    ["shared/lib/depeg-resolver/__tests__/fixtures/duration-golden.json.gz", [
      "shared/lib/depeg-resolver/__tests__/duration-golden.test.ts",
    ]],
    ["shared/lib/__tests__/fixtures/curve-expanded-post-a19.json.gz", [
      "shared/lib/__tests__/dex-execution-contracts.test.ts",
      "worker/src/lib/__tests__/curve-onchain.test.ts",
    ]],
    ["shared/lib/__tests__/fixtures/harbor-chains-2026-10-12.json.gz", [
      "shared/lib/__tests__/harbor-scene-geometry.test.ts",
      "shared/lib/__tests__/harbor-scene.test.ts",
      "src/components/__tests__/harbor-hero.test.tsx",
    ]],
    ...["sui-clmm-checkpoints", "sui-clmm-inspections", "sui-clmm-shadow-inspections", "sui-grpc-responses"]
      .map((name) => [
        `worker/src/cron/dex-liquidity/__tests__/fixtures/${name}.json.gz`,
        ["worker/src/cron/dex-liquidity/__tests__/sui-clmm.test.ts"],
      ] as const),
  ] as const)("selects the executable consumers of a fixture-only change to %s", (fixture, tests) => {
    expect(selectPrTestFiles([], [], [fixture], new Map())).toEqual(expect.arrayContaining([...tests]));
  });

  it("selects consumers of a deleted bare-filename gzip fixture and resolves every tracked gzip fixture", () => {
    const temp = mkdtempSync(join(tmpdir(), "gzip-fixture-delete-"));
    try {
      mkdirSync(join(temp, "scripts/__tests__"), { recursive: true });
      writeFileSync(join(temp, "scripts/__tests__/cdp.test.ts"), 'const f = "deleted-fixture.json.gz";\n');
      expect(collectGzipFixtureConsumers(["scripts/__tests__/fixtures/deleted-fixture.json.gz"], temp))
        .toEqual(["scripts/__tests__/cdp.test.ts"]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    const allGzip = collectSourceFilesUnderRoots(["functions", "scripts", "shared", "src", "worker"], process.cwd(), {
      extensions: [".gz"],
      excludedDirs: ["node_modules", ".next", "out", "coverage"],
    });
    expect(allGzip.length).toBeGreaterThan(0);
    const unowned = allGzip.filter((fixture) => selectPrTestFiles([], [], [fixture], new Map()).length === 0);
    expect(unowned).toEqual([]);
  });

  it("retains changed, mandatory, and import-derived owners alongside declarations without duplicates", () => {
    const changed = "scripts/__tests__/adaptive-pr-checks.test.ts";
    const mandatory = "scripts/__tests__/run-pr-tests.test.ts";
    const imported = "scripts/__tests__/critical-ownership.test.ts";
    const selected = selectPrTestFiles([changed, docRatchet], [mandatory], ["docs/report-cards.md"],
      new Map([["docs/report-cards.md", [imported]]]));
    expect(selected).toEqual([changed, mandatory, imported, docRatchet, router].sort());
  });

  it("selects the router once for mixed doc and guide inputs", () => {
    const selected = selectPrTestFiles([], [], ["docs/status-dashboard.md", "AGENTS.md", "worker/AGENTS.md"], new Map());
    expect(selected.filter((file) => file === router)).toHaveLength(1);
    expect(selected).toEqual(expect.arrayContaining([docRatchet, router]));
  });

  it("fails closed when the router test is missing", () => {
    expect(() => selectPrTestFiles([], [], ["AGENTS.md"], new Map(), (file) => file !== resolve(router)))
      .toThrow(router);
  });

  it("fails closed rather than silently skipping a missing declared invariant", () => {
    expect(() => selectPrTestFiles([], [], ["docs/report-cards.md"], new Map(), (file) => file !== resolve(docRatchet)))
      .toThrow(docRatchet);
  });
});

describe("nightly-tier exclusion", () => {
  const mandatory = "scripts/__tests__/run-pr-tests.test.ts";
  const nightly = "scripts/__tests__/corpus-sweep.nightly.test.ts";

  it("drops a changed nightly-tier file and its import/declaration selection from the PR plan", () => {
    const selected = selectPrTestFiles([nightly], [mandatory], [nightly], new Map([[nightly, [nightly]]]), () => true);
    expect(selected).toEqual([mandatory]);
  });

  it("fails closed when an always-run contract names a nightly-tier file", () => {
    expect(() => selectPrTestFiles([], [nightly], [], new Map(), () => true))
      .toThrow(/always-run PR contract/);
  });
});

describe("documentation-owner dedup", () => {
  const mandatory = "scripts/__tests__/run-pr-tests.test.ts";

  it("drops the docs-driven invariant suites when the docs owner already runs them", () => {
    expect(selectPrTestFiles([], [mandatory], ["docs/testing.md"], new Map(), () => true, { docsChanged: true }))
      .toEqual([mandatory]);
  });

  it("keeps doc-owned tests the docs commands do not run", () => {
    // The static-guards docs owner runs only the two invariant suites, so a
    // doc's other declared validators must stay in the test plan.
    const doc = "docs/process/lane-freshness-matrix.md";
    const declared = (JSON.parse(readFileSync("docs/doc-ownership.json", "utf8")) as {
      mappings: Array<{ testOwnership?: Array<{ sources: string[]; tests: string[] }> }>;
    }).mappings.flatMap((mapping) => mapping.testOwnership ?? [])
      .filter((owner) => owner.sources.includes(doc))
      .flatMap((owner) => owner.tests);
    expect(declared.length).toBeGreaterThan(0);
    const selected = selectPrTestFiles([], [mandatory], [doc], new Map(), () => true, { docsChanged: true });
    expect(selected).toEqual(expect.arrayContaining([mandatory, ...declared]));
  });

  it("keeps a doc-declared suite that a non-doc source also selects", () => {
    const selected = selectPrTestFiles([], [mandatory], ["docs/testing.md", "package.json"], new Map(), () => true, { docsChanged: true });
    expect(selected).toContain(docRatchet);
    // Every router-declaration source is documentation, so the router suite
    // stays with the static-guards docs owner.
    expect(selected).not.toContain(router);
  });

  it("keeps a doc-declared suite that is also a changed test file", () => {
    const selected = selectPrTestFiles([router], [mandatory], ["docs/testing.md"], new Map(), () => true, { docsChanged: true });
    expect(selected).toEqual([router, mandatory].sort());
  });

  it("leaves the docs declarations in place when docs did not change", () => {
    const selected = selectPrTestFiles([], [mandatory], ["docs/testing.md"], new Map(), () => true);
    expect(selected).toEqual(expect.arrayContaining([docRatchet, router, mandatory]));
  });
});

const roots: string[] = [];
const removePackageFixtures = () => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));

function fixture(imports: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "pharos-package-imports-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ imports }));
  mkdirSync(join(root, "shared"));
  writeFileSync(join(root, "shared/catalog.ts"), "export default [];\n");
  return root;
}

describe("local package-private graph resolution", () => {
  afterEach(removePackageFixtures);

  it("rejects path escapes, package targets, patterns, and unsupported conditional mappings", () => {
    for (const target of ["./../outside.ts", "./node_modules/package/index.js", "/outside.ts", "fflate", "./shared/*.ts", { default: "./shared/catalog.ts" }]) {
      const root = fixture({ "#unsafe": target });
      expect(() => resolveLocalPackageImport("#unsafe", root)).toThrow(/Package import #unsafe/);
    }
  });
});

function workspaceFixture(exports: unknown = { "./public": "./src/public.ts" }) {
  const root = fixture({ "#catalog": "./shared/catalog.ts" });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    imports: { "#catalog": "./shared/catalog.ts" },
    workspaces: ["shared/local", "worker"],
  }));
  mkdirSync(join(root, "shared/local/src"), { recursive: true });
  writeFileSync(join(root, "shared/local/package.json"), JSON.stringify({ name: "@fixture/local", exports }));
  writeFileSync(join(root, "shared/local/src/public.ts"), 'throw new Error("must not execute package code");\n');
  mkdirSync(join(root, "worker"));
  writeFileSync(join(root, "worker/package.json"), JSON.stringify({ name: "stablecoin-api" }));
  return root;
}

describe("declared local workspace graph resolution", () => {
  afterEach(removePackageFixtures);

  it("resolves exact exports without installation or executing code and preserves private imports", () => {
    const root = workspaceFixture();
    expect(resolveLocalPackageImport("@fixture/local/public", root)).toBe(join(root, "shared/local/src/public.ts"));
    expect(resolveLocalPackageImport("#catalog", root)).toBe(join(root, "shared/catalog.ts"));
    expect(resolveLocalPackageImport("#unknown", root)).toBeNull();
    expect(resolveLocalPackageImport("zod", root)).toBeNull();
    expect(resolveLocalPackageImport("@fixture/other/public", root)).toBeNull();
    expect(resolveLocalPackageImport("stablecoin-api", root)).toBeNull();
    expect(resolveLocalPackageImport("stablecoin-api/private", root)).toBeNull();
  });

  it("rejects root/private imports rather than hiding known packages as external leaves", () => {
    const root = workspaceFixture();
    for (const specifier of ["@fixture/local", "@fixture/local/private", "@fixture/local/public/nested", "@fixture/local/public.ts"]) {
      expect(() => resolveLocalPackageImport(specifier, root)).toThrow(/Unresolved workspace export/);
    }
  });

  it("accepts an explicitly declared package-root export", () => {
    const root = workspaceFixture("./src/public.ts");
    expect(resolveLocalPackageImport("@fixture/local", root)).toBe(join(root, "shared/local/src/public.ts"));
  });

  it.each([
    { "./*": "./src/public.ts" },
    { "./public": "./src/*.ts" },
    { "./public": "../outside.ts" },
    { "./public": "./../catalog.ts" },
    { "./public": "./node_modules/zod/index.js" },
    { "./public": "./src\\public.ts" },
    { "./public": "./src/%2e%2e/outside.ts" },
    { "./public": "zod" },
    { "./public": { default: "./src/public.ts" } },
    { "./public": ["./src/public.ts"] },
    { "./public": null },
    { default: "./src/public.ts" },
  ])("rejects wildcard, escaping, and unsupported export maps: %j", (exports) => {
    const root = workspaceFixture(exports);
    expect(() => resolveLocalPackageImport("@fixture/local/public", root)).toThrow(/Workspace/);
  });

  it("rejects a symlink target outside its workspace", () => {
    const root = workspaceFixture({ "./public": "./src/escape.ts" });
    symlinkSync(join(root, "shared/catalog.ts"), join(root, "shared/local/src/escape.ts"));
    expect(() => resolveLocalPackageImport("@fixture/local/public", root)).toThrow(/escapes/);
  });

  it("fails closed when an exact source target does not exist", () => {
    const root = workspaceFixture({ "./public": "./src/missing.ts" });
    expect(() => resolveLocalPackageImport("@fixture/local/public", root)).toThrow(/source file does not exist/);
  });

  it("caches manifests per root and injected reader without consulting the real filesystem", () => {
    const root = join(tmpdir(), "virtual-package-fixture");
    const files: Record<string, string> = {
      [join(root, "package.json")]: JSON.stringify({ workspaces: ["shared/local"] }),
      [join(root, "shared/local/package.json")]: JSON.stringify({ name: "local", exports: { "./public": "./public.ts" } }),
      [join(root, "shared/local/public.ts")]: "export const value = true;",
    };
    const reads: string[] = [];
    const fsImpl = {
      existsSync: (path: string) => Object.hasOwn(files, path),
      readFileSync: (path: string) => {
        reads.push(path);
        return files[path];
      },
    };
    expect(resolveLocalPackageImport("local/public", root, fsImpl)).toBe(join(root, "shared/local/public.ts"));
    expect(resolveLocalPackageImport("local/public", root, fsImpl)).toBe(join(root, "shared/local/public.ts"));
    expect(reads).toEqual([join(root, "package.json"), join(root, "shared/local/package.json")]);
    const otherFs = { ...fsImpl, readFileSync: () => "{}" };
    expect(resolveLocalPackageImport("local/public", root, otherFs)).toBeNull();
    expect(resolveLocalPackageImport("local/public", join(root, "other"), fsImpl)).toBeNull();
  });
});

describe("staged file collection", () => {
  it("reads the index with a NUL-delimited diff", () => {
    const execFile = vi.fn(() => "b.ts\0a.ts\0a.ts\0");
    expect(collectStagedFiles({ execFile: execFile as never, cwd: "/repo" })).toEqual(["a.ts", "b.ts"]);
    expect(execFile).toHaveBeenCalledWith(
      "git",
      ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=ACMRD", "-z"],
      { cwd: "/repo", encoding: "utf8" },
    );
  });

  it("normalizes separators and leading ./", () => {
    const execFile = vi.fn(() => "./src\\app\\page.tsx\0");
    expect(collectStagedFiles({ execFile: execFile as never })).toEqual(["src/app/page.tsx"]);
  });

  it("parses the --staged flag without consuming a value", () => {
    expect(parseChangedFileArgs(["--staged"]).staged).toBe(true);
    expect(parseChangedFileArgs(["--staged"]).rest).toEqual([]);
    expect(parseChangedFileArgs([]).staged).toBe(false);
  });
});

describe("collectSourceFiles", () => {

  it("keeps shared TypeScript sources free of raw NUL bytes", () => {
    const files = collectSourceFiles(join(process.cwd(), "shared"), {
      extensions: new Set([".ts", ".tsx"]),
      excludedDirs: new Set(),
    });
    const withNul = files
      .filter((file) => readFileSync(file).includes(0))
      .map((file) => relative(process.cwd(), file))
      .sort();

    expect(withNul).toEqual([]);
  });
});

function execReturning(value: string) {
  return vi.fn(() => value) as never;
}

describe("git history guard", () => {
  it("names the artifact and the fix when the checkout is shallow", () => {
    expect(() => assertFullGitHistory("sitemap-dates", { execFile: execReturning("true\n") })).toThrow(
      /\[sitemap-dates\].*shallow.*fetch-depth: 0/s,
    );
  });
});
