import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSafetyScoreV9ContagionProbe, createPriorityConcurrencyGate, createV9PolicyTestFixtures, EXPECTED_CONTAGION_INPUTS, measureV9Resource, resolveQueueConcurrency, runResourceChild, validateResourceSamples } from "../../src/lib/__tests__/safety-score-v9-resource-budget.test-support";
import { calibrateV9Resource } from "../calibrate-v9-resource";
// Static edge so any change in the contagion closure selects this tripwire.
import { createV9ContagionScenarioEvaluator } from "@shared/lib/safety-score-v9/contagion";
import { hasV9ContagionInput, V9_CONTAGION_BUNDLED_PREFIXES, V9_CONTAGION_HARNESS_PREFIXES, ResourcePolicySchema, loadResourcePolicy, validateResourcePolicy, type ResourceIdentity } from "../lib/v9-resource-policy";

// Resolved by dynamic variable (ADR-2) so Worker tsc does not traverse scripts/.
const CLASSIFIER_MODULE = "../../../scripts/ci/classify-deploy-changes";
const { hasV9ResourceImpact } = await import(CLASSIFIER_MODULE) as { hasV9ResourceImpact(files: readonly string[]): boolean };

const directories: string[] = [];
afterEach(() => { for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temporary = () => directories[directories.push(mkdtempSync(join(tmpdir(), "v9-resource-protocol-"))) - 1]!;

describe("V9 resource diagnostic failure modes", () => {
  it("rejects a retained test allocation and checks configured publication cycles", () => {
    const retained = new Array(100_000).fill("retention-probe");
    const m = process.memoryUsage();
    expect(validateResourceSamples([{ type: "phase", cycle: 0, phase: "module-initialized", before: m, after: m }], ["module-initialized"], { phaseLimitsBytes: { "module-initialized": 1 }, globalPostGcHeapBytes: Number.MAX_SAFE_INTEGER })).toContainEqual(expect.objectContaining({ reason: "phase-budget-exceeded" }));
    expect(retained).toHaveLength(100_000);
    expect(validateResourceSamples([], ["facts-compiled"])).toEqual([{ reason: "missing-phase", phase: "facts-compiled", cycle: 1 }, { reason: "missing-phase", phase: "facts-compiled", cycle: 2 }]);
    const s = { type: "phase" as const, cycle: 1, phase: "facts-compiled", before: m, after: m };
    expect(validateResourceSamples([s], ["facts-compiled"], undefined, [1])).toEqual([]);
    expect(validateResourceSamples([s], ["facts-compiled"])).toEqual([{ reason: "missing-phase", phase: "facts-compiled", cycle: 2 }]);
  });

  it("retains a readable report on construction failure, classifies crashes and denies network", async () => {
    const root = temporary();
    expect((await measureV9Resource(root, "compute", 1, "post-p2")).violations).toContainEqual(expect.objectContaining({ reason: "harness-error" }));
    expect(JSON.parse(readFileSync(join(root, ".tmp/safety-score-v9-resource/report.json"), "utf8"))).toMatchObject({ complete: false });
    const run = (name: string, code: string) => { const s = join(root, `${name}.mjs`); writeFileSync(s, code); return runResourceChild(root, s, {}, [], root, name); };
    expect(run("crash", "process.exit(7)")).toMatchObject({ status: 7, reasons: [{ reason: "child-failed", status: 7 }] });
    expect(run("network", "await fetch('https://example.invalid');")).toMatchObject({ status: 1, reasons: [{ reason: "child-failed", status: 1 }] });
    const stderr = readFileSync(join(root, "network.stderr"), "utf8");
    expect(stderr).toContain("worker-memory-network-denied");
    expect(stderr).not.toContain("ERR_MODULE_NOT_FOUND");
  });

  it("shares a measurement deadline across children and retains evidence before any build or child", async () => {
    const root = temporary();
    const pending = measureV9Resource(root, "compute", 1, "post-p2", { deadlineMs: 0 });
    const path = join(root, ".tmp/safety-score-v9-resource/report.json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ complete: false, runs: [] });
    expect((await pending).violations).toContainEqual(expect.objectContaining({ reason: "wall-timeout" }));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ complete: false, violations: [expect.objectContaining({ reason: "wall-timeout" })] });
    const script = join(root, "hang.mjs");
    writeFileSync(script, 'process.on("SIGTERM", () => {}); while (true) {}');
    const deadline = Date.now() + 100;
    expect(runResourceChild(root, script, {}, [], root, "hang", deadline).reasons).toEqual([{ reason: "wall-timeout" }]);
    const marker = join(root, "should-not-run");
    writeFileSync(script, `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`);
    expect(runResourceChild(root, script, {}, [], root, "expired", deadline).reasons).toEqual([{ reason: "wall-timeout" }]);
    expect(() => readFileSync(marker)).toThrow();
  });
});

describe("V9 Queue lane scheduling", () => {
  it("ranks gate work by priority then FIFO, closes on dispose and validates width", async () => {
    const started: string[] = [];
    const task = (label: string) => async () => { started.push(label); if (label === "top") throw new Error(label); };
    const gate = createPriorityConcurrencyGate(1, 1);
    const results = await Promise.allSettled([gate(1, task("low")), gate(3, task("top")), gate(2, task("mid")), gate(3, task("tie"))]);
    expect([started, results.map((r) => r.status)]).toEqual([["top", "tie", "mid", "low"], ["fulfilled", "rejected", "fulfilled", "fulfilled"]]);
    // Disposing before dispatch rejects waiting & future calls; disposing with an active task prevents queued work from starting.
    const idle = createPriorityConcurrencyGate(1, 20);
    const pendingIdle = idle(1, task("never-idle"));
    idle.dispose();
    await expect(pendingIdle).rejects.toThrow("v9-queue-gate-disposed");
    await expect(idle(1, task("after-dispose"))).rejects.toThrow("v9-queue-gate-disposed");
    let release!: () => void;
    const busy = createPriorityConcurrencyGate(1, 1);
    const first = busy(2, () => new Promise<void>((r) => { started.push("active"); release = r; }));
    await new Promise((r) => setTimeout(r, 15));
    const queued = busy(1, task("never-queued"));
    busy.dispose();
    await expect(queued).rejects.toThrow("v9-queue-gate-disposed");
    release();
    await first;
    await busy.drain();
    expect(started.filter((s) => s.startsWith("never") || s === "after-dispose")).toEqual([]);
    expect([undefined, "", "1", "8"].map((raw) => resolveQueueConcurrency(raw))).toEqual([4, 4, 1, 8]);
    for (const raw of ["0", "9", "2.5", " 3", "four"]) expect(() => resolveQueueConcurrency(raw), raw).toThrow("invalid-queue-concurrency");
  });
});

describe("V9 contagion input decision", () => {
  it("covers every input the nine-scenario probe bundles and matches harness/toolchain", () => {
    expect(typeof createV9ContagionScenarioEvaluator).toBe("function");
    const root = resolve(import.meta.dirname, "../../..");
    const inputs = buildSafetyScoreV9ContagionProbe(root, temporary()).inputs
      .map((i) => relative(root, i).replaceAll("\\", "/")).filter((i) => !i.startsWith("..") && !/(^|\/)node_modules\//.test(i));
    for (const expected of EXPECTED_CONTAGION_INPUTS) expect(inputs, expected).toContain(expected);
    expect(inputs.filter((i) => !hasV9ContagionInput([i]))).toEqual([]);
    expect(V9_CONTAGION_BUNDLED_PREFIXES.filter((p) => !inputs.some((i) => i.startsWith(p)))).toEqual([]);
    expect(V9_CONTAGION_HARNESS_PREFIXES.filter((p) => !/[/-]$/u.test(p) && !existsSync(resolve(root, p)))).toEqual([]);
    for (const f of ["worker/src/lib/__tests__/safety-score-v9-resource-budget.test.ts", "worker/scripts/lib/v9-resource-policy.ts",
      "worker/scripts/measure-v9-resource.ts", "scripts/build-data/build-safety-score-v9-sharded-registries.ts",
      "scripts/build-data/generate-safety-score-v9-incident-runtime.ts", "scripts/lib/safety-score-v9-incident-runtime.ts",
      "shared/lib/peg-score.ts", "shared/lib/report-card-evidence-journal.ts",
      "shared/data/stablecoins/coins.generated.json", "worker/src/test-helpers/v9-fixed-input.ts", "shared/lib/methodology-versions/safety-score.ts",
      "shared/data/business-calendars/physical.ts", "package.json", "package-lock.json", "worker/package-lock.json",
      "worker/wrangler.heavy.toml", "tsconfig.base.json", ".nvmrc"]) expect(hasV9ContagionInput([f]), f).toBe(true);
    expect(hasV9ContagionInput(["README.md", "src/app/page.tsx", "shared/lib/blacklist.ts",
      "shared/lib/methodology-versions/yield.generated.ts", "worker/scripts/lib/v9-resource-heavy-warm-probe.ts"])).toBe(false);
  });
});

describe("V9 resource lane selection", () => {
  it("selects the harness that builds and drives those children", () => {
    for (const f of ["worker/scripts/measure-v9-resource.ts", "scripts/maintenance/run-v9-resource-lane.ts",
      "worker/src/lib/__tests__/safety-score-v9-resource-fixture.test-support.ts", "worker/src/lib/__tests__/safety-score-v9-resource-probe.test-support.ts",
      "worker/src/lib/__tests__/safety-score-v9-resource-queue-probe.test-support.ts", "worker/src/lib/__tests__/safety-score-v9-resource-budget.test.ts"]) {
      expect(hasV9ResourceImpact([f]), f).toBe(true);
    }
  });
});

describe("V9 resource reviewed policy", () => {
  const { policyIdentity, validPolicy, invalidPolicies } = createV9PolicyTestFixtures();
  it("accepts only complete matching five-run evidence and never normalizes invalid ceilings", () => {
    expect(() => validateResourcePolicy(validPolicy(), policyIdentity)).not.toThrow();
    for (const invalid of invalidPolicies()) expect(() => validateResourcePolicy(invalid, policyIdentity)).toThrow();
    for (const key of ["node", "v8", "esbuild", "wrangler", "harnessRevision", "phaseManifest", "platform", "arch", "configSha256"] as const) {
      expect(() => validateResourcePolicy(validPolicy(), { ...policyIdentity, [key]: "mismatch" } as ResourceIdentity)).toThrow();
    }
    expect(() => validateResourcePolicy(validPolicy(), { ...policyIdentity, fixture: { ...policyIdentity.fixture, manifestSha256: "d".repeat(64) } })).toThrow("fixture");
  });

  it("allows only explicitly unqualified absence and automatically enforces a subsequently installed policy", () => {
    const path = join(temporary(), "policy.json");
    expect(() => loadResourcePolicy(path, policyIdentity)).toThrow();
    expect(loadResourcePolicy(path, policyIdentity, true)).toBeNull();
    writeFileSync(path, "{}");
    expect(() => loadResourcePolicy(path, policyIdentity, true)).toThrow();
    writeFileSync(path, JSON.stringify(validPolicy()));
    expect(loadResourcePolicy(path, policyIdentity, true)).toMatchObject(validPolicy());
    expect(() => loadResourcePolicy(path, { ...policyIdentity, node: "different-node" }, true)).toThrow("node");
  });

  it("calibrates only proposed output, preserves .ci bytes, and leaves one-run smoke unqualified", async () => {
    const root = temporary();
    mkdirSync(join(root, ".ci"));
    const checkedIn = join(root, ".ci/safety-score-v9-resource-budget.json");
    const original = `${JSON.stringify(validPolicy())}\n`;
    writeFileSync(checkedIn, original);
    const { fakeMeasure } = createV9PolicyTestFixtures();
    const qualified = await calibrateV9Resource(root, 5, fakeMeasure);
    expect(qualified.qualified).toBe(true);
    expect(() => ResourcePolicySchema.parse(qualified.policy)).not.toThrow();
    expect(readFileSync(checkedIn, "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(join(root, ".tmp/safety-score-v9-resource/proposed-policy.json"), "utf8"))).toEqual(qualified.policy);
    const smoke = await calibrateV9Resource(root, 1, fakeMeasure);
    expect(smoke.qualified).toBe(false);
    expect(() => ResourcePolicySchema.parse(smoke.policy)).toThrow();
    expect(readFileSync(checkedIn, "utf8")).toBe(original);
  });
});
