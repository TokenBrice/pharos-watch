import {
  CASE_STUDY_DETAIL_SHARED_SOURCES,
  METHODOLOGY_CHANGELOG_SHARED_SOURCES,
  METHODOLOGY_CHANGELOG_ENTRY_SOURCES,
  SCORING_CHANGELOG_CONTENT_SOURCES,
  COMPARISON_EVIDENCE_PILOT_SOURCES,
  COMPLIANCE_ROUTE_SOURCES,
  ENTITY_HUB_SOURCES,
  FREEZE_FREE_SOURCES,
  FREEZEWATCH_SUBHUB_SOURCES,
  PEG_HUB_SOURCES,
  TAXONOMY_SOURCES,
  GIT_DATE_SCAN_PATHS,
  isSitemapDateExcludedPath,
} from "../lib/sitemap-source-paths.mts";
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";
import { assertFullGitHistory } from "../lib/git-history.mts";
import { isDirectRun } from "../lib/smoke-runtime.mjs";
import { loadPerCoinStablecoinEntries } from "../lib/stablecoin-catalog-sources";
import {
  collectFailureScenarioPublicationDates,
  collectStablecoinDetailDates,
  latestIso,
  parseStablecoinContentDatesFromDiff,
  STABLECOIN_DETAIL_CONTENT_REVISED_AT,
  STABLECOIN_DIFF_COMMIT_MARKER,
  type FailureScenarioRevision,
  type StablecoinDiffDateIndex,
} from "../lib/sitemap-detail-dates";
import { CASE_STUDY_LIST } from "../../src/lib/case-studies";
import { BLOG_POSTS } from "../../src/data/blog";
import { STATIC_COMPARE_PAIRS, buildStaticComparisonSlug } from "../../src/lib/compare-pairs";
import { CHAIN_CONTRACT_TABLE_PILOTS, COMPARISON_EVIDENCE_PILOT_SLUGS } from "../../src/lib/presentation-pilots.mjs";
import { getMechanismExplainerPath } from "../../shared/lib/classification";
import { MECHANISM_ARCHETYPE_VALUES } from "../../shared/types/stablecoin-taxonomy";
import {
  ALL_PEG_SLUGS,
  countStablecoinsByChain,
  MIN_INDEXABLE_CHAIN_STABLECOINS,
  selectPegHubCurrencies,
  selectStablecoinTaxonomyCohorts,
} from "../../src/lib/stablecoin-taxonomy-urls";
import { getActiveChainIds } from "../../shared/lib/chains";
import { CANONICAL_ENTITIES } from "../../shared/lib/entities";
import { isRecord } from "../../shared/lib/type-guards";
import {
  METHODOLOGY_CHANGELOG_REGISTRY,
} from "../../shared/lib/methodology-versions/registry";
import {
  isActiveStablecoinMeta,
  isPreLaunchStablecoinMeta,
} from "../../shared/lib/stablecoins/status";
import type { PegCurrency } from "../../shared/types/core";
import type { StablecoinMeta } from "../../shared/types/stablecoin-meta-schemas";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "../..");
const APP_DIR = join(__dirname, "../../src/app");
const CASE_STUDY_CONTENT_DIR = join(__dirname, "../../src/lib/case-studies");
const BLOG_POSTS_DIR = join(__dirname, "../../src/data/blog/posts");
const OUTPUT = join(__dirname, "../../src/generated/sitemap-dates.json");
const OUTPUT_TYPES = join(__dirname, "../../src/generated/sitemap-dates.json.d.ts");

const GIT_LOG_MARKER = "--PHAROS-SITEMAP-COMMIT--";
// A commit carrying this exact message line changed no page content (a
// refactor of a date source), so it must not move a published date.
const SKIP_UNCHANGED_COMMITS = ["--invert-grep", "--grep=^Sitemap-Date: unchanged$"];
const FAILURE_SCENARIOS_PATH = "data/failure-scenarios.json";
const ABOUT_CONTENT_PATH = "src/components/about/about-page-content.tsx";
const CHAIN_PROFILE_SSR_SOURCES = [
  "src/app/chains/[chain]/page.tsx",
  "src/app/chains/static-chain-content.ts",
] as const;
const CHAIN_CONTRACT_TABLE_SOURCE = "src/app/chains/[chain]/chain-contract-table.tsx";
const CHAIN_CONTRACT_TABLE_PILOT_IDS = new Set(CHAIN_CONTRACT_TABLE_PILOTS.map(({ chain }) => chain));
const STABLECOIN_CONTENT_DIFF_PATHS = [
  "shared/data/stablecoins/coins",
  "shared/data/stablecoins/domains/compliance",
] as const;

interface GitDateIndex {
  fileDates: Map<string, string>;
  changedPaths: { path: string; date: string }[];
}

let gitDateIndex: GitDateIndex | undefined;

function git(args: readonly string[], input?: string): string {
  return execFileSync("git", args, { cwd: REPO_ROOT, input, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
}

// cat-file --batch alone still lazy-fetches each absent blob separately.
// Use the same no-ref, no-tag fetch as Git's promisor client, once per set.
function fetchMissingBlobs(ids: Set<string>): void {
  if (!ids.size) return;
  const checks = git(["--no-lazy-fetch", "cat-file", "--batch-check=%(objectname)"], [...ids].join("\n") + "\n");
  const missing = checks.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]);
  if (missing.length) {
    git(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "origin", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin"],
      missing.join("\n") + "\n");
  }
}

/**
 * Read tree changes without touching file contents. Git's normal --name-only
 * scan still owns rename semantics (including edits during a move), but only
 * commits with both adds and deletes can require a similarity comparison.
 */
function prefetchHistoryBlobs(): void {
  const raw = git(["log", ...SKIP_UNCHANGED_COMMITS, "--raw", "--no-renames", "--no-abbrev", "--format=%H", "--", ...GIT_DATE_SCAN_PATHS]);
  const ids = new Set<string>();
  for (const commit of raw.split(/^[a-f0-9]+$/m)) {
    const adds = new Set<string>();
    const deletes = new Set<string>();
    for (const line of commit.split("\n")) {
      if (!line.startsWith(":")) continue;
      const [, , before, after, status, path] = line.split(/[ \t]/);
      if (path === FAILURE_SCENARIOS_PATH && status !== "D") ids.add(after);
      if (status === "A") adds.add(after);
      if (status === "D") deletes.add(before);
    }
    if (adds.size && deletes.size) {
      for (const id of adds) ids.add(id);
      for (const id of deletes) ids.add(id);
    }
  }
  fetchMissingBlobs(ids);
}

const FAILURE_SCENARIO_CAT_FILE_BATCH_SIZE = 16;

/** Every committed revision of the scenario file, newest first. */
function loadFailureScenarioRevisions(): FailureScenarioRevision[] {
  const revisions = git(["log", ...SKIP_UNCHANGED_COMMITS, "--format=%H %aI", "--", FAILURE_SCENARIOS_PATH])
    .trim().split("\n").filter(Boolean).map((line) => line.split(" "));
  if (!revisions.length) return [];
  const loaded: FailureScenarioRevision[] = [];
  // A literal NUL cannot appear in JSON. Chunk revisions to keep cat-file
  // stdout well within maxBuffer as scenario history grows.
  for (let offset = 0; offset < revisions.length; offset += FAILURE_SCENARIO_CAT_FILE_BATCH_SIZE) {
    const batch = revisions.slice(offset, offset + FAILURE_SCENARIO_CAT_FILE_BATCH_SIZE);
    const specs = batch.map(([sha]) => `${sha}:${FAILURE_SCENARIOS_PATH}\0`).join("");
    const records = git(["cat-file", "--batch=%(objecttype)", "-Z"], specs).split("\0");
    if (records.pop() !== "" || records.length !== 2 * batch.length) {
      throw new Error("[sitemap-dates] Incomplete scenario history.");
    }
    for (let index = 0; index < batch.length; index++) {
      const [sha, date] = batch[index];
      if (records[2 * index] !== "blob") throw new Error(`[sitemap-dates] Missing ${FAILURE_SCENARIOS_PATH} at ${sha}.`);
      const scenarios: unknown = JSON.parse(records[2 * index + 1]);
      if (!isRecord(scenarios)) {
        throw new Error(`[sitemap-dates] ${FAILURE_SCENARIOS_PATH} at ${sha} is not an object keyed by coin ID.`);
      }
      loaded.push({ date, scenarios });
    }
  }
  return loaded;
}

/**
 * Git arguments for the newest commit that edited a coin file's top-level
 * `status` line, the lifecycle that admits a dossier (and so its scenario) to
 * the hub. Nested `status` fields sit deeper and never match.
 */
export function lifecycleChangeLogArgs(coinFiles: readonly string[]): string[] {
  return ["log", ...SKIP_UNCHANGED_COMMITS, '-G^  "status":', "-1", "--format=%aI", "--", ...coinFiles];
}

function toGitPath(path: string): string {
  return relative(REPO_ROOT, path).replaceAll("\\", "/");
}

function loadGitDateIndex(): GitDateIndex {
  const output = git([
    "log",
    ...SKIP_UNCHANGED_COMMITS,
    `--format=${GIT_LOG_MARKER}%aI`,
    "--name-only",
    "--",
    ...GIT_DATE_SCAN_PATHS,
  ]);
  const fileDates = new Map<string, string>();
  const changedPaths: GitDateIndex["changedPaths"] = [];
  let currentDate: string | null = null;

  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith(GIT_LOG_MARKER)) {
      currentDate = line.slice(GIT_LOG_MARKER.length);
      continue;
    }
    if (!line || currentDate == null) continue;
    const changedPath = line.replaceAll("\\", "/");
    if (isSitemapDateExcludedPath(changedPath)) continue;
    if (!fileDates.has(changedPath)) fileDates.set(changedPath, currentDate);
    changedPaths.push({ path: changedPath, date: currentDate });
  }

  if (fileDates.size === 0) {
    throw new Error(
      "[sitemap-dates] git log returned no history for the sitemap scan paths. " +
        "Refusing to fall back to filesystem timestamps, which would stamp every route as modified today.",
    );
  }

  return { fileDates, changedPaths };
}

function getGitDateIndex(): GitDateIndex {
  if (gitDateIndex === undefined) {
    gitDateIndex = loadGitDateIndex();
  }
  return gitDateIndex;
}

function findDirectoryLastModified(index: GitDateIndex, gitPath: string): string | null {
  const prefix = gitPath.endsWith("/") ? gitPath : `${gitPath}/`;
  return index.changedPaths.find((entry) => entry.path === gitPath || entry.path.startsWith(prefix))?.date ?? null;
}

function getOptionalLastModified(pagePath: string): string | null {
  const index = getGitDateIndex();
  const gitPath = toGitPath(pagePath);
  return index.fileDates.get(gitPath) ?? findDirectoryLastModified(index, gitPath);
}

function getLastModified(pagePath: string): string {
  const date = getOptionalLastModified(pagePath);
  if (date) return date;
  const gitPath = toGitPath(pagePath);
  // Never fall back to filesystem mtime: it is checkout time, so a fresh clone
  // would advance every affected route without an editorial change.
  throw new Error(
    `[sitemap-dates] No Git history for ${gitPath}. Commit it, or add its path to ` +
      "GIT_DATE_SCAN_PATHS and SITEMAP_COMMIT_DERIVED_SOURCE_PATHS.",
  );
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function walkPages(dir: string, prefix: string, dates: Record<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    // Skip dynamic route segments (e.g. [id], [chain])
    if (entry.name.startsWith("[")) continue;
    const subDir = join(dir, entry.name);
    const routePath = `${prefix}${entry.name}/`;
    const pagePath = join(subDir, "page.tsx");
    let hasPage = true;
    try {
      statSync(pagePath);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      hasPage = false;
    }
    if (hasPage) dates[routePath] = getLastModified(pagePath);
    walkPages(subDir, routePath, dates);
  }
}

function loadStablecoinContentDiffDates(partial: boolean): StablecoinDiffDateIndex {
  if (partial) {
    const raw = git([
      "log",
      ...SKIP_UNCHANGED_COMMITS,
      `--since=${STABLECOIN_DETAIL_CONTENT_REVISED_AT}`,
      "--raw",
      "--no-renames",
      "--no-abbrev",
      "--format=",
      "--",
      ...STABLECOIN_CONTENT_DIFF_PATHS,
    ]);
    const ids = raw
      .split("\n")
      .filter((line) => line.startsWith(":"))
      .flatMap((line) => line.split(" ").slice(2, 4));
    fetchMissingBlobs(new Set(ids.filter((id) => !/^0+$/.test(id))));
  }
  const diffOutput = git([
    "log",
    ...SKIP_UNCHANGED_COMMITS,
    `--since=${STABLECOIN_DETAIL_CONTENT_REVISED_AT}`,
    "-U0",
    "--no-renames",
    `--format=${STABLECOIN_DIFF_COMMIT_MARKER}%aI`,
    "--",
    ...STABLECOIN_CONTENT_DIFF_PATHS,
  ]);
  return parseStablecoinContentDatesFromDiff(diffOutput);
}

function addStablecoinDetailDates(
  dates: Record<string, string>,
  entries: ReturnType<typeof loadPerCoinStablecoinEntries>,
  scenarioDates: Readonly<Record<string, string>>,
  diffDates: StablecoinDiffDateIndex,
): void {
  const modifiedAt = (absolutePath: string): string => {
    const gitPath = toGitPath(absolutePath);
    const filtered = diffDates.contentDates.get(gitPath);
    if (filtered) return filtered;
    if (diffDates.skippedOnlyPaths.has(gitPath)) {
      return STABLECOIN_DETAIL_CONTENT_REVISED_AT;
    }
    return getLastModified(absolutePath);
  };
  Object.assign(
    dates,
    collectStablecoinDetailDates(
      entries,
      modifiedAt,
      STABLECOIN_DETAIL_CONTENT_REVISED_AT,
      REPO_ROOT,
      scenarioDates,
    ),
  );
}

/**
 * The hub lists approved scenarios of active or frozen coins, so a lifecycle
 * edit to a coin that has ever published a scenario (every such coin has a
 * scenario date) can change the list without touching the scenario file.
 */
function lastScenarioLifecycleChange(
  entries: ReturnType<typeof loadPerCoinStablecoinEntries>,
  scenarioDates: Readonly<Record<string, string>>,
  partial: boolean,
): string[] {
  const coinFiles = entries.filter((entry) => Object.hasOwn(scenarioDates, entry.id)).map((entry) => entry.file);
  if (coinFiles.length === 0) return [];
  if (partial) {
    // -G compares both sides of each edit, including parents of skipped commits.
    const raw = git(["log", "--raw", "--no-renames", "--no-abbrev", "--format=", "--", ...coinFiles]);
    const ids = raw.split("\n").filter((line) => line.startsWith(":")).flatMap((line) => line.split(" ").slice(2, 4));
    fetchMissingBlobs(new Set(ids.filter((id) => !/^0+$/.test(id))));
  }
  const date = git(lifecycleChangeLogArgs(coinFiles)).trim();
  return date ? [date] : [];
}

/**
 * A dossier moves with its own template or the commit that last changed what
 * its coin publishes from the scenario file. A coin whose record never
 * published gets no date; the sitemap lists published dossiers only.
 */
function addFailureScenarioDossierDates(
  dates: Record<string, string>,
  scenarioDates: Readonly<Record<string, string>>,
): void {
  const templateLastModified = getLastModified(join(APP_DIR, "learn/scenarios/[coinId]/page.tsx"));
  for (const [coinId, date] of Object.entries(scenarioDates)) {
    // `failureScenarioDossierPath`, spelled out: its module reads the generated
    // client registry, and this phase-0 generator must not depend on it.
    dates[`/learn/scenarios/${coinId}/`] = latestIso(templateLastModified, date);
  }
}

function addCaseStudyDates(dates: Record<string, string>): Record<string, string> {
  // Only the sitemap tracks template edits. The article and its byline date the authored JSON.
  const contentDates: Record<string, string> = {};
  const sharedLastModified = latestIso(...CASE_STUDY_DETAIL_SHARED_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));

  for (const study of CASE_STUDY_LIST) {
    const contentPath = join(CASE_STUDY_CONTENT_DIR, `${study.slug}.json`);
    const contentDate = getLastModified(contentPath);
    contentDates[study.slug] = contentDate;
    dates[`/learn/case-studies/${study.slug}/`] = latestIso(contentDate, sharedLastModified);
  }

  dates["/learn/case-studies/"] = latestIso(
    getLastModified(join(APP_DIR, "learn/case-studies/page.tsx")),
    getLastModified(CASE_STUDY_CONTENT_DIR),
  );
  return contentDates;
}

function addBlogDates(dates: Record<string, string>): void {
  const postDates: string[] = [];
  for (const post of BLOG_POSTS) {
    const contentPath = join(BLOG_POSTS_DIR, `${post.slug}.md`);
    // Each post's dateModified follows its own Markdown file and metadata
    // publication date, never template edits to `src/app/blog/[slug]/page.tsx`.
    const publishedIso = `${post.datePublished}T00:00:00.000Z`;
    const postDate = latestIso(getLastModified(contentPath), publishedIso);
    dates[`/blog/${post.slug}/`] = postDate;
    postDates.push(postDate);
  }
  if (dates["/blog/"]) {
    dates["/blog/"] = latestIso(
      dates["/blog/"],
      getLastModified(join(REPO_ROOT, "src/data/blog/index.ts")),
      ...postDates,
    );
  }
}

function addMechanismExplainerDates(dates: Record<string, string>): void {
  dates["/learn/mechanisms/"] = latestIso(
    getLastModified(join(APP_DIR, "learn/mechanisms")),
    getLastModified(join(REPO_ROOT, "src/lib/mechanism-explainers")),
  );
  for (const archetype of MECHANISM_ARCHETYPE_VALUES) {
    const contentPath = join(REPO_ROOT, `src/lib/mechanism-explainers/${archetype}.ts`);
    dates[getMechanismExplainerPath(archetype)] = getLastModified(contentPath);
  }
}

function addMethodologyChangelogDates(dates: Record<string, string>): void {
  const sharedLastModified = latestIso(...METHODOLOGY_CHANGELOG_SHARED_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));

  for (const changelog of METHODOLOGY_CHANGELOG_REGISTRY) {
    const sources = [METHODOLOGY_CHANGELOG_ENTRY_SOURCES[changelog.key]];
    if (changelog.key === "safety-score") sources.push(...SCORING_CHANGELOG_CONTENT_SOURCES);
    dates[changelog.publicPath] = latestIso(sharedLastModified, ...sources.map((path) => getLastModified(join(REPO_ROOT, path))));
  }
}

function addChainProfileDates(dates: Record<string, string>, activeCoins: readonly StablecoinMeta[]): void {
  // Track only SSR chain-profile content sources; client-only UI filter changes
  // (`client.tsx` and interactive charts/tables) must not bulk-stamp every chain route.
  const baseLastModified = latestIso(...CHAIN_PROFILE_SSR_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));
  const contractTableLastModified = getOptionalLastModified(join(REPO_ROOT, CHAIN_CONTRACT_TABLE_SOURCE));
  const countsByChain = countStablecoinsByChain(activeCoins);
  for (const chainId of getActiveChainIds()) {
    if ((countsByChain.get(chainId) ?? 0) >= MIN_INDEXABLE_CHAIN_STABLECOINS) {
      dates[`/chains/${chainId}/`] =
        contractTableLastModified && CHAIN_CONTRACT_TABLE_PILOT_IDS.has(chainId)
          ? latestIso(baseLastModified, contractTableLastModified)
          : baseLastModified;
    }
  }
}

function addEntityHubDates(dates: Record<string, string>): void {
  const sharedLastModified = latestIso(...ENTITY_HUB_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));
  if (dates["/entities/"]) {
    dates["/entities/"] = latestIso(dates["/entities/"], sharedLastModified);
  }
  for (const entity of CANONICAL_ENTITIES) {
    dates[`/entities/${entity.id}/`] = sharedLastModified;
  }
}

function addPegHubDates(
  dates: Record<string, string>,
  activeCoins: readonly StablecoinMeta[],
  preLaunchCoins: readonly StablecoinMeta[],
): void {
  const sharedLastModified = latestIso(...PEG_HUB_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));
  const { activePegCurrencies, preLaunchHubPegCurrencies } = selectPegHubCurrencies({
    active: activeCoins,
    preLaunch: preLaunchCoins,
  });
  for (const peg of [...activePegCurrencies, ...preLaunchHubPegCurrencies]) {
    const slug = ALL_PEG_SLUGS[peg as PegCurrency];
    if (slug) dates[`/stablecoins/${slug}/`] = sharedLastModified;
  }
}

/**
 * A comparison page displays each coin's base classification and proof fields
 * plus its reserves and risk-review sidecars; compliance, mint-authority and
 * other profile-only sidecars never move it.
 */
const COMPARISON_DISPLAYED_SIDECAR_PREFIXES = [
  "shared/data/stablecoins/domains/reserves/",
  "shared/data/stablecoins/domains/risk-review/",
];

function addComparisonDates(
  dates: Record<string, string>,
  entries: ReturnType<typeof loadPerCoinStablecoinEntries>,
): void {
  const routeLastModified = getLastModified(join(APP_DIR, "compare/[slug]"));
  // Evidence-row pilots also render reviewed redemption terms (eligibility, minimum, fee basis).
  const pilotLastModified = latestIso(...COMPARISON_EVIDENCE_PILOT_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  for (const [leftId, rightId] of STATIC_COMPARE_PAIRS) {
    const pair = [entryById.get(leftId), entryById.get(rightId)];
    // compare-pages rejects an unknown pair coin; the sitemap then fails on the missing date.
    if (!pair[0] || !pair[1]) continue;
    const sources = pair.flatMap((entry) => {
      if (!entry) return [];
      const sidecars = (entry.sidecarFiles ?? []).filter((file) =>
        COMPARISON_DISPLAYED_SIDECAR_PREFIXES.some((prefix) => file.startsWith(prefix)));
      return [entry.file, ...sidecars];
    });
    const slug = buildStaticComparisonSlug(leftId, rightId);
    dates[`/compare/${slug}/`] = latestIso(
      routeLastModified,
      ...(COMPARISON_EVIDENCE_PILOT_SLUGS.has(slug) ? [pilotLastModified] : []),
      ...sources.map((file) => getLastModified(join(REPO_ROOT, file))),
    );
  }
}

/** A coin's own file plus the reserve and risk-review sidecars its rows display. */
function displayedCoinSources(entry: ReturnType<typeof loadPerCoinStablecoinEntries>[number]): string[] {
  return [
    entry.file,
    ...(entry.sidecarFiles ?? []).filter((file) => COMPARISON_DISPLAYED_SIDECAR_PREFIXES.some((prefix) => file.startsWith(prefix))),
  ];
}

/**
 * FreezeWatch sub-hubs print contract addresses and custody facts from their
 * coin's records. Freeze-free membership follows any risk-review verdict, and
 * its rows follow each reviewed-negative coin's lifecycle, reserves and review.
 */
function addFreezeWatchDates(
  dates: Record<string, string>,
  entries: ReturnType<typeof loadPerCoinStablecoinEntries>,
): void {
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const subhubShared = latestIso(...FREEZEWATCH_SUBHUB_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));
  // `FREEZEWATCH_SUBHUBS`, spelled out: that module reads the generated client
  // registry, and this phase-0 generator must not depend on it.
  for (const [coinId, slug] of [["usdt-tether", "usdt"], ["usdc-circle", "usdc"], ["paxg-paxos", "paxg"]] as const) {
    const entry = entryById.get(coinId);
    dates[`/freezewatch/${slug}/`] = latestIso(
      subhubShared,
      ...(entry ? displayedCoinSources(entry) : []).map((file) => getLastModified(join(REPO_ROOT, file))),
    );
  }
  const reviewedNegative = entries.filter((entry) => entry.coin.blacklistabilityReview?.reviewedStatus === false);
  dates["/stablecoins/freeze-free/"] = latestIso(
    ...FREEZE_FREE_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))),
    ...reviewedNegative.flatMap(displayedCoinSources).map((file) => getLastModified(join(REPO_ROOT, file))),
  );
}

/** Compliance pages move with their own page source, any compliance sidecar, or the reviewed regime state. */
function addComplianceDates(dates: Record<string, string>): void {
  const sourcesLastModified = latestIso(...COMPLIANCE_ROUTE_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));
  for (const route of ["/compliance/", "/compliance/mica/", "/compliance/genius-act/"]) {
    if (!dates[route]) throw new Error(`[sitemap-dates] ${route} has no page source date.`);
    dates[route] = latestIso(dates[route], sourcesLastModified);
  }
}

function addTaxonomyDates(dates: Record<string, string>, activeCoins: readonly StablecoinMeta[]): void {
  const sharedLastModified = latestIso(...TAXONOMY_SOURCES.map((path) => getLastModified(join(REPO_ROOT, path))));
  const cohorts = selectStablecoinTaxonomyCohorts(activeCoins);
  for (const kind of ["governance", "backing", "infrastructure"] as const) {
    for (const { href } of cohorts[kind]) {
      const routeLastModified = getLastModified(join(APP_DIR, "stablecoins", kind, `[${kind}]`));
      dates[href] = latestIso(sharedLastModified, routeLastModified);
    }
  }
}

export interface GenerateSitemapDatesOptions {
  /** Pass `--check` semantics: verify the committed artifact instead of writing. */
  check?: boolean;
  /**
   * Re-read the Git history instead of reusing the process-wide index. The CLI
   * reads history once; tests call the generator repeatedly with scripted logs.
   */
  freshGitDateIndex?: boolean;
  /** Pre-loaded per-coin catalog entries; the CLI loads them from the repository. */
  entries?: ReturnType<typeof loadPerCoinStablecoinEntries>;
}

export function generateSitemapDates(options: GenerateSitemapDatesOptions = {}): Record<string, string> {
  if (options.freshGitDateIndex) gitDateIndex = undefined;

  const entries = options.entries ?? loadPerCoinStablecoinEntries(REPO_ROOT);
  const coins = entries.map((entry) => entry.coin);
  const activeCoins = coins.filter(isActiveStablecoinMeta);
  const preLaunchCoins = coins.filter(isPreLaunchStablecoinMeta);

  const partial = git(["config", "--default=false", "--type=bool", "--get", "remote.origin.promisor"]).trim() === "true";
  if (partial) prefetchHistoryBlobs();
  const scenarioDates = collectFailureScenarioPublicationDates(loadFailureScenarioRevisions());
  const stablecoinDiffDates = loadStablecoinContentDiffDates(partial);

  const dates: Record<string, string> = {};
  walkPages(APP_DIR, "/", dates);
  // walkPages only descends into directories; the root page owns "/".
  dates["/"] = getLastModified(join(APP_DIR, "page.tsx"));
  // `/about/` delegates its body copy to AboutPageContent; track both the wrapper and content module.
  const aboutContentDate = getOptionalLastModified(join(REPO_ROOT, ABOUT_CONTENT_PATH));
  if (dates["/about/"] && aboutContentDate) {
    dates["/about/"] = latestIso(dates["/about/"], aboutContentDate);
  }
  // `/upcoming/` renders the pre-launch registry; track pre-launch coin files alongside page.tsx.
  const preLaunchEntries = entries.filter((entry) => isPreLaunchStablecoinMeta(entry.coin));
  if (dates["/upcoming/"] && preLaunchEntries.length > 0) {
    dates["/upcoming/"] = latestIso(
      dates["/upcoming/"],
      ...preLaunchEntries.map((entry) => getLastModified(join(REPO_ROOT, entry.file))),
    );
  }
  addStablecoinDetailDates(dates, entries, scenarioDates, stablecoinDiffDates);
  const caseStudyContentDates = addCaseStudyDates(dates);
  addBlogDates(dates);
  addMethodologyChangelogDates(dates);
  addChainProfileDates(dates, activeCoins);
  addEntityHubDates(dates);
  addPegHubDates(dates, activeCoins, preLaunchCoins);
  addTaxonomyDates(dates, activeCoins);
  addComparisonDates(dates, entries);
  addComplianceDates(dates);
  addMechanismExplainerDates(dates);
  // Failure-scenario withdrawals or edits in `data/failure-scenarios.json` must
  // also move `/learn/scenarios/` even when no newer `reviewedAt` remains, and
  // so must a lifecycle edit that drops or restores a listed coin.
  dates["/learn/scenarios/"] = latestIso(
    getLastModified(join(APP_DIR, "learn/scenarios/page.tsx")),
    getLastModified(join(REPO_ROOT, FAILURE_SCENARIOS_PATH)),
    ...lastScenarioLifecycleChange(entries, scenarioDates, partial),
  );

  addFailureScenarioDossierDates(dates, scenarioDates);

  addFreezeWatchDates(dates, entries);

  syncGeneratedArtifacts({
    artifacts: [
      { path: OUTPUT, contents: JSON.stringify(dates, null, 2) + "\n" },
      {
        path: join(REPO_ROOT, "src/generated/case-study-content-dates.json"),
        contents: JSON.stringify(caseStudyContentDates, null, 2) + "\n",
      },
      {
        path: OUTPUT_TYPES,
        contents: `/** Auto-generated by scripts/maintenance/generate-sitemap-dates.ts during prebuild. */
declare const sitemapDates: Record<string, string>;
export default sitemapDates;
`,
      },
    ],
    check: options.check ?? false,
    staleMessage:
      "src/generated/sitemap-dates.json is out of date. Run `tsx scripts/maintenance/generate-sitemap-dates.ts`.",
    currentMessage: `Sitemap dates are current for ${Object.keys(dates).length} pages`,
    writtenMessage: `Generated sitemap dates for ${Object.keys(dates).length} pages`,
  });
  return dates;
}

function main(): void {
  assertFullGitHistory("sitemap-dates");
  generateSitemapDates({ check: process.argv.includes("--check") });
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  main();
}
