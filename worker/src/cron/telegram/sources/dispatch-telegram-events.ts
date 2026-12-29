import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { classifyDepegClosure, isDepegRecovery } from "@shared/lib/depeg-closure";
import { isNativePegEvent } from "@shared/lib/depeg-quote-domain";
import { admittedDepegRecoveryAt } from "../../../lib/tape-projectors/depeg";
import { reviewedDepegDisputeSql } from "@shared/data/depegs/reviewed-depeg-disposition-sql";
import { crossesTelegramDepegWorseningStep } from "@shared/lib/telegram-delivery-policy";
import type { SafetyScorePublicationIdentity } from "@shared/types/safety-score-publication";
import { runWithOverloadRetry, type OverloadRetryOptions } from "../../../lib/d1-overload-retry";
import { throwIfAborted } from "../../../lib/abort";
import { logWorkerEvent } from "../../../lib/structured-log";
import { buildInClause, chunkArray } from "../../../lib/db";
import { TELEGRAM_DEPEG_STEPS } from "@shared/lib/telegram-alert-vocabulary";
import {
  type DepegAlertPayload,
  type DepegResolved,
  type DepegWorsening,
} from "../../../telegram/common/alerts-formatting";
import { buildAlertContextLines } from "./telegram-alert-context";
import { projectDepegPeakBasis, projectDepegPeakPrice, type ActiveDepegRow, type DepegSnapshot } from "./telegram-alert-snapshots";
import { prepareDispatchChangeLogStatements } from "./telegram-change-log-detection";
import {
  buildReserveTransitions,
  buildSafetyChanges,
  planDewsAlerts,
} from "./telegram-alert-changes";
import {
  addSafetyReasonLines,
  type SafetyChangeWithExplain,
} from "./telegram-alert-safety-reasons";
import {
  type buildDispatchSnapshotState,
  type loadDispatchSourceData,
} from "../dispatch/dispatch-telegram-state";

type DispatchSourceData = Awaited<ReturnType<typeof loadDispatchSourceData>>;
type DispatchSnapshotState = ReturnType<typeof buildDispatchSnapshotState>;
type ClosedDepegResolutionRow = Parameters<typeof admittedDepegRecoveryAt>[0] & Pick<ActiveDepegRow, "peak_quote_domain"> & {
  event_id: number;
  stablecoin_id: string;
  symbol: string;
  peak_deviation_bps: number;
  started_at: number;
  ended_at: number;
  recovery_price: number | null;
  peg_reference: number;
  close_reason: string | null;
};

export interface TelegramDispatchEvents {
  dewsChanges: ReturnType<typeof planDewsAlerts>["changes"];
  depegTriggered: DepegAlertPayload[];
  depegResolved: DepegResolved[];
  depegWorsening: DepegWorsening[];
  safetyChanges: SafetyChangeWithExplain[];
  reservePromoted: ReturnType<typeof buildReserveTransitions>;
  suppressedMethodologyChanges: number;
  dewsIds: string[];
  depegIds: string[];
  safetyIds: string[];
  safetyScoreIdentity?: SafetyScorePublicationIdentity | null;
  reserveIds: string[];
}

export type TelegramFanoutPlanEvents = Pick<
  TelegramDispatchEvents,
  | "dewsChanges"
  | "depegTriggered"
  | "depegResolved"
  | "depegWorsening"
  | "safetyChanges"
  | "safetyScoreIdentity"
  | "reservePromoted"
>;

export function summarizeTelegramDispatchEvents(events: TelegramDispatchEvents) {
  const transitionCounts = {
    dews: events.dewsChanges.length,
    depegTriggered: events.depegTriggered.length,
    depegResolved: events.depegResolved.length,
    depegWorsening: events.depegWorsening.length,
    safety: events.safetyChanges.length,
    reserve: events.reservePromoted.length,
  };
  return {
    total: Object.values(transitionCounts).reduce((total, count) => total + count, 0),
    transitionCounts,
    eventsDetected: {
      dews: transitionCounts.dews,
      depeg:
        transitionCounts.depegTriggered +
        transitionCounts.depegResolved +
        transitionCounts.depegWorsening,
      depegTriggered: transitionCounts.depegTriggered,
      depegResolved: transitionCounts.depegResolved,
      depegWorsening: transitionCounts.depegWorsening,
      safety: transitionCounts.safety,
      reserve: transitionCounts.reserve,
      suppressedMethodologyChanges: events.suppressedMethodologyChanges,
    },
  };
}

export function activeTelegramEventFamilies(events: TelegramDispatchEvents): string[] {
  const { eventsDetected } = summarizeTelegramDispatchEvents(events);
  return [
    eventsDetected.dews > 0 ? "dews" : null,
    eventsDetected.depeg > 0 ? "depeg" : null,
    eventsDetected.safety > 0 ? "safety" : null,
    eventsDetected.reserve > 0 ? "reserve" : null,
  ].filter((family): family is string => family != null);
}

export function toTelegramFanoutPlanEvents(
  events: TelegramDispatchEvents,
): TelegramFanoutPlanEvents {
  return {
    dewsChanges: events.dewsChanges,
    depegTriggered: events.depegTriggered,
    depegResolved: events.depegResolved,
    depegWorsening: events.depegWorsening,
    safetyChanges: events.safetyChanges,
    safetyScoreIdentity: events.safetyScoreIdentity ?? null,
    reservePromoted: events.reservePromoted,
  };
}

export function countSuppressedSafetyChangesAtSeed(
  snapshotState: DispatchSnapshotState,
  getSymbol: (stablecoinId: string, fallback?: string) => string,
): number {
  return snapshotState.safetySnapshotNeedsSeed
    ? buildSafetyChanges(
        snapshotState.currentSafetySnapshot,
        snapshotState.previousSafetySnapshot ?? {},
        getSymbol,
        snapshotState.nowSec,
      ).changes.length
    : 0;
}

/**
 * Same-family supersession: when the incident's effective fragment moves to a
 * new event, the baseline follows it silently (no new-depeg, no recovery). The
 * family is the canonical incident key, read through the append-only link
 * table. A failed read throws so the run retries instead of announcing a new
 * episode (R2). Distinct families keep the closed-episode recovery path, and a
 * reviewed false positive never reaches the active rows, so it retires without
 * a recovery notice.
 */
async function transferSameFamilyDepegBaselines(
  db: D1Database,
  previousSnapshot: DepegSnapshot,
  currentRowByStablecoinId: ReadonlyMap<string, DispatchSourceData["activeDepegRows"][number]>,
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<DepegSnapshot> {
  const transfers = Object.entries(previousSnapshot).flatMap(([stablecoinId, previous]) => {
    const current = currentRowByStablecoinId.get(stablecoinId);
    return previous.eventId != null && current && current.event_id !== previous.eventId
      ? [{ stablecoinId, previousEventId: previous.eventId, currentEventId: current.event_id }]
      : [];
  });
  if (transfers.length === 0) return previousSnapshot;
  const familyKeysByEventId = new Map<number, Set<string>>();
  const eventIds = [...new Set(transfers.flatMap((transfer) => [transfer.previousEventId, transfer.currentEventId]))];
  for (const eventIdChunk of chunkArray(eventIds)) {
    throwIfAborted(signal);
    const inClause = buildInClause(eventIdChunk);
    const rows = await runWithOverloadRetry(() => db.prepare(
      `SELECT /* pharos:telegram-dispatch:depeg-incident-families */
         links.event_id, COALESCE(owner.superseded_by_incident_key, owner.incident_key) AS family_key
         FROM depeg_resolver_incident_event_links links
         JOIN depeg_resolver_incidents owner ON owner.incident_key = links.incident_key
        WHERE links.event_id IN (${inClause.sql})`,
    ).bind(...inClause.binds).all<{ event_id: number; family_key: string }>(), 3, signal, options);
    for (const row of rows.results ?? []) {
      const keys = familyKeysByEventId.get(row.event_id) ?? new Set<string>();
      keys.add(row.family_key);
      familyKeysByEventId.set(row.event_id, keys);
    }
  }
  const nextSnapshot = { ...previousSnapshot };
  for (const { stablecoinId, previousEventId, currentEventId } of transfers) {
    const previousFamilies = familyKeysByEventId.get(previousEventId);
    const currentFamilies = familyKeysByEventId.get(currentEventId);
    if (!previousFamilies || !currentFamilies || ![...previousFamilies].some((key) => currentFamilies.has(key))) continue;
    const { recoveryPending: _recoveryPending, ...previous } = previousSnapshot[stablecoinId];
    nextSnapshot[stablecoinId] = { ...previous, eventId: currentEventId };
  }
  return nextSnapshot;
}

export async function buildTelegramDispatchEvents(
  db: D1Database,
  sourceData: DispatchSourceData,
  snapshotState: DispatchSnapshotState,
  getSymbol: (stablecoinId: string, fallback?: string) => string,
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<{ events: TelegramDispatchEvents; changeLogStatements: D1PreparedStatement[]; nextDepegSnapshot: DepegSnapshot }> {
  const {
    dewsRows,
    activeDepegRows,
  } = sourceData;
  const {
    currentSafetySnapshot,
    safeDewsAlertable,
    safeDewsCandidates,
    safeDewsSnapshot,
    safeSafetySnapshot,
    safetySnapshotNeedsSeed,
  } = snapshotState;

  const dewsPlan = planDewsAlerts(
    dewsRows,
    safeDewsAlertable,
    safeDewsSnapshot,
    safeDewsCandidates,
    getSymbol,
    snapshotState.nowSec,
  );
  const dewsChanges = dewsPlan.changes;
  if (dewsPlan.suppressedPendingDewsEscalations > 0 || dewsPlan.suppressedDewsDeescalations > 0 || dewsPlan.resetDewsBaselines > 0) {
    logWorkerEvent({
      scope: "handler",
      job: "dispatch-telegram-alerts",
      event: "telegram_dews_changes_suppressed",
      level: "info",
      message: "Suppressed DEWS band changes",
      metadata: {
        suppressedPendingDewsEscalations: dewsPlan.suppressedPendingDewsEscalations,
        suppressedDewsDeescalations: dewsPlan.suppressedDewsDeescalations,
        resetDewsBaselines: dewsPlan.resetDewsBaselines,
        emittedDewsChanges: dewsChanges.length,
      },
    });
  }

  const currentRowByStablecoinId = new Map(
    activeDepegRows.map((row) => [row.stablecoin_id, row] as const),
  );
  const safeDepegSnapshot = await transferSameFamilyDepegBaselines(
    db, snapshotState.safeDepegSnapshot, currentRowByStablecoinId, signal, options,
  );
  const previousActiveIds = new Set(Object.keys(safeDepegSnapshot));

  // A baseline is comparable when it tracks the same event (or a same-family
  // transfer of it) in the same direction on the same peak basis.
  const comparableBaseline = (row: DispatchSourceData["activeDepegRows"][number]) => {
    const previous = safeDepegSnapshot[row.stablecoin_id];
    if (
      !previous ||
      (previous.eventId != null && previous.eventId !== row.event_id) ||
      previous.direction !== row.direction
    ) {
      return null;
    }
    const peak = projectDepegPeakPrice(row);
    // Main-era snapshots omitted both basis and currency even for a native event.
    const legacyNativePeak = previous.peakBasis == null && previous.priceCurrency == null &&
      previous.eventId != null && previous.pegReference === 1 &&
      peak.peakBasis === "native-peg" && peak.priceCurrency != null && peak.priceCurrency !== "USD" &&
      isNativePegEvent(row);
    // The regular snapshot write keeps this peak as the next baseline even when comparison is skipped.
    if (previous.peakBasis !== peak.peakBasis && !legacyNativePeak) return null;
    return { previous, peak };
  };

  const depegWorsening: DepegWorsening[] = activeDepegRows
    .flatMap((row) => {
      const comparable = comparableBaseline(row);
      if (!comparable) return [];
      const { previous, peak } = comparable;
      const currentDeviationBps = Math.abs(Number(row.peak_deviation_bps ?? 0));
      if (currentDeviationBps <= previous.deviationBps) return [];
      const crossesSupportedStep = TELEGRAM_DEPEG_STEPS.some((step) =>
        crossesTelegramDepegWorseningStep(previous.deviationBps, currentDeviationBps, step)
      );
      if (!crossesSupportedStep) return [];
      return [{
        stablecoinId: row.stablecoin_id,
        symbol: row.symbol,
        direction: row.direction,
        previousDeviationBps: previous.deviationBps,
        currentDeviationBps,
        ...peak,
      }];
    });

  const nextDepegSnapshot = { ...snapshotState.currentSnapshots.depeg };
  // A same-family successor fragment restarts its own peak below the incident's
  // alerted severity; keep the higher watermark so a later drift between the two
  // is not announced as worsening.
  for (const row of activeDepegRows) {
    const previous = comparableBaseline(row)?.previous;
    const next = nextDepegSnapshot[row.stablecoin_id];
    if (previous && next && previous.deviationBps > next.deviationBps) {
      nextDepegSnapshot[row.stablecoin_id] = { ...next, deviationBps: previous.deviationBps };
    }
  }
  const depegResolved: DepegResolved[] = [];
  const reopenedAfterMinutesByStablecoinId = new Map<string, number>();
  const resolvedCandidateIds = [...previousActiveIds].filter((stablecoinId) => {
    const current = currentRowByStablecoinId.get(stablecoinId);
    const previous = safeDepegSnapshot[stablecoinId];
    return !current || (previous.eventId != null && previous.eventId !== current.event_id);
  });
  if (resolvedCandidateIds.length > 0) {
    throwIfAborted(signal);
    const resolvedRows: ClosedDepegResolutionRow[] = [];
    // Modern snapshots resolve the exact prior event, not whichever event for
    // the coin happened to close most recently. Legacy snapshots keep the
    // documented latest-closed-row fallback until their baseline is refreshed.
    const priorEventIds = resolvedCandidateIds.flatMap((stablecoinId) => {
      const eventId = safeDepegSnapshot[stablecoinId].eventId;
      return eventId != null ? [eventId] : [];
    });
    for (const eventIdChunk of chunkArray(priorEventIds)) {
      throwIfAborted(signal);
      const inClause = buildInClause(eventIdChunk);
      const chunkRows = await runWithOverloadRetry(() => db.prepare(
        `SELECT id AS event_id, depeg_events.*
           FROM depeg_events
          WHERE ended_at IS NOT NULL AND id IN (${inClause.sql}) AND NOT ${reviewedDepegDisputeSql("depeg_events")}`,
      ).bind(...inClause.binds).all<ClosedDepegResolutionRow>(), 3, signal, options);
      resolvedRows.push(...(chunkRows.results ?? []));
    }
    const legacyCandidateIds = resolvedCandidateIds.filter(
      (stablecoinId) => safeDepegSnapshot[stablecoinId].eventId == null,
    );
    for (const idChunk of chunkArray(legacyCandidateIds)) {
      throwIfAborted(signal);
      const inClause = buildInClause(idChunk);
      const chunkRows = await runWithOverloadRetry(() => db
        .prepare(
          `SELECT events.id AS event_id, events.*
             FROM depeg_events events
             JOIN (
               SELECT stablecoin_id, MAX(ended_at) as ended_at
                 FROM depeg_events
                WHERE ended_at IS NOT NULL
                  AND stablecoin_id IN (${inClause.sql})
                GROUP BY stablecoin_id
             ) latest
               ON latest.stablecoin_id = events.stablecoin_id
              AND latest.ended_at = events.ended_at
            WHERE NOT ${reviewedDepegDisputeSql("events")}`,
        )
        .bind(...inClause.binds)
        .all<ClosedDepegResolutionRow>(), 3, signal, options);
      resolvedRows.push(...(chunkRows.results ?? []));
    }
    const resolvedByStablecoinId = new Map(
      resolvedRows.map((row) => [row.stablecoin_id, row] as const),
    );

    for (const stablecoinId of resolvedCandidateIds) {
      throwIfAborted(signal);
      const resolved = resolvedByStablecoinId.get(stablecoinId);
      const previous = safeDepegSnapshot[stablecoinId];
      if (!resolved || resolved.ended_at == null || resolved.started_at == null) continue;
      if (previous.eventId != null && resolved.event_id !== previous.eventId) continue;
      const reopened = currentRowByStablecoinId.get(stablecoinId);
      const recoveryAt = admittedDepegRecoveryAt(resolved, { inferLegacyClose: true });
      if (recoveryAt == null) {
        // Retry a disappeared episode only until another active event takes its place.
        if (!reopened && isDepegRecovery(classifyDepegClosure({
          endedAt: resolved.ended_at, closeReason: resolved.close_reason, recoveryPrice: resolved.recovery_price,
        }))) {
          nextDepegSnapshot[stablecoinId] = { ...previous, eventId: resolved.event_id, recoveryPending: true };
        }
        continue;
      }

      if (reopened) {
        if (reopened.started_at != null && reopened.started_at >= recoveryAt) {
          reopenedAfterMinutesByStablecoinId.set(
            stablecoinId,
            Math.max(1, Math.round((reopened.started_at - recoveryAt) / 60)),
          );
        }
        continue;
      }
      const durationSeconds = Math.max(0, recoveryAt - resolved.started_at);
      depegResolved.push({
        stablecoinId,
        symbol: resolved.symbol ?? previous?.symbol ?? getSymbol(stablecoinId),
        durationMinutes: Math.max(1, Math.round(durationSeconds / 60)),
        peakDeviationBps: Math.abs(Number(resolved.peak_deviation_bps ?? 0)),
        recoveryPrice: resolved.recovery_price ?? null,
        ...projectDepegPeakBasis(resolved),
        priceCurrency: resolved.close_reason === "recovered-native"
          ? WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.pegCurrency : "USD",
      });
    }
  }

  const depegTriggered: DepegAlertPayload[] = activeDepegRows
    .filter((row) => {
      const previous = safeDepegSnapshot[row.stablecoin_id];
      return !previous || (previous.eventId != null && previous.eventId !== row.event_id);
    })
    .map((row) => ({
      stablecoinId: row.stablecoin_id,
      symbol: row.symbol,
      direction: row.direction,
      deviationBps: Math.abs(Number(row.peak_deviation_bps ?? 0)),
      ...projectDepegPeakPrice(row),
      ...(reopenedAfterMinutesByStablecoinId.has(row.stablecoin_id)
        ? { reopenedAfterMinutes: reopenedAfterMinutesByStablecoinId.get(row.stablecoin_id) }
        : {}),
    }));

  const safetySummary = !safetySnapshotNeedsSeed
    ? buildSafetyChanges(currentSafetySnapshot, safeSafetySnapshot, getSymbol, snapshotState.nowSec)
    : null;
  const rawSafetyChanges = safetySummary?.changes ?? [];
  const suppressedMethodologyChanges = safetySummary?.suppressedMethodologyChanges ?? 0;
  const safetySuppression = {
    suppressedPendingDwellSafetyChanges: safetySummary?.suppressedPendingDwellSafetyChanges ?? 0,
    suppressedMinorSafetyChanges: safetySummary?.suppressedMinorSafetyChanges ?? 0,
    suppressedUpgradeSafetyChanges: safetySummary?.suppressedUpgradeSafetyChanges ?? 0,
    suppressedCooldownSafetyChanges: safetySummary?.suppressedCooldownSafetyChanges ?? 0,
  };
  if (Object.values(safetySuppression).some((count) => count > 0)) {
    logWorkerEvent({
      scope: "handler",
      job: "dispatch-telegram-alerts",
      event: "telegram_safety_changes_suppressed",
      level: "info",
      message: "Suppressed safety grade changes",
      metadata: { ...safetySuppression, emittedSafetyChanges: rawSafetyChanges.length },
    });
  }

  // Reserve-drift (C123): diff the producer's current drift set against the
  // dispatch baseline; both come from snapshotState (the dispatch cron never
  // recomputes drift). Entering-drift only.
  const reservePromoted = buildReserveTransitions(
    new Set(snapshotState.previousReserveDriftIds),
    new Set(snapshotState.currentReserveDriftIds),
    WORKER_TRACKED_META_BY_ID,
    snapshotState.currentReserveDriftScores,
  );

  // Roll-up material, committed by the dispatcher with the baselines.
  const changeLogStatements = await runWithOverloadRetry(() => prepareDispatchChangeLogStatements(db, {
    currentSafetySnapshot,
    dewsChanges: [...dewsChanges, ...dewsPlan.deescalations],
    dewsRows,
    reserveAlerts: reservePromoted,
    getSymbol,
    nowSec: snapshotState.nowSec,
  }), 1, signal, options);

  const dewsIds = dewsChanges.map((c) => c.stablecoinId);
  const depegIds = [
    ...depegTriggered.map((e) => e.stablecoinId),
    ...depegResolved.map((e) => e.stablecoinId),
    ...depegWorsening.map((e) => e.stablecoinId),
  ];
  const safetyIds = rawSafetyChanges.map((c) => c.stablecoinId);
  const reserveIds = reservePromoted.map((e) => e.stablecoinId);

  const contextLines = await buildAlertContextLines(db, [...dewsIds, ...depegIds]);
  const safetyChanges = addSafetyReasonLines(
    rawSafetyChanges,
    currentSafetySnapshot,
    safeSafetySnapshot,
  );
  for (const event of [
    ...dewsChanges,
    ...depegTriggered,
    ...depegResolved,
    ...depegWorsening,
  ]) {
    const contextLine = contextLines.get(event.stablecoinId);
    if (contextLine) {
      event.contextLine = contextLine;
    }
  }

  return {
    events: {
      dewsChanges,
      depegTriggered,
      depegResolved,
      depegWorsening,
      safetyChanges,
      reservePromoted,
      suppressedMethodologyChanges,
      dewsIds,
      depegIds,
      safetyIds,
      safetyScoreIdentity:
        safetyIds.length > 0
          ? (snapshotState.currentSnapshots?.safety?.safetyScoreIdentity ?? null)
          : null,
      reserveIds,
    },
    changeLogStatements,
    nextDepegSnapshot,
  };
}
