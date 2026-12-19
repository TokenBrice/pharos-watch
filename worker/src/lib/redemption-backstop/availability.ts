import { projectCurrentPegDeviation } from "@shared/lib/current-peg-projection";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC, PAR_ROUNDOFF_BPS } from "@shared/lib/depeg-config";
import { currentAdmissionUnavailableReason } from "@shared/lib/reference-admission";
import { createCurrentPegReader } from "../current-peg-observations";
import { formatIsoDate } from "@shared/lib/format";
import { normalizePegType } from "@shared/lib/peg-rates";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { REDEMPTION_SEVERE_ACTIVE_DEPEG_BPS } from "@shared/lib/report-card-active-depeg";
import { WORKER_ACTIVE_META_BY_ID, WORKER_ACTIVE_STABLECOINS, WORKER_TRACKED_META_BY_ID, type WorkerRuntimeStablecoinMeta } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getRedemptionBackstopConfig, type RedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { hasUnusedLiveRedemptionTelemetry } from "@shared/lib/redemption-backstop-configs/policies";
import { ReferenceAdmissionSchema } from "@shared/types/reference-admission";
import type { StablecoinData } from "@shared/types/supply";
import type { RedemptionRouteStatus, RedemptionRouteStatusSource } from "@shared/types/redemption";
import { LiveReserveRedemptionOutputValuationSchema, type LiveReserveRedemptionOutputValuation } from "@shared/types/live-reserves";
import type { ReserveSnapshotMetadataRecord } from "../live-reserves/store";
import { resolveRedemptionReserveEvidence, type RedemptionReserveEvidence } from "./live-metadata";

import { classifyPrimaryDepegTrust } from "../depeg-trust-policy";

export { formatIsoDate as formatUtcDate } from "@shared/lib/format";

export interface ActiveDepegAvailabilityRow {
  stablecoin_id: string;
  direction: "below";
  started_at: number;
}

export interface RedemptionCurrentDepegObservation {
  currentDeviationBps: number;
}

interface MarketIncident {
  routeStatus: Extract<RedemptionRouteStatus, "degraded" | "unknown">;
  routeStatusSource: Extract<RedemptionRouteStatusSource, "market-implied">;
  routeStatusReason: string;
  routeStatusReviewedAt: string;
  activeDepegBps?: number;
  activeDepegStartedAt: number;
  activeDepegDirection: "below";
}

export interface RedemptionRouteAvailability extends MarketIncident {
  /** A severe payout incident takes precedence. An uncertain one cannot weaken a severe own incident. */
  ownAssetIncident?: MarketIncident;
  outputImpairedShare?: number;
  outputImpairedDependencyId?: string;
}

export interface EvaluatedOpenIncident {
  row: ActiveDepegAvailabilityRow;
  state: "severe" | "non-severe" | "uncertain";
  currentDeviationBps?: number;
}

export function buildRedemptionCurrentDepegObservationMap(options: {
  peggedAssets: StablecoinData[];
  fxFallbackRates?: Record<string, number>;
  fxReferenceObservations?: unknown;
  stablecoinsGenerationAt: number | null;
  now: number;
}): Map<string, RedemptionCurrentDepegObservation> {
  const { peggedAssets, stablecoinsGenerationAt, now } = options;
  const result = new Map<string, RedemptionCurrentDepegObservation>();
  if (
    stablecoinsGenerationAt == null ||
    !Number.isFinite(stablecoinsGenerationAt) ||
    stablecoinsGenerationAt > now ||
    now - stablecoinsGenerationAt > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC
  ) {
    return result;
  }

  const readPeg = createCurrentPegReader({ ...options, asOf: stablecoinsGenerationAt });
  for (const asset of peggedAssets) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
    const quoteObservedAt = asset.priceObservedAt === undefined ? asset.priceUpdatedAt : asset.priceObservedAt;
    if (
      !meta || meta.flags.navToken ||
      typeof quoteObservedAt !== "number" ||
      !Number.isSafeInteger(quoteObservedAt) ||
      quoteObservedAt <= 0 ||
      quoteObservedAt > now ||
      now - quoteObservedAt > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC ||
      asset.priceSource === "cached" ||
      classifyPrimaryDepegTrust(asset, now) !== "authoritative"
    ) {
      continue;
    }

    const pegType = normalizePegType(asset.pegType);
    const registryPegType = normalizePegType(pegTypeFromCurrency(meta.flags.pegCurrency));
    if (registryPegType != null && registryPegType !== pegType) continue;
    const peg = readPeg(asset);
    const deviation = projectCurrentPegDeviation(peg, registryPegType === "peggedUSD", asset.priceObservedAt);
    if (!peg || deviation == null) continue;
    if (peg.referenceAdmission === undefined) {
      result.set(asset.id, { currentDeviationBps: deviation });
      continue;
    }

    const admission = ReferenceAdmissionSchema.safeParse(peg.referenceAdmission);
    if (
      admission.data?.status === "admitted" &&
      peg.pegReference?.source === admission.data.kind && peg.pegReference.asOf === admission.data.referenceObservedAtSec &&
      currentAdmissionUnavailableReason(admission.data, meta.flags.pegCurrency,
        asset.priceObservedAtMode === "upstream" ? asset.priceObservedAt : null, now) == null
    ) {
      result.set(asset.id, { currentDeviationBps: deviation });
    }
  }

  return result;
}

function getTrackedSymbol(stablecoinId: string): string {
  return WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.symbol ?? stablecoinId;
}

function addDependencyWeight(
  weights: Map<string, number | null>,
  stablecoinId: string | null | undefined,
  weight: number,
  selfId: string,
): void {
  if (!stablecoinId || stablecoinId === selfId || weight <= 0 || !Number.isFinite(weight)) return;
  weights.set(stablecoinId, Math.max(weights.get(stablecoinId) ?? 0, Math.min(1, weight)));
}

type PayoutWeights = Pick<LiveReserveRedemptionOutputValuation, "basketWeights">;

function currentPayoutWeights(
  id: string,
  snapshot: ReserveSnapshotMetadataRecord | undefined,
  now: number,
  evidence?: RedemptionReserveEvidence,
): PayoutWeights | null {
  const { live } = resolveRedemptionReserveEvidence(id, snapshot, now, evidence);
  const inventory = snapshot?.metadata.redemption?.basketWeights;
  if (id === "deuro-deuro" && inventory !== undefined) {
    // On-chain face amounts have their own clock. Missing FX withholds USD
    // capacity without invalidating the independently observed inventory.
    const observedAt = live.evidenceObservedAt;
    if (live.freshnessKind !== "same-run-onchain" || observedAt == null || observedAt > now ||
        now - observedAt > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC ||
        (!live.canUseCapacity && live.capacityRejectionReason !== "redeemable-capacity-unobserved")) return null;
    const weights = LiveReserveRedemptionOutputValuationSchema.shape.basketWeights.safeParse(inventory);
    return weights.success ? { basketWeights: weights.data } : null;
  }

  const valuation = live.v9OutputValuation;
  return valuation && valuation.observedAt <= now && now - valuation.observedAt <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC
    ? valuation : null;
}

export function resolveOutputDependencyWeights(
  meta: Pick<WorkerRuntimeStablecoinMeta, "id" | "variantOf" | "pegReferenceId" | "reserves" | "dependencies">,
  config: RedemptionBackstopConfig,
  payout?: PayoutWeights | null,
): { weights: Map<string, number | null>; reserveDerived: boolean } {
  const weights = new Map<string, number | null>();
  const reviewedOutputs = config.outputAssets?.length ? config.outputAssets : config.unresolvedOutputAssetKeys;
  if (reviewedOutputs?.length) {
    // Null preserves a reviewed identity without inventing a payout proportion.
    const payoutWeights = payout?.basketWeights;
    const completeWeights = payoutWeights?.length === reviewedOutputs.length &&
      reviewedOutputs.every((id) => payoutWeights.some((entry) => entry.assetId === id));
    for (const id of reviewedOutputs) {
      if (id === meta.id) continue;
      const weight = config.outputAssetType === "stable-single" && reviewedOutputs.length === 1
        ? 1
        : completeWeights ? payoutWeights!.find((entry) => entry.assetId === id)!.weight : null;
      if (weight === null || weight > 0) weights.set(id, weight);
    }
    return { weights, reserveDerived: false };
  }

  if (meta.variantOf) addDependencyWeight(weights, meta.variantOf, 1, meta.id);
  if (meta.pegReferenceId && meta.pegReferenceId !== meta.variantOf) {
    addDependencyWeight(weights, meta.pegReferenceId, 1, meta.id);
  }

  if (weights.size > 0) return { weights, reserveDerived: false };
  if (config.routeFamily === "offchain-issuer") return { weights, reserveDerived: false };

  for (const reserve of meta.reserves ?? []) {
    addDependencyWeight(weights, reserve.coinId, reserve.pct / 100, meta.id);
  }
  for (const dependency of meta.dependencies ?? []) {
    addDependencyWeight(weights, dependency.id, dependency.weight, meta.id);
  }

  return { weights, reserveDerived: true };
}

export interface OutputDependencyImpairmentEvaluation {
  evidenceState: "severe" | "uncertain";
  incidentRow: ActiveDepegAvailabilityRow;
  dependencyId: string;
  currentDeviationBps?: number;
  outputImpairedShare?: number;
  /** True when the configured output dependency weights sum above 1.0 (over-leveraged composition). */
  overLeveragedComposition: boolean;
}

export function evaluateOutputDependencyImpairment(
  weights: ReadonlyMap<string, number | null>,
  incidentsById: ReadonlyMap<string, EvaluatedOpenIncident>,
): OutputDependencyImpairmentEvaluation | null {
  let severeIncident: EvaluatedOpenIncident | null = null;
  let severeDependencyId: string | null = null;
  let uncertainIncident: EvaluatedOpenIncident | null = null;
  let uncertainDependencyId: string | null = null;
  let uncertainWeight = 0;
  let impairedShare = 0;
  let totalWeight = 0;
  let impairedShareKnown = true;
  for (const [dependencyId, weight] of weights) {
    if (weight !== null) totalWeight += weight;
    const incident = incidentsById.get(dependencyId);
    if (!incident || incident.state === "non-severe") continue;
    if (incident.state === "uncertain") {
      if (uncertainIncident == null || (weight ?? 0) > uncertainWeight) {
        uncertainIncident = incident;
        uncertainDependencyId = dependencyId;
        uncertainWeight = weight ?? 0;
      }
      continue;
    }

    if (weight === null) impairedShareKnown = false;
    else impairedShare += weight;
    if (
      severeIncident == null ||
      Math.abs(incident.currentDeviationBps ?? 0) > Math.abs(severeIncident.currentDeviationBps ?? 0)
    ) {
      severeIncident = incident;
      severeDependencyId = dependencyId;
    }
  }

  const overLeveragedComposition = totalWeight > 1 + 1e-9;
  if (severeIncident && severeDependencyId) {
    return {
      evidenceState: "severe",
      incidentRow: severeIncident.row,
      dependencyId: severeDependencyId,
      currentDeviationBps: severeIncident.currentDeviationBps,
      ...(impairedShareKnown ? { outputImpairedShare: Math.min(1, Math.max(0, impairedShare)) } : {}),
      overLeveragedComposition,
    };
  }
  if (uncertainIncident && uncertainDependencyId) {
    return {
      evidenceState: "uncertain",
      incidentRow: uncertainIncident.row,
      dependencyId: uncertainDependencyId,
      overLeveragedComposition,
    };
  }
  return null;
}

export async function loadSevereActiveDepegAvailabilityMap(
  db: D1Database,
  routeStatusReviewedAt: string,
  currentObservationsById: ReadonlyMap<string, RedemptionCurrentDepegObservation>,
  reserveEvidence?: {
    metadataById: ReadonlyMap<string, ReserveSnapshotMetadataRecord>;
    evidenceFor?: (id: string) => { observation: RedemptionReserveEvidence } | null;
    now: number;
  },
): Promise<Map<string, RedemptionRouteAvailability>> {
  const rows = await db
    .prepare(
      `SELECT stablecoin_id, direction, started_at
         FROM depeg_events
        WHERE ended_at IS NULL
          AND source = 'live'`,
    )
    .all<ActiveDepegAvailabilityRow>();

  const result = new Map<string, RedemptionRouteAvailability>();
  const incidentsById = new Map<string, EvaluatedOpenIncident>();
  for (const row of rows.results ?? []) {
    if (row.direction !== "below") continue;

    const currentObservation = currentObservationsById.get(row.stablecoin_id);
    const state = currentObservation == null
      ? "uncertain"
      : currentObservation.currentDeviationBps <= -REDEMPTION_SEVERE_ACTIVE_DEPEG_BPS + PAR_ROUNDOFF_BPS
        ? "severe"
        : "non-severe";
    const incident: EvaluatedOpenIncident = {
      row,
      state,
      ...(currentObservation ? { currentDeviationBps: currentObservation.currentDeviationBps } : {}),
    };
    incidentsById.set(row.stablecoin_id, incident);

    if (state === "non-severe") continue;
    if (state === "severe") {
      const activeDepegBps = Math.round(Math.abs(currentObservation!.currentDeviationBps));
      result.set(row.stablecoin_id, {
        routeStatus: "degraded",
        routeStatusSource: "market-implied",
        routeStatusReason:
          `Open downside depeg incident started ${formatIsoDate(row.started_at)}; fresh authoritative current deviation is ${Math.round(currentObservation!.currentDeviationBps)} bps, so static redemption availability cannot score.`,
        routeStatusReviewedAt,
        activeDepegBps,
        activeDepegStartedAt: row.started_at,
        activeDepegDirection: "below",
      });
      continue;
    }

    result.set(row.stablecoin_id, {
      routeStatus: "unknown",
      routeStatusSource: "market-implied",
      routeStatusReason:
        `Open downside depeg incident started ${formatIsoDate(row.started_at)}, but no admitted authoritative deviation within ${DEPEG_PRIMARY_PRICE_MAX_AGE_SEC} seconds establishes present route availability; redemption score withheld.`,
      routeStatusReviewedAt,
      activeDepegStartedAt: row.started_at,
      activeDepegDirection: "below",
    });
  }

  for (const meta of WORKER_ACTIVE_STABLECOINS) {
    const config = getRedemptionBackstopConfig(meta.id);
    if (!config) continue;

    const payout = reserveEvidence && config.outputAssetType === "stable-basket" &&
      (config.capacityModel.kind === "reserve-sync-metadata" || !hasUnusedLiveRedemptionTelemetry(meta.id))
      ? currentPayoutWeights(meta.id, reserveEvidence.metadataById.get(meta.id), reserveEvidence.now,
          reserveEvidence.evidenceFor?.(meta.id)?.observation)
      : null;
    const { weights: outputDependencyWeights, reserveDerived } = resolveOutputDependencyWeights(meta, config, payout);
    const evaluation = evaluateOutputDependencyImpairment(outputDependencyWeights, incidentsById);
    if (!evaluation) continue;

    const { incidentRow, dependencyId } = evaluation;
    const ownAssetIncident = result.get(meta.id);
    const dependencySymbol = getTrackedSymbol(dependencyId);
    const isParentImpairment = meta.variantOf === dependencyId || meta.pegReferenceId === dependencyId;
    if (evaluation.evidenceState === "uncertain") {
      const uncertaintyReason =
        `Output asset uncertainty: ${isParentImpairment ? "parent " : ""}${dependencySymbol} has an open downside depeg incident started ${formatIsoDate(incidentRow.started_at)}, but no admitted authoritative deviation within ${DEPEG_PRIMARY_PRICE_MAX_AGE_SEC} seconds establishes output availability; redemption score withheld.`;
      if (ownAssetIncident?.routeStatus === "degraded") {
        // Keep the confirmed severe own-asset verdict instead of downgrading it
        // to unknown, while still blocking a live-open override via the output dependency.
        result.set(meta.id, {
          ...ownAssetIncident,
          routeStatusReason: `${ownAssetIncident.routeStatusReason} ${uncertaintyReason}`,
          outputImpairedDependencyId: dependencyId,
        });
        continue;
      }
      result.set(meta.id, {
        ...(ownAssetIncident ? { ownAssetIncident } : {}),
        routeStatus: "unknown",
        routeStatusSource: "market-implied",
        routeStatusReason: uncertaintyReason,
        routeStatusReviewedAt,
        activeDepegStartedAt: incidentRow.started_at,
        activeDepegDirection: "below",
        outputImpairedDependencyId: dependencyId,
      });
      continue;
    }

    const activeDepegBps = Math.round(Math.abs(evaluation.currentDeviationBps!));
    const outputImpairedShare = evaluation.outputImpairedShare;
    const impairedOutputDescription = outputImpairedShare === undefined
      ? "the reviewed payout includes this impaired asset, but its share is unquantified because admitted payout weights are unavailable"
      : `${Math.round(outputImpairedShare * 100)}% of modeled route output is impaired`;
    const overLeveragedMarker =
      reserveDerived && evaluation.overLeveragedComposition
        ? " Modeled output dependency weights sum above 100% of supply (over-leveraged composition); the impaired output share is clamped at 100%."
        : "";
    result.set(meta.id, {
      ...(ownAssetIncident ? { ownAssetIncident } : {}),
      routeStatus: "degraded",
      routeStatusSource: "market-implied",
      routeStatusReason:
        (isParentImpairment
          ? `Output asset impairment: parent ${dependencySymbol} has a fresh authoritative current downside deviation of ${activeDepegBps} bps on an incident started ${formatIsoDate(incidentRow.started_at)}; wrapper redemption score withheld.${outputImpairedShare === undefined ? ` ${impairedOutputDescription}.` : ""}`
          : `Output asset impairment: ${dependencySymbol} has a fresh authoritative current downside deviation of ${activeDepegBps} bps on an incident started ${formatIsoDate(incidentRow.started_at)}; ${impairedOutputDescription} and the redemption score is withheld.`) +
        overLeveragedMarker,
      routeStatusReviewedAt,
      activeDepegBps,
      activeDepegStartedAt: incidentRow.started_at,
      activeDepegDirection: "below",
      ...(outputImpairedShare === undefined ? {} : { outputImpairedShare }),
      outputImpairedDependencyId: dependencyId,
    });
  }

  return result;
}
