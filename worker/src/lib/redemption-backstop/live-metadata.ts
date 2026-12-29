import {
  type RedemptionHoldLimits,
  redemptionRouteFingerprint,
  blocksRedemptionHold,
  currentRedemptionHold,
  heldRedemptionPacket,
  matchesRedemptionOutputs,
  matchesRedemptionRouteFingerprint,
} from "./reserve-reading";
import type { AcceptedReserveGeneration } from "@shared/types/accepted-reserve-generation";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../live-reserve-policy";
import { getLiveReserveAdapterMetadata, getLiveReserveAdapterValidationPolicy } from "@shared/lib/live-reserve-adapter-metadata";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import {
  getAllowedRedemptionCapacityWarningReason,
  isRedemptionFreshnessAllowedByPolicy,
} from "@shared/lib/redemption-backstop-configs/policies";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import type {
  RedemptionCapacityConfidence,
  RedemptionCapacityRejectionReason,
  RedemptionHolderEligibility,
  RedemptionLiveCapacityKind,
  RedemptionLiveFreshnessKind,
  RedemptionRouteStatus,
  RedemptionRouteStatusSource,
} from "@shared/types/redemption";
import { ADVERSE_ROUTE_STATUS_STALE_REASON } from "@shared/lib/classification/redemption";
import { decodeLiveReserveRedemptionTelemetry, type LiveReserveRedemptionTelemetry, type LiveReserveRedemptionTelemetryKnownFields } from "@shared/types/live-reserves";
import type { LiveReserveRedemptionOutputValuation, LiveReserveWarning } from "@shared/types/live-reserves";
import {
  hasScoringEligibleLiveReserveFreshness,
  SCORING_LIVE_RESERVE_EVIDENCE_CLASSES,
  type ReserveSnapshotMetadataRecord,
} from "../live-reserves/store";
import {
  parseAcceptedSfrxusdCrosschainV9RouteState,
  type SfrxusdCrosschainV9RouteState,
} from "../sfrxusd-crosschain-redemption-route";

export { matchesRedemptionOutputs } from "./reserve-reading";

export interface RedemptionBackstopLiveMetadata {
  heldReading?: LiveReserveRedemptionTelemetry["heldReading"];
  updatedAt: number | null;
  isFresh: boolean;
  hasScoringEligibleFreshness: boolean;
  hasBlockingWarnings: boolean;
  capacityNotes: string[];
  capacityConfidence: Exclude<RedemptionCapacityConfidence, "documented-bound" | "heuristic"> | null;
  canUseCapacity: boolean;
  canUseFee: boolean;
  capacityReason: string | null;
  capacityRejectionReason?: RedemptionCapacityRejectionReason | null;
  feeReason: string | null;
  immediateRedeemableUsd: number | null;
  immediateRedeemableRatio: number | null;
  settlementBoundUnproven: boolean;
  capacityKind: RedemptionLiveCapacityKind | null;
  freshnessKind: RedemptionLiveFreshnessKind | null;
  sourceTimestamp: number | null;
  evidenceObservedAt: number | null;
  sourceUrls: string[];
  settlementDelaySec: number | null;
  queueDepthUsd: number | null;
  dailyLimitUsd: number | null;
  minRedeemUsd: number | null;
  liveHolderEligibility: RedemptionHolderEligibility | null;
  redemptionFeeBps: number | null;
  buyFeeBpsMin: number | null;
  buyFeeBpsMax: number | null;
  routeStatus: RedemptionRouteStatus | null;
  routeStatusSource: RedemptionRouteStatusSource | null;
  routeStatusReason: string | null;
  routeStatusReviewedAt: string | null;
  v9SfrxusdCrosschainRouteState: SfrxusdCrosschainV9RouteState | null;
  v9OutputValuation?: LiveReserveRedemptionOutputValuation | null;
  outputAssetKeys?: string[] | null;
  /**
   * The evidence names a different payout set, including extra outputs.
   * Tracked independently of freshness: a stale contradiction is still known
   * adverse evidence, so it can never be replaced by configured fallback capacity.
   */
  routeOutputContradicted?: boolean;
  sharedResourceKey?: string | null;
  executionChain?: string;
  capacityValueBasis?: LiveReserveRedemptionTelemetry["capacityValueBasis"];
}


interface ParsedTelemetryNumber {
  value: number | null;
  invalid: boolean;
  warning?: string;
}

function parseTelemetryNumber(
  source: Record<string, unknown>,
  key: string,
  label: string,
  bounds: { min?: number; max?: number } = {},
): ParsedTelemetryNumber {
  if (!(key in source) || source[key] == null) return { value: null, invalid: false };
  const raw = source[key];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return {
      value: null,
      invalid: true,
      warning: `${label} is malformed and was ignored`,
    };
  }
  if (bounds.min != null && raw < bounds.min) {
    return {
      value: null,
      invalid: true,
      warning: `${label} is below ${bounds.min} and was ignored`,
    };
  }
  if (bounds.max != null && raw > bounds.max) {
    return {
      value: null,
      invalid: true,
      warning: `${label} is above ${bounds.max} and was ignored`,
    };
  }
  return { value: raw, invalid: false };
}



function coerceString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}




const SCOREABLE_REDEMPTION_CAPACITY_KINDS = new Set<RedemptionLiveCapacityKind>([
  "live-direct",
  "live-direct-bounded",
  "live-queue",
  "live-proxy-validated",
  "documented-bound",
]);
const SCOREABLE_NESTED_REDEMPTION_FRESHNESS_KINDS = new Set<RedemptionLiveFreshnessKind>([
  "verified-source-timestamp",
  "same-run-onchain",
  "same-run-api",
]);
const MAX_FUTURE_REDEMPTION_SOURCE_TIMESTAMP_SKEW_SEC = MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC;

function hasScoreableNestedRedemptionEvidence(
  capacityKind: RedemptionLiveCapacityKind | null,
  freshnessKind: RedemptionLiveFreshnessKind | null,
): boolean {
  return (
    capacityKind != null &&
    SCOREABLE_REDEMPTION_CAPACITY_KINDS.has(capacityKind) &&
    freshnessKind != null &&
    SCOREABLE_NESTED_REDEMPTION_FRESHNESS_KINDS.has(freshnessKind)
  );
}


function getAllowedSnapshotCapacityWarningReason(
  stablecoinId: string,
  warning: LiveReserveWarning,
  snapshot: ReserveSnapshotMetadataRecord | null | undefined,
  telemetry: LiveReserveRedemptionTelemetry,
): string | null {
  if (warning.effect === "degraded" &&
      (warning.code === "escrow-balance-zero" || warning.code === "reserve-undercollateralized")) {
    const config = WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.liveReservesConfig;
    if (config?.adapter === "escrow-balance" && snapshot?.source === "escrow-balance" &&
        snapshot.metadata.escrowBalanceUsd === 0 &&
        (warning.code === "escrow-balance-zero" || config.params?.compareToCoinSupply === true)) {
      if (telemetry.capacityUsd === 0) {
        return "Retaining measured zero escrow capacity without excusing reserve backing degradation";
      }
    }
  }
  // Composition-classification warnings are excusable only when the producer
  // proves it read capacity from the redemption hook's own farms; retained
  // snapshots from earlier producers carry no such proof.
  if (COMPOSITION_CLASSIFICATION_WARNING_CODES.has(warning.code) &&
      typeof snapshot?.metadata.hookFarmLiquidityUsd !== "number") {
    return null;
  }
  return getAllowedRedemptionCapacityWarningReason(stablecoinId, warning);
}

const COMPOSITION_CLASSIFICATION_WARNING_CODES = new Set(["unknown-position", "material-unknown-exposure"]);

function evaluateWarningPolicy(
  stablecoinId: string,
  snapshot: ReserveSnapshotMetadataRecord | null | undefined,
  telemetry: LiveReserveRedemptionTelemetry,
) {
  const notes = new Set<string>();
  let allowedDegradation = false;
  let hasBlockingWarnings = false;
  if (snapshot && snapshot.warningCount > 0) {
    hasBlockingWarnings = snapshot.warnings.length === 0;
    for (const warning of snapshot.warnings) {
      const note = getAllowedSnapshotCapacityWarningReason(stablecoinId, warning, snapshot, telemetry);
      if (note) notes.add(note);
      if (warning.effect === "info") continue;
      if (!note) hasBlockingWarnings = true;
      else allowedDegradation = true;
    }
  }
  const canUseDegradedSyncCapacity = snapshot?.syncStatus === "degraded" && allowedDegradation && !hasBlockingWarnings;
  return { hasBlockingWarnings, canUseDegradedSyncCapacity, capacityNotes: canUseDegradedSyncCapacity ? [...notes] : [] };
}

function evaluateCapacityAdmission(
  stablecoinId: string,
  snapshot: ReserveSnapshotMetadataRecord | null | undefined,
  now: number,
  parsed: ReturnType<typeof decodeLiveReserveRedemptionTelemetry>,
): {
  eligible: boolean;
  rejectionReason: RedemptionCapacityRejectionReason | null;
  independentNestedEvidence: boolean;
} {
  const reject = (rejectionReason: RedemptionCapacityRejectionReason) => ({
    eligible: false, rejectionReason, independentNestedEvidence: false,
  });
  if (!snapshot) return reject("missing-snapshot");
  const reasons = snapshot.admission?.reasons ?? [];
  const strictReason = reasons.find((reason) =>
    reason !== "non-independent" && reason !== "degraded-snapshot" &&
    reason !== "insufficient-slices" && reason !== "invalid-freshness",
  );
  if (strictReason) return reject(strictReason);
  if (!Number.isSafeInteger(snapshot.fetchedAt) || snapshot.fetchedAt <= 0 || snapshot.fetchedAt > now) {
    return reject("invalid-freshness");
  }
  if (now - snapshot.fetchedAt > LIVE_RESERVE_FRESHNESS_SEC) return reject("stale");
  if (parsed.status === "invalid") return reject("malformed-telemetry");
  const telemetry = parsed.status === "valid" ? parsed.telemetry : {};
  const hold = telemetry.heldReading;
  if (hold && (hold.routeFingerprint !== telemetry.routeFingerprint ||
      (telemetry.sourceTimestamp != null && telemetry.sourceTimestamp !== hold.observedAt) ||
      !currentRedemptionHold(stablecoinId, hold, now))) return reject("stale");
  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  const adapterValidation = meta?.liveReservesConfig && getLiveReserveAdapterValidationPolicy(meta.liveReservesConfig.adapter);
  const { sourceAgeBudgetSec } = resolveLiveReserveSourceAgeBudget(
    meta?.liveReservesConfig?.scoring?.maxSourceAgeSec, adapterValidation?.maxSourceAgeSec, LIVE_RESERVE_FRESHNESS_SEC,
  );
  if (snapshot.metadata.freshnessMode === "verified") {
    const compositionTimestamp = snapshot.metadata.sourceTimestamp;
    if (typeof compositionTimestamp !== "number" || !Number.isFinite(compositionTimestamp) ||
      compositionTimestamp <= 0 || compositionTimestamp > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
      return reject("invalid-freshness");
    }
    if (now - compositionTimestamp > sourceAgeBudgetSec) return reject("stale");
  }
  if (telemetry.sourceTimestamp != null) {
    if (telemetry.sourceTimestamp <= 0) return reject("missing-source-timestamp");
    if (telemetry.sourceTimestamp > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) return reject("future-source-timestamp");
    const nestedSourceBudget = telemetry.freshnessKind === "verified-source-timestamp"
      ? sourceAgeBudgetSec : Math.min(sourceAgeBudgetSec, LIVE_RESERVE_FRESHNESS_SEC);
    if (now - telemetry.sourceTimestamp > nestedSourceBudget) return reject("stale-source-timestamp");
  }
  const requiresIndependentNested = reasons.includes("invalid-freshness") ||
    (snapshot.metadata.freshnessMode === "unverified" && telemetry.freshnessKind !== "unverified");
  if (requiresIndependentNested) {
    // Only timestamp-less composition is separable. A broken/future disclosure
    // or invalid fetch clock is not a scope mismatch.
    if (snapshot.metadata.freshnessMode !== "unverified" ||
      snapshot.metadata.diag?.invalidFreshness === true ||
      snapshot.admission?.freshness?.sourceFreshnessInvalid === true) return reject("invalid-freshness");
    if (telemetry.freshnessKind !== "same-run-onchain" ||
      !hasScoreableNestedRedemptionEvidence(telemetry.capacityKind ?? null, telemetry.freshnessKind)) {
      return reject("invalid-freshness");
    }
    if (telemetry.sourceTimestamp == null) return reject("missing-source-timestamp");
    if (!Number.isSafeInteger(telemetry.blockNumber) || (telemetry.blockNumber ?? 0) <= 0) return reject("missing-block-number");
    const model = getRedemptionBackstopConfig(stablecoinId)?.capacityModel;
    const requiredOutputs = model?.kind === "reserve-sync-metadata" || model?.kind === "executable-observer"
      ? model.requiredOutputAssetKeys : undefined;
    if (!requiredOutputs?.length || !matchesRedemptionOutputs(requiredOutputs, telemetry.outputAssetKeys)) {
      return reject("route-output-identity-unobserved");
    }
    if (telemetry.routeStatusSource !== "onchain" || telemetry.holderEligibility == null) return reject("invalid-freshness");
    if (telemetry.capacityUsd == null && telemetry.capacityRatioOfSupply == null) return reject("redeemable-capacity-unobserved");
  }
  return { eligible: true, rejectionReason: null, independentNestedEvidence: requiresIndependentNested };
}

function resolveCapacityReason(args: {
  snapshotMetadata: ReserveSnapshotMetadataRecord | null | undefined;
  isFresh: boolean;
  hasBlockingWarnings: boolean;
  hasScoringEligibleFreshness: boolean;
  telemetryCapacity: "direct" | "proxy" | "none";
  capacityTelemetryAvailable: boolean;
  capacityTelemetryInvalid: boolean;
  capacityKind: RedemptionLiveCapacityKind | null;
  freshnessKind: RedemptionLiveFreshnessKind | null;
  verifiedSourceTimestampIssue: "missing" | "future" | null;
  stablecoinId: string;
  canUseDegradedSyncCapacity: boolean;
}): string | null {
  if (!args.snapshotMetadata) return "Live reserve metadata unavailable";
  if (args.capacityTelemetryInvalid) return "Live redemption capacity telemetry is malformed; fresh valid metadata required";
  if (!args.isFresh) return "Live reserve metadata stale; fresh metadata required";
  if (args.snapshotMetadata.syncStatus !== "ok" && !args.canUseDegradedSyncCapacity) {
    return "Live reserve metadata degraded; latest snapshot not in ok state";
  }
  if (args.hasBlockingWarnings) return "Live reserve metadata degraded by reserve warnings";
  // Snapshot evidenceClass describes reserve-composition quality (e.g.
  // river-protocol-info TVL is weak-live-probe). Nested redemption
  // telemetry with a scoreable capacity kind and freshness is an independent
  // same-run probe and may still bound the route.
  if (
    !hasScoreableNestedRedemptionEvidence(args.capacityKind, args.freshnessKind) &&
    !SCORING_LIVE_RESERVE_EVIDENCE_CLASSES.includes(args.snapshotMetadata.evidenceClass)
  ) {
    return "Live reserve metadata uses weak or non-scoring evidence for redemption capacity";
  }
  if (args.capacityKind && !SCOREABLE_REDEMPTION_CAPACITY_KINDS.has(args.capacityKind)) {
    return `Live redemption capacity kind ${args.capacityKind} is display-only for scoring`;
  }
  if (args.freshnessKind === "verified-source-timestamp" && args.verifiedSourceTimestampIssue === "missing") {
    return "Live redemption capacity claims verified source freshness without a source timestamp";
  }
  if (args.freshnessKind === "verified-source-timestamp" && args.verifiedSourceTimestampIssue === "future") {
    return "Live redemption capacity claims verified source freshness with a future source timestamp";
  }
  if (!isRedemptionFreshnessAllowedByPolicy({ stablecoinId: args.stablecoinId, freshnessKind: args.freshnessKind, hasScoringEligibleFreshness: args.hasScoringEligibleFreshness })) {
    return args.freshnessKind === "unverified"
      ? "Live redemption capacity has unverified freshness; route-specific approval required"
      : "Live redemption capacity lacks scoreable freshness evidence";
  }
  const adapterCanEmitCapacity = args.telemetryCapacity !== "none";
  if (!args.hasScoringEligibleFreshness && !adapterCanEmitCapacity && !args.capacityTelemetryAvailable) {
    return "Live reserve metadata lacks scoring-grade freshness evidence";
  }
  if (!adapterCanEmitCapacity && !args.capacityTelemetryAvailable) {
    return `Live reserve adapter for ${args.stablecoinId} does not expose redeemable-capacity telemetry`;
  }
  if (!args.capacityTelemetryAvailable) {
    return "Live reserve metadata lacks redeemable-capacity amount";
  }
  return null;
}

function resolveFeeReason(args: {
  snapshotMetadata: ReserveSnapshotMetadataRecord | null | undefined;
  isFresh: boolean;
  hasBlockingWarnings: boolean;
  hasScoringEligibleFreshness: boolean;
  telemetryFee: "current-bps" | "none";
  fallbackTelemetryAvailable: boolean;
  feeTelemetryInvalid: boolean;
  stablecoinId: string;
}): string | null {
  if (!args.snapshotMetadata) return "Live redemption fee telemetry unavailable";
  if (args.feeTelemetryInvalid) return "Live redemption fee telemetry is malformed; using reviewed fee model instead";
  if (!args.isFresh) return "Live redemption fee telemetry stale; using reviewed fee model instead";
  if (args.snapshotMetadata.syncStatus !== "ok")
    return "Live redemption fee telemetry degraded; latest snapshot not in ok state";
  if (args.hasBlockingWarnings) return "Live redemption fee telemetry degraded by reserve warnings";
  const hasFeeTelemetry = args.telemetryFee !== "none" || args.fallbackTelemetryAvailable;
  if (!args.hasScoringEligibleFreshness && !hasFeeTelemetry) {
    return "Live redemption fee telemetry lacks trustworthy freshness evidence";
  }
  if (!hasFeeTelemetry) {
    return `Live reserve adapter for ${args.stablecoinId} does not expose redemption-fee telemetry`;
  }
  return null;
}


interface ResolvedRouteStatus {
  routeStatus: RedemptionRouteStatus | null;
  routeStatusSource: RedemptionRouteStatusSource | null;
  routeStatusReason: string | null;
  routeStatusReviewedAt: string | null;
  /** Warning to surface in capacityNotes when route status was ignored, else null. */
  warning: string | null;
}

function resolveRouteStatus(redemptionTelemetry: LiveReserveRedemptionTelemetryKnownFields): ResolvedRouteStatus {
  const routeStatus = redemptionTelemetry.routeStatus === "suspended" ? null : redemptionTelemetry.routeStatus ?? null;
  const routeStatusSource = redemptionTelemetry.routeStatusSource ?? null;
  const routeStatusMissingSource = routeStatus != null && routeStatusSource == null;
  const shouldUseSourcedRouteStatus = routeStatus != null && !routeStatusMissingSource;
  const shouldPreserveUnsourcedUnknownRouteStatus = routeStatus === "unknown" && routeStatusMissingSource;
  const warning = redemptionTelemetry.routeStatus === "suspended"
    ? "Live redemption suspended status requires authored routeSuspension evidence and was ignored"
    : routeStatusMissingSource
    ? routeStatus === "unknown"
      ? "Live redemption route status is unknown without source attribution"
      : "Live redemption route status omitted source attribution and was ignored"
    : null;
  return {
    routeStatus: shouldUseSourcedRouteStatus || shouldPreserveUnsourcedUnknownRouteStatus ? routeStatus : null,
    routeStatusSource: shouldUseSourcedRouteStatus ? routeStatusSource : null,
    routeStatusReason: shouldUseSourcedRouteStatus ? coerceString(redemptionTelemetry.routeStatusReason) : null,
    routeStatusReviewedAt: shouldUseSourcedRouteStatus
      ? redemptionTelemetry.routeStatusReviewedAt ?? null
      : null,
    warning,
  };
}

/**
 * Withholds every payout-bound term of evidence whose route output identity was
 * rejected. A shared input-token/facility pause remains adverse independently
 * of payout terms; cohort restrictions belong to the exact output path and
 * cannot cross a rejected payout identity (approved M output versus public wM).
 */
export function maskUnboundRouteOutput(metadata: RedemptionBackstopLiveMetadata): RedemptionBackstopLiveMetadata {
  const preserveAdverseStatus = metadata.routeStatus === "paused" && metadata.routeStatusSource != null;
  return {
    ...metadata,
    canUseCapacity: false,
    canUseFee: false,
    capacityReason: "route-output-identity-unobserved",
    capacityRejectionReason: "route-output-identity-unobserved",
    feeReason: "route-output-identity-unobserved",
    immediateRedeemableUsd: null,
    immediateRedeemableRatio: null,
    settlementDelaySec: null,
    dailyLimitUsd: null,
    queueDepthUsd: null,
    minRedeemUsd: null,
    redemptionFeeBps: null,
    buyFeeBpsMin: null,
    buyFeeBpsMax: null,
    routeStatus: preserveAdverseStatus ? metadata.routeStatus : null,
    routeStatusSource: preserveAdverseStatus ? metadata.routeStatusSource : null,
    routeStatusReason: preserveAdverseStatus ? metadata.routeStatusReason : null,
    routeStatusReviewedAt: preserveAdverseStatus ? metadata.routeStatusReviewedAt : null,
    liveHolderEligibility: null,
    v9SfrxusdCrosschainRouteState: null,
    v9OutputValuation: null,
  };
}

export type RedemptionReserveEvidence = ReturnType<typeof readRedemptionReserveEvidence>;

/** Scope a decoded observation to one retained member and one assessment clock.
 * Composition admission is never promoted by a nested redemption verdict. */
export function readRedemptionReserveEvidence(
  stablecoinId: string,
  snapshot: ReserveSnapshotMetadataRecord | null | undefined,
  now: number,
) {
  const parsed = decodeLiveReserveRedemptionTelemetry(snapshot?.metadata ?? {});
  // A failed whole read leaves the book and its success linkage untouched.
  // Only a positively identified read outage can reuse its nested packet.
  const attemptId = snapshot?.admission?.freshness?.attemptId;
  if (snapshot?.redemptionReadFailed && snapshot.syncStatus === "error" && attemptId && parsed.status === "valid") {
    const packet = parsed.telemetry;
    const held = heldRedemptionPacket(stablecoinId, packet, attemptId,
      packet.heldReading?.observedAt ?? packet.sourceTimestamp ?? snapshot.fetchedAt, now);
    if (held) parsed.telemetry = held;
  }
  const hold = parsed.status === "valid" ? parsed.telemetry.heldReading : null;
  // Only the capacity and fee verdicts use the earlier successful read.
  // Keep the original record (including every warning) for composition admission.
  const selected = hold && snapshot && (snapshot.syncStatus === "degraded" ||
    (snapshot.syncStatus === "error" && snapshot.redemptionReadFailed)) &&
    snapshot.warningCount === snapshot.warnings.length && !blocksRedemptionHold(snapshot.metadata, snapshot.warnings)
    ? { ...snapshot, syncStatus: "ok" as const, warnings: [], warningCount: 0 } : snapshot;
  const admission = evaluateCapacityAdmission(stablecoinId, selected, now, parsed);
  const live = projectRedemptionMetadata(stablecoinId, selected, now, parsed, admission);
  return {
    stablecoinId, snapshot, assessedAt: now, admission, live,
    telemetry: parsed.status === "valid" ? parsed.telemetry : null,
  } as const;
}

/** Bind new usable readings before the fenced write. Only a failed probe
 * needs a D1 lookup, and only the nested packet can cross that boundary. */
export async function bindReserveRedemption(
  snapshot: ReserveSnapshotMetadataRecord,
  now: number,
  loadPrevious: () => Promise<ReserveSnapshotMetadataRecord | null>,
  limits?: RedemptionHoldLimits,
): Promise<LiveReserveRedemptionTelemetry | null> {
  const id = snapshot.stablecoinId;
  const routeFingerprint = redemptionRouteFingerprint(id);
  if (!routeFingerprint || blocksRedemptionHold(snapshot.metadata, snapshot.warnings)) return null;
  const { live, telemetry } = readRedemptionReserveEvidence(id, snapshot, now);
  if (live.canUseCapacity && live.evidenceObservedAt != null && live.evidenceObservedAt <= now && telemetry) {
    return { ...telemetry, routeFingerprint };
  }
  if (live.routeOutputContradicted || live.capacityRejectionReason === "malformed-telemetry") return null;
  const previous = await loadPrevious();
  const attemptId = previous?.admission?.freshness?.attemptId;
  if (!previous || !attemptId || previous.stablecoinId !== id) return null;
  const prior = readRedemptionReserveEvidence(id, previous, now);
  if (!prior.live.canUseCapacity || !prior.telemetry || prior.live.evidenceObservedAt == null ||
      !matchesRedemptionRouteFingerprint(id, prior.telemetry.routeFingerprint)) return null;
  const packet = heldRedemptionPacket(id, prior.telemetry, attemptId, prior.live.evidenceObservedAt, now, telemetry ?? undefined, limits);
  if (!packet) return null;
  const candidate = { ...snapshot, metadata: { ...snapshot.metadata, redemption: packet } };
  return readRedemptionReserveEvidence(id, candidate, now).live.canUseCapacity ? packet : null;
}

/** Index only this accepted generation. Decode lazily so an unused or bad
 * member cannot fail the whole run outside the route's quarantine boundary. */
export function createRedemptionEvidenceIndex(
  generation: Pick<AcceptedReserveGeneration, "members">,
  records: ReadonlyMap<string, ReserveSnapshotMetadataRecord>,
  now: number,
) {
  const members = new Map(generation.members.map((member) => [member.stablecoinId, member.snapshot]));
  const evidence = new Map<string, RedemptionReserveEvidence>();
  return (id: string) => {
    const snapshot = members.get(id);
    const record = records.get(id);
    if (!record) return null;
    const freshness = record.admission?.freshness;
    if (!snapshot || snapshot.metadata !== record.metadata || record.stablecoinId !== id ||
        snapshot.fetchedAt !== record.fetchedAt || freshness?.assessedAt !== now ||
        snapshot.attemptId !== freshness.attemptId) {
      throw new Error("selected reserve input has no admission identity");
    }
    let observation = evidence.get(id);
    if (!observation) {
      observation = readRedemptionReserveEvidence(id, record, now);
      evidence.set(id, observation);
    }
    return { snapshot, observation, record, freshness };
  };
}

export function resolveRedemptionReserveEvidence(
  stablecoinId: string,
  snapshot: ReserveSnapshotMetadataRecord | null | undefined,
  now: number,
  supplied?: RedemptionReserveEvidence,
): RedemptionReserveEvidence {
  return supplied && supplied.stablecoinId === stablecoinId && supplied.snapshot === snapshot && supplied.assessedAt === now
    ? supplied : readRedemptionReserveEvidence(stablecoinId, snapshot, now);
}

export function readRedemptionBackstopLiveMetadata(
  stablecoinId: string,
  snapshotMetadata: ReserveSnapshotMetadataRecord | null | undefined,
  now = Math.floor(Date.now() / 1000),
): RedemptionBackstopLiveMetadata {
  return readRedemptionReserveEvidence(stablecoinId, snapshotMetadata, now).live;
}

function projectRedemptionMetadata(
  stablecoinId: string,
  snapshotMetadata: ReserveSnapshotMetadataRecord | null | undefined,
  now: number,
  parsedRedemptionTelemetry: ReturnType<typeof decodeLiveReserveRedemptionTelemetry>,
  admission: ReturnType<typeof evaluateCapacityAdmission>,
): RedemptionBackstopLiveMetadata {
  const metadata = snapshotMetadata?.metadata ?? {};
  const redemptionTelemetry: LiveReserveRedemptionTelemetry = parsedRedemptionTelemetry.status === "valid" ? parsedRedemptionTelemetry.telemetry : {};
  const redemptionTelemetryMalformed = parsedRedemptionTelemetry.status === "invalid";
  const hold = redemptionTelemetry.heldReading;
  const updatedAt = hold?.observedAt ?? snapshotMetadata?.fetchedAt ?? null;
  const trackedMeta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  const adapterKey = trackedMeta?.liveReservesConfig?.adapter ?? null;
  const adapterDefinition = adapterKey ? getLiveReserveAdapterMetadata(adapterKey) : null;
  const isFresh = updatedAt != null && Number.isSafeInteger(updatedAt) && updatedAt > 0 && updatedAt <= now &&
    now - updatedAt <= LIVE_RESERVE_FRESHNESS_SEC && (!hold || admission.eligible);
  const hasScoringEligibleFreshness = hasScoringEligibleLiveReserveFreshness(metadata, now);
  const { canUseDegradedSyncCapacity, hasBlockingWarnings, capacityNotes } =
    evaluateWarningPolicy(stablecoinId, snapshotMetadata, redemptionTelemetry);
  const telemetryCapacity = adapterDefinition?.redemptionTelemetry.capacity ?? "none";
  const telemetryFee = adapterDefinition?.redemptionTelemetry.fee ?? "none";
  const nestedCapacityUsd = redemptionTelemetry.capacityUsd ?? null;
  const nestedCapacityRatio = redemptionTelemetry.capacityRatioOfSupply ?? null;
  const nestedFeeBps = redemptionTelemetry.feeBps ?? null;
  const sourceTimestamp = redemptionTelemetry.sourceTimestamp ?? null;
  const settlementBoundUnproven = redemptionTelemetry.settlementBoundUnproven === true;
  const capacityKind = redemptionTelemetry.capacityKind ?? null;
  const freshnessKind = redemptionTelemetry.freshnessKind ?? null;
  const buyFeeBpsMin = parseTelemetryNumber(metadata, "buyFeeBpsMin", "Live buy-fee minimum bps", { min: 0, max: 10_000 });
  const buyFeeBpsMax = parseTelemetryNumber(metadata, "buyFeeBpsMax", "Live buy-fee maximum bps", { min: 0, max: 10_000 });
  const outputValuation = redemptionTelemetry.outputValuation;
  const config = getRedemptionBackstopConfig(stablecoinId);
  const outputValuationUnknownAsset =
    outputValuation != null &&
    outputValuation.basketWeights.some(
      (weight) => !WORKER_TRACKED_META_BY_ID.has(weight.assetId) && !config?.outputAssets?.includes(weight.assetId) &&
        !config?.unresolvedOutputAssetKeys?.includes(weight.assetId),
    );
  const outputValuationFuture =
    outputValuation != null &&
    outputValuation.observedAt > now + MAX_FUTURE_REDEMPTION_SOURCE_TIMESTAMP_SKEW_SEC;
  const sourceTimestampFuture =
    sourceTimestamp != null &&
    sourceTimestamp > now + MAX_FUTURE_REDEMPTION_SOURCE_TIMESTAMP_SKEW_SEC;
  const validSourceTimestamp = sourceTimestampFuture ? null : sourceTimestamp;
  const sameRunFreshness = freshnessKind === "same-run-onchain" || freshnessKind === "same-run-api";
  const evidenceObservedAt = validSourceTimestamp ?? (
    sameRunFreshness && updatedAt != null && Number.isFinite(updatedAt) && updatedAt >= 0 &&
    updatedAt <= now + MAX_FUTURE_REDEMPTION_SOURCE_TIMESTAMP_SKEW_SEC
      ? updatedAt
      : null
  );
  const verifiedSourceTimestampIssue =
    freshnessKind === "verified-source-timestamp"
      ? sourceTimestampFuture
        ? "future"
        : validSourceTimestamp == null
          ? "missing"
          : null
      : null;
  const capacityTelemetryInvalid = redemptionTelemetryMalformed;
  const feeTelemetryInvalid = redemptionTelemetryMalformed;
  const telemetryWarnings = [
    ...(hold && admission.eligible ? [
      `Redemption reading held after a failed probe (age ${now - hold.observedAt}s, limit ${hold.maxAgeSec}s)`,
    ] : []),
    ...(redemptionTelemetryMalformed ? ["Live redemption telemetry is malformed and was ignored"] : []),
    ...[buyFeeBpsMin, buyFeeBpsMax].flatMap((value) => value.warning ? [value.warning] : []),
  ];
  if (outputValuationUnknownAsset) {
    telemetryWarnings.push(
      "Live redemption output valuation contains an asset outside the reviewed route output set and was ignored",
    );
  } else if (outputValuationFuture) {
    telemetryWarnings.push("Live redemption output valuation has a future source timestamp and was ignored");
  }
  const resolvedRouteStatus = resolveRouteStatus(redemptionTelemetry);
  if (sourceTimestampFuture) {
    telemetryWarnings.push(
      `Live redemption source timestamp is ${sourceTimestamp! - now}s in the future and was ignored`,
    );
  }
  if (verifiedSourceTimestampIssue === "missing") {
    telemetryWarnings.push("Live redemption freshness is verified-source-timestamp without sourceTimestamp");
  }
  if (resolvedRouteStatus.warning) {
    telemetryWarnings.push(resolvedRouteStatus.warning);
  }
  const fallbackCapacityTelemetryAvailable =
    !capacityTelemetryInvalid && (nestedCapacityUsd != null || nestedCapacityRatio != null);
  const fallbackFeeTelemetryAvailable = !feeTelemetryInvalid && nestedFeeBps != null;
  const model = config?.capacityModel;
  const requiredOutputs = model?.kind === "reserve-sync-metadata" || model?.kind === "executable-observer"
    ? model.requiredOutputAssetKeys : undefined;
  const outputIdentityMissing = !!requiredOutputs?.length &&
    !matchesRedemptionOutputs(requiredOutputs, redemptionTelemetry.outputAssetKeys);
  // Missing output identity is absent evidence; a named different output is a contradiction.
  const routeOutputContradicted = outputIdentityMissing && (redemptionTelemetry.outputAssetKeys?.length ?? 0) > 0;
  const settlementBoundCapacityUnavailable = settlementBoundUnproven &&
    !(resolvedRouteStatus.routeStatus === "paused" && (nestedCapacityUsd ?? nestedCapacityRatio) === 0);
  const capacityRejectionReason: RedemptionCapacityRejectionReason | null = admission.rejectionReason ??
    (capacityTelemetryInvalid ? "malformed-telemetry" :
      !isFresh ? "stale" :
      snapshotMetadata?.syncStatus !== "ok" && !canUseDegradedSyncCapacity ? "degraded-snapshot" :
      hasBlockingWarnings ? "degraded-snapshot" :
      capacityKind && !SCOREABLE_REDEMPTION_CAPACITY_KINDS.has(capacityKind) ? "unsupported-capacity-kind" :
      verifiedSourceTimestampIssue === "missing" ? "missing-source-timestamp" :
      verifiedSourceTimestampIssue === "future" ? "future-source-timestamp" :
      !isRedemptionFreshnessAllowedByPolicy({ stablecoinId, freshnessKind, hasScoringEligibleFreshness }) ? "invalid-freshness" :
      outputIdentityMissing ? "route-output-identity-unobserved" :
      settlementBoundCapacityUnavailable ? "settlement-bound-unproven" :
      !fallbackCapacityTelemetryAvailable ? "redeemable-capacity-unobserved" : null);
  const capacityReason = admission.rejectionReason
    ? `Live redemption evidence rejected: ${admission.rejectionReason}`
    : outputIdentityMissing
      ? "Live redemption evidence does not bind the selected route output"
      : settlementBoundCapacityUnavailable
        ? "Live redemption settlement completion bound is unproven"
        : resolveCapacityReason({
    snapshotMetadata,
    isFresh,
    hasBlockingWarnings,
    hasScoringEligibleFreshness,
    telemetryCapacity,
    capacityTelemetryAvailable: fallbackCapacityTelemetryAvailable,
    capacityTelemetryInvalid,
    capacityKind,
    freshnessKind,
    verifiedSourceTimestampIssue,
    stablecoinId,
    canUseDegradedSyncCapacity,
  });
  const feeReason = admission.rejectionReason &&
    admission.rejectionReason !== "route-output-identity-unobserved" &&
    admission.rejectionReason !== "redeemable-capacity-unobserved"
    ? `Live redemption fee evidence rejected: ${admission.rejectionReason}`
    : resolveFeeReason({
    snapshotMetadata,
    isFresh,
    hasBlockingWarnings,
    hasScoringEligibleFreshness,
    telemetryFee,
    fallbackTelemetryAvailable: fallbackFeeTelemetryAvailable,
    feeTelemetryInvalid,
    stablecoinId,
  });
  const preserveEvidence = admission.eligible && isFresh && !hasBlockingWarnings && !redemptionTelemetryMalformed &&
    (snapshotMetadata?.syncStatus === "ok" || canUseDegradedSyncCapacity);
  // Rejected positive evidence must not erase an independently observed pause,
  // route impairment, daily limit, or asynchronous settlement constraint.
  const preserveRouteStatus = preserveEvidence ||
    (resolvedRouteStatus.routeStatus != null && resolvedRouteStatus.routeStatus !== "open");
  // An expired pause or impairment stays adverse (a failed refresh never
  // becomes a positive claim, R2), but its stale reason must not read as a
  // current observation; capacity stays unavailable via the rejection above.
  const adverseStatusStale = !preserveEvidence &&
    (resolvedRouteStatus.routeStatus === "paused" || resolvedRouteStatus.routeStatus === "degraded") &&
    (!isFresh || capacityRejectionReason === "stale" || capacityRejectionReason === "stale-source-timestamp");

  const outputAssetKeys = redemptionTelemetry.outputAssetKeys ?? null;
  return {
    updatedAt,
    ...(hold && preserveEvidence ? { heldReading: hold } : {}),
    isFresh,
    hasScoringEligibleFreshness,
    hasBlockingWarnings,
    capacityNotes: [...telemetryWarnings, ...capacityNotes],
    outputAssetKeys,
    ...(routeOutputContradicted ? { routeOutputContradicted: true } : {}),
    capacityConfidence:
      capacityTelemetryInvalid
        ? null
        : telemetryCapacity === "direct"
        ? "live-direct"
        : telemetryCapacity === "proxy"
          ? "live-proxy"
          : fallbackCapacityTelemetryAvailable
            ? "dynamic"
            : null,
    canUseCapacity: capacityReason == null && capacityRejectionReason == null,
    canUseFee: feeReason == null,
    capacityReason,
    capacityRejectionReason,
    feeReason,
    immediateRedeemableUsd: !preserveEvidence || settlementBoundCapacityUnavailable ? null : nestedCapacityUsd,
    immediateRedeemableRatio: !preserveEvidence || settlementBoundCapacityUnavailable ? null : nestedCapacityRatio,
    settlementBoundUnproven,
    capacityKind,
    freshnessKind,
    sourceTimestamp: validSourceTimestamp,
    evidenceObservedAt: preserveEvidence ? evidenceObservedAt : null,
    sourceUrls: redemptionTelemetry.sourceUrls ?? [],
    settlementDelaySec: redemptionTelemetry.settlementDelaySec ?? null,
    queueDepthUsd: redemptionTelemetry.queueDepthUsd ?? null,
    dailyLimitUsd: redemptionTelemetry.dailyLimitUsd ?? null,
    minRedeemUsd: redemptionTelemetry.minRedeemUsd ?? null,
    liveHolderEligibility: redemptionTelemetry.holderEligibility ?? null,
    ...(preserveEvidence && redemptionTelemetry.executionChain ? { executionChain: redemptionTelemetry.executionChain } : {}),
    ...(preserveEvidence && redemptionTelemetry.capacityValueBasis ? { capacityValueBasis: redemptionTelemetry.capacityValueBasis } : {}),
    sharedResourceKey: preserveEvidence ? coerceString(redemptionTelemetry.sharedResourceKey) : null,
    redemptionFeeBps: feeTelemetryInvalid ? null : nestedFeeBps,
    buyFeeBpsMin: buyFeeBpsMin.value,
    buyFeeBpsMax: buyFeeBpsMax.value,
    routeStatus: preserveRouteStatus ? resolvedRouteStatus.routeStatus : null,
    routeStatusSource: preserveRouteStatus ? resolvedRouteStatus.routeStatusSource : null,
    routeStatusReason: adverseStatusStale
      ? ADVERSE_ROUTE_STATUS_STALE_REASON
      : preserveRouteStatus ? resolvedRouteStatus.routeStatusReason : null,
    routeStatusReviewedAt: preserveRouteStatus ? resolvedRouteStatus.routeStatusReviewedAt : null,
    v9SfrxusdCrosschainRouteState:
      hasScoringEligibleFreshness &&
      !hasBlockingWarnings &&
      capacityReason == null
        ? parseAcceptedSfrxusdCrosschainV9RouteState(
            redemptionTelemetry.v9RouteAttempt,
          )
        : null,
    v9OutputValuation:
      outputValuation != null &&
      !outputValuationUnknownAsset &&
      !outputValuationFuture &&
      hasScoringEligibleFreshness &&
      !hasBlockingWarnings &&
      capacityReason == null
        ? outputValuation
        : null,
  };
}
