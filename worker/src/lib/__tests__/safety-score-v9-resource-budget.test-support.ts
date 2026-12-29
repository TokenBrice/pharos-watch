import { workerCatalogProbePlugin } from "../../../../scripts/lib/worker-catalog-probe.mts";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { hostname, release } from "node:os";
import { GLOBAL_HEAP_BYTES, RESOURCE_HARNESS_REVISION, RESOURCE_PHASES, loadResourcePolicy, type ResourcePolicy, type ResourceIdentity } from "../../../scripts/lib/v9-resource-policy";
import ts from "typescript";
import { buildSync } from "esbuild";
import { z } from "zod";
import type * as Esbuild from "esbuild";
import type { BuildOptions, Plugin } from "esbuild";
import { parseAssignments, unquote } from "../../../../scripts/lib/wrangler-toml.mjs";
import { resourceChildEnvironment } from "./safety-score-v9-resource-env.test-support";

export type ResourceProfile = "compute" | "heavy-warm";
export type PhaseManifest = "post-p2";
export { RESOURCE_HARNESS_REVISION };
export const PHASE_MANIFESTS = { "post-p2": RESOURCE_PHASES };
export const RESOURCE_MEASUREMENT_DEADLINE_MS = 300_000;
const DEADLINE_ERROR = "overall-resource-measurement-deadline-exceeded";
class ResourceWallTimeout extends Error {
  constructor() { super(DEADLINE_ERROR); }
}
/** Rethrows after every sibling settled, preferring the shared wall-timeout verdict. */
function throwFirstRejection(outcomes: readonly PromiseSettledResult<unknown>[]) {
  const reasons = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
  if (reasons.length) throw reasons.find((reason) => reason instanceof ResourceWallTimeout) ?? reasons[0];
}
export function readHeavyProbeBuildSettings(root: string) {
  const path = resolve(root, "worker/wrangler.heavy.toml");
  const source = readFileSync(path, "utf8");
  const assignments = parseAssignments(source);
  function required(section: string, key: string) {
    const found = assignments.filter((item) => item.section === section && item.key === key);
    if (found.length !== 1) throw new Error(`invalid-build-setting:${section}.${key}`);
    return found[0].value;
  }
  function booleanSetting(key: string) {
    const value = required("root", key);
    if (value !== "true" && value !== "false") throw new Error(`invalid-build-setting:${key}`);
    return value === "true";
  }
  const aliasValue = unquote(required("alias", "#pharos-full-catalog"));
  if (!aliasValue) throw new Error("invalid-build-setting:catalog-alias");
  return {
    configSha256: createHash("sha256").update(source).digest("hex"),
    minify: booleanSetting("minify"), keepNames: booleanSetting("keep_names"),
    alias: { "#pharos-full-catalog": resolve(dirname(path), aliasValue) },
    plugins: [workerCatalogProbePlugin],
    platform: "browser" as const, conditions: ["workerd", "worker", "browser"], target: "es2024",
    mainFields: ["browser", "module", "main"],
  };
}

type Site = { file: string; fn: string; phase: string; kind: "variable" | "call" | "return" | "assignment"; name: string; before?: boolean; contains?: string; argument?: string };
// Structural hooks are deliberately fail-closed: a renamed/duplicated statement is a protocol revision.
function phaseSite(file: string, fn: string, phase: string, kind: Site["kind"], name: string, options: Pick<Site, "before" | "contains" | "argument"> = {}): Site {
  return { file, fn, phase, kind, name, ...options };
}

function phasesIn(file: string, fn: string) {
  return (phase: string, kind: Site["kind"], name: string, options?: Pick<Site, "before" | "contains" | "argument">) =>
    phaseSite(file, fn, phase, kind, name, options);
}

const cronSites = phasesIn("worker/src/cron/compute-safety-score-v9.ts", "computeSafetyScoreV9");
const acceptedBaselineSites = phasesIn("worker/src/lib/safety-score-v9/accepted-projection-readers.ts", "loadSafetyScoreV9AcceptedBaselineState");
const publicationSites = phasesIn("worker/src/lib/safety-score-v9/publication-runner.ts", "runSafetyScoreV9Publication");
const candidateSites = phasesIn("worker/src/lib/safety-score-v9/candidate.ts", "buildSafetyScoreV9CandidatePipeline");
const codecSites = phasesIn("worker/src/lib/safety-score-v9/publication-codec.ts", "admitAndSerializeSafetyScoreV9Publication");
const archiveSites = phasesIn("worker/src/lib/safety-score-v9/capture-archive.ts", "archiveSafetyScoreCapture");

const SITES: Site[] = [
  cronSites("native-envelope-loaded", "variable", "caches"),
  phaseSite("worker/src/lib/report-cards-fixed-input-cache-codec.ts", "parseFixedInputCacheEntry", "native-inflate-decoded", "variable", "payloadText"),
  cronSites("native-input-decoded", "variable", "fixedInput"),
  cronSites("enrichment-loaded", "variable", "evidenceJournalById"),
  acceptedBaselineSites("accepted-baseline-row-loaded", "variable", "row"),
  acceptedBaselineSites("accepted-baseline-parsed", "variable", "state"),
  publicationSites("accepted-baseline-ready", "variable", "acceptedPublication"),
  candidateSites("extension-built", "variable", "extension"),
  candidateSites("facts-compiled", "variable", "compiledFacts"),
  candidateSites("evaluation-complete", "variable", "projected"),
  phaseSite("worker/src/lib/safety-score-v9/candidate.ts", "publishEvaluatedCandidate", "candidate-finalized", "variable", "candidate"),
  publicationSites("gate-assessed", "variable", "assessment", { contains: "assessV9PublicationWithFallback(" }),
  publicationSites("replay-serialized", "assignment", "replayCaptureValue"),
  phaseSite("worker/src/lib/safety-score-v9/publication-store.ts", "persistSafetyScoreV9Publication", "score-index-serialized", "assignment", "scoreIndexValue"),
  phaseSite("worker/src/lib/safety-score-v9/publication-store.ts", "persistSafetyScoreV9Publication", "publication-committed", "call", "executeAtomicBatch"),
  phaseSite("worker/src/lib/safety-score-v9/publication-lifecycle-helpers.ts", "settleSafetyScoreV9Candidate", "alert-envelope-projected", "call", "persistAlertEnvelopeBestEffort"),
  publicationSites("journal-complete", "variable", "journal", { contains: 'outcome: "accepted"' }),
  archiveSites("archive-string-built", "variable", "value"),
  archiveSites("archive-upload-pending", "variable", "upload"),
];

const COMPUTE_SITES: Site[] = [
  ...SITES,
  codecSites("store-admitted", "variable", "publication"),
  codecSites("publication-gzip-complete", "variable", "compressed"),
];

const QUEUE_SITES: Site[] = [
  phaseSite("worker/src/lib/safety-score-v9/fact-set.ts", "compileAssetOutcome", "asset-compiled", "variable", "parsed"),
  phaseSite("shared/lib/safety-score-v9/evaluate-asset.ts", "evaluateV9Asset", "evaluate", "variable", "gapIndex", { argument: "asset.assetId" }),
  phaseSite("worker/src/lib/safety-score-v9/chunked-eval-pipeline.ts", "prepareV9Commit", "queue-candidate", "variable", "assembled"),
  phaseSite("worker/src/lib/safety-score-v9/chunked-eval-plan.ts", "assembleV9ChunkedCandidate", "queue-commit-summaries", "assignment", "input.chunkSummaries.length", { before: true }),
  phaseSite("worker/src/lib/safety-score-v9/chunked-eval-plan.ts", "assembleV9ChunkedCandidate", "queue-commit-shards", "variable", "cards"),
  phaseSite("worker/src/lib/safety-score-v9/publication-materialization.ts", "retryPendingSafetyScoreV9PublicMaterialization", "queue-materialize-decoded", "variable", "publication"),
  phaseSite("worker/src/lib/report-cards-v9-materialization.ts", "materializeV9AcceptedPublication", "queue-materialize-staged", "assignment", "staged"),
  { file: "worker/src/lib/safety-score-v9/chunked-eval-store.ts", fn: "encodeV9EvalChunkParts", phase: "queue-staging-encoded", kind: "return", name: "parts", before: true,
    argument: '{ jsonBytes: json.byteLength, fixedInput: value !== null && typeof value === "object" && "fixedInput" in value, rowBytes: Math.max(...parts.map(part => part.payloadBytes)) }' },
  ...COMPUTE_SITES.filter((site) => ["publication-gzip-complete", "publication-committed"].includes(site.phase)),
];
function instrumentation(root: string, sites = COMPUTE_SITES): Plugin {
  const counts = new Map(sites.map((site) => [site.phase, 0]));
  return {
    name: "pharos-resource-phases",
    setup(build) {
      build.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
        const selected = sites.filter((site) => path === resolve(root, site.file));
        if (!selected.length) return;
        const source = readFileSync(path, "utf8");
        const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const insertions: Array<{ at: number; text: string }> = [];
        function visit(node: ts.Node) {
          for (const site of selected) {
            let parent: ts.Node | undefined = node.parent;
            let fn = "";
            while (parent) {
              if (ts.isFunctionDeclaration(parent) && parent.name) { fn = parent.name.text; break; }
              parent = parent.parent;
            }
            if (fn !== site.fn) continue;
            let matches = false;
            if (site.kind === "variable" && ts.isVariableStatement(node)) matches = node.declarationList.declarations.some((item) =>
              ts.isIdentifier(item.name) ? item.name.text === site.name
                : item.name.elements.some((element) => ts.isBindingElement(element) && element.name.getText(ast) === site.name));
            if (site.kind === "call" && ts.isExpressionStatement(node)) {
              let expression = node.expression;
              if (ts.isAwaitExpression(expression)) expression = expression.expression;
              matches = ts.isCallExpression(expression) && expression.expression.getText(ast) === site.name;
            }
            if (site.kind === "return" && ts.isReturnStatement(node)) matches = node.expression?.getText(ast) === site.name;
            if (site.kind === "assignment" && ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)) matches = node.expression.left.getText(ast) === site.name && node.expression.right.getText(ast) !== '""';
            if (!matches || (site.contains && !node.getText(ast).includes(site.contains))) continue;
            counts.set(site.phase, counts.get(site.phase)! + 1);
            insertions.push({ at: site.before ? node.getStart(ast) : node.end, text: `;globalThis.__pharosResourcePhase(${JSON.stringify(site.phase)}${site.argument ? `, ${site.argument}` : ""});` });
          }
          ts.forEachChild(node, visit);
        }
        visit(ast);
        let contents = source;
        for (const insertion of insertions.sort((a, b) => b.at - a.at)) contents = contents.slice(0, insertion.at) + insertion.text + contents.slice(insertion.at);
        return { contents, loader: "ts" };
      });
      build.onEnd(() => {
        const invalid = [...counts].filter(([, count]) => count !== 1);
        if (invalid.length) throw new Error(`phase-transform-mismatch:${JSON.stringify(invalid)}`);
      });
    },
  };
}

// One measured bundle serves both the live and natural children. The probe hook
// is compiled in but inert unless the live child opts in, so the natural 128 MiB
// child executes no forced GC or phase append.
const OBSERVER_BANNER = `import { appendFileSync as __resourceAppend } from 'node:fs';
globalThis.__pharosResourcePhase = (phase) => {
  if (process.env.PHAROS_RESOURCE_INSTRUMENTATION !== '1') return;
  if (typeof globalThis.gc !== 'function') throw new Error('forced-gc-unavailable');
  const before = process.memoryUsage(); globalThis.gc(); const after = process.memoryUsage();
  __resourceAppend(process.env.PHAROS_RESOURCE_OUTPUT, JSON.stringify({type:'phase',phase,cycle:globalThis.__pharosResourceCycle ?? 0,before,after})+'\\n');
};`;
export function assertResourceProbeCatalog(metafile: Esbuild.Metafile, packedLoader: string) {
  const loader = packedLoader.replaceAll("\\", "/");
  const inputs = Object.keys(metafile.inputs).map((input) => input.replaceAll("\\", "/"));
  if (!inputs.includes(loader) || !Object.values(metafile.inputs).some((input) =>
    input.imports.some((edge) => edge.original === "#pharos-full-catalog" && !edge.external && edge.path.replaceAll("\\", "/") === loader))) {
    throw new Error("catalog-alias-not-packed-worker-loader");
  }
}

export async function buildResourceProbe(
  root: string,
  directory: string,
  mode: "live" | "hard-cap" | "setup" | "queue",
  profile: ResourceProfile = "compute",
  options?: { shouldWrite?: () => boolean },
) {
  const require = createRequire(resolve(root, "package.json"));
  const wranglerRequire = createRequire(require.resolve("wrangler"));
  const esbuild = wranglerRequire("esbuild") as typeof Esbuild;
  const settings = readHeavyProbeBuildSettings(root);
  const { configSha256: _configSha256, ...buildSettings } = settings;
  const outfile = resolve(directory, `${mode}.mjs`);
  // Diagnostic heavy-warm prep lives outside the measured compute closure.
  const entry = mode !== "setup" && mode !== "queue" && profile === "heavy-warm"
    ? "worker/scripts/lib/v9-resource-heavy-warm-probe.ts"
    : `worker/src/lib/__tests__/safety-score-v9-resource-${mode === "setup" ? "fixture" : mode === "queue" ? "queue-probe" : "probe"}.test-support.ts`;
  const result = await esbuild.build({
    absWorkingDir: root, entryPoints: [resolve(root, entry)],
    outfile, write: false, bundle: true, metafile: true, format: "esm", ...buildSettings,
    external: ["node:*"], tsconfig: resolve(root, "tsconfig.json"), logLevel: "silent",
    banner: { js: `globalThis.__zod_globalConfig = { jitless: true };\n${mode === "live" ? OBSERVER_BANNER : ""}` },
    plugins: [
      ...buildSettings.plugins,
      ...(mode === "live" ? [instrumentation(root)] : []),
      ...(mode === "queue" ? [instrumentation(root, QUEUE_SITES)] : []),
      {
        // Probe-only: monolithic compute (guard, setup, queue parity) admits up to the
        // probe's active cap (450; queue probe 640) while production "off" stays at 397 (A6).
        name: "resource-probe-capacity-caps",
        setup(build) {
          const rewrite = (path: string, caps: Record<string, string>) => {
            const missing = new Set(Object.keys(caps));
            const contents = readFileSync(path, "utf8").replace(/\b(SAFETY_SCORE_V9_\w+_MAX_ASSETS) = \d+;/gu,
              (match, name: string) => missing.delete(name) ? `${name} = ${caps[name]};` : match);
            if (missing.size) throw new Error(`Resource probe missing ${[...missing].join(", ")}`);
            return { contents, loader: "ts" as const };
          };
          build.onLoad({ filter: /safety-score-v9[/\\]resource-budget\.ts$/ }, ({ path }) => rewrite(path,
            { SAFETY_SCORE_V9_MONOLITHIC_ACTIVE_MAX_ASSETS: "SAFETY_SCORE_V9_ACTIVE_MAX_ASSETS" }));
          if (mode === "queue") build.onLoad({ filter: /safety-score-v9-capacity-limits\.ts$/ }, ({ path }) => rewrite(path,
            { SAFETY_SCORE_V9_CATALOG_MAX_ASSETS: "640", SAFETY_SCORE_V9_ACTIVE_MAX_ASSETS: "SAFETY_SCORE_V9_CATALOG_MAX_ASSETS" }));
        },
      } satisfies Plugin,
    ],
  } as BuildOptions);
  const metafile = result.metafile!;
  const loader = relative(root, settings.alias["#pharos-full-catalog"]);
  assertResourceProbeCatalog(metafile, loader);
  if (mode === "live" || mode === "hard-cap") {
    for (const input of Object.keys(metafile.inputs)) {
      if (/resource-fixture|full-registry-input|latest-schema-sqlite/.test(input)) throw new Error(`setup-import-in-measured-graph:${input}`);
    }
  }
  const output = result.outputFiles?.[0];
  if (!output) throw new Error(`missing-resource-probe-output:${mode}`);
  if (options?.shouldWrite && !options.shouldWrite()) throw new ResourceWallTimeout();
  writeFileSync(outfile, output.contents);
  writeFileSync(resolve(directory, `${mode}.metafile.json`), JSON.stringify(metafile));
  return { outfile, sha256: createHash("sha256").update(output.contents).digest("hex"), esbuildVersion: esbuild.version, settings, inputs: Object.keys(metafile.inputs), wranglerVersion: require("wrangler/package.json").version as string };
}

export type ResourceViolation = { reason: string; [key: string]: unknown };
const MemorySchema = z.object({ heapUsed: z.number().nonnegative(), heapTotal: z.number().nonnegative(), rss: z.number().nonnegative(), external: z.number().nonnegative(), arrayBuffers: z.number().nonnegative() });
const SampleSchema = z.object({
  type: z.enum(["start", "phase", "progress", "cycle-start", "cycle-result", "complete", "failure"]),
  cycle: z.number().int().nonnegative().default(0), phase: z.string().optional(),
  before: MemorySchema.optional(), after: MemorySchema.optional(),
  metadata: z.object({ publication: z.object({ publicationGenerationId: z.string().optional() }).passthrough().optional() }).passthrough().optional(),
  archives: z.array(z.object({ cycle: z.number(), key: z.string(), bytes: z.number(), sha256: z.string() })).optional(),
}).passthrough();
type ResourceSample = z.infer<typeof SampleSchema>;
type ChildResult = { status: number | null; signal: NodeJS.Signals | null; error: string | null; reasons: ResourceViolation[] };
type ModeResult = ChildResult & {
  phaseMaxima: Record<string, { samples: number; postGcHeapBytes: number; beforeGcHeapBytes: number } | null>;
  cycles: ResourceSample[]; archives: ResourceSample["archives"] | null;
};
type RunResult = { run: number; violations: ResourceViolation[]; live?: ModeResult; "hard-cap"?: ModeResult };
export type ResourceReport = Record<string, unknown> & { complete?: boolean; identity?: ResourceIdentity; runs: RunResult[]; violations: ResourceViolation[] };
export function validateResourceSamples(samples: ResourceSample[], phases: readonly string[], policy?: Pick<ResourcePolicy, "phaseLimitsBytes" | "globalPostGcHeapBytes">, cycles: readonly number[] = [1, 2]): ResourceViolation[] {
  const violations: ResourceViolation[] = [];
  for (const phase of phases) {
    const matching = samples.filter((sample) => sample.type === "phase" && sample.phase === phase);
    const required = phase === "module-initialized" ? [0] : phase === "prep-complete" ? [1] : cycles;
    for (const cycle of required) if (!matching.some((sample) => sample.cycle === cycle)) violations.push({ reason: "missing-phase", phase, cycle });
    for (const sample of matching) {
      if (!sample.after || !sample.before) { violations.push({ reason: "invalid-phase-sample", phase }); continue; }
      if (policy && (!Number.isFinite(policy.phaseLimitsBytes[phase]) || sample.after.heapUsed > policy.phaseLimitsBytes[phase])) violations.push({ reason: "phase-budget-exceeded", phase, observed: sample.after.heapUsed, limit: policy.phaseLimitsBytes[phase] ?? null });
      if (policy && sample.after.heapUsed > policy.globalPostGcHeapBytes) violations.push({ reason: "global-live-budget-exceeded", phase });
    }
  }
  return violations;
}
const OFFLINE_PRELOAD = new URL("../../../scripts/lib/v9-resource-offline.mjs", import.meta.url).href;
const CHILD_OUTPUT_LIMIT = 16 * 1024 * 1024;

function childReport(
  directory: string,
  name: string,
  result: Omit<ChildResult, "reasons">,
  stdout: string,
  stderr: string,
  timedOut: boolean,
  overflow = false,
): ChildResult {
  const { status, signal } = result;
  writeFileSync(resolve(directory, `${name}.stderr`), stderr);
  writeFileSync(resolve(directory, `${name}.stdout`), stdout);
  const reasons: ResourceViolation[] = [];
  if (timedOut) reasons.push({ reason: "wall-timeout" });
  else if (signal || /heap out of memory|Reached heap limit|Allocation failed/i.test(stderr)) reasons.push({ reason: "child-oom-or-signal", signal });
  else if (status !== 0 || overflow) reasons.push({ reason: "child-failed", status });
  return { ...result, reasons };
}

function timedOutBeforeSpawn(): ChildResult {
  return { status: null, signal: null, error: DEADLINE_ERROR, reasons: [{ reason: "wall-timeout" }] };
}

export function runResourceChild(root: string, entry: string, protocol: Record<string, string>, flags: string[], directory: string, name: string, deadline = Date.now() + RESOURCE_MEASUREMENT_DEADLINE_MS) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return timedOutBeforeSpawn();
  const result = spawnSync(process.execPath, ["--import", OFFLINE_PRELOAD, ...flags, entry], { cwd: root, env: resourceChildEnvironment(protocol), encoding: "utf8", timeout: Math.min(300_000, remaining), killSignal: "SIGKILL", maxBuffer: CHILD_OUTPUT_LIMIT });
  return childReport(directory, name, {
    status: result.status, signal: result.signal, error: result.error?.message ?? null,
  }, result.stdout ?? "", result.stderr ?? "", !!result.error && "code" in result.error && result.error.code === "ETIMEDOUT");
}

const activeResourceChildren = new Set<ChildProcess>();
/** Suite teardown: SIGKILL every spawned child until none remain before the directory goes. */
export async function killActiveResourceChildren(): Promise<void> {
  while (activeResourceChildren.size > 0) {
    const batch = [...activeResourceChildren];
    await Promise.all(batch.map((childProcess) => new Promise<void>((resolveClosed) => {
      if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
        activeResourceChildren.delete(childProcess);
        resolveClosed();
        return;
      }
      const done = () => { activeResourceChildren.delete(childProcess); resolveClosed(); };
      childProcess.once("close", done);
      childProcess.once("error", done);
      childProcess.kill("SIGKILL");
    })));
  }
}

/** Async twin of runResourceChild so the live and natural children can overlap. */
export function runResourceChildAsync(root: string, entry: string, protocol: Record<string, string>, flags: string[], directory: string, name: string, deadline = Date.now() + RESOURCE_MEASUREMENT_DEADLINE_MS): Promise<ChildResult> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(timedOutBeforeSpawn());
  return new Promise((resolveChild) => {
    const childProcess = spawn(process.execPath, ["--import", OFFLINE_PRELOAD, ...flags, entry], { cwd: root, env: resourceChildEnvironment(protocol), stdio: ["ignore", "pipe", "pipe"] });
    activeResourceChildren.add(childProcess);
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; childProcess.kill("SIGKILL"); }, Math.min(300_000, remaining));
    childProcess.stdout.on("data", (chunk: Buffer) => { if (stdout.length < CHILD_OUTPUT_LIMIT) stdout += chunk.toString(); else overflow = true; });
    childProcess.stderr.on("data", (chunk: Buffer) => { if (stderr.length < CHILD_OUTPUT_LIMIT) stderr += chunk.toString(); else overflow = true; });
    const finish = (status: number | null, signal: NodeJS.Signals | null, error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeResourceChildren.delete(childProcess);
      resolveChild(childReport(directory, name, { status, signal, error }, stdout, stderr, timedOut, overflow));
    };
    childProcess.on("error", (error) => finish(null, null, error.message));
    childProcess.on("close", (status, signal) => finish(status, signal, null));
  });
}

/** Best-effort LPT gate: highest registered priority first, FIFO among ties. */
export function createPriorityConcurrencyGate(limit: number, batchWindowMs = 20) {
  let active = 0;
  let disposed = false;
  let timer: NodeJS.Timeout | undefined;
  const activeTasks = new Set<Promise<unknown>>();
  const waiters: Array<{ priority: number; start: () => void; cancel: (error: Error) => void }> = [];
  function dispatch() {
    if (disposed) return;
    while (active < limit && waiters.length) {
      let best = 0;
      for (let index = 1; index < waiters.length; index += 1) if (waiters[index].priority > waiters[best].priority) best = index;
      active += 1;
      waiters.splice(best, 1)[0].start();
    }
  }
  async function run<T>(priority: number, work: () => Promise<T>): Promise<T> {
    if (disposed) throw new Error("v9-queue-gate-disposed");
    await new Promise<void>((start, cancel) => {
      waiters.push({ priority, start, cancel });
      if (timer) return;
      // The first idle submission waits one window so concurrently registered tests are all ranked.
      if (active === 0) timer = setTimeout(() => { timer = undefined; dispatch(); }, batchWindowMs);
      else dispatch();
    });
    const task = Promise.resolve().then(work);
    activeTasks.add(task);
    try {
      return await task;
    } finally {
      activeTasks.delete(task);
      active -= 1;
      dispatch();
    }
  }
  return Object.assign(run, {
    dispose() {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      const error = new Error("v9-queue-gate-disposed");
      for (const waiter of waiters.splice(0)) waiter.cancel(error);
    },
    async drain() {
      while (activeTasks.size > 0) await Promise.allSettled([...activeTasks]);
    },
  });
}

/** Queue lane width; invalid explicit values fail closed instead of silently widening. */
export function resolveQueueConcurrency(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 4;
  if (!/^[1-8]$/u.test(raw)) throw new Error(`invalid-queue-concurrency:${JSON.stringify(raw)} (expected integer 1..8)`);
  return Number(raw);
}

const QUEUE_CHILD_LIMIT_MS = 180_000;
const PARITY_CHILD_LIMIT_MS = 120_000;
const FAILURE_TAIL_BYTES = 64 * 1024;
// Longest-processing-time first: every 128 MiB Queue child outranks every 512 MiB parity child.
const QUEUE_PRIORITY: Record<string, number> = { "343-commit-expiry-default": 280, "343-eval-default": 270, "560-none-default": 260, "450-none-640": 255, "343-none-default": 240 };
const PARITY_PRIORITY: Record<string, number> = { "560-none-default": 140, "450-none-640": 135, "343-commit-expiry-default": 130, "343-eval-default": 125, "343-none-default": 120 };

function readTail(path: string): Buffer {
  try { return readFileSync(path).subarray(-FAILURE_TAIL_BYTES); } catch { return Buffer.alloc(0); }
}
function telemetryLine(directory: string, name: string, prefix: string): Record<string, unknown> | null {
  const line = readTail(resolve(directory, `${name}.stdout`)).toString().split("\n").find((candidate) => candidate.startsWith(`${prefix}: `));
  try { return line ? JSON.parse(line.slice(prefix.length + 2)) : null; } catch { return null; }
}

/**
 * Queue-lane setup for the Vitest suite: validated gate width, cached latest-schema
 * template, instrumented probe bundle, and a lazy suite deadline started on first Queue cohort.
 */
export async function prepareV9QueueLane(root: string, directory: string, describeTimeoutMs: number) {
  const concurrency = resolveQueueConcurrency(process.env.PHAROS_V9_QUEUE_CONCURRENCY);
  const schema = await import("@shared/test-utils/latest-schema-sqlite");
  const template = resolve(directory, "queue-template.sqlite");
  writeFileSync(template, schema.readLatestSchemaTemplateCache(schema.latestSchemaTemplateCachePath(schema.latestSchemaTemplateKey())) ?? schema.buildLatestSchemaTemplate());
  const { outfile: probe } = await buildResourceProbe(root, directory, "queue");
  return { root, directory, template, probe, gate: createPriorityConcurrencyGate(concurrency), describeTimeoutMs, suiteDeadlineMs: null as number | null };
}

/**
 * Runs one Queue cohort and its monolithic parity child as independent gated children
 * (each seeds its own DB; kill guards start on dispatch), then writes one parent-owned
 * telemetry record so failed cohorts and parity timings always reach the lane artifact.
 */
export async function runV9QueueParityCohort(lane: Awaited<ReturnType<typeof prepareV9QueueLane>>, count: number, escalation: string, catalog: string) {
  const { root, probe, template, directory, gate } = lane;
  // Start the Queue deadline when the Queue suite actually begins (after solo contagion in --part=all).
  const suiteDeadlineMs = (lane.suiteDeadlineMs ??= Date.now() + lane.describeTimeoutMs - 15_000);
  const cohort = `${count}-${escalation}-${catalog}`;
  const name = `queue-${cohort}`;
  const protocol = {
    PHAROS_QUEUE_TEMPLATE: template, PHAROS_QUEUE_ASSETS: String(count),
    ...(catalog === "default" ? {} : { PHAROS_QUEUE_CATALOG: catalog }),
    PHAROS_QUEUE_ESCALATION: escalation,
    PHAROS_QUEUE_DB: resolve(directory, `${name}-queue.sqlite`), PHAROS_QUEUE_MONO_DB: resolve(directory, `${name}-mono.sqlite`),
  };
  const children = [
    { kind: "queue", child: name, priority: QUEUE_PRIORITY[cohort] ?? 0, limitMs: QUEUE_CHILD_LIMIT_MS, flags: ["--max-old-space-size=128", "--max-semi-space-size=2"] },
    { kind: "parity", child: `${name}-parity`, priority: PARITY_PRIORITY[cohort] ?? 0, limitMs: PARITY_CHILD_LIMIT_MS, flags: ["--max-old-space-size=512"] },
  ] as const;
  const outcomes = await Promise.allSettled(children.map(({ kind, child, priority, limitMs, flags }) => gate(priority, () =>
    runResourceChildAsync(root, probe, { ...protocol, PHAROS_QUEUE_MODE: kind }, [...flags], directory, child,
      Math.min(Date.now() + limitMs, suiteDeadlineMs)))));
  const [queue, parity] = children.map(({ kind, child }, index) => {
    const outcome = outcomes[index];
    const result = outcome.status === "fulfilled" ? outcome.value : null;
    const telemetry = telemetryLine(directory, child, `${kind}-telemetry`);
    if (telemetry) console.info(`${kind}-telemetry: ${JSON.stringify(telemetry)}`);
    const status = result?.status ?? null;
    const error = outcome.status === "rejected" ? String(outcome.reason) : result?.error ?? null;
    return { child, status, signal: result?.signal ?? null, telemetry, stderr: `${error ?? ""}${readTail(resolve(directory, `${child}.stderr`)).toString()}` };
  });
  const queueSha = typeof queue.telemetry?.sha === "string" ? queue.telemetry.sha : null;
  const paritySha = typeof parity.telemetry?.sha === "string" ? parity.telemetry.sha : null;
  const shaMatch = queueSha !== null && queueSha === paritySha;
  const failureDirectory = process.env.PHAROS_V9_RESOURCE_FAILURE_DIR;
  if (failureDirectory) {
    for (const side of [queue, parity]) {
      if (side.status === 0 && side.telemetry && shaMatch) continue;
      try {
        mkdirSync(failureDirectory, { recursive: true });
        for (const stream of ["stdout", "stderr"]) writeFileSync(resolve(failureDirectory, `${side.child}.${stream}`), readTail(resolve(directory, `${side.child}.${stream}`)));
      } catch { /* Forensic copy is best-effort; the assertion below still fails the cohort. */ }
    }
  }
  const telemetryPath = process.env.PHAROS_V9_RESOURCE_QUEUE_TELEMETRY;
  if (telemetryPath) {
    appendFileSync(telemetryPath, `${JSON.stringify({
      ...(queue.telemetry ?? {}), cohort, count, escalation,
      queueStatus: queue.status, queueSignal: queue.signal, parityStatus: parity.status, paritySignal: parity.signal,
      parityMs: parity.telemetry?.parityMs ?? null, paritySha, shaMatch,
      missingTelemetry: !queue.telemetry || !parity.telemetry,
    })}\n`);
  }
  return { queue, parity, queueSha, paritySha };
}

export async function measureV9Resource(root: string, profile: ResourceProfile, runs: number, manifest: PhaseManifest, options: { directory?: string; policyPath?: string; invocationId?: string; allowUnqualifiedPolicy?: boolean; deadlineMs?: number; publicationCycles?: number } = {}) {
  const deadlineMs = Math.min(options.deadlineMs ?? RESOURCE_MEASUREMENT_DEADLINE_MS, 360_000);
  const deadline = Date.now() + deadlineMs;
  const directory = options.directory ?? resolve(root, ".tmp/safety-score-v9-resource");
  // Only an explicit PR request reduces the warm-cycle sample; anything else keeps two.
  const publicationCycles = options.publicationCycles === 1 ? 1 : 2;
  const phaseCycles = publicationCycles === 1 ? [1] : [1, 2];
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const report: ResourceReport = { schemaVersion: 1, invocationId: options.invocationId ?? randomUUID(), generatedAt: new Date().toISOString(), harnessRevision: RESOURCE_HARNESS_REVISION, phaseManifest: manifest, profile, publicationCycles, diagnosticOnly: !options.policyPath, node: process.version, v8: process.versions.v8, platform: process.platform, arch: process.arch, fixtureProductionGap: "Synthetic inputs and evidence density are not production-size replay; measured card-unit and streamed-total bytes and Node heap limits do not establish Workers isolate capacity.", runs: [], violations: [] };
  report.policy = options.policyPath ? "unqualified" : "diagnostic";
  report.declaredPhases = PHASE_MANIFESTS[manifest];
  report.stages = { bundle: { durationMs: 0, builds: 0 }, setup: { durationMs: 0, children: 0, failed: 0 }, live: { durationMs: 0, children: 0, failed: 0 }, natural: { durationMs: 0, children: 0, failed: 0 }, correctness: { durationMs: 0, children: 0, failed: 0 } };
  report.complete = false;
  report.deadlineMs = deadlineMs;
  const flush = () => writeFileSync(resolve(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  flush();
  type StageName = "setup" | "live" | "natural" | "correctness";
  const stages = report.stages as Record<StageName | "bundle", { durationMs: number; children?: number; failed?: number; builds?: number }>;
  function stageFor(name: string): StageName {
    if (name === "setup") return "setup";
    if (name.endsWith("-correctness")) return "correctness";
    return name.startsWith("live") ? "live" : "natural";
  }
  function recordStage(name: string, durationMs: number, failed: number) {
    const stageName = stageFor(name);
    const stage = stages[stageName];
    // Parallel correctness children share one wall, recorded around the whole batch.
    if (stageName !== "correctness") stage.durationMs += durationMs;
    stage.children = (stage.children ?? 0) + 1;
    stage.failed = (stage.failed ?? 0) + failed;
  }
  async function buildBeforeDeadline(mode: "setup" | "live" | "hard-cap") {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ResourceWallTimeout();
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      const built = await Promise.race([
        buildResourceProbe(root, directory, mode, profile, { shouldWrite: () => !timedOut }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { timedOut = true; reject(new ResourceWallTimeout()); }, remaining); }),
      ]);
      stages.bundle.builds = (stages.bundle.builds ?? 0) + 1;
      return built;
    } finally { clearTimeout(timer); }
  }
  async function child(entry: string, protocol: Record<string, string>, flags: string[], name: string) {
    report.activeChildren = [...((report.activeChildren as string[] | undefined) ?? []), name];
    flush();
    const started = Date.now();
    const result = await runResourceChildAsync(root, entry, protocol, flags, directory, name, deadline);
    const durationMs = Date.now() - started;
    recordStage(name, durationMs, result.reasons.length ? 1 : 0);
    report.childTimings = [...((report.childTimings as Array<Record<string, unknown>> | undefined) ?? []), { name, durationMs, status: result.status, signal: result.signal }];
    report.lastChild = { name, ...result };
    report.activeChildren = ((report.activeChildren as string[]) ?? []).filter((active) => active !== name);
    if (!(report.activeChildren as string[]).length) delete report.activeChildren;
    flush();
    if (result.reasons.some((violation) => violation.reason === "wall-timeout")) throw new ResourceWallTimeout();
    return result;
  }
  report.testedSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", timeout: Math.max(1, deadline - Date.now()), killSignal: "SIGKILL" }).stdout?.trim() || null;
  report.sourceHashes = Object.fromEntries([
    "package-lock.json", "worker/src/lib/__tests__/fixtures/safety-score-v9-full-registry-input.ts",
    "worker/src/lib/__tests__/safety-score-v9-resource-env.test-support.ts",
    "worker/src/lib/__tests__/safety-score-v9-resource-probe.test-support.ts",
    "worker/src/lib/__tests__/safety-score-v9-resource-fixture.test-support.ts",
    "worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts",
    "worker/scripts/lib/v9-resource-policy.ts",
    "shared/lib/safety-score-v9-resource-bytes.ts",
    "shared/lib/safety-score-v9-publication-limits.ts",
    "worker/scripts/lib/v9-resource-offline.mjs",
    "shared/test-utils/v9-resource-offline.ts",
    ...(profile === "heavy-warm" ? ["worker/scripts/lib/v9-resource-heavy-warm-probe.ts"] : []),
  ].map((file) => {
    try { return [file, createHash("sha256").update(readFileSync(resolve(root, file))).digest("hex")]; }
    catch { return [file, null]; }
  }));
  try {
    const bundleStarted = Date.now();
    let builds: PromiseSettledResult<Awaited<ReturnType<typeof buildBeforeDeadline>>>[];
    try {
      builds = await Promise.allSettled([buildBeforeDeadline("setup"), buildBeforeDeadline("live")]);
    } finally { stages.bundle.durationMs += Date.now() - bundleStarted; }
    throwFirstRejection(builds);
    const [setup, live] = builds.map((build) => (build as PromiseFulfilledResult<Awaited<ReturnType<typeof buildBeforeDeadline>>>).value);
    report.bundle = { esbuildVersion: live.esbuildVersion, wranglerVersion: live.wranglerVersion, settings: live.settings, sha256: live.sha256 };
    const fixturePath = resolve(directory, "fixture.sqlite");
    const fixtureManifest = resolve(directory, "fixture.json");
    const cyclesEnv = String(publicationCycles);
    const runFixture = (database: string, action: "setup" | "inspect", name: string) => child(setup.outfile, {
      PHAROS_RESOURCE_DATABASE: database, PHAROS_RESOURCE_MANIFEST: fixtureManifest,
      PHAROS_RESOURCE_ACTION: action, PHAROS_RESOURCE_CYCLES: cyclesEnv,
    }, ["--max-old-space-size=512"], name);
    const preparation = await runFixture(fixturePath, "setup", "setup");
    if (preparation.reasons.length) throw new Error(`fixture-preparation-failed:${JSON.stringify(preparation)}`);
    report.fixture = JSON.parse(readFileSync(fixtureManifest, "utf8"));
    const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    const identity: ResourceIdentity = {
      harnessRevision: RESOURCE_HARNESS_REVISION, phaseManifest: manifest,
      node: process.version, v8: process.versions.v8, esbuild: live.esbuildVersion, wrangler: live.wranglerVersion,
      platform: process.platform, arch: process.arch,
      runner: process.env.GITHUB_ACTIONS === "true"
        ? { kind: "github", description: process.env.RUNNER_OS ?? "unknown", image: process.env.ImageOS ?? "unknown", version: process.env.ImageVersion ?? "unknown" }
        : { kind: "local", description: `${hostname()} ${process.platform} ${process.arch}`, image: process.platform, version: release() },
      fixture: { kind: "current-full-registry-native", sourceSha256: hash(readFileSync(resolve(root, "worker/src/lib/__tests__/fixtures/safety-score-v9-full-registry-input.ts"))), manifestSha256: hash(readFileSync(fixtureManifest)) },
      protocolSha256: hash(JSON.stringify({ settings: live.settings, hashes: report.sourceHashes })),
      configSha256: live.settings.configSha256,
    };
    report.identity = identity;
    let policy: ResourcePolicy | undefined;
    if (options.policyPath) {
      try {
        policy = loadResourcePolicy(options.policyPath, identity, options.allowUnqualifiedPolicy) ?? undefined;
        if (policy) {
          report.appliedPolicy = policy;
          report.policy = "qualified";
        } else {
          report.policy = "unqualified";
          report.policyQualification = "No qualified checked-in policy. All phases/correctness/bytes and natural 128 MiB remain required; phase limits are not enforced. Further remediation is required before five-run <=110 MiB qualification.";
        }
      } catch (error) {
        report.policy = "invalid";
        report.violations.push({ reason: "invalid-resource-policy", detail: String(error) });
      }
    }
    for (let run = 1; run <= runs; run += 1) {
      const entry: RunResult = { run, violations: [] };
      report.runs.push(entry);
      const modes = [
        { mode: "live", heap: ["--max-old-space-size=256", "--expose-gc"], env: { PHAROS_RESOURCE_INSTRUMENTATION: "1" } },
        { mode: "hard-cap", heap: ["--max-old-space-size=128"], env: {} },
      ] as const;
      const fixtures = modes.map(({ mode, heap, env }) => {
        const name = `${mode}-${run}`;
        const database = resolve(directory, `${name}.sqlite`);
        const output = resolve(directory, `${name}.ndjson`);
        copyFileSync(fixturePath, database);
        writeFileSync(output, "");
        return { mode, name, database, output, heap, env };
      });
      // One measured bundle, two heap envelopes; the natural child's probe hook is inert.
      const outcomes = await Promise.allSettled(fixtures.map(async ({ mode, name, database, output, heap, env }) => ({
        mode, name, database, output,
        result: await child(live.outfile, {
          PHAROS_RESOURCE_DATABASE: database, PHAROS_RESOURCE_OUTPUT: output,
          PHAROS_RESOURCE_PROFILE: profile, PHAROS_RESOURCE_CYCLES: cyclesEnv, ...env,
        }, [...heap], name),
      })));
      // Record every fulfilled sibling's evidence before propagating a wall-timeout.
      const inspectTargets: Array<{ mode: "live" | "hard-cap"; name: string; database: string }> = [];
      for (const outcome of outcomes) {
        if (outcome.status !== "fulfilled") continue;
        const { mode, name, database, output, result } = outcome.value;
        let samples: ResourceSample[] = [];
        try { samples = readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map((line) => SampleSchema.parse(JSON.parse(line))); }
        catch (error) { result.reasons.push({ reason: "protocol-fault", detail: String(error) }); }
        if (mode === "live") result.reasons.push(...validateResourceSamples(samples, [...PHASE_MANIFESTS[manifest], ...(profile === "heavy-warm" ? ["prep-complete"] : [])], policy, phaseCycles));
        if (!samples.some((sample) => sample.type === "complete")) result.reasons.push({ reason: "missing-completion" });
        const phaseMaxima = Object.fromEntries(PHASE_MANIFESTS[manifest].map((phase) => {
          const values = samples.filter((sample) => sample.type === "phase" && sample.phase === phase);
          return [phase, values.length ? { samples: values.length, postGcHeapBytes: Math.max(...values.map((sample) => sample.after!.heapUsed)), beforeGcHeapBytes: Math.max(...values.map((sample) => sample.before!.heapUsed)) } : null];
        }));
        entry[mode] = { ...result, phaseMaxima, cycles: samples.filter((sample) => sample.type === "cycle-result"), archives: samples.find((sample) => sample.type === "complete")?.archives ?? null };
        entry.violations.push(...result.reasons.map((reason) => ({ ...reason, mode })));
        if (result.status === 0) inspectTargets.push({ mode, name, database });
      }
      flush();
      throwFirstRejection(outcomes);
      if (inspectTargets.length) {
        const correctnessStarted = Date.now();
        let checks: PromiseSettledResult<ChildResult>[];
        try {
          checks = await Promise.allSettled(inspectTargets.map(({ name, database }) => runFixture(database, "inspect", `${name}-correctness`)));
        } finally { stages.correctness.durationMs += Date.now() - correctnessStarted; }
        // Record every sibling's evidence before any wall-timeout propagates.
        checks.forEach((outcome, index) => {
          const { mode, name } = inspectTargets[index];
          if (outcome.status === "rejected") {
            entry.violations.push({ reason: "correctness-failed", mode, error: String(outcome.reason) });
            return;
          }
          const check = outcome.value;
          if (!check.reasons.length) {
            try {
              const lines = readFileSync(resolve(directory, `${name}-correctness.stdout`), "utf8").trim().split("\n");
              const correctness = JSON.parse(lines[lines.length - 1]);
              (entry[mode] as ModeResult & { correctness?: unknown }).correctness = correctness;
            } catch (error) { entry.violations.push({ reason: "correctness-protocol-fault", mode, detail: String(error) }); }
          }
          if (check.reasons.length) entry.violations.push({ reason: "correctness-failed", mode, ...check });
        });
        flush();
        throwFirstRejection(checks);
      }
      const liveCycles = entry.live!.cycles.map((cycle) => cycle.metadata?.publication?.publicationGenerationId);
      const naturalCycles = entry["hard-cap"]!.cycles.map((cycle) => cycle.metadata?.publication?.publicationGenerationId);
      if (entry["hard-cap"]!.status === 0 && JSON.stringify(liveCycles) !== JSON.stringify(naturalCycles)) entry.violations.push({ reason: "output-identity-mismatch" });
      report.violations.push(...entry.violations.map((violation: ResourceViolation) => ({ run, ...violation })));
      flush();
    }
  } catch (error) {
    report.violations.push({ reason: error instanceof ResourceWallTimeout ? "wall-timeout" : "harness-error", detail: error instanceof Error ? error.stack : String(error) });
  } finally {
    report.complete = report.runs.length === runs && report.violations.length === 0;
    flush();
  }
  return report;
}

// The nine-scenario contagion probe prepares its input inside the 256 MiB child,
// so every module this bundle reaches can change the measured envelope. The PR
// contagion guard must select any diff touching this closure; both the probe
// build below and worker/scripts/__tests__/measure-v9-resource.test.ts assert
// the esbuild metafile against hasV9ContagionInput.
export const SAFETY_SCORE_V9_CONTAGION_PROBE_SOURCE = `
          import { readFileSync } from "node:fs";
          import { normalizeFixedInput } from "../report-cards-fixed-input.ts";
          import { applySafetyScoreV9SupplyAttributionGeneration } from "../safety-score-v9/supply-attribution-generation.ts";
          import { assessSafetyScoreV9ResourceBudget } from "../safety-score-v9/resource-budget.ts";
          import { TRACKED_SOURCE_COINS } from "@shared/lib/stablecoins/registry";
          import { buildSafetyScoreV9PublicationFromNormalizedInput } from "../safety-score-v9/candidate.ts";
          import { serializeSafetyScoreV9Publication } from "../safety-score-v9/publication-codec.ts";
          import { measurePublicationByteBudget } from "@shared/lib/safety-score-v9-resource-bytes";
          import { createSafetyScoreV9FullRegistryInput } from "./fixtures/safety-score-v9-full-registry-input.ts";
          import { buildSafetyScoreV9BaselineExtensionFromNormalizedInput } from "../safety-score-v9/extension.ts";
          import { compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension, materializeSafetyScoreV9FactSetExtension } from "../safety-score-v9/fact-set.ts";
          import { createV9ContagionScenarioEvaluator } from "@shared/lib/safety-score-v9/contagion";
          import { loadV9CandidateMethodologyPolicy } from "@shared/lib/safety-score-v9/policy";
          import { createReportCardEvidenceJournalV1 } from "@shared/lib/report-card-evidence-journal";
          import { createSupplyAttributionJournalV1 } from "@shared/lib/safety-score-v9-supply-attribution-journal";
          import { buildSafetyScoreV9PegProvenanceSummary, projectSafetyScoreV9PegScoreResult } from "../safety-score-v9/peg-provenance.ts";
          import { computePegScore } from "@shared/lib/peg-score";

          const capturePath = process.env.SAFETY_SCORE_V9_RESOURCE_CAPTURE;
          let input = capturePath
            ? JSON.parse(readFileSync(capturePath, "utf8")).fixedInput
            : normalizeFixedInput(createSafetyScoreV9FullRegistryInput());
          if (!capturePath) {
          input.evidenceJournalById = Object.fromEntries(input.activeAssetIds.slice(0, 250).map(assetId => [
            assetId, [0, 1].map(index => createReportCardEvidenceJournalV1({
              schemaVersion: 1, lane: "reserve", assetId, attemptId: "resource-reserve:" + index,
              sourceId: "resource-reserve-adapter", sourceOriginClass: "onchain-observation",
              attemptCode: "reserve.collector.attempted", admissionCode: "reserve.admission.accepted",
              fallbackCode: "reserve.fallback.not-used", attemptedAtSec: input.clockSec - 20 + index,
              completedAtSec: input.clockSec - 10 + index, sourceTimestampSec: input.clockSec - 20 + index,
              sourceBlock: null, contentSha256: "a".repeat(64), sidecarMaterializationSha256: null,
            })),
          ]));
          input.supplyAttributionJournalById = {
            "wm-m0": [createSupplyAttributionJournalV1({
              schemaVersion: 1, lane: "supply-attribution", assetId: "wm-m0", attemptId: "resource-supply:1",
              sourceId: "wm.reviewed-deployment-unit-partition.v1", sourceOriginClass: "onchain-observation",
              baseInputGenerationId: input.baseInputGenerationId, sourceGeneration: input.sourceGeneration,
              registryFingerprint: input.registryFingerprint, routeInventoryDigest: "b".repeat(64),
              attemptCode: "supply-attribution.collector.attempted", admissionCode: "supply-attribution.admission.accepted",
              fallbackCode: "supply-attribution.fallback.not-used", attemptedAtSec: input.clockSec - 20,
              completedAtSec: input.clockSec - 10, scoringClockSec: input.clockSec,
              sourceObservedAtSec: input.clockSec - 20, failedRouteId: null, contentSha256: "c".repeat(64),
            })],
          };
          input.pegProvenanceById = Object.fromEntries(input.activeAssetIds.map(assetId => [
            assetId, buildSafetyScoreV9PegProvenanceSummary({
              assetId, events: [], trackingStartSec: input.clockSec - 180 * 86400, clockSec: input.clockSec,
              expectedLegacyInclusive: projectSafetyScoreV9PegScoreResult(computePegScore([], input.clockSec - 180 * 86400, input.clockSec)),
            }),
          ]));
          }
          if (!capturePath) {
            const admission = assessSafetyScoreV9ResourceBudget({
              catalogAssets: TRACKED_SOURCE_COINS.length, activeAssets: input.activeAssetIds.length, inputBytes: null,
              queueMode: "on", // admit the production listing cap (450); this call selects no compute path
            });
            if (!admission.admitted) throw new Error(admission.reason);
            const base = input;
            input = applySafetyScoreV9SupplyAttributionGeneration(input, null).fixedInput;
            if (input.baseInputGenerationId !== base.baseInputGenerationId ||
              input.aggregateCirculatingById !== base.aggregateCirculatingById ||
              input.dexLiqMap !== base.dexLiqMap) throw new Error("Attribution composition copied or changed the base");
          }
          let extension = buildSafetyScoreV9BaselineExtensionFromNormalizedInput(input, { allowRegistryMismatch: Boolean(capturePath) });
          if (process.env.CONTAGION_MATRIX === "1") {
            const compiled = compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(input, materializeSafetyScoreV9FactSetExtension(input, extension)).factSet;
            const { v9FactSetDigest, ...rawCompileInput } = compiled;
            extension = null;
            const policy = loadV9CandidateMethodologyPolicy(input.clockSec);
            const counts = [];
            const started = performance.now();
            const evaluateScenario = createV9ContagionScenarioEvaluator({
              rawCompileInput, policy, clock: input.clockSec,
              publicationGenerationId: "resource-fixture",
            });
            for (const assetId of ["usdc-circle", "usdt-tether", "usds-sky"]) {
              for (const shock of [
                { kind: "score-limit", assetId, dimension: "final", limit: 40 },
                { kind: "depeg", assetId, activeDepegBps: 1000, template: "one-day-history-and-exit-held" },
                { kind: "mint-control-compromise", assetId },
              ]) {
                const result = evaluateScenario({ id: assetId + ":" + shock.kind, shocks: [shock] });
                counts.push(result.manifest);
                globalThis.gc?.();
              }
            }
            process.stdout.write(JSON.stringify({
              expected: input.activeAssetIds.length, counts,
              wallMs: performance.now() - started,
              finalHeapUsedBytes: process.memoryUsage().heapUsed,
              peakRssBytes: process.resourceUsage().maxRSS * 1024,
            }));
            process.exit(0);
          }
          if (capturePath) {
            const result = buildSafetyScoreV9PublicationFromNormalizedInput({
              fixedInput: input, extension, publishedAtSec: input.clockSec,
            });
            const stored = await serializeSafetyScoreV9Publication(result.candidate);
            const metadata = JSON.parse(stored);
            process.stdout.write(JSON.stringify({ baseInputGenerationId: result.candidate.baseInputGenerationId,
              candidateBytes: metadata.uncompressedBytes, compressedBytes: metadata.compressedBytes,
              publicationBytes: measurePublicationByteBudget(result.candidate, metadata.uncompressedBytes) }));
            process.exit(0);
          }
          throw new Error("Expected explicit contagion or historical capture protocol");
        `;
export function buildSafetyScoreV9ContagionProbe(root: string, directory: string) {
  const outfile = resolve(directory, "contagion-probe.mjs");
  const compilation = buildSync({
    absWorkingDir: root,
    stdin: {
      contents: SAFETY_SCORE_V9_CONTAGION_PROBE_SOURCE,
      loader: "ts",
      resolveDir: resolve(root, "worker/src/lib/__tests__"),
      sourcefile: "safety-score-v9-resource-probe.ts",
    },
    outfile,
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node24",
    tsconfig: resolve(root, "tsconfig.json"),
    logLevel: "silent",
    banner: { js: "globalThis.__zod_globalConfig = { jitless: true };" },
  });
  return { outfile, inputs: Object.keys(compilation.metafile!.inputs) };
}

/** Shared policy & calibration fixtures for measure-v9-resource unit tests. */
export function createV9PolicyTestFixtures() {
  const policyIdentity: ResourceIdentity = {
    harnessRevision: RESOURCE_HARNESS_REVISION, phaseManifest: "post-p2", node: "v24.0.0", v8: "13.0",
    esbuild: "0.25.0", wrangler: "4.0.0", platform: "linux", arch: "x64",
    runner: { kind: "local", description: "test host", image: "linux", version: "test-kernel" },
    fixture: { kind: "current-full-registry-native", sourceSha256: "a".repeat(64), manifestSha256: "b".repeat(64) },
    protocolSha256: "c".repeat(64),
    configSha256: "d".repeat(64),
  };
  const validPolicy = () => ({
    schemaVersion: 1, identity: policyIdentity, globalPostGcHeapBytes: GLOBAL_HEAP_BYTES,
    hardCapOldSpaceMiB: 128, measurementOldSpaceMiB: 256, toleranceBytes: 2097152, roundingBytes: 262144,
    phaseLimitsBytes: Object.fromEntries(RESOURCE_PHASES.map((phase) => [phase, 12 * 1024 * 1024])),
    calibration: {
      revision: "test-revision", reportSha256s: [1, 2, 3, 4, 5].map((n) => n.toString().repeat(64)),
      natural128MiBSuccesses: 5, phaseMaximaBytes: Object.fromEntries(RESOURCE_PHASES.map((phase) => [phase, 10 * 1024 * 1024])),
    },
  });
  const invalidPolicies = () => [
    undefined, null, {}, { ...validPolicy(), schemaVersion: 2 },
    { ...validPolicy(), globalPostGcHeapBytes: GLOBAL_HEAP_BYTES + 1 },
    { ...validPolicy(), phaseLimitsBytes: {} },
    { ...validPolicy(), phaseLimitsBytes: { ...validPolicy().phaseLimitsBytes, "facts-compiled": NaN } },
    { ...validPolicy(), phaseLimitsBytes: { ...validPolicy().phaseLimitsBytes, "facts-compiled": GLOBAL_HEAP_BYTES + 1 } },
    { ...validPolicy(), calibration: { ...validPolicy().calibration, natural128MiBSuccesses: 4 } },
    { ...validPolicy(), calibration: { ...validPolicy().calibration, reportSha256s: Array(5).fill("a".repeat(64)) } },
    { ...validPolicy(), calibration: { ...validPolicy().calibration, phaseMaximaBytes: { ...validPolicy().calibration.phaseMaximaBytes, "facts-compiled": 110 * 1024 * 1024 + 1 } } },
    { ...validPolicy(), phaseLimitsBytes: { ...validPolicy().phaseLimitsBytes, "facts-compiled": 13 * 1024 * 1024 } },
  ];
  let invocation = 0;
  const fakeMeasure: typeof measureV9Resource = async (_root, _profile, _runs, _manifest, options) => {
    invocation += 1;
    const report = {
      identity: {
        ...policyIdentity, protocolSha256: String(invocation).repeat(64),
        runner: { kind: "github" as const, description: "unknown", image: "unknown", version: `rollover-${invocation}` },
      },
      sourceHashes: { "package-lock.json": String(invocation).repeat(64) },
      testedSha: "test-revision", invocationId: invocation, complete: true, violations: [],
      runs: [{
        run: 1, violations: [],
        live: {
          status: 0, signal: null, error: null, reasons: [], cycles: [], archives: [],
          phaseMaxima: Object.fromEntries(RESOURCE_PHASES.map((phase) => [phase, { samples: 2, postGcHeapBytes: 10 * 1024 * 1024, beforeGcHeapBytes: 11 * 1024 * 1024 }])),
        },
        "hard-cap": { status: 0, signal: null, error: null, reasons: [], cycles: [], archives: [], phaseMaxima: {} },
      }],
    };
    mkdirSync(options!.directory!, { recursive: true });
    writeFileSync(resolve(options!.directory!, "report.json"), JSON.stringify(report));
    return report;
  };
  return { policyIdentity, validPolicy, invalidPolicies, fakeMeasure };
}

// Frozen pre-Phase-2 BASE from 335ecb0f5, smoke-out/base-20261003-0149.json
// .pipeline.candidate encoded with stableJsonStringifyV1 and gzipCanonicalJson.
export const FROZEN_V9_BASE = {
  path: "agents/2026-10-01-curation-pass/nr/smoke-out/base-20261003-0149.json",
  bytes: 5_253_316,
  digest: "2a2c21583cc6f8c5469824042e06af590d8d73e6c6d07b552c6982a455463a93",
  inputGenerationId: "report-cards-input:v1:ffa7cce9ff70b8c7fc050d715ae47d89026e224cc22fb5929e86f978ba230fe8",
} as const;
export const CONTAGION_HEAP_LIMIT_MIB = 256;
// Node-only wall allowance, raised from 60s after the complete nine-scenario probe measured 60.5s.
export const CONTAGION_WALL_BUDGET_MS = 90_000;
export const EXPECTED_CONTAGION_INPUTS = [
  "shared/lib/safety-score-v9/contagion.ts",
  "shared/lib/peg-score.ts",
  "shared/lib/report-card-evidence-journal.ts",
  "shared/data/stablecoins/coins.generated.json",
  "shared/data/safety-score-v9/custody-entities.generated.json",
  "worker/src/test-helpers/v9-fixed-input.ts",
  "worker/src/lib/safety-score-v9/candidate.ts",
] as const;

export function runV9FrozenCaptureProbe(root: string, bundledProbe: string, capturePath: string) {
  const result = spawnSync(process.execPath, [
    `--max-old-space-size=${CONTAGION_HEAP_LIMIT_MIB}`, "--expose-gc", bundledProbe,
  ], {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: resourceChildEnvironment({ SAFETY_SCORE_V9_RESOURCE_CAPTURE: capturePath }),
  });
  const output = result.status === 0
    ? JSON.parse(result.stdout) as { candidateBytes: number; baseInputGenerationId: string; publicationBytes: unknown }
    : null;
  if (output) {
    console.info({
      basePath: FROZEN_V9_BASE.path, baseDigest: FROZEN_V9_BASE.digest, baseBytes: FROZEN_V9_BASE.bytes,
      candidateBytes: output.candidateBytes, deltaBytes: output.candidateBytes - FROZEN_V9_BASE.bytes,
    });
  }
  return { status: result.status, stderr: result.stderr, output };
}

export async function runV9ContagionMatrixProbe(root: string, bundledProbe: string, temporaryDirectory: string) {
  const result = await runResourceChildAsync(
    root, bundledProbe, { CONTAGION_MATRIX: "1" },
    [`--max-old-space-size=${CONTAGION_HEAP_LIMIT_MIB}`, "--expose-gc"],
    temporaryDirectory, "contagion", Date.now() + 130_000,
  );
  const stderr = readFileSync(resolve(temporaryDirectory, "contagion.stderr"), "utf8");
  const output = result.status === 0
    ? JSON.parse(readFileSync(resolve(temporaryDirectory, "contagion.stdout"), "utf8")) as {
      expected: number; wallMs: number; counts: Array<{ evaluated: number; failed: number }>;
    }
    : null;
  if (output) console.info({ probe: "nine-scenario-matrix", oldSpaceLimitMiB: CONTAGION_HEAP_LIMIT_MIB, ...output });
  return { status: result.status, stderr, output };
}
