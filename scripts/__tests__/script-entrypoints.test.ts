import { expect, it, vi } from "vitest";
import { collectScriptEntrypointErrors } from "../ci/check-script-entrypoints";
import { runPostbuild } from "../maintenance/run-postbuild";
import { withTempRepo } from "./helpers/test-state";

it("scans both skill roots and Worker tools without counting catalog manifests or allowlists as callers", () => {
  const path = "scripts/maintenance/orphan.ts";
  const allowlistOnly = "scripts/maintenance/allowlist-only.ts";
  const restrictionOnly = "scripts/maintenance/restriction-only.ts";
  const backfillOrphan = "worker/scripts/backfills/orphan-backfill.ts";
  const missing = "worker/scripts/missing.ts";
  withTempRepo("entrypoints", {
    [path]: "",
    [allowlistOnly]: "",
    [restrictionOnly]: "",
    [backfillOrphan]: "export function unusedBackfill() {}\n",
    "scripts/lib/script-catalog-manifest.mjs": JSON.stringify([path]),
    "scripts/lib/static-guard-manifest.mts": JSON.stringify([path]),
    "scripts/lib/unused-code-allowlist.mts": JSON.stringify([allowlistOnly]),
    "scripts/lib/eslint-rules/restrictions.mjs": JSON.stringify([restrictionOnly]),
    "package.json": JSON.stringify({ scripts: { run: "tsx " + missing } }),
    ...Object.fromEntries([".codex/skills", ".agents/skills", "worker/scripts"].map(root =>
      [root + "/example.md", "node --import tsx " + missing])),
  }, root => {
    const { errors } = collectScriptEntrypointErrors({ root });
    expect(errors.filter(error => error.includes("stale script"))).toHaveLength(4);
    expect(errors.join("\n")).toMatch(/bare tsx[\s\S]*unreferenced/);
    expect(errors).toEqual(expect.arrayContaining([
      `${path}: unreferenced script — wire it into package.json/CI or delete it`,
      `${allowlistOnly}: unreferenced script — wire it into package.json/CI or delete it`,
      `${restrictionOnly}: unreferenced script — wire it into package.json/CI or delete it`,
      `${backfillOrphan}: unreferenced script — wire it into package.json/CI or delete it`,
    ]));
  });
});

it("validates typed MANUAL_OPERATOR_SCRIPTS entries for disk presence, docs and reviewBy dates", () => {
  const script = "scripts/maintenance/manual-tool.ts";
  withTempRepo("manual-entrypoints", {
    [script]: "export {};\n",
    "docs/guide.md": `Run \`${script}\`.\n`,
    "package.json": "{}\n",
  }, root => {
    expect(collectScriptEntrypointErrors({
      root,
      manualOperatorScripts: { [script]: { reviewBy: "2027-03-01", reason: "Bounded migration helper." } },
    }).errors).toEqual([]);
    expect(collectScriptEntrypointErrors({
      root,
      manualOperatorScripts: { [script]: { reviewBy: "soon", reason: "" } },
    }).errors).toEqual([
      `${script}: MANUAL_OPERATOR_SCRIPTS reviewBy must be YYYY-MM-DD with a non-empty reason`,
    ]);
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
