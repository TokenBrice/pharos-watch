import { describe, expect, it, afterEach, vi } from "vitest";
import {
  aggregateShockScenarios,
  simulateLiquityV1Scenario,
  simulateLiquityV2Scenario,
  type LiquityV2SimulationInput,
  type ShockPositionInput,
} from "../lib/mechanism-measurement/shock-simulator";
import { isWithinDeltaPpm } from "../lib/mechanism-measurement/shock-producer";
import {
  assessShockCoverageApplicability,
  SHOCK_COVERAGE_TARGET_IDS,
  SHOCK_COVERAGE_TARGETS,
} from "../lib/mechanism-measurement/shock-targets";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import committedRuntime from "../../shared/data/safety-score-v9/shock-coverage-runtime.generated.json";
import { decodeShockRuntime, SHOCK_RUNTIME_PATH } from "../maintenance/generate-safety-score-v9-shock-coverage-registry";
import {
  evaluateShockCoverageFreshness,
  readRequiredAssetIds,
} from "../ci/check-shock-coverage-freshness";

const committedRegistry = decodeShockRuntime(committedRuntime);
import { execFileSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { replayEvidence, writeCaptureSummary } from "../maintenance/measure-cdp-shock-coverage";
import {
  buildMechanismCaptureSummary,
  formatShockSummaryDiffTable,
  serializeMechanismCaptureSummary,
  summaryPathForCapture,
} from "../lib/mechanism-measurement/capture-summary";
import { createTempRepoTracker } from "./helpers/test-state";
import { remote } from "./measure-cdp-mechanism-metrics.test-support";
import { makeShockReplayFixture } from "./measure-cdp-shock-coverage.test-support";
import { pinBlock } from "../lib/mechanism-measurement/core";
import { JournaledShockCaller, getShockRpcMaxBatchSize } from "../lib/mechanism-measurement/shock-journal";
import { uploadMechanismMeasurements } from "../lib/mechanism-measurement/upload";
import { R2ObjectExistsError } from "../lib/r2-object-client";

const WAD = 10n ** 18n;

function position(id: string, debt: number, collateral: number, liquidationOrder: number): ShockPositionInput {
  return {
    id,
    debt: BigInt(debt) * WAD,
    collateral: BigInt(collateral) * WAD,
    pendingDebt: 0n,
    pendingCollateral: 0n,
    status: "active",
    liquidationOrder,
  };
}

const liquityTerms = { price: WAD, mcr: (11n * WAD) / 10n, ccr: (15n * WAD) / 10n };

describe("Liquity V1 shock simulator", () => {
  it("returns full coverage when the unlimited run has no liquidation demand", () => {
    const scenario = simulateLiquityV1Scenario(
      {
        ...liquityTerms,
        price: 2_000n * WAD,
        protocolDebt: 4_000n * WAD,
        protocolCollateral: 10n * WAD,
        stabilityPoolDeposits: 500n * WAD,
        positions: [position("low", 2_000, 4, 0), position("high", 2_000, 6, 1)],
      },
      500_000,
    );

    expect(scenario.unlimited.liquidatableDebt).toBe(0n);
    expect(scenario.unlimited.callerBatchPositionIds).toBeNull();
    expect(scenario.actual.poolOffsetDebt).toBe(0n);
    expect(scenario.coverageRatio).toBe(1);
  });

  it("preserves Recovery Mode redistribution and full-position offset requirements", () => {
    const scenario = simulateLiquityV1Scenario(
      {
        ...liquityTerms,
        protocolDebt: 400n * WAD,
        protocolCollateral: 495n * WAD,
        stabilityPoolDeposits: 150n * WAD,
        positions: [
          position("underwater", 100, 90, 0),
          position("partial", 100, 105, 1),
          position("full-only", 100, 115, 2),
          position("protected", 0 + 100, 150, 3),
        ],
      },
      0,
    );

    expect(scenario.unlimited.liquidatableDebt).toBe(300n * WAD);
    expect(scenario.unlimited.poolOffsetDebt).toBe(200n * WAD);
    expect(scenario.unlimited.redistributedDebt).toBe(100n * WAD);
    expect(scenario.actual.liquidatableDebt).toBe(200n * WAD);
    expect(scenario.actual.poolOffsetDebt).toBe(100n * WAD);
    expect(scenario.actual.redistributedDebt).toBe(100n * WAD);
    expect(scenario.actual.outcomes.find((outcome) => outcome.positionId === "full-only")?.action).toBe(
      "skipped-insufficient-full-offset",
    );
  });

  it("stops recovery-only liquidations after restoring normal mode", () => {
    const scenario = simulateLiquityV1Scenario({
      ...liquityTerms,
      protocolDebt: 300n * WAD, protocolCollateral: 440n * WAD,
      stabilityPoolDeposits: 300n * WAD,
      positions: [position("restore", 100, 105, 0), position("normal-safe", 100, 120, 1), position("survivor", 100, 215, 2)],
    }, 0);
    expect(scenario.actual.recoveryModeAtStart).toBe(true);
    expect(scenario.actual.recoveryModeAtEnd).toBe(false);
    expect(scenario.actual.poolOffsetDebt).toBe(100n * WAD);
    expect(scenario.actual.outcomes.map(({ positionId, action }) => [positionId, action])).toEqual([
      ["restore", "offset-and-redistribute"],
      ["normal-safe", "not-liquidatable"],
      ["survivor", "protected-last-position"],
    ]);
  });
});

describe("Liquity V2 shock simulator", () => {
  function smallBranch(
    stabilityPoolDeposits: bigint,
    positions: ShockPositionInput[] = [position("debt", 100, 100, 0), position("survivor", 0, 1, 1)],
  ): LiquityV2SimulationInput {
    return { ...liquityTerms, protocolDebt: 100n * WAD, protocolCollateral: 101n * WAD, stabilityPoolDeposits, positions };
  }

  it("leaves one BOLD in each branch and keeps aggregate Q/O order-invariant", () => {
    const branch: LiquityV2SimulationInput = {
      ...liquityTerms,
      protocolDebt: 200n * WAD - 1n,
      protocolCollateral: 301n * WAD,
      stabilityPoolDeposits: 101n * WAD,
      positions: [
        position("a", 120, 100, 0),
        position("b", 80, 80, 1),
        { ...position("surviving-zombie", 0, 1, 2), status: "zombie" },
      ],
    };
    const forward = simulateLiquityV2Scenario(branch, 0);
    const reverse = simulateLiquityV2Scenario(
      {
        ...branch,
        positions: [...branch.positions].reverse().map((entry, index) => ({ ...entry, liquidationOrder: index })),
      },
      0,
    );

    expect(forward.unlimited.liquidatableDebt).toBe(200n * WAD);
    expect(forward.unlimited.callerBatchPositionIds).toEqual(["a", "b"]);
    expect(reverse.unlimited.callerBatchPositionIds).toEqual(["b", "a"]);
    expect(forward.unlimited.startingPoolDebt).toBe(200n * WAD);
    expect(forward.actual.startingPoolDebt).toBe(100n * WAD);
    expect(forward.actual.poolOffsetDebt).toBe(100n * WAD);
    expect(forward.coverageRatio).toBe(0.5);
    expect(reverse.unlimited.liquidatableDebt).toBe(forward.unlimited.liquidatableDebt);
    expect(reverse.actual.poolOffsetDebt).toBe(forward.actual.poolOffsetDebt);
  });

  it("protects the last system Trove and preserves caller-supplied order", () => {
    const input = {
      ...liquityTerms,
      protocolDebt: 200n * WAD,
      protocolCollateral: 180n * WAD,
      stabilityPoolDeposits: 101n * WAD,
      positions: [position("a", 120, 100, 0), position("b", 80, 80, 1)],
    };
    const forward = simulateLiquityV2Scenario(input, 0);
    const reverse = simulateLiquityV2Scenario(
      {
        ...input,
        positions: [...input.positions].reverse().map((entry, index) => ({ ...entry, liquidationOrder: index })),
      },
      0,
    );

    expect(forward.unlimited.liquidatableDebt).toBe(120n * WAD);
    expect(forward.unlimited.callerBatchPositionIds).toEqual(["a"]);
    expect(forward.unlimited.outcomes[1]?.action).toBe("protected-last-position");
    expect(reverse.unlimited.liquidatableDebt).toBe(80n * WAD);
    expect(reverse.unlimited.callerBatchPositionIds).toEqual(["b"]);
    expect(reverse.unlimited.outcomes[1]?.action).toBe("protected-last-position");
  });

  it("treats a fully redeemed zero-debt zombie as infinitely collateralized", () => {
    const scenario = simulateLiquityV2Scenario(smallBranch(50n * WAD, [
      { ...position("redeemed-zombie", 0, 1, 0), status: "zombie" },
      position("active", 100, 100, 1),
    ]), 0);

    expect(scenario.unlimited.outcomes[0]).toMatchObject({
      positionId: "redeemed-zombie",
      action: "not-liquidatable",
      icrRaw: 2n ** 256n - 1n,
    });
    expect(scenario.unlimited.liquidatableDebt).toBe(100n * WAD);
  });

  it("aggregates branches without cross-subsidizing their Stability Pools", () => {
    const branch = (id: string, deposits: bigint) => [
      simulateLiquityV2Scenario(smallBranch(deposits, [
        position(id, 100, 100, 0),
        { ...position(`${id}-safe`, 0, 1, 1), status: "zombie" },
      ]), 0),
    ];
    const branchA = branch("a", 101n * WAD);
    const branchB = branch("b", WAD);

    expect(aggregateShockScenarios([branchA, branchB])).toEqual([
      {
        shockFractionPpm: 0,
        liquidatableDebt: 200n * WAD,
        poolOffsetDebt: 100n * WAD,
        redistributedDebt: 100n * WAD,
        coverageRatio: 0.5,
      },
    ]);
  });

  it("rejects incompatible branch scenarios and invalid shock fractions", () => {
    const input = smallBranch(WAD);
    const baseline = simulateLiquityV2Scenario(input, 0);
    const shocked = simulateLiquityV2Scenario(input, 999_999);
    expect(shocked.shockedPrice).toBe(WAD / 1_000_000n);
    expect(() => aggregateShockScenarios([])).toThrow("empty branch set");
    expect(() => aggregateShockScenarios([[baseline], [baseline, shocked]])).toThrow("same scenario count");
    expect(() => aggregateShockScenarios([[baseline], [shocked]])).toThrow("Branch shock mismatch");
    for (const fraction of [-1, 1_000_000, 0.5]) {
      expect(() => simulateLiquityV1Scenario(input, fraction)).toThrow("Invalid shock fraction");
      expect(() => simulateLiquityV2Scenario(input, fraction)).toThrow("Invalid shock fraction");
    }
  });

  it.each([[WAD / 2n, 0n], [500n * WAD, 100n * WAD]])(
    "clamps deposits %s to available debt %s after the reserve",
    (stabilityPoolDeposits, expectedOffset) => {
      const scenario = simulateLiquityV2Scenario(smallBranch(stabilityPoolDeposits), 0);
      expect(scenario.actual.startingPoolDebt).toBe(expectedOffset);
      expect(scenario.actual.poolOffsetDebt).toBe(expectedOffset);
      expect(scenario.actual.redistributedDebt).toBe(100n * WAD - expectedOffset);
      expect(scenario.actual.endingPoolDebt).toBe(0n);
    },
  );
});

describe("shock measurement reconciliation", () => {
  it("enforces the 0.1% tolerance without flooring across the boundary", () => {
    expect(isWithinDeltaPpm(1_001_000n, 1_000_000n, 1_000)).toBe(true);
    expect(isWithinDeltaPpm(1_001_001n, 1_000_000n, 1_000)).toBe(false);
  });
});

describe("shock-path applicability", () => {
  it("forces MIM onto legacy fallback and ignores prototype keys", () => {
    const base = { applicable: false, completeSimulator: false, reconciledCommittedPool: false, selectedPath: "legacyLCR" };
    expect(assessShockCoverageApplicability("mim-abracadabra")).toEqual({
      ...base, assetId: "mim-abracadabra", failureReason: "no-reconciled-committed-pool-and-no-complete-family-simulator",
    });
    expect(assessShockCoverageApplicability("constructor")).toEqual({
      ...base, assetId: "constructor", failureReason: "unsupported-family-or-missing-complete-measurement",
    });
  });
});

const NOW_SEC = 1_000_000;

function measurement(assetId: string) {
  const entry = structuredClone(committedRegistry.measurements[0]);
  return { ...entry, assetId, block: { ...entry.block, timestampIso: new Date(NOW_SEC * 1_000).toISOString(), timestampUnix: NOW_SEC } };
}

describe("shock coverage target authority", () => {
  it("keeps the target matrix derived from the canonical target definitions", () => {
    expect(SHOCK_COVERAGE_TARGET_IDS).toEqual(SHOCK_COVERAGE_TARGETS.map((target) => target.assetId));
    expect(readRequiredAssetIds({ targets: SHOCK_COVERAGE_TARGET_IDS.map((assetId) => ({ assetId })) })).toEqual(SHOCK_COVERAGE_TARGET_IDS);
    expect(evaluateShockCoverageFreshness({
      registry: { measurements: SHOCK_COVERAGE_TARGET_IDS.map(measurement) },
      maxAgeSec: 72 * 60 * 60, nowSec: NOW_SEC, requiredAssetIds: SHOCK_COVERAGE_TARGET_IDS,
    }).failures).toEqual([]);
  });

  it("rejects drift between the canonical catalog and derived target IDs", () => {
    expect(() => readRequiredAssetIds({ targets: SHOCK_COVERAGE_TARGET_IDS.map((assetId) => ({ assetId })) }, [...SHOCK_COVERAGE_TARGET_IDS].reverse()))
      .toThrow("target assetIds must match the derived shock target IDs");
  });

  it("puts a temporary canonical target in the matrix and fails freshness when its measurement is missing", () => {
    const expectedAssetIds = [...SHOCK_COVERAGE_TARGET_IDS, "temporary-shock-target"];
    const assetIds = readRequiredAssetIds({ targets: expectedAssetIds.map((assetId) => ({ assetId })) }, expectedAssetIds);
    expect(assetIds).toContain("temporary-shock-target");
    expect(evaluateShockCoverageFreshness({
      registry: { measurements: SHOCK_COVERAGE_TARGET_IDS.map(measurement) },
      maxAgeSec: 72 * 60 * 60, nowSec: NOW_SEC, requiredAssetIds: assetIds,
    }).failures).toEqual([`temporary-shock-target: no measurement in ${SHOCK_RUNTIME_PATH}`]);
  });
});

describe("shock coverage registry admission", () => {
  function evaluate(entries: unknown[], nowSec = NOW_SEC) {
    return evaluateShockCoverageFreshness({
      registry: { measurements: entries },
      maxAgeSec: 72 * 60 * 60,
      nowSec,
      requiredAssetIds: ["bd-basedollar"],
    });
  }

  it("admits a real registry-shaped measurement with valid replay and source provenance", () => {
    expect(evaluate([measurement("bd-basedollar")])).toEqual({
      failures: [],
      successes: [expect.stringContaining("bd-basedollar: OK")],
    });
    const entry = committedRegistry.measurements[0];
    expect(evaluate([entry], entry.block.timestampUnix).failures).toEqual([]);
  });

  it.each([undefined, null, "not-a-clock", NaN, Infinity, -1, 1.5])(
    "rejects malformed block clocks (%s) before choosing the newest row",
    (timestampUnix) => {
      const entry = measurement("bd-basedollar");
      const result = evaluate([
        entry,
        { ...entry, block: { ...entry.block, timestampUnix } },
      ]);
      expect(result.successes).toEqual([]);
      expect(result.failures).toEqual([expect.stringContaining("invalid registry")]);
    },
  );

  it.each([undefined, null, {}])("rejects absent or empty replay attestation (%j)", (replayVerification) => {
    const result = evaluate([{ ...measurement("bd-basedollar"), replayVerification }]);
    expect(result.successes).toEqual([]);
    expect(result.failures).toEqual([expect.stringContaining("replayVerification")]);
  });

  it.each([
    { number: -1 }, { number: 1.5 }, { number: Infinity }, { timestampIso: "invalid" },
  ])("rejects malformed block identity or ISO clocks (%j)", (overrides) => {
    const entry = measurement("bd-basedollar");
    expect(evaluate([{ ...entry, block: { ...entry.block, ...overrides } }]).failures).toEqual([
      expect.stringContaining("invalid registry"),
    ]);
  });

  it("rejects an omitted replay attestation", () => {
    const entry: Record<string, unknown> = measurement("bd-basedollar");
    delete entry.replayVerification;
    expect(evaluate([entry]).failures).toEqual([expect.stringContaining("replayVerification")]);
  });

  it.each([
    { blockers: ["missing branch"] },
    { journalSha256: "invalid" },
    { codePins: [] },
    { exactReplayPassed: false },
  ])("rejects incoherent complete measurement provenance (%j)", (overrides) => {
    const result = evaluate([{ ...measurement("bd-basedollar"), ...overrides }]);
    expect(result.successes).toEqual([]);
    expect(result.failures).toEqual([expect.stringContaining("invalid registry")]);
  });

  it.each([
    { nowSec: NOW_SEC - 1, reason: "future-dated" },
    { nowSec: NOW_SEC + 36 * 60 * 60 + 1, reason: "over the 36h refresh budget" },
  ])("keeps the independent wall-clock rejection: $reason", ({ nowSec, reason }) => {
    expect(evaluate([measurement("bd-basedollar")], nowSec).failures).toEqual([
      expect.stringContaining(reason),
    ]);
  });

  it("admits the unchanged inclusive 36h refresh boundary", () => {
    expect(evaluate([measurement("bd-basedollar")], NOW_SEC + 36 * 60 * 60).failures).toEqual([]);
  });
});

describe("shock coverage refresh workflow cadence", () => {
  const workflow = readFileSync(resolve(__dirname, "../../.github/workflows/shock-coverage-refresh.yml"), "utf8");
  it("acquires daily with a 36h pre-run missed-day guard, checks 36h post-measure freshness, and rejects stale rows", () => {
    for (const s of [
      '- cron: "41 3 * * *"',
      "workflow_dispatch:",
      "check-shock-coverage-freshness.ts --max-age-hours 36",
      "measure-cdp-shock-coverage.ts",
      "pre_run_stale=true",
      "pre_run_error=true",
    ]) {
      expect(workflow).toContain(s);
    }
    expect(workflow).not.toContain("11 9 * * *");
    expect(workflow).not.toContain("*/2");
    expect(evaluateShockCoverageFreshness({
      registry: { measurements: [measurement("bd-basedollar")] },
      maxAgeSec: 72 * 60 * 60, nowSec: NOW_SEC + 48 * 60 * 60, requiredAssetIds: ["bd-basedollar"],
    }).failures).toEqual([expect.stringContaining("over the 36h refresh budget")]);
    expect(evaluateShockCoverageFreshness({
      registry: { measurements: [measurement("bd-basedollar")] },
      maxAgeSec: 72 * 60 * 60, budgetSec: 48 * 60 * 60, nowSec: NOW_SEC + 47 * 60 * 60, requiredAssetIds: ["bd-basedollar"],
    }).failures).toEqual([]);
    expect(evaluateShockCoverageFreshness({
      registry: { measurements: [measurement("bd-basedollar")] },
      maxAgeSec: 72 * 60 * 60, budgetSec: 48 * 60 * 60, nowSec: NOW_SEC + 49 * 60 * 60, requiredAssetIds: ["bd-basedollar"],
    }).failures).toEqual([expect.stringContaining("over the 48h refresh budget")]);
  });
});

const roots = createTempRepoTracker("pharos-shock-replay");

async function captureFixture() {
  const root = roots.makeRoot();
  const bodyPath = resolve(root, "shared/data/safety-score-v9/mechanism-measurements/lusd-liquity/2026-10-01-shock-coverage.json");
  const body = Buffer.from(JSON.stringify(await makeShockReplayFixture()));
  const summary = buildMechanismCaptureSummary(body, bodyPath, root);
  mkdirSync(dirname(bodyPath), { recursive: true });
  writeFileSync(summaryPathForCapture(bodyPath), JSON.stringify(summary));
  const cacheDir = resolve(root, "agents/.cache/measurements");
  mkdirSync(cacheDir, { recursive: true });
  const cachePath = resolve(cacheDir, `${summary.sha256}.json`);
  return { root, bodyPath, body, summary, cachePath };
}

describe("shock coverage summary-backed replay", () => {
  afterEach(() => { roots.cleanup(); vi.restoreAllMocks(); });

  it("byte-replays a raw-absent journal from hash-verified cache through the CLI", async () => {
    const fixture = await captureFixture();
    writeFileSync(fixture.cachePath, fixture.body);
    const stdout = execFileSync(process.execPath, [
      "--import", import.meta.resolve("tsx"),
      resolve("scripts/maintenance/measure-cdp-shock-coverage.ts"), "--replay", fixture.bodyPath,
    ], { cwd: fixture.root, env: { ...process.env, TSX_TSCONFIG_PATH: resolve("tsconfig.json") }, encoding: "utf8" });
    expect(stdout).toContain("byte-identical offline replay passed");
  });

  it("resolves pinned bodies while retaining exact replay and code-pin validation", async () => {
    const fixture = await captureFixture();
    const get = vi.fn(async (key: string) => key.startsWith("pinned/") ? gzipSync(fixture.body) : null);
    await expect(replayEvidence(fixture.bodyPath, { rootDir: fixture.root, r2Client: remote(get) })).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledWith(fixture.summary.r2Key.replace(/^captures\//, "pinned/"));
  });

  it("rejects missing, expired and corrupt bodies without treating summaries as replay", async () => {
    const fixture = await captureFixture();
    await expect(replayEvidence(resolve(fixture.root, "missing.json"), { rootDir: fixture.root })).rejects.toThrow("Missing shock coverage capture or summary");
    await expect(replayEvidence(fixture.bodyPath, { rootDir: fixture.root, r2Client: remote(async () => null) })).rejects.toThrow("expired: non-replayable");
    await expect(replayEvidence(fixture.bodyPath, { rootDir: fixture.root, r2Client: remote(async () => gzipSync(Buffer.from("corrupt"))) })).rejects.toThrow("integrity mismatch");
    writeFileSync(fixture.cachePath, "corrupt");
    await expect(replayEvidence(fixture.bodyPath, { rootDir: fixture.root })).rejects.toThrow("integrity mismatch");
  });

  it("uploads with ifNoneMatch, writes new shock summaries compactly with a PR diff table, and leaves existing summaries untouched", async () => {
    const f = await captureFixture();
    // Pre-existing historical pretty-printed summary for an earlier block.
    const prevSummaryPath = resolve(dirname(f.bodyPath), "2026-09-30-shock-coverage.summary.json");
    const prevSummaryObj = structuredClone(f.summary);
    prevSummaryObj.date = "2026-09-30-shock-coverage";
    prevSummaryObj.sha256 = "0".repeat(64);
    (prevSummaryObj.summary.block as Record<string, unknown>).number = 19_999_000;
    (prevSummaryObj.summary.block as Record<string, unknown>).timestampUnix =
      ((prevSummaryObj.summary.block as Record<string, unknown>).timestampUnix as number) - 86_400;
    (prevSummaryObj.summary.block as Record<string, unknown>).timestampIso = "2026-09-30T00:00:00.000Z";
    const prevPretty = `${JSON.stringify(prevSummaryObj, null, 2)}\n`;
    writeFileSync(prevSummaryPath, prevPretty);

    // Remove the fixture summary so uploadMechanismMeasurements writes it fresh as a new compact summary.
    const newSummaryPath = summaryPathForCapture(f.bodyPath);
    const freshBody = f.body;
    writeFileSync(f.bodyPath, freshBody);
    // Delete pre-seeded summary so upload creates it anew.
    const fs = await import("node:fs");
    fs.rmSync(newSummaryPath);

    const s = new Map<string, Buffer>(), c = {
      put: vi.fn(async (k: string, d: Uint8Array, o?: { ifNoneMatch?: string }) => {
        expect(o?.ifNoneMatch).toBe("*"); if (s.has(k)) throw new R2ObjectExistsError(k); s.set(k, Buffer.from(d));
      }), get: vi.fn(async (k: string) => s.get(k) ?? null), head: vi.fn(async () => null),
    };
    const diffOutPath = resolve(f.root, "agents/shock-diff.md");
    const uploaded = await uploadMechanismMeasurements(f.root, true, c, { diffOutPath });
    expect(uploaded).toMatchObject({ uploaded: 1, pinned: 1 });
    // New shock summary is compact single-line JSON; prior historical pretty summary is byte-identical.
    const writtenNew = readFileSync(newSummaryPath, "utf8");
    expect(writtenNew).toBe(serializeMechanismCaptureSummary(f.summary));
    expect(writtenNew.trimEnd().split("\n")).toHaveLength(1);
    expect(readFileSync(prevSummaryPath, "utf8")).toBe(prevPretty);
    // PR diff table compares old vs new block and is also written to --diff-out.
    expect(uploaded.diffMarkdown).toContain("| Asset | Previous block | New block | Coverage (50%) | Delta |");
    expect(uploaded.diffMarkdown).toContain("| lusd-liquity | #19999000 (2026-09-30) |");
    expect(readFileSync(diffOutPath, "utf8")).toBe(uploaded.diffMarkdown);

    // writeCaptureSummary from measure-cdp-shock-coverage also writes compactly and resolves the prior summary.
    fs.rmSync(newSummaryPath);
    writeFileSync(f.bodyPath, freshBody);
    const projected = writeCaptureSummary(f.bodyPath, f.root);
    expect(readFileSync(newSummaryPath, "utf8")).toBe(serializeMechanismCaptureSummary(f.summary));
    expect(projected.previous?.date).toBe("2026-09-30-shock-coverage");
    expect(formatShockSummaryDiffTable([{ previous: projected.previous, next: projected.summary }])).toBe(uploaded.diffMarkdown);

    // Existing summary with same raw SHA-256 but wrong r2Key or stale facts must fail closed before upload or body deletion.
    writeFileSync(f.bodyPath, f.body);
    const corruptedSummary = structuredClone(f.summary);
    corruptedSummary.r2Key = "captures/wrong-asset/2026-10-01.json.gz";
    writeFileSync(newSummaryPath, `${JSON.stringify(corruptedSummary, null, 2)}\n`);
    await expect(uploadMechanismMeasurements(f.root, true, c)).rejects.toThrow(/disagrees with capture metadata or projected facts/);
    expect(readFileSync(f.bodyPath)).toEqual(f.body);

    // Equivalent historical pretty-printed summary passes comparison without rewriting formatting on disk.
    const prettyExisting = `${JSON.stringify(f.summary, null, 2)}\n`;
    writeFileSync(newSummaryPath, prettyExisting);
    await expect(uploadMechanismMeasurements(f.root, false, c)).resolves.toMatchObject({ uploaded: 1 });
    expect(readFileSync(newSummaryPath, "utf8")).toBe(prettyExisting);

    // Re-uploading when the existing summary already matches leaves its bytes untouched, and fails closed on R2 mismatch.
    writeFileSync(f.bodyPath, f.body); s.set(f.summary.r2Key, gzipSync(Buffer.from("x")));
    await expect(uploadMechanismMeasurements(f.root, true, c)).rejects.toThrow(/integrity mismatch/);
    expect(readFileSync(f.bodyPath)).toEqual(f.body);
  });
});

const ADDRESS = "0x0000000000000000000000000000000000000001";
const SPEC = { name: "supply", to: ADDRESS, selector: "0x18160ddd", signature: "totalSupply()" };
const HASH = `0x${"a".repeat(64)}`;
describe("measurement journals cannot manufacture state pins", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(["https://rpc.hyperliquid.xyz/evm", "https://rpc.hypurrscan.io"])("rejects latest-only %s despite a correct header", async url => {
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => Response.json({ jsonrpc: "2.0", id: 1, result:
      JSON.parse(String(init?.body)).method === "eth_getBlockByNumber"
        ? { number: "0x64", hash: HASH, timestamp: "0x64" } : "0xdead" }));
    vi.stubGlobal("fetch", fetcher);
    expect((await pinBlock(url)).number).toBe(100);
    expect(() => new JournaledShockCaller(url, { blockHash: HASH, requireCanonical: true })).toThrow("historical-state-unsupported");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("rejects mismatched fallback block in pinBlock", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, i?: RequestInit) => {
      const { method, params } = JSON.parse(String(i?.body)) as { method: string; params: unknown[] };
      return Response.json({ jsonrpc: "2.0", id: 1, result: method === "eth_blockNumber" ? "0x64" : params[0] === "finalized" ? null : { number: "0x64", hash: HASH, timestamp: "0x64" } });
    }));
    await expect(pinBlock("https://ethereum.example")).rejects.toThrow("labelled as block 100");
  });
  it.each(["https://api.trongrid.io/jsonrpc", "https://tron-mainnet.g.alchemy.com/v2/test"])("rejects the historical journal on %s", async url => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(() => new JournaledShockCaller(url, { blockHash: HASH, requireCanonical: true })).toThrow("historical-state-unsupported");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("retains a real non-TRON hash selector in the shock journal", async () => {
    const word = `0x${"0".repeat(63)}1`;
    const fetcher = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json([{ id: 1, result: word }]));
    const caller = new JournaledShockCaller("https://ethereum.example", { blockHash: HASH, requireCanonical: true }, fetcher);
    expect(await caller.call(SPEC)).toBe(word);
    const sent = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as Array<{ params: unknown[] }>;
    expect(sent[0]?.params[1]).toEqual({ blockHash: HASH, requireCanonical: true });
    expect(caller.calls).toHaveLength(1);
  });
});

describe("shock journal RPC batching", () => {
  it("applies provider limits only to exact hosts and subdomains", () => {
    for (const [u, n] of [
      ["https://base.drpc.org", 3], ["https://drpc.org/rpc", 3],
      ["https://eth.blockscout.com/api", 5], ["https://blockscout.com", 5],
      ["https://example.com/rpc/drpc.org", 50], ["https://example.com/?provider=blockscout.com", 50],
      ["https://drpc.org.example.com", 50], ["https://notblockscout.com", 50],
    ] as const) expect(getShockRpcMaxBatchSize(u)).toBe(n);
  });
});
