import { expect, it, vi } from "vitest";
import { collectScriptEntrypointErrors } from "../ci/check-script-entrypoints";
import { runPostbuild } from "../maintenance/run-postbuild";
import { withTempRepo } from "./helpers/test-state";

it("scans both skill roots and Worker tools without counting catalog manifests as callers", () => {
  const path = "scripts/maintenance/orphan.ts";
  const missing = "worker/scripts/missing.ts";
  withTempRepo("entrypoints", {
    [path]: "", "scripts/lib/script-catalog-manifest.mjs": JSON.stringify([path]),
    "package.json": JSON.stringify({ scripts: { run: "tsx " + missing } }),
    ...Object.fromEntries([".codex/skills", ".agents/skills", "worker/scripts"].map(root =>
      [root + "/example.md", "node --import tsx " + missing])),
  }, root => {
    const { errors } = collectScriptEntrypointErrors({ root });
    expect(errors.filter(error => error.includes("stale script"))).toHaveLength(4);
    expect(errors.join("\n")).toMatch(/bare tsx[\s\S]*unreferenced/);
  });
});

it("postbuild cancels a sibling on failure and only marks successful exports", async () => {
  const ok = vi.fn(() => 0);
  await runPostbuild(["--dry-run"], ok);
  expect(ok).not.toHaveBeenCalled();
  expect(await runPostbuild([], ok)).toBe(0);
  expect(ok).toHaveBeenCalledTimes(3);
  const calls: string[] = [];
  expect(await runPostbuild([], ({ cmd }, _, options) => {
    calls.push(cmd);
    if (cmd.includes("critical-css")) return 7;
    return new Promise(resolve => options?.signal?.addEventListener("abort", () => resolve({ status: 130, aborted: true })));
  })).toBe(7);
  expect(calls).toHaveLength(2);
});
