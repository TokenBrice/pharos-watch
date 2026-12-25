import { readFileSync } from "node:fs";
import { isMechanismOverlayCurrent } from "@shared/lib/safety-score-v9/evidence";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isRecord } from "@shared/lib/type-guards";
import type { SafetyScoreV9MechanismReviewOverlay } from "@shared/types/safety-score-v9-mechanism-overlays";
import { cdpDriftMessages, readMechanismOverlays, uncoveredRatioMessages } from "../../scripts/ci/check-safety-score-v9-data";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../../scripts/lib/cli-args.mjs";
import { decodeD1Rows } from "../../scripts/lib/remote-d1";
import { parseReserveCompositionRow } from "../src/lib/live-reserves/store-row-decoding";
import type { ReserveCompositionRow } from "../src/lib/live-reserves/store-shared";
import { evaluateLiveReserveAdmission } from "../src/lib/live-reserves/store-snapshot-state";

const USAGE = `Usage: npx tsx worker/scripts/check-live-reserve-ratios.ts --rows <wrangler-d1.json>

Checks stored reserve ratios against the recorded haircuts and reasons. Reads a Wrangler JSON result with the
reserve_composition columns, last_success_at and last_success_attempt_id.
Exit codes: 0 clean, 1 failed or unreadable input, 2 usage error, 3 ratios to review.`;

type RatioRow = ReserveCompositionRow & { last_success_at: number | null; last_success_attempt_id: string | null };

/** These limit the credit for a ratio. They do not make it an old one, so a low ratio still needs its review. */
const WEAK_BUT_CURRENT = new Set(["non-independent", "degraded-snapshot", "insufficient-slices"]);

/** Only current reviews explain a live ratio. Backing keeps an expired haircut, but the sweep lists it for renewal. */
export function overlaysInForce(overlays: readonly SafetyScoreV9MechanismReviewOverlay[], clockSec: number) {
  return overlays.filter((overlay) => isMechanismOverlayCurrent(overlay, clockSec)).map((overlay) => {
    const measuredAt = overlay.collateralizationMeasurement?.measuredAt;
    return measuredAt === undefined || isMechanismOverlayCurrent({ reviewedAt: measuredAt }, clockSec)
      ? overlay : { ...overlay, collateralizationMeasurement: undefined };
  });
}

/** Applies the reserve reader's own admission rule: a retained snapshot does not show today's ratio. */
function readRatios(rows: readonly RatioRow[], now: number) {
  if (!rows.length) throw new Error("live-ratios-unavailable: no rows");
  const day = (sec: number | undefined) => sec === undefined ? "undated" : new Date(sec * 1_000).toISOString().slice(0, 10);
  const current = new Map<string, number>();
  const notAdmitted: string[] = [];
  for (const row of rows) {
    const id = row.stablecoin_id;
    // Checked on the raw row, because a snapshot that the reader rejects must not hide an unreadable ratio.
    const metadata: unknown = JSON.parse(row.metadata ?? "null");
    const ratio = isRecord(metadata) ? metadata.collateralizationRatio : undefined;
    if (typeof id !== "string" || !isCanonicalStablecoinId(id) || typeof ratio !== "number" || !Number.isFinite(ratio)) {
      throw new Error(`live-ratios-unavailable: ${id} has no number`);
    }
    const { record, issue } = parseReserveCompositionRow(row, null);
    const reasons = record ? evaluateLiveReserveAdmission(record,
      { lastSuccessAt: row.last_success_at, lastSuccessAttemptId: row.last_success_attempt_id }, WORKER_TRACKED_META_BY_ID.get(id), now).reasons : [issue!.code];
    if (reasons.every((reason) => WEAK_BUT_CURRENT.has(reason))) current.set(id, ratio);
    // The evidence class belongs to the adapter and never lapses, so it is not repeated every week.
    const listed = reasons.filter((reason) => reason !== "non-independent");
    if (listed.length) notAdmitted.push(`${id} ${ratio} (${listed.join(", ")}; fetched ${day(row.fetched_at)}, source ${day(record?.metadata.sourceTimestamp)})`);
  }
  return { current, notAdmitted };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { rows: { type: "string" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  if (typeof values.rows !== "string") throw new CliUsageError("--rows is required");
  const now = Math.floor(Date.now() / 1_000);
  const { current, notAdmitted } = readRatios(decodeD1Rows<RatioRow>(readFileSync(values.rows, "utf8")), now);
  const inForce = overlaysInForce(readMechanismOverlays(), now);
  const activeAssetIds = new Set(
    [...WORKER_TRACKED_META_BY_ID.values()]
      .filter((meta) => (meta.status ?? "active") === "active")
      .map((meta) => meta.id),
  );
  const uncovered = uncoveredRatioMessages(inForce, current);
  const cdpDrift = cdpDriftMessages(inForce, current, { nowSec: now, activeAssetIds });
  console.log(`${current.size} current ratios checked, ${uncovered.length} below-1 to review, ${cdpDrift.length} CDP drift, ${notAdmitted.length} without admitted evidence`);
  // One line, and first, because the issue shows only the start of this report.
  if (notAdmitted.length) console.log(`Without admitted evidence, so they prove nothing about today: ${notAdmitted.join("; ")}`);
  for (const message of uncovered) console.log(message);
  for (const message of cdpDrift) console.log(message);
  if (uncovered.length || cdpDrift.length || notAdmitted.length) process.exitCode = 3;
}, { label: "check-live-reserve-ratios", usage: USAGE });
