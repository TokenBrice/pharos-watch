import { z } from "zod";
import type { CronResult } from "../../../lib/cron-logger";
import type { D1CostTracker } from "../../../lib/d1-cost";

const CronMetadataRecordSchema = z.record(z.string(), z.unknown());

export const DEX_D1_COST_EXCLUSIONS = [
  "outer-lease-and-progress-queries-excluded",
  "cron-logger-and-terminal-writes-excluded",
  "failed-run-cost-not-recorded",
] as const;

export function withDexD1CostMetadata(result: CronResult, tracker: D1CostTracker): CronResult {
  const metadata = CronMetadataRecordSchema.parse(JSON.parse(result.metadata ?? "{}") as unknown);
  metadata.d1Cost = tracker.snapshot();
  return { ...result, metadata: JSON.stringify(metadata) };
}
