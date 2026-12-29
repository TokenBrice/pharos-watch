import { readMintAuthoritySidecar } from "../lib/stablecoin-catalog-sources";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GOLDEN_SCENARIOS, PAIRWISE_CONSTRAINTS } from "@shared/data/safety-score-v9/golden-scenarios-v1";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9-research";
import { scoreV9GoldenScenario } from "@shared/lib/safety-score-v9/scenario-evaluator";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { isRecord } from "@shared/lib/type-guards";
import { parseIsoDateOrUtcInstantSec } from "@shared/types/date-primitives";
import { V1005ExecutionCertificatesSchema } from "@shared/types/safety-score-v9-control-scope";
import {
  SafetyScoreV9MechanismReviewOverlayFileSchema,
  uncoveredCollateralizationRatios,
  type SafetyScoreV9MechanismReviewOverlay,
} from "@shared/types/safety-score-v9-mechanism-overlays";
import { buildRegistries, compileRegistry, loadShards, V9_ROOT } from "../build-data/build-safety-score-v9-sharded-registries";
import { buildIncidentRuntime, renderIncidentRuntime } from "../lib/safety-score-v9-incident-runtime";
import {
  DEFAULT_CDP_DRIFT_RELATIVE_THRESHOLD,
  DEFAULT_CDP_STALE_AGE_DAYS,
  detectCdpCollateralizationDrift,
  type CdpCollateralizationDriftOptions,
} from "../lib/cdp-collateralization-drift";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { driftedArtifactPaths } from "../lib/generated-artifacts";
import { reportViolations, sourceViolation } from "../lib/report-violations.mts";
import {
  evaluateMintAssuranceBaseline,
  findMintAssuranceContradictions,
  MINT_ASSURANCE_CONTRADICTION_BASELINE,
  MINT_ASSURANCE_REVIEWED_EXCEPTIONS,
  readMintAssuranceCoinRecords,
} from "../lib/safety-score-v9-mint-assurance-guard";

const USAGE =
  "Usage: node --import tsx scripts/ci/check-safety-score-v9-data.ts [--json] " +
  "[--live-ratios <ratio-map.json>] [--cdp-drift-threshold <ratio>] [--cdp-stale-days <days>] [--as-of <iso>]";

export const readMechanismOverlays = (root = V9_ROOT) => SafetyScoreV9MechanismReviewOverlayFileSchema.parse(
  JSON.parse(readFileSync(join(root, "mechanism-review-overlays-v1.json"), "utf8")),
).overlays;

/** Every coin whose ratio is below 1 with neither a haircut that covers it nor a recorded reason. */
export function uncoveredRatioMessages(overlays: readonly SafetyScoreV9MechanismReviewOverlay[], liveRatioById?: ReadonlyMap<string, number>): string[] {
  return uncoveredCollateralizationRatios(overlays, liveRatioById).map((row) =>
    `${row.assetId}: ${row.source} ratio ${row.ratio} needs a collateralizationMeasurement at or below it, or a ratioBelowOneReason that covers it (haircut today: ${row.haircutRatio ?? "none"})`);
}

/** CDP overlays whose live ratio diverges from the curated overlay, is unrecorded, or is stale. */
export function cdpDriftMessages(
  overlays: readonly SafetyScoreV9MechanismReviewOverlay[],
  liveRatioById?: ReadonlyMap<string, number>,
  opts?: CdpCollateralizationDriftOptions,
): string[] {
  return detectCdpCollateralizationDrift(overlays, liveRatioById, opts).map((row) => {
    const parts: string[] = [];
    if (row.reasons.includes("ratio-divergence") && row.recordedRatio !== null && row.liveRatio !== null) {
      const pct = row.relativeDivergence === Infinity ? "inf" : `${(row.relativeDivergence! * 100).toFixed(1)}%`;
      parts.push(`live ${row.liveRatio.toFixed(4)} vs overlay ${row.recordedRatio} (${pct} divergence)`);
    }
    if (row.reasons.includes("unrecorded-live-ratio") && row.liveRatio !== null) {
      parts.push(`live ratio ${row.liveRatio.toFixed(4)} while overlay metric is unrecorded`);
    }
    if (row.reasons.includes("stale-measurement") && row.ageDays !== null) {
      const dateLabel = row.dateSource === "measured" ? "measuredAt" : "reviewedAt";
      parts.push(`overlay ${dateLabel} ${row.measuredAt} is ${row.ageDays}d old`);
    }
    return `${row.assetId}: CDP collateralization drift (${row.reasons.join(", ")}): ${parts.join("; ")}`;
  });
}

/**
 * Parses a plain `{ "<assetId>": <ratio> }` JSON map into a validated ratio map.
 * D1 `reserve_composition` admission stays owned by `worker/scripts/check-live-reserve-ratios.ts`.
 */
export function readLiveRatiosFile(filePath: string): Map<string, number> {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error("live-ratios-invalid: expected a plain { [assetId]: number } JSON map");
  }
  const out = new Map<string, number>();
  for (const [id, ratio] of Object.entries(parsed)) {
    if (!isCanonicalStablecoinId(id) || typeof ratio !== "number" || !Number.isFinite(ratio)) {
      throw new Error(`live-ratios-invalid: ${id} has no finite collateralizationRatio`);
    }
    out.set(id, ratio);
  }
  return out;
}

/** Cross-domain mint reconciliation/supervision vs reserve assurance ratchet violations. */
export function mintAssuranceViolationMessages(
  root = V9_ROOT,
  overlays: readonly SafetyScoreV9MechanismReviewOverlay[] = readMechanismOverlays(),
): string[] {
  const records = readMintAssuranceCoinRecords(root);
  const overlayById = new Map(overlays.map((overlay) => [overlay.assetId, overlay]));
  return evaluateMintAssuranceBaseline(findMintAssuranceContradictions(records, overlayById));
}

export function checkSafetyScoreData(root = V9_ROOT) {
  const artifacts = buildRegistries(root);
  const incidentShards = loadShards("incident-reviews", root);
  const compiledIncidents = compileRegistry("incident-reviews", incidentShards);
  const incidentRuntimeArtifact = {
    path: join(root, "incident-runtime-v1.generated.json"),
    contents: renderIncidentRuntime(buildIncidentRuntime(compiledIncidents)),
  };
  const stale = driftedArtifactPaths([...artifacts, incidentRuntimeArtifact]);
  if (stale.length) throw new Error(`Rebuild stale Safety Score registries: ${stale.join(", ")}`);

  // Keep the offline research corpus replayable without enforcing historical grades or gaps.
  if (!GOLDEN_SCENARIOS.length) throw new Error("Empty golden scenario corpus");
  const scenarioIds = new Set<string>();
  for (const scenario of GOLDEN_SCENARIOS) {
    const { scenarioId } = scoreV9GoldenScenario(scenario, V9_CANDIDATE_POLICY_V1);
    if (!scenarioId || scenarioIds.has(scenarioId)) throw new Error(`Invalid or duplicate golden scenario: ${scenarioId}`);
    scenarioIds.add(scenarioId);
  }
  for (const { higherId, lowerId } of PAIRWISE_CONSTRAINTS) {
    if (!scenarioIds.has(higherId) || !scenarioIds.has(lowerId)) {
      throw new Error(`Unknown golden scenario in pair: ${higherId}, ${lowerId}`);
    }
  }

  // sourceLocation is authored on execution certificates, outside the three
  // registries. Read those directly so this check needs no generated catalog.
  const mint = join(root, "../stablecoins/domains/mint-authority");
  for (const file of readdirSync(mint).filter((file) => file.endsWith(".json"))) {
    const book = readMintAuthoritySidecar(join(mint, file)).mintAuthority?.executionCertificates;
    if (book === undefined) continue;
    const result = V1005ExecutionCertificatesSchema.safeParse(book);
    if (!result.success) throw new Error(`${file}: ${result.error.message}`);
  }
  // compileRegistry already validated these bytes.
  const compiled = artifacts.find((artifact) => artifact.path === join(root, "mechanism-review-overlays-v1.json"));
  if (!compiled) throw new Error("Missing compiled mechanism review overlays");
  const overlays: SafetyScoreV9MechanismReviewOverlay[] = JSON.parse(compiled.contents).overlays;
  return { overlays, shards: incidentShards.size + artifacts.reduce((sum, item) => sum + item.shards, 0) };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      json: { type: "boolean" },
      "live-ratios": { type: "string" },
      "cdp-drift-threshold": { type: "string" },
      "cdp-stale-days": { type: "string" },
      "as-of": { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;

  const relativeThreshold = values["cdp-drift-threshold"] === undefined
    ? DEFAULT_CDP_DRIFT_RELATIVE_THRESHOLD
    : Number(values["cdp-drift-threshold"]);
  if (!Number.isFinite(relativeThreshold) || relativeThreshold < 0) {
    throw new CliUsageError("--cdp-drift-threshold must be a finite non-negative number");
  }
  const staleAgeDays = values["cdp-stale-days"] === undefined
    ? DEFAULT_CDP_STALE_AGE_DAYS
    : Number(values["cdp-stale-days"]);
  if (!Number.isInteger(staleAgeDays) || staleAgeDays <= 0) {
    throw new CliUsageError("--cdp-stale-days must be a positive integer");
  }
  let asOfSec: number | undefined;
  if (typeof values["as-of"] === "string") {
    asOfSec = parseIsoDateOrUtcInstantSec(values["as-of"]);
    if (!Number.isFinite(asOfSec)) {
      throw new CliUsageError("--as-of must be a valid YYYY-MM-DD date or UTC ISO instant");
    }
  }

  const guard = "safety-score-v9-data";
  const violations = [];
  let summary;
  try {
    const { shards, overlays } = checkSafetyScoreData(V9_ROOT);
    const records = readMintAssuranceCoinRecords(V9_ROOT);
    const activeIds = new Set(records.filter((record) => (record.status ?? "active") === "active").map((record) => record.id));
    const overlayById = new Map(overlays.map((overlay) => [overlay.assetId, overlay]));
    const liveRatios = typeof values["live-ratios"] === "string" ? readLiveRatiosFile(values["live-ratios"]) : undefined;

    violations.push(
      ...uncoveredRatioMessages(overlays, liveRatios).map((message) => sourceViolation(guard, message, V9_ROOT)),
      ...evaluateMintAssuranceBaseline(findMintAssuranceContradictions(records, overlayById))
        .map((message) => sourceViolation(guard, message, V9_ROOT)),
    );
    if (liveRatios !== undefined || asOfSec !== undefined) {
      violations.push(
        ...cdpDriftMessages(overlays, liveRatios, {
          relativeThreshold,
          staleAgeDays,
          nowSec: asOfSec,
          activeAssetIds: activeIds,
        }).map((message) => sourceViolation(guard, message, V9_ROOT)),
      );
    }
    const activeMeasuredCdpCount = overlays.filter(
      (overlay) => overlay.archetype === "cdp" && activeIds.has(overlay.assetId) && overlay.metrics.collateralizationRatio != null,
    ).length;
    const baselinedCount = Object.keys(MINT_ASSURANCE_CONTRADICTION_BASELINE).length;
    const exceptionCount = Object.keys(MINT_ASSURANCE_REVIEWED_EXCEPTIONS).length;
    summary = `Safety Score data OK (${shards} shards; ${activeMeasuredCdpCount} active measured CDP overlays; ${baselinedCount} baselined mint-assurance pending #945; ${exceptionCount} reviewed exceptions)`;
  } catch (error) {
    violations.push(sourceViolation(guard, error instanceof Error ? error.message : String(error), V9_ROOT));
  }
  process.exitCode = reportViolations({ guard, violations, summary, json: values.json === true });
}, { label: "check:safety-score-v9-data", usage: USAGE });
