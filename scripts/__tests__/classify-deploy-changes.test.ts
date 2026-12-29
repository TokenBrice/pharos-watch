import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { withTempRepo } from "./helpers/test-state";

import {
  activatedWorkerBase,
  checkLivePagesReleaseFreshness,
  classifyChangedFiles,
  classifyDeployChanges,
  classifyDomainChanges,
  emitGithubOutputs,
  hasCriticalCssPipelineImpact,
  hasDeployImpact,
  hasOgRenderImpact,
  hasPagesDeployImpact,
  hasPagesPublishImpact,
  hasWorkerDeployImpact,
  hasWorkerReleaseImpact,
  hasV9ContagionImpact,
  hasV9ResourceImpact,
  runCli,
} from "../ci/classify-deploy-changes.ts";
import { DEPLOY_IMPACT_REGISTRY, GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { splitNullDelimited } from "../lib/changed-files.mts";
import {
  hasLaneInputImpact,
  hasPagesArtifactImpact,
  parseGitCatFileBatchOutput,
  preloadJsonDiffEvidence,
} from "../lib/lane-input-closure.mts";
import { collectModuleSpecifiers } from "../lib/pr-import-graph.mts";

describe("contracts workspace deployment selection", () => {
  it("keeps source-only contracts in both deployed runtime surfaces", () => {
    expect(classifyChangedFiles(["shared/contracts/api-meta.ts"])).toMatchObject({
      pagesChanged: true,
      pagesArtifactRequired: true,
      pagesDeployRequired: true,
      workerChanged: true,
      workerDeployRequired: true,
    });
    expect(hasWorkerReleaseImpact(["shared/contracts/api-meta.ts"])).toBe(true);
    expect(hasPagesPublishImpact(["shared/contracts/api-meta.ts"])).toBe(true);
  });
});

const guides = [
  "", ".github/workflows/", "functions/", "scripts/", "shared/", "shared/data/safety-score-v9/", "shared/data/stablecoins/",
  "src/", "src/app/", "src/components/", "worker/", "worker/migrations/", "worker/src/cron/", "worker/src/telegram/",
].map(dir => dir + "AGENTS.md");
it.each(guides)("skips production for %s", file => {
  expect(classifyChangedFiles([file])).toMatchObject({
    deployRequired: false, pagesChanged: false, workerChanged: false, pagesDeployRequired: false, workerDeployRequired: false,
  });
});

describe("Pages artifact selection", () => {
  it.each([
    "src/app/page.tsx", "src/components/header.tsx", "src/styles/tokens/semantic.css", "src/assets/fonts/Geist-Regular.woff2",
    "src/data/blog/posts/pharos-at-six-months.md", "src/app/favicon.ico", "src/app/robots.ts", "next.config.mjs",
    "postcss.config.cjs", "shared/contracts/package.json", "scripts/build-data/build-stablecoin-detail-snapshots.ts",
    "scripts/maintenance/generate-depeg-event-search-data.ts", "scripts/build-data/generate-stablecoin-client-projections.ts",
    "scripts/maintenance/mark-export-scripts.ts",
    "scripts/maintenance/inline-homepage-critical-css.ts", "scripts/maintenance/critical-css-worker.mjs",
    "scripts/maintenance/report-build-size.mjs", "scripts/ci/check-seo-static.mjs", "scripts/ci/check-feature-flag-inlining.ts",
    "scripts/ci/check-phishing-signatures.ts", "scripts/ci/run-pages-artifact-lane.ts",
  ])("requires the artifact lane for Pages/build-pipeline path %s", (path) => {
    expect(classifyChangedFiles([path])).toMatchObject({ pagesChanged: true, pagesArtifactRequired: true });
  });

  it.each(["scripts/ci/legacy-og-redirects.json", "scripts/lib/seo-static/markup.mjs"])("runs real-export SEO checks for %s", (file) => {
    expect(classifyChangedFiles([file]).pagesArtifactRequired).toBe(true);
  });

  it.each(["docs/testing.md", "worker/src/api/health.ts", "worker/wrangler.toml"])(
    "does not require the lane for an isolated non-Pages path %s", (path) => {
      expect(classifyChangedFiles([path]).pagesArtifactRequired).toBe(false);
    },
  );

  it.each([".claude/skills/pharos-ci-failure-triage/SKILL.md", ".codex/skills/pharos-ci-failure-triage/SKILL.md", ".agents/skills/pharos-ci-failure-triage/SKILL.md"])(
    "validates a skill or agent-tooling change without building either lane %s", (path) => {
      expect(classifyChangedFiles([path])).toMatchObject({ pagesArtifactRequired: false, v9ResourceRequired: false });
    },
  );
  it.each(["shared/lib/admin-gate.ts", "functions/api/admin/[[path]].ts", "shared/data/safety-score-v9/evaluation-build-manifest-v1.ts"])(
    "validates without building for a Pages path outside the export closure %s", (path) => {
      expect(classifyChangedFiles([path])).toMatchObject({ pagesChanged: true, pagesDeployRequired: true, pagesArtifactRequired: false });
      expect(hasPagesPublishImpact([path])).toBe(true);
    },
  );
  it.each(["src/app/legacy-route/page.tsx", "shared/lib/retired-helper.ts"])(
    "builds the artifact for a path the checkout no longer contains %s", (path) => {
      expect(existsSync(resolve(import.meta.dirname, "../..", path)), path).toBe(false);
      expect(classifyChangedFiles([path])).toMatchObject({ pagesChanged: true, pagesArtifactRequired: true });
    },
  );
  it.each(["shared/lib/__tests__/retired-helper.test.ts", "worker/src/lib/__tests__/retired-helper.test-support.ts"])(
    "runs neither lane for a deleted test-only file %s", (path) => {
      expect(existsSync(resolve(import.meta.dirname, "../..", path)), path).toBe(false);
      expect(classifyChangedFiles([path])).toMatchObject({ pagesArtifactRequired: false, v9ResourceRequired: false });
    },
  );
  it.each(["shared/test-utils/alt-peg-fixtures.ts", "worker/src/test-helpers/pending-depeg-fixtures.ts"])(
    "skips deploys and artifact lanes for non-closure test helper %s", (path) => {
      expect(existsSync(resolve(import.meta.dirname, "../..", path)), path).toBe(true);
      expect(classifyChangedFiles([path])).toMatchObject({ pagesDeployRequired: false, workerDeployRequired: false, pagesArtifactRequired: false, v9ResourceRequired: false });
    },
  );
  it("keeps V9 queue-probe test helpers enrolled in the V9 resource lane", () => {
    const path = "worker/src/test-helpers/v9-queue-harness.ts";
    expect(existsSync(resolve(import.meta.dirname, "../..", path)), path).toBe(true);
    expect(classifyChangedFiles([path])).toMatchObject({ pagesDeployRequired: false, workerDeployRequired: false, pagesArtifactRequired: false, v9ResourceRequired: true });
  });

  it("keeps a deleted Worker module out of the export lane while v9 still runs", () => {
    const path = "worker/src/api/retired-route.ts";
    expect(existsSync(resolve(import.meta.dirname, "../..", path)), path).toBe(false);
    expect(classifyChangedFiles([path])).toMatchObject({ pagesArtifactRequired: false, v9ResourceRequired: true });
  });

  it("loads with plain node before any install, as the deploy plan job runs it", () => {
    // deploy-cloudflare.yml `plan` runs this CLI with `node` and no node_modules:
    // every runtime import must be a builtin or an explicit-extension repo module.
    const root = resolve(import.meta.dirname, "../..");
    // Package imports inside a function the classifier never calls.
    const lazyPackageImports = new Set(["scripts/lib/smoke-runtime.mjs -> playwright"]);
    const seen = new Set<string>();
    const problems: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const { specifiers, patterns } = collectModuleSpecifiers(readFileSync(resolve(root, file), "utf8"));
      if (patterns.length) problems.push(`${file}: computed import`);
      for (const specifier of specifiers) {
        if (isBuiltin(specifier)) continue;
        if (!specifier.startsWith(".")) {
          if (!lazyPackageImports.has(`${file} -> ${specifier}`)) problems.push(`${file} -> ${specifier} (package)`);
          continue;
        }
        const target = relative(root, resolve(dirname(resolve(root, file)), specifier)).replaceAll("\\", "/");
        if (!existsSync(resolve(root, target))) { problems.push(`${file} -> ${specifier} (not loadable by node)`); continue; }
        visit(target);
      }
    };
    visit("scripts/ci/classify-deploy-changes.ts");
    expect(problems).toEqual([]);
    expect(seen.size).toBeGreaterThan(5);
  });

  it("selects the lane for its own selector module", () => {
    expect(hasPagesArtifactImpact(["scripts/lib/lane-input-closure.mts"])).toBe(true);
    expect(classifyChangedFiles(["scripts/lib/lane-input-closure.mts"]).pagesArtifactRequired).toBe(true);
  });

  it.each(["docs/retired-runbook.md", ".claude/skills/pharos-ci-failure-triage/retired.md"])(
    "keeps an area neither lane reads out of the lane when it is deleted %s", (path) => {
      expect(existsSync(resolve(import.meta.dirname, "../..", path)), path).toBe(false);
      expect(classifyChangedFiles([path])).toMatchObject({
        pagesArtifactRequired: false,
        v9ResourceRequired: false,
      });
    },
  );

  it("keeps the export's on-disk inputs, which are never import edges", () => {
    for (const path of ["docs/depeg-detection.md", "public/_redirects", "public/datasets/stablecoins.json", "shared/data/stablecoins/coins/usdc-circle.json", "data/depeg-events/2024.json", "scripts/maintenance/static-export-replay/responses.json", "scripts/maintenance/lighthouse-replay/safety-scores/v9-table.json"]) {
      expect([hasPagesArtifactImpact([path]), classifyChangedFiles([path]).pagesArtifactRequired], path).toEqual([true, true]);
    }
    for (const path of ["scripts/maintenance/smoke-static-export-ui.ts", "scripts/maintenance/static-export-replay/responses.json", "scripts/maintenance/lighthouse-replay/safety-scores/v9-table.json"]) {
      expect(classifyChangedFiles([path]).pagesDeployRequired, path).toBe(false);
    }
  });
  it("keeps every module behind the lane's npm scripts selected", () => {
    const scripts: Record<string, string> = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8")).scripts;
    const modulePath = /((?:scripts|src|shared|worker|functions)\/[\w./[\]-]+\.(?:[cm]?[jt]sx?|mjs))/g;
    for (const name of ["check:pages-artifact", "generated:compile-input", "generated:post-refresh", "postbuild", "check:pages-release", "smoke:static-export-ui", "check:feature-flag-inlining", "check:build-size", "check:phishing-signatures", "seo:check"]) {
      const files = [...(scripts[name] ?? "").matchAll(modulePath)].map((m) => m[1]!);
      expect(files.length, name).toBeGreaterThan(0);
      for (const file of files) expect([hasPagesArtifactImpact([file]), classifyChangedFiles([file]).pagesArtifactRequired], `${name} -> ${file}`).toEqual([true, true]);
    }
  });
  it.each([[[]], [[""]], [["../outside.ts"]], [["/outside/page.tsx"]], [["src//app/page.tsx"]], [["unclassified/runtime.ts"]]])("builds the artifact for an empty, malformed or unclassifiable diff %j", (files) => {
    expect(hasPagesArtifactImpact(files)).toBe(true);
  });
  it("builds the artifact when the lane's closure cannot be built", () => {
    expect(hasLaneInputImpact(["src/components/header.tsx"], { id: "unreadable-lane", roots: ["src/app/page.tsx"], ignoredPrefixes: ["src/"], deletionNonInputPrefixes: [] }, { fs: { existsSync: () => false, readFileSync: () => "", statSync: () => ({ isFile: () => true }) } })).toBe(true);
  });
  it.each(["src/components/__tests__/header.test.tsx", "shared/lib/classification.spec.ts", "src/app/__tests__/page.test.tsx"])("validates but does not build the artifact for test-only path %s", (path) => {
    expect(classifyChangedFiles([path])).toMatchObject({ pagesChanged: true, pagesArtifactRequired: false });
  });
});

describe("critical CSS pipeline selection", () => {
  it.each(["src/app/globals.css", "src/styles/tables.css", "src/styles/tokens/semantic.css", "src/components/harbor/harbor.module.css", "postcss.config.mjs", "next.config.ts", "scripts/maintenance/inline-homepage-critical-css.ts", "scripts/maintenance/critical-css-worker.mjs", "package.json", "package-lock.json"])("requires the full critical-CSS pass for %s", (path) => {
    expect([classifyChangedFiles([path]).pagesCriticalCssFullPass, hasCriticalCssPipelineImpact([path])]).toEqual([true, true]);
  });
  it.each(["src/app/page.tsx", "src/components/header.tsx", "shared/data/stablecoins/coins/usdc-circle.json", "docs/testing.md"])("permits the gate-scoped pass for %s", (path) => {
    expect(classifyChangedFiles([path]).pagesCriticalCssFullPass).toBe(false);
  });
  it.each([[[]], [[""]], [["../outside.css"]], [["../outside.ts"]], [["./src/app/page.tsx"]], [["src//app/page.tsx"]], [["/outside/page.tsx"]], [["src/app/../page.tsx"]], [["..\\outside.ts"]]])("fails closed to the full pass for unknown input %j", (files) => {
    expect(hasCriticalCssPipelineImpact(files)).toBe(true);
  });
});

describe("OG render check selection", () => {
  it.each([
    "scripts/lib/social-card-render.ts", "scripts/lib/social-preview-build.ts", "scripts/lib/social-preview-worker.mjs",
    "scripts/lib/social-card-catalog.ts", "scripts/lib/og-resvg-render.mts", "scripts/maintenance/build-og-evergreen.ts",
    "shared/lib/social-card/templates.ts", "shared/lib/social-preview-asset.ts", "worker/assets/fonts/social-card/BricolageGrotesque-Bold.ttf",
    "public/logos/usdc.png", "public/chains/ethereum.png", "public/dexes/curve.png",
    "public/pharos-mark-on-dark.svg", "public/og-cemetery.png", "public/blog/post-cover.png", "data/logos.json", "package-lock.json",
  ])("selects full OG render check for %s", (path) => {
    expect(classifyChangedFiles([path]).pagesOgRenderCheck).toBe(true);
    expect(hasOgRenderImpact([path])).toBe(true);
  });

  it.each(["src/app/page.tsx", "src/components/header.tsx", "shared/data/stablecoins/coins/usdc-circle.json", "docs/testing.md"])(
    "skips full OG render check for ordinary path %s", (path) => {
      expect(classifyChangedFiles([path]).pagesOgRenderCheck).toBe(false);
    },
  );

  it.each([[[]], [[""]], [["../outside.ts"]], [["/outside/page.tsx"]], [["src//app/page.tsx"]]])(
    "fails closed for malformed OG render diff %j", (files) => {
      expect(hasOgRenderImpact(files)).toBe(true);
    },
  );
});

describe("V9 resource selection", () => {
  it.each([
    "shared/lib/safety-score-v9/compile.ts", "shared/lib/safety-score-v9/new-module.ts", "worker/src/lib/safety-score-v9/publication-store.ts",
    "worker/src/lib/safety-score-v9/native-input.ts", "worker/src/lib/db-cache.ts", "worker/src/lib/report-cards-snapshot.ts",
    "worker/src/cron/compute-safety-score-v9.ts", "worker/src/test-helpers/v9-fixed-input.ts",
    "shared/lib/methodology-versions/safety-score.ts", "shared/lib/methodology-versions/current-version.json",
    "worker/migrations/0263_safety_score_capture_archive.sql", "shared/test-utils/sqlite-d1.ts", "shared/lib/supply.ts",
    "shared/lib/stablecoins/full-catalog.ts", "worker/src/lib/full-stablecoin-catalog.ts", "worker/src/lib/response-body.ts",
    "shared/lib/bounded-stream.ts", "shared/lib/classification.ts", "shared/data/dead-stablecoins.json",
    "shared/types/core.ts", "shared/data/stablecoins/coins/usdc-circle.json", "shared/data/safety-score-v9/methodology-policy-candidate-v1.json",
    "scripts/maintenance/run-v9-resource-lane.ts", "scripts/lib/lane-input-closure.mts", "scripts/build-data/generate-worker-stablecoin-catalog.ts",
    "scripts/ci/select-generated-artifacts.mts", "scripts/lib/changed-files.mts", "scripts/lib/local-bin.mts",
    "scripts/lib/wrangler-toml.mjs", "worker/scripts/measure-v9-resource.ts", "worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts",
    "worker/src/lib/__tests__/safety-score-v9-resource-fixture.test-support.ts", "worker/src/lib/__tests__/safety-score-v9-resource-probe.test-support.ts",
    "worker/wrangler.heavy.toml", ".ci/safety-score-v9-resource-budget.json", "package-lock.json", ".nvmrc", "tsconfig.test-typecheck.json",
  ])("selects the audited source/data/harness/toolchain input %s", (file) => {
    expect(classifyChangedFiles([file]).v9ResourceRequired).toBe(true);
  });

  it.each([
    "src/components/header.tsx", "worker/src/api/health.ts", "worker/src/cron/sync-blacklist.ts",
    "worker/src/cron/dex-liquidity/persistence.ts", "worker/src/cron/sync-stablecoins/enrich-prices-shared.ts",
    "worker/scripts/list-curation-expiry-queue.ts", "scripts/build-data/build-stablecoin-detail-snapshots.ts", "docs/testing.md",
    "worker/src/lib/native-token-supply.ts", "shared/lib/methodology-versions/yield.generated.ts", "shared/lib/request-attribution.ts",
    "shared/lib/api-endpoints/definitions.ts", "worker/scripts/lib/v9-resource-heavy-warm-probe.ts",
  ])("does not select the resource lane for unrelated input %s", (file) => {
    expect(classifyChangedFiles([file]).v9ResourceRequired).toBe(false);
  });

  it.each(["worker/src/lib/retired-cache.ts", "shared/lib/retired-v9-module.ts"])(
    "selects the resource lane for a path the checkout no longer contains %s", (file) => {
      expect(existsSync(resolve(import.meta.dirname, "../..", file)), file).toBe(false);
      expect(classifyChangedFiles([file]).v9ResourceRequired).toBe(true);
    },
  );

  it.each([
    { files: [] }, { files: [""] }, { files: ["../outside.ts"] },
    { files: ["/tmp/outside.ts"] }, { files: ["unclassified/runtime.ts"] },
  ])("fails closed for missing or unclassifiable file input $files", ({ files }) => {
    expect(hasV9ResourceImpact(files)).toBe(true);
  });

  it.each([
    { eventName: "workflow_dispatch" },
    { eventName: "push", headSha: "head" },
    { eventName: "push", baseSha: "base", headSha: "head", execFile: () => { throw new Error("diff failed"); } },
  ])("fails closed when change collection is unavailable: %j", (options) => {
    expect(classifyDeployChanges(options)).toMatchObject({ v9ContagionRequired: true, v9ResourceRequired: true });
  });

  it.each([[[], true], [[""], true], [["./shared/lib/safety-score-v9/contagion.ts"], true], [["foo/.."], true],
    [[".."], true], [["..\\outside.ts"], true], [["shared/lib/safety-score-v9/contagion.ts"], true], [["README.md"], false]] as const)(
    "classifies contagion impact fail-closed for %j", (files, expected) => { expect(hasV9ContagionImpact(files)).toBe(expected); });

  it("emits the resource selection for workflow matrix transport", () => {
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      emitGithubOutputs(classifyChangedFiles(["package-lock.json"]));
      expect(write).toHaveBeenCalledWith("v9_contagion_required=true\n");
      expect(write).toHaveBeenCalledWith("v9_resource_required=true\n");
      write.mockClear();
      emitGithubOutputs(classifyChangedFiles(["src/components/header.tsx"]));
      expect(write).toHaveBeenCalledWith("v9_contagion_required=false\n");
      expect(write).toHaveBeenCalledWith("v9_resource_required=false\n");
    } finally {
      write.mockRestore();
    }
  });

  it("skips V9 resource and contagion lanes for coin-JSON edits touching only proven non-V9 fields, and fails closed otherwise", () => {
    const coinPath = "shared/data/stablecoins/coins/usdc-circle.json";
    const compliancePath = "shared/data/stablecoins/domains/compliance/usdc-circle.json";
    const mockDiff = (baseObj: unknown, headObj: unknown, path = coinPath) => ({
      coinJsonDiff: {
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        execFile: (_cmd: string, args: readonly string[]) => {
          const spec = args[1] ?? "";
          if (spec === `${"a".repeat(40)}:${path}`) return typeof baseObj === "string" ? baseObj : JSON.stringify(baseObj);
          if (spec === `${"b".repeat(40)}:${path}`) return typeof headObj === "string" ? headObj : JSON.stringify(headObj);
          throw new Error(`missing blob ${spec}`);
        },
      },
    });

    // Non-V9-scoring coin metadata skips V9 resource + contagion, while still requiring Pages (oneLiner is rendered).
    expect(classifyChangedFiles([coinPath], mockDiff(
      { id: "usdc-circle", oneLiner: "old", notices: [], geckoId: "usd-coin" },
      { id: "usdc-circle", oneLiner: "new", notices: ["note"], geckoId: "usd-coin-2" },
    ))).toMatchObject({ v9ResourceRequired: false, v9ContagionRequired: false, pagesArtifactRequired: true });

    // Non-rendered coin metadata skips both V9 and Pages artifact.
    expect(classifyChangedFiles([coinPath], mockDiff(
      { id: "usdc-circle", priceBasis: "old", windDownSourceUrl: "https://a.example" },
      { id: "usdc-circle", priceBasis: "new", windDownSourceUrl: "https://b.example" },
    ))).toMatchObject({ v9ResourceRequired: false, v9ContagionRequired: false, pagesArtifactRequired: false });

    // Any V9-scoring key (contracts, flags, links, protocolSlug) fails into V9 resource lane.
    for (const [key, before, after] of [
      ["contracts", [], [{ chain: "ethereum", address: "0x1", decimals: 6 }]],
      ["flags", { governance: "centralized" }, { governance: "decentralized" }],
      ["links", [], [{ label: "Docs", url: "https://example.com" }]],
      ["protocolSlug", "a", "b"],
    ] as const) {
      expect(classifyChangedFiles([coinPath], mockDiff({ id: "usdc-circle", [key]: before }, { id: "usdc-circle", [key]: after })).v9ResourceRequired, key).toBe(true);
    }

    // Compliance sidecar: mica-only skips V9; genius touches V9 mint extension and selects V9.
    expect(classifyChangedFiles([compliancePath], mockDiff({ mica: { status: "a" }, genius: { status: "x" } }, { mica: { status: "b" }, genius: { status: "x" } }, compliancePath))).toMatchObject({
      v9ResourceRequired: false, v9ContagionRequired: false,
    });
    expect(classifyChangedFiles([compliancePath], mockDiff({ mica: { status: "a" }, genius: { status: "x" } }, { mica: { status: "a" }, genius: { status: "y" } }, compliancePath)).v9ResourceRequired).toBe(true);

    // Fail closed on missing diff context, parse error, non-object JSON, or added/deleted coin.
    expect(classifyChangedFiles([coinPath]).v9ResourceRequired).toBe(true);
    expect(classifyChangedFiles([coinPath], mockDiff("{bad", "{}")).v9ResourceRequired).toBe(true);
    expect(classifyChangedFiles([coinPath], mockDiff([], [])).v9ResourceRequired).toBe(true);
    expect(classifyChangedFiles([coinPath], {
      coinJsonDiff: { baseSha: "a".repeat(40), headSha: "b".repeat(40), execFile: () => { throw new Error("new file"); } },
    })).toMatchObject({ v9ResourceRequired: true, pagesArtifactRequired: true });
  });

  it("classifies Operator-owned domain changes (methodology ledger/versions, listing decisions, coin status/add/remove) fail-closed", () => {
    expect(classifyDomainChanges([".ci/adr3-methodology-ledger.json"]).domainTier).toBe("sizeable-public-change");
    expect(classifyDomainChanges(["shared/lib/methodology-versions/safety-score.ts"]).domainTier).toBe("sizeable-public-change");
    expect(classifyDomainChanges(["shared/data/stablecoins/listing-decisions.json"]).domainTier).toBe("sizeable-public-change");
    expect(classifyDomainChanges(["data/failure-scenarios.json"]).domainTier).toBe("notify");
    expect(classifyDomainChanges(["src/components/header.tsx"]).domainTier).toBe("none");

    const coinPath = "shared/data/stablecoins/coins/usdc-circle.json";
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const makeDiff = (baseObj: unknown | null, headObj: unknown | null, { failBaseCommit = false, failShow = false } = {}) => ({
      baseSha,
      headSha,
      execFile: (_cmd: string, args: readonly string[]) => {
        if (args[0] === "cat-file") {
          if (failBaseCommit && args[2] === `${baseSha}^{commit}`) throw new Error("missing commit");
          return "";
        }
        if (args[0] === "ls-tree") {
          const ref = args[2];
          if (ref === baseSha) return baseObj === null ? "" : `${coinPath}\n`;
          if (ref === headSha) return headObj === null ? "" : `${coinPath}\n`;
          throw new Error(`unexpected ls-tree ${ref}`);
        }
        if (failShow) throw new Error("blobless fetch error");
        const spec = args[1] ?? "";
        if (spec === `${baseSha}:${coinPath}`) {
          if (baseObj === null) throw new Error("missing base");
          return JSON.stringify(baseObj);
        }
        if (spec === `${headSha}:${coinPath}`) {
          if (headObj === null) throw new Error("missing head");
          return JSON.stringify(headObj);
        }
        throw new Error(`unexpected ${spec}`);
      },
    });

    // Coin JSON changed without diff refs fails closed to notify (never silent none).
    expect(classifyDomainChanges([coinPath])).toMatchObject({
      domainTier: "notify",
      domainReasons: ["Coin metadata changed (usdc-circle; status diff unavailable)"],
    });

    expect(classifyDomainChanges([coinPath], makeDiff(
      { id: "usdc-circle", status: "active", oneLiner: "a" },
      { id: "usdc-circle", status: "frozen", oneLiner: "a" },
    ))).toMatchObject({ domainTier: "sizeable-public-change", domainReasons: ["Coin listing status changed (usdc-circle)"] });

    expect(classifyDomainChanges([coinPath], makeDiff(
      { id: "usdc-circle", status: "active", oneLiner: "a" },
      { id: "usdc-circle", status: "active", oneLiner: "b" },
    ))).toEqual({ domainTier: "none", domainReasons: [] });

    expect(classifyDomainChanges([coinPath], makeDiff(
      null,
      { id: "usdc-circle", status: "active" },
    ))).toMatchObject({ domainTier: "sizeable-public-change", domainReasons: ["Coin added to catalog (usdc-circle)"] });

    expect(classifyDomainChanges([coinPath], makeDiff(
      { id: "usdc-circle", status: "active" },
      null,
    ))).toMatchObject({ domainTier: "sizeable-public-change", domainReasons: ["Coin removed from catalog (usdc-circle)"] });

    // Blob-read failure on a modified coin present in both trees never misclassifies as add/remove.
    expect(classifyDomainChanges([coinPath], makeDiff(
      { id: "usdc-circle", status: "active" },
      { id: "usdc-circle", status: "active" },
      { failShow: true },
    ))).toMatchObject({ domainTier: "notify", domainReasons: ["Coin metadata changed (usdc-circle; status diff unavailable)"] });

    // Missing base commit object fails closed to notify instead of claiming coin addition.
    expect(classifyDomainChanges([coinPath], makeDiff(
      null,
      { id: "usdc-circle", status: "active" },
      { failBaseCommit: true },
    ))).toMatchObject({ domainTier: "notify", domainReasons: ["Coin metadata changed (usdc-circle; status diff unavailable)"] });

    expect(classifyChangedFiles([".ci/adr3-methodology-ledger.json"])).toMatchObject({
      domainTier: "sizeable-public-change",
    });

    // Failed git range diff fails closed to domainTier=notify.
    expect(classifyDeployChanges({
      eventName: "push",
      baseSha,
      headSha,
      execFile: () => { throw new Error("range unavailable"); },
    })).toMatchObject({
      domainTier: "notify",
      domainReasons: [expect.stringContaining("Domain diff unavailable")],
    });
  });
});

describe("emitGithubOutputs", () => {
  it("emits only the nine consumed workflow outputs while retaining classification fields", () => {
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      const classification = classifyChangedFiles(["package-lock.json"]);
      emitGithubOutputs(classification);
      expect(write.mock.calls.map(([line]) => line)).toEqual([
        "docs_only=false\n",
        "pages_artifact_required=true\n",
        "pages_critical_css_full_pass=true\n",
        "pages_deploy_required=true\n",
        "pages_og_render_check=true\n",
        "v9_contagion_required=true\n",
        "v9_resource_required=true\n",
        "worker_deploy_required=true\n",
        "worker_parity_failed=false\n",
      ]);
      expect(classification).toMatchObject({ deployRequired: true, docsChanged: false, pagesChanged: true, workerChanged: true });
    } finally {
      write.mockRestore();
    }
  });
});

describe("splitNullDelimited", () => {
  it("keeps a path containing a newline intact", () => {
    expect(splitNullDelimited("src/app/we\nird.tsx\0src/app/page.tsx\0")).toEqual([
      "src/app/we\nird.tsx",
      "src/app/page.tsx",
    ]);
  });
});

describe("hasWorkerDeployImpact", () => {
  it.each(["worker/wrangler.toml", "worker/wrangler.heavy.toml", "worker/src/index.heavy.ts"])(
    "selects the paired Worker release for %s",
    (file) => {
      expect(classifyChangedFiles([file])).toMatchObject({ workerChanged: true, workerDeployRequired: true });
    },
  );
  it.each([
    "scripts/lib/mechanism-measurement/capture-summary.ts",
    "scripts/lib/mechanism-measurement/shock-schema.ts",
  ])("requires a Worker deploy for shock measurement helper %s alone", (file) => {
    expect(classifyChangedFiles([file])).toMatchObject({ workerChanged: true, workerDeployRequired: true });
    expect(hasWorkerReleaseImpact([file])).toBe(true);
  });
  it("returns true for worker, shared, and workflow-infra changes", () => {
    expect(hasWorkerDeployImpact(["worker/src/api/health.ts"])).toBe(true);
    expect(hasWorkerDeployImpact(["shared/data/stablecoins/coins/usdc-circle.json"])).toBe(true);
    expect(hasWorkerDeployImpact([".github/workflows/deploy-cloudflare.yml"])).toBe(true);
  });

  it("does not run worker checks for known Pages-only shared helpers", () => {
    for (const file of ["shared/lib/public-docs.ts", "shared/lib/pharosville-api-contract.ts", "shared/types/pharosville.ts", "shared/lib/selector/engine.ts", "shared/data/funding/costs.json"]) {
      expect([hasWorkerDeployImpact([file]), hasWorkerReleaseImpact([file]), hasPagesDeployImpact([file])], file).toEqual([false, false, true]);
    }
  });
  it("redeploys the Worker for entity registry edits while keeping non-scoring loan-collateral Pages-only", () => {
    for (const file of ["shared/data/entities/aliases.json", "shared/lib/entities/resolve.ts", "shared/types/entities.ts"]) {
      expect([hasWorkerDeployImpact([file]), hasWorkerReleaseImpact([file])], file).toEqual([true, true]);
    }
    for (const file of ["shared/data/loan-collateral-exposure/morpho-vaults.json", "shared/lib/loan-collateral-exposure/index.ts", "shared/types/loan-collateral-exposure.ts"]) {
      expect([hasWorkerDeployImpact([file]), hasWorkerReleaseImpact([file]), hasPagesDeployImpact([file])], file).toEqual([false, false, true]);
    }
  });
});

describe("hasPagesDeployImpact", () => {
  it("returns true for frontend, shared, and deploy-infra changes", () => {
    for (const file of [
      "src/app/page.tsx", "src/lib/api.ts", "src/hooks/use-stablecoins.ts", "functions/api/admin/[[path]].ts",
      "shared/data/stablecoins/coins/usdc-circle.json", ".github/workflows/deploy-cloudflare.yml",
      "scripts/maintenance/generate-llms-txt.ts", "scripts/maintenance/generate-docs-metadata.ts",
      "scripts/maintenance/build-world-map-svg.ts", "scripts/maintenance/generate-markdown-exports.ts",
      "scripts/maintenance/generate-openapi-spec.ts", "scripts/maintenance/generate-postman-collection.ts",
      "scripts/maintenance/wait-pages-release-marker.ts", "scripts/maintenance/mark-export-scripts.ts",
    ]) expect(hasPagesDeployImpact([file]), file).toBe(true);
    expect(hasPagesArtifactImpact([".github/workflows/deploy-cloudflare.yml"])).toBe(true);
  });

  it("validates tests without treating them as publishable Pages changes", () => {
    const files = ["src/components/__tests__/header.test.tsx", "shared/lib/classification.spec.ts", "functions/__tests__/proxy.test.ts"];
    expect(hasPagesDeployImpact(files)).toBe(true);
    expect(hasPagesPublishImpact(files)).toBe(false);
  });
});

describe("hasWorkerReleaseImpact", () => {
  it("returns true for Worker runtime, config, D1 migrations, root packages, and shared runtime changes", () => {
    for (const files of [
      ["worker/src/api/health.ts"], ["worker/wrangler.toml"], ["worker/migrations/0107_example.sql"],
      ["shared/data/stablecoins/coins/usdc-circle.json"], ["shared/lib/classification.ts"], ["package.json", "package-lock.json"],
    ]) expect(hasWorkerReleaseImpact(files)).toBe(true);
  });

  it("releases both surfaces for the donation ledger consumed by supporter claims", () => {
    expect(classifyChangedFiles(["shared/data/funding/donations.json"])).toMatchObject({
      workerChanged: true, workerDeployRequired: true, pagesChanged: true, pagesDeployRequired: true,
    });
  });
});

describe("hasDeployImpact", () => {
  it("deploys for deploy-classifier infrastructure but not validation-only tooling", () => {
    for (const file of ["scripts/lib/deploy-impact.mts", "scripts/lib/automation-registry.mjs", "scripts/ci/classify-deploy-changes.ts", ".github/workflows/deploy-cloudflare.yml"]) {
      expect([hasDeployImpact([file]), hasWorkerDeployImpact([file]), hasWorkerReleaseImpact([file]), hasPagesDeployImpact([file])], file).toEqual([true, true, false, true]);
    }
    for (const file of [".github/actions/setup-workspace/action.yml", "scripts/ci/check-env-contract.ts", "scripts/maintenance/run-all-tests.ts", "scripts/maintenance/run-pr-static-checks.ts"]) {
      expect(hasDeployImpact([file]), file).toBe(false);
    }
  });
  it("derives deploy support impact from the structured automation registry", () => {
    for (const file of DEPLOY_IMPACT_REGISTRY.fullDeployInfra.exactPaths) {
      expect([hasDeployImpact([file]), hasPagesDeployImpact([file]), hasWorkerDeployImpact([file])], file).toEqual([true, true, true]);
    }
  });

  it("triggers Pages deploy, publish, and artifact impact for all 21 openapi-field-dictionary files", () => {
    const dictRoot = resolve(import.meta.dirname, "../lib/openapi-field-dictionary");
    const collect = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? collect(join(dir, entry.name))
          : [relative(resolve(import.meta.dirname, "../.."), join(dir, entry.name)).replaceAll("\\", "/")],
      );
    const dictionaryFiles = collect(dictRoot).sort();
    expect(dictionaryFiles).toHaveLength(21);
    for (const file of dictionaryFiles) {
      expect(hasPagesDeployImpact([file]), file).toBe(true);
      expect(hasPagesPublishImpact([file]), file).toBe(true);
      expect(hasPagesArtifactImpact([file]), file).toBe(true);
    }
  });
});

describe("git cat-file --batch JSON evidence map", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const blobEntry = (body: string, oid = "1".repeat(40)) => {
    const buf = Buffer.from(body, "utf8");
    return Buffer.concat([Buffer.from(`${oid} blob ${buf.length}\n`, "utf8"), buf, Buffer.from("\n", "utf8")]);
  };

  it("parses multi-byte UTF-8 blobs and fails closed on missing, non-blob, or truncated output", () => {
    const utf8Body = JSON.stringify({ id: "eurc", oneLiner: "Euro — €1.00 🚀" });
    const batch = Buffer.concat([
      blobEntry(utf8Body),
      Buffer.from(`${baseSha}:missing.json missing\n`, "utf8"),
      Buffer.concat([Buffer.from(`${"2".repeat(40)} tree 4\n`, "utf8"), Buffer.from("abcd\n", "utf8")]),
    ]);
    expect(parseGitCatFileBatchOutput(batch, 3)).toEqual([utf8Body, null, null]);
    expect(parseGitCatFileBatchOutput(batch.subarray(0, batch.length - 2), 3)).toBeNull();
    expect(parseGitCatFileBatchOutput(batch, 2)).toBeNull();
    expect(parseGitCatFileBatchOutput(Buffer.from("corrupt header\n", "utf8"), 1)).toBeNull();
  });

  it("batches multiple coin and compliance JSON diffs into a single git cat-file --batch call", () => {
    const coinA = "shared/data/stablecoins/coins/usdc-circle.json";
    const coinB = "shared/data/stablecoins/coins/usdt-tether.json";
    const complianceA = "shared/data/stablecoins/domains/compliance/usdc-circle.json";
    const blobs = new Map<string, string>([
      [`${baseSha}:${coinA}`, JSON.stringify({ id: "usdc-circle", priceBasis: "old — €" })],
      [`${headSha}:${coinA}`, JSON.stringify({ id: "usdc-circle", priceBasis: "new — €" })],
      [`${baseSha}:${coinB}`, JSON.stringify({ id: "usdt-tether", windDownSourceUrl: "https://a.example" })],
      [`${headSha}:${coinB}`, JSON.stringify({ id: "usdt-tether", windDownSourceUrl: "https://b.example" })],
      [`${baseSha}:${complianceA}`, JSON.stringify({ mica: { status: "old" }, genius: { status: "same" } })],
      [`${headSha}:${complianceA}`, JSON.stringify({ mica: { status: "new" }, genius: { status: "same" } })],
    ]);
    const batchImpl = (input: string) => {
      const specs = input.trim().split("\n");
      return Buffer.concat(specs.map((spec) =>
        blobs.has(spec) ? blobEntry(blobs.get(spec)!) : Buffer.from(`${spec} missing\n`, "utf8"),
      ));
    };
    const execBatch = vi.fn(batchImpl);
    const result = classifyChangedFiles([coinA, coinB, complianceA], {
      coinJsonDiff: { baseSha, headSha, execBatch },
    });
    expect(execBatch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      v9ResourceRequired: false,
      v9ContagionRequired: false,
      pagesArtifactRequired: true,
      domainTier: "none",
    });

    const coinsOnlyBatch = vi.fn(batchImpl);
    expect(classifyChangedFiles([coinA, coinB], {
      coinJsonDiff: { baseSha, headSha, execBatch: coinsOnlyBatch },
    })).toMatchObject({
      v9ResourceRequired: false,
      v9ContagionRequired: false,
      pagesArtifactRequired: false,
      domainTier: "none",
    });
    expect(coinsOnlyBatch).toHaveBeenCalledTimes(1);

    // Thrown batch spawn or missing blob fails closed without crashing.
    const throwingBatch = vi.fn(() => { throw new Error("cat-file failed"); });
    expect(preloadJsonDiffEvidence([coinA], { baseSha, headSha, execBatch: throwingBatch }).get(coinA)).toBeNull();
    expect(classifyChangedFiles([coinA], { coinJsonDiff: { baseSha, headSha, execBatch: throwingBatch } })).toMatchObject({
      v9ResourceRequired: true,
      pagesArtifactRequired: true,
    });
  });

  it("reads real git commits via git cat-file --batch in a temp repo", () => {
    withTempRepo("cat-file-batch", {}, (cwd) => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.test");
      const rel = "shared/data/stablecoins/coins/usdc-circle.json";
      mkdirSync(join(cwd, dirname(rel)), { recursive: true });
      writeFileSync(join(cwd, rel), JSON.stringify({ id: "usdc-circle", status: "active", priceBasis: "v1 — €" }));
      git("add", ".");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(cwd, rel), JSON.stringify({ id: "usdc-circle", status: "active", priceBasis: "v2 — €" }));
      git("add", ".");
      git("commit", "-qm", "head");
      const head = git("rev-parse", "HEAD");
      const output = execFileSync("git", ["cat-file", "--batch"], {
        cwd,
        input: `${base}:${rel}\n${head}:${rel}\n`,
      });
      const parsed = parseGitCatFileBatchOutput(output, 2);
      expect(parsed).toHaveLength(2);
      expect(JSON.parse(parsed![0]!).priceBasis).toBe("v1 — €");
      expect(JSON.parse(parsed![1]!).priceBasis).toBe("v2 — €");
    });
  });
});

describe("classifyDeployChanges", () => {
  it.each([
    { eventName: "workflow_dispatch" },
    { eventName: "push", baseSha: "0".repeat(40), headSha: "a".repeat(40) },
  ])("runs full deploy without a usable diff on $eventName", options => {
    expect(classifyDeployChanges(options)).toMatchObject({
      deployRequired: true, workerChanged: true, workerDeployRequired: true, pagesChanged: true,
      pagesArtifactRequired: true, pagesCriticalCssFullPass: true, pagesOgRenderCheck: true, pagesDeployRequired: true, docsOnly: false,
    });
  });

  it.each([
    [["src/app/page.tsx", "docs/testing.md"], false, true], [["worker/src/api/health.ts", "docs/testing.md"], true, false],
    [["src/app/page.tsx", "shared/lib/classification.ts"], true, true],
    [["package.json", "package-lock.json", "public/_redirects", "scripts/maintenance/run-pr-static-checks.ts", "scripts/maintenance/smoke-ui.mjs", "shared/lib/public-docs.ts", "src/app/pharosville/page.tsx"], true, true],
    [["docs/testing.md", "docs/process/notes.md"], false, false, false, true], [["src/components/__tests__/header.test.tsx"], false, true, false],
    [["src/components/header.tsx", "src/components/__tests__/header.test.tsx"], false, true], [["src/NOT-AGENTS.md"], false, true],
  ] as const)("routes push %j with or without agent guides", (files, worker, pages, publish: boolean = pages, docsOnly: boolean = false) => {
    expect(classifyChangedFiles([...guides, ...files])).toMatchObject({ workerDeployRequired: worker, pagesDeployRequired: publish });
    expect(classifyDeployChanges({ baseSha: "70ed0512d6a23dccc2e5a4e65ff3ab3f4c0e45e2", eventName: "push", execFile: (_f, a) => a[0] === "ls-tree" ? "" : files.join("\0"), headSha: "25197af364c3c9ada9f9f394e4d65f62e6554f6e" }))
      .toMatchObject({ deployRequired: worker || pages, workerChanged: worker, workerDeployRequired: worker, pagesChanged: pages, pagesArtifactRequired: publish, pagesDeployRequired: publish, docsOnly, changedFiles: [...files].sort() });
  });
  it("routes the editorial-style generator source through full PR checks", () => {
    expect(classifyChangedFiles(["docs/editorial-style.md"])).toMatchObject({ deployRequired: false, docsOnly: false });
  });
  it("passes push refs to git diff as arguments", () => {
    const received: unknown[] = [];
    classifyDeployChanges({ baseSha: "aaa; touch /tmp/should-not-run", eventName: "push", execFile: (cmd, args) => { received.push([cmd, args]); return "src/app/page.tsx\0"; }, headSha: "bbb && echo injected" });
    expect(received).toEqual([["git", ["diff", "--name-only", "--no-renames", "-z", "aaa; touch /tmp/should-not-run...bbb && echo injected"]]]);
  });

  it("skips deploy in classifyDeployChanges when root package.json only edits scripts, failing closed otherwise", () => {
    const baseSha = "a".repeat(40), headSha = "b".repeat(40), mergeBase = "c".repeat(40);
    const makeExec = (basePkg: string, headPkg: string) => (_cmd: string, args: readonly string[]) => {
      if (args[0] === "diff") return "package.json\0";
      if (args[0] === "merge-base") return `${mergeBase}\n`;
      if (args[0] === "show" && args[1] === `${mergeBase}:package.json`) return basePkg;
      if (args[0] === "show" && args[1] === `${headSha}:package.json`) return headPkg;
      return "";
    };
    const scriptsOnly = classifyDeployChanges({
      eventName: "push", baseSha, headSha,
      execFile: makeExec(JSON.stringify({ name: "p", scripts: { a: "1" }, dependencies: { x: "1" } }), JSON.stringify({ name: "p", scripts: { a: "2" }, dependencies: { x: "1" } })),
    });
    expect([scriptsOnly.deployRequired, scriptsOnly.workerDeployRequired, scriptsOnly.pagesDeployRequired, scriptsOnly.pagesCriticalCssFullPass, scriptsOnly.pagesOgRenderCheck]).toEqual([false, false, false, false, false]);

    const depBump = classifyDeployChanges({
      eventName: "push", baseSha, headSha,
      execFile: makeExec(JSON.stringify({ name: "p", scripts: { a: "1" }, dependencies: { x: "1" } }), JSON.stringify({ name: "p", scripts: { a: "1" }, dependencies: { x: "2" } })),
    });
    expect([depBump.deployRequired, depBump.workerDeployRequired, depBump.pagesDeployRequired]).toEqual([true, true, true]);
  });

  describe("DEPLOY_COMPARE_ACTIVE_WORKERS active Worker comparison", () => {
    const baseSha = "1".repeat(40), activeSha = "2".repeat(40), otherSha = "3".repeat(40), headSha = "4".repeat(40);
    const cfEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", CLOUDFLARE_ACCOUNT_ID: "acct-1", CLOUDFLARE_API_TOKEN: "tok-1", DEPLOY_EVENT_NAME: "push", DEPLOY_BASE_SHA: baseSha, DEPLOY_HEAD_SHA: headSha, DEPLOY_COMPARE_ACTIVE_WORKERS: "true" };
    const cfResponse = (deployments: unknown[]) => new Response(JSON.stringify({ success: true, result: { deployments } }), { status: 200 });
    const activeDeploy = (message: string, percentage = 100) => ({ annotations: { "workers/message": message }, versions: [{ version_id: "v1", percentage }] });

    it.each([
      ["split SHAs", [activeDeploy(`GitHub Actions deploy ${activeSha}`), activeDeploy(`GitHub Actions deploy ${otherSha}`)], true],
      ["unparseable message", [activeDeploy("manual deploy"), activeDeploy(`GitHub Actions deploy ${activeSha}`)], true],
      ["non-100% traffic", [activeDeploy(`GitHub Actions deploy ${activeSha}`, 50), activeDeploy(`GitHub Actions deploy ${activeSha}`)], true],
      ["non-ancestor SHA", [activeDeploy(`GitHub Actions deploy ${activeSha}`), activeDeploy(`GitHub Actions deploy ${activeSha}`)], false],
    ] as const)("fails closed to workerDeployRequired=true on %s", async (_label, perScript, isAncestor) => {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => cfResponse([String(input).includes("stablecoin-heavy") ? perScript[1] : perScript[0]]));
      const execFile = vi.fn((_cmd: string, args: readonly string[]) => { if (args[0] === "merge-base") { if (!isAncestor) throw new Error("not ancestor"); return ""; } return "docs/testing.md\0"; });
      expect(await activatedWorkerBase(cfEnv, { fetchImpl, execFile })).toBeUndefined();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {}), logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const result = await runCli(cfEnv, true, { fetchImpl, execFile });
        expect([result.workerDeployRequired, result.deployRequired]).toEqual([true, true]);
        expect(result.reason).toContain("active Worker comparison: Missing push diff base/head");
      } finally { errSpy.mockRestore(); logSpy.mockRestore(); }
    });
    it("fails closed on API error or missing Cloudflare credentials", async () => {
      const failingFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("boom", { status: 500 })), execFile = vi.fn(() => "docs/testing.md\0"), missingCredsFetch = vi.fn<typeof fetch>();
      expect(await activatedWorkerBase(cfEnv, { fetchImpl: failingFetch, execFile })).toBeUndefined();
      expect(await activatedWorkerBase({ ...cfEnv, CLOUDFLARE_API_TOKEN: "" }, { fetchImpl: missingCredsFetch, execFile })).toBeUndefined();
      expect(missingCredsFetch).not.toHaveBeenCalled();
    });
    it("classifies Worker impact from a verified matching ancestor SHA and never fetches when flag is off", async () => {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => cfResponse([activeDeploy(`GitHub Actions deploy ${activeSha}`)]));
      const execFile = vi.fn((_cmd: string, args: readonly string[]) => args[0] === "merge-base" ? "" : args.at(-1) === `${activeSha}...${headSha}` ? "worker/src/api/health.ts\0" : "docs/testing.md\0");
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {}), logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const activeResult = await runCli(cfEnv, true, { fetchImpl, execFile });
        expect([activeResult.workerDeployRequired, activeResult.pagesDeployRequired]).toEqual([true, false]);
        expect(activeResult.reason).toContain("active Worker comparison: Detected 1 changed file(s) in push range");
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        fetchImpl.mockClear();
        expect((await runCli({ ...cfEnv, DEPLOY_COMPARE_ACTIVE_WORKERS: "false" }, true, { fetchImpl, execFile })).workerDeployRequired).toBe(false);
        expect(fetchImpl).not.toHaveBeenCalled();
      } finally { errSpy.mockRestore(); logSpy.mockRestore(); }
    });
  });

  describe("scheduled Pages freshness & Worker parity planning", () => {
    const activeSha = "2".repeat(40), headSha = "4".repeat(40);
    const tuesdayMs = Date.parse("2026-12-29T08:50:00Z"); // UTC Tuesday: today=2026-12-29, yesterday=2026-12-28
    const mondayMs = Date.parse("2026-12-28T08:50:00Z"); // UTC Monday: today=2026-12-28, yesterday=2026-12-27
    const cfResponse = (deployments: unknown[]) => new Response(JSON.stringify({ success: true, result: { deployments } }), { status: 200 });
    const activeDeploy = (sha: string) => ({ annotations: { "workers/message": `GitHub Actions deploy ${sha}` }, versions: [{ version_id: "v1", percentage: 100 }] });
    const freshMarker = (overrides: Record<string, unknown> = {}) => ({
      commit: headSha,
      refreshComplete: true,
      datasetEditionDate: "2026-12-28",
      latestDailyDigestDate: "2026-12-29",
      latestWeeklyDigestDate: "2026-12-28-weekly",
      ...overrides,
    });
    const scheduleEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      CLOUDFLARE_ACCOUNT_ID: "acct-1",
      CLOUDFLARE_API_TOKEN: "tok-1",
      DEPLOY_EVENT_NAME: "schedule",
      DEPLOY_HEAD_SHA: headSha,
    };

    it("checks all live Pages release marker freshness conditions fail-closed across weekdays and Mondays", async () => {
      const okFetch = (body: unknown) => vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
      expect((await checkLivePagesReleaseFreshness({ headSha, fetchImpl: okFetch(freshMarker()), now: () => tuesdayMs })).fresh).toBe(true);
      expect((await checkLivePagesReleaseFreshness({
        headSha,
        fetchImpl: okFetch(freshMarker({ datasetEditionDate: "2026-12-27", latestDailyDigestDate: "2026-12-28", latestWeeklyDigestDate: "2026-12-28-weekly" })),
        now: () => mondayMs,
      })).fresh).toBe(true);

      // Monday requires today's weekly recap; weekday ignores weekly digest.
      expect((await checkLivePagesReleaseFreshness({
        headSha,
        fetchImpl: okFetch(freshMarker({ datasetEditionDate: "2026-12-27", latestDailyDigestDate: "2026-12-28", latestWeeklyDigestDate: "2026-12-21-weekly" })),
        now: () => mondayMs,
      })).fresh).toBe(false);
      expect((await checkLivePagesReleaseFreshness({
        headSha,
        fetchImpl: okFetch(freshMarker({ latestWeeklyDigestDate: null })),
        now: () => tuesdayMs,
      })).fresh).toBe(true);

      for (const badPatch of [
        { commit: activeSha },
        { refreshComplete: false },
        { refreshComplete: "true" },
        { datasetEditionDate: "2026-12-27" },
        { latestDailyDigestDate: "2026-12-28" },
      ]) {
        expect((await checkLivePagesReleaseFreshness({
          headSha,
          fetchImpl: okFetch(freshMarker(badPatch)),
          now: () => tuesdayMs,
        })).fresh, JSON.stringify(badPatch)).toBe(false);
      }

      expect((await checkLivePagesReleaseFreshness({ headSha, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("err", { status: 503 })), now: () => tuesdayMs })).fresh).toBe(false);
      expect((await checkLivePagesReleaseFreshness({ headSha, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("{bad", { status: 200 })), now: () => tuesdayMs })).fresh).toBe(false);
      expect((await checkLivePagesReleaseFreshness({ headSha, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("[]", { status: 200 })), now: () => tuesdayMs })).fresh).toBe(false);
      expect((await checkLivePagesReleaseFreshness({ headSha, fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new Error("timeout")), now: () => tuesdayMs })).fresh).toBe(false);
      expect((await checkLivePagesReleaseFreshness({ headSha: "", fetchImpl: okFetch(freshMarker()), now: () => tuesdayMs })).fresh).toBe(false);
    });

    it("fails closed with workerParityFailed=true when active Workers cannot be verified or lag with Worker changes", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {}), logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const missingCreds = await runCli({ ...scheduleEnv, CLOUDFLARE_API_TOKEN: "" }, true, { now: () => tuesdayMs });
        expect([missingCreds.workerDeployRequired, missingCreds.pagesDeployRequired, missingCreds.workerParityFailed]).toEqual([false, false, true]);
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("::error::"));

        errSpy.mockClear();
        const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => cfResponse([activeDeploy(activeSha)]));
        const execFile = vi.fn((_cmd: string, args: readonly string[]) => args[0] === "merge-base" ? "" : "worker/src/api/health.ts\0");
        const laggingWorker = await runCli(scheduleEnv, true, { fetchImpl, execFile, now: () => tuesdayMs });
        expect([laggingWorker.workerDeployRequired, laggingWorker.pagesDeployRequired, laggingWorker.workerParityFailed]).toEqual([false, false, true]);
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("::error::"));
      } finally { errSpy.mockRestore(); logSpy.mockRestore(); }
    });

    it("allows harmless non-Worker commits on schedule and skips Pages only when live marker is fresh", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {}), logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const makeFetch = (marker: unknown) => vi.fn<typeof fetch>().mockImplementation(async (input) =>
          String(input).includes("__pharos_release.json")
            ? new Response(JSON.stringify(marker), { status: 200 })
            : cfResponse([activeDeploy(activeSha)]));
        const execFile = vi.fn((_cmd: string, args: readonly string[]) => args[0] === "merge-base" ? "" : "docs/testing.md\0src/app/page.tsx\0");

        const skipped = await runCli(scheduleEnv, true, { fetchImpl: makeFetch(freshMarker()), execFile, now: () => tuesdayMs });
        expect([skipped.workerDeployRequired, skipped.pagesDeployRequired, skipped.workerParityFailed]).toEqual([false, false, false]);

        const rebuilt = await runCli(scheduleEnv, true, { fetchImpl: makeFetch(freshMarker({ refreshComplete: false })), execFile, now: () => tuesdayMs });
        expect([rebuilt.workerDeployRequired, rebuilt.pagesDeployRequired, rebuilt.workerParityFailed]).toEqual([false, true, false]);

        const mondayStaleWeekly = await runCli(scheduleEnv, true, {
          fetchImpl: makeFetch(freshMarker({ datasetEditionDate: "2026-12-27", latestDailyDigestDate: "2026-12-28", latestWeeklyDigestDate: "2026-12-21-weekly" })),
          execFile,
          now: () => mondayMs,
        });
        expect([mondayStaleWeekly.workerDeployRequired, mondayStaleWeekly.pagesDeployRequired, mondayStaleWeekly.workerParityFailed]).toEqual([false, true, false]);
      } finally { errSpy.mockRestore(); logSpy.mockRestore(); }
    });

    it("handles all workflow_dispatch surface modes and force_pages_rebuild", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {}), logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const baseDispatch: NodeJS.ProcessEnv = { ...scheduleEnv, DEPLOY_EVENT_NAME: "workflow_dispatch" };
        for (const [surface, worker, pages] of [["both", true, true], ["worker", true, false], ["pages", false, true]] as const) {
          const result = await runCli({ ...baseDispatch, MANUAL_SURFACE: surface }, true);
          expect([result.workerDeployRequired, result.pagesDeployRequired, result.workerParityFailed], surface).toEqual([worker, pages, false]);
        }
        await expect(runCli({ ...baseDispatch, MANUAL_SURFACE: "invalid" }, true)).rejects.toThrow("Unsupported manual surface");

        const makeFetch = (marker: unknown) => vi.fn<typeof fetch>().mockImplementation(async (input) =>
          String(input).includes("__pharos_release.json")
            ? new Response(JSON.stringify(marker), { status: 200 })
            : cfResponse([activeDeploy(activeSha)]));
        const docsOnlyExec = vi.fn((_cmd: string, args: readonly string[]) => args[0] === "merge-base" ? "" : "docs/testing.md\0");
        const workerExec = vi.fn((_cmd: string, args: readonly string[]) => args[0] === "merge-base" ? "" : "worker/src/api/health.ts\0");

        // surface=auto: fresh Pages + current Workers -> skip both; force_pages_rebuild=true -> rebuild Pages only.
        const autoFresh = await runCli({ ...baseDispatch, MANUAL_SURFACE: "auto", FORCE_PAGES_REBUILD: "false" }, true, {
          fetchImpl: makeFetch(freshMarker()), execFile: docsOnlyExec, now: () => tuesdayMs,
        });
        expect([autoFresh.workerDeployRequired, autoFresh.pagesDeployRequired, autoFresh.workerParityFailed]).toEqual([false, false, false]);

        const autoForced = await runCli({ ...baseDispatch, MANUAL_SURFACE: "auto", FORCE_PAGES_REBUILD: "true" }, true, {
          fetchImpl: makeFetch(freshMarker()), execFile: docsOnlyExec, now: () => tuesdayMs,
        });
        expect([autoForced.workerDeployRequired, autoForced.pagesDeployRequired, autoForced.workerParityFailed]).toEqual([false, true, false]);

        // surface=auto: stale Pages + current Workers -> Pages only.
        const autoStalePages = await runCli({ ...baseDispatch, MANUAL_SURFACE: "auto" }, true, {
          fetchImpl: makeFetch(freshMarker({ latestDailyDigestDate: "2026-12-28" })), execFile: docsOnlyExec, now: () => tuesdayMs,
        });
        expect([autoStalePages.workerDeployRequired, autoStalePages.pagesDeployRequired, autoStalePages.workerParityFailed]).toEqual([false, true, false]);

        // surface=auto: lagging Workers -> deploys both Worker and Pages.
        const autoLaggingWorker = await runCli({ ...baseDispatch, MANUAL_SURFACE: "auto" }, true, {
          fetchImpl: makeFetch(freshMarker()), execFile: workerExec, now: () => tuesdayMs,
        });
        expect([autoLaggingWorker.workerDeployRequired, autoLaggingWorker.pagesDeployRequired, autoLaggingWorker.workerParityFailed]).toEqual([true, true, false]);
      } finally { errSpy.mockRestore(); logSpy.mockRestore(); }
    });
  });

  it("tracks curated-annotations sources/generator and resolves docs-only classification without generated files", () => {
    const coinEdit = classifyChangedFiles(["shared/data/annotations/coins/usdt-tether.json"]);
    expect(coinEdit.pagesArtifactRequired).toBe(true);
    expect(coinEdit.workerDeployRequired).toBe(true);

    const generatorEdit = classifyChangedFiles(["scripts/maintenance/generate-curated-annotations.ts"]);
    expect(generatorEdit.workerDeployRequired).toBe(true);
    expect(generatorEdit.pagesDeployRequired).toBe(true);

    // Simulate a clean checkout where node_modules exists but gitignored bootstrap outputs do not.
    const untrackedBootstrapOutputs = (GENERATED_ARTIFACT_REGISTRY as ReadonlyArray<{
      bootstrap?: boolean;
      ciDriftCheck?: boolean;
      outputPaths?: readonly string[];
    }>)
      .filter((artifact) => artifact.bootstrap === true && artifact.ciDriftCheck === false)
      .flatMap((artifact) => artifact.outputPaths ?? []);
    const isUntrackedBootstrapOutput = (target: string) => {
      const normalized = target.replaceAll("\\", "/");
      return untrackedBootstrapOutputs.some((rel) => normalized.endsWith(`/${rel}`) || normalized.includes(`/${rel}/`));
    };
    const unbootstrappedFs = {
      existsSync: (target: string) => !isUntrackedBootstrapOutput(target) && existsSync(target),
      readFileSync,
      readdirSync: ((p: Parameters<typeof readdirSync>[0], o?: Parameters<typeof readdirSync>[1]) =>
        (readdirSync(p, o as never) as Array<string | { name: string }>).filter((entry) =>
          !isUntrackedBootstrapOutput(`${String(p)}/${typeof entry === "string" ? entry : entry.name}`),
        )) as typeof readdirSync,
      realpathSync,
      statSync,
    };
    expect(hasPagesArtifactImpact(["docs/testing.md"], { fs: unbootstrappedFs })).toBe(false);
    expect(hasV9ResourceImpact(["docs/testing.md"], undefined, { fs: unbootstrappedFs })).toBe(false);
  });
});
