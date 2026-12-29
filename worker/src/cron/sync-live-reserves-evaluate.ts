import { LIVE_RESERVE_FRESHNESS_SEC } from "../lib/live-reserve-policy";
import { logWorkerEventArgs } from "../lib/structured-log";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import type { AdapterResult, ReserveAdapterDefinition } from "./reserve-adapters/types";
import { hasDegradingWarnings, hasFatalWarnings, validateAdapterOutput } from "./reserve-adapters/validate";
import { throwIfAborted } from "../lib/abort";
import { buildReserveSyncStateRecord, type ConfiguredCoin } from "./sync-live-reserves-shared";
import {
  buildReserveSnapshotMetadataRecord,
  type ReserveCompositionRecord,
  type ReserveSyncStateRecord,
  SCORING_NEUTRAL_DEGRADED_WARNING_CODES,
  selectScoringDegradedWarnings,
} from "../lib/live-reserves/store";
import { evaluateLiveReserveAdmission } from "../lib/live-reserves/store-snapshot-state";
import { PRIMARY_FALLBACK_USED_WARNING_CODE } from "./reserve-adapter-runner";

const FALLBACK_WITHHELD_WARNING_CODE = "fallback-withheld-score-grade-retained";
const TRACKED_STABLECOIN_IDS = new Set(WORKER_TRACKED_META_BY_ID.keys());

type RedemptionHold = {
  blocked: boolean;
  limits: AdapterResult["redemptionHoldLimits"];
};

export type ReserveEvaluation =
  | {
      kind: "publish";
      compositionRecord: ReserveCompositionRecord;
      successState: ReserveSyncStateRecord;
    }
  | {
      kind: "reject" | "withhold";
      attemptStatus: "degraded" | "error";
      message: string;
      reason: string;
      warnings: LiveReserveWarning[];
      metadata: Record<string, unknown>;
    };

/** Evaluate against the retained snapshot without mutating either D1 ledger. */
export async function evaluateReserveAttempt(input: {
  coin: ConfiguredCoin;
  adapter: ReserveAdapterDefinition;
  result: AdapterResult;
  durationMs: number;
  attemptStartedAt: number;
  attemptId: string;
  breakerKey: string;
  previousState: ReserveSyncStateRecord | null;
  signal: AbortSignal;
  readRetained: () => Promise<ReserveCompositionRecord | null>;
}): Promise<ReserveEvaluation> {
  const { coin, adapter, result, durationMs, attemptStartedAt, attemptId, breakerKey, previousState, readRetained } = input;
  const config = coin.liveReservesConfig!;
  const prevSuccessAt = previousState?.lastSuccessAt ?? null;
  const prevSuccessAttemptId = previousState?.lastSuccessAttemptId ?? null;
  const hold: RedemptionHold = { blocked: result.redemptionHoldBlocked === true, limits: result.redemptionHoldLimits };
  const sourceBudget = resolveLiveReserveSourceAgeBudget(
    config.scoring?.maxSourceAgeSec, adapter.validation?.maxSourceAgeSec, LIVE_RESERVE_FRESHNESS_SEC,
  );
  const validation = validateAdapterOutput(result, {
    adapter,
    now: attemptStartedAt,
    maxSourceAgeSec: sourceBudget.sourceAgeBudgetCap === "fetch-budget" ? undefined : sourceBudget.sourceAgeBudgetSec,
    subjectId: coin.id,
    knownStablecoinIds: TRACKED_STABLECOIN_IDS,
  });
  const warnings = [...(result.warnings ?? []), ...validation.warnings];
  if (!validation.valid) {
    const message = warnings.map((warning) => warning.message).join("; ");
    const staleOnly = validation.warnings.some((warning) => warning.code === "stale-redemption-source-timestamp")
      && validation.warnings.every((warning) => warning.effect !== "fatal" || warning.code === "stale-redemption-source-timestamp")
      && !(result.warnings ?? []).some((warning) => warning.effect === "fatal");
    if (staleOnly) {
      // The source was read successfully, but its evidence cannot be published.
      // Heal transport failure debt without refreshing the retained snapshot.
      return {
        kind: "reject", attemptStatus: "degraded", message: `Validation failed: ${message}`,
        reason: "source-stale", warnings: validation.warnings,
        metadata: {
          durationMs,
          failureCategory: "validation",
          sourceTimestamp: result.metadata?.sourceTimestamp,
          ...(result.metadata?.freshnessMode !== undefined
            ? { freshnessMode: result.metadata.freshnessMode }
            : {}),
        },
      };
    }
    logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Adapter output invalid for ${coin.id}: ${message}`);
    return {
      kind: "reject", attemptStatus: "error", message: `Validation failed: ${message}`, reason: "validation-failed",
      warnings, metadata: { durationMs, adapterDiagnostics: result.metadata },
    };
  }

  if (hasFatalWarnings(warnings)) {
    const message = warnings
      .filter((warning) => warning.effect === "fatal")
      .map((warning) => warning.message)
      .join("; ");
    return {
      kind: "reject", attemptStatus: "error", message: message || "Fatal reserve adapter warning",
      reason: "fatal-warning", warnings, metadata: { durationMs },
    };
  }

  const degradedWarningsOutsideAllowlist = selectScoringDegradedWarnings(warnings, config);

  const snapshotMetadata = {
    ...(result.metadata ?? {}),
    diag: { ...(typeof result.metadata?.diag === "object" && result.metadata.diag !== null ? result.metadata.diag : {}), durationMs },
  };

  const compositionRecord: ReserveCompositionRecord = {
    stablecoinId: coin.id,
    slices: result.slices,
    fetchedAt: attemptStartedAt,
    source: config.adapter,
    attemptId,
    configFingerprint: computeLiveReserveConfigFingerprint(config),
    metadata: snapshotMetadata,
    warningCount: warnings.length,
    warnings,
    adapterSourceModel: adapter.sourceModel,
    adapterEvidenceClass: adapter.evidenceClass,
  };

  const successState = buildReserveSyncStateRecord({
    stablecoinId: coin.id,
    config,
    breakerKey,
    previousLastSuccessAt: prevSuccessAt,
    previousLastSuccessAttemptId: prevSuccessAttemptId,
    attemptId,
    now: attemptStartedAt,
    status: hasDegradingWarnings(degradedWarningsOutsideAllowlist)
      || warnings.some((warning) => warning.effect === "degraded" && SCORING_NEUTRAL_DEGRADED_WARNING_CODES.has(warning.code))
      ? "degraded" : "ok",
    warnings,
    metadata: {
      // The attempt ledger is the post-sync alert's only evidence source, so a
      // successful read keeps the clock it was verified against.
      ...(typeof result.metadata?.sourceTimestamp === "number" && Number.isFinite(result.metadata.sourceTimestamp)
        ? { sourceTimestamp: result.metadata.sourceTimestamp }
        : {}),
      ...(result.metadata?.freshnessMode !== undefined
        ? { freshnessMode: result.metadata.freshnessMode }
        : {}),
      ...(hold.limits ? { redemptionHoldLimits: hold.limits } : {}),
      ...(hold.blocked ? { redemptionHoldBlocked: true } : {}),
      warningEffects: countWarningEffects(warnings),
      durationMs,
    },
    lastSuccessAt: attemptStartedAt,
    lastSuccessAttemptId: attemptId,
  });

  // A fallback read that cannot score must not displace a stored snapshot
  // that still can: a partially successful run would otherwise be worse for
  // scoring than a failed one, which writes nothing. Both snapshots are
  // judged by the scoring admission rule on one clock.
  const primaryFallbackWarning = warnings.find((warning) => warning.code === PRIMARY_FALLBACK_USED_WARNING_CODE);
  if (primaryFallbackWarning) {
    const admissionNow = Math.floor(Date.now() / 1000);
    const fallbackAdmission = evaluateLiveReserveAdmission(
      compositionRecord,
      successState,
      coin,
      admissionNow,
    );
    if (!fallbackAdmission.eligible) {
      const retained = await readRetained();
      if (retained && evaluateLiveReserveAdmission(retained, previousState, coin, admissionNow).eligible) {
        const withheldWarning: LiveReserveWarning = {
          code: FALLBACK_WITHHELD_WARNING_CODE,
          message: `Fallback reserve read withheld (not score-grade: ${fallbackAdmission.reasons.join(", ")}); the score-grade snapshot fetched at ${retained.fetchedAt} stays authoritative until it stops being admissible`,
          severity: "warning",
          effect: "degraded",
        };
        const attemptWarnings = [...warnings, withheldWarning];
        logWorkerEventArgs("handler", "warn", `[sync-live-reserves] ${coin.id}: ${withheldWarning.message}`);
        // A degraded attempt can still serve an already held packet. An observed
        // veto or tighter limit must close it even when the old composition stays authoritative.
        if (!hold.blocked && hold.limits && retained.metadata.redemption) {
          const { exceedsRedemptionLimits } = await import("../lib/redemption-backstop/reserve-reading");
          hold.blocked = exceedsRedemptionLimits(retained.metadata.redemption, hold.limits);
        }
        return {
          kind: "withhold", attemptStatus: hold.blocked ? "error" : "degraded", message: primaryFallbackWarning.message,
          reason: FALLBACK_WITHHELD_WARNING_CODE, warnings: attemptWarnings,
          metadata: {
            ...(hold.blocked ? { redemptionHoldBlocked: true } : {}),
            withheldFallback: {
              admissionReasons: fallbackAdmission.reasons,
              retainedSnapshotAttemptId: retained.attemptId ?? null,
              retainedSnapshotFetchedAt: retained.fetchedAt,
            },
            warningEffects: countWarningEffects(attemptWarnings),
            durationMs,
          },
        };
      }
    }
  }

  if (!hold.blocked && adapter.redemptionTelemetry?.capacity !== "none" &&
      !config.suspended && (snapshotMetadata.redemption || prevSuccessAttemptId)) {
    const { bindReserveRedemption } = await import("../lib/redemption-backstop/live-metadata");
    const now = Math.floor(Date.now() / 1000);
    const snapshot = (record: ReserveCompositionRecord, state: ReserveSyncStateRecord) =>
      buildReserveSnapshotMetadataRecord(coin.id, record, state, evaluateLiveReserveAdmission(record, state, coin, now));
    const packet = await bindReserveRedemption(snapshot(compositionRecord, successState), now, async () => {
      if (!previousState || !prevSuccessAttemptId) return null;
      try {
        const prior = await readRetained();
        return prior && snapshot(prior, previousState);
      } catch (error) {
        throwIfAborted(input.signal);
        logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Previous redemption unavailable for ${coin.id}`, error);
        return null;
      }
    }, hold.limits);
    if (packet) {
      compositionRecord.metadata.redemption = packet;
      if (packet.heldReading) successState.metadata.heldRedemption = packet.heldReading;
    }
  }

  return { kind: "publish", compositionRecord, successState };
}

function countWarningEffects(warnings: LiveReserveWarning[]) {
  const counts = { info: 0, degraded: 0, fatal: 0 };
  for (const { effect } of warnings) if (effect) counts[effect]++;
  return counts;
}
