import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { PATH_FAMILIES } from "../lib/doc-ownership-registry.mts";
import { selectChangedGeneratedArtifactIds } from "../ci/select-generated-artifacts.mts";
import { selectTypedLintWithImporters } from "../ci/run-changed-eslint.ts";
import { collectStagedFiles } from "../lib/changed-files.mts";
import { GIT_IGNORED_TRACKED_COMMAND, selectInlineDocCommands } from "../lib/pr-lanes.mts";
import { ALWAYS_RUN_TEST_FILES, parseVitestFileList, selectPrTestFiles } from "../lib/pr-test-selection.mts";
import {
  buildPrStaticCheckPlan, createPrStaticLeafCommand, partitionPrStaticCheckPlan,
  prStaticLeafArgs, resolvePrStaticMaxParallel, runPrStaticChecks, STRUCTURAL_CHECKS,
} from "../maintenance/run-pr-static-checks.ts";
import { selectCheckableArtifactIds, selectGeneratedArtifacts } from "../lib/automation-registry.mjs";
import { withTempRepo } from "./helpers/test-state";
import { classifyChangedFiles } from "../ci/classify-deploy-changes.ts";
import { buildPrCheckPlan, createLaneCommand } from "../maintenance/run-pr-checks.ts";

const names = (cmds: readonly { name: string }[]) => cmds.map((c) => c.name);
const staticNames = (files: readonly string[], opts?: Parameters<typeof buildPrStaticCheckPlan>[1]) => names(buildPrStaticCheckPlan(files, opts).commands);

describe("PR dataset integrity selection", () => {
  it.each(["public/_redirects", "scripts/maintenance/generate-runbook-index.ts", "docs/testing.md"])("selects dataset integrity for %s", (file) => {
    for (const group of [undefined, "guards", "compile"] as const) {
      const cmd = buildPrStaticCheckPlan([file], { group }).commands.find(({ name }) => name === "check:generated-artifacts");
      expect(cmd?.args?.includes("--integrity-only") ?? false).toBe(group !== "compile" && file === "public/_redirects");
    }
  });
});

describe("adaptive PR checks", () => {
  it.each(["schema.d.json.ts", "schema.d.mts", "schema.d.cts"])("widens compile selection for %s", (file) => {
    expect(staticNames([file], { group: "compile" })).toEqual(expect.arrayContaining(["typecheck", "typecheck:tests:root"]));
  });

  it("reports elapsed milliseconds for successful and failed static leaves", async () => {
    const output: string[] = [];
    const writer = { write: (chunk: string) => output.push(chunk) };
    await runPrStaticChecks({
      argv: ["--group=guards"], changedFiles: [], env: { NODE_ENV: "test" }, stdout: writer, stderr: writer,
      runCommandImpl: (command) => command.scriptName === "check:env-contract" ? 1 : 0,
    });
    expect(output.join("")).toMatch(/failed: npm run check:env-contract \(\d+ ms\)/);
    expect(output.join("")).toMatch(/passed: npm run check:critical-coverage-completeness \(\d+ ms\)/);
  });

  it("routes fixtures, homepage copy, doc sync owners, and Vitest test selection", () => {
    for (const file of ["src/lib/mint-burn-contracts-data", "src/lib/mint-burn-canonical-chain", "scripts/lib/mint-burn-bridge-coverage"])
      expect(staticNames([`worker/${file}.ts`])).toContain("check:stablecoin-data");
    expect(selectPrTestFiles([], [], ["worker/src/lib/__tests__/fixtures/sfrxusd-balances-20261212.json.br"]))
      .toContain("worker/src/lib/__tests__/safety-score-v9-economic-supply-observer.test.ts");
    expect(staticNames(["worker/src/cron/reserve-adapters/__tests__/fixtures/circle-usdc.html.gz"])).toContain("check:html-fixture-metadata");
    for (const f of ["src/app/page.tsx", "src/components/homepage/home-alt-hero.tsx", "src/components/home-alt-mini-cards/peg-health-card.tsx"])
      expect(staticNames([f]), f).toContain("check:homepage-health-copy");
    for (const f of ["src/components/stablecoin-directory/stablecoin-table.tsx", "src/components/homepage/home-section-error-boundary.tsx"])
      expect(staticNames([f]), f).not.toContain("check:homepage-health-copy");

    const origLen = PATH_FAMILIES.length;
    PATH_FAMILIES.push({ id: "custom-owner", label: "Custom owner", risk: "low", sourceGlobs: ["reading-owner.fixture"], tier: "specific", checks: [] });
    try {
      expect(staticNames(["reading-owner.fixture"])).toContain("check:doc-sync");
    } finally { PATH_FAMILIES.splice(origLen); }
    expect(staticNames([".ci/adr3-methodology-ledger.json"])).toContain("check:doc-sync");
    expect(selectPrTestFiles([], ALWAYS_RUN_TEST_FILES, [".ci/adr3-methodology-ledger.json"])).toContain("scripts/__tests__/doc-sync.test.ts");

    const listed = parseVitestFileList("[node] src/a.test.ts\n[worker] worker/a.spec.ts\n");
    expect(selectPrTestFiles(listed, ["src/critical.test.ts"], [], new Map(), () => true)).toEqual(["src/a.test.ts", "src/critical.test.ts", "worker/a.spec.ts"]);
    expect(selectPrTestFiles(["src/components/unrelated-source.test.ts"], undefined, [], undefined, () => true))
      .toEqual(expect.arrayContaining(["src/lib/__tests__/reserve-coinid-validation.test.ts", "scripts/ci/check-architecture-boundaries.test.ts", "src/components/unrelated-source.test.ts"]));
    expect(ALWAYS_RUN_TEST_FILES).toHaveLength(10);
    expect(new Set(ALWAYS_RUN_TEST_FILES).size).toBe(ALWAYS_RUN_TEST_FILES.length);
    for (const s of ["worker/package.json", "package-lock.json", "worker/src/api/og.tsx"])
      expect(selectPrTestFiles([], undefined, [s])).toEqual(expect.arrayContaining(["scripts/__tests__/og-worker-runtime.test.ts", "src/lib/__tests__/reserve-coinid-validation.test.ts", "scripts/ci/check-architecture-boundaries.test.ts"]));
    const mandatory = "src/mandatory.test.ts";
    expect(() => selectPrTestFiles([], [mandatory], [], new Map(), () => false)).toThrow(mandatory);
    expect(selectPrTestFiles(["src/deleted.test.ts"], [mandatory], [], new Map(), (p) => p.endsWith(mandatory))).toEqual([mandatory]);
    expect(() => selectPrTestFiles([], [], [], new Map(), () => true)).toThrow(/Empty/);
    expect(selectPrTestFiles([], ALWAYS_RUN_TEST_FILES, ["worker/src/lib/auth.ts"])).toContain("worker/src/lib/__tests__/auth.test.ts");
    expect(selectPrTestFiles([], [], ["worker/src/lib/mint-burn-conservation-reviewed/arbitrum__pyusd-paypal__0x46850ad61c2b7d64d08c9c754f45254596696984.json"], new Map())).toEqual(expect.arrayContaining([
      "worker/scripts/__tests__/audit-mint-burn-conservation-admission.test.ts",
      "worker/src/cron/__tests__/mint-burn-coverage-repair.test.ts",
      "worker/src/lib/__tests__/mint-burn-conservation.test.ts",
      "worker/src/lib/__tests__/mint-burn-parse.test.ts",
      "worker/src/lib/__tests__/mint-burn-scoring.test.ts",
    ]));
  });

  it("selects generated artifacts, staged deletions, bootstrap exclusions, and dependency audits", () => {
    const reg = [{ id: "catalog", sourcePaths: ["data/**"] }, { id: "index", sourcePaths: ["scripts/index.ts"], dependsOn: ["catalog"] }, { id: "other", sourcePaths: ["other/**"] }] as never;
    expect(selectChangedGeneratedArtifactIds(["data/coin.json"], reg)).toEqual(["catalog", "index"]);
    expect(selectChangedGeneratedArtifactIds(["generated/catalog.json"], [{ id: "catalog", sourcePaths: ["data/**"], outputPaths: ["generated/*.json"] }, { id: "index", sourcePaths: ["scripts/index.ts"], dependsOn: ["catalog"] }])).toEqual(["catalog", "index"]);
    expect(selectChangedGeneratedArtifactIds(["shared/data/stablecoins/coins.client.detail/usdc-circle.json"])).toContain("stablecoin-client-registry");

    const execFile = vi.fn((_f: string, args: readonly string[]) => args.includes("--cached") ? "shared/lib/safety-score-v9/formula.ts\0" : "");
    expect(selectChangedGeneratedArtifactIds(collectStagedFiles({ cwd: "/repo", execFile: execFile as never }))).toContain("safety-score-v9-evaluation-build");
    expect(execFile).toHaveBeenCalledWith("git", ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=ACMRD", "-z"], { cwd: "/repo", encoding: "utf8" });

    const files = ["scripts/maintenance/generate-postman-collection.ts", "shared/data/stablecoins/coins/usdc-circle.json"];
    const changed = selectChangedGeneratedArtifactIds(files), automatic = selectCheckableArtifactIds(changed);
    expect(changed).toEqual(expect.arrayContaining(["postman", "stablecoin-catalog"]));
    expect(automatic).not.toContain("postman"); expect(automatic).not.toContain("stablecoin-catalog");
    expect(buildPrStaticCheckPlan(files).commands.find((c) => c.name === "check:generated-artifacts")?.args)
      .toEqual(automatic.length ? [`--only=${automatic.join(",")}`, ...(automatic.includes("public-datasets") ? ["--integrity-only"] : [])] : undefined);

    for (const p of ["package.json", "package-lock.json", ".npmrc", "scripts/ci/verify-dependency-audit.ts", "scripts/ci/dependency-audit-exceptions.json"]) {
      expect(staticNames([p])).toContain("check:dependency-audit");
      expect(staticNames([p], { group: "guards" })).toContain("check:dependency-audit");
      expect(staticNames([p], { group: "compile" })).not.toContain("check:dependency-audit");
    }
    expect(staticNames(["package.json"], { group: "guards" })).toEqual(expect.arrayContaining(["audit:deps", "check:dependency-audit"]));
  });

  it.each([
    [], ["docs/testing.md"], ["docs/editorial-style.md"], ["package.json", "package-lock.json"],
    ["src/app/page.tsx", "shared/lib/classification.ts"], ["worker/src/lib/safety-score-v9/extension.ts"],
    ["worker/src/cron/__tests__/x.test.ts"], ["worker/src/cron/x.ts", "worker/src/cron/__tests__/x.test.ts"],
    ["scripts/ci/check-provider-resilience.ts"],
  ].map((changedFiles) => ({ changedFiles })))("partitions static plan for $changedFiles into disjoint compile, typed-lint, and guards groups", ({ changedFiles }) => {
    const full = buildPrStaticCheckPlan(changedFiles);
    const compile = buildPrStaticCheckPlan(changedFiles, { group: "compile" });
    const typedLint = buildPrStaticCheckPlan(changedFiles, { group: "typed-lint" });
    const guards = buildPrStaticCheckPlan(changedFiles, { group: "guards" });
    const combined = [...compile.commands, ...typedLint.commands, ...guards.commands];
    expect(combined.sort((a, b) => a.name.localeCompare(b.name))).toEqual([...full.commands].sort((a, b) => a.name.localeCompare(b.name)));
    expect(new Set(combined.map((c) => c.name)).size).toBe(combined.length);
    expect([compile.classification, typedLint.classification, guards.classification]).toEqual([full.classification, full.classification, full.classification]);
  });

  it("groups compilers, typed-lint, and schedules guards in LPT order", () => {
    const cf = ["worker/src/lib/safety-score-v9/extension.ts", "src/lib/classification.ts", "shared/data/editorial-policy.json"];
    const compile = buildPrStaticCheckPlan(cf, { group: "compile" }), part = partitionPrStaticCheckPlan(compile.commands);
    const typedLint = buildPrStaticCheckPlan(cf, { group: "typed-lint" });
    expect([names(compile.commands), names(part.parallel), names(part.sequential), names(typedLint.commands)]).toEqual([
      ["lint:changed", "typecheck", "typecheck:tests:root", "typecheck:tests:worker", "typecheck:worker"],
      ["typecheck", "typecheck:tests:root", "typecheck:tests:worker", "typecheck:worker"], ["lint:changed"], ["lint:typed:changed"],
    ]);
    const fullTyped = buildPrStaticCheckPlan(["package-lock.json", "worker/src/cron/x.ts"], { group: "typed-lint" });
    expect(names(fullTyped.commands)).toEqual(["lint:typed"]);
    expect([4, 3, 2, 1].map((c) => resolvePrStaticMaxParallel(part.parallel, c, "compile"))).toEqual([1, 1, 1, 1]);
    expect([
      resolvePrStaticMaxParallel([...part.parallel, { name: "lint:typed" }], 3, "compile"),
      resolvePrStaticMaxParallel(part.parallel, 3),
      names(partitionPrStaticCheckPlan(buildPrStaticCheckPlan(["eslint.config.mjs", "worker/src/cron/x.ts"], { group: "compile" }).commands).sequential),
    ]).toEqual([1, 3, ["lint"]]);

    const guards = buildPrStaticCheckPlan(cf, { group: "guards" }), gPart = partitionPrStaticCheckPlan(guards.commands);
    expect(names(guards.commands)).toEqual(expect.arrayContaining([
      "check:env-contract", "check:critical-coverage-completeness", "check:generated-artifacts",
      "check:cron-connections", "check:migrations", "check:sql-safety", "check:worker-config", "check:worker-package",
      "check:provider-resilience", "check:fetch-body-timeouts", "check:runtime-reachability",
      "check:architecture-boundaries", "check:editorial-content", "check:review-registry-wiring", "check:d1-write-fencing",
    ]));
    expect(names(guards.commands)).not.toContain("check:structural");
    expect(names(guards.commands)).not.toContain("check:unused-code");
    expect(guards.commands.find((c) => c.name === "check:d1-write-fencing")?.args).toEqual(["--rule=discarded-cas,unproven-disposition,raw-multi-write-batch"]);
    expect(gPart.sequential).toEqual([]);
    expect(names(gPart.parallel).slice(0, 5)).toEqual([
      "check:generated-artifacts", "check:env-contract", "check:critical-coverage-completeness", "check:worker-package", "check:provider-resilience",
    ]);

    const mixed = partitionPrStaticCheckPlan(buildPrStaticCheckPlan(["package.json", "README.md", "worker/src/cron/sync-stablecoins.ts"], { group: "guards" }).commands);
    expect([mixed.sequential, names(mixed.parallel).slice(0, 8)]).toEqual([[], [
      "check:dependency-audit", "doc-ownership-invariants", "check:generated-artifacts", "check:env-contract",
      "check:critical-coverage-completeness", "check:worker-package", "check:verified-doc-links", "check:provider-resilience",
    ]]);
  });

  it.each([false, true])("runs guards in LPT order and reports every outcome in plan order (failures=%s)", async (fail) => {
    const cf = ["worker/src/cron/sync-stablecoins.ts", "README.md"];
    const expected = buildPrStaticCheckPlan(cf, { group: "guards" }).commands, lpt = names(partitionPrStaticCheckPlan(expected).parallel);
    const failures = fail ? ["check:provider-resilience", lpt.at(-1)!] : [], started: string[] = [];
    let active = 0, maxActive = 0;
    const stdout = { write: vi.fn<(chunk: string) => unknown>() };
    const code = await runPrStaticChecks({
      argv: ["--json", "--group=guards", "--base=HEAD", "--head=HEAD"], changedFiles: cf, env: { ...process.env, PR_STATIC_MAX_PARALLEL: "3" },
      stderr: { write: vi.fn() }, stdout,
      runCommandImpl: async (cmd) => {
        started.push(cmd.scriptName); maxActive = Math.max(maxActive, ++active);
        let ticks = lpt.length - lpt.indexOf(cmd.scriptName); while (ticks-- > 0) await Promise.resolve();
        active -= 1;
        if (cmd.scriptName === failures[1]) throw new Error("spawn failed");
        return { status: failures.includes(cmd.scriptName) ? 1 : 0, aborted: false, output: "unused export" };
      },
    });
    expect([code, maxActive, started]).toEqual([fail ? 1 : 0, 3, lpt]);
    const report = JSON.parse(stdout.write.mock.calls.map(([c]) => c).join(""));
    expect(report.status).toBe(fail ? "failed" : "passed");
    expect(report.lanes).toMatchObject(names(expected).map((id) => ({ id, status: failures.includes(id) ? "failed" : "passed" })));
  });

  it.each(["compile", "typed-lint", "guards"] as const)("executes only the %s group with unchanged range arguments", async (group) => {
    const stdout = { write: vi.fn<(chunk: string) => unknown>() }, stderr = { write: vi.fn<(chunk: string) => unknown>() };
    const runCommandImpl = vi.fn(async (_c: { scriptName: string }, _e?: Record<string, string>) => ({ status: 0, aborted: false, output: "" }));
    await expect(runPrStaticChecks({ argv: ["--json", `--group=${group}`, "--base=HEAD", "--head=HEAD"], env: process.env, runCommandImpl, stderr, stdout })).resolves.toBe(0);
    const expected = buildPrStaticCheckPlan([], { group }).commands;
    expect(runCommandImpl.mock.calls.map(([c]) => c.scriptName).sort()).toEqual(names(expected).sort());
    expect(JSON.parse(stdout.write.mock.calls.map(([c]) => c).join("")).lanes.map((l: { id: string }) => l.id)).toEqual(names(expected));
    if (group !== "typed-lint") {
      expect(runCommandImpl).toHaveBeenCalledWith(
        expect.objectContaining(group === "compile" ? { scriptName: "lint:changed", args: ["run", "lint:changed", "--", "--base=HEAD", "--head=HEAD"] } : { scriptName: "check:critical-coverage-completeness" }),
        { ...process.env, PR_BASE_SHA: "HEAD", PR_HEAD_SHA: "HEAD" },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    }
  });

  it("rejects bad --group values, moves mixed-PR docs checks into guards, and selects structural/copy/unused-code/evaluation checks", async () => {
    for (const g of ["", "all", "typo"]) {
      const r = vi.fn(async () => ({ status: 0, aborted: false }));
      await expect(runPrStaticChecks({ argv: [`--group=${g}`, "--base=HEAD", "--head=HEAD"], runCommandImpl: r })).rejects.toThrow(g ? /Unknown --group value.*Expected compile, guards, or typed-lint/ : /--group requires a non-empty value/);
      expect(r).not.toHaveBeenCalled();
    }
    const files = ["README.md", "src/app/page.tsx"], guards = buildPrStaticCheckPlan(files, { group: "guards" }).commands;
    expect(guards.filter((c) => c.manifestCommand).map((c) => createPrStaticLeafCommand(c, []).args)).toEqual([
      ["run", "check:verified-doc-links"], ["run", "check:agent-guides"], ["run", "check:doc-sync"],
      ["exec", "--", "vitest", "run", "scripts/__tests__/doc-ownership-registry.test.ts", "scripts/__tests__/pharos-change-contract.test.ts"],
    ]);
    expect([
      guards.filter((c) => c.name === "check:doc-sync").length,
      buildPrStaticCheckPlan(files, { group: "compile" }).commands.some((c) => c.manifestCommand),
      buildPrStaticCheckPlan(["src/app/page.tsx"], { group: "guards" }).commands.filter((c) => c.name === "check:doc-sync").length,
      buildPrStaticCheckPlan(["src/app/page.tsx"], { group: "guards" }).commands.some((c) => c.manifestCommand),
      buildPrStaticCheckPlan(["docs/editorial-style.md"]).commands.some((c) => c.manifestCommand),
    ]).toEqual([1, false, 1, false, false]);

    for (const p of ["worker/src/lib/full-stablecoin-catalog.ts", "worker/src/lib/safety-score-v9/candidate.ts", "worker/src/lib/safety-score-v9/extension.ts", "worker/src/lib/safety-score-v9/fact-set.ts"]) {
      const plan = buildPrStaticCheckPlan([p]);
      const art = plan.commands.find((c): c is { name: string; args: string[] } => c.name === "check:generated-artifacts" && "args" in c);
      expect(plan.classification.pagesChanged).toBe(false);
      expect(art?.args[0] ?? "").not.toContain("safety-score-v9-evaluation-build");
    }
    expect(selectGeneratedArtifacts({ bootstrap: true, check: true }).map((a) => a.id)).toContain("safety-score-v9-evaluation-build");

    expect(staticNames(["src/lib/feature-flags.ts"])).toEqual(expect.arrayContaining(["check:runtime-reachability", "check:architecture-boundaries"]));
    expect(staticNames(["src/lib/feature-flags.ts"])).not.toContain("check:provider-resilience");
    expect(staticNames(["src/lib/feature-flags.ts"])).not.toContain("check:d1-write-fencing");
    expect(staticNames(["worker/src/cron/sync-stablecoins.ts"])).toEqual(expect.arrayContaining(["check:provider-resilience", "check:fetch-body-timeouts", "check:d1-write-fencing"]));
    expect(staticNames(["functions/api/admin/[[path]].ts"])).toContain("check:d1-write-fencing");
    expect(staticNames(["shared/lib/request-attribution.ts"], { group: "guards" })).toContain("check:d1-write-fencing");
    expect(staticNames(["shared/data/stablecoins/coins/usdc-circle.json"])).toContain("check:dependency-review-gaps");
    expect(staticNames(["shared/lib/reserve-symbol-matchers.ts"])).toContain("check:dependency-review-gaps");
    expect(staticNames(["shared/lib/methodology-versions/safety-score.ts"])).toContain("check:dependency-review-gaps");
    expect(staticNames(["shared/lib/methodology-versions/current-version.json"])).toContain("check:dependency-review-gaps");
    expect(staticNames(["src/app/page.tsx"])).not.toContain("check:dependency-review-gaps");
    expect(staticNames(["scripts/lib/safety-score-v9-mint-assurance-guard.ts"])).toContain("check:safety-score-v9-data");
    expect(staticNames(["scripts/build-data/build-safety-score-v9-sharded-registries.ts"])).toContain("check:safety-score-v9-data");
    expect(staticNames(["shared/lib/entities/normalize.ts"])).toContain("check:entity-registry");
    expect(staticNames(["shared/data/safety-score-v9/lender-collateral-classes-v1.json"])).toContain("check:entity-registry");
    expect(staticNames(["shared/types/loan-collateral-exposure.ts"])).toContain("check:entity-registry");
    expect(staticNames(["src/lib/case-studies/usdc-svb-2023.json"])).toContain("check:editorial-content");
    expect(staticNames(["src/app/dependency-map/content.json"])).toContain("check:editorial-content");
    expect(staticNames(["src/lib/mechanism-explainers/fiat-backed.ts"])).toContain("check:editorial-content");
    expect(staticNames(["shared/lib/selector/why-keys.ts"])).toContain("check:editorial-content");
    expect(staticNames(["shared/types/stablecoin-taxonomy.ts"])).toContain("check:editorial-content");
    expect(staticNames(["shared/lib/classification/resolve-mechanism-archetype.ts"])).toContain("check:editorial-content");
    expect(staticNames(["shared/lib/stablecoins/by-mechanism.ts"])).toContain("check:editorial-content");
    expect(staticNames(["scripts/lib/homepage-copy-policy.mjs"])).toContain("check:architecture-boundaries");
    expect(staticNames(["scripts/lib/generated-artifacts.ts"])).toContain("check:safety-score-v9-data");
    expect(staticNames(["scripts/lib/source-files.mts"])).toEqual(
      expect.arrayContaining(["check:provider-resilience", "check:fetch-body-timeouts", "check:editorial-content", "check:d1-write-fencing"]),
    );
    expect(staticNames(["scripts/lib/ts-ast.mts"])).toEqual(
      expect.arrayContaining([
        "check:provider-resilience",
        "check:fetch-body-timeouts",
        "check:runtime-reachability",
        "check:architecture-boundaries",
        "check:editorial-content",
        "check:stablecoin-data",
        "check:cron-connections",
      ]),
    );
    expect(staticNames([".codex/skills/worker-cron-change/SKILL.md"])).toContain("check:agent-skills");
    expect(staticNames([".claude/skills/example/SKILL.md", "src/lib/feature-flags.ts"])).toContain("check:agent-skills");
    const cron = staticNames(["worker/src/cron/sync-stablecoins.ts"]);
    expect(cron).toContain("check:cron-connections"); expect(cron).not.toContain("check:cron-sync");
    for (const p of ["src/app/api/page.tsx", "src/app/funding/page.tsx", "src/app/pharoswatchbot/page.tsx", "src/components/funding/funding-chart.tsx", "scripts/ci/check-sensitive-page-copy.ts"])
      expect(staticNames([p])).toContain("check:sensitive-page-copy");
    expect(STRUCTURAL_CHECKS).not.toContain("check:unused-code"); expect(STRUCTURAL_CHECKS).not.toContain("check:sensitive-page-copy");
    const pageG = buildPrStaticCheckPlan(["src/app/page.tsx"], { group: "guards" }).commands;
    expect(names(pageG)).not.toContain("check:unused-code");
    expect(names(pageG)).not.toContain("check:sensitive-page-copy"); expect(staticNames(["docs/testing.md"])).not.toContain("check:unused-code");
  });

  it("selects root typecheck only for tsconfig-observable inputs and fixture programs", () => {
    for (const [p, expected] of [
      ["src/app/page.tsx", true], ["shared/lib/classification.ts", true], ["functions/selector-snapshot/[[path]].ts", true],
      ["scripts/ci/check-provider-resilience.ts", true], ["next-env.d.ts", true], ["package.json", true], ["package-lock.json", true],
      ["tsconfig.typecheck.json", true], ["next.config.ts", true], ["src/types/global.d.ts", true], ["src/generated/schema.ts", true],
      ["docs/testing.md", false], ["worker/src/cron/sync-stablecoins.ts", false], ["src/lib/example.test.ts", false], ["worker/src/cron/__tests__/x.test.ts", false],
    ] as const) expect(staticNames([p], { group: "compile" }).includes("typecheck"), p).toBe(expected);

    withTempRepo("pharos-static-typecheck", {
      "tsconfig.typecheck.json": JSON.stringify({ compilerOptions: { allowJs: true }, include: ["src/**/*.ts"] }),
      "src/keep.ts": 'import "./helper.mjs";\nexport {};\n', "src/helper.mjs": "export const helper = true;\n", "src/unreferenced.mjs": "export const other = true;\n",
    }, (cwd) => {
      expect(staticNames(["src/helper.mjs"], { cwd, group: "compile" })).toContain("typecheck");
      expect(staticNames(["src/unreferenced.mjs"], { cwd, group: "compile" })).not.toContain("typecheck");
    });
    withTempRepo("pharos-static-typecheck", { "tsconfig.typecheck.json": "{ not json", "src/keep.ts": "export {};" }, (cwd) => {
      expect(staticNames(["docs/testing.md"], { cwd, group: "compile" })).toContain("typecheck");
      expect(staticNames(["src/keep.ts"], { cwd, group: "compile" })).toContain("typecheck");
    });
    withTempRepo("pharos-static-typecheck", { "tsconfig.typecheck.json": JSON.stringify({ include: ["src/**/*.ts"] }), "src/keep.ts": "export {};" }, (cwd) => {
      expect(staticNames(["src/keep.ts"], { cwd, group: "compile" })).toContain("typecheck");
      expect(staticNames(["docs/testing.md", "src/keep.test.ts"], { cwd, group: "compile" })).not.toContain("typecheck");
    });
  });

  // Nightly tier: builds the full real root typecheck program (~2,300 files).
  it.each([["scripts/lib/hook-manifest.mjs", true], ["scripts/maintenance/report-build-size.mjs", true], ["scripts/ci/check-seo-static.mjs", false]])(
    "selects root typecheck for an .mjs module only the real program reaches: %s -> %s", { tags: ["nightly"] }, (p, expected) => {
      expect(staticNames([p], { group: "compile" }).includes("typecheck")).toBe(expected);
    },
  );

  it("selects typed lint, compiler/domain/owner guards, and excludes test-only structural checks", async () => {
    const typed = (...f: string[]) => staticNames(f, { group: "typed-lint" }).filter((n) => n.startsWith("lint:typed"));
    expect(typed("eslint.typed.config.mjs", "worker/src/lib/auth.ts")).toEqual(["lint:typed"]);
    expect(typed("scripts/lib/typed-lint-scope.mjs")).toEqual(["lint:typed"]);
    expect(typed("worker/tsconfig.json")).toEqual(["lint:typed"]);
    for (const i of ["package.json", "package-lock.json", "shared/contracts/package.json"]) expect(typed(i), i).toEqual(["lint:typed"]);
    expect(staticNames(["scripts/lib/typed-lint-scope.mjs"], { group: "guards" })).toContain("check:architecture-boundaries");
    expect(staticNames(["scripts/lib/missing-artifact-preflight.mts"], { group: "guards" })).toEqual(
      expect.arrayContaining(["check:architecture-boundaries", "check:runtime-reachability", "check:editorial-content"]),
    );
    expect(typed("shared/lib/supply.ts", "worker/src/lib/__tests__/auth.test.ts")).toEqual(["lint:typed:changed"]);
    expect(typed("shared/types/status.ts")).toEqual(["lint:typed:changed"]);
    expect(typed("src/components/x.tsx", "worker/src/lib/deleted.ts")).toEqual([]);
    expect(staticNames(["shared/lib/supply.ts"], { group: "compile" })).not.toContain("lint:typed:changed");
    expect(prStaticLeafArgs({ name: "lint:typed:changed" }, { base: "B", head: "H" })).toEqual(["--base=B", "--head=H"]);

    await withTempRepo("typed-importers", {
      "shared/types/input.ts": "export interface Input {}", "src/lib/api.ts": 'import type { Input } from "@shared/types/input";',
      "src/hooks/reexport.ts": 'export type { Input } from "../../shared/types/input";', "src/hooks/transitive.ts": 'import type { Input } from "./reexport";',
      "src/components/view.ts": 'import type { Input } from "@shared/types/input";',
    }, async (cwd) => {
      expect((await selectTypedLintWithImporters(["shared/types/input.ts"], cwd))?.sort()).toEqual(["src/hooks/reexport.ts", "src/lib/api.ts"]);
      expect(await selectTypedLintWithImporters(["shared/types/input.ts"], cwd, 1)).toBeNull();
    });

    const compile = { group: "compile" } as const, g = { group: "guards" } as const;
    expect(staticNames(["scripts/lib/static-guard-baseline.mjs"], compile)).toContain("lint");
    expect(staticNames(["scripts/lib/eslint-rules/rule.mjs"], compile)).toEqual(expect.arrayContaining(["lint", "typecheck:guards"]));
    expect(staticNames(["scripts/a.test.ts"], compile)).toContain("typecheck:tests:root");
    expect(staticNames(["scripts/a.test.ts"], compile)).not.toContain("typecheck:tests:worker");
    expect(staticNames(["worker/src/api/health.ts"], compile)).not.toContain("typecheck:tests:root");
    expect(staticNames(["worker/src/api/health.ts"], compile)).toContain("typecheck:tests:worker");
    expect(staticNames(["worker/tsconfig.tests.json"], compile)).toContain("typecheck:tests:worker");
    expect(staticNames(["shared/test-utils/mock-fetch.ts"], compile)).toContain("typecheck:tests:worker");
    expect(staticNames(["shared/contracts/api-meta.ts"], compile)).toContain("typecheck:contracts");
    const audit = (f: string) => buildPrStaticCheckPlan([f]).commands.find((c) => c.name === "audit:coverage")?.args;
    expect(audit("shared/data/stablecoins/coins/usdc.json")).toEqual(["--domain=oracle-risk", "--domain=mechanism-archetype", "--domain=redemption-backstops"]);
    expect(audit("scripts/ci/check-oracle-risk-coverage.ts")).toEqual(["--domain=oracle-risk"]);
    expect(audit("src/app/page.tsx")).toBeUndefined();
    const diff = { name: "git:diff-check" };
    const ignoredTracked = { name: "git:ignored-tracked" };
    expect(createPrStaticLeafCommand(diff, prStaticLeafArgs(diff, { base: "B", head: "H" }))).toMatchObject({ executable: "git", args: ["diff", "--check", "--end-of-options", "B...H", "--"] });
    const ignoredCmd = createPrStaticLeafCommand(ignoredTracked, prStaticLeafArgs(ignoredTracked, { base: "B", head: "H" }));
    expect(ignoredCmd).toMatchObject({ executable: "node", scriptName: "git:ignored-tracked", args: ["-e", expect.stringContaining("ls-files")] });
    expect(staticNames(["src/app/page.tsx"], g)).toContain("git:ignored-tracked");
    expect(staticNames([])).not.toContain(diff.name);
    expect(staticNames([])).not.toContain(ignoredTracked.name);
    // Docs-only PRs skip static-guards in both hosted CI and local check:pr,
    // so both paths must include git-ignored-tracked via selectInlineDocCommands.
    expect(selectInlineDocCommands(["docs/testing.md"])).toContainEqual(GIT_IGNORED_TRACKED_COMMAND);
    const docsPlan = buildPrCheckPlan(["docs/testing.md"], classifyChangedFiles(["docs/testing.md"]), { withPages: false });
    expect(docsPlan).toContain("git-ignored-tracked");
    expect(createLaneCommand("git-ignored-tracked", {
      base: "B", head: "H", resolvedBaseSha: "B", forwardedTestArgs: [], docCommands: selectInlineDocCommands(["docs/testing.md"]),
    })).toMatchObject({ executable: "node", args: GIT_IGNORED_TRACKED_COMMAND.args });
    withTempRepo("pharos-ignored-tracked", {
      ".gitignore": "*.tmp\n",
      "docs/readme.md": "# clean\n",
    }, (cwd) => {
      const git = (...gitArgs: string[]) => execFileSync("git", gitArgs, { cwd, encoding: "utf8", stdio: "pipe" });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.test");
      git("add", ".gitignore", "docs/readme.md");
      git("commit", "-qm", "clean");
      const cleanRun = spawnSync(ignoredCmd.executable, ignoredCmd.args, { cwd, encoding: "utf8" });
      expect(cleanRun.status, cleanRun.stderr).toBe(0);

      execFileSync(process.execPath, ["-e", "require('node:fs').writeFileSync('docs/leak.tmp', 'oops\\n')"], { cwd });
      git("add", "-f", "docs/leak.tmp");
      const dirtyRun = spawnSync(ignoredCmd.executable, ignoredCmd.args, { cwd, encoding: "utf8" });
      expect(dirtyRun.status).toBe(1);
      expect(dirtyRun.stderr).toContain("Tracked files match .gitignore:");
      expect(dirtyRun.stderr).toContain("docs/leak.tmp");
    });

    expect(staticNames(["scripts/lib/eslint-rules/architecture.mjs"])).toContain("lint");
    for (const [check, file] of [
      ["check:worker-config", ".github/workflows/production-canaries.yml"], ["check:frozen-invariants", "shared/data/stablecoins/coins/usdt-tether.json"],
      ["check:frozen-invariants", "shared/lib/blacklist-contract-specs.ts"], ["check:frozen-invariants", "src/lib/compare-pairs.ts"],
      ["check:cron-connections", "scripts/ci/check-cron-schedule-sync.ts"], ["check:failure-scenarios", "data/failure-scenarios.json"],
    ]) expect(staticNames([file]), file).toContain(check);
    expect(staticNames(["src/components/depeg/depeg-control-board.tsx"])).not.toContain("check:cron-connections");
    expect(staticNames(["shared/lib/stablecoins/__tests__/registry.test.ts"])).not.toContain("check:frozen-invariants");

    const s = "check:sql-safety", c = "check:cron-connections";
    expect(staticNames(["scripts/maintenance/worker-incident-bundle.mjs"], g)).toContain(s);
    expect(staticNames(["scripts/maintenance/worker-incident-bundle.mjs"], g)).not.toContain(c);
    expect(staticNames([".ci/static-guard-baselines.json"])).toEqual(expect.arrayContaining(["lint", s]));
    expect(staticNames([".ci/static-guard-baselines.json"])).not.toContain(c);
    expect(staticNames(["src/lib/depeg-event-snapshot.ts"], g)).toContain(s);
    expect(staticNames(["src/lib/depeg-event-snapshot.ts"], g)).not.toContain(c);
    expect(staticNames(["functions/lib/site-data-rate-limit.ts"], g)).toContain(s);
    expect(staticNames(["worker/src/cron/sync-stablecoins.ts", "scripts/maintenance/build-safety-score-map.ts"], g).filter((n) => n === s || n === c)).toHaveLength(2);

    const testOnly = ["worker/src/cron/__tests__/sync-stablecoins.test.ts", "src/lib/example.test.ts", "scripts/test-utils/example.ts", "worker/src/test-helpers/example.ts", "src/lib/__mocks__/example.ts", "scripts/fixtures/example.json"];
    for (const guard of STRUCTURAL_CHECKS) expect(staticNames(testOnly), guard).not.toContain(guard);
    expect(staticNames(testOnly)).not.toContain("check:d1-write-fencing");
    expect(staticNames([...testOnly, "worker/src/cron/sync-stablecoins.ts"])).toEqual(expect.arrayContaining(["check:provider-resilience", "check:d1-write-fencing"]));
  });

  it("retains structural guard order, concurrency, thrown failure continuation, and CLI option rejection", async () => {
    expect(STRUCTURAL_CHECKS).toEqual([
      "check:provider-resilience", "check:fetch-body-timeouts", "check:runtime-reachability",
      "check:architecture-boundaries", "check:script-entrypoints", "check:dependency-review-gaps",
      "check:editorial-content", "check:agent-skills", "check:agent-guides", "check:safety-score-v9-data", "check:entity-registry", "check:review-registry-wiring",
      "check:d1-write-fencing",
    ]);

    for (const failedIndexes of [[], [0, 9, 11], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]) {
      const calls: string[] = [], output: string[] = []; let active = 0, maxActive = 0;
      const code = await runPrStaticChecks({
        argv: ["--structural"], stdout: { write: (t: string) => (output.push(t), true) },
        runCommandImpl: async (cmd) => {
          const i = calls.length; calls.push(cmd.scriptName); maxActive = Math.max(maxActive, ++active);
          await Promise.resolve(); active -= 1;
          return failedIndexes.includes(i) ? i + 1 : 0;
        },
      });
      expect(output.join("")).toContain("npm run check:d1-write-fencing -- --rule=discarded-cas,unproven-disposition,raw-multi-write-batch");
      expect([calls, maxActive, code]).toEqual([STRUCTURAL_CHECKS, 3, failedIndexes.length === 0 ? 0 : 1]);
      for (const [i, n] of STRUCTURAL_CHECKS.entries()) expect(output.join("")).toContain(failedIndexes.includes(i) ? `${n}: npm run ${n} failed (exit ${i + 1}).` : `${n}: passed`);
      expect(output.join("")).toContain(`${STRUCTURAL_CHECKS.length - failedIndexes.length}/${STRUCTURAL_CHECKS.length} guards passed.`);
    }

    for (const [val, expected] of [["1", 1], ["2", 2], ["9", 9], ["0", 3], ["not-a-number", 3]] as const) {
      let active = 0, maxActive = 0;
      expect(await runPrStaticChecks({
        argv: ["--structural"], env: { ...process.env, PHAROS_STRUCTURAL_CONCURRENCY: val }, stdout: { write: () => true },
        runCommandImpl: async () => { maxActive = Math.max(maxActive, ++active); await Promise.resolve(); active -= 1; return 0; },
      })).toBe(0);
      expect(maxActive).toBe(expected);
    }

    const revOut: string[] = [];
    expect(await runPrStaticChecks({
      argv: ["--structural"], env: { ...process.env, PHAROS_STRUCTURAL_CONCURRENCY: "3" }, stdout: { write: (t: string) => (revOut.push(t), true) },
      runCommandImpl: async (cmd) => { let r = STRUCTURAL_CHECKS.length - STRUCTURAL_CHECKS.findIndex((n) => n === cmd.scriptName); while (r-- > 0) await Promise.resolve(); return 0; },
    })).toBe(0);
    expect(revOut.slice(-(STRUCTURAL_CHECKS.length + 1))).toEqual([...STRUCTURAL_CHECKS.map((n) => `[check:structural] ${n}: passed\n`), `[check:structural] ${STRUCTURAL_CHECKS.length}/${STRUCTURAL_CHECKS.length} guards passed.\n`]);

    const errOut: string[] = [], runThrown = vi.fn().mockRejectedValueOnce(new Error("spawn failed")).mockResolvedValue(0);
    expect(await runPrStaticChecks({ argv: ["--structural"], runCommandImpl: runThrown, stdout: { write: (t: string) => (errOut.push(t), true) } })).toBe(1);
    expect(runThrown).toHaveBeenCalledTimes(STRUCTURAL_CHECKS.length);
    expect(errOut.join("")).toContain("check:provider-resilience: npm run check:provider-resilience failed (exit 1).");
    expect(errOut.join("")).toContain("check:agent-skills: passed");

    const bad = vi.fn();
    await expect(runPrStaticChecks({ argv: ["--structural", "--json"], runCommandImpl: bad })).rejects.toThrow("--structural cannot be combined");
    expect(bad).not.toHaveBeenCalled();
  });
});

describe("local prepare selection", () => {
  it.each([
    [[], false], [["docs/testing.md"], false], [["scripts/__tests__/example.test.ts"], false],
    [["shared/lib/safety-score-v9/formula.ts"], true], [["worker/src/lib/safety-score-v9/fact-set.ts"], true],
    [["shared/data/safety-score-v9/evaluation-build-manifest-v1.ts"], true],
  ] as const)("selects read-only prepare leaves for %j (manifest: %s)", (files, manifest) => {
    const plan = buildPrCheckPlan(files, classifyChangedFiles(files), { withPages: false });
    expect([plan.slice(0, 3), plan.indexOf("safety-score-v9-evaluation-build")]).toEqual([["test-corpus-budget", "incident-review-keys", "new-asset-evidence-packet"], manifest ? 3 : -1]);
    expect(selectCheckableArtifactIds(selectChangedGeneratedArtifactIds(files))).not.toContain("safety-score-v9-evaluation-build");
  });

  it("forwards frozen refs only to prepare range consumers, without test filters or repair flags", () => {
    const base = "b".repeat(40), head = "a".repeat(40);
    const ctx = { base: "moving-base", resolvedBaseSha: base, head, forwardedTestArgs: ["--testNamePattern=one"] };
    for (const lane of ["test-corpus-budget", "new-asset-evidence-packet"] as const)
      expect(createLaneCommand(lane, ctx).args).toEqual(["run", `check:${lane}`, "--", `--base=${base}`, `--head=${head}`]);
    for (const [lane, args] of [
      ["incident-review-keys", ["run", "check:incident-review-keys"]],
      ["safety-score-v9-evaluation-build", ["run", "check:generated-artifacts", "--", "--only=safety-score-v9-evaluation-build"]],
    ] as const) expect(createLaneCommand(lane, ctx).args).toEqual(args);
  });
});
