import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scriptCatalogManifest } from "../lib/script-catalog-manifest.mjs";
import { STATIC_GUARD_MANIFEST, STRUCTURAL_GUARDS } from "../lib/static-guard-manifest.mts";
import { buildPrStaticCheckPlan, selectPrStructuralChecks, STRUCTURAL_CHECKS } from "../maintenance/run-pr-static-checks.ts";

const scripts: Record<string, string> = JSON.parse(readFileSync("package.json", "utf8")).scripts;
const catalog = scriptCatalogManifest();

// Independent pre-refactor inventory. The structural order is pinned separately
// by adaptive-pr-checks, including the three D1 rules and nightly failure paths.
const existing = {
  compile: "lint lint:changed typecheck typecheck:worker typecheck:tests:root typecheck:tests:worker typecheck:guards typecheck:contracts",
  "typed-lint": "lint:typed lint:typed:changed",
  guards: `git:diff-check git:ignored-tracked check:env-contract check:critical-coverage-completeness
    audit:deps check:dependency-audit check:html-fixture-metadata check:sensitive-page-copy check:homepage-health-copy
    audit:coverage check:verified-doc-links check:doc-sync doc-ownership-invariants check:site-csp-sync
    check:stablecoin-data check:generated-artifacts check:cron-connections check:migrations check:sql-safety
    check:worker-config check:worker-package check:frozen-invariants check:failure-scenarios ${STRUCTURAL_CHECKS.join(" ")}`,
};

describe("static guard manifest", () => {
  it("keeps unique identities, real entrypoints, positive weights and the PR lane inventory", () => {
    for (const key of ["id", "scriptName"] as const) {
      expect(new Set(STATIC_GUARD_MANIFEST.map((guard) => guard[key])).size).toBe(STATIC_GUARD_MANIFEST.length);
    }
    const direct = new Set(["git:diff-check", "git:ignored-tracked", "typecheck:contracts", "doc-ownership-invariants"]);
    for (const { entry, scriptName, weight, tiers } of STATIC_GUARD_MANIFEST) {
      expect(existsSync(entry), entry).toBe(true);
      expect(weight).toBeGreaterThan(0);
      expect(tiers.length).toBeGreaterThan(0);
      if (direct.has(scriptName)) continue;
      expect(scripts[scriptName], scriptName).toBeTruthy();
      if (entry.startsWith("scripts/")) expect(scripts[scriptName], scriptName).toContain(entry);
      expect(catalog[scriptName], scriptName).toBeDefined();
    }
    for (const [group, inventory] of Object.entries(existing)) {
      const names = STATIC_GUARD_MANIFEST.filter((guard) => guard.group === group && guard.tiers.includes("pr"));
      expect(names.map(({ scriptName }) => scriptName)).toEqual(expect.arrayContaining(inventory.split(/\s+/)));
    }
  });

  it("keeps all structural guards selectable on their own entry and in the offline nightly catalog", () => {
    for (const guard of STRUCTURAL_GUARDS) {
      expect(selectPrStructuralChecks([guard.entry]).map(({ name }) => name)).toContain(guard.scriptName);
      expect(STRUCTURAL_CHECKS).toContain(guard.scriptName);
      expect(catalog[guard.scriptName]).toMatchObject({ effect: "read-only", network: "none", defaultMode: "check" });
    }
    const nightly = STATIC_GUARD_MANIFEST.filter((guard) => guard.tiers.includes("nightly") && guard.phase !== "structural");
    expect(nightly.map(({ scriptName }) => scriptName).sort()).toEqual([
      "lint", "typecheck", "typecheck:worker", "lint:typed", "typecheck:tests:root", "typecheck:tests:worker",
      "check:structural", "check:unused-code", "check:sensitive-page-copy", "check:cron-connections", "check:sql-safety", "check:worker-config",
    ].sort());
  });

  // Snapshots of e33ff869b3 selectors. New import edges may add guards.
  it.each([
    ["worker/src/api/depeg.ts", "provider-resilience fetch-body-timeouts runtime-reachability architecture-boundaries review-registry-wiring d1-write-fencing"],
    ["functions/api/admin.ts", "provider-resilience fetch-body-timeouts runtime-reachability architecture-boundaries d1-write-fencing"],
    ["src/app/page.tsx", "runtime-reachability architecture-boundaries"],
    ["shared/data/stablecoins/coins/foo.json", "runtime-reachability architecture-boundaries dependency-review-gaps editorial-content safety-score-v9-data entity-registry review-registry-wiring"],
    ["worker/wrangler.toml", "runtime-reachability"],
    ["scripts/lib/ts-ast.mts", "provider-resilience fetch-body-timeouts runtime-reachability architecture-boundaries script-entrypoints editorial-content"],
    ["scripts/lib/source-files.mts", "provider-resilience fetch-body-timeouts runtime-reachability architecture-boundaries script-entrypoints editorial-content agent-guides safety-score-v9-data entity-registry d1-write-fencing"],
    [".github/workflows/ci.yml", "script-entrypoints"],
    [".codex/skills/x/SKILL.md", "script-entrypoints agent-skills"],
    ["scripts/fixtures/selector-editorial-examples.md", "editorial-content"],
    ["package.json", "runtime-reachability architecture-boundaries script-entrypoints agent-skills"],
    [".ci/static-guard-baselines.json", "d1-write-fencing"],
    ["scripts/lib/safety-score-v9-any.ts", "script-entrypoints safety-score-v9-data"],
    ["shared/types/loan-collateral-exposure.ts", "runtime-reachability architecture-boundaries entity-registry review-registry-wiring"],
    ["shared/lib/chains/l2beat-audit.ts", "provider-resilience fetch-body-timeouts runtime-reachability architecture-boundaries dependency-review-gaps review-registry-wiring d1-write-fencing"],
  ])("retains the previous checks for %s", (file, expected) => {
    const selected = selectPrStructuralChecks([file]).map(({ name }) => name);
    expect(selected).toEqual(expect.arrayContaining(expected.split(" ").map((id) => `check:${id}`)));
  });

  it("adds imported helpers and keeps the SQL modules in the guards lane", () => {
    expect(selectPrStructuralChecks(["scripts/lib/coverage-audit-cli.ts"])).toContainEqual({ name: "check:dependency-review-gaps" });
    for (const file of ["scripts/lib/sql-safety/scan.ts", "scripts/lib/sql-safety/d1-query-cost.ts"]) {
      expect(buildPrStaticCheckPlan([file], { group: "guards" }).commands).toContainEqual({ name: "check:sql-safety" });
    }
  });
});
