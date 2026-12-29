import { spawnSync, execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
} from "node:fs";
import { join, matchesGlob, relative, resolve, dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildGeneratedArtifactExecutionUnits,
  GENERATED_ARTIFACTS_MAX_PARALLEL,
  runGeneratedArtifacts,
} from "../maintenance/run-generated-artifacts";
import { selectChangedGeneratedArtifactIds } from "../ci/select-generated-artifacts.mts";
import pkg from "../../package.json";
import { withEnv, withTempRepo } from "./helpers/test-state";
import * as v9 from "../maintenance/generate-safety-score-v9-evaluation-build-manifest";
import * as shock from "../maintenance/generate-safety-score-v9-shock-coverage-registry";
import * as automationRegistry from "../lib/automation-registry.mjs";
import { createRequire } from "node:module";
import { cachedGlobMatcher } from "../lib/glob-matcher.mts";
import {
  collectModuleSpecifiers,
  GENERATED_LEAF_OUTPUTS,
  resolveModulePattern,
  resolveModuleSpecifier,
} from "../lib/pr-import-graph.mts";
import { resolveDetailSnapshotCliMode } from "../build-data/build-stablecoin-detail-snapshots";
import { V9_EVALUATION_BUILD_SOURCE_PATHS, V9_SCORE_INPUT_DATA_PATHS } from "../lib/safety-score-v9-evaluation-inputs.mts";
import {
  buildGeneratedArtifactPhases as phases,
  GENERATED_ARTIFACT_REGISTRY,
  resolveArtifactDynamicSourcePaths,
  resolveScriptImportClosure,
  selectCheckableArtifactIds,
} from "../lib/automation-registry.mjs";
import type { LaneEmitterDescriptorsArtifact } from "../build-data/generate-safety-score-v9-lane-emitter-descriptors";
import { tmpdir } from "node:os";
import ensureFresh, { refreshArtifactsIfChanged, stablecoinWorkspaceDigest as digest } from "../test/ensure-fresh-stablecoin-artifacts";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";

describe("PR dataset integrity runner", () => {
  it.each([[[]], [["--bootstrap"]]])("rejects generation %s before children", async (args) => {
    const runCommandImpl = vi.fn(async () => 0);
    await expect(runGeneratedArtifacts({ argv: ["--integrity-only", ...args], runCommandImpl }))
      .rejects.toThrow("--integrity-only requires --check");
    expect(() => buildGeneratedArtifactExecutionUnits({ integrityOnly: true })).toThrow("requires --check");
    expect(runCommandImpl).not.toHaveBeenCalled();
  });

  it.each([false, true])("threads CLI and execution units: integrityOnly=%s", async (integrityOnly) => {
    const units = buildGeneratedArtifactExecutionUnits({ check: true, integrityOnly, only: ["public-datasets"] });
    const runCommandImpl = vi.fn(async (_command: string) => 0);
    await runGeneratedArtifacts({ argv: ["--check", "--only=public-datasets", ...(integrityOnly ? ["--integrity-only"] : [])], env: { NODE_ENV: "test" }, log: () => {}, runCommandImpl });
    expect(runCommandImpl.mock.calls.map(([command]) => command)).toEqual(units.flatMap(({ commands }) => commands));
    expect(units.find(({ id }) => id === "public-datasets")?.commands)
      .toEqual([`node --import tsx scripts/maintenance/generate-public-datasets.ts --check${integrityOnly ? " --integrity-only" : ""}`]);
  });

  it("threads --require-fresh through freshCheckCommand and rejects conflicts with --integrity-only", async () => {
    const units = buildGeneratedArtifactExecutionUnits({ check: true, requireFresh: true, only: ["public-datasets"] });
    expect(units.find(({ id }) => id === "public-datasets")?.commands)
      .toEqual(["node --import tsx scripts/maintenance/generate-public-datasets.ts --check --require-fresh"]);
    const runCommandImpl = vi.fn(async (_command: string) => 0);
    await runGeneratedArtifacts({ argv: ["--check", "--require-fresh", "--only=public-datasets"], env: { NODE_ENV: "test" }, log: () => {}, runCommandImpl });
    expect(runCommandImpl.mock.calls.map(([command]) => command))
      .toEqual(units.flatMap(({ commands }) => commands));
    const log = vi.fn();
    const failRun = vi.fn(async (command: string) =>
      command.includes("generate-public-datasets.ts")
        ? { status: 1, aborted: false, output: "Public dataset mirrors failed validation\n" }
        : 0);
    await runGeneratedArtifacts({ argv: ["--check", "--require-fresh", "--only=public-datasets", "--json"], env: { NODE_ENV: "test" }, log, runCommandImpl: failRun });
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      status: 1,
      failures: [{ id: "public-datasets", checkCommand: "npm run check:generated-artifacts -- --only=public-datasets --require-fresh" }],
    });
    await expect(runGeneratedArtifacts({ argv: ["--require-fresh"], runCommandImpl }))
      .rejects.toThrow("--require-fresh requires --check");
    await expect(runGeneratedArtifacts({ argv: ["--check", "--require-fresh", "--integrity-only"], runCommandImpl }))
      .rejects.toThrow("cannot be used together");
  });
});

describe("ambient .d.json.ts declaration stub parity", () => {
  it("matches the live lane-emitter-descriptors and shock-coverage JSON artifacts", () => {
    const laneDescriptors: typeof import("../../shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.json").default =
      JSON.parse(readFileSync("shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.json", "utf8"));
    const _generatorAssignableToStub: (artifact: LaneEmitterDescriptorsArtifact) => typeof laneDescriptors = (artifact) => artifact;
    expect(typeof _generatorAssignableToStub).toBe("function");
    expect(laneDescriptors.schemaVersion).toBe(1);
    expect(laneDescriptors.descriptors.length).toBeGreaterThan(0);
    for (const lane of laneDescriptors.descriptors) {
      expect(typeof lane.provenance.assetIds.length).toBe("number");
      expect(lane.emitters.length).toBeGreaterThan(0);
    }
    expect(laneDescriptors.pilot.length).toBeGreaterThan(0);
    for (const pilotRow of laneDescriptors.pilot) {
      expect(Array.isArray(pilotRow.assetIds)).toBe(true);
      expect(Array.isArray(pilotRow.emitters)).toBe(true);
      expect("provenance" in pilotRow).toBe(false);
      for (const emitter of pilotRow.emitters) {
        expect(typeof emitter.address).toBe("string");
        expect(typeof emitter.runtimeIdentity).toBe("string");
        expect("expectedRuntimeCodeSha256" in emitter).toBe(false);
      }
    }

    const shockRuntime: typeof import("../../shared/data/safety-score-v9/shock-coverage-runtime.generated.json").default =
      JSON.parse(readFileSync("shared/data/safety-score-v9/shock-coverage-runtime.generated.json", "utf8"));
    expect(typeof shockRuntime.brotli).toBe("string");
    expect(shockRuntime.brotli.length).toBeGreaterThan(0);
    const shockMeasurements = shock.decodeShockRuntime(shockRuntime);
    expect(shockMeasurements.schemaVersion).toBe(1);
    expect(shockMeasurements.measurements.length).toBeGreaterThan(0);
    for (const row of shockMeasurements.measurements) {
      expect(typeof row.assetId).toBe("string");
      expect(typeof row.measuredFacts.applicability).toBe("string");
      expect(row.measuredFacts.failureReason === null || typeof row.measuredFacts.failureReason === "string").toBe(true);
    }
  });
});

describe("contracts workspace generated-artifact inputs", () => {
  it.each(["shared/contracts/api-meta.ts", "scripts/lib/public-api-response-schemas.ts"])(
    "invalidates OpenAPI and its dependent API reference for %s",
    (file) => {
      expect(selectChangedGeneratedArtifactIds([file])).toEqual(expect.arrayContaining(["openapi", "api-reference"]));
    },
  );

  it.each([
    ["shared/data/safety-score-v9/transfer-review-overlays/dai-makerdao.json", "safety-score-v9-sharded-registries"],
    ["shared/data/safety-score-v9/reserve-bound-facts/usdg-paxos.json", "safety-score-v9-sharded-registries"],
    ["shared/data/stablecoins/domains/mint-authority-proofs/dai-makerdao.json", "stablecoin-catalog"],
    ["shared/data/stablecoins/domains/mint-authority-proofs/dai-makerdao.json", "safety-score-v9-lane-emitter-descriptors"],
    ["worker/src/lib/mint-burn-conservation-reviewed/identity.json", "mint-burn-conservation-runtime"],
  ])("routes %s to %s", (path, producer) => {
    expect(selectChangedGeneratedArtifactIds([path])).toContain(producer);
  });

  it("retains schema-input selection for the catalog after the package move", () => {
    for (const path of ["shared/contracts/request-source.ts", "shared/types/core.ts"]) {
      expect(selectChangedGeneratedArtifactIds([path])).toContain("stablecoin-catalog");
    }
  });
});

describe("dynamic schema closures, O(1) directory selectors, and dead-entry hygiene", () => {
  function prImportGraphClosure(root: string): { files: string[]; unresolved: string[] } {
    const cwd = process.cwd();
    const parseExts = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
    const files = new Set<string>();
    const unresolved: string[] = [];
    const pending = [root];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (files.has(file)) continue;
      files.add(file);
      const ext = file.slice(file.lastIndexOf("."));
      if (!parseExts.has(ext)) continue;
      const collected = collectModuleSpecifiers(readFileSync(resolve(cwd, file), "utf8"));
      if (collected.unterminated) unresolved.push(`${file}: ${collected.unterminated}`);
      for (const spec of collected.specifiers) {
        const res = resolveModuleSpecifier(spec, file, { cwd });
        if (res.kind === "unresolved") unresolved.push(res.reason);
        else if (res.kind === "file") pending.push(res.file);
      }
      for (const pattern of collected.patterns) {
        const exp = resolveModulePattern(pattern, file, { cwd });
        if (exp.unresolved) unresolved.push(exp.unresolved);
        else pending.push(...exp.files);
      }
    }
    return { files: [...files].sort(), unresolved };
  }

  it.each([
    ["stablecoin-catalog", "scripts/maintenance/generate-stablecoin-per-coin-asset.ts"],
    ["openapi", "scripts/maintenance/generate-openapi-spec.ts"],
  ] as const)("matches pr-import-graph forward import closure for %s", (artifactId, root) => {
    const reference = prImportGraphClosure(root);
    const dynamic = resolveScriptImportClosure([root]);
    expect(reference.unresolved).toEqual([]);
    expect(dynamic.unresolved).toEqual([]);
    expect(dynamic.files).toEqual(reference.files);

    const artifact = registry.find((entry) => entry.id === artifactId)!;
    const sources = artifact.sourcePaths as string[];
    for (const file of reference.files) {
      expect(sources, `${artifactId} missing closure file ${file}`).toContain(file);
    }
  });

  it("narrows stablecoin-catalog out of coarse shared/types/** while covering openapi shared/types/", () => {
    const catalogSources = registry.find((entry) => entry.id === "stablecoin-catalog")!.sourcePaths as string[];
    expect(catalogSources).not.toContain("shared/types/**");
    // Unrelated shared/types/ files no longer invalidate stablecoin-catalog or V9 full-catalog.
    expect(selectChangedGeneratedArtifactIds(["shared/types/pharosville.ts"])).not.toContain("stablecoin-catalog");
    expect(selectChangedGeneratedArtifactIds(["shared/types/pharosville.ts"])).not.toContain("stablecoin-worker-full-catalog");
    // Real catalog schema inputs still invalidate stablecoin-catalog.
    expect(selectChangedGeneratedArtifactIds(["shared/types/stablecoin-meta-schemas.ts"])).toContain("stablecoin-catalog");

    // OpenAPI now picks up imported shared/types/ response schemas and all 21 dictionary files.
    for (const file of [
      "shared/types/supply.ts",
      "shared/types/blacklist.ts",
      "shared/types/chains.ts",
      "scripts/lib/openapi-field-dictionary/common.ts",
      "scripts/lib/openapi-field-dictionary/types.ts",
      "scripts/lib/openapi-field-dictionary/schemas/01-stablecoins.ts",
    ]) {
      expect(selectChangedGeneratedArtifactIds([file]), file).toEqual(expect.arrayContaining(["openapi", "api-reference"]));
    }
  });

  it("fails closed to fallbackPaths when dynamic closure hits missing, unresolved, or dynamic imports", () => {
    withTempRepo("dynamic-closure-fallback", {
      "package.json": JSON.stringify({ name: "fixture", dependencies: { zod: "1.0.0" } }),
      "scripts/ok.ts": 'import { z } from "zod";\nimport { a } from "./dep";\nexport const x = [z, a];\n',
      "scripts/dep.ts": "export const a = 1;\n",
      "scripts/broken-missing.ts": 'import { nope } from "./does-not-exist";\nexport const x = nope;\n',
      "scripts/broken-dynamic.ts": "export const load = (p: string) => import(p);\n",
      "scripts/broken-pkg.ts": 'import { x } from "undeclared-pkg";\nexport const y = x;\n',
    }, (cwd) => {
      const ok = resolveArtifactDynamicSourcePaths({
        roots: ["scripts/ok.ts"],
        explicitPaths: ["data/**"],
        fallbackPaths: ["shared/types/**"],
        cwd,
      });
      expect(ok).toEqual(["data/**", "scripts/dep.ts", "scripts/ok.ts"]);

      for (const badRoot of ["scripts/absent.ts", "scripts/broken-missing.ts", "scripts/broken-dynamic.ts", "scripts/broken-pkg.ts"]) {
        const failedClosed = resolveArtifactDynamicSourcePaths({
          roots: [badRoot],
          explicitPaths: ["data/**"],
          fallbackPaths: ["shared/types/**"],
          cwd,
        });
        expect(failedClosed, badRoot).toContain("shared/types/**");
        expect(failedClosed, badRoot).toContain("data/**");
      }
    });
  });

  it("drops dead ts-ast.mts from stablecoin-client-registry and matches directory outputs via prefix", () => {
    const clientSources = registry.find((entry) => entry.id === "stablecoin-client-registry")!.sourcePaths as string[];
    expect(clientSources).not.toContain("scripts/lib/ts-ast.mts");
    expect(selectChangedGeneratedArtifactIds(["scripts/lib/ts-ast.mts"])).not.toContain("stablecoin-client-registry");
    expect(selectChangedGeneratedArtifactIds(["shared/data/stablecoins/coins.client.detail/usdc-circle.json"]))
      .toEqual(expect.arrayContaining(["stablecoin-client-registry", "cemetery-dataset", "safety-score-v9-evaluation-build"]));
    expect(selectChangedGeneratedArtifactIds(["data/generated/stablecoin-detail-snapshots/usdc-circle.json"]))
      .toContain("stablecoin-detail-snapshots");
  });
});

const run = (argv: string[], runCommandImpl: (command: string) => Promise<number>, log = vi.fn()) =>
  runGeneratedArtifacts({ argv, runCommandImpl, log, env: { NODE_ENV: "test" } });

describe("generated-artifact runner lifecycle selection", () => {
  const refreshArgv = ["--build-lifecycle=post-refresh"];
  const mockSchedulingPlan = () => vi.spyOn(automationRegistry, "buildGeneratedArtifactPhases").mockReturnValue([
    { phase: 0, artifacts: [{ id: "upstream", command: "fixture:upstream" }, { id: "independent", command: "fixture:independent" }] },
    { phase: 1, artifacts: [{ id: "dependent", command: "fixture:dependent", dependsOn: ["upstream"] }, { id: "independent-later", command: "fixture:independent-later" }] },
    { phase: 2, artifacts: [{ id: "transitive", command: "fixture:transitive", dependsOn: ["dependent"] }] },
  ]);
  const rejectsDownstream = (calls: [string, ...unknown[]][]) => {
    for (const c of ["fixture:dependent", "fixture:transitive"]) expect(calls.some(([cmd]) => cmd === c)).toBe(false);
  };
  it.each(["runbook-index,sitemap-dates"])("rejects CLI request %s without filesystem writes", (ids) => {
    withTempRepo("uncheckable", {}, (cwd) => {
      const result = spawnSync(process.execPath, ["--import", resolve("node_modules/tsx/dist/loader.mjs"), resolve("scripts/maintenance/run-generated-artifacts.ts"), "--check", `--only=${ids}`], { cwd, encoding: "utf8" });
      expect([result.status, result.stderr.includes("bootstrap:generated:history"), readdirSync(cwd)]).toEqual([2, true, []]);
    });
  });

  it.each([
    ...["sitemap-dates", "runbook-index,sitemap-dates"].map(id =>
      [["--check", `--only=${id}`], /sitemap-dates.*git-history-derived.*bootstrap:generated:history/] as const),
    ...["", ",", "a,,b"].map(ids => [[`--only=${ids}`], /--only/] as const),
    [["--only", "runbook-index, "], /--only/],
    [["--only=runbook-index", "--build-lifecycle=compile-input,post-refresh"], /--build-lifecycle=.*run-generated-artifacts.ts --only=runbook-index/],
    [["--only=runbook-index", "--check", "--phase=2"], /--phase/],
  ] as const)("rejects malformed or filtered selection %j before scheduling", async (argv, message) => {
    const child = vi.fn(async () => 0);
    await expect(run([...argv], child)).rejects.toMatchObject({ exitCode: 2, message: expect.stringMatching(message) });
    expect(child).not.toHaveBeenCalled();
  });

  it("reports an empty automatic selection without running children", async () => {
    const log = vi.fn(), child = vi.fn(async () => 0);
    using _plan = vi.spyOn(automationRegistry, "buildGeneratedArtifactPhases").mockReturnValue([]);
    expect(await run(["--check"], child, log)).toMatchObject({ status: 0, results: [] });
    expect(child).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no checks executed"));
  });

  it("schedules ready DAG nodes without phase barriers and bounds concurrency", async () => {
    using _plan = mockSchedulingPlan();
    const u = Promise.withResolvers<number>(), ue = Promise.withResolvers<void>(), il = Promise.withResolvers<void>(), d = Promise.withResolvers<number>(), de = Promise.withResolvers<void>();
    const child = vi.fn(async (c: string) => c === "fixture:upstream" ? (ue.resolve(), u.promise) : c === "fixture:independent-later" ? (il.resolve(), 0) : c === "fixture:dependent" ? (de.resolve(), d.promise) : 0);
    const pending = run(refreshArgv, child);
    expect(_plan).toHaveBeenCalledWith(expect.objectContaining({ buildLifecycles: ["post-refresh"] }));
    await Promise.all([ue.promise, il.promise]);
    rejectsDownstream(child.mock.calls);
    u.resolve(0); await de.promise;
    expect(child.mock.calls.some(([c]) => c === "fixture:transitive")).toBe(false);
    d.resolve(0);
    const r = await pending;
    expect([r.status, r.results.map((x) => x.id), r.results.every((x) => x.status === 0 && x.statusLabel === "passed" && x.taintedBy.length === 0)])
      .toEqual([0, ["upstream", "independent", "dependent", "independent-later", "transitive"], true]);
  });

  it("starts an overlapping later-phase writer only after the earlier reader finishes", async () => {
    using _p = vi.spyOn(automationRegistry, "buildGeneratedArtifactPhases").mockReturnValue([
      { phase: 0, artifacts: [{ id: "reader", command: "f:reader", sourcePaths: ["o/x"] }, { id: "free", command: "f:free" }] },
      { phase: 1, artifacts: [{ id: "writer", command: "f:writer", outputPaths: ["o/**"] }] },
    ]);
    const log: string[] = [];
    await run(refreshArgv, async (c) => { log.push(c); await new Promise((r) => setTimeout(r, c === "f:reader" ? 10 : 0)); log.push(`${c}:done`); return 0; });
    expect(log.indexOf("f:writer")).toBeGreaterThan(log.indexOf("f:reader:done"));
    expect(log.indexOf("f:free:done")).toBeLessThan(log.indexOf("f:reader:done"));
  });

  // Phase barriers ran each overlapping pair in plan order (a lower-phase consumer read the old bytes first).
  it("keeps plan order for every registry pair whose outputs and sources overlap", () => {
    const units = buildGeneratedArtifactExecutionUnits(), at = new Map(units.map((u, i) => [u.id, i]));
    const edges = (id: string) => [...units[at.get(id)!].dependsOn ?? [], ...units[at.get(id)!].runAfter ?? []];
    const after = (id: string, seen = new Set<string>()): Set<string> => {
      for (const dep of edges(id)) if (!seen.has(dep)) after(dep, seen.add(dep));
      return seen;
    };
    const overlap = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || matchesGlob(a, b) || matchesGlob(b, a);
    const registry = automationRegistry.GENERATED_ARTIFACT_REGISTRY as { id: string; sourcePaths: string[]; outputPaths: string[] }[];
    for (const { id } of units) for (const dep of edges(id)) expect(at.get(dep), `${dep} -> ${id}`).toBeLessThan(at.get(id)!);
    for (const w of registry) for (const r of registry) {
      if (w === r || !w.outputPaths.some((o) => r.sourcePaths.some((s) => overlap(o, s)))) continue;
      const [first, second] = [w.id, r.id].sort((x, y) => at.get(x)! - at.get(y)!);
      expect(after(second).has(first), `${first} before ${second}`).toBe(true);
    }
    expect([...after("public-datasets")]).toEqual(expect.arrayContaining(["legacy-stablecoin-redirects", "stablecoin-detail-snapshots"]));
    expect(after("doc-contracts").has("docs-metadata")).toBe(true);
  });

  it("bounds DAG concurrency and skips existing transitive deps fail-closed", async () => {
    let cur = 0, peak = 0;
    {
      using _p = vi.spyOn(automationRegistry, "buildGeneratedArtifactPhases").mockReturnValue([
        { phase: 0, artifacts: Array.from({ length: GENERATED_ARTIFACTS_MAX_PARALLEL + 2 }, (_, i) => ({ id: `n${i}`, command: `f:n${i}` })) },
      ]);
      expect([(await run(refreshArgv, async () => { peak = Math.max(peak, ++cur); await new Promise((r) => setTimeout(r, 5)); cur--; return 0; })).status, peak]).toEqual([0, GENERATED_ARTIFACTS_MAX_PARALLEL]);
    }
    const exec = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = { NODE_ENV: "test" }, out?: string[]) => {
      using _p = vi.spyOn(automationRegistry, "buildGeneratedArtifactPhases").mockReturnValue([
        { phase: 0, artifacts: [{ id: "r", buildLifecycle: "compile-input", command: "f:r", outputPaths: ["o/r"] }] },
        { phase: 1, artifacts: [{ id: "m", buildLifecycle: "compile-input", command: "f:m", dependsOn: ["r"], outputPaths: out ?? ["o/m", "o/d"] }] },
        { phase: 2, artifacts: [{ id: "t", buildLifecycle: "post-refresh", command: "f:t", dependsOn: ["m"], outputPaths: ["o/t"] }] },
      ]);
      const cmds: string[] = [];
      await runGeneratedArtifacts({ argv, cwd, env, log: () => {}, runCommandImpl: async (c) => (cmds.push(c), 0) });
      return cmds;
    };
    await withTempRepo("skip", { "o/r": "1", "o/m": "1", "o/d/a": "1", "o/t": "1" }, async (cwd) => {
      const s = ["--only=t", "--skip-existing-deps"];
      expect(await exec(cwd, s)).toEqual(["f:t"]);
      expect(await exec(cwd, ["--build-lifecycle=post-refresh"], { NODE_ENV: "test", PHAROS_GENERATED_SKIP_EXISTING_DEPS: "1" })).toEqual(["f:t"]);
      expect(await exec(cwd, ["--check", ...s])).toEqual(["f:r", "f:m", "f:t"]);
      for (const bad of [["o/*"], []]) expect(await exec(cwd, s, undefined, bad)).toEqual(["f:m", "f:t"]);
      rmSync(join(cwd, "o/d/a")); expect(await exec(cwd, s)).toEqual(["f:m", "f:t"]);
      rmSync(join(cwd, "o/r")); expect(await exec(cwd, s)).toEqual(["f:r", "f:m", "f:t"]);
    });
  });

  it.each([false, true])("handles upstream failure (continueOnError=%s)", async (continued) => {
    using _p = mockSchedulingPlan();
    const child = vi.fn(async (c: string) => c === "fixture:upstream" ? 7 : 0);
    const r = await run([...refreshArgv, ...(continued ? ["--continue-on-error"] : [])], child);
    expect(r).toMatchObject({ status: 7, failedCmd: "fixture:upstream" });
    if (!continued) { rejectsDownstream(child.mock.calls); expect(r.results.find((x) => x.id === "upstream")).toMatchObject({ status: 7, statusLabel: "failed", taintedBy: [] }); }
    else {
      expect(r.results.map(({ id, statusLabel, taintedBy }) => [id, statusLabel, taintedBy])).toEqual([
        ["upstream", "failed", []], ["independent", "passed", []], ["dependent", "tainted", ["upstream"]],
        ["independent-later", "passed", []], ["transitive", "tainted", ["upstream"]],
      ]);
      expect(r.failures.map(({ unit, status }) => [unit.id, status])).toEqual([["upstream", 7]]);
    }
  });
});

describe("content-keyed bootstrap", () => {
  it("requires matching imports, source glob membership, command, and output bytes", async () => {
    const script = "scripts/maintenance/generate-stablecoin-per-coin-asset.ts";
    const source = "shared/data/stablecoins/coins/a.json";
    const output = "shared/data/stablecoins/coins.generated.json";
    await withTempRepo("bootstrap-content", {
      [script]: 'import "./helper";',
      "scripts/maintenance/helper.ts": "export const n = 1",
      [source]: "A",
    }, async (cwd) => {
      const child = vi.fn(async () => {
        writeFileSync(join(cwd, output), "built");
        return 0;
      });
      const invoke = async (env: Record<string, string | undefined> = {}, mode = "--bootstrap") => {
        child.mockClear();
        await runGeneratedArtifacts({ cwd, env: { NODE_ENV: "test", ...env }, argv: [mode, "--only=stablecoin-catalog", "--json"], log: vi.fn(), runCommandImpl: child });
        return child.mock.calls.length;
      };
      const stamp = join(cwd, ".cache/generated-artifacts/stablecoin-catalog.stamp");
      expect(await invoke()).toBe(1);
      expect(await invoke()).toBe(0);
      utimesSync(join(cwd, source), 42, 42);
      expect(await invoke()).toBe(0);
      for (const [path, value] of [[source, "B"], [source + ".json", "C"], ["scripts/maintenance/helper.ts", "export const n = 2"], [output, "stale"]]) {
        writeFileSync(join(cwd, path), value);
        expect(await invoke()).toBe(1);
        expect(await invoke()).toBe(0);
      }
      rmSync(join(cwd, output));
      expect(await invoke()).toBe(1);
      const catalog = GENERATED_ARTIFACT_REGISTRY.find((entry) => entry.id === "stablecoin-catalog")!;
      const command = catalog.command;
      try {
        catalog.command += " --fixture";
        expect(await invoke()).toBe(1);
      } finally {
        catalog.command = command;
      }
      expect(await invoke()).toBe(1);
      for (const env of [{ CI: "true" }, { GITHUB_WORKFLOW_REF: "org/repo/.github/workflows/deploy-cloudflare.yml@refs/heads/main" }]) {
        expect(await invoke(env)).toBe(1);
      }
      expect(await invoke({}, "--check")).toBe(1);
      rmSync(stamp);
      await invoke({ CI: "true" });
      await invoke({}, "--check");
      await invoke({ GITHUB_WORKFLOW: "Deploy to Cloudflare" });
      expect(existsSync(stamp)).toBe(false);
    });
  });

  it("tracks member require() and ambiguous sibling extensions, and declines caching on dynamic or missing-leaf edges", async () => {
    const script = "scripts/maintenance/generate-stablecoin-per-coin-asset.ts";
    const source = "shared/data/stablecoins/coins/a.json";
    const output = "shared/data/stablecoins/coins.generated.json";
    const stampRel = ".cache/generated-artifacts/stablecoin-catalog.stamp";
    await withTempRepo("bootstrap-require-edges", {
      [script]: 'module.require("./dep.cjs"); require("./ambig");',
      "scripts/maintenance/dep.cjs": "module.exports = 1;",
      "scripts/maintenance/ambig.js": "module.exports = 1;",
      "scripts/maintenance/ambig.mjs": "export default 1;",
      [source]: "A",
    }, async (cwd) => {
      const child = vi.fn(async () => {
        writeFileSync(join(cwd, output), "built");
        return 0;
      });
      const invoke = async () => {
        child.mockClear();
        await runGeneratedArtifacts({ cwd, env: { NODE_ENV: "test" }, argv: ["--bootstrap", "--only=stablecoin-catalog", "--json"], log: vi.fn(), runCommandImpl: child });
        return child.mock.calls.length;
      };
      expect(await invoke()).toBe(1);
      expect(await invoke()).toBe(0);
      writeFileSync(join(cwd, "scripts/maintenance/dep.cjs"), "module.exports = 2;");
      expect(await invoke()).toBe(1);
      expect(await invoke()).toBe(0);
      writeFileSync(join(cwd, "scripts/maintenance/ambig.js"), "module.exports = 2;");
      expect(await invoke()).toBe(1);
      expect(await invoke()).toBe(0);
      writeFileSync(join(cwd, "scripts/maintenance/ambig.mjs"), "export default 2;");
      expect(await invoke()).toBe(1);
      expect(await invoke()).toBe(0);
    });
    for (const [label, scriptSource] of [
      ["dynamic-require", 'const name = "./dep"; require(name);'],
      ["missing-leaf", 'import "../../shared/data/stablecoins/coins.worker-runtime.generated.json";'],
    ] as const) {
      await withTempRepo(`bootstrap-decline-${label}`, {
        [script]: scriptSource,
        [source]: "A",
      }, async (cwd) => {
        const child = vi.fn(async () => {
          writeFileSync(join(cwd, output), "built");
          return 0;
        });
        const invoke = async () => {
          child.mockClear();
          await runGeneratedArtifacts({ cwd, env: { NODE_ENV: "test" }, argv: ["--bootstrap", "--only=stablecoin-catalog", "--json"], log: vi.fn(), runCommandImpl: child });
          return child.mock.calls.length;
        };
        expect(await invoke()).toBe(1);
        expect(await invoke()).toBe(1);
        expect(existsSync(join(cwd, stampRel))).toBe(false);
      });
    }
  });

  it("reuses only digest-verified PR dependencies while preserving direct checks", async () => {
    const run = async (digest: string, target: string) => {
      const child = vi.fn(async (_command: string) => 0);
      await runGeneratedArtifacts({
        argv: ["--check", "--only=" + target, "--json"], log: vi.fn(), runCommandImpl: child,
        env: { NODE_ENV: "test", CI: "true", GITHUB_EVENT_NAME: "pull_request", PHAROS_STABLECOIN_WORKSPACE_DIGEST: digest },
      });
      return child.mock.calls.map(([command]) => command);
    };
    const prepared = digest();
    const direct = await run(prepared, "stablecoin-client-registry");
    expect(direct).toEqual([expect.stringContaining("build-client-registry")]);
    expect(await run("mismatch", "stablecoin-client-registry")).toHaveLength(2);
    expect(await run(prepared, "safety-score-v9-evaluation-build")).not.toContain(direct[0]);
  });
});

describe("evaluation manifest scheduling", () => {
  const id = "safety-score-v9-evaluation-build", only = `--only=${id}`;
  it.each([["", 0, 9], ["--check", 0, 9], ["--dry-run", 0, 0], ["--check", 1, 8]] as const)(
    "forwards mode %s with prerequisite status %s", async (mode, failure, count) => {
      expect(pkg.scripts[`generate:${id}`]).toBe(`node --import tsx scripts/maintenance/run-generated-artifacts.ts ${only}`);
      const child = vi.fn(async (cmd: string) => {
        if (mode === "--check") expect(cmd).toMatch(/ --check$/);
        return cmd.includes("lane-emitter-descriptors") ? failure : 0;
      });
      expect((await run([only, ...(mode ? [mode] : [])], child)).status).toBe(failure);
      expect(child).toHaveBeenCalledTimes(count);
      if (count) {
        const shockCommands = child.mock.calls.filter(([cmd]) => cmd.includes("shock-coverage-registry"));
        expect(shockCommands).toHaveLength(1);
        expect(shockCommands[0][0]).not.toMatch(/--(?:measurements|runtime)-only/);
      }
      if (!failure && count) expect(child.mock.lastCall?.[0]).toBe(["node --import tsx scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts --manifest-only", mode].filter(Boolean).join(" "));
      if (failure) expect(child.mock.calls.some(([cmd]) => cmd.includes("evaluation-build-manifest"))).toBe(false);
    },
  );
  it.each(["missing", "stale", "new import", "current"])("converges; %s check preserves bytes", (state) => {
    const source = shock.collectShockCoverageCaptureSources()[0]!,
      files = Object.fromEntries(V9_EVALUATION_BUILD_SOURCE_PATHS.map((p) => [p, "{}"]));
    files[relative(process.cwd(), source.summaryPath)] = JSON.stringify(source.summary);
    withTempRepo("v9", files, (root) => {
      const paths = [shock.SHOCK_RUNTIME_PATH, "scripts/lib/safety-score-v9-evaluation-inputs.mts", "shared/data/safety-score-v9/evaluation-build-manifest-v1.ts"].map((p) => join(root, p)),
        bytes = () => paths.map((p) => existsSync(p) ? readFileSync(p) : null),
        generate = (args: string[]) => { shock.runShockCoverageMeasurementRegistryGenerator(args, root); v9.runV9EvaluationBuildManifestGenerator(args, root); };
      generate([]);
      let before = bytes();
      generate([]);
      expect(bytes()).toEqual(before);
      if (state === "new import") {
        const entry = join(root, "worker/src/lib/safety-score-v9/candidate.ts");
        writeFileSync(entry, 'import type { T } from "./types"; export * from "./new-leaf";');
        writeFileSync(join(dirname(entry), "new-leaf.ts"), "export const n = 1;");
        generate([]);
        for (const output of paths.slice(1)) expect(readFileSync(output, "utf8")).toContain("new-leaf.ts");
        writeFileSync(paths[1], before[1]!);
      }
      if (state === "missing") rmSync(paths[0]);
      if (state === "stale") writeFileSync(paths[0], "{}");
      before = bytes();
      using _exit = vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
      if (state === "current") expect(() => generate(["--check"])).not.toThrow();
      else expect(() => generate(["--check"])).toThrow("exit 1");
      expect(bytes()).toEqual(before);
    });
  });
});

interface Artifact {
  id: string;
  script: string;
  phase: number;
  dependsOn?: string[];
  importExceptions?: { outputPath: string; reason: string }[];
  [field: string]: unknown;
  outputPaths: string[];
}

const registry = GENERATED_ARTIFACT_REGISTRY as Artifact[];
const selectedIds = (options: Record<string, unknown>) =>
  (phases(options) as { artifacts: { id: string }[] }[]).flatMap(({ artifacts }) => artifacts.map((a) => a.id));

const catalog = "stablecoin-catalog", detail = "stablecoin-detail-snapshots", manifest = "safety-score-v9-evaluation-build";
const projection = "stablecoin-client-projections";

describe("PR dataset integrity commands", () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])(
    "commands for check=%s integrityOnly=%s", (check, integrityOnly) => {
      const plan = (integrityOnly = false) => phases({ check, integrityOnly, only: ["public-datasets", "runbook-index"] })
        .flatMap(({ artifacts }) => artifacts);
      expect(plan(integrityOnly).map(({ command }) => command)).toEqual(plan().map(({ id, command }) =>
        command + (check && integrityOnly && id === "public-datasets" ? " --integrity-only" : "")));
    },
  );
});

describe("generated artifact lifecycle", () => {
  it("uses offline snapshots for bootstrap and live generation only after refresh", () => {
    const snapshot = (options: Record<string, unknown>) => phases(options)
      .flatMap((p) => p.artifacts).find((a) => a.id === detail)!;
    expect(snapshot({ bootstrap: true }).command).toContain("PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP=1");
    expect(snapshot({ buildLifecycles: ["compile-input"] })).toBeUndefined();
    expect(snapshot({ buildLifecycles: ["post-refresh"] }).command).toBe(
      "node --import tsx scripts/build-data/build-stablecoin-detail-snapshots.ts --execute",
    );
    expect(snapshot({ check: true }).command).toContain("PHAROS_DETAIL_SNAPSHOT_CHECK=1");
    expect(selectedIds({ only: [detail] })).toEqual([catalog, detail]);
    expect(registry.filter((a) => a.bootstrap).flatMap((a) => a.outputPaths)
      .filter((path) => /[*?\[\]{}]/.test(path))).toEqual([]);
  });

  it("verifies every importLeaf: true output genuinely has zero runtime imports", () => {
    const leafArtifacts = registry.filter((artifact) => artifact.importLeaf === true);
    expect(leafArtifacts.length).toBeGreaterThan(0);
    expect(leafArtifacts.map((artifact) => artifact.id)).toEqual(expect.arrayContaining([
      "cemetery-dataset",
      "compact-logos",
      "editorial-style",
      "mint-burn-conservation-runtime",
      "safety-score-v9-shock-coverage-measurements",
      "sitemap-dates",
      "docs-metadata",
    ]));
    expect(leafArtifacts.map((artifact) => artifact.id)).not.toContain("changelog-registry");
    for (const artifact of leafArtifacts) {
      for (const outputPath of artifact.outputPaths) {
        if (/[*?[{]/.test(outputPath) || /\.d\.[cm]?ts$|\.d\.[^/]+\.ts$/.test(outputPath)) continue;
        if (!/\.(?:[cm]?[jt]sx?|json)$/.test(outputPath)) continue;
        expect(GENERATED_LEAF_OUTPUTS.has(outputPath), `${artifact.id}: ${outputPath}`).toBe(true);
        if (outputPath.endsWith(".json")) continue;
        const fullPath = resolve(outputPath);
        expect(existsSync(fullPath), `${artifact.id} leaf output must exist when bootstrapped: ${outputPath}`).toBe(true);
        const parsed = collectModuleSpecifiers(readFileSync(fullPath, "utf8"));
        expect(parsed, `${artifact.id} (${outputPath}) must have zero runtime imports`).toEqual({
          specifiers: [],
          patterns: [],
        });
      }
    }
  });

  it("keeps local prebuild offline by default and resolves detail-snapshot CLI modes cleanly", () => {
    expect(pkg.scripts.prebuild).toContain("PHAROS_DETAIL_SNAPSHOT_MODE=${PHAROS_DETAIL_SNAPSHOT_MODE:-offline}");
    expect(resolveDetailSnapshotCliMode({}, {})).toBe("dry-run");
    expect(resolveDetailSnapshotCliMode({ mode: "offline" }, {})).toBe("offline");
    expect(resolveDetailSnapshotCliMode({ mode: "validate" }, {})).toBe("validate");
    expect(resolveDetailSnapshotCliMode({ mode: "live" }, { PHAROS_DETAIL_SNAPSHOT_MODE: "offline" })).toBe("live");
    expect(resolveDetailSnapshotCliMode({ execute: true }, { PHAROS_DETAIL_SNAPSHOT_MODE: "offline" })).toBe("offline");
    expect(resolveDetailSnapshotCliMode({ execute: true }, { PHAROS_DETAIL_SNAPSHOT_CHECK: "1", PHAROS_DETAIL_SNAPSHOT_MODE: "offline" })).toBe("validate");
    expect(resolveDetailSnapshotCliMode({ execute: true }, { PHAROS_DETAIL_SNAPSHOT_SOURCE: "bulk" })).toBe("live");
    expect(resolveDetailSnapshotCliMode({}, { PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP: "1" })).toBe("offline");
    expect(resolveDetailSnapshotCliMode({}, { PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP: "1", PHAROS_DETAIL_SNAPSHOT_MODE: "live" })).toBe("offline");
    expect(resolveDetailSnapshotCliMode({}, { PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP: "1", PHAROS_DETAIL_SNAPSHOT_MODE: "validate" })).toBe("offline");
    expect(() => resolveDetailSnapshotCliMode({}, { PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP: "1", PHAROS_DETAIL_SNAPSHOT_MODE: "bogus" })).toThrow(/Invalid PHAROS_DETAIL_SNAPSHOT_MODE/);
    expect(() => resolveDetailSnapshotCliMode({ mode: "bogus" }, {})).toThrow(/Invalid --mode/);
    expect(() => resolveDetailSnapshotCliMode({}, { PHAROS_DETAIL_SNAPSHOT_MODE: "bogus" })).toThrow(/Invalid PHAROS_DETAIL_SNAPSHOT_MODE/);
  });

  it("leaves authored root instructions outside generated artifact ownership", () => {
    for (const path of ["AGENTS.md", "CLAUDE.md"]) expect(registry.flatMap((a) => a.outputPaths)).not.toContain(path);
  });

  it("leaves frozen legacy OG cards outside generated artifact selection", () => {
    expect(selectChangedGeneratedArtifactIds(["public/og-editorial-about.png", "public/og-learn-fiat-cash.png"])).toEqual([]);
  });

  it("records the atomic writer as a source of every artifact that publishes through it", () => {
    for (const id of [catalog, "stablecoin-client-registry", "public-datasets"]) {
      expect(registry.find((a) => a.id === id)?.sourcePaths).toContain("scripts/lib/atomic-artifact-write.mts");
    }
  });

  it("materializes ignored compile and serve inputs during bootstrap and their Pages phases", () => {
    const pages = ["case-study-client-index", "changelog-registry"];
    const postRefresh = ["llms-txt", "social-preview-images", "compact-logos"];
    expect(selectedIds({ bootstrap: true })).toEqual(expect.arrayContaining([...pages, ...postRefresh]));
    expect(selectedIds({ buildLifecycles: ["compile-input"] })).toEqual(expect.arrayContaining(pages));
    expect(selectedIds({ buildLifecycles: ["post-refresh"] })).toEqual(expect.arrayContaining(postRefresh));
    const previews = registry.find((a) => a.id === "social-preview-images")!;
    expect(previews.outputPaths).toContain("src/generated/social-preview-images.json");
    expect(previews.requiredBrowsers).toEqual([]);
    // Bootstrap writes only the map; the post-refresh Pages build renders the PNGs.
    const command = (options: Record<string, unknown>) => phases(options).flatMap((p) => p.artifacts).find((a) => a.id === previews.id)?.command;
    expect(command({ bootstrap: true })).toMatch(/build-og-evergreen\.ts --map-only$/);
    expect(command({ bootstrap: true, includeHistory: true })).toMatch(/build-og-evergreen\.ts --map-only$/);
    expect(command({ buildLifecycles: ["post-refresh"] })).toMatch(/build-og-evergreen\.ts$/);
    const compact = registry.find((a) => a.id === "compact-logos")!;
    expect(compact.outputPaths).toEqual(["src/lib/logo-variants.generated.json"]);
    const compactCommand = (options: Record<string, unknown>) => phases(options).flatMap((p) => p.artifacts).find((a) => a.id === compact.id)?.command;
    expect(compactCommand({ bootstrap: true })).toMatch(/generate-compact-logos\.ts --map-only$/);
    expect(compactCommand({ check: true, only: ["compact-logos"] })).toMatch(/generate-compact-logos\.ts --check --map-only$/);
    expect(compactCommand({ buildLifecycles: ["post-refresh"] })).toMatch(/generate-compact-logos\.ts$/);
    expect(selectedIds({ bootstrap: true, includeHistory: true }).sort())
      .toEqual([...selectedIds({ bootstrap: true }), "docs-metadata", "sitemap-dates"].sort());
    expect(() => phases({ includeHistory: true })).toThrow(/--include-history requires --bootstrap/);
    expect(() => phases({ bootstrap: true, check: true, includeHistory: true })).toThrow(/--include-history requires --bootstrap/);
  });
});

describe("check-mode artifact selection", () => {
  it("excludes bootstrap projections only from automatic drift plans, not explicit checks", () => {
    const projections = [
      catalog, "postman", "openapi", "world-map", "mint-burn-conservation-runtime",
      "safety-score-v9-sharded-registries", "safety-score-v9-shock-coverage-measurements",
      "report-card-registry-fingerprint",
      "legacy-stablecoin-redirects", "stablecoin-client-registry", "entity-client-registry",
      "loan-collateral-exposure-index", "stablecoin-worker-full-catalog",
      projection, "depeg-event-search-data", "cemetery-dataset",
      "case-study-client-index", "llms-txt", "changelog-registry", "editorial-style",
      "social-preview-images", "compact-logos",
      "curated-annotations", "safety-score-v9-custody-entities",
      "safety-score-v9-incident-runtime", "safety-score-v9-lane-emitter-descriptors",
      manifest,
    ];
    expect(registry.filter((a) => a.ciDriftCheck === false).map((a) => a.id).sort())
      .toEqual([...projections].sort());
    expect(selectCheckableArtifactIds([...projections, "runbook-index", "safety-score-v9-evaluation-inputs"]))
      .toEqual(["runbook-index", "safety-score-v9-evaluation-inputs"]);
    for (const id of projections) {
      expect(registry.find((a) => a.id === id)).toMatchObject({ bootstrap: true, checkable: true });
      expect(selectedIds({ check: true, only: [id] })).toContain(id);
      expect(selectedIds({ bootstrap: true })).toContain(id);
    }
  });

  it("does not pull an unverifiable artifact in as a check-mode dependency", () => {
    const unverifiable = new Set(registry.filter((a) => a.checkable === false).map((a) => a.id));
    expect(selectedIds({ check: true }).filter((id) => unverifiable.has(id))).toEqual([]);
  });
});

// shortcut: guard require/computed/fs inputs when added.
function producerEdges(artifacts = registry, read = (file: string) => readFileSync(file, "utf8")) {
  const owner = (file: string) => artifacts.find((a) => a.outputPaths.some((p) =>
    file === p || file.startsWith(`${p}/`) || cachedGlobMatcher(p)(file)));
  const virtual = (file: string) => !!owner(relative(process.cwd(), file));
  const fs = {
    readFileSync,
    existsSync: (file: string) => virtual(file) || existsSync(file),
    statSync: (file: string) => virtual(file) ? { isFile: () => true } : statSync(file),
  };
  const errors: string[] = [];
  for (const a of artifacts) {
    const deps = new Set(a.dependsOn), seen = new Set<string>(), unused = new Set(a.importExceptions);
    for (const id of deps) artifacts.find((p) => p.id === id)?.dependsOn?.forEach((id) => deps.add(id));
    const walk = (file: string, chain: string[]) => {
      const p = owner(file);
      if (p) {
        const ex = a.importExceptions?.find((e) => e.outputPath === file);
        if (ex) {
          expect(ex.reason.trim()).not.toBe("");
          unused.delete(ex);
        } else if (!deps.has(p.id) || !(p.phase < a.phase)) {
          errors.push(`${a.id} phase ${a.phase}: ${chain.join(" -> ")} -> ${p.id} phase ${p.phase}`);
        }
        return;
      }
      if (seen.has(file) || !/\.[cm]?[jt]sx?$/.test(file)) return;
      seen.add(file);
      const parsed = collectModuleSpecifiers(read(file));
      if (parsed.unterminated || parsed.patterns.length) throw new Error(`Unsupported import: ${chain.join(" -> ")}`);
      for (const spec of parsed.specifiers) {
        // Avoid Vitest's package mocks.
        try {
          if (createRequire(resolve(file)).resolve(spec).includes("/node_modules/")) continue;
        } catch { /* Local alias. */ }
        const target = resolveModuleSpecifier(spec, file, { fs });
        if (target.kind === "unresolved") throw new Error([a.id, ...chain, target.reason].join(" -> "));
        if (target.kind === "file") walk(target.file, [...chain, target.file]);
      }
    };
    walk(a.script, [a.script]);
    if (a.id === manifest) {
      V9_SCORE_INPUT_DATA_PATHS.filter(owner).forEach((file) => walk(file, [a.script, file]));
    }
    expect([...unused], a.id).toEqual([]);
  }
  return errors;
}

describe("cold-output producer deps", () => {
  it("orders producers; consumes exceptions", () => {
    expect(producerEdges()).toEqual([]);
    expect(registry.find((a) => a.id === "sitemap-dates")).toMatchObject({ phase: 0, dependsOn: [] });
  });

  // Frozen closures: c21e7bb1b^, 323475db5^.
  it.each([[0, [], 2], [1, [catalog], 1], [1, [projection], 1]] as const)(
    "checks frozen sitemap phase %s", (phase, dependsOn, failures) => {
      const script = "scripts/maintenance/generate-sitemap-dates.ts";
      const errors = producerEdges([
        { id: "sitemap-dates", script, phase, dependsOn: [...dependsOn], outputPaths: [] },
        { script: "leaf.json", id: catalog, phase: 0, outputPaths: ["shared/data/stablecoins/coins.generated.json"] },
        { script: "leaf.json", id: projection, phase: 1, dependsOn: [catalog], outputPaths: ["src/generated/stablecoin-static-data.ts"] },
      ], () => 'import "@shared/data/stablecoins/coins.generated.json"; import "@/generated/stablecoin-static-data";');
      expect(errors).toHaveLength(failures);
      expect(errors.join()).toMatch(/sitemap-dates phase .*generate-sitemap-dates.* -> .* phase [01]/);
    },
  );
});

describe("stablecoin artifact bootstrap", () => {
  it("verifies restored bytes and regenerates equivalent inputs", () =>
    withTempRepo("prepared", {
      source: "good", "details/coin": "good",
      "build.mjs": 'import { copyFileSync } from "node:fs"; copyFileSync(import.meta.dirname + "/source", import.meta.dirname + "/details/coin");',
    }, async (root) => {
      const path = relative(process.cwd(), root);
      using _registry = vi.spyOn(automationRegistry, "selectGeneratedArtifacts").mockReturnValue([{
        id: relative(resolve(".cache/vitest-stablecoin-artifacts"), join(root, "test")),
        sourcePaths: [join(path, "source")], outputPaths: [join(path, "details")], script: join(path, "build.mjs"),
      }]);
      const detail = join(root, "details/coin");
      const stamp = join(root, "test.stamp");
      const key = "PHAROS_STABLECOIN_WORKSPACE_DIGEST";
      const prepared = digest();
      await withEnv(key, prepared, async () => {
        utimesSync(detail, 0, 0);
        await ensureFresh();
        expect(statSync(detail).mtimeMs).toBe(0);
        expect(existsSync(stamp)).toBe(false);
        writeFileSync(detail, "evil");
        utimesSync(detail, 0, 0);
        await ensureFresh();
        expect(digest()).toBe(prepared);
        rmSync(detail);
        await ensureFresh();
        expect(digest()).toBe(prepared);
        writeFileSync(join(root, "source"), "edit");
        await ensureFresh();
        expect(readFileSync(detail, "utf8")).toBe("edit");
      });
      rmSync(stamp);
      writeFileSync(join(root, "source"), "good");
      await withEnv(key, "", ensureFresh);
      expect(existsSync(stamp)).toBe(true);
      expect(digest()).toBe(prepared);
    }));

  const withTree = (run: (tree: ReturnType<typeof fixture>) => Promise<void>) =>
    withTempRepo("fresh", { "inputs/coin": "original", "outputs/coin": "stale" }, (root) => run(fixture(root)));

  function fixture(root: string) {
    const inputs = join(root, "inputs"), outputs = join(root, "outputs");
    const cachePath = join(root, "cache/fresh.stamp");
    return {
      source: join(inputs, "coin"), detail: join(outputs, "coin"), cachePath, lock: `${cachePath}.lock`,
      refresh: (build: () => void | Promise<void>) =>
        refreshArtifactsIfChanged({ inputPaths: [inputs], artifactPaths: [outputs], cachePath, build }),
    };
  }

  it("skips unchanged trees and rebuilds for source edits/deletions and missing/corrupt outputs", () =>
    withTree(async ({ source, detail, refresh }) => {
      utimesSync(dirname(detail), 0, 0);
      const build = vi.fn(() => writeFileSync(detail, existsSync(source) ? readFileSync(source) : "removed"));
      await refresh(build);
      await refresh(build);
      expect(build).toHaveBeenCalledTimes(1);

      writeFileSync(source, "edited");
      await refresh(build);
      expect(readFileSync(detail, "utf8")).toBe("edited");
      rmSync(source);
      await refresh(build);
      expect(readFileSync(detail, "utf8")).toBe("removed");
      rmSync(detail);
      await refresh(build);
      expect(existsSync(detail)).toBe(true);

      const previous = statSync(detail);
      writeFileSync(detail, "corrupt");
      utimesSync(detail, previous.atime, previous.mtime);
      await refresh(build);
      await refresh(build);
      expect(readFileSync(detail, "utf8")).toBe("removed");
      expect(build).toHaveBeenCalledTimes(5);
    }));

  it("admits one bootstrap and lets the waiter observe its output", () =>
    withTree(async ({ refresh, detail, lock }) => {
      rmSync(detail);
      const build = vi.fn(async () => {
        await new Promise((done) => setTimeout(done, 120));
        writeFileSync(detail, "built");
      });
      await Promise.all([refresh(build), refresh(build)]);
      expect(build).toHaveBeenCalledTimes(1);
      expect(existsSync(lock)).toBe(false);
    }));

  it("releases the lock without stamping failed or incoherent builds", () =>
    withTree(async ({ refresh, source, detail, cachePath, lock }) => {
      rmSync(detail);
      await expect(refresh(() => { throw new Error("invalid source"); })).rejects.toThrow("invalid source");
      expect(existsSync(cachePath)).toBe(false);
      expect(existsSync(lock)).toBe(false);
      await expect(refresh(() => writeFileSync(source, "edited while building"))).rejects.toThrow(/inputs changed during/);
      expect(existsSync(cachePath)).toBe(false);
      expect(existsSync(lock)).toBe(false);
    }));

  it("times out on a held lock without stealing it", () =>
    withTree(async ({ refresh, lock }) => {
      mkdirSync(lock, { recursive: true });
      const build = vi.fn();
      vi.useFakeTimers();
      try {
        const assertion = expect(refresh(build)).rejects.toThrow(/Timed out/);
        await vi.advanceTimersByTimeAsync(61_000);
        await assertion;
        expect(build).not.toHaveBeenCalled();
        expect(existsSync(lock)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }));
});

it("keeps every bootstrap and compile-input generated output untracked and gitignored", () => {
  const bootstrapArtifacts = automationRegistry.selectGeneratedArtifacts({ bootstrap: true, check: true }) as Artifact[];
  expect(bootstrapArtifacts.length).toBeGreaterThan(0);
  for (const artifact of bootstrapArtifacts) {
    expect(["compile-input", "post-refresh"]).toContain(artifact.buildLifecycle);
  }
  const compileInputArtifacts = registry.filter((artifact) => artifact.buildLifecycle === "compile-input");
  expect(compileInputArtifacts.length).toBeGreaterThan(0);
  for (const artifact of compileInputArtifacts) {
    if (artifact.requiresGitHistory !== true) {
      expect(artifact.bootstrap, `${artifact.id} compile-input must be bootstrap: true`).toBe(true);
      expect(artifact.ciDriftCheck, `${artifact.id} compile-input must be ciDriftCheck: false`).toBe(false);
    }
  }
  const outputs = [...new Set([...bootstrapArtifacts, ...compileInputArtifacts].flatMap((artifact) => artifact.outputPaths))].sort();
  const tracked = execFileSync("git", ["ls-files", "--", ...outputs], { encoding: "utf8" }).trim();
  expect(tracked).toBe("");
  for (const output of outputs) {
    const checkIgnore = spawnSync("git", ["check-ignore", "--quiet", "--", output], { encoding: "utf8" });
    expect(checkIgnore.status, `${output} must be gitignored`).toBe(0);
  }
  // Changed-input selection still maps inputs to both compile-input and tracked maintenance artifacts.
  expect(selectChangedGeneratedArtifactIds([
    "shared/data/safety-score-v9/mechanism-measurements/nested/fixture.summary.json",
  ])).toEqual(expect.arrayContaining([
    "safety-score-v9-shock-coverage-measurements",
    "safety-score-v9-evaluation-build",
  ]));
  expect(selectChangedGeneratedArtifactIds(["shared/lib/math.ts"])).toEqual(expect.arrayContaining([
    "safety-score-v9-evaluation-inputs",
    "safety-score-v9-evaluation-build",
  ]));
});

function withRoot(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "pharos-atomic-write-"));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("atomic artifact write", () => {
  it("replaces the destination with complete bytes and leaves no temporary", () => {
    withRoot((root) => {
      const destination = join(root, "coin.generated.json");
      writeFileSync(destination, "old");
      atomicWriteFileSync(destination, '{"complete":true}\n');
      expect(readFileSync(destination, "utf8")).toBe('{"complete":true}\n');
      expect(readdirSync(root)).toEqual(["coin.generated.json"]);
    });
  });

  it("preserves the destination, cleans only its temporary and keeps the original error when rename fails", () => {
    withRoot((root) => {
      // A directory occupies the destination path, so rename fails after the write succeeds.
      const destination = join(root, "occupied");
      mkdirSync(destination);
      writeFileSync(join(root, "unrelated.tmp"), "keep");
      expect(() => atomicWriteFileSync(destination, "new")).toThrow();
      expect(readdirSync(root).sort()).toEqual(["occupied", "unrelated.tmp"]);
    });
  });

  it("keeps the original error when the temporary cannot be written", () => {
    withRoot((root) => {
      expect(() => atomicWriteFileSync(join(root, "missing-dir", "x.json"), "new")).toThrow(/ENOENT/);
    });
  });
});

it("reports exact drift, repairs and rechecks, preserving runtime failures", async () => {
  const log = vi.fn();
  const argv = ["--check", "--only=runbook-index", "--fix", "--json"];
  const child = vi.fn().mockResolvedValueOnce({ status: 1, aborted: false, output: 'PHAROS_ARTIFACT_DRIFT=["docs/README.md"]' })
    .mockResolvedValue(0);
  expect((await runGeneratedArtifacts({ argv, env: { NODE_ENV: "test" }, log, runCommandImpl: child })).status).toBe(0);
  expect(child.mock.calls.map(([cmd]) => cmd.includes("--check"))).toEqual([true, false, true]);
  expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ repaired: true, drifted: [{
    id: "runbook-index", paths: ["docs/README.md"], checkCommand: "npm run check:generated-artifacts -- --only=runbook-index",
    repairCommand: "npm run generated:write -- --only=runbook-index",
  }] });
  child.mockReset().mockResolvedValue(1);
  expect((await runGeneratedArtifacts({ argv, env: { NODE_ENV: "test" }, log, runCommandImpl: child })).status).toBe(1);
  expect(child).toHaveBeenCalledTimes(1);
});

it("keeps empty automatic plans empty and rejects ambiguous selections", async () => {
  const child = vi.fn(async () => 0);
  for (const args of [["--changed", "--base=HEAD"], ["--staged", "--base=HEAD"], ["--changed", "--only=x"], ["--json", "--json"]]) {
    await expect(run(args, child)).rejects.toMatchObject({ exitCode: 2 });
  }
  await withTempRepo("selection", {}, async cwd => {
    execFileSync("git", ["init", "-q"], { cwd });
    await runGeneratedArtifacts({ argv: ["--staged"], cwd, runCommandImpl: child });
    expect(child).not.toHaveBeenCalled();
    mkdirSync(join(cwd, "docs"));
    writeFileSync(join(cwd, "docs/doc-ownership.json"), "{}");
    execFileSync("git", ["add", "."], { cwd });
    await runGeneratedArtifacts({ argv: ["--staged", "--check"], cwd, runCommandImpl: child });
    expect(child).toHaveBeenCalledWith(expect.stringContaining("generate-runbook-index"), expect.anything(), expect.anything());
  });
});

it("resolves literal require(), flags dynamic require/template imports, and disables uncacheable bootstrap stamps", () => {
  const virtualFs = (files: Record<string, string>) => ({
    existsSync: (target: string) => Object.keys(files).some((rel) => target.endsWith(`/${rel}`)),
    readFileSync: (target: string) => {
      const hit = Object.entries(files).find(([rel]) => target.endsWith(`/${rel}`));
      if (!hit) throw new Error(`missing ${target}`);
      return hit[1];
    },
    realpathSync: (target: string) => target,
    statSync: () => ({ isFile: () => true }) as ReturnType<typeof import("node:fs").statSync>,
  }) as unknown as NonNullable<Parameters<typeof resolveScriptImportClosure>[1]>["fs"];
  const literalReq = resolveScriptImportClosure(["a.ts"], {
    cwd: "/repo",
    fs: virtualFs({ "a.ts": 'const d = require("./dep.ts"); export { d };', "dep.ts": "export const x = 1;" }),
  });
  expect(literalReq.unresolved).toEqual([]);
  expect(literalReq.files).toEqual(["a.ts", "dep.ts"]);

  const dynamicReq = resolveScriptImportClosure(["a.ts"], {
    cwd: "/repo",
    fs: virtualFs({ "a.ts": "export const load = (p: string) => require(p);" }),
  });
  expect(dynamicReq.unresolved.length).toBeGreaterThan(0);

  const interpolatedImport = resolveScriptImportClosure(["a.ts"], {
    cwd: "/repo",
    fs: virtualFs({
      "a.ts": 'export const s = `prefix ${await import("./dep.ts")}`;',
      "dep.ts": "export const x = 1;",
    }),
  });
  expect(interpolatedImport.unresolved).toEqual([]);
  expect(interpolatedImport.files).toEqual(["a.ts", "dep.ts"]);

  const fromBinding = resolveScriptImportClosure(["a.ts"], {
    cwd: "/repo",
    fs: virtualFs({
      "a.ts": 'import { from } from "./dep.ts"; export { from };',
      "dep.ts": "export const from = 1;",
    }),
  });
  expect(fromBinding.unresolved).toEqual([]);
  expect(fromBinding.files).toEqual(["a.ts", "dep.ts"]);

  const commentedReq = resolveScriptImportClosure(["a.ts"], {
    cwd: "/repo",
    fs: virtualFs({
      "a.ts": 'const d = require /* local */ ("./dep.ts"); export { d };',
      "dep.ts": "export const x = 1;",
    }),
  });
  expect(commentedReq.unresolved).toEqual([]);
  expect(commentedReq.files).toEqual(["a.ts", "dep.ts"]);

  for (const id of ["safety-score-v9-evaluation-build", "editorial-style"]) {
    const entry = GENERATED_ARTIFACT_REGISTRY.find((artifact) => artifact.id === id) as { stampCacheable?: boolean } | undefined;
    expect(entry?.stampCacheable, id).toBe(false);
  }
});
