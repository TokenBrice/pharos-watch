import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEventArgs } from "./structured-log";
import { isMissingTableError } from "./db";

export const BINANCE_ENVIRONMENT_BLOCK_TTL_SEC = 6 * 60 * 60;

/** The only statuses that prove a host refused this runtime environment, live or persisted. */
export function isEnvironmentBlockHttpStatus(status: unknown): status is 403 | 451 {
  return status === 403 || status === 451;
}

export interface ProviderAvailabilityDecision {
  shouldFetch: boolean;
  probeOnly: boolean;
  /** Unanimous block status. Null when hosts disagreed or the status is unknown. */
  blockedStatus: number | null;
  /** Sorted distinct per-host block statuses. Null when unknown, never empty. */
  blockedStatuses: number[] | null;
  nextProbeAt: number | null;
}

interface ProviderRuntimeStateRow {
  availability: string;
  blocked_status: number | null;
  blocked_statuses?: string | null;
  next_probe_at: number | null;
}

const FETCH_ALLOWED: ProviderAvailabilityDecision = {
  shouldFetch: true, probeOnly: false, blockedStatus: null, blockedStatuses: null, nextProbeAt: null,
};

function tolerateStateTableError(error: unknown): void {
  if (!isMissingTableError(error)) {
    logWorkerEventArgs("lib", "warn", "[pricing-provider-state] runtime state unavailable; using stateless fallback");
  }
}

/** Before migration 0334, keep block suppression working without the per-host set. */
async function withStatusesColumnFallback<T>(run: (hasStatuses: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (error) {
    const message = toErrorMessage(error);
    if (!message.includes("blocked_statuses") || !/no such column|no column named/i.test(message)) throw error;
    return run(false);
  }
}

/**
 * A pre-0334 writer updates `blocked_status` and leaves the set behind, so a
 * set that disagrees with the unanimous status is stale and reads as unknown.
 * So does a set with any status the live probe would not accept as a block.
 */
function parseBlockedStatuses(raw: string | null | undefined, blockedStatus: number | null): number[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isEnvironmentBlockHttpStatus)) return null;
  const statuses = [...new Set<number>(parsed)].sort((a, b) => a - b);
  return (statuses.length === 1 ? statuses[0] : null) === blockedStatus ? statuses : null;
}

export async function readProviderAvailability(
  db: D1Database,
  providerId: string,
  nowSec: number,
): Promise<ProviderAvailabilityDecision> {
  try {
    const row = await withStatusesColumnFallback((hasStatuses) => db.prepare(hasStatuses
      ? `SELECT availability, blocked_status, blocked_statuses, next_probe_at
         FROM pricing_provider_runtime_state
        WHERE provider_id = ?`
      : `SELECT availability, blocked_status, next_probe_at
         FROM pricing_provider_runtime_state
        WHERE provider_id = ?`,
    ).bind(providerId).first<ProviderRuntimeStateRow>());
    if (!row || row.availability !== "blocked") return { ...FETCH_ALLOWED };
    const nextProbeAt = row.next_probe_at ?? 0;
    return {
      shouldFetch: nowSec >= nextProbeAt,
      probeOnly: nowSec >= nextProbeAt,
      blockedStatus: row.blocked_status,
      blockedStatuses: parseBlockedStatuses(row.blocked_statuses, row.blocked_status),
      nextProbeAt,
    };
  } catch (error) {
    tolerateStateTableError(error);
    return { ...FETCH_ALLOWED };
  }
}

/** Accepts one status, or every host's status when a provider has several hosts. */
export async function recordProviderEnvironmentBlocked(
  db: D1Database,
  providerId: string,
  status: number | readonly number[],
  nowSec: number,
): Promise<void> {
  const statuses = [...new Set(typeof status === "number" ? [status] : status)].sort((a, b) => a - b);
  const blockedStatus = statuses.length === 1 ? statuses[0]! : null;
  const blockedStatuses = statuses.length > 0 ? JSON.stringify(statuses) : null;
  const nextProbeAt = nowSec + BINANCE_ENVIRONMENT_BLOCK_TTL_SEC;
  try {
    await withStatusesColumnFallback((hasStatuses) => hasStatuses
      ? db.prepare(
        `INSERT INTO pricing_provider_runtime_state
           (provider_id, availability, blocked_status, blocked_statuses, blocked_at, next_probe_at, last_probe_at,
            consecutive_blocked, target_cursor, updated_at)
         VALUES (?, 'blocked', ?, ?, ?, ?, ?, 1, 0, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           availability = 'blocked',
           blocked_status = excluded.blocked_status,
           blocked_statuses = excluded.blocked_statuses,
           blocked_at = excluded.blocked_at,
           next_probe_at = excluded.next_probe_at,
           last_probe_at = excluded.last_probe_at,
           consecutive_blocked = pricing_provider_runtime_state.consecutive_blocked + 1,
           updated_at = excluded.updated_at`,
      ).bind(providerId, blockedStatus, blockedStatuses, nowSec, nextProbeAt, nowSec, nowSec).run()
      : db.prepare(
        `INSERT INTO pricing_provider_runtime_state
           (provider_id, availability, blocked_status, blocked_at, next_probe_at, last_probe_at,
            consecutive_blocked, target_cursor, updated_at)
         VALUES (?, 'blocked', ?, ?, ?, ?, 1, 0, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           availability = 'blocked',
           blocked_status = excluded.blocked_status,
           blocked_at = excluded.blocked_at,
           next_probe_at = excluded.next_probe_at,
           last_probe_at = excluded.last_probe_at,
           consecutive_blocked = pricing_provider_runtime_state.consecutive_blocked + 1,
           updated_at = excluded.updated_at`,
      ).bind(providerId, blockedStatus, nowSec, nextProbeAt, nowSec, nowSec).run());
  } catch (error) {
    tolerateStateTableError(error);
  }
}

/** Clears `blocked_statuses` too, so a rolled-back pre-0334 writer cannot pair a later block with a stale set. */
export async function recordProviderEnvironmentAvailable(
  db: D1Database,
  providerId: string,
  nowSec: number,
): Promise<void> {
  try {
    await withStatusesColumnFallback((hasStatuses) => db.prepare(hasStatuses
      ? `INSERT INTO pricing_provider_runtime_state
           (provider_id, availability, blocked_status, blocked_statuses, blocked_at, next_probe_at, last_probe_at,
            consecutive_blocked, target_cursor, updated_at)
         VALUES (?, 'available', NULL, NULL, NULL, NULL, ?, 0, 0, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           availability = 'available',
           blocked_status = NULL,
           blocked_statuses = NULL,
           blocked_at = NULL,
           next_probe_at = NULL,
           last_probe_at = excluded.last_probe_at,
           consecutive_blocked = 0,
           updated_at = excluded.updated_at`
      : `INSERT INTO pricing_provider_runtime_state
           (provider_id, availability, blocked_status, blocked_at, next_probe_at, last_probe_at,
            consecutive_blocked, target_cursor, updated_at)
         VALUES (?, 'available', NULL, NULL, NULL, ?, 0, 0, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           availability = 'available',
           blocked_status = NULL,
           blocked_at = NULL,
           next_probe_at = NULL,
           last_probe_at = excluded.last_probe_at,
           consecutive_blocked = 0,
           updated_at = excluded.updated_at`,
    ).bind(providerId, nowSec, nowSec).run());
  } catch (error) {
    tolerateStateTableError(error);
  }
}
