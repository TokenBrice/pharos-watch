import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { require as loadTs } from "tsx/cjs/api";
import type * as RedemptionRegistry from "@shared/lib/redemption-backstop-configs";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { collectV9EvaluatorSourcePaths, MANIFEST_PATH } from "../lib/safety-score-v9-evaluation-closure.mts";
import { V9_CATALOG_DECODER_PATHS, V9_SCORE_INPUT_DATA_PATHS } from "../lib/safety-score-v9-evaluation-data.mts";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";
import {
  CAPTURE_SUMMARY_SUFFIX,
  MECHANISM_MEASUREMENT_ROOT,
  parseMechanismCaptureSummary,
} from "../lib/mechanism-measurement/capture-summary";

export const V9_EVALUATION_BUILD_DIGEST_DOMAIN = "safety-score-v9.evaluation-build.v2";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const INPUTS_PATH = "scripts/lib/safety-score-v9-evaluation-inputs.mts";

const CANONICAL_JSON_PATHS: ReadonlySet<string> = new Set(V9_SCORE_INPUT_DATA_PATHS.filter((path) => path.endsWith(".json")));

const REDEMPTION_DIR = "shared/lib/redemption-backstop-configs/";
const REDEMPTION_REGISTRY = `${REDEMPTION_DIR}index.ts`;

function assertNoUndefinedValues(value: unknown, path: string): void {
  if (value === undefined) {
    throw new Error(`Redemption config contains explicit undefined value at ${path}`);
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoUndefinedValues(value[index], `${path}[${index}]`);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      assertNoUndefinedValues(record[key], `${path}.${key}`);
    }
  }
}

// Every physical shard remains a regeneration trigger. Only the assembled registry
// contributes data to the digest, so moving a row cannot change its identity.
function redemptionRegistryInput(root: string) {
  // The generator can run repeatedly against edited shards in the same process.
  // Evict only this checkout's registry modules from the scoped tsx loader.
  const configRoot = resolve(root, REDEMPTION_DIR) + sep;
  for (const key of Object.keys(loadTs.cache)) {
    if (key.startsWith(configRoot)) delete loadTs.cache[key];
  }
  const registry = loadTs(resolve(root, REDEMPTION_REGISTRY), import.meta.url) as typeof RedemptionRegistry;
  const dataPaths = new Set([
    `${REDEMPTION_DIR}manifest.ts`,
    `${REDEMPTION_DIR}review-dates.ts`,
    `${REDEMPTION_DIR}offchain-issuer/discovery.ts`,
  ]);
  for (const family of registry.REDEMPTION_BACKSTOP_CONFIG_MANIFEST) {
    dataPaths.add(family.filePath);
    for (const entry of family.entries) {
      if (entry.sourceFilePath) dataPaths.add(entry.sourceFilePath);
    }
  }
  // Unlisted modules, including factory, shared helpers and settlement logic,
  // retain byte identity. Never let source annotations exclude external code.
  for (const path of dataPaths) {
    if (
      path === REDEMPTION_REGISTRY || !path.startsWith(REDEMPTION_DIR) ||
      /\/(factory|shared|settlement|settlement-order)\.ts$/.test(path)
    ) {
      throw new Error(`Invalid redemption config data path: ${path}`);
    }
  }
  const configs = Object.entries(registry.REDEMPTION_BACKSTOP_CONFIGS).map(([id, config]) => {
    const { notes: _displayOnly, ...terms } = config as typeof config & { notes?: string[] };
    // Reject explicit `undefined` properties before stable JSON drops them:
    // spreads over defaults (e.g. `costModel` -> `v9RouteCostTerms`) treat
    // explicit `undefined` differently from key absence and would change
    // scoring without rotating the canonical digest.
    assertNoUndefinedValues(terms, `REDEMPTION_BACKSTOP_CONFIGS.${id}`);
    return [id, terms];
  });
  return { dataPaths, bytes: stableJsonStringifyV1(Object.fromEntries(configs)) };
}

export interface V9EvaluationBuildManifestFile {
  path: string;
  sha256: string;
}

export interface V9EvaluationBuildManifestCapture {
  sha256: string;
  r2Key: string;
}

export interface V9EvaluationBuildManifest {
  schemaVersion: 1;
  domain: typeof V9_EVALUATION_BUILD_DIGEST_DOMAIN;
  files: V9EvaluationBuildManifestFile[];
  captures?: V9EvaluationBuildManifestCapture[];
  digest: string;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Formatting-neutral identity for reviewed JSON data: hash the parsed value's
 * stable serialization, so whitespace and key order do not rotate the build
 * while every value, array order and null/absent/zero distinction does.
 * Malformed or unsafe JSON fails; executable sources keep byte hashing.
 */
function canonicalJsonBytes(path: string, text: string): string {
  try {
    return stableJsonStringifyV1(JSON.parse(text));
  } catch (error) {
    throw new Error(`Safety Score v9 evaluation-build JSON input is malformed or unsafe: ${path}`, { cause: error });
  }
}

export function collectV9EvaluationBuildSourcePaths(
  root = REPO_ROOT,
  evaluatorPaths: readonly string[] = collectV9EvaluatorSourcePaths(root),
): string[] {
  const sorted = [...evaluatorPaths, ...V9_SCORE_INPUT_DATA_PATHS, ...V9_CATALOG_DECODER_PATHS].sort();
  const missing = sorted.filter((path) => !existsSync(resolve(root, path)));
  if (missing.length > 0) {
    throw new Error(`Missing Safety Score v9 evaluation-build sources: ${missing.join(", ")}`);
  }
  return sorted;
}

// Preserve source iteration for research and fixture consumers without importing the
// generator's own output or reading its prerequisites at module initialization.
export const V9_EVALUATION_BUILD_SOURCE_PATHS: Iterable<string> = {
  *[Symbol.iterator]() {
    yield* collectV9EvaluationBuildSourcePaths();
  },
};

export function collectV9EvaluationBuildCaptureRefs(root = REPO_ROOT): V9EvaluationBuildManifestCapture[] {
  const measurementRoot = resolve(root, MECHANISM_MEASUREMENT_ROOT);
  if (!existsSync(measurementRoot)) return [];
  const latestByMechanism = new Map<string, { timestampUnix: number; ref: V9EvaluationBuildManifestCapture }>();
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(CAPTURE_SUMMARY_SUFFIX)) continue;
      const captureSummary = parseMechanismCaptureSummary(JSON.parse(readFileSync(path, "utf8")), path);
      const summary = captureSummary.summary;
      if (summary.kind !== "cdp-shock-coverage-measurement") continue;
      if (!("block" in summary) || !summary.block || typeof summary.block !== "object") continue;
      if (!("timestampUnix" in summary.block) || typeof summary.block.timestampUnix !== "number") continue;
      const current = latestByMechanism.get(captureSummary.mechanism);
      if (!current || summary.block.timestampUnix > current.timestampUnix) {
        latestByMechanism.set(captureSummary.mechanism, {
          timestampUnix: summary.block.timestampUnix,
          ref: { sha256: captureSummary.sha256, r2Key: captureSummary.r2Key },
        });
      }
    }
  };
  visit(measurementRoot);
  return [...latestByMechanism.values()]
    .map((entry) => entry.ref)
    .sort((left, right) => left.r2Key.localeCompare(right.r2Key));
}

export function buildV9EvaluationBuildManifest(
  root = REPO_ROOT,
  evaluatorPaths?: readonly string[],
): V9EvaluationBuildManifest {
  const paths = collectV9EvaluationBuildSourcePaths(root, evaluatorPaths);
  const redemption = paths.includes(REDEMPTION_REGISTRY) ? redemptionRegistryInput(root) : null;
  const files = paths.filter((path) => !redemption?.dataPaths.has(path)).map((path) => {
    if (redemption && path === REDEMPTION_REGISTRY) return { path, sha256: sha256(redemption.bytes) };
    const bytes = readFileSync(resolve(root, path));
    const input = CANONICAL_JSON_PATHS.has(path) ? canonicalJsonBytes(path, bytes.toString("utf8")) : bytes;
    return { path, sha256: sha256(input) };
  });
  const captures = collectV9EvaluationBuildCaptureRefs(root);
  const payload: Omit<V9EvaluationBuildManifest, "digest"> = {
    schemaVersion: 1,
    domain: V9_EVALUATION_BUILD_DIGEST_DOMAIN,
    files,
    ...(captures.length > 0 ? { captures } : {}),
  };
  return { ...payload, digest: sha256(JSON.stringify(payload)) };
}

export function renderV9EvaluationBuildManifest(manifest: V9EvaluationBuildManifest): string {
  return [
    "// Generated by scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts.",
    "// Do not edit manually.",
    `export const SAFETY_SCORE_V9_EVALUATION_BUILD_MANIFEST = ${JSON.stringify(manifest, null, 2)} as const;`,
    "",
    "export const SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST =",
    "  SAFETY_SCORE_V9_EVALUATION_BUILD_MANIFEST.digest;",
    "",
  ].join("\n");
}

function renderEvaluatorInputs(paths: readonly string[]): string {
  return [
    "// Generated by scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts.",
    'import { V9_CATALOG_DECODER_PATHS, V9_SCORE_INPUT_DATA_PATHS } from "./safety-score-v9-evaluation-data.mts";',
    "",
    "export { V9_SCORE_INPUT_DATA_PATHS };",
    "export const V9_SCORE_EVALUATOR_SOURCE_PATHS = [",
    ...paths.map((path) => `  ${JSON.stringify(path)},`),
    "] as const;",
    "",
    "export const V9_EVALUATION_BUILD_SOURCE_PATHS = [",
    "  ...V9_SCORE_EVALUATOR_SOURCE_PATHS,",
    "  ...V9_SCORE_INPUT_DATA_PATHS,",
    "  ...V9_CATALOG_DECODER_PATHS,",
    "] as const;",
    "",
  ].join("\n");
}

export function runV9EvaluationBuildManifestGenerator(args = process.argv.slice(2), root = REPO_ROOT): void {
  const allowed = new Set(["--check", "--manifest-only", "--inputs-only"]);
  const unknown = args.filter((arg) => !allowed.has(arg));
  if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(", ")}`);
  const check = args.includes("--check");
  const manifestOnly = args.includes("--manifest-only");
  const inputsOnly = args.includes("--inputs-only");
  if (manifestOnly && inputsOnly) {
    throw new Error("--manifest-only and --inputs-only cannot be combined");
  }
  const evaluatorPaths = collectV9EvaluatorSourcePaths(root);
  if (inputsOnly) {
    syncGeneratedArtifacts({
      artifacts: [{ path: resolve(root, INPUTS_PATH), contents: renderEvaluatorInputs(evaluatorPaths) }],
      check,
      staleMessage:
        "Safety Score v9 evaluation inputs manifest is stale. Run node --import tsx scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts --inputs-only.",
      currentMessage: `Safety Score v9 evaluation inputs manifest is current (${evaluatorPaths.length} evaluator sources).`,
      writtenMessage: `Generated Safety Score v9 evaluation inputs manifest (${evaluatorPaths.length} evaluator sources).`,
    });
    return;
  }
  const manifest = buildV9EvaluationBuildManifest(root, evaluatorPaths);
  syncGeneratedArtifacts({
    artifacts: [
      ...(manifestOnly ? [] : [{ path: resolve(root, INPUTS_PATH), contents: renderEvaluatorInputs(evaluatorPaths) }]),
      { path: resolve(root, MANIFEST_PATH), contents: renderV9EvaluationBuildManifest(manifest) },
    ],
    check,
    staleMessage:
      "Safety Score v9 evaluation-build manifest is stale. Run npm run generate:safety-score-v9-evaluation-build.",
    currentMessage: `Safety Score v9 evaluation-build manifest is current (${manifest.digest}).`,
    writtenMessage: `Generated Safety Score v9 evaluation-build manifest (${manifest.digest}).`,
  });
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  runV9EvaluationBuildManifestGenerator();
}
