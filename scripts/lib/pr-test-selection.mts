import { existsSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { CRITICAL_OWNERSHIP } from "./critical-coverage.mjs";
import { assertExecutableTestFiles, collectOwningTests, normalizeOwnershipPath, type CriticalOwnership } from "./critical-ownership.mts";
import { ALWAYS_RUN_TEST_FILES } from "./critical-test-files.mts";
import { hasOnlyInternalDocsImpact } from "./deploy-impact.mts";
import { DECLARED_TEST_OWNERSHIP, matchesOwnershipGlob } from "./doc-ownership-registry.mts";
import { isNightlyTestFile } from "./nightly-test-tier.mts";
import {
  buildPrImportGraph,
  expandGeneratedArtifactOutputs,
  selectImportGraphTests,
  type PrImportGraph,
} from "./pr-import-graph.mts";
import { PR_DOC_OWNER_TEST_FILES } from "./pr-lanes.mts";
import { collectSourceFilesUnderRoots } from "./source-files.mts";
export { ALWAYS_RUN_TEST_FILES };

// These reads cross directories or use computed paths invisible to the import graph.
const RESERVE_TESTS = "worker/src/cron/reserve-adapters/__tests__";
const CORPUS_OWNERS = [`${RESERVE_TESTS}/adapter-corpus.test.ts`, `${RESERVE_TESTS}/makina-strategy.test.ts`];
const FILESYSTEM_OWNERS: Readonly<Record<string, string[]>> = {
  "package.json": [
    "check-remote-d1-baseline-ledger", "classify-deploy-changes", "dependency-audit-exceptions", "dev-api-proxy", "editorial-content",
    "eslint-config-ratchet", "prepare-workspace", "run-changed-eslint", "script-entrypoints",
  ].map(name => `scripts/__tests__/${name}.test.ts`),
  ".gitignore": ["scripts/__tests__/run-generated-artifacts.test.ts"],
  "shared/data/failure-scenario-documents.json": ["scripts/maintenance/__tests__/verify-failure-scenarios.test.ts"],
  "worker/src/cron/reserve-adapters/falcon.ts": ["scripts/__tests__/check-stablecoin-data.test.ts"],
  "worker/src/lib/mint-burn-conservation-reviewed.json": [
    "worker/scripts/__tests__/audit-mint-burn-conservation-admission.test.ts",
    "worker/src/cron/__tests__/mint-burn-coverage-repair.test.ts",
    "worker/src/lib/__tests__/mint-burn-conservation.test.ts",
    "worker/src/lib/__tests__/mint-burn-parse.test.ts",
    "worker/src/lib/__tests__/mint-burn-scoring.test.ts",
  ],
  [`${RESERVE_TESTS}/fixtures/jpmorgan-nav.html`]: [...CORPUS_OWNERS, "worker/src/cron/__tests__/yield-optional-rpc-pacing.test.ts"],
  [`${RESERVE_TESTS}/fixtures/makina-strategy.json`]: [...CORPUS_OWNERS, "worker/src/cron/__tests__/sync-live-reserves.test.ts"],
  [`${RESERVE_TESTS}/fixtures/icp-gldt-get-swap-configs.json`]: [`${RESERVE_TESTS}/icp-gldt.test.ts`],
};

const COMPRESSED_FIXTURE_SEARCH_ROOTS = ["functions", "scripts", "shared", "src", "worker"] as const;
const COMPRESSED_LITERAL_PATTERN = /["'`]([^"'`\n]+\.(?:gz|br))["'`]/g;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const COMPRESSED_FIXTURE_SCAN_EXCLUDED_TESTS = new Set([
  "scripts/__tests__/adaptive-pr-checks.test.ts",
  "scripts/__tests__/check-html-fixture-age.test.ts",
  "scripts/__tests__/pr-import-graph.test.ts",
  "scripts/__tests__/run-gitleaks.test.ts",
]);

let cachedCompressedFixtureIndex: { cwd: string; byFixture: Map<string, string[]> } | null = null;

function buildCompressedFixtureConsumerIndex(cwd = process.cwd()): Map<string, string[]> {
  if (cachedCompressedFixtureIndex?.cwd === cwd) return cachedCompressedFixtureIndex.byFixture;
  const files = collectSourceFilesUnderRoots(COMPRESSED_FIXTURE_SEARCH_ROOTS, cwd, {
    extensions: [".ts", ".tsx", ".mts", ".mjs"],
    excludedDirs: ["node_modules", ".next", "out", "coverage"],
  }).map(normalizeOwnershipPath);
  const byFixture = new Map<string, Set<string>>();
  const supportRefs: Array<{ fixture: string; supportFile: string }> = [];

  for (const file of files) {
    if (COMPRESSED_FIXTURE_SCAN_EXCLUDED_TESTS.has(file)) continue;
    const isTest = TEST_FILE_PATTERN.test(file);
    const isSupport = !isTest && (
      /(?:^|\/)(?:__tests__|test-helpers|test-utils|fixtures)\//.test(file)
      || /\.test-support\.[cm]?[jt]sx?$/.test(file)
    );
    if (!isTest && !isSupport) continue;
    let source: string;
    try {
      source = readFileSync(resolve(cwd, file), "utf8");
    } catch {
      continue;
    }
    if (!source.includes(".gz") && !source.includes(".br")) continue;
    const dir = dirname(file).replaceAll("\\", "/");
    for (const match of source.matchAll(COMPRESSED_LITERAL_PATTERN)) {
      const raw = (match[1] ?? "").replaceAll("\\", "/");
      if (!raw || raw.includes("${")) continue;
      let resolvedPaths: string[] = [];
      if (raw.startsWith("./") || raw.startsWith("../")) {
        resolvedPaths = [normalizeOwnershipPath(posix.normalize(posix.join(dir, raw)))];
      } else if (raw.startsWith("@shared/")) {
        resolvedPaths = [normalizeOwnershipPath(posix.normalize(raw.replace(/^@shared\//, "shared/")))];
      } else if (raw.startsWith("@/")) {
        resolvedPaths = [normalizeOwnershipPath(posix.normalize(raw.replace(/^@\//, "src/")))];
      } else if (COMPRESSED_FIXTURE_SEARCH_ROOTS.some((root) => raw.startsWith(`${root}/`))) {
        resolvedPaths = [normalizeOwnershipPath(posix.normalize(raw))];
      } else {
        // Handle join(import.meta.dirname, "fixtures", "foo.json.gz") or bare filename,
        // keeping both candidate paths when the fixture has already been deleted on disk.
        const candidate = normalizeOwnershipPath(posix.normalize(posix.join(dir, "fixtures", raw)));
        const direct = normalizeOwnershipPath(posix.normalize(posix.join(dir, raw)));
        if (existsSync(resolve(cwd, candidate))) resolvedPaths = [candidate];
        else if (existsSync(resolve(cwd, direct))) resolvedPaths = [direct];
        else resolvedPaths = candidate === direct ? [candidate] : [candidate, direct];
      }
      for (const resolved of resolvedPaths) {
        if (isTest) {
          const owners = byFixture.get(resolved) ?? new Set<string>();
          owners.add(file);
          byFixture.set(resolved, owners);
        } else {
          supportRefs.push({ fixture: resolved, supportFile: file });
        }
      }
    }
  }

  if (supportRefs.length > 0) {
    const graph: PrImportGraph = buildPrImportGraph({ cwd });
    for (const { fixture, supportFile } of supportRefs) {
      const consumers = selectImportGraphTests(graph, [supportFile]);
      if (consumers.length === 0) continue;
      const owners = byFixture.get(fixture) ?? new Set<string>();
      for (const consumer of consumers) owners.add(consumer);
      byFixture.set(fixture, owners);
    }
  }

  const normalized = new Map<string, string[]>(
    [...byFixture.entries()].map(([fixture, tests]) => [fixture, [...tests].sort()]),
  );
  cachedCompressedFixtureIndex = { cwd, byFixture: normalized };
  return normalized;
}

export function collectCompressedFixtureConsumers(changedSourceFiles: readonly string[], cwd = process.cwd()): string[] {
  const fixtures = changedSourceFiles.map(normalizeOwnershipPath).filter((file) => /\.(?:gz|br)$/.test(file));
  if (fixtures.length === 0) return [];
  const index = buildCompressedFixtureConsumerIndex(cwd);
  const matched = new Set<string>();
  for (const fixture of fixtures) {
    for (const test of index.get(fixture) ?? []) matched.add(test);
  }
  return [...matched].sort();
}

// Compatibility for callers that only select gzip fixtures.
export { collectCompressedFixtureConsumers as collectGzipFixtureConsumers };

export function parseVitestFileList(output: unknown): string[] {
  return String(output)
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\[[^\]]+\]\s+/, "").replaceAll("\\", "/"))
    .filter((line) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(line));
}

export interface SelectPrTestFilesOptions {
  /**
   * The change set includes internal docs, whose owner (static guards, or the
   * docs-only inline path) already runs the doc-ownership and router invariant
   * suites. A declaration is skipped only when every changed source it matches
   * is documentation and every one of its tests is in `PR_DOC_COMMANDS`; any
   * other doc-owned test keeps its place in the plan.
   */
  docsChanged?: boolean;
  /** Focused plans can have only non-Vitest checks. A PR partition cannot. */
  allowEmpty?: boolean;
}

export function selectPrTestFiles(
  changedTestFiles: readonly string[],
  criticalFiles: readonly string[] = ALWAYS_RUN_TEST_FILES,
  changedSourceFiles: readonly string[] = [],
  ownership: CriticalOwnership = CRITICAL_OWNERSHIP,
  exists: (path: string) => boolean = existsSync,
  { docsChanged = false, allowEmpty = false }: SelectPrTestFilesOptions = {},
): string[] {
  if (criticalFiles.length > 0) assertExecutableTestFiles(criticalFiles, { exists });
  const nightlyCritical = criticalFiles.filter(isNightlyTestFile);
  if (nightlyCritical.length > 0) {
    throw new Error(`Nightly-tier test cannot be an always-run PR contract: ${nightlyCritical.join(", ")}`);
  }
  const selected = new Set([...criticalFiles, ...changedTestFiles.filter((file) => exists(file))]);
  const expandedSourceFiles = [...new Set([
    ...changedSourceFiles,
    ...expandGeneratedArtifactOutputs(changedSourceFiles),
  ])];
  for (const test of collectOwningTests(expandedSourceFiles, ownership)) {
    if (exists(test)) selected.add(test);
  }
  for (const file of changedSourceFiles.map(normalizeOwnershipPath)) {
    if (!Object.hasOwn(FILESYSTEM_OWNERS, file)) continue;
    const tests = FILESYSTEM_OWNERS[file];
    assertExecutableTestFiles(tests, { exists });
    for (const test of tests) selected.add(test);
  }
  for (const test of collectCompressedFixtureConsumers(changedSourceFiles)) {
    if (exists(test)) selected.add(test);
  }
  for (const declaration of DECLARED_TEST_OWNERSHIP) {
    const matchingSources = changedSourceFiles.filter((file) =>
      declaration.sources.some((glob) => matchesOwnershipGlob(normalizeOwnershipPath(file), glob)));
    if (matchingSources.length === 0) continue;
    // Keep independent selection reasons intact. Static guards subtract only
    // suites actually present in the validated frozen partition.
    if (docsChanged
      && matchingSources.every((file) => hasOnlyInternalDocsImpact([normalizeOwnershipPath(file)]))
      && declaration.tests.every((test) => PR_DOC_OWNER_TEST_FILES.has(normalizeOwnershipPath(test)))) {
      continue;
    }
    assertExecutableTestFiles(declaration.tests, { exists });
    for (const test of declaration.tests) selected.add(test);
  }
  // The nightly tier runs in `npm test` and the nightly shards only
  // (`scripts/lib/nightly-test-tier.mts`); a changed nightly file, a declared
  // owner or an `vitest list --changed` entry never re-enters the PR tier.
  const files = [...selected]
    .map(normalizeOwnershipPath)
    .filter((file) => !isNightlyTestFile(file))
    .sort();
  if (files.length || !allowEmpty) assertExecutableTestFiles(files, { exists });
  return files;
}
