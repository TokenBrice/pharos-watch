import reviews from "@shared/data/safety-score-v9/exit-execution-model-reviews-v1.json";
import { getRedemptionBackstopConfig, type RedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { isRecord } from "@shared/lib/type-guards";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import type { LiveReserveRedemptionTelemetry, LiveReserveSnapshotMetadata, LiveReserveWarning } from "@shared/types/live-reserves";
import type { HeldRedemptionReading } from "@shared/types/reserve-input";
import { PRIOR_REDEMPTION_HOLD_FINGERPRINTS } from "./prior-route-fingerprints";

// Share the reviewed vault limit, without treating a reserve probe as a vault certificate.
const holdLimit = V9_CANDIDATE_POLICY_V1.policy.semantic.exit.executionModels["erc4626-instant"]?.heldReadingMaxAgeSec;

function semanticRedemptionRouteConfig(config: RedemptionBackstopConfig) {
  const { notes: _notes, costModel, ...rest } = config;
  const { feeDescription: _feeDescription, ...semanticCostModel } = costModel;
  return { ...rest, costModel: semanticCostModel };
}

function isCompatiblePriorFingerprint(id: string, current: string, candidate: string): boolean {
  const pair = PRIOR_REDEMPTION_HOLD_FINGERPRINTS[id];
  return pair != null && pair[0] === current && pair[1] === candidate;
}

export function redemptionRouteFingerprint(id: string): string | null {
  const config = getRedemptionBackstopConfig(id);
  if (!holdLimit || config?.capacityModel.kind !== "reserve-sync-metadata" ||
      config.routeStatus === "suspended" ||
      reviews.reviews.some(({ producer, identity }) => producer.kind === "erc4626-instant" && identity.assetId === id)) return null;
  return sha256Hex(stableJsonStringifyV1({ id, config: semanticRedemptionRouteConfig(config) }));
}

export function matchesRedemptionRouteFingerprint(id: string, candidate: string | null | undefined): boolean {
  const current = redemptionRouteFingerprint(id);
  return current != null && candidate != null &&
    (candidate === current || isCompatiblePriorFingerprint(id, current, candidate));
}

export function currentRedemptionHold(id: string, hold: HeldRedemptionReading, now: number): boolean {
  return hold.maxAgeSec === holdLimit && hold.observedAt <= now && now - hold.observedAt < hold.maxAgeSec &&
    matchesRedemptionRouteFingerprint(id, hold.routeFingerprint);
}

export function matchesRedemptionOutputs(required: readonly string[], observed: readonly string[] | null | undefined): boolean {
  return Array.isArray(observed) && observed.length === required.length && required.every((key) => observed.includes(key));
}

// These warnings describe the failed probe. They continue to count against
// the new book, but say nothing about the prior independently admitted packet.
const unavailableProbeWarnings = new Set([
  "redemption-route-status-unreadable", "liquity-v2-redeemability-unavailable",
  "redemption-capacity-unverified", "mento-redemption-telemetry-failed", "resupply-redemption-telemetry-failed",
]);

export function blocksRedemptionHold(metadata: LiveReserveSnapshotMetadata, warnings: readonly LiveReserveWarning[]) {
  const packet = metadata.redemption;
  const branches = metadata.details?.branchDebt;
  return packet?.capacityUsd === 0 || packet?.capacityRatioOfSupply === 0 || packet?.dailyLimitUsd === 0 ||
    packet?.settlementBoundUnproven === true || packet?.routeStatus === "paused" || packet?.routeStatus === "suspended" ||
    packet?.routeStatus === "degraded" || metadata.paused === true || metadata.details?.paused === true ||
    metadata.protocolPaused === true || metadata.details?.protocolPaused === true ||
    (Array.isArray(branches) && branches.some((branch: unknown) =>
      isRecord(branch) && (branch.shutDown === true || branch.redeemable === false))) ||
    warnings.some(({ code, effect }) => (effect !== "info" && !unavailableProbeWarnings.has(code)) ||
      /(?:^|-)(?:paused|suspended|closed)(?:-|$)/.test(code));
}

/** A partial probe can disprove an old quote without establishing an executable new one. */
export type RedemptionHoldLimits = Pick<LiveReserveRedemptionTelemetry, "capacityUsd" | "capacityRatioOfSupply" | "feeBps">;

export function mergeRedemptionHoldLimits(
  entries: readonly (RedemptionHoldLimits | undefined)[],
): RedemptionHoldLimits | undefined {
  return entries.reduce<RedemptionHoldLimits | undefined>((acc, next) => {
    if (!next) return acc;
    if (!acc) return { ...next };
    return {
      ...(acc.capacityUsd != null || next.capacityUsd != null ? {
        capacityUsd: acc.capacityUsd == null ? next.capacityUsd
          : next.capacityUsd == null ? acc.capacityUsd : Math.min(acc.capacityUsd, next.capacityUsd),
      } : {}),
      ...(acc.capacityRatioOfSupply != null || next.capacityRatioOfSupply != null ? {
        capacityRatioOfSupply: acc.capacityRatioOfSupply == null ? next.capacityRatioOfSupply
          : next.capacityRatioOfSupply == null ? acc.capacityRatioOfSupply
            : Math.min(acc.capacityRatioOfSupply, next.capacityRatioOfSupply),
      } : {}),
      ...(acc.feeBps != null || next.feeBps != null ? {
        feeBps: acc.feeBps == null ? next.feeBps
          : next.feeBps == null ? acc.feeBps : Math.max(acc.feeBps, next.feeBps),
      } : {}),
    };
  }, undefined);
}

export function exceedsRedemptionLimits(previous: LiveReserveRedemptionTelemetry, limits?: RedemptionHoldLimits): boolean {
  if (!limits) return false;
  for (const key of ["capacityUsd", "capacityRatioOfSupply"] as const) {
    const ceiling = limits[key];
    if (ceiling != null && (!Number.isFinite(ceiling) || previous[key] == null || previous[key] > ceiling)) return true;
  }
  return limits.feeBps != null && (!Number.isFinite(limits.feeBps) || previous.feeBps == null || previous.feeBps < limits.feeBps);
}

/** Only a prior admitted packet can seed a hold. Never merge partial terms
 * or mask a changed payout, fee, constraint or lower measured limit. */
export function heldRedemptionPacket(
  id: string,
  previous: LiveReserveRedemptionTelemetry,
  attemptId: string,
  observedAt: number,
  now: number,
  next?: LiveReserveRedemptionTelemetry,
  limits?: RedemptionHoldLimits,
): LiveReserveRedemptionTelemetry | null {
  const currentFingerprint = redemptionRouteFingerprint(id);
  const routeFingerprint = previous.routeFingerprint;
  if (!currentFingerprint || !routeFingerprint || !holdLimit || !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      blocksRedemptionHold({ redemption: previous }, []) ||
      (previous.capacityUsd == null && previous.capacityRatioOfSupply == null)) return null;
  const candidate = previous.heldReading ?? { attemptId, observedAt, routeFingerprint, maxAgeSec: holdLimit };
  if (candidate.observedAt !== observedAt || !currentRedemptionHold(id, candidate, now) ||
      exceedsRedemptionLimits(previous, next) || exceedsRedemptionLimits(previous, limits) ||
      (next?.outputAssetKeys && !matchesRedemptionOutputs(next.outputAssetKeys, previous.outputAssetKeys))) return null;
  const heldReading = candidate.routeFingerprint === currentFingerprint
    ? candidate : { ...candidate, routeFingerprint: currentFingerprint };
  for (const key of ["feeBps", "settlementDelaySec", "dailyLimitUsd", "minRedeemUsd", "queueDepthUsd",
    "holderEligibility", "executionChain", "sharedResourceKey"] as const) {
    if (next?.[key] != null && next[key] !== previous[key]) return null;
  }
  return { ...previous, routeFingerprint: currentFingerprint, heldReading };
}
