import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createPrTestPlan, readPrTestPlan } from "../lib/pr-test-plan.mts";
import * as prTestSelection from "../lib/pr-test-selection.mts";
import { runPrTests } from "../maintenance/run-pr-tests";
import { classifyChangedFiles } from "../ci/classify-deploy-changes.ts";
import {
  buildPrCheckPlan,
  createLaneCommand,
} from "../maintenance/run-pr-checks.ts";
import { computeReceiptOutcome, explainPrCheckReceipt, writePrCheckReceipt, type PrCheckReceipt, type PrCheckReceiptLeaf, type PrReceiptCheckout } from "../lib/pr-check-receipt.mts";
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

  it("retains critical-owner files despite a retired coverage-deferral environment flag", () => {
    const spawn = selectingSpawn("worker/src/telegram/webhook/telegram-webhook-auth.ts\0");
    runPrTests({ env: { ...env, PR_TESTS_DEFER_CRITICAL_OWNERS: "1" }, spawn: spawn as never, planSelection: selection([]) });
    expect(spawn.mock.calls.find(([, args]) => args[0] === "run")?.[1])
      .toContain("worker/src/telegram/webhook/__tests__/telegram-webhook-auth.test.ts");
  });

  it("executes only the requested prepared files without rerunning selection or native Vitest sharding", () => {
    const path = planPath();
    const files = ["scripts/__tests__/run-pr-tests.test.ts", "scripts/__tests__/critical-ownership.test.ts"];
    const plan = createPrTestPlan("base", files);
    writeFileSync(path, JSON.stringify(plan));
    const spawn = selectingSpawn();
    expect(runPrTests({ argv: ["--base=base", "--shard=1/1", "--reporter=dot"], env: { ...env, PR_TEST_PLAN_FILE: path }, spawn: spawn as never })).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][1]).toEqual(["run", ...plan.shards[0], "--reporter=dot", "--tagsFilter=!nightly"]);
  });

  it("filters the nightly tier from every PR shard without dropping a caller's own tag filter", () => {
    const files = ["scripts/__tests__/run-pr-tests.test.ts", "scripts/__tests__/critical-ownership.test.ts"];
    const spawn = selectingSpawn();
    expect(runPrTests({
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

  it("uses the same deterministic partitions for local shards and prepared plans", () => {
    const path = planPath();
    const prepare = selectingSpawn();
    const shards = ["a", "b"].map((suffix) => Array.from({ length: 31 }, (_, index) =>
      `scripts/__tests__/${index + 100}${suffix}.test.ts`));
    const select = vi.spyOn(prTestSelection, "selectPrTestFiles").mockReturnValue(shards.flat());
    onTestFinished(() => { select.mockRestore(); });
    expect(runPrTests({ argv: ["--plan-out", path], env, spawn: prepare as never, planSelection: selection([]) })).toBe(0);
    expect(prepare.mock.calls.some(([, args]) => args[0] === "run")).toBe(false);
    const plan = readPrTestPlan(path);
    expect(plan.shards).toEqual(shards);
    for (const [index, files] of shards.entries()) {
      const spawn = selectingSpawn();
      expect(runPrTests({ argv: [`--shard=${index + 1}/2`], env, spawn: spawn as never, planSelection: selection([]) })).toBe(0);
      expect(spawn.mock.calls.find(([, args]) => args[0] === "run")?.[1]).toEqual(["run", ...files, "--tagsFilter=!nightly"]);
    }
  });

  it("plans a duration partition from nightly timings and ignores unusable timing evidence", () => {
    const files = ["scripts/__tests__/run-pr-tests.test.ts", "scripts/__tests__/critical-ownership.test.ts"];
    const timings = temporaryPath("timings.json");
    writeFileSync(timings, JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      files: Object.fromEntries(files.map((file) => [file, 2_000])),
    }));
    const path = planPath();
    expect(runPrTests({ argv: ["--plan-out", path, `--timings=${timings}`], env, spawn: selectingSpawn() as never, planSelection: selection(files) })).toBe(0);
    const planned = readPrTestPlan(path);
    expect(planned.partitionMode).toBe("duration");
    expect(planned.timingsGeneratedAt).toBeDefined();

    const stale = temporaryPath("stale.json");
    writeFileSync(stale, JSON.stringify({ version: 1, generatedAt: "2020-01-01T00:00:00.000Z", files: { "a.test.ts": 1_000 } }));
    const stalePlan = planPath();
    expect(runPrTests({ argv: ["--plan-out", stalePlan, "--timings", stale], env, spawn: selectingSpawn() as never, planSelection: selection(files) })).toBe(0);
    expect(readPrTestPlan(stalePlan).partitionMode).toBe("round-robin");
    expect(() => runPrTests({ argv: ["--timings", timings], env, spawn: selectingSpawn() as never, planSelection: selection(files) })).toThrow("--timings requires --plan-out");
  });

  it("keeps catalog owners alongside Vitest results on unresolved imports", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const spawn = selectingSpawn("shared/data/stablecoins/coins/usdc.json\0");
    const owner = "scripts/__tests__/stablecoin-catalog-sources.test.ts";
    try {
      expect(runPrTests({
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

  it("drops the doc invariant suites from the docs-driven selection only", () => {
    const docsOnly = planPath();
    expect(runPrTests({
      argv: ["--plan-out", docsOnly],
      env,
      spawn: vi.fn(() => ({ status: 0, stdout: "docs/testing.md\0", stderr: "" })) as never,
      planSelection: selection([]),
    })).toBe(0);
    const docsPlan = readPrTestPlan(docsOnly).shards.flat();
    expect(docsPlan).not.toContain(docOwnership);
    expect(docsPlan).not.toContain(changeContractTest);
    expect(docsPlan.length).toBeGreaterThan(0);

    // package.json is a non-doc source of the documentation declaration, so the
    // ratchet stays; every agent-hooks source is documentation, so the router
    // suite stays with the static-guards docs owner.
    const mixed = planPath();
    expect(runPrTests({
      argv: ["--plan-out", mixed],
      env,
      spawn: vi.fn(() => ({ status: 0, stdout: "docs/testing.md\0package.json\0", stderr: "" })) as never,
      planSelection: selection([]),
    })).toBe(0);
    const mixedPlan = readPrTestPlan(mixed).shards.flat();
    expect(mixedPlan).toContain(docOwnership);
    expect(mixedPlan).not.toContain(changeContractTest);

    // A changed test file is its own reason to run.
    const changedTest = planPath();
    expect(runPrTests({
      argv: ["--plan-out", changedTest],
      env,
      spawn: vi.fn(() => ({ status: 0, stdout: "docs/testing.md\0", stderr: "" })) as never,
      planSelection: selection([changeContractTest]),
    })).toBe(0);
    expect(readPrTestPlan(changedTest).shards.flat()).toContain(changeContractTest);
  });

  it("fails closed on missing/malformed plans, missing coordinates, and mismatched base/count", () => {
    const path = planPath();
    const spawn = selectingSpawn();
    const options = { env: { ...env, PR_TEST_PLAN_FILE: path }, spawn: spawn as never };
    expect(() => runPrTests({ ...options, argv: ["--shard=1/1"] })).toThrow();
    writeFileSync(path, "{}");
    expect(() => runPrTests({ ...options, argv: ["--shard=1/1"] })).toThrow();
    writeFileSync(path, JSON.stringify(createPrTestPlan("base", ["scripts/__tests__/run-pr-tests.test.ts"])));
    expect(() => runPrTests({ ...options, argv: [] })).toThrow("requires --shard");
    expect(() => runPrTests({ ...options, argv: ["--shard=2/2"] })).toThrow("does not match");
    expect(() => runPrTests({ ...options, argv: ["--base=other", "--shard=1/1"] })).toThrow("does not match");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects a plan whose explicit shards cannot cover the selection", () => {
    const path = planPath();
    writeFileSync(path, JSON.stringify({ version: 1, base: "base", fileCount: 2, shardCount: 1, shards: [[]] }));
    const spawn = selectingSpawn();
    expect(() => runPrTests({ argv: ["--shard=1/1"], env: { ...env, PR_TEST_PLAN_FILE: path }, spawn: spawn as never })).toThrow();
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

const passed: PrCheckReceiptLeaf = { id: "tests", command: "npm run test:pr", status: "passed", durationMs: 12 };

describe("PR verification receipts", () => {
  it("requires executed, unweakened selected leaves for a passing outcome", () => {
    expect(computeReceiptOutcome([passed], false)).toBe("passed");
    expect(computeReceiptOutcome([passed], true)).toBe("incomplete");
    expect(computeReceiptOutcome([passed, { ...passed, status: "skipped" }], false)).toBe("incomplete");
    expect(computeReceiptOutcome([passed, { ...passed, status: "not-selected" }], false)).toBe("passed");
  });

  it("retains any failed leaf, including in weakened runs", () => {
    for (const weakened of [false, true]) {
      expect(computeReceiptOutcome([passed, { ...passed, status: "failed", firstError: "Type error" }], weakened)).toBe("failed");
    }
  });

  it("writes a commit-bound receipt and replaces a previous passing proof on failure", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-"));
    try {
      const receipt = {
        schemaVersion: 1 as const, node: "24.16.0", npm: "11.13.0", baseSha: "b".repeat(40), headSha: "a".repeat(40),
        treeClean: true, flags: {}, weakened: false, startedAt: "2026-10-08T00:00:00.000Z", finishedAt: "2026-10-08T00:00:01.000Z",
        leaves: [passed], outcome: "passed" as const,
      };
      const path = writePrCheckReceipt(receipt, root);
      expect(path).toBe(join(root, ".tmp/pr-check-receipts", `${receipt.headSha}.json`));
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(receipt);
      writePrCheckReceipt({ ...receipt, leaves: [{ ...passed, status: "failed" }], outcome: "failed" }, root);
      expect(JSON.parse(readFileSync(path, "utf8")).outcome).toBe("failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("read-only receipt explanation", () => {
  const receipt: PrCheckReceipt = {
    schemaVersion: 1, node: "24.16.0", npm: "11.13.0", baseSha: "b".repeat(40), headSha: "a".repeat(40),
    treeClean: true, flags: { noFetch: false, forwardedTestArgs: [] }, weakened: false,
    startedAt: "2026-10-08T00:00:00.000Z", finishedAt: "2026-10-08T00:00:01.000Z",
    leaves: [passed, { id: "pages-artifact", command: "npm run check:pages-artifact", status: "deferred-to-ci", durationMs: 0 }],
    outcome: "passed",
  };
  const checkout: PrReceiptCheckout = {
    headSha: receipt.headSha, treeClean: true, baseRef: "origin/main", localBaseSha: receipt.baseSha,
  };

  it("explains a matching clean receipt without treating cached base or deferred lanes as a fresh remote proof", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      const path = writePrCheckReceipt(receipt, root);
      const before = readFileSync(path, "utf8");
      const output = explainPrCheckReceipt(checkout, root);
      expect(output).toContain(`Recorded HEAD: ${receipt.headSha}`);
      expect(output).toContain(`Recorded base: ${receipt.baseSha}`);
      expect(output).toContain("Recorded runtime: Node 24.16.0; npm 11.13.0");
      expect(output).toContain(`flags: ${JSON.stringify(receipt.flags)}`);
      expect(output).toContain("Recorded tree: clean; weakened: false; outcome: passed");
      expect(output).toContain("passed | tests | 12 | npm run test:pr");
      expect(output).toContain("deferred-to-ci | pages-artifact");
      expect(output).toContain("no local invalidation observed");
      expect(output).toContain("Remote-base freshness: unknown");
      expect(output).toContain("Next action: Hosted CI is the readiness authority");
      expect(output).toContain("GitHub must still pass the deferred lanes (pages-artifact)");
      expect(output).toContain("optional local diagnostics, not push authorization");
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports HEAD mismatch inside the current-HEAD receipt instead of trusting its filename", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      const path = writePrCheckReceipt(receipt, root);
      writeFileSync(path, JSON.stringify({ ...receipt, headSha: "c".repeat(40) }));
      const output = explainPrCheckReceipt(checkout, root);
      expect(output).toContain("HEAD mismatch");
      expect(output).toContain("Next action: Resolve the limitations above");
      expect(output).toContain("hosted CI is the readiness authority");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["current", "recorded"] as const)("invalidates evidence for a %s dirty tree", (dirty) => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      writePrCheckReceipt({ ...receipt, treeClean: dirty !== "recorded" }, root);
      const output = explainPrCheckReceipt({ ...checkout, treeClean: dirty !== "current" }, root);
      expect(output).toContain(dirty === "current" ? "Current dirty tree" : "Recorded dirty tree");
      expect(output).toContain("Next action: Resolve the limitations above");
      expect(output).toContain("focused authoring feedback");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("names every failed lane and its actionable error before recommending authoring feedback", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      writePrCheckReceipt({ ...receipt, outcome: "failed", leaves: [
        { ...passed, status: "failed", firstError: "Type error" },
        { ...passed, id: "docs", command: "npm run check:doc-sync", status: "failed", firstError: "Stale contract" },
      ] }, root);
      const output = explainPrCheckReceipt(checkout, root);
      expect(output).toContain("failed | tests | 12 | npm run test:pr | Type error");
      expect(output).toContain("Stale contract");
      expect(output).toContain("Next action: Fix every failed lane (tests, docs)");
      expect(output).toContain("hosted CI is the readiness authority");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports a missing current-HEAD receipt without substituting an older commit's receipt", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      writePrCheckReceipt({ ...receipt, headSha: "c".repeat(40) }, root);
      const output = explainPrCheckReceipt(checkout, root);
      expect(output).toContain(`Receipt: missing (${join(root, ".tmp/pr-check-receipts", `${checkout.headSha}.json`)})`);
      expect(output).toContain("Next action: run npm run check:pr for focused authoring feedback");
      expect(output).not.toContain("Recorded HEAD:");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("retains weakened, incomplete and skipped limitations instead of presenting passing leaves as proof", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      writePrCheckReceipt({ ...receipt, weakened: true, outcome: "incomplete", flags: { plan: true },
        incompleteReasons: ["dirty-worktree"], leaves: [{ ...passed, status: "skipped" }] }, root);
      const output = explainPrCheckReceipt(checkout, root);
      expect(output).toContain("Recorded weakened invocation");
      expect(output).toContain("Recorded incomplete outcome");
      expect(output).toContain("Recorded incomplete reasons: dirty-worktree");
      expect(output).toContain("Skipped lanes");
      expect(output).toContain("Recorded flags limit local diagnostic coverage");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports changed or unavailable local bases without claiming remote observation", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      writePrCheckReceipt(receipt, root);
      expect(explainPrCheckReceipt({ ...checkout, localBaseSha: "c".repeat(40) }, root))
        .toContain("Recorded base differs from the locally available base");
      expect(explainPrCheckReceipt({ ...checkout, localBaseSha: undefined }, root))
        .toContain("base identity cannot be compared");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("uses the existing schema parser and rejects invalid receipts without replacing them", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-receipt-explain-"));
    try {
      const path = writePrCheckReceipt(receipt, root);
      writeFileSync(path, '{"schemaVersion":2}');
      expect(() => explainPrCheckReceipt(checkout, root)).toThrow();
      expect(readFileSync(path, "utf8")).toBe('{"schemaVersion":2}');
    } finally { rmSync(root, { recursive: true, force: true }); }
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
