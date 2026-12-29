import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildCustodyEntities } from "../build-data/generate-safety-score-v9-custody-entities";
import { selectChangedGeneratedArtifactIds } from "../ci/select-generated-artifacts.mts";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { collectV9EvaluatorSourcePaths, evaluatorRuntimeImports } from "../lib/safety-score-v9-evaluation-closure.mts";
import { parseAssignments, unquote } from "../lib/wrangler-toml.mjs";
import {
  V9_EVALUATION_BUILD_SOURCE_PATHS,
  V9_SCORE_INPUT_DATA_PATHS,
  V9_SCORE_EVALUATOR_SOURCE_PATHS,
} from "../lib/safety-score-v9-evaluation-inputs.mts";
import {
  V9_EVALUATION_BUILD_DIGEST_DOMAIN,
  buildV9EvaluationBuildManifest as buildManifest,
  collectV9EvaluationBuildSourcePaths,
  renderV9EvaluationBuildManifest,
  runV9EvaluationBuildManifestGenerator,
} from "../maintenance/generate-safety-score-v9-evaluation-build-manifest";
import { createTempRepoTracker } from "./helpers/test-state";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EVALUATOR_ENTRY = "shared/lib/safety-score-v9/evaluate-set.ts";
const REDEMPTION_DIR = "shared/lib/redemption-backstop-configs";
const REDEMPTION_ENTRY = `${REDEMPTION_DIR}/index.ts`;
const REDEMPTION_NOTES = `${REDEMPTION_DIR}/notes.ts`;
const CANDIDATE_ENTRY = "worker/src/lib/safety-score-v9/candidate.ts";
const LANE_CATALOG_ENTRY = "worker/src/lib/safety-score-v9/lane-emitter-catalog.ts";
const buildV9EvaluationBuildManifest = (root: string) => buildManifest(root, V9_SCORE_EVALUATOR_SOURCE_PATHS);
const roots = createTempRepoTracker("pharos-v9-build-manifest");
afterEach(() => roots.cleanup());
// JSON data members hash their canonical parse, so fixtures must be valid JSON.
function fixtureBytes(path: string, label: string): string {
  if (path === REDEMPTION_ENTRY) {
    return "export const REDEMPTION_BACKSTOP_CONFIG_MANIFEST = []; export const REDEMPTION_BACKSTOP_CONFIGS = {};";
  }
  return path.endsWith(".json") ? `${JSON.stringify({ path, label })}\n` : `${label} ${path}\n`;
}

function fixtureRoot(): string {
  const root = roots.makeRoot();
  for (const path of V9_EVALUATION_BUILD_SOURCE_PATHS) {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), fixtureBytes(path, "fixture"));
  }
  return root;
}

// The score-source rotation matrix shares one fixture tree and one frozen
// baseline: every row mutates a single file and restores it, so rebuilding the
// 300-odd-file tree per row only repeats identical work.
let sharedRoot = "";
let sharedBaseline: ReturnType<typeof buildV9EvaluationBuildManifest>;

beforeAll(() => {
  sharedRoot = mkdtempSync(join(tmpdir(), "pharos-v9-build-manifest-shared-"));
  for (const path of V9_EVALUATION_BUILD_SOURCE_PATHS) {
    mkdirSync(dirname(resolve(sharedRoot, path)), { recursive: true });
    writeFileSync(resolve(sharedRoot, path), fixtureBytes(path, "fixture"));
  }
  sharedBaseline = buildV9EvaluationBuildManifest(sharedRoot);
});

afterAll(() => {
  if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true });
});

describe("Safety Score v9 evaluation-build manifest", () => {
  it("enrolls every fixed identity input and recursive capture summaries for regeneration", () => {
    const artifact = GENERATED_ARTIFACT_REGISTRY
      .find((entry: { id: string }) => entry.id === "safety-score-v9-evaluation-build")!;
    const inputsArtifact = GENERATED_ARTIFACT_REGISTRY
      .find((entry: { id: string }) => entry.id === "safety-score-v9-evaluation-inputs")!;
    expect(artifact).toMatchObject({
      buildLifecycle: "compile-input",
      bootstrap: true,
      ciDriftCheck: false,
      outputPaths: ["shared/data/safety-score-v9/evaluation-build-manifest-v1.ts"],
    });
    expect(inputsArtifact).toMatchObject({
      buildLifecycle: "maintenance-only",
      outputPaths: ["scripts/lib/safety-score-v9-evaluation-inputs.mts"],
    });
    expect(inputsArtifact.bootstrap).not.toBe(true);
    expect(artifact.sourcePaths).toEqual(expect.arrayContaining([
      ...V9_EVALUATION_BUILD_SOURCE_PATHS,
      "scripts/lib/safety-score-v9-evaluation-closure.mts",
      "scripts/lib/safety-score-v9-evaluation-data.mts",
      "scripts/lib/mechanism-measurement/capture-summary.ts",
      "shared/data/safety-score-v9/mechanism-measurements/**/*.summary.json",
    ]));
    // Representative selector calls cover direct, recursive-glob and helper paths;
    // the data assertion above keeps every fixed identity source enrolled.
    for (const source of [
      V9_EVALUATION_BUILD_SOURCE_PATHS[0]!,
      "shared/data/entities/aliases.json",
      "shared/data/safety-score-v9/mechanism-measurements/one.summary.json",
      "shared/data/safety-score-v9/mechanism-measurements/nested/deleted.summary.json",
      "scripts/lib/mechanism-measurement/capture-summary.ts",
    ]) {
      expect(selectChangedGeneratedArtifactIds([source]), source).toContain("safety-score-v9-evaluation-build");
    }
    for (const source of [
      "worker/src/lib/safety-score-v9/capture.ts",
      "worker/src/lib/safety-score-v9/supply-attribution-capture.ts",
      "worker/src/lib/safety-score-v9/economic-supply-observer.ts",
      "worker/src/lib/safety-score-v9/supply-attribution-source.ts",
      "worker/src/lib/safety-score-v9/supply-attribution-capture-budget.ts",
    ]) {
      expect(selectChangedGeneratedArtifactIds([source]), source).not.toContain("safety-score-v9-evaluation-build");
    }
  });
  it("pins exactly the offline candidate import graph, reviewed score inputs and catalog decoder", () => {
    const root = fixtureRoot();
    const actual = collectV9EvaluatorSourcePaths(REPO_ROOT);
    const paths = collectV9EvaluationBuildSourcePaths(REPO_ROOT, actual);
    const expected = [...new Set([
      ...V9_SCORE_EVALUATOR_SOURCE_PATHS,
      ...V9_SCORE_INPUT_DATA_PATHS,
      "shared/types/worker-catalog.ts",
      "worker/src/lib/full-stablecoin-catalog.ts",
    ])].sort();
    expect(paths).toEqual(expected);
    expect(paths).not.toContain(REDEMPTION_NOTES);
    expect(selectChangedGeneratedArtifactIds([REDEMPTION_NOTES])).not.toContain("safety-score-v9-evaluation-build");
    expect(actual).toEqual(V9_SCORE_EVALUATOR_SOURCE_PATHS);
    expect(paths.some((path) => path.startsWith("shared/data/entities/"))).toBe(false);
    expect(new Set(paths).size).toBe(paths.length);
    expect(V9_SCORE_EVALUATOR_SOURCE_PATHS).toContain(EVALUATOR_ENTRY);
    expect(V9_SCORE_EVALUATOR_SOURCE_PATHS).toContain("shared/lib/safety-score-v9/compile.ts");
    expect(V9_SCORE_EVALUATOR_SOURCE_PATHS).toContain(CANDIDATE_ENTRY);
    for (const path of [
      "worker/src/lib/safety-score-v9/extension.ts",
      "worker/src/lib/safety-score-v9/extension-oracle.ts",
      "worker/src/lib/safety-score-v9/fact-set.ts",
      "worker/src/lib/safety-score-v9/fact-set-exit.ts",
      "worker/src/lib/safety-score-v9/native-input.ts",
      "shared/types/current-peg.ts",
      "worker/src/lib/report-cards-fixed-input.ts",
      "worker/src/lib/safety-score-v9/supply-attribution.ts",
      "shared/lib/safety-score-v9/mechanism-profiles.ts",
      "shared/lib/safety-score-v9/lender-collateral-classes.ts",
      "shared/lib/safety-score-v9/reserve-scope.ts",
      "shared/lib/safety-score-v9/reserve-provenance.ts",
    ]) {
      expect(V9_SCORE_EVALUATOR_SOURCE_PATHS, path).toContain(path);
    }
    expect(paths.some((path) => /(?:__tests__|fixtures|\.test[.-])/.test(path))).toBe(false);
    expect(V9_SCORE_INPUT_DATA_PATHS).toContain("shared/data/safety-score-v9/shock-coverage-runtime.generated.json");
    expect(V9_SCORE_INPUT_DATA_PATHS).toContain("shared/data/safety-score-v9/reserve-bound-facts-v1.json");
    expect(V9_SCORE_INPUT_DATA_PATHS).toContain("shared/data/safety-score-v9/mechanism-review-overlays-v1.json");
    expect(V9_SCORE_INPUT_DATA_PATHS).toContain("shared/data/safety-score-v9/lender-collateral-classes-v1.json");
    expect(paths).not.toContain("scripts/build-data/generate-worker-stablecoin-catalog.ts");
    expect(paths).not.toContain("shared/lib/__tests__/safety-score-v9-matched-invariants.test-support.ts");
    expect(paths).toContain("worker/src/lib/live-reserve-policy.ts");
    for (const path of [
      "worker/src/lib/scheduled-checkpoint-primitives.ts",
      "worker/src/lib/live-reserves/store.ts",
      "worker/src/lib/live-reserves/store-shared.ts",
      "worker/src/lib/db.ts",
      "worker/src/lib/d1-overload-retry.ts",
      "worker/src/lib/reserve-checkpoint.ts",
      "worker/src/lib/scheduled-slot-reconciliation.ts",
      "worker/src/lib/cron-logger.ts",
      "shared/lib/scheduled-runner-registry.ts",
      "shared/types/reserve-continuation.ts",
      "shared/lib/cron-jobs.ts",
      "shared/lib/onchain-supply-probe.ts",
      "shared/lib/supply-perimeter-changes.ts",
      "shared/lib/format.ts",
      "shared/lib/relative-time.ts",
      "shared/lib/classification/pegs.ts",
      "shared/lib/live-reserve-adapters.ts",
      "shared/lib/live-reserve-adapter-descriptors.ts",
      "shared/lib/live-reserve-params/index.ts",
      "shared/lib/p4-exit-route-capacity.ts",
      "shared/lib/p4-exit-route-amm-simulation.ts",
      "shared/lib/chain-rpc-registry.ts",
      "shared/lib/depeg-operational-config.ts",
      "shared/lib/dex-deployment-coverage.ts",
      "shared/types/dex-liquidity.ts",
      "shared/types/yield-vocabulary.ts",
      "worker/src/lib/structured-log.ts",
      "worker/src/lib/json-parse.ts",
    ]) {
      expect(paths).not.toContain(path);
    }
    expect(buildV9EvaluationBuildManifest(root)).toEqual(buildV9EvaluationBuildManifest(root));
  });

  it("keeps one canonical registry value and byte-hashed code in the real manifest", () => {
    const files = buildV9EvaluationBuildManifest(REPO_ROOT).files
      .filter(({ path }) => path.startsWith(`${REDEMPTION_DIR}/`));
    expect(files.map(({ path }) => path.slice(REDEMPTION_DIR.length + 1))).toEqual([
      "factory.ts", "index.ts", "offchain-issuer/shared.ts", "settlement-order.ts", "settlement.ts",
      "shared.ts", "stablecoin-redeem/shared.ts",
    ]);
  });

  it("hashes the assembled redemption terms independent of shards, comments, key order and notes", () => {
    const root = fixtureRoot();
    const build = (file: string, row: string) => {
      const shard = `${REDEMPTION_DIR}/${file}.ts`;
      writeFileSync(resolve(root, shard), `export const terms = ${row};`);
      writeFileSync(resolve(root, REDEMPTION_ENTRY), `
        import { terms } from "./${file}";
        export const REDEMPTION_BACKSTOP_CONFIG_MANIFEST = [{ filePath: "${shard}", entries: [] }];
        export const REDEMPTION_BACKSTOP_CONFIGS = { coin: terms };
      `);
      return buildManifest(root, [...V9_SCORE_EVALUATOR_SOURCE_PATHS, shard]);
    };
    const row = '{ costModel: { feeBps: 0 }, outputAssets: ["a", "b"] }';
    const before = build("original", row);
    const canonical = '{"coin":{"costModel":{"feeBps":0},"outputAssets":["a","b"]}}';
    expect(before.files).toContainEqual({
      path: REDEMPTION_ENTRY, sha256: createHash("sha256").update(canonical).digest("hex"),
    });
    rmSync(resolve(root, REDEMPTION_DIR, "original.ts"));
    writeFileSync(resolve(root, REDEMPTION_NOTES), 'export const notes = { coin: ["new text"] };');
    expect(build("moved", '/* moved */ { outputAssets: ["a", "b"], notes: ["copy"], costModel: { feeBps: 0 } }'))
      .toEqual(before);
    expect(build("moved", row.replace("feeBps: 0", "feeBps: 1")).digest).not.toBe(before.digest);
    expect(build("moved", row.replace('"a", "b"', '"b", "a"')).digest).not.toBe(before.digest);
    expect(build("moved", row.replace("feeBps: 0", "")).digest).not.toBe(before.digest);
    expect(() => build("moved", '{ costModel: { feeBps: 10 }, v9RouteCostTerms: { feeBpsMax: undefined }, outputAssets: ["a", "b"] }'))
      .toThrow(/explicit undefined value.*v9RouteCostTerms\.feeBpsMax/);
    expect(build("moved", '{ costModel: { feeBps: 10 }, v9RouteCostTerms: { feeBpsMax: 15 }, outputAssets: ["a", "b"] }').digest)
      .not.toBe(build("moved", '{ costModel: { feeBps: 10 }, v9RouteCostTerms: {}, outputAssets: ["a", "b"] }').digest);
  });

  it("keeps Brotli runtime bytes and manifest digest invariant to key-order-only shard edits", async () => {
    const { buildRegistries } = await import("../build-data/build-safety-score-v9-sharded-registries");
    const root = fixtureRoot();
    const v9Root = resolve(root, "shared/data/safety-score-v9");
    for (const family of ["mechanism-review-overlays", "evidence-gap-classifications", "transfer-review-overlays", "reserve-bound-facts"] as const) {
      const srcDir = resolve(REPO_ROOT, "shared/data/safety-score-v9", family);
      const dstDir = resolve(v9Root, family);
      mkdirSync(dstDir, { recursive: true });
      for (const file of ["global.json", "usdt-tether.json"]) {
        const src = resolve(srcDir, file);
        if (existsSync(src)) copyFileSync(src, resolve(dstDir, file));
      }
      if (family === "transfer-review-overlays" || family === "reserve-bound-facts") {
        const globalPath = resolve(dstDir, "global.json");
        const globalShard = JSON.parse(readFileSync(globalPath, "utf8")) as { legacyAssetOrder?: string[] };
        if (Array.isArray(globalShard.legacyAssetOrder)) {
          globalShard.legacyAssetOrder = globalShard.legacyAssetOrder.filter((id) => existsSync(resolve(dstDir, `${id}.json`)));
          writeFileSync(globalPath, JSON.stringify(globalShard, null, 2) + "\n");
        }
      }
      if (family === "evidence-gap-classifications") {
        // Keep only observations referenced by global + usdt-tether so minimal fixture passes ref check.
        const globalPath = resolve(dstDir, "global.json");
        const usdt = JSON.parse(readFileSync(resolve(dstDir, "usdt-tether.json"), "utf8")) as {
          entries: { sourcesRefs?: string[]; searchedSurfacesRefs?: string[] }[];
        };
        const globalShard = JSON.parse(readFileSync(globalPath, "utf8")) as {
          entries: unknown[]; sourceObservations: { id: string }[]; searchedSurfaceObservations: { id: string }[];
        };
        const usedSources = new Set(usdt.entries.flatMap((e) => e.sourcesRefs ?? []));
        const usedSurfaces = new Set(usdt.entries.flatMap((e) => e.searchedSurfacesRefs ?? []));
        globalShard.sourceObservations = globalShard.sourceObservations.filter((o) => usedSources.has(o.id));
        globalShard.searchedSurfaceObservations = globalShard.searchedSurfaceObservations.filter((o) => usedSurfaces.has(o.id));
        writeFileSync(globalPath, JSON.stringify(globalShard, null, 2) + "\n");
      }
    }
    const writeAndBuild = () => {
      const artifacts = buildRegistries(v9Root);
      for (const item of artifacts) writeFileSync(item.path, item.contents);
      return {
        artifacts,
        digest: buildV9EvaluationBuildManifest(root).digest,
      };
    };
    const before = writeAndBuild();
    const flipKeys = (obj: Record<string, unknown>) => Object.fromEntries(Object.entries(obj).reverse());
    const mechFile = resolve(v9Root, "mechanism-review-overlays/usdt-tether.json");
    const mech = JSON.parse(readFileSync(mechFile, "utf8")) as { overlays: Record<string, unknown>[] };
    mech.overlays = mech.overlays.map(flipKeys);
    writeFileSync(mechFile, JSON.stringify(mech, null, 2) + "\n");
    const gapFile = resolve(v9Root, "evidence-gap-classifications/usdt-tether.json");
    const gap = JSON.parse(readFileSync(gapFile, "utf8")) as { entries: Record<string, unknown>[]; sourceObservations: unknown[]; searchedSurfaceObservations: unknown[] };
    gap.entries = gap.entries.map(flipKeys);
    writeFileSync(gapFile, JSON.stringify(gap, null, 2) + "\n");
    const after = writeAndBuild();
    for (const suffix of ["mechanism-review-overlays-runtime.generated.json", "evidence-gap-classifications-runtime.generated.json"]) {
      const b = before.artifacts.find((a) => a.path.endsWith(suffix))?.contents;
      const a = after.artifacts.find((x) => x.path.endsWith(suffix))?.contents;
      expect(a).toBe(b);
    }
    expect(after.digest).toBe(before.digest);
  });

  it("binds custody scope and eligibility while ignoring other alias surfaces", () => {
    const root = fixtureRoot();
    const dir = "shared/data/entities";
    mkdirSync(resolve(root, dir), { recursive: true });
    for (const file of ["aliases.json", "entities.json", "non-entity-dispositions.json"]) {
      copyFileSync(resolve(REPO_ROOT, dir, file), resolve(root, dir, file));
    }
    const path = resolve(root, dir, "aliases.json");
    const source = JSON.parse(readFileSync(path, "utf8"));
    const digest = () => {
      writeFileSync(path, JSON.stringify(source));
      writeFileSync(resolve(root, "shared/data/safety-score-v9/custody-entities.generated.json"), JSON.stringify(buildCustodyEntities(root)));
      return buildV9EvaluationBuildManifest(root).digest;
    };
    const before = digest();
    const binding = { raw: "Fixture", entityId: source.aliases[0].entityId, confidence: "verified",
      exposureLayer: "direct", surfaces: ["oracle-provider", "bridge-protocol"], scopeCoinIds: ["usdt-tether"] };
    source.aliases.push(binding);
    expect(digest()).toBe(before);
    binding.surfaces.push("custody-provider");
    const custody = digest();
    expect(custody).not.toBe(before);
    binding.surfaces = ["custody-provider"];
    expect(digest()).toBe(custody);
    binding.confidence = "probable";
    expect(digest()).not.toBe(custody);
    binding.confidence = "verified";
    binding.scopeCoinIds = ["usdc-circle"];
    expect(digest()).not.toBe(custody);
  });

  it.each([
    "shared/types/safety-score-v9-fact-input-primitives.ts",
    "shared/types/safety-score-v9-operational-resilience-primitives.ts",
    "shared/types/safety-score-v9-vocabulary.ts",
    "shared/lib/safety-score-v9/score.ts",
    "shared/lib/math.ts",
    `${REDEMPTION_DIR}/factory.ts`,
    `${REDEMPTION_DIR}/shared.ts`,
    `${REDEMPTION_DIR}/settlement-order.ts`,
    `${REDEMPTION_DIR}/settlement.ts`,
    "shared/lib/business-calendars.ts",
    "shared/lib/safety-score-v9/gap-index.ts",
    "shared/lib/safety-score-v9/unavailability-roots.ts",
    "shared/data/safety-score-v9/chain-maturity-reviews-v1.ts",
    CANDIDATE_ENTRY,
    "worker/src/lib/safety-score-v9/extension.ts",
    LANE_CATALOG_ENTRY,
    "shared/lib/safety-score-v9/lane-screening-derivation.ts",
    "worker/src/lib/safety-score-v9/extension-oracle.ts",
    "worker/src/lib/safety-score-v9/fact-set.ts",
    "worker/src/lib/safety-score-v9/fact-set-exit.ts",
    "worker/src/lib/safety-score-v9/native-input.ts",
    "worker/src/lib/report-cards-fixed-input.ts",
    "worker/src/lib/safety-score-v9/supply-attribution.ts",
    "shared/lib/safety-score-v9/mechanism-profiles.ts",
    "shared/lib/safety-score-v9/lender-collateral-classes.ts",
    "shared/lib/safety-score-v9/reserve-scope.ts",
    "shared/lib/safety-score-v9/reserve-provenance.ts",
    ...V9_SCORE_INPUT_DATA_PATHS,
  ])("rotates build identity for score-bearing source %s", (path) => {
    const before = sharedBaseline;
    expect(before.files).toContainEqual(expect.objectContaining({ path }));
    writeFileSync(resolve(sharedRoot, path), fixtureBytes(path, "changed score-bearing contract"));
    try {
      const after = buildV9EvaluationBuildManifest(sharedRoot);
      expect(after.domain).toBe(V9_EVALUATION_BUILD_DIGEST_DOMAIN);
      expect(after.digest).not.toBe(before.digest);
      expect(after.files.map((file) => file.path)).toContain(path);
      expect(renderV9EvaluationBuildManifest(after)).toContain(path);
      expect(renderV9EvaluationBuildManifest(after)).toContain(after.digest);
    } finally {
      writeFileSync(resolve(sharedRoot, path), fixtureBytes(path, "fixture"));
    }
  });

  it("binds the configured Worker full-catalog decoder and its transported complete bytes", () => {
    const configPath = resolve(REPO_ROOT, "worker/wrangler.heavy.toml");
    const alias = parseAssignments(readFileSync(configPath, "utf8"))
      .find((assignment) => assignment.section === "alias" && assignment.key === "#pharos-full-catalog");
    expect(alias).toBeDefined();
    const decoder = posix.normalize(posix.join("worker", unquote(alias?.value) ?? ""));
    expect(V9_EVALUATION_BUILD_SOURCE_PATHS).toContain(decoder);
    const packed = "shared/data/stablecoins/coins.worker-full.generated.json";
    expect(evaluatorRuntimeImports(REPO_ROOT, decoder)).toContain(packed);
    expect(V9_EVALUATION_BUILD_SOURCE_PATHS).toContain(packed);
    const root = fixtureRoot();
    const before = buildV9EvaluationBuildManifest(root);
    writeFileSync(resolve(root, decoder), "changed decoder\n");
    const changedDecoder = buildV9EvaluationBuildManifest(root);
    expect(changedDecoder.digest).not.toBe(before.digest);
    writeFileSync(resolve(root, packed), fixtureBytes(packed, "changed full metadata"));
    expect(buildV9EvaluationBuildManifest(root).digest).not.toBe(changedDecoder.digest);
  });

  it("retains the latest per-mechanism capture hash and R2 key binding", () => {
    const root = fixtureRoot();
    const writeCapture = (mechanism: string, timestamp: number, sha256: string) => {
      const path = resolve(root,
        `shared/data/safety-score-v9/mechanism-measurements/${mechanism}/${timestamp}.summary.json`);
      mkdirSync(dirname(path), { recursive: true });
      const r2Key = `captures/${mechanism}/${timestamp}.json.gz`;
      writeFileSync(path, JSON.stringify({
        mechanism, date: String(timestamp), sha256, bytes: 1, r2Key,
        summary: { kind: "cdp-shock-coverage-measurement", block: { timestampUnix: timestamp } },
      }));
      return { sha256, r2Key };
    };
    writeCapture("a", 1, "1".repeat(64));
    const latest = writeCapture("a", 2, "2".repeat(64));
    const other = writeCapture("b", 1, "3".repeat(64));
    const before = buildV9EvaluationBuildManifest(root);
    expect(before.captures).toEqual([latest, other]);
    writeCapture("a", 1, "4".repeat(64));
    expect(buildV9EvaluationBuildManifest(root)).toEqual(before);
    const changed = writeCapture("a", 2, "5".repeat(64));
    const after = buildV9EvaluationBuildManifest(root);
    expect(after.captures).toEqual([changed, other]);
    expect(after.digest).not.toBe(before.digest);
  });

  describe("canonical JSON data identity", () => {
    const JSON_PATH = "shared/data/safety-score-v9/access-lookthrough-reviews-v1.json";
    const TS_DATA_PATH = "shared/data/safety-score-v9/chain-maturity-reviews-v1.ts";
    const value = { reviews: [{ id: "a", reviewedAt: "2026-10-01", weight: 0, note: null }, { id: "b", reviewedAt: "2026-10-02", weight: 1 }] };
    const digestWith = (root: string, path: string, text: string) => {
      writeFileSync(resolve(root, path), text);
      return buildV9EvaluationBuildManifest(root).digest;
    };

    it("keeps identity across formatting and key-order-only edits", () => {
      const root = fixtureRoot();
      const compact = digestWith(root, JSON_PATH, JSON.stringify(value));
      expect(digestWith(root, JSON_PATH, `${JSON.stringify(value, null, 2)}\n`)).toBe(compact);
      const reordered = { reviews: value.reviews.map((review) => Object.fromEntries(Object.entries(review).reverse())) };
      expect(digestWith(root, JSON_PATH, JSON.stringify(reordered, null, 4))).toBe(compact);
      expect(buildV9EvaluationBuildManifest(root).domain).toBe("safety-score-v9.evaluation-build.v2");
    });

    it.each([
      ["a value", { reviews: [{ ...value.reviews[0], weight: 2 }, value.reviews[1]] }],
      ["an evidence date", { reviews: [{ ...value.reviews[0], reviewedAt: "2026-10-03" }, value.reviews[1]] }],
      ["array order", { reviews: [value.reviews[1], value.reviews[0]] }],
      ["zero to null", { reviews: [{ ...value.reviews[0], weight: null }, value.reviews[1]] }],
      ["null to absent", { reviews: [{ id: "a", reviewedAt: "2026-10-01", weight: 0 }, value.reviews[1]] }],
      ["zero to absent", { reviews: [{ id: "a", reviewedAt: "2026-10-01", note: null }, value.reviews[1]] }],
    ])("rotates identity when %s changes", (_label, changed) => {
      const root = fixtureRoot();
      const before = digestWith(root, JSON_PATH, JSON.stringify(value));
      expect(digestWith(root, JSON_PATH, JSON.stringify(changed))).not.toBe(before);
    });

    it.each([
      ["malformed", '{"reviews": [}'],
      ["unsafe-number", '{"weight": 9007199254740993}'],
    ])("fails on %s JSON instead of hashing its bytes", (_label, text) => {
      const root = fixtureRoot();
      writeFileSync(resolve(root, JSON_PATH), text);
      expect(() => buildV9EvaluationBuildManifest(root)).toThrow(`malformed or unsafe: ${JSON_PATH}`);
    });

    it("keeps byte hashing for executable sources, including data-directory modules", () => {
      const root = fixtureRoot();
      for (const path of [TS_DATA_PATH, EVALUATOR_ENTRY]) {
        const before = buildV9EvaluationBuildManifest(root).digest;
        writeFileSync(resolve(root, path), `${readFileSync(resolve(root, path), "utf8")}\n`);
        expect(buildV9EvaluationBuildManifest(root).digest, path).not.toBe(before);
      }
    });
  });

  it("fails when an enumerated contract disappears", () => {
    const root = fixtureRoot();
    rmSync(resolve(root, "shared/types/safety-score-v9.ts"));
    expect(() => buildV9EvaluationBuildManifest(root)).toThrow(/Missing.*safety-score-v9\.ts/);
  });

  it("supports --manifest-only and --inputs-only isolation without cross-writing", () => {
    const root = fixtureRoot();
    const manifestFile = resolve(root, "shared/data/safety-score-v9/evaluation-build-manifest-v1.ts");
    const inputsFile = resolve(root, "scripts/lib/safety-score-v9-evaluation-inputs.mts");
    // --manifest-only writes only the manifest and never creates or edits safety-score-v9-evaluation-inputs.mts.
    runV9EvaluationBuildManifestGenerator(["--manifest-only"], root);
    expect(existsSync(manifestFile)).toBe(true);
    expect(existsSync(inputsFile)).toBe(false);
    runV9EvaluationBuildManifestGenerator(["--manifest-only", "--check"], root);

    // --inputs-only writes only safety-score-v9-evaluation-inputs.mts and works even without generated JSON files.
    rmSync(manifestFile);
    rmSync(resolve(root, "shared/data/safety-score-v9/shock-coverage-runtime.generated.json"));
    runV9EvaluationBuildManifestGenerator(["--inputs-only"], root);
    expect(existsSync(inputsFile)).toBe(true);
    expect(existsSync(manifestFile)).toBe(false);
    runV9EvaluationBuildManifestGenerator(["--inputs-only", "--check"], root);

    expect(() => runV9EvaluationBuildManifestGenerator(["--manifest-only", "--inputs-only"], root))
      .toThrow(/cannot be combined/);
  });
});
