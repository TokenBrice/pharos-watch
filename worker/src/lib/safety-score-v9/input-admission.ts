import type { CronMetadataRecord } from "../cron-result";
import { getCacheUpdatedAt } from "../db-cache";
import { InvalidDexPublicationError, loadExactDexPublicationGeneration } from "../report-cards-snapshot";
import type { SafetyScoreV9CompilerInput } from "./native-input";
import { CRON_SCHEDULE_CADENCES, DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/cron-cadences";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";

/**
 * Prepare (hourly, on the `halfHourlyChartsOffset` :16 tick) and this publisher
 * (`v9PublicationOffset`, :22) run on separate lanes, so a late, abandoned or missing prepare leaves the
 * previous cycle's capture in place while `sync-stablecoins` keeps advancing.
 * Strict equality with the latest generation refused every such slot. A
 * capture that lags the live cache is still admitted while its own stablecoins
 * generation is at most one prepare cycle plus one stablecoins interval old —
 * exactly one missed prepare — which is fresher than holding the last accepted
 * publication. Older or ahead-of-live captures are refused.
 */
export const SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC =
  CRON_INTERVALS["prepare-safety-score-v9-input"] +
  CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec;

/**
 * The DEX producer can advance between prepare and compute, or during
 * enrichment. A captured generation older than live is still admitted when the
 * capture is inside its stablecoins budget and its own DEX evidence is inside
 * the four-hour DEX evidence budget; captured rows are never replaced or
 * relabelled latest. Missing, malformed, ahead or future-dated inputs refuse.
 */
export function assessCapturedDexGeneration(
  fixedInput: Pick<SafetyScoreV9CompilerInput, "dexGenerationId" | "updatedAt" | "inputFreshness">,
  live: { generationId: string; updatedAt?: number | null },
  nowSec: number,
) {
  const capturedDexUpdatedAt = fixedInput.inputFreshness.dexLiquidity.updatedAt;
  const liveDexUpdatedAt = live.updatedAt ?? null;
  const evidence = {
    capturedDexGenerationId: fixedInput.dexGenerationId,
    liveDexGenerationId: live.generationId,
    capturedDexUpdatedAt,
    liveDexUpdatedAt,
    stablecoinsCaptureAgeSec: nowSec - fixedInput.updatedAt,
    stablecoinsCaptureMaxAgeSec: SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC,
    dexCaptureAgeSec: capturedDexUpdatedAt === null ? null : nowSec - capturedDexUpdatedAt,
    dexCaptureMaxAgeSec: DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC,
  };
  if (fixedInput.dexGenerationId === live.generationId) {
    if (evidence.stablecoinsCaptureAgeSec < 0 || (evidence.dexCaptureAgeSec !== null && evidence.dexCaptureAgeSec < 0)) {
      return { ...evidence, verdict: "future-dated" as const, admitted: false };
    }
    return { ...evidence, verdict: "current" as const, admitted: true };
  }
  const wellFormed = (generationId: string, updatedAt: number | null): updatedAt is number =>
    updatedAt !== null && Number.isSafeInteger(updatedAt) && generationId === `dex-liquidity-${updatedAt}`;
  const verdict = !wellFormed(fixedInput.dexGenerationId, capturedDexUpdatedAt) ||
      !wellFormed(live.generationId, liveDexUpdatedAt) ? "malformed"
    : capturedDexUpdatedAt! >= liveDexUpdatedAt! ? "ahead-of-live"
    : evidence.stablecoinsCaptureAgeSec < 0 || evidence.dexCaptureAgeSec! < 0 ? "future-dated"
    : evidence.stablecoinsCaptureAgeSec > SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC ||
      evidence.dexCaptureAgeSec! > DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC ? "out-of-budget"
    : "lagging-within-budget";
  return { ...evidence, verdict, admitted: verdict === "lagging-within-budget" };
}

/** Recheck producer clocks without loading or enriching another capture. */
export async function admitV9Capture(
  db: D1Database,
  fixedInput: Pick<SafetyScoreV9CompilerInput, "dexGenerationId" | "updatedAt" | "inputFreshness">,
  readFailure: "unavailable" | "retry" = "unavailable",
) {
  const unavailable = (reason: string, metadata: CronMetadataRecord = {}) =>
    ({ admitted: false, reason, metadata } as const);
  let latestStablecoinsUpdatedAt: number | null;
  try {
    latestStablecoinsUpdatedAt = await getCacheUpdatedAt(db, "stablecoins");
  } catch (error) {
    if (readFailure === "retry") throw error;
    return unavailable("latest-stablecoins-generation-unavailable", {
      code: error instanceof Error ? error.name : "Error",
    });
  }
  if (latestStablecoinsUpdatedAt === null) {
    return unavailable("latest-stablecoins-generation-unavailable");
  }
  const stablecoinsCapture = {
    verdict: fixedInput.updatedAt === latestStablecoinsUpdatedAt ? "current" : "lagging-within-budget",
    capturedStablecoinsUpdatedAt: fixedInput.updatedAt,
    latestStablecoinsUpdatedAt,
    captureAgeSec: Math.floor(Date.now() / 1_000) - fixedInput.updatedAt,
    captureMaxAgeSec: SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC,
  };
  if (fixedInput.updatedAt > latestStablecoinsUpdatedAt) {
    return unavailable("stablecoins-generation-mismatch", {
      fixedInputStablecoinsUpdatedAt: fixedInput.updatedAt,
      latestStablecoinsUpdatedAt,
    });
  }
  if (
    stablecoinsCapture.verdict !== "current" &&
    stablecoinsCapture.captureAgeSec > SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC
  ) {
    return unavailable("stablecoins-capture-out-of-budget", {
      stablecoinsCapture: { ...stablecoinsCapture, verdict: "out-of-budget" },
    });
  }
  let latestDexGeneration: Awaited<ReturnType<typeof loadExactDexPublicationGeneration>>;
  try {
    latestDexGeneration = await loadExactDexPublicationGeneration(db);
  } catch (error) {
    if (readFailure === "retry" && !(error instanceof InvalidDexPublicationError)) throw error;
    return unavailable("latest-dex-generation-unavailable", {
      code: error instanceof Error ? error.name : "Error",
    });
  }
  const dexCapture = assessCapturedDexGeneration(fixedInput, latestDexGeneration, Math.floor(Date.now() / 1_000));
  if (!dexCapture.admitted) {
    return unavailable("dex-generation-advanced", {
      fixedInputDexGenerationId: fixedInput.dexGenerationId,
      latestDexGenerationId: latestDexGeneration.generationId,
      dexCapture,
    });
  }
  return { admitted: true, stablecoinsCapture, dexCapture } as const;
}
