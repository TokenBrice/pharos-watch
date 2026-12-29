import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BaseCoverageProvider } from "vitest/coverage";

import {
  assertExecutableTestFiles,
  collectOwningTests,
  collectSrcNodeTestFiles,
  collectWorkerSharedTestFiles,
  deriveBaseCriticalOwnership,
  deriveCriticalOwnership,
  EXECUTABLE_TEST_PROJECTS,
  findUnresetMutableSupportImports,
  hasModuleScopeMutableState,
  isSrcNodeTestEligible,
  isWorkerSharedTestEligible,
  SRC_NODE_ISOLATED_OVERRIDES,
  SRC_NODE_TEST_FILES,
  WORKER_SHARED_ISOLATED_OVERRIDES,
  WORKER_SHARED_TEST_FILES,
} from "../lib/critical-ownership.mts";
import installCriticalCoverageFilter from "../lib/critical-coverage-filter.mts";
import { readCriticalCoverageMaps } from "../lib/critical-coverage-shards.mts";
import { buildCriticalCoverageArgs, CRITICAL_TEST_FILES } from "../lib/critical-test-files.mts";
import { createTempRepoTracker } from "./helpers/test-state";

const tempRepo = createTempRepoTracker("pharos-ownership");
const fixture = tempRepo.makeRoot;

function targetFixture() {
  const cwd = fixture();
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src/target.ts"), "export const target = 1;\n");
  return cwd;
}

afterEach(tempRepo.cleanup);

describe("critical ownership derivation", () => {
  it("imports the static contract lists without walking the repository", () => {
    // A fresh process avoids the test runner's already-initialized module cache.
    const output = execFileSync(process.execPath, ["--import", "tsx", "-e", `
      const fs = require("node:fs");
      fs.readdirSync = () => { throw new Error("unexpected directory scan"); };
      require("node:module").syncBuiltinESMExports();
      const lists = require("./scripts/lib/critical-test-files.mts");
      console.log(lists.ALWAYS_RUN_TEST_FILES.length, lists.CRITICAL_CONTRACT_TEST_FILES.length);
    `], { encoding: "utf8", cwd: resolve(import.meta.dirname, "../..") });
    expect(output.trim()).toMatch(/^[1-9]\d* [1-9]\d*$/);
  });

  it("does not enroll mock-only references as executable ownership", () => {
    const cwd = targetFixture();
    writeFileSync(join(cwd, "src/first.test.ts"), 'import { target } from "./target";\nvoid target;\n');
    writeFileSync(join(cwd, "src/second.test.ts"), 'vi.mock("./target");\n');

    const ownership = deriveCriticalOwnership({
      cwd,
      testFiles: ["src/first.test.ts", "src/second.test.ts"],
    });

    expect(ownership.get("src/target.ts")).toEqual(["src/first.test.ts"]);
  });

  const fullReplacement = 'vi.mock("./target", () => ({}));';
  it.each([
    ["a hoisted full replacement", 'vi.mock(import("./target"), () => ({}));', false],
    ["a nested replacement", 'test("nested", () => { vi.mock("./target", () => ({})); });', true],
    ["an unbraced conditional replacement", `if (enabled) ${fullReplacement}`, true],
    ["a non-hoisted replacement", 'vi.doMock("./target", () => ({}));', true],
    ["a partial factory", 'vi.mock("./target", async (original) => ({ ...await original() }));', true],
    ["a typed actual import", `${fullReplacement}\nvi.importActual<typeof import("./target")>("./target.ts");`, true],
    ["a spy mock", `${fullReplacement}\nvi.mock("./target.ts", { spy: true });`, true],
    ["an automock", `${fullReplacement}\nvi.mock("./target.ts");`, true],
    ["an unmocked replacement", `${fullReplacement}\nvi.unmock("./target.ts");`, true],
    ["a dynamic actual import", `${fullReplacement}\nvi.importActual(targetPath);`, true],
  ] as const)("accounts for %s per resolved source", (_, code, ownsTarget) => {
    const cwd = targetFixture();
    writeFileSync(join(cwd, "src/owner.test.ts"), `${code}\nimport { target } from "./target";`);
    expect(deriveCriticalOwnership({ cwd }).has("src/target.ts")).toBe(ownsTarget);
  });

  it("keeps ownership when an imported support module loads the real module via vi.importActual", () => {
    const cwd = targetFixture();
    mkdirSync(join(cwd, "src/test-helpers"));
    writeFileSync(join(cwd, "src/test-helpers/loader.ts"), 'export const load = () => vi.importActual("../target");');
    writeFileSync(
      join(cwd, "src/owner.test.ts"),
      'import { load } from "./test-helpers/loader";\nvi.mock("./target", () => ({}));\nimport { target } from "./target";\nvoid load;\nvoid target;',
    );
    expect(deriveCriticalOwnership({ cwd }).get("src/target.ts")).toEqual(["src/owner.test.ts"]);
  });

  it("maps quoted dynamic imports without treating expressions as paths", () => {
    const cwd = targetFixture();
    writeFileSync(
      join(cwd, "src/dynamic.test.ts"),
      'const loaded = await import("./target");\nvoid loaded;\n',
    );

    const ownership = deriveCriticalOwnership({
      cwd,
      testFiles: ["src/dynamic.test.ts"],
    });

    expect(ownership.get("src/target.ts")).toEqual(["src/dynamic.test.ts"]);
  });

  it("ignores comments, string contents, type-only imports and computed imports", () => {
    const cwd = targetFixture();
    writeFileSync(join(cwd, "src/syntax.test.ts"), [
      '// import "./target";',
      '/* import("./target") */',
      'const text = \'import "./target";\';',
      'import type { Target } from "./target";',
      'import { type Target } from "./target";',
      'const computed = import("./target" + suffix);',
      'const variableImport = import(variable);',
    ].join("\n"));
    expect(deriveCriticalOwnership({ cwd }).has("src/target.ts")).toBe(false);
  });

  it("recovers the deleted owner's runtime imports from the base tree", () => {
    const source = "worker/src/lib/auth.ts";
    const test = "worker/src/lib/__tests__/removed.test.ts";
    const ownership = deriveBaseCriticalOwnership("base", [test], (_file, args) => {
      if (args[0] === "ls-tree") return `${source}\0${test}\0`;
      if (args[0] === "cat-file") {
        return `deadbeef blob 17\0import "../auth";\0`;
      }
      throw new Error(`Unexpected Git read: ${args.join(" ")}`);
    });
    expect(ownership.get(source)).toEqual([test]);
  });

  it("reads base blobs by byte length across embedded NUL and Unicode", () => {
    const tests = ["src/first.test.ts", "src/second.test.ts"];
    const bodies = ['// é\0hidden\nimport "./first";', 'import "./second";'];
    const ownership = deriveBaseCriticalOwnership("base", tests, (_file, args) => {
      if (args[0] === "ls-tree") return [...tests, "src/first.ts", "src/second.ts"].join("\0") + "\0";
      return Buffer.concat(bodies.map((body) => Buffer.from(`deadbeef blob ${Buffer.byteLength(body)}\0${body}\0`)));
    });
    expect(ownership.get("src/first.ts")).toEqual([tests[0]]);
    expect(ownership.get("src/second.ts")).toEqual([tests[1]]);
  });

  it("derives reverse owners through workspace exports using only injected filesystem data", () => {
    const cwd = fixture();
    const files: Record<string, string> = {
      [join(cwd, "package.json")]: JSON.stringify({ workspaces: ["shared/local"] }),
      [join(cwd, "shared/local/package.json")]: JSON.stringify({
        name: "@fixture/local", exports: { "./public": "./public.ts" },
      }),
      [join(cwd, "shared/local/public.ts")]: "export const value = true;\n",
      [join(cwd, "shared/local/private.ts")]: "export const unused = true;\n",
      [join(cwd, "src/owner.test.ts")]: 'import { value } from "@fixture/local/public";\nvoid value;\n',
      [join(cwd, "src/types.test.ts")]: 'import type { Value } from "@fixture/local/public";\n',
      [join(cwd, "src/mock.test.ts")]: 'vi.mock("@fixture/local/public");\n',
    };
    const reads: string[] = [];
    const fsImpl = {
      existsSync: (path: string) => Object.hasOwn(files, path),
      readFileSync: (path: string) => {
        reads.push(path);
        if (!Object.hasOwn(files, path)) throw new Error(`Unexpected fixture read: ${path}`);
        return files[path];
      },
    };
    const ownership = deriveCriticalOwnership({
      cwd, fsImpl,
      testFiles: ["src/owner.test.ts", "src/types.test.ts", "src/mock.test.ts"],
      sourceFiles: ["shared/local/public.ts", "shared/local/private.ts"],
    });
    expect(ownership.get("shared/local/public.ts")).toEqual(["src/owner.test.ts"]);
    expect(ownership.has("shared/local/private.ts")).toBe(false);
    expect(collectOwningTests(["shared/local/public.ts"], ownership)).toEqual(["src/owner.test.ts"]);
    expect(reads.filter((path) => path.endsWith("package.json"))).toEqual([
      join(cwd, "package.json"), join(cwd, "shared/local/package.json"),
    ]);
  });

  it("does not hide an unknown workspace export in injected ownership analysis", () => {
    const cwd = fixture();
    const files: Record<string, string> = {
      [join(cwd, "package.json")]: JSON.stringify({ workspaces: ["shared/local"] }),
      [join(cwd, "shared/local/package.json")]: JSON.stringify({
        name: "@fixture/local", exports: { "./public": "./public.ts" },
      }),
      [join(cwd, "src/owner.test.ts")]: 'import "@fixture/local/private";\n',
    };
    expect(() => deriveCriticalOwnership({
      cwd, testFiles: ["src/owner.test.ts"],
      fsImpl: {
        existsSync: (path) => Object.hasOwn(files, path),
        readFileSync: (path) => files[path],
      },
    })).toThrow(/Unresolved workspace export/);
  });

  it("reads workspace manifests from the base revision alongside deleted importing tests", () => {
    const test = "src/removed.test.ts";
    const source = "shared/local/public.ts";
    const blobs: Record<string, string> = {
      [test]: 'import { value } from "@fixture/local/public";\nvoid value;\n',
      "package.json": JSON.stringify({ workspaces: ["shared/local"] }),
      "shared/local/package.json": JSON.stringify({
        name: "@fixture/local", exports: { "./public": "./public.ts" },
      }),
    };
    const requests: string[][] = [];
    const ownership = deriveBaseCriticalOwnership("base", [test], (_file, args, options) => {
      if (args[0] === "ls-tree") return [...Object.keys(blobs), source].join("\0") + "\0";
      const paths = options.input!.split("\0").filter(Boolean).map((spec) => spec.slice("base:".length));
      requests.push(paths);
      return Buffer.concat(paths.map((path) => {
        const body = blobs[path];
        if (body === undefined) throw new Error(`Unexpected base blob: ${path}`);
        return Buffer.from(`deadbeef blob ${Buffer.byteLength(body)}\0${body}\0`);
      }));
    });
    expect(requests).toEqual([[test, "package.json", "shared/local/package.json"]]);
    expect(ownership.get(source)).toEqual([test]);
  });

});

describe("worker-shared eligibility", () => {
  it("rejects per-file module state and unrestored global stubs", () => {
    const eligible = [
      'import { it } from "vitest";\nit("x", () => {});\n',
      'vi.stubGlobal("fetch", vi.fn());\nvi.unstubAllGlobals();\n',
      'vi.stubEnv("X", "1");\nvi.unstubAllEnvs();\n',
    ];
    const ineligible = [
      'vi.mock("./adapter");',
      'vi.doMock("./adapter");',
      'vi.resetModules();',
      'vi.hoisted(() => ({}));',
      'vi.stubGlobal("fetch", vi.fn());',
      'vi.stubEnv("X", "1");',
      'process.env.X = "1";',
      'process.env["X"] = "1";',
      'process.env.X ||= "1";',
      'process.env.X ??= "1";',
      'process.env.X += "1";',
      'process.env.X++;',
      'delete process.env.X;',
      'Object.assign(process.env, { X: "1" });',
    ];
    for (const source of eligible) expect(isWorkerSharedTestEligible(source), source).toBe(true);
    for (const source of ineligible) expect(isWorkerSharedTestEligible(source), source).toBe(false);
  });

  it("detects module-scope mutable state that a shared cache would carry", () => {
    const stateful = [
      "let activeNetwork;\nexport function install() { activeNetwork = 1; }\n",
      "var cache = 1;\n",
      'const entries = new Map<string, number>();\n',
      'const table: Record<string, true> = {};\ntable["x"] = true;\n',
      "export const cases = [];\ncases.push(1);\n",
    ];
    const stateless = [
      "export const labels: Record<string, true> = { a: true };\n",
      "const LIMIT = 10;\nconst parse = (value: string) => Number(value);\n",
      "const ABI = parseAbi([\"function totalSupply() view returns (uint256)\"]);\n",
    ];
    for (const source of stateful) expect(hasModuleScopeMutableState(source), source).toBe(true);
    for (const source of stateless) expect(hasModuleScopeMutableState(source), source).toBe(false);
  });

  const adapters = "worker/src/cron/reserve-adapters/__tests__";
  const lib = "worker/src/lib/__tests__";
  function suiteWriter(cwd: string, dir: string) {
    mkdirSync(join(cwd, dir), { recursive: true });
    return (file: string, code: string) => writeFileSync(join(cwd, dir, file), code);
  }

  it("keeps importers of stateful support modules isolated until a reset hook is wired", () => {
    const cwd = fixture();
    const write = suiteWriter(cwd, adapters);
    write("stateful.test-support.ts", "let activeNetwork;\nexport function install() { activeNetwork = 1; }\n");
    write("clean.test-support.ts", "export const label = 'clean';\n");
    write("imports-state.test.ts", 'import { install } from "./stateful.test-support";\ninstall();\n');
    write("imports-clean.test.ts", 'import { label } from "./clean.test-support";\nvoid label;\n');
    write("imports-unresolvable.test.ts", 'import { helper } from "./missing.test-support";\nvoid helper;\n');

    expect(collectWorkerSharedTestFiles(cwd)).toEqual([
      `${adapters}/imports-clean.test.ts`,
    ]);
  });

  it("accepts stateful support state only when the shared setup runs its reset hook", () => {
    const build = (setupCallsHook: boolean) => {
      const cwd = fixture();
      const write = suiteWriter(cwd, adapters);
      mkdirSync(join(cwd, "worker/src/test-helpers"), { recursive: true });
      write("erc4626-single-asset.test-support.ts", 'import { install } from "./erc4626-network.test-support";\nexport { install };');
      write("erc4626-network.test-support.ts",
        "let activeNetwork;\nexport function install() { activeNetwork = 1; }\nexport function resetErc4626NetworkForTests(): void { activeNetwork = undefined; }\n",
      );
      write("imports-state.test.ts", 'import { install } from "./erc4626-single-asset.test-support";\ninstall();\n');
      writeFileSync(
        join(cwd, "worker/src/test-helpers/setup-shared-isolation.ts"),
        setupCallsHook ? "resetErc4626NetworkForTests();\n" : "// no reset\n",
      );
      return collectWorkerSharedTestFiles(cwd);
    };
    expect(build(true)).toEqual([`${adapters}/imports-state.test.ts`]);
    expect(build(false)).toEqual([]);
  });

  it("keeps importers of mock-registering or env-writing support modules isolated", () => {
    const cwd = fixture();
    const write = suiteWriter(cwd, lib);
    write("registry-mock.test-support.ts", 'vi.mock("@shared/lib/stablecoins/registry", () => ({}));\n');
    write("env-writing.test-support.ts", 'process.env.PHAROS_FIXTURE = "1";\n');
    write("plain.test-support.ts", "export const label = 'plain';\n");
    write("imports-mock.test.ts", 'import { label } from "./registry-mock.test-support";\nvoid label;\n');
    write("imports-env.test.ts", 'import { label } from "./env-writing.test-support";\nvoid label;\n');
    write("imports-plain.test.ts", 'import { label } from "./plain.test-support";\nvoid label;\n');

    expect(collectWorkerSharedTestFiles(cwd)).toEqual([
      `${lib}/imports-plain.test.ts`,
    ]);
  });

  it("detects unreset mutable, mock-registering, and missing aliased support imports (@shared/test-utils/* and @/test-utils/*)", () => {
    const cwd = fixture();
    const sharedUtils = suiteWriter(cwd, "shared/test-utils");
    const srcUtils = suiteWriter(cwd, "src/test-utils");
    const libTests = suiteWriter(cwd, lib);
    const srcTests = suiteWriter(cwd, "src/lib/__tests__");
    sharedUtils("stateful.ts", "let counter = 0;\nexport const next = () => ++counter;\n");
    sharedUtils("clean.ts", "export const label = 'clean';\n");
    sharedUtils("mocking.ts", 'vi.mock("@shared/lib/stablecoins/registry", () => ({}));\n');
    srcUtils("stateful-ui.ts", "const cache = new Map<string, string>();\nexport const set = (k: string, v: string) => cache.set(k, v);\n");
    srcUtils("clean-ui.ts", "export const UI_LABEL = 'ok';\n");

    libTests("aliased-stateful.test.ts", 'import { next } from "@shared/test-utils/stateful";\nvoid next;\n');
    libTests("aliased-mocking.test.ts", 'import "@shared/test-utils/mocking";\n');
    libTests("aliased-missing.test.ts", 'import { x } from "@shared/test-utils/does-not-exist";\nvoid x;\n');
    libTests("aliased-clean.test.ts", 'import { label } from "@shared/test-utils/clean";\nvoid label;\n');
    srcTests("aliased-src-stateful.test.ts", 'import { set } from "@/test-utils/stateful-ui";\nvoid set;\n');
    srcTests("aliased-src-missing.test.ts", 'import { x } from "@/test-utils/missing-ui";\nvoid x;\n');
    srcTests("aliased-src-clean.test.ts", 'import { UI_LABEL } from "@/test-utils/clean-ui";\nvoid UI_LABEL;\n');

    expect(findUnresetMutableSupportImports(
      `${lib}/aliased-stateful.test.ts`,
      'import { next } from "@shared/test-utils/stateful";\n',
      cwd,
    )).toEqual(["shared/test-utils/stateful.ts"]);
    expect(findUnresetMutableSupportImports(
      "src/lib/__tests__/aliased-src-stateful.test.ts",
      'import { set } from "@/test-utils/stateful-ui";\n',
      cwd,
    )).toEqual(["src/test-utils/stateful-ui.ts"]);
    expect(collectWorkerSharedTestFiles(cwd)).toEqual([`${lib}/aliased-clean.test.ts`]);
    expect(collectSrcNodeTestFiles(cwd)).toEqual(["src/lib/__tests__/aliased-src-clean.test.ts"]);
  });

  it("classifies only __tests__ files under the worker/src/{api,cron,handlers,lib,telegram} tranche", () => {
    const cwd = fixture();
    const clean = 'import { it } from "vitest";\nit("x", () => {});\n';
    const cronTests = suiteWriter(cwd, adapters);
    cronTests("clean.test.ts", clean);
    cronTests("mocked.test.ts", 'vi.mock("./adapter");\n');
    cronTests("harness.test-support.ts", "export const harness = true;\n");
    const libTests = suiteWriter(cwd, lib);
    libTests("clean.test.ts", clean);
    libTests("clean.nightly.test.ts", clean);
    for (const promoted of ["worker/src/api", "worker/src/handlers/http", "worker/src/telegram/store"]) {
      suiteWriter(cwd, `${promoted}/__tests__`)("clean.test.ts", clean);
    }
    for (const outside of ["worker/src/other", "worker/src/routes", "worker/scripts"]) {
      suiteWriter(cwd, `${outside}/__tests__`)("clean.test.ts", 'import { it } from "vitest";\n');
    }

    expect(collectWorkerSharedTestFiles(cwd)).toEqual([
      "worker/src/api/__tests__/clean.test.ts",
      `${adapters}/clean.test.ts`,
      "worker/src/handlers/http/__tests__/clean.test.ts",
      `${lib}/clean.test.ts`,
      "worker/src/telegram/store/__tests__/clean.test.ts",
    ]);
  });

  it("keeps every classified file owned by exactly one executable project", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    expect(EXECUTABLE_TEST_PROJECTS.filter((project) => project.name === "worker-shared")).toHaveLength(1);
    expect(() => assertExecutableTestFiles(WORKER_SHARED_TEST_FILES, { cwd: repoRoot })).not.toThrow();
    const isolatedOverrides = Object.keys(WORKER_SHARED_ISOLATED_OVERRIDES);
    expect(() => assertExecutableTestFiles(isolatedOverrides, { cwd: repoRoot })).not.toThrow();
    for (const file of isolatedOverrides) expect(WORKER_SHARED_TEST_FILES).not.toContain(file);
  });
});

describe("src-node non-isolated classification", () => {
  it("admits pure-Node .ts and .tsx src suites (including react-dom/server) and excludes DOM, react-dom/client, vi.mock, env-write, and stateful suites", () => {
    const cwd = fixture();
    const write = (rel: string, body: string) => {
      mkdirSync(join(cwd, rel.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(cwd, rel), body);
    };
    const pureSource = 'import { describe, expect, it } from "vitest";\ndescribe("p", () => { it("ok", () => { expect(1).toBe(1); }); });\n';
    const pureServerTsxSource = 'import { renderToStaticMarkup } from "react-dom/server";\nimport { expect, it } from "vitest";\nit("ssr", () => { expect(renderToStaticMarkup(<span>ok</span>)).toContain("ok"); });\n';
    // Split the pragma token so Vitest does not switch this test file itself to jsdom.
    const jsdomSource = `// @vitest-${"environment"} jsdom\nimport { it } from "vitest";\n`;
    const reactDomClientSource = 'import { createRoot } from "react-dom/client";\nvoid createRoot;\n';
    const windowSource = 'import { it } from "vitest";\nit("w", () => { window.matchMedia(""); });\n';
    const mockSource = 'import { vi } from "vitest";\nvi.mock("./x");\n';
    const envSource = 'process.env.FOO = "bar";\n';
    const fakeTimerSource = 'import { vi } from "vitest";\nvi.useFakeTimers();\n';
    const stateSupportSource = 'let counter = 0;\nexport const inc = () => ++counter;\n';
    write("src/lib/__tests__/pure.test.ts", pureSource);
    write("src/components/__tests__/ssr.test.tsx", pureServerTsxSource);
    write("src/lib/__tests__/with-dom.test.ts", jsdomSource);
    write("src/components/__tests__/with-client.test.tsx", reactDomClientSource);
    write("src/lib/__tests__/with-window.test.ts", windowSource);
    write("src/lib/__tests__/with-mock.test.ts", mockSource);
    write("src/lib/__tests__/with-env.test.ts", envSource);
    write("src/lib/__tests__/with-timers.test.ts", fakeTimerSource);
    write("src/lib/__tests__/state.test-support.ts", stateSupportSource);
    write("src/lib/__tests__/with-state.test.ts", 'import { inc } from "./state.test-support";\nvoid inc;\n');
    write("src/lib/__tests__/sweep.nightly.test.ts", 'import { it } from "vitest";\n');

    expect(isSrcNodeTestEligible(pureSource)).toBe(true);
    expect(isSrcNodeTestEligible(pureServerTsxSource)).toBe(true);
    for (const [label, source] of [
      ["jsdom", jsdomSource],
      ["react-dom/client", reactDomClientSource],
      ["window", windowSource],
      ["vi.mock", mockSource],
      ["process.env", envSource],
      ["fake timers", fakeTimerSource],
    ] as const) {
      expect(isSrcNodeTestEligible(source), label).toBe(false);
    }
    expect(collectSrcNodeTestFiles(cwd)).toEqual([
      "src/components/__tests__/ssr.test.tsx",
      "src/lib/__tests__/pure.test.ts",
    ]);
  });

  it("registers src-node in EXECUTABLE_TEST_PROJECTS with single-project ownership", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    expect(EXECUTABLE_TEST_PROJECTS.filter((project) => project.name === "src-node")).toHaveLength(1);
    expect(SRC_NODE_TEST_FILES.length).toBeGreaterThan(50);
    expect(() => assertExecutableTestFiles(SRC_NODE_TEST_FILES, { cwd: repoRoot })).not.toThrow();
    for (const file of Object.keys(SRC_NODE_ISOLATED_OVERRIDES)) {
      expect(SRC_NODE_TEST_FILES).not.toContain(file);
    }
  });
});

describe("critical execution contracts", () => {
  it("rejects missing, non-test and multiply-owned mandatory files", () => {
    for (const file of ["src/missing.test.ts", "src/source.ts", "tests/browser/page.spec.ts"]) {
      expect(() => assertExecutableTestFiles([file], { exists: () => !file.includes("missing") })).toThrow(file);
    }
    const project = { name: "duplicate", include: ["src/**/*.test.ts"], exclude: [] };
    expect(() => assertExecutableTestFiles(["src/owner.test.ts"], { exists: () => true, projects: [project, project] })).toThrow("found 2");
  });

  it("never turns an empty ownership selection into unrestricted Vitest execution", () => {
    const options = { criticalFiles: ["src/source.ts"], ownership: new Map() };
    expect(() => buildCriticalCoverageArgs([], options)).toThrow(/Empty/);
    expect(() => buildCriticalCoverageArgs([], { criticalFiles: [] })).toThrow(/Empty/);
  });

  it("shards every owner once with the full measurement scope", () => {
    const shards = ["1", "2", "3", "4", "5", "6"];
    const args = shards.map((shard) => buildCriticalCoverageArgs([], { shard }));
    const files = args.map((row) => row.filter((arg) => !arg.startsWith("-")).slice(1));
    expect(files.flat().sort()).toEqual(CRITICAL_TEST_FILES);
    for (const bucket of files) expect(bucket.length).toBeGreaterThan(0);
    const heavy = [
      "worker/scripts/__tests__/replay-safety-score-v9.test.ts",
      "worker/src/lib/__tests__/safety-score-v9-native-input-pipeline.test.ts",
      "worker/src/cron/__tests__/compute-safety-score-v9-queue.test.ts",
      "worker/src/lib/__tests__/safety-score-v9-candidate.test.ts",
      "worker/src/lib/__tests__/safety-score-v9-reviewed-registry.test.ts",
      "worker/src/lib/__tests__/safety-score-v9-operational-flow-contract.test.ts",
    ];
    expect(new Set(heavy.map((suite) => files.findIndex((bucket) => bucket.includes(suite)))).size).toBe(6);
    const includes = (row: string[]) => row.filter((arg) => arg.startsWith("--coverage.include="));
    const all = includes(buildCriticalCoverageArgs());
    for (const row of args) expect(includes(row)).toEqual(all);
    expect(() => buildCriticalCoverageArgs([], { shard: "7" })).toThrow();
  });

  it("requires each shard's successful suites and source map", () => {
    const files = ["shard-1", "shard-2", "shard-3", "shard-4", "shard-5", "shard-6"];
    const path = resolve("source");
    const read = (patch = {}) => readCriticalCoverageMaps(files, ["source"], (report) => {
      const name = resolve(basename(report, ".json"));
      return JSON.stringify({ success: true, coverageMap: { [path]: { path } }, testResults: [{ name, status: "passed" }], ...patch });
    });
    expect(read()).toHaveLength(6);
    for (const patch of [{ success: false }, { coverageMap: {} }, { testResults: [] }]) expect(() => read(patch)).toThrow();
  });

  it("retains all critical owners while narrowing measured sources", () => {
    const ownership = new Map([["src/first.ts", ["src/first.test.ts"]], ["src/second.ts", ["src/second.test.ts"]]]);
    const args = buildCriticalCoverageArgs([], { criticalFiles: [...ownership.keys()], ownership, changedFiles: ["src/first.ts"], exists: () => true });
    expect(args.filter((arg) => arg.startsWith("--coverage.include="))).toEqual(["--coverage.include=src/first.ts"]);
    expect(args.filter((arg) => arg.endsWith(".test.ts"))).toEqual(["src/first.test.ts", "src/second.test.ts"]);
  });

  it.each([["kept.ts", ["kept.ts"]], ["././kept.ts", ["kept.ts", "registry.json"]]])("persists enrolled sources' V8 results (%s)", async (include, kept) => {
    installCriticalCoverageFilter();
    const cwd = fixture();
    const provider = Object.assign(new BaseCoverageProvider(), { roots: [cwd], coverageFilesDirectory: cwd, options: { include: [include], exclude: [], allowExternal: false } });
    const script = (file: string) => ({ url: pathToFileURL(join(cwd, file)).href, functions: [{ ranges: [{ startOffset: 0, endOffset: 9, count: 2 }] }] });
    provider.onAfterSuiteRun({ coverage: { result: [script("kept.ts"), script("registry.json")] }, testFiles: ["a.test.ts"], environment: "ssr" } as never);
    await Promise.all(provider.pendingPromises);
    expect(JSON.parse(readFileSync(join(cwd, readdirSync(cwd)[0]!), "utf8"))).toEqual({ result: kept.map(script) });
  });
});
