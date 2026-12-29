import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { CRON_SLOT_EXECUTIONS_RETENTION_SEC } from "@shared/lib/retention-policy";
import { getScheduledLaneLivenessThresholds } from "@shared/lib/status-thresholds";
import { checkCronLiveness } from "../ci/check-cron-liveness";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { assertExecutableTestFiles } from "../lib/critical-ownership.mts";
import { collectNightlyTestFiles } from "../lib/nightly-test-tier.mts";
import { reconcileRedIssue, redIssuePlan } from "../ci/upsert-red-issue.ts";
import { criticalCoverageShards } from "../lib/critical-test-files.mts";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { INCIDENT_REGISTRY } from "../lib/incident-registry.mts";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";

type WorkflowStep = {
  id?: string; name?: string; uses?: string; run?: string; if?: string;
  "continue-on-error"?: boolean; "timeout-minutes"?: number;
  with?: Record<string, unknown>; env?: Record<string, string>;
};
type WorkflowJob = {
  name?: string; environment?: unknown; needs?: string | string[]; if?: string;
  permissions?: string | Record<string, string>; "continue-on-error"?: boolean;
  "timeout-minutes"?: number; env?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  outputs?: Record<string, string>; strategy?: Record<string, unknown>; steps?: WorkflowStep[];
  uses?: string; with?: Record<string, unknown>; secrets?: Record<string, string>;
};
type CompositeAction = {
  runs?: { steps?: WorkflowStep[] };
};
type Workflow = {
  on?: Record<string, unknown>; permissions?: string | Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean; queue?: string };
  env?: Record<string, string>; jobs: Record<string, WorkflowJob>;
};

const files = new Map<string, string>();
const workflows = new Map<string, ReturnType<typeof parseYaml>>();
const readRepoFile = (path: string) => {
  if (!files.has(path)) files.set(path, readFileSync(resolve(process.cwd(), path), "utf8"));
  return files.get(path)!;
};
const readWorkflow = (name: string) => {
  if (!workflows.has(name)) workflows.set(name, parseYaml(readRepoFile(`.github/workflows/${name}`)));
  return workflows.get(name);
};

const prWorkflow = () => readWorkflow("pull-request-checks.yml") as Workflow;
const nightlyWorkflow = () => readWorkflow("nightly-validation.yml") as Workflow;
const weeklyWorkflow = () => readWorkflow("weekly-validation.yml") as Workflow;
const deployWorkflow = () => readWorkflow("deploy-cloudflare.yml") as Workflow;
const workflowNames = () => readdirSync(resolve(process.cwd(), ".github/workflows")).filter((file) => file.endsWith(".yml"));
const actionNames = () => readdirSync(resolve(process.cwd(), ".github/actions")).filter((dir) => existsSync(resolve(process.cwd(), `.github/actions/${dir}/action.yml`)));

const workspaceAction = "$/.github/actions/setup-workspace";
const localWorkspaceAction = "./.github/actions/setup-workspace";
const checkoutRef = "actions/checkout@";
const measurementsKeys = ["CLOUDFLARE_ACCOUNT_ID", "R2_MEASUREMENTS_ACCESS_KEY_ID", "R2_MEASUREMENTS_SECRET_ACCESS_KEY"];

const namedStep = (steps: WorkflowStep[] | undefined, name: string) => steps?.find((step) => step.name === name);
const stepByRun = (steps: WorkflowStep[] | undefined, fragment: string) => steps?.find((step) => step.run?.includes(fragment));
const stepIdx = (steps: WorkflowStep[], fragment: string) => steps.findIndex((step) => step.run?.includes(fragment));
const actionIndex = (steps: WorkflowStep[], prefix: string) => steps.findIndex((step) => step.uses?.startsWith(prefix));
const hasInvalidGhApiSlurpWithJq = (script: string): boolean => {
  const collapsed = script.replace(/\\\r?\n/g, " ");
  const stripped = collapsed.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  return stripped.split(/[|\n;]|&&|\|\|/).some(
    (segment) => /\bgh\s+api\b/.test(segment)
      && /(?:^|\s)--slurp(?:\s|$|=)/.test(segment)
      && /(?:^|\s)(?:--jq|--template)(?:\s|$|=)/.test(segment),
  );
};

describe("CI security and action pinning", () => {
  it("pins every external action reference to a 40-char commit SHA across workflows and composite actions", () => {
    for (const name of workflowNames()) {
      const workflow = readWorkflow(name) as Workflow;
      for (const [jobId, job] of Object.entries(workflow.jobs)) {
        for (const step of job.steps ?? []) {
          if (!step.uses || step.uses.startsWith("./") || step.uses.startsWith("$/")) continue;
          expect(step.uses, `${name}:${jobId}`).toMatch(/@[a-f0-9]{40}$/);
        }
      }
    }
    for (const dir of actionNames()) {
      const action = parseYaml(readRepoFile(`.github/actions/${dir}/action.yml`)) as CompositeAction;
      for (const step of action.runs?.steps ?? []) {
        if (!step.uses || step.uses.startsWith("./") || step.uses.startsWith("$/")) continue;
        expect(step.uses, `.github/actions/${dir}/action.yml`).toMatch(/@[a-f0-9]{40}$/);
      }
    }
  });

  it("enforces persist-credentials: false, write-free top-level permissions on multi-job workflows, and step-scoped secrets", () => {
    const stepOnlySecrets = [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_MONITOR_API_TOKEN",
      "CLOUDFLARE_D1_WRITE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_STATE_DRIFT_API_TOKEN",
      "CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN",
      "GOOGLE_SAFE_BROWSING_API_KEY",
      "SHOCK_COVERAGE_GITHUB_TOKEN",
      "PHAROS_API_KEY",
      "SITE_SESSION_SIGNING_KEY",
      ...measurementsKeys,
    ];
    for (const name of workflowNames()) {
      const workflow = readWorkflow(name) as Workflow;
      const jobEntries = Object.entries(workflow.jobs);

      for (const key of stepOnlySecrets) {
        expect(workflow.env?.[key], `${name}:workflow.env:${key}`).toBeUndefined();
      }

      expect(workflow.permissions, `${name}:workflow.permissions`).not.toBe("write-all");
      if (jobEntries.length > 1) {
        expect(workflow.permissions, `${name}:top-level permissions`).toBeDefined();
        expect(typeof workflow.permissions, `${name}:top-level permissions object`).toBe("object");
        for (const [scope, level] of Object.entries((workflow.permissions ?? {}) as Record<string, string>)) {
          expect(level, `${name}:permissions.${scope}`).not.toBe("write");
        }
      }

      const reusableOnly = Object.keys(workflow.on ?? {}).length === 1 && Object.hasOwn(workflow.on ?? {}, "workflow_call");

      for (const [id, job] of jobEntries) {
        expect(job.permissions, `${name}:${id}:permissions`).not.toBe("write-all");
        const jobPerms = typeof job.permissions === "object" && job.permissions !== null ? job.permissions : undefined;
        for (const key of stepOnlySecrets) {
          expect(job.env?.[key], `${name}:${id}:env:${key}`).toBeUndefined();
        }
        for (const step of job.steps ?? []) {
          if (step.uses?.startsWith(checkoutRef)) {
            expect(step.with?.["persist-credentials"], `${name}:${id}:checkout`).toBe(false);
          }
          if (step.run && hasInvalidGhApiSlurpWithJq(step.run)) {
            expect.fail(`${name}:${id} combines gh api --slurp with --jq/--template`);
          }
        }
        const production = [job.environment, (job.environment as { name?: string } | undefined)?.name].includes("production");
        if (JSON.stringify(job).includes("CLOUDFLARE_D1_WRITE_API_TOKEN")) {
          expect(production, `${name}:${id} reads CLOUDFLARE_D1_WRITE_API_TOKEN outside production`).toBe(true);
        }
        if (production) {
          expect(jobPerms?.issues, `${name}:${id} must not hold issues: write in production environment`).not.toBe("write");
        }
        if (!reusableOnly && jobPerms?.issues === "write") {
          const effectiveConcurrency = job.concurrency ?? workflow.concurrency;
          expect(effectiveConcurrency?.group, `${name}:${id} issues:write requires serialized concurrency group`).toBeTruthy();
          expect(effectiveConcurrency?.["cancel-in-progress"], `${name}:${id} issues:write must not cancel in progress`).toBe(false);
        }
      }
    }
    for (const dir of actionNames()) {
      const action = parseYaml(readRepoFile(`.github/actions/${dir}/action.yml`)) as CompositeAction;
      for (const step of action.runs?.steps ?? []) {
        if (step.run && hasInvalidGhApiSlurpWithJq(step.run)) {
          expect.fail(`.github/actions/${dir}/action.yml combines gh api --slurp with --jq/--template`);
        }
      }
    }
    expect(hasInvalidGhApiSlurpWithJq('gh api --paginate --slurp "repos/a/b?state=open&per_page=100" --jq ".[]"')).toBe(true);
    expect(hasInvalidGhApiSlurpWithJq('gh api --paginate --slurp \\\n  "repos/a/b?a=1&b=2" \\\n  --template "{{.}}"')).toBe(true);
    expect(hasInvalidGhApiSlurpWithJq('gh api --paginate --slurp "repos/a/b?a=1&b=2" | jq -er "length"')).toBe(false);
  });

  it("gates every dispatchable secret-reading job on main", () => {
    for (const name of workflowNames()) {
      const workflow = readWorkflow(name) as Workflow;
      if (!Object.hasOwn(workflow.on ?? {}, "workflow_dispatch")) continue;
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if (/\bsecrets\.[A-Z]/.test(JSON.stringify(job))) {
          expect(job.if, `${name}:${id}`).toContain("github.ref == 'refs/heads/main'");
        }
      }
    }
  });

  it("reads the deploy token directly only in production-environment jobs", () => {
    const fallback = /^\$\{\{ secrets\.CLOUDFLARE_(?:MONITOR|D1_WRITE)_API_TOKEN \|\| secrets\.CLOUDFLARE_API_TOKEN \}\}$/;
    for (const name of workflowNames()) {
      for (const [id, job] of Object.entries((readWorkflow(name) as Workflow).jobs)) {
        const production = [job.environment, (job.environment as { name?: string } | undefined)?.name].includes("production");
        for (const token of (job.steps ?? []).map((step) => step.env?.CLOUDFLARE_API_TOKEN)) {
          if (!production && token?.includes("secrets.CLOUDFLARE_API_TOKEN")) {
            expect(token, `${name}:${id}`).toMatch(fallback);
          }
        }
      }
    }
    expect((readWorkflow("data-refresh.yml") as Workflow).jobs["dependency-scenarios"].environment).toBe("production");
    expect((readWorkflow("data-refresh.yml") as Workflow).jobs["bcb-selic"].environment).toBe("production");
  });

  it("resolves local action references only in pull-request-checks after workflow-commit checkout", () => {
    let localJobs = 0;
    for (const name of workflowNames()) {
      const workflow = readWorkflow(name) as Workflow;
      for (const [id, job] of Object.entries(workflow.jobs)) {
        const steps = job.steps ?? [];
        const local = steps.findIndex((step) => step.uses?.startsWith("./"));
        if (local < 0) continue;
        localJobs++;
        expect(`${name}:${id}`).toMatch(/^pull-request-checks\.yml:/);
        expect(Object.keys(workflow.on ?? {})).toEqual(["pull_request"]);
        const checkout = actionIndex(steps, checkoutRef);
        expect(checkout, id).toBeGreaterThanOrEqual(0);
        expect(checkout, id).toBeLessThan(local);
        expect(steps[checkout].with?.ref, id).toBeUndefined();
      }
    }
    expect(localJobs).toBe(3);
  });

  it("disables writable workspace caches in credential-holding deploy and secret-reading jobs", () => {
    const setupRefs = new Set([workspaceAction, localWorkspaceAction]);
    const setupOf = (job: WorkflowJob) => job.steps?.find((step) => setupRefs.has(step.uses ?? ""));
    const setupAction = parseYaml(readRepoFile(".github/actions/setup-workspace/action.yml")) as {
      inputs: Record<string, { default?: string }>;
    };
    const effectiveInput = (step: WorkflowStep, key: string): string => {
      const explicit = step.with?.[key];
      if (explicit !== undefined) return String(explicit);
      return String(setupAction.inputs[key]?.default ?? "");
    };
    expect(setupOf(deployWorkflow().jobs["pages-prepare"])?.with?.["node-modules-cache"]).toBe("false");
    expect(setupOf(deployWorkflow().jobs["deploy-worker"])?.with?.["node-modules-cache"]).toBe("false");
    expect(deployWorkflow().jobs["pages-release"].steps?.some((s) => s.uses?.startsWith("actions/cache"))).toBe(false);
    for (const name of workflowNames()) {
      const workflow = readWorkflow(name) as Workflow;
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if (!/\bsecrets\s*(?:\.|\[)/i.test(JSON.stringify([workflow.env, job]))) continue;
        for (const step of job.steps ?? []) {
          expect(step.uses ?? "", `${name}:${id}`).not.toMatch(/^actions\/cache(?:\/save)?@/);
          if (step.uses?.startsWith("actions/setup-node@")) {
            expect(step.with?.cache, `${name}:${id} must not enable setup-node cache`).toBeUndefined();
          }
          if (!setupRefs.has(step.uses ?? "")) continue;
          for (const input of ["cache-npm", "node-modules-cache", "browser-cache", "static-cache"]) {
            expect(effectiveInput(step, input), `${name}:${id} reads secrets and must not enable ${input} (explicit or via default)`)
              .toBe("false");
          }
        }
      }
    }
  });

  it("uses system Chrome for the production performance probe", () => {
    const steps = (readWorkflow("production-canaries.yml") as Workflow).jobs["pages-browser"].steps;
    const setup = steps?.find((step) => step.uses === workspaceAction);
    expect(setup?.with?.["install-playwright-chromium"]).toBeUndefined();
    expect(readRepoFile("scripts/maintenance/probe-page-performance.mjs")).toContain("await launchChromiumBrowser(chromium)");
  });

  it("selects only bootstrap-safe IDs and keeps full generation enabled for history consumers", () => {
    const artifacts = GENERATED_ARTIFACT_REGISTRY as Array<{ id: string; bootstrap?: boolean }>;
    const safe = new Set(artifacts.filter((artifact) => artifact.bootstrap).map((artifact) => artifact.id));
    for (const name of workflowNames()) {
      for (const [id, job] of Object.entries((readWorkflow(name) as Workflow).jobs)) {
        for (const step of job.steps ?? []) {
          if (step.uses !== workspaceAction && step.uses !== localWorkspaceAction) continue;
          const inputs = step.with ?? {};
          if (inputs["bootstrap-history"] === "true") {
            expect(inputs["bootstrap-generated"], `${name}:${id}`).toBe("true");
          }
          if (inputs["bootstrap-only"] === undefined) continue;
          expect(inputs["bootstrap-generated"], `${name}:${id}`).not.toBe("true");
          for (const artifact of String(inputs["bootstrap-only"]).split(",")) {
            expect(safe, `${name}:${id}`).toContain(artifact);
          }
        }
      }
    }
  });

  it("limits stalled Git transfers and filters full-history checkouts except historical blob consumers", () => {
    for (const workflow of [prWorkflow(), deployWorkflow()]) {
      expect(workflow.env).toMatchObject({ GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "60" });
    }
    // Scanners, detached evaluator, parent-baseline ratchet and git archive need historical file contents.
    const fullBlobs = new Set(["secrets", "gitleaks", "dependency-scenarios", "full-static", "test-plan-parity"]);
    for (const name of workflowNames()) {
      for (const [id, job] of Object.entries((readWorkflow(name) as Workflow).jobs)) {
        for (const step of job.steps ?? []) {
          if (!step.uses?.startsWith(checkoutRef) || step.with?.["fetch-depth"] !== 0) continue;
          expect(step.with.filter, `${name}:${id}`).toBe(fullBlobs.has(id) ? undefined : "blob:none");
        }
      }
    }
  });

  it("retains complete guard results on successful and failed PRs without publishing compiler caches", () => {
    const { prepare, validation } = prWorkflow().jobs;
    const prepareSteps = prepare.steps ?? [];
    const setupStep = prepareSteps.find((step) => step.id === "setup-workspace");
    expect(setupStep?.with?.["setup-node"]).toBe("false");
    expect(setupStep?.with?.["bootstrap-generated"]).toBe("${{ steps.precheck.outputs.docs_only == 'true' && 'false' || 'true' }}");
    expect(prepareSteps.findIndex((step) => step.id === "precheck"))
      .toBeLessThan(prepareSteps.findIndex((step) => step.id === "setup-workspace"));
    expect(prepareSteps.findIndex((step) => step.id === "classify"))
      .toBeGreaterThan(prepareSteps.findIndex((step) => step.id === "setup-workspace"));
    const docsBootstrap = namedStep(prepareSteps, "Bootstrap catalog projections for docs validation");
    expect(docsBootstrap?.if).toBe("${{ steps.classify.outputs.docs_only == 'true' }}");
    expect(docsBootstrap?.run).toContain("--only=stablecoin-client-registry");
    const planStep = prepareSteps.find((step) => step.id === "test-corpus-budget");
    expect(planStep?.run).toContain("generate-pr-workflow-matrix.ts");
    expect(planStep?.run).toContain("--plan");
    expect(planStep?.env?.INCIDENT_REVIEW_KEYS_REQUIRED).toBe("${{ steps.classify.outputs.incident_review_keys_required }}");
    expect(planStep?.env?.NEW_ASSET_EVIDENCE_PACKET_REQUIRED).toBe("${{ steps.classify.outputs.new_asset_evidence_packet_required }}");
    const historyStep = prepareSteps.find((step) => step.id === "bootstrap-history");
    expect(historyStep?.run).toContain("requiresHistoryBootstrap");
    expect(historyStep?.run).not.toContain("buildPrImportGraph");

    expect(validation.steps?.find((step) => step.id === "restore-workspace")?.with?.["static-cache"])
      .toBe("${{ matrix.lane == 'static-compile' && 'true' || 'false' }}");
    const upload = validation.steps?.find((step) => step.with?.path === "${{ runner.temp }}/static-results.json");
    expect(upload?.if).toBe("${{ always() && matrix.lane == 'static-guards' }}");
    expect(upload?.uses).toMatch(/^actions\/upload-artifact@/);
    for (const job of Object.values(prWorkflow().jobs)) {
      expect(job.steps?.some((step) => step.uses?.startsWith("actions/cache/save@"))).toBe(false);
    }
  });

  it("snapshots trusted base gitleaks before PR checkout and scans unshallowed history", () => {
    const steps = prWorkflow().jobs.secrets.steps ?? [];
    const checkouts = steps.filter((step) => step.uses?.startsWith(checkoutRef));
    expect(checkouts[0]?.with?.ref).toBe("${{ github.event.pull_request.base.sha }}");
    const snapshot = stepIdx(steps, '--snapshot-trusted="$RUNNER_TEMP/trusted-gitleaks"');
    const scanner = stepIdx(steps, 'run-gitleaks.ts" --range --tree --policy-root=');
    const candidate = stepByRun(steps, "--candidate-policy");
    expect(snapshot).toBeGreaterThan(steps.indexOf(checkouts[0]!));
    expect(snapshot).toBeLessThan(steps.indexOf(checkouts[1]!));
    expect(scanner).toBeGreaterThan(steps.indexOf(checkouts[1]!));
    expect(steps[scanner]?.run).toContain("git fetch --no-tags --unshallow origin");
    expect(steps[scanner]?.run).toContain('--policy-root="$RUNNER_TEMP/trusted-gitleaks"');
    expect(candidate?.run).toContain('--trusted-root="$RUNNER_TEMP/trusted-gitleaks"');
  });

  it("confines prepare token steps before setup-workspace and adopts only bot-owned tracking issues", () => {
    const prepare = prWorkflow().jobs.prepare;
    expect(prepare.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
    const steps = prepare.steps ?? [];
    const tokenSteps = steps.filter((step) => step.env?.GH_TOKEN !== undefined);
    expect(tokenSteps).toHaveLength(1);
    expect(tokenSteps[0]?.run).not.toMatch(/\b(npm|npx|node)\b/);
    expect(tokenSteps[0]?.run).toContain("gh pr view");
    expect(tokenSteps[0]?.run).toContain("--limit=5");
    expect(tokenSteps[0]?.run).toContain("wait \"${labels_pid}\"");
    expect(tokenSteps[0]?.run).toContain("wait \"${runs_pid}\"");
    expect(steps.indexOf(tokenSteps[0]!)).toBeLessThan(steps.findIndex((step) => step.id === "classify"));
    expect(steps.indexOf(tokenSteps[0]!)).toBeLessThan(steps.findIndex((step) => step.uses === localWorkspaceAction));

    // pages-artifact confines all token-bearing steps before setup-workspace,
    // gates PHAROS_VISUAL_QA=auto strictly on pull_request, and uploads visual-qa.
    const pagesJob = prWorkflow().jobs["pages-artifact"];
    expect(pagesJob.permissions).toEqual({ contents: "read", actions: "read" });
    const pagesSteps = pagesJob.steps ?? [];
    const pagesSetupIdx = pagesSteps.findIndex((step) => step.uses === localWorkspaceAction);
    const pagesTokenSteps = pagesSteps.filter((step) => step.env?.GH_TOKEN !== undefined);
    expect(pagesTokenSteps.length).toBeGreaterThanOrEqual(2);
    for (const step of pagesTokenSteps) {
      expect(pagesSteps.indexOf(step)).toBeLessThan(pagesSetupIdx);
    }
    const replayStep = namedStep(pagesSteps, "Replay release data and enforce Pages artifact gates");
    expect(replayStep?.env?.PHAROS_VISUAL_QA).toBe("${{ github.event_name == 'pull_request' && 'auto' || '' }}");
    expect(replayStep?.env?.PR_BASE_SHA).toBeTruthy();
    expect(replayStep?.env?.PR_HEAD_SHA).toBeTruthy();
    const visualUpload = namedStep(pagesSteps, "Upload Visual QA and DOM visibility report");
    expect(visualUpload?.if).toContain("github.event_name == 'pull_request'");
    expect(visualUpload?.with?.name).toBe("visual-qa-${{ github.sha }}");

    const baselineAcquire = namedStep(pagesSteps, "Acquire baseline DOM manifest from main");
    expect(baselineAcquire?.run).toContain('.conclusion != "cancelled"');
    expect(baselineAcquire?.run).toContain("(keys | length) > 0");

    // Baseline hydrated DOM manifest is uploaded separately in nightly (main)
    // whenever not cancelled (so unrelated job failures don't starve PR diffs)
    // and never bundled into pages-release-data.
    const nightlyLighthouse = nightlyWorkflow().jobs.lighthouse;
    expect(nightlyLighthouse.if).toContain("github.ref == 'refs/heads/main'");
    const baselineUpload = namedStep(nightlyLighthouse.steps, "Retain hydrated Pages DOM manifest baseline");
    expect(baselineUpload?.if).toContain("!cancelled() && github.ref == 'refs/heads/main'");
    expect(baselineUpload?.with?.name).toBe("pages-dom-manifest-${{ github.sha }}");
    expect(readRepoFile(".github/workflows/deploy-cloudflare.yml")).not.toContain("pages-dom-manifest");

    for (const name of ["curation-weekly", "ops-daily", "data-refresh", "deploy-cloudflare", "safety-map-refresh", "shock-coverage-refresh", "cron-liveness", "production-canaries", "validation-archive-roll", "worker-memory-monitor", "security"]) {
      const workflow = readRepoFile(`.github/workflows/${name}.yml`);
      if (workflow.includes("uses: $/.github/actions/upsert-incident-issue") || workflow.includes("scripts/ci/upsert-incident-issue.ts --execute --batch")) {
        const cli = readRepoFile("scripts/ci/upsert-incident-issue.ts");
        expect(cli, name).toContain('BOT_LOGIN = "github-actions[bot]"');
        expect(cli, name).toMatch(/\.user\?\.login === BOT_LOGIN/);
      } else {
        expect(workflow, name).toMatch(/\.user\??\.login ===? "github-actions\[bot\]"|\.author\.login == "app\/github-actions"/);
      }
    }
  });
});

it("keeps incident metadata aligned with producers and confines the memory batch to its writer", () => {
  const registered = new Map(INCIDENT_REGISTRY.map(entry => [entry.key, entry]));
  expect(registered.size).toBe(INCIDENT_REGISTRY.length);
  const used = new Set<string>();
  for (const name of workflowNames()) {
    for (const job of Object.values((readWorkflow(name) as Workflow).jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.endsWith("/upsert-incident-issue")) continue;
        const key = String(step.with?.key);
        const entry = registered.get(key);
        expect(entry?.title, key).toBe(step.with?.title);
        expect(entry?.labels, key).toEqual(step.with?.label ? [step.with.label] : []);
        expect(entry?.policy ?? "incident", key).toBe(step.with?.policy ?? "incident");
        if (step.with?.runbook) expect(entry?.runbook, key).toBe(step.with.runbook);
        used.add(key);
      }
    }
  }
  const memory = (readWorkflow("worker-memory-monitor.yml") as Workflow).jobs;
  expect(Object.keys(memory).filter(key => (memory[key].permissions as Record<string, string>)?.issues === "write")).toEqual(["incident"]);
  const writer = memory.incident.steps?.find(step => step.run?.includes("--execute --batch"));
  expect(writer?.env?.GH_TOKEN).toBe("${{ github.token }}");
  for (const match of writer!.run!.matchAll(/incident\("([^"]+)"/g)) used.add(match[1]);
  expect(used).toEqual(new Set(registered.keys()));
});

describe("deploy safety and credential isolation", () => {
  it("runs credential-scrubbed preflights before D1 migration and deploys heavy then public with proofs", () => {
    const steps = deployWorkflow().jobs["deploy-worker"].steps ?? [];
    const preflight = stepIdx(steps, "npm run check:worker-package");
    const upload = stepIdx(steps, "generate-worker-stablecoin-catalog.ts --upload");
    const migration = stepIdx(steps, "d1 migrations apply");
    const heavyDeploy = steps.findIndex((s) => /wrangler deploy.*--config wrangler\.heavy\.toml/.test(s.run ?? ""));
    const heavyVerify = steps.findIndex((s) => s.id === "verify-heavy-deployment");
    const publicDeploy = steps.findIndex((s) => /wrangler deploy.*--config wrangler\.toml/.test(s.run ?? ""));
    const publicVerify = steps.findIndex((s) => s.id === "verify-worker-deployment");
    const markers = steps.findIndex((s) => s.name === "Record verified Worker activation markers");

    expect(steps.filter((s) => s.run?.includes("d1 migrations apply"))).toHaveLength(1);
    expect(steps[preflight]?.run).toContain("env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm run check:migrations");
    expect(steps[preflight]?.run).toContain("env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm run check:worker-package");
    expect(steps[preflight]?.run).toContain("run-post-deploy-acceptance.ts --queue-preflight");
    expect(steps[preflight]?.run).not.toContain("wrangler queues info");
    expect([preflight, upload, migration, heavyDeploy, heavyVerify, publicDeploy, publicVerify, markers])
      .toEqual([preflight, upload, migration, heavyDeploy, heavyVerify, publicDeploy, publicVerify, markers].sort((a, b) => a - b));
    expect(preflight).toBeGreaterThanOrEqual(0);
    expect(steps[heavyDeploy]?.run).toContain('--tag "sha-${GITHUB_SHA}"');
    expect(steps[heavyDeploy]?.run).toContain('--define "__PHAROS_EVALUATOR_COMMIT_SHA__:\\"${GITHUB_SHA}\\""');
    expect(steps[heavyDeploy]?.run).toContain('--message "GitHub Actions deploy ${GITHUB_SHA}"');
    expect(steps[heavyVerify]?.env?.VERIFY_WORKER_VERSION_TAG).toBe("true");
    expect(steps[publicDeploy]?.run).toContain('--tag "sha-${GITHUB_SHA}"');
    expect(steps[publicDeploy]?.run).toContain('--define "__PHAROS_EVALUATOR_COMMIT_SHA__:\\"${GITHUB_SHA}\\""');
    expect(steps[publicDeploy]?.run).toContain('--message "GitHub Actions deploy ${GITHUB_SHA}"');
    expect(steps[publicVerify]?.env?.VERIFY_WORKER_VERSION_TAG).toBe("true");
    expect(steps[markers]?.run).toContain("WHERE excluded.updated_at >= cache.updated_at");
    expect(steps[markers]?.run).not.toContain("exit 0");
    // Both heavy and public activation markers are written in a single batched wrangler d1 execute call.
    expect(steps[markers]?.run?.match(/wrangler d1 execute/g)).toHaveLength(1);
    expect(steps[markers]?.run).toContain("worker-active-version:heavy");
    expect(steps[markers]?.run).toContain("worker-active-version:public");
    const scenarioSteps = (readWorkflow("data-refresh.yml") as Workflow).jobs["dependency-scenarios"].steps ?? [];
    expect(scenarioSteps.some((s) =>
      s.run?.includes("SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST") &&
      s.run?.includes("EXPECTED_EVALUATION_BUILD_DIGEST"),
    )).toBe(true);
    expect(scenarioSteps.some((s) =>
      s.run?.includes("git worktree add") &&
      s.if?.includes("needs_worktree == 'true'"),
    )).toBe(true);
  });

  it("scopes deploy and signing secrets to explicit consumer steps and blocks leaks in Pages exports", () => {
    const credentialKeys = ["CLOUDFLARE_API_TOKEN", ...measurementsKeys];
    for (const [jobName, file] of [
      ["deploy-worker", "deploy-cloudflare.yml"],
      ["pages-release", "deploy-cloudflare.yml"],
      ["post-deploy", "cron-liveness.yml"],
    ] as const) {
      const job = (readWorkflow(file) as Workflow).jobs[jobName];
      for (const key of credentialKeys) expect(job.env?.[key], `${file}:${jobName}:${key}`).toBeUndefined();
    }

    for (const file of ["deploy-cloudflare.yml", "production-canaries.yml", "weekly-validation.yml"]) {
      const workflow = readWorkflow(file) as Workflow;
      expect(workflow.env?.SITE_SESSION_SIGNING_KEY, file).toBeUndefined();
      for (const job of Object.values(workflow.jobs)) expect(job.env?.SITE_SESSION_SIGNING_KEY, file).toBeUndefined();
    }

    const deploy = deployWorkflow();
    expect(deploy.permissions).toEqual({});
    expect(deploy.jobs["first-execution-kick"]).toBeUndefined();
    expect(JSON.stringify(deploy.jobs["pages-prepare"])).not.toMatch(/\bsecrets\./);
    expect(deploy.jobs["pages-prepare"].permissions).toEqual({ contents: "read" });
    expect(deploy.jobs["pages-release"].needs).toEqual(["plan", "deploy-worker", "pages-prepare"]);
    expect(deploy.jobs["pages-release"].environment).toEqual({ name: "production", url: expect.any(String) });

    const pagesSteps = deploy.jobs["pages-release"].steps ?? [];
    const build = namedStep(pagesSteps, "Build clean production export")!;
    expect(build.run).toContain("env -u SITE_API_SHARED_SECRET npx --no-install next build --webpack");
    expect(build.run).toContain("env -u SITE_API_SHARED_SECRET -u SITE_SESSION_SIGNING_KEY npm run postbuild");
    expect(namedStep(pagesSteps, "Reject signing key in exported site")?.run).toContain('grep -rqF -- "$SITE_SESSION_SIGNING_KEY" out');
    expect(namedStep(pagesSteps, "Reject secrets in retained release data")?.run).toContain('grep -aqF -- "$secret" "$release_data_tar"');
    expect(readRepoFile(".github/workflows/deploy-cloudflare.yml")).not.toContain("PHAROS_PAGES_REPLAY");
    expect(readRepoFile(".github/workflows/deploy-cloudflare.yml")).not.toContain("indexnow-pending");
    for (const [jobId, job] of Object.entries(deploy.jobs)) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? "", `deploy-cloudflare.yml:${jobId}:${step.name ?? step.id ?? "step"}`).not.toContain("${{");
      }
    }

    const markerStep = namedStep(pagesSteps, "Write release marker")!;
    expect(markerStep.run).toContain("scripts/maintenance/wait-pages-release-marker.ts --write out/__pharos_release.json --refresh-result");
    const markerWriter = readRepoFile("scripts/maintenance/wait-pages-release-marker.ts");
    for (const field of ["refreshedAt", "refreshComplete", "datasetEditionDate", "latestDailyDigestDate", "latestWeeklyDigestDate"]) {
      expect(markerWriter).toContain(field);
    }

    const validation = namedStep(pagesSteps, "Validate prepared workspace artifact name")!;
    const sha = "a".repeat(40);
    const producerName = `pages-workspace-production-123-1-${sha}`;
    for (const [name, status] of [
      [producerName, 0], ["", 1], [`pages-workspace-production-456-1-${sha}`, 1],
      [`pages-workspace-production-123-1-${"b".repeat(40)}`, 1], [`${producerName}\ninjected=value`, 1],
    ] as const) {
      const result = spawnSync("bash", ["-e", "-c", validation.run!], {
        env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: sha, WORKSPACE_ARTIFACT_NAME: name },
        encoding: "utf8",
      });
      expect(result.status).toBe(status);
    }

    const packStep = stepByRun(deploy.jobs["pages-prepare"].steps, "tar -I")!;
    expect(packStep.run).toContain("workspaceArchivePaths");
    expect(packStep.run).toContain("--exclude='.cache/generated-artifacts'");
    const nodeScript = packStep.run!.match(/node --input-type=module -e '([\s\S]*?)'/)?.[1];
    expect(nodeScript).toBeTruthy();
    const derived = spawnSync(process.execPath, ["--input-type=module", "-e", nodeScript!], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(derived.status, derived.stderr).toBe(0);
    const packedPaths = derived.stdout.trim().split("\n").filter(Boolean);
    const compileInputOutputs = (GENERATED_ARTIFACT_REGISTRY as Array<{ buildLifecycle: string; outputPaths: string[] }>)
      .filter((a) => a.buildLifecycle === "compile-input")
      .flatMap((a) => a.outputPaths)
      .map((path) => path.replace(/\/\*\*$/, ""));
    expect(packedPaths).toEqual(expect.arrayContaining(["node_modules", ...compileInputOutputs]));
  });

  it("keeps nightly/weekly validation invariants and executable nightly test discovery intact", () => {
    assertExecutableTestFiles(collectNightlyTestFiles());
    const nightly = nightlyWorkflow();
    const weekly = weeklyWorkflow();
    const shards = weekly.jobs["critical-coverage"];
    expect(shards.strategy).toEqual({ "fail-fast": false, matrix: { shard: criticalCoverageShards().map(({ id }) => Number(id)) } });
    expect(nightly.jobs["full-static"].steps?.some((s) => s.run?.includes("check:test-corpus-budget"))).toBe(false);
    expect(nightly.jobs["test-timings"].if).toContain("refs/heads/main");

    for (const lane of ["nightly", "weekly"] as const) {
      const { jobs } = lane === "nightly" ? nightly : weekly;
      const red = jobs[`${lane}-red`];
      expect(red.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
      expect(red.if).toBe("${{ always() && github.ref == 'refs/heads/main' }}");
      expect([...(red.needs as string[])].sort()).toEqual(
        Object.keys(jobs).filter((id) => !["web-vitals", `${lane}-red`].includes(id)).sort(),
      );
    }

    const auditSteps = weekly.jobs.audit.steps ?? [];
    for (const frag of ["verify-dependency-audit.ts", "npm audit signatures", "check:html-fixture-age", "check:calendar-horizon"]) {
      const step = stepByRun(auditSteps, frag);
      expect(step?.if, `audit:${frag}`).toBe("${{ !cancelled() && steps.workspace.outcome == 'success' }}");
    }
    expect(weekly.jobs["web-vitals"].if).toBe("${{ github.ref == 'refs/heads/main' && vars.GA4_PROPERTY_ID != '' }}");
    expect(weekly.jobs["weekly-red"].needs).not.toContain("web-vitals");

    // Retired workflow files and wrapper must stay absent; deploy-cloudflare and validation-archive-roll reconcile via the shared action.
    for (const retired of ["pages-prepare.yml", "pages-release.yml", "rebuild-pages.yml", "post-deploy-first-execution.yml", "upsert-incident-issue.yml"]) {
      expect(workflowNames(), retired).not.toContain(retired);
    }
    expect(workflowNames()).toHaveLength(14);

    const deploy = deployWorkflow();
    expect(deploy.on?.schedule).toEqual([{ cron: "50 8 * * *" }]);
    expect((deploy.on?.workflow_dispatch as { inputs?: Record<string, { default?: unknown; options?: string[] }> })?.inputs).toMatchObject({
      surface: { default: "auto", options: ["auto", "both", "worker", "pages"] },
      force_pages_rebuild: { default: false },
    });
    expect(deploy.jobs.plan.outputs?.plan_attempt).toBe("${{ steps.classify.outputs.plan_attempt }}");
    expect(deploy.jobs["pages-release"].outputs).toMatchObject({
      release_run_id: "${{ steps.release-marker.outputs.run_id }}",
      release_run_attempt: "${{ steps.release-marker.outputs.run_attempt }}",
    });
    const scheduleGuardStep = namedStep(deploy.jobs["pages-release"].steps, "Verify scheduled release plan is fresh and on current main");
    expect(scheduleGuardStep?.if).toBe("${{ github.event_name == 'schedule' }}");
    expect(scheduleGuardStep?.env?.PLAN_ATTEMPT).toBe("${{ needs.plan.outputs.plan_attempt }}");
    expect(scheduleGuardStep?.run).toContain("git/ref/heads/main");

    const pagesProbesStep = (deploy.jobs["pages-acceptance"].steps ?? []).find((step) => step.id === "pages-probes");
    expect(pagesProbesStep?.env).toMatchObject({
      EXPECTED_PAGES_RUN_ID: "${{ needs.pages-release.outputs.release_run_id }}",
      EXPECTED_PAGES_RUN_ATTEMPT: "${{ needs.pages-release.outputs.release_run_attempt }}",
      REQUIRE_PAGES_RUN_IDENTITY: "true",
      REQUIRE_PAGES_REFRESH_COMPLETE: "${{ github.event_name == 'schedule' && 'true' || 'false' }}",
    });
    const pagesVerdictStep = (deploy.jobs["pages-acceptance"].steps ?? []).find((step) => step.id === "verdict");
    expect(pagesVerdictStep?.run).toBeTruthy();

    const deployIncident = deploy.jobs.incident;
    expect([deployIncident.needs].flat().sort()).toEqual(["pages-acceptance", "pages-prepare", "pages-release", "plan"]);
    expect(deployIncident.if).toBe("${{ always() && !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' }}");
    expect(deployIncident.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
    expect(deployIncident.concurrency).toEqual({ group: "deploy-cloudflare-rebuild-incident", "cancel-in-progress": false });
    const classifyOutcomeStep = (deployIncident.steps ?? []).find((step) => step.id === "classify-outcome");
    expect(classifyOutcomeStep?.run).toBeTruthy();
    const deployUpsert = (deployIncident.steps ?? []).find((step) => step.uses === "$/.github/actions/upsert-incident-issue");
    expect(deployUpsert?.with).toMatchObject({
      key: "rebuild-pages",
      title: "Daily Pages rebuild failed",
      outcome: "${{ steps.classify-outcome.outputs.outcome }}",
      runbook: "docs/deployment-process.md",
    });
    expect(existsSync(String(deployUpsert?.with?.runbook ?? ""))).toBe(true);
    const orderingFailStep = namedStep(deployIncident.steps, "Fail when rerun ordering could not be verified");
    expect(orderingFailStep?.if).toBe("${{ !cancelled() && steps.classify-outcome.outputs.ordering_unavailable == 'true' }}");

    // Execute the exact Pages verdict step and scheduled incident outcome classifier against real state combinations.
    const tmpBin = mkdtempSync(join(tmpdir(), "deploy-incident-bin-"));
    try {
      const ghStub = join(tmpBin, "gh");
      writeFileSync(
        ghStub,
        "#!/usr/bin/env bash\nif [[ \"${STUB_GH_EXIT:-0}\" != \"0\" ]]; then exit \"${STUB_GH_EXIT}\"; fi\nprintf '%s' \"$STUB_RUNS_JSON\"\n",
      );
      chmodSync(ghStub, 0o755);
      const runVerdict = (envOverrides: Record<string, string>) => {
        const outPath = join(tmpBin, `verdict-out-${Math.random().toString(36).slice(2)}`);
        const summaryPath = join(tmpBin, `verdict-sum-${Math.random().toString(36).slice(2)}`);
        const res = spawnSync("bash", ["-e", "-c", pagesVerdictStep!.run!], {
          encoding: "utf8",
          env: { ...process.env, GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: summaryPath, ...envOverrides },
        });
        return { status: res.status, output: existsSync(outPath) ? readFileSync(outPath, "utf8").trim() : "" };
      };
      // Pages verdict step must fail closed on missing or unknown probe verdicts instead of defaulting to passed.
      expect(runVerdict({ PAGES_PROBES_OUTCOME: "success", PAGES_PROBES_VERDICT: "passed" })).toEqual({ status: 0, output: "verdict=passed" });
      expect(runVerdict({ PAGES_PROBES_OUTCOME: "success", PAGES_PROBES_VERDICT: "superseded" })).toEqual({ status: 0, output: "verdict=superseded" });
      expect(runVerdict({ PAGES_PROBES_OUTCOME: "success", PAGES_PROBES_VERDICT: "" })).toEqual({ status: 1, output: "verdict=failed" });
      expect(runVerdict({ PAGES_PROBES_OUTCOME: "success", PAGES_PROBES_VERDICT: "mystery" })).toEqual({ status: 1, output: "verdict=failed" });

      const runClassifier = (envOverrides: Record<string, string>) => {
        const outPath = join(tmpBin, `out-${Math.random().toString(36).slice(2)}`);
        const res = spawnSync("bash", ["-e", "-c", classifyOutcomeStep!.run!], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${tmpBin}${delimiter}${process.env.PATH ?? ""}`,
            GITHUB_OUTPUT: outPath,
            GITHUB_RUN_ID: "100",
            GITHUB_RUN_ATTEMPT: "1",
            GH_TOKEN: "stub",
            GH_REPO: "TokenBrice/pharos-watch",
            STUB_RUNS_JSON: '{"workflow_runs":[]}',
            ...envOverrides,
          },
        });
        expect(res.status, res.stderr).toBe(0);
        return Object.fromEntries(readFileSync(outPath, "utf8").trim().split("\n").map((line) => line.split("=")));
      };
      // Freshness skip requires parity=false and all three leaves skipped.
      expect(runClassifier({ PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "false", PREPARE_RESULT: "skipped", RELEASE_RESULT: "skipped", ACCEPTANCE_RESULT: "skipped", ACCEPTANCE_VERDICT: "" })).toEqual({ outcome: "success", ordering_unavailable: "false" });
      expect(runClassifier({ PLAN_RESULT: "success", WORKER_PARITY_FAILED: "", PAGES_REQUIRED: "false", PREPARE_RESULT: "skipped", RELEASE_RESULT: "skipped", ACCEPTANCE_RESULT: "skipped", ACCEPTANCE_VERDICT: "" })).toEqual({ outcome: "failure", ordering_unavailable: "false" });
      expect(runClassifier({ PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "false", PREPARE_RESULT: "failure", RELEASE_RESULT: "skipped", ACCEPTANCE_RESULT: "skipped", ACCEPTANCE_VERDICT: "" })).toEqual({ outcome: "failure", ordering_unavailable: "false" });
      // Rebuild requires all three leaves succeeded AND acceptance verdict=passed; superseded/pending -> unavailable.
      expect(runClassifier({ PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "success", ACCEPTANCE_RESULT: "success", ACCEPTANCE_VERDICT: "passed" })).toEqual({ outcome: "success", ordering_unavailable: "false" });
      expect(runClassifier({ PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "success", ACCEPTANCE_RESULT: "success", ACCEPTANCE_VERDICT: "superseded" })).toEqual({ outcome: "unavailable", ordering_unavailable: "false" });
      expect(runClassifier({ PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "success", ACCEPTANCE_RESULT: "success", ACCEPTANCE_VERDICT: "pending" })).toEqual({ outcome: "unavailable", ordering_unavailable: "false" });
      expect(runClassifier({ PLAN_RESULT: "success", WORKER_PARITY_FAILED: "true", PAGES_REQUIRED: "false", PREPARE_RESULT: "skipped", RELEASE_RESULT: "skipped", ACCEPTANCE_RESULT: "skipped", ACCEPTANCE_VERDICT: "" })).toEqual({ outcome: "failure", ordering_unavailable: "false" });
      // Obsolete rerun stands down when a strictly newer non-cancelled scheduled run exists.
      expect(runClassifier({ STUB_RUNS_JSON: '{"workflow_runs":[{"id":101,"conclusion":"failure"}]}', PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "success", ACCEPTANCE_RESULT: "success", ACCEPTANCE_VERDICT: "passed" })).toEqual({ outcome: "unavailable", ordering_unavailable: "false" });
      // On reruns (attempt > 1), API failure or invalid/malformed JSON or non-integer run IDs stand down (unavailable) and flag ordering_unavailable=true.
      expect(runClassifier({ GITHUB_RUN_ATTEMPT: "2", STUB_GH_EXIT: "1", PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "success", ACCEPTANCE_RESULT: "success", ACCEPTANCE_VERDICT: "passed" })).toEqual({ outcome: "unavailable", ordering_unavailable: "true" });
      expect(runClassifier({ GITHUB_RUN_ATTEMPT: "2", STUB_RUNS_JSON: "not-json", PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "failure", ACCEPTANCE_RESULT: "skipped", ACCEPTANCE_VERDICT: "" })).toEqual({ outcome: "unavailable", ordering_unavailable: "true" });
      expect(runClassifier({ GITHUB_RUN_ATTEMPT: "2", STUB_RUNS_JSON: "{}", PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "success", ACCEPTANCE_RESULT: "success", ACCEPTANCE_VERDICT: "passed" })).toEqual({ outcome: "unavailable", ordering_unavailable: "true" });
      expect(runClassifier({ GITHUB_RUN_ATTEMPT: "2", STUB_RUNS_JSON: '{"workflow_runs":[{"id":"101","conclusion":"failure"}]}', PLAN_RESULT: "success", WORKER_PARITY_FAILED: "false", PAGES_REQUIRED: "true", PREPARE_RESULT: "success", RELEASE_RESULT: "success", ACCEPTANCE_RESULT: "success", ACCEPTANCE_VERDICT: "passed" })).toEqual({ outcome: "unavailable", ordering_unavailable: "true" });
    } finally {
      rmSync(tmpBin, { recursive: true, force: true });
    }

    const archive = readWorkflow("validation-archive-roll.yml") as Workflow;
    const archiveIncident = archive.jobs.incident;
    expect([archiveIncident.needs].flat()).toEqual(["archive"]);
    expect(archiveIncident.if).toBe("${{ !cancelled() && github.ref == 'refs/heads/main' && github.event.schedule == '30 2 * * *' && needs.archive.result != 'success' }}");
    expect(archiveIncident.permissions).toEqual({ contents: "read", issues: "write" });
    expect(archiveIncident.concurrency).toEqual({ group: "validation-archive-roll-incident", "cancel-in-progress": false });
    const archiveUpsert = (archiveIncident.steps ?? []).find((step) => step.uses === "$/.github/actions/upsert-incident-issue");
    expect(archiveUpsert?.with).toMatchObject({
      key: "validation-archive-roll",
      title: "Validation archive day not sealed",
      outcome: "failure",
      runbook: "docs/process/pre-cliff-baseline.md",
    });
    expect(existsSync(String(archiveUpsert?.with?.runbook ?? ""))).toBe(true);

    // Consolidated curation, daily ops, and data-producer workflows reconcile directly via the shared action.
    for (const [name, reconcileJob, expectedKeys] of [
      ["curation-weekly", "publish", ["agent-maintenance-candidates", "assurance-report-discovery", "curation-expiry-sweep", "registry-drift", "scenario-verification"]],
      ["ops-daily", "incident", ["ddr-curation-watch", "ops-followups", "ops-stale-decisions"]],
      ["data-refresh", "incident", ["bcb-selic-relay", "dependency-scenarios-refresh"]],
      ["safety-map-refresh", "incident", ["safety-map-refresh"]],
      ["shock-coverage-refresh", "incident", ["shock-coverage-refresh"]],
    ] as const) {
      const workflow = readWorkflow(`${name}.yml`) as Workflow;
      const { [reconcileJob]: sink, ...work } = workflow.jobs;
      expect([sink.needs].flat().sort(), name).toEqual(Object.keys(work).sort());
      expect(sink.if, name).toContain("always() && !cancelled() && github.ref == 'refs/heads/main'");
      expect(sink.permissions, name).toEqual({ contents: "read", issues: "write" });
      expect(sink.concurrency?.["cancel-in-progress"], name).toBe(false);
      const upserts = (sink.steps ?? []).filter((step) => step.uses === "$/.github/actions/upsert-incident-issue");
      expect(upserts.map((step) => step.with?.key).sort(), name).toEqual([...expectedKeys].sort());
      for (const step of upserts) {
        expect(step.if, `${name}:${step.with?.key}`).toContain("!cancelled()");
        if (step.with?.runbook) expect(existsSync(String(step.with.runbook)), `${name}:${step.with?.key}`).toBe(true);
      }
    }
    const curationWeekly = readWorkflow("curation-weekly.yml") as Workflow;
    expect(curationWeekly.concurrency).toEqual({ group: "curation-weekly-${{ github.ref }}", "cancel-in-progress": false, queue: "max" });
    for (const [jobId, job] of Object.entries(curationWeekly.jobs)) {
      if (jobId === "publish") continue;
      expect((job.permissions as Record<string, string> | undefined)?.issues, `curation-weekly:${jobId}`).not.toBe("write");
    }
    // Verify assurance-discovery keeps findings-based classification for expiring-soon (exit 0 with `### `) while rejecting missing report headers.
    const assuranceStep = namedStep(curationWeekly.jobs["assurance-discovery"].steps, "Compare reviewed reports with official indexes");
    expect(assuranceStep?.run).toBeTruthy();
    const assuranceRoot = mkdtempSync(join(tmpdir(), "assurance-step-test-"));
    try {
      const binDir = join(assuranceRoot, "bin");
      const tempDir = join(assuranceRoot, "runner-temp");
      const outFile = join(assuranceRoot, "gh-out");
      const summaryFile = join(assuranceRoot, "gh-summary");
      for (const [mode, expectedExit, expectedOutcome] of [
        ["clean", 0, "success"],
        ["expiring-soon", 0, "failure"],
        ["overdue", 0, "failure"],
        ["crash", 1, "unavailable"],
      ] as const) {
        rmSync(tempDir, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
        spawnSync("mkdir", ["-p", binDir, tempDir]);
        writeFileSync(outFile, "");
        writeFileSync(summaryFile, "");
        const script = mode === "clean"
          ? "#!/usr/bin/env bash\necho '12 reviewed assurance reports checked, 21-day lead. Official indexes: 12 of 12 probes succeeded, 0 unavailable.'\nexit 0\n"
          : mode === "expiring-soon"
            ? "#!/usr/bin/env bash\nprintf '12 reviewed assurance reports checked, 21-day lead. Official indexes: 12 of 12 probes succeeded, 0 unavailable.\\n\\n### expiring-soon-live-reserve\\n\\n- RLUSD (rlusd-ripple): 11d left\\n'\nexit 0\n"
            : mode === "overdue"
              ? "#!/usr/bin/env bash\nprintf '12 reviewed assurance reports checked, 21-day lead. Official indexes: 12 of 12 probes succeeded, 0 unavailable.\\n\\n### overdue\\n\\n- USYC (usyc-hashnote): past limit\\n'\nexit 1\n"
              : "#!/usr/bin/env bash\necho 'Error: tsx crashed' >&2\nexit 1\n";
        writeFileSync(join(binDir, "npm"), script);
        chmodSync(join(binDir, "npm"), 0o755);
        const res = spawnSync("bash", ["-e", "-c", assuranceStep!.run!], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
            RUNNER_TEMP: tempDir,
            GITHUB_OUTPUT: outFile,
            GITHUB_STEP_SUMMARY: summaryFile,
            GITHUB_RUN_ID: "42",
            GITHUB_SERVER_URL: "https://github.com",
            GITHUB_REPOSITORY: "TokenBrice/pharos-watch",
            LEAD_DAYS: "21",
          },
        });
        expect(res.status, mode).toBe(expectedExit);
        expect(readFileSync(outFile, "utf8"), mode).toContain(`outcome=${expectedOutcome}`);
      }
    } finally {
      rmSync(assuranceRoot, { recursive: true, force: true });
    }

    // Prepare must still materialize history + publish workspace whenever pages-artifact is required, even on docs-only PRs.
    const prepareSteps = prWorkflow().jobs.prepare.steps ?? [];
    expect(prepareSteps.find((s) => s.id === "bootstrap-history")?.if).toContain("steps.classify.outputs.pages_artifact_required == 'true'");
    expect(prepareSteps.find((s) => s.id === "publish-workspace")?.if).toContain("steps.classify.outputs.pages_artifact_required == 'true'");

    const opsDaily = readWorkflow("ops-daily.yml") as Workflow;
    expect(opsDaily.concurrency).toEqual({ group: "ops-daily-${{ github.ref }}", "cancel-in-progress": false, queue: "max" });
    expect(opsDaily.jobs["ddr-watch"].steps?.[0]?.run).toContain("Due: $(date -u -d '+1 day' +%F)");
    expect(opsDaily.jobs["ddr-watch"].steps?.[0]?.run).toContain("Origin: .github/workflows/ops-daily.yml (DDRv5)");

    const security = readWorkflow("security.yml") as Workflow;
    expect(security.permissions).toEqual({});
    expect(security.jobs.zizmor.permissions).toEqual({ contents: "read" });
    expect(security.jobs.codeql.permissions).toEqual({ contents: "read", "security-events": "write" });
    const alertsStep = namedStep(security.jobs.codeql.steps, "Check open CodeQL alerts");
    const jqFilter = alertsStep?.run?.match(/jq -er '([^']+)'/)?.[1];
    expect(jqFilter).toBeTruthy();
    for (const [input, expectedStatus, expectedOut] of [
      ["[[]]", 0, "0"],
      ["[[{},{}],[{}]]", 0, "3"],
      ["[]", 5, null],
      ["[{}]", 5, null],
      ["[null]", 5, null],
      ["{}", 5, null],
      ["", 4, null],
    ] as const) {
      const res = spawnSync("jq", ["-er", jqFilter!], { input, encoding: "utf8" });
      if (expectedOut !== null) {
        expect(res.status, input).toBe(expectedStatus);
        expect(res.stdout.trim(), input).toBe(expectedOut);
      } else {
        expect(res.status, input).not.toBe(0);
      }
    }
    const secIncident = security.jobs.incident;
    expect([secIncident.needs].flat().sort()).toEqual(["codeql", "zizmor"]);
    expect(secIncident.if).toContain("always() && !cancelled() && github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
    expect(secIncident.permissions).toEqual({ contents: "read", issues: "write" });
    expect(secIncident.concurrency).toEqual({
      group: "security-incident",
      "cancel-in-progress": false,
    });
    const secSteps = secIncident.steps ?? [];
    const alertsBodyStep = namedStep(secSteps, "Prepare open CodeQL alerts issue body");
    expect(alertsBodyStep?.if).toContain("!cancelled()");
    expect(alertsBodyStep?.env?.OPEN_ALERTS).toBe("${{ needs.codeql.outputs.open_alerts }}");
    expect(alertsBodyStep?.run).toContain("security/code-scanning?query=is%3Aopen+tool%3ACodeQL");
    const upsertSteps = secSteps.filter((step) => step.uses === "$/.github/actions/upsert-incident-issue");
    expect(upsertSteps.map((step) => step.with?.key).sort()).toEqual(["codeql-alerts", "codeql-scan", "zizmor-scan"]);
    expect(upsertSteps.find((s) => s.with?.key === "codeql-scan")?.if).toContain("github.event_name == 'schedule' && needs.codeql.result == 'cancelled'");
    const alertsUpsert = upsertSteps.find((s) => s.with?.key === "codeql-alerts");
    expect(alertsUpsert?.if).toContain("!cancelled()");
    expect(alertsUpsert?.if).toContain("needs.codeql.outputs.alerts_status == 'ok'");
    expect(String(alertsUpsert?.with?.["body-file"] ?? "")).toContain("codeql-alerts-body.md");
    expect(upsertSteps.find((s) => s.with?.key === "zizmor-scan")?.if).toContain("github.event_name == 'schedule' && needs.zizmor.result == 'cancelled'");
    for (const step of upsertSteps) {
      expect(existsSync(String(step.with?.runbook ?? ""))).toBe(true);
    }
    expect(prWorkflow().jobs["pr-gate"].steps?.some((s) => s.run?.includes("cross-model-review-gate"))).toBe(false);

    // Safe Browsing check must capture exit 0, exit 1 (threat vs uncaught crash), and exit 2 under bash -e.
    const canaries = readWorkflow("production-canaries.yml") as Workflow;
    const sbStep = namedStep(canaries.jobs["safe-browsing"].steps, "Run Google Safe Browsing check");
    expect(sbStep?.run).toBeTruthy();
    const sbRoot = mkdtempSync(join(tmpdir(), "sb-step-test-"));
    try {
      const binDir = join(sbRoot, "bin");
      const tempDir = join(sbRoot, "runner-temp");
      const outFile = join(sbRoot, "gh-out");
      const summaryFile = join(sbRoot, "gh-summary");
      const fakeNpm = join(binDir, "npm");
      writeFileSync(outFile, "");
      writeFileSync(summaryFile, "");
      for (const [mode, expectedStatus, expectedBodyReady] of [
        ["clean", "clean", "false"],
        ["flagged", "flagged", "true"],
        ["crash1", "unavailable", "true"],
        ["unavail2", "unavailable", "true"],
      ] as const) {
        rmSync(tempDir, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
        spawnSync("mkdir", ["-p", binDir, tempDir]);
        writeFileSync(outFile, "");
        writeFileSync(summaryFile, "");
        const script = mode === "clean"
          ? "#!/usr/bin/env bash\necho 'OK: 29 URLs clean'\nexit 0\n"
          : mode === "flagged"
            ? "#!/usr/bin/env bash\necho '✗ Google Safe Browsing reports 2 threat match(es):' >&2\nexit 1\n"
            : mode === "crash1"
              ? "#!/usr/bin/env bash\necho 'Error: tsx crashed' >&2\nexit 1\n"
              : "#!/usr/bin/env bash\necho '[check:safe-browsing] timeout' >&2\nexit 2\n";
        writeFileSync(fakeNpm, script);
        chmodSync(fakeNpm, 0o755);
        const res = spawnSync("bash", ["-e", "-c", sbStep!.run!], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
            RUNNER_TEMP: tempDir,
            GITHUB_OUTPUT: outFile,
            GITHUB_STEP_SUMMARY: summaryFile,
            GITHUB_RUN_ID: "42",
            GITHUB_SERVER_URL: "https://github.com",
            GITHUB_REPOSITORY: "TokenBrice/pharos-watch",
          },
        });
        expect(res.status, mode).toBe(0);
        const outputs = readFileSync(outFile, "utf8");
        expect(outputs, mode).toContain(`status=${expectedStatus}`);
        expect(outputs, mode).toContain(`body_ready=${expectedBodyReady}`);
      }
    } finally {
      rmSync(sbRoot, { recursive: true, force: true });
    }

    // Partial manual canary scopes must not overwrite the combined production-canaries incident,
    // while a real failure paired with a sibling timeout (cancelled) still reconciles as failure.
    const canaryIncident = namedStep(canaries.jobs.incident.steps, "Reconcile production canary incident");
    expect(canaryIncident?.if).toContain("needs.api-and-transport.result != 'skipped'");
    expect(canaryIncident?.if).toContain("needs.pages-browser.result != 'skipped'");
    expect(canaryIncident?.if).toContain("needs.api-and-transport.result == 'failure' || needs.pages-browser.result == 'failure'");

    // Delivery reconciliation uses explicit health output so setup/npm ci crashes map to unavailable.
    const liveness = readWorkflow("cron-liveness.yml") as Workflow;
    const deliveryReconcile = namedStep(liveness.jobs.incident.steps, "Reconcile scheduled delivery incident");
    expect(deliveryReconcile?.with?.outcome).toBe("${{ needs.delivery.outputs.outcome || 'unavailable' }}");
  });
});

describe("red issue reconciliation and scheduler delivery monitor", () => {
  it("marks skipped blocking jobs red and excludes advisory jobs from red plans", () => {
    const skipped = redIssuePlan("nightly", "https://github.com/o/r/actions/runs/1", { tests: { result: "skipped" } });
    expect(skipped.state).toBe("red");
    const log = `Failed: ${weeklyWorkflow().jobs["web-vitals"].name} / Analyze last seven complete days\nFailed: Audit / Verify package signatures`;
    const failed = redIssuePlan("weekly", "https://github.com/o/r/actions/runs/1", { audit: { result: "failure" }, gitleaks: { result: "cancelled" } }, log);
    expect(failed.state).toBe("red");
    expect(failed.comment).not.toContain("Weekly GA4 Web Vitals");
    expect(failed.comment).toContain("Audit / Verify package signatures");
  });

  it.each(["nightly", "weekly"] as const)("reconciles only current, complete %s results on bot-owned issues", (lane) => {
    const run = (result: string, tracker = "", newer = "0") => {
      const calls: string[] = [];
      const plan = redIssuePlan(lane, "https://github.com/example/repo/actions/runs/12", { tests: { result } }, "Error: first");
      reconcileRedIssue(plan, (...args) => {
        calls.push(args.join(" "));
        if (args[0] === "api") return tracker;
        return newer;
      });
      return calls.filter((call) => /^(issue|label) /.test(call)).join("\n");
    };
    expect(run("failure")).toMatch(/issue create[\s\S]*tests/);
    expect(run("failure", "7\topen\t11")).toContain("issue comment 7");
    expect(run("success", "7\topen\t11")).toContain("issue close 7");
    expect(run("cancelled", "7\topen\t11")).toBe("");
    expect(run("failure", "7\tclosed\t13")).toBe("");
    expect(() => run("missing")).toThrow(/Invalid outcome/);
  });

  const makeLiveness = (now: number, overrides: Record<string, unknown> = {}) => ({
    status: "healthy", unavailableReason: null, observedAt: now, lastAnyStartedAt: now - 30, lastFiveMinuteStartedAt: now - 30,
    ageSeconds: 30, warningAfterSec: 600, staleAfterSec: 1200,
    lanes: ["fiveMinuteReserveRecovery", "fiveMinuteTelegramAlerts", "digestTriggerPoll"].map((scheduleKey) => ({ scheduleKey, lastStartedAt: now - 30 })),
    heavy: { status: "healthy", scheduleKey: ["v9", "SupplyAttributionOffset"].join(""), lastStartedAt: now - 30, ageSeconds: 30, warningAfterSec: 1800, staleAfterSec: 2700, unavailableReason: null },
    expectedLanes: Object.entries(CRON_SCHEDULE_CADENCES).map(([scheduleKey, { intervalSec }]) => ({
      scheduleKey, lastStartedAt: now - 30, ageSeconds: 30, ...getScheduledLaneLivenessThresholds(intervalSec),
      status: "healthy", unavailableReason: null,
    })).filter((l) => l.staleAfterSec <= CRON_SLOT_EXECUTIONS_RETENTION_SEC),
    ...overrides,
  });

  function runMonitor(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    const result = checkCronLiveness({
      status: "healthy", timestamp: now, warnings: [],
      schedulerLiveness: makeLiveness(now),
      operatorAlerts: {
        status: "healthy", operatorConfigured: true, lastDeliveredAt: now - 600,
        pendingSince: null, pendingAgeSec: null, maxPendingSec: 86_400,
        pendingProducers: [], reason: null, unavailableReason: null,
      },
      ...overrides,
    }, now);
    return { status: result.ok ? 0 : 1, stdout: result.warnings.join(" ") };
  }

  it("enforces scheduler delivery liveness across both roles and warns on degraded lanes", () => {
    expect(checkCronLiveness({ status: "healthy", schedulerLiveness: "private" }))
      .toEqual({ ok: false, errors: ["Scheduler health schema invalid"], warnings: [] });
    expect(runMonitor().status).toBe(0);
    for (const warning of ["heavy_scheduled_delivery_stalled", "heavy_scheduler_liveness_unavailable"]) {
      expect(runMonitor({ warnings: [warning] }).status).toBe(1);
    }
    const now = Math.floor(Date.now() / 1000);
    const s = makeLiveness(now);
    for (const patch of [
      { lanes: s.lanes.map((l) => ({ ...l, lastStartedAt: null })) },
      { expectedLanes: s.expectedLanes.slice(1) },
      { heavy: { ...s.heavy, status: "stale" } },
      { expectedLanes: s.expectedLanes.map((l) => ({ ...l, ageSeconds: l.staleAfterSec + 1 })) },
    ]) expect(runMonitor({ schedulerLiveness: { ...s, ...patch } }).status).toBe(1);
    Object.assign(s.expectedLanes.find((l) => l.scheduleKey === "statusSelfCheckOffset")!,
      { lastStartedAt: now - 1801, ageSeconds: 1801, status: "degraded" });
    expect(runMonitor({ schedulerLiveness: s })).toMatchObject({ status: 0, stdout: expect.stringContaining("degraded") });
    expect(runMonitor({ operatorAlerts: undefined })).toMatchObject({ status: 0, stdout: expect.stringContaining("Operator alert receipt absent") });
  });
});
