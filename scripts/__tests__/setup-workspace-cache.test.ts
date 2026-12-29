import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { stablecoinWorkspaceDigest } from "../test/ensure-fresh-stablecoin-artifacts";
import { withTempRepo } from "./helpers/test-state";

const stepSchema = z.object({
  id: z.string().optional(), name: z.string().optional(), uses: z.string().optional(), run: z.string().optional(),
  if: z.string().optional(), "continue-on-error": z.boolean().optional(),
  with: z.record(z.string(), z.unknown()).default({}),
  env: z.record(z.string(), z.unknown()).default({}),
});
const readYaml = (path: string): unknown => parseYaml(readFileSync(resolve(process.cwd(), path), "utf8"));
const { inputs, outputs, runs: { steps } } = z.object({
  inputs: z.record(z.string(), z.object({ default: z.string() })),
  outputs: z.record(z.string(), z.object({ value: z.string() })),
  runs: z.object({ steps: z.array(stepSchema) }),
})
  .parse(readYaml(".github/actions/setup-workspace/action.yml"));

describe("setup-workspace caches", () => {
  it("defaults to no generation and passes selected artifact IDs as one argument", () => {
    expect(inputs["bootstrap-generated"].default).toBe("false");
    expect(inputs["bootstrap-only"].default).toBe("");
    const selected = steps.find((step) => step.env.BOOTSTRAP_ONLY)!;
    expect(selected.if).toBe("${{ inputs.install-deps == 'true' && inputs.bootstrap-only != '' }}");
    expect(selected.env.BOOTSTRAP_ONLY).toBe("${{ inputs.bootstrap-only }}");
    const probe = spawnSync("bash", ["-ec", `npm() { printf '%s\\n' "$@"; }\n${selected.run}`], {
      env: { ...process.env, BOOTSTRAP_ONLY: "stablecoin-catalog,editorial-style" }, encoding: "utf8",
    });
    expect(probe.status).toBe(0);
    expect(probe.stdout.trim().split("\n")).toEqual(["run", "bootstrap:generated", "--", "--only", "stablecoin-catalog,editorial-style"]);
    for (const step of steps.filter((step) => step.run?.startsWith("npm run bootstrap:generated") && step !== selected)) {
      expect(step.if).toContain("inputs.bootstrap-only == ''");
      expect(step.if).toContain("inputs.bootstrap-generated == 'true'");
    }
  });

  it("orders bootstrap and restore before workspace publication without tracked-output guard", () => {
    const names = steps.map((s) => s.name);
    const pack = names.indexOf("Package required workspace");
    expect(pack).toBeGreaterThan(-1);
    expect(steps[pack].run).toContain("--exclude='.cache/generated-artifacts'");
    for (const input of [
      steps.findIndex((s) => s.run === "npm run bootstrap:generated:all"),
      steps.findIndex((s) => s.run === "npm run bootstrap:generated"),
      steps.findIndex((s) => s.env.BOOTSTRAP_ONLY),
      steps.findIndex((s) => s.run?.startsWith("tar --zstd -xf")),
    ]) {
      expect(input).toBeGreaterThan(-1);
      expect(input).toBeLessThan(pack);
    }
    expect(steps.some((s) => s.run === "npm run bootstrap:generated:history")).toBe(false);
    expect(steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@"))).toBeGreaterThan(pack);
    expect(steps.some((s) => s.run?.includes("assertBootstrapTrackedOutputsUnchanged"))).toBe(false);
  });

  it("exposes only a same-attempt restore digest", () => {
    const resolver = steps.find((s) => s.id === "workspace-artifact-name")!;
    const download = steps.find((s) => s.uses?.startsWith("actions/download-artifact@"))!;
    expect(outputs["stablecoin-workspace-digest"].value).toBe("${{ steps.workspace-artifact-name.outputs.digest }}");
    expect(resolver.env.WORKSPACE_ARTIFACT_NAME).toBe("${{ inputs.workspace-artifact-name }}");
    expect(resolver.run).not.toContain("${{");
    expect(steps.indexOf(resolver)).toBeLessThan(steps.indexOf(download));
    withTempRepo("workspace", {}, (root) => {
      const sha = "a".repeat(40), output = join(root, "output");
      const run = (name: string, mode = "restore") => spawnSync("bash", ["-ec", resolver.run!], {
        env: {
          ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: sha,
          GITHUB_OUTPUT: output, GITHUB_ENV: join(root, "env"),
          WORKSPACE_ARTIFACT_MODE: mode, WORKSPACE_ARTIFACT_NAME: name,
        },
      }).status;
      const digest = stablecoinWorkspaceDigest(), legacy = `pr-workspace-123-2-${sha}`;
      const name = `${legacy}-${digest}`, prior = `pr-workspace-123-1-${sha}-${digest}`;
      expect(run("", "publish")).toBe(0);
      for (const valid of [name, prior, legacy]) expect(run(valid)).toBe(0);
      for (const invalid of [
        "", `pr-workspace-456-1-${sha}`, "pr-workspace-123-1-" + "b".repeat(40), `pr-workspace-123-0-${sha}`,
        `${prior}\ninjected=value`, `${name}x`, `${name.slice(0, -1)}g`, `$(touch ${join(root, "injected")})`,
      ]) expect(run(invalid)).toBe(1);
      expect(readdirSync(root)).toEqual(["output"]);
      expect(readFileSync(output, "utf8").split("\n")).toEqual([
        `name=${name}`, `digest=${digest}`, `name=${name}`, "digest=", `name=${prior}`, "digest=", `name=${legacy}`, "",
      ]);
    });
  });

  it("cleans up a timed-out Firefox install and repairs dpkg before retrying", () => {
    const step = steps.find((candidate) => candidate.if === "${{ inputs.install-playwright-firefox == 'true' }}")!;
    const run = spawnSync("bash", ["-eo", "pipefail", "-c", `
      installs=0
      locks=0
      sudo() {
        case "$1" in
          tee) cat >&2 ;;
          pkill) echo "kill package tools: $*" ;;
          fuser) locks=$((locks + 1)); echo "probe locks"; [[ "$locks" == 1 ]] ;;
          timeout) echo "repair dpkg: $*" ;;
          *) return 99 ;;
        esac
      }
      timeout() {
        installs=$((installs + 1))
        echo "install: $*"
        if [[ "$installs" == 1 ]]; then return 124; fi
      }
      sleep() { :; }
      ${step.run}
    `], { encoding: "utf8", timeout: 5000 });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain('Acquire::http::Timeout "20";\nAcquire::https::Timeout "20";\nAcquire::Retries "2";\nDPkg::Lock::Timeout "60";');
    const install = "install: --kill-after=10s 6m npx --no-install playwright install --with-deps firefox";
    expect(run.stdout.trim().split("\n")).toEqual([
      install,
      expect.stringContaining("attempt 1 failed"),
      "kill package tools: pkill -KILL -u root -x apt-get|dpkg|dpkg-deb",
      "probe locks",
      "probe locks",
      "repair dpkg: timeout --kill-after=10s 60s dpkg --configure -a",
      install,
    ]);
  });

  it("restores an exact-key dependency cache without generated outputs", () => {
    expect(inputs["node-version"].default).toBe("");
    const nodeVersion = steps.find((step) => step.id === "node-version")!;
    expect(steps.indexOf(nodeVersion)).toBe(0);
    expect(nodeVersion.env.INPUT_NODE_VERSION).toBe("${{ inputs.node-version }}");
    expect(nodeVersion.run).not.toContain("${{");
    withTempRepo("node-version", { ".nvmrc": "24.16.0\n" }, (root) => {
      const probe = (inputVersion: string) => {
        const out = join(root, `out-${inputVersion || "nvmrc"}`);
        const res = spawnSync("bash", ["-ec", nodeVersion.run!], {
          cwd: root,
          env: { ...process.env, GITHUB_OUTPUT: out, INPUT_NODE_VERSION: inputVersion },
        });
        expect(res.status).toBe(0);
        return readFileSync(out, "utf8").trim();
      };
      expect(probe("")).toBe("version=24.16.0");
      expect(probe("24.99.0")).toBe("version=24.99.0");
    });

    const setupNodeSteps = steps.filter((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(setupNodeSteps).toHaveLength(1);
    expect(setupNodeSteps[0]?.with["node-version"]).toBe("${{ steps.node-version.outputs.version }}");

    for (const input of ["cache-npm", "node-modules-cache", "browser-cache", "static-cache"]) {
      expect(inputs[input].default).toBe("false");
    }
    const restore = steps.find((step) => step.id === "node-modules-cache")!;
    expect(restore.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
    expect(restore.if).toBe("${{ inputs.install-deps == 'true' && inputs.node-modules-cache == 'true' }}");
    expect(restore.with.key).toBe(
      "node-modules-${{ runner.os }}-${{ runner.arch }}-${{ steps.node-version.outputs.version }}-${{ hashFiles('package-lock.json', 'package.json', 'worker/package.json', 'shared/contracts/package.json', '.npmrc') }}",
    );
    expect(restore.with["restore-keys"]).toBeUndefined();
    expect(restore["continue-on-error"]).toBe(true);
    const paths = String(restore.with.path).trim().split("\n");
    expect(paths).toEqual(["node_modules", "worker/node_modules", "shared/contracts/node_modules"]);
    expect(paths.some((path) => /generated|public|shared\/data/.test(path))).toBe(false);

    const miss = "steps.node-modules-cache.outputs.cache-hit != 'true'";
    const installSteps = steps.filter((step) => step.run === "npm ci");
    expect(installSteps).toHaveLength(1);
    const install = steps.indexOf(installSteps[0]!);
    expect(installSteps[0]?.if).toBe(
      "${{ inputs.install-deps == 'true' && (inputs.node-modules-cache != 'true' || steps.node-modules-cache.outputs.cache-hit != 'true') }}",
    );
    const save = steps.findIndex((step) => step.name === "Save installed dependencies");
    expect(install).toBeGreaterThan(steps.indexOf(restore));
    expect(save).toBeGreaterThan(install);
    expect(steps[save].uses).toMatch(/^actions\/cache\/save@[0-9a-f]{40}$/);
    expect(steps[save].if).toContain(miss);
    expect(steps[save]["continue-on-error"]).toBe(true);
    expect(steps[save].with.key).toBe("${{ steps.node-modules-cache.outputs.cache-primary-key }}");

    expect(inputs["workspace-include-node-modules"].default).toBe("true");
    expect(inputs["workspace-include-history"].default).toBe("true");
    expect(outputs["node-modules-cache-ready"].value).toBe(
      "${{ steps.node-modules-cache-state.outputs.ready == 'true' && 'true' || 'false' }}",
    );
    expect(outputs["workspace-has-node-modules"].value).toBe(
      "${{ steps.package-workspace.outputs.has-node-modules == 'false' && 'false' || 'true' }}",
    );
    const cacheState = steps.find((step) => step.id === "node-modules-cache-state")!;
    expect(steps.indexOf(cacheState)).toBeGreaterThan(save);
    withTempRepo("cache-state", {}, (root) => {
      const probe = (restoreOutcome: string, cacheHit: string, saveOutcome: string) => {
        const out = join(root, `${restoreOutcome}-${cacheHit}-${saveOutcome}`);
        const res = spawnSync("bash", ["-ec", cacheState.run!], {
          env: {
            ...process.env,
            GITHUB_OUTPUT: out,
            RESTORE_OUTCOME: restoreOutcome,
            CACHE_HIT: cacheHit,
            SAVE_OUTCOME: saveOutcome,
          },
        });
        expect(res.status).toBe(0);
        return readFileSync(out, "utf8").trim();
      };
      expect(probe("success", "true", "skipped")).toBe("ready=true");
      expect(probe("success", "false", "success")).toBe("ready=true");
      expect(probe("success", "false", "failure")).toBe("ready=false");
      expect(probe("failure", "", "failure")).toBe("ready=false");
    });
  });

  it("publishes validated lint and compiler state before unrelated nightly guards can fail", () => {
    const workflow = z.object({ jobs: z.record(z.string(), z.object({ steps: z.array(stepSchema) })) })
      .parse(readYaml(".github/workflows/nightly-validation.yml"));
    const nightly = workflow.jobs["full-static"].steps;
    const save = nightly.findIndex((step) => step.uses?.startsWith("actions/cache/save@"));
    expect(save).toBeGreaterThan(-1);
    for (const command of ["lint", "typecheck", "typecheck:worker"]) {
      const index = nightly.findIndex((step) => step.run === `npm run ${command}`);
      expect(index).toBeGreaterThan(-1);
      expect(index).toBeLessThan(save);
      expect(nightly[index]["continue-on-error"]).toBeUndefined();
      expect(nightly[index].if).toContain("!cancelled()");
      expect(nightly[index].if).toContain("steps.workspace.outcome == 'success'");
      expect(nightly[save].if).toContain(`steps.${nightly[index].id}.outcome == 'success'`);
    }
    expect(nightly[save - 1].run).toBe("npm run typecheck:worker");
    expect(nightly[save + 1].run).toBe("npm run lint:typed");
    expect(nightly[save].if).toContain("!cancelled()");
    expect(nightly[save].if).toContain("github.ref == 'refs/heads/main'");
    expect(nightly[save]["continue-on-error"]).toBeUndefined();
    expect(nightly[save].with.key).toBe("${{ steps.workspace.outputs.static-cache-key }}");
    const paths = steps.find((step) => step.id === "static-cache")!.with.path;
    expect(paths).toBe(".cache/eslint\n.cache/tsbuildinfo/typecheck.tsbuildinfo\n.cache/tsbuildinfo/worker.tsbuildinfo\n*.tsbuildinfo\nworker/*.tsbuildinfo\n");
    expect(nightly[save].with.path).toBe(paths);
    expect(steps.filter((step) => step.uses?.startsWith("actions/cache/save@")).map((step) => step.name))
      .toEqual(["Save installed dependencies"]);
  });

  it("restores separate test state and saves only after both nightly test compilers pass on main", () => {
    const workflow = z.object({ jobs: z.record(z.string(), z.object({ steps: z.array(stepSchema) })) })
      .parse(readYaml(".github/workflows/nightly-validation.yml"));
    const nightly = workflow.jobs["full-static"].steps;
    const testIndex = nightly.findIndex((step) => step.run === "npm run typecheck:tests");
    expect(testIndex).toBeGreaterThan(-1);
    const save = nightly[testIndex + 1];
    expect(save.uses).toMatch(/^actions\/cache\/save@/);
    expect(save.if).toContain("!cancelled() && github.ref == 'refs/heads/main'");
    expect(save.if).toContain(`steps.${nightly[testIndex].id}.outcome == 'success'`);
    expect(save.with.key).toBe("${{ steps.workspace.outputs.test-typecheck-cache-key }}");
    const restore = steps.find((step) => step.id === "test-typecheck-cache")!;
    expect(restore.uses).toMatch(/^actions\/cache\/restore@/);
    expect(restore.if).toBe("${{ inputs.static-cache == 'true' }}");
    expect(outputs["test-typecheck-cache-key"].value).toBe("${{ steps.test-typecheck-cache.outputs.cache-primary-key }}");
    expect(save.with.path).toBe(restore.with.path);
    expect(restore.with.path).toBe(".cache/tsbuildinfo/test-typecheck.tsbuildinfo\n.cache/tsbuildinfo/worker-tests.tsbuildinfo\n");
    const key = steps.find((step) => step.id === "cache-key")!;
    for (const config of ["tsconfig.test-typecheck.json", "worker/tsconfig.tests.json"]) {
      expect(key.env.TYPECHECK_HASH).toContain(`'${config}'`);
    }
    for (const cache of [restore, steps.find((step) => step.id === "static-cache")!]) {
      expect(cache.with.key).toContain("steps.cache-key.outputs.typecheck-key");
      expect(cache.with["restore-keys"]).toContain("steps.cache-key.outputs.typecheck-key");
    }
  });
});
