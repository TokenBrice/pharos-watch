import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { execFileSync, spawnSync } from "node:child_process";
import { appendGateSummary, compactResults, laneLeaf } from "../lib/gate-lanes.mts";
import { withEnv, withTempRepo } from "./helpers/test-state";
import { summarize } from "../ci/summarize-pr-failures.ts";
import {
  GIT_IGNORED_TRACKED_COMMAND,
  PR_DOC_COMMANDS,
  PR_LANES,
  PR_PREPARE_BUDGET_SECONDS,
  buildPrLaneCommandArgs,
  getPrLane,
  requiresIncidentReviewKeysCheck,
  requiresNewAssetEvidencePacketCheck,
  selectInlineDocCommands,
} from "../lib/pr-lanes.mts";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { buildWorkerStablecoinCatalog } from "../build-data/generate-worker-stablecoin-catalog";
import {
  buildPrWorkflowMatrix,
  computePrepareWorkspaceFlags,
  formatPrWorkflowOutputs,
  planPrTests,
  runClassify,
  runPrecheck,
} from "../maintenance/generate-pr-workflow-matrix.ts";
import { classifyChangedFiles } from "../ci/classify-deploy-changes.ts";
import { collectModuleSpecifiers, type PrImportGraph } from "../lib/pr-import-graph.mts";
import { readPrTestPlan } from "../lib/pr-test-plan.mts";

const stepSchema = z.object({
  name: z.string().optional(), id: z.string().optional(), uses: z.string().optional(), run: z.string().optional(),
  if: z.string().optional(), "continue-on-error": z.boolean().optional(),
  with: z.record(z.string(), z.unknown()).default({}), env: z.record(z.string(), z.string()).default({}),
});
const workflowSchema = z.object({ jobs: z.record(z.string(), z.object({
  steps: z.array(stepSchema),
  "timeout-minutes": z.union([z.number(), z.string()]).optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  outputs: z.record(z.string(), z.string()).optional(),
  strategy: z.object({ matrix: z.string() }).passthrough().optional(),
})) });
const actionSchema = z.object({ runs: z.object({ steps: z.array(stepSchema) }) });
const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW = workflowSchema.parse(parseYaml(readFileSync(resolve(REPO_ROOT, ".github/workflows/pull-request-checks.yml"), "utf8")));
const SETUP_WORKSPACE = actionSchema.parse(parseYaml(readFileSync(resolve(REPO_ROOT, ".github/actions/setup-workspace/action.yml"), "utf8")));
const missingWorkspaceTools = [
  spawnSync("bash", ["-c", "(( BASH_VERSINFO[0] >= 4 ))"]).status === 0 ? null : "Bash 4+",
  /GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "") ? null : "GNU tar",
  spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0 ? null : "zstd",
].filter(Boolean);

describe("PR lane manifest", () => {
  it("preserves measured leaf durations in green and failed step summaries and artifacts", () => {
    withTempRepo("leaf-timings", {}, (dir) => {
      const result = join(dir, "results.json");
      const summary = join(dir, "step.md");
      withEnv("PHAROS_STATIC_RESULTS", result, () => withEnv("npm_lifecycle_event", "check:pr:static", () => {
        appendGateSummary(summary, [
          { id: "ok", command: "first", status: "passed", durationMs: 37, failureTail: "" },
          { id: "bad", command: "second", status: "failed", durationMs: 8, failureTail: "Error: failed" },
        ]);
      }));
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject([
        { id: "ok", exitCode: 0, durationMs: 37 }, { id: "bad", exitCode: 1, durationMs: 8 },
      ]);
      const markdown = readFileSync(summary, "utf8");
      expect(markdown).toContain("ok | passed | 37 | first");
      expect(markdown).toContain("bad | failed | 8 | second");
    });
  });

  it("keeps every failing leaf ahead of noisy output within the UTF-8 budget", () => {
    const log = "\x1b[31mFAIL src/a.test.ts > fails\x1b[0m\n" + "Error: 🔥".repeat(500);
    const leaf = laneLeaf("tests", "npm test", 2, log);
    expect(leaf.failedTests).toEqual(["src/a.test.ts > fails"]);
    expect(laneLeaf("a", "a", 1, Array.from({ length: 40 }, (_, i) => "error " + i).join("\n")).errorLines).toHaveLength(20);
    const results = Array.from({ length: 10 }, (_, i) => ({
      lane: "tests-" + i, durationMs: 10, status: "failed" as const, leaves: [leaf],
    }));
    for (const output of [compactResults(results), summarize(results, true), summarize(results, false)]) {
      expect(Buffer.byteLength(output)).toBeLessThan(5000);
      expect(output).not.toContain("\x1b");
      expect(output).toContain("tests-9");
    }
  });

  it("preserves the shard exit through tee and reads its artifact without a GitHub token", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-digest-"));
    try {
      writeFileSync(join(dir, "npm"), "#!/bin/sh\necho 'FAIL Example > broken'\necho 'AssertionError: mismatch' >&2\nexit 7\n", { mode: 0o755 });
      const script = WORKFLOW.jobs.validation.steps.find((step) => step.name === "Run manifest lane")!.run!;
      const result = spawnSync("bash", ["-e", "-c", script], { encoding: "utf8", env: {
        NODE_ENV: "test", PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, PR_LANE_ID: "tests", PR_LANE_SHARD: "2", PR_LANE_SHARD_COUNT: "3",
      } });
      expect(result.status, result.stderr).toBe(7);
      const json = execFileSync(process.execPath, ["scripts/ci/summarize-pr-failures.ts", "--dir", dir, "--json"], { encoding: "utf8" });
      expect(JSON.parse(json)).toMatchObject([{ lane: "tests-2", status: "failed", leaves: [
        { exitCode: 7, cmd: "npm run test:pr -- --shard=2/3", failedTests: ["Example > broken"] },
      ] }]);

      // Green runs upload no lane-result-* artifacts; --run checks completed status and exits cleanly without downloading.
      writeFileSync(join(dir, "gh"), "#!/bin/sh\nif [ \"$1\" = \"run\" ] && [ \"$2\" = \"view\" ]; then printf '{\"status\":\"completed\",\"conclusion\":\"success\",\"jobs\":[]}'; exit 0; fi\nexit 1\n", { mode: 0o755 });
      const greenEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
      expect(execFileSync(process.execPath, ["scripts/ci/summarize-pr-failures.ts", "--run", "42"], { encoding: "utf8", env: greenEnv }).trim())
        .toBe("All PR lanes passed (no failure artifacts).");
      expect(execFileSync(process.execPath, ["scripts/ci/summarize-pr-failures.ts", "--run", "42", "--json"], { encoding: "utf8", env: greenEnv }).trim())
        .toBe("[]");
      // In-progress runs must not be mislabeled as passed.
      writeFileSync(join(dir, "gh"), "#!/bin/sh\nif [ \"$1\" = \"run\" ] && [ \"$2\" = \"view\" ]; then printf '{\"status\":\"in_progress\",\"conclusion\":null,\"jobs\":[]}'; exit 0; fi\nexit 1\n", { mode: 0o755 });
      expect(execFileSync(process.execPath, ["scripts/ci/summarize-pr-failures.ts", "--run", "42"], { encoding: "utf8", env: greenEnv }).trim())
        .toBe("Workflow run 42 is in_progress (no failed jobs yet).");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("is the workflow matrix source of truth", () => {
    expect(PR_LANES.map((lane) => lane.id)).toEqual([
      "preflight", "v9-resource-guard", "v9-resource-queue", "static-guards", "static-typed-lint", "og-render-check", "tests", "static-compile", "pages-artifact", "gate",
    ]);
    const prepare = WORKFLOW.jobs.prepare;
    const validation = WORKFLOW.jobs.validation;
    const generator = prepare.steps.find((step) => step.id === "matrix");
    expect(generator?.run).toMatch(/^node [^\n]*generate-pr-workflow-matrix\.ts --matrix$/);
    expect(generator?.env.PAGES_OG_RENDER_CHECK).toBe("${{ steps.classify.outputs.pages_og_render_check }}");
    expect(generator?.env.V9_RESOURCE_REQUIRED).toBe("${{ steps.classify.outputs.v9_resource_required }}");
    expect(prepare.outputs?.matrix).toBe("${{ steps.matrix.outputs.matrix }}");
    expect(prepare.outputs?.v9_contagion_required).toBe("${{ steps.classify.outputs.v9_contagion_required }}");
    expect(Object.keys(WORKFLOW.jobs)).toEqual(["secrets", "prepare", "validation", "pages-artifact", "pr-gate"]);
    expect(WORKFLOW.jobs["pr-gate"].needs).toEqual(["secrets", "prepare", "validation", "pages-artifact"]);
    expect(Object.keys(prepare.outputs ?? {})).toEqual([
      "docs_only", "docs_inline_succeeded", "domain_tier", "matrix", "pages_critical_css_full_pass",
      "pages_artifact_required", "v9_contagion_required",
      "workspace_artifact_name", "workspace_has_node_modules",
    ]);
    expect(validation.needs).toBe("prepare");
    expect(validation.strategy?.matrix).toBe("${{ fromJSON(needs.prepare.outputs.matrix) }}");
    const runner = validation.steps.find((step) => step.env.PR_LANE_ID === "${{ matrix.lane }}");
    expect(runner?.run).toContain("generate-pr-workflow-matrix.ts --run");
    expect(runner?.run).toContain("summarize-pr-failures.ts --record");
    const validationUpload = validation.steps.find((step) => String(step.with.name).startsWith("lane-result-"));
    expect(validationUpload?.if).toBe("${{ failure() }}");
    const gateSteps = WORKFLOW.jobs["pr-gate"].steps;
    expect(gateSteps[0]?.if).toBeUndefined();
    for (const diagnostic of gateSteps.slice(1)) {
      expect(diagnostic.if).toBe("${{ failure() }}");
      expect(diagnostic["continue-on-error"]).toBe(true);
    }
    expect(gateSteps.some((step) => step.run?.includes("summarize-pr-failures.ts --dir"))).toBe(true);
    expect(prepare.steps.find((step) => step.id === "bootstrap-history")?.if).toBe("${{ steps.classify.outputs.docs_only != 'true' || steps.classify.outputs.pages_artifact_required == 'true' }}");
    expect(prepare.steps.find((step) => step.id === "publish-workspace")?.if).toBe("${{ steps.classify.outputs.docs_only != 'true' || steps.classify.outputs.pages_artifact_required == 'true' }}");
    expect(runner?.env.PR_LANE_SHARD).toBe("${{ matrix.shard }}");
    expect(runner?.env.PR_LANE_SHARD_COUNT).toBe("${{ matrix.shardCount }}");
    expect(runner?.env.V9_CONTAGION_REQUIRED).toBe("${{ needs.prepare.outputs.v9_contagion_required }}");
  });

  it("keeps docs-only checks inline without scheduling validation jobs", () => {
    expect(buildPrWorkflowMatrix({ docsOnly: true }).include).toEqual([]);
    const docs = WORKFLOW.jobs.prepare.steps.find((step) => step.id === "docs");
    expect(docs?.env).toMatchObject({
      PR_LANE_ID: "docs-inline", PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
    });
    expect(selectInlineDocCommands(["docs/testing.md"])).toEqual([...PR_DOC_COMMANDS, GIT_IGNORED_TRACKED_COMMAND]);
    expect(selectInlineDocCommands(["docs/doc-ownership.json"])).toEqual([
      ...PR_DOC_COMMANDS,
      GIT_IGNORED_TRACKED_COMMAND,
      { id: "doc-artifacts", program: "npm", args: ["run", "check:generated-artifacts", "--", "--only=runbook-index"] },
    ]);
    expect(PR_DOC_COMMANDS.map((command) => command.id)).toEqual([
      "verified-doc-links", "agent-guides", "doc-sync",
      "doc-ownership-invariants",
    ]);
    const invariants = PR_DOC_COMMANDS.find((command) => command.id === "doc-ownership-invariants");
    expect(invariants?.args).toEqual([
      "exec", "--", "vitest", "run",
      "scripts/__tests__/doc-ownership-registry.test.ts",
      "scripts/__tests__/pharos-change-contract.test.ts",
    ]);
  });

  it.each([1, 4, 10])("generates %i planned test shards in the validation matrix", (testShards) => {
    const selection = {
      docsOnly: false, testShards,
    };
    const matrix = buildPrWorkflowMatrix(selection).include;
    expect(matrix.filter((entry) => entry.lane === "tests")).toEqual(
      Array.from({ length: testShards }, (_, index) => ({
        lane: "tests", shard: index + 1, shardCount: testShards, timeout: 15,
      })),
    );
    expect(matrix.filter((entry) => entry.lane.startsWith("v9-resource"))).toEqual([
      { lane: "v9-resource-guard", timeout: 8 },
      { lane: "v9-resource-queue", timeout: 8 },
    ]);
    // max-parallel: 16 starts matrix jobs in order. Resource, guard, and
    // typed-lint lanes stay ahead of the test shards; static-compile lands last.
    expect(matrix.slice(0, 4).map((entry) => entry.lane)).toEqual([
      "v9-resource-guard", "v9-resource-queue", "static-guards", "static-typed-lint",
    ]);
    expect(matrix.at(-1)).toEqual({ lane: "static-compile", timeout: 20 });
    expect(matrix.map((entry) => entry.lane)).not.toContain("docs");
    expect(matrix).toHaveLength(testShards + 5);
    expect(buildPrWorkflowMatrix({ ...classifyChangedFiles(["README.md", "src/app/page.tsx"]), testShards }).include
      .map((entry) => entry.lane)).not.toContain("docs");
    const outputs = Object.fromEntries(formatPrWorkflowOutputs(selection).trim().split("\n").map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), JSON.parse(line.slice(separator + 1))];
    }));
    expect(outputs).toEqual({ matrix: { include: matrix } });
  });

  it.each([
    { name: "V9-impact", files: ["shared/lib/safety-score-v9/engine.ts"], v9: true, og: false },
    { name: "OG-impact", files: ["scripts/lib/social-card-render.ts"], v9: false, og: true },
    { name: "unrelated", files: ["src/components/header.tsx"], v9: false, og: false },
  ])("selects conditional lanes for $name changes through the classifier", ({ files, v9, og }) => {
    const classification = classifyChangedFiles(files);
    const matrix = buildPrWorkflowMatrix({ ...classification, ogRenderCheckRequired: classification.pagesOgRenderCheck, testShards: 4 }).include;
    expect(matrix.filter((entry) => entry.lane.startsWith("v9-resource")).map((entry) => entry.lane))
      .toEqual(v9 ? ["v9-resource-guard", "v9-resource-queue"] : []);
    expect(matrix.filter((entry) => entry.lane === "og-render-check")).toEqual(og ? [{ lane: "og-render-check", timeout: 10 }] : []);
  });

  it("declares report-only lane budgets below each job timeout", () => {
    expect(Object.fromEntries(PR_LANES.map((lane) => [lane.id, lane.budgetSeconds ?? null]))).toEqual({
      preflight: null,
      "v9-resource-guard": 180,
      "v9-resource-queue": 200,
      "static-guards": 120,
      "static-typed-lint": 120,
      "og-render-check": 120,
      tests: 200,
      "static-compile": 140,
      "pages-artifact": 200,
      gate: null,
    });
    expect(PR_LANES.map((lane) => lane.timeoutMinutes)).toEqual([15, 8, 8, 20, 20, 10, 15, 20, 20, 5]);
    for (const [lane, job] of [["preflight", "secrets"], ["pages-artifact", "pages-artifact"], ["gate", "pr-gate"]] as const) {
      expect(getPrLane(lane).timeoutMinutes).toBe(WORKFLOW.jobs[job]["timeout-minutes"]);
    }
    for (const lane of PR_LANES) {
      if (lane.budgetSeconds === undefined) continue;
      // A budget is reporting evidence, not a kill switch: an over-budget lane
      // must still have time left to finish inside its own timeout.
      expect(lane.budgetSeconds, lane.id).toBeLessThan(lane.timeoutMinutes * 60);
    }
    // `prepare` is a workflow job, so its budget lives beside the manifest.
    expect(PR_PREPARE_BUDGET_SECONDS).toBe(90);
  });

  it("uses the same strict commands for local and sharded execution", () => {
    const gitleaks = getPrLane("preflight").commands.find((command) => command.id === "gitleaks");
    const tests = getPrLane("tests").commands[0];
    expect(gitleaks?.args).toContain("--range");
    expect(gitleaks?.args).not.toContain("--lenient-platform");
    expect(buildPrLaneCommandArgs(tests, { base: "base", shard: 2, shardCount: 3 })).toEqual([
      "run", "test:pr", "--", "--base=base", "--shard=2/3",
    ]);
    expect(buildPrLaneCommandArgs(tests, { base: "base" })).toEqual([
      "run", "test:pr", "--", "--base=base",
    ]);
    // npm swallows bare `--base=` flags; the separator is what delivers them.
    expect(buildPrLaneCommandArgs(getPrLane("static-compile").commands[0], { base: "base", head: "HEAD" })).toEqual([
      "run", "check:pr:static", "--", "--group=compile", "--base=base", "--head=HEAD",
    ]);
    expect(buildPrLaneCommandArgs(getPrLane("static-typed-lint").commands[0], { base: "base", head: "HEAD" })).toEqual([
      "run", "check:pr:static", "--", "--group=typed-lint", "--base=base", "--head=HEAD",
    ]);
    expect(buildPrLaneCommandArgs(getPrLane("v9-resource-guard").commands[0])).toEqual(["run", "test:v9-resource", "--", "--part=guard"]);
    expect(buildPrLaneCommandArgs(getPrLane("v9-resource-queue").commands[0])).toEqual(["run", "test:v9-resource", "--", "--part=queue"]);
  });

  it("rejects invalid test fan-out instead of dropping selected tests", () => {
    const selection = { docsOnly: false };
    for (const shards of [0, -1, 1.5, 11]) {
      expect(() => buildPrWorkflowMatrix({ ...selection, testShards: shards })).toThrow(/shard/);
    }
  });

  it("enforces every selected job and only accepts legitimate skips at the required gate", () => {
    const gate = WORKFLOW.jobs["pr-gate"].steps[0].run!;
    const code = {
      SECRETS_RESULT: "success", PREPARE_RESULT: "success", VALIDATION_RESULT: "success",
      DOCS_ONLY: "false", DOCS_INLINE_SUCCEEDED: "false",
      PAGES_ARTIFACT_REQUIRED: "false", PAGES_ARTIFACT_RESULT: "skipped",
    };
    const docs = { ...code, DOCS_ONLY: "true", DOCS_INLINE_SUCCEEDED: "true", VALIDATION_RESULT: "skipped" };
    const pages = { ...code, PAGES_ARTIFACT_REQUIRED: "true", PAGES_ARTIFACT_RESULT: "success" };
    const run = (env: Record<string, string>) => execFileSync("bash", ["-e", "-c", gate], {
      cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: "pipe",
    });
    for (const env of [code, docs, pages]) expect(() => run(env)).not.toThrow();
    for (const key of ["SECRETS_RESULT", "PREPARE_RESULT", "VALIDATION_RESULT"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(() => run({ ...code, [key]: result }), `${key}=${result}`).toThrow();
      }
    }
    expect(() => run({ ...docs, DOCS_INLINE_SUCCEEDED: "false" })).toThrow();
    expect(() => run({ ...docs, VALIDATION_RESULT: "cancelled" })).toThrow();
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      expect(() => run({ ...pages, PAGES_ARTIFACT_RESULT: result })).toThrow();
    }
    for (const required of ["", "unknown", "true"]) {
      expect(() => run({ ...code, PAGES_ARTIFACT_REQUIRED: required })).toThrow();
    }
    expect(() => run({ ...code, PAGES_ARTIFACT_RESULT: "success" })).toThrow();
  });

  it("computes prepare lockfile and history bootstrap flags fail-closed", () => {
    expect(computePrepareWorkspaceFlags([], { pagesChanged: false, pagesArtifactRequired: false })).toEqual({
      lockfileChanged: true, bootstrapHistoryRequired: true,
    });
    expect(computePrepareWorkspaceFlags(["worker/src/api/health.ts"], { pagesChanged: false, pagesArtifactRequired: false })).toEqual({
      lockfileChanged: false, bootstrapHistoryRequired: false,
    });
    expect(computePrepareWorkspaceFlags(["src/app/page.tsx"], { pagesChanged: true, pagesArtifactRequired: true })).toEqual({
      lockfileChanged: false, bootstrapHistoryRequired: true,
    });
    expect(computePrepareWorkspaceFlags(["scripts/ci/check-env-contract.ts"], { pagesChanged: false, pagesArtifactRequired: false })).toEqual({
      lockfileChanged: false, bootstrapHistoryRequired: true,
    });
    for (const manifest of ["package.json", "package-lock.json", "worker/package.json", "shared/contracts/package.json", ".npmrc"]) {
      expect(computePrepareWorkspaceFlags([manifest], { pagesChanged: false, pagesArtifactRequired: false }).lockfileChanged, manifest).toBe(true);
    }
  });

  it("path-gates incident-review-keys and new-asset-evidence-packet fail-closed", () => {
    for (const path of [
      "shared/data/safety-score-v9/incident-reviews/usdc-circle.json",
      "shared/data/stablecoins/coins/usdc-circle.json",
      "shared/data/stablecoins/domains/risk-review/usdc-circle.json",
      "shared/data/stablecoins/domains/mint-authority/usdc-circle.json",
      "scripts/ci/check-incident-review-keys.ts",
      "worker/scripts/lib/bridge-control-keys.mjs",
    ]) {
      expect(requiresIncidentReviewKeysCheck([path]), path).toBe(true);
    }
    for (const path of ["docs/testing.md", "src/components/header.tsx", "worker/src/api/health.ts"]) {
      expect(requiresIncidentReviewKeysCheck([path]), path).toBe(false);
      expect(requiresNewAssetEvidencePacketCheck([path]), path).toBe(false);
    }
    for (const path of [
      "shared/data/stablecoins/coins/new-coin.json",
      ".github/artifacts/new-asset-evidence-packet/new-coin.json",
      "scripts/ci/check-new-asset-evidence-packet.ts",
      "worker/scripts/build-safety-score-v9-admission-receipt.ts",
    ]) {
      expect(requiresNewAssetEvidencePacketCheck([path]), path).toBe(true);
    }
    for (const malformed of [[], [""], ["../outside.json"]]) {
      expect(requiresIncidentReviewKeysCheck(malformed)).toBe(true);
      expect(requiresNewAssetEvidencePacketCheck(malformed)).toBe(true);
    }
    expect(requiresIncidentReviewKeysCheck(["worker/src/lib/safety-score-v9/extension-bridge.ts"])).toBe(true);
    expect(requiresIncidentReviewKeysCheck(["shared/types/exit-route-identity.ts"])).toBe(true);

    // Unbootstrapped checkout (missing gitignored generated leaves): docs-only and unrelated edits stay false.
    const untrackedLeaves = new Set(
      (GENERATED_ARTIFACT_REGISTRY as ReadonlyArray<{ bootstrap?: boolean; ciDriftCheck?: boolean; outputPaths?: readonly string[] }>)
        .filter((artifact) => artifact.bootstrap === true && artifact.ciDriftCheck === false)
        .flatMap((artifact) => artifact.outputPaths ?? []),
    );
    const unbootstrappedFs = {
      existsSync: (target: string) =>
        ![...untrackedLeaves].some((rel) => target.replaceAll("\\", "/").endsWith(`/${rel}`)) && existsSync(target),
      readFileSync,
      realpathSync: (target: string) => target,
      statSync,
    } as unknown as NonNullable<Parameters<typeof requiresIncidentReviewKeysCheck>[1]>["fs"];
    expect(requiresIncidentReviewKeysCheck(["docs/testing.md"], { fs: unbootstrappedFs })).toBe(false);
    expect(requiresIncidentReviewKeysCheck(["src/components/header.tsx"], { fs: unbootstrappedFs })).toBe(false);
    expect(requiresIncidentReviewKeysCheck(["worker/src/lib/safety-score-v9/extension-bridge.ts"], { fs: unbootstrappedFs })).toBe(true);
  });

  it("prechecks docs_only before setup-workspace and classifies after setup-workspace in pull-request-checks.yml", () => {
    const workflow = parseYaml(readFileSync(resolve(REPO_ROOT, ".github/workflows/pull-request-checks.yml"), "utf8"));
    const steps = workflow.jobs.prepare.steps as Array<{ id?: string; name?: string; uses?: string; run?: string }>;
    const precheckIdx = steps.findIndex((s) => s.id === "precheck");
    const setupIdx = steps.findIndex((s) => s.id === "setup-workspace");
    const classifyIdx = steps.findIndex((s) => s.id === "classify");
    const fallbackBootstrapIdx = steps.findIndex((s) => s.name === "Ensure full bootstrap on precheck/classify divergence");
    const planChecksIdx = steps.findIndex((s) => s.id === "test-corpus-budget");
    expect(precheckIdx).toBeGreaterThan(-1);
    expect(setupIdx).toBeGreaterThan(precheckIdx);
    expect(classifyIdx).toBeGreaterThan(setupIdx);
    expect(fallbackBootstrapIdx).toBeGreaterThan(classifyIdx);
    expect(fallbackBootstrapIdx).toBeLessThan(planChecksIdx);

    withTempRepo("pr-precheck-docs", {}, (dir) => {
      const ghOut = join(dir, "github-output");
      writeFileSync(ghOut, "");
      const status = runPrecheck({ ...process.env, DEPLOY_BASE_SHA: undefined, PR_BASE_SHA: undefined, GITHUB_BASE_SHA: undefined, GITHUB_OUTPUT: ghOut }, dir);
      expect(status).toBe(0);
      expect(readFileSync(ghOut, "utf8")).toBe("docs_only=false\n");
    });
  });

  it("keeps generate-pr-workflow-matrix.ts top-level imports dependency-free for pre-setup --classify", () => {
    const lazyPackageImports = new Set(["scripts/lib/smoke-runtime.mjs -> playwright"]);
    const seen = new Set<string>();
    const problems: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(resolve(REPO_ROOT, file), "utf8");
      // Strip dynamic `import(...)` calls inside async handlers (--matrix / --plan run post-setup).
      const staticOnly = source.replace(/\bimport\s*\([^)]*\)/g, "void 0");
      const { specifiers, patterns } = collectModuleSpecifiers(staticOnly);
      if (patterns.length) problems.push(`${file}: computed static import`);
      for (const specifier of specifiers) {
        if (isBuiltin(specifier)) continue;
        if (!specifier.startsWith(".")) {
          if (!lazyPackageImports.has(`${file} -> ${specifier}`)) problems.push(`${file} -> ${specifier} (package)`);
          continue;
        }
        const target = relative(REPO_ROOT, resolve(dirname(resolve(REPO_ROOT, file)), specifier)).replaceAll("\\", "/");
        if (!existsSync(resolve(REPO_ROOT, target))) { problems.push(`${file} -> ${specifier} (not loadable by node)`); continue; }
        visit(target);
      }
    };
    visit("scripts/maintenance/generate-pr-workflow-matrix.ts");
    expect(problems).toEqual([]);
  });

  it("runs --classify in-process and persists requiresHistoryBootstrap with one shared PrImportGraph in --plan", async () => {
    await withTempRepo("pr-plan-shared-graph", {}, async (dir) => {
      const ghOut = join(dir, "github-output");
      writeFileSync(ghOut, "");
      const status = runClassify({
        ...process.env,
        DEPLOY_EVENT_NAME: "workflow_dispatch",
        GITHUB_OUTPUT: ghOut,
      });
      expect(status).toBe(0);
      const outputs = readFileSync(ghOut, "utf8");
      expect(outputs).toContain("incident_review_keys_required=true");
      expect(outputs).toContain("new_asset_evidence_packet_required=true");

      const makeGraph = (withHistory: boolean): PrImportGraph => {
        const testA = "worker/src/api/__tests__/health.test.ts";
        const deps = new Map<string, readonly string[]>([
          [testA, withHistory ? ["src/generated/sitemap-dates.json"] : ["worker/src/api/health.ts"]],
          ["worker/src/api/health.ts", []],
        ]);
        const importers = new Map<string, readonly string[]>([
          ["worker/src/api/health.ts", [testA]],
        ]);
        return {
          cwd: REPO_ROOT,
          testFiles: [testA],
          testFileSet: new Set([testA]),
          dependencies: deps,
          importers,
          forceRerunFiles: new Set(),
          workerSharedInputs: new Set(),
          unresolved: [],
        };
      };

      const planOutA = join(dir, "plan-no-history.json");
      const buildA = vi.fn(() => makeGraph(false));
      const planA = await planPrTests({
        base: "base-sha",
        planOut: planOutA,
        changedFiles: ["worker/src/api/health.ts"],
        buildGraph: buildA,
      });
      expect(buildA).toHaveBeenCalledTimes(1);
      expect(planA.requiresHistoryBootstrap).toBe(false);
      expect(JSON.parse(readFileSync(planOutA, "utf8")).requiresHistoryBootstrap).toBe(false);
      expect(readPrTestPlan(planOutA, "base-sha").fileCount).toBe(planA.fileCount);

      const planOutB = join(dir, "plan-with-history.json");
      const buildB = vi.fn(() => makeGraph(true));
      const planB = await planPrTests({
        base: "base-sha",
        planOut: planOutB,
        changedFiles: ["worker/src/api/health.ts"],
        buildGraph: buildB,
      });
      expect(buildB).toHaveBeenCalledTimes(1);
      expect(planB.requiresHistoryBootstrap).toBe(true);
      expect(JSON.parse(readFileSync(planOutB, "utf8")).requiresHistoryBootstrap).toBe(true);

      // Verify planPrTests forwards baseSha/headSha so scripts-only package.json edits narrow cleanly.
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const git = (args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", scripts: { a: "echo 1" } }, null, 2) + "\n");
      git(["init", "-q"]);
      git(["add", "package.json"]);
      git(["commit", "-q", "-m", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", scripts: { a: "echo 2" } }, null, 2) + "\n");
      git(["add", "package.json"]);
      git(["commit", "-q", "-m", "scripts-only"]);
      const headSha = git(["rev-parse", "HEAD"]);
      const narrowedPlanOut = join(dir, "plan-narrowed.json");
      const narrowedGraph: PrImportGraph = {
        cwd: dir,
        testFiles: ["scripts/__tests__/script-catalog.test.ts", "worker/src/api/__tests__/health.test.ts"],
        testFileSet: new Set(["scripts/__tests__/script-catalog.test.ts", "worker/src/api/__tests__/health.test.ts"]),
        dependencies: new Map([
          ["scripts/__tests__/script-catalog.test.ts", ["package.json"]],
          ["worker/src/api/__tests__/health.test.ts", []],
        ]),
        importers: new Map([["package.json", ["scripts/__tests__/script-catalog.test.ts"]]]),
        forceRerunFiles: new Set(),
        workerSharedInputs: new Set(),
        unresolved: [],
      };
      const narrowed = await planPrTests({
        base: baseSha,
        head: headSha,
        planOut: narrowedPlanOut,
        cwd: dir,
        changedFiles: ["package.json"],
        graph: narrowedGraph,
      });
      expect(narrowed.shards.flat()).not.toContain("worker/src/api/__tests__/health.test.ts");
    });
  });

  it("derives required archive paths dynamically from GENERATED_ARTIFACT_REGISTRY", () => {
    const steps = SETUP_WORKSPACE.runs.steps;
    const packaging = steps.find((step) => step.name === "Package required workspace")!;
    expect(packaging.run).toContain("workspaceArchivePaths");
    const nodeScript = packaging.run!.match(/node --input-type=module -e '([\s\S]*?)'/)?.[1];
    expect(nodeScript).toBeTruthy();
    const derivePaths = (envOverrides: Record<string, string>) => {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", nodeScript!], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, ...envOverrides },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim().split("\n").filter(Boolean);
    };
    const fullPaths = derivePaths({ WORKSPACE_INCLUDE_NODE_MODULES: "true", WORKSPACE_INCLUDE_HISTORY: "true" });
    const cacheWarmPaths = derivePaths({ WORKSPACE_INCLUDE_NODE_MODULES: "false", WORKSPACE_INCLUDE_HISTORY: "false" });
    expect(fullPaths).toContain("node_modules");
    expect(cacheWarmPaths).not.toContain("node_modules");
    expect(fullPaths).toContain("src/generated/sitemap-dates.json");
    expect(cacheWarmPaths).not.toContain("src/generated/sitemap-dates.json");
    const bootstrapOutputs = GENERATED_ARTIFACT_REGISTRY
      .filter((artifact) => artifact.bootstrap)
      .flatMap((artifact) => artifact.outputPaths)
      .map((pattern) => pattern.replace(/\/\*\*$/, ""));
    const ignored = execFileSync("git", ["check-ignore", "--no-index", ...bootstrapOutputs], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).split("\n").filter(Boolean);
    const uncached = ignored.filter((output) =>
      !fullPaths.some((cached) => output === cached || output.startsWith(`${cached}/`)),
    );
    expect(uncached).toEqual([]);
  });

  it.skipIf(missingWorkspaceTools.length > 0)(`roundtrips executable dependencies with and without node_modules and fails on missing transport${
    missingWorkspaceTools.length ? ` (missing ${missingWorkspaceTools.join(", ")})` : ""
  }`, () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-workspace-transport-"));
    try {
      const source = join(root, "source");
      const destination = join(root, "destination");
      mkdirSync(source);
      mkdirSync(destination);
      const packaging = SETUP_WORKSPACE.runs.steps.find((step) => step.name === "Package required workspace")!;
      const restoring = SETUP_WORKSPACE.runs.steps.find((step) => step.run?.startsWith("tar --zstd -xf"))!;
      const nodeScriptMatch = packaging.run!.match(/node --input-type=module -e '([\s\S]*?)'/);
      expect(nodeScriptMatch?.[1]).toBeTruthy();
      const nodeScript = nodeScriptMatch![1];
      const paths = execFileSync(process.execPath, ["--input-type=module", "-e", nodeScript], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, WORKSPACE_INCLUDE_NODE_MODULES: "true", WORKSPACE_INCLUDE_HISTORY: "true" },
      }).trim().split("\n").filter(Boolean);
      const packedPath = GENERATED_ARTIFACT_REGISTRY.find((artifact) => artifact.id === "stablecoin-worker-full-catalog")!.outputPaths[0];
      expect(paths).toContain(packedPath);
      // Link scripts + public-doc manifest so the dynamic registry import resolves inside source.
      mkdirSync(join(source, "shared/lib"), { recursive: true });
      mkdirSync(join(source, "scripts/maintenance"), { recursive: true });
      symlinkSync(resolve(REPO_ROOT, "scripts/lib"), join(source, "scripts/lib"), "dir");
      symlinkSync(resolve(REPO_ROOT, "scripts/maintenance/state"), join(source, "scripts/maintenance/state"), "dir");
      symlinkSync(resolve(REPO_ROOT, "shared/lib/public-doc-manifest.json"), join(source, "shared/lib/public-doc-manifest.json"), "file");
      const packedBytes = JSON.stringify(buildWorkerStablecoinCatalog([{ id: "ci-transport-fixture", evidence: { controls: ["preserved"] } }]));
      const regularPaths = paths.filter((file) => !file.startsWith("scripts/"));
      for (const file of regularPaths) {
        mkdirSync(dirname(join(source, file)), { recursive: true });
        if (file.endsWith("node_modules")) mkdirSync(join(source, file));
        else writeFileSync(join(source, file), file);
      }
      writeFileSync(join(source, packedPath), packedBytes);
      writeFileSync(join(source, "node_modules/tool"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(source, "node_modules/tool"), 0o755);
      symlinkSync("tool", join(source, "node_modules/link"));
      const plan = '{"version":1,"base":"base","fileCount":0,"shardCount":4,"shards":[[],[],[],[]]}';
      mkdirSync(join(source, ".tmp"), { recursive: true });
      writeFileSync(join(source, ".tmp/pr-test-plan.json"), plan);
      const githubOutput = join(root, "github-output");
      const env = {
        ...process.env,
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: githubOutput,
        WORKSPACE_INCLUDE_NODE_MODULES: "true",
        WORKSPACE_INCLUDE_HISTORY: "true",
      };
      execFileSync("bash", ["-e", "-c", packaging.run!], { cwd: source, env, stdio: "pipe" });
      execFileSync("bash", ["-e", "-c", restoring.run!], { cwd: destination, env, stdio: "pipe" });
      expect(readFileSync(githubOutput, "utf8")).toContain("has-node-modules=true");
      expect(readFileSync(join(destination, packedPath), "utf8")).toBe(packedBytes);
      expect(statSync(join(destination, "node_modules/tool")).mode & 0o777).toBe(0o755);
      expect(readlinkSync(join(destination, "node_modules/link"))).toBe("tool");
      expect(readFileSync(join(destination, ".tmp/pr-test-plan.json"), "utf8")).toBe(plan);

      // Cache-warm non-lockfile mode omits node_modules and records has-node-modules=false.
      const cacheWarmDest = join(root, "cache-warm-dest");
      mkdirSync(cacheWarmDest);
      const cacheWarmOut = join(root, "github-output-warm");
      execFileSync("bash", ["-e", "-c", packaging.run!], {
        cwd: source,
        env: { ...env, GITHUB_OUTPUT: cacheWarmOut, WORKSPACE_INCLUDE_NODE_MODULES: "false", WORKSPACE_INCLUDE_HISTORY: "false" },
        stdio: "pipe",
      });
      execFileSync("bash", ["-e", "-c", restoring.run!], { cwd: cacheWarmDest, env, stdio: "pipe" });
      expect(readFileSync(cacheWarmOut, "utf8")).toContain("has-node-modules=false");
      expect(readFileSync(join(cacheWarmDest, packedPath), "utf8")).toBe(packedBytes);
      expect(() => statSync(join(cacheWarmDest, "node_modules"))).toThrow();

      rmSync(join(source, packedPath));
      expect(() => execFileSync("bash", ["-e", "-c", packaging.run!], { cwd: source, env, stdio: "pipe" })).toThrow();
      writeFileSync(join(source, packedPath), packedBytes);
      rmSync(join(root, "pharos-workspace/workspace.tar.zst"));
      expect(() => execFileSync("bash", ["-e", "-c", restoring.run!], { cwd: destination, env, stdio: "pipe" })).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
