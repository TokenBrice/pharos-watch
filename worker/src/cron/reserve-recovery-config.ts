import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { throwIfAborted } from "../lib/abort";
import { createLeaseOwner, runCronWithLease } from "../lib/cron-lease-primitives";
import {
  createReserveLeaseOwner,
  reserveRecoveryLeaseAdmission,
  RESERVE_CONFIG_RECOVERY_LEASE_SEC,
  type ReserveRecoveryPollIdentity,
} from "../lib/reserve-producer-priority";
import { recordOutcomeSafe } from "../lib/circuit-breaker";
import { runWithOverloadRetry } from "../lib/d1-overload-retry";
import { selectConfigRecoveryTargets } from "../lib/live-reserves/sync-queue-roster";
import { loadReserveSyncStateMap } from "../lib/live-reserves/store";
import { logWorkerEvent } from "../lib/structured-log";
import type { AdapterContext } from "./reserve-adapters/types";
import { resolveLiveReserveSyncBudgetConfig } from "../lib/live-reserves/sync-budget-config";
import { CONFIGURED_COINS, mergeBreakerOutcome, type ConfiguredCoin } from "./sync-live-reserves-shared";

const RESERVE_CONFIG_RECOVERY_MAX_COINS = 6;
const RESERVE_CONFIG_RECOVERY_BUDGET_MS = 2 * 60_000;

type FingerprintRow = {
  stablecoin_id: string;
  config_fingerprint: string;
  binding_source: "snapshot" | "attempt";
};

export async function recoverLiveReserveConfigChanges(
  db: D1Database,
  signal: AbortSignal,
  adapterCtx: AdapterContext,
  pollIdentity: ReserveRecoveryPollIdentity = {},
) {
  // The outer scheduled reserve-recovery lease/fence owns this phase. Take the
  // producer's lease too so the four-hourly writer and this targeted writer
  // cannot overlap. Read candidates only AFTER taking it (idempotent on retry).
  const leased = await runCronWithLease(db, "sync-live-reserves", async ({ signal: leaseSignal }) => {
    throwIfAborted(leaseSignal);
    const startedMs = Date.now();
    const deadlineMs = startedMs + RESERVE_CONFIG_RECOVERY_BUDGET_MS;
    // Published bindings take priority for ordinary changed-config recovery.
    // No composition or attempt payloads are loaded, only compact binding rows.
    const rows = await runWithOverloadRetry(() => db.prepare(
      `SELECT stablecoin_id, config_fingerprint, 'snapshot' AS binding_source
         FROM reserve_composition WHERE config_fingerprint IS NOT NULL
       UNION ALL
       SELECT s.stablecoin_id, s.config_fingerprint, 'attempt' AS binding_source
         FROM reserve_sync_state s
        WHERE s.config_fingerprint IS NOT NULL AND s.last_attempted_at > 0`,
    ).all<FingerprintRow>(), 3, leaseSignal);
    const snapshotFingerprints = new Map<string, string>();
    const attemptedFingerprints = new Map<string, string>();
    for (const row of rows.results ?? []) {
      (row.binding_source === "snapshot" ? snapshotFingerprints : attemptedFingerprints)
        .set(row.stablecoin_id, row.config_fingerprint);
    }
    const prior = new Map([...attemptedFingerprints, ...snapshotFingerprints]);
    const priorBindingSources = { snapshot: 0, attempt: 0 };
    const candidates = new Map<string, ConfiguredCoin>();
    const current = new Map<string, string>();
    const skippedSameFingerprint: string[] = [];
    let suspendedCount = 0;
    const mismatched: string[] = [];
    for (const coin of CONFIGURED_COINS) {
      const config = coin.liveReservesConfig!;
      const fingerprint = computeLiveReserveConfigFingerprint(config);
      if (!prior.has(coin.id) || prior.get(coin.id) === fingerprint) continue;
      mismatched.push(coin.id);
      priorBindingSources[snapshotFingerprints.has(coin.id) ? "snapshot" : "attempt"]++;
      if (attemptedFingerprints.get(coin.id) === fingerprint) skippedSameFingerprint.push(coin.id);
      else if (config.suspended) suspendedCount++;
      else {
        candidates.set(coin.id, coin);
        current.set(coin.id, fingerprint);
      }
    }
    const states = await loadReserveSyncStateMap(db, mismatched);
    // Consumed and suspended opportunities never initialize adapter machinery.
    const adapterRegistry = candidates.size > 0 ? await import("./reserve-adapters/index") : null;
    const { targets, missingFetcherIds } = selectConfigRecoveryTargets(prior, current, (id) =>
      adapterRegistry!.getReserveAdapter(candidates.get(id)!.liveReservesConfig!.adapter) != null);
    const due = targets.map((id) => candidates.get(id)!);
    due.sort((a, b) => (states.get(a.id)?.lastAttemptedAt ?? 0) - (states.get(b.id)?.lastAttemptedAt ?? 0));
    const warnings = missingFetcherIds.map((stablecoinId) => ({
      stablecoinId, code: "config-recovery-missing-fetcher", severity: "warning" as const,
    }));
    for (const warning of warnings) {
      logWorkerEvent({
        scope: "handler", level: "warn", job: "reserve-recovery",
        event: warning.code, message: "Skipping live reserve config mismatch without a registered fetcher",
        metadata: { stablecoinId: warning.stablecoinId },
      });
    }
    const budget = resolveLiveReserveSyncBudgetConfig({ runBudgetMs: RESERVE_CONFIG_RECOVERY_BUDGET_MS });
    const attempted: string[] = [];
    const healed: string[] = [];
    const failed: string[] = [];
    const breakerOutcomes = new Map<string, boolean>();
    const breakerCanFetch = new Map<string, boolean>();
    // Initialize execution machinery only when a coin can actually be retried.
    const execution = due.length > 0 ? await Promise.all([
      import("./reserve-adapter-runner"),
      import("./sync-live-reserves-core"),
    ]) : null;
    for (const coin of due.slice(0, RESERVE_CONFIG_RECOVERY_MAX_COINS)) {
      throwIfAborted(leaseSignal);
      if (deadlineMs - Date.now() < budget.minimumAttemptBudgetMs) break;
      // Per-coin caches/telemetry are released before the next coin. The shared
      // runner supplies the same body-draining adapters, fallbacks, timeouts and
      // two-operation I/O limiter as the normal sync; no new transport path.
      const runAdapter = execution![0].createReserveAdapterRunner({
        signal: leaseSignal,
        adapterCtx: { ...adapterCtx, db, requestCache: new Map() },
        adapterTimeoutMs: budget.adapterTimeoutMs,
        telemetry: execution![1].createAdapterLatencyCollector(),
      });
      const result = await execution![1].syncReserveCoin({
        db, coin, signal: leaseSignal,
        adapter: adapterRegistry!.getReserveAdapter(coin.liveReservesConfig!.adapter),
        runAdapter: async (attemptCoin, config, adapter, attemptDeadline) => {
          const result = await runAdapter(attemptCoin, config, adapter, (attemptDeadline ?? deadlineMs) - budget.d1FinalizeTimeoutMs);
          throwIfAborted(leaseSignal);
          return result;
        },
        breakerCanFetch,
        previousState: states.get(coin.id) ?? null,
        d1FinalizeTimeoutMs: budget.d1FinalizeTimeoutMs,
        deadlineMs: deadlineMs - budget.finalizationMarginMs,
      });
      attempted.push(coin.id);
      if (result.publishedAt != null) healed.push(coin.id);
      else failed.push(coin.id);
      mergeBreakerOutcome(breakerOutcomes, result.breakerKey, result.breakerOutcome);
    }
    for (const [key, success] of breakerOutcomes) {
      throwIfAborted(leaseSignal);
      await recordOutcomeSafe(db, key, success);
    }
    return {
      disposition: warnings.length > 0 ? "config-recovery-partial" : "config-recovery-checked",
      mismatchCount: mismatched.length,
      priorBindingSources,
      suspendedCount,
      missingFetcherCount: missingFetcherIds.length,
      skippedSameFingerprint,
      skippedSameFingerprintCount: skippedSameFingerprint.length,
      dueCount: due.length,
      attemptedCount: attempted.length,
      deferredCount: due.length - attempted.length,
      warnings, attempted, healed, failed,
    };
  }, {
    abortSignal: signal, ttlSec: RESERVE_CONFIG_RECOVERY_LEASE_SEC, heartbeatSec: 30,
    admissionPolicy: reserveRecoveryLeaseAdmission,
    owner: createReserveLeaseOwner(createLeaseOwner("reserve-recovery"), "reserve-recovery", "reserve-config-recovery", pollIdentity),
  });
  if (leased.status === "skipped_neutral") {
    return { disposition: "config-recovery-priority", reason: leased.producerPriority!.reason,
      producerPriority: leased.producerPriority,
      attemptedCount: 0, attempted: [], healed: [], failed: [] };
  }
  return leased.status === "skipped_locked"
    ? { disposition: "config-recovery-skipped", reason: "sync-live-reserves-lease-held", blockedBy: leased.blockedBy,
      attempted: [], healed: [], failed: [] }
    : leased.result!;
}
