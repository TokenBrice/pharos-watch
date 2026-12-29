import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mockConsole, mockExecFileSync, mockFsImpl, testEnv } from "../test-utils/ci-script-test-helpers";
import {
  CRITICAL_COVERAGE_BRANCH_FLOORS,
  DEFAULT_CRITICAL_COVERAGE_THRESHOLD,
  getChangedFilesFromGit,
  runCriticalCoverageCheck,
  runCriticalCoverageCompletenessCheck,
  runCriticalCoverageCompletenessGuard,
} from "../ci/check-critical-coverage.ts";
import {
  CRITICAL_COVERAGE_LINE_FLOORS,
  CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS,
  CRITICAL_COVERAGE_WAIVERS,
  CRITICAL_FILES,
  assertCriticalCoverageLineFloorsEnrolled,
  assertCriticalCoverageNonCriticalExclusionsValid,
  collectCriticalCoverageCandidates,
  collectCriticalCoverageWaiverReviewQueue,
  parseLcov,
  validateCriticalCoverageWaiverMetadata,
} from "../lib/critical-coverage.mjs";
import { isValidIsoDateOnly } from "../../shared/types/date-primitives";

function captureExitCodes(exits: number[]) {
  return ((code?: string | number | null) => {
    exits.push(Number(code ?? 0));
    return undefined as never;
  }) as (code?: string | number | null) => never;
}

function emptyCompleteness() {
  return {
    candidateFiles: [] as string[],
    criticalFiles: [] as string[],
    waivers: {},
    nonCriticalExclusions: {},
    ownership: new Map<string, string[]>(),
    ownershipWaivers: {},
  };
}

function buildCriticalLcov({
  lineCoverage = {},
  branchCoverage = {},
  files = CRITICAL_FILES,
}: {
  lineCoverage?: Record<string, { lf: number; lh: number }>;
  branchCoverage?: Record<string, { brf: number; brh: number }>;
  files?: readonly string[];
} = {}): string {
  return files
    .map((file) => {
      const { lf, lh } = lineCoverage[file] ?? { lf: 100, lh: 100 };
      const { brf, brh } = branchCoverage[file] ?? { brf: 10, brh: 10 };
      return `TN:\nSF:${file}\nLF:${lf}\nLH:${lh}\nBRF:${brf}\nBRH:${brh}\nend_of_record`;
    })
    .join("\n");
}

function runCompletenessFixture(options: Parameters<typeof runCriticalCoverageCompletenessGuard>[0] = {}) {
  const logs: string[] = [];
  const errors: string[] = [];
  const exits: number[] = [];
  const passed = runCriticalCoverageCompletenessGuard({
    candidateFiles: [],
    criticalFiles: [],
    waivers: {},
    ownership: new Map(),
    ownershipWaivers: {},
    consoleImpl: mockConsole({
      log: (message: string) => logs.push(message),
      error: (message: string) => errors.push(message),
    }),
    exit: captureExitCodes(exits),
    ...options,
  });
  return { passed, logs, errors, exits };
}

function runCoverageFixture({
  env = {},
  lcov,
  execFile = mockExecFileSync(() => ""),
  completenessOptions = emptyCompleteness(),
  testTierViolations = [],
}: {
  env?: Record<string, string | undefined>;
  lcov?: string;
  execFile?: ReturnType<typeof mockExecFileSync>;
  completenessOptions?: Parameters<typeof runCriticalCoverageCompletenessGuard>[0];
  testTierViolations?: NonNullable<Parameters<typeof runCriticalCoverageCheck>[0]>["testTierViolations"];
} = {}) {
  const logs: string[] = [];
  const errors: string[] = [];
  const exits: number[] = [];
  runCriticalCoverageCheck({
    env: testEnv(env),
    fsImpl: mockFsImpl({
      existsSync: (path) => path === "coverage/lcov.info" && lcov !== undefined,
      readFileSync: () => lcov ?? "",
    }),
    execFile,
    completenessOptions,
    testTierViolations,
    consoleImpl: mockConsole({
      log: (message: string) => logs.push(message),
      error: (message: string) => errors.push(message),
    }),
    exit: captureExitCodes(exits),
  });
  return { logs, errors, exits };
}

describe("critical coverage fixed-floor enforcement", () => {
  it("passes malicious-looking compare refs to git diff as a single argument", () => {
    const calls: unknown[] = [];
    const execFile = mockExecFileSync((cmd, args) => {
      calls.push([cmd, args]);
      return "worker\\src\\api\\status.ts\0";
    });
    expect(getChangedFilesFromGit("origin/main; touch /tmp/should-not-run", { execFile })).toEqual(["worker/src/api/status.ts"]);
    expect(calls).toEqual([["git", ["diff", "--name-only", "-z", "origin/main; touch /tmp/should-not-run...HEAD"]]]);
  });

  it("fails closed when LCOV is absent or the configured compare ref cannot be diffed", () => {
    const missingLcov = runCoverageFixture({ env: { CRITICAL_COVERAGE_RATCHET_ALL: "1" } });
    expect(missingLcov.exits).toEqual([1]);
    expect(missingLcov.errors).toContainEqual(expect.stringContaining("Missing coverage/lcov.info"));

    const badRef = runCoverageFixture({
      env: { CRITICAL_COVERAGE_COMPARE_REF: "missing-ref" },
      lcov: "",
      execFile: mockExecFileSync(() => {
        throw new Error("unknown revision");
      }),
    });
    expect(badRef.exits).toEqual([1]);
    expect(badRef.errors).toContainEqual(expect.stringContaining('Could not diff against explicit ref "missing-ref"'));
    expect(badRef.logs).not.toContain("[coverage] Critical coverage gate passed.");
  });

  it("derives high-stakes pricing, depeg, reserve, score, publication, dews, and proxy candidates from source paths", () => {
    const candidates = collectCriticalCoverageCandidates({
      sourceFiles: [
        "functions/lib/upstream-proxy.ts",
        "functions/lib/document-security.ts",
        "shared/lib/peg-score.ts",
        "shared/lib/safety-score-version.ts",
        "shared/lib/classification/psi.ts",
        "shared/lib/safety-score-v9/archetypes/cdp.ts",
        "shared/lib/depeg-resolver/duration.ts",
        "shared/lib/depeg-resolver-review/review.ts",
        "shared/lib/stablecoins/registry.ts",
        "worker/src/api/safety-score-history.ts",
        "worker/src/cron/sync-stablecoins/new-price-path.ts",
        "worker/src/cron/depeg-detection/new-decision-helper.ts",
        "worker/src/cron/sync-live-reserves-new-helper.ts",
        "worker/src/lib/mint-burn-scoring.ts",
        "worker/src/lib/live-reserves/store-extra.ts",
        "worker/src/lib/depeg-resolver-store-validators.ts",
        "worker/src/lib/dews/scoring.ts",
        "worker/src/lib/dews/service.ts",
        "worker/src/lib/dews/source-state/hydration.ts",
        "worker/src/lib/dews/types.ts",
        "worker/src/lib/dews/__tests__/scoring-blacklist.test.ts",
        "worker/src/lib/price-consensus.ts",
        "worker/src/lib/publication-contract.ts",
        "worker/src/lib/pricing-types.ts",
        "worker/src/cron/depeg-detection/types.ts",
        "worker/src/cron/sync-stablecoins/__tests__/new-price-path.test.ts",
        "worker/src/cron/daily-digest.ts",
        "worker/src/telegram/digest/digest-message.ts",
        "worker/src/telegram/digest/digest-outbox.ts",
      ],
    });

    expect(candidates).toEqual([
      "functions/lib/upstream-proxy.ts",
      "shared/lib/depeg-resolver-review/review.ts",
      "shared/lib/depeg-resolver/duration.ts",
      "shared/lib/peg-score.ts",
      "shared/lib/safety-score-v9/archetypes/cdp.ts",
      "worker/src/api/safety-score-history.ts",
      "worker/src/cron/daily-digest.ts",
      "worker/src/cron/depeg-detection/new-decision-helper.ts",
      "worker/src/cron/sync-live-reserves-new-helper.ts",
      "worker/src/cron/sync-stablecoins/new-price-path.ts",
      "worker/src/lib/depeg-resolver-store-validators.ts",
      "worker/src/lib/dews/scoring.ts",
      "worker/src/lib/dews/service.ts",
      "worker/src/lib/dews/source-state/hydration.ts",
      "worker/src/lib/live-reserves/store-extra.ts",
      "worker/src/lib/mint-burn-scoring.ts",
      "worker/src/lib/price-consensus.ts",
      "worker/src/lib/publication-contract.ts",
      "worker/src/telegram/digest/digest-message.ts",
      "worker/src/telegram/digest/digest-outbox.ts",
    ]);
  });

  it("excludes reviewed non-critical modules while keeping decision-bearing neighbors enrolled", () => {
    const exclusions = Object.entries(CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS);
    expect(Object.isFrozen(CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS)).toBe(true);
    expect(collectCriticalCoverageCandidates({ sourceFiles: exclusions.map(([file]) => file) })).toEqual([]);
    for (const [file, { reason, reviewAfter }] of exclusions) {
      expect(CRITICAL_FILES, file).not.toContain(file);
      expect(Object.hasOwn(CRITICAL_COVERAGE_LINE_FLOORS, file), file).toBe(false);
      expect(Object.hasOwn(CRITICAL_COVERAGE_WAIVERS, file), file).toBe(false);
      expect(existsSync(file), file).toBe(true);
      expect(reason.trim(), file).not.toBe("");
      expect(isValidIsoDateOnly(reviewAfter), file).toBe(true);
    }
    expect(CRITICAL_FILES).toEqual(expect.arrayContaining([
      "shared/lib/api-freshness.ts",
      "shared/lib/depeg-resolver-review/summary.ts",
      "shared/lib/depeg-resolver/current-verdict.ts",
      "shared/lib/psi-view-model.ts",
      "shared/lib/safety-score-v9/formula.ts",
      "shared/lib/social-scorecard.ts",
      "worker/src/api/safety-score-history.ts",
      "worker/src/lib/live-reserves/sync-budget-config.ts",
      "worker/src/lib/api-freshness.ts",
      "worker/src/lib/live-reserves/sync-queue-roster.ts",
      "worker/src/lib/live-reserves/reserve-composition-census.ts",
      "worker/src/lib/safety-score-v9/capture-archive-contract.ts",
      "worker/src/lib/safety-score-v9/capture-archive.ts",
      "worker/src/lib/safety-score-v9/publication-journal.ts",
      "worker/src/lib/safety-score-v9/supply-attribution-diagnostics.ts",
    ]));
  });

  it.each([
    ["shared/lib/../lib/psi-beacon.ts", {}, {}, "repo-relative and normalized"],
    ["worker/src/lib/auth.ts", {}, {}, "conflicts with a named floor, explicit candidate, or coverage waiver"],
    ["worker/src/cron/detect-depegs.ts", {}, {}, "conflicts with a named floor, explicit candidate, or coverage waiver"],
    ["worker/src/lib/live-reserves/store.ts", {}, { waivers: { "worker/src/lib/live-reserves/store.ts": {} } }, "conflicts with a named floor, explicit candidate, or coverage waiver"],
    ["src/app/page.tsx", {}, {}, "does not match any broad candidate rule"],
    ["shared/lib/missing-psi-source.ts", {}, {}, "source does not exist"],
    ["shared/lib/psi-beacon.ts", { reason: " " }, {}, "missing non-critical exclusion reason"],
    ["shared/lib/psi-beacon.ts", { reviewAfter: "2027-02-29" }, {}, "invalid non-critical exclusion reviewAfter"],
  ] as const)("rejects an invalid non-critical exclusion for %s (%j)", (file, overrides, options, error) => {
    expect(() => assertCriticalCoverageNonCriticalExclusionsValid({
      [file]: { reason: "Presentation only", reviewAfter: "2027-03-03", ...overrides },
    }, options)).toThrow(error);
  });

  it("reports non-critical exclusion reviews without polluting standalone queue calls", () => {
    const firstReview = Object.values(CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS).map(({ reviewAfter }) => reviewAfter).sort()[0];
    const reviewToday = new Date(firstReview);
    expect(collectCriticalCoverageWaiverReviewQueue({}, { today: reviewToday })).toEqual({ due: [], upcoming: [] });
    const current = runCompletenessFixture({ reviewToday });
    expect(current.passed).toBe(true);
    expect(current.logs).toContain("[coverage] Critical coverage waiver reviews due or overdue:");
    reviewToday.setUTCDate(reviewToday.getUTCDate() + 31);
    const expired = runCompletenessFixture({ reviewToday });
    expect(expired.passed).toBe(false);
    expect(expired.errors).toContainEqual(expect.stringContaining("more than 30 days overdue"));
  });

  it("treats an explicit zero-line lcov record as fully covered but still drops records without an LF line", () => {
    const parsed = parseLcov("TN:\nSF:worker/src/lib/dews/contracts.ts\nFNF:0\nFNH:0\nLF:0\nLH:0\nBRF:0\nBRH:0\nend_of_record\n\nTN:\nSF:worker/src/lib/partial-record.ts\nend_of_record\n");
    expect(parsed.get("worker/src/lib/dews/contracts.ts")).toEqual({ lf: 0, lh: 0, pct: 100, brf: 0, brh: 0, branchPct: null });
    expect(parsed.has("worker/src/lib/partial-record.ts")).toBe(false);
  });

  it("fails completeness when an enrolled source has no importing owner", () => {
    const enrolled = "worker/src/lib/new-critical-source.ts";
    const { passed, errors, exits } = runCompletenessFixture({ candidateFiles: [enrolled], criticalFiles: [enrolled] });
    expect(passed).toBe(false);
    expect(exits).toEqual([1]);
    expect(errors).toContain("[coverage] Enrolled critical sources missing importing owner tests:");
  });

  it("validates facade rationale and executable implementation ownership", () => {
    const file = "worker/src/lib/new-price-helper.ts";
    const owner = "worker/src/lib/price-consensus.ts";
    const ownerTest = "worker/src/lib/__tests__/price-consensus.test.ts";
    const waiver = { reviewAfter: "2026-09-05", reason: "Only forwards the covered implementation", owner, ownerTest };
    const options = {
      candidateFiles: [file, owner],
      criticalFiles: [owner],
      ownership: new Map([[owner, [ownerTest]]]),
    };

    expect(validateCriticalCoverageWaiverMetadata({ [file]: waiver }, options)).toEqual([]);
    expect(validateCriticalCoverageWaiverMetadata({ [owner]: waiver }, options)).toEqual([`${owner}: already enrolled in critical coverage; remove waiver`]);
    expect(validateCriticalCoverageWaiverMetadata({ [file]: { ...waiver, reviewAfter: "not-a-date" } }, options)).toEqual([`${file}: missing or invalid waiver reviewAfter`]);
    expect(validateCriticalCoverageWaiverMetadata({ [file]: { ...waiver, reason: " " } }, options)).toEqual([`${file}: missing coverage waiver reason`]);
    expect(validateCriticalCoverageWaiverMetadata({ [file]: { ...waiver, owner: file } }, options)).toEqual([`${file}: coverage waiver owner is not an enrolled implementation`]);
    expect(validateCriticalCoverageWaiverMetadata({ [file]: waiver }, { ...options, ownership: new Map() })).toEqual([`${file}: coverage waiver ownerTest does not import its implementation owner`]);
    expect(validateCriticalCoverageWaiverMetadata({ [file]: { ...waiver, ownerTest: "mock-only.test.ts" } }, options)).toEqual([`${file}: coverage waiver ownerTest does not import its implementation owner`]);
  });

  it("reports due facade reviews within grace and rejects expired reviews", () => {
    const owner = "worker/src/lib/price-consensus.ts";
    const ownerTest = "worker/src/lib/__tests__/price-consensus.test.ts";
    const facade = (reviewAfter: string) => ({
      reviewAfter, reason: "Forwards to the enrolled implementation", owner, ownerTest,
    });
    const waivers = {
      "worker/src/lib/overdue-price-helper.ts": facade("2026-06-10"),
      "worker/src/lib/upcoming-price-helper.ts": facade("2026-06-30"),
    };
    const candidateFiles = [...Object.keys(waivers), owner];

    expect(collectCriticalCoverageWaiverReviewQueue(waivers, {
      candidateFiles,
      today: new Date("2026-06-20T00:00:00.000Z"),
      lookaheadDays: 14,
    })).toEqual({
      due: [{ file: "worker/src/lib/overdue-price-helper.ts", reviewAfter: "2026-06-10" }],
      upcoming: [{ file: "worker/src/lib/upcoming-price-helper.ts", reviewAfter: "2026-06-30" }],
    });

    const run = (reviewToday: string) => runCompletenessFixture({
      candidateFiles, criticalFiles: [owner], waivers,
      ownership: new Map([[owner, [ownerTest]]]), reviewToday: new Date(reviewToday),
    });
    const current = run("2026-06-20T00:00:00.000Z");
    expect(current.passed).toBe(true);
    expect(current.exits).toEqual([]);
    expect(current.errors).toEqual([]);
    expect(current.logs).toContain("[coverage] Critical coverage waiver reviews due or overdue:");

    const expired = run("2026-07-11T00:00:00.000Z");
    expect(expired.passed).toBe(false);
    expect(expired.exits).toEqual([1]);
    expect(expired.errors).toContain("[coverage] 1 critical-coverage waiver review(s) are more than 30 days overdue:");
  });

  it("runs ownership waivers through metadata validation and the ordinary review grace period", () => {
    const file = "worker/src/lib/new-price-helper.ts";
    const run = (ownershipWaiver: unknown, reviewToday: string) => runCompletenessFixture({
      candidateFiles: [file], ownershipWaivers: { [file]: ownershipWaiver } as never,
      reviewToday: new Date(reviewToday),
    });
    const legacy = run("permanent exemption", "2026-06-20T00:00:00.000Z");
    expect(legacy.passed).toBe(false);
    expect(legacy.errors).toContain(`  ${file}: missing or invalid ownership waiver reviewAfter`);

    const expired = run({ reason: "reviewed ownership gap", reviewAfter: "2026-05-19" }, "2026-06-20T00:00:00.000Z");
    expect(expired.passed).toBe(false);

    const current = run({ reason: "reviewed ownership gap", reviewAfter: "2026-06-10" }, "2026-06-20T00:00:00.000Z");
    expect(current.passed).toBe(true);
  });

  it("fails the checker when a high-stakes candidate lacks enrollment or waiver", () => {
    const { passed, errors, exits } = runCompletenessFixture({
      candidateFiles: ["worker/src/cron/sync-stablecoins/new-price-path.ts"],
    });
    expect(passed).toBe(false);
    expect(exits).toEqual([1]);
    expect(errors).toContain("[coverage] High-stakes candidates missing critical coverage enrollment or waiver:");
    expect(errors).toContain("  worker/src/cron/sync-stablecoins/new-price-path.ts");
  });

  it("enforces fixed 75% default line floors and 40% branch floors across all enrolled files without any baseline file", () => {
    expect(DEFAULT_CRITICAL_COVERAGE_THRESHOLD).toBe(75);
    const enrolled = ["worker/src/lib/price-consensus.ts", "worker/src/lib/evm-rpc.ts"];
    const completeness = {
      ...emptyCompleteness(),
      candidateFiles: enrolled,
      criticalFiles: enrolled,
      ownership: new Map(enrolled.map((f) => [f, ["worker/src/lib/__tests__/owner.test.ts"]])),
    };

    const pass = runCoverageFixture({
      env: { CRITICAL_COVERAGE_RATCHET_ALL: "1" },
      lcov: buildCriticalLcov({
        files: enrolled,
        lineCoverage: { "worker/src/lib/price-consensus.ts": { lf: 100, lh: 75 }, "worker/src/lib/evm-rpc.ts": { lf: 100, lh: 85 } },
        branchCoverage: { "worker/src/lib/price-consensus.ts": { brf: 10, brh: 4 }, "worker/src/lib/evm-rpc.ts": { brf: 10, brh: 4 } },
      }),
      completenessOptions: completeness,
    });
    expect(pass.exits).toEqual([]);
    expect(pass.errors).toEqual([]);
    expect(pass.logs).toContain("[coverage] Critical coverage gate passed.");

    const lineFail = runCoverageFixture({
      env: { CRITICAL_COVERAGE_RATCHET_ALL: "1" },
      lcov: buildCriticalLcov({
        files: enrolled,
        lineCoverage: { "worker/src/lib/price-consensus.ts": { lf: 100, lh: 74 }, "worker/src/lib/evm-rpc.ts": { lf: 100, lh: 84 } },
      }),
      completenessOptions: completeness,
    });
    expect(lineFail.exits).toEqual([1]);
    expect(lineFail.errors).toContain("[coverage] FAIL worker/src/lib/price-consensus.ts: 74.0% (74/100) < 75.0%");
    expect(lineFail.errors).toContain("[coverage] FAIL worker/src/lib/evm-rpc.ts: 84.0% (84/100) < 85.0%");

    const branchFail = runCoverageFixture({
      env: { CRITICAL_COVERAGE_RATCHET_ALL: "1" },
      lcov: buildCriticalLcov({
        files: enrolled,
        branchCoverage: { "worker/src/lib/evm-rpc.ts": { brf: 10, brh: 3 } },
      }),
      completenessOptions: completeness,
    });
    expect(branchFail.exits).toEqual([1]);
    expect(branchFail.errors).toEqual(["[coverage] BRANCH FAIL worker/src/lib/evm-rpc.ts: 30.0% (3/10) < 40.0%"]);
  });

  it("ignores retired per-file environment overrides for named line and branch floors", () => {
    const file = "worker/src/lib/evm-rpc.ts";
    const { errors, exits } = runCoverageFixture({
      env: {
        CRITICAL_COVERAGE_CHANGED_FILES: file,
        CRITICAL_COVERAGE_THRESHOLD: "0",
        CRITICAL_COVERAGE_THRESHOLD_EVM_RPC: "0",
        CRITICAL_COVERAGE_BRANCH_THRESHOLD_EVM_RPC: "0",
      },
      lcov: buildCriticalLcov({
        files: [file],
        lineCoverage: { [file]: { lf: 10, lh: 8 } },
        branchCoverage: { [file]: { brf: 10, brh: 3 } },
      }),
      completenessOptions: {
        ...emptyCompleteness(),
        candidateFiles: [file],
        criticalFiles: [file],
        ownership: new Map([[file, ["worker/src/lib/__tests__/evm-rpc.test.ts"]]]),
      },
    });
    expect(exits).toEqual([1]);
    expect(errors).toContain("[coverage] FAIL worker/src/lib/evm-rpc.ts: 80.0% (8/10) < 85.0%");
    expect(errors).toContain("[coverage] BRANCH FAIL worker/src/lib/evm-rpc.ts: 30.0% (3/10) < 40.0%");
  });

  it("keeps fixed line and branch floors enrolled in CRITICAL_FILES", () => {
    expect(CRITICAL_COVERAGE_LINE_FLOORS).toEqual({
      "worker/src/lib/stablecoins-cache.ts": 80,
      "worker/src/lib/auth.ts": 85,
      "worker/src/lib/evm-rpc.ts": 85,
      "worker/src/lib/safety-scores.ts": 80,
      "worker/src/handlers/scheduled.ts": 75,
      "worker/src/cron/daily-digest.ts": 75,
      "worker/src/api/stablecoin-detail.ts": 75,
      "worker/src/api/health.ts": 75,
      "worker/src/api/status.ts": 75,
      "worker/src/cron/dex-liquidity/orchestrator.ts": 75,
      "worker/src/lib/api-pagination.ts": 80,
    });
    const lineSources = Object.keys(CRITICAL_COVERAGE_LINE_FLOORS);
    expect(collectCriticalCoverageCandidates({ sourceFiles: lineSources })).toEqual([...lineSources].sort());
    expect(() => assertCriticalCoverageLineFloorsEnrolled(CRITICAL_FILES)).not.toThrow();
    const missing = lineSources[0];
    expect(() => assertCriticalCoverageLineFloorsEnrolled(CRITICAL_FILES.filter((file) => file !== missing))).toThrow(missing);

    const branchFiles = Object.keys(CRITICAL_COVERAGE_BRANCH_FLOORS);
    expect(branchFiles.length).toBeGreaterThanOrEqual(60);
    expect(branchFiles.length).toBeLessThanOrEqual(80);
    for (const [file, floor] of Object.entries(CRITICAL_COVERAGE_BRANCH_FLOORS)) {
      expect(CRITICAL_FILES, file).toContain(file);
      expect(floor, file).toBe(40);
    }
    // Verify branch floor enforcement actually rejects 0% branches for every enrolled core module.
    const zeroBranchLcov = buildCriticalLcov({
      files: branchFiles,
      branchCoverage: Object.fromEntries(branchFiles.map((file) => [file, { brf: 10, brh: 0 }])),
    });
    const { exits, errors } = runCoverageFixture({
      env: { CRITICAL_COVERAGE_RATCHET_ALL: "1" },
      lcov: zeroBranchLcov,
      completenessOptions: {
        ...emptyCompleteness(),
        criticalFiles: branchFiles,
        ownership: new Map(branchFiles.map((file) => [file, ["scripts/__tests__/owner.test.ts"]])),
      },
    });
    expect(exits).toEqual([1]);
    for (const file of branchFiles) {
      expect(errors, file).toContain(`[coverage] BRANCH FAIL ${file}: 0.0% (0/10) < 40.0%`);
    }
  });

  it("runs completeness without any baseline file or PR_BASE_SHA and still enforces nightly-tier violations", () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const exits: number[] = [];
    expect(runCriticalCoverageCompletenessCheck({
      completenessOptions: emptyCompleteness(),
      testTierViolations: [],
      consoleImpl: mockConsole({
        log: (message: string) => logs.push(message),
        error: (message: string) => errors.push(message),
      }),
      exit: captureExitCodes(exits),
    })).toBe(true);
    expect(exits).toEqual([]);
    expect(errors).toEqual([]);
    expect(logs).toContain("[coverage] Critical coverage completeness passed (no coverage measurement).");

    for (const mode of ["measured", "completeness"] as const) {
      const modeErrors: string[] = [];
      const modeExits: number[] = [];
      const options = {
        env: testEnv({ CRITICAL_COVERAGE_RATCHET_ALL: "1" }),
        fsImpl: mockFsImpl({ existsSync: () => true, readFileSync: () => "" }),
        execFile: mockExecFileSync(() => ""),
        completenessOptions: emptyCompleteness(),
        testTierViolations: [{
          kind: "nightly-case-in-pr-tier" as const,
          message: "ALWAYS_RUN_TEST_FILES lists a nightly-tagged case in worker/src/api/__tests__/peg-summary.test.ts",
        }],
        consoleImpl: mockConsole({ log: () => {}, error: (message: string) => modeErrors.push(message) }),
        exit: captureExitCodes(modeExits),
      };
      if (mode === "completeness") expect(runCriticalCoverageCompletenessCheck(options)).toBe(false);
      else runCriticalCoverageCheck(options);
      expect(modeExits).toEqual([1]);
      expect(modeErrors).toContain("[test-tier] Nightly test tier violations:");
      expect(modeErrors).toContainEqual(expect.stringContaining("nightly-case-in-pr-tier"));
    }
  });
});
