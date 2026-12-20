import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createTempRepoTracker } from "./helpers/test-state.ts";
import { runFocusedChecks } from "../maintenance/run-focused-checks.ts";
import { runPrStaticChecks } from "../maintenance/run-pr-static-checks.ts";
import { inspectPrCheckout, runPrChecks, type RunPrChecksOptions } from "../maintenance/run-pr-checks.ts";
import { writePrCheckReceipt, type PrCheckReceipt } from "../lib/pr-check-receipt.mts";
import { assertFaithfulResourceReport, assertRequiredResourceCases, decideV9Contagion, PR_QUEUE_CASES, QUEUE_CASES, RESOURCE_TEST_FILE, runV9ResourceLane } from "../maintenance/run-v9-resource-lane.ts";
import type * as ChangedFilesModule from "../lib/changed-files.mts";
import type * as CriticalOwnershipModule from "../lib/critical-ownership.mts";
import { RESOURCE_HARNESS_REVISION, RESOURCE_PHASES } from "../../worker/scripts/lib/v9-resource-policy";
import { V9_EVALUATION_BUILD_SOURCE_PATHS, runV9EvaluationBuildManifestGenerator as runManifest } from "../maintenance/generate-safety-score-v9-evaluation-build-manifest";

const fixture = vi.hoisted(() => ({ changedFiles: [] as string[], working: vi.fn<typeof ChangedFilesModule.collectGitPaths>() }));
vi.mock("../lib/changed-files.mts", async (importOriginal) => ({
  ...await importOriginal<typeof ChangedFilesModule>(),
  collectChangedFiles: () => fixture.changedFiles,
  collectGitPaths: fixture.working,
}));
vi.mock("../lib/critical-ownership.mts", async (importOriginal) => ({
  ...await importOriginal<typeof CriticalOwnershipModule>(),
  deriveBaseCriticalOwnership: () => new Map(),
}));

const baseSha = "b".repeat(40);
const headSha = "a".repeat(40);
const testEnv: NodeJS.ProcessEnv = { NODE_ENV: "test" };
const repoRoot = resolve(import.meta.dirname, "../..");
const temp = createTempRepoTracker("pharos-pr-checks");
const tempDirectory = () => temp.makeRoot();
afterEach(() => { vi.restoreAllMocks(); temp.cleanup(); });
const outputOf = (writer: { write: { mock: { calls: [string][] } } }) => writer.write.mock.calls.map(([chunk]) => chunk).join("");
const readText = (directory: string, name: string) => readFileSync(resolve(directory, name), "utf8");
const readJson = (directory: string, name: string) => JSON.parse(readText(directory, name));
const commandResult = (cmd: string, status = 0, output?: string) => ({
  status, aborted: false, output: output ?? (cmd.startsWith("git rev-parse") ? baseSha : cmd.startsWith("git show") ? "0" : ""),
});

const checkout = (treeClean = true, requestedHeadSha = headSha) => ({ headSha, requestedHeadSha, mergeBase: baseSha, treeClean });

function harness() {
  const receipts: PrCheckReceipt[] = [];
  const stdout = { write: vi.fn<(chunk: string) => unknown>() };
  const stderr = { write: vi.fn<(chunk: string) => unknown>() };
  const runCommandImpl = vi.fn(async (command: { cmd: string }) => commandResult(command.cmd));
  const runSecrets = vi.fn(async () => ({ ok: true, exitCode: 0, summary: "Trusted security clean." }));
  const selectPlanTestFiles = vi.fn(() => ["scripts/__tests__/command-runner.test.ts"]);
  const options: RunPrChecksOptions = {
    repoRoot,
    now: () => 0, stdout, stderr, runCommandImpl,
    runtimeVersions: () => ({ node: "24.16.0", npm: "11.13.0" }),
    inspectCheckout: () => checkout(),
    selectPlanTestFiles, runSecrets,
    writeReceipt: (receipt) => { receipts.push(receipt); return ".tmp/receipt.json"; },
  };
  return { options, receipts, stdout, stderr, runCommandImpl, runSecrets, selectPlanTestFiles,
    get receipt() { return receipts[0]; },
    get commands() { return runCommandImpl.mock.calls.map(([command]) => command.cmd); },
    run: (argv: readonly string[] = [`--base=${baseSha}`], env = testEnv) => runPrChecks(argv, env, options),
  };
}

let h: ReturnType<typeof harness>;
beforeEach(() => { fixture.changedFiles = ["worker/src/api/example.ts"]; h = harness(); });

describe("receipt explanation dispatch", () => {
  it("treats a missing receipt as a completed diagnostic, not readiness or a trigger to run checks", async () => {
    const root = tempDirectory();
    expect(await runPrChecks(["--explain-receipt"], testEnv, {
      ...h.options, repoRoot: root,
      inspectReceiptCheckout: () => ({ headSha, treeClean: true, baseRef: "origin/main" }),
    })).toBe(0);
    expect(outputOf(h.stdout)).toContain("Receipt: missing");
    expect(h.runCommandImpl).not.toHaveBeenCalled();
    expect(h.receipts).toEqual([]);
  });

  it("reports unreadable receipt evidence without overwriting it or falling through to the gate", async () => {
    const root = tempDirectory();
    const path = writePrCheckReceipt({
      schemaVersion: 1, node: "24.16.0", npm: "11.13.0", baseSha, headSha, treeClean: true,
      flags: {}, weakened: false, startedAt: "start", finishedAt: "finish", leaves: [], outcome: "passed",
    }, root);
    writeFileSync(path, "{invalid");
    expect(await runPrChecks(["--explain-receipt"], testEnv, {
      ...h.options, repoRoot: root,
      inspectReceiptCheckout: () => ({ headSha, treeClean: true, baseRef: "origin/main", localBaseSha: baseSha }),
    })).toBe(1);
    expect(outputOf(h.stderr)).toContain("Receipt explanation failed");
    expect(h.runCommandImpl).not.toHaveBeenCalled();
    expect(h.receipts).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("{invalid");
  });
});

describe("isolated V9 resource execution", () => {
  const contagion = "evaluates a bounded nine-scenario matrix within 256 MiB of old-space";
  const report = (cases: Array<{ title: string; status: string }>) => ({ testResults: [{ name: resolve(repoRoot, RESOURCE_TEST_FILE), assertionResults: cases }] });
  const pubBytes = { unit: "card", units: 396, largestUnitBytes: 85_123, unitLimitBytes: 106_404, streamedTotalBytes: 8_158_138, streamedTotalRegressionLimitBytes: 8_250_000, streamedTotalLimitBytes: 14_000_000 };
  const guardReport = (invocationId: string, publicationCycles: number) => ({
    schemaVersion: 1, invocationId, complete: true, diagnosticOnly: false, harnessRevision: RESOURCE_HARNESS_REVISION,
    profile: "compute", phaseManifest: "post-p2", violations: [], publicationCycles, policy: "unqualified", declaredPhases: [...RESOURCE_PHASES],
    stages: { bundle: { durationMs: 1000, builds: 2 }, setup: { durationMs: 2000, children: 1, failed: 0 }, live: { durationMs: 3000, children: 1, failed: 0 }, natural: { durationMs: 2500, children: 1, failed: 0 }, correctness: { durationMs: 1500, children: 2, failed: 0 } },
    runs: [{ violations: [],
      live: { status: 0, signal: null, reasons: [], phaseMaxima: Object.fromEntries(RESOURCE_PHASES.map((p) => [p, { postGcHeapBytes: 90 }])), correctness: { publicationBytes: pubBytes } },
      "hard-cap": { status: 0, signal: null, reasons: [], correctness: { publicationBytes: pubBytes } } }],
  });
  const pass = (titles: readonly string[]) => titles.map((title) => ({ title, status: "passed" }));
  const resourceChild = (dir: string, cycles: number, cmds: string[][] = [], envs: Array<Record<string, string> | undefined> = []) =>
    async (cmd: { args: readonly string[] }, extraEnv?: Record<string, string>) => {
      cmds.push([...cmd.args]); envs.push(extraEnv);
      if (cmd.args.includes("worker/scripts/measure-v9-resource.ts")) {
        writeFileSync(resolve(dir, "report.json"), JSON.stringify(guardReport(cmd.args.find((a) => a.startsWith("--invocation-id="))!.split("=")[1], cycles)));
      } else writeFileSync(resolve(dir, "vitest.json"), JSON.stringify(report(pass([contagion, ...QUEUE_CASES]))));
      return 0;
    };
  const runResource = (dir: string, options: Parameters<typeof runV9ResourceLane>[0]) =>
    runV9ResourceLane({ argv: [], outputDirectory: dir, resourceDirectory: dir, ...options });

  it("requires the independent named contagion pass, never an arbitrary pass count or optional capture", () => {
    const passed = pass([contagion, ...QUEUE_CASES]);
    expect(() => assertRequiredResourceCases(report([...passed, { title: "keeps the frozen same-capture production envelope within both byte budgets", status: "pending" }]))).not.toThrow();
    for (const status of ["pending", "skipped", "failed", "todo"]) expect(() => assertRequiredResourceCases(report([{ title: contagion, status }]))).toThrow(contagion);
    expect(() => assertRequiredResourceCases(report([{ title: "unrelated", status: "passed" }]))).toThrow(contagion);
    expect(() => assertRequiredResourceCases({ testResults: [] })).toThrow(contagion);
    const prPassed = pass([contagion, ...PR_QUEUE_CASES]);
    expect(() => assertRequiredResourceCases(report(prPassed), true, false)).not.toThrow();
    expect(() => assertRequiredResourceCases(report(prPassed))).toThrow(QUEUE_CASES.at(-1));
    expect(() => assertRequiredResourceCases(report([...passed, passed[0]]))).toThrow(contagion);
    expect(() => assertRequiredResourceCases(report(pass([contagion])), true, false, false)).not.toThrow();
    expect(() => assertRequiredResourceCases(report(passed), false, false, false)).toThrow("No required V9 resource cases selected");
  });

  it("removes stale evidence and fails closed when a launch produces no JSON", async () => {
    const dir = tempDirectory();
    writeFileSync(resolve(dir, "vitest.json"), JSON.stringify(report(pass([contagion]))));
    await expect(runResource(dir, { runCommand: async () => 0, env: {} })).rejects.toThrow();
  });

  it("rejects stale faithful reports and violations even when child statuses pass", () => {
    const faithful = { ...guardReport("previous-run", 2), policy: "qualified",
      appliedPolicy: { globalPostGcHeapBytes: 117440512, phaseLimitsBytes: Object.fromEntries(RESOURCE_PHASES.map((p) => [p, 100])) } };
    const check = (value: unknown = faithful, cycles = 2, id = "previous-run") => () => assertFaithfulResourceReport(value, id, cycles);
    expect(check(faithful, 2, "current-run")).toThrow("stale-resource-report");
    expect(check()).not.toThrow();
    expect(check(faithful, 1)).toThrow("resource-cycle-count-mismatch");
    expect(check({ ...faithful, publicationCycles: 1 }, 1)).not.toThrow();
    expect(check({ ...faithful, publicationCycles: 1 }, 2)).toThrow("resource-cycle-count-mismatch");
    for (const bad of [{ violations: [{ reason: "phase-budget-exceeded" }] }, { runs: [] }, { harnessRevision: "obsolete" },
      ...[[], ["phase"], RESOURCE_PHASES.slice(1), [...RESOURCE_PHASES].reverse(), [...RESOURCE_PHASES, "extra"]].map((declaredPhases) => ({ declaredPhases }))]) {
      expect(check({ ...faithful, ...bad })).toThrow();
    }
    expect(check({ ...faithful, runs: [{ ...faithful.runs[0], live: { ...faithful.runs[0].live, phaseMaxima: {} } }] })).toThrow("missing-resource-phase");
    const { appliedPolicy: _applied, ...unqualified } = faithful;
    expect(check({ ...unqualified, policy: "unqualified" })).not.toThrow();
    expect(check({ ...unqualified, policy: "qualified" })).toThrow("missing-applied-resource-policy");
    expect(check({ ...faithful, policy: "unqualified" })).toThrow("unqualified-resource-policy-applied");
    for (const mode of ["live", "hard-cap"] as const) {
      for (const invalid of [undefined, { publicationBytes: { ...pubBytes, largestUnitBytes: 106_405 } },
        { publicationBytes: { ...pubBytes, streamedTotalBytes: 8_250_001 } }, { publicationBytes: { ...pubBytes, streamedTotalBytes: 9_200_001 } }]) {
        expect(check({ ...faithful, runs: [{ ...faithful.runs[0], [mode]: { ...faithful.runs[0][mode], correctness: invalid } }] })).toThrow();
      }
      expect(check({ ...faithful, runs: [{ ...faithful.runs[0], [mode]: { ...faithful.runs[0][mode], status: null, signal: "SIGABRT" } }] })).toThrow();
    }
  });

  it("reports separate card-unit and streamed-total metrics without replacing natural memory status", async () => {
    const dir = tempDirectory();
    expect(await runResource(dir, { env: {}, runCommand: resourceChild(dir, 2) })).toBe(0);
    const summary = readText(dir, "summary.md");
    for (const t of ["| live | 396 | 85123 | 106404 | 8158138 | 8250000 | 14000000 |",
      "| hard-cap | 396 | 85123 | 106404 | 8158138 | 8250000 | 14000000 |",
      "Natural 128 MiB exit status: 0", 'policy: **"unqualified"**', "2 publication cycles", "Contagion: **passed**"]) expect(summary).toContain(t);
  });

  it("runs contagion only for a PR diff that reaches a contagion input and fails closed otherwise", () => {
    const noDiff = () => { throw new Error("must not read"); };
    for (const [base, list, pre, exp] of [
      [undefined, noDiff, undefined, { required: true, reason: "no-pr-base", changedFiles: [] }],
      [undefined, noDiff, "false", { required: true, reason: "no-pr-base", changedFiles: [] }],
      [baseSha, noDiff, "false", { required: false, reason: "no-contagion-inputs", changedFiles: [] }],
      [baseSha, noDiff, "true", { required: true, reason: "contagion-inputs", changedFiles: [] }],
      [baseSha, () => ["README.md"], "invalid", { required: false, reason: "no-contagion-inputs", changedFiles: ["README.md"] }],
      [baseSha, () => { throw new Error("git failed"); }, undefined, { required: true, reason: "diff-unavailable", changedFiles: [] }],
      [baseSha, () => [], undefined, { required: true, reason: "diff-unavailable", changedFiles: [] }],
      [baseSha, () => ["README.md", "src/app/page.tsx"], undefined, { required: false, reason: "no-contagion-inputs", changedFiles: ["README.md", "src/app/page.tsx"] }],
    ] as const) expect(decideV9Contagion(base, list, pre)).toEqual(exp);
    for (const f of ["shared/lib/safety-score-v9/contagion.ts", "shared/lib/safety-score-v9/evaluate-set.ts", "shared/lib/dependency-graph.ts",
      "shared/lib/strongly-connected-components.ts", "shared/data/safety-score-v9/methodology-policy-candidate-v1.json", "shared/types/safety-score-v9-facts.ts",
      "worker/src/lib/safety-score-v9/fact-set.ts", "worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts",
      "worker/scripts/lib/v9-resource-policy.ts", "package-lock.json", "worker/wrangler.heavy.toml"]) {
      expect(decideV9Contagion(baseSha, () => [f]), f).toMatchObject({ required: true, reason: "contagion-inputs" });
    }
  });

  it("skips the contagion step after a failed guard and records it as skipped", async () => {
    const dir = tempDirectory();
    const cmds: string[] = [];
    await expect(runResource(dir, { env: {}, runCommand: async (c) => { cmds.push(c.cmd); return 1; } })).rejects.toThrow();
    expect(cmds).toHaveLength(1);
    const skip = { required: false, reason: "skipped-after-failure", status: "skipped" };
    expect(readJson(dir, "report.json").lane).toMatchObject({ prContext: false, publicationCycles: 2, contagion: skip });
    expect(readJson(dir, "contagion.json")).toMatchObject(skip);
    expect(readText(dir, "summary.md")).toContain("Contagion: **skipped** (the guard measurement failed first)");
  });

  it.each([["README.md", false], ["shared/lib/safety-score-v9/evaluate-set.ts", true]] as const)("PR diff %s sets contagion=%s on 1 cycle", async (file, required) => {
    const dir = tempDirectory();
    const cmds: string[][] = [];
    expect(await runResource(dir, { env: { PR_BASE_SHA: baseSha }, listChangedFiles: () => [file], runCommand: resourceChild(dir, 1, cmds) })).toBe(0);
    expect([cmds.length, cmds[1].includes("-t"), cmds[0].includes("--publication-cycles=1")]).toEqual([2, !required, true]);
    const exp = { required, reason: required ? "contagion-inputs" : "no-contagion-inputs", status: required ? "passed" : "skipped", changedFiles: [file] };
    expect(readJson(dir, "report.json").lane).toMatchObject({ prContext: true, publicationCycles: 1, contagion: exp });
    const summary = readText(dir, "summary.md");
    expect(summary).toContain(required ? "Contagion: **passed**" : "Contagion: **skipped** (no contagion input changed)");
    if (!required) expect(summary).toContain("1 publication cycle");
  });

  it.each([
    [{}, 2, "no PR base (nightly/manual/local context)"],
    [{ PR_BASE_SHA: baseSha }, 1, "PR diff unavailable, so it fails closed"],
  ] as const)("labels passed contagion matrix (%j)", async (env, cycles, label) => {
    const dir = tempDirectory();
    expect(await runResource(dir, { env, listChangedFiles: () => { throw new Error("no diff"); }, runCommand: resourceChild(dir, cycles) })).toBe(0);
    const s = readText(dir, "summary.md");
    expect(s).toContain(`Contagion: **passed** (nine-scenario matrix; ${label}).`);
    expect(s).not.toContain("non-PR context");
  });

  it.each([["true", { PHAROS_V9_QUEUE_CONCURRENCY: "3" }, 0, true], ["false", {}, 0, true], ["true", { PHAROS_V9_RESOURCE_KEEP_BLOBS: "1" }, 0, false], ["true", {}, "crash", false], ["true", {}, 2, false]] as const)(
    "--part=guard flag=%s env=%j exit=%s pruned=%s", async (flag, extraEnv, exit, pruned) => {
      const dir = tempDirectory();
      const cmds: string[][] = [];
      const envs: Array<Record<string, string> | undefined> = [];
      const listChangedFiles = vi.fn(() => { throw new Error("no git"); });
      const req = flag === "true";
      const baseRun = resourceChild(dir, 1, cmds, envs);
      const p = runResource(dir, {
        argv: ["--part=guard"], listChangedFiles, env: { PR_BASE_SHA: baseSha, V9_CONTAGION_REQUIRED: flag, ...extraEnv },
        runCommand: async (c, e) => {
          if (c.args.includes("worker/scripts/measure-v9-resource.ts")) {
            const r = await baseRun(c, e);
            for (const f of ["live-1.sqlite", "live.mjs", "live-1.ndjson"]) writeFileSync(resolve(dir, f), "x");
            return r;
          }
          cmds.push([...c.args]); envs.push(e);
          if (exit === "crash") throw new Error("vitest crash");
          writeFileSync(resolve(dir, "vitest.json"), JSON.stringify(report(pass([contagion]))));
          return exit;
        },
      });
      if (exit === "crash") await expect(p).rejects.toThrow("vitest crash"); else expect(await p).toBe(exit);
      expect(listChangedFiles).not.toHaveBeenCalled();
      expect([cmds.length, cmds[0].includes("--deadline-seconds=240")]).toEqual([req ? 2 : 1, true]);
      if (req && exit === 0 && "PHAROS_V9_QUEUE_CONCURRENCY" in extraEnv) expect(envs[1]).toMatchObject({ PHAROS_V9_RESOURCE_PART: "guard", PHAROS_V9_RESOURCE_FAILURE_DIR: dir, PHAROS_V9_RESOURCE_SKIP_CONTAGION: "0", PHAROS_V9_QUEUE_CONCURRENCY: "3" });
      expect(readJson(dir, "report.json").lane).toMatchObject({ part: "guard", vitestDurationMs: req ? expect.any(Number) : null });
      expect(readJson(dir, "contagion.json")).toMatchObject({ part: "guard", required: req, status: exit === "crash" ? "failed" : req ? "passed" : "skipped" });
      const s = readText(dir, "summary.md");
      expect(s).not.toContain("Queue probes");
      expect(s).toContain(req ? "nine-scenario contagion matrix" : "skipped (no contagion input changed)");
      if (req && exit === 0) expect(s).toContain("nine-scenario matrix; preclassified by V9_CONTAGION_REQUIRED");
      if (exit === 2) expect(s).toContain("V9 resource lane failed: exit status 2");
      for (const f of ["live-1.sqlite", "live.mjs"]) expect(existsSync(resolve(dir, f)), f).toBe(!pruned);
      for (const f of ["report.json", "summary.md", "live-1.ndjson", "contagion.json"]) expect(existsSync(resolve(dir, f)), f).toBe(true);
    });

  it.each(["ok", "missing", "crash"] as const)("--part=queue mode=%s", async (mode) => {
    const dir = tempDirectory();
    for (const [f, v] of [["report.json", '{"guard":1}'], ["summary.md", "guard"], ["live-1.sqlite", "db"], ["live.mjs", "m"]] as const) writeFileSync(resolve(dir, f), v);
    const cmds: string[][] = [];
    const envs: Array<Record<string, string> | undefined> = [];
    const p = runResource(dir, {
      argv: ["--part=queue"], env: { PR_BASE_SHA: baseSha, PHAROS_V9_QUEUE_CONCURRENCY: "4" },
      runCommand: async (c, e) => {
        cmds.push([...c.args]); envs.push(e);
        if (mode === "crash") throw new Error("queue crash");
        writeFileSync(resolve(dir, "vitest.json"), JSON.stringify(report(pass(PR_QUEUE_CASES))));
        const cs = mode === "ok" ? ["343-none-default", "560-none-default", "343-eval-default", "343-commit-expiry-default"] : ["343-none-default"];
        const lines = cs.map((cohort) => JSON.stringify({ cohort, queueMs: 1200, parityMs: 600, shaMatch: true, peaks: { seed: { combined: 100 * 1048576, sampleCount: 12 } } }));
        if (mode === "missing") lines.push(JSON.stringify({ cohort: "560-none-default", shaMatch: false, missingTelemetry: true }), "{bad");
        writeFileSync(resolve(dir, "queue-telemetry.jsonl"), lines.join("\n"));
        return 0;
      },
    });
    if (mode === "ok") expect(await p).toBe(0);
    else await expect(p).rejects.toThrow(mode === "crash" ? "queue crash" : "Missing Queue telemetry: missing-telemetry:560-none-default");
    expect([cmds.length, cmds[0].includes("-t"), cmds[0].join(" ").includes("measure-v9-resource.ts")]).toEqual([1, true, false]);
    expect(envs[0]).toMatchObject({ PHAROS_V9_RESOURCE_PART: "queue", PHAROS_V9_RESOURCE_EXTENDED: "0", PHAROS_V9_RESOURCE_SKIP_CONTAGION: "1", PHAROS_V9_RESOURCE_FAILURE_DIR: dir, PHAROS_V9_QUEUE_CONCURRENCY: "4" });
    expect([existsSync(resolve(dir, "contagion.json")), readText(dir, "report.json"), readText(dir, "summary.md")]).toEqual([false, '{"guard":1}', "guard"]);
    for (const f of ["live-1.sqlite", "live.mjs"]) expect(existsSync(resolve(dir, f))).toBe(true);
    const ql = readJson(dir, "queue-lane.json");
    expect(ql).toMatchObject({ part: "queue", prContext: true, status: mode === "ok" ? 0 : 1 });
    const qs = readText(dir, "queue-summary.md");
    if (mode === "ok") { expect(ql.missingCohorts).toEqual([]); expect(qs).toContain("100.0 MiB"); }
    if (mode === "missing") { expect(ql.missingCohorts).toContain("missing-telemetry:560-none-default"); expect(qs).toContain("| 560-none-default | unavailable | unavailable | unavailable | unavailable | missing-telemetry |"); }
  });

  it("scopes V9_CONTAGION_REQUIRED, local guard deadline and invalid --part", async () => {
    for (const [argv, env, cycles, req] of [[["--part=guard"], { V9_CONTAGION_REQUIRED: "false" }, 2, true], [[], { PR_BASE_SHA: baseSha, V9_CONTAGION_REQUIRED: "false" }, 1, true], [[], { PR_BASE_SHA: baseSha, V9_CONTAGION_REQUIRED: "false", GITHUB_ACTIONS: "true" }, 1, false]] as const) {
      const dir = tempDirectory();
      const cmds: string[][] = [];
      expect(await runResource(dir, { argv, env, listChangedFiles: () => ["shared/lib/safety-score-v9/contagion.ts"], runCommand: resourceChild(dir, cycles, cmds) })).toBe(0);
      expect([cmds[0].includes("--deadline-seconds=300"), readJson(dir, "contagion.json").required]).toEqual([true, req]);
    }
    await expect(runResource(tempDirectory(), { argv: ["--part=bogus"], env: {} })).rejects.toThrow("--part must be one of");
  });

  it("keeps admission covered without probes under npm test despite ambient opt-in", () => {
    const dir = tempDirectory();
    execFileSync("npm", ["test", "--", RESOURCE_TEST_FILE, "--maxWorkers=1", "--no-file-parallelism", "--reporter=json", `--outputFile=${resolve(dir, "vitest.json")}`,
      "--coverage.enabled", "--coverage.include=worker/src/lib/safety-score-v9/resource-budget.ts", "--coverage.reporter=json", `--coverage.reportsDirectory=${dir}`], {
      cwd: repoRoot, encoding: "utf8", timeout: 60_000, stdio: "pipe",
      env: { ...process.env, PHAROS_V9_RESOURCE_LANE: "1", CONTAGION_MATRIX: "poison", SAFETY_SCORE_V9_RESOURCE_CAPTURE: "/missing/poison-capture.json" },
    });
    const cov = (readJson(dir, "coverage-final.json") as Record<string, { s: Record<string, number> }>)[resolve(repoRoot, "worker/src/lib/safety-score-v9/resource-budget.ts")];
    expect(cov && Object.values(cov.s).some((hits) => hits > 0)).toBe(true);
    const cases = readJson(dir, "vitest.json").testResults.flatMap((f: { assertionResults: Array<{ title: string; status: string }> }) => f.assertionResults);
    expect(cases.find((t: { title: string }) => t.title === "uses the codec expanded-byte ceiling and preserves unknown measurement")?.status).toBe("passed");
    for (const title of [contagion, "keeps the frozen same-capture production envelope within both byte budgets"]) {
      expect(["skipped", "pending"]).toContain(cases.find((t: { title: string }) => t.title === title)?.status);
    }
  }, 65_000);

  it("runs the resource lane once after ordinary tests settle and records its outcome", async () => {
    fixture.changedFiles = ["worker/src/lib/safety-score-v9/resource-budget.ts"];
    let testing = false;
    const calls: string[] = [];
    h.runCommandImpl.mockImplementation(async (c) => {
      if (c.cmd.startsWith("git ")) return commandResult(c.cmd);
      if (c.cmd.includes("npm run test:pr")) { testing = true; await Promise.resolve(); testing = false; }
      if (c.cmd === "npm run test:v9-resource") { expect(testing).toBe(false); calls.push(c.cmd); return commandResult(c.cmd, 1, "resource probe failed"); }
      return commandResult(c.cmd);
    });
    expect(await h.run()).toBe(1);
    expect(calls).toHaveLength(1);
    expect(h.receipt.leaves.filter((l) => l.id === "v9-resource")).toEqual([expect.objectContaining({ status: "failed", command: "npm run test:v9-resource" })]);
  });
});

it("summarizes failures across static pools and keeps focused success logs quiet", async () => {
  const file = "scripts/maintenance/__tests__/freeze-validation-archive.test.ts";
  const root = tempDirectory();
  const env = { ...testEnv, GITHUB_STEP_SUMMARY: resolve(root, "summary") };
  const { stdout, stderr } = h;
  const runCommandImpl = vi.fn(({ cmd }: { cmd: string }) => /lint:|doc-sync/.test(cmd)
    ? commandResult(cmd, 1, "Error: first | cause\n" + "x".repeat(4100) + "tail")
    : commandResult(cmd, 0, "noisy success"));
  const options = { stdout, stderr, env, runCommandImpl };
  expect(await runPrStaticChecks({ ...options, changedFiles: [file], argv: ["--base=HEAD"] })).toBe(1);
  const summary = readText(root, "summary");
  expect(summary).toContain("leaf | status | command | firstError");
  expect(summary).toContain("lint:changed | failed");
  expect(summary).toContain("check:doc-sync | failed | npm run check:doc-sync | Error: first \\| cause");
  stderr.write.mockClear();
  expect(await runFocusedChecks({ ...options, argv: ["--file", file] })).toBe(1);
  expect(outputOf(stdout)).not.toContain("noisy success");
  expect(outputOf(stderr)).toContain("tail");
  expect(outputOf(stderr)).toContain("FAILED: npm run check:doc-sync");
  const tests = runCommandImpl.mock.calls.find(([c]) => c.cmd.includes("vitest"))?.[0].cmd;
  expect(tests).toContain(file);
  expect(tests).toContain("--tagsFilter=!nightly");
});

const staticLeaf = (id: string, status: "passed" | "failed", details: object = {}) =>
  expect.objectContaining({ id: `pr-static:${id}`, status, ...details });

describe("readiness execution", () => {
  it("fails the inline registry plan on a stale runbook index", async () => {
    fixture.changedFiles = ["docs/doc-ownership.json"];
    const check = "npm run check:generated-artifacts -- --only=runbook-index";
    h.runCommandImpl.mockImplementation(async ({ cmd }) => commandResult(cmd, cmd === check ? 1 : 0));
    expect(await h.run()).toBe(1);
    expect(h.receipt.leaves).toContainEqual(expect.objectContaining({ command: check, status: "failed" }));
  });

  it.each([
    ["executes mixed-PR docs as static leaves and propagates a docs failure", "check:verified-doc-links"],
    ["propagates a failing router invariant from the shared docs command", "doc-ownership-invariants"],
  ])("%s", async (_name, failed) => {
    fixture.changedFiles = ["README.md", "src/app/page.tsx"];
    h.runCommandImpl.mockImplementation(async (command) =>
      commandResult(command.cmd, command.cmd.includes(failed === "doc-ownership-invariants" ? "pharos-change-contract.test.ts" : failed) ? 1 : 0));
    expect(await h.run()).toBe(1);
    expect(h.receipt.leaves).toEqual(expect.arrayContaining([
      staticLeaf(failed, "failed"),
    ]));
    if (failed === "check:verified-doc-links") {
      expect(h.receipt.leaves.filter((leaf) => leaf.id.startsWith("pr-static:"))).toEqual(expect.arrayContaining([
        staticLeaf("check:verified-doc-links", "failed"),
        staticLeaf("check:doc-sync", "passed"),
        staticLeaf("doc-ownership-invariants", "passed", { command: "npm exec -- vitest run scripts/__tests__/doc-ownership-registry.test.ts scripts/__tests__/pharos-change-contract.test.ts" }),
      ]));
      expect(h.runCommandImpl.mock.calls.filter(([command]) => command.cmd === "npm run check:doc-sync")).toHaveLength(1);
    }
    expect(h.receipt.outcome).toBe("failed");
  });

  it("plans every selected command and test partition without executing a gate", async () => {
    const coin = "shared/data/stablecoins/coins/a7a5-old-vector.json";
    fixture.changedFiles = [".github/workflows/deploy-cloudflare.yml"];
    fixture.working.mockReturnValueOnce([coin, ...fixture.changedFiles]);
    h.options.inspectCheckout = () => checkout(false);
    expect(await h.run(["--plan", `--base=${baseSha}`])).toBe(0);
    expect(h.commands.every((cmd) => cmd.startsWith("git "))).toBe(true);
    expect(h.runSecrets).not.toHaveBeenCalled();
    expect(fixture.working).toHaveBeenCalledWith({ kind: "working", includeUntracked: true }, { cwd: repoRoot });
    expect(h.selectPlanTestFiles).toHaveBeenCalledWith(baseSha, [...fixture.changedFiles, coin], testEnv);
    const output = outputOf(h.stdout);
    expect(output).toContain(headSha);
    expect(output).toContain("npm run check:test-corpus-budget");
    expect(output).toContain("npm run test:pr");
    expect(output).toContain("command-runner.test.ts");
    expect(output).toContain("CI partitions");
    expect(h.receipt.outcome).toBe("incomplete");
    expect(h.receipt.leaves.filter((leaf) => leaf.status !== "not-selected").every((leaf) => leaf.status === "skipped")).toBe(true);
  });

  it("fails Node 26 fast with mise guidance before refs or checks", async () => {
    h.options.runtimeVersions = () => ({ node: "26.10.0", npm: "12.2.0" });
    const inspect = vi.fn(h.options.inspectCheckout!);
    h.options.inspectCheckout = inspect;
    expect(await h.run([])).toBe(1);
    expect(h.runCommandImpl).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(h.runSecrets).not.toHaveBeenCalled();
    expect(outputOf(h.stderr)).toContain("mise settings add idiomatic_version_file_enable_tools node && mise install");
    expect(h.receipt.outcome).toBe("failed");
  });

  it("runs later independent leaves after both nonzero and thrown failures", async () => {
    h.runCommandImpl.mockImplementation(async (command) => {
      if (command.cmd.startsWith("git ")) return commandResult(command.cmd);
      if (command.cmd.includes("lint:changed")) return commandResult(command.cmd, 1, "> banner\nError: lint violation");
      if (command.cmd.includes("check:env-contract")) throw new Error("spawn ENOENT");
      return commandResult(command.cmd);
    });
    expect(await h.run()).toBe(1);
    expect(h.receipt.outcome).toBe("failed");
    expect(h.receipt.leaves).toEqual(expect.arrayContaining([
      staticLeaf("lint:changed", "failed", { firstError: "Error: lint violation" }),
      staticLeaf("check:env-contract", "failed", { firstError: "spawn ENOENT" }),
      staticLeaf("check:critical-coverage-completeness", "passed"),
      expect.objectContaining({ id: "pr-tests", status: "passed" }),
    ]));
    const output = outputOf(h.stdout);
    expect(output).toContain("failed | 0 | npm run lint:changed");
    expect(output).toContain("spawn ENOENT");
    expect(h.runSecrets).toHaveBeenCalledWith({ baseSha, headSha, repoRoot });
  });

  it.each([
    ["reports clean successful execution as passed in both the receipt and JSON", true],
    ["keeps dirty authoring checks executable but makes their receipt and JSON incomplete", false],
  ] as const)("%s", async (_name, treeClean) => {
    h.options.inspectCheckout = () => checkout(treeClean);
    expect(await h.run([`--base=${baseSha}`, "--json"])).toBe(0);
    const incompleteReasons = treeClean ? [] : ["dirty-worktree"];
    expect(h.receipt).toMatchObject({ treeClean, weakened: !treeClean,
      outcome: treeClean ? "passed" : "incomplete", incompleteReasons });
    expect(JSON.parse(outputOf(h.stdout))).toMatchObject({ status: h.receipt.outcome, incompleteReasons });
    if (!treeClean) {
      expect(h.receipt.leaves.some((leaf) => leaf.status === "passed")).toBe(true);
      expect(h.runSecrets).toHaveBeenCalledOnce();
      expect(h.stderr.write.mock.calls.at(-1)?.[0]).toContain("dirty-worktree");
    }
  });

  it("never conceals a failed leaf behind dirty-worktree incompleteness", async () => {
    h.options.inspectCheckout = () => checkout(false);
    h.runSecrets.mockResolvedValue({ ok: false, exitCode: 1, summary: "Secret scan failed." });
    expect(await h.run([`--base=${baseSha}`, "--json"])).toBe(1);
    const report = JSON.parse(outputOf(h.stdout));
    expect(h.receipt).toMatchObject({ outcome: "failed", incompleteReasons: ["dirty-worktree"] });
    expect(report.status).toBe(h.receipt.outcome);
  });

  it("marks filtered successful invocations incomplete", async () => {
    expect(await h.run([`--base=${baseSha}`, "--testNamePattern=one case", "--json"])).toBe(0);
    expect(h.receipt).toMatchObject({ weakened: true, outcome: "incomplete" });
    expect(h.commands.some((cmd) => cmd.includes("--testNamePattern=one case"))).toBe(true);
    const report = JSON.parse(outputOf(h.stdout));
    expect(report.status).toBe(h.receipt.outcome);
  });

  it("rejects forwarded test plan-only arguments before any check", async () => {
    expect(await h.run(["--plan-out=.tmp/plan.json"])).toBe(1);
    expect(h.runCommandImpl).not.toHaveBeenCalled();
    expect(h.runSecrets).not.toHaveBeenCalled();
    expect(h.receipt.outcome).toBe("failed");
  });

  it("rejects an explicit head different from the checkout and binds failure to actual HEAD", async () => {
    h.options.inspectCheckout = () => checkout(true, "c".repeat(40));
    expect(await h.run([`--base=${baseSha}`, "--head=other"])).toBe(1);
    expect(h.runSecrets).not.toHaveBeenCalled();
    expect(h.commands.every((cmd) => cmd.startsWith("git "))).toBe(true);
    expect(h.receipt).toMatchObject({ headSha, outcome: "failed" });
    expect(outputOf(h.stderr)).toContain("Tests inspect the checkout");
  });

  it("never delegates critical-owner tests to local coverage or emits a deferral override", async () => {
    fixture.changedFiles = ["worker/src/lib/evm-rpc.ts"];
    const assertNoDeferral = async (argv: string[], env = testEnv) => {
      const h = harness();
      await h.run(argv, env);
      const ran = (fragment: string): unknown[] | undefined => h.runCommandImpl.mock.calls.find(([command]) => command.cmd.includes(fragment));
      const testCall = ran("test:pr");
      const testCommand = testCall?.[0] as { extraEnv?: Record<string, string> } | undefined;
      expect(ran("coverage:critical")).toBeUndefined();
      expect(testCommand).toBeDefined();
      expect(testCommand?.extraEnv ?? {}).not.toHaveProperty("PR_TESTS_DEFER_CRITICAL_OWNERS");
      expect(testCall?.[1]).toHaveProperty("PHAROS_V9_RESOURCE_LANE", "0");
    };
    await assertNoDeferral([`--base=${baseSha}`, "--with-pages"]);
    await assertNoDeferral([`--base=${baseSha}`]);
    // The retired ambient flag may be inherited, but must not produce a lane override.
    await assertNoDeferral([`--base=${baseSha}`], { ...testEnv, PR_TESTS_DEFER_CRITICAL_OWNERS: "1" });
    fixture.changedFiles = ["worker/src/api/example.ts"];
    await assertNoDeferral([`--base=${baseSha}`]);
  });

  it("records classifier-selected Pages as deferred to CI without weakening a clean pass", async () => {
    fixture.changedFiles = ["worker/src/lib/evm-rpc.ts", "src/app/page.tsx"];
    expect(await h.run()).toBe(0);
    expect(h.commands.some((cmd) => /coverage:critical|check:pages-artifact/.test(cmd))).toBe(false);
    expect(h.receipt).toMatchObject({ weakened: false, outcome: "passed" });
    expect(h.receipt.leaves).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "pages-artifact", status: "deferred-to-ci" }),
    ]));
    expect(h.receipt.leaves.some((leaf) => leaf.id === "critical-coverage")).toBe(false);
    expect(h.runCommandImpl).toHaveBeenCalledWith(
      expect.objectContaining({ lane: "pr-static:check:critical-coverage-completeness" }),
      expect.objectContaining({ PR_BASE_SHA: baseSha, PR_HEAD_SHA: headSha }),
    );
  });
});

describe("local prepare execution", () => {
  it("collects independent prepare failures before later diagnostics without repair", async () => {
    const reason = "prepare failed";
    fixture.changedFiles = ["shared/data/stablecoins/canonical-order.json"];
    const prepare = ["test-corpus-budget", "incident-review-keys", "new-asset-evidence-packet", "safety-score-v9-evaluation-build"];
    const settled: string[] = [];
    const starts: string[][] = [];
    h.runCommandImpl.mockImplementation(async (command) => {
      if (command.cmd.startsWith("git ")) return commandResult(command.cmd);
      starts.push([...settled]);
      const id = prepare.find((id) => command.cmd.includes(id));
      if (!id) return commandResult(command.cmd);
      await Promise.resolve();
      settled.push(id);
      if (id === "incident-review-keys") throw new Error("spawn ENOENT");
      return commandResult(command.cmd, 1, reason);
    });
    expect(await h.run(["--base=moving-base", "--head=moving-head", "--with-pages", "--json"])).toBe(1);
    expect(starts).toEqual(starts.map((_, i) => prepare.slice(0, Math.min(i, prepare.length))));
    expect(settled).toEqual(prepare);
    expect(h.receipt).toMatchObject({ baseSha, headSha, outcome: "failed" });
    expect(h.receipt.leaves.filter((leaf) => prepare.includes(leaf.id)).map((leaf) => [leaf.id, leaf.status, leaf.firstError]))
      .toEqual(prepare.map((id) => [id, "failed", id === "incident-review-keys" ? "spawn ENOENT" : reason]));
    for (const id of ["pr-tests", "v9-resource", "pages-artifact", "gitleaks"]) {
      expect(h.receipt.leaves.find((leaf) => leaf.id === id)?.status).toBe("passed");
    }
    expect(JSON.parse(outputOf(h.stdout)).status).toBe("failed");
    expect(outputOf(h.stderr)).toContain("npm run generate:safety-score-v9-evaluation-build");
    for (const id of ["test-corpus-budget", "new-asset-evidence-packet"]) {
      expect(h.commands).toContain(`npm run check:${id} -- --base=${baseSha} --head=${headSha}`);
    }
    expect(h.commands.some((cmd) => /generate:|git (add|commit)|--(write|update|override)/.test(cmd))).toBe(false);
  });

  it.each([false, true])("refuses invalid manifest prerequisites read-only (missing: %s)", (missing) => {
    const root = tempDirectory();
    for (const path of V9_EVALUATION_BUILD_SOURCE_PATHS) {
      const file = resolve(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "{}");
    }
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
    runManifest([], root);
    const output = resolve(root, "shared/data/safety-score-v9/evaluation-build-manifest-v1.ts");
    runManifest(["--check"], root);
    const input = resolve(root, "shared/data/stablecoins/coins.worker-full.generated.json");
    if (missing) unlinkSync(input);
    else writeFileSync(input, '{"changed":true}');
    const bytes = () => [readFileSync(output), existsSync(input) ? readFileSync(input) : null];
    const before = bytes();
    expect(() => runManifest(["--check"], root))
      .toThrow(missing ? "Missing Safety Score v9 evaluation-build sources:" : "exit 1");
    expect(bytes()).toEqual(before);
  });
});

it("detects tracked and untracked dirt while respecting ignored files and overriding hidden-untracked configuration", () => {
  const directory = tempDirectory();
  const put = (path: string, text: string) => writeFileSync(resolve(directory, path), text);
  const isClean = () => inspectPrCheckout("HEAD", "HEAD", directory).treeClean;
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: directory, encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();
  git("init", "--quiet");
  put(".gitignore", "ignored.txt\n");
  put("tracked.txt", "committed\n");
  git("add", ".gitignore", "tracked.txt");
  git("-c", "user.name=Pharos test", "-c", "user.email=test@pharos.invalid", "commit", "--quiet", "-m", "fixture");
  git("config", "status.showUntrackedFiles", "no");
  expect(isClean()).toBe(true);
  put("ignored.txt", "ignored author fixture\n");
  expect(isClean()).toBe(true);
  put("untracked.txt", "uncommitted\n");
  expect(isClean()).toBe(false);
  unlinkSync(resolve(directory, "untracked.txt"));
  put("tracked.txt", "modified\n");
  expect(isClean()).toBe(false);
});
