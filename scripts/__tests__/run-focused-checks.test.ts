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
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/util.ts"), "export const answer = 42;\n");
      writeFileSync(join(dir, "src/util.test.ts"), 'import { answer } from "./util";\nexport const ok = answer;\n');

      clearInMemoryPrImportGraphCache();
      // CI=true must never write .cache/pr-import-graph.json
      const ciGraph = loadPrImportGraph({ cwd: dir, env: { CI: "true" } });
      expect(ciGraph.testFiles).toContain("src/util.test.ts");
      expect(existsSync(join(dir, ".cache/pr-import-graph.json"))).toBe(false);

      // Non-CI writes and reuses .cache/pr-import-graph.json
      clearInMemoryPrImportGraphCache();
      const coldGraph = loadPrImportGraph({ cwd: dir, env: {} });
      expect(coldGraph.testFiles).toContain("src/util.test.ts");
      expect(existsSync(join(dir, ".cache/pr-import-graph.json"))).toBe(true);

      // Warm reload from disk after clearing in-memory cache
      clearInMemoryPrImportGraphCache();
      const warmGraph = loadPrImportGraph({ cwd: dir, env: {} });
      expect(warmGraph.testFiles).toEqual(coldGraph.testFiles);
      expect(warmGraph.dependencies.get("src/util.test.ts")).toEqual(["src/util.ts"]);

      // Editing a tracked file invalidates the disk cache automatically
      writeFileSync(join(dir, "src/other.ts"), "export const x = 1;\n");
      writeFileSync(
        join(dir, "src/util.test.ts"),
        'import { answer } from "./util";\nimport { x } from "./other";\nexport const ok = answer + x;\n',
      );
      clearInMemoryPrImportGraphCache();
      const refreshed = loadPrImportGraph({ cwd: dir, env: {} });
      expect([...(refreshed.dependencies.get("src/util.test.ts") ?? [])].sort()).toEqual(["src/other.ts", "src/util.ts"]);
    } finally {
      clearInMemoryPrImportGraphCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
