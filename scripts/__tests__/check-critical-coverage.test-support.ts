import { createHash } from "node:crypto";
import { vi } from "vitest";
import { runCriticalCoverageCheck, runCriticalCoverageCompletenessGuard, CRITICAL_COVERAGE_BRANCH_FLOORS } from "../ci/check-critical-coverage.ts";
import { CRITICAL_FILES } from "../lib/critical-coverage.mjs";
import { REBASELINE_MEASUREMENT_COMMAND, type CriticalCoverageRebaselineRecord } from "../lib/critical-coverage-rebaseline.mts";
import { updateCriticalCoverageBaseline } from "../maintenance/update-critical-coverage-baseline.ts";
import { captureProcessExit, mockConsole, mockExecFileSync, mockFsImpl, testEnv } from "../test-utils/ci-script-test-helpers";

type CoverageFixture = {
  branchCoverage?: Partial<Record<string, { brf?: number; brh?: number }>>;
  lineCoverage?: Partial<Record<string, { lf?: number; lh?: number }>>;
};

export function buildCriticalLcov({ branchCoverage = {}, lineCoverage = {} }: CoverageFixture = {}) {
  return CRITICAL_FILES.map((file) => {
    const { lf = 10, lh = 10 } = lineCoverage[file] ?? {};
    const { brf, brh } = branchCoverage[file] ?? (CRITICAL_COVERAGE_BRANCH_FLOORS[file] == null ? {} : { brf: 10, brh: 10 });
    return [
      `SF:${file}`,
      `DA:1,${lh > 0 ? 1 : 0}`,
      `LF:${lf}`,
      `LH:${lh}`,
      ...(brf == null ? [] : [`BRF:${brf}`, `BRH:${brh}`]),
      "end_of_record",
    ].join("\n");
  }).join("\n");
}

export function runCoverageFixture({
  baseLcov,
  env,
  lcov,
  baseline,
  execFile = mockExecFileSync(() => ""),
}: {
  env: Record<string, string>;
  lcov: string;
  baseLcov?: string;
  baseline?: unknown;
  execFile?: NonNullable<Parameters<typeof runCriticalCoverageCheck>[0]>["execFile"];
}) {
  const logs: string[] = [];
  const errors: string[] = [];
  const exits: number[] = [];
  const files = new Map([["coverage/lcov.info", lcov]]);
  if (baseline !== undefined) files.set(".ci/critical-coverage-baseline.json", JSON.stringify(baseline));
  const record = (baseline ?? {}) as { files?: object };
  const enrolled = Object.keys(record.files ?? record);
  runCriticalCoverageCheck({
    baseLcov,
    env: testEnv(env),
    fsImpl: mockFsImpl({
      existsSync: (path: string) => files.has(path),
      readFileSync: (path: string) => {
        const value = files.get(path);
        if (value === undefined) throw new Error(`missing ${path}`);
        return value;
      },
    }),
    execFile,
    consoleImpl: mockConsole({
      log: (message: string) => logs.push(message),
      warn: (message: string) => logs.push(message),
      error: (message: string) => errors.push(message),
    }),
    // The fixture enrolls exactly its baseline keys, so none is an orphan.
    completenessOptions: { candidateFiles: [], criticalFiles: enrolled, ownership: new Map(enrolled.map((file) => [file, ["owner.test.ts"]])), waivers: {}, ownershipWaivers: {} },
    exit: captureProcessExit((code) => { if (code !== undefined) exits.push(code); }),
  });
  return { logs, errors, exits };
}

export const emptyCompleteness = () => ({
  candidateFiles: [], criticalFiles: [], ownership: new Map(), waivers: {}, ownershipWaivers: {},
});
export const captureExitCodes = (exits: number[]) => captureProcessExit((code) => {
  if (code !== undefined) exits.push(code);
});

export function runCompletenessFixture(overrides: Partial<Parameters<typeof runCriticalCoverageCompletenessGuard>[0]>) {
  const logs: string[] = [];
  const errors: string[] = [];
  const exits: number[] = [];
  const passed = runCriticalCoverageCompletenessGuard({
    ...emptyCompleteness(),
    consoleImpl: mockConsole({ error: (message) => errors.push(message), log: (message) => logs.push(message) }),
    exit: captureExitCodes(exits),
    ...overrides,
  });
  return { passed, logs, errors, exits };
}

export const rebaselineSource = "worker/src/lib/auth.ts";
export const rebaselineBaseSha = "a".repeat(40);
export const rebaselineRecordPath = ".ci/critical-coverage-rebaseline/T2-INTEGRATE.json";

export const rebaselineCompleteness = () => ({
  ...emptyCompleteness(), criticalFiles: [rebaselineSource], ownership: new Map([[rebaselineSource, ["worker/src/lib/__tests__/auth.test.ts"]]]),
});
export const baselineAt = (pct: number) => JSON.stringify({ files: { [rebaselineSource]: pct } });
export const lcovAt = (pct: number) => buildCriticalLcov({ lineCoverage: { [rebaselineSource]: { lf: 100, lh: pct } } });

export function reviewedRebaseline(): CriticalCoverageRebaselineRecord {
  return {
    version: 1, waveId: "T2-INTEGRATE", baseSha: rebaselineBaseSha, candidateSha: "b".repeat(40),
    measurement: {
      command: REBASELINE_MEASUREMENT_COMMAND, baseLcovSha256: "c".repeat(64),
      candidateLcovSha256: "d".repeat(64), runUrl: null,
    },
    approvedBy: "owner", reviewer: "reviewer", approvedAt: "2026-10-16T00:00:00Z", transitionExpiresAt: "2099-01-01T00:00:00Z",
    entries: [{
      source: rebaselineSource, previousFloor: 90, measuredBefore: 90, measuredAfter: 80, newFloor: 80,
      configuredLineMinimum: 70, branchFloor: 40,
      removedTests: [{ path: "worker/src/lib/__tests__/auth.test.ts", titles: ["redundant input permutation"] }],
      survivingOwners: [{ path: "worker/src/lib/__tests__/auth.test.ts", title: "rejects unauthorized requests" }],
      protectedClass: "auth", rationale: "Remove redundant permutations while preserving the authorization boundary.",
    }],
  };
}

export const source = "worker/src/lib/auth.ts";
export const recordPath = ".ci/critical-coverage-rebaseline/T2-INTEGRATE.json";
export const baselinePath = ".ci/critical-coverage-baseline.json";
export const now = new Date("2026-10-16T12:00:00Z");
export const lcov = `SF:${source}\nDA:1,1\nLF:100\nLH:80\nBRF:10\nBRH:10\nend_of_record\n`;

export function fixture() {
  const reviewed = reviewedRebaseline();
  const record: CriticalCoverageRebaselineRecord = {
    ...reviewed, approvedAt: "2026-10-16T10:00:00Z", transitionExpiresAt: "2026-11-01T00:00:00Z",
    measurement: { ...reviewed.measurement, candidateLcovSha256: createHash("sha256").update(lcov).digest("hex") },
  };
  const baseline = JSON.stringify({ files: { [source]: 90 } });
  const files = new Map([["coverage/lcov.info", lcov], [baselinePath, baseline]]);
  const writeFileSync = vi.fn();
  const mkdirSync = vi.fn();
  const run = (argv: string[] = [], env: NodeJS.ProcessEnv = testEnv()) => {
    files.set(recordPath, JSON.stringify(record));
    updateCriticalCoverageBaseline({
      argv, env, criticalFiles: [source], now,
      fsImpl: {
        ...mockFsImpl({
          existsSync: (path) => files.has(path),
          readFileSync: (path) => files.get(path)!,
        }),
        mkdirSync, writeFileSync,
      },
      execFile: mockExecFileSync(() => baseline), consoleImpl: { log: vi.fn() },
    });
  };
  return { record, files, run, writeFileSync, mkdirSync };
}
