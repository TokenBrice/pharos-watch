import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { V1005ExecutionCertificatesSchema } from "@shared/types/safety-score-v9-control-scope";
import {
  SafetyScoreV9MechanismReviewOverlayFileSchema, uncoveredCollateralizationRatios, type SafetyScoreV9MechanismReviewOverlay,
} from "@shared/types/safety-score-v9-mechanism-overlays";
import { isMechanismOverlayCurrent } from "@shared/lib/safety-score-v9/evidence";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { buildRegistries, V9_ROOT } from "../build-data/build-safety-score-v9-sharded-registries";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { driftedArtifactPaths } from "../lib/generated-artifacts";
import { decodeD1Rows } from "../lib/remote-d1";
import { reportViolations, sourceViolation } from "../lib/report-violations.mts";

const USAGE = `Usage: node --import tsx scripts/ci/check-safety-score-v9-data.ts [--live-ratios <wrangler-d1.json>] [--json]

--live-ratios also checks live reserve ratios: a Wrangler JSON result with stablecoin_id, ratio and ratio_type columns.
Exit codes: 0 clean, 1 failed or unreadable input, 3 only ratios to review (with --live-ratios).`;

const LIVE_FINDINGS_EXIT_CODE = 3;
// SQLite reads a JSON true as 1, so the stored JSON type has to say that the ratio is a number.
const LiveRatioRowsSchema = z.array(z.object({
  stablecoin_id: z.string().refine(isCanonicalStablecoinId), ratio: z.number(), ratio_type: z.enum(["integer", "real"]),
})).min(1);

/** Only current reviews explain a live ratio. Backing keeps an expired haircut, but the sweep lists it for renewal. */
export function overlaysInForce(overlays: readonly SafetyScoreV9MechanismReviewOverlay[], clockSec: number) {
  return overlays.filter((overlay) => isMechanismOverlayCurrent(overlay, clockSec)).map((overlay) => {
    const measuredAt = overlay.collateralizationMeasurement?.measuredAt;
    return measuredAt === undefined || isMechanismOverlayCurrent({ reviewedAt: measuredAt }, clockSec)
      ? overlay : { ...overlay, collateralizationMeasurement: undefined };
  });
}

/** Every coin whose ratio is below 1 with neither a haircut that covers it nor a recorded reason. */
function uncoveredRatioMessages(root: string, liveRatiosPath: string | undefined): string[] {
  const overlays = SafetyScoreV9MechanismReviewOverlayFileSchema.parse(
    JSON.parse(readFileSync(join(root, "mechanism-review-overlays-v1.json"), "utf8")),
  ).overlays;
  let uncovered = uncoveredCollateralizationRatios(overlays);
  if (liveRatiosPath !== undefined) {
    const rows = LiveRatioRowsSchema.safeParse(decodeD1Rows(readFileSync(liveRatiosPath, "utf8")));
    if (!rows.success) throw new Error(`live-ratios-unavailable: ${rows.error.issues[0]!.path.join(".")} ${rows.error.issues[0]!.message}`);
    uncovered = uncoveredCollateralizationRatios(
      overlaysInForce(overlays, Math.floor(Date.now() / 1_000)), new Map(rows.data.map((row) => [row.stablecoin_id, row.ratio])));
  }
  return uncovered.map((row) =>
    `${row.assetId}: ${row.source} ratio ${row.ratio} needs a collateralizationMeasurement at or below it, or a ratioBelowOneReason that covers it (haircut today: ${row.haircutRatio ?? "none"})`);
}

export function checkSafetyScoreData(root = V9_ROOT): number {
  const artifacts = buildRegistries(root);
  const stale = driftedArtifactPaths(artifacts);
  if (stale.length) throw new Error(`Rebuild stale Safety Score registries: ${stale.join(", ")}`);

  // sourceLocation is authored on execution certificates, outside the three
  // registries. Read those directly so this check needs no generated catalog.
  const mint = join(root, "../stablecoins/domains/mint-authority");
  for (const file of readdirSync(mint).filter((file) => file.endsWith(".json"))) {
    const book = JSON.parse(readFileSync(join(mint, file), "utf8")).mintAuthority?.executionCertificates;
    if (book === undefined) continue;
    const result = V1005ExecutionCertificatesSchema.safeParse(book);
    if (!result.success) throw new Error(`${file}: ${result.error.message}`);
  }
  return artifacts.reduce((sum, item) => sum + item.shards, 0);
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" }, "live-ratios": { type: "string" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const guard = "safety-score-v9-data";
  const violations = [];
  const liveRatios = typeof values["live-ratios"] === "string" ? values["live-ratios"] : undefined;
  let findingsExitCode = 1;
  let summary;
  try {
    summary = `Safety Score data OK (${checkSafetyScoreData()} shards)`;
    violations.push(...uncoveredRatioMessages(V9_ROOT, liveRatios)
      .map((message) => sourceViolation(guard, message, V9_ROOT)));
    if (liveRatios !== undefined) findingsExitCode = LIVE_FINDINGS_EXIT_CODE;
  } catch (error) {
    violations.push(sourceViolation(guard, error instanceof Error ? error.message : String(error), V9_ROOT));
  }
  process.exitCode = reportViolations({ guard, violations, summary, json: values.json === true }) && findingsExitCode;
}, { label: "check:safety-score-v9-data", usage: USAGE });
