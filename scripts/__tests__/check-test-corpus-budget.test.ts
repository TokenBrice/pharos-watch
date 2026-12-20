import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_NEW_TEST_FILES,
  TEST_CORPUS_BUDGET_PATH,
  TEST_CORPUS_SLACK as SLACK,
  classifyTestCorpusPath,
  collectNetNewTestFiles,
  collectTrackedFiles,
  evaluateTestCorpusBudget,
  measureTestCorpus,
  runTestCorpusBudgetCheck,
  type TestCorpusMetrics,
} from "../ci/check-test-corpus-budget";
import { checkTestTier, collectTestTierViolations } from "../ci/check-test-tier";
import { collectNightlyTestFiles, NIGHTLY_TEST_TAG } from "../lib/nightly-test-tier.mts";
import { withTempRepo } from "./helpers/test-state";
import { assertionDurations, mergeTestTimings } from "../maintenance/build-test-timings.ts";
import FileTimingsReporter from "../test/vitest-file-timings-reporter.mts";

const roots: string[] = [];
const testFile = (name: string) => `shared/lib/__tests__/${name}.test.ts`;

function createRepo() {
  const root = mkdtempSync(join(tmpdir(), "pharos-test-corpus-"));
  roots.push(root);
  const git = (...args: string[]) => {
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
  };
  return { root, git, write, commit };
}

function headOf(root: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}

function capture() {
  return { text: "", write(value: string) { this.text += value; return true; } };
}

function check(root: string, argv: string[], stdout = capture(), stderr = stdout, env: NodeJS.ProcessEnv = { NODE_ENV: "test" }): number {
  return runTestCorpusBudgetCheck({ root, argv, stdout, stderr, env });
}

function metrics(overrides: Partial<TestCorpusMetrics> = {}): TestCorpusMetrics {
  return { testFiles: 0, testBytes: 0, testSupportFiles: 0, testSupportBytes: 0, fixtureBytes: 0, ...overrides };
}

const BUDGET: TestCorpusMetrics = metrics({ testFiles: 1, testBytes: 10, testSupportFiles: 1, testSupportBytes: 10, fixtureBytes: 10 });

function evaluateBudget(overrides: Partial<Parameters<typeof evaluateTestCorpusBudget>[0]>) {
  return evaluateTestCorpusBudget({ metrics: BUDGET, budget: BUDGET, addedTestFiles: [], ...overrides });
}

describe("test corpus metric classification", () => {
  it.each([
    ["worker/src/lib/__tests__/score.test.ts", "testFiles"],
    ["src/app/page.test.tsx", "testFiles"],
    ["scripts/__tests__/fixtures/report.spec.mjs", "testFiles"],
    ["shared/test-utils/mock-d1.ts", "testSupportFiles"],
    ["scripts/test-utils/d1.ts", "testSupportFiles"],
    ["worker/src/test-helpers/__shared/fixtures.ts", "testSupportFiles"],
    ["worker/src/__mocks__/satori-stub.ts", "testSupportFiles"],
    ["shared/lib/example.test-support.ts", "testSupportFiles"],
    ["shared/lib/example-test-support.ts", "testSupportFiles"],
    ["src/app/stablecoin/[id]/client-test-support.tsx", "testSupportFiles"],
    ["src/app/stablecoin/[id]/test-support.ts", "testSupportFiles"],
    ["scripts/__tests__/helpers/test-state.ts", "testSupportFiles"],
    // Any other JS/TS module under __tests__/ is support, whatever it is named.
    ["worker/src/cron/sync-stablecoins/__tests__/_fixtures.ts", "testSupportFiles"],
    ["shared/lib/__tests__/safety-score-v9-facts.fixture-support.ts", "testSupportFiles"],
    ["worker/src/cron/dex-liquidity/__tests__/scoring-test-builders.ts", "testSupportFiles"],
    ["src/components/status/__tests__/api-keys-panel-harness.tsx", "testSupportFiles"],
    ["worker/src/api/__tests__/api-keys.test-helpers.ts", "testSupportFiles"],
    ["scripts/__tests__/jsdom.d.ts", "testSupportFiles"],
    ["scripts/maintenance/__tests__/test_verify_coingecko_ids.py", "testFiles"],
    ["scripts/maintenance/__tests__/nested/test_case.py", "testFiles"],
    ["scripts/maintenance/test_runner.py", null],
    ["scripts/maintenance/__tests__/fixtures/freeze-validation-archive-fixtures.ts", "fixtureBytes"],
    ["worker/src/cron/reserve-adapters/__tests__/fixtures/usde.html", "fixtureBytes"],
    ["shared/lib/selector/__fixtures__/active-universe.json", "fixtureBytes"],
    ["worker/src/lib/score.ts", null],
    ["docs/testing.md", null],
  ])("classifies %s as %s", (path, bucket) => {
    expect(classifyTestCorpusPath(path)).toBe(bucket);
  });

  it("counts and sizes each bucket once and reports a tracked file it cannot size", () => {
    const sizes: Record<string, number> = {
      "/repo/a.test.ts": 100,
      "/repo/fixtures/x.json": 7,
      "/repo/test-utils/helper.ts": 3,
    };
    const snapshot = measureTestCorpus(
      ["a.test.ts", "fixtures/x.json", "test-utils/helper.ts", "src/app.ts"],
      { root: "/repo", sizeOf: (path) => {
        const size = sizes[path];
        if (size === undefined) throw new Error("missing");
        return size;
      } },
    );
    expect(snapshot.metrics).toEqual(metrics({ testFiles: 1, testBytes: 100, testSupportFiles: 1, testSupportBytes: 3, fixtureBytes: 7 }));
    expect(snapshot.unreadable).toEqual([]);

    const missing = measureTestCorpus(["a.test.ts", "gone.test.ts"], {
      root: "/repo",
      sizeOf: () => { throw new Error("ENOENT"); },
    });
    expect(missing.metrics).toEqual(metrics());
    expect(missing.unreadable).toEqual(["a.test.ts", "gone.test.ts"]);
  });
});

describe("test corpus budget", () => {
  const OVER: TestCorpusMetrics = { ...BUDGET, testFiles: 3, testBytes: 20 };

  it("fails each metric above its ceiling and names the action", () => {
    const findings = evaluateBudget({ metrics: OVER, addedTestFiles: ["a.test.ts", "b.test.ts", "c.test.ts"] });
    expect(findings.map((finding) => finding.code)).toEqual(["budget", "budget", "new-test-files"]);
    expect(findings[0].detail).toContain("testFiles: 3 > budget 1 (+2)");
    expect(findings[0].detail).toContain("owning suite");
    expect(findings[1].detail).toContain("testBytes: 20 > budget 10 (+10)");
    expect(findings[2].detail).toContain(`3 net new test files > cap ${MAX_NEW_TEST_FILES}`);
    expect(findings[2].detail).toContain("(3 added, 0 deleted)");
  });

  it("counts net new test files so a move or consolidation is not a new file", () => {
    const moved = evaluateBudget({ addedTestFiles: ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"], removedTestFiles: 2 });
    expect(moved.map((finding) => finding.code)).toEqual(["new-test-files"]);
    expect(moved[0].detail).toContain("3 net new test files > cap 2 (5 added, 2 deleted)");

    expect(evaluateBudget({ addedTestFiles: ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"], removedTestFiles: 3 })).toEqual([]);
  });

  it("anchors the limit to the frozen base so main being over budget never fails a flat PR", () => {
    const overMain: TestCorpusMetrics = { ...BUDGET, testFiles: 3 };
    const findings = evaluateBudget({ metrics: { ...BUDGET, testFiles: 4 }, baseMetrics: overMain });
    expect(findings.map((finding) => finding.code)).toEqual(["budget"]);
    expect(findings[0].detail).toContain("testFiles: 4 > limit 3 (budget 1, base 3) (+1)");

    expect(evaluateBudget({ metrics: overMain, baseMetrics: overMain })).toEqual([]);
  });

  it("fails a ceiling raise or a deleted budget file against the frozen base", () => {
    const raised = evaluateBudget({ budget: { ...BUDGET, testFiles: 5 }, baseBudget: BUDGET });
    expect(raised.map((finding) => finding.code)).toEqual(["ceiling-raise"]);
    expect(raised[0].detail).toContain("testFiles: ceiling raised 1 → 5 (+4) against the frozen base");
    expect(raised[0].detail).toContain("test-budget-override");

    const deleted = evaluateBudget({ baseBudget: BUDGET, budgetDeleted: true });
    expect(deleted.map((finding) => finding.code)).toEqual(["budget-deleted"]);
    expect(deleted[0].detail).toContain(TEST_CORPUS_BUDGET_PATH);
  });

  it("limits net PR growth independently of nightly slack and support limits", () => {
    const metrics = { ...BUDGET, testBytes: BUDGET.testBytes + 10_240 };
    expect(evaluateBudget({ metrics, baseMetrics: BUDGET })).toEqual([]);
    const over = evaluateBudget({
      metrics: { ...metrics, testBytes: metrics.testBytes + 1, testSupportFiles: 2 },
      budget: { ...BUDGET, testBytes: 99_999 }, baseMetrics: BUDGET,
    });
    expect(over.map(({ detail }) => detail)).toEqual([
      expect.stringContaining("+10241 > PR allowance +10240"), expect.stringContaining("testSupportFiles"),
    ]);
  });
});

describe("test corpus budget CLI", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("seeds with per-metric slack, ignores untracked copies and never raises a ceiling", () => {
    const { root, write, commit } = createRepo();
    write(testFile("a"), "x".repeat(40));
    write("shared/test-utils/helper.ts", "h");
    write("shared/lib/__tests__/fixtures/case.json", "{}");
    write("shared/lib/score.ts", "production");
    commit("base");
    write(testFile("untracked"), "ignored by the index");
    expect(collectTrackedFiles(root)).toContain(testFile("a"));
    expect(collectTrackedFiles(root)).not.toContain(testFile("untracked"));

    const output = capture();
    expect(check(root, ["--update"], output)).toBe(0);
    expect(output.text).toContain("testFiles: 5 (seeded)");
    const budget = readBudget(root);
    expect(budget.metrics).toEqual({
      testFiles: 1 + SLACK.testFiles,
      testBytes: 40 + SLACK.testBytes,
      testSupportFiles: 1 + SLACK.testSupportFiles,
      testSupportBytes: 1 + SLACK.testSupportBytes,
      fixtureBytes: 2 + SLACK.fixtureBytes,
    });
    rmSync(join(root, testFile("untracked")));

    // Growing the corpus inside the slack cannot move a ceiling; exceeding it must.
    write(testFile("b"), "y".repeat(SLACK.testBytes));
    commit("add a test");
    const grownCorpus = capture();
    expect(check(root, ["--update"], grownCorpus)).toBe(0);
    expect(grownCorpus.text).toContain(`testFiles: ${1 + SLACK.testFiles} (held)`);
    expect(readBudget(root).metrics.testFiles)
      .toBe(1 + SLACK.testFiles);

    rmSync(join(root, testFile("b")));
    rmSync(join(root, testFile("a")));
    commit("retire both tests");
    const lowered = capture();
    expect(check(root, ["--update"], lowered)).toBe(0);
    expect(lowered.text).toContain(`testFiles: ${SLACK.testFiles} (lowered from ${1 + SLACK.testFiles})`);
    expect(readBudget(root).metrics)
      .toEqual({
        testFiles: SLACK.testFiles,
        testBytes: SLACK.testBytes,
        testSupportFiles: 1 + SLACK.testSupportFiles,
        testSupportBytes: 1 + SLACK.testSupportBytes,
        fixtureBytes: 2 + SLACK.fixtureBytes,
      });
  });

  it("fails closed on an absent budget, on growth and on a missing PR base", () => {
    const { root, write, commit } = createRepo();
    write(testFile("a"), "x");
    commit("base");

    expect(() => check(root, ["--metrics-only"], capture())).toThrow("is missing; run `npm run test-corpus:update`");

    seedBudget(root, metrics());
    const grown = capture();
    const grownErr = capture();
    expect(check(root, ["--metrics-only"], grown, grownErr)).toBe(1);
    expect(grown.text).toContain("added test files: not evaluated (--metrics-only");
    expect(grownErr.text).toContain("[budget] testFiles: 1 > budget 0 (+1)");

    expect(() => check(root, [])).toThrow("need the frozen PR base");
  });

  it("requires a justified override above the net file cap", () => {
    const { root, write, commit } = createRepo();
    write(testFile("owner"), "x");
    write(testFile("retired"), "x");
    commit("base");
    const base = headOf(root);
    write(testFile("one"), "1");
    write(testFile("two"), "2");
    write("scripts/__tests__/test_three.py", "3");
    write("shared/lib/__tests__/builders.ts", "support, not a test file");
    rmSync(join(root, testFile("retired")));
    commit("add three test files, delete one");
    seedBudget(root, metrics({ testFiles: 10, testBytes: 1000, testSupportFiles: 10, testSupportBytes: 1000, fixtureBytes: 1000 }));

    const delta = collectNetNewTestFiles({ root, base });
    expect(delta.added).toEqual([
      "scripts/__tests__/test_three.py",
      testFile("one"),
      testFile("two"),
    ]);
    expect(delta.removed).toEqual([testFile("retired")]);

    const capped = capture();
    const cappedErr = capture();
    expect(check(root, [`--base=${base}`], capped, cappedErr)).toBe(0);
    expect(capped.text).toContain("added test files: net 2/2");
    expect(capped.text).toContain("(3 added, 1 deleted)");
    expect(cappedErr.text).toBe("");

    const overCapErr = capture();
    write(testFile("four"), "4");
    commit("add a fourth test file");
    expect(check(root, [`--base=${base}`], overCapErr)).toBe(1);
    expect(overCapErr.text).toContain("[new-test-files] 3 net new test files > cap 2 (4 added, 1 deleted)");

    expect(overCapErr.text).toMatch(/cross-model review.*test-budget-override.*Test-Budget-Justification:/);
    const budgetBefore = readBudget(root);
    const overridden = capture();
    const args = [`--base=${base}`, "--override"];
    expect(check(root, args)).toBe(1);
    const waive = (body: string) => check(root, args, overridden, capture(), { NODE_ENV: "test", TEST_BUDGET_PR_BODY: body });
    expect(waive("Test-Budget-Justification:  \r\nUnrelated")).toBe(1);
    expect(waive("Summary\nTest-Budget-Justification: Separate runtimes")).toBe(0);
    expect(overridden.text).toContain("1 justified waiver");
    expect(readBudget(root)).toEqual(budgetBefore);
  });

  it("holds a PR to the frozen base's ceilings and sizes, not to its own tree", () => {
    const { root, write, commit } = createRepo();
    write(testFile("a"), "x".repeat(40));
    // The base commits a ceiling below the corpus it measured: main is over budget.
    seedBudget(root, metrics());
    commit("base");
    const base = headOf(root);

    const flat = capture();
    expect(check(root, [`--base=${base}`], flat, capture())).toBe(0);
    expect(flat.text).toContain(`frozen base ${base}:`);
    expect(flat.text).toContain("test corpus budget: OK");

    // Raising the ceiling in the PR tree fails without the override label.
    seedBudget(root, metrics({ testFiles: 5, testBytes: 500 }));
    commit("raise the ceiling");
    const raisedErr = capture();
    expect(check(root, [`--base=${base}`], raisedErr)).toBe(1);
    expect(raisedErr.text).toContain("[ceiling-raise] testFiles: ceiling raised 0 → 5");

    expect(check(root, [`--base=${base}`, "--override"], capture(), capture(), {
      NODE_ENV: "test", TEST_BUDGET_JUSTIFICATION: "Approved reset",
    })).toBe(0);
  });

  it("sizes the frozen base from Git objects, not from the worktree", () => {
    const { root, write, commit } = createRepo();
    write(testFile("a"), "x".repeat(40));
    seedBudget(root, metrics({ testFiles: 1, testBytes: 100_000 }));
    commit("base");
    write(testFile("a"), "y".repeat(4_000));

    const out = capture();
    expect(check(root, ["--base=HEAD"], out)).toBe(0);
    expect(out.text).toContain("testBytes 4000");
    expect(out.text).toContain("PR delta +3960 bytes, PR headroom 6280 bytes");
    expect(out.text).toContain("testBytes 40");
  });

  it("checks recorded durations for added and modified PR tests only", () => {
    const { root, write, commit } = createRepo();
    const files = { [OWNER]: 10001, [SWEEP]: 20000, [testFile("new")]: 12000, [testFile("same")]: 13000, [testFile("tag")]: 14000 };
    seedBudget(root, metrics({ testFiles: 5 }));
    for (const path of [OWNER, SWEEP, testFile("same"), testFile("tag")]) write(path, "base");
    commit("base");
    write(OWNER, "edited");
    write(SWEEP, "edited");
    write(testFile("tag"), `it("slow", { tags: ["${NIGHTLY_TEST_TAG}"] }, fn)`);
    write(testFile("new"), "new");
    commit("head");
    const args = ["--base=HEAD~1", "--timings=times.json"];
    const record = () => write("times.json", JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), files }));
    record();
    const out = capture();
    expect(check(root, args, out)).toBe(1);
    expect(out.text).toContain(`${OWNER}: 10001 ms`);
    expect(out.text).toContain("new.test.ts: 12000 ms");
    files[OWNER] = 10000;
    files[testFile("new")] = 10000;
    record();
    expect(check(root, args)).toBe(0);
  });

  it("fails when the PR deletes the committed budget file", () => {
    const { root, write, commit } = createRepo();
    write(testFile("a"), "x".repeat(40));
    seedBudget(root, metrics({ testFiles: 1, testBytes: 40 }));
    commit("base");
    rmSync(join(root, TEST_CORPUS_BUDGET_PATH));
    write(testFile("b"), "y");
    commit("delete the budget");

    const deletedErr = capture();
    expect(check(root, ["--base=HEAD~1"], deletedErr)).toBe(1);
    expect(deletedErr.text).toContain("[budget-deleted]");
    expect(deletedErr.text).toContain("is deleted here");
  });

  it("rejects ambiguous flag combinations before touching the corpus", () => {
    const { root } = createRepo();
    for (const argv of [
      ["--update", "--override"],
      ["--update", "--base=origin/main"],
      ["--metrics-only", "--base=origin/main"],
      ["--nope"],
    ]) {
      expect(() => check(root, argv, capture())).toThrow();
    }
  });
});

function readBudget(root: string) {
  return JSON.parse(readFileSync(join(root, TEST_CORPUS_BUDGET_PATH), "utf8"));
}

function seedBudget(root: string, metrics: TestCorpusMetrics): void {
  const path = join(root, TEST_CORPUS_BUDGET_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 2, note: "fixture budget", metrics }, null, 2)}\n`);
}

const OWNER = "scripts/__tests__/owner.test.ts";
const SWEEP = "scripts/__tests__/corpus-sweep.nightly.test.ts";
const HEADER = "// Nightly tier: PR coverage retained by";

describe("nightly test tier guard", () => {
  it("discovers only *.nightly.test files under the executable roots", () => {
    withTempRepo("pharos-test-tier", {
      [OWNER]: "it(\"owner\", () => {});\n",
      [SWEEP]: `${HEADER} ${OWNER}\nit(\"sweep\", () => {});\n`,
      "src/__tests__/unit.spec.ts": "it(\"unit\", () => {});\n",
    }, (cwd) => expect(collectNightlyTestFiles(cwd)).toEqual([SWEEP]));
  });

  it("accepts a nightly file whose header names an existing PR-tier owner", () => {
    const violations = withTempRepo("pharos-test-tier", {
      [OWNER]: "it(\"owner\", () => {});\n",
      [SWEEP]: `${HEADER} ${OWNER}\nit(\"sweep\", () => {});\n`,
    }, (cwd) => collectTestTierViolations({ cwd, nightlyFiles: [SWEEP], safetyNet: [{ name: "ALWAYS_RUN_TEST_FILES", tests: [OWNER] }] }));
    expect(violations).toEqual([]);
  });

  it.each([
    ["no header", "it(\"sweep\", () => {});\n", "missing-pr-pointer"],
    ["self-referential header", `${HEADER} ${SWEEP}\nit(\"sweep\", () => {});\n`, "nightly-pr-pointer"],
    ...["docs/guide.md", "scripts/__tests__", "scripts/ci/unregistered.ts", "docs/outside.test.ts"]
      .map((path) => [path, `${HEADER} ${path}\n`, "invalid-pr-pointer-target"]),
    ["unknown PR-tier owner", `${HEADER} scripts/__tests__/absent.test.ts\nit(\"sweep\", () => {});\n`, "missing-pr-pointer-target"],
  ])("rejects a nightly file with %s", (_label, source, kind) => {
    const violations = withTempRepo("pharos-test-tier", {
      [OWNER]: "it(\"owner\", () => {});\n",
      [SWEEP]: source,
      "docs/guide.md": "guide",
      "docs/outside.test.ts": "",
      "scripts/ci/unregistered.ts": "",
    }, (cwd) => collectTestTierViolations({ cwd, nightlyFiles: [SWEEP], safetyNet: [] }));
    expect(violations.map((violation) => violation.kind)).toEqual([kind]);
  });

  it.each([
    ["a nightly file", [SWEEP], "it(\"sweep\", () => {});\n", "nightly-file-in-pr-tier"],
    ["a nightly-tagged case", [OWNER], `it("slow", { tags: ["${NIGHTLY_TEST_TAG}"] }, () => {});\n`, "nightly-case-in-pr-tier"],
    ["a nightly-tagged suite", [OWNER], `describe("slow", { tags: "${NIGHTLY_TEST_TAG}" }, () => {});\n`, "nightly-case-in-pr-tier"],
    ["a missing test", ["scripts/__tests__/absent.test.ts"], undefined, "missing-pr-tier-test"],
  ])("rejects %s in a PR-tier safety-net list", (_label, tests, source, kind) => {
    const files = source === undefined ? {} : { [tests[0]]: source };
    const violations = withTempRepo("pharos-test-tier", files, (cwd) => collectTestTierViolations({
      cwd,
      nightlyFiles: [],
      safetyNet: [{ name: "ALWAYS_RUN_TEST_FILES", tests }],
    }));
    expect(violations.map((violation) => violation.kind)).toEqual([kind]);
  });

  it("ignores a commented-out tag so prose cannot fail the guard", () => {
    const violations = withTempRepo("pharos-test-tier", {
      [OWNER]: "// tags: \"nightly\" once this sweeps the registry\nit(\"owner\", () => {});\n",
    }, (cwd) => collectTestTierViolations({ cwd, nightlyFiles: [], safetyNet: [{ name: "ALWAYS_RUN_TEST_FILES", tests: [OWNER] }] }));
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

const temporary: string[] = [];

function reports(files: Record<string, unknown>): string {
  const directory = mkdtempSync(join(tmpdir(), "pharos-test-timings-"));
  temporary.push(directory);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(directory, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, typeof contents === "string" ? contents : JSON.stringify(contents));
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
    for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it("sums assertion durations per file and rounds to 100 ms", () => {
    const directory = reports({
      "shard-1.json": vitestReport([["/repo/src/a.test.ts", [1_234, 566]], ["/repo/worker/b.test.ts", []]]),
      "shard-2.json": vitestReport([["/repo/scripts/c.test.ts", [95]]]),
      "nested/shard-3.json": vitestReport([["/repo/src/d.test.ts", [1_049]]]),
    });
    const { timings, skipped } = mergeTestTimings([join(directory, "shard-1.json"), join(directory, "shard-2.json"), join(directory, "nested/shard-3.json")], { cwd: "/repo" });
    expect(timings.version).toBe(1);
    expect(Number.isFinite(Date.parse(timings.generatedAt))).toBe(true);
    expect(timings.files).toEqual({
      "scripts/c.test.ts": 100,
      "src/a.test.ts": 1_800,
      "src/d.test.ts": 1_000,
      "worker/b.test.ts": 0,
    });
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
    // Worker prepare/environment, setup files, import and run all count.
    reporter.onTestModuleEnd(fakeModule(join(process.cwd(), "src/a.test.ts"), { prepareDuration: 40, environmentSetupDuration: 10, setupDuration: 50, collectDuration: 2_400, duration: 330 }));
    reporter.onTestModuleEnd(fakeModule(join(process.cwd(), "src/b.test.ts"), { collectDuration: 60 }));
    reporter.onTestRunEnd();
    writeFileSync(join(directory, "vitest-file-timings-2.json"), JSON.stringify({
      kind: "pharos-vitest-file-timings",
      files: { "src/a.test.ts": 900, "src/c.test.ts": 1_250, "src/bad.test.ts": -1, "src/nan.test.ts": "slow" },
    }));
    writeFileSync(join(directory, "shard-1.json"), JSON.stringify(vitestReport([["src/a.test.ts", [300]]])));
    const { timings, skipped } = mergeTestTimings(
      ["nested/vitest-file-timings-1.json", "vitest-file-timings-2.json", "shard-1.json"].map((name) => join(directory, name)),
    );
    expect(timings.files).toEqual({ "src/a.test.ts": 300 });
    expect(timings.wallFiles).toEqual({ "src/a.test.ts": 2_800, "src/b.test.ts": 100, "src/c.test.ts": 1_300 });
    expect(skipped).toEqual([]);
    // Assertion-only inputs keep the historical shape.
    expect(mergeTestTimings([join(directory, "shard-1.json")]).timings).not.toHaveProperty("wallFiles");
  });

  it("ignores missing, non-numeric and negative assertion durations", () => {
    expect(assertionDurations({ assertionResults: [
      { duration: 10 }, { duration: "20" }, { duration: -5 }, { duration: Number.NaN }, {}, { duration: 0 },
    ] })).toBe(30);
    expect(assertionDurations({})).toBe(0);
  });
});
