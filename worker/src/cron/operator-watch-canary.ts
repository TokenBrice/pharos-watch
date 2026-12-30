import { freshDepegDeadBandNotices } from "../lib/depeg-ledger-clock";
import { PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible";
import { getDepegThresholdBpsForPegCurrency, getDepegRecoveryThresholdBps } from "../lib/depeg-threshold-policy";
import { boundedText } from "../lib/canary-check-results";
import { loadCanaryStatus, type WorkerCanaryMode } from "../lib/canary-checks";
import { getCache, setCache } from "../lib/db-cache";
import { parseJsonObject } from "../lib/json-parse";
import { formatCompactAge } from "./operator-alert-policy";
import type { OperatorWatchEvidenceCondition } from "./operator-watch-types";

export interface CanaryOperatorWatchEvidence {
  conditions: OperatorWatchEvidenceCondition[];
  notices?: OperatorWatchEvidenceCondition[];
  noticesUnknown?: boolean;
  /** No canary evidence was evaluated this run: keep prior transition state. */
  unknown: boolean;
  /** Canary mode `off`/`shadow` (or unset): deliberate configuration, not a failed read. */
  disabled?: boolean;
  /** The enabled canary status could not be read: a failed evidence read (ADR-31). */
  readFailed?: boolean;
}

/**
 * Every operator section line is budgeted for the Telegram chunk cap, so the
 * free-form reason is truncated here while staying readable for operators.
 */
export const OPERATOR_CANARY_LABEL_MAX_CHARS = 220;
/** A whole missing cohort lists every id; keep the bounded count visible. */
const OPERATOR_CANARY_COHORT_DETAIL_MAX_CHARS = 80;
/** `boundedText` appends a three-character ellipsis past its slice budget. */
const TRUNCATION_MARKER_CHARS = 3;

/**
 * Consecutive completed observations required before paging on a `degraded`
 * finding, or on `safety-score-v9-publication` staleness (`v9-publication-stale`). Because V9
 * stamps its clock at `:17-:19` input capture while the `:22` Queue pipeline
 * commits at `:24:46-:25:41`, a single skipped hourly refresh transiently trips
 * the `:24:14` canary 32-87 seconds before Chunk 2 finishes. Requiring 2
 * consecutive observations (15m dwell) eliminates 100% of pipeline-race noise
 * while still paging on the second check for genuine holds.
 */
const CANARY_CONFIRM_STATE_KEY = "cron-staleness-watchdog:canary-confirm:v1";
const CANARY_CONFIRM_RUNS = 2;
/**
 * A confirmed finding clears only after this many distinct fresh `ok`
 * observations, so one good run cannot page a recovery that the next undoes.
 */
const CANARY_RECOVERY_CONFIRM_RUNS = 2;
/** ADR-42: reserve and redemption findings stay on `/status` and never page, whichever check reports them. */
const STATUS_LEVEL_ONLY_CHECK_ID = /reserve|redemption/;

/** Findings with separate dwells: runs of one never count toward the other. */
type CanaryConfirmKind = "degraded" | "v9-stale";

interface CanaryConfirmEntry {
  runs: number;
  lastObservedAt: number;
  /** What `runs` counted; absent on entries written before kinds, which reads as `degraded`. */
  kind?: CanaryConfirmKind;
  /** Another kind was already confirmed in this episode, so recovery keeps its two-observation dwell. */
  confirmedEarlier?: true;
  /** Consecutive `ok` observations since the last finding, always paired with their clock; absent while the finding persists. */
  clearRuns?: number;
  lastClearObservedAt?: number;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseCanaryConfirmState(value: string | null | undefined, now: number): { ok: true; state: Record<string, CanaryConfirmEntry> } | { ok: false; state: Record<string, CanaryConfirmEntry> } {
  if (value == null) return { ok: true, state: {} };
  const parsed = parseJsonObject(value);
  if (!parsed) return { ok: false, state: {} };
  const result: Record<string, CanaryConfirmEntry> = {};
  for (const [id, raw] of Object.entries(parsed)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, state: {} };
    const { runs, lastObservedAt, kind, confirmedEarlier, clearRuns, lastClearObservedAt } = raw as Record<string, unknown>;
    // A clock ahead of this run would freeze its streak: no later observation could count.
    if (
      !isNonNegativeInteger(runs) || !isNonNegativeInteger(lastObservedAt) || lastObservedAt > now
      || (kind !== undefined && kind !== "degraded" && kind !== "v9-stale")
      || (confirmedEarlier !== undefined && confirmedEarlier !== true)
    ) {
      return { ok: false, state: {} };
    }
    const entry: CanaryConfirmEntry = {
      runs,
      lastObservedAt,
      ...(kind !== undefined ? { kind } : {}),
      ...(confirmedEarlier !== undefined ? { confirmedEarlier } : {}),
    };
    if (clearRuns !== undefined || lastClearObservedAt !== undefined) {
      if (
        !isNonNegativeInteger(clearRuns) || clearRuns === 0
        || !isNonNegativeInteger(lastClearObservedAt) || lastClearObservedAt > now
      ) {
        return { ok: false, state: {} };
      }
      entry.clearRuns = clearRuns;
      entry.lastClearObservedAt = lastClearObservedAt;
    }
    result[id] = entry;
  }
  return { ok: true, state: result };
}

function formatUtcHm(tsSec: number): string {
  return `${new Date(tsSec * 1000).toISOString().slice(11, 16)} UTC`;
}

function formatCanaryReason(check: { checkId: string; metadata?: Record<string, unknown> }, rawReason: string): string {
  if (check.checkId === "safety-score-v9-publication" && rawReason.startsWith("v9-publication-stale")) {
    const ageSec = typeof check.metadata?.ageSec === "number" ? check.metadata.ageSec : null;
    const maxAgeSec = typeof check.metadata?.maxAgeSec === "number" ? check.metadata.maxAgeSec : null;
    if (ageSec != null && maxAgeSec != null) {
      return `Safety Score V9 stale (${formatCompactAge(ageSec)} old vs ${formatCompactAge(maxAgeSec)} budget)`;
    }
    const stripped = rawReason.replace(/;\s*generation\s+[^;]+/i, "").trim();
    return `Safety Score V9 stale (${stripped})`;
  }
  // Strip long 83-char generation hashes from operator Telegram messages.
  return rawReason.replace(/;\s*generation\s+[A-Za-z0-9:_-]{24,}/g, "").trim();
}

function canaryConditionLabel(
  check: { checkId: string; observedAt: number; metadata?: Record<string, unknown> },
  reason: string,
): string {
  const cleanReason = formatCanaryReason(check, reason);
  if (check.checkId === "safety-score-v9-publication" && cleanReason.startsWith("Safety Score V9 stale")) {
    return `${cleanReason} at ${formatUtcHm(check.observedAt)}`;
  }
  const prefix = `${check.checkId}: `;
  const suffix = ` (${formatUtcHm(check.observedAt)})`;
  const reasonBudget = OPERATOR_CANARY_LABEL_MAX_CHARS - prefix.length - suffix.length - TRUNCATION_MARKER_CHARS;
  return `${prefix}${boundedText(cleanReason, Math.max(0, reasonBudget))}${suffix}`;
}

/**
 * Only a completed check that reports an `error` finding, or a `degraded` one
 * sustained for two observations, is a statement about the producer. A confirmed
 * finding likewise recovers only on its second `ok` observation. `failed`
 * executions (a read error, a check exception) and `skipped` checks (nothing to
 * measure) are unmeasured evidence: they hold the check's prior state and its
 * dwell instead of paging or reporting a recovery (R2). Completed findings stay
 * `ok` + `metadata.quality` in status mode, so this converts them into operator
 * transitions without changing the canary run's own execution verdict. Canary
 * mode `off`/`shadow` is deliberate configuration, not a finding, and not a
 * recovery either.
 */
export async function loadCanaryOperatorWatch(
  db: D1Database,
  now: number,
  mode: WorkerCanaryMode | undefined,
): Promise<CanaryOperatorWatchEvidence> {
  if (!mode || mode === "off" || mode === "shadow") {
    // A disabled detector evaluated nothing this run: hold any prior canary
    // finding instead of reporting it as recovered (R2).
    return { conditions: [], unknown: true, disabled: true };
  }
  try {
    const status = await loadCanaryStatus(db, now, mode);
    let confirmUnavailable = false;
    let confirmReadOrWriteFailed = false;
    let priorConfirm: Record<string, CanaryConfirmEntry> = {};
    try {
      const confirmCache = await getCache(db, CANARY_CONFIRM_STATE_KEY);
      const parsedConfirm = parseCanaryConfirmState(confirmCache?.value, now);
      if (parsedConfirm.ok) {
        priorConfirm = parsedConfirm.state;
      } else {
        confirmUnavailable = true;
        confirmReadOrWriteFailed = true;
      }
    } catch {
      confirmUnavailable = true;
      confirmReadOrWriteFailed = true;
    }
    const nextConfirm: Record<string, CanaryConfirmEntry> = { ...priorConfirm };
    let confirmDirty = false;
    const confirming = new Set<string>();
    const cleared: string[] = [];
    const conditions: OperatorWatchEvidenceCondition[] = [];
    const missing = status.missingCheckIds ?? [];
    if (missing.length > 0) {
      for (const id of missing) conditions.push({ id, active: false, unknown: true });
      conditions.push({
        id: "cohort",
        label: boundedText(`missing checks: ${missing.join(", ")}`, OPERATOR_CANARY_COHORT_DETAIL_MAX_CHARS),
        active: true,
      });
    }
    const fresh = (check: { observedAt: number }) =>
      check.observedAt <= now && now - check.observedAt <= status.maxAgeSec;
    for (const check of Object.values(status.checks)) {
      if (check.executionStatus !== "completed" || check.status === "skipped" || !fresh(check)) {
        conditions.push({ id: check.checkId, active: false, unknown: true });
        continue;
      }
      const rawReason = check.executionFailureReason ?? check.error ?? check.status;
      const kind: CanaryConfirmKind = check.status === "degraded" ? "degraded" : "v9-stale";
      const needsConfirmation = check.status === "degraded"
        ? !STATUS_LEVEL_ONLY_CHECK_ID.test(check.checkId)
        : check.checkId === "safety-score-v9-publication"
          && check.status === "error"
          && rawReason.startsWith("v9-publication-stale");

      const prior = priorConfirm[check.checkId];
      const priorConfirmed = prior != null && (prior.runs >= CANARY_CONFIRM_RUNS || prior.confirmedEarlier === true);

      if (check.status === "ok") {
        if (confirmUnavailable) {
          // Without the confirmation row this may be the first clean run of a
          // confirmed finding: hold prior state rather than claim a recovery.
          conditions.push({ id: check.checkId, active: false, unknown: true });
          continue;
        }
        if (!prior) continue;
        if (priorConfirmed) {
          const isNewObservation = prior.lastClearObservedAt == null || check.observedAt > prior.lastClearObservedAt;
          let clearRuns = (prior.clearRuns ?? 0) + (isNewObservation ? 1 : 0);
          if (isNewObservation && prior.lastClearObservedAt != null && clearRuns >= CANARY_RECOVERY_CONFIRM_RUNS) {
            // If an intervening completed degraded/error observation failed to persist its cache reset,
            // verify ledger continuity before accepting the second consecutive ok (failed/skipped hold dwell).
            let interveningNonOk: boolean;
            try {
              const row = await db
                .prepare(
                  `SELECT 1 AS hit FROM worker_canary_runs
                    WHERE check_id = ? AND mode = ? AND observed_at > ? AND observed_at < ?
                      AND status IN ('degraded', 'error')
                      AND CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.executionStatus') END = 'completed'
                    LIMIT 1`,
                )
                .bind(check.checkId, mode, prior.lastClearObservedAt, check.observedAt)
                .first<{ hit: number }>();
              interveningNonOk = row != null;
            } catch {
              confirmReadOrWriteFailed = true;
              conditions.push({ id: check.checkId, active: false, unknown: true });
              continue;
            }
            if (interveningNonOk) clearRuns = 1;
          }
          if (clearRuns < CANARY_RECOVERY_CONFIRM_RUNS) {
            if (isNewObservation) {
              nextConfirm[check.checkId] = { ...prior, clearRuns, lastClearObservedAt: check.observedAt };
              confirmDirty = true;
            }
            conditions.push({ id: check.checkId, active: false, unknown: true });
            continue;
          }
          cleared.push(check.checkId);
        }
        delete nextConfirm[check.checkId];
        confirmDirty = true;
        continue;
      }

      if (!needsConfirmation && prior) {
        if (check.status === "error" && priorConfirmed) {
          // Escalating to `error` is still the same confirmed finding: restart its recovery dwell.
          if (prior.clearRuns != null) {
            const { clearRuns: _clearRuns, lastClearObservedAt: _lastClearObservedAt, ...finding } = prior;
            nextConfirm[check.checkId] = { ...finding, lastObservedAt: check.observedAt };
            confirmDirty = true;
          }
        } else {
          delete nextConfirm[check.checkId];
          confirmDirty = true;
        }
      }

      if (check.status !== "error" && !needsConfirmation) continue;

      if (needsConfirmation) {
        confirming.add(check.checkId);
        if (confirmUnavailable) {
          // Hold prior state when confirmation storage cannot be read or decoded:
          // never reset dwell or emit a false recovery while the finding persists.
          conditions.push({ id: check.checkId, active: false, unknown: true });
          continue;
        }
        const sameKind = prior != null && (prior.kind ?? "degraded") === kind;
        const runs = !sameKind
          ? 1
          : check.observedAt > prior.lastObservedAt
            ? prior.runs + 1
            : prior.runs;
        if (!sameKind || prior.runs !== runs || prior.lastObservedAt !== check.observedAt || prior.clearRuns != null) {
          nextConfirm[check.checkId] = {
            runs,
            lastObservedAt: check.observedAt,
            kind,
            ...(prior?.confirmedEarlier || (priorConfirmed && !sameKind) ? { confirmedEarlier: true } : {}),
          };
          confirmDirty = true;
        }
        if (runs < CANARY_CONFIRM_RUNS) {
          // Unknown holds prior state: previously ok stays silent; previously paged
          // stays stale instead of emitting a false recovery during a dwell check.
          conditions.push({
            id: check.checkId,
            label: canaryConditionLabel(check, rawReason),
            active: false,
            unknown: true,
          });
          continue;
        }
      }

      conditions.push({
        id: check.checkId,
        label: canaryConditionLabel(check, rawReason),
        active: true,
        severity: check.status === "degraded" ? "degraded" : "error",
      });
    }
    if (confirmDirty && !confirmUnavailable) {
      try {
        await setCache(db, CANARY_CONFIRM_STATE_KEY, JSON.stringify(nextConfirm));
      } catch {
        confirmReadOrWriteFailed = true;
        for (const [index, { id }] of conditions.entries()) {
          if (confirming.has(id)) conditions[index] = { id, active: false, unknown: true };
        }
        // An unsaved clear would restart from the old streak, so its recovery waits too.
        for (const id of cleared) conditions.push({ id, active: false, unknown: true });
      }
    }
    const coverage = status.checks["depeg-open-coverage"];
    // A stale coverage row measured nothing this run: its empty notice set must
    // hold prior notice membership rather than read as every notice exiting (R2).
    const coverageFresh = coverage?.executionStatus === "completed" && fresh(coverage);
    const notices = coverageFresh
      ? freshDepegDeadBandNotices(coverage.metadata?.unresolvedBlindEvents, now).flatMap((receipt) => {
        const meta = PSI_ELIGIBLE_META_BY_ID.get(receipt.stablecoinId);
        if (!meta) return [];
        const trigger = getDepegThresholdBpsForPegCurrency(meta.flags.pegCurrency);
        const recovery = getDepegRecoveryThresholdBps(meta.flags.pegCurrency === "USD" ? "peggedUSD" : undefined);
        return [{ id: `${receipt.stablecoinId}(${receipt.eventId})`, active: true,
          label: `${meta.symbol} (${receipt.stablecoinId}) unresolved dead-band event #${receipt.eventId}: ` +
            `$${receipt.price} (${receipt.deviationBps.toFixed(1)} bps; recovery <=${recovery} bps, trigger >=${trigger} bps)` }];
      }) : [];
    return {
      conditions,
      notices,
      noticesUnknown: !coverageFresh,
      unknown: false,
      ...(confirmReadOrWriteFailed ? { readFailed: true } : {}),
    };
  } catch {
    return { conditions: [], unknown: true, readFailed: true };
  }
}
