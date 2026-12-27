import { readPendingObservationReceipt } from "../../lib/depeg-pending";
import { WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isNativePegEvent } from "@shared/lib/depeg-quote-domain";
import { isPairedDepegPeak, matchesDepegReferenceHoldRow, parsePendingReason, readDepegCoverageLedger, readDepegReferenceHold, rowPriceCoverage, serializeDepegPriceCoverage, type DepegRow } from "../../lib/depeg-helpers";
import { mergeDepegIntervals } from "@shared/lib/peg-utils";
import { maxNullableInt } from "../../lib/depeg-escalation-metadata";
import type { DepegAdmittedCoverage, DepegPriceCoverage } from "@shared/types/peg";
import type { DepegDetectionRow, DepegDiagnostic, DepegPersistenceCommand } from "./types";

export interface OrphanDepegRow {
  id: number;
  stablecoin_id: string;
  started_at: number;
}

export interface DuplicateRepairResult<T extends DepegRow = DepegRow> {
  openEvents: Map<string, T>;
  commands: DepegPersistenceCommand[];
}

export interface OrphanRepairResult {
  commands: DepegPersistenceCommand[];
  diagnostics: DepegDiagnostic[];
}

/**
 * Whether the orphan-close pass should force-close a depeg event for the
 * given coin id. Returns false for currently-tracked active coins (their
 * row is just temporarily missing from the cache iteration) and for frozen
 * coins (preserved historical data must not be falsified).
 */
export function shouldCloseOrphanedDepeg(
  coinId: string,
  iteratedTrackedIds: Set<string>,
  frozenIds: ReadonlySet<string> = WORKER_FROZEN_IDS,
): boolean {
  if (iteratedTrackedIds.has(coinId)) return false;
  if (frozenIds.has(coinId)) return false;
  return true;
}

// Same-domain references are refreshed from the same live rates, so they agree
// well inside this bound; a domain mix or a drifted peak-time reference does not.
const DUPLICATE_PEAK_REFERENCE_TOLERANCE = 0.01;

function pairedPeakMagnitude(row: DepegRow): number | null {
  if ((row.peak_quote_domain !== "usd" && !(row.peak_quote_domain === "native-peg" && row.peak_peg_reference === 1)) ||
    !isPairedDepegPeak(row.peak_price, row.peak_peg_reference, row.peak_deviation_bps)) return null;
  return Math.abs((row.peak_price! / row.peak_peg_reference - 1) * 10000);
}

function isPeakComparable(keeper: DepegRow, dupe: DepegRow): boolean {
  if (isNativePegEvent(keeper) !== isNativePegEvent(dupe) ||
    parsePendingReason(keeper.pending_reason).has("peer-relative") !== parsePendingReason(dupe.pending_reason).has("peer-relative")) return false;
  const dupePaired = pairedPeakMagnitude(dupe);
  if (dupePaired != null) return dupe.peak_quote_domain === (isNativePegEvent(keeper) ? "native-peg" : "usd");
  if (dupe.peak_quote_domain != null || dupe.peak_peg_reference != null) return false;
  // Unpaired legacy rows compare only within the original reference scale.
  const keeperReference = keeper.peg_reference;
  const dupeReference = dupe.peg_reference;
  if (
    !Number.isFinite(keeperReference) || keeperReference <= 0 ||
    !Number.isFinite(dupeReference) || dupeReference <= 0
  ) return false;
  return Math.abs(keeperReference - dupeReference)
    <= Math.max(keeperReference, dupeReference) * DUPLICATE_PEAK_REFERENCE_TOLERANCE;
}

export interface DuplicateRepairOptions {
  /** Only for offline boundary-seed tools whose synthetic rows have no DDR dispute table. */
  allowUnverifiedRows?: boolean;
}

export function clipAdmittedCoverageToInterval(
  ledger: DepegAdmittedCoverage,
  startedAt: number,
  endedAt: number,
): DepegAdmittedCoverage {
  return ledger
    .map(({ fromSec, toSec }) => ({
      fromSec: Math.max(fromSec, startedAt),
      toSec: Math.min(toSec, endedAt),
    }))
    .filter(({ fromSec, toSec }) => fromSec < toSec);
}

function normalizeCoverageForCompare(
  cov: ReturnType<typeof rowPriceCoverage>,
): string | null {
  return cov == null
    ? null
    : JSON.stringify({
        intervals: cov.intervals,
        atParIntervals: cov.atParIntervals ?? [],
        lastTrustedObservationAt: cov.lastTrustedObservationAt ?? null,
        gapStartedAt: cov.gapStartedAt ?? null,
        lastObservationKind: cov.lastObservationKind ?? null,
      });
}

function mergeKeeperAndDupeCoverages(
  initialCoverage: ReturnType<typeof rowPriceCoverage>,
  cleanDupes: readonly DepegRow[],
): DepegPriceCoverage | null {
  const coverages = [initialCoverage, ...cleanDupes.map(rowPriceCoverage)].filter((coverage) => coverage != null);
  if (coverages.length === 0) return null;
  const latest = coverages.reduce((a, b) =>
    (b.lastTrustedObservationAt ?? -1) > (a.lastTrustedObservationAt ?? -1) ? b : a);
  const intervals = mergeDepegIntervals(coverages.flatMap((coverage) => coverage.intervals));
  const atParIntervals = mergeDepegIntervals(coverages.flatMap((coverage) => coverage.atParIntervals ?? []));
  const nextLastTrusted = latest.lastTrustedObservationAt;
  const keeperTrustedAt = initialCoverage?.lastTrustedObservationAt ?? null;
  const openGaps = coverages.filter((coverage) => coverage.gapStartedAt != null && (coverage === initialCoverage ||
    keeperTrustedAt == null || keeperTrustedAt <= Math.max(coverage.gapStartedAt, coverage.lastTrustedObservationAt ?? -Infinity)));
  const nextGapStarted = openGaps.reduce<number | null>((gap, coverage) =>
    Math.min(gap ?? Infinity, coverage.gapStartedAt!), null);
  return {
    intervals,
    atParIntervals,
    lastTrustedObservationAt: nextLastTrusted,
    gapStartedAt: nextGapStarted,
    lastObservationKind: nextGapStarted != null && [...coverages.filter((value) =>
      (value.lastTrustedObservationAt ?? null) === nextLastTrusted), ...openGaps].some((value) =>
      value.lastObservationKind !== "trusted-at-par")
      ? "blind" as const : latest.lastObservationKind,
  };
}

function wouldInvalidateRetainedHold(
  keeper: DepegRow,
  initialCoverage: ReturnType<typeof rowPriceCoverage>,
  dupe: DepegRow,
): boolean {
  const retainedHold = readDepegReferenceHold(keeper);
  if (!retainedHold) return false;
  const mergedCoverage = mergeKeeperAndDupeCoverages(initialCoverage, [dupe]);
  const nextPeakBps = isPeakComparable(keeper, dupe) &&
    (pairedPeakMagnitude(dupe) ?? Math.abs(dupe.peak_deviation_bps)) >
    (pairedPeakMagnitude(keeper) ?? Math.abs(keeper.peak_deviation_bps))
    ? dupe.peak_deviation_bps
    : keeper.peak_deviation_bps;
  const candidateKeeper: DepegRow = {
    ...keeper,
    peak_deviation_bps: nextPeakBps,
    last_trusted_price_at: mergedCoverage ? mergedCoverage.lastTrustedObservationAt : keeper.last_trusted_price_at,
    price_coverage_gap_started_at: mergedCoverage ? mergedCoverage.gapStartedAt : keeper.price_coverage_gap_started_at,
  };
  return !matchesDepegReferenceHoldRow(candidateKeeper, retainedHold.hold);
}

export function buildDuplicateOpenEventRepair<T extends DepegRow>(
  openRows: T[],
  options?: DuplicateRepairOptions,
): DuplicateRepairResult<T> {
  const allowUnverifiedRows = options?.allowUnverifiedRows === true;
  const openByCoin = new Map<string, T[]>();
  for (const row of openRows) {
    const list = openByCoin.get(row.stablecoin_id) ?? [];
    list.push(row);
    openByCoin.set(row.stablecoin_id, list);
  }

  const commands: DepegPersistenceCommand[] = [];
  const openEvents = new Map<string, T>();
  for (const [coinId, coinRows] of openByCoin) {
    // Partition open rows chronologically into consecutive same-direction runs before
    // merging so alternating below -> above -> below episodes never corrupt each other.
    coinRows.sort((a, b) => a.started_at - b.started_at || a.id - b.id);
    const consecutiveRuns: T[][] = [];
    for (const row of coinRows) {
      const currentRun = consecutiveRuns[consecutiveRuns.length - 1];
      if (currentRun && currentRun[0]!.direction === row.direction) {
        currentRun.push(row);
      } else {
        consecutiveRuns.push([row]);
      }
    }

    const directionKeepers: T[] = [];

    for (const rows of consecutiveRuns) {
      if (rows.length === 1) {
        directionKeepers.push(rows[0]!);
        continue;
      }

      // Sort by started_at ascending; prefer verified-clean rows as keeper so a
      // reviewed-disputed row never deletes or absorbs a clean open event.
      rows.sort((a, b) => a.started_at - b.started_at || a.id - b.id);
      const isRowUnverified = (row: T): boolean => {
        const det = row as DepegDetectionRow;
        if (det.escalation_metadata_hydrated === false) return true;
        return !allowUnverifiedRows && det.reviewed_disputed === undefined;
      };
      const cleanRows = rows.filter((row) => !isRowUnverified(row) && (row as DepegDetectionRow).reviewed_disputed !== true);
      const disputedRows = rows.filter((row) => !isRowUnverified(row) && (row as DepegDetectionRow).reviewed_disputed === true);

      // Defer destructive repair when no verified-clean keeper can be established
      // (e.g. base hydration fallback or all rows verified reviewed-disputed).
      const keeper = cleanRows[0];
      if (!keeper) {
        if (rows[0]) directionKeepers.push(rows[0]);
        continue;
      }
      const keeperDetection = keeper as DepegDetectionRow;
      const initialCoverage = rowPriceCoverage(keeper);
      // Only verified-clean duplicates contribute evidence; defer any duplicate whose
      // merge would invalidate the keeper's retained reference-hold evidence binding.
      const cleanDupes = cleanRows.slice(1).filter((dupe) => !wouldInvalidateRetainedHold(keeper, initialCoverage, dupe));
      const deletableDupes = [...cleanDupes, ...disputedRows];
      if (deletableDupes.length === 0) {
        directionKeepers.push(keeper);
        continue;
      }

      const initialCoverageComparable = normalizeCoverageForCompare(initialCoverage);
      let coverageChanged = false;
      let repairedCoverage: DepegPriceCoverage | undefined;
      if (cleanDupes.length > 0) {
        const coverage = mergeKeeperAndDupeCoverages(initialCoverage, cleanDupes);
        if (coverage) {
          const serializedCoverage = serializeDepegPriceCoverage(coverage);
          coverageChanged = normalizeCoverageForCompare(coverage) !== initialCoverageComparable;
          keeper.last_trusted_price_at = coverage.lastTrustedObservationAt;
          keeper.price_coverage_gap_started_at = coverage.gapStartedAt;
          keeper.price_coverage_json = serializedCoverage;
          if (coverageChanged) repairedCoverage = coverage;
        }
      }
      // Admitted coverage is compared independently of price coverage. Only a readable keeper ledger
      // absorbs readable ledgers from clean duplicates with the same disposition; a legacy or unreadable
      // ledger on either side is not verified evidence and leaves the keeper's ledger unchanged.
      const keeperLedger = readDepegCoverageLedger(keeper);
      const donorLedgers = keeperLedger == null ? [] : cleanDupes.flatMap((dupe) => {
        const ledger = (dupe.disposition ?? null) === (keeper.disposition ?? null) ? readDepegCoverageLedger(dupe) : null;
        return ledger == null ? [] : [ledger];
      });
      let repairedAdmitted: DepegAdmittedCoverage | undefined;
      if (keeperLedger != null && donorLedgers.length > 0) {
        const merged = mergeDepegIntervals([keeperLedger, ...donorLedgers].flatMap((ledger) =>
          ledger.map(({ fromSec, toSec }): [number, number] => [fromSec, toSec])))
          .map(([fromSec, toSec]) => ({ fromSec, toSec }));
        if (JSON.stringify(merged) !== JSON.stringify(keeperLedger)) {
          repairedAdmitted = merged;
          keeper.admitted_coverage_json = JSON.stringify(merged);
        }
      }
      // The repair write never touches the keeper's reference hold; admitted coverage alone
      // changes only its own column.
      if (repairedCoverage) {
        commands.push({ type: "repair-coverage", id: keeper.id, coverage: repairedCoverage,
          ...(repairedAdmitted ? { admittedCoverage: repairedAdmitted } : {}) });
      } else if (repairedAdmitted) {
        commands.push({ type: "repair-coverage", id: keeper.id, admittedCoverage: repairedAdmitted });
      }
      coverageChanged ||= repairedAdmitted !== undefined;

      let peakReceipt: string | undefined;
      let peakChanged = false;
      const initialAnchor = keeper.peak_escalation_anchor_bps ?? null;
      const initialEscalatedAt = keeper.peak_escalated_at ?? null;
      const initialCandidateAt = keeper.peak_escalation_candidate_at ?? null;
      const initialCandidateSeenAt = keeper.peak_escalation_candidate_seen_at ?? null;
      let mergedAnchor = initialAnchor;
      let mergedEscalatedAt = initialEscalatedAt;

      for (const dupe of cleanDupes) {
        const dupeDetection = dupe as DepegDetectionRow;
        // Only verified-clean pairs may propagate escalation state or canonical onset;
        // an indeterminate keeper stays undefined so it never inherits a younger onset,
        // and a <=30d keeper absorbing an indeterminate duplicate's >30d anchor preserves
        // onsetIndeterminate so maybeResetFreshIncidentEscalation never wipes that anchor.
        if (keeperDetection.reviewed_disputed === false && dupeDetection.reviewed_disputed === false) {
          mergedAnchor = maxNullableInt(mergedAnchor, dupe.peak_escalation_anchor_bps ?? null);
          mergedEscalatedAt = maxNullableInt(mergedEscalatedAt, dupe.peak_escalated_at ?? null);
          const dupeHasLongRunningEvidence =
            dupe.peak_escalation_anchor_bps != null ||
            dupe.peak_escalated_at != null ||
            dupeDetection.carry_forward_escalation_anchor_bps != null ||
            dupeDetection.carry_forward_peak_escalated_at != null;
          if (dupeDetection.escalation_metadata_hydrated !== false && dupeDetection.incident_started_at == null && dupeHasLongRunningEvidence) {
            delete keeperDetection.incident_started_at;
          } else if (keeperDetection.incident_started_at != null && dupeDetection.incident_started_at != null) {
            keeperDetection.incident_started_at = Math.min(
              keeper.started_at,
              keeperDetection.incident_started_at,
              dupeDetection.incident_started_at,
            );
          }
          const mergedCarryAnchor = maxNullableInt(
            keeperDetection.carry_forward_escalation_anchor_bps ?? null,
            dupeDetection.carry_forward_escalation_anchor_bps ?? null,
          );
          if (mergedCarryAnchor != null) keeperDetection.carry_forward_escalation_anchor_bps = mergedCarryAnchor;
          const mergedCarryEscalated = maxNullableInt(
            keeperDetection.carry_forward_peak_escalated_at ?? null,
            dupeDetection.carry_forward_peak_escalated_at ?? null,
          );
          if (mergedCarryEscalated != null) keeperDetection.carry_forward_peak_escalated_at = mergedCarryEscalated;
        }
        // Absorb worse peak deviation into the same-direction keeper only when
        // both rows are verified clean and price the same quote domain and reference scale.
        if (isPeakComparable(keeper, dupe) && (pairedPeakMagnitude(dupe) ?? Math.abs(dupe.peak_deviation_bps)) >
          (pairedPeakMagnitude(keeper) ?? Math.abs(keeper.peak_deviation_bps))) {
          peakChanged = true;
          keeper.peak_deviation_bps = dupe.peak_deviation_bps;
          keeper.peak_price = dupe.peak_price;
          keeper.peak_peg_reference = dupe.peak_peg_reference ?? null;
          keeper.peak_quote_domain = dupe.peak_quote_domain ?? null;
          if (keeper.peer_basis_json || dupe.peer_basis_json || peakReceipt != null) {
            const observation = readPendingObservationReceipt(dupe.peer_basis_json)?.peak;
            const peak = observation?.price === dupe.peak_price && observation.pegReference === dupe.peak_peg_reference &&
              observation.observedAt >= dupe.started_at && isPairedDepegPeak(observation.price, observation.pegReference, observation.bps)
              ? observation : null;
            peakReceipt = JSON.stringify(peak);
            // Later decisions in the same tick see the receipt that this command writes.
            let receipt: Record<string, unknown> = {};
            try {
              const decoded: unknown = JSON.parse(keeper.peer_basis_json ?? "{}");
              if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) receipt = { ...decoded };
            } catch { /* An unreadable prior receipt carries no evidence. */ }
            keeper.peer_basis_json = JSON.stringify({ ...receipt, peak });
          }
        }
      }
      // Persistence retains duplicates referenced by canonical incidents/links;
      // this detector repair never authorizes incident identity changes.
      for (const dupe of deletableDupes) {
        commands.push({ type: "delete-event", id: dupe.id });
      }
      if (peakChanged) {
        commands.push({
          type: "update-peak",
          id: keeper.id,
          peakDeviationBps: keeper.peak_deviation_bps,
          peakPrice: keeper.peak_price,
          ...(keeper.peak_peg_reference !== undefined ? { peakPegReference: keeper.peak_peg_reference } : {}),
          ...(peakReceipt != null ? { peakReceipt } : {}),
          ...(keeper.peak_quote_domain !== undefined ? { peakQuoteDomain: keeper.peak_quote_domain } : {}),
        });
      }
      // Clear an armed candidate only when repair mutates persisted columns (coverage,
      // peak, anchor, or confirmed escalation). In-memory-only hydrated fields
      // (`incident_started_at`, carry-forward) are enforced directly by `escalation.ts`, and a
      // superseded duplicate gap is not re-imported, so a retained DDR-referenced duplicate
      // cannot wipe an armed candidate every tick.
      const evidenceChanged =
        coverageChanged ||
        peakChanged ||
        mergedAnchor !== initialAnchor ||
        mergedEscalatedAt !== initialEscalatedAt;
      const hasCandidate = initialCandidateAt !== null || initialCandidateSeenAt !== null;
      const shouldClearCandidate = hasCandidate && evidenceChanged;
      if (
        mergedAnchor !== initialAnchor ||
        mergedEscalatedAt !== initialEscalatedAt ||
        shouldClearCandidate
      ) {
        const nextCandidateAt = shouldClearCandidate ? null : initialCandidateAt;
        const nextCandidateSeenAt = shouldClearCandidate ? null : initialCandidateSeenAt;
        keeper.peak_escalation_anchor_bps = mergedAnchor;
        keeper.peak_escalated_at = mergedEscalatedAt;
        keeper.peak_escalation_candidate_at = nextCandidateAt;
        keeper.peak_escalation_candidate_seen_at = nextCandidateSeenAt;
        commands.push({
          type: "update-escalation",
          id: keeper.id,
          peakEscalatedAt: mergedEscalatedAt,
          peakEscalationAnchorBps: mergedAnchor,
          peakEscalationCandidateAt: nextCandidateAt,
          peakEscalationCandidateSeenAt: nextCandidateSeenAt,
        });
      }
      directionKeepers.push(keeper);
    }

    if (directionKeepers.length === 0) continue;
    if (directionKeepers.length === 1) {
      openEvents.set(coinId, directionKeepers[0]!);
      continue;
    }

    // Opposite-direction open rows are not true duplicates. Prefer verified-clean
    // keepers when present and defer superseding if any opposite-direction row is unverified.
    const hasUnverifiedDirection = directionKeepers.some((row) => {
      const det = row as DepegDetectionRow;
      return det.escalation_metadata_hydrated === false || (!allowUnverifiedRows && det.reviewed_disputed === undefined);
    });
    if (hasUnverifiedDirection) {
      directionKeepers.sort((a, b) => b.started_at - a.started_at || b.id - a.id);
      if (directionKeepers[0]) openEvents.set(coinId, directionKeepers[0]);
      continue;
    }
    const cleanDirections = directionKeepers.filter((row) => (row as DepegDetectionRow).reviewed_disputed !== true);
    const eligibleDirections = cleanDirections.length > 0 ? cleanDirections : directionKeepers;
    eligibleDirections.sort((a, b) => b.started_at - a.started_at || b.id - a.id);
    const keeper = eligibleDirections[0];
    if (!keeper) continue;
    if (cleanDirections.length > 0) {
      const chronologicalKeepers = [...directionKeepers].sort((a, b) => a.started_at - b.started_at || a.id - b.id);
      for (let i = 0; i < chronologicalKeepers.length; i++) {
        const stale = chronologicalKeepers[i]!;
        if (stale.id === keeper.id) continue;
        // Close each superseded run at the start of the immediately following run (up to keeper.started_at)
        // to preserve strict chronology (`endedAt > startedAt`) without overlapping runs.
        const nextRow = chronologicalKeepers[i + 1];
        const endedAt = nextRow && nextRow.started_at > stale.started_at && nextRow.started_at <= keeper.started_at
          ? nextRow.started_at
          : keeper.started_at;
        if (endedAt <= stale.started_at) continue;
        // Clip admitted coverage intervals on retroactive closure so the ledger stays readable.
        const staleLedger = readDepegCoverageLedger(stale);
        if (staleLedger != null) {
          const clipped = clipAdmittedCoverageToInterval(staleLedger, stale.started_at, endedAt);
          if (JSON.stringify(clipped) !== JSON.stringify(staleLedger)) {
            stale.admitted_coverage_json = JSON.stringify(clipped);
            commands.push({ type: "repair-coverage", id: stale.id, admittedCoverage: clipped });
          }
        }
        commands.push({
          type: "close-event",
          id: stale.id,
          endedAt,
          recoveryPrice: null,
          closeReason: "superseded-direction",
        });
      }
    }
    openEvents.set(coinId, keeper);
  }

  return { openEvents, commands };
}

export function buildOrphanCloseRepair(input: {
  rows: OrphanDepegRow[];
  seenEventIds: Set<number>;
  syncStart: number;
  trackedCoinIds: Set<string>;
  now: number;
}): OrphanRepairResult {
  const commands: DepegPersistenceCommand[] = [];
  const diagnostics: DepegDiagnostic[] = [];

  for (const row of input.rows) {
    // Skip events we know are legitimately still open.
    if (input.seenEventIds.has(row.id)) continue;
    // Skip events just created in this run (their IDs weren't known during the loop).
    if (row.started_at >= input.syncStart) continue;
    // Skip tracked coins even if not observed this run (usually missing/stale inputs).
    // Also skip frozen coins - their historical events must not be force-closed.
    if (!shouldCloseOrphanedDepeg(row.stablecoin_id, input.trackedCoinIds)) continue;

    commands.push({
      type: "close-event",
      id: row.id,
      endedAt: input.now,
      recoveryPrice: null,
      closeReason: "orphan-tracking-removed",
    });
    diagnostics.push({
      level: "log",
      message: `[depeg] Closing orphan event for ${row.stablecoin_id} (id=${row.id})`,
    });
  }

  return { commands, diagnostics };
}
