import { describe, expect, it, vi } from "vitest";
import {
  deepJsonEqual,
  hasCriticalCssPipelineImpact,
  hasDeployImpact,
  hasOgRenderImpact,
  hasOnlyInternalDocsImpact,
  hasPagesDeployImpact,
  hasPagesPublishImpact,
  hasWorkerDeployImpact,
  hasWorkerReleaseImpact,
  isRootPackageJsonScriptsOnlyDiff,
  isRootPackageJsonScriptsOnlyInGitRange,
  SAFE_GIT_REF_RE,
  ZERO_SHA_RE,
} from "../lib/deploy-impact.mts";
import { DEPLOY_IMPACT_REGISTRY, OG_RENDER_EXACT_PATHS } from "../lib/automation-registry.mjs";

const baseManifest = {
  name: "pharos-watch",
  version: "0.1.0",
  private: true,
  imports: { "#pharos-full-catalog": "./shared/lib/stablecoins/full-catalog.ts" },
  workspaces: ["worker", "shared/contracts"],
  engines: { node: ">=24.16 <27" },
  scripts: { lint: "eslint .", test: "vitest run" },
  dependencies: { next: "16.5.1", zod: "4.6.7" },
  devDependencies: { vitest: "^4.1.12" },
  overrides: { ws: "8.23.1" },
};

const json = (value: unknown) => JSON.stringify(value, null, 2);

describe("structural root package.json deploy skip", () => {
  it("declares package.json in both fullDeployInfra and workerRelease exactPaths and scriptsOnlyExemptPaths", () => {
    expect(DEPLOY_IMPACT_REGISTRY.fullDeployInfra.exactPaths).toContain("package.json");
    expect(DEPLOY_IMPACT_REGISTRY.fullDeployInfra.scriptsOnlyExemptPaths).toEqual(["package.json"]);
    expect(DEPLOY_IMPACT_REGISTRY.workerRelease.exactPaths).toContain("package.json");
    expect(DEPLOY_IMPACT_REGISTRY.workerRelease.scriptsOnlyExemptPaths).toEqual(["package.json"]);
  });

  it("proves a scripts-only root package.json edit while failing closed on any other top-level key", () => {
    const scriptsOnly = { ...baseManifest, scripts: { ...baseManifest.scripts, "ops:new": "echo new" } };
    expect(isRootPackageJsonScriptsOnlyDiff(json(baseManifest), json(scriptsOnly))).toBe(true);

    // Removing or editing a script while keeping every other key identical is scripts-only.
    const scriptRemoved = { ...baseManifest, scripts: { lint: "eslint ." } };
    expect(isRootPackageJsonScriptsOnlyDiff(json(baseManifest), json(scriptRemoved))).toBe(true);

    // Every non-scripts top-level key change MUST fail closed (false -> deploy-impacting).
    for (const mutated of [
      { ...baseManifest, dependencies: { ...baseManifest.dependencies, zod: "4.6.8" } },
      { ...baseManifest, devDependencies: { ...baseManifest.devDependencies, vitest: "^4.1.13" } },
      { ...baseManifest, overrides: { ...baseManifest.overrides, ws: "8.24.0" } },
      { ...baseManifest, imports: { "#pharos-full-catalog": "./shared/lib/stablecoins/other.ts" } },
      { ...baseManifest, engines: { node: ">=24.16 <28" } },
      { ...baseManifest, type: "module" },
      { ...baseManifest, workspaces: ["worker"] },
      { ...baseManifest, version: "0.2.0" },
      { ...scriptsOnly, dependencies: { ...baseManifest.dependencies, zod: "4.6.8" } },
      // Unchanged JSON (e.g. formatting-only) does not prove a scripts-only edit -> fail closed.
      baseManifest,
      // Malformed scripts map -> fail closed.
      { ...baseManifest, scripts: ["not-an-object"] },
      { ...baseManifest, scripts: { lint: 123 } },
    ]) {
      expect(isRootPackageJsonScriptsOnlyDiff(json(baseManifest), json(mutated))).toBe(false);
    }

    // Missing, null, non-object, or unparseable JSON MUST fail closed.
    for (const [base, head] of [
      [undefined, json(scriptsOnly)],
      [null, json(scriptsOnly)],
      [json(baseManifest), undefined],
      [json(baseManifest), null],
      ["{broken", json(scriptsOnly)],
      [json(baseManifest), "{broken"],
      ["[]", json(scriptsOnly)],
      [json(baseManifest), "null"],
    ] as const) {
      expect(isRootPackageJsonScriptsOnlyDiff(base, head)).toBe(false);
    }
  });

  it("ignores root package.json for Worker/Pages deploy impact only when structurally verified as scripts-only", () => {
    const scriptsOnlyHead = json({ ...baseManifest, scripts: { ...baseManifest.scripts, "check:x": "node x.mjs" } });
    const depsChangedHead = json({ ...baseManifest, dependencies: { ...baseManifest.dependencies, next: "16.5.2" } });

    // Pure path-only callers keep exact backward-compatible fail-closed behavior.
    expect([
      hasWorkerDeployImpact(["package.json"]),
      hasWorkerReleaseImpact(["package.json"]),
      hasPagesDeployImpact(["package.json"]),
      hasPagesPublishImpact(["package.json"]),
      hasDeployImpact(["package.json"]),
      hasCriticalCssPipelineImpact(["package.json"]),
      hasOgRenderImpact(["package.json"]),
    ]).toEqual([true, true, true, true, true, true, true]);

    // Scripts-only diff skips Worker/Pages deploys (and CSS/OG full passes), without marking docsOnly.
    const scriptsOpt = { rootPackageJsonDiff: { baseContent: json(baseManifest), headContent: scriptsOnlyHead } };
    expect([
      hasWorkerDeployImpact(["package.json"], scriptsOpt),
      hasWorkerReleaseImpact(["package.json"], scriptsOpt),
      hasPagesDeployImpact(["package.json"], scriptsOpt),
      hasPagesPublishImpact(["package.json"], scriptsOpt),
      hasDeployImpact(["package.json"], scriptsOpt),
      hasCriticalCssPipelineImpact(["package.json"], scriptsOpt),
      hasOgRenderImpact(["package.json"], scriptsOpt),
      hasOnlyInternalDocsImpact(["package.json"], scriptsOpt),
    ]).toEqual([false, false, false, false, false, false, false, false]);

    // Any non-scripts change fails closed to deploy-impacting on all surfaces.
    const depsOpt = { rootPackageJsonDiff: { baseContent: json(baseManifest), headContent: depsChangedHead } };
    expect([
      hasWorkerDeployImpact(["package.json"], depsOpt),
      hasWorkerReleaseImpact(["package.json"], depsOpt),
      hasPagesDeployImpact(["package.json"], depsOpt),
      hasPagesPublishImpact(["package.json"], depsOpt),
      hasDeployImpact(["package.json"], depsOpt),
      hasCriticalCssPipelineImpact(["package.json"], depsOpt),
      hasOgRenderImpact(["package.json"], depsOpt),
    ]).toEqual([true, true, true, true, true, true, true]);

    // worker/package.json and package-lock.json are NEVER exempted.
    expect(hasWorkerReleaseImpact(["worker/package.json"], { rootPackageJsonScriptsOnly: true })).toBe(true);
    expect(hasWorkerReleaseImpact(["package-lock.json"], { rootPackageJsonScriptsOnly: true })).toBe(true);
    expect(hasPagesPublishImpact(["package-lock.json"], { rootPackageJsonScriptsOnly: true })).toBe(true);

    // Reordering conditional keys inside `imports` or `exports` changes Node resolution order -> fail closed.
    const reorderedImports = JSON.stringify({
      ...baseManifest,
      scripts: { ...baseManifest.scripts, "check:x": "node x.mjs" },
      imports: { "#pharos-full-catalog": { default: "./shared/lib/stablecoins/full-catalog.ts", node: "./shared/lib/stablecoins/full-catalog.ts" } },
    });
    const baseWithCondImports = JSON.stringify({
      ...baseManifest,
      imports: { "#pharos-full-catalog": { node: "./shared/lib/stablecoins/full-catalog.ts", default: "./shared/lib/stablecoins/full-catalog.ts" } },
    });
    expect(isRootPackageJsonScriptsOnlyDiff(baseWithCondImports, reorderedImports)).toBe(false);

    // Paired with a real surface change, that surface still deploys.
    expect(hasWorkerReleaseImpact(["package.json", "worker/src/api/health.ts"], scriptsOpt)).toBe(true);
    expect(hasPagesPublishImpact(["package.json", "worker/src/api/health.ts"], scriptsOpt)).toBe(false);
    expect(hasPagesPublishImpact(["package.json", "src/app/page.tsx"], scriptsOpt)).toBe(true);
    expect(hasWorkerReleaseImpact(["package.json", "src/app/page.tsx"], scriptsOpt)).toBe(false);

    // Empty file list still fails closed for CSS and OG checks even when scripts-only flag is passed.
    expect(hasCriticalCssPipelineImpact([], { rootPackageJsonScriptsOnly: true })).toBe(true);
    expect(hasOgRenderImpact([], { rootPackageJsonScriptsOnly: true })).toBe(true);
  });

  it("resolves git range via merge-base and fails closed on missing, zero, injected, or failing git reads", () => {
    const baseSha = "1".repeat(40);
    const mergeBaseSha = "2".repeat(40);
    const headSha = "3".repeat(40);
    const scriptsOnlyHead = json({ ...baseManifest, scripts: { ...baseManifest.scripts, "ci:x": "node x.mjs" } });
    const execFile = vi.fn((_cmd: string, args: readonly string[]) => {
      if (args[0] === "merge-base") return `${mergeBaseSha}\n`;
      if (args[0] === "show" && args[1] === `${mergeBaseSha}:package.json`) return json(baseManifest);
      if (args[0] === "show" && args[1] === `${headSha}:package.json`) return scriptsOnlyHead;
      throw new Error(`Unexpected git args: ${args.join(" ")}`);
    });

    expect(isRootPackageJsonScriptsOnlyInGitRange({ baseSha, headSha, execFile })).toBe(true);
    expect(hasDeployImpact(["package.json"], { rootPackageJsonDiff: { baseSha, headSha, execFile } })).toBe(false);

    // Non-package.json diffs never invoke git.
    execFile.mockClear();
    expect(hasDeployImpact(["docs/testing.md"], { rootPackageJsonDiff: { baseSha, headSha, execFile } })).toBe(false);
    expect(execFile).not.toHaveBeenCalled();

    // Missing, zero, flag-like, or failing refs fail closed without throwing.
    expect(isRootPackageJsonScriptsOnlyInGitRange({ baseSha: "0".repeat(40), headSha, execFile })).toBe(false);
    expect(isRootPackageJsonScriptsOnlyInGitRange({ baseSha: "--flag", headSha, execFile })).toBe(false);
    expect(isRootPackageJsonScriptsOnlyInGitRange({ baseSha, headSha: "bad; ref", execFile })).toBe(false);
    expect(isRootPackageJsonScriptsOnlyInGitRange({
      baseSha,
      headSha,
      execFile: () => { throw new Error("git failed"); },
    })).toBe(false);
  });

  it("deduplicates registry exclusions, legacy arrays, OG render paths, and ref/JSON helpers", () => {
    expect(DEPLOY_IMPACT_REGISTRY.pages.globPatterns).toContain("scripts/lib/openapi-field-dictionary/**");
    expect(hasPagesPublishImpact(["scripts/lib/openapi-field-dictionary/schemas/01-stablecoins.ts"])).toBe(true);
    expect(hasPagesPublishImpact(["scripts/lib/openapi-field-dictionary/types.ts"])).toBe(true);
    expect(DEPLOY_IMPACT_REGISTRY.worker.sharedExcludedPaths).toBe(DEPLOY_IMPACT_REGISTRY.workerRelease.sharedExcludedPaths);
    expect(DEPLOY_IMPACT_REGISTRY.worker.sharedExcludedPrefixes).toBe(DEPLOY_IMPACT_REGISTRY.workerRelease.sharedExcludedPrefixes);
    expect("fullDeployGuardrails" in DEPLOY_IMPACT_REGISTRY).toBe(false);
    expect("workflowOnlyExactPaths" in DEPLOY_IMPACT_REGISTRY.pages).toBe(false);
    expect("prefixes" in DEPLOY_IMPACT_REGISTRY.fullDeployInfra).toBe(false);
    expect(OG_RENDER_EXACT_PATHS).toContain("scripts/lib/social-card-render.ts");
    expect(ZERO_SHA_RE.test("0".repeat(40))).toBe(true);
    expect(SAFE_GIT_REF_RE.test("HEAD~1")).toBe(true);
    expect(SAFE_GIT_REF_RE.test("--flag")).toBe(false);
    expect(deepJsonEqual({ a: [1, 2], b: { c: true } }, { b: { c: true }, a: [1, 2] })).toBe(true);
    expect(deepJsonEqual({ a: 1, b: 2 }, { b: 2, a: 1 }, true)).toBe(false);
  });
});
