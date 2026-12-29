import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildFocusedCheckPlan,
  clearInMemoryPrImportGraphCache,
  loadPrImportGraph,
} from "../maintenance/run-focused-checks.ts";

describe("run-focused-checks routing & structural guard parity", () => {
  it("uses single-pass family classification with guide isolation", () => {
    const plan = buildFocusedCheckPlan(["worker/AGENTS.md"]);
    expect(plan.classification.mappings.map((m) => m.id)).toEqual(["agent-guides"]);
    expect(plan.fallbackOnlyPaths).toBe(0);
    expect(plan.checks.map((c) => c.command)).toContain("npm run check:agent-guides");
  });

  it("skips false root typecheck on JSON-only coin edits while including PR structural guards", () => {
    const plan = buildFocusedCheckPlan(["shared/data/stablecoins/coins/usdc-circle.json"]);
    const commands = plan.checks.map((c) => c.command);
    expect(commands).not.toContain("npm run typecheck");
    expect(commands).toContain("npm run check:safety-score-v9-data");
    expect(commands).toContain("npm run check:entity-registry");
    expect(commands).toContain("npm run check:dependency-review-gaps");
    expect(commands).toContain("npm run check:editorial-content");
    expect(commands).toContain("npm run check:review-registry-wiring");
  });

  it("caches PR import graph on disk locally and strictly disables disk caching when CI=true", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-graph-cache-"));
    try {
      mkdirSync(join(dir, "src/test"), { recursive: true });
      mkdirSync(join(dir, "scripts/test"), { recursive: true });
      mkdirSync(join(dir, "worker/src/test-helpers"), { recursive: true });
      writeFileSync(join(dir, "vitest.config.ts"), "export default {};\n");
      writeFileSync(join(dir, "src/test/setup.ts"), "export {};\n");
      writeFileSync(join(dir, "scripts/test/ensure-fresh-stablecoin-artifacts.ts"), "export default () => {};\n");
      writeFileSync(join(dir, "scripts/test/prepare-latest-schema-sqlite-template.ts"), "export default () => {};\n");
      writeFileSync(join(dir, "worker/src/test-helpers/setup-shared-isolation.ts"), "export {};\n");
      writeFileSync(join(dir, "src/util.ts"), "export const answer = 42;\n");
      writeFileSync(join(dir, "src/util.test.ts"), 'import { answer } from "./util";\nexport const ok = answer;\n');

      clearInMemoryPrImportGraphCache();
      // CI=true must never write .cache/pr-import-graph.json, while still reusing
      // its own validated in-process graph on an unchanged checkout.
      const ciGraph = loadPrImportGraph({ cwd: dir, env: { CI: "true" } });
      expect(ciGraph.testFiles).toContain("src/util.test.ts");
      expect(existsSync(join(dir, ".cache/pr-import-graph.json"))).toBe(false);
      expect(loadPrImportGraph({ cwd: dir, env: { CI: "true" } })).toBe(ciGraph);
      expect(existsSync(join(dir, ".cache/pr-import-graph.json"))).toBe(false);

      // Non-CI writes and reuses .cache/pr-import-graph.json
      clearInMemoryPrImportGraphCache();
      const coldGraph = loadPrImportGraph({ cwd: dir, env: {} });
      expect(coldGraph.testFiles).toContain("src/util.test.ts");
      expect(existsSync(join(dir, ".cache/pr-import-graph.json"))).toBe(true);

      // Warm reload from disk after clearing in-memory cache; CI=true must not reuse a disk-loaded entry.
      clearInMemoryPrImportGraphCache();
      const warmGraph = loadPrImportGraph({ cwd: dir, env: {} });
      expect(warmGraph.testFiles).toEqual(coldGraph.testFiles);
      expect(warmGraph.dependencies.get("src/util.test.ts")).toEqual(["src/util.ts"]);
      expect(loadPrImportGraph({ cwd: dir, env: { CI: "true" } })).not.toBe(warmGraph);

      // Editing a tracked file invalidates the disk cache automatically
      writeFileSync(join(dir, "src/other.ts"), "export const x = 1;\n");
      writeFileSync(
        join(dir, "src/util.test.ts"),
        'import { answer } from "./util";\nimport { x } from "./other";\nexport const ok = answer + x;\n',
      );
      clearInMemoryPrImportGraphCache();
      const refreshed = loadPrImportGraph({ cwd: dir, env: {} });
      expect([...(refreshed.dependencies.get("src/util.test.ts") ?? [])].sort()).toEqual(["src/other.ts", "src/util.ts"]);

      // Adding a brand-new test inside an intermediate directory, a "coverage" subdir, or a previously absent scan root invalidates both caches
      mkdirSync(join(dir, "worker/src/types"), { recursive: true });
      mkdirSync(join(dir, "src/lib/coverage"), { recursive: true });
      const beforeNew = loadPrImportGraph({ cwd: dir, env: {} });
      expect(beforeNew.testFiles).not.toContain("worker/src/types/compat.test.ts");
      writeFileSync(join(dir, "worker/src/types/compat.test.ts"), "export const compat = true;\n");
      const afterInMemory = loadPrImportGraph({ cwd: dir, env: {} });
      expect(afterInMemory.testFiles).toContain("worker/src/types/compat.test.ts");

      writeFileSync(join(dir, "src/lib/coverage/cov.test.ts"), "export const cov = true;\n");
      expect(loadPrImportGraph({ cwd: dir, env: {} }).testFiles).toContain("src/lib/coverage/cov.test.ts");

      mkdirSync(join(dir, "functions"), { recursive: true });
      writeFileSync(join(dir, "functions/edge.test.ts"), "export const edge = true;\n");
      clearInMemoryPrImportGraphCache();
      expect(loadPrImportGraph({ cwd: dir, env: {} }).testFiles).toContain("functions/edge.test.ts");
    } finally {
      clearInMemoryPrImportGraphCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
