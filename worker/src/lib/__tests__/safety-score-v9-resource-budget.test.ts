import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assessSafetyScoreV9ResourceBudget } from "../safety-score-v9/resource-budget";
import { buildResourcePressure } from "../cron-resource-pressure";
import { REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES } from "../report-cards-fixed-input-cache-codec";
import { createResourceProbeEnv } from "./safety-score-v9-resource-env.test-support";
import {
  buildSafetyScoreV9ContagionProbe, CONTAGION_HEAP_LIMIT_MIB, CONTAGION_WALL_BUDGET_MS, EXPECTED_CONTAGION_INPUTS,
  FROZEN_V9_BASE, killActiveResourceChildren, prepareV9QueueLane, runV9ContagionMatrixProbe, runV9FrozenCaptureProbe, runV9QueueParityCohort,
} from "./safety-score-v9-resource-budget.test-support";
import { hasV9ContagionInput } from "../../../scripts/lib/v9-resource-policy";
import { measurePublicationByteBudget, PublicationByteMetricsSchema, RESOURCE_PUBLICATION_CARD_UNIT_MAX_BYTES, RESOURCE_PUBLICATION_STREAMED_TOTAL_REGRESSION_MAX_BYTES } from "@shared/lib/safety-score-v9-resource-bytes";
import { SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES } from "@shared/lib/safety-score-v9-publication-limits";

describe("Safety Score V9 incremental publication byte budgets", () => {
  it("counts canonical UTF-8 card units and allows streamed cohorts above the former aggregate guard", () => {
    const cards = [{ id: "unit-a", text: "é漢🙂\ud800" }, { id: "unit-b", text: "x" }];
    const metrics = measurePublicationByteBudget({ cards }, 8_158_138);
    expect(metrics).toEqual({ unit: "card", units: 2, largestUnitBytes: Buffer.byteLength(JSON.stringify(cards[0])),
      unitLimitBytes: RESOURCE_PUBLICATION_CARD_UNIT_MAX_BYTES, streamedTotalBytes: 8_158_138,
      streamedTotalRegressionLimitBytes: RESOURCE_PUBLICATION_STREAMED_TOTAL_REGRESSION_MAX_BYTES,
      streamedTotalLimitBytes: SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES });
  });

  it("enforces calibrated per-unit and aggregate regression bounds below the hard cap", () => {
    const uMax = RESOURCE_PUBLICATION_CARD_UNIT_MAX_BYTES;
    const rMax = RESOURCE_PUBLICATION_STREAMED_TOTAL_REGRESSION_MAX_BYTES;
    const hMax = SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES;
    const card = { id: "unit", text: "x".repeat(uMax - Buffer.byteLength(JSON.stringify({ id: "unit", text: "" }))) };
    const metrics = measurePublicationByteBudget({ cards: [card] }, rMax);
    expect([metrics.largestUnitBytes, rMax, uMax, rMax < hMax]).toEqual([uMax, 8_250_000, 106_404, true]);
    const oversized = { ...card, text: `${card.text}x` };
    expect(() => measurePublicationByteBudget({ cards: [oversized] }, rMax)).toThrow("synthetic-publication-card-unit-byte-budget:unit");
    expect(() => measurePublicationByteBudget({ cards: [{ id: "unit" }] }, hMax + 1)).toThrow();
    expect(() => measurePublicationByteBudget({ cards: [{ id: "unit" }] }, rMax + 1)).toThrow();
    for (const change of [{ largestUnitBytes: uMax + 1 }, { unitLimitBytes: uMax + 1 }, { streamedTotalLimitBytes: hMax + 1 }, { streamedTotalRegressionLimitBytes: rMax + 1 }, { streamedTotalBytes: 0 }, { units: 0 }]) {
      expect(() => PublicationByteMetricsSchema.parse({ ...metrics, ...change })).toThrow();
    }
  });
});

describe("Safety Score V9 compile admission", () => {
  it.each([[640, 397, true], [641, 397, false], [640, 398, false], [640, 398, false, "off"], [640, 450, true, "on"], [640, 451, false, "on"], [641, 450, false, "on"]] as const)(
    "admits catalog %i and active %i (queue %s) without slicing", (catalogAssets, activeAssets, admitted, queueMode?: "on" | "off") => {
      expect(assessSafetyScoreV9ResourceBudget({ catalogAssets, activeAssets, inputBytes: REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES, queueMode })).toEqual({
        admitted, reason: admitted ? null : "resource-budget-exceeded",
        resourcePressure: {
          phase: "compile-admission", observedAt: expect.any(Number), bodyCapBytes: null, cacheCapBytes: null, cacheEntryCapBytes: null,
          maxConcurrentDecodes: null, inputCapBytes: REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES, catalogMaxAssets: 640,
          intakeBytes: null, cacheBytes: null, rejectedBodies: null, inputBytes: REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES,
          catalogAssets, intakeBasis: "unavailable", cacheBasis: "unavailable", platformOutcome: null, platformOutcomeSource: null,
          heapUsedBytes: null, heapUnavailableReason: "workers-runtime-no-heap-api",
          guard: admitted ? "approaching-resource-budget" : "resource-budget-exceeded",
        },
      });
    });

  it("uses the codec expanded-byte ceiling and preserves unknown measurement", () => {
    expect(assessSafetyScoreV9ResourceBudget({ catalogAssets: 640, activeAssets: 397, inputBytes: REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES + 1 })).toMatchObject({ admitted: false, reason: "resource-budget-exceeded" });
    expect(assessSafetyScoreV9ResourceBudget({ catalogAssets: 640, activeAssets: 397, inputBytes: null })).toMatchObject({ admitted: true, resourcePressure: { inputBytes: null } });
  });

  it.each([[null, true, "within-policy"], [5_999_999, true, "within-policy"], [6_000_000, true, "approaching-resource-budget"], [8_000_000, true, "approaching-resource-budget"], [8_000_001, false, "resource-budget-exceeded"]] as const)(
    "reports input headroom at %s bytes without weakening admission", (inputBytes, admitted, guard) => {
      expect(assessSafetyScoreV9ResourceBudget({ catalogAssets: 640, activeAssets: 397, inputBytes })).toMatchObject({ admitted, reason: admitted ? null : "resource-budget-exceeded", resourcePressure: { inputBytes, guard } });
    });

  it("keeps unmeasured producer fields null and assembles intake evidence", () => {
    expect(buildResourcePressure()).toMatchObject({ phase: "not-measured", guard: "not-measured", intakeBytes: null, inputBytes: null, catalogAssets: null, inputCapBytes: null, catalogMaxAssets: null, intakeBasis: "unavailable", heapUsedBytes: null, heapUnavailableReason: "workers-runtime-no-heap-api" });
    expect(buildResourcePressure({ phase: "supply-attribution-capture", bodyCapBytes: 1024 * 1024, intakeBytes: 192, rejectedBodies: 1, guard: "within-policy" })).toMatchObject({
      phase: "supply-attribution-capture", bodyCapBytes: 1024 * 1024, intakeBytes: 192, rejectedBodies: 1, intakeBasis: "actual-stream", guard: "resource-budget-exceeded",
      inputCapBytes: null, catalogMaxAssets: null, platformOutcome: null, platformOutcomeSource: null,
    });
  });

  it.each([{}, { contagion: true }, { capturePath: "/explicit/capture.json" }])("isolates probe children from poisoned ambient instrumentation: %j", (protocol) => {
    const launch = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, ["-p", "JSON.stringify(process.env)"], { env, encoding: "utf8" });
    const expected = {
      ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }), ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
      LANG: "C", LANGUAGE: "en", LC_ALL: "C",
      ...("contagion" in protocol ? { CONTAGION_MATRIX: "1" } : {}), ...("capturePath" in protocol ? { SAFETY_SCORE_V9_RESOURCE_CAPTURE: protocol.capturePath } : {}),
    };
    const env = createResourceProbeEnv({ ...expected,
      ...Object.fromEntries(["LC_lowercase", "NODE_V8_COVERAGE", "VITEST", "VITEST_WORKER_ID", "COVERAGE", "CONTAGION_MATRIX", "SAFETY_SCORE_V9_RESOURCE_CAPTURE", "PHAROS_V9_RESOURCE_LANE"].map((k) => [k, "poison"])),
      NODE_OPTIONS: "--require=/poison/preload.cjs" }, protocol);
    expect(env).toEqual(expected);
    const baseline = launch({});
    expect(baseline.status, baseline.stderr).toBe(0);
    const osEnv = JSON.parse(baseline.stdout);
    expect(Object.keys(osEnv)).toEqual(process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : []);
    const child = launch(env);
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ ...expected, ...osEnv });
  });
});

const ROOT = resolve(import.meta.dirname, "../../../..");
let temporaryDirectory = "";
let bundledProbe = "";
let bundledInputs: string[] = [];
let queueLane: Awaited<ReturnType<typeof prepareV9QueueLane>> | undefined;
const RESOURCE_PART = process.env.PHAROS_V9_RESOURCE_PART ?? "all";
const SKIP_CONTAGION = RESOURCE_PART === "queue" || process.env.PHAROS_V9_RESOURCE_SKIP_CONTAGION === "1";
const QUEUE_DESCRIBE_TIMEOUT_MS = process.env.PHAROS_V9_RESOURCE_EXTENDED === "0" ? 330_000 : 420_000;

describe.skipIf(process.env.PHAROS_V9_RESOURCE_LANE !== "1")("Safety Score V9 contagion and historical capture resource budgets", {
  timeout: 150_000,
}, () => {
  beforeAll(async () => {
    if (!["all", "guard", "queue"].includes(RESOURCE_PART)) throw new Error(`invalid PHAROS_V9_RESOURCE_PART: ${RESOURCE_PART}`);
    temporaryDirectory = mkdtempSync(join(tmpdir(), "pharos-v9-resource-"));
    if (!SKIP_CONTAGION) ({ outfile: bundledProbe, inputs: bundledInputs } = buildSafetyScoreV9ContagionProbe(ROOT, temporaryDirectory));
    if (RESOURCE_PART !== "guard") queueLane = await prepareV9QueueLane(ROOT, temporaryDirectory, QUEUE_DESCRIBE_TIMEOUT_MS);
  }, 60_000);

  afterAll(async () => {
    queueLane?.gate.dispose();
    await killActiveResourceChildren();
    await queueLane?.gate.drain();
    if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it.skipIf(SKIP_CONTAGION)("selects the contagion matrix for every input the nine-scenario probe bundles", () => {
    const inputs = bundledInputs.map((i) => relative(ROOT, i).replaceAll("\\", "/")).filter((i) => !i.startsWith("..") && !/(^|\/)node_modules\//.test(i));
    for (const expected of EXPECTED_CONTAGION_INPUTS) expect(inputs, expected).toContain(expected);
    expect(inputs.filter((input) => !hasV9ContagionInput([input]))).toEqual([]);
  });

  it.skipIf(SKIP_CONTAGION)("excludes broad schema barrels and sync-cron helpers from publication", () => {
    for (const path of [
      "shared/types/market.ts",
      "worker/src/cron/sync-stablecoins/supply-restore.ts",
      "worker/src/cron/sync-stablecoins/payload-normalize.ts",
      "worker/src/cron/sync-stablecoins/fx-loader.ts",
      "worker/src/cron/sync-stablecoins/price-metadata.ts",
    ]) {
      expect(bundledInputs.some((i) => i === path || i.endsWith(`/${path}`)), path).toBe(false);
    }
  });

  it.skipIf(SKIP_CONTAGION || !process.env.SAFETY_SCORE_V9_RESOURCE_CAPTURE)("keeps the frozen same-capture production envelope within both byte budgets", () => {
    const { status, stderr, output } = runV9FrozenCaptureProbe(ROOT, bundledProbe, process.env.SAFETY_SCORE_V9_RESOURCE_CAPTURE!);
    expect(status, stderr).toBe(0);
    expect(output!.baseInputGenerationId).toBe(FROZEN_V9_BASE.inputGenerationId);
    expect(() => PublicationByteMetricsSchema.parse(output!.publicationBytes)).not.toThrow();
  });

  it.skipIf(SKIP_CONTAGION)(`evaluates a bounded nine-scenario matrix within ${CONTAGION_HEAP_LIMIT_MIB} MiB of old-space`, async () => {
    const { status, stderr, output } = await runV9ContagionMatrixProbe(ROOT, bundledProbe, temporaryDirectory);
    expect(status, stderr).toBe(0);
    expect(output!.expected).toBeGreaterThan(300);
    expect(output!.counts).toHaveLength(9);
    for (const count of output!.counts) { expect(count.evaluated).toBe(output!.expected); expect(count.failed).toBe(0); }
    expect(output!.wallMs, `nine-scenario matrix wallMs=${output!.wallMs}`).toBeLessThan(CONTAGION_WALL_BUDGET_MS);
  });

  describe.skipIf(RESOURCE_PART === "guard")("Queue stage resource and canonical parity gates", { timeout: QUEUE_DESCRIBE_TIMEOUT_MS }, () => {
    const prQueueCohorts = [[343, "commit-expiry", "default"], [560, "none", "default"]] as const;
    const nightlyQueueCohorts = [[343, "eval", "default"], [450, "none", "640"], [343, "none", "default"]] as const;
    const queueCohorts = process.env.PHAROS_V9_RESOURCE_EXTENDED === "0"
      ? prQueueCohorts
      : [...prQueueCohorts, ...nightlyQueueCohorts];
    it.concurrent.each(queueCohorts)(
      "bounds Queue stage resources and matches canonical publication at %i assets (escalation=%s, catalog=%s)",
      async (count, escalation, catalog) => {
        const { queue, parity, queueSha, paritySha } = await runV9QueueParityCohort(queueLane!, count, escalation, catalog);
        expect(queue.status, queue.stderr).toBe(0);
        expect(parity.status, parity.stderr).toBe(0);
        expect([queueSha, paritySha]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/u), queueSha]);
      },
    );
  });
});
