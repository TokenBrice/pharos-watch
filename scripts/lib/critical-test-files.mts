import {
  collectOwningTests,
  assertExecutableTestFiles,
  normalizeOwnershipPath,
  type CriticalOwnership,
} from "./critical-ownership.mts";
import { CRITICAL_FILES, CRITICAL_OWNERSHIP, criticalCoverageFilesForChanges, selectChangedCriticalSources } from "./critical-coverage.mjs";
import { partitionTestFilesByDuration } from "./pr-test-plan.mts";

export const GLOBAL_INVARIANT_TEST_FILES: string[] = [
  "src/lib/__tests__/reserve-coinid-validation.test.ts",
  "scripts/ci/check-architecture-boundaries.test.ts",
];

export const CRITICAL_CONTRACT_TEST_FILES: string[] = [
  "src/lib/__tests__/api-fetch-contracts.test.ts",
  "src/lib/__tests__/api-endpoints.test.ts",
  ...GLOBAL_INVARIANT_TEST_FILES,
  "worker/src/__tests__/index.fetch.test.ts",
  "worker/src/api/__tests__/router-contract.test.ts",
  "worker/src/api/__tests__/cache-passthrough.test.ts",
  "worker/src/api/__tests__/peg-summary.test.ts",
  "worker/src/api/__tests__/report-cards-v9.test.ts",
  "worker/src/api/__tests__/stability-index.test.ts",
  "worker/src/api/__tests__/dex-liquidity.test.ts",
  "worker/src/api/__tests__/yield-rankings.test.ts",
  "worker/src/api/__tests__/yield-history.test.ts",
  "worker/src/api/__tests__/stress-signals.test.ts",
  "worker/src/api/__tests__/mint-burn-flows.test.ts",
  "worker/src/api/__tests__/stablecoin-reserves.test.ts",
  "worker/src/api/__tests__/depeg-events.test.ts",
  "worker/src/api/__tests__/events.test.ts",
];

// Always-on contracts protect the public response and schema boundary.
const USER_FACING_CONTRACT_TEST_FILES: string[] = [
  // Real workerd PNG rendering catches dependency failures hidden by Node mocks.
  "scripts/__tests__/og-worker-runtime.test.ts",
  // Public API response serialization must not drift between endpoint modes.
  "worker/src/lib/__tests__/api-response.test.ts",
  // Public API schemas are the compatibility contract for generated clients.
  "worker/src/lib/__tests__/api-schema.test.ts",
  // Access and origin gates are the first authorization boundary.
  "worker/src/handlers/http/__tests__/gates.test.ts",
  // Admin/site-proxy credential acceptance must remain fail-closed.
  "worker/src/lib/__tests__/auth.test.ts",
  // Scheduled dispatch must continue selecting the registered runner.
  "worker/src/__tests__/index.scheduled.test.ts",
  // Supply attribution is a user-facing input to Safety Score publication.
  "worker/src/lib/__tests__/safety-score-v9-supply-attribution-contract.test.ts",
  // The 15-minute cron sync is the source of the public market snapshot.
  "worker/src/cron/__tests__/sync-stablecoins.test.ts",
  // Public health's freshness/degraded response is an operator and user contract.
  "worker/src/lib/__tests__/public-health-assessment.test.ts",
  // Reserve endpoint response and availability are public detail-page data.
  "worker/src/api/__tests__/stablecoin-reserves.test.ts",
  // Pagination metadata is consumed by public API clients and pages.
  "worker/src/lib/__tests__/api-pagination.test.ts",
  // API parameter normalization is part of the public request contract.
  "worker/src/lib/__tests__/api-params.test.ts",
  // Freshness headers tell clients whether a public snapshot is trustworthy.
  "worker/src/lib/__tests__/api-freshness.test.ts",
  // The exported build ID must rotate exactly with client-bundle inputs, and no
  // client module may import a release-refreshed data path.
  "scripts/__tests__/next-config-release-typecheck.test.ts",
];

export const ALWAYS_RUN_TEST_FILES: string[] = [
  ...new Set([
    ...CRITICAL_CONTRACT_TEST_FILES,
    ...USER_FACING_CONTRACT_TEST_FILES,
  ]),
];

export const CRITICAL_TEST_FILES: string[] = collectOwningTests(CRITICAL_FILES, CRITICAL_OWNERSHIP);

const CRITICAL_COVERAGE_SHARD_COUNT = 6;
const CRITICAL_COVERAGE_FILE_OVERHEAD_MS = 3_000;
// Deterministic weights (ms) from hosted weekly coverage run 49563192656 so the
// slowest V9 suites spread one per shard; unlisted files weigh 0 + overhead.
const CRITICAL_COVERAGE_HEAVY_SUITE_MS: Readonly<Record<string, number>> = {
  "worker/scripts/__tests__/replay-safety-score-v9.test.ts": 118_100,
  "worker/src/lib/__tests__/safety-score-v9-native-input-pipeline.test.ts": 114_200,
  "worker/src/cron/__tests__/compute-safety-score-v9-queue.test.ts": 88_800,
  "worker/src/lib/__tests__/safety-score-v9-candidate.test.ts": 79_900,
  "worker/src/lib/__tests__/safety-score-v9-reviewed-registry.test.ts": 52_200,
  "worker/src/lib/__tests__/safety-score-v9-operational-flow-contract.test.ts": 37_400,
  "worker/src/lib/__tests__/safety-score-v9-extension-incidents.test.ts": 34_200,
  "worker/src/lib/__tests__/safety-score-v9-publication-runner.test.ts": 33_200,
  "worker/scripts/__tests__/dependency-scenarios-publish.test.ts": 31_800,
  "worker/src/lib/__tests__/safety-score-v9-usdt-premium-integration.test.ts": 29_900,
  "worker/scripts/__tests__/check-safety-score-v9-live-withheld.test.ts": 29_800,
  "worker/scripts/lib/__tests__/safety-score-v9-replay-validation.test.ts": 29_300,
  "worker/src/lib/__tests__/safety-score-v9-mint-bridge-scope.test.ts": 25_400,
  "worker/src/lib/__tests__/safety-score-v9-publication-store.test.ts": 24_000,
  "worker/src/lib/__tests__/safety-score-v9-supply-attribution-generation.test.ts": 19_800,
  "worker/src/cron/__tests__/sync-live-reserves.test.ts": 18_500,
  "worker/src/lib/__tests__/safety-score-v9-extension-reserves.test.ts": 18_000,
  "worker/src/lib/__tests__/safety-score-v9-fact-set-backing.test.ts": 17_300,
  "worker/src/lib/__tests__/full-stablecoin-catalog.test.ts": 16_600,
  "worker/src/api/__tests__/report-cards-v9.test.ts": 16_000,
};

export function criticalCoverageShards(tests: readonly string[] = CRITICAL_TEST_FILES) {
  const durations = new Map(tests.map((file) => [file, CRITICAL_COVERAGE_HEAVY_SUITE_MS[file] ?? 0]));
  return partitionTestFilesByDuration(
    tests,
    CRITICAL_COVERAGE_SHARD_COUNT,
    durations,
    CRITICAL_COVERAGE_FILE_OVERHEAD_MS,
  ).map((files, index) => ({
    id: String(index + 1),
    files,
    report: `.tmp/critical-coverage/shard-${index + 1}.json`,
  }));
}

export interface CriticalCoverageBuildOptions {
  changedFiles?: readonly string[];
  criticalFiles?: readonly string[];
  ownership?: CriticalOwnership;
  exists?: (path: string) => boolean;
  baseRef?: string;
  /** Vitest file-worker cap; defaults to the CI-calibrated 4. */
  maxWorkers?: number;
  shard?: string;
}

function selectCriticalCoverageFiles(options: CriticalCoverageBuildOptions): string[] {
  const { changedFiles, criticalFiles = criticalCoverageFilesForChanges(changedFiles, options.baseRef) } = options;
  if (changedFiles === undefined) return [...criticalFiles];
  if (!options.criticalFiles && changedFiles.some((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file))) return [...criticalFiles];
  const changed = new Set(changedFiles.map(normalizeOwnershipPath));
  const selected = criticalFiles.filter((file) => changed.has(normalizeOwnershipPath(file)));
  if (options.criticalFiles) return selected;
  const affected = selectChangedCriticalSources(changedFiles);
  return selected.length > 0 && affected.every((file) => selected.includes(file)) ? selected : [...criticalFiles];
}

function buildCriticalCoverageOptions(criticalFiles: readonly string[], maxWorkers = 4): string[] {
  if (criticalFiles.length === 0) throw new Error("Empty critical coverage source selection");
  return [
    "--coverage",
    "--coverage.thresholds.lines=0",
    // The all-critical suite contains wall-clock-sensitive contract tests.
    // Unbounded file workers can starve those probes on large local/CI hosts.
    `--maxWorkers=${maxWorkers}`,
    // Scope v8 remapping to the enrolled critical source. Per-file numbers for
    // the enrolled files are unchanged, but the reporter stops remapping the
    // rest of the loaded module graph — the heaviest part of this invocation.
    ...criticalFiles.map((file) => `--coverage.include=${escapeCoverageIncludeGlob(file)}`),
  ];
}

/** Pair direct owners across revisions, including suites that dropped an import.
 * A source or owner present on just one side has no comparable measurement. */
export function buildTouchedCoverageArgs(
  sources: readonly string[],
  { ownership = CRITICAL_OWNERSHIP, baseOwnership, onBoth, maxWorkers }: {
    ownership?: CriticalOwnership;
    baseOwnership: CriticalOwnership;
    onBoth: (path: string) => boolean;
    maxWorkers?: number;
  },
) {
  const paired = new Map<string, string[]>();
  const excluded = new Set<string>();
  for (const source of sources) {
    const owners = new Set([...(ownership.get(source) ?? []), ...(baseOwnership.get(source) ?? [])]);
    const common = [...owners].filter((test) => {
      if (onBoth(test)) return true;
      excluded.add(test);
      return false;
    });
    if (common.length && onBoth(source)) paired.set(source, common);
    else excluded.add(source);
  }
  const files = [...paired.keys()];
  const tests = collectOwningTests(files, paired);
  if (tests.length) assertExecutableTestFiles(tests, { exists: onBoth });
  // Coverage instrumentation can push the full queue case past 20s. Override both revisions' configs.
  const args = tests.length ? ["run", "--testTimeout=60000", ...buildCriticalCoverageOptions(files, maxWorkers), ...tests] : [];
  return { files, tests, args, excluded: [...excluded] };
}

export function buildCriticalContractTestArgs(extraArgs: readonly string[] = []): string[] {
  assertExecutableTestFiles(CRITICAL_CONTRACT_TEST_FILES);
  return ["run", ...CRITICAL_CONTRACT_TEST_FILES, ...extraArgs];
}

// coverage.include values are globs; enrolled paths like
// functions/api/admin/[[path]].ts would otherwise parse as character classes
// and silently drop those files from lcov (surfacing as MISSING failures).
export function escapeCoverageIncludeGlob(file: string): string {
  return file.replace(/[\\[\](){}*?!+@|]/g, "\\$&");
}

export function buildCriticalCoverageArgs(
  extraArgs: readonly string[] = [],
  options: CriticalCoverageBuildOptions = {},
): string[] {
  const selectedSources = selectCriticalCoverageFiles(options);
  const ownership = options.ownership ?? CRITICAL_OWNERSHIP;
  // Keep the execution suite comparable to the checked-in full-suite baseline:
  // other critical owners can exercise a touched source through indirect imports.
  const ownerTests = collectOwningTests(options.criticalFiles ?? CRITICAL_FILES, ownership);
  assertExecutableTestFiles(ownerTests, { exists: options.exists });
  if (ownerTests.length === 0) throw new Error("Empty critical coverage test selection");
  const args = ["run", ...buildCriticalCoverageOptions(selectedSources, options.maxWorkers)];
  if (options.shard === undefined) return [...args, ...ownerTests, ...extraArgs];

  const shard = criticalCoverageShards(ownerTests).find(({ id }) => id === options.shard);
  if (!shard?.files.length) throw new Error(`Invalid or empty critical coverage shard: ${options.shard}`);
  // The JSON test reporter includes the V8 provider's full Istanbul map.
  // Keep every source in scope for indirect hits across owner boundaries.
  return [
    ...args,
    "--reporter=default", "--reporter=json",
    ...(process.env.GITHUB_ACTIONS === "true" ? ["--reporter=github-actions"] : []),
    `--outputFile.json=${shard.report}`,
    "--coverage.reporter=json-summary", `--coverage.reportsDirectory=.tmp/critical-summary-${shard.id}`,
    ...shard.files,
  ];
}
