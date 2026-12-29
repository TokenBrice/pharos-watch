#!/usr/bin/env node

import { AGENT_HARNESS_DIRS } from "../lib/agent-harness-dirs.mjs";
import { execFileSync } from "node:child_process";
import { matchesGlob } from "node:path";
import {
  hasCriticalCssPipelineImpact,
  hasDeployImpact,
  hasOgRenderImpact,
  hasOnlyInternalDocsImpact,
  hasPagesDeployImpact,
  hasPagesPublishImpact,
  hasWorkerDeployImpact,
  hasWorkerReleaseImpact,
  isMalformedRepoPath,
  isRootPackageJsonScriptsOnlyInGitRange,
  normalizeRepoPath,
  SAFE_GIT_REF_RE,
  ZERO_SHA_RE,
  type DeployImpactOptions,
} from "../lib/deploy-impact.mts";
import { fetchWorkerDeployments, verifyActiveWorkerDeployment } from "./verify-worker-deployment.ts";
import { collectGitPaths } from "../lib/changed-files.mts";
import {
  changedJsonTopLevelKeys,
  filterFilesByAllowedJsonKeys,
  hasLaneInputImpact,
  hasPagesArtifactImpact,
  isCoinJsonFile,
  laneInputFiles,
  LANE_DELETION_NON_INPUT_PREFIXES,
  LANE_TEST_FILE_PATTERNS,
  preloadJsonDiffEvidence,
  type CoinJsonDiffContext,
  type LaneInputSpec,
} from "../lib/lane-input-closure.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import type { PrImportGraphFs } from "../lib/pr-import-graph.mts";
import { hasV9ContagionInput } from "../../worker/scripts/lib/v9-contagion-inputs.ts";
import { selectChangedGeneratedArtifactIds } from "./select-generated-artifacts.mts";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";

type GitExec = (file: string, args: readonly string[], options: { encoding: "utf8" }) => string;

export type DomainChangeTier = "none" | "notify" | "sizeable-public-change";

export interface DomainClassification {
  domainReasons: string[];
  domainTier: DomainChangeTier;
}

export interface DeployClassification {
  changedFiles: string[];
  deployRequired: boolean;
  docsChanged: boolean;
  docsOnly: boolean;
  domainReasons: string[];
  domainTier: DomainChangeTier;
  pagesArtifactRequired: boolean;
  pagesChanged: boolean;
  pagesCriticalCssFullPass: boolean;
  pagesDeployRequired: boolean;
  pagesOgRenderCheck: boolean;
  reason: string;
  v9ContagionRequired: boolean;
  v9ResourceRequired: boolean;
  workerChanged: boolean;
  /** One selected Worker release always deploys the public/heavy pair. */
  workerDeployRequired: boolean;
  /** True only when a scheduled Pages rebuild fails closed on active Worker parity. */
  workerParityFailed?: boolean;
}

interface ClassifyDeployChangesOptions {
  baseSha?: string;
  eventName?: string;
  execFile?: GitExec;
  headSha?: string;
}

export {
  hasCriticalCssPipelineImpact,
  hasDeployImpact,
  hasOgRenderImpact,
  hasOnlyInternalDocsImpact,
  hasPagesDeployImpact,
  hasPagesPublishImpact,
  hasWorkerDeployImpact,
  hasWorkerReleaseImpact,
};

// The lane's inputs are the modules its setup, live and natural children
// actually bundle (fixture bootstrap, the measured probe and the harness that
// builds and drives them) plus the contagion sub-predicate it can switch on.
// Anything else — a Worker cron, a reserve adapter, an unrelated shared helper —
// cannot change the measured envelope, so the PR-only lane may skip it.
// Nightly remains unconditional, and unknown inputs fail closed below.
const V9_RESOURCE_CLOSURE_ROOTS = [
  "worker/scripts/measure-v9-resource.ts",
  "scripts/maintenance/run-v9-resource-lane.ts",
  "worker/src/lib/__tests__/safety-score-v9-resource-budget.test-support.ts",
  "worker/src/lib/__tests__/safety-score-v9-resource-budget.test.ts",
  "worker/src/lib/__tests__/safety-score-v9-resource-fixture.test-support.ts",
  "worker/src/lib/__tests__/safety-score-v9-resource-probe.test-support.ts",
  "worker/src/lib/__tests__/safety-score-v9-resource-queue-probe.test-support.ts",
  // `worker/wrangler.heavy.toml` aliases `#pharos-full-catalog` here, whereas
  // `package.json#imports` resolves it to `shared/lib/stablecoins/full-catalog.ts`.
  "worker/src/lib/full-stablecoin-catalog.ts",
] as const;
// Selection, transport, policy and calibration inputs that are not import edges
// of the harness. Changing any of them changes what or how the lane measures.
const V9_RESOURCE_PATHS = [
  ".ci/safety-score-v9-resource-budget.json",
  ".github/actions/setup-workspace/action.yml",
  ".github/workflows/pull-request-checks.yml",
  ".github/workflows/nightly-validation.yml",
  "scripts/ci/classify-deploy-changes.ts",
  "scripts/ci/select-generated-artifacts.mts",
  "scripts/lib/automation-registry.mjs",
  "scripts/lib/changed-files.mts",
  // The selector is its own input: a change here redefines what the lane measures.
  "scripts/lib/agent-harness-dirs.mjs",
  "scripts/lib/lane-input-closure.mts",
  "scripts/lib/pr-lanes.mts",
  "scripts/lib/safety-score-v9-evaluation-inputs.mts",
  "scripts/maintenance/generate-pr-workflow-matrix.ts",
  "worker/scripts/calibrate-v9-resource.ts",
] as const;
// Read at runtime rather than imported: the migration set builds the fixture
// schema and the catalog JSON feeds the packed full-registry input.
const V9_RESOURCE_PREFIXES = ["shared/data/stablecoins/", "worker/migrations/"];
const KNOWN_NON_V9_PREFIXES = [
  ...AGENT_HARNESS_DIRS, ".ci/", ".github/", "agents/", "data/", "docs/",
  "functions/", "public/", "scripts/", "shared/", "src/", "tests/", "worker/",
];
const V9_RESOURCE_TOOLCHAIN_PATTERN =
  /(^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|vitest[^/]*|wrangler[^/]*|\.nvmrc|\.npmrc|\.node-version|\.tool-versions|mise\.toml|\.mise\.toml)$/;

const artifactSourceCache = new WeakMap<ReadonlySet<string>, string[]>();

/**
 * Source paths of generated artifacts whose output the lane bundles. The probe
 * imports some generated files as data (the worker-runtime catalog through
 * `shared/lib/stablecoins/worker-runtime-registry.ts`, the report-card registry
 * fingerprint module), so a change to a source of one of them changes the
 * measured bundle without being an import edge of the harness. Outputs are
 * matched against the lane's own closure, so a new artifact joins the lane as
 * soon as one of its outputs does and no artifact id is restated here.
 */
function v9GeneratedArtifactSourcePaths(
  spec: LaneInputSpec,
  options: { cwd: string; fs?: PrImportGraphFs },
): string[] {
  const outputs = laneInputFiles(spec, options);
  const cached = artifactSourceCache.get(outputs);
  if (cached) return cached;
  const artifacts = GENERATED_ARTIFACT_REGISTRY as { outputPaths?: readonly string[]; sourcePaths: readonly string[] }[];
  const files = [...outputs];
  const bundled = artifacts.filter((artifact) =>
    (artifact.outputPaths ?? []).some((output) =>
      outputs.has(output)
      || files.some((file) => file.startsWith(`${output}/`) || (output.includes("*") && matchesGlob(file, output)))));
  const sources = bundled.flatMap((artifact) => artifact.sourcePaths);
  // The closure is cached per checkout, so the derivation is computed once.
  artifactSourceCache.set(outputs, sources);
  return sources;
}

function v9ResourceLaneSpec({ cwd, fs }: { cwd: string; fs?: PrImportGraphFs }): LaneInputSpec {
  const base: LaneInputSpec = {
    id: "v9-resource-lane",
    roots: V9_RESOURCE_CLOSURE_ROOTS,
    prefixes: V9_RESOURCE_PREFIXES,
    patterns: [V9_RESOURCE_TOOLCHAIN_PATTERN],
    // Harness tests are closure roots, so they still select (a deleted root is
    // unresolved); any other test file is no input of the measurement.
    nonInputPatterns: LANE_TEST_FILE_PATTERNS,
    ignoredPrefixes: KNOWN_NON_V9_PREFIXES,
    deletionNonInputPrefixes: LANE_DELETION_NON_INPUT_PREFIXES,
  };
  const artifactSources = v9GeneratedArtifactSourcePaths(base, { cwd, fs });
  return {
    ...base,
    exactPaths: V9_RESOURCE_PATHS,
    // Registry source paths are patterns (`shared/types/**`), so they match here
    // rather than in the literal exact paths.
    matches: (file) =>
      hasV9ContagionInput([file]) || artifactSources.some((pattern) => file === pattern || matchesGlob(file, pattern)),
  };
}

const COMPLIANCE_SIDECAR_PATH_PATTERN = /^shared\/data\/stablecoins\/domains\/compliance\/[^/]+\.json$/;

/**
 * Top-level keys of `shared/data/stablecoins/coins/<id>.json` proven NOT to be
 * read by Safety Score V9 scoring or the V9 resource/contagion lanes (verified
 * across `shared/lib/safety-score-v9/`, `worker/src/lib/safety-score-v9/`, and
 * `scripts/lib/safety-score-v9-evaluation-inputs.mts`). Any other key,
 * added/deleted coin, parse error, or missing diff context fails closed.
 */
export const NON_V9_SCORING_COIN_JSON_KEYS: ReadonlySet<string> = new Set([
  "announcedDate",
  "cmcSlug",
  "collateral",
  "dateHistory",
  "exitMechanism",
  "expectedLaunchDate",
  "featuredContent",
  "geckoId",
  "governanceQuality",
  "identifiers",
  "infrastructures",
  "jurisdiction",
  "launchPhase",
  "launchPhaseDetail",
  "listingStatusReview",
  "marketAvailability",
  "milestones",
  "notices",
  "obituary",
  "oneLiner",
  "pegMechanism",
  "pegScoreCoverage",
  "priceBasis",
  "windDownAnnouncedAt",
  "windDownSourceUrl",
  "yieldConfig",
]);

/**
 * Compliance sidecar keys not read by V9 scoring (`genius` IS read by V9 mint
 * authority extension and stays excluded from this allowlist).
 */
export const NON_V9_SCORING_COMPLIANCE_JSON_KEYS: ReadonlySet<string> = new Set([
  "mica",
]);

function filterV9RelevantFiles(files: readonly string[], coinJsonDiff?: CoinJsonDiffContext): string[] {
  const afterCoins = filterFilesByAllowedJsonKeys(files, {
    isTargetFile: isCoinJsonFile,
    allowedKeys: NON_V9_SCORING_COIN_JSON_KEYS,
    diff: coinJsonDiff,
  });
  return filterFilesByAllowedJsonKeys(afterCoins, {
    isTargetFile: (file) => COMPLIANCE_SIDECAR_PATH_PATTERN.test(file),
    allowedKeys: NON_V9_SCORING_COMPLIANCE_JSON_KEYS,
    diff: coinJsonDiff,
  });
}

export function hasV9ContagionImpact(
  files: readonly string[],
  { coinJsonDiff }: { coinJsonDiff?: CoinJsonDiffContext } = {},
): boolean {
  if (files.length === 0) return true;
  const normalized = files.map((raw) => normalizeRepoPath(raw));
  if (normalized.some((file) => isMalformedRepoPath(file))) return true;
  const relevant = filterV9RelevantFiles(normalized, coinJsonDiff);
  if (relevant.length === 0) return false;
  return hasV9ContagionInput(relevant);
}

export function hasV9ResourceImpact(
  files: readonly string[],
  generatedArtifactIds?: readonly string[],
  { cwd = process.cwd(), fs, coinJsonDiff }: { cwd?: string; fs?: PrImportGraphFs; coinJsonDiff?: CoinJsonDiffContext } = {},
): boolean {
  if (files.length === 0) return true;
  const normalized = files.map((raw) => normalizeRepoPath(raw));
  if (normalized.some((file) => isMalformedRepoPath(file))) return true;
  // Filter non-V9-scoring coin/compliance JSON edits BEFORE artifact-id and
  // v9GeneratedArtifactSourcePaths short-circuits, failing closed on any
  // parse error, add/delete, missing diff context, or non-allowlisted key.
  const relevant = filterV9RelevantFiles(normalized, coinJsonDiff);
  if (relevant.length === 0) return false;
  const effectiveArtifactIds = generatedArtifactIds && relevant.length === normalized.length
    ? generatedArtifactIds
    : selectChangedGeneratedArtifactIds(relevant);
  // Two artifacts the probe packs through an input rather than an output, so
  // the output-derived rule above cannot place them: the packed worker catalog
  // is the probe's `#pharos-full-catalog` input, and the evaluation build
  // manifest gates which inputs the fixture derives from that catalog.
  if (effectiveArtifactIds.includes("safety-score-v9-evaluation-build")) return true;
  if (effectiveArtifactIds.includes("stablecoin-worker-full-catalog")) return true;
  return hasLaneInputImpact(relevant, v9ResourceLaneSpec({ cwd, fs }), { cwd, fs });
}

const LISTING_DECISION_PATHS = new Set([
  "shared/data/stablecoins/listing-decisions.json",
]);

type BlobPresence = "present" | "absent" | "unknown";

/**
 * Check coin file presence at a ref using tree-only git commands so blobless
 * shallow checkouts cannot misclassify a modified coin as added or removed.
 */
function coinBlobPresenceAtRef(
  file: string,
  ref: string,
  exec: NonNullable<CoinJsonDiffContext["execFile"]>,
): BlobPresence {
  if (!ref || ZERO_SHA_RE.test(ref) || !SAFE_GIT_REF_RE.test(ref)) return "unknown";
  try {
    exec("git", ["cat-file", "-e", `${ref}^{commit}`], { encoding: "utf8" });
    const tree = exec("git", ["ls-tree", "--name-only", ref, "--", file], { encoding: "utf8" }).toString();
    const entries = tree.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return entries.includes(file) ? "present" : "absent";
  } catch {
    return "unknown";
  }
}

/**
 * Detect Operator-owned domain changes (methodology ledger/versions, listing
 * decisions, coin listing status or add/remove, and editorial scenarios/changelogs)
 * so CI surfaces an Operator Visibility Report before merge.
 */
export function classifyDomainChanges(
  files: readonly string[],
  coinJsonDiff?: CoinJsonDiffContext,
): DomainClassification {
  const sizeableReasons: string[] = [];
  const notifyReasons: string[] = [];
  const exec = coinJsonDiff?.execFile ?? ((cmd: string, args: readonly string[], options: { encoding: "utf8" }) => execFileSync(cmd, [...args], options));
  for (const raw of files) {
    const file = normalizeRepoPath(raw);
    if (file === ".ci/adr3-methodology-ledger.json") {
      sizeableReasons.push("Methodology ledger changed (.ci/adr3-methodology-ledger.json)");
    } else if (file.startsWith("shared/lib/methodology-versions/")) {
      sizeableReasons.push(`Methodology version source changed (${file})`);
    } else if (LISTING_DECISION_PATHS.has(file)) {
      sizeableReasons.push(`Listing decisions changed (${file})`);
    } else if (isCoinJsonFile(file)) {
      const coinId = file.slice("shared/data/stablecoins/coins/".length, -".json".length);
      if (coinJsonDiff?.baseSha && coinJsonDiff?.headSha) {
        const changedKeys = changedJsonTopLevelKeys(file, coinJsonDiff);
        if (changedKeys !== null) {
          if (changedKeys.includes("status")) {
            sizeableReasons.push(`Coin listing status changed (${coinId})`);
          }
        } else {
          const inBase = coinBlobPresenceAtRef(file, coinJsonDiff.baseSha, exec);
          const inHead = coinBlobPresenceAtRef(file, coinJsonDiff.headSha, exec);
          if (inBase === "absent" && inHead === "present") {
            sizeableReasons.push(`Coin added to catalog (${coinId})`);
          } else if (inBase === "present" && inHead === "absent") {
            sizeableReasons.push(`Coin removed from catalog (${coinId})`);
          } else {
            notifyReasons.push(`Coin metadata changed (${coinId}; status diff unavailable)`);
          }
        }
      } else {
        notifyReasons.push(`Coin metadata changed (${coinId}; status diff unavailable)`);
      }
    } else if (file === "data/failure-scenarios.json") {
      notifyReasons.push("Failure scenarios updated (data/failure-scenarios.json)");
    } else if (file.startsWith("shared/data/methodology-changelogs/")) {
      notifyReasons.push(`Methodology changelog updated (${file})`);
    }
  }
  const domainReasons = [...new Set([...sizeableReasons, ...notifyReasons])].sort();
  const domainTier: DomainChangeTier = sizeableReasons.length > 0
    ? "sizeable-public-change"
    : notifyReasons.length > 0
      ? "notify"
      : "none";
  return { domainTier, domainReasons };
}

export function classifyChangedFiles(
  changedFiles: readonly string[],
  {
    reason,
    coinJsonDiff,
    deployImpactOptions,
  }: {
    reason?: string;
    coinJsonDiff?: CoinJsonDiffContext;
    deployImpactOptions?: DeployImpactOptions;
  } = {},
): DeployClassification {
  const normalizedFiles = [...new Set(changedFiles.map((file) => normalizeRepoPath(file)))].sort();
  // Preload all coin & compliance JSON diffs in one `git cat-file --batch` pass
  // so Pages, domain, V9 contagion, and V9 resource classifiers share one map.
  if (coinJsonDiff) {
    const jsonTargets = normalizedFiles.filter(
      (file) => isCoinJsonFile(file) || COMPLIANCE_SIDECAR_PATH_PATTERN.test(file),
    );
    if (jsonTargets.length > 0) preloadJsonDiffEvidence(jsonTargets, coinJsonDiff);
  }
  const pagesChanged = hasPagesDeployImpact(normalizedFiles, deployImpactOptions);
  // Publishable Pages changes still drive the deploy; the PR artifact lane
  // builds only for the export's import closure or one of its declared inputs.
  const pagesDeployRequired = hasPagesPublishImpact(normalizedFiles, deployImpactOptions);
  const pagesArtifactRequired = hasPagesArtifactImpact(normalizedFiles, { coinJsonDiff });
  const workerChanged = hasWorkerDeployImpact(normalizedFiles, deployImpactOptions);
  const workerDeployRequired = hasWorkerReleaseImpact(normalizedFiles, deployImpactOptions);
  const generatedArtifactIds = selectChangedGeneratedArtifactIds(normalizedFiles);
  const { domainTier, domainReasons } = classifyDomainChanges(normalizedFiles, coinJsonDiff);
  return {
    changedFiles: normalizedFiles,
    deployRequired: hasDeployImpact(normalizedFiles, deployImpactOptions),
    docsChanged: normalizedFiles.some((file) => hasOnlyInternalDocsImpact([file])),
    docsOnly: hasOnlyInternalDocsImpact(normalizedFiles),
    domainReasons,
    domainTier,
    pagesArtifactRequired,
    pagesChanged,
    pagesCriticalCssFullPass: hasCriticalCssPipelineImpact(normalizedFiles, deployImpactOptions),
    pagesDeployRequired,
    pagesOgRenderCheck: hasOgRenderImpact(normalizedFiles, deployImpactOptions),
    v9ContagionRequired: hasV9ContagionImpact(normalizedFiles, { coinJsonDiff }),
    v9ResourceRequired: hasV9ResourceImpact(normalizedFiles, generatedArtifactIds, { coinJsonDiff }),
    reason:
      reason ??
      (normalizedFiles.length > 0
        ? `Detected ${normalizedFiles.length} changed file(s)`
        : "No changed files detected"),
    workerChanged,
    workerDeployRequired,
  };
}

export function classifyDeployChanges({
  baseSha,
  eventName,
  execFile = execFileSync as GitExec,
  headSha,
}: ClassifyDeployChangesOptions = {}): DeployClassification {
  const fullDeploy = (reason: string): DeployClassification => ({
    changedFiles: [],
    deployRequired: true,
    docsChanged: false,
    docsOnly: false,
    domainReasons: [`Domain diff unavailable (${reason})`],
    domainTier: "notify",
    pagesArtifactRequired: true,
    pagesChanged: true,
    pagesCriticalCssFullPass: true,
    pagesDeployRequired: true,
    pagesOgRenderCheck: true,
    reason,
    v9ContagionRequired: true,
    v9ResourceRequired: true,
    workerChanged: true,
    workerDeployRequired: true,
  });
  if (eventName !== "push") {
    return fullDeploy(`Non-push event (${eventName ?? "unknown"}) runs the full deploy workflow`);
  }

  if (!baseSha || ZERO_SHA_RE.test(baseSha) || !headSha) {
    return fullDeploy("Missing push diff base/head; falling back to full deploy path");
  }

  let changedFiles = [];
  try {
    changedFiles = collectGitPaths(
      { kind: "range", base: baseSha, head: headSha, noRenames: true },
      { execFile: (file, args, options) => execFile(file, args, options).toString() },
    );
  } catch {
    return fullDeploy(`Failed to diff ${baseSha}...${headSha}; falling back to full deploy path`);
  }

  const normalizedChanged = changedFiles.map((file) => normalizeRepoPath(file));
  const deployImpactOptions: DeployImpactOptions | undefined = normalizedChanged.includes("package.json")
    ? { rootPackageJsonScriptsOnly: isRootPackageJsonScriptsOnlyInGitRange({ baseSha, headSha, execFile }) }
    : undefined;

  return classifyChangedFiles(changedFiles, {
    coinJsonDiff: { baseSha, headSha, execFile },
    deployImpactOptions,
    reason:
      changedFiles.length > 0
        ? `Detected ${changedFiles.length} changed file(s) in push range`
        : "No changed files detected in push range",
  });
}

function writeGithubOutputLine(key: string, value: string): void {
  process.stdout.write(`${key}=${value}\n`);
}

export function emitGithubOutputs(classification: DeployClassification): void {
  writeGithubOutputLine("docs_only", classification.docsOnly ? "true" : "false");
  writeGithubOutputLine("pages_artifact_required", classification.pagesArtifactRequired ? "true" : "false");
  writeGithubOutputLine("pages_critical_css_full_pass", classification.pagesCriticalCssFullPass ? "true" : "false");
  writeGithubOutputLine("pages_deploy_required", classification.pagesDeployRequired ? "true" : "false");
  writeGithubOutputLine("pages_og_render_check", classification.pagesOgRenderCheck ? "true" : "false");
  writeGithubOutputLine("v9_contagion_required", classification.v9ContagionRequired ? "true" : "false");
  writeGithubOutputLine("v9_resource_required", classification.v9ResourceRequired ? "true" : "false");
  writeGithubOutputLine("worker_deploy_required", classification.workerDeployRequired ? "true" : "false");
  writeGithubOutputLine("worker_parity_failed", classification.workerParityFailed ? "true" : "false");
}

export const LIVE_PAGES_RELEASE_MARKER_URL = "https://stablecoin-dashboard.pages.dev/__pharos_release.json";
const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const RELEASE_MARKER_TIMEOUT_MS = 15_000;
const DAY_MS = 86_400_000;

export interface PagesReleaseFreshnessResult {
  fresh: boolean;
  reason: string;
}

export async function checkLivePagesReleaseFreshness({
  headSha,
  fetchImpl = fetch,
  markerUrl = LIVE_PAGES_RELEASE_MARKER_URL,
  now = () => Date.now(),
}: {
  headSha?: string;
  fetchImpl?: typeof fetch;
  markerUrl?: string;
  now?: () => number;
} = {}): Promise<PagesReleaseFreshnessResult> {
  if (!headSha || !FULL_SHA_RE.test(headSha)) {
    return { fresh: false, reason: "missing or invalid head SHA" };
  }
  const nowMs = now();
  const nowDate = new Date(nowMs);
  const todayUtc = nowDate.toISOString().slice(0, 10);
  const yesterdayUtc = new Date(nowMs - DAY_MS).toISOString().slice(0, 10);
  const isMondayUtc = nowDate.getUTCDay() === 1;

  let response: Response;
  try {
    const url = new URL(markerUrl);
    url.searchParams.set("cache", String(nowMs));
    response = await fetchImpl(url, {
      cache: "no-store",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(RELEASE_MARKER_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { fresh: false, reason: `live release marker fetch failed: ${message}` };
  }

  if (!response.ok) {
    await response.body?.cancel();
    return { fresh: false, reason: `live release marker returned HTTP ${response.status}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    return { fresh: false, reason: "live release marker is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { fresh: false, reason: "live release marker is not a JSON object" };
  }
  const marker = parsed as Record<string, unknown>;
  if (typeof marker.commit !== "string" || marker.commit !== headSha) {
    return { fresh: false, reason: `live release marker commit mismatch (got ${String(marker.commit ?? "missing")})` };
  }
  if (marker.refreshComplete !== true) {
    return { fresh: false, reason: `live release marker refreshComplete is not true (got ${String(marker.refreshComplete)})` };
  }
  if (typeof marker.datasetEditionDate !== "string" || marker.datasetEditionDate !== yesterdayUtc) {
    return {
      fresh: false,
      reason: `live release marker datasetEditionDate mismatch (expected ${yesterdayUtc}, got ${String(marker.datasetEditionDate ?? "missing")})`,
    };
  }
  if (typeof marker.latestDailyDigestDate !== "string" || marker.latestDailyDigestDate !== todayUtc) {
    return {
      fresh: false,
      reason: `live release marker latestDailyDigestDate mismatch (expected ${todayUtc}, got ${String(marker.latestDailyDigestDate ?? "missing")})`,
    };
  }
  if (isMondayUtc) {
    const expectedWeekly = `${todayUtc}-weekly`;
    if (typeof marker.latestWeeklyDigestDate !== "string" || marker.latestWeeklyDigestDate !== expectedWeekly) {
      return {
        fresh: false,
        reason: `live release marker latestWeeklyDigestDate mismatch (expected ${expectedWeekly}, got ${String(marker.latestWeeklyDigestDate ?? "missing")})`,
      };
    }
  }
  return {
    fresh: true,
    reason: `live release marker is fresh for commit ${headSha.slice(0, 7)}, dataset ${yesterdayUtc}, daily ${todayUtc}${isMondayUtc ? `, weekly ${todayUtc}-weekly` : ""}`,
  };
}

export async function activatedWorkerBase(
  env: NodeJS.ProcessEnv,
  {
    fetchImpl = fetch,
    execFile = (cmd: string, args: readonly string[]) => execFileSync(cmd, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  }: {
    fetchImpl?: typeof fetch;
    execFile?: (cmd: string, args: readonly string[]) => string;
  } = {},
): Promise<string | undefined> {
  try {
    const shas = await Promise.all(["stablecoin-api", "stablecoin-heavy"].map(async (script) => {
      const [active] = await fetchWorkerDeployments(env, fetchImpl, script);
      const message = active?.annotations?.["workers/message"] ?? "";
      const match = /^GitHub Actions deploy ([a-f0-9]{40})$/.exec(message);
      if (!match) throw new Error("Missing deployment SHA");
      verifyActiveWorkerDeployment(active, message);
      return match[1];
    }));
    if (shas[0] !== shas[1]) return undefined;
    execFile("git", ["merge-base", "--is-ancestor", shas[0], env.DEPLOY_HEAD_SHA ?? "HEAD"]);
    return shas[0];
  } catch {
    return undefined;
  }
}

function surfacePlan({
  pagesDeployRequired,
  workerDeployRequired,
  workerParityFailed = false,
  reason,
}: {
  pagesDeployRequired: boolean;
  workerDeployRequired: boolean;
  workerParityFailed?: boolean;
  reason: string;
}): DeployClassification {
  return {
    changedFiles: [],
    deployRequired: pagesDeployRequired || workerDeployRequired,
    docsChanged: false,
    docsOnly: false,
    domainReasons: [],
    domainTier: "none",
    pagesArtifactRequired: pagesDeployRequired,
    pagesChanged: pagesDeployRequired,
    pagesCriticalCssFullPass: pagesDeployRequired,
    pagesDeployRequired,
    pagesOgRenderCheck: pagesDeployRequired,
    reason,
    v9ContagionRequired: workerDeployRequired,
    v9ResourceRequired: workerDeployRequired,
    workerChanged: workerDeployRequired,
    workerDeployRequired,
    workerParityFailed,
  };
}

export async function runCli(
  env: NodeJS.ProcessEnv = process.env,
  json = false,
  deps: {
    fetchImpl?: typeof fetch;
    execFile?: (cmd: string, args: readonly string[]) => string;
    now?: () => number;
  } = {},
): Promise<DeployClassification> {
  const eventName = env.DEPLOY_EVENT_NAME;
  let classification: DeployClassification;

  if (eventName === "schedule") {
    const activeBase = await activatedWorkerBase(env, deps);
    if (!activeBase) {
      const reason = "Scheduled Pages rebuild blocked: unable to verify matching active production Worker deployment SHA";
      console.error(`::error::${reason}`);
      classification = surfacePlan({
        pagesDeployRequired: false,
        workerDeployRequired: false,
        workerParityFailed: true,
        reason,
      });
    } else {
      const workerDiff = classifyDeployChanges({
        baseSha: activeBase,
        eventName: "push",
        headSha: env.DEPLOY_HEAD_SHA,
        execFile: deps.execFile,
      });
      if (workerDiff.workerDeployRequired) {
        const reason = `Scheduled Pages rebuild blocked: active production Workers (${activeBase.slice(0, 7)}) lag behind main with Worker-impacting changes (${workerDiff.reason})`;
        console.error(`::error::${reason}`);
        classification = surfacePlan({
          pagesDeployRequired: false,
          workerDeployRequired: false,
          workerParityFailed: true,
          reason,
        });
      } else {
        const freshness = await checkLivePagesReleaseFreshness({
          headSha: env.DEPLOY_HEAD_SHA,
          fetchImpl: deps.fetchImpl,
          now: deps.now,
        });
        classification = surfacePlan({
          pagesDeployRequired: !freshness.fresh,
          workerDeployRequired: false,
          workerParityFailed: false,
          reason: freshness.fresh
            ? `Scheduled Pages rebuild skipped: Worker parity verified (${activeBase.slice(0, 7)}); ${freshness.reason}`
            : `Scheduled Pages rebuild required: Worker parity verified (${activeBase.slice(0, 7)}); ${freshness.reason}`,
        });
      }
    }
  } else if (eventName === "workflow_dispatch") {
    const rawSurface = (env.MANUAL_SURFACE ?? "").trim();
    const surface = rawSurface === "" ? "auto" : rawSurface;
    if (surface === "both") {
      classification = surfacePlan({
        pagesDeployRequired: true,
        workerDeployRequired: true,
        workerParityFailed: false,
        reason: "Manual dispatch selected surface=both",
      });
    } else if (surface === "worker") {
      classification = surfacePlan({
        pagesDeployRequired: false,
        workerDeployRequired: true,
        workerParityFailed: false,
        reason: "Manual dispatch selected surface=worker",
      });
    } else if (surface === "pages") {
      classification = surfacePlan({
        pagesDeployRequired: true,
        workerDeployRequired: false,
        workerParityFailed: false,
        reason: "Manual dispatch selected surface=pages",
      });
    } else if (surface === "auto") {
      const activeBase = await activatedWorkerBase(env, deps);
      const workerRequired = activeBase === undefined
        || classifyDeployChanges({
          baseSha: activeBase,
          eventName: "push",
          headSha: env.DEPLOY_HEAD_SHA,
          execFile: deps.execFile,
        }).workerDeployRequired;
      const forcePages = env.FORCE_PAGES_REBUILD === "true";
      let pagesRequired = forcePages || workerRequired;
      let pagesReason = forcePages
        ? "force_pages_rebuild=true"
        : workerRequired
          ? "Worker deploy selected"
          : "";
      if (!pagesRequired) {
        const freshness = await checkLivePagesReleaseFreshness({
          headSha: env.DEPLOY_HEAD_SHA,
          fetchImpl: deps.fetchImpl,
          now: deps.now,
        });
        pagesRequired = !freshness.fresh;
        pagesReason = freshness.reason;
      }
      classification = surfacePlan({
        pagesDeployRequired: pagesRequired,
        workerDeployRequired: workerRequired,
        workerParityFailed: false,
        reason: `Manual dispatch surface=auto (worker=${workerRequired ? "required" : `current@${activeBase!.slice(0, 7)}`}; pages=${pagesRequired ? "required" : "fresh"}: ${pagesReason})`,
      });
    } else {
      throw new Error(`Unsupported manual surface: ${surface}`);
    }
  } else {
    classification = classifyDeployChanges({
      baseSha: env.DEPLOY_BASE_SHA,
      eventName,
      headSha: env.DEPLOY_HEAD_SHA,
      execFile: deps.execFile,
    });
    classification.workerParityFailed = false;

    if (env.DEPLOY_COMPARE_ACTIVE_WORKERS === "true") {
      const worker = classifyDeployChanges({
        baseSha: await activatedWorkerBase(env, deps),
        eventName,
        headSha: env.DEPLOY_HEAD_SHA,
        execFile: deps.execFile,
      });
      classification.workerDeployRequired = worker.workerDeployRequired;
      classification.workerChanged = worker.workerChanged;
      classification.deployRequired = classification.pagesDeployRequired || worker.workerDeployRequired;
      classification.reason = `${classification.reason}; active Worker comparison: ${worker.reason}`;
      console.error(`[deploy-changes] Active Worker comparison: ${worker.reason}`);
    }
  }

  if (json) {
    console.log(JSON.stringify(classification));
    return classification;
  }
  console.error(`[deploy-changes] ${classification.reason}`);
  if (classification.changedFiles.length > 0) {
    for (const file of classification.changedFiles) {
      console.error(`  - ${file}`);
    }
  }
  console.error(`[deploy-changes] pages_changed=${classification.pagesChanged}`);
  console.error(`[deploy-changes] pages_artifact_required=${classification.pagesArtifactRequired}`);
  console.error(`[deploy-changes] pages_critical_css_full_pass=${classification.pagesCriticalCssFullPass}`);
  console.error(`[deploy-changes] pages_deploy_required=${classification.pagesDeployRequired}`);
  console.error(`[deploy-changes] pages_og_render_check=${classification.pagesOgRenderCheck}`);
  console.error(`[deploy-changes] worker_changed=${classification.workerChanged}`);
  console.error(`[deploy-changes] worker_deploy_required=${classification.workerDeployRequired}`);
  console.error(`[deploy-changes] worker_parity_failed=${Boolean(classification.workerParityFailed)}`);
  console.error(`[deploy-changes] deploy_required=${classification.deployRequired}`);
  console.error(`[deploy-changes] docs_changed=${classification.docsChanged}`);
  console.error(`[deploy-changes] docs_only=${classification.docsOnly}`);
  console.error(`[deploy-changes] v9_contagion_required=${classification.v9ContagionRequired}`);
  console.error(`[deploy-changes] v9_resource_required=${classification.v9ResourceRequired}`);

  emitGithubOutputs(classification);
  return classification;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: node scripts/ci/classify-deploy-changes.ts [--json]")) return;
  return runCli(process.env, values.json === true);
});
