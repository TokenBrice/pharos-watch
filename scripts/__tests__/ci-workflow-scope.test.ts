import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { CRON_SLOT_EXECUTIONS_RETENTION_SEC } from "@shared/lib/retention-policy";
import { getScheduledLaneLivenessThresholds } from "@shared/lib/status-thresholds";
import { reviewVerdict } from "../ci/cross-model-review-gate";
import { checkCronLiveness } from "../ci/check-cron-liveness";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertExecutableTestFiles } from "../lib/critical-ownership.mts";
import { collectNightlyTestFiles } from "../lib/nightly-test-tier.mts";
import { reconcileRedIssue, redIssuePlan } from "../ci/upsert-red-issue.ts";
import { criticalCoverageShards } from "../lib/critical-test-files.mts";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";

type WorkflowStep = {
  id?: string; name?: string; uses?: string; run?: string; if?: string; "working-directory"?: string;
  permissions?: Record<string, string>;
  "continue-on-error"?: boolean; "timeout-minutes"?: number;
  with?: Record<string, unknown>; env?: Record<string, string>;
};
type WorkflowJob = {
  environment?: unknown; needs?: string | string[]; if?: string;
  permissions?: Record<string, string>; "continue-on-error"?: boolean;
  "timeout-minutes"?: number; env?: Record<string, string>;
  outputs?: Record<string, string>; strategy?: Record<string, unknown>; steps?: WorkflowStep[];
};
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, WorkflowJob> };

const files = new Map<string, string>();
const workflows = new Map<string, ReturnType<typeof parseYaml>>();

function readRepoFile(path: string): string {
  if (!files.has(path)) files.set(path, readFileSync(resolve(process.cwd(), path), "utf8"));
  return files.get(path)!;
}

function readWorkflow(name: string) {
  if (!workflows.has(name)) workflows.set(name, parseYaml(readRepoFile(`.github/workflows/${name}`)));
  return workflows.get(name);
}

const prWorkflow = () => readWorkflow("pull-request-checks.yml");
const nightlyWorkflow = () => readWorkflow("nightly-validation.yml");
const weeklyWorkflow = () => readWorkflow("weekly-validation.yml");
const pagesWorkflow = () => readWorkflow("pages-release.yml");
const pagesSteps = () => pagesWorkflow().jobs["pages-release"].steps as WorkflowStep[];
const deployWorkflow = () => readWorkflow("deploy-cloudflare.yml");
const workerDeploySteps = () => deployWorkflow().jobs["deploy-worker"].steps as WorkflowStep[];
const prepareWorkflow = () => readWorkflow("pages-prepare.yml");
const workspaceAction = "$/.github/actions/setup-workspace";
const localWorkspaceAction = "./.github/actions/setup-workspace";
const onMain = "${{ github.ref == 'refs/heads/main' }}";

const checkoutRef = "actions/checkout@";
const uploadRef = "actions/upload-artifact@";
const setupNodeRef = "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1";

const stepByRun = (steps: WorkflowStep[], fragment: string) => steps.find((step) => step.run?.includes(fragment));
const stepIdx = (steps: WorkflowStep[], fragment: string) => steps.findIndex((step) => step.run?.includes(fragment));
const exactRunIndex = (steps: WorkflowStep[], run: string) => steps.findIndex((step) => step.run === run);
function expectRunContains(step: WorkflowStep | undefined, fragments: string[]) {
  for (const fragment of fragments) expect(step?.run).toContain(fragment);
}

const stepIndex = (steps: WorkflowStep[], name: string) => steps.findIndex((step) => step.name === name);
const namedStep = <T extends WorkflowStep>(steps: T[] | undefined, name: string) => steps?.find((step) => step.name === name);
const stepById = (steps: WorkflowStep[] | undefined, id: string) => steps?.find((step) => step.id === id);
const actionStep = <T extends WorkflowStep>(steps: T[] | undefined, prefix: string) => steps?.find((step) => step.uses?.startsWith(prefix));
const actionIndex = (steps: WorkflowStep[], prefix: string) => steps.findIndex((step) => step.uses?.startsWith(prefix));
const workflowNames = () => readdirSync(resolve(process.cwd(), ".github/workflows")).filter((file) => file.endsWith(".yml"));
const measurementsKeys = ["CLOUDFLARE_ACCOUNT_ID", "R2_MEASUREMENTS_ACCESS_KEY_ID", "R2_MEASUREMENTS_SECRET_ACCESS_KEY"];
const secretRef = (name: string) => `\${{ secrets.${name} }}`;

describe("CI workflow scope", () => {
  it("requires explicit cross-provider approval only under enforcement", () => {
    const check = (body: string, enforce = true) => reviewVerdict([".github/actions/x/action.yml"], { body, enforce }).status;
    expect(check("- Cross-model review: claude-opus-4 (author: gpt-6) — APPROVE_WITH_FIXES")).toBe("verified");
    const line = "Cross-Model-Review: carbon (author: sol)";
    const record = (reviewer: string, author: string, verdict = "APPROVE") => `Cross-Model-Review: ${reviewer} (${author}) -> ${verdict}`;
    for (const body of [
      line + " -> PASS",
      record("gpt-6.3-astra", "author: Claude Opus 5.6", "APPROVE_WITH_FIXES"),
      record("GPT-6.3 Astra", "author: Gemini 4 Neon"),
      record("claude-opus-5-6 + gpt-6.3-astra", "author: gemini-4-neon"),
      record("gpt-6.3-astra", "author: Claude Opus 5.6", "APPROVE (98fe82c78, no blocking findings)"),
      "- **Cross-Model-Review:** claude-opus-5-6 (high, author: gemini-4-neon) -> APPROVE (0 blockers, 0 majors, 1 non-blocking minor)",
    ]) expect(check(body), body).toBe("verified");
    for (const body of [
      line, line + " -> REQUEST_CHANGES", line.replace("sol", "gemini-3") + " -> APPROVE",
      "Cross-Model-Review: opus -> APPROVE", record("opus", "high"), record("", "author: sol"),
      ...["opus or neon", "opus, neon", "opus/neon", "opus neon", "opus + sol", "opus +", "opus + someone", "opus requested", "not opus"]
        .map((reviewer) => record(reviewer, "author: sol")),
      ...["sol + neon", "sol or neon", "the sol team"].map((author) => record("opus", `author: ${author}`)),
      ...["APPROVE (withdrawn)", "APPROVE (2 blockers)", "APPROVE once fixed", "APPROVE | REJECT", "REJECT (98fe82c78)", "pending"]
        .map((verdict) => record("opus", "author: sol", verdict)),
      `${record("opus", "author: sol")}\n**Cross-Model-Review:** neon (author: sol) -> REQUEST_CHANGES`,
    ]) {
      expect(check(body), body).toBe("failed");
      expect(check(body, false)).toBe("advisory");
    }
  });

  it.each([
    ["weekly-validation", "ci-report"], ["agent-maintenance-candidates", null],
    ["curation-expiry-sweep", null], ["ddr-curation-watch", null], ["ops-followups", null],
    ["post-deploy-first-execution", null], ["scenario-verification", null], ["assurance-report-discovery", null],
  ])("serializes %s issue publication without cancellation", (name, job) => {
    const workflow = readWorkflow(`${name}.yml`);
    expect((job ? workflow.jobs[job] : workflow).concurrency).toEqual({ group: `${name}-publication`, "cancel-in-progress": false });
  });

  it("transports ignored compile/serve inputs without an unused Next cache branch", () => {
    const action = parseYaml(readRepoFile(".github/actions/setup-workspace/action.yml"));
    expect([action.inputs["next-cache"], action.inputs["next-cache-save"]]).toEqual([undefined, undefined]);
    expect(action.runs.steps.some((step: { with?: { path?: string } }) => step.with?.path === ".next/cache")).toBe(false);
    const packageStep = namedStep(action.runs.steps, "Package required workspace");
    expect(packageStep?.env?.WORKSPACE_PATHS?.trim().split("\n")).toEqual(expect.arrayContaining([
      "public/llms.txt", "src/lib/case-study-client-index.ts", "src/data/changelogs/index.ts",
    ]));
  });

  it("runs per-PR data, admission, and corpus-budget checks once in parallel with test planning", () => {
    const workflow = prWorkflow() as Workflow;
    const steps = workflow.jobs.prepare.steps!;
    const setup = steps.findIndex((step) => step.uses === localWorkspaceAction);
    const gate = steps.findIndex((step) => step.id === "test-corpus-budget");
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(gate).toBeGreaterThan(setup);
    expect([steps[gate].if, steps[gate]["continue-on-error"]]).toEqual([undefined, undefined]);
    for (const cmd of ["check:incident-review-keys", "check:new-asset-evidence-packet", "check:test-corpus-budget", "check-donation-ledger-transition.ts"]) {
      expect(steps.filter((step) => step.run?.includes(cmd))).toHaveLength(1);
    }
    expect(steps[gate].env).toEqual({
      DOCS_ONLY: "${{ steps.classify.outputs.docs_only }}",
      GIT_OPTIONAL_LOCKS: "0",
      PR_BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}",
      TEST_BUDGET_OVERRIDE: "${{ github.event_name == 'pull_request' && contains(github.event.pull_request.labels.*.name, 'test-budget-override') }}",
      NEW_ASSET_GATE_OVERRIDE: "${{ github.event_name == 'pull_request' && contains(github.event.pull_request.labels.*.name, 'new-asset-gate-override') }}",
    });
    expect(steps[gate].run?.match(/--override/g)).toHaveLength(2);
    expectRunContains(steps[gate], [
      'if [[ "$GITHUB_EVENT_NAME" != "merge_group" ]]; then',
      'if [[ "${TEST_BUDGET_OVERRIDE}" == "true" ]]; then budget_args+=(--override); fi',
      'if [[ "${NEW_ASSET_GATE_OVERRIDE}" == "true" ]]; then new_asset_args+=(--override); fi',
      'echo "exit-code=${budget_status}" >> "${GITHUB_OUTPUT}"',
      "GITHUB_STEP_SUMMARY",
    ]);
    for (const check of ["plan", "donor", "incident", "budget", "new_asset"]) expect(steps[gate].run).toContain(`wait "\${${check}_pid}" || ${check}_status=$?`);
    expect(steps[gate].run!.trim().split("\n").map((line) => line.trim()).slice(-4)).toEqual([
      'if [[ "${plan_status}" != "0" || "${donor_status}" != "0" || "${incident_status}" != "0" || "${new_asset_status}" != "0" ]]; then',
      expect.stringContaining("::error::Prepare checks failed"), "exit 1", "fi",
    ]);
    expect(workflow.jobs.prepare.outputs?.test_corpus_budget).toBe("${{ steps.test-corpus-budget.outputs.exit-code }}");
    const prGate = workflow.jobs["pr-gate"];
    expect(prGate.env?.TEST_CORPUS_BUDGET).toBe("${{ needs.prepare.outputs.test_corpus_budget }}");
    const require = namedStep(prGate.steps, "Require the manifest-selected validation path");
    expect(require?.run).toContain('if [ "${TEST_CORPUS_BUDGET:-missing}" != "0" ]; then');
    expect(require?.run).toContain("exit 1");

    const nightly = nightlyWorkflow() as Workflow;
    expect(nightly.jobs["full-static"].steps!.filter((step) => step.run?.startsWith("npm run check:test-corpus-budget"))).toHaveLength(1);
    expect(nightly.jobs["full-static"].steps!.some((step) => step.run?.includes("check:test-corpus-budget -- --metrics-only"))).toBe(true);
  });

  it("feeds nightly Lighthouse trusted retained release data with a token confined to acquisition", () => {
    const job = (nightlyWorkflow() as Workflow).jobs.lighthouse;
    const steps = job.steps!;
    expect(job.if).toContain("refs/heads/main");
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    expect(job.env?.GH_TOKEN).toBeUndefined();
    const acquire = stepIdx(steps, "preparePagesReleaseData");
    const build = exactRunIndex(steps, "npm run check:pages-artifact");
    expect(acquire).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(acquire);
    expect(steps[acquire].env?.GH_TOKEN).toBe("${{ github.token }}");
    const directory = steps[acquire].env?.PAGES_RELEASE_DATA_DIR;
    expect(directory).toContain("runner.temp");
    expect(steps[build].env?.PAGES_RELEASE_DATA_DIR).toBe(directory);
    for (const [index, step] of steps.entries()) {
      if (index !== acquire) expect(step.env?.GH_TOKEN).toBeUndefined();
      expect(step.run ?? "").not.toContain("acquireReleaseData:false");
    }
  });

  it("bootstraps full history before the blocking weekly critical coverage", () => {
    const { jobs } = weeklyWorkflow() as Workflow;
    const shards = jobs["critical-coverage"], merge = jobs["all-critical-ratchet"];
    expect(shards.strategy).toEqual({ "fail-fast": false, matrix: { shard: criticalCoverageShards().map(({ id }) => Number(id)) } });
    expect(merge.needs).toBe("critical-coverage");
    expect(jobs["weekly-red"].needs).toContain("critical-coverage");
    for (const job of [shards, merge]) {
      const steps = job.steps!;
      expect(job.env?.CRITICAL_COVERAGE_RATCHET_ALL).toBe("1");
      expect(job.env?.CRITICAL_COVERAGE_SHARD).toBe(job === merge ? "merge" : "${{ matrix.shard }}");
      expect(actionStep(steps, checkoutRef)?.with?.["fetch-depth"]).toBe(0);
      const setup = actionIndex(steps, workspaceAction);
      const run = exactRunIndex(steps, "npm run coverage:critical");
      expect(setup).toBeGreaterThan(-1);
      expect(run).toBeGreaterThan(setup);
      expect(steps[setup].with?.["bootstrap-history"]).toBe("true");
      if (job === merge) expect(steps[run - 1].with?.pattern).toBe("critical-coverage-*");
      else expect(steps[run + 1].with?.["if-no-files-found"]).toBe("error");
    }
  });

  it("installs each nightly Node 24 lane independently", () => {
    const workflow = nightlyWorkflow() as Workflow;
    expect(workflow.jobs.prepare).toBeUndefined();
    for (const job of ["full-static", "full-tests"]) {
      const setup = workflow.jobs[job].steps?.find((step) => step.uses === workspaceAction);
      expect([workflow.jobs[job].needs, setup?.with?.["workspace-artifact"], setup?.with?.["install-deps"], setup?.with?.["bootstrap-history"]]).toEqual([undefined, undefined, undefined, "true"]);
    }
    const fullStatic = workflow.jobs["full-static"];
    expect(fullStatic["continue-on-error"]).toBeUndefined();
    const staticSteps = fullStatic.steps ?? [];
    const save = actionIndex(staticSteps, "actions/cache/save@");
    expect(save).toBeGreaterThan(-1);
    for (const step of staticSteps) {
      if (!step.run?.startsWith("npm run ")) continue;
      expect(step["continue-on-error"]).toBeUndefined();
      expect(step.if).toContain("!cancelled()");
      expect(step.if).toContain("steps.workspace.outcome == 'success'");
    }
    for (const command of ["lint:typed", "typecheck:tests", "check:structural", "check:unused-code", "check:sensitive-page-copy", "check:cron-connections", "check:sql-safety", "check:worker-config"]) {
      expect(exactRunIndex(staticSteps, `npm run ${command}`)).toBeGreaterThan(save);
    }
    expect(stepById(staticSteps, "ratchet-base")?.run).toContain("HEAD~1^{commit}");
    for (const id of ["structural", "cron-connections", "sql-safety"]) expect(stepById(staticSteps, id)?.env?.PR_BASE_SHA, id).toContain("ratchet-base");
    for (const command of ["lint", "typecheck", "typecheck:worker"]) {
      const id = staticSteps.find((step) => step.run === `npm run ${command}`)?.id;
      expect(id, `Missing step id for npm run ${command}`).toBeDefined();
    }
    const aggregate = namedStep(staticSteps, "Report mandatory static outcomes");
    expect(aggregate).toBeDefined();
    expect(aggregate!.if).toContain("steps.workspace.outcome == 'success'");
    expect(staticSteps.indexOf(aggregate!)).toBeGreaterThan(exactRunIndex(staticSteps, "npm run check:structural"));
    const outcomeEnv = Object.entries(aggregate!.env ?? {});
    expect(outcomeEnv).toHaveLength(12);
    for (const failedExpression of [undefined, ...outcomeEnv.map(([, expression]) => expression)]) {
      const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "" };
      for (const [key, expression] of outcomeEnv) env[key] = expression === failedExpression ? "failure" : "success";
      const result = spawnSync("bash", ["-c", aggregate!.run!], { env, encoding: "utf8" });
      expect(result.stderr.toString()).toBe("");
      expect(result.status).toBe(failedExpression === undefined ? 0 : 1);
      if (failedExpression !== undefined) {
        const id = /steps\.([^.]+)\.outcome/.exec(failedExpression)![1];
        const command = stepById(staticSteps, id)?.run;
        expect(command).toBeDefined();
        expect(result.stdout).toContain(command!.slice("npm run ".length));
      }
    }
  });

  it("keeps Node 26 advisory typing weekly and V9 resources unconditional only nightly", () => {
    const nightly = nightlyWorkflow();
    const weekly = weeklyWorkflow();
    expect(nightly.jobs["node26-proof"]).toBeUndefined();
    const probe = weekly.jobs["node26-proof"];
    expect([probe["continue-on-error"], probe.needs]).toEqual([true, undefined]);
    expect(probe.steps.find((step: WorkflowStep) => step.uses === workspaceAction).with).toMatchObject({
      "node-version": "26", "bootstrap-history": "true", "static-cache": "true",
    });
    const probeRuns = probe.steps.map((step: WorkflowStep) => step.run).filter(Boolean);
    expect(probeRuns).toEqual(expect.arrayContaining(["npm run typecheck", "npm run typecheck:worker"]));
    expect(nightly.jobs["v9-resource"].if).toBeUndefined();
    expect(nightly.jobs["v9-resource"].steps.filter((step: WorkflowStep) => step.run === "npm run test:v9-resource")).toHaveLength(1);
    expect(weekly.jobs["v9-resource"]).toBeUndefined();
    expect(readRepoFile(".github/workflows/weekly-validation.yml")).not.toContain("npm run test:v9-resource");
    expect(nightly.jobs["full-tests"].strategy.matrix.shard).toEqual([1, 2, 3, 4]);
    const shardRun = stepByRun(nightly.jobs["full-tests"].steps, "npm test -- --shard=${{ matrix.shard }}/4");
    expectRunContains(shardRun, [
      "--reporter=default --reporter=github-actions --reporter=json",
      "--outputFile=.tmp/vitest-shard-${{ matrix.shard }}.json",
      "--reporter=./scripts/test/vitest-file-timings-reporter.mts",
    ]);
    // Every PR-excluded file has an executable project. No nightly shard
    // filters files, projects or tags, including case-level nightly tags.
    assertExecutableTestFiles(collectNightlyTestFiles());
    expect(shardRun?.run).not.toMatch(/--(?:tagsFilter|exclude|project|testNamePattern|changed)\b/);
    expect(readRepoFile("scripts/maintenance/run-all-tests.ts")).toContain('createLocalVitestCommand(["run", ...process.argv.slice(2)])');
    expect(shardRun?.env).toEqual({ PHAROS_VITEST_FILE_TIMINGS: ".tmp/vitest-file-timings-${{ matrix.shard }}.json" });
  });

  it("runs CodeQL on scoped PRs, Mondays and dispatch only", () => {
    const workflow = readWorkflow("codeql.yml");
    const job = workflow.jobs["codeql-analyze"];
    expect(job.permissions).toEqual({ "security-events": "write" });
    expect(job.steps[0].with["persist-credentials"]).toBe(false);
    for (const step of job.steps) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    const cq = parseYaml(readRepoFile(".github/codeql/codeql-config.yml"));
    expect(cq.queries).toEqual([{ uses: "security-extended" }]);
    expect(cq["query-filters"]).toEqual(["js/file-system-race", "js/http-to-file-access", "js/file-access-to-http"].map((id) => ({ exclude: { id } })));
    expect(workflow.on).toEqual({
      pull_request: { paths: [
        ...["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].map((ext) => `**/*.${ext}`),
        "**/package.json", "**/package-lock.json", "**/tsconfig*.json", "worker/wrangler*.toml",
        ".github/codeql/**", ".github/workflows/codeql.yml",
      ] },
      schedule: [{ cron: "0 6 * * 1" }],
      workflow_dispatch: null,
    });
  });

  it("restricts auxiliary production publishers to main for manual and scheduled runs", () => {
    const scenarios = readWorkflow("dependency-scenarios-refresh.yml");
    const map = readWorkflow("safety-map-refresh.yml");
    const curation = readWorkflow("curation-expiry-sweep.yml");
    for (const workflow of [scenarios, map, curation]) {
      expect(workflow.on).toHaveProperty("workflow_dispatch");
      expect(workflow.on.schedule.length).toBeGreaterThan(0);
    }
    for (const job of [scenarios.jobs.scenarios, map.jobs.plan, curation.jobs.sweep]) {
      expect(job.if).toBe(onMain);
    }
    expect(curation.on.schedule).toEqual([{ cron: "45 5 * * 2" }]);
    expect(scenarios.on.schedule).toEqual([{ cron: "17 2 * * *" }]);
    const relay = readWorkflow("bcb-selic-relay.yml");
    expect([relay.on.schedule, relay.concurrency]).toEqual([[{ cron: "17 11 * * *" }, { cron: "17 22 * * *" }], { group: "bcb-selic-relay", "cancel-in-progress": false }]);
    expect(Object.keys(map.jobs)).toEqual(["plan", "incident"]);
    const steps = map.jobs.plan.steps as WorkflowStep[];
    expect(steps.filter((step) => step.uses?.startsWith(checkoutRef))).toHaveLength(1);
    expect(steps.some((step) => step.uses?.startsWith("actions/download-artifact@"))).toBe(false);
    const setup = actionStep(steps, workspaceAction)!;
    expect(steps.filter((s) => s.uses === workspaceAction)).toHaveLength(1);
    expect(setup.if).toBe("${{ steps.plan.outputs.should_render == 'true' }}");
    expect(setup.with).toEqual({ "setup-node": "false", "browser-cache": "true", "install-playwright-firefox": "true" });
    expect(steps.indexOf(setup)).toBeGreaterThan(steps.findIndex((s) => s.id === "plan"));
    expect(stepById(steps, "plan")?.run).toContain("node --experimental-strip-types");
    for (const name of [
      "Verify render credentials", "Render and validate publication files",
      "Upload the rendered map", "Publish in commit-marker order and verify readback",
    ]) expect(namedStep(steps, name)?.if).toBe("${{ steps.plan.outputs.should_render == 'true' }}");
    for (const phase of ["render", "publish"]) {
      const step = stepByRun(steps, `publish-safety-score-map.ts ${phase}`);
      expect(step?.env?.PLAN_TOKEN).toBe("${{ steps.plan.outputs.plan_token }}");
      expect(step?.run).toContain('--plan-token="${PLAN_TOKEN}"');
    }
    const summaries = steps.filter((step) => step.run?.includes("publish-safety-score-map.ts summary"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0].run).toContain("node --experimental-strip-types");
    expect(summaries[0].if).toBe("${{ always() && steps.plan.outcome == 'success' }}");
    expect(steps.filter((step) => step.uses?.startsWith(uploadRef))).toHaveLength(1);
    expect(actionStep(steps, uploadRef)?.with?.path).toContain("${{ env.MAP_OUT_DIR }}/latest.webp");
  });

  it("gates every dispatchable secret-reading job on main", () => {
    // deploy-cloudflare's plan job refuses non-main refs before any credentialed job.
    for (const name of workflowNames().filter((file) => file !== "deploy-cloudflare.yml")) {
      const workflow = readWorkflow(name);
      if (!Object.hasOwn(workflow.on ?? {}, "workflow_dispatch")) continue;
      for (const [id, job] of Object.entries(workflow.jobs as Record<string, WorkflowJob>)) {
        if (/\bsecrets\.[A-Z]/.test(JSON.stringify(job))) expect(job.if, `${name}:${id}`).toContain("github.ref == 'refs/heads/main'");
      }
    }
  });

  it("lets only the assurance publish job write issues", () => {
    const { permissions, jobs } = readWorkflow("assurance-report-discovery.yml") as Workflow;
    expect([permissions, jobs.check.permissions, Object.keys(jobs)]).toEqual([{ contents: "read" }, undefined, ["check", "publish"]]);
    expect(jobs.publish.permissions).toEqual({ contents: "read", issues: "write" });
  });

  it("adopts a title-matched tracking issue only when the bot opened it", () => {
    for (const name of ["assurance-report-discovery", "scenario-verification", "post-deploy-first-execution", "agent-maintenance-candidates", "curation-expiry-sweep", "hypercore-usdc-cross-check", "worker-memory-monitor"]) {
      const workflow = readRepoFile(`.github/workflows/${name}.yml`);
      const lookup = workflow.includes("uses: $/.github/actions/upsert-incident-issue") ? readRepoFile(".github/actions/upsert-incident-issue/action.yml") : workflow;
      if (lookup !== workflow) {
        expect(lookup).toContain('.user.login == "github-actions[bot]"');
        expect(lookup).toContain(".title == $title");
        continue;
      }
      const lookups = lookup.split("\n").filter((line) => line.includes(".title == "));
      expect(lookups.length, name).toBeGreaterThan(0);
      for (const line of lookups) expect(line, name).toMatch(/\.user\.login == "github-actions\[bot\]"|\.author\.login == "app\/github-actions"/);
    }
  });

  it("replays scenarios under the resolved compatible evaluator checkout without credentials", () => {
    const steps = readWorkflow("dependency-scenarios-refresh.yml").jobs.scenarios.steps as WorkflowStep[];
    const index = (predicate: (step: WorkflowStep) => boolean) => {
      const found = steps.findIndex(predicate);
      expect(found).toBeGreaterThan(-1);
      return found;
    };
    expect(steps[0].with).toMatchObject({ "persist-credentials": false, "fetch-depth": 0 });
    const plan = index((s) => s.run?.includes("--mode plan") === true), resolveSource = index((s) => s.id === "source");
    expect(steps[resolveSource].run).toContain("--mode resolve-source");
    expect(steps[resolveSource].env).toEqual({ TRUSTED_REF: "${{ github.sha }}" });
    const checkout = index((s) => s.run?.includes("git worktree add --detach") === true);
    expect(steps[checkout].env).toEqual({ COMMIT_SHA: "${{ steps.source.outputs.commit_sha }}" });
    const setups = steps.filter((s) => s.uses?.startsWith(setupNodeRef));
    expect(setups.map((s) => s.with?.["node-version-file"])).toEqual(["${{ env.EVALUATOR_DIR }}/.nvmrc", ".nvmrc"]);
    const historicalNode = steps.indexOf(setups[0]!), currentNode = steps.indexOf(setups[1]!);
    const install = index((s) => s.run?.includes("npm ci") === true && s["working-directory"] === "${{ env.EVALUATOR_DIR }}");
    expect(steps[install].run).toContain("npm run generate:safety-score-v9-evaluation-build -- --check");
    expect(steps[install].run).toContain("git diff --exit-code");
    const historical = index((s) => s.run?.includes("--accepted-cache-export") === true);
    expect(steps[historical]["working-directory"]).toBe("${{ env.EVALUATOR_DIR }}");
    expect(steps[historical].run).toContain("--mode compute");
    const publish = index((s) => s.run?.includes("--mode publish") === true);
    const order = [plan, resolveSource, checkout, historicalNode, install, historical, currentNode, publish];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const [position, step] of steps.entries()) {
      expect(JSON.stringify(step).includes("secrets."), step.name ?? step.uses).toBe(position === plan || position === publish);
    }
    const upload = actionStep(steps, uploadRef);
    expect((upload?.with?.path as string).trim().split("\n")).toEqual(["${{ env.SCENARIO_OUT_DIR }}/artifact.json", "${{ env.SCENARIO_OUT_DIR }}/artifact.verified.sha256", "${{ env.SCENARIO_OUT_DIR }}/source.json"]);
  });

  it("checks public live cache policy independently of secret-bearing account evidence", () => {
    const workflow = readWorkflow("production-canaries.yml");
    const step = workflow.jobs.transport.steps.find((entry: WorkflowStep) => entry.run === "node scripts/ci/check-live-api-cache-policy.mjs");
    expect(step).toBeDefined();
    expect(step.if).toBe("${{ !cancelled() }}");
    expect(step.env).toEqual({ SITE_SESSION_SIGNING_KEY: secretRef("SITE_SESSION_SIGNING_KEY") });
    expect(workflow.jobs.transport.env).toBeUndefined();
    expect(workflow.on.schedule.length).toBeGreaterThan(0);
  });

  it.each([
    ["pages-release.yml", ["Refresh API-backed release data", "Build clean production export", "Reject signing key in exported site", "Reject secrets in retained release data"]],
    ["production-canaries.yml", ["Check live production Pages assets", "Check live direct and same-origin API Cache-Control", "Capture home and detail viewport matrix"]],
    ["weekly-validation.yml", ["Capture production dependency coverage"]],
  ])("scopes the session signing key to lane readers in %s", (file, consumers) => {
    const workflow = readWorkflow(file);
    const holders: string[] = [];
    expect(workflow.env?.SITE_SESSION_SIGNING_KEY).toBeUndefined();
    for (const job of Object.values(workflow.jobs) as WorkflowJob[]) {
      expect(job.env?.SITE_SESSION_SIGNING_KEY).toBeUndefined();
      for (const step of job.steps ?? []) if (step.env?.SITE_SESSION_SIGNING_KEY !== undefined) {
        expect(step.env.SITE_SESSION_SIGNING_KEY).toBe(secretRef("SITE_SESSION_SIGNING_KEY"));
        holders.push(step.name!);
      }
    }
    expect(holders).toEqual(consumers);
  });

  it("builds Pages without the Next compiler cache and consolidates artifact checks", () => {
    const steps = pagesSteps();
    expect(actionStep(steps, checkoutRef)?.with?.["fetch-depth"]).toBe(1);
    expect(actionStep(steps, setupNodeRef)?.with).toEqual({ "node-version-file": ".nvmrc" });
    expect(steps.some((s) => s.uses?.includes("setup-workspace") || s.uses?.startsWith("actions/cache"))).toBe(false);
    const restore = stepIdx(steps, "tar --zstd -xf");
    const refresh = exactRunIndex(steps, "node --import tsx scripts/maintenance/refresh-pages-release-data.ts");
    const build = steps.findIndex((s) => s.run?.split("\n").includes("npm run generated:post-refresh"));
    const check = stepIdx(steps, "npm run check:pages-release");
    const retain = actionIndex(steps, uploadRef);
    expect(restore).toBeGreaterThanOrEqual(0);
    expect(refresh).toBeGreaterThan(restore);
    expect(build).toBeGreaterThan(refresh);
    expect(check).toBeGreaterThan(build);
    expect(steps[check + 1].name).toBe("Reject secrets in retained release data");
    expect(retain).toBe(check + 2);
    expect(steps[check].run).toContain("createPagesReleaseDataArchive");
    const gates = steps[check].run!.trim().split("\n");
    expect(gates).toEqual(expect.arrayContaining(['wait "$gates_pid" || gates_status=$?', 'wait "$archive_pid" || archive_status=$?']));
    expect(gates.at(-1)).toBe('[ "$gates_status" -eq 0 ] && [ "$archive_status" -eq 0 ]');
    expect(steps[refresh].env).toMatchObject({
      SITE_API_SHARED_SECRET: secretRef("SITE_API_SHARED_SECRET"),
      DIGEST_API_URL: "https://site-api.pharos.watch",
      DEPEG_EVENTS_API_URL: "https://site-api.pharos.watch",
      PUBLIC_DATASETS_API_URL: "https://site-api.pharos.watch",
    });
    expect(steps[build].env).toMatchObject({
      PHAROS_RELEASE_PR_TYPECHECKED: "1", PHAROS_DETAIL_SNAPSHOT_SOURCE: "bulk", PHAROS_OG_EVERGREEN_MAP_ONLY: "1",
      SITE_API_SHARED_SECRET: secretRef("SITE_API_SHARED_SECRET"),
    });
    expect(steps[build].run).toContain('if [ -z "${SITE_API_SHARED_SECRET//[[:space:]]/}" ]; then');
    expect(steps[build].run?.indexOf("exit 1")).toBeLessThan(steps[build].run!.indexOf("npm run generated:post-refresh"));
    expect(steps[build].run).toContain("env -u SITE_API_SHARED_SECRET npx --no-install next build --webpack");
    expect(steps[build].run).toContain("env -u SITE_API_SHARED_SECRET -u SITE_SESSION_SIGNING_KEY npm run postbuild");
    expect(steps.filter((s) => s.env?.SITE_API_SHARED_SECRET != null).map((s) => s.name)).toEqual([
      "Refresh API-backed release data", "Build clean production export", "Reject signing key in exported site", "Reject secrets in retained release data",
    ]);
  });

  it.each(["deploy-cloudflare.yml", "pages-release.yml", "rebuild-pages.yml", "pages-prepare.yml"])(
    "never enables the PR snapshot replay age waiver in %s", (workflow) => {
      expect(readRepoFile(`.github/workflows/${workflow}`)).not.toContain("PHAROS_PAGES_REPLAY");
    },
  );

  it("takes every pinned setup-node version from .nvmrc after checkout", () => {
    expect(parseYaml(readRepoFile(".github/actions/setup-workspace/action.yml")).inputs["node-version"].default).toBe(readRepoFile(".nvmrc").trim());
    const jobs: string[] = [];
    for (const file of ["deploy-cloudflare.yml", "pages-release.yml", "pull-request-checks.yml", "weekly-validation.yml", "nightly-validation.yml"]) {
      for (const [name, job] of Object.entries((readWorkflow(file) as Workflow).jobs)) {
        const steps = job.steps ?? [], setup = actionIndex(steps, "actions/setup-node@");
        if (setup < 0) continue;
        jobs.push(name);
        expect(steps[setup].with).toEqual({ "node-version-file": ".nvmrc" });
        const checkout = actionIndex(steps, checkoutRef);
        expect(checkout).toBeGreaterThanOrEqual(0);
        expect(checkout).toBeLessThan(setup);
      }
    }
    expect(jobs).toEqual(["plan", "post-deploy-acceptance", "pages-release", "secrets", "pages-artifact", "pr-gate", "gitleaks", "ci-report", "weekly-red", "test-timings", "nightly-red"]);
  });

  it("rejects absent bulk credentials before running release generators", () => {
    const build = namedStep(pagesSteps(), "Build clean production export")!;
    const credentialGate = build.run!.slice(0, build.run!.indexOf("npm run generated:post-refresh"));
    for (const credential of [undefined, "", " \t\n", "test-site-credential"]) {
      const env = { ...process.env };
      delete env.SITE_API_SHARED_SECRET;
      if (credential !== undefined) env.SITE_API_SHARED_SECRET = credential;
      const result = spawnSync("bash", ["-c", credentialGate], { env, encoding: "utf8" });
      expect(result.status).toBe(credential === "test-site-credential" ? 0 : 1);
      expect(result.stdout).not.toContain("test-site-credential");
    }
  });

  it("prepares only pure/history inputs in parallel with the Worker and gates live Pages work", () => {
    const deploy = deployWorkflow(), rebuild = readWorkflow("rebuild-pages.yml");
    const prepare = prepareWorkflow(), release = pagesWorkflow();
    const artifactName = "pages-workspace-production-${{ github.run_id }}-${{ github.run_attempt }}-${{ github.sha }}";
    const steps = prepare.jobs["pages-prepare"].steps as WorkflowStep[];
    expect(deploy.jobs["deploy-worker"].needs).toEqual(["plan"]);
    const workerDeployCondition = String(deploy.jobs["deploy-worker"].if).replace(/\s+/g, " ");
    expect(workerDeployCondition).toContain("!cancelled()");
    expect(workerDeployCondition).not.toContain("always()");
    expect(workerDeployCondition).toContain("needs.plan.outputs.worker_required == 'true'");
    expect(deploy.jobs["pages-prepare"]).toMatchObject({ needs: "plan", uses: "$/.github/workflows/pages-prepare.yml", if: "${{ needs.plan.outputs.pages_required == 'true' }}" });
    expect(deploy.jobs["pages-release"].needs).toEqual(["plan", "deploy-worker", "pages-prepare"]);
    for (const frag of ["always()", "needs.plan.result == 'success'", "needs.plan.outputs.pages_required == 'true'", "needs.pages-prepare.result == 'success'"]) expect(deploy.jobs["pages-release"].if).toContain(frag);
    expect(String(deploy.jobs["pages-release"].if).replace(/\s+/g, " ")).toContain("needs.plan.outputs.worker_required != 'true' || needs.deploy-worker.result == 'success'");
    expect(rebuild.jobs["pages-prepare"].uses).toBe("$/.github/workflows/pages-prepare.yml");
    expect(rebuild.jobs["pages-release"]).toMatchObject({ needs: "pages-prepare", uses: deploy.jobs["pages-release"].uses });
    expect([rebuild.jobs["pages-release"].with.refresh_data, deploy.jobs["pages-release"].with.refresh_data, release.on.workflow_call.inputs.refresh_data]).toEqual([undefined, undefined, undefined]);
    const releaseSteps = release.jobs["pages-release"].steps as WorkflowStep[];
    const refresh = namedStep(releaseSteps, "Refresh API-backed release data")!;
    expect([refresh.if, refresh.run]).toEqual([undefined, "node --import tsx scripts/maintenance/refresh-pages-release-data.ts"]);
    expect(releaseSteps.some((s) => s.name === "Validate release-data refresh result" || s.run?.includes("PAGES_REFRESH_RESULT_PATH"))).toBe(false);
    expect([prepare.jobs["pages-prepare"].environment, prepare.on.workflow_call?.secrets]).toEqual([undefined, undefined]);
    expect(actionStep(steps, checkoutRef)?.with?.["fetch-depth"]).toBe(0);
    expect(steps.some((s) => s.run === "npm run generated:compile-input")).toBe(true);
    expect(steps.some((s) => /refresh-pages-release-data|post-refresh|next build|pages deploy/.test(s.run ?? ""))).toBe(false);
    const upload = actionStep(steps, uploadRef);
    const name = stepById(steps, "workspace-artifact-name")!;
    expect(name.env?.WORKSPACE_ARTIFACT_NAME).toBe(artifactName);
    expect(name.run).not.toContain("${{");
    expect(prepare.jobs["pages-prepare"].outputs.workspace_artifact_name).toBe("${{ steps.workspace-artifact-name.outputs.name }}");
    expect(prepare.on.workflow_call.outputs.workspace_artifact_name.value).toBe("${{ jobs.pages-prepare.outputs.workspace_artifact_name }}");
    for (const caller of [deploy, rebuild]) expect(caller.jobs["pages-release"].with.workspace_artifact_name).toBe("${{ needs.pages-prepare.outputs.workspace_artifact_name }}");
    expect(release.on.workflow_call.inputs.workspace_artifact_name).toMatchObject({ required: true, type: "string" });
    expect(release.on.workflow_call.secrets.SITE_API_SHARED_SECRET).toEqual({ required: true });
    expect(release.on.workflow_call.secrets.SITE_SESSION_SIGNING_KEY).toEqual({ required: false });
    for (const key of ["SITE_API_SHARED_SECRET", "SITE_SESSION_SIGNING_KEY", "R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID", "R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY"]) {
      for (const caller of [deploy, rebuild]) expect(caller.jobs["pages-release"].secrets[key]).toBe(secretRef(key));
    }
    expect(release.jobs["pages-release"].env.SITE_API_SHARED_SECRET).toBeUndefined();
    expect(upload?.with).toMatchObject({ name: "${{ steps.workspace-artifact-name.outputs.name }}", "compression-level": 0, "if-no-files-found": "error" });
    const packStep = stepByRun(steps, "tar -I")!;
    expect(packStep.run).toContain("zstd -T0 -3");
    const packedPaths = packStep.env?.WORKSPACE_PATHS?.trim().split("\n") ?? [];
    const compileInputOutputs = (GENERATED_ARTIFACT_REGISTRY as Array<{ buildLifecycle: string; outputPaths: string[] }>)
      .filter((a) => a.buildLifecycle === "compile-input")
      .flatMap((a) => a.outputPaths);
    expect(packedPaths).toEqual(expect.arrayContaining(["node_modules", ...compileInputOutputs]));
    const download = actionStep(releaseSteps, "actions/download-artifact@");
    expect(download?.with?.name).toBe("${{ inputs.workspace_artifact_name }}");
    expect(download?.with?.name).not.toContain("run_attempt");
    expect(release.jobs["pages-release"].environment.name).toBe("production");
  });

  it("accepts the earlier Pages producer attempt while rejecting unsafe or unrelated names", () => {
    const steps = pagesSteps();
    const validation = namedStep(steps, "Validate prepared workspace artifact name")!;
    const download = actionStep(steps, "actions/download-artifact@")!;
    expect(steps.indexOf(validation)).toBeLessThan(steps.indexOf(download));
    expect(validation.env?.WORKSPACE_ARTIFACT_NAME).toBe("${{ inputs.workspace_artifact_name }}");
    expect(validation.run).not.toContain("${{");
    const sha = "a".repeat(40);
    const producerName = `pages-workspace-production-123-1-${sha}`;
    for (const [name, status] of [
      [producerName, 0], ["", 1], [`pages-workspace-production-456-1-${sha}`, 1],
      ["pages-workspace-production-123-1-" + "b".repeat(40), 1],
      [`pages-workspace-production-123-0-${sha}`, 1], [`${producerName}\ninjected=value`, 1], ["$(exit 0)", 1],
    ] as const) {
      const result = spawnSync("bash", ["-e", "-c", validation.run!], {
        env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: sha, WORKSPACE_ARTIFACT_NAME: name },
        encoding: "utf8",
      });
      expect(result.status).toBe(status);
    }
  });

  it("packages both Workers before one migration and deploys heavy then public with individual proofs", () => {
    const steps = workerDeploySteps();
    const workerBootstrap = stepIdx(steps, "npm run bootstrap:generated:worker");
    const packageStep = stepIdx(steps, "npm run check:worker-package");
    const migration = stepIdx(steps, "d1 migrations apply");
    expect(steps.filter((s) => s.run?.includes("d1 migrations apply"))).toHaveLength(1);
    const heavyDeploy = steps.findIndex((s) => /wrangler deploy.*--config wrangler\.heavy\.toml/.test(s.run ?? ""));
    const publicDeploy = steps.findIndex((s) => /wrangler deploy.*--config wrangler\.toml/.test(s.run ?? ""));
    const heavyVerify = steps.findIndex((s) => s.id === "verify-heavy-deployment");
    const publicVerify = steps.findIndex((s) => s.id === "verify-worker-deployment");
    expect(workerBootstrap).toBeGreaterThanOrEqual(0);
    expect(steps[workerBootstrap].run).toContain("assertBootstrapTrackedOutputsUnchanged");
    expect(steps[workerBootstrap].run).toContain("generate-worker-stablecoin-catalog.ts --check");
    expect(packageStep).toBeGreaterThan(workerBootstrap);
    expectRunContains(steps[packageStep], [
      "env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm run check:migrations",
      "env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm run check:worker-package",
      "wrangler queues info pharos-reserve-continuation --config worker/wrangler.toml",
      "wrangler queues info pharos-reserve-continuation-dlq --config worker/wrangler.toml",
      "wrangler queues info pharos-v9-continuation --config worker/wrangler.heavy.toml",
      "wrangler queues info pharos-v9-continuation-dlq --config worker/wrangler.heavy.toml",
      "npm run check:remote-d1-baseline-ledger",
    ]);
    for (const pid of ["migrations", "package", "queue_main", "queue_dlq", "v9_queue_main", "v9_queue_dlq", "baseline"]) expect(steps[packageStep].run).toContain(`:\${${pid}_pid}:`);
    expect(steps[packageStep].run!.split("\n").map((line) => line.trim())).toEqual(expect.arrayContaining(['wait "${pid}" || status=$?', "failed=1"]));
    const upload = stepIdx(steps, "generate-worker-stablecoin-catalog.ts --upload");
    expect(upload).toBeGreaterThan(packageStep);
    expect(migration).toBeGreaterThan(upload);
    const parity = stepIndex(steps, "Verify post-apply D1 schema");
    expect(parity).toBeGreaterThan(migration);
    expect(heavyDeploy).toBeGreaterThan(parity);
    expect(heavyVerify).toBeGreaterThan(heavyDeploy);
    expect(publicDeploy).toBeGreaterThan(heavyVerify);
    expect(publicVerify).toBeGreaterThan(publicDeploy);
    for (const i of [heavyDeploy, publicDeploy]) expect(steps[i].run).toContain('--message "GitHub Actions deploy ${GITHUB_SHA}"');
    expect(steps[heavyVerify].run).toContain("--script-name stablecoin-heavy");
    expect(steps[publicVerify].run).toContain("--script-name stablecoin-api");
    expect(steps.slice(0, heavyDeploy).some((s) => /deployments list|versions list/.test(s.run ?? ""))).toBe(false);
  });

  it("records both verified role markers monotonically only after paired proof", () => {
    const steps = workerDeploySteps();
    const markerIndex = stepIndex(steps, "Record verified Worker activation markers");
    const marker = steps[markerIndex];
    expect(markerIndex).toBeGreaterThan(steps.findIndex((step) => step.id === "verify-worker-deployment"));
    expect(marker.env).toMatchObject({
      PUBLIC_ACTIVATED_AT: "${{ steps.verify-worker-deployment.outputs.worker_activation_at }}",
      PUBLIC_VERSION: "${{ steps.verify-worker-deployment.outputs.worker_version }}",
      HEAVY_ACTIVATED_AT: "${{ steps.verify-heavy-deployment.outputs.worker_activation_at }}",
      HEAVY_VERSION: "${{ steps.verify-heavy-deployment.outputs.worker_version }}",
    });
    expectRunContains(marker, ["for role in heavy public", "worker-active-version:${role}", "worker-version-activated:${version}", "ON CONFLICT(key) DO NOTHING", "WHERE excluded.updated_at >= cache.updated_at", "exit 1"]);
    expect(marker.run).not.toContain("exit 0");
    expect(marker.run).not.toContain("date +");
  });

  it("records read-only post-deploy acceptance for successfully deployed surfaces", () => {
    const workflow = deployWorkflow() as Workflow;
    const job = workflow.jobs["post-deploy-acceptance"];
    const acceptance = namedStep(job.steps, "Record deployment identity and operational acceptance");
    expect([job.needs, job.environment, job.permissions, job.outputs, acceptance?.if]).toEqual([
      ["plan", "deploy-worker", "pages-release"], undefined, { contents: "read" }, undefined, "${{ always() }}",
    ]);
    expect(acceptance?.run).toContain("scripts/ci/run-post-deploy-acceptance.ts");
    const probes = workflow.jobs["worker-canaries"].steps;
    expect(namedStep(probes, "Check ops canary")?.env?.SMOKE_OPS_SCOPE).toBe("canary");
    expect(namedStep(probes, "Check authenticated site-api")?.run).toContain("apiFetchHeaders");
    const kick = workflow.jobs["first-execution-kick"];
    expect([kick.needs, kick.if, kick.permissions, kick.steps?.map((step) => step.run)]).toEqual([
      ["deploy-worker"], "${{ always() && needs.deploy-worker.result == 'success' }}", { actions: "write" },
      ['gh workflow run post-deploy-first-execution.yml --ref main -f deploy_sha="$GITHUB_SHA"'],
    ]);
    expect(workflow.jobs["deploy-worker"].outputs).toEqual({
      pre_deploy_health: "${{ steps.health-baseline.outputs.health }}",
      worker_version: "${{ steps.verify-worker-deployment.outputs.worker_version }}",
      heavy_worker_version: "${{ steps.verify-heavy-deployment.outputs.worker_version }}",
    });
    const deploySteps = workflow.jobs["deploy-worker"].steps;
    for (const role of ["worker", "heavy"]) {
      const identity = stepById(job.steps, `verify-${role}-identity`);
      expect(identity?.run).toBe(stepById(deploySteps, `verify-${role}-deployment`)?.run);
      if (role === "worker") expect(identity?.run).toContain("scripts/ci/verify-worker-deployment.ts");
      else expect(identity?.if).toBe("${{ always() && needs.deploy-worker.result == 'success' }}");
    }
    expect(job.steps?.some((step) => step.name === "Require unchanged heavy activation identity")).toBe(false);
    expect(actionStep(job.steps, setupNodeRef)?.with).toEqual({ "node-version-file": ".nvmrc" });
    expect(job.steps?.some((step) => step.uses?.includes("setup-workspace"))).toBe(false);
    expect(job.steps?.some((step) => /npm|npx|wrangler/.test(step.run ?? ""))).toBe(false);
    expect(acceptance?.env).toMatchObject({
      EXPECTED_PAGES_COMMIT: "${{ github.sha }}", EXPECTED_WORKER_VERSION: "${{ needs.deploy-worker.outputs.worker_version }}",
      OBSERVED_WORKER_VERSION: "${{ steps.verify-worker-identity.outputs.worker_version }}", EXPECTED_HEAVY_WORKER_VERSION: "${{ needs.deploy-worker.outputs.heavy_worker_version }}",
      OBSERVED_HEAVY_WORKER_VERSION: "${{ steps.verify-heavy-identity.outputs.worker_version }}", PHAROS_API_KEY: secretRef("PHAROS_API_KEY"),
    });
  });

  it("gates every Shock Coverage Refresh credential path on main", () => {
    const shock = readWorkflow("shock-coverage-refresh.yml") as Workflow;
    expect(shock.jobs.targets.if).toBe("${{ github.ref == 'refs/heads/main' && (github.event_name != 'schedule' || github.event.schedule == '41 3 * * *') }}");
    expect([shock.jobs.measure.if, shock.jobs.refresh.if]).toEqual([onMain, onMain]);
  });

  it("restores Worker incident evidence from its own completed main run even when an evidence job alerts", () => {
    const monitor = readWorkflow("worker-memory-monitor.yml") as Workflow;
    const restore = namedStep(monitor.jobs.incidents.steps, "Restore latest rolling evidence archive")!;
    expect(restore.env).toMatchObject({ GH_REPO: "${{ github.repository }}" });
    expectRunContains(restore, [
      "actions/artifacts?per_page=100", '.path == ".github/workflows/worker-memory-monitor.yml"',
      '(.event == "schedule" or .event == "workflow_dispatch")', '.status == "completed"',
      '.conclusion != "cancelled"', ".head_sha == $head_sha", ".head_repository.full_name == $repo",
      'startswith("worker-incidents-\\($run_id)-")',
      'if ! run_json="$(gh api "repos/$GH_REPO/actions/runs/$run_id")"; then',
      "refusing to start a fresh window", "actions/runs/$run_id",
    ]);
    expect(restore.run).not.toContain('.conclusion == "success"');
    expect(restore.id).toBe("restore-archive");
    expect(namedStep(monitor.jobs.incidents.steps, "Capture deployment delivery child and publication evidence")!.if).toContain("steps.restore-archive.outcome == 'success'");
  });

  it("keeps the curation expiry sweep process-only with sentinel verdicts and by-week renewal views", () => {
    const workflow = readWorkflow("curation-expiry-sweep.yml") as Workflow;
    const job = workflow.jobs.sweep, steps = job.steps!;
    const sentinels = stepById(steps, "sentinels")!, renewals = stepById(steps, "renewals")!;
    const calendar = stepById(steps, "calendar")!;
    const commands = steps.map((s) => s.run ?? "").join("\n");
    expect([workflow.permissions, job.permissions]).toEqual([{ contents: "read" }, { contents: "read", issues: "write" }]);
    expect(commands).not.toMatch(/\bgit push\b|\bgh pr (create|merge|edit|close)\b|ledger-append/);
    expect(steps.some((s) => s.with?.["body-file"] === "${{ steps.publication.outputs.body }}")).toBe(true);
    expectRunContains(sentinels, [
      "worker/scripts/check-safety-score-v9-ledger-sentinels.ts", "--registry agents/sweep/missing-data-registry.json",
      "--ledger .github/artifacts/safety-score-missing-data-reviewed-ledger/", "--replay agents/sweep/replay.json", "--markdown agents/sweep/sentinel-resolutions.md",
    ]);
    expect(steps.indexOf(stepById(steps, "registry")!)).toBeLessThan(steps.indexOf(sentinels));
    expect(renewals.run).toContain("--days 14 --by-week");
    expect(calendar.run).toContain('--horizon "$RENEWAL_HORIZON" --by-week');
    expect(calendar.env?.RENEWAL_HORIZON).toBe("${{ inputs.renewal_horizon }}");
    expect(calendar.run).toContain("date -u -d '+45 days' +%F");
    expect(steps.indexOf(sentinels)).toBeLessThan(steps.indexOf(renewals));
    expect(steps.indexOf(renewals)).toBeLessThan(steps.indexOf(calendar));
    for (const step of [sentinels, renewals, calendar]) expect(step["timeout-minutes"]).toBe(10);
    expect(steps.filter((s) => s.uses?.startsWith(uploadRef)).map((s) => s.with?.name))
      .toEqual(["curation-queues", "curation-replay-raw"]);
  });

  it("rolls the validation archive with a retry slot, dry-run dispatch and step-scoped secrets", () => {
    const workflow = readWorkflow("validation-archive-roll.yml"), job = workflow.jobs.archive as WorkflowJob;
    const steps = job.steps!, r2 = measurementsKeys.join();
    expect([workflow.on.schedule, workflow.on.workflow_dispatch.inputs.dry_run.default, steps[0].with, job.env]).toEqual([
      [{ cron: "30 0 * * *" }, { cron: "30 2 * * *" }], true, { "fetch-depth": 0, "persist-credentials": false }, undefined]);
    const secretKeys = (step: WorkflowStep) => Object.keys(step.env ?? {}).filter((key) => step.env![key].includes("secrets.")).join();
    expect(steps.map(secretKeys).filter(Boolean)).toEqual([`CLOUDFLARE_API_TOKEN,${r2}`, `PHAROS_API_KEY,${r2}`]);
    expect(steps.some((step) => step.run?.includes("${{"))).toBe(false);
  });

  it("resolves local action references only where the checkout is the workflow commit", () => {
    let localJobs = 0;
    for (const name of workflowNames()) {
      const workflow = readWorkflow(name) as Workflow & { on: Record<string, unknown> };
      for (const [id, job] of Object.entries(workflow.jobs)) {
        const steps = job.steps ?? [], local = steps.findIndex((step) => step.uses?.startsWith("./"));
        if (local < 0) continue;
        localJobs++;
        expect(`${name}:${id}`).toMatch(/^pull-request-checks\.yml:/);
        expect(Object.keys(workflow.on)).toEqual(["pull_request", "merge_group"]);
        const checkout = actionIndex(steps, checkoutRef);
        expect(checkout, id).toBeGreaterThanOrEqual(0);
        expect(checkout, id).toBeLessThan(local);
        expect(steps[checkout].with?.ref, id).toBeUndefined();
      }
    }
    expect(localJobs).toBe(4);
  });

  it("caches installed dependencies only in secret-free jobs", () => {
    const pr = prWorkflow() as Workflow;
    const nightly = nightlyWorkflow() as Workflow;
    const weekly = weeklyWorkflow() as Workflow;
    const deploy = deployWorkflow() as Workflow;
    const preparePages = prepareWorkflow() as Workflow;
    const setupRefs = new Set([workspaceAction, localWorkspaceAction]);
    const setupOf = (job: WorkflowJob) => job.steps?.find((step) => setupRefs.has(step.uses ?? ""));
    expect(setupOf(pr.jobs.prepare)?.with).toMatchObject({ "node-modules-cache": "true" });
    for (const job of ["full-static", "full-tests", "v9-resource", "lighthouse", "web-vitals", "test-plan-parity"]) {
      expect(setupOf(nightly.jobs[job])?.with, job).toMatchObject({ "node-modules-cache": "true" });
    }
    for (const [job, definition] of Object.entries(weekly.jobs)) {
      if (job === "gitleaks" || job === "ci-report" || job === "weekly-red") continue;
      expect(setupOf(definition)?.with, job).toMatchObject({ "node-modules-cache": "true" });
    }
    expect(setupOf(weekly.jobs.gitleaks)).toBeUndefined();
    expect(setupOf(preparePages.jobs["pages-prepare"])?.with).toMatchObject({ "node-modules-cache": "false" });
    expect(setupOf(deploy.jobs["deploy-worker"])?.with).toMatchObject({ "node-modules-cache": "false", "bootstrap-generated": "false" });
    expect([setupOf(deploy.jobs["post-deploy-acceptance"]), setupOf(deploy.jobs.plan)]).toEqual([undefined, undefined]);
  });

  it("keeps validation history and wires the Pages critical-CSS scope", () => {
    const pr = prWorkflow() as Workflow;
    const { validation, prepare, "pages-artifact": { steps: pages } } = pr.jobs;
    expect(validation.strategy?.["max-parallel"]).toBe(15);
    expect(actionStep(validation.steps, checkoutRef)?.with).toMatchObject({
      "fetch-depth": "${{ startsWith(matrix.lane, 'v9-resource') && 1 || 0 }}",
      filter: "${{ !startsWith(matrix.lane, 'v9-resource') && 'blob:none' || '' }}",
    });
    const v9Upload = namedStep(validation.steps, "Upload V9 resource results");
    expect(v9Upload?.if).toBe("${{ always() && startsWith(matrix.lane, 'v9-resource') }}");
    expect(v9Upload?.with?.name).toBe("safety-score-${{ matrix.lane }}-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(actionStep(pages, checkoutRef)?.with?.["fetch-depth"]).toBe(1);
    expect(namedStep(pages, "Acquire release data with the trusted base helper")?.run)
      .toContain('git fetch --no-tags --depth=1 --filter=blob:none origin "${TRUSTED_PAGES_BASE_SHA}"');
    const restore = { "install-deps": "false", "workspace-artifact": "restore", "workspace-artifact-name": "${{ needs.prepare.outputs.workspace_artifact_name }}" };
    expect(actionStep(pages, localWorkspaceAction)?.with).toMatchObject({ ...restore, "setup-node": "false" });
    expect(actionStep(validation.steps, localWorkspaceAction)).toMatchObject({ id: "restore-workspace", with: restore });
    expect(namedStep(validation.steps, "Run manifest lane")?.env?.PHAROS_STABLECOIN_WORKSPACE_DIGEST)
      .toBe("${{ steps.restore-workspace.outputs.stablecoin-workspace-digest }}");
    expect(JSON.stringify(pr).match(/PHAROS_STABLECOIN_WORKSPACE_DIGEST/g)).toHaveLength(1);
    expect([prepare.outputs?.pages_critical_css_full_pass, prepare.outputs?.pages_og_render_check])
      .toEqual(["${{ steps.classify.outputs.pages_critical_css_full_pass }}", undefined]);
    expect(pages?.find((step) => step.env?.PR_LANE_ID === "pages-artifact")?.env).toMatchObject({
      PHAROS_CRITICAL_CSS_FULL_PASS: "${{ needs.prepare.outputs.pages_critical_css_full_pass }}",
      PHAROS_OG_RENDER_CHECK: "false", PHAROS_PAGES_REUSE_PREPARED_WORKSPACE: "1",
    });
  });

  it("confines the timing-acquisition token and scopes the nightly-red issue writer", () => {
    const prepare = (prWorkflow() as Workflow).jobs.prepare;
    expect(prepare.permissions).toEqual({ contents: "read", actions: "read" });
    const prepareSteps = prepare.steps ?? [];
    const tokenSteps = prepareSteps.filter((step) => step.env?.GH_TOKEN !== undefined);
    expect(tokenSteps.map((step) => step.id)).toEqual(["test-timings"]);
    expect(tokenSteps[0]?.run).not.toMatch(/\b(npm|npx|node)\b/);
    const checkout = actionIndex(prepareSteps, checkoutRef);
    const acquire = prepareSteps.findIndex((step) => step.id === "test-timings");
    const setup = prepareSteps.findIndex((step) => step.uses === localWorkspaceAction);
    expect(acquire).toBe(checkout + 1);
    expect(acquire).toBeLessThan(setup);
    expect([prepareSteps[acquire]["timeout-minutes"], prepareSteps[acquire]["continue-on-error"], prepareSteps[acquire].if]).toEqual([2, true, undefined]);

    const nightly = nightlyWorkflow() as Workflow;
    for (const lane of ["nightly", "weekly"]) {
      const { jobs } = lane === "nightly" ? nightly : weeklyWorkflow() as Workflow;
      const red = jobs[lane + "-red"];
      expect(red.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
      expect(red.if).toBe("${{ always() && github.ref == 'refs/heads/main' }}");
      expect([...red.needs!].sort()).toEqual(Object.keys(jobs).filter((id) => !["node26-proof", "ci-report", "advisory-invariants", lane + "-red"].includes(id)).sort());
      expect(red).toMatchObject({ concurrency: { group: lane + "-validation-red-publication", "cancel-in-progress": false } });
      const writers = red.steps!.filter((step) => step.env?.GH_TOKEN);
      expect(writers).toHaveLength(1);
      expect(writers[0].env?.NEEDS_JSON).toBe("${{ toJSON(needs) }}");
      expect(writers[0].run).toContain(`scripts/ci/upsert-red-issue.ts --lane ${lane} --execute`);
    }
    expect(namedStep(nightly.jobs["test-timings"].steps, "Merge the shard timing reports")?.["continue-on-error"]).toBe(true);
  });

  it("wires the main-only static test-plan parity canary into the nightly red set", () => {
    const nightly = nightlyWorkflow() as Workflow;
    const job = nightly.jobs["test-plan-parity"];
    expect([job.if, job.needs, job["timeout-minutes"]]).toEqual([onMain, undefined, 30]);
    expect(actionStep(job.steps, checkoutRef)?.with?.["fetch-depth"]).toBe(0);
    expect(job.steps?.find((step) => step.uses === workspaceAction)?.with).toMatchObject({ "node-modules-cache": "true", "bootstrap-history": "true" });
    expect(job.steps?.some((step) => step.run?.includes("npm run check:test-plan-parity"))).toBe(true);
    const red = nightly.jobs["nightly-red"];
    expect(red.needs).toContain("test-plan-parity");
  });

  it("shards only the isolated worker-shared control and reports both results", () => {
    const { jobs } = nightlyWorkflow() as Workflow;
    const red = jobs["nightly-red"];
    for (const [id, args] of [
      ["worker-shared-stability", "--sequence.shuffle --sequence.seed=${{ github.run_id }}"],
      ["worker-shared-isolated", "--isolate --shard=${{ matrix.shard }}/4"],
    ]) {
      const job = jobs[id];
      expect([job.needs, job["timeout-minutes"]]).toEqual([undefined, 30]);
      expect(job.steps?.flatMap((s) => s.run ?? [])).toEqual([
        ...(id === "worker-shared-stability" ? ["npm run validate:worker-smoke", "npm run validate:worker-heavy-runtime-smoke"] : []),
        `npm test -- --project worker-shared ${args}`,
      ]);
      expect(red.needs).toContain(id);
    }
    expect(jobs["worker-shared-stability"].strategy).toBeUndefined();
    expect(jobs["worker-shared-isolated"].strategy).toEqual({ "fail-fast": false, matrix: { shard: [1, 2, 3, 4] } });
  });

  it("loads the weekly dependency gate from the audit library", () => {
    const weekly = weeklyWorkflow() as Workflow;
    expect(namedStep(weekly.jobs["dependency-coverage"].steps, "Evaluate published dependency structure")?.run)
      .toContain('from "./scripts/lib/dependency-coverage-audit.ts"');
  });

  it("publishes the weekly CI report from a main-only workflow-fed job", () => {
    const weekly = weeklyWorkflow() as Workflow;
    const job = weekly.jobs["ci-report"];
    expect([job.if, job.permissions, job.needs]).toEqual([onMain, { contents: "read", actions: "read", issues: "write" }, undefined]);
    for (const [name, definition] of Object.entries(weekly.jobs)) {
      if (name !== "ci-report") expect(definition.needs ?? [], name).not.toContain("ci-report");
    }

    const steps = job.steps ?? [];
    const tokenSteps = steps.filter((step) => step.env?.GH_TOKEN !== undefined);
    expect(tokenSteps.map((step) => step.id)).toEqual(["window", "timings", "issues", "label"]);
    for (const step of tokenSteps) expect(step.run ?? "").not.toMatch(/\b(npm|npx)\b/);
    const render = namedStep(steps, "Render the weekly report");
    expect(render?.env?.GH_TOKEN).toBeUndefined();
    expect(render?.run).toContain("scripts/maintenance/report-ci-weekly.ts");
    expect(render?.run).toContain("--issues .tmp/ci-weekly/issues.json");
    expect(stepById(steps, "timings")?.["continue-on-error"]).toBe(true);
    const issues = stepById(steps, "issues");
    expect(issues?.["continue-on-error"]).toBe(true);
    expect(issues?.env?.GH_TOKEN).toBe("${{ github.token }}");
    expectRunContains(issues, ["gh api --paginate", "select(.pull_request == null)", "unique_by(.number)", ".tmp/ci-weekly/issues.json", 'capture("(?m)^Due:']);
    const install = namedStep(steps, "Install route Markdown parser dependencies");
    expect(install?.run).toContain("timeout --kill-after=5s 90s npm ci --omit=dev --ignore-scripts");
    expect(install?.["continue-on-error"]).toBe(true);
    expect(JSON.parse(readRepoFile("package.json")).dependencies).toMatchObject({ "@babel/parser": expect.any(String), tsx: expect.any(String) });
    expect(render?.env?.ROUTE_PARSER_INSTALL_OUTCOME).toBe(`\${{ steps.${install?.id}.outcome }}`);
    expect(steps.some((step) => step.uses === workspaceAction)).toBe(false);
    expect(stepById(steps, "publish")).toMatchObject({
      uses: "$/.github/actions/upsert-incident-issue",
      with: { title: "Weekly CI report", label: "ci:weekly-report", "body-file": ".tmp/ci-weekly/report.md" },
    });
  });

  it("withholds the added-test census when either of two reachable shallow roots is in the window", () => {
    const weekly = weeklyWorkflow() as Workflow;
    const census = namedStep(weekly.jobs["ci-report"].steps, "Collect the test files added in the window")?.run;
    expect(census).toBeDefined();
    const root = mkdtempSync(join(tmpdir(), "pharos-weekly-census-"));
    const log = join(root, ".tmp/ci-weekly/added-tests.log");
    const env = { ...process.env, RUNNER_TEMP: root };
    const bash = (script: string, since?: string) => {
      const result = spawnSync("bash", ["-e", "-c", script], { cwd: root, env: { ...env, SINCE: since }, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    try {
      bash(`
        git init -q
        git config user.name Test
        git config user.email test@example.invalid
        mkdir -p .tmp/ci-weekly
        touch existing.test.ts
        git add existing.test.ts
        tree=$(git write-tree)
        commit() {
          local day="$1"
          shift
          GIT_AUTHOR_DATE="2026-11-$day 00:00:00 +0000" GIT_COMMITTER_DATE="2026-11-$day 00:00:00 +0000" git commit-tree "$@" -m fixture
        }
        base=$(commit 06 "$tree")
        old=$(commit 07 "$tree" -p "$base")
        recent=$(commit 09 "$tree" -p "$base")
        touch added.test.ts
        git add added.test.ts
        git update-ref refs/remotes/origin/main "$(commit 10 "$(git write-tree)" -p "$old" -p "$recent")"
        printf '%s\\n' "$old" "$recent" > .git/shallow
      `);
      // The fixture already represents the fetch result. Everything after fetching uses real Git.
      const collect = `git() { if [[ "$1" != fetch ]]; then command git "$@"; fi; }\n${census}`;
      bash(collect, "2026-11-10T00:00:00Z");
      expect(readFileSync(log, "utf8")).toMatch(/\nadded\.test\.ts\n$/);
      for (const since of ["2026-11-07T00:00:00Z", "2026-11-09T00:00:00Z"]) {
        writeFileSync(log, "stale census");
        expect(bash(collect, since)).toContain("Shallow boundary inside the window");
        expect(existsSync(log)).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports missing weekly RUM only when due and configured", () => {
    const plan = (day: string, ga4 = true) => redIssuePlan("nightly", "https://github.com/o/r/actions/runs/1", { "web-vitals": { result: "skipped" } }, "", new Date(day), "schedule", ga4);
    expect([plan("2026-12-21").state, plan("2026-12-22").state, plan("2026-12-21", false).state]).toEqual(["red", "green", "green"]);
    expect(plan("2026-12-21", false).body).toContain("Optional jobs not configured: web-vitals");
  });

  it("reports failures and missing evidence despite cancellation, excluding advisory steps", () => {
    const log = `Failed: ${nightlyWorkflow().jobs["advisory-invariants"].name} / V9\nFailed: Tests / suite`;
    const plan = (result: string) => redIssuePlan("nightly", "https://github.com/o/r/actions/runs/1",
      { tests: { result }, lint: { result: "cancelled" } }, log);
    const failed = plan("failure");
    expect(failed.state).toBe("red");
    expect(failed.comment).toMatch(/- tests[\s\S]*Failed: Tests/);
    expect(failed.comment).not.toContain("Advisory invariants");
    const advisory = weeklyWorkflow().jobs["node26-proof"].name;
    expect(redIssuePlan("weekly", "https://github.com/o/r/actions/runs/1", { tests: { result: "failure" } },
      `Failed: ${advisory} / tsc`).comment).not.toContain(advisory);
    expect(plan("skipped").state).toBe("red");
    expect(plan("success")).toMatchObject({ state: "cancelled", body: expect.stringContaining("Cancelled jobs: lint") });
  });

  it.each(["nightly", "weekly"] as const)("reconciles only current, complete %s results on bot-owned issues", (lane) => {
    const run = (result: string, tracker = "", newer = "0") => {
      const calls: string[] = [];
      const plan = redIssuePlan(lane, "https://github.com/example/repo/actions/runs/12", { tests: { result } }, "Error: first");
      expect(plan.body).toContain(`<!-- pharos-red-lane:${lane} -->`);
      reconcileRedIssue(plan, (...args) => {
        calls.push(args.join(" "));
        if (args[0] === "api") {
          expect(args).toContain("--paginate");
          expect(args.at(-1)).toContain('.user.login == "github-actions[bot]"');
          return tracker;
        }
        return newer;
      });
      return calls.filter((call) => /^(issue|label) /.test(call)).join("\n");
    };
    expect(run("skipped")).toContain("Skipped expected jobs");
    expect(run("failure")).toMatch(/issue create[\s\S]*tests[\s\S]*Error: first/);
    expect(run("failure", "7\topen\t11")).toContain("issue comment 7");
    expect(run("success", "7\topen\t11")).toContain("issue close 7");
    expect(run("cancelled", "7\topen\t11")).toBe("");
    expect(run("failure", "7\tclosed\t13")).toBe("");
    expect(run("success", "7\topen\t10", "1")).toBe("");
    expect(() => run("missing")).toThrow(/Invalid outcome/);
  });

  it("deduplicates reminders per due date, flags invalid dates and summarizes overdue decisions", () => {
    const workflow = readWorkflow("ops-followups.yml") as Workflow;
    expect(workflow.permissions).toEqual({ issues: "write" });
    const root = mkdtempSync(join(tmpdir(), "pharos-ops-followups-"));
    const log = join(root, "gh.log"), summary = join(root, "summary");
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const issue = (number: number, body: string | null, ...labels: string[]) => ({
      number, body, labels: labels.map((name) => ({ name })), comments: 1, created_at: "2020-01-01T00:00:00Z",
    });
    const comment = (marker: string, created_at = now) => ({
      body: `<!-- ops-followup-reminder:${marker} -->`, created_at, user: { login: "github-actions[bot]" },
    });
    const pages = [[
      issue(11, "Due: 2020-01-02\r\nCheck: dual", "ops:followup", "ops:calendar"),
      issue(12, "Due: 2020-01-01", "ops:calendar"),
      issue(13, "Due: 2099-01-01", "ops:upstream-wait"),
      issue(14, "Due: 2020-01-01", "ops:upstream-wait"),
    ], [
      issue(15, null, "ops:followup"),
      issue(16, "Due: 2026-02-29", "ops:calendar"),
      issue(17, "Due: 2020-01-01 trailing", "ops:upstream-wait"),
      issue(18, "", "ops:decision"),
      { ...issue(19, "", "ops:decision"), created_at: now },
      { ...issue(20, null, "ops:followup"), pull_request: {} },
    ]];
    writeFileSync(join(root, "comments"), JSON.stringify({
      11: [comment("due=2020-01-01")], 12: [comment("due=2020-01-01")],
      14: [comment("due=2020-01-01", "2020-01-01T00:00:00Z")], 15: [comment("missing-due")],
    }));
    writeFileSync(join(root, "gh"), [
      "#!/usr/bin/env bash",
      'if [[ "$1" == api && "$4" =~ issues/([0-9]+)/comments ]]; then jq --arg n "${BASH_REMATCH[1]}" \'[.[$n] // []]\' comments',
      'elif [[ "$1" == api ]]; then cat issues',
      'else printf "%s\\n" "$*" >> gh.log; fi',
      "",
    ].join("\n"), { mode: 0o755 });
    try {
      const run = () => spawnSync("bash", ["-c", workflow.jobs.remind.steps![0].run!], {
        cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GH_REPO: "example/pharos",
          GITHUB_SERVER_URL: "https://github.com", GITHUB_STEP_SUMMARY: summary },
      });
      writeFileSync(join(root, "issues"), JSON.stringify(pages));
      const result = run();
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toContain("::error::");
      const comments = readFileSync(log, "utf8");
      expect([...comments.matchAll(/^issue comment (\d+)/gm)].map((m) => m[1])).toEqual(["11", "14", "16", "17"]);
      expect(comments).toContain("<!-- ops-followup-reminder:due=2020-01-02 -->");
      expect(comments).toContain("Due: YYYY-MM-DD");
      const report = readFileSync(summary, "utf8");
      expect(report).toMatch(/decisions older than 2 days.*#18/);
      expect(report).toMatch(/invalid standalone.*#15.*#16.*#17/);
      expect(report).not.toMatch(/#19|#20/);
      writeFileSync(join(root, "issues"), JSON.stringify([pages[0]]));
      expect(run().status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

});

it("snapshots trusted base code and policy before PR checkout and scans the full range and tree before candidate policy", () => {
  const steps: WorkflowStep[] = prWorkflow().jobs.secrets.steps;
  const checkouts = steps.filter((step) => step.uses?.startsWith(checkoutRef));
  expect(checkouts[0].with?.ref).toBe("${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}");
  const snapshot = stepIdx(steps, '--snapshot-trusted="$RUNNER_TEMP/trusted-gitleaks"');
  const scanner = stepIdx(steps, 'run-gitleaks.ts" --range --tree --policy-root=');
  expect(snapshot).toBeGreaterThan(steps.indexOf(checkouts[0]));
  expect(snapshot).toBeLessThan(steps.indexOf(checkouts[1]));
  expect(scanner).toBeGreaterThan(steps.indexOf(checkouts[1]));
  // The trusted snapshot checkout is shallow. The range scan must restore full history.
  expectRunContains(steps[scanner], [
    'git fetch --no-tags origin "${GITLEAKS_HEAD_REF}"', "git fetch --no-tags --unshallow origin",
    'git cat-file -e "${GITLEAKS_BASE_REF}^{commit}"',
  ]);
  const trustedScans = steps.filter((step) => step.run?.includes('run-gitleaks.ts" --range --tree'));
  expect(trustedScans).toHaveLength(1);
  expect(steps[scanner]).toBe(trustedScans[0]);
  expect(steps[scanner].env?.GITLEAKS_BASE_REF).toBe("${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}");
  expect(steps[scanner].env?.GITLEAKS_HEAD_REF).toBe("${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}");
  expect(steps[scanner].run).toContain('--policy-root="$RUNNER_TEMP/trusted-gitleaks"');
  const candidate = stepByRun(steps, "--candidate-policy");
  expect(candidate?.run).toContain('--trusted-root="$RUNNER_TEMP/trusted-gitleaks"');
  expect(steps.indexOf(candidate!)).toBeGreaterThan(scanner);
});

describe("external scheduler delivery monitor", () => {
  const makeLiveness = (now: number, overrides: Record<string, unknown> = {}) => ({
    status: "healthy", unavailableReason: null, observedAt: now, lastAnyStartedAt: now - 30, lastFiveMinuteStartedAt: now - 30,
    ageSeconds: 30, warningAfterSec: 600, staleAfterSec: 1200,
    lanes: ["fiveMinuteReserveRecovery", "fiveMinuteTelegramAlerts", "digestTriggerPoll"].map((scheduleKey) => ({ scheduleKey, lastStartedAt: now - 30 })),
    heavy: { status: "healthy", scheduleKey: ["v9", "SupplyAttributionOffset"].join(""), lastStartedAt: now - 30, ageSeconds: 30, warningAfterSec: 1800, staleAfterSec: 2700, unavailableReason: null },
    expectedLanes: Object.entries(CRON_SCHEDULE_CADENCES).map(([scheduleKey, { intervalSec }]) => ({
      scheduleKey, lastStartedAt: now - 30, ageSeconds: 30, ...getScheduledLaneLivenessThresholds(intervalSec),
      status: "healthy", unavailableReason: null,
    })).filter(l => l.staleAfterSec <= CRON_SLOT_EXECUTIONS_RETENTION_SEC),
    ...overrides,
  });
  function runMonitor(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    const health = {
      status: "healthy", timestamp: now, warnings: [],
      schedulerLiveness: makeLiveness(now),
      operatorAlerts: {
        status: "healthy", operatorConfigured: true, lastDeliveredAt: now - 600,
        pendingSince: null, pendingAgeSec: null, maxPendingSec: 86_400,
        pendingProducers: [], reason: null, unavailableReason: null,
      },
      ...overrides,
    };
    const result = checkCronLiveness(health, now);
    return { status: result.ok ? 0 : 1, stdout: result.warnings.join(" ") };
  }
  it("rejects malformed health without echoing provider details", () => {
    expect(checkCronLiveness({ status: "healthy", schedulerLiveness: "private" }))
      .toEqual({ ok: false, errors: ["Scheduler health schema invalid"], warnings: [] });
  });
  it("accepts healthy delivery from both roles", () => {
    expect(runMonitor().status).toBe(0);
  });
  it.each(["heavy_scheduled_delivery_stalled", "heavy_scheduler_liveness_unavailable"])(
    "fails on %s even if both role status fields claim healthy", (warning) => {
      expect(runMonitor({ warnings: [warning] }).status).toBe(1);
    },
  );
  it("rejects missing clocks, partial registries, invalid Heavy evidence and stale lanes", () => {
    const s = makeLiveness(Math.floor(Date.now() / 1000));
    for (const patch of [
      { lanes: s.lanes.map(l => ({ ...l, lastStartedAt: null })) }, { expectedLanes: s.expectedLanes.slice(1) },
      { heavy: { ...s.heavy, scheduleKey: "quarterHourly" } },
      ...["degraded", "stale", "unavailable"].map(status => ({ heavy: { ...s.heavy, status } })),
      { expectedLanes: s.expectedLanes.map(l => ({ ...l, ageSeconds: l.staleAfterSec + 1 })) },
    ]) expect(runMonitor({ schedulerLiveness: { ...s, ...patch } }).status).toBe(1);
    expect(runMonitor({ operatorAlerts: { status: "stale", operatorConfigured: false, lastDeliveredAt: null, pendingSince: s.observedAt - 86_401, pendingAgeSec: 86_401, maxPendingSec: 86_400, pendingProducers: ["freshness"], reason: "operator-alert-delivery-pending", unavailableReason: null } }).status).toBe(1);
  });
  it("warns on a degraded lane inside its stale budget instead of opening an incident", () => {
    const now = Math.floor(Date.now() / 1000);
    const s = makeLiveness(now);
    Object.assign(s.expectedLanes.find(l => l.scheduleKey === "statusSelfCheckOffset")!,
      { lastStartedAt: now - 1801, ageSeconds: 1801, status: "degraded" });
    const result = runMonitor({ schedulerLiveness: s });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Scheduled lane delivery degraded");
  });
  it("treats an absent operator receipt as unknown instead of opening an incident", () => {
    const result = runMonitor({ operatorAlerts: undefined });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Operator alert receipt absent");
  });
  it.each(["bcb-selic-relay", "dependency-scenarios-refresh", "ops-followups", "ddr-curation-watch", "rebuild-pages",
    "safety-map-refresh", "shock-coverage-refresh", "validation-archive-roll", "codeql", "zizmor"])("reports a failed %s run in one issue", (name) => {
    const { incident, ...work } = readWorkflow(`${name}.yml`).jobs;
    expect([incident.needs].flat().sort()).toEqual(Object.keys(work).sort());
    expect(incident.if).toContain("!cancelled() && github.ref == 'refs/heads/main'");
    expect(incident).toMatchObject({ uses: "$/.github/workflows/upsert-incident-issue.yml", permissions: { contents: "read", issues: "write" } });
    expect(existsSync(incident.with.runbook ?? "docs/runbooks/workflow-incidents.md")).toBe(true);
  });
  it.each([
    [0, 0, 0, "outcome=success\n"], [3, 1_800_000_000_000, 0, "outcome=failure\n"], [null, 0, 1, ""], ["0", 0, 1, ""],
  ])("grades a dead-letter backlog of %s and never reads a gap as zero", (backlog_count, oldest_message_timestamp_ms, status, output) => {
    const root = mkdtempSync(join(tmpdir(), "pharos-dlq-"));
    try {
      const queues = ["reserve", "v9"].map((id) => ({ queue_id: id, queue_name: `pharos-${id}-continuation-dlq` }));
      const curl = `curl() { case "\${*: -1}" in */metrics) echo "$METRICS";; *) echo "$QUEUES";; esac; }\n`;
      const env = { ...process.env, RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "out"), GITHUB_STEP_SUMMARY: join(root, "summary"),
        GITHUB_REPOSITORY: "o/r", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", QUEUES: JSON.stringify({ result: queues }),
        METRICS: JSON.stringify({ success: true, result: { backlog_count, oldest_message_timestamp_ms } }) };
      writeFileSync(env.GITHUB_OUTPUT, "");
      const run = spawnSync("bash", ["-c", curl + stepById(readWorkflow("worker-memory-monitor.yml").jobs.memory.steps, "dlq")!.run], { env, encoding: "utf8" });
      expect([run.status, readFileSync(env.GITHUB_OUTPUT, "utf8")], run.stderr).toEqual([status, output]);
      if (output.includes("failure")) expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("| `pharos-v9-continuation-dlq` | 3 | 2027-01-15T08:00:00Z |");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("closes the delivery incident on a passing run", () => {
    const workflow = readWorkflow("cron-liveness.yml");
    const steps = workflow.jobs.delivery.steps as WorkflowStep[];
    expect(stepById(steps, "workspace")?.["continue-on-error"]).toBeUndefined();
    expect(stepById(steps, "health")?.run).toContain("check-cron-liveness.ts --execute");
    const action = "$/.github/actions/upsert-incident-issue";
    expect(actionStep(steps, action)?.with?.outcome).toContain("steps.health.outcome");
    expect(actionStep(readWorkflow("production-canaries.yml").jobs.incident.steps, action)).toBeDefined();
    const source = readRepoFile(action.slice(2) + "/action.yml");
    for (const expected of ["github-actions[bot]", "gh issue close", "pharos-incident:", "lookup", "Runbook"]) expect(source).toContain(expected);
    // The issue list can lag behind a new issue; a duplicate of a concurrent retry is still closed.
    const root = mkdtempSync(join(tmpdir(), "pharos-incident-"));
    try {
      const gh = `gh() { case "$1 $2" in "issue create") touch "$RUNNER_TEMP/new"; echo https://github.com/o/r/issues/12;; api*) [[ -f "$RUNNER_TEMP/new" ]] && echo "$LISTED" || echo '[[]]';; *) echo "$2 $3";; esac; }\n`;
      for (const [listed, calls] of [["", "edit 12"], [7, "edit 7\nclose 12"], [15, "edit 12\nclose 15"]] as const) {
        rmSync(join(root, "new"), { force: true });
        const issues = listed ? [{ number: listed, title: "t", user: { login: "github-actions[bot]" } }] : [];
        const run = spawnSync("bash", ["-c", gh + parseYaml(source).runs.steps[0].run], { encoding: "utf8", env: { ...process.env,
          RUNNER_TEMP: root, LISTED: JSON.stringify([issues]), KEY: "k", TITLE: "t", OUTCOME: "failure", RUNBOOK: "r", LABEL: "", BODY_FILE: "",
          RECOVERY_FILE: "", GH_REPO: "o/r", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1" } });
        expect([run.status, run.stdout.trim()], run.stderr).toEqual([0, `https://github.com/o/r/issues/12\n${calls}`]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Cloudflare deployment credential scope", () => {
  const credentialKeys = ["CLOUDFLARE_API_TOKEN", ...measurementsKeys];
  const upload = "Upload and verify pinned Heavy catalog before activation";
  const consumerSteps = (workflowName: string, jobName: string) => {
    const workflow = readWorkflow(workflowName);
    const job = workflow.jobs[jobName] as WorkflowJob & { steps: WorkflowStep[] };
    // Effective step environment = workflow env + job env + step env.
    const effective = job.steps.map((step) => ({
      step,
      env: { ...(workflow.env ?? {}), ...(job.env ?? {}), ...(step.env ?? {}) } as Record<string, string>,
    }));
    return {
      job,
      holders: effective
        .filter(({ env }) => credentialKeys.some((key) => env[key] !== undefined))
        .map(({ step }) => step.name),
      effective,
    };
  };

  it.each([
    ["deploy-worker", "deploy-cloudflare.yml", [
      "Run read-only Worker preflights before D1 mutation", upload, "Apply production D1 migrations",
      "Verify post-apply D1 schema", "Deploy heavy Worker", "Verify active heavy Worker deployment", "Deploy public Worker",
      "Verify active public Worker deployment", "Record verified Worker activation markers",
    ]],
    ["pages-release", "pages-release.yml", ["Publish immutable preview objects before Pages activation", "Deploy Pages", "Resolve active Pages deployment"]],
    ["monitor", "post-deploy-first-execution.yml", ["Read Cloudflare deployments and cron evidence"]],
  ])("%s exposes credentials only to named consumer steps", (jobName, path, consumers) => {
    const { job, holders, effective } = consumerSteps(path, jobName);
    for (const key of credentialKeys) expect(job.env?.[key]).toBeUndefined();
    expect(holders).toEqual(consumers);
    for (const { env, step } of effective) {
      if (!consumers.includes(step.name ?? "")) continue;
      if (step.name === upload) {
        expect(step.run).toContain("generate-worker-stablecoin-catalog.ts --upload");
        expect(env).toEqual(Object.fromEntries(measurementsKeys.map((key) => [key, secretRef(key)])));
        continue;
      }
      const token = jobName === "monitor" ? "CLOUDFLARE_MONITOR_API_TOKEN || secrets.CLOUDFLARE_API_TOKEN" : "CLOUDFLARE_API_TOKEN";
      expect([env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID]).toEqual([`\${{ secrets.${token} }}`, secretRef("CLOUDFLARE_ACCOUNT_ID")]);
    }
  });

  it("reads the deploy token directly only in production-environment jobs", () => {
    const fallback = /^\$\{\{ secrets\.CLOUDFLARE_(?:MONITOR|D1_WRITE)_API_TOKEN \|\| secrets\.CLOUDFLARE_API_TOKEN \}\}$/;
    for (const name of workflowNames()) {
      for (const [id, job] of Object.entries(readWorkflow(name).jobs as Workflow["jobs"])) {
        const production = [job.environment, (job.environment as { name?: string } | undefined)?.name].includes("production");
        for (const token of (job.steps ?? []).map((step) => step.env?.CLOUDFLARE_API_TOKEN)) {
          if (!production && token?.includes("secrets.CLOUDFLARE_API_TOKEN")) expect(token, `${name}:${id}`).toMatch(fallback);
        }
      }
    }
    expect(readWorkflow("dependency-scenarios-refresh.yml").jobs.scenarios.environment).toBe("production");
  });

  it("gates post-deploy first-execution monitor on main and confines its tokens", () => {
    const workflow = readWorkflow("post-deploy-first-execution.yml") as Workflow;
    const job = workflow.jobs.monitor;
    const steps = job.steps ?? [];
    expect([workflow.permissions, job.if, job.permissions]).toEqual([
      { contents: "read" }, onMain, { contents: "read", issues: "write" },
    ]);
    expect(steps.filter((s) => s.env?.GH_TOKEN !== undefined).map((s) => s.id)).toEqual(["open-issue"]);
    expect(stepById(steps, "issue")?.uses).toBe("$/.github/actions/upsert-incident-issue");
    expect(steps.filter((s) => s.env?.PHAROS_API_KEY !== undefined).map((s) => s.id)).toEqual(["stablecoins"]);
    expect(stepById(steps, "evaluate")?.env).toBeUndefined();
    expect(steps.find(step => step.if?.includes("status == 'pending'"))?.run).toContain(".pendingWarning");
    expect(actionStep(steps, checkoutRef)?.with?.["fetch-depth"]).toBe(0);
    for (const id of ["cloudflare", "evaluate"]) expect(stepById(steps, id)?.run).toContain("node --import tsx scripts/ci/check-post-deploy-first-execution.ts");
  });

  it("separates Pages build secrets and confines preview S3 credentials to the execution publisher", () => {
    const { job, effective } = consumerSteps("pages-release.yml", "pages-release");
    const consumer = (name: string) => effective.find(({ step }) => step.name === name);
    expect(job.env?.NEXT_PUBLIC_FORCE_SITE_DATA_PROXY).toBe("true");
    expect(job.env?.NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK).toBe("${{ vars.NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK }}");
    expect(job.env?.NEXT_PUBLIC_TURNSTILE_SITE_KEY).toBe("${{ vars.NEXT_PUBLIC_TURNSTILE_SITE_KEY }}");
    const pr = prWorkflow().jobs["pages-artifact"];
    for (const key of ["NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK", "NEXT_PUBLIC_TURNSTILE_SITE_KEY"]) {
      expect(pr.env?.[key]).toBe(job.env?.[key]);
    }
    const build = consumer("Build clean production export");
    expect(build?.env.SITE_API_SHARED_SECRET).toBe(secretRef("SITE_API_SHARED_SECRET"));
    expect(build?.env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    const guard = consumer("Reject signing key in exported site");
    expect(guard?.env.SITE_SESSION_SIGNING_KEY).toBe(secretRef("SITE_SESSION_SIGNING_KEY"));
    expect(guard?.step.run).toContain('grep -rqF -- "$SITE_SESSION_SIGNING_KEY" out');
    expect(guard?.step.run).toContain('[ -n "$SITE_SESSION_SIGNING_KEY" ]');
    expect(effective.indexOf(guard!)).toBe(effective.indexOf(build!) + 1);
    const archiveGuard = consumer("Reject secrets in retained release data");
    expect(archiveGuard?.step.run).toContain('[ -n "$secret" ] && grep -aqF -- "$secret" "$release_data_tar"');
    expect(effective[effective.indexOf(archiveGuard!) + 1]?.step.name).toBe("Retain post-refresh data for Pages PR and local replay");
    const marker = consumer("Verify deployment release marker");
    expect(marker?.env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    const probe = effective[effective.indexOf(marker!) + 1];
    expect(probe.env.DEPLOYMENT_URL).toBe(marker?.env.DEPLOYMENT_URL);
    expect(probe.step.run).toContain("await verifyPagesDeploymentCsp(process.env.DEPLOYMENT_URL)");
    const publisherName = "Publish immutable preview objects before Pages activation";
    const publisher = consumer(publisherName);
    expect(publisher?.step.run).toBe("npm run publish:social-previews -- --out-dir out --execute\nnpm run publish:dataset-editions -- --out-dir out --execute\n");
    expect(publisher?.step.if).toBeUndefined();
    expect(publisher?.step["continue-on-error"]).toBeUndefined();
    const artifactGate = consumer("Validate Pages artifact gates (size, CSS integrity, flags, phishing, SEO/continuity)");
    const deploy = consumer("Deploy Pages");
    expect(artifactGate).toBeDefined();
    expect(effective.indexOf(publisher!)).toBeGreaterThan(effective.indexOf(artifactGate!));
    expect(effective.indexOf(publisher!)).toBeLessThan(effective.indexOf(deploy!));
    const s3CredentialKeys = ["R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID", "R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY"];
    for (const key of s3CredentialKeys) {
      expect(job.env?.[key]).toBeUndefined();
      expect(publisher?.env[key]).toBe(`\${{ secrets.${key} }}`);
      expect(effective.filter(({ step, env }) => JSON.stringify({ ...step, env }).includes(key)).map(({ step }) => step.name)).toEqual([publisherName]);
    }
    for (const path of [".github/workflows/pages-prepare.yml", ".github/workflows/pull-request-checks.yml", ".github/actions/setup-workspace/action.yml"]) {
      const source = readRepoFile(path);
      for (const key of s3CredentialKeys) expect(source).not.toContain(key);
    }
    const bf = readWorkflow("backfill-dataset-editions.yml"), j = bf.jobs.backfill as WorkflowJob, s = j.steps!, cf = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];
    expect([bf.permissions, j.permissions, j.if, j.environment, bf.concurrency, Object.keys(bf.on), bf.on.workflow_dispatch.inputs.execute.default, s.some((x) => x.run?.includes("${{"))])
      .toEqual([{}, { contents: "read" }, onMain, { name: "production" }, { group: "backfill-dataset-editions", "cancel-in-progress": false }, ["workflow_dispatch"], false, false]);
    expect(s.map((x) => Object.keys(x.env ?? {}).filter((k) => x.env![k].includes("secrets.")).sort()).filter((k) => k.length))
      .toEqual([cf, [...cf, ...s3CredentialKeys]]);
  });
});
