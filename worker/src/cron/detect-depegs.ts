import type { WithheldSevereQuote } from "../lib/price-publish-policy";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import type { FxRateState } from "../lib/fx-rate-state";
import { CANARY_METADATA_BUDGET } from "../lib/canary-check-results";
import { logWorkerEventArgs } from "../lib/structured-log";
import { PSI_ELIGIBLE_META_BY_ID, PSI_HISTORICAL_IDS } from "@shared/lib/psi-eligible";
import { NominalPriceReferenceSchema } from "@shared/types/price";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { advanceDepegPriceCoverage } from "@shared/lib/depeg-price-coverage";
import { rowPriceCoverage } from "../lib/depeg-helpers";
import { throwIfAborted } from "../lib/abort";
import type { NativePegQuoteSession } from "../lib/native-peg-quotes";
import { decideDepegAsset, emitDepegDiagnostics } from "./depeg-detection/decision-engine";
import { hydrateDepegDetection, loadOpenEventPages } from "./depeg-detection/hydration";
import { detectionPrice, hasIncompatibleParityPrice, sourceObservationClock } from "../lib/peg-reference-admission/reference-policy";
import { MAX_OPEN_DEPEG_EVENTS } from "../lib/depeg-threshold-policy";
import { DepegPersistenceError, persistDepegCommands } from "./depeg-detection/persistence";
import { logOpenDepegEventLimitReached } from "../lib/depeg-helpers";
import {
  buildDuplicateOpenEventRepair,
  buildOrphanCloseRepair,
  type OrphanDepegRow,
} from "./depeg-detection/repair";
import type {
  DepegDetectionResult,
  DepegObservationCensus,
  DepegObservationOutcome,
  DepegPersistenceCommand,
  DepegPricingAsset,
} from "./depeg-detection/types";
import { DEPEG_CENSUS_UNAVAILABLE_ID_LIMIT } from "./depeg-detection/types";

const CENSUS_ELIGIBLE_IDS: readonly string[] = [...PSI_ELIGIBLE_META_BY_ID]
  .filter(([, meta]) => !meta.flags.navToken)
  .map(([id]) => id);

/**
 * Counts each eligible ID once (first row wins); IDs with no row are
 * `asset-absent`. Off-catalog historical members have no live price path, so
 * they are counted only when a row is supplied: their absence is expected and
 * must not leave every run incomplete. A missing active member still counts.
 */
function buildObservationCensus(
  outcomes: ReadonlyMap<string, DepegObservationOutcome>,
  nominalReferenceIds: ReadonlySet<string>,
  nonParityProtocolRedeemIds: ReadonlySet<string>,
  evaluatedAt: number,
): DepegObservationCensus {
  const unavailableAssets: NonNullable<DepegObservationCensus["unavailableAssets"]> = [];
  const census: DepegObservationCensus = {
    scope: "psi-non-nav-before-supply-floor",
    evaluatedAt,
    eligibleCount: 0,
    observedCount: 0,
    unavailableCount: 0,
    belowFloorCount: 0,
    reasonCounts: {},
  };
  for (const id of CENSUS_ELIGIBLE_IDS) {
    const supplied = outcomes.get(id);
    if (!supplied && PSI_HISTORICAL_IDS.has(id)) continue;
    census.eligibleCount++;
    const outcome = supplied ?? { kind: "unavailable", reason: "asset-absent" };
    if (outcome.kind === "observed") {
      census.observedCount++;
    } else if (outcome.kind === "below-floor") {
      census.belowFloorCount++;
    } else {
      census.unavailableCount++;
      census.reasonCounts[outcome.reason] = (census.reasonCounts[outcome.reason] ?? 0) + 1;
      // Every gap class names its assets (operators need `invalid-reference` and
      // `native-quote-unavailable` identities too); only primary-unusable gaps
      // can be acknowledged, so they sort first and survive the ID cap.
      unavailableAssets.push({
        id, reason: outcome.reason, reviewedNominalReference: nominalReferenceIds.has(id),
        ...(nonParityProtocolRedeemIds.has(id) && { observedNonParityProtocolRedeem: true }),
      });
    }
  }
  if (unavailableAssets.length > 0) {
    const acknowledgeableFirst = [
      ...unavailableAssets.filter((asset) => asset.reason === "primary-unusable"),
      ...unavailableAssets.filter((asset) => asset.reason !== "primary-unusable"),
    ];
    census.unavailableAssets = acknowledgeableFirst.slice(0, DEPEG_CENSUS_UNAVAILABLE_ID_LIMIT);
    census.unavailableIdsTruncated = unavailableAssets.length > DEPEG_CENSUS_UNAVAILABLE_ID_LIMIT;
  }
  return census;
}

/** Optional diagnostic samples never compete with coverage for the sync envelope. */
export function sampleDepegDeadBandNotices(notices: NonNullable<DepegObservationCensus["deadBandNotices"]>) {
  const deadBandNotices: typeof notices = [];
  let bytes = 2;
  for (const notice of notices) {
    const size = new TextEncoder().encode(JSON.stringify(notice)).byteLength + 1;
    if (deadBandNotices.length >= DEPEG_CENSUS_UNAVAILABLE_ID_LIMIT || bytes + size > CANARY_METADATA_BUDGET / 2) continue;
    deadBandNotices.push(notice);
    bytes += size;
  }
  return { deadBandNotices, deadBandNoticesShownCount: deadBandNotices.length,
    deadBandNoticesOmittedCount: notices.length - deadBandNotices.length };
}

export async function detectDepegEvents(
  db: D1Database,
  assets: DepegPricingAsset[],
  fxFallbackRates?: Record<string, number>,
  signal?: AbortSignal,
  coingeckoApiKey?: string | null,
  nativePegSession?: NativePegQuoteSession,
  detectionFxState?: FxRateState | null,
  withheldSevereQuotes?: ReadonlyMap<string, WithheldSevereQuote>,
  primaryPriceResults?: ReadonlyMap<string, import("./sync-stablecoins/enrich-prices-shared").PrimaryPriceResult>,
): Promise<DepegDetectionResult> {
  throwIfAborted(signal);
  if (primaryPriceResults) {
    const now = Math.floor(Date.now() / 1000);
    assets = assets.map((asset) => detectionPrice(asset, primaryPriceResults.get(asset.id), now));
  }
  const hydrated = await hydrateDepegDetection(
    db,
    assets,
    fxFallbackRates,
    signal,
    coingeckoApiKey,
    nativePegSession, detectionFxState,
  );

  const duplicateRepair = buildDuplicateOpenEventRepair(hydrated.openRows);
  const failures = new Map<string, Error>();
  function deferAssetFailures(error: unknown) {
    if (!(error instanceof DepegPersistenceError)) throw error;
    for (const [id, failure] of error.failures) failures.set(id, failure);
  }
  if (duplicateRepair.commands.length > 0) {
    throwIfAborted(signal);
    try {
      const operationCount = await persistDepegCommands(db, duplicateRepair.commands, undefined, signal);
      logWorkerEventArgs("handler", "info", `[depeg] Merged duplicate open events, ${operationCount} DB ops`);
    } catch (error) {
      // A failed batch rolled back its keeper, including any merged coverage.
      deferAssetFailures(error);
      for (const id of failures.keys()) duplicateRepair.openEvents.delete(id);
    }
  }

  // Track event IDs that are still legitimately open after this run.
  const seen = new Set<number>();
  // Track coins that are still part of the current PSI universe, even when a
  // partial upstream payload omits them entirely for this run.
  const trackedCoinIds = new Set<string>(PSI_ELIGIBLE_META_BY_ID.keys());
  const commands: DepegPersistenceCommand[] = [];
  const observations = new Map<string, DepegObservationOutcome>();
  const nominalReferenceIds = new Set<string>();
  const nonParityProtocolRedeemIds = new Set<string>();
  const deadBandNotices: NonNullable<DepegObservationCensus["deadBandNotices"]> = [];

  for (const asset of assets) {
    throwIfAborted(signal);
    if (failures.has(asset.id)) continue;
    const existing = duplicateRepair.openEvents.get(asset.id);
    const withheld = withheldSevereQuotes?.get(asset.id);
    const quarantine = !existing && withheld && (asset.price == null || asset.priceSource === "cached") &&
      withheld.observedAt != null && withheld.observedAtMode === "upstream" &&
      withheld.observedAt <= hydrated.now && hydrated.now - withheld.observedAt <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC
      ? withheld : null;
    const decision = decideDepegAsset({
      now: hydrated.now,
      asset: quarantine ? { ...asset, price: quarantine.price, priceSource: quarantine.source,
        priceConfidence: "low", priceObservedAt: quarantine.observedAt, priceObservedAtMode: quarantine.observedAtMode,
        agreeSources: [quarantine.source], ...(quarantine.upstreamKeys && { upstreamKeys: [...quarantine.upstreamKeys] }) } : asset,
      meta: PSI_ELIGIBLE_META_BY_ID.get(asset.id),
      existing,
      pegRates: hydrated.pegRates,
      pegRateSources: hydrated.pegRateSources,
      pegRateCounts: hydrated.pegRateCounts,
      referenceContext: hydrated.referenceContext,
      dexRow: hydrated.dexPriceRows.get(asset.id),
      protocolSources: hydrated.dexPriceSources.get(asset.id),
      challengerPools: hydrated.dexPoolChallengers.get(asset.id),
      challengersUnreadable: hydrated.unreadableChallengerCoins.has(asset.id),
      nativePegQuote: hydrated.nativePegQuotes.get(asset.id),
    });

    if (decision.trackedCoinId) {
      trackedCoinIds.add(decision.trackedCoinId);
    }
    if (decision.observation && !observations.has(asset.id)) {
      observations.set(asset.id, decision.observation);
      if (!isObservedPrice(asset) && NominalPriceReferenceSchema.safeParse(asset.nominalPriceReference).success) {
        nominalReferenceIds.add(asset.id);
      }
      if (decision.observation.kind === "unavailable" && decision.observation.reason === "primary-unusable"
        && asset.id === "susd-solayer" && asset.priceSource === "protocol-redeem") {
        const observedAt = sourceObservationClock(asset);
        if (observedAt != null && observedAt <= hydrated.now && asset.price != null
          && Number.isFinite(asset.price) && asset.price > 0 && hasIncompatibleParityPrice(asset)) {
          nonParityProtocolRedeemIds.add(asset.id);
        }
      }
    }
    for (const eventId of decision.seenEventIds) {
      seen.add(eventId);
    }
    if (decision.deadBandNotice) deadBandNotices.push(decision.deadBandNotice);
    emitDepegDiagnostics(decision.diagnostics);
    if (existing && decision.priceCoverage) {
      commands.push({ type: "record-price-coverage", id: existing.id, coverage: decision.priceCoverage,
        referenceHold: decision.referenceHold, admittedCoverage: decision.admittedCoverage });
    }
    for (const command of decision.commands) {
      if (command.type === "upsert-pending") {
        if (hydrated.openRowsLimitReached && !existing) continue;
        if (quarantine) {
          if (command.payload.price !== quarantine.price || command.payload.direction !== "below") continue;
          command.payload.pendingClass = "withheld-severe";
        }
      }
      commands.push(command);
    }
  }

  const census = buildObservationCensus(observations, nominalReferenceIds, nonParityProtocolRedeemIds, hydrated.now);
  if (deadBandNotices.length > 0) Object.assign(census, sampleDepegDeadBandNotices(deadBandNotices));

  // Entirely omitted assets are coverage gaps too; keeping the lifecycle open
  // must never extend the last trusted off-peg interval.
  const presentAssetIds = new Set(assets.map((asset) => asset.id));
  for (const row of duplicateRepair.openEvents.values()) {
    if (presentAssetIds.has(row.stablecoin_id)) continue;
    if (row.recovery_first_seen_at != null || row.recovery_primary_first_seen_at != null) {
      commands.push({ type: "clear-recovery", id: row.id });
    }
    const previous = rowPriceCoverage(row);
    const coverage = advanceDepegPriceCoverage(previous, hydrated.now, "blind");
    if (coverage === previous && row.reference_hold_json == null) continue;
    commands.push({
      type: "record-price-coverage",
      id: row.id,
      coverage,
    });
  }

  // Execute main loop statements before orphan cleanup.
  if (commands.length > 0) {
    throwIfAborted(signal);
    const operationCount = await persistDepegCommands(db, commands, hydrated.now, signal).catch(deferAssetFailures);
    if (operationCount != null) logWorkerEventArgs("handler", "info", `[depeg] Wrote ${operationCount} depeg event updates`);
  }

  // Close orphaned open events: events that remain open but were not
  // processed during this run (e.g., coin removed from tracked list,
  // or skipped by detection logic due to missing price/low supply).
  throwIfAborted(signal);
  const orphanRows = await loadOpenEventPages<OrphanDepegRow>(db.prepare(
    "SELECT id, stablecoin_id, started_at FROM depeg_events WHERE ended_at IS NULL AND +id > ? ORDER BY +id LIMIT ?",
  ), signal);

  // Without a live close/delete, persistence keys updates by event ID. Protect the whole asset.
  if (failures.size) {
    for (const row of orphanRows) {
      if (failures.has(row.stablecoin_id) || failures.has(`event:${row.id}`)) trackedCoinIds.add(row.stablecoin_id);
    }
  }
  const orphanRepair = buildOrphanCloseRepair({
    rows: orphanRows,
    seenEventIds: seen,
    syncStart: hydrated.syncStart,
    trackedCoinIds,
    now: hydrated.now,
  });
  emitDepegDiagnostics(orphanRepair.diagnostics);
  if (orphanRepair.commands.length > 0) {
    throwIfAborted(signal);
    const operationCount = await persistDepegCommands(db, orphanRepair.commands, undefined, signal).catch(deferAssetFailures);
    if (operationCount != null) logWorkerEventArgs("handler", "info", `[depeg] Closed ${operationCount} orphaned depeg events`);
  }
  if (failures.size) throw new DepegPersistenceError(failures);
  if (hydrated.openRowsLimitReached || orphanRows.length >= MAX_OPEN_DEPEG_EVENTS) {
    if (!hydrated.openRowsLimitReached) logOpenDepegEventLimitReached("orphan-cleanup");
    return { status: "held", reason: "depeg-open-event-limit-reached", census };
  }
  return { status: "completed", census };
}
