import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_NEW_BLOB_BYTES,
  collectLargeNewBlobs,
  collectTouchedPrTestFiles,
  runTestCorpusBudgetCheck,
} from "../ci/check-test-corpus-budget";
import { checkTestTier, collectTestTierViolations } from "../ci/check-test-tier";
import { collectNightlyTestFiles, NIGHTLY_TEST_TAG } from "../lib/nightly-test-tier.mts";
import { createTempRepoTracker, withTempRepo } from "./helpers/test-state";
import { assertionDurations, mergeTestTimings } from "../maintenance/build-test-timings.ts";
import FileTimingsReporter from "../test/vitest-file-timings-reporter.mts";

const testFile = (name: string) => `shared/lib/__tests__/${name}.test.ts`;
const gitRepos = createTempRepoTracker("pharos-test-corpus");

function createRepo() {
  const root = gitRepos.makeRoot();
  const git = (...args: string[]) => {
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  const write = (path: string, content: string) => gitRepos.writeText(root, path, content);
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
  };
  return { root, git, write, commit };
}

function capture() {
  return { text: "", write(value: string) { this.text += value; return true; } };
}

function check(root: string, argv: string[], stdout = capture(), stderr = stdout, env: NodeJS.ProcessEnv = { NODE_ENV: "test" }): number {
  return runTestCorpusBudgetCheck({ root, argv, stdout, stderr, env });
}

function checked(root: string, argv: string[], status: number): string {
  const output = capture();
  expect(check(root, argv, output)).toBe(status);
  return output.text;
}

const OWNER = "scripts/__tests__/owner.test.ts";
const SWEEP = "scripts/__tests__/corpus-sweep.nightly.test.ts";
const HEADER = "// Nightly tier: PR coverage retained by";
const OWNER_CASE = 'it("owner", () => {});\n';
const SWEEP_CASE = 'it("sweep", () => {});\n';

describe("PR slow-test-file duration guard", () => {
  afterEach(gitRepos.cleanup);

  it("checks recorded durations for added and modified PR tests only", () => {
    const { root, write, commit } = createRepo();
    const files = { [OWNER]: 10001, [SWEEP]: 20000, [testFile("new")]: 12000, [testFile("same")]: 13000, [testFile("tag")]: 14000 };
    for (const path of [OWNER, SWEEP, testFile("same"), testFile("tag")]) write(path, "base");
    commit("base");
    write(OWNER, "edited");
    write(SWEEP, "edited");
    write(testFile("tag"), `it("slow", { tags: ["${NIGHTLY_TEST_TAG}"] }, fn)`);
    write(testFile("new"), "new");
    commit("head");

    expect(collectTouchedPrTestFiles({ root, base: "HEAD~1" })).toEqual([
      OWNER,
      testFile("new"),
      testFile("tag"),
    ]);

    const args = ["--base=HEAD~1"];
    const record = (prFiles?: Record<string, number>) => write(".tmp/test-timings.json", JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), files, prFiles }));
    record();
    // Default mode is advisory so stale nightly main timings warn without deadlocking PRs optimizing slow suites.
    const advisory = checked(root, args, 0);
    expect(advisory).toContain(`${OWNER}: 10001 ms`);
    expect(advisory).toContain("new.test.ts: 12000 ms");
    expect(advisory).toContain("tag.test.ts: PR-tier duration unavailable");
    expect(advisory).not.toContain("same.test.ts");
    expect(advisory).not.toContain("corpus-sweep.nightly.test.ts");
    // `--strict` exits 1 for explicit strict audits.
    const out = checked(root, [...args, "--strict"], 1);
    expect(out).toContain(`${OWNER}: 10001 ms`);

    files[OWNER] = 10000;
    files[testFile("new")] = 10000;
    record({ [testFile("tag")]: 10_000 });
    expect(check(root, [...args, "--strict"])).toBe(0);

    record({ [testFile("tag")]: 10_001 });
    const mixed = checked(root, [...args, "--strict"], 1);
    expect(mixed).toContain("tag.test.ts: 10001 ms");
  });

  it("escapes GitHub Actions warnings cleanly and routes strict errors to stderr without ::warning", () => {
    const { root, write, commit } = createRepo();
    const special = "shared/lib/__tests__/a,b:c%25.test.ts";
    write(special, "base");
    commit("base");
    write(special, "edited");
    commit("head");
    write(".tmp/test-timings.json", JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      files: { [special]: 12_300 },
    }));

    const out = capture();
    const err = capture();
    expect(check(root, ["--base=HEAD~1"], out, err, { NODE_ENV: "test", GITHUB_ACTIONS: "true" })).toBe(0);
    expect(err.text).toBe("");
    const warningLines = out.text.split("\n").filter((line) => line.startsWith("::warning "));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("file=shared/lib/__tests__/a%2Cb%3Ac%2525.test.ts::[slow-test-file] ");
    expect(warningLines[0]).toContain("a,b:c%2525.test.ts: 12300 ms");
    expect(out.text).not.toContain("  - [slow-test-file]");

    const strictOut = capture();
    const strictErr = capture();
    expect(check(root, ["--base=HEAD~1", "--strict"], strictOut, strictErr, { NODE_ENV: "test", GITHUB_ACTIONS: "true" })).toBe(1);
    expect(strictOut.text).not.toContain("::warning");
    expect(strictErr.text).not.toContain("::warning");
    expect(strictErr.text).toContain(`[slow-test-file] ${special}: 12300 ms`);
  });

  it("passes when no PR test files changed or timings are unavailable, and fails closed without a base", () => {
    const { root, write, commit } = createRepo();
    write("src/app.ts", "export const a = 1;\n");
    commit("base");
    write("src/app.ts", "export const a = 2;\n");
    commit("prod edit");

    expect(() => check(root, [])).toThrow("need");
    expect(() => check(root, ["--nope"])).toThrow();
    expect(checked(root, ["--base=HEAD~1"], 0)).toContain("no touched PR test files");

    write(testFile("added"), "export {};\n");
    commit("add test without timings");
    expect(checked(root, ["--base=HEAD~1"], 0)).toContain("unavailable for 1 touched file(s)");
  });

  it("warns on newly added non-media blobs >500 KiB only, always exits 0, and omits ::warning under --strict", () => {
    const { root, write, commit } = createRepo();
    const overLimit = "x".repeat(MAX_NEW_BLOB_BYTES + 1);
    const atLimit = "x".repeat(MAX_NEW_BLOB_BYTES);
    write("data/existing.json", overLimit);
    commit("base");

    write("data/existing.json", `${overLimit}!`);
    write("data/added-large.json", overLimit);
    write("data/added-exact.json", atLimit);
    write("public/logos/large-icon.png", overLimit);
    commit("head");

    expect(collectLargeNewBlobs({ root, base: "HEAD~1" })).toEqual([
      expect.objectContaining({ code: "large-new-blob", file: "data/added-large.json" }),
    ]);

    const ghOut = capture();
    const ghErr = capture();
    expect(check(root, ["--base=HEAD~1"], ghOut, ghErr, { NODE_ENV: "test", GITHUB_ACTIONS: "true" })).toBe(0);
    expect(ghErr.text).toBe("");
    const warningLines = ghOut.text.split("\n").filter((line) => line.startsWith("::warning "));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("file=data/added-large.json::[large-new-blob] ");

    const strictOut = capture();
    const strictErr = capture();
    expect(check(root, ["--base=HEAD~1", "--strict"], strictOut, strictErr, { NODE_ENV: "test", GITHUB_ACTIONS: "true" })).toBe(0);
    expect(strictOut.text).not.toContain("::warning");
    expect(strictErr.text).toBe("");
    expect(strictOut.text).toContain("[large-new-blob] data/added-large.json:");
  });

  it("ignores pure renames of existing >500 KiB blobs, rejects dash-prefixed refs, and treats blob-only lookup errors as advisory", () => {
    const { root, git, write, commit } = createRepo();
    const overLimit = "y".repeat(MAX_NEW_BLOB_BYTES + 1);
    write("data/before-rename.json", overLimit);
    write(OWNER, "base");
    commit("base");

    git("mv", "data/before-rename.json", "data/after-rename.json");
    write(OWNER, "edited");
    commit("rename-and-edit");

    expect(collectLargeNewBlobs({ root, base: "HEAD~1" })).toEqual([]);
    expect(() => collectLargeNewBlobs({ root, base: "-bad" })).toThrow(/Invalid git base ref/);
    expect(() => collectLargeNewBlobs({ root, base: "HEAD~1", head: "--upload-pack=bad" })).toThrow(/Invalid git head ref/);
    expect(() => check(root, ["--base=-bad"])).toThrow(/Invalid git base ref/);
    expect(() => check(root, ["--base=HEAD~1", "--head=-bad"])).toThrow(/Invalid git head ref/);

    const failBlobs = () => { throw new Error("ls-tree failed: missing promisor object"); };
    const advisoryOut = capture();
    expect(runTestCorpusBudgetCheck({
      root, argv: ["--base=HEAD~1"], stdout: advisoryOut, stderr: advisoryOut, env: { NODE_ENV: "test" }, collectBlobs: failBlobs,
    })).toBe(0);
    expect(advisoryOut.text).toContain("large new blobs: unavailable — ls-tree failed: missing promisor object");

    write(".tmp/test-timings.json", JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      files: { [OWNER]: 15_000 },
    }));
    const strictOut = capture();
    const strictErr = capture();
    expect(runTestCorpusBudgetCheck({
      root, argv: ["--base=HEAD~1", "--strict"], stdout: strictOut, stderr: strictErr, env: { NODE_ENV: "test" }, collectBlobs: failBlobs,
    })).toBe(1);
    expect(strictOut.text).toContain("large new blobs: unavailable");
    expect(strictErr.text).toContain(`${OWNER}: 15000 ms`);

    const unusual = [" leading-space.json", "trailing-space.json ", "dir/literal\\slash.json", ":(glob)meta.json"];
    for (const name of unusual) write(name, overLimit);
    commit("unusual-filenames");
    expect(collectLargeNewBlobs({ root, base: "HEAD~1" }).map((f) => f.file)).toEqual([...unusual].sort((a, b) => a.localeCompare(b)));
  });
});

function tierViolations(files: Record<string, string>, nightlyFiles: string[], tests?: string[]) {
  return withTempRepo("pharos-test-tier", files, (cwd) => collectTestTierViolations({
    cwd, nightlyFiles, safetyNet: tests ? [{ name: "ALWAYS_RUN_TEST_FILES", tests }] : [],
  }));
}

describe("nightly test tier guard", () => {
  it("discovers only *.nightly.test files under the executable roots", () => {
    withTempRepo("pharos-test-tier", {
      [OWNER]: OWNER_CASE,
      [SWEEP]: `${HEADER} ${OWNER}\n${SWEEP_CASE}`,
      "src/__tests__/unit.spec.ts": "it(\"unit\", () => {});\n",
    }, (cwd) => expect(collectNightlyTestFiles(cwd)).toEqual([SWEEP]));
  });

  it("accepts a nightly file whose header names an existing PR-tier owner", () => {
    const violations = tierViolations({
      [OWNER]: OWNER_CASE,
      [SWEEP]: `${HEADER} ${OWNER}\n${SWEEP_CASE}`,
    }, [SWEEP], [OWNER]);
    expect(violations).toEqual([]);
  });

  it.each([
    ["no header", SWEEP_CASE, "missing-pr-pointer"],
    ["self-referential header", `${HEADER} ${SWEEP}\n${SWEEP_CASE}`, "nightly-pr-pointer"],
    ...["docs/guide.md", "scripts/__tests__", "scripts/ci/unregistered.ts", "docs/outside.test.ts"]
      .map((path) => [path, `${HEADER} ${path}\n`, "invalid-pr-pointer-target"]),
    ["unknown PR-tier owner", `${HEADER} scripts/__tests__/absent.test.ts\n${SWEEP_CASE}`, "missing-pr-pointer-target"],
  ])("rejects a nightly file with %s", (_label, source, kind) => {
    const violations = tierViolations({
      [OWNER]: OWNER_CASE,
      [SWEEP]: source,
      "docs/guide.md": "guide",
      "docs/outside.test.ts": "",
      "scripts/ci/unregistered.ts": "",
    }, [SWEEP]);
    expect(violations.map((violation) => violation.kind)).toEqual([kind]);
  });

  it.each([
    ["a nightly file", [SWEEP], SWEEP_CASE, "nightly-file-in-pr-tier"],
    ["a nightly-tagged case", [OWNER], `it("slow", { tags: ["${NIGHTLY_TEST_TAG}"] }, () => {});\n`, "nightly-case-in-pr-tier"],
    ["a nightly-tagged suite", [OWNER], `describe("slow", { tags: "${NIGHTLY_TEST_TAG}" }, () => {});\n`, "nightly-case-in-pr-tier"],
    ["a missing test", ["scripts/__tests__/absent.test.ts"], undefined, "missing-pr-tier-test"],
  ])("rejects %s in a PR-tier safety-net list", (_label, tests, source, kind) => {
    const files = source === undefined ? {} : { [tests[0]]: source };
    const violations = tierViolations(files, [], tests);
    expect(violations.map((violation) => violation.kind)).toEqual([kind]);
  });

  it("ignores a commented-out tag so prose cannot fail the guard", () => {
    const violations = tierViolations({
      [OWNER]: "// tags: \"nightly\" once this sweeps the registry\n" + OWNER_CASE,
    }, [], [OWNER]);
    expect(violations).toEqual([]);
  });

  it("reports the PR-tier safety net and every nightly file on success and failure", () => {
    const wrote = { stdout: "", stderr: "" };
    const stdout = { write: (chunk: string) => { wrote.stdout += chunk; return true; } };
    const stderr = { write: (chunk: string) => { wrote.stderr += chunk; return true; } };
    expect(checkTestTier({ nightlyFiles: [], stdout, stderr })).toBe(0);
    expect(wrote.stdout).toContain("0 nightly-tier file(s)");
    expect(wrote.stdout).toContain("no nightly file or case outside the tier");
    expect(wrote.stderr).toBe("");
  });
});

const timingReports = createTempRepoTracker("pharos-test-timings");

function reports(files: Record<string, unknown>): string {
  const directory = timingReports.makeRoot();
  for (const [name, contents] of Object.entries(files)) {
    timingReports.writeText(directory, name, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  return directory;
}

function vitestReport(entries: readonly (readonly [string, readonly number[]])[]): unknown {
  return {
    success: true,
    testResults: entries.map(([name, durations]) => ({
      name,
      status: "passed",
      assertionResults: durations.map((duration) => ({ duration, status: "passed", fullName: "case" })),
    })),
  };
}

describe("nightly test timing extraction", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    timingReports.cleanup();
  });

  it("sums assertion durations per file and rounds to 100 ms", () => {
    const directory = reports({
      "shard-1.json": vitestReport([["/repo/src/a.test.ts", [1_234, 566]], ["/repo/worker/b.test.ts", []]]),
      "shard-2.json": { testResults: [{ name: "/repo/scripts/c.test.ts", assertionResults: [
        { duration: 95, tags: [] }, { duration: 505, tags: [NIGHTLY_TEST_TAG] },
      ] }] },
      "nested/shard-3.json": vitestReport([["/repo/src/d.test.ts", [1_049]]]),
    });
    const { timings, skipped } = mergeTestTimings([join(directory, "shard-1.json"), join(directory, "shard-2.json"), join(directory, "nested/shard-3.json")], { cwd: "/repo" });
    expect(timings.version).toBe(1);
    expect(Number.isFinite(Date.parse(timings.generatedAt))).toBe(true);
    expect(timings.files).toEqual({
      "scripts/c.test.ts": 600,
      "src/a.test.ts": 1_800,
      "src/d.test.ts": 1_000,
      "worker/b.test.ts": 0,
    });
    expect(timings.prFiles).toEqual({ "scripts/c.test.ts": 100 });
    expect(skipped).toEqual([]);
  });

  it("keeps the slowest duplicate and skips JSON that is not a Vitest report", () => {
    const directory = reports({
      "one.json": vitestReport([["src/a.test.ts", [500]]]),
      "two.json": vitestReport([["src/a.test.ts", [900]], ["src/a.test.ts", [100]]]),
      "other.json": { totals: { files: 2 } },
      "broken.json": "{not json",
    });
    const { timings, skipped } = mergeTestTimings(["one.json", "two.json", "other.json", "broken.json"].map((name) => join(directory, name)));
    expect(timings.files).toEqual({ "src/a.test.ts": 900 });
    expect(skipped.sort()).toEqual([join(directory, "broken.json"), join(directory, "other.json")]);
  });

  it("merges wall-clock reports from the file-timings reporter into wallFiles", () => {
    const directory = reports({});
    vi.stubEnv("PHAROS_VITEST_FILE_TIMINGS", join(directory, "nested", "vitest-file-timings-1.json"));
    const reporter = new FileTimingsReporter();
    const fakeModule = (moduleId: string, durations: Record<string, number>) => ({
      moduleId,
      diagnostic: () => ({ prepareDuration: 0, environmentSetupDuration: 0, setupDuration: 0, collectDuration: 0, duration: 0, ...durations }),
    }) as unknown as Parameters<FileTimingsReporter["onTestModuleEnd"]>[0];
    reporter.onTestModuleEnd(fakeModule(join(process.cwd(), "src/a.test.ts"), { prepareDuration: 40, environmentSetupDuration: 10, setupDuration: 50, collectDuration: 2_400, duration: 330 }));
    reporter.onTestModuleEnd(fakeModule(join(process.cwd(), "src/b.test.ts"), { collectDuration: 60 }));
    reporter.onTestRunEnd();
    timingReports.writeText(directory, "vitest-file-timings-2.json", JSON.stringify({
      kind: "pharos-vitest-file-timings",
      files: { "src/a.test.ts": 900, "src/c.test.ts": 1_250, "src/bad.test.ts": -1, "src/nan.test.ts": "slow" },
    }));
    timingReports.writeText(directory, "shard-1.json", JSON.stringify(vitestReport([["src/a.test.ts", [300]]])));
    const { timings, skipped } = mergeTestTimings(
      ["nested/vitest-file-timings-1.json", "vitest-file-timings-2.json", "shard-1.json"].map((name) => join(directory, name)),
    );
    expect(timings.files).toEqual({ "src/a.test.ts": 300 });
    expect(timings.wallFiles).toEqual({ "src/a.test.ts": 2_800, "src/b.test.ts": 100, "src/c.test.ts": 1_300 });
    expect(skipped).toEqual([]);
    expect(mergeTestTimings([join(directory, "shard-1.json")]).timings).not.toHaveProperty("wallFiles");
  });

  it("ignores missing, non-numeric and negative assertion durations", () => {
    expect(assertionDurations({ assertionResults: [
      { duration: 10 }, { duration: "20" }, { duration: -5 }, { duration: Number.NaN }, {}, { duration: 0 },
    ] })).toBe(30);
    expect(assertionDurations({})).toBe(0);
  });
});
