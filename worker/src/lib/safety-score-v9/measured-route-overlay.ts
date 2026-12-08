import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { EXIT_ROUTE_SCORING_TABLES } from "@shared/lib/exit-route-scoring";
import { outputFromAmmToken } from "@shared/lib/p4-exit-route-amm-simulation";
import {
  isQuoterV2MeasuredExecutionAdapter,
  isUniswapV4MeasuredExecutionAdapter,
  observationHistoryForProfile,
  REFERENCE_NOTIONAL_USD,
  type P4DexRoutePoolInput,
} from "@shared/lib/p4-exit-route-capability-policy";
import { validateMeasuredExecutionProfile } from "@shared/lib/p4-exit-route-measured-profile-validation";
import { ExitRouteObservationSchema, type ExitRouteObservation } from "@shared/types/exit-route";
import { canonicalExitRouteChain, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import {
  getDexMeasuredExecutionFreshnessMaxSec,
  isDexMeasuredExecutionObservationHistoryMature,
  type DexMeasuredExecutionPublicProfile,
} from "@shared/types/measured-execution";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { logWorkerEvent } from "../structured-log";
import { safeErrorMessage } from "../safe-error-message";
import type { LoadedDexMeasuredQuoteEvidence } from "../../cron/measured-execution/persistence";
import type { LoadedDexMeasuredQuote } from "../../cron/measured-execution/join";

/**
 * The measured-execution reads the overlay needs, injected by the cron caller (ADR-2: `worker/src/lib` never
 * value-imports `worker/src/cron`): the join's fail-closed reader of the latest published quote generation at
 * or before the clock, and its integrity/deployment admission of one loaded quote.
 */
export interface V9MeasuredRouteOverlaySources {
  loadEvidence: (clockSec: number) => Promise<LoadedDexMeasuredQuoteEvidence | null>;
  admitQuote: (
    quote: LoadedDexMeasuredQuote,
    nowSec: number,
  ) => { profile: DexMeasuredExecutionPublicProfile } | { issues: string[] };
}

/**
 * Provenance of the V9 capture's measured-route overlay. `routes` names every replaced observation with the
 * quote that replaced it; `expiredRouteCount` counts embedded measured routes already expired at the capture
 * clock, and `retained` the ones kept because no single admissible newer quote exists (with why).
 */
export interface V9MeasuredRouteOverlay {
  status: "not-needed" | "applied" | "unavailable";
  expiredRouteCount: number;
  quoteGenerationId: string | null;
  quotePublishedAt: number | null;
  routes: Array<{
    assetId: string;
    routeId: string;
    targetId: string;
    quoteGenerationId: string;
    previousWindowEndedAt: number;
    observationWindowEndedAt: number;
    quotedAt: number;
  }>;
  retained: Record<string, number>;
}

type OverlayRow = { exitRouteObservations?: readonly ExitRouteObservation[] | null };

function isUsdLeg(trackedAssetId: string | undefined): boolean {
  return trackedAssetId === undefined || ACTIVE_META_BY_ID.get(trackedAssetId)?.flags.pegCurrency === "USD";
}

type ChainContractScope = Extract<ExitRouteObservation["scope"], { kind: "chain-contract" }>;

/**
 * The chain-contract scope of a score-contributing single-quote DEX route whose embedded producer window is
 * past its budget, or null for every other route.
 */
function expiredMeasuredRouteScope(observation: ExitRouteObservation, clockSec: number): ChainContractScope | null {
  const history = observation.observationHistory;
  if (observation.routeFamily !== "dex-amm" ||
    observation.evidenceKind !== "measured-executable-depth" ||
    observation.confidence !== "high" ||
    observation.executionCertificate != null ||
    observation.scope.kind !== "chain-contract" ||
    history == null) return null;
  return clockSec - history.observationWindowEndedAt > getDexMeasuredExecutionFreshnessMaxSec() ? observation.scope : null;
}

function retain(overlay: V9MeasuredRouteOverlay, reason: string): void {
  overlay.retained[reason] = (overlay.retained[reason] ?? 0) + 1;
}

/**
 * Rebuild the measured fields of one embedded route from an admitted newer quote, exactly as the DEX producer
 * assembles them (`p4-exit-route-observation-assembly`): the conservative producer-history curve, its
 * reference point, the selected quote clock and the producer history itself. Route identity, scope, output,
 * evidence kind, adapter and common-mode keys stay the published route's own.
 */
function overlayObservation(
  embedded: ExitRouteObservation,
  profile: DexMeasuredExecutionPublicProfile,
  clockSec: number,
): ExitRouteObservation | string {
  const history = observationHistoryForProfile(profile);
  if (!history) return "history-missing";
  const embeddedEnd = embedded.observationHistory!.observationWindowEndedAt;
  if (history.observationWindowEndedAt <= embeddedEnd) return "not-newer";
  if (clockSec - history.observationWindowEndedAt > getDexMeasuredExecutionFreshnessMaxSec() ||
    history.observationWindowEndedAt > clockSec + 60) return "history-outside-budget";
  if (!isDexMeasuredExecutionObservationHistoryMature(history)) return "history-immature";
  const capacityCurve = history.conservativeCapacityCurve;
  const referencePoint = capacityCurve.find((point) =>
    point.requestedNotionalUsd === REFERENCE_NOTIONAL_USD &&
    point.maxCostBps === EXIT_ROUTE_SCORING_TABLES.request.maxCostBps);
  if (!referencePoint) return "reference-point-missing";
  const candidate: ExitRouteObservation = {
    ...embedded,
    requestedNotionalUsd: referencePoint.requestedNotionalUsd,
    maxCostBps: referencePoint.maxCostBps,
    executableUsd: referencePoint.executableUsd,
    completionRatio: referencePoint.completionRatio,
    observedAt: profile.quotedAt,
    freshnessSeconds: Math.max(0, clockSec - profile.quotedAt),
    capacityCurve,
    observationHistory: history,
  };
  const parsed = ExitRouteObservationSchema.safeParse(candidate);
  return parsed.success ? parsed.data : "invalid-observation";
}

/**
 * Decouples measured-route expiry from the hourly DEX publication (Decision A7). A single missed
 * `sync-dex-liquidity` publication otherwise leaves the capture's embedded measured routes expiring while the
 * measured-execution producer keeps quoting the same routes, holding the whole cohort. For each embedded route
 * already expired at the capture clock, the latest complete published quote generation at or before that clock
 * is searched for exactly one quote on the same route — tracked input asset, chain, physical pool, adapter and
 * output asset — that passes the join's integrity gates, the producer's pool-bound profile validation, and a
 * fresh, mature, strictly newer producer history; its real measured fields replace the expired ones. Only
 * single-quote quoter/v4 adapters on USD-referenced legs qualify (Curve packets and reference-market closure
 * valuation stay with the producer). Nothing is synthesized: an unreadable store, an ambiguous or rejected
 * quote leaves the embedded route, and its expiry witness, exactly as published.
 */
export async function overlayFreshMeasuredDexRoutes(input: {
  dexLiqMap: Record<string, OverlayRow>;
  clockSec: number;
  /** Absent: expired routes are counted and kept as `overlay-sources-unconfigured`. */
  sources?: V9MeasuredRouteOverlaySources;
}): Promise<V9MeasuredRouteOverlay> {
  const overlay: V9MeasuredRouteOverlay = {
    status: "not-needed", expiredRouteCount: 0, quoteGenerationId: null, quotePublishedAt: null, routes: [], retained: {},
  };
  const expired: Array<{ assetId: string; index: number; observation: ExitRouteObservation; scope: ChainContractScope }> = [];
  for (const [assetId, row] of Object.entries(input.dexLiqMap)) {
    (row.exitRouteObservations ?? []).forEach((observation, index) => {
      const scope = expiredMeasuredRouteScope(observation, input.clockSec);
      if (scope) expired.push({ assetId, index, observation, scope });
    });
  }
  overlay.expiredRouteCount = expired.length;
  if (expired.length === 0) return overlay;

  if (!input.sources) {
    overlay.status = "unavailable";
    overlay.retained["overlay-sources-unconfigured"] = expired.length;
    return overlay;
  }
  let evidence: LoadedDexMeasuredQuoteEvidence | null;
  try {
    evidence = await input.sources.loadEvidence(input.clockSec);
  } catch (error) {
    logWorkerEvent({ scope: "lib", level: "warn", event: "v9-capture-measured-route-overlay-failed",
      message: "Safety Score v9 capture kept the published measured DEX routes after the overlay failed",
      metadata: { error: safeErrorMessage(error) } });
    overlay.status = "unavailable";
    overlay.retained["overlay-failed"] = expired.length;
    return overlay;
  }
  if (!evidence || evidence.publishedAt > input.clockSec) {
    overlay.status = "unavailable";
    overlay.retained[evidence ? "quote-generation-after-capture-clock" : "quote-evidence-unavailable"] = expired.length;
    return overlay;
  }
  overlay.quoteGenerationId = evidence.quoteGenerationId;
  overlay.quotePublishedAt = evidence.publishedAt;

  // Candidate quotes per (asset, chain, physical pool, adapter); admission runs only for matched routes.
  const routeKey = (assetId: string, chain: string, poolId: string, adapterProfileId: string) =>
    [assetId, canonicalExitRouteChain(chain), canonicalExitRouteScopedKey(chain, poolId), adapterProfileId].join("|");
  const wanted = new Set(expired.map(({ assetId, observation, scope }) => routeKey(
    assetId, scope.chain, scope.contractOrPoolId, observation.adapterProfileId ?? "",
  )));
  const quotesByRoute = new Map<string, Array<{ targetId: string; quote: LoadedDexMeasuredQuote }>>();
  for (const [targetId, quote] of evidence.byTargetId) {
    const target = quote.quotedTarget;
    const key = routeKey(target.stablecoinId, target.chain, target.poolId, target.adapterProfileId);
    if (!wanted.has(key)) continue;
    const list = quotesByRoute.get(key) ?? [];
    list.push({ targetId, quote });
    quotesByRoute.set(key, list);
  }

  const replacements = new Map<string, Map<number, ExitRouteObservation>>();
  for (const { assetId, index, observation, scope } of expired) {
    const adapterProfileId = observation.adapterProfileId ?? "";
    if (!isQuoterV2MeasuredExecutionAdapter(adapterProfileId) && !isUniswapV4MeasuredExecutionAdapter(adapterProfileId)) {
      retain(overlay, "adapter-not-single-quote");
      continue;
    }
    const { chain, contractOrPoolId: physicalPoolId } = scope;
    const embeddedOutput = stableJsonStringifyV1(observation.output);
    const candidates = (quotesByRoute.get(routeKey(assetId, chain, physicalPoolId, adapterProfileId)) ?? [])
      .filter(({ quote }) => quote.status === "measured" &&
        stableJsonStringifyV1(outputFromAmmToken(chain, quote.quotedTarget.tokenOut)) === embeddedOutput);
    if (candidates.length !== 1) {
      retain(overlay, candidates.length === 0 ? "no-matching-quote" : "ambiguous-matching-quotes");
      continue;
    }
    const [{ targetId, quote }] = candidates;
    if (!isUsdLeg(quote.quotedTarget.tokenIn.trackedAssetId) || !isUsdLeg(quote.quotedTarget.tokenOut.trackedAssetId)) {
      retain(overlay, "non-usd-valuation-leg");
      continue;
    }
    const admitted = input.sources.admitQuote(quote, input.clockSec);
    if ("issues" in admitted) {
      retain(overlay, "quote-rejected");
      continue;
    }
    // The published route is the pool context: same chain, protocol and physical pool (the only pool fields
    // the validator reads besides TVL). Retained TVL is the quote's own (no newer pool snapshot exists), so
    // the capacity bound applies to the quoted pool.
    const pool: P4DexRoutePoolInput = {
      poolId: physicalPoolId,
      project: scope.protocol,
      chain,
      tvlUsd: admitted.profile.retainedTvlUsdAtQuote,
      symbol: "",
      poolType: "",
      source: "dl",
      extra: { measuredExecutionPhysicalPoolId: physicalPoolId },
    };
    if (validateMeasuredExecutionProfile(admitted.profile, { pool, stablecoinId: assetId, observedAt: input.clockSec }).length > 0) {
      retain(overlay, "profile-invalid-for-route");
      continue;
    }
    const replaced = overlayObservation(observation, admitted.profile, input.clockSec);
    if (typeof replaced === "string") {
      retain(overlay, replaced);
      continue;
    }
    const byIndex = replacements.get(assetId) ?? new Map<number, ExitRouteObservation>();
    byIndex.set(index, replaced);
    replacements.set(assetId, byIndex);
    overlay.routes.push({
      assetId,
      routeId: observation.routeId,
      targetId,
      quoteGenerationId: quote.quoteGenerationId,
      previousWindowEndedAt: observation.observationHistory!.observationWindowEndedAt,
      observationWindowEndedAt: replaced.observationHistory!.observationWindowEndedAt,
      quotedAt: replaced.observedAt,
    });
  }
  for (const [assetId, byIndex] of replacements) {
    const row = input.dexLiqMap[assetId]!;
    input.dexLiqMap[assetId] = {
      ...row,
      exitRouteObservations: row.exitRouteObservations!.map((observation, index) => byIndex.get(index) ?? observation),
    };
  }
  overlay.status = overlay.routes.length > 0 ? "applied" : "unavailable";
  return overlay;
}

const OVERLAY_METADATA_ROUTE_LIMIT = 20;

/** Bounded run-metadata projection: every count, and the first replaced routes by asset and route id. */
export function summarizeV9MeasuredRouteOverlay(overlay: V9MeasuredRouteOverlay) {
  const routes = [...overlay.routes].sort((a, b) =>
    a.assetId === b.assetId ? (a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0) : a.assetId < b.assetId ? -1 : 1);
  return {
    status: overlay.status,
    expiredRouteCount: overlay.expiredRouteCount,
    overlaidRouteCount: overlay.routes.length,
    quoteGenerationId: overlay.quoteGenerationId,
    quotePublishedAt: overlay.quotePublishedAt,
    retained: overlay.retained,
    routes: routes.slice(0, OVERLAY_METADATA_ROUTE_LIMIT),
    routesTruncated: routes.length > OVERLAY_METADATA_ROUTE_LIMIT,
  };
}
