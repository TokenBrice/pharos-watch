import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createPrTestPlan, readPrTestPlan } from "../lib/pr-test-plan.mts";
import * as prTestSelection from "../lib/pr-test-selection.mts";
import { runPrStaticChecks } from "../maintenance/run-pr-static-checks";
import { runPrTests } from "../maintenance/run-pr-tests";
import { classifyChangedFiles } from "../ci/classify-deploy-changes.ts";
import {
  buildPrCheckPlan,
  createLaneCommand,
} from "../maintenance/run-pr-checks.ts";
import * as changeContract from "../lib/change-contract-routing.ts";
import {
  buildFocusedCheckPlan,
  runFocusedChecks,
  parseFocusedCheckArgs,
} from "../maintenance/run-focused-checks.ts";

const temporary: string[] = [];
function temporaryPath(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), "pharos-run-pr-plan-"));
  temporary.push(directory);
  return join(directory, name);
}
function planPath(): string {
  return temporaryPath("plan.json");
}
const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PR_BASE_SHA: "base" };
const docOwnership = "scripts/__tests__/doc-ownership-registry.test.ts";
const changeContractTest = "scripts/__tests__/pharos-change-contract.test.ts";

function selectingSpawn(changes = "") {
  return vi.fn((file: string, args: string[]) => ({ status: 0, stdout: file === "git" ? changes : args[0] === "list"
    ? "scripts/__tests__/run-pr-tests.test.ts\nscripts/__tests__/critical-ownership.test.ts\n" : "", stderr: "" }));
}
/** Inject a selection so the suite never builds the real import graph. */
function selection(files: string[]) {
  return () => ({ files, mode: "closure" as const });
}

describe("PR test runner prepared plans", () => {
  afterEach(() => { for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true }); });

  it("retains critical-owner files despite a retired coverage-deferral environment flag", async () => {
    const spawn = selectingSpawn("worker/src/telegram/webhook/telegram-webhook-auth.ts\0");
    await runPrTests({ env: { ...env, PR_TESTS_DEFER_CRITICAL_OWNERS: "1" }, spawn: spawn as never, planSelection: selection([]) });
    expect(spawn.mock.calls.find(([, args]) => args[0] === "run")?.[1])
      .toContain("worker/src/telegram/webhook/__tests__/telegram-webhook-auth.test.ts");
  });

  it("executes only the requested prepared files without rerunning selection or native Vitest sharding", async () => {
    const path = planPath();
    const files = ["scripts/__tests__/run-pr-tests.test.ts", "scripts/__tests__/critical-ownership.test.ts"];
    const plan = createPrTestPlan("base", files);
    writeFileSync(path, JSON.stringify(plan));
    const spawn = selectingSpawn();
    expect(await runPrTests({ argv: ["--base=base", "--shard=1/1", "--reporter=dot"], env: { ...env, PR_TEST_PLAN_FILE: path }, spawn: spawn as never })).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(expect.any(String), ["run", ...plan.shards[0], "--reporter=dot", "--tagsFilter=!nightly"],
      expect.objectContaining({ env: expect.objectContaining({ PR_TEST_PLAN_FILE: undefined }) }));
  });

  it("filters the nightly tier from every PR shard without dropping a caller's own tag filter", async () => {
    const files = ["scripts/__tests__/run-pr-tests.test.ts", "scripts/__tests__/critical-ownership.test.ts"];
    const spawn = selectingSpawn();
    expect(await runPrTests({
      argv: ["--base=base", "--shard=1/1", "--tagsFilter=network"],
      env,
      spawn: spawn as never,
      planSelection: selection(files),
    })).toBe(0);
    const args = spawn.mock.calls.find(([, spawnArgs]) => spawnArgs[0] === "run")![1];
    // `--tagsFilter` values apply with AND, so the appended filter narrows.
    expect(args).toContain("--tagsFilter=network");
    expect(args).toContain("--tagsFilter=!nightly");
  });

  it("uses the same deterministic partitions for local shards and prepared plans", async () => {
    const path = planPath();
    const prepare = selectingSpawn();
    const shards = ["a", "b"].map((suffix) => Array.from({ length: 31 }, (_, index) =>
      `scripts/__tests__/${index + 100}${suffix}.test.ts`));
    const select = vi.spyOn(prTestSelection, "selectPrTestFiles").mockReturnValue(shards.flat());
    onTestFinished(() => { select.mockRestore(); });
    expect(await runPrTests({ argv: ["--plan-out", path], env, spawn: prepare as never, planSelection: selection([]) })).toBe(0);
    expect(prepare.mock.calls.some(([, args]) => args[0] === "run")).toBe(false);
    const plan = readPrTestPlan(path);
    expect(plan.shards).toEqual(shards);
    for (const [index, files] of shards.entries()) {
      const spawn = selectingSpawn();
      expect(await runPrTests({ argv: [`--shard=${index + 1}/2`], env, spawn: spawn as never, planSelection: selection([]) })).toBe(0);
      expect(spawn.mock.calls.find(([, args]) => args[0] === "run")?.[1]).toEqual(["run", ...files, "--tagsFilter=!nightly"]);
    }
  });

  it("plans a duration partition from nightly timings and ignores unusable timing evidence", async () => {
    const files = ["scripts/__tests__/run-pr-tests.test.ts", "scripts/__tests__/critical-ownership.test.ts"];
    const timings = temporaryPath("timings.json");
    writeFileSync(timings, JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      files: Object.fromEntries(files.map((file) => [file, 2_000])),
    }));
    const path = planPath();
    expect(await runPrTests({ argv: ["--plan-out", path, `--timings=${timings}`], env, spawn: selectingSpawn() as never, planSelection: selection(files) })).toBe(0);
    const planned = readPrTestPlan(path);
    expect(planned.partitionMode).toBe("duration");
    expect(planned.timingsGeneratedAt).toBeDefined();

    const stale = temporaryPath("stale.json");
    writeFileSync(stale, JSON.stringify({ version: 1, generatedAt: "2020-01-01T00:00:00.000Z", files: { "a.test.ts": 1_000 } }));
    const stalePlan = planPath();
    expect(await runPrTests({ argv: ["--plan-out", stalePlan, "--timings", stale], env, spawn: selectingSpawn() as never, planSelection: selection(files) })).toBe(0);
    expect(readPrTestPlan(stalePlan).partitionMode).toBe("round-robin");
    await expect(runPrTests({ argv: ["--timings", timings], env, spawn: selectingSpawn() as never, planSelection: selection(files) })).rejects.toThrow("--timings requires --plan-out");
  });

  it("keeps catalog owners alongside Vitest results on unresolved imports", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const spawn = selectingSpawn("shared/data/stablecoins/coins/usdc.json\0");
    const owner = "scripts/__tests__/stablecoin-catalog-sources.test.ts";
    try {
      expect(await runPrTests({
        argv: ["--base=base"],
        env,
        spawn: spawn as never,
        planSelection: () => ({ files: [owner], mode: "data-only", fallback: "1 unresolved local specifier" }),
      })).toBe(0);
    } finally {
      stderr.mockRestore();
    }
    expect(spawn.mock.calls.some(([, args]) => args[0] === "list")).toBe(true);
    const run = spawn.mock.calls.find(([, args]) => args[0] === "run")![1].slice(1);
    expect(run).toContain("scripts/__tests__/critical-ownership.test.ts");
    expect(run).toContain(owner);
  });

  it.each([
    ["docs/testing.md", [], [docOwnership, changeContractTest]],
    ["docs/testing.md\0package.json", [], [changeContractTest]],
    ["docs/testing.md", [changeContractTest], [docOwnership]],
    ["docs/testing.md\0package.json", [changeContractTest], []],
  ] as const)("runs each invariant once and propagates failures for %s (%j)", async (changes, affected, remaining) => {
    const path = planPath();
    await runPrTests({ argv: ["--plan-out", path], env, spawn: selectingSpawn(changes) as never, planSelection: selection([...affected]) });
    const planned = readPrTestPlan(path).shards.flat();
    expect(planned.length).toBeGreaterThan(0);
    const ran: string[] = [];
    const guards = (base: string) => runPrStaticChecks({
      argv: ["--group=guards", "--base", base], changedFiles: changes.split("\0"),
      env: { ...env, PR_TEST_PLAN_FILE: path }, stdout: { write: vi.fn() }, stderr: { write: vi.fn() },
      runCommandImpl: async (cmd) => {
        if (cmd.scriptName !== "doc-ownership-invariants") return 0;
        ran.push(...cmd.args.slice(4));
        return 1;
      },
    });
    await expect(guards("other")).rejects.toThrow("does not match");
    expect(await guards("base")).toBe(remaining.length ? 1 : 0);
    expect(ran).toEqual(remaining);
    expect([...planned.filter((file) => [docOwnership, changeContractTest].includes(file)), ...ran].sort())
      .toEqual([docOwnership, changeContractTest]);
  });

  it("fails closed on missing/malformed plans, missing coordinates, and mismatched base/count", async () => {
    const path = planPath();
    const spawn = selectingSpawn();
    const options = { env: { ...env, PR_TEST_PLAN_FILE: path }, spawn: spawn as never };
    await expect(runPrTests({ ...options, argv: ["--shard=1/1"] })).rejects.toThrow();
    writeFileSync(path, "{}");
    await expect(runPrTests({ ...options, argv: ["--shard=1/1"] })).rejects.toThrow();
    writeFileSync(path, JSON.stringify(createPrTestPlan("base", ["scripts/__tests__/run-pr-tests.test.ts"])));
    await expect(runPrTests({ ...options, argv: [] })).rejects.toThrow("requires --shard");
    await expect(runPrTests({ ...options, argv: ["--shard=2/2"] })).rejects.toThrow("does not match");
    await expect(runPrTests({ ...options, argv: ["--base=other", "--shard=1/1"] })).rejects.toThrow("does not match");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects a plan whose explicit shards cannot cover the selection", async () => {
    const path = planPath();
    writeFileSync(path, JSON.stringify({ version: 1, base: "base", fileCount: 2, shardCount: 1, shards: [[]] }));
    const spawn = selectingSpawn();
    await expect(runPrTests({ argv: ["--shard=1/1"], env: { ...env, PR_TEST_PLAN_FILE: path }, spawn: spawn as never })).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });
});

const localDefault = { withPages: false };
const optedIn = { withPages: true };

describe("local PR check orchestration", () => {
  it("selects only the preflight and docs lanes for docs-only changes", () => {
    const changedFiles = ["docs/testing.md"];

    expect(buildPrCheckPlan(changedFiles, classifyChangedFiles(changedFiles), localDefault)).toEqual([
      "test-corpus-budget", "incident-review-keys", "new-asset-evidence-packet",
      "classifier-smoke",
      "gitleaks",
      "verified-doc-links",
      "agent-guides",
      "doc-corpus-budget",
      "route-context-budgets",
      "doc-sync",
      "doc-ownership-invariants",
    ]);
  });

  it("delegates mixed docs checks to the static plan instead of separate local lanes", () => {
    const changedFiles = ["README.md", "src/app/page.tsx"];
    const plan = buildPrCheckPlan(changedFiles, classifyChangedFiles(changedFiles), optedIn);

    expect(plan).toEqual([
      "test-corpus-budget", "incident-review-keys", "new-asset-evidence-packet",
      "classifier-smoke",
      "gitleaks",
      "pr-static",
      "pr-tests",
      "pages-artifact",
    ]);
  });

  it("defers the classifier-selected Pages lane to CI unless opted in", () => {
    const changedFiles = ["src/app/page.tsx"];
    const classification = classifyChangedFiles(changedFiles);
    expect(classification).toMatchObject({ pagesArtifactRequired: true });

    const plan = buildPrCheckPlan(changedFiles, classification, localDefault);
    expect(plan).not.toContain("pages-artifact");
    expect(buildPrCheckPlan(changedFiles, classification, optedIn).at(-1)).toBe("pages-artifact");
  });

  it("selects resource probes only for V9 impact and fails closed when classification is unavailable", () => {
    const changedFiles = ["worker/src/lib/safety-score-v9/resource-budget.ts"];
    const classification = classifyChangedFiles(changedFiles);
    expect(buildPrCheckPlan(changedFiles, classification, localDefault)).toContain("v9-resource");
    const { v9ResourceRequired: _required, ...unclassified } = classification;
    expect(buildPrCheckPlan(changedFiles, unclassified, localDefault)).toContain("v9-resource");
    expect(buildPrCheckPlan(changedFiles, { ...classification, v9ResourceRequired: false }, localDefault))
      .not.toContain("v9-resource");
  });

  it("scopes the gitleaks and classifier smokes to the requested base..head range", () => {
    const context = {
      base: "origin/main",
      forwardedTestArgs: [],
      head: "HEAD",
      resolvedBaseSha: "91c2702677808b4380fe5dfde1bf5c09b570d2f0",
    };

    const gitleaks = createLaneCommand("gitleaks", context);
    expect(gitleaks.cmd).toContain("--local-trusted");
    expect(gitleaks.cmd).toContain(`--base=${context.resolvedBaseSha}`);
    expect(gitleaks.cmd).toContain("--head=HEAD");

    const classifier = createLaneCommand("classifier-smoke", context);
    expect(classifier.extraEnv).toMatchObject({
      DEPLOY_BASE_SHA: "origin/main",
      DEPLOY_EVENT_NAME: "push",
      DEPLOY_HEAD_SHA: "HEAD",
    });
  });
});

function writer() {
  const write = vi.fn<(chunk: string) => unknown>();
  return {
    output: () => write.mock.calls.map(([chunk]) => chunk).join(""),
    write,
  };
}

describe("focused checks", () => {
  it.each(["--base", "--base-ref"])("accepts %s and both head spellings", (baseFlag) => {
    for (const headFlag of ["--head", "--head-ref"]) {
      expect(parseFocusedCheckArgs([baseFlag, "base", headFlag, "head"])).toMatchObject({ base: "base", head: "head" });
    }
  });

  it("rejects conflicting range spellings and selection modes", () => {
    for (const argv of [
      ["--base", "one", "--base-ref", "two"],
      ["--head", "one", "--head-ref", "two"],
      ["--file", "README.md", "--base-ref", "one"],
    ]) expect(() => parseFocusedCheckArgs(argv)).toThrow("cannot be used together");
  });

  it("synthesizes domain baselines without broad structural or ignored projection checks", () => {
    for (const path of ["worker/src/cron/sync-yield-data.ts", "shared/data/stablecoins/coins/usdc-circle.json", "scripts/ci/check-env-contract.ts"]) {
      const commands = buildFocusedCheckPlan([path]).checks.map((check) => check.command);
      expect(commands).toContain("npm run check:doc-sync");
      expect(commands).not.toContain("npm run check:structural");
      expect(commands).not.toContain("npm run check:generated-artifacts");
      for (const command of commands.filter((command) => command.startsWith("npm run check:generated-artifacts"))) {
        const ids = command.split(" ").filter((argument) => argument.startsWith("--only="))
          .flatMap((argument) => argument.slice("--only=".length).split(","));
        for (const id of ["stablecoin-catalog", "postman", "openapi", "stablecoin-client-projections"]) {
          expect(ids).not.toContain(id);
        }
      }
    }
    for (const path of ["worker/wrangler.toml", "worker/wrangler.heavy.toml", "docs/worker-infrastructure.md"]) {
      expect(buildFocusedCheckPlan([path]).checks.map((check) => check.command)).toContain("npm run check:doc-sync");
    }
  });

  it("gives generic Worker and shared runtime changes baseline compiler and lint obligations", () => {
    const worker = "worker/src/lib/safe-error-message.ts";
    expect(buildFocusedCheckPlan([worker]).checks.map((check) => check.command)).toEqual(expect.arrayContaining([
      `npm run lint:changed -- --file ${worker}`, "npm run typecheck:worker",
    ]));
    expect(buildFocusedCheckPlan(["shared/lib/format.ts"]).checks.map((check) => check.command)).toEqual(expect.arrayContaining([
      "npm run lint:changed -- --file shared/lib/format.ts", "npm run typecheck", "npm run typecheck:worker",
    ]));
  });

  it("rejects explicit paths outside the repository before running checks", async () => {
    const runCommandImpl = vi.fn();
    await expect(runFocusedChecks({
      argv: ["--file", resolve(process.cwd(), "..", "outside.ts")],
      runCommandImpl,
      stdout: writer(),
      stderr: writer(),
    })).rejects.toThrow("explicit path resolves outside repository");
    expect(runCommandImpl).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports incomplete routing before any checks (planOnly=%s)", async (planOnly) => {
    const runCommandImpl = vi.fn();
    const stdout = writer();
    const warning = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(runFocusedChecks({
        argv: ["--file", "src/app/page.tsx", "--file", "worker/new-runtime/producer.ts", "--json", ...(planOnly ? ["--plan-only"] : [])],
        runCommandImpl,
        stdout,
        stderr: writer(),
      })).resolves.toBe(1);
      expect(JSON.parse(stdout.output())).toMatchObject({
        status: "routing-incomplete",
        unmappedPaths: ["worker/new-runtime/producer.ts"],
        planOnly,
        lanes: expect.arrayContaining([expect.objectContaining({ status: "skipped" })]),
      });
      expect(runCommandImpl).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    ["--staged"], ["--staged", "--plan-only"],
    ["--base", "frozen-base"], ["--base", "frozen-base", "--plan-only"],
    [], ["--plan-only"],
  ])("fails closed for unmapped Git-selected paths with %j", async (...selection) => {
    const readChangedFiles = vi.spyOn(changeContract, "readChangedFiles").mockReturnValue(["worker/new-runtime/producer.ts"]);
    const runCommandImpl = vi.fn();
    const stdout = writer();
    try {
      expect(await runFocusedChecks({
        argv: [...selection, "--json"], runCommandImpl, stdout, stderr: writer(),
      })).toBe(1);
      expect(JSON.parse(stdout.output())).toMatchObject({
        status: "routing-incomplete", unmappedPaths: ["worker/new-runtime/producer.ts"],
      });
      expect(runCommandImpl).not.toHaveBeenCalled();
    } finally {
      readChangedFiles.mockRestore();
    }
  });

  it.each([false, true])("distinguishes empty no-check plans from verification (planOnly=%s)", async (planOnly) => {
    const stdout = writer();
    const runCommandImpl = vi.fn();
    const readChangedFiles = vi.spyOn(changeContract, "readChangedFiles").mockReturnValue([]);
    expect(await runFocusedChecks({
      argv: ["--json", ...(planOnly ? ["--plan-only"] : [])],
      runCommandImpl, stdout, stderr: writer(),
    })).toBe(0);
    expect(JSON.parse(stdout.output())).toMatchObject({
      status: "intentional-no-check", unmappedPaths: [], checks: [], planOnly,
    });
    expect(runCommandImpl).not.toHaveBeenCalled();
    readChangedFiles.mockRestore();
  });

  it("emits a machine-readable plan with lane fields", async () => {
    const stdout = writer();
    const stderr = writer();

    await expect(runFocusedChecks({
      argv: ["--file", "src/components/query-error-notice.tsx", "--plan-only", "--json"],
      stderr,
      stdout,
    })).resolves.toBe(0);

    const report = JSON.parse(stdout.output()) as Record<string, unknown>;
    expect(report).toMatchObject({
      changedFiles: ["src/components/query-error-notice.tsx"],
      planOnly: true,
      status: "planned",
    });
    const checks = report.checks as Array<{ command: string; source: string }>;
    expect(checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "npm run lint:changed -- --file src/components/query-error-notice.tsx", source: "baseline" }),
      expect.objectContaining({ command: "npm run typecheck", source: "baseline" }),
      expect.objectContaining({
        command: expect.stringMatching(/^npx vitest run .*query-error-notice\.test\.tsx.* --tagsFilter=!nightly$/),
        source: "pr-test-selection",
      }),
    ]));
    expect(checks.some((check) => check.command === "npm run check:structural")).toBe(false);
    expect(report.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "npm run typecheck",
        durationMs: expect.any(Number),
        failureTail: "",
        id: "npm run typecheck",
        status: "skipped",
      }),
    ]));
    expect(stderr.output()).toContain("[check:focused]");
  });

  it("reports every failing command and its output tail without aborting siblings", async () => {
    const stdout = writer();
    const stderr = writer();
    const runCommandImpl = vi.fn(async () => ({
      status: 9,
      aborted: false,
      output: "first line\nlast actionable line",
    }));

    await expect(runFocusedChecks({
      argv: ["--file", "src/components/query-error-notice.tsx"],
      runCommandImpl: runCommandImpl as never,
      stderr,
      stdout,
    })).resolves.toBe(1);

    expect(runCommandImpl.mock.calls.length).toBeGreaterThan(1);
    expect(stderr.output()).toContain("[check:focused] FAILED: npm run lint:changed");
    expect(stderr.output()).toContain("last actionable line");
  });
});
