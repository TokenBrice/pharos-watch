import { execFileSync } from "node:child_process";
import { isRecord } from "../../shared/lib/type-guards.ts";
import { DEPLOY_IMPACT_REGISTRY, SOCIAL_CARD_FONT_PREFIX } from "./automation-registry.mjs";

export function normalizeRepoPath(path: string): string {
  return path.replaceAll("\\", "/");
}

const FULL_DEPLOY_INFRA_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.fullDeployInfra.exactPaths);
const FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS = new Set<string>(
  DEPLOY_IMPACT_REGISTRY.fullDeployInfra.scriptsOnlyExemptPaths ?? [],
);
const FULL_DEPLOY_GUARDRAIL_EXACT_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.fullDeployGuardrails.exactPaths);
const PAGES_ONLY_INFRA_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.pages.workflowOnlyExactPaths);
const PAGES_CHANGE_EXACT_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.pages.exactPaths);
const WORKER_CHANGE_EXACT_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.worker.exactPaths);
const WORKER_RELEASE_EXCLUDED_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.workerRelease.excludedPaths ?? []);
const WORKER_RELEASE_EXACT_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.workerRelease.exactPaths);
const WORKER_RELEASE_SCRIPTS_ONLY_EXEMPT_PATHS = new Set<string>(
  DEPLOY_IMPACT_REGISTRY.workerRelease.scriptsOnlyExemptPaths ?? [],
);
const WORKER_SHARED_EXCLUDED_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.worker.sharedExcludedPaths ?? []);
const WORKER_RELEASE_SHARED_EXCLUDED_PATHS = new Set<string>(DEPLOY_IMPACT_REGISTRY.workerRelease.sharedExcludedPaths);
const DOCS_ONLY_EXCLUDED_PATHS = new Set<string>(["docs/editorial-style.md"]);
const FULL_DEPLOY_INFRA_PREFIXES = DEPLOY_IMPACT_REGISTRY.fullDeployInfra.prefixes;
const PAGES_CHANGE_PREFIXES = DEPLOY_IMPACT_REGISTRY.pages.prefixes;
const WORKER_CHANGE_PREFIXES = DEPLOY_IMPACT_REGISTRY.worker.prefixes;
const WORKER_RELEASE_PREFIXES = DEPLOY_IMPACT_REGISTRY.workerRelease.prefixes;
const WORKER_SHARED_EXCLUDED_PREFIXES = DEPLOY_IMPACT_REGISTRY.worker.sharedExcludedPrefixes ?? [];
const WORKER_RELEASE_SHARED_EXCLUDED_PREFIXES = DEPLOY_IMPACT_REGISTRY.workerRelease.sharedExcludedPrefixes ?? [];

type GitShowExec = (file: string, args: readonly string[], options: { encoding: "utf8" }) => string;

const ZERO_SHA_RE = /^0+$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^@{}][A-Za-z0-9._/~^@{}-]*$/;

export interface RootPackageJsonDiffInput {
  baseContent?: string | null;
  headContent?: string | null;
  baseSha?: string;
  headSha?: string;
  execFile?: GitShowExec;
}

export interface DeployImpactOptions {
  /**
   * Pre-verified structural verdict for root `package.json`. Omitting this
   * option always fails closed (treats root `package.json` as deploy-impacting).
   */
  rootPackageJsonScriptsOnly?: boolean;
  /** Optional base/head JSON content or git SHAs used to prove a `"scripts"`-only root `package.json` diff. */
  rootPackageJsonDiff?: RootPackageJsonDiffInput;
}

const ORDER_SENSITIVE_PACKAGE_JSON_KEYS = new Set(["imports", "exports"]);

function deepJsonEqual(left: unknown, right: unknown, orderSensitive = false): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepJsonEqual(item, right[index], orderSensitive));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    if (orderSensitive && !leftKeys.every((key, index) => rightKeys[index] === key)) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && deepJsonEqual(left[key], right[key], orderSensitive));
  }
  return false;
}

/**
 * Returns `true` ONLY when both base and head parse as valid JSON objects and
 * `"scripts"` is the sole changed top-level key. Fails closed (`false`, i.e.
 * deploy-impacting) on any other changed, added, or removed top-level key
 * (`dependencies`, `devDependencies`, `overrides`, `imports`, `engines`,
 * `type`, `workspaces`, etc.), malformed `"scripts"`, unchanged JSON, or
 * missing/unparseable base/head JSON.
 */
export function isRootPackageJsonScriptsOnlyDiff(
  baseContent: string | null | undefined,
  headContent: string | null | undefined,
): boolean {
  if (typeof baseContent !== "string" || typeof headContent !== "string") return false;
  let baseParsed: unknown;
  let headParsed: unknown;
  try {
    baseParsed = JSON.parse(baseContent);
    headParsed = JSON.parse(headContent);
  } catch {
    return false;
  }
  if (!isRecord(baseParsed) || !isRecord(headParsed)) return false;
  for (const manifest of [baseParsed, headParsed]) {
    if (Object.hasOwn(manifest, "scripts")) {
      if (!isRecord(manifest.scripts)) return false;
      if (!Object.values(manifest.scripts).every((value) => typeof value === "string")) return false;
    }
  }
  const allKeys = new Set([...Object.keys(baseParsed), ...Object.keys(headParsed)]);
  let scriptsChanged = false;
  for (const key of allKeys) {
    const orderSensitive = ORDER_SENSITIVE_PACKAGE_JSON_KEYS.has(key);
    const same = Object.hasOwn(baseParsed, key)
      && Object.hasOwn(headParsed, key)
      && deepJsonEqual(baseParsed[key], headParsed[key], orderSensitive);
    if (same) continue;
    if (key !== "scripts") return false;
    scriptsChanged = true;
  }
  return scriptsChanged;
}

/**
 * Resolve root `package.json` at `merge-base(baseSha, headSha)` and `headSha`
 * (matching `git diff base...head`) and verify that `"scripts"` is the sole
 * changed top-level key. Fails closed (`false`) on missing/zero/invalid refs or
 * any git/JSON error.
 */
export function isRootPackageJsonScriptsOnlyInGitRange({
  baseSha,
  headSha,
  execFile = execFileSync as GitShowExec,
}: {
  baseSha?: string;
  headSha?: string;
  execFile?: GitShowExec;
}): boolean {
  if (!baseSha || !headSha || ZERO_SHA_RE.test(baseSha) || ZERO_SHA_RE.test(headSha)) return false;
  if (!SAFE_GIT_REF_RE.test(baseSha) || !SAFE_GIT_REF_RE.test(headSha)) return false;
  try {
    const mergeBase = execFile("git", ["merge-base", baseSha, headSha], { encoding: "utf8" }).trim();
    if (!mergeBase || !SAFE_GIT_REF_RE.test(mergeBase)) return false;
    const baseContent = execFile("git", ["show", `${mergeBase}:package.json`], { encoding: "utf8" });
    const headContent = execFile("git", ["show", `${headSha}:package.json`], { encoding: "utf8" });
    return isRootPackageJsonScriptsOnlyDiff(baseContent, headContent);
  } catch {
    return false;
  }
}

function resolveIgnoreRootPackageJson(
  files: readonly string[],
  exemptPaths: ReadonlySet<string>,
  options?: DeployImpactOptions,
): boolean {
  if (!options || exemptPaths.size === 0) return false;
  if (!files.some((file) => exemptPaths.has(normalizeRepoPath(file)))) return false;
  if (typeof options.rootPackageJsonScriptsOnly === "boolean") {
    return options.rootPackageJsonScriptsOnly;
  }
  const diff = options.rootPackageJsonDiff;
  if (!diff) return false;
  if (diff.baseContent !== undefined || diff.headContent !== undefined) {
    return isRootPackageJsonScriptsOnlyDiff(diff.baseContent, diff.headContent);
  }
  return isRootPackageJsonScriptsOnlyInGitRange({
    baseSha: diff.baseSha,
    headSha: diff.headSha,
    execFile: diff.execFile,
  });
}

function isAgentGuide(file: string): boolean {
  return file === "AGENTS.md" || file.endsWith("/AGENTS.md");
}

function isTestPath(file: string): boolean {
  return file.startsWith("shared/test-utils/") || file.startsWith("worker/src/test-helpers/")
    || /(^|\/)__tests__\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

// Critical-CSS pipeline inputs: any stylesheet or build-time CSS config change
// can alter extraction for every route. Package files are included
// conservatively because a `beasties` bump is only visible in their contents;
// rerunning the full pass is always safe.
const CRITICAL_CSS_PIPELINE_EXACT_PATHS = new Set<string>([
  "scripts/maintenance/inline-homepage-critical-css.ts",
  "scripts/maintenance/critical-css-worker.mjs",
  "package.json",
  "package-lock.json",
]);

export function isMalformedRepoPath(file: string): boolean {
  return !file || file.startsWith("/") || file.split("/").some((part) => part === "." || part === ".." || part === "");
}

export function hasCriticalCssPipelineImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  // An empty or malformed diff cannot establish that CSS inputs are absent.
  if (files.length === 0) return true;
  const ignoreRootPackageJson = resolveIgnoreRootPackageJson(files, FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS, options);
  return files.some((rawFile) => {
    const file = normalizeRepoPath(rawFile);
    // Reject absolute, empty-component and traversal paths like hasV9ResourceImpact:
    // a malformed diff cannot establish that CSS inputs are absent.
    if (isMalformedRepoPath(file)) return true;
    if (ignoreRootPackageJson && FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS.has(file)) return false;
    return CRITICAL_CSS_PIPELINE_EXACT_PATHS.has(file)
      || file.endsWith(".css")
      || /(^|\/)(?:tailwind|postcss|next)\.config\.[cm]?[jt]s$/.test(file);
  });
}

// Evergreen OG render-pipeline inputs: templates, renderer/worker/rasterizer,
// fonts, logos, authored covers, and lockfile dependency versions (`satori`,
// `@cf-wasm/resvg`, `sharp`, `harfbuzzjs`). Ordinary page/component edits keep
// map-only validation without rasterizing all PNGs in PR CI.
const OG_RENDER_EXACT_PATHS = new Set<string>([
  "data/logos.json",
  "package.json",
  "package-lock.json",
  "public/og-cemetery.png",
  "public/pharos-mark-on-dark.svg",
  "public/pharos-mark-on-light.svg",
  "scripts/lib/og-resvg-render.mts",
  "scripts/lib/social-card-catalog.ts",
  "scripts/lib/social-card-render.ts",
  "scripts/lib/social-preview-build.ts",
  "scripts/lib/social-preview-worker.mjs",
  "scripts/maintenance/build-og-cemetery.ts",
  "scripts/maintenance/build-og-evergreen.ts",
  "shared/lib/classification.ts",
  "shared/lib/classification/domain.ts",
  "shared/lib/classification/grades.ts",
  "shared/lib/format.ts",
  "shared/lib/report-card-core.ts",
]);
const OG_RENDER_PREFIXES = [
  "public/chains/",
  "public/dexes/",
  "public/logos/",
  "shared/lib/social-card/",
  SOCIAL_CARD_FONT_PREFIX,
] as const;

export function hasOgRenderImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  // An empty or malformed diff cannot establish that OG render inputs are absent.
  if (files.length === 0) return true;
  const ignoreRootPackageJson = resolveIgnoreRootPackageJson(files, FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS, options);
  return files.some((rawFile) => {
    const file = normalizeRepoPath(rawFile);
    if (isMalformedRepoPath(file)) return true;
    if (ignoreRootPackageJson && FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS.has(file)) return false;
    return OG_RENDER_EXACT_PATHS.has(file)
      || OG_RENDER_PREFIXES.some((prefix) => file.startsWith(prefix))
      || /^shared\/lib\/social-preview[^/]*\.ts$/.test(file)
      || /^public\/blog\/[^/]+-cover\.png$/.test(file);
  });
}

function isPagesImpactPath(file: string, ignoreRootPackageJson = false): boolean {
  if (isAgentGuide(file)) return false;
  if (ignoreRootPackageJson && FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS.has(file)) return false;
  return (
    FULL_DEPLOY_INFRA_PATHS.has(file) ||
    FULL_DEPLOY_GUARDRAIL_EXACT_PATHS.has(file) ||
    PAGES_ONLY_INFRA_PATHS.has(file) ||
    PAGES_CHANGE_EXACT_PATHS.has(file) ||
    FULL_DEPLOY_INFRA_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    PAGES_CHANGE_PREFIXES.some((prefix) => file.startsWith(prefix))
  );
}

function isWorkerReleaseSharedPath(file: string): boolean {
  return (
    file.startsWith("shared/") &&
    !WORKER_RELEASE_SHARED_EXCLUDED_PATHS.has(file) &&
    !WORKER_RELEASE_SHARED_EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix)) &&
    !isTestPath(file)
  );
}

function isWorkerSharedDeployPath(file: string): boolean {
  return (
    file.startsWith("shared/") &&
    !WORKER_SHARED_EXCLUDED_PATHS.has(file) &&
    !WORKER_SHARED_EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix)) &&
    !isTestPath(file)
  );
}

function isWorkerReleasePath(file: string, ignoreRootPackageJson = false): boolean {
  if (isAgentGuide(file) || WORKER_RELEASE_EXCLUDED_PATHS.has(file) || isTestPath(file)) {
    return false;
  }
  if (ignoreRootPackageJson && WORKER_RELEASE_SCRIPTS_ONLY_EXEMPT_PATHS.has(file)) {
    return false;
  }
  return (
    WORKER_RELEASE_EXACT_PATHS.has(file) ||
    WORKER_RELEASE_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    isWorkerReleaseSharedPath(file)
  );
}

export function hasWorkerDeployImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  const ignoreRootPackageJson = resolveIgnoreRootPackageJson(files, FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS, options);
  return files.some(
    (file) => !isAgentGuide(file) && !(ignoreRootPackageJson && FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS.has(file)) && (
      FULL_DEPLOY_INFRA_PATHS.has(file) ||
      FULL_DEPLOY_GUARDRAIL_EXACT_PATHS.has(file) ||
      WORKER_CHANGE_EXACT_PATHS.has(file) ||
      FULL_DEPLOY_INFRA_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
      WORKER_CHANGE_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
      isWorkerSharedDeployPath(file)
    ),
  );
}

export function hasWorkerReleaseImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  const ignoreRootPackageJson = resolveIgnoreRootPackageJson(files, WORKER_RELEASE_SCRIPTS_ONLY_EXEMPT_PATHS, options);
  return files.some((file) => isWorkerReleasePath(file, ignoreRootPackageJson));
}

export function hasPagesDeployImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  const ignoreRootPackageJson = resolveIgnoreRootPackageJson(files, FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS, options);
  return files.some((file) => isPagesImpactPath(file, ignoreRootPackageJson));
}

export function hasPagesPublishImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  const ignoreRootPackageJson = resolveIgnoreRootPackageJson(files, FULL_DEPLOY_SCRIPTS_ONLY_EXEMPT_PATHS, options);
  return files.some((file) => !isTestPath(file) && isPagesImpactPath(file, ignoreRootPackageJson));
}

export function hasOnlyInternalDocsImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  return (
    files.length > 0 &&
    !hasDeployImpact(files, options) &&
    files.every(
      (file) =>
        !DOCS_ONLY_EXCLUDED_PATHS.has(file) &&
        (file.startsWith("docs/") || (!file.includes("/") && file.endsWith(".md"))),
    )
  );
}

export function hasDeployImpact(files: readonly string[], options?: DeployImpactOptions): boolean {
  return hasWorkerDeployImpact(files, options) || hasPagesDeployImpact(files, options);
}
